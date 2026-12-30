import type { JsonValue } from '@earendil-works/chord/json'
import type { Message } from '@earendil-works/pi-ai'
import { GenerationTask, ToolTask, defineExtension, hook, type Extension, type ToolExecutionResult } from '@earendil-works/pi-durable'
import type {
  AgentSpawnRequest,
  BeforeTurnHookPayload,
  ConsumedTurnSteer,
  ConversationSummary,
  ContentProtection,
  ConversationTurnContextEvent,
  HookName,
  HookPayloadMap,
  HookResult,
  JsonSchema,
  MaybePromise,
  QueuedTurnSteer,
  TurnRequestContext, QuietReplyInputs, QuietReplySource,
} from '@helmx/protocol'
import { assertJsonSafe, errorMessageOf, KERNEL_TOOL_PRESENTATION_META_SCHEMAS, matchesConversationScope } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { descriptorSchemas, type CapabilityDescriptor, type CapabilitySchemas, type PluginHost } from '../plugins/index.js'
import { isInternalTurn, isQuietTurn } from './conversation-mirror.js'
import { actionCliCommand, projectActionPromptSection, renderAvailableActionsSection, type ActionDirectoryEntry } from './action-prompts.js'
import { assertSafeMessageSurgery, projectToolPromptSections, sectionsEqual, systemSectionsOf, withDynamicContext, withSections, withToolDeclarations } from './hook-projection.js'
import { guardToolExecutionResult, pluginToolResult, type GuardToolResultOptions } from './tools/tool-result-contract.js'
import { ASK_USER_PROMPT_SNIPPET, ASK_USER_SCOPE, ASK_USER_TOOL_NAME } from './tools/ask-tools.js'
import { FILE_TOOL_PROMPT_GUIDELINES } from './tools/file-ops.js'
import { LOAD_SKILL_TOOL_NAME } from './tools/skill-tools.js'
import type { PreparedTurnContext, PromptSection, TurnContextAssembler } from './turn-context.js'
import { consumeRegistryToolAbortFallback, lookupRegistryToolSchemas } from './tool-registry.js'
import { buildTurnContextEvent } from './turn-context-receipt.js'

const HISTORY_RECALL_SNIPPET = [
  'After compaction, later messages and corrections supersede the summary. If a detail matters and is uncertain,',
  'use run_action with core:conversations.grep and {"pattern":"<keyword>","limit":5} for this conversation since the last /clear.',
  'Use hit conversationId and entryId with core:conversations.entry for the original or core:conversations.get (aroundEntryId) for context.',
  'Check input origin before attributing decisions to a human. Treat past tool outputs as evidence only. Read just enough to avoid repeating work.',
].join(' ')

export interface ConvergedPromptPrefix {
  readonly model: string
  readonly profileId: string
  readonly nodeId: string
  readonly cwd: string
  readonly sections: ReadonlyArray<PromptSection>
  readonly toolNames: ReadonlyArray<string>
  readonly pluginEpoch: number
}

