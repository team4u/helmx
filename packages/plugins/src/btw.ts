/**
 * builtin:btw: ephemeral `/btw` side-question overlay with full tool capability,
 * frozen prompt-prefix cache reuse, and immediate settle-and-reap cleanup.
 */
import {
  COMPOSER_DOCK_SLOT,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  type ConversationActionGuardCapability,
  type PluginDefinition,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { resolveTargetConversationId } from './shared-helpers.js'
import {
  BTW_ACTION_ASK,
  BTW_ACTION_DISMISS,
  BTW_ACTION_STOP,
  BTW_ASK_INPUT_SCHEMA,
  BTW_COMMAND_DESCRIPTION,
  BTW_COMMAND_ID,
  BTW_COMMAND_SHORTCUT,
  BTW_COMMAND_SLASH,
  BTW_COMMAND_TITLE,
  BTW_DEFAULT_TIMEOUT_MS,
  BTW_DISMISS_INPUT_SCHEMA,
  BTW_DISMISS_OUTPUT_SCHEMA,
  BTW_ELIGIBLE_SCOPE,
  BTW_KV_NAMESPACE,
  BTW_MAX_TIMEOUT_MS,
  BTW_MIN_TIMEOUT_MS,
  BTW_PLUGIN_DESCRIPTION,
  BTW_PLUGIN_ID,
  BTW_PLUGIN_NAME,
  BTW_SESSION_DOC,
  BTW_SESSION_SNAPSHOT_SCHEMA,
  BTW_STOP_INPUT_SCHEMA,
  BTW_STOP_OUTPUT_SCHEMA,
  type BtwAskInput,
  type BtwDismissInput,
  type BtwDismissOutput,
  type BtwKvRecord,
  type BtwPluginConfig,
  type BtwPluginOptions,
  type BtwSessionSnapshot,
  type BtwStopInput,
  type BtwStopOutput,
} from './btw/contracts.js'
import { BtwRunner } from './btw/runner.js'

export {
  BTW_ACTION_ASK,
  BTW_ACTION_DISMISS,
  BTW_ACTION_STOP,
  BTW_ASK_INPUT_SCHEMA,
  BTW_COMMAND_ID,
  BTW_COMMAND_SHORTCUT,
  BTW_COMMAND_SLASH,
  BTW_DEFAULT_TIMEOUT_MS,
  BTW_DISMISS_INPUT_SCHEMA,
  BTW_DISMISS_OUTPUT_SCHEMA,
  BTW_ELIGIBLE_SCOPE,
  BTW_KV_NAMESPACE,
  BTW_MAX_ERROR_CHARS,
  BTW_MAX_QUESTION_CHARS,
  BTW_MAX_TITLE_QUESTION_CHARS,
  BTW_MAX_TIMEOUT_MS,
  BTW_MAX_TOOL_SUMMARY_CHARS,
  BTW_MIN_TIMEOUT_MS,
  BTW_PLUGIN_ID,
  BTW_READ_ONLY_TOOLS,
  BTW_SESSION_DOC,
  BTW_SESSION_SNAPSHOT_SCHEMA,
  BTW_STOP_INPUT_SCHEMA,
  BTW_STOP_OUTPUT_SCHEMA,
  BTW_TAG,
  formatBtwTempTitle,
  normalizeBtwModel,
  normalizeBtwTimeoutMs,
  type BtwAskInput,
  type BtwDismissInput,
  type BtwDismissOutput,
  type BtwKvRecord,
  type BtwPluginConfig,
  type BtwPluginOptions,
  type BtwSessionSnapshot,
  type BtwStatus,
  type BtwStopInput,
  type BtwStopOutput,
  type BtwToolCallStatus,
  type BtwToolCallSummary,
  type BtwUsageSummary,
} from './btw/contracts.js'
export {
  BTW_DISALLOWED_SIDE_EFFECT_TOOLS,
  BTW_PLAN_MODE_SECTION,
  BTW_PLAN_MODE_SECTION_ID,
  buildBtwPrompt,
  extractBtwTurnSnapshot,
  extractEntryToolUpdates,
  mergeToolCalls,
  sliceEntriesAfterBaseline,
  type ExtractedBtwTurnSnapshot,
} from './btw/prompt.js'

export function createBtwPlugin(options: BtwPluginOptions = {}): PluginDefinition {
  const clientAssets =
    options.clientAssets !== undefined
      ? options.clientAssets
      : resolvePluginClientAssets(BTW_PLUGIN_ID, 'btw', 'btw_plugin_client_missing')
  const hasClientAssets =
    clientAssets.clientRoot !== undefined || clientAssets.prebuiltClientDir !== undefined
  const now = options.now ?? Date.now

  return {
    id: BTW_PLUGIN_ID,
    name: BTW_PLUGIN_NAME,
    description: BTW_PLUGIN_DESCRIPTION,
    icon: 'message-square',
    version: '0.1.0',
    ...clientAssets,
    definePlugin(ctx) {
      ctx.configSchema({
        model: {
          type: 'string',
          format: 'model',
          default: '',
          label: { en: 'Override model', 'zh-CN': '覆盖模型' },
          description: {
            en: 'Optional model ID used for /btw side questions (leave empty to reuse the parent conversation model for prompt-cache hits).',
            'zh-CN': '可选：为 /btw 旁路提问指定模型 ID（留空则复用当前会话模型以命中提示词前缀缓存）。',
          },
        },
        timeoutMs: {
          type: 'number',
          integer: true,
          minimum: BTW_MIN_TIMEOUT_MS,
          maximum: BTW_MAX_TIMEOUT_MS,
          default: BTW_DEFAULT_TIMEOUT_MS,
          label: { en: 'Timeout (ms)', 'zh-CN': '超时时间（毫秒）' },
          description: {
            en: 'Maximum execution duration in milliseconds before an active /btw question aborts (5000-600000).',
            'zh-CN': '单次 /btw 提问在被中止前允许的最长执行毫秒数（5000–600000）。',
          },
        },
      })

      const kv = ctx.kv<BtwKvRecord>(BTW_KV_NAMESPACE)
      const btwDoc = ctx.sessionDoc<BtwSessionSnapshot | null>(
        BTW_SESSION_DOC,
        null,
        { public: true, durable: false },
      )
      const runner = new BtwRunner({
        ctx,
        kv,
        btwDoc,
        getConfig: () => ctx.getConfig() as BtwPluginConfig,
        now,
      })

      ctx.service({
        id: 'btw-runtime',
        prepare() {
          runner.setStopping(false)
        },
        start() {
          runner.setStopping(false)
        },
        async reconcile() {
          await runner.reconcileOrphanedSessions()
        },
        liveTasks: () => runner.liveTaskLabels(),
        stop: () => runner.stopAll(),
      })

      ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
        assertActionAllowed({ conversationId, pluginId, actionId, idempotent, surface }) {
          if ((surface !== 'run_action' && surface !== 'plugin') || idempotent === true) {
            return
          }
          if (runner.isReadOnlyBtwConversation(conversationId)) {
            throw new HelmxError(
              'action_read_only_violation',
              `Cannot execute non-idempotent action '${pluginId}.${actionId}' via ${surface} while /btw session #${conversationId} inherits read-only planning mode`,
              403,
              { conversationId, pluginId, actionId, surface },
            )
          }
        },
      })

      ctx.hook.onBeforeTurn(
        (turn) => {
          const transformed = runner.filterBeforeTurn(turn)
          if (transformed === undefined) return { action: 'continue' }
          return {
            action: 'transform',
            value: {
              ...turn,
              tools: transformed.tools as typeof turn.tools,
              sections: transformed.sections,
            },
          }
        },
        { priority: -50 },
      )

      ctx.hook.onTurnSettled((payload) => {
        runner.handleTurnSettled(payload.conversation.id, payload.outcome, payload.error, payload.assistantText)
      })

      ctx.host.onEvent('conversation.entry', (payload) => {
        runner.handleConversationEntry(payload)
      })

      ctx.host.onEvent('conversation.deleted', async (payload) => {
        await runner.handleConversationDeleted(payload)
      })

      ctx.action<BtwAskInput, BtwSessionSnapshot>({
        id: BTW_ACTION_ASK,
        description:
          'Ask an ephemeral single-turn /btw side question in a temporary fork without modifying the parent conversation history (--conversation-id or --current)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        cli: {
          command: ['btw', 'ask'],
          positional: [{ field: 'question', required: true }],
          timeoutMs: 0,
          description: 'Ask an ephemeral /btw side question against the target conversation',
        },
        inputSchema: BTW_ASK_INPUT_SCHEMA,
        outputSchema: BTW_SESSION_SNAPSHOT_SCHEMA,
        async handler(input, context) {
          const targetId = resolveTargetConversationId(input.conversationId, context)
          return runner.ask(targetId, input)
        },
      })

      ctx.action<BtwStopInput, BtwStopOutput>({
        id: BTW_ACTION_STOP,
        description: 'Abort an in-flight /btw side question for a conversation (--conversation-id or --current)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        cli: {
          command: ['btw', 'stop'],
          description: 'Abort the currently running /btw side question',
        },
        inputSchema: BTW_STOP_INPUT_SCHEMA,
        outputSchema: BTW_STOP_OUTPUT_SCHEMA,
        async handler(input, context) {
          const targetId = resolveTargetConversationId(input.conversationId, context)
          return runner.stop(targetId)
        },
      })

      ctx.action<BtwDismissInput, BtwDismissOutput>({
        id: BTW_ACTION_DISMISS,
        description: 'Dismiss a settled /btw overlay snapshot for a conversation (--conversation-id or --current)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        cli: {
          command: ['btw', 'dismiss'],
          description: 'Dismiss the current /btw overlay answer',
        },
        inputSchema: BTW_DISMISS_INPUT_SCHEMA,
        outputSchema: BTW_DISMISS_OUTPUT_SCHEMA,
        async handler(input, context) {
          const targetId = resolveTargetConversationId(input.conversationId, context)
          return runner.dismiss(targetId)
        },
      })

      ctx.ui.command({
        id: BTW_COMMAND_ID,
        title: BTW_COMMAND_TITLE,
        description: BTW_COMMAND_DESCRIPTION,
        icon: 'message-square',
        slash: BTW_COMMAND_SLASH,
        acceptsArgs: true,
        argField: 'question',
        actionId: BTW_ACTION_ASK,
        shortcut: BTW_COMMAND_SHORTCUT,
        scope: BTW_ELIGIBLE_SCOPE,
        surfaces: ['conversation'],
        keywords: ['btw', 'side', 'question', 'ask', 'quick', 'ephemeral', '旁路', '快问', '提问'],
      })

      if (hasClientAssets) {
        ctx.ui.slot({
          id: 'btw-overlay',
          target: COMPOSER_DOCK_SLOT,
          order: 25,
          scope: BTW_ELIGIBLE_SCOPE,
          client: { module: 'index.tsx', export: 'BtwOverlayTray' },
        })
      }
    },
  }
}
