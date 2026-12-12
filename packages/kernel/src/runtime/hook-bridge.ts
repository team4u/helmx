/**
 * Hook bridge: maps SDK `GenerationTask` / `ToolTask` hooks to helmx's lifecycle hook pipelines.
 *
 * Extracted from `runtime.ts`. Bridges `before_turn` into `PluginHost.runHook` and enforces the single
 * outbound tool-result boundary (schema validation, redaction, and artifact spill) on `ToolTask.afterTool`.
 */
import type { JsonValue } from '@earendil-works/chord/json'
import type { Message } from '@earendil-works/pi-ai'
import {
  GenerationTask,
  ToolTask,
  defineExtension,
  hook,
  type Extension,
  type ToolExecutionResult,
} from '@earendil-works/pi-durable'
import type {
  BeforeTurnHookPayload,
  ConsumedTurnSteer,
  ConversationSummary,
  ConversationTurnContextEvent,
  HookName,
  HookPayloadMap,
  HookResult,
  JsonSchema,
  MaybePromise,
  QueuedTurnSteer,
  TurnRequestContext,
} from '@helmx/protocol'
import {
  KERNEL_TOOL_PRESENTATION_META_SCHEMAS,
  matchesConversationScope,
} from '@helmx/protocol'
import { randomUUID } from 'node:crypto'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { descriptorSchemas, type CapabilityDescriptor, type CapabilitySchemas, type PluginHost } from '../plugins/index.js'
import {
  actionCliCommand,
  projectActionPromptSection,
  renderAvailableActionsSection,
  type ActionDirectoryEntry,
} from './action-prompts.js'
import {
  assertSafeMessageSurgery,
  projectToolPromptSections,
  sectionsEqual,
  systemSectionsOf,
  withSections,
  withToolDeclarations,
} from './hook-projection.js'
import {
  guardToolExecutionResult,
  pluginToolResult,
  type GuardToolResultOptions,
} from './tools/tool-result-contract.js'
import { ASK_USER_PROMPT_SNIPPET, ASK_USER_SCOPE, ASK_USER_TOOL_NAME } from './tools/ask-tools.js'
import { LOAD_SKILL_TOOL_NAME } from './tools/skill-tools.js'
import type { PreparedTurnContext, PromptSection, TurnContextAssembler } from './turn-context.js'
import {
  consumeRegistryToolAbortFallback,
  lookupRegistryToolSchemas,
} from './tool-registry.js'
import { buildTurnContextEvent } from './turn-context-receipt.js'

export interface ConvergedPromptPrefix {
  readonly model: string
  readonly profileId: string
  readonly nodeId: string
  readonly cwd: string
  readonly sections: ReadonlyArray<PromptSection>
  readonly toolNames: ReadonlyArray<string>
  readonly pluginEpoch: number
}

const REGISTER_STRUCTURED_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { accepted: { type: 'boolean' } },
  required: ['accepted'],
}

type HookDecision =
  | { action: 'continue' }
  | { action: 'transform'; value: unknown }
  | { action: 'handled'; result?: unknown }
  | { action: 'block'; reason: string }