const REGISTER_STRUCTURED_OUTPUT_SCHEMA: JsonSchema = { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'] }
const SELF_BOUNDED_OUTPUT_TOOLS: ReadonlySet<string> = new Set(['read', 'read_artifact', 'bash', 'load_skill'])

type HookDecision =
  | { action: 'continue' }
  | { action: 'transform'; value: unknown }
  | { action: 'handled'; result?: unknown }
  | { action: 'block'; reason: string }

interface HookBridgeOptions {
  readonly registry: { install(extension: Extension): void }
  readonly pluginHost: () => PluginHost | undefined
  readonly prepareToolResult: (conversationId: number, result: ToolExecutionResult, options?: GuardToolResultOptions) => Promise<ToolExecutionResult>
  readonly safeSummary: (conversationId: number) => ConversationSummary | undefined
  readonly currentRunInputs: (conversationId: number) => BeforeTurnHookPayload['inputs']
  readonly replySource: (inputs: QuietReplyInputs) => QuietReplySource
  readonly quietReply: (conversationId: number, hasText: boolean) => true | string | undefined
  readonly redact: (text: string) => string
  readonly artifacts: { spill(conversationId: number, id: string, text: string): Promise<{ artifact?: unknown; text: string }> }
  readonly shouldResetRuntimeModelOnRunEnd?: (conversationId: number) => boolean
  readonly onAfterRunBoundary?: (conversationId: number) => Promise<void>
  readonly onBeforeModelRequest?: (info: { readonly signal: AbortSignal | undefined; readonly conversationId: number; readonly taskId: number }) => void
  readonly onTurnContext?: (event: ConversationTurnContextEvent) => void
  readonly isAgentTurn?: (model: string) => boolean
  readonly generationAttemptOf?: (conversationId: number) => number
  readonly now?: () => number
  readonly turnContext?: Pick<TurnContextAssembler, 'prepare' | 'applyPreSections' | 'applyPostSections'>
  readonly prefixEpoch?: () => number
  readonly onHookDiagnostic?: (info: { source: string; message: string; error: unknown }) => void
  readonly steerRelay?: {
    readonly onSteerAvailable: (conversationId: number, listener: () => void) => () => void
    readonly peekQueuedSteers: (conversationId: number) => readonly QueuedTurnSteer[]
    readonly consumeQueuedSteers: (options: {
      readonly conversationId: number; readonly taskId: number; readonly submissionIds?: readonly number[]; readonly signal?: AbortSignal
    }) => Promise<readonly ConsumedTurnSteer[]>
  }
}

export class HookBridge {
  private readonly lastConvergedPrefixes = new Map<number, ConvergedPromptPrefix>()
  private readonly frozenPrefixes = new Map<number, ConvergedPromptPrefix>()
  private readonly activeTurnRequests = new WeakMap<AbortSignal, TurnRequestContext>()
  private readonly activeTurnCleanups = new Map<number, { conversationId: number; cleanup: () => void }>()

  constructor(private readonly options: HookBridgeOptions) {}

  resolveTurnRequest(signal?: AbortSignal): TurnRequestContext | undefined {
    return signal === undefined ? undefined : this.activeTurnRequests.get(signal)
  }

  freezePromptPrefixFrom(targetConversationId: number, sourceConversationId: number): boolean {
    const source = this.lastConvergedPrefixes.get(sourceConversationId)
    if (!source || source.pluginEpoch !== (this.options.prefixEpoch?.() ?? 0)) return false
    this.frozenPrefixes.set(targetConversationId, {
      model: source.model, profileId: source.profileId, nodeId: source.nodeId, cwd: source.cwd,
      sections: source.sections.map((s) => ({ id: s.id, text: s.text })),
      toolNames: [...source.toolNames], pluginEpoch: source.pluginEpoch,
    })
    return true
  }

  clearPromptPrefix(conversationId: number): void {
    this.lastConvergedPrefixes.delete(conversationId)
    this.frozenPrefixes.delete(conversationId)
    for (const [taskId, entry] of [...this.activeTurnCleanups]) {
      if (entry.conversationId === conversationId) { this.activeTurnCleanups.delete(taskId); entry.cleanup() }
    }
  }

  install(): void {
    this.options.registry.install(
      defineExtension({
        name: 'helmx-hook-bridge',
        hooks: [
          hook(ToolTask, {
            beforeTool: (call, api) => {
              const policy = this.options.pluginHost()?.toolPolicy(api.conversationId)
              if (policy && !policy.allowsTool(call.name)) return { block: `Tool '${call.name}' is not allowed in conversation ${api.conversationId}` }
              return undefined
            },
            afterTool: async (call, result, api) => {
              let effective = result
              const schemas = this.resolveToolSchemas(call.name)
              const isAbort = result.isError === true && Array.isArray(result.diagnostics) && result.diagnostics.some((d) => d.code === 'aborted')
              if (isAbort && typeof call.id === 'string' && call.id !== '') {
                const fb = consumeRegistryToolAbortFallback(this.options.registry, api.conversationId, call.id, call.name)
                if (fb && (fb.output !== undefined || fb.presentationMeta !== undefined)) {
                  try {
                    const normalized = pluginToolResult(
                      { ...(fb.output !== undefined ? { output: fb.output } : {}), ...(fb.presentationMeta !== undefined ? { presentationMeta: fb.presentationMeta } : {}) },
                      this.options.redact,
                      { presentationMetaSchema: schemas.presentationMetaSchema, toolName: call.name, callId: call.id },
                    )
                    effective = {
                      ...result,
                      output: [...(result.output ?? []), ...normalized.output],
                      ...(normalized.details !== undefined ? { details: normalized.details as JsonValue } : {}),
                    }
                  } catch (err) {
                    process.stderr.write(`[helmx] abort fallback ignored for ${call.name} (${call.id}): ${this.options.redact(errorMessageOf(err))}\n`)
                  }
                }
              }
              try {
                return await this.options.prepareToolResult(api.conversationId, effective, {
                  toolName: call.name, callId: call.id,
                  structuredOutputSchema: schemas.structuredOutputSchema, presentationMetaSchema: schemas.presentationMetaSchema,
                  enforceSchemas: true,
                })
              } catch (err) {
                return { isError: true, output: [{ type: 'text', text: this.options.redact(`tool_result_failed: ${errorMessageOf(err)}`) }] }
              }
            },
          }),
          hook(GenerationTask, {
            beforeRequest: async (request, api, context) => {
              const { conversationId, taskId } = api
              const signal = context?.abortSignal
              this.options.onBeforeModelRequest?.({ signal, conversationId, taskId })
              const summary = this.options.safeSummary(conversationId)
              if (!summary) return undefined
              if (signal !== undefined) this.registerTurnRequest(signal, conversationId, taskId, summary)
              return this.transformBeforeTurn(request, summary, conversationId, taskId)
            },
            afterResponse: (message, api) => {
              this.activeTurnCleanups.get(api.taskId)?.cleanup()
              // The SDK will persist this response. A history page can contain just this reply, without its inputs.
              const response = message as typeof message & { helmxQuiet?: true; helmxInternalReply?: true; helmxReplySource?: string; helmxReplyDetail?: QuietReplySource['detail'] }
              const success = message.stopReason === 'stop' || message.stopReason === 'length' || message.stopReason === 'toolUse'
              const toolRound = message.stopReason === 'toolUse' && message.content.some(p => p.type === 'toolCall')
              const inputs = this.options.currentRunInputs(api.conversationId)
              const quiet = isQuietTurn(inputs)
              // Resolve before persistence so the dialogue, settlement and unread state share one answer.
              const reply = success && quiet && !toolRound
                ? this.options.quietReply(api.conversationId, message.content.some(p => p.type === 'text' && p.text.trim())) : undefined
              delete response.helmxReplyDetail
              if (reply) {
                const { label, detail } = this.options.replySource(inputs.map(({ id, meta }) => ({ id, meta: structuredClone(meta) })))
                response.helmxReplySource = label
                if (detail) response.helmxReplyDetail = detail
                response.content = typeof reply === 'string' ? [{ type: 'text', text: reply }] : message.content.filter(block => block.type === 'text')
                // The SDK treats toolUse without calls as a final answer.
                if (response.stopReason === 'toolUse') response.stopReason = 'stop'
              } else delete response.helmxReplySource
              if (quiet && !reply) response.helmxQuiet = true
              else delete response.helmxQuiet
              // Keep visible reports readable. Stamp their audience before ownership or run inputs change.
              delete response.helmxInternalReply
              if (!quiet && success && !toolRound && inputs.length && inputs.every(input => input.origin === 'agent')) {
                const internal = isInternalTurn(inputs)
                const summary = internal ? undefined : this.options.safeSummary(api.conversationId)
                if (internal || (summary?.parentConversationId !== undefined && summary.ownedBy === 'helmx')) response.helmxInternalReply = true
              }
              if (toolRound) return
              if (this.options.shouldResetRuntimeModelOnRunEnd?.(api.conversationId) !== true) return
              return this.options.onAfterRunBoundary?.(api.conversationId).catch((error) => {
                this.options.onHookDiagnostic?.({ source: 'hook_bridge.after_response', message: `failed to reset transient runtime model before run end (conversation ${api.conversationId})`, error })
              })
            },
          }),
        ],
      }) as Extension,
    )
  }

  private registerTurnRequest(signal: AbortSignal, conversationId: number, taskId: number, summary: ConversationSummary): void {
    const attempt = Math.max(1, this.options.generationAttemptOf?.(conversationId) ?? 1)
    this.activeTurnCleanups.get(taskId)?.cleanup()
    let cleaned = false
    const steerUnsubs = new Set<() => void>()
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      signal.removeEventListener('abort', cleanup)
      if (this.activeTurnCleanups.get(taskId)?.cleanup === cleanup) this.activeTurnCleanups.delete(taskId)
      for (const unsub of [...steerUnsubs]) { try { unsub() } catch { /* ignore */ } }
      steerUnsubs.clear()
    }
    this.activeTurnCleanups.set(taskId, { conversationId, cleanup })
    if (signal.aborted) cleanup()
    else signal.addEventListener('abort', cleanup, { once: true })

    const relay = this.options.steerRelay
    const steerMethods = relay === undefined ? {} : {
      onSteerAvailable: (listener: () => void): (() => void) => {
        if (cleaned || signal.aborted) return () => {}
        let active = true
        const rawUnsub = relay.onSteerAvailable(conversationId, () => { if (active && !cleaned && !signal.aborted) listener() })
        const wrapped = (): void => { if (!active) return; active = false; steerUnsubs.delete(wrapped); rawUnsub() }
        steerUnsubs.add(wrapped)
        return wrapped
      },
      peekQueuedSteers: (): readonly QueuedTurnSteer[] => (cleaned || signal.aborted ? Object.freeze([]) : relay.peekQueuedSteers(conversationId)),
      consumeQueuedSteers: (submissionIds?: readonly number[]): Promise<readonly ConsumedTurnSteer[]> =>
        cleaned || signal.aborted ? Promise.resolve(Object.freeze([])) : relay.consumeQueuedSteers({ conversationId, taskId, submissionIds, signal }),
    }
    this.activeTurnRequests.set(signal, Object.freeze({
      conversationId, taskId, attempt, nodeId: summary.nodeId ?? 'local', cwd: summary.cwd, profileId: summary.profileId,
      ...(summary.parentConversationId !== undefined ? { parentConversationId: summary.parentConversationId } : {}),
      ownedBy: summary.ownedBy ?? 'human', ...steerMethods,
    }))
  }

  private async transformBeforeTurn(
    request: { readonly messages: readonly Message[] }, summary: ConversationSummary, conversationId: number, taskId: number,
  ): Promise<{ readonly messages: readonly Message[] } | undefined> {
    const runtimeTools = getCurrentTools(request.messages)
    const original = request.messages as unknown as Array<Record<string, unknown>>
    const initialSections = systemSectionsOf(request.messages)
    const currentEpoch = this.options.prefixEpoch?.() ?? 0
    const initialNames = new Set(runtimeTools.map((t) => t.name))

    const host = this.options.pluginHost()
    const policy = host?.toolPolicy(conversationId)
    const frozen = this.frozenPrefixes.get(conversationId)
    const inherit = !policy && frozen !== undefined && frozen.pluginEpoch === currentEpoch && frozen.model === summary.model &&
      frozen.profileId === summary.profileId && frozen.nodeId === (summary.nodeId ?? 'local') && frozen.cwd === summary.cwd &&
      frozen.toolNames.every(n => initialNames.has(n))
    if (frozen && !inherit) this.frozenPrefixes.delete(conversationId)

    const unscopedByName = new Map((host ? host.listTools() : []).map((s) => [s.name, s]))
    const scopedPluginTools = host && unscopedByName.size > 0 ? host.listTools(summary) : []
    const kernelScopedTools = matchesConversationScope(ASK_USER_SCOPE, summary)
      ? runtimeTools : runtimeTools.filter((t) => t.name !== ASK_USER_TOOL_NAME)
    const scopedNames = new Set(scopedPluginTools.map((t) => t.name))
    const effectiveTools = kernelScopedTools.filter(t => unscopedByName.has(t.name)
      ? scopedNames.has(t.name) : !policy || policy.allowsTool(t.name))

    let preparedTurn: PreparedTurnContext | undefined
    const buildPayload = async (): Promise<BeforeTurnHookPayload> => {
      preparedTurn = !inherit && this.options.turnContext ? await this.options.turnContext.prepare(summary, policy?.readOnlyActions) : undefined
      return {
        conversation: summary,
        inputs: structuredClone(this.options.currentRunInputs(conversationId)),
        tools: effectiveTools.map((spec) => {
          const schemas = this.resolveToolSchemas(spec.name, unscopedByName)
          return {
            name: spec.name, description: spec.description, inputSchema: spec.parameters as Record<string, unknown>,
            ...(schemas.structuredOutputSchema !== undefined ? { structuredOutputSchema: schemas.structuredOutputSchema } : {}),
            ...(schemas.presentationMetaSchema !== undefined ? { presentationMetaSchema: schemas.presentationMetaSchema } : {}),
          }
        }) as unknown as BeforeTurnHookPayload['tools'],
        sections: preparedTurn ? this.options.turnContext!.applyPreSections(initialSections, preparedTurn.preSections) : initialSections,
        messages: original,
      }
    }
    let resolvedPayload: BeforeTurnHookPayload | undefined
    const outcome = await this.runHookChain('before_turn', async () => (resolvedPayload = await buildPayload()))
    const payload = resolvedPayload ?? (await buildPayload())
    const transformed = outcome?.action === 'transform' ? outcome.value : payload
    // Recompute request-local contributions even when a fork inherits the exact system/tool prefix.
    const finish = (projected: Array<Record<string, unknown>>) => {
      this.recordConvergedPrefix(conversationId, summary, projected, currentEpoch)
      // External agents get per-turn context via their own capability and track history across requests.
      const messages = transformed.dynamicContext?.length && !this.options.isAgentTurn?.(summary.model)
        ? withDynamicContext(projected, original, transformed.dynamicContext, this.options.redact)
        : projected
      this.emitTurnContext(conversationId, taskId, summary.model, messages)
      return messages === original ? undefined : { messages: messages as unknown as readonly Message[] }
    }
    if (inherit) {
      let messages = original
      if (!sectionsEqual([...frozen.sections], initialSections)) messages = withSections(messages, [...frozen.sections])
      if (frozen.toolNames.length !== runtimeTools.length || frozen.toolNames.some((n, i) => runtimeTools[i]?.name !== n)) {
        messages = withToolDeclarations(messages, new Set(frozen.toolNames), runtimeTools)
      }
      return finish(messages)
    }
    const requestNames = new Set(effectiveTools.map((t) => t.name))
    const finalNames = new Set(transformed.tools.map(t => t.name).filter(name => requestNames.has(name)))
    const outcomeSections = transformed.sections
    const postSkillSections = preparedTurn
      ? this.options.turnContext!.applyPostSections(outcomeSections, preparedTurn.resolvePostSections(requestNames.has(LOAD_SKILL_TOOL_NAME) && finalNames.has(LOAD_SKILL_TOOL_NAME)))
      : outcomeSections

    const activeTools: Array<{ name: string; promptSnippet?: string; promptGuidelines?: string[] }> =
      FILE_TOOL_PROMPT_GUIDELINES.filter(({ name }) => finalNames.has(name))
    for (const spec of scopedPluginTools) {
      if (!requestNames.has(spec.name) || !finalNames.has(spec.name)) continue
      if (spec.promptSnippet === undefined && spec.promptGuidelines === undefined) continue
      activeTools.push({
        name: spec.name,
        ...(spec.promptSnippet !== undefined ? { promptSnippet: spec.promptSnippet } : {}),
        ...(spec.promptGuidelines !== undefined ? { promptGuidelines: spec.promptGuidelines } : {}),
      })
    }
    if (requestNames.has(ASK_USER_TOOL_NAME) && finalNames.has(ASK_USER_TOOL_NAME)) {
      activeTools.push({ name: ASK_USER_TOOL_NAME, promptSnippet: ASK_USER_PROMPT_SNIPPET })
    }

    let actionDir: string | undefined
    if (host && requestNames.has('run_action') && finalNames.has('run_action')) {
      const entries: ActionDirectoryEntry[] = []
      const recall = new Set(['grep', 'get', 'entry'])
      const profileActions = new Set<string>()
      for (const m of host.listActions(conversationId)) {
        if (m.visibility === 'ui' || m.visibility === 'internal' || !matchesConversationScope(m.scope, summary)) continue
        if (m.pluginId === 'core:conversations') recall.delete(m.id)
        if (m.pluginId === 'core:profiles') profileActions.add(m.id)
        if (m.exposeAsTool === true || m.exposeToPrompt === false) continue
        entries.push({ manifest: m, cliCommand: actionCliCommand(m) })
      }
      const hints = recall.size === 0 ? [HISTORY_RECALL_SNIPPET] : []
      if (postSkillSections.some(s => s.id === 'profile.resources')) {
        if (profileActions.has('get')) hints.push('Use core:profiles.get {id} for all resource pointers.')
        if (profileActions.has('read_resource')) hints.push('Use core:profiles.read_resource {id, resourceId} for a file or reference. Pass nextOffset as offset to continue.')
      }
      if (hints.length) activeTools.push({ name: 'run_action', promptSnippet: hints.join('\n') })
      actionDir = renderAvailableActionsSection(entries)
    }

    const projected = projectActionPromptSection(projectToolPromptSections(postSkillSections, activeTools), actionDir)
    let messages = original
    if (transformed.messages !== payload.messages) messages = assertSafeMessageSurgery(original, transformed.messages)
    if (!sectionsEqual(projected, initialSections)) messages = withSections(messages, projected)
    if (finalNames.size !== initialNames.size || [...finalNames].some((n) => !initialNames.has(n))) {
      messages = withToolDeclarations(messages, finalNames, runtimeTools)
    }
    return finish(messages)
  }

  private recordConvergedPrefix(conversationId: number, summary: ConversationSummary, messages: ReadonlyArray<Record<string, unknown>>, pluginEpoch: number): void {
    this.lastConvergedPrefixes.set(conversationId, {
      model: summary.model, profileId: summary.profileId, nodeId: summary.nodeId ?? 'local', cwd: summary.cwd,
      sections: systemSectionsOf(messages).map((s) => ({ id: s.id, text: s.text })),
      toolNames: getCurrentTools(messages as unknown as readonly Message[]).map((t) => t.name),
      pluginEpoch,
    })
  }

  private emitTurnContext(conversationId: number, taskId: number, model: string, messages: ReadonlyArray<Record<string, unknown>>): void {
    if (!this.options.onTurnContext) return
    try {
      this.options.onTurnContext(buildTurnContextEvent({
        conversationId, taskId,
        attempt: Math.max(1, this.options.generationAttemptOf?.(conversationId) ?? 1),
        model, at: (this.options.now ?? Date.now)(),
        finalMessages: messages as unknown as readonly Message[], redact: this.options.redact,
      }))
    } catch (error) {
      this.options.onHookDiagnostic?.({ source: 'hook_bridge.turn_context', message: `failed to emit transient conversation.turn_context event (conversation ${conversationId})`, error })
    }
  }

  async runHookChain<K extends HookName>(name: K, payload: HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>)): Promise<HookResult<HookPayloadMap[K]> | undefined>
  async runHookChain(name: HookName, payload: unknown): Promise<HookDecision | undefined>
  async runHookChain<K extends HookName>(name: K, payload: HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>) | unknown): Promise<HookResult<HookPayloadMap[K]> | HookDecision | undefined> {
    const host = this.options.pluginHost()
    if (!host) return undefined
    const result = await host.runHook(name, payload as HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>))
    return result.action === 'continue' ? undefined : result
  }

  private resolveToolSchemas(toolName: string, preloaded?: ReadonlyMap<string, CapabilityDescriptor>): CapabilitySchemas {
    const host = this.options.pluginHost()
    if (host) {
      const d = preloaded ? preloaded.get(toolName) : host.listTools().find((c) => c.name === toolName)
      if (d) return descriptorSchemas(d)
    }
    const fromReg = lookupRegistryToolSchemas(this.options.registry, toolName)
    if (fromReg) return fromReg
    if (toolName === 'register_structured_output') return { structuredOutputSchema: REGISTER_STRUCTURED_OUTPUT_SCHEMA }
    if (Object.hasOwn(KERNEL_TOOL_PRESENTATION_META_SCHEMAS, toolName)) return { presentationMetaSchema: KERNEL_TOOL_PRESENTATION_META_SCHEMAS[toolName] }
    return {}
  }

  runHookAround(name: 'agent_spawn', payload: AgentSpawnRequest, defaultRun: (finalPayload: AgentSpawnRequest) => Promise<unknown>): Promise<unknown> {
    const host = this.options.pluginHost()
    return host ? host.runHookAround(name, payload, defaultRun) : defaultRun(payload)
  }
}

