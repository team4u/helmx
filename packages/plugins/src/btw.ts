/**
 * builtin:btw: temporary `/btw` forked side-question conversation with an independent tool policy,
 * native right-stage ConversationPane multi-turn interaction, attention-gated
 * composer dock tray, in-place promotion (`keep`), explicit `dismiss`, and idle TTL reaping.
 */
import {
  pickDefinedFields, CONVERSATION_TOOL_POLICY_CAPABILITY_ID, type ConversationToolPolicyCapability,
  s,
  COMPOSER_DOCK_SLOT, CONVERSATION_SELECTION_SLOT,
  type PluginActionContext, type PluginActionCliSpec, type PluginDefinition, type Schema,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, type ConversationSpawnGuardCapability } from './contracts.js'
import { canAccess } from './resource-access.js'
import { registerReadOnlyGuard } from './conversation-guards.js'
import { getConversationOrUndefined, resolveConversationTarget } from './shared-helpers.js'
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
  type BtwKvRecord, type BtwPluginConfig, type BtwPluginOptions, type BtwSessionState,
} from './btw/contracts.js'
import { BTW_PLAN_MODE_SECTION, BTW_PLAN_MODE_SECTION_ID, BTW_SECTION } from './btw/prompt.js'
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
export * from './btw/prompt.js'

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
            description: { en: 'Optional model ID used for /btw side questions (leave empty for the conversation default).', 'zh-CN': '可选：为 /btw 临时问指定模型 ID（留空使用会话默认模型）。' },
          },
        })),
        timeoutMs: s.optional(s.integer({
          default: BTW_DEFAULT_TIMEOUT_MS,
          minimum: BTW_MIN_TIMEOUT_MS,
          maximum: BTW_MAX_TIMEOUT_MS,
          'x-helmx': {
            title: { en: 'One-shot timeout (ms)', 'zh-CN': '一次性临时问超时（毫秒）' },
            description: { en: 'Default time limit for one-shot questions (5000-600000 ms). Interactive side threads have no default time limit.', 'zh-CN': '一次性临时问的默认执行时限（5000–600000 毫秒）。交互式临时问默认不限时。' },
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
      const btwDoc = ctx.sessionDoc<BtwSessionState | null>(BTW_SESSION_DOC, null, {
        public: true, durable: false,
        project(value) {
          if (!value) return null
          for (const id of [value.parentConversationId, value.btwConversationId]) {
            let exists = false
            if (!canAccess(() => { exists = !!getConversationOrUndefined(ctx.host, id) }) || !exists) return null
          }
          return value
        },
      })
      const runner = new BtwRunner({
        ctx, kv, btwDoc, now, getConfig: () => ctx.getConfig() as BtwPluginConfig,
        ...pickDefinedFields(options, 'idleTtlMs', 'scheduleTimer', 'clearScheduledTimer'),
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

      registerReadOnlyGuard(ctx, id => runner.isReadOnlyBtwConversation(id)
        ? `/btw session #${id} only allows read-only actions` : undefined)

      ctx.provide<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, {
        assertCanSpawn: id => runner.assertAgentSpawnAllowed(id),
      })
      ctx.hook.onInput(({ conversationId, input }) => runner.checkInitialInput(conversationId, input.id), { priority: -1000 })
      ctx.hook.onAgentSpawn((request) => { runner.assertAgentSpawnAllowed(request.parentConversationId); return { action: 'continue' } }, { priority: 400 })
      ctx.provide<ConversationToolPolicyCapability>(CONVERSATION_TOOL_POLICY_CAPABILITY_ID, {
        appliesTo: id => runner.hasToolPolicy(id),
        resolve: id => runner.toolPolicy(id),
      })
      ctx.hook.onBeforeTurn((turn) => {
        const id = turn.conversation.id
        if (!runner.isManagedBtwConversation(id)) return { action: 'continue' }
        const sections = turn.sections.filter(s => s.id !== BTW_SECTION.id && s.id !== BTW_PLAN_MODE_SECTION_ID)
        sections.push(BTW_SECTION)
        if (runner.isReadOnlyBtwConversation(id)) sections.push({ id: BTW_PLAN_MODE_SECTION_ID, text: BTW_PLAN_MODE_SECTION })
        return { action: 'transform', value: { ...turn, sections } }
      }, { priority: -50 })
      ctx.hook.onTurnSettled((p) => runner.handleTurnSettled(p.conversation.id, p.outcome, p.error, p.assistantText))

      ctx.host.onEvent('conversation.upsert', (p) => runner.handleConversationUpsert(p))
      ctx.host.onEvent('conversation.entry', (p) => runner.handleConversationEntry(p))
      ctx.host.onEvent('conversation.deleted', (p) => runner.handleConversationDeleted(p))

      function register<I extends { conversationId?: number }, O>(
        id: string, inputSchema: Schema<I>, outputSchema: Schema<O>, run: (id: number, input: NoInfer<I>, files?: PluginActionContext['files']) => Promise<NoInfer<O>>,
        description: string, cliDescription: string, flags: { acceptsFiles?: boolean; idempotent: boolean; readOnly?: boolean; cli?: PluginActionCliSpec },
      ) {
        const { cli, ...policy } = flags
        ctx.action<I, O>({
          id, visibility: 'public', exposeToPrompt: false, ...policy, inputSchema, outputSchema,
          description,
          cli: { command: ['btw', id], description: cliDescription, ...cli },
          handler: (input, context) => run(resolveConversationTarget(input.conversationId, context), input, context.files),
        })
      }

      register(BTW_ACTION_ASK, BTW_ASK_INPUT_SCHEMA, BTW_ASK_OUTPUT_SCHEMA, runner.ask.bind(runner),
        'Ask a temporary /btw side question in a same-profile forked or cross-profile (@<profileId> / --profile-id) side conversation without modifying the parent history (--conversation-id or --current; pass --keep-open to keep open)',
        'Ask a temporary /btw side question (supports --profile-id or leading @<profileId>)',
        { acceptsFiles: true, idempotent: false, cli: { positional: [{ field: 'question', required: true }], timeoutMs: 0 } })
      register(BTW_ACTION_STOP, BTW_STOP_INPUT_SCHEMA, BTW_STOP_OUTPUT_SCHEMA, runner.stop.bind(runner),
        'Abort an in-flight /btw turn for a parent or #btw conversation (--conversation-id or --current)',
        'Abort the currently running /btw turn', { idempotent: true })
      register(BTW_ACTION_DISMISS, BTW_DISMISS_INPUT_SCHEMA, BTW_DISMISS_OUTPUT_SCHEMA, runner.dismiss.bind(runner),
        'Abort if running, delete the temporary #btw conversation, and clear its dock pointer (--conversation-id or --current)',
        'Destroy and clear the temporary /btw side conversation', { idempotent: true })
      register(BTW_ACTION_KEEP, BTW_KEEP_INPUT_SCHEMA, BTW_KEEP_OUTPUT_SCHEMA, runner.keep.bind(runner),
        'Promote a temporary #btw side thread in-place into a permanent human conversation (--conversation-id or --current)',
        'Promote the temporary /btw side thread into a normal conversation', { idempotent: false })
      register(BTW_ACTION_TURNS, BTW_TURNS_INPUT_SCHEMA, BTW_TURNS_OUTPUT_SCHEMA, runner.turns.bind(runner),
        'List completed /btw questions and final answers with their turn IDs (--conversation-id or --current)',
        'List completed side-thread turns for btw join', { idempotent: true, readOnly: true })
      register(BTW_ACTION_JOIN, BTW_JOIN_INPUT_SCHEMA, BTW_JOIN_OUTPUT_SCHEMA, runner.join.bind(runner),
        'Deliver selected completed /btw turns (default latest) with an optional note back to the parent conversation as a peer assist report (--conversation-id or --current)',
        'Send completed /btw turns to the parent conversation (--turn-ids from btw turns, default latest)', { idempotent: false })

      ctx.ui.command({
        id: BTW_COMMAND_ID, title: BTW_COMMAND_TITLE, description: BTW_COMMAND_DESCRIPTION, icon: 'message-square',
        slash: BTW_COMMAND_SLASH, acceptsArgs: true, argField: 'question', composerDraft: true, requiresClient: true, actionId: BTW_ACTION_ASK,
        shortcut: BTW_COMMAND_SHORTCUT, scope: BTW_ELIGIBLE_SCOPE, surfaces: ['conversation'],
        keywords: ['btw', 'side', 'question', 'ask', 'quick', 'ephemeral', '临时问', '提问'],
      })

      if (hasClientAssets) {
        ctx.ui.slot({ id: BTW_SLOT_ID, target: COMPOSER_DOCK_SLOT, order: 25, scope: BTW_ELIGIBLE_SCOPE, client: { module: 'index.tsx', export: 'BtwDockTray' } })
        ctx.ui.slot({ id: 'btw-selection', target: CONVERSATION_SELECTION_SLOT, order: 10, scope: BTW_ELIGIBLE_SCOPE, client: { module: 'selection.tsx', export: 'BtwSelectionActions' } })
        ctx.ui.timelineRenderer({ id: BTW_JOIN_RENDERER_ID, title: BTW_JOIN_RENDERER_TITLE, kinds: ['helmx.input'], matchMeta: { renderer: BTW_JOIN_REPORT_RENDERER }, client: { module: 'index.tsx', export: 'BtwJoinReportCard' } })
      }
    },
  }
}
