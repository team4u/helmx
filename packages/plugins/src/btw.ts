/**
 * builtin:btw: temporary `/btw` forked side-question conversation with frozen prompt-prefix
 * cache reuse, native right-stage ConversationPane multi-turn interaction, attention-gated
 * composer dock tray, in-place promotion (`keep`), explicit `dismiss`, and idle TTL reaping.
 */
import {
  s,
  COMPOSER_DOCK_SLOT, CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError,
  type ConversationActionGuardCapability, type PluginActionContext, type PluginDefinition,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { resolveTargetConversationId } from './shared-helpers.js'
import {
  BTW_ACTION_ASK, BTW_ACTION_DISMISS, BTW_ACTION_JOIN, BTW_ACTION_KEEP, BTW_ACTION_STOP, BTW_ACTION_TURNS,
  BTW_ASK_INPUT_SCHEMA, BTW_ASK_OUTPUT_SCHEMA, BTW_COMMAND_DESCRIPTION, BTW_COMMAND_ID,
  BTW_COMMAND_SHORTCUT, BTW_COMMAND_SLASH, BTW_COMMAND_TITLE, BTW_DEFAULT_IDLE_TTL_MS,
  BTW_DEFAULT_TIMEOUT_MS, BTW_DISMISS_INPUT_SCHEMA, BTW_DISMISS_OUTPUT_SCHEMA, BTW_ELIGIBLE_SCOPE,
  BTW_JOIN_INPUT_SCHEMA, BTW_JOIN_OUTPUT_SCHEMA, BTW_JOIN_RENDERER_ID, BTW_JOIN_RENDERER_TITLE,
  BTW_JOIN_REPORT_RENDERER, BTW_KEEP_INPUT_SCHEMA, BTW_KEEP_OUTPUT_SCHEMA, BTW_KV_NAMESPACE,
  BTW_MAX_IDLE_TTL_MS, BTW_MAX_TIMEOUT_MS, BTW_MIN_IDLE_TTL_MS, BTW_MIN_TIMEOUT_MS,
  BTW_PLUGIN_DESCRIPTION, BTW_PLUGIN_ID, BTW_PLUGIN_NAME, BTW_SESSION_DOC, BTW_SLOT_ID,
  BTW_STOP_INPUT_SCHEMA, BTW_STOP_OUTPUT_SCHEMA, BTW_TURNS_INPUT_SCHEMA, BTW_TURNS_OUTPUT_SCHEMA,
  type BtwAskInput, type BtwAskResult, type BtwDismissInput, type BtwDismissOutput,
  type BtwJoinInput, type BtwJoinOutput, type BtwKeepInput, type BtwKeepOutput,
  type BtwKvRecord, type BtwPluginConfig, type BtwPluginOptions, type BtwSessionState,
  type BtwStopInput, type BtwStopOutput, type BtwTurnsInput, type BtwTurnsOutput,
} from './btw/contracts.js'
import { BtwRunner } from './btw/runner.js'

export {
  BTW_ACTION_ASK, BTW_ACTION_DISMISS, BTW_ACTION_JOIN, BTW_ACTION_KEEP, BTW_ACTION_STOP, BTW_ACTION_TURNS,
  BTW_ASK_INPUT_SCHEMA, BTW_ASK_OUTPUT_SCHEMA, BTW_COMMAND_ID, BTW_COMMAND_SHORTCUT, BTW_COMMAND_SLASH,
  BTW_DEFAULT_IDLE_TTL_MS, BTW_DEFAULT_TIMEOUT_MS, BTW_DISMISS_INPUT_SCHEMA, BTW_DISMISS_OUTPUT_SCHEMA,
  BTW_ELIGIBLE_SCOPE, BTW_JOIN_INPUT_SCHEMA, BTW_JOIN_OUTPUT_SCHEMA, BTW_JOIN_RENDERER_ID, BTW_JOIN_REPORT_RENDERER,
  BTW_KEEP_INPUT_SCHEMA, BTW_KEEP_OUTPUT_SCHEMA, BTW_KV_NAMESPACE, BTW_MAX_ERROR_CHARS, BTW_MAX_IDLE_TTL_MS,
  BTW_MAX_JOIN_PAYLOAD_CHARS, BTW_MAX_NOTE_CHARS, BTW_MAX_QUESTION_CHARS, BTW_MAX_JOIN_TURNS,
  BTW_MAX_TIMEOUT_MS, BTW_MAX_TITLE_QUESTION_CHARS, BTW_MAX_TOOL_SUMMARY_CHARS,
  BTW_MIN_IDLE_TTL_MS, BTW_MIN_TIMEOUT_MS, BTW_PLUGIN_ID, BTW_READ_ONLY_TOOLS, BTW_SESSION_DOC, BTW_SLOT_ID,
  BTW_STOP_INPUT_SCHEMA, BTW_STOP_OUTPUT_SCHEMA, BTW_TURNS_INPUT_SCHEMA, BTW_TURNS_OUTPUT_SCHEMA, BTW_TAG, BTW_TEMP_TITLE_PREFIX, BTW_UPSTREAM_CONTEXT_MAX_TURNS,
  BTW_UPSTREAM_PLAN_MAX_CHARS, BTW_UPSTREAM_TRANSCRIPT_MAX_CHARS, formatBtwTempTitle, normalizeBtwIdleTtlMs,
  normalizeBtwModel, normalizeBtwTimeoutMs, parseBtwAskQuery, resolvePromotedBtwTitle,
  type BtwAskInput, type BtwAskResult, type BtwDismissInput, type BtwDismissOutput, type BtwJoinInput,
  type BtwJoinOutput, type BtwKeepInput, type BtwKeepOutput, type BtwKvRecord, type BtwPluginConfig,
  type BtwPluginOptions, type BtwSessionState, type BtwStatus, type BtwStopInput, type BtwStopOutput, type BtwTurnsInput, type BtwTurnsOutput,
  type BtwTurn, type BtwToolCallStatus, type BtwToolCallSummary, type BtwUsageSummary, type ParsedBtwAskQuery,
} from './btw/contracts.js'
export {
  BTW_DISALLOWED_SIDE_EFFECT_TOOLS, BTW_PLAN_MODE_SECTION, BTW_PLAN_MODE_SECTION_ID,
  buildCrossProfileBtwPrompt, extractBtwTurnSnapshot, extractEntryToolUpdates, extractBtwTurns,
  formatBtwJoinPayload, mergeToolCalls, parseUpstreamPlanView, sliceEntriesAfterBaseline, summarizeBtwJoinPreview,
  type CrossProfileBtwPromptInput, type ExtractedBtwTurnSnapshot, type FormatBtwJoinPayloadInput, type UpstreamPlanContext,
} from './btw/prompt.js'

export function createBtwPlugin(options: BtwPluginOptions = {}): PluginDefinition {
  const clientAssets = options.clientAssets ?? resolvePluginClientAssets(BTW_PLUGIN_ID, 'btw', 'btw_plugin_client_missing')
  const hasClientAssets = clientAssets.clientRoot !== undefined || clientAssets.prebuiltClientDir !== undefined
  const now = options.now ?? Date.now

  return {
    id: BTW_PLUGIN_ID,
    name: BTW_PLUGIN_NAME,
    description: BTW_PLUGIN_DESCRIPTION,
    icon: 'message-square',
    version: '0.2.0',
    ...clientAssets,
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        model: s.optional(s.string({
          format: 'model',
          default: '',
          'x-helmx': {
            title: { en: 'Override model', 'zh-CN': '覆盖模型' },
            description: { en: 'Optional model ID used for /btw side questions (leave empty to reuse the parent conversation model for prompt-cache hits).', 'zh-CN': '可选：为 /btw 旁路提问指定模型 ID（留空则复用当前会话模型以命中提示词前缀缓存）。' },
          },
        })),
        timeoutMs: s.optional(s.integer({
          default: BTW_DEFAULT_TIMEOUT_MS,
          minimum: BTW_MIN_TIMEOUT_MS,
          maximum: BTW_MAX_TIMEOUT_MS,
          'x-helmx': {
            title: { en: 'One-shot timeout (ms)', 'zh-CN': '一次性旁问超时（毫秒）' },
            description: { en: 'Default time limit for one-shot questions (5000-600000 ms). Interactive side threads have no default time limit.', 'zh-CN': '一次性旁问的默认执行时限（5000–600000 毫秒）。交互式旁问默认不限时。' },
          },
        })),
        idleTtlMs: s.optional(s.integer({
          default: BTW_DEFAULT_IDLE_TTL_MS,
          minimum: BTW_MIN_IDLE_TTL_MS,
          maximum: BTW_MAX_IDLE_TTL_MS,
          'x-helmx': {
            title: { en: 'Idle auto-reap TTL (ms)', 'zh-CN': '闲置自动回收时长（毫秒）' },
            description: { en: 'Milliseconds of inactivity before a kept-open temporary /btw thread is automatically deleted (60000-86400000, default 30 min).', 'zh-CN': '保留态临时 /btw 会话在无新活动后自动销毁的毫秒数（60000–86400000，默认 30 分钟）。' },
          },
        })),
      }))

      const kv = ctx.kv<BtwKvRecord>(BTW_KV_NAMESPACE)
      const btwDoc = ctx.sessionDoc<BtwSessionState | null>(BTW_SESSION_DOC, null, { public: true, durable: false })
      const runner = new BtwRunner({
        ctx, kv, btwDoc, now, getConfig: () => ctx.getConfig() as BtwPluginConfig,
        ...(options.idleTtlMs !== undefined ? { idleTtlMs: options.idleTtlMs } : {}),
        ...(options.scheduleTimer !== undefined ? { scheduleTimer: options.scheduleTimer } : {}),
        ...(options.clearScheduledTimer !== undefined ? { clearScheduledTimer: options.clearScheduledTimer } : {}),
      })

      ctx.service({
        id: 'btw-runtime',
        prepare() { runner.setStopping(false); runner.hydrateFromKv() },
        start() { runner.setStopping(false) },
        reconcile: () => runner.reconcileOrphanedSessions(),
        inUse: () => runner.inUseItems(),
        liveTasks: () => runner.liveTaskLabels(),
        stop: () => runner.stopAll(),
      })

      ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
        assertActionAllowed({ conversationId, pluginId, actionId, idempotent, surface }) {
          if ((surface !== 'run_action' && surface !== 'plugin') || idempotent === true) return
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

      ctx.hook.onAgentSpawn((request) => { runner.assertAgentSpawnAllowed(request.parentConversationId); return { action: 'continue' } }, { priority: 400 })
      ctx.hook.onBeforeTurn((turn) => {
        const transformed = runner.filterBeforeTurn(turn)
        return transformed === undefined
          ? { action: 'continue' }
          : { action: 'transform', value: { ...turn, tools: transformed.tools as typeof turn.tools, sections: transformed.sections } }
      }, { priority: -50 })
      ctx.hook.onTurnSettled((p) => runner.handleTurnSettled(p.conversation.id, p.outcome, p.error, p.assistantText))

      ctx.host.onEvent('conversation.turn_context', (event) => runner.handleTurnContext(event.conversationId))
      ctx.host.onEvent('conversation.upsert', (p) => runner.handleConversationUpsert(p))
      ctx.host.onEvent('conversation.entry', (p) => runner.handleConversationEntry(p))
      ctx.host.onEvent('conversation.deleted', (p) => runner.handleConversationDeleted(p))

      const withTarget = <I extends { conversationId?: number }, O>(fn: (targetId: number, input: I) => Promise<O>) =>
        (input: I, context: PluginActionContext): Promise<O> => fn(resolveTargetConversationId(input.conversationId, context), input)

      ctx.action<BtwAskInput, BtwAskResult>({
        id: BTW_ACTION_ASK, visibility: 'public', exposeToPrompt: false, idempotent: false,
        description: 'Ask a temporary /btw side question in a same-profile forked or cross-profile (@<profileId> / --profile-id) side conversation without modifying the parent history (--conversation-id or --current; pass --keep-open to keep open)',
        cli: { command: ['btw', 'ask'], positional: [{ field: 'question', required: true }], timeoutMs: 0, description: 'Ask a temporary /btw side question (supports --profile-id or leading @<profileId>)' },
        inputSchema: BTW_ASK_INPUT_SCHEMA, outputSchema: BTW_ASK_OUTPUT_SCHEMA,
        handler: withTarget((targetId, input) => runner.ask(targetId, input)),
      })

      ctx.action<BtwStopInput, BtwStopOutput>({
        id: BTW_ACTION_STOP, visibility: 'public', exposeToPrompt: false, idempotent: true,
        description: 'Abort an in-flight /btw turn for a parent or #btw conversation (--conversation-id or --current)',
        cli: { command: ['btw', 'stop'], description: 'Abort the currently running /btw turn' },
        inputSchema: BTW_STOP_INPUT_SCHEMA, outputSchema: BTW_STOP_OUTPUT_SCHEMA,
        handler: withTarget((targetId) => runner.stop(targetId)),
      })

      ctx.action<BtwDismissInput, BtwDismissOutput>({
        id: BTW_ACTION_DISMISS, visibility: 'public', exposeToPrompt: false, idempotent: true,
        description: 'Abort if running, delete the temporary #btw conversation, and clear its dock pointer (--conversation-id or --current)',
        cli: { command: ['btw', 'dismiss'], description: 'Destroy and clear the temporary /btw side conversation' },
        inputSchema: BTW_DISMISS_INPUT_SCHEMA, outputSchema: BTW_DISMISS_OUTPUT_SCHEMA,
        handler: withTarget((targetId) => runner.dismiss(targetId)),
      })

      ctx.action<BtwKeepInput, BtwKeepOutput>({
        id: BTW_ACTION_KEEP, visibility: 'public', exposeToPrompt: false, idempotent: false,
        description: 'Promote a temporary #btw side thread in-place into a permanent human conversation (--conversation-id or --current)',
        cli: { command: ['btw', 'keep'], description: 'Promote the temporary /btw side thread into a normal conversation' },
        inputSchema: BTW_KEEP_INPUT_SCHEMA, outputSchema: BTW_KEEP_OUTPUT_SCHEMA,
        handler: withTarget((targetId) => runner.keep(targetId)),
      })

      ctx.action<BtwTurnsInput, BtwTurnsOutput>({
        id: BTW_ACTION_TURNS, visibility: 'public', exposeToPrompt: false, idempotent: true, readOnly: true,
        description: 'List completed /btw questions and final answers with their turn IDs (--conversation-id or --current)',
        cli: { command: ['btw', 'turns'], description: 'List completed side-thread turns for btw join' },
        inputSchema: BTW_TURNS_INPUT_SCHEMA, outputSchema: BTW_TURNS_OUTPUT_SCHEMA,
        handler: withTarget((targetId) => runner.turns(targetId)),
      })

      ctx.action<BtwJoinInput, BtwJoinOutput>({
        id: BTW_ACTION_JOIN, visibility: 'public', exposeToPrompt: false, idempotent: false,
        description: 'Deliver selected completed /btw turns (default latest) with an optional note back to the parent conversation as a peer assist report (--conversation-id or --current)',
        cli: { command: ['btw', 'join'], description: 'Send completed /btw turns to the parent conversation (--turn-ids from btw turns, default latest)' },
        inputSchema: BTW_JOIN_INPUT_SCHEMA, outputSchema: BTW_JOIN_OUTPUT_SCHEMA,
        handler: withTarget((targetId, input) => runner.join(targetId, input)),
      })

      ctx.ui.command({
        id: BTW_COMMAND_ID, title: BTW_COMMAND_TITLE, description: BTW_COMMAND_DESCRIPTION, icon: 'message-square',
        slash: BTW_COMMAND_SLASH, acceptsArgs: true, argField: 'question', actionId: BTW_ACTION_ASK,
        shortcut: BTW_COMMAND_SHORTCUT, scope: BTW_ELIGIBLE_SCOPE, surfaces: ['conversation'],
        keywords: ['btw', 'side', 'question', 'ask', 'quick', 'ephemeral', '旁路', '快问', '旁问', '提问'],
      })

      if (hasClientAssets) {
        ctx.ui.slot({ id: BTW_SLOT_ID, target: COMPOSER_DOCK_SLOT, order: 25, scope: BTW_ELIGIBLE_SCOPE, client: { module: 'index.tsx', export: 'BtwDockTray' } })
        ctx.ui.timelineRenderer({ id: BTW_JOIN_RENDERER_ID, title: BTW_JOIN_RENDERER_TITLE, kinds: ['helmx.input'], matchMeta: { renderer: BTW_JOIN_REPORT_RENDERER }, client: { module: 'index.tsx', export: 'BtwJoinReportCard' } })
      }
    },
  }
}
