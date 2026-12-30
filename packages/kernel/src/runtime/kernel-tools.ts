/** Native discovery, inspection and invocation of registered actions. */
import { defineTool, type ToolRegistration, type ToolExecutionResult } from '@earendil-works/pi-durable'
import { bool, obj, opt, str, unsafe } from '@earendil-works/pi-schema'
import {
  errorMessageOf,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, matchesConversationScope,
  type ActionManifest, type ConversationActionGuardCapability, type ConversationSummary,
} from '@helmx/protocol'
import type { PluginHost } from '../plugins/index.js'
import { compactActionSignature } from './action-prompts.js'
import { actionToolResult } from './tools/tool-result-contract.js'
import { toolTextError } from './tools/tool-target.js'

type ActionHost = Pick<PluginHost, 'invokeAction' | 'listActions' | 'getActionPresentation'> & Partial<Pick<PluginHost, 'prepareAction' | 'consumeCapability'>>
interface ActionToolDeps {
  getPluginHost(): ActionHost | undefined
  getConversation(id: number): ConversationSummary
  redact(text: string): string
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

function isPublic(action: ActionManifest) {
  return action.visibility !== 'ui' && action.visibility !== 'internal'
}

function discover(host: ActionHost, conversation: ConversationSummary, redact: (text: string) => string, filter?: string, query?: string) {
  const prefix = filter?.endsWith(':')
  const q = query?.trim().toLowerCase()
  return host
    .listActions(conversation.id)
    .filter((m) => {
      if (!isPublic(m)) return false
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
}

const runActionParameters = obj({
  actionId: opt(str({ description: 'Action ID in pluginId.actionId format (required unless discover: true)' })),
  input: opt(unsafe<Record<string, unknown>>({ type: 'object', description: 'Action input object' })),
  describe: opt(bool({ description: 'Return full input/outputSchema without executing' })),
  discover: opt(bool({ description: 'List public actions. Filter by pluginId or query to include parameter summaries.' })),
  pluginId: opt(str({ description: 'Filter for discover: true (exact ID or prefix ending with ":")' })),
  query: opt(str({ description: 'Optional case-insensitive substring filter for discover: true (matches actionId, toolName, or description)' })),
})

/** `run_action` meta-tool: discover (`discover`), inspect (`describe`), or invoke plugin/core actions on demand. */
export function createRunActionTool({ getPluginHost, getConversation, redact }: ActionToolDeps): ToolRegistration<typeof runActionParameters> {
  return defineTool({
    name: 'run_action',
    description:
      'Discover, inspect, or invoke core:* and plugin actions. Always prefer run_action over shelling out to helmx CLI in bash whenever an action exists. When no skill in <available_skills> covers a Helmx host or plugin capability, call run_action({ discover: true, query? }) or run_action({ discover: true, pluginId? }) to discover available actions before falling back to bash; use describe: true with actionId to read full schemas, or pass actionId + input to execute.',
    parameters: runActionParameters,
    async execute(args, { conversationId }, context) {
      const fail = (message: string) => toolTextError(`run_action_failed: ${message}`)
      const success = (text: string) => ({ output: [{ type: 'text' as const, text }] })
      try {
        if (args.discover === true) {
          if (args.describe === true) return fail('discover: true cannot be combined with describe: true')
          for (const key of ['actionId', 'input'] as const) {
            if (args[key] !== undefined) return fail(`discover: true cannot be combined with ${key}`)
          }
          for (const key of ['pluginId', 'query'] as const) {
            if (args[key]?.trim() === '') return fail(`${key} must be a non-empty string when provided`)
          }
          const conversation = getConversation(conversationId)
          const host = getPluginHost()
          if (!host) return fail('plugin host not initialized')
          return success(redact(JSON.stringify(discover(host, conversation, redact, args.pluginId, args.query))))
        }
        for (const key of ['pluginId', 'query'] as const) {
          if (args[key] !== undefined) return fail(`${key} is only valid when discover: true`)
        }
        const qualified = args.actionId
        if (typeof qualified !== 'string' || !qualified.trim()) {
          return fail('missing actionId (expected pluginId.actionId, or pass discover: true to discover actions)')
        }
        const dot = qualified.indexOf('.')
        if (dot <= 0 || dot === qualified.length - 1) return fail(`invalid action ID (expected pluginId.actionId): ${qualified}`)
        const pluginId = qualified.slice(0, dot)
        const actionId = qualified.slice(dot + 1)
        const host = getPluginHost()
        if (!host) return fail('plugin host not initialized')
        const lookup = () => host.listActions(conversationId).find((m) => m.pluginId === pluginId && m.id === actionId)
        if (args.describe === true) {
          const manifest = lookup()
          if (!manifest) return fail(`Plugin '${pluginId}' does not declare action '${actionId}' for this conversation, is disabled, or is outside the allowed scope`)
          if (!isPublic(manifest)) return fail(`Action '${qualified}' has visibility '${manifest.visibility}' and cannot be inspected via run_action`)
          if (!matchesConversationScope(manifest.scope, getConversation(conversationId))) {
            return fail(`Action '${qualified}' cannot be queried in conversation ${conversationId} (outside allowed scope)`)
          }
          return success(redact(JSON.stringify(manifest, null, 2)))
        }

        // Only invocation runs guards. Discovery and schema inspection stay read-only.
        const selected = lookup()
        const caller = { conversationId, signal: context.abortSignal, ...(selected?.contract && { expectedContract: selected.contract }) }
        const input = args.input ?? {}
        const guards = host.consumeCapability?.<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID) ?? []
        if (guards.length) {
          const action = typeof host.prepareAction === 'function'
            ? host.prepareAction(pluginId, actionId, input, caller, { surface: 'run_action' }) : selected
          const idempotent = action?.idempotent === true
          for (const provider of guards) {
            provider.impl?.assertActionAllowed?.({ conversationId, pluginId, actionId, idempotent, surface: 'run_action' })
          }
        }
        // Capture the projection before the call. A plugin can reload as soon as the action settles.
        const presentation = host.getActionPresentation(pluginId, actionId)
        const result = await host.invokeAction(pluginId, actionId, input, caller, { surface: 'run_action' })
        return actionToolResult(result, input, redact, presentation) as ToolExecutionResult
      } catch (error) {
        return fail(errorMessageOf(error))
      }
    },
  })
}