interface HookBridgeOptions {
  readonly registry: { install(extension: Extension): void }
  /** Lazily resolved `PluginHost` (may not exist yet during initialization). */
  readonly pluginHost: () => PluginHost | undefined
  /** Unified outbound tool-result processor (single schema/budget guard + redaction + spill boundary). */
  readonly prepareToolResult: (
    conversationId: number,
    result: ToolExecutionResult,
    options?: GuardToolResultOptions,
  ) => Promise<ToolExecutionResult>
  /** Safe conversation summary lookup (returns `undefined` if missing/corrupted -> skips `before_turn`). */
  readonly safeSummary: (conversationId: number) => ConversationSummary | undefined
  /** Current turn's input metadata (`before_turn` payload). */
  readonly currentRunInputs: (conversationId: number) => BeforeTurnHookPayload['inputs']
  readonly redact: (text: string) => string
  /** Tool artifact port (used by `prepareToolResult` host implementation). */
  readonly artifacts: {
    spill(conversationId: number, id: string, text: string): Promise<{ artifact?: unknown; text: string }>
  }
  /** Optional predicate returning whether a transient `resetOnRunEnd` runtime model override is active. */
  readonly shouldResetRuntimeModelOnRunEnd?: (conversationId: number) => boolean
  /** Optional run-end boundary callback to restore baseline runtime model before queued `followUp` turns start. */
  readonly onAfterRunBoundary?: (conversationId: number) => Promise<void>
  /** Optional raw-stream registration callback invoked in `GenerationTask.beforeRequest`. */
  readonly onBeforeModelRequest?: (info: {
    readonly signal: AbortSignal | undefined
    readonly conversationId: number
    readonly taskId: number
  }) => void
  /** Optional content-free turn context receipt sink invoked right after `transformBeforeTurn` converges. */
  readonly onTurnContext?: (event: ConversationTurnContextEvent) => void
  /** Optional current generation attempt resolver (defaults to 1). */
  readonly generationAttemptOf?: (conversationId: number) => number
  /** Optional clock override for testing. */
  readonly now?: () => number
  /** Optional kernel turn context assembler (injects profile.system / profile.agents / profile.workspace-boundary / profile.skills). */
  readonly turnContext?: Pick<TurnContextAssembler, 'prepare' | 'applyPreSections' | 'applyPostSections'>
  /** Monotonic epoch bumped whenever plugin/profile prompt surfaces change (invalidates frozen fork prefixes). */
  readonly prefixEpoch?: () => number
  /** Optional diagnostic sink for non-fatal hook bridge boundary errors. */
  readonly onHookDiagnostic?: (info: { source: string; message: string; error: unknown }) => void
  /** Optional generic mid-turn steer relay port attached to `TurnRequestContext` for active generation requests. */
  readonly steerRelay?: {
    readonly onSteerAvailable: (conversationId: number, listener: () => void) => () => void
    readonly peekQueuedSteers: (conversationId: number) => readonly QueuedTurnSteer[]
    readonly consumeQueuedSteers: (options: {
      readonly conversationId: number
      readonly taskId: number
      readonly submissionIds?: readonly number[]
      readonly signal?: AbortSignal
    }) => Promise<readonly ConsumedTurnSteer[]>
  }
}

export class HookBridge {
  private readonly options: HookBridgeOptions
  private readonly lastConvergedPrefixes = new Map<number, ConvergedPromptPrefix>()
  private readonly frozenPrefixes = new Map<number, ConvergedPromptPrefix>()
  private readonly activeTurnRequests = new WeakMap<AbortSignal, TurnRequestContext>()
  private readonly activeTurnCleanups = new Map<number, { conversationId: number; cleanup: () => void }>()

  constructor(options: HookBridgeOptions) {
    this.options = options
  }

  /**
   * Resolve read-only active turn request metadata registered in `GenerationTask.beforeRequest`
   * keyed by the request's `AbortSignal`. Stateless calls (`completeSimple` / `completeText` / compaction)
   * never pass through `beforeRequest` and always resolve `undefined`.
   */
  resolveTurnRequest(signal?: AbortSignal): TurnRequestContext | undefined {
    if (signal === undefined) return undefined
    return this.activeTurnRequests.get(signal)
  }

  /** Freeze `sourceConversationId`'s latest converged prompt prefix onto `targetConversationId` for byte-aligned cache reuse. */
  freezePromptPrefixFrom(targetConversationId: number, sourceConversationId: number): boolean {
    const source = this.lastConvergedPrefixes.get(sourceConversationId)
    if (source === undefined) return false
    const currentEpoch = this.options.prefixEpoch?.() ?? 0
    if (source.pluginEpoch !== currentEpoch) return false
    this.frozenPrefixes.set(targetConversationId, {
      model: source.model,
      profileId: source.profileId,
      nodeId: source.nodeId,
      cwd: source.cwd,
      sections: source.sections.map((section) => ({ id: section.id, text: section.text })),
      toolNames: [...source.toolNames],
      pluginEpoch: source.pluginEpoch,
    })
    return true
  }

