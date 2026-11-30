/**
 * Kernel tool factory: `run_action` meta-tool.
 *
 * `subagent` / `SubagentWorkflow` moved to the `builtin:workflow` plugin and `cleanup_worktree` to `builtin:worktree`
 * (`ctx.tool` declarations); the kernel retains only plugin-agnostic foundational meta-tools.
 */
import type { Context } from '@earendil-works/chord/context'
import { defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable'
import { bool, obj, opt, str, unsafe } from '@earendil-works/pi-schema'
import { safeResultText, type ActionManifest } from '@helmx/protocol'

/** Compact public action summary returned by `run_action({ discover: true })`. */
export interface ListedPluginAction {
  actionId: string
  description: string
  parameterSummary: string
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
  discover: opt(bool({ description: 'Discover reachable public actions without executing' })),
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
      if (args.discover === true) {
        if (args.describe === true) {
          return {
            output: [{ type: 'text', text: 'run_action_failed: discover: true cannot be combined with describe: true' }],
            isError: true,
          }
        }
        if (args.actionId !== undefined) {
          return {
            output: [{ type: 'text', text: 'run_action_failed: discover: true cannot be combined with actionId' }],
            isError: true,
          }
        }
        if (args.input !== undefined) {
          return {
            output: [{ type: 'text', text: 'run_action_failed: discover: true cannot be combined with input' }],
            isError: true,
          }
        }
        if (args.pluginId !== undefined && args.pluginId.trim() === '') {
          return {
            output: [{ type: 'text', text: 'run_action_failed: pluginId must be a non-empty string when provided' }],
            isError: true,
          }
        }
        if (args.query !== undefined && args.query.trim() === '') {
          return {
            output: [{ type: 'text', text: 'run_action_failed: query must be a non-empty string when provided' }],
            isError: true,
          }
        }
        try {
          const trimmedQuery = args.query !== undefined ? args.query.trim() : undefined
          const actions = await host.listPluginActions({
            conversationId: api.conversationId,
            ...(args.pluginId !== undefined ? { pluginId: args.pluginId } : {}),
            ...(trimmedQuery !== undefined ? { query: trimmedQuery } : {}),
          })
          const serialized =
            actions.length === 0 ? '[]' : `[\n${actions.map((item) => JSON.stringify(item)).join(',\n')}\n]`
          return {
            output: [{ type: 'text', text: host.redact(serialized) }],
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return {
            output: [{ type: 'text', text: `run_action_failed: ${message}` }],
            isError: true,
          }
        }
      }

      if (args.pluginId !== undefined) {
        return {
          output: [{ type: 'text', text: 'run_action_failed: pluginId is only valid when discover: true' }],
          isError: true,
        }
      }
      if (args.query !== undefined) {
        return {
          output: [{ type: 'text', text: 'run_action_failed: query is only valid when discover: true' }],
          isError: true,
        }
      }
      const qualified = args.actionId
      if (typeof qualified !== 'string' || qualified.trim().length === 0) {
        return {
          output: [{ type: 'text', text: 'run_action_failed: missing actionId (expected pluginId.actionId, or pass discover: true to discover actions)' }],
          isError: true,
        }
      }
      const dot = qualified.indexOf('.')
      if (dot <= 0 || dot === qualified.length - 1) {
        return {
          output: [{ type: 'text', text: `run_action_failed: invalid action ID (expected pluginId.actionId): ${qualified}` }],
          isError: true,
        }
      }
      const pluginId = qualified.slice(0, dot)
      const actionId = qualified.slice(dot + 1)
      try {
        if (args.describe === true) {
          const manifest = await host.describePluginAction(pluginId, actionId, {
            conversationId: api.conversationId,
          })
          return {
            output: [{ type: 'text', text: host.redact(JSON.stringify(manifest, null, 2)) }],
          }
        }
        const result = await host.invokePluginAction(pluginId, actionId, args.input ?? {}, {
          conversationId: api.conversationId,
          signal: context.abortSignal,
        })
        return {
          output: [{ type: 'text', text: safeResultText(result, (text) => host.redact(text)) }],
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          output: [{ type: 'text', text: `run_action_failed: ${message}` }],
          isError: true,
        }
      }
    },
  })
}
