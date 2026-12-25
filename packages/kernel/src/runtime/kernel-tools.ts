/**
 * Kernel tool factory: `run_action` meta-tool.
 *
 * `subagent` / `SubagentWorkflow` moved to the `builtin:workflow` plugin and `cleanup_worktree` to `builtin:worktree`
 * (`ctx.tool` declarations); the kernel retains only plugin-agnostic foundational meta-tools.
 */
import type { Context } from '@earendil-works/chord/context'
import { defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable'
import { bool, obj, opt, str, unsafe } from '@earendil-works/pi-schema'
import { toolTextError } from './tools/tool-target.js'
import { safeResultText, type ActionManifest } from '@helmx/protocol'

/** Compact public action summary returned by `run_action({ discover: true })`. */
export interface ListedPluginAction {
  actionId: string
  description: string
  /** Only included for filtered discovery. */
  parameterSummary?: string
  idempotent?: true
  /** Present only when the action is also exposed directly as a standalone model tool (`exposeAsTool`). */
  toolName?: string
}

/** Host capability port for kernel tools. */
export interface KernelToolHost {
  /** Invoke a plugin action (`run_action` meta-tool). */
  invokePluginAction(
    pluginId: string,
    actionId: string,
    input: unknown,
    context: { conversationId: number; signal?: AbortSignal },
  ): Promise<unknown>
  /**
   * Read-only introspection of an action manifest (`run_action` `describe` mode): returns the full
   * `ActionManifest` (`inputSchema`/`outputSchema`) after filtering by currently enabled plugins and
   * conversation scope; never invokes the handler, validates input, or creates a `liveTask`.
   */
  describePluginAction(
    pluginId: string,
    actionId: string,
    context: { conversationId: number },
  ): Promise<ActionManifest>
  /**
   * Read-only discovery of reachable public plugin and core actions (`run_action` `discover: true` mode):
   * filters active plugins and `core:*` owners by `public` visibility, conversation scope, optional
   * `pluginId` (exact match, or namespace prefix when ending with `:`, e.g. `"core:"` / `"builtin:"`),
   * and optional case-insensitive `query` substring, including actions with `exposeToPrompt: false`.
   */
  listPluginActions(context: { conversationId: number; pluginId?: string; query?: string }): Promise<ListedPluginAction[]>
  /** Outbound text redaction (managed tokens / stash plaintexts). */
  redact(text: string): string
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
export function createRunActionTool(host: KernelToolHost): ToolRegistration<typeof runActionParameters> {
  return defineTool({
    name: 'run_action',
    description:
      'Discover, inspect, or invoke core:* and plugin actions. Always prefer run_action over shelling out to helmx CLI in bash whenever an action exists. When no skill in <available_skills> covers a Helmx host or plugin capability, call run_action({ discover: true, query? }) or run_action({ discover: true, pluginId? }) to discover available actions before falling back to bash; use describe: true with actionId to read full schemas, or pass actionId + input to execute.',
    parameters: runActionParameters,
    async execute(args, api: ToolExecutionApi, context: Context) {
      const fail = (message: string) => toolTextError(`run_action_failed: ${message}`)
      const success = (text: string) => ({ output: [{ type: 'text' as const, text }] })
      const failed = (error: unknown) => fail(error instanceof Error ? error.message : String(error))
      if (args.discover === true) {
        if (args.describe === true) return fail('discover: true cannot be combined with describe: true')
        if (args.actionId !== undefined) return fail('discover: true cannot be combined with actionId')
        if (args.input !== undefined) return fail('discover: true cannot be combined with input')
        for (const key of ['pluginId', 'query'] as const) {
          if (args[key] !== undefined && args[key].trim() === '') return fail(`${key} must be a non-empty string when provided`)
        }
        try {
          const actions = await host.listPluginActions({
            conversationId: api.conversationId,
            ...(args.pluginId !== undefined ? { pluginId: args.pluginId } : {}),
            ...(args.query !== undefined ? { query: args.query.trim() } : {}),
          })
          return success(host.redact(JSON.stringify(actions)))
        } catch (error) {
          return failed(error)
        }
      }

      if (args.pluginId !== undefined) return fail('pluginId is only valid when discover: true')
      if (args.query !== undefined) return fail('query is only valid when discover: true')
      const qualified = args.actionId
      if (typeof qualified !== 'string' || qualified.trim().length === 0) {
        return fail('missing actionId (expected pluginId.actionId, or pass discover: true to discover actions)')
      }
      const dot = qualified.indexOf('.')
      if (dot <= 0 || dot === qualified.length - 1) return fail(`invalid action ID (expected pluginId.actionId): ${qualified}`)
      const pluginId = qualified.slice(0, dot)
      const actionId = qualified.slice(dot + 1)
      try {
        if (args.describe === true) {
          const manifest = await host.describePluginAction(pluginId, actionId, { conversationId: api.conversationId })
          return success(host.redact(JSON.stringify(manifest, null, 2)))
        }
        const result = await host.invokePluginAction(pluginId, actionId, args.input ?? {}, {
          conversationId: api.conversationId,
          signal: context.abortSignal,
        })
        return success(safeResultText(result, (text) => host.redact(text)))
      } catch (error) {
        return failed(error)
      }
    },
  })
}