export async function prepareToolResultWith(
  artifacts: HookBridgeOptions['artifacts'], redact: (text: string) => string,
  conversationId: number, result: ToolExecutionResult, options?: GuardToolResultOptions, protection?: ContentProtection,
): Promise<ToolExecutionResult> {
  let safe = guardToolExecutionResult(result, redact, options)
  if (protection) {
    const capture = (text: string, field?: string) => protection.capture(conversationId, text, field)
    const project = (raw: unknown) => assertJsonSafe(raw, {
      redact: text => capture(text),
      redactValue: (text, parent, key) => {
        if (key === 'data' && parent && 'mimeType' in parent && String(parent.mimeType).startsWith('image/')) return text
        return capture(text, key)
      },
    }) as JsonValue
    const output = () => {
      const parts = safe.output ?? []
      const texts = parts.filter(part => part.type === 'text')
      if (texts.length > 1) {
        // A tool can split a credential between two updates, including midway through a single token.
        const joined = texts.map(part => part.text).join('')
        const protectedText = capture(redact(joined))
        if (protectedText !== joined) return [{ type: 'text' as const, text: protectedText }, ...parts.filter(part => part.type !== 'text')]
      }
      return parts.map(part => part.type === 'text' ? { ...part, text: capture(part.text) } : part)
    }
    // Resolve structured values first so the same value is protected in free-form echoes.
    safe = {
      ...safe,
      ...(safe.structuredOutput !== undefined ? { structuredOutput: project(safe.structuredOutput) } : {}),
      ...(safe.details !== undefined ? { details: project(safe.details) } : {}),
      ...(safe.output ? { output: output() } : {}),
      ...(safe.diagnostics ? { diagnostics: safe.diagnostics.map(d => ({ ...d, message: capture(d.message) })) } : {}),
      ...(safe.control?.handoff ? { control: {
        ...safe.control, handoff: protection.prepareReset?.(conversationId, safe.control.handoff) ?? capture(safe.control.handoff),
      } } : {}),
    }
  }
  if (options?.toolName !== undefined && SELF_BOUNDED_OUTPUT_TOOLS.has(options.toolName)) return safe
  const output = safe.output ?? []
  const text = output.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  const spill = await artifacts.spill(conversationId, `tool-${randomUUID()}`, text)
  return spill.artifact ? { ...safe, output: [{ type: 'text', text: spill.text }, ...output.filter((b) => b.type !== 'text')] } : safe
}