  /** Clear cached and frozen prompt prefixes (and any lingering turn steer listeners) when a conversation is deleted or reset. */
  clearPromptPrefix(conversationId: number): void {
    this.lastConvergedPrefixes.delete(conversationId)
    this.frozenPrefixes.delete(conversationId)
    for (const [taskId, entry] of [...this.activeTurnCleanups]) {
      if (entry.conversationId === conversationId) {
        this.activeTurnCleanups.delete(taskId)
        entry.cleanup()
      }
    }
  }

  /** Install the SDK hook extension once during initialization. */
  install(): void {
    this.options.registry.install(
      defineExtension({
        name: 'helmx-hook-bridge',
        hooks: [
          hook(ToolTask, {
            /** All final tool outputs pass once through the redaction, schema, budget, and spill boundary before persistence. */
            afterTool: async (call, result, api) => {
              let effectiveResult = result
              const schemas = this.resolveToolSchemas(call.name)
              const isHarnessAbort =
                result.isError === true &&
                Array.isArray(result.diagnostics) &&
                result.diagnostics.some((d) => d.code === 'aborted')
              if (isHarnessAbort && typeof call.id === 'string' && call.id !== '') {
                const fallback = consumeRegistryToolAbortFallback(
                  this.options.registry,
                  api.conversationId,
                  call.id,
                  call.name,
                )
                if (fallback !== undefined && (fallback.output !== undefined || fallback.presentationMeta !== undefined)) {
                  try {
                    const normalized = pluginToolResult(
                      {
                        ...(fallback.output !== undefined ? { output: fallback.output } : {}),
                        ...(fallback.presentationMeta !== undefined
                          ? { presentationMeta: fallback.presentationMeta }
                          : {}),
                      },
                      this.options.redact,
                      {
                        presentationMetaSchema: schemas.presentationMetaSchema,
                        toolName: call.name,
                        callId: call.id,
                      },
                    )
                    effectiveResult = {
                      ...result,
                      output: [...(result.output ?? []), ...normalized.output],
                      ...(normalized.details !== undefined ? { details: normalized.details as JsonValue } : {}),
                    }
                  } catch (fallbackError) {
                    const msg = this.options.redact(
                      fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
                    )
                    process.stderr.write(
                      `[helmx] abort fallback ignored for ${call.name} (${call.id}): ${msg}\n`,
                    )
                  }
                }
              }
              try {
                return await this.options.prepareToolResult(api.conversationId, effectiveResult, {
                  toolName: call.name,
                  callId: call.id,
                  structuredOutputSchema: schemas.structuredOutputSchema,
                  presentationMetaSchema: schemas.presentationMetaSchema,
                  enforceSchemas: true,
                })
              } catch (error) {
                return {
                  isError: true,
                  output: [{ type: 'text', text: this.options.redact(`tool_result_failed: ${error instanceof Error ? error.message : String(error)}`) }],
                }
              }
            },
          }),
          hook(GenerationTask, {
            /**
             * `before_turn` bridge: SDK native `sections` (`PromptSection`) and tools are already resolved during
             * prepare (`request.messages` includes the leading `pi.system` message), so `beforeRequest` receives
             * the final model messages (starting with system). Passes real `sections`/`tools`/`messages` payloads to
             * plugins, and rewrites the model request via leading system `sections` / `toolsAdded`.
             * After hooks converge, host projects `prompt.tools.*` sections (see `transformBeforeTurn`).
             */
            beforeRequest: async (request, api, context) => {
              const conversationId = api.conversationId
              const signal = context?.abortSignal
              this.options.onBeforeModelRequest?.({
                signal,
                conversationId,
                taskId: api.taskId,
              })
              const summary = this.options.safeSummary(conversationId)
              if (!summary) return undefined
              if (signal !== undefined) {
                const attempt = Math.max(1, this.options.generationAttemptOf?.(conversationId) ?? 1)
                this.activeTurnCleanups.get(api.taskId)?.cleanup()
                let cleaned = false
                const steerUnsubs = new Set<() => void>()
                const cleanupTurn = (): void => {
                  if (cleaned) return
                  cleaned = true
                  signal.removeEventListener('abort', cleanupTurn)
                  const current = this.activeTurnCleanups.get(api.taskId)
                  if (current?.cleanup === cleanupTurn) {
                    this.activeTurnCleanups.delete(api.taskId)
                  }
                  for (const unsub of [...steerUnsubs]) {
                    try {
                      unsub()
                    } catch {
                      // ignore cleanup error
                    }
                  }
                  steerUnsubs.clear()
                }
                this.activeTurnCleanups.set(api.taskId, { conversationId, cleanup: cleanupTurn })
                if (signal.aborted) {
                  cleanupTurn()
                } else {
                  signal.addEventListener('abort', cleanupTurn, { once: true })
                }

                const steerRelay = this.options.steerRelay
                const steerMethods =
                  steerRelay === undefined
                    ? {}
                    : {
                        onSteerAvailable: (listener: () => void): (() => void) => {
                          if (cleaned || signal.aborted) return () => {}
                          let active = true
                          const rawUnsub = steerRelay.onSteerAvailable(conversationId, () => {
                            if (!active || cleaned || signal.aborted) return
                            listener()
                          })
                          const wrappedUnsub = (): void => {
                            if (!active) return
                            active = false
                            steerUnsubs.delete(wrappedUnsub)
                            rawUnsub()
                          }
                          steerUnsubs.add(wrappedUnsub)
                          return wrappedUnsub
                        },
                        peekQueuedSteers: (): readonly QueuedTurnSteer[] => {
                          if (cleaned || signal.aborted) return Object.freeze([])
                          return steerRelay.peekQueuedSteers(conversationId)
                        },
                        consumeQueuedSteers: (
                          submissionIds?: readonly number[],
                        ): Promise<readonly ConsumedTurnSteer[]> => {
                          if (cleaned || signal.aborted) return Promise.resolve(Object.freeze([]))
                          return steerRelay.consumeQueuedSteers({
                            conversationId,
                            taskId: api.taskId,
                            submissionIds,
                            signal,
                          })
                        },
                      }

                this.activeTurnRequests.set(
                  signal,
                  Object.freeze({
                    conversationId,
                    taskId: api.taskId,
                    attempt,
                    nodeId: summary.nodeId ?? 'local',
                    cwd: summary.cwd,
                    profileId: summary.profileId,
                    ...(summary.parentConversationId !== undefined
                      ? { parentConversationId: summary.parentConversationId }
                      : {}),
                    ownedBy: summary.ownedBy ?? 'human',
                    ...steerMethods,
                  }),
                )
              }
              return this.transformBeforeTurn(request, summary, conversationId, api.taskId)
            },
            afterResponse: (message, api) => {
              this.activeTurnCleanups.get(api.taskId)?.cleanup()
              const hasToolCalls =
                message.stopReason === 'toolUse' &&
                message.content.some((part) => part.type === 'toolCall')
              if (hasToolCalls) return
              if (this.options.shouldResetRuntimeModelOnRunEnd?.(api.conversationId) !== true) return
              return this.options
                .onAfterRunBoundary?.(api.conversationId)
                .catch((error) => {
                  this.options.onHookDiagnostic?.({
                    source: 'hook_bridge.after_response',
                    message: `failed to reset transient runtime model before run end (conversation ${api.conversationId})`,
                    error,
                  })
                })
            },
          }),
        ],
      }) as Extension,
    )
  }

