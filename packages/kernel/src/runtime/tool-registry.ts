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
  KERNEL_TOOL_PRESENTATION_META_SCHEMAS,
  type ConversationSummary,
  type JsonSchema,
  type PluginToolAbortFallback,
  type PluginToolContext,
} from '@helmx/protocol'
import { descriptorSchemas, type CapabilityDescriptor, type CapabilitySchemas, type PluginHost } from '../plugins/index.js'
import type { AskService } from './asks.js'
import { createRunActionTool } from './kernel-tools.js'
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
import { actionToolResult, pluginToolResult, type ActionToolResultOptions } from './tools/tool-result-contract.js'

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

type AbortFallbacks = Map<string, { toolName: string; fallback: PluginToolAbortFallback }>
const registries = new WeakMap<object, { tools: RuntimeToolRegistry; fallbacks: AbortFallbacks }>()
const abortFallbackKey = (conversationId: number, callId: string): string => `${conversationId}\u0000${callId}`

export function consumeRegistryToolAbortFallback(
  registry: object,
  conversationId: number,
  callId: string,
  toolName: string,
): PluginToolAbortFallback | undefined {
  const map = registries.get(registry)?.fallbacks
  const key = abortFallbackKey(conversationId, callId)
  if (!map) return undefined
  const entry = map.get(key)
  if (!entry || entry.toolName !== toolName) return undefined
  map.delete(key)
  return entry.fallback
}

export function clearRegistryToolAbortFallbacks(registry: object): void {
  registries.get(registry)?.fallbacks.clear()
}

export function lookupRegistryToolSchemas(registry: object, toolName: string): CapabilitySchemas | undefined {
  return registries.get(registry)?.tools.getToolSchemas(toolName)
}

export class RuntimeToolRegistry {
  private readonly kernelToolSchemas = new Map<string, CapabilitySchemas>()
  private readonly actionPresentations = new Map<string, ActionToolResultOptions>()
  private readonly pluginToolSchemas = new Map<string, CapabilitySchemas>()

  constructor(private readonly options: RuntimeToolRegistryOptions) {
    // Reinstalling tools must not lose abort results still awaiting afterTool.
    const fallbacks = registries.get(options.registry)?.fallbacks ?? new Map()
    registries.set(options.registry, { tools: this, fallbacks })
  }

  getToolSchemas(toolName: string): CapabilitySchemas | undefined {
    return this.pluginToolSchemas.get(toolName) ?? this.kernelToolSchemas.get(toolName)
  }

  installKernelTools(): void {
    const { registry, toolDeps, isArtifactAuthorized } = this.options
    const kernelTools: ToolRegistration[] = [
      wrapToolRegistration(createBashTool(toolDeps)),
      wrapToolRegistration(createReadTool(toolDeps)),
      wrapToolRegistration(createWriteTool(toolDeps)),
      wrapToolRegistration(createEditTool(toolDeps)),
      wrapToolRegistration(createReadArtifactTool(toolDeps, isArtifactAuthorized)),
      wrapToolRegistration(createRegisterArtifactTool(toolDeps)),
      wrapToolRegistration(createRunActionTool({ ...this.options, actionPresentation: id => this.actionPresentations.get(id) })),
      wrapToolRegistration(createAskUserTool(this.options)),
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

  installPluginTools(specs?: CapabilityDescriptor[]): void {
    const { registry, getPluginHost, redact, toolDeps } = this.options
    const host = getPluginHost()
    if (!host) return
    const { fallbacks } = registries.get(registry)!
    this.pluginToolSchemas.clear()
    this.actionPresentations.clear()
    const tools = (specs ?? host.listTools()).map((spec) => {
      const schemas = descriptorSchemas(spec)
      this.pluginToolSchemas.set(spec.name, schemas)
      if (spec.sourceKind === 'action' && spec.qualifiedId && spec.projectPresentationMeta) {
        // The meta-tool keeps the original action JSON as text, even for aliases with a custom formatter.
        this.actionPresentations.set(spec.qualifiedId, {
          toolName: spec.qualifiedId, presentationMetaSchema: spec.presentationMetaSchema, projectPresentationMeta: spec.projectPresentationMeta,
        })
      }
      return wrapToolRegistration(defineTool({
        name: spec.name,
        description: spec.description,
        parameters: (spec.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
        ...(spec.structuredOutputSchema !== undefined ? { structuredOutputSchema: spec.structuredOutputSchema } : {}),
        ...(spec.sourceKind === 'tool' ? { outputLimits: { retain: 'tail' as const } } : {}),
        ...(spec.replay !== undefined ? { replay: spec.replay } : {}),
        async execute(args: unknown, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
          const { conversationId } = api
          const callId = typeof api.callId === 'string' && api.callId ? api.callId : undefined
          const key = callId && abortFallbackKey(conversationId, callId)
          try {
            const call: PluginToolContext = { conversationId, ...(callId ? { callId } : {}), signal: context.abortSignal }
            if (key) {
              call.setAbortFallback = (fallback) => {
                if (fallback === undefined) fallbacks.delete(key)
                else fallbacks.set(key, { toolName: spec.name, fallback })
              }
            }
            if (typeof api.output === 'function' && toolDeps.createStreamingRedactor) {
              // Keep incomplete credentials private to this attempt. The explicit final output is redacted separately.
              const stream = toolDeps.createStreamingRedactor()
              call.onUpdate = (partial) => {
                // Arbitrary patterns can span updates. Only publish the protected final output in this mode.
                if (context.abortSignal?.aborted || toolDeps.contentProtection?.()) return
                const text = typeof partial.output === 'string' ? partial.output : partial.output.map((b) => b.text).join('')
                const safe = stream.push(text)
                if (!safe) return
                try { api.output(safe) }
                catch (err) { if (!(err instanceof Error && err.message.includes('has settled'))) throw err }
              }
            }
            const result = await host.executeTool(spec.name, args, call)
            const schemaOpts = { ...schemas, toolName: spec.name, callId }
            return (spec.sourceKind === 'action'
              ? actionToolResult(result, args, redact, { ...schemaOpts, projectPresentationMeta: spec.projectPresentationMeta, formatOutput: spec.formatOutput })
              : pluginToolResult(result, redact, schemaOpts)) as ToolExecutionResult
          } finally {
            if (key && !context.abortSignal?.aborted) fallbacks.delete(key)
          }
        },
      }))
    })
    registry.install(defineExtension({ name: 'helmx-plugins', tools }))
  }

  refreshPluginTools(): void {
    this.installPluginTools()
  }
}
