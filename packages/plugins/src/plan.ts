/**
 * builtin:plan: read-only planning mode, structured plan drafting/approval via AskDoc,
 * artifact archival, and optional fresh-context/model handoff.
 */
import {
  COMPOSER_DOCK_SLOT,
  COMPOSER_MENU_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  MODEL_THINKING_LEVELS,
  s,
  type ConversationActionGuardCapability,
  type ExternalAgentContextCapability,
  type Infer,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { resolveTargetConversationId } from './shared-helpers.js'
import {
  PLAN_ACTION_HANDOFF, PLAN_ACTION_HANDOFF_DRAFT, PLAN_BADGES_DOC, PLAN_COMMAND_ID, PLAN_COMMAND_SLASH, PLAN_ELIGIBLE_SCOPE,
  PLAN_HANDOFF_ARGS_MAX_CHARS, PLAN_HANDOFF_COMMAND_ID, PLAN_HANDOFF_COMMAND_SLASH,
  PLAN_HANDOFF_DRAFT_OUTPUT_SCHEMA, PLAN_HANDOFF_GOAL_MAX_CHARS, PLAN_HANDOFF_MAX_BYTES, PLAN_HANDOFF_OUTPUT_SCHEMA,
  PLAN_MARKDOWN_MAX_BYTES, PLAN_MODES, PLAN_MODE_SECTION_ID, PLAN_PANEL_ID, PLAN_PLUGIN_ID, PLAN_RECORD_DOC,
  PLAN_SESSION_DOC, PLAN_SESSION_VIEW_SCHEMA, PLAN_TITLE_MAX_CHARS, PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE,
  isPlanConversationEligible,
  type PlanBadgesDoc, type PlanConversationRecord, type PlanHandoffDraft, type PlanHandoffResult,
  type PlanPluginConfig, type PlanPluginOptions, type PlanSessionView,
} from './plan/contracts.js'
import { buildHandoffDraft, executeStandaloneHandoff, resolveHandoffRequest } from './plan/handoff.js'
import { EXTERNAL_PLAN_MODE_SECTION, registerPlanHooks } from './plan/hooks.js'
import { createEmptyPlanSessionView, createPlanStateManager } from './plan/state.js'
import { registerPlanTools } from './plan/tools.js'

export {
  PLAN_PLUGIN_ID, PLAN_SESSION_DOC, PLAN_BADGES_DOC, PLAN_PANEL_ID, PLAN_COMMAND_ID, PLAN_COMMAND_SLASH,
  PLAN_ACTION_HANDOFF, PLAN_ACTION_HANDOFF_DRAFT, PLAN_HANDOFF_COMMAND_ID, PLAN_HANDOFF_COMMAND_SLASH, PLAN_ELIGIBLE_SCOPE,
  PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE, PLAN_RECORD_DOC, PLAN_MODE_SECTION_ID, PLAN_INPUT_META_KEY,
  PLAN_TITLE_MAX_CHARS, PLAN_MARKDOWN_MAX_BYTES, PLAN_SUMMARY_MAX_CHARS, PLAN_HANDOFF_MAX_BYTES,
  PLAN_HANDOFF_ARGS_MAX_CHARS, PLAN_HANDOFF_GOAL_MAX_CHARS, PLAN_HANDOFF_BRIEFING_MAX_BYTES, PLAN_HANDOFF_PLAN_EXCERPT_MAX_BYTES, PLAN_HANDOFF_RECENT_TURNS,
  PLAN_HANDOFF_MESSAGE_MAX_CHARS, PLAN_HANDOFF_CONTEXT_MAX_BYTES, PLAN_HANDOFF_MATERIAL_MAX_BYTES, PLAN_HANDOFF_MATERIAL_MAX_ENTRIES,
  PLAN_HANDOFF_DISTILL_MAX_TOKENS, PLAN_HANDOFF_KINDS,
  PLAN_MODE_TOOL_WHITELIST, PLAN_SAVE_META_SCHEMA, PLAN_PROPOSE_META_SCHEMA, PLAN_TOOL_META_SCHEMA,
  PLAN_SESSION_VIEW_SCHEMA, PLAN_HANDOFF_OUTPUT_SCHEMA, PLAN_HANDOFF_SOURCE_SCHEMA, PLAN_HANDOFF_DRAFT_OUTPUT_SCHEMA,
  isPlanConversationEligible, asPlanDeletedConversationId, asConversationEntryEvent,
  parsePlanSlashInput, parseHandoffSlashArgs, hasPlanModeInputMeta,
  type PlanMode, type PlanDraftSummary, type PlanApprovedInfo, type PlanSessionView, type PlanHandoffResult,
  type PlanHandoffDraft, type PlanHandoffKind, type PlanHandoffSource,
  type PlanBadgeEntry, type PlanBadgesDoc, type PlanToolPresentationMeta,
  type PlanPluginConfig, type PlanPluginOptions, type PlanConversationRecord,
} from './plan/contracts.js'
export { serializeUpstreamContext } from './plan/handoff.js'
export const PLAN_SKILL_ID = 'plan' as const

export function createPlanPlugin(options: PlanPluginOptions = {}): PluginDefinition {
  const clientAssets = options.clientAssets ?? resolvePluginClientAssets(PLAN_PLUGIN_ID, 'plan', 'plan_client_missing')
  const hasClientAssets = clientAssets.clientRoot !== undefined || clientAssets.prebuiltClientDir !== undefined

  return {
    id: PLAN_PLUGIN_ID,
    name: { en: 'Plan Mode', 'zh-CN': '计划模式' },
    description: {
      en: 'Read-only exploration and structured plan drafting with clarifying questions, AskDoc approval, artifact archival, and optional context/model handoff.',
      'zh-CN': '只读探索与结构化计划草拟：支持结构化澄清、AskDoc 审批、产物归档以及可选的全新上下文/模型交接执行。',
    },
    icon: 'list-tree',
    version: '0.1.0',
    ...clientAssets,
    definePlugin(ctx) {
      ctx.configSchema({
        executionModel: {
          type: 'string',
          format: 'model',
          default: '',
          label: { en: 'Execution model', 'zh-CN': '执行模型' },
          description: {
            en: 'Optional default model or tier (e.g. tier/strong) preselected for execution when approving a plan.',
            'zh-CN': '审批通过计划后默认预选的交接执行模型或档位（如 tier/strong）；审批时可按需调整，留空则默认沿用会话当前模型。',
          },
        },
      })

      const recordDoc = ctx.sessionDoc<PlanConversationRecord | null>(PLAN_RECORD_DOC, null, { public: false, durable: true })
      const planDoc = ctx.sessionDoc<PlanSessionView>(PLAN_SESSION_DOC, createEmptyPlanSessionView(), { public: true, durable: false })
      const badgesDoc = ctx.doc<PlanBadgesDoc>(PLAN_BADGES_DOC, { byConversation: {} }, { public: true, durable: false })
      const getExecutionModel = (): string | undefined => {
        const raw = (ctx.getConfig() as PlanPluginConfig).executionModel
        return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      }
      const state = createPlanStateManager({ ctx, recordDoc, planDoc, badgesDoc })

      ctx.service({
        id: 'plan-runtime',
        prepare() {
          state.setStopping(false)
          state.hydrateRecords()
        },
        async start() {
          state.setStopping(false)
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: PLAN_PLUGIN_ID,
              skillId: PLAN_SKILL_ID,
              relativeDir: 'plan/skill',
              missingErrorCode: 'plan_skill_missing',
            }),
          )
          state.hydrateProjections()
        },
        reconcile: () => state.reconcileOrphanedAsks(),
        liveTasks: () => state.liveTaskLabels(),
        inUse: () => state.inUseItems(),
        stop: () => state.stopAll(),
      })

      registerPlanHooks(ctx, state)
      registerPlanTools(ctx, state, getExecutionModel)

      ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
        assertActionAllowed({ conversationId, pluginId, actionId, idempotent, surface }) {
          if ((surface !== 'run_action' && surface !== 'plugin') || idempotent === true) return
          if (state.getRecord(conversationId)?.mode === 'planning') {
            throw new HelmxError(
              'action_read_only_violation',
              `Cannot execute non-idempotent action '${pluginId}.${actionId}' via ${surface} while conversation #${conversationId} is in planning mode`,
              403,
              { conversationId, pluginId, actionId, surface },
            )
          }
        },
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext({ conversation }) {
          if (!isPlanConversationEligible(conversation) || state.getRecord(conversation.id)?.mode !== 'planning') {
            return []
          }
          return [{ id: PLAN_MODE_SECTION_ID, scope: 'turn_constraint', priority: 100, coversReadOnly: true, text: EXTERNAL_PLAN_MODE_SECTION }]
        },
      })

      const conversationIdProp = s.optional(s.integer({ minimum: 1, description: 'Target conversation ID (defaults to current conversation context)' }))
      const selectorSchema = s.object({ conversationId: conversationIdProp })
      const setModeSchema = s.object({
        conversationId: conversationIdProp,
        mode: s.enum(PLAN_MODES, { description: 'Target plan mode (normal or planning)' }),
      })
      const updateDraftSchema = s.object({
        conversationId: conversationIdProp,
        title: s.string({ minLength: 1, maxLength: PLAN_TITLE_MAX_CHARS, description: `Plan draft title (1-${PLAN_TITLE_MAX_CHARS} characters)` }),
        markdown: s.string({ minLength: 1, description: `Plan draft markdown body (1-${PLAN_MARKDOWN_MAX_BYTES} UTF-8 bytes)` }),
        expectedVersion: s.optional(s.integer({ minimum: 0, description: 'Optional optimistic concurrency draft version check' })),
      })
      const handoffProfileIdProp = s.optional(s.string({ minLength: 1, maxLength: 64, description: 'Target profile ID (defaults to the source conversation profile; a leading @<profileId> in args also works)' }))
      const handoffGoalProp = s.optional(s.string({ minLength: 1, maxLength: PLAN_HANDOFF_GOAL_MAX_CHARS, description: `Handoff goal for the taker (1-${PLAN_HANDOFF_GOAL_MAX_CHARS} characters); always yields a model-distilled briefing around the goal, filtering any existing plan` }))
      const handoffArgsProp = s.optional(s.string({ maxLength: PLAN_HANDOFF_ARGS_MAX_CHARS, description: 'Optional slash-command argument text ("[@<profileId>] <goal>")' }))
      const handoffDraftSchema = s.object({
        conversationId: conversationIdProp,
        profileId: handoffProfileIdProp,
        goal: handoffGoalProp,
        args: handoffArgsProp,
      })
      const handoffSchema = s.object({
        conversationId: conversationIdProp,
        profileId: handoffProfileIdProp,
        goal: handoffGoalProp,
        args: handoffArgsProp,
        draft: s.optional(s.string({ minLength: 1, maxLength: PLAN_HANDOFF_MAX_BYTES, description: `Confirmed opening message from handoff_draft (possibly edited); sent verbatim as the first message (${PLAN_HANDOFF_MAX_BYTES} UTF-8 bytes max, same bound as the draft output). Requires expectedNodeId and expectedCwd` })),
        draftPath: s.optional(s.string({ minLength: 1, maxLength: 4_096, description: 'CLI only: positional path to a plain-text draft file whose content becomes draft; HTTP and Agent callers pass draft directly' })),
        expectedNodeId: s.optional(s.string({ minLength: 1, maxLength: 128, description: 'nodeId from handoff_draft (required with draft; give together with expectedCwd); 409 handoff_target_changed if the target now resolves elsewhere' })),
        expectedCwd: s.optional(s.string({ minLength: 1, maxLength: 4_096, description: 'cwd from handoff_draft (required with draft; give together with expectedNodeId); 409 handoff_target_changed if the target now resolves elsewhere' })),
        title: s.optional(s.string({ minLength: 1, maxLength: PLAN_TITLE_MAX_CHARS, description: `Optional title for the new conversation (1-${PLAN_TITLE_MAX_CHARS} characters; defaults to the goal or the source conversation)` })),
        model: s.optional(s.string({ minLength: 1, maxLength: 200, description: 'Optional model ref (provider/model or tier/<id>) for the new conversation' })),
        thinkingLevel: s.optional(s.enum(MODEL_THINKING_LEVELS, { description: 'Optional thinking level for the new conversation' })),
      })
      const enforceSourceCwdScope = (context: { authKind?: 'user' | 'process'; conversationId?: number }): boolean =>
        context.authKind !== 'user' && (context.conversationId !== undefined || context.authKind === 'process')

      const commonAction = { visibility: 'public' as const, exposeToPrompt: false as const, outputSchema: PLAN_SESSION_VIEW_SCHEMA }
      ctx.action<Infer<typeof selectorSchema>, PlanSessionView>({
        ...commonAction,
        id: 'toggle',
        description: 'Toggle planning mode for a top-level conversation (--conversation-id or --current)',
        inputSchema: selectorSchema,
        handler: (input, context) => state.toggleMode(resolveTargetConversationId(input.conversationId, context)),
      })
      ctx.action<Infer<typeof setModeSchema>, PlanSessionView>({
        ...commonAction,
        id: 'set_mode',
        description: 'Set planning mode (normal or planning) for a top-level conversation (--conversation-id or --current)',
        inputSchema: setModeSchema,
        handler: (input, context) => state.setMode(resolveTargetConversationId(input.conversationId, context), input.mode),
      })
      ctx.action<Infer<typeof selectorSchema>, PlanSessionView>({
        ...commonAction,
        id: 'get',
        description: 'Read current plan mode state, draft, and latest approved plan info for a conversation (--conversation-id or --current)',
        idempotent: true,
        inputSchema: selectorSchema,
        handler: (input, context) => state.getView(resolveTargetConversationId(input.conversationId, context)),
      })
      ctx.action<Infer<typeof updateDraftSchema>, PlanSessionView>({
        ...commonAction,
        id: 'update_draft',
        description: 'Update the plan draft title and markdown for a top-level conversation (--conversation-id or --current)',
        inputSchema: updateDraftSchema,
        handler: (input, context) =>
          state.updateDraft(resolveTargetConversationId(input.conversationId, context), {
            title: input.title,
            markdown: input.markdown,
            ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
          }),
      })
      ctx.action<Infer<typeof handoffDraftSchema>, PlanHandoffDraft>({
        id: PLAN_ACTION_HANDOFF_DRAFT,
        description: 'Prepare the opening handoff message for a target profile without creating anything: a model-distilled briefing around --goal (an existing plan is only excerpted and reconciled with the goal), else the plan verbatim, else the neutral recent-turn excerpt (--conversation-id or --current, --profile-id, --args)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        // Distillation is a model call of unbounded latency; a CLI-side timeout would misreport a finished draft as failed.
        cli: { timeoutMs: 0 },
        inputSchema: handoffDraftSchema,
        outputSchema: PLAN_HANDOFF_DRAFT_OUTPUT_SCHEMA,
        handler: async (input, context) => {
          const sourceConversationId = resolveTargetConversationId(input.conversationId, context)
          const request = await resolveHandoffRequest({ ctx, state, sourceConversationId, input, enforceSourceCwdScope: enforceSourceCwdScope(context) })
          return buildHandoffDraft({ ctx, state, request, ...(context.signal !== undefined ? { signal: context.signal } : {}) })
        },
      })
      ctx.action<Infer<typeof handoffSchema>, PlanHandoffResult>({
        id: PLAN_ACTION_HANDOFF,
        description: 'Hand off to a target profile in a new top-level human conversation: a confirmed draft verbatim (with --expected-node-id and --expected-cwd from handoff_draft), else a model-distilled briefing around --goal, else the plan or recent conversation context (--profile-id, --conversation-id or --current, --title, --model, --thinking-level)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        // No CLI timeout: a timed-out submit is ambiguous (the server may already have created the conversation), so wait for the outcome.
        // `helmx plan handoff <file>` reads a plain-text draft via the generic file positional (no JSON quoting needed).
        cli: {
          command: ['plan', 'handoff'], description: 'Hand off the current plan or conversation context to a target profile', timeoutMs: 0,
          positional: [{ field: 'draftPath', readFileInto: 'draft' }],
        },
        inputSchema: handoffSchema,
        outputSchema: PLAN_HANDOFF_OUTPUT_SCHEMA,
        handler: (input, context) =>
          executeStandaloneHandoff({
            ctx,
            state,
            sourceConversationId: resolveTargetConversationId(input.conversationId, context),
            input,
            enforceSourceCwdScope: enforceSourceCwdScope(context),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          }),
      })

      ctx.ui.command({
        id: PLAN_COMMAND_ID,
        title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' },
        description: { en: 'Toggle read-only plan mode for the current conversation', 'zh-CN': '为当前会话开启或退出只读计划模式' },
        icon: 'list-tree',
        slash: PLAN_COMMAND_SLASH,
        shortcut: 'Ctrl+.',
        actionId: 'toggle',
        input: {},
        scope: PLAN_ELIGIBLE_SCOPE,
        keywords: ['plan', 'planning', 'spec', 'design', '计划', '规划', '方案'],
      })
      ctx.ui.command({
        id: PLAN_HANDOFF_COMMAND_ID,
        title: { en: 'Handoff to profile', 'zh-CN': '交接给角色' },
        description: {
          en: 'Hand off the plan or conversation to a profile, focused on a goal (/handoff [@<profileId>] <goal>)',
          'zh-CN': '围绕目标把计划或会话交接给角色的新会话（/handoff [@<角色>] <目标>）',
        },
        icon: 'arrow-right',
        slash: PLAN_HANDOFF_COMMAND_SLASH,
        acceptsArgs: true,
        argField: 'args',
        // The confirmation dialog lives in the plugin client: without a local handler the host fails explicitly
        // (`requiresClient`) and, as defence in depth, the bound action is the side-effect-free draft preparation.
        actionId: PLAN_ACTION_HANDOFF_DRAFT,
        requiresClient: true,
        scope: PLAN_ELIGIBLE_SCOPE,
        surfaces: ['conversation'],
        keywords: ['handoff', 'hand off', 'transfer', 'profile', 'delegate', '交接', '转交', '角色'],
      })

      if (hasClientAssets) {
        ctx.ui.slot({ id: 'plan-menu-item', target: COMPOSER_MENU_SLOT, order: 20, client: { module: 'index.tsx', export: 'PlanMenuItem' } })
        ctx.ui.slot({ id: 'plan-toolbar', target: COMPOSER_TOOLBAR_SLOT, order: 20, client: { module: 'index.tsx', export: 'PlanToolbarButton' } })
        ctx.ui.slot({ id: 'plan-active-tray', target: COMPOSER_DOCK_SLOT, order: 20, client: { module: 'index.tsx', export: 'PlanActiveTray' } })
        ctx.ui.workbenchPanel({
          id: PLAN_PANEL_ID,
          label: { en: 'Plan', 'zh-CN': '计划' },
          icon: 'list-tree',
          order: 15,
          scope: PLAN_ELIGIBLE_SCOPE,
          badge: { doc: PLAN_BADGES_DOC, byConversationField: 'byConversation' },
          client: { module: 'index.tsx', export: 'PlanWorkbenchPanel' },
        })
        ctx.ui.toolView({ id: 'plan-tool-row', toolNames: [PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE], replaceRow: true, client: { module: 'index.tsx', export: 'PlanToolRow' } })
      }
    },
  }
}