  /** Apply `before_turn` transforms across all three surfaces (`sections` / `messages` / `tools`). */
  private async transformBeforeTurn(
    request: { readonly messages: readonly Message[] },
    summary: ConversationSummary,
    conversationId: number,
    taskId: number,
  ): Promise<{ readonly messages: readonly Message[] } | undefined> {
    const runtimeTools = getCurrentTools(request.messages)
    const original = request.messages as unknown as Array<Record<string, unknown>>
    const initialSections = systemSectionsOf(request.messages)
    const currentEpoch = this.options.prefixEpoch?.() ?? 0
    const initialNames = new Set(runtimeTools.map((tool) => tool.name))

    const frozen = this.frozenPrefixes.get(conversationId)
    if (frozen !== undefined) {
      const matchesIdentity =
        frozen.pluginEpoch === currentEpoch &&
        frozen.model === summary.model &&
        frozen.profileId === summary.profileId &&
        frozen.nodeId === (summary.nodeId ?? 'local') &&
        frozen.cwd === summary.cwd &&
        frozen.toolNames.every((name) => initialNames.has(name))
      if (matchesIdentity) {
        let messages = original
        if (!sectionsEqual([...frozen.sections], initialSections)) {
          messages = withSections(messages, [...frozen.sections])
        }
        const sameToolOrder =
          frozen.toolNames.length === runtimeTools.length &&
          frozen.toolNames.every((name, idx) => runtimeTools[idx]?.name === name)
        if (!sameToolOrder) {
          messages = withToolDeclarations(messages, new Set(frozen.toolNames), runtimeTools)
        }
        this.recordConvergedPrefix(conversationId, summary, messages, currentEpoch)
        this.emitTurnContext(conversationId, taskId, summary.model, messages)
        if (messages === original) return undefined
        return { messages: messages as unknown as readonly Message[] }
      }
      this.frozenPrefixes.delete(conversationId)
    }

    const host = this.options.pluginHost()
    const unscopedPluginTools = host !== undefined ? host.listTools() : []
    const unscopedByName = new Map<string, CapabilityDescriptor>()
    for (const spec of unscopedPluginTools) unscopedByName.set(spec.name, spec)
    const scopedPluginTools =
      host !== undefined && unscopedByName.size > 0 ? host.listTools(summary) : []
    // Scope filtering: plugin tools are registered globally on the harness (`helmx-plugins`), and `ask_user`
    // is registered globally on `helmx-core`. Strip out-of-scope declarations for this conversation before
    // entering hooks so non-eligible sessions (subagents / `helmx`-owned) never see them.
    const isAskUserAllowed = matchesConversationScope(ASK_USER_SCOPE, summary)
    const kernelScopedTools = isAskUserAllowed
      ? runtimeTools
      : runtimeTools.filter((tool) => tool.name !== ASK_USER_TOOL_NAME)
    const effectiveTools =
      unscopedByName.size > 0
        ? this.scopeLocalTools(kernelScopedTools, unscopedByName, scopedPluginTools)
        : kernelScopedTools
    let preparedTurn: PreparedTurnContext | undefined
    const buildPayload = async (): Promise<BeforeTurnHookPayload> => {
      preparedTurn =
        this.options.turnContext !== undefined
          ? await this.options.turnContext.prepare(summary)
          : undefined
      const seededSections =
        preparedTurn !== undefined
          ? this.options.turnContext!.applyPreSections(initialSections, preparedTurn.preSections)
          : initialSections
      return {
        conversation: summary,
        inputs: this.options.currentRunInputs(conversationId),
        tools: effectiveTools.map((spec) => {
          const schemas = this.resolveToolSchemas(spec.name, unscopedByName)
          return {
            name: spec.name,
            description: spec.description,
            inputSchema: spec.parameters as Record<string, unknown>,
            ...(schemas.structuredOutputSchema !== undefined
              ? { structuredOutputSchema: schemas.structuredOutputSchema }
              : {}),
            ...(schemas.presentationMetaSchema !== undefined
              ? { presentationMetaSchema: schemas.presentationMetaSchema }
              : {}),
          }
        }) as unknown as BeforeTurnHookPayload['tools'],
        sections: seededSections,
        messages: original,
      }
    }
    let resolvedPayload: BeforeTurnHookPayload | undefined
    const outcome = await this.runHookChain('before_turn', async () => {
      resolvedPayload = await buildPayload()
      return resolvedPayload
    })
    const payload = resolvedPayload ?? (await buildPayload())
    // Host final scoped projection: regardless of whether hooks transformed, overwrite `profile.skills*` and
    // `prompt.tools.*` sections according to final active tools (only active tools enter the prompt; disabled/stripped
    // tools have their sections cleared immediately, leaving no phantom prompts). Uses live PluginHost declarations.
    const activeTools = this.activeToolPrompts(scopedPluginTools, effectiveTools, outcome)
    const outcomeSections = outcome?.action === 'transform'
      ? outcome.value.sections
      : payload.sections
    const requestNames = new Set(effectiveTools.map((tool) => tool.name))
    const finalNames =
      outcome?.action === 'transform'
        ? new Set(
            ((outcome.value as { tools?: Array<{ name?: unknown }> }).tools ?? [])
              .filter((t) => typeof t.name === 'string')
              .map((t) => t.name as string),
          )
        : requestNames
    const loadSkillActive = requestNames.has(LOAD_SKILL_TOOL_NAME) && finalNames.has(LOAD_SKILL_TOOL_NAME)
    const postSkillSections =
      preparedTurn !== undefined
        ? this.options.turnContext!.applyPostSections(
            outcomeSections,
            preparedTurn.resolvePostSections(loadSkillActive),
          )
        : outcomeSections
    const projected = projectActionPromptSection(
      projectToolPromptSections(postSkillSections, activeTools),
      this.renderActionDirectory(host, summary, effectiveTools, outcome),
    )
    const value: BeforeTurnHookPayload = outcome?.action === 'transform'
      ? { ...outcome.value, sections: projected }
      : { ...payload, sections: projected }

    // `sections` changes -> rewrite leading system message sections (SDK native mechanism).
    // `messages` changes -> full replacement (when explicitly requested by plugin). Boundary checks:
    // 1. Must be a non-empty array with a leading system message (SDK replay mechanism expects a leading system);
    // 2. Preserve original base system content (sections/tool declarations may change, but formatting rules and
    //    history body must never be overwritten by plugins — prevents inplace diff mutation corruption of system header);
    // 3. Remaining non-system history keeps strict original ordering (prefix trimming only; never fabricate/rewrite history).
    let messages = original
    const sectionsChanged = !sectionsEqual(value.sections, initialSections)
    const messagesChanged = value.messages !== payload.messages
    if (messagesChanged) messages = assertSafeMessageSurgery(original, value.messages)
    if (sectionsChanged) messages = withSections(messages, value.sections)

    // Tool declaration rewrite baseline is SDK's originally resolved tool set (including out-of-scope plugin tools):
    // whenever the final set differs from original (due to scope trimming or hook stripping), replay via toolsRemoved/toolsAdded.
    const declared = new Set(value.tools.map((tool) => tool.name))
    if (declared.size !== initialNames.size || [...declared].some((name) => !initialNames.has(name))) {
      messages = withToolDeclarations(messages, declared, runtimeTools)
    }
    this.recordConvergedPrefix(conversationId, summary, messages, currentEpoch)
    this.emitTurnContext(conversationId, taskId, summary.model, messages)
    if (messages === original) return undefined
    return { messages: messages as unknown as readonly Message[] }
  }

