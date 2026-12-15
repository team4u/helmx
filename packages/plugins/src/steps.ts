/** builtin:steps: live task step checklist driven by `update_steps`. */
import { COMPOSER_DOCK_SLOT, s, type Infer, type PluginDefinition } from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { asConversationEntryEvent, asDeletedConversationId, resolveTargetConversationId } from './shared-helpers.js'
import {
  STEPS_ELIGIBLE_SCOPE,
  STEPS_MAX_ITEMS,
  STEPS_PLUGIN_ID,
  STEPS_PRESENTATION_META_SCHEMA,
  STEPS_RECORD_DOC,
  STEPS_SESSION_DOC,
  STEPS_SESSION_VIEW_SCHEMA,
  STEPS_TOOL_UPDATE,
  UPDATE_STEPS_INPUT_SCHEMA,
  formatStepsToolOutput,
  type StepsConversationRecord,
  type StepsPluginOptions,
  type StepsSessionView,
  type UpdateStepsInput,
} from './steps/contracts.js'
import { createStepsStateManager } from './steps/state.js'

export * from './steps/contracts.js'

export const STEPS_PROMPT_GUIDELINES: string[] = [
  `Call ${STEPS_TOOL_UPDATE} once committed to 3-${STEPS_MAX_ITEMS} distinct steps (aim for 3-8; group small tasks); skip for 1-2 step edits, pure questions, or open-ended exploration, and never invent filler steps.`,
  `Send the full ordered list each time (steps: [] clears; insert additions in-place; mark active/parallel work in_progress). Call ${STEPS_TOOL_UPDATE} in parallel with each step's first tool call, briefly summarize progress when marking a step done, and mark all steps terminal before your final reply.`,
  'Use short imperative titles (2-6 words in user language) without leading numbers, plan IDs, or unnamed code identifiers.',
]

export function createStepsPlugin(options: StepsPluginOptions = {}): PluginDefinition {
  const clientAssets = options.clientAssets ?? resolvePluginClientAssets(STEPS_PLUGIN_ID, 'steps', 'steps_plugin_client_missing')
  const hasClientAssets = clientAssets.clientRoot !== undefined || clientAssets.prebuiltClientDir !== undefined
  const now = options.now ?? Date.now

  return {
    id: STEPS_PLUGIN_ID,
    name: { en: 'Live Steps', 'zh-CN': '实时步骤清单' },
    description: {
      en: 'Live task step checklist above the composer and compact timeline trace updates driven by the update_steps tool.',
      'zh-CN': '由 update_steps 工具驱动的实时步骤清单：在输入框上方展示可折叠进度条，并将时间线更新收敛为紧凑单行轨迹。',
    },
    icon: 'check-square',
    version: '0.1.0',
    ...clientAssets,
    definePlugin(ctx) {
      const recordDoc = ctx.sessionDoc<StepsConversationRecord | null>(STEPS_RECORD_DOC, null, { public: false, durable: true })
      const stepsDoc = ctx.sessionDoc<StepsSessionView | null>(STEPS_SESSION_DOC, null, { public: true, durable: false })
      const state = createStepsStateManager({ ctx, recordDoc, stepsDoc, now })

      ctx.service({
        id: 'steps-runtime',
        prepare: () => { state.setStopping(false) },
        start: () => { state.setStopping(false); state.hydrate() },
        stop: () => state.stop(),
      })

      ctx.tool<UpdateStepsInput>({
        name: STEPS_TOOL_UPDATE,
        description: 'Show a live step checklist for multi-step work (full-list replacement semantics; up to 12 short steps).',
        promptGuidelines: STEPS_PROMPT_GUIDELINES,
        inputSchema: UPDATE_STEPS_INPUT_SCHEMA,
        presentationMetaSchema: STEPS_PRESENTATION_META_SCHEMA,
        scope: STEPS_ELIGIBLE_SCOPE,
        replay: 'safe',
        async execute(input, toolCtx) {
          const { meta } = await state.updateSteps(toolCtx.conversationId, input.steps)
          return { output: formatStepsToolOutput(meta), presentationMeta: meta }
        },
      })

      ctx.hook.onInput(async (payload) => {
        if (!state.isStopping() && payload.input.origin === 'human' && payload.input.whenBusy !== 'reject' && payload.input.whenPendingAsk !== 'reject') {
          await state.handleHumanInput(payload.conversationId)
        }
        return { action: 'continue' }
      }, { priority: -40 })

      ctx.hook.onTurnSettled(async (payload) => {
        if (!state.isStopping()) await state.handleTurnSettled(payload.conversation.id, payload.outcome)
      })

      ctx.host.onEvent('conversation.deleted', async (payload) => {
        const id = asDeletedConversationId(payload)
        if (id !== undefined) await state.handleConversationDeleted(id)
      })

      ctx.host.onEvent('conversation.entry', async (payload) => {
        if (state.isStopping()) return
        const entry = asConversationEntryEvent(payload)
        if (entry?.kind === 'pi.reset') await state.handleReset(entry.conversationId)
        else if (entry?.kind === 'helmx.rewind') await state.handleRewind(entry.conversationId)
      })

      const convInputSchema = s.object({
        conversationId: s.optional(s.integer({ minimum: 1, description: 'Target conversation ID (defaults to current conversation context)' })),
      })
      type ConvInput = Infer<typeof convInputSchema>
      const registerConvAction = (
        id: string, description: string, visibility: 'public' | 'ui',
        fn: (targetId: number) => StepsSessionView | Promise<StepsSessionView>, idempotent?: boolean,
      ) => {
        ctx.action<ConvInput, StepsSessionView>({
          id, description, visibility, exposeToPrompt: false, ...(idempotent ? { idempotent } : {}),
          inputSchema: convInputSchema, outputSchema: STEPS_SESSION_VIEW_SCHEMA,
          handler: (input, context) => fn(resolveTargetConversationId(input.conversationId, context)),
        })
      }

      registerConvAction('get', 'Read current live checklist steps for a conversation (--conversation-id or --current)', 'public', (id) => state.getView(id), true)
      registerConvAction('clear', 'Clear live checklist steps for a top-level human conversation (--conversation-id or --current)', 'public', (id) => state.clear(id))
      registerConvAction('dismiss', 'Dismiss the live checklist tray for the current checklist revision', 'ui', (id) => state.dismiss(id))

      if (hasClientAssets) {
        ctx.ui.slot({ id: 'steps-active-tray', target: COMPOSER_DOCK_SLOT, order: 15, scope: STEPS_ELIGIBLE_SCOPE, client: { module: 'index.tsx', export: 'StepsActiveTray' } })
        ctx.ui.toolView({ id: 'steps-tool-row', toolNames: [STEPS_TOOL_UPDATE], replaceRow: true, foldable: true, client: { module: 'index.tsx', export: 'StepsToolRow' } })
      }
    },
  }
}
