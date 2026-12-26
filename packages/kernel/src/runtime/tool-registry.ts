/**
 * Runtime tool installer: registers and hot-swaps kernel tools (`helmx-core`) and plugin-derived tools (`helmx-plugins`).
 */
import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  KERNEL_TOOL_PRESENTATION_META_SCHEMAS,
  matchesConversationScope,
  type ConversationActionGuardCapability,
  type ConversationSummary,
  type JsonSchema,
  type PluginToolAbortFallback,
  type PluginToolContext,
} from '@helmx/protocol'
import { descriptorSchemas, type CapabilityDescriptor, type CapabilitySchemas, type PluginHost } from '../plugins/index.js'
import { compactActionSignature } from './action-prompts.js'
import type { AskService } from './asks.js'
import { createRunActionTool, type KernelToolHost } from './kernel-tools.js'
import { throwIfToolAborted, type HelmxToolDeps } from './tool-deps.js'
import {
  createAskUserTool,
  createBashTool,
  createEditTool,
  createLoadSkillTool,
  createReadArtifactTool,
  createReadTool,
  createRegisterArtifactTool,
  createWriteTool,
} from './tools.js'
import { actionToolResult, pluginToolResult } from './tools/tool-result-contract.js'

export type PluginHostToolTarget = Pick<PluginHost, 'invokeAction' | 'executeTool' | 'listTools' | 'listActions'> &
  Partial<Pick<PluginHost, 'prepareAction' | 'consumeCapability'>>

interface RuntimeToolRegistryOptions {
  readonly registry: { install(extension: Extension): void }
  readonly toolDeps: HelmxToolDeps
  readonly getPluginHost: () => PluginHostToolTarget | undefined
  readonly isArtifactAuthorized: (conversationId: number, artifactConversationId: number) => boolean
  readonly redact: (text: string) => string
  readonly getConversation: (conversationId: number) => ConversationSummary
  readonly asks?: Pick<AskService, 'createAsk' | 'cancelAsk'>
}

const MAX_DISCOVER_DESCRIPTION_CHARS = 34
const MAX_DISCOVER_PARAM_SUMMARY_CHARS = 62