  private recordConvergedPrefix(
    conversationId: number,
    summary: ConversationSummary,
    messages: ReadonlyArray<Record<string, unknown>>,
    pluginEpoch: number,
  ): void {
    const sections = systemSectionsOf(messages).map((section) => ({ id: section.id, text: section.text }))
    const toolNames = getCurrentTools(messages as unknown as readonly Message[]).map((tool) => tool.name)
    this.lastConvergedPrefixes.set(conversationId, {
      model: summary.model,
      profileId: summary.profileId,
      nodeId: summary.nodeId ?? 'local',
      cwd: summary.cwd,
      sections,
      toolNames,
      pluginEpoch,
    })
  }

  private emitTurnContext(
    conversationId: number,
    taskId: number,
    model: string,
    messages: ReadonlyArray<Record<string, unknown>>,
  ): void {
    if (this.options.onTurnContext === undefined) return
    try {
      const turnContextEvent = buildTurnContextEvent({
        conversationId,
        taskId,
        attempt: Math.max(1, this.options.generationAttemptOf?.(conversationId) ?? 1),
        model,
        at: (this.options.now ?? Date.now)(),
        finalMessages: messages as unknown as readonly Message[],
        redact: this.options.redact,
      })
      this.options.onTurnContext(turnContextEvent)
    } catch (error) {
      this.options.onHookDiagnostic?.({
        source: 'hook_bridge.turn_context',
        message: `failed to emit transient conversation.turn_context event (conversation ${conversationId})`,
        error,
      })
    }
  }

  /**
   * Scope-trim plugin tools: among globally registered plugin tools (`helmx-plugins`), strip declarations whose
   * scope does not match this conversation before entering the hook chain (retaining kernel tools and matching
   * plugin tools). Runtime `assertScopeAllows` still enforces at execution; this eliminates request-level leaks.
   */
  private scopeLocalTools<T extends { name: string }>(
    requestTools: T[],
    globalByName: ReadonlyMap<string, CapabilityDescriptor>,
    scopedDescriptors: ReadonlyArray<CapabilityDescriptor>,
  ): T[] {
    if (globalByName.size === 0) return requestTools
    const localNames = new Set(scopedDescriptors.map((tool) => tool.name))
    return requestTools.filter((tool) => !globalByName.has(tool.name) || localNames.has(tool.name))
  }

  /**
   * Render `<available_actions>` catalog section: generated only when `run_action` is present in both request tools
   * and final post-hook tools (actually reachable); includes scope-matched non-`exposeAsTool` actions (`exposeAsTool`
   * actions are declared directly as tools and do not fall back to the catalog even if stripped). Returns `undefined`
   * when no actions are reachable (clearing any stale `prompt.actions` section).
   */
  private renderActionDirectory(
    host: PluginHost | undefined,
    summary: ConversationSummary,
    requestTools: Array<{ name: string }>,
    outcome: { action: string; value?: unknown } | undefined,
  ): string | undefined {
    if (host === undefined) return undefined
    const requestNames = new Set(requestTools.map((tool) => tool.name))
    const finalNames =
      outcome?.action === 'transform'
        ? new Set(
            ((outcome.value as { tools?: Array<{ name?: unknown }> }).tools ?? [])
              .filter((t) => typeof t.name === 'string')
              .map((t) => t.name as string),
          )
        : requestNames
    if (!requestNames.has('run_action') || !finalNames.has('run_action')) return undefined
    const entries: ActionDirectoryEntry[] = []
    for (const manifest of host.listActions()) {
      if (manifest.visibility === 'ui' || manifest.visibility === 'internal') continue
      if (manifest.exposeAsTool === true) continue
      if (manifest.exposeToPrompt === false) continue
      if (!matchesConversationScope(manifest.scope, summary)) continue
      entries.push({ manifest, cliCommand: actionCliCommand(manifest) })
    }
    return renderAvailableActionsSection(entries)
  }