function compactDiscoverDescription(description: string): string {
  const norm = description.replaceAll(/\s+/g, ' ').trim()
  if (norm.length <= MAX_DISCOVER_DESCRIPTION_CHARS) return norm
  const slice = norm.slice(0, MAX_DISCOVER_DESCRIPTION_CHARS - 1)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(MAX_DISCOVER_DESCRIPTION_CHARS * 0.6) ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[.,;:\s]+$/, '')}…`
}

function compactDiscoverParameterSummary(summary: string): string {
  if (summary.length <= MAX_DISCOVER_PARAM_SUMMARY_CHARS) return summary
  const suffix = ', … (describe)'
  const budget = MAX_DISCOVER_PARAM_SUMMARY_CHARS - suffix.length
  const slice = summary.slice(0, budget)
  const lastComma = slice.lastIndexOf(', ')
  return `${lastComma >= Math.floor(budget * 0.4) ? slice.slice(0, lastComma) : slice.trimEnd()}${suffix}`
}

export function wrapToolExecute<TArgs, TApi extends { callId?: string }, TContext extends { abortSignal?: AbortSignal }, TResult>(
  execute: (args: TArgs, api: TApi, context: TContext) => Promise<TResult>,
): (args: TArgs, api: TApi, context: TContext) => Promise<TResult> {
  return async (args, api, context) => {
    const result = await execute(args, api, context)
    throwIfToolAborted(context?.abortSignal)
    return result
  }
}

function wrapToolRegistration<TParameters extends object, TDetails extends JsonValue>(
  tool: ToolRegistration<TParameters, TDetails>,
): ToolRegistration {
  return { ...tool, execute: wrapToolExecute(tool.execute.bind(tool)) } as unknown as ToolRegistration
}

const registryToolSchemas = new WeakMap<object, { readonly kernel: Map<string, CapabilitySchemas>; readonly plugin: Map<string, CapabilitySchemas> }>()
const registryAbortFallbacks = new WeakMap<object, Map<string, { readonly toolName: string; readonly fallback: PluginToolAbortFallback }>>()
const abortFallbackKey = (conversationId: number, callId: string): string => `${conversationId}\u0000${callId}`

export function consumeRegistryToolAbortFallback(
  registry: object,
  conversationId: number,
  callId: string,
  toolName: string,
): PluginToolAbortFallback | undefined {
  const map = registryAbortFallbacks.get(registry)
  const key = abortFallbackKey(conversationId, callId)
  const entry = map?.get(key)
  if (!entry || entry.toolName !== toolName) return undefined
  map!.delete(key)
  return entry.fallback
}

export function clearRegistryToolAbortFallbacks(registry: object): void {
  registryAbortFallbacks.get(registry)?.clear()
}

export function lookupRegistryToolSchemas(registry: object, toolName: string): CapabilitySchemas | undefined {
  const maps = registryToolSchemas.get(registry)
  return maps ? (maps.plugin.get(toolName) ?? maps.kernel.get(toolName)) : undefined
}

export class RuntimeToolRegistry {
  private readonly kernelToolSchemas = new Map<string, CapabilitySchemas>()
  private readonly pluginToolSchemas = new Map<string, CapabilitySchemas>()

  constructor(private readonly options: RuntimeToolRegistryOptions) {
    registryToolSchemas.set(options.registry, { kernel: this.kernelToolSchemas, plugin: this.pluginToolSchemas })
    if (!registryAbortFallbacks.has(options.registry)) registryAbortFallbacks.set(options.registry, new Map())
  }

  getToolSchemas(toolName: string): CapabilitySchemas | undefined {
    return this.pluginToolSchemas.get(toolName) ?? this.kernelToolSchemas.get(toolName)
  }

  private requirePluginHost(): PluginHostToolTarget {
    const host = this.options.getPluginHost()
    if (!host) throw new HelmxError('runtime_not_initialized', 'plugin host not initialized', 503)
    return host
  }

  installKernelTools(): void {
    const { registry, toolDeps, isArtifactAuthorized, redact, getConversation } = this.options
    const toolHost: KernelToolHost = {
      invokePluginAction: async (pluginId, actionId, input, context) => {
        const host = this.requirePluginHost()
        const guards = host.consumeCapability?.<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID) ?? []
        if (guards.length > 0) {
          const idempotent = typeof host.prepareAction === 'function'
            ? host.prepareAction(pluginId, actionId, input, context, { surface: 'run_action' }).idempotent === true
            : host.listActions().find((a) => a.pluginId === pluginId && a.id === actionId)?.idempotent === true
          for (const provider of guards) {
            provider.impl?.assertActionAllowed?.({ conversationId: context.conversationId, pluginId, actionId, idempotent, surface: 'run_action' })
          }
        }
        return host.invokeAction(pluginId, actionId, input, context, { surface: 'run_action' })
      },
      describePluginAction: async (pluginId, actionId, context) => {
        const manifest = this.requirePluginHost().listActions().find((i) => i.pluginId === pluginId && i.id === actionId)
        if (!manifest) throw new HelmxError('unknown_action', `Plugin '${pluginId}' does not declare action '${actionId}' (or is disabled)`, 404, { pluginId, actionId })
        if (manifest.visibility === 'ui' || manifest.visibility === 'internal') {
          throw new HelmxError('action_visibility_forbidden', `Action '${pluginId}.${actionId}' has visibility '${manifest.visibility}' and cannot be inspected via run_action`, 403, { pluginId, actionId, visibility: manifest.visibility })
        }
        if (!matchesConversationScope(manifest.scope, getConversation(context.conversationId))) {
          throw new HelmxError('conversation_scope_violation', `Action '${pluginId}.${actionId}' cannot be queried in conversation ${context.conversationId} (outside allowed scope)`, 403, { pluginId, actionId, conversationId: context.conversationId })
        }
        return manifest
      },
      listPluginActions: async (context) => {
        const conversation = getConversation(context.conversationId)
        const filter = context.pluginId
        const prefix = filter?.endsWith(':') === true
        const q = context.query?.trim().toLowerCase()
        return this.requirePluginHost()
          .listActions()
          .filter((m) => {
            if (m.visibility === 'ui' || m.visibility === 'internal') return false
            if (filter !== undefined && !(prefix ? m.pluginId.startsWith(filter) : m.pluginId === filter)) return false
            if (!matchesConversationScope(m.scope, conversation)) return false
            if (q && !`${m.pluginId}.${m.id}\n${m.toolName ?? ''}\n${m.description}`.toLowerCase().includes(q)) return false
            return true
          })
          .sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map((m) => ({
            actionId: `${m.pluginId}.${m.id}`,
            description: compactDiscoverDescription(redact(m.description)),
            // Keep the full unfiltered catalog inline. Narrow queries also show the parameter summary.
            ...(filter || q ? { parameterSummary: compactDiscoverParameterSummary(compactActionSignature(m.inputSchema)) } : {}),
            ...(m.idempotent ? { idempotent: true as const } : {}),
            ...(m.exposeAsTool === true && m.toolName !== undefined ? { toolName: m.toolName } : {}),
          }))
      },
      redact,
    }
    const kernelTools: ToolRegistration[] = [
      wrapToolRegistration(createBashTool(toolDeps)),
      wrapToolRegistration(createReadTool(toolDeps)),
      wrapToolRegistration(createWriteTool(toolDeps)),
      wrapToolRegistration(createEditTool(toolDeps)),
      wrapToolRegistration(createReadArtifactTool(toolDeps, isArtifactAuthorized)),
      wrapToolRegistration(createRegisterArtifactTool(toolDeps)),
      wrapToolRegistration(createRunActionTool(toolHost)),
      wrapToolRegistration(createAskUserTool({ asks: this.options.asks, getConversation, redact })),
      wrapToolRegistration(createLoadSkillTool(toolDeps)),
    ]
    this.kernelToolSchemas.clear()
    for (const tool of kernelTools) {
      const structuredOutputSchema = tool.structuredOutputSchema as JsonSchema | undefined
      const presentationMetaSchema = Object.hasOwn(KERNEL_TOOL_PRESENTATION_META_SCHEMAS, tool.name) ? KERNEL_TOOL_PRESENTATION_META_SCHEMAS[tool.name] : undefined
      this.kernelToolSchemas.set(tool.name, descriptorSchemas({ structuredOutputSchema, presentationMetaSchema }))
    }
    registry.install(defineExtension({ name: 'helmx-core', tools: kernelTools }))
  }

  installPluginTools(specs: CapabilityDescriptor[]): void {
    const { registry, getPluginHost, redact, toolDeps } = this.options
    const host = getPluginHost()
    if (!host) return
    this.pluginToolSchemas.clear()
    for (const spec of specs) this.pluginToolSchemas.set(spec.name, descriptorSchemas(spec))
    const tools: ToolRegistration[] = specs.map((spec) =>
      wrapToolRegistration(
        defineTool({
          name: spec.name,
          description: spec.description,
          parameters: (spec.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
          ...(spec.structuredOutputSchema !== undefined ? { structuredOutputSchema: spec.structuredOutputSchema } : {}),
          // pi defaults to head retention, which freezes progress once the first window fills.
          ...(spec.sourceKind === 'tool' ? { outputLimits: { retain: 'tail' as const } } : {}),
          ...(spec.replay !== undefined ? { replay: spec.replay } : {}),
          async execute(args: unknown, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
            const { conversationId } = api
            const callId = typeof api.callId === 'string' && api.callId ? api.callId : undefined
            const key = callId && abortFallbackKey(conversationId, callId)
            const fallbacks = key ? registryAbortFallbacks.get(registry) : undefined
            try {
              const call: PluginToolContext = { conversationId, ...(callId ? { callId } : {}), signal: context.abortSignal }
              if (key && fallbacks) {
                call.setAbortFallback = (fallback) => {
                  if (fallback === undefined) fallbacks.delete(key)
                  else fallbacks.set(key, { toolName: spec.name, fallback })
                }
              }
              if (typeof api.output === 'function' && toolDeps.createStreamingRedactor) {
                // Keep incomplete credentials private to this attempt. The explicit final output is redacted separately.
                const stream = toolDeps.createStreamingRedactor()
                call.onUpdate = (partial) => {
                  if (context.abortSignal?.aborted) return
                  const text = typeof partial.output === 'string' ? partial.output : partial.output.map((b) => b.text).join('')
                  const safe = stream.push(text)
                  if (!safe) return
                  try { api.output(safe) }
                  catch (err) { if (!(err instanceof Error && err.message.includes('has settled'))) throw err }
                }
              }
              const result = await host.executeTool(spec.name, args, call)
              const schemaOpts = { ...descriptorSchemas(spec), toolName: spec.name, callId }
              return (spec.sourceKind === 'action'
                ? actionToolResult(result, args, redact, { ...schemaOpts, projectPresentationMeta: spec.projectPresentationMeta, formatOutput: spec.formatOutput })
                : pluginToolResult(result, redact, schemaOpts)) as ToolExecutionResult
            } finally {
              if (key && !context.abortSignal?.aborted) fallbacks?.delete(key)
            }
          },
        }),
      ),
    )
    registry.install(defineExtension({ name: 'helmx-plugins', tools }))
  }

  refreshPluginTools(): void {
    const host = this.options.getPluginHost()
    if (host) this.installPluginTools(host.listTools())
  }
}