  /**
   * Collect prompt metadata for final active tools: intersection of PluginHost's live scoped declarations and the
   * converged post-hook tool list — tools stripped by plugins (e.g. memory disabled) do not project prompt sections.
   * When hooks do not transform, all SDK-resolved request tools are permitted.
   */
  private activeToolPrompts(
    declared: ReadonlyArray<CapabilityDescriptor>,
    requestTools: Array<{ name: string }>,
    outcome: { action: string; value?: unknown } | undefined,
  ): Array<{ name: string; promptSnippet?: string; promptGuidelines?: string[] }> {
    const requestNames = new Set(requestTools.map((tool) => tool.name))
    const finalNames =
      outcome?.action === 'transform'
        ? new Set(
            ((outcome.value as { tools?: Array<{ name?: unknown }> }).tools ?? [])
              .filter((t) => typeof t.name === 'string')
              .map((t) => t.name as string),
          )
        : requestNames
    const out: Array<{ name: string; promptSnippet?: string; promptGuidelines?: string[] }> = []
    for (const spec of declared) {
      if (!requestNames.has(spec.name)) continue
      if (!finalNames.has(spec.name)) continue
      if (spec.promptSnippet === undefined && spec.promptGuidelines === undefined) continue
      out.push({
        name: spec.name,
        ...(spec.promptSnippet !== undefined ? { promptSnippet: spec.promptSnippet } : {}),
        ...(spec.promptGuidelines !== undefined ? { promptGuidelines: spec.promptGuidelines } : {}),
      })
    }
    if (requestNames.has(ASK_USER_TOOL_NAME) && finalNames.has(ASK_USER_TOOL_NAME)) {
      out.push({
        name: ASK_USER_TOOL_NAME,
        promptSnippet: ASK_USER_PROMPT_SNIPPET,
      })
    }
    return out
  }

  /** Run a unified hook pipeline; converts `continue` into `undefined` so callers apply default behavior. */
  async runHookChain<K extends HookName>(
    name: K,
    payload: HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>),
  ): Promise<HookResult<HookPayloadMap[K]> | undefined>
  async runHookChain(name: HookName, payload: unknown): Promise<HookDecision | undefined>
  async runHookChain<K extends HookName>(
    name: K,
    payload: HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>) | unknown,
  ): Promise<HookResult<HookPayloadMap[K]> | HookDecision | undefined> {
    const host = this.options.pluginHost()
    if (!host) return undefined
    const result = await host.runHook(name, payload as HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>))
    if (result.action === 'continue') return undefined
    return result
  }

  /** Resolve declared schemas for a tool from live plugin descriptors or registered kernel tools. */
  private resolveToolSchemas(
    toolName: string,
    preloadedPluginTools?: ReadonlyMap<string, CapabilityDescriptor>,
  ): CapabilitySchemas {
    const host = this.options.pluginHost()
    if (host !== undefined) {
      const descriptor =
        preloadedPluginTools !== undefined
          ? preloadedPluginTools.get(toolName)
          : host.listTools().find((candidate) => candidate.name === toolName)
      if (descriptor !== undefined) return descriptorSchemas(descriptor)
    }
    const fromRegistry = lookupRegistryToolSchemas(this.options.registry, toolName)
    if (fromRegistry !== undefined) return fromRegistry
    if (toolName === 'register_structured_output') {
      return { structuredOutputSchema: REGISTER_STRUCTURED_OUTPUT_SCHEMA }
    }
    if (Object.hasOwn(KERNEL_TOOL_PRESENTATION_META_SCHEMAS, toolName)) {
      return { presentationMetaSchema: KERNEL_TOOL_PRESENTATION_META_SCHEMAS[toolName] }
    }
    return {}
  }

  /**
   * Run an `around` (continuation) hook (`agent_spawn` only): plugins wrap full execution (downstream hooks
   * and default native execution) by controlling `next`; falls through directly to `defaultRun` when no host.
   */
  runHookAround(
    name: 'agent_spawn',
    payload: import('@helmx/protocol').AgentSpawnRequest,
    defaultRun: (finalPayload: import('@helmx/protocol').AgentSpawnRequest) => Promise<unknown>,
  ): Promise<unknown> {
    const host = this.options.pluginHost()
    if (!host) return defaultRun(payload)
    return host.runHookAround(name, payload, defaultRun)
  }
}

/** Tools whose own execution enforces bounded pagination/tail output or bounded asset size directly. */
const SELF_BOUNDED_OUTPUT_TOOLS: ReadonlySet<string> = new Set(['read', 'read_artifact', 'bash', 'load_skill'])

/** Unified outbound tool-result handling: bounded presentationMeta/structuredOutput guard + redaction + spill boundary. */
export async function prepareToolResultWith(
  artifacts: HookBridgeOptions['artifacts'],
  redact: (text: string) => string,
  conversationId: number,
  result: ToolExecutionResult,
  options?: GuardToolResultOptions,
): Promise<ToolExecutionResult> {
  const safe = guardToolExecutionResult(result, redact, options)
  if (options?.toolName !== undefined && SELF_BOUNDED_OUTPUT_TOOLS.has(options.toolName)) {
    return safe
  }
  const output = safe.output ?? []
  const text = output.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  const spill = await artifacts.spill(conversationId, `tool-${randomUUID()}`, text)
  if (!spill.artifact) return safe
  return { ...safe, output: [{ type: 'text', text: spill.text }, ...output.filter((block) => block.type !== 'text')] }
}
