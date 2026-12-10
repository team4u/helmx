/**
 * builtin:plan model tools (`plan_save` and `plan_propose`).
 */
import { randomUUID } from 'node:crypto'
import {
  HelmxError,
  s,
  type AskCreateSpec,
  type AskFieldSpec,
  type AskResult,
  type HelmxPluginContext,
  type Infer,
  type PluginToolResultEnvelope,
  type Profile,
} from '@helmx/protocol'
import {
  PLAN_MARKDOWN_MAX_BYTES,
  PLAN_PLUGIN_ID,
  PLAN_SUMMARY_MAX_CHARS,
  PLAN_TITLE_MAX_CHARS,
  PLAN_TOOL_META_SCHEMA,
  PLAN_TOOL_PROPOSE,
  PLAN_TOOL_SAVE,
  isPlanConversationEligible,
  validateAndRedactPlanDraft,
  type PlanApprovedInfo,
  type PlanConversationRecord,
  type PlanDraftSummary,
  type PlanProposeOutcome,
  type PlanToolPresentationMeta,
} from './contracts.js'
import {
  buildPlanHandoffText,
  executeCrossProfilePlanApprovalHandoff,
  loadActiveProfiles,
} from './handoff.js'
import { resolveNextPreviousDraft, type PlanStateManager } from './state.js'
import { errorMessageOf } from '../shared-helpers.js'

const utf8Encoder = new TextEncoder()

type AwaitPlanAskSettled = (
  | { ok: true; askResult: AskResult }
  | { ok: false; error: unknown }
) & {
  latest: PlanConversationRecord | undefined
  clearPendingOnly: () => Promise<void>
}

interface ParsedProposalAnswers {
  decision: string
  feedback: string
  selectedProfileId?: string
  selectedModel?: string
  selectedThinkingLevel?: string
}

const toolError = (message: string, presentationMeta?: PlanToolPresentationMeta): PluginToolResultEnvelope => ({
  output: message,
  isError: true,
  ...(presentationMeta !== undefined ? { presentationMeta } : {}),
})

const proposeMeta = (
  draft: PlanDraftSummary,
  outcome: PlanProposeOutcome,
  extra?: {
    artifactId?: string
    artifactName?: string
    executionModel?: string
    executionProfileId?: string
    handoffConversationId?: number
  },
): PlanToolPresentationMeta => ({
  kind: 'propose',
  title: draft.title,
  version: draft.version,
  outcome,
  ...(extra?.artifactId !== undefined ? { artifactId: extra.artifactId } : {}),
  ...(extra?.artifactName !== undefined ? { artifactName: extra.artifactName } : {}),
  ...(extra?.executionModel !== undefined ? { executionModel: extra.executionModel } : {}),
  ...(extra?.executionProfileId !== undefined ? { executionProfileId: extra.executionProfileId } : {}),
  ...(extra?.handoffConversationId !== undefined ? { handoffConversationId: extra.handoffConversationId } : {}),
})

async function persistRecordOrRollback(
  state: PlanStateManager,
  conversationId: number,
  prevRecord: PlanConversationRecord | undefined,
  nextRecord: PlanConversationRecord,
): Promise<void> {
  state.writeRecord(conversationId, nextRecord)
  try {
    await state.flushStorage()
  } catch (err) {
    if (prevRecord !== undefined) state.writeRecord(conversationId, prevRecord)
    else state.deleteRecord(conversationId)
    throw err
  }
  state.syncProjections(conversationId, nextRecord)
}

async function awaitPlanAsk(params: {
  ctx: HelmxPluginContext
  state: PlanStateManager
  conversationId: number
  askId: string
  askSpec: AskCreateSpec
  signal: AbortSignal | undefined
  onSettled: (outcome: AwaitPlanAskSettled) => Promise<PluginToolResultEnvelope>
}): Promise<PluginToolResultEnvelope> {
  const { ctx, state, conversationId, askId, askSpec, signal, onSettled } = params
  const clearIfMatching = async (latest: PlanConversationRecord | undefined): Promise<void> => {
    if (latest?.pendingAskId !== askId) return
    const { pendingAskId: _cleared, ...rest } = latest
    await persistRecordOrRollback(state, conversationId, latest, rest)
  }

  const runPromise = (async (): Promise<PluginToolResultEnvelope> => {
    const onAbort = () => void state.cancelAskSafe(askId, 'cancelled').catch(() => {})
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()

    let askResult: AskResult | undefined
    let createAskError: unknown
    let hasError = false
    try {
      askResult = await ctx.host.createAsk(askSpec)
    } catch (err) {
      hasError = true
      createAskError = err
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }

    return state.enqueueConversation(conversationId, async () => {
      const latest = state.getRecord(conversationId)
      const clearPendingOnly = () => clearIfMatching(latest)
      return hasError || !askResult
        ? onSettled({ ok: false, error: createAskError, latest, clearPendingOnly })
        : onSettled({ ok: true, askResult, latest, clearPendingOnly })
    })
  })()

  state.trackInFlightAsk(askId, conversationId, runPromise)
  let result: PluginToolResultEnvelope | undefined
  let runErr: unknown
  let hasRunErr = false
  try {
    result = await runPromise
  } catch (err) {
    runErr = err
    hasRunErr = true
  }

  state.deleteInFlightAsk(askId)
  try {
    await state.enqueueConversation(conversationId, () => clearIfMatching(state.getRecord(conversationId)))
  } catch (cleanupErr) {
    const ignorable =
      cleanupErr instanceof HelmxError && (cleanupErr.code === 'plugin_context_closed' || cleanupErr.status === 404)
    if (!ignorable && !hasRunErr) throw cleanupErr
  }

  if (hasRunErr) throw runErr
  return result as PluginToolResultEnvelope
}

async function preparePlanningAsk(params: {
  ctx: HelmxPluginContext
  state: PlanStateManager
  conversationId: number
  toolName: string
}): Promise<
  | {
      ok: true
      askId: string
      expectedStateSeq: number
      current: PlanConversationRecord
      draft: PlanDraftSummary
      currentProfileId: string
      activeProfiles: Profile[]
    }
  | { ok: false; result: PluginToolResultEnvelope }
> {
  const { ctx, state, conversationId, toolName } = params
  return state.enqueueConversation(conversationId, async () => {
    if (state.isStopping()) return { ok: false, result: toolError(`builtin:plan is stopping; cannot run ${toolName}.`) }
    const conv = ctx.host.getConversation(conversationId)
    if (!isPlanConversationEligible(conv)) {
      return { ok: false, result: toolError(`${toolName} is only allowed in top-level human conversations.`) }
    }
    const current = state.getRecord(conversationId)
    if (!current || current.mode !== 'planning') {
      return { ok: false, result: toolError(`${toolName} is only allowed while in planning mode.`) }
    }
    const draft = current.draft
    if (!draft) {
      return { ok: false, result: toolError(`No plan draft exists yet. Call \`${PLAN_TOOL_SAVE}\` first.`) }
    }
    if (current.pendingAskId !== undefined || state.hasInFlightAsk(conversationId)) {
      return {
        ok: false,
        result: toolError(
          `A plan ask (${current.pendingAskId ?? 'in-flight'}) is already pending for this conversation.`,
          proposeMeta(draft, 'error'),
        ),
      }
    }

    const activeProfiles = await loadActiveProfiles(ctx)
    const askId = randomUUID()
    const nextRecord: PlanConversationRecord = {
      ...current,
      conversationId,
      mode: 'planning',
      pendingAskId: askId,
      lastProposedVersion: draft.version,
    }
    await persistRecordOrRollback(state, conversationId, current, nextRecord)
    return {
      ok: true,
      askId,
      expectedStateSeq: conv.stateChangeSeq,
      current: nextRecord,
      draft,
      currentProfileId: conv.profileId,
      activeProfiles,
    }
  })
}

function validateProposeSummary(
  ctx: HelmxPluginContext,
  rawInput: unknown,
): { ok: true; summary: string } | { ok: false; result: PluginToolResultEnvelope } {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (!raw || raw.length > PLAN_SUMMARY_MAX_CHARS) {
    return { ok: false, result: toolError(`plan_propose summary must be a non-empty string within ${PLAN_SUMMARY_MAX_CHARS} characters.`) }
  }
  if (raw.includes('```')) {
    return { ok: false, result: toolError('plan_propose summary must be plain text without triple-backtick code fences (```).') }
  }
  const safeSummary = ctx.host.redact(raw).trim()
  if (!safeSummary || safeSummary.length > PLAN_SUMMARY_MAX_CHARS || safeSummary.includes('```')) {
    return {
      ok: false,
      result: toolError(`plan_propose summary after redaction must be 1-${PLAN_SUMMARY_MAX_CHARS} plain-text characters without code fences.`),
    }
  }
  return { ok: true, summary: safeSummary }
}

function buildExecutionProfileField(
  activeProfiles: ReadonlyArray<Profile>,
  currentProfileId: string,
): AskFieldSpec | undefined {
  if (activeProfiles.length === 0) return undefined
  const sorted = [...activeProfiles].sort((a, b) => {
    if (a.id === currentProfileId) return -1
    if (b.id === currentProfileId) return 1
    return a.id.localeCompare(b.id)
  })
  const hasCurrent = sorted.some((p) => p.id === currentProfileId)
  return {
    name: 'executionProfileId',
    label: {
      en: 'Execution profile (for fresh-context handoff)',
      'zh-CN': '执行角色（新上下文交接，可选）',
    },
    type: 'select',
    required: false,
    defaultValue: hasCurrent ? currentProfileId : '',
    options: sorted.map((p) => {
      const display = p.name?.trim()
      const base = display && display !== p.id ? `${display} (${p.id})` : p.id
      const isCurrent = p.id === currentProfileId
      return {
        value: p.id,
        label: isCurrent
          ? { en: `${base} (current)`, 'zh-CN': `${base}（当前）` }
          : { en: base, 'zh-CN': base },
      }
    }),
  }
}

function buildPlanApprovalAskSpec(params: {
  askId: string
  conversationId: number
  expectedStateSeq: number
  draft: PlanDraftSummary
  summary: string
  configuredExecutionModel?: string
  currentProfileId: string
  activeProfiles: ReadonlyArray<Profile>
}): AskCreateSpec {
  const {
    askId,
    conversationId,
    expectedStateSeq,
    draft,
    summary,
    configuredExecutionModel,
    currentProfileId,
    activeProfiles,
  } = params
  const profileField = buildExecutionProfileField(activeProfiles, currentProfileId)
  return {
    id: askId,
    conversationId,
    ownerPluginId: PLAN_PLUGIN_ID,
    kind: 'approval',
    title: {
      en: `Plan Approval v${draft.version}: ${draft.title}`,
      'zh-CN': `计划审批 v${draft.version}：${draft.title}`,
    },
    description: summary,
    hint: {
      en: 'Tip: To request changes, you can also reply directly in the composer below.',
      'zh-CN': '提示：如需修改计划，也可直接在下方输入框发送意见。',
    },
    expectedStateSeq,
    fields: [
      {
        name: 'decision',
        label: { en: 'Decision', 'zh-CN': '审批决定' },
        type: 'choice',
        required: true,
        defaultValue: 'approve_handoff',
        options: [
          {
            value: 'approve_handoff',
            label: { en: 'Approve & start fresh context', 'zh-CN': '批准并在新上下文执行' },
            recommended: true,
            description: {
              en: 'Archive plan and start execution with a clean context (or hand off to another profile)',
              'zh-CN': '归档计划并以干净上下文开始执行（可选交接给其他角色）',
            },
          },
          { value: 'approve', label: { en: 'Approve & keep current context', 'zh-CN': '批准并在当前上下文继续' } },
          { value: 'revise', label: { en: 'Request revisions', 'zh-CN': '退回修改' } },
        ],
      },
      ...(profileField !== undefined ? [profileField] : []),
      {
        name: 'executionModel',
        label: { en: 'Execution model (optional)', 'zh-CN': '执行模型（可选）' },
        type: 'model',
        required: false,
        defaultValue: configuredExecutionModel ?? '',
        thinkingLevelField: 'executionThinkingLevel',
      },
      {
        name: 'feedback',
        label: { en: 'Additional notes (optional)', 'zh-CN': '补充说明（可选）' },
        type: 'text',
        required: false,
      },
    ],
  }
}

function parsePlanApprovalAnswers(
  ctx: HelmxPluginContext,
  answers: Readonly<Record<string, unknown>>,
): ParsedProposalAnswers {
  const redactOpt = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string' || raw.trim() === '') return undefined
    const v = ctx.host.redact(raw.trim()).trim()
    return v !== '' ? v : undefined
  }
  const selectedProfileId = redactOpt(answers['executionProfileId'])
  const selectedModel = redactOpt(answers['executionModel'])
  const selectedThinkingLevel = redactOpt(answers['executionThinkingLevel'])
  return {
    decision: typeof answers['decision'] === 'string' ? answers['decision'] : '',
    feedback: typeof answers['feedback'] === 'string' ? ctx.host.redact(answers['feedback']).trim() : '',
    ...(selectedProfileId ? { selectedProfileId } : {}),
    ...(selectedModel ? { selectedModel } : {}),
    ...(selectedThinkingLevel ? { selectedThinkingLevel } : {}),
  }
}

async function settlePlanProposal(params: {
  ctx: HelmxPluginContext
  state: PlanStateManager
  conversationId: number
  draft: PlanDraftSummary
  settled: AwaitPlanAskSettled
}): Promise<PluginToolResultEnvelope> {
  const { ctx, state, conversationId, draft, settled } = params
  const effectiveDraft = settled.latest?.draft ?? draft
  const { latest, clearPendingOnly } = settled

  if (!settled.ok) {
    await clearPendingOnly()
    return toolError(
      `Failed to create plan approval ask: ${ctx.host.redact(errorMessageOf(settled.error))}`,
      proposeMeta(effectiveDraft, 'error'),
    )
  }

  const { askResult } = settled
  if (askResult.status === 'superseded') {
    await clearPendingOnly()
    return {
      output:
        'Plan proposal was superseded because the conversation state changed before approval. Review the latest state and propose again when ready.',
      presentationMeta: proposeMeta(effectiveDraft, 'superseded'),
    }
  }
  if (askResult.status === 'cancelled') {
    await clearPendingOnly()
    const exited = !latest || latest.mode === 'normal'
    return {
      output: exited
        ? 'Plan proposal was cancelled and plan mode was exited.'
        : 'Plan proposal was cancelled. Remaining in plan mode so you can revise or ask the user how to proceed.',
      presentationMeta: proposeMeta(effectiveDraft, 'cancelled'),
    }
  }

  const parsed = parsePlanApprovalAnswers(ctx, askResult.answers)
  if (parsed.decision === 'revise') {
    await clearPendingOnly()
    return {
      output: parsed.feedback
        ? `User requested revisions to plan v${effectiveDraft.version} ("${effectiveDraft.title}"):\n${parsed.feedback}\n\nUpdate the draft via \`${PLAN_TOOL_SAVE}\` and call \`${PLAN_TOOL_PROPOSE}\` again.`
        : `User requested revisions to plan v${effectiveDraft.version} ("${effectiveDraft.title}"). Clarify any needed details or update the draft via \`${PLAN_TOOL_SAVE}\`.`,
      presentationMeta: proposeMeta(effectiveDraft, 'revised'),
    }
  }
  if (parsed.decision !== 'approve' && parsed.decision !== 'approve_handoff') {
    await clearPendingOnly()
    return toolError(`Unsupported plan approval decision: ${String(parsed.decision)}`, proposeMeta(effectiveDraft, 'error'))
  }

  const handoffUsed = parsed.decision === 'approve_handoff'
  const sourceConv = ctx.host.getConversation(conversationId)
  const targetProfileId =
    handoffUsed && parsed.selectedProfileId !== undefined && parsed.selectedProfileId !== sourceConv.profileId
      ? parsed.selectedProfileId
      : undefined

  if (targetProfileId !== undefined) {
    let handoffResult: Awaited<ReturnType<typeof executeCrossProfilePlanApprovalHandoff>>
    try {
      handoffResult = await executeCrossProfilePlanApprovalHandoff({
        ctx,
        sourceConversation: sourceConv,
        targetProfileId,
        draft: effectiveDraft,
        feedback: parsed.feedback,
        ...(parsed.selectedModel ? { executionModel: parsed.selectedModel } : {}),
        ...(parsed.selectedThinkingLevel ? { executionThinkingLevel: parsed.selectedThinkingLevel } : {}),
      })
    } catch (err) {
      await clearPendingOnly()
      return toolError(
        `Failed to hand off plan to profile "${targetProfileId}": ${ctx.host.redact(errorMessageOf(err))}. Staying in planning mode.`,
        proposeMeta(effectiveDraft, 'error', {
          executionProfileId: targetProfileId,
          ...(parsed.selectedModel ? { executionModel: parsed.selectedModel } : {}),
        }),
      )
    }

    const { artifact, conversation: targetConv } = handoffResult
    const approved: PlanApprovedInfo = {
      title: effectiveDraft.title,
      version: effectiveDraft.version,
      artifactId: artifact.id,
      artifactName: artifact.name,
      approvedAt: Date.now(),
      handoffUsed: true,
      executionProfileId: targetProfileId,
      handoffConversationId: targetConv.id,
      ...(parsed.selectedModel ? { executionModel: parsed.selectedModel } : {}),
    }

    if (latest) {
      const { pendingAskId: _cleared, ...rest } = latest
      await persistRecordOrRollback(state, conversationId, latest, {
        ...rest,
        conversationId,
        mode: 'normal',
        approved,
      })
    }

    const modelClause = parsed.selectedModel ? ` using model ${parsed.selectedModel}` : ''
    return {
      output: `Plan v${effectiveDraft.version} ("${effectiveDraft.title}") approved, saved as ${artifact.name} (${artifact.id}), and handed off to profile "${targetProfileId}"${modelClause} in conversation #${targetConv.id} (conversation:${targetConv.id}). Plan mode exited on this conversation; execution has moved to conversation #${targetConv.id}.`,
      presentationMeta: proposeMeta(effectiveDraft, 'approved_handoff', {
        artifactId: artifact.id,
        artifactName: artifact.name,
        executionProfileId: targetProfileId,
        handoffConversationId: targetConv.id,
        ...(parsed.selectedModel ? { executionModel: parsed.selectedModel } : {}),
      }),
    }
  }

  let appliedExecutionModel: string | undefined
  if (parsed.selectedModel) {
    try {
      await ctx.host.setConversationRuntimeModel(conversationId, {
        model: parsed.selectedModel,
        ...(parsed.selectedThinkingLevel ? { thinkingLevel: parsed.selectedThinkingLevel } : {}),
        resetOnRunEnd: true,
      })
      appliedExecutionModel = parsed.selectedModel
    } catch (err) {
      await clearPendingOnly()
      return toolError(
        `Failed to switch conversation model to "${parsed.selectedModel}": ${ctx.host.redact(errorMessageOf(err))}. Staying in planning mode.`,
        proposeMeta(effectiveDraft, 'error', { executionModel: parsed.selectedModel }),
      )
    }
  }

  const artifactName = `plan-v${effectiveDraft.version}.md`
  let artifact: Awaited<ReturnType<typeof ctx.host.createArtifact>>
  try {
    artifact = await ctx.host.createArtifact(conversationId, {
      name: artifactName,
      bytes: utf8Encoder.encode(effectiveDraft.markdown),
      mimeType: 'text/markdown',
    })
  } catch (err) {
    await clearPendingOnly()
    return toolError(
      `Failed to save approved plan artifact ${artifactName}: ${ctx.host.redact(errorMessageOf(err))}. Staying in planning mode.`,
      proposeMeta(effectiveDraft, 'error', { executionModel: appliedExecutionModel }),
    )
  }

  const approved: PlanApprovedInfo = {
    title: effectiveDraft.title,
    version: effectiveDraft.version,
    artifactId: artifact.id,
    artifactName: artifact.name,
    approvedAt: Date.now(),
    handoffUsed,
    ...(appliedExecutionModel ? { executionModel: appliedExecutionModel } : {}),
  }

  if (latest) {
    const { pendingAskId: _cleared, ...rest } = latest
    await persistRecordOrRollback(state, conversationId, latest, {
      ...rest,
      conversationId,
      mode: 'normal',
      approved,
    })
  }

  const metaExtra = { artifactId: artifact.id, artifactName: artifact.name, executionModel: appliedExecutionModel }
  if (!handoffUsed) {
    const modelClause = appliedExecutionModel ? ` Conversation model switched to ${appliedExecutionModel}.` : ''
    const fbClause = parsed.feedback ? `\nUser feedback: ${parsed.feedback}` : ''
    return {
      output: `Plan v${effectiveDraft.version} ("${effectiveDraft.title}") approved and saved as artifact ${artifact.name} (${artifact.id}).${modelClause} Plan mode exited.${fbClause}`,
      presentationMeta: proposeMeta(effectiveDraft, 'approved', metaExtra),
    }
  }

  const handoff = buildPlanHandoffText({
    draft: effectiveDraft,
    artifactId: artifact.id,
    artifactName: artifact.name,
    feedback: parsed.feedback,
    executionModel: appliedExecutionModel,
    redact: (text) => ctx.host.redact(text),
  })
  state.markExpectedHandoffReset(conversationId)
  return {
    output: appliedExecutionModel
      ? `Plan v${effectiveDraft.version} ("${effectiveDraft.title}") approved, saved as ${artifact.name} (${artifact.id}), and handing off to ${appliedExecutionModel}.`
      : `Plan v${effectiveDraft.version} ("${effectiveDraft.title}") approved, saved as ${artifact.name} (${artifact.id}), and handing off to a fresh context.`,
    presentationMeta: proposeMeta(effectiveDraft, 'approved_handoff', metaExtra),
    control: { handoff },
  }
}

const PLAN_SAVE_INPUT_SCHEMA = s.object({
  title: s.string({
    minLength: 1,
    maxLength: PLAN_TITLE_MAX_CHARS,
    description: `Concise plan title (1-${PLAN_TITLE_MAX_CHARS} characters)`,
  }),
  markdown: s.string({
    minLength: 1,
    description: `Full self-contained implementation plan in Markdown (1-${PLAN_MARKDOWN_MAX_BYTES} UTF-8 bytes)`,
  }),
})

const PLAN_PROPOSE_INPUT_SCHEMA = s.object({
  summary: s.string({
    minLength: 1,
    maxLength: PLAN_SUMMARY_MAX_CHARS,
    description: `Concise plain-text summary of the proposed plan (1-${PLAN_SUMMARY_MAX_CHARS} chars, no triple-backtick code fences)`,
  }),
})

export function registerPlanTools(
  ctx: HelmxPluginContext,
  state: PlanStateManager,
  getExecutionModel: () => string | undefined,
): void {
  ctx.tool<Infer<typeof PLAN_SAVE_INPUT_SCHEMA>>({
    name: PLAN_TOOL_SAVE,
    description: 'Save or update the current plan draft (plan mode only, top-level human conversations only).',
    promptGuidelines: [
      'Use plan_save only while in plan mode to record or refine a self-contained, review-friendly Markdown implementation plan before calling plan_propose; do not duplicate the plan body in chat.',
    ],
    inputSchema: PLAN_SAVE_INPUT_SCHEMA,
    presentationMetaSchema: PLAN_TOOL_META_SCHEMA,
    async execute(input, context): Promise<PluginToolResultEnvelope> {
      const validated = validateAndRedactPlanDraft(input?.title, input?.markdown, (text) => ctx.host.redact(text))
      if (!validated.ok) return toolError(validated.message)
      const { title, markdown } = validated
      const conversationId = context.conversationId

      return state.enqueueConversation(conversationId, async () => {
        if (state.isStopping()) return toolError('builtin:plan is stopping; cannot save plan draft.')
        if (!isPlanConversationEligible(ctx.host.getConversation(conversationId))) {
          return toolError('plan_save is only allowed in top-level human conversations.')
        }
        const current = state.getRecord(conversationId)
        if ((current?.mode ?? 'normal') !== 'planning') {
          return toolError('plan_save is only allowed while in planning mode.')
        }
        const lineCount = markdown.split(/\r?\n/).length
        const charCount = markdown.length
        const unchanged = current?.draft?.title === title && current.draft.markdown === markdown
        const version = unchanged ? current!.draft!.version : (current?.draft?.version ?? 0) + 1

        if (!unchanged) {
          const previousDraft = resolveNextPreviousDraft(current)
          await persistRecordOrRollback(state, conversationId, current, {
            ...current,
            conversationId,
            mode: 'planning',
            draft: { title, markdown, version, updatedAt: Date.now() },
            ...(previousDraft ? { previousDraft } : {}),
          })
        }

        const prefix = unchanged
          ? `Plan draft v${version} ("${title}") is unchanged (${lineCount} lines, ${charCount} chars). It is already visible`
          : `Saved plan draft v${version}: "${title}" (${lineCount} lines, ${charCount} chars). It is now visible`
        return {
          output: `${prefix} in the Plan panel—do not repeat the plan body in chat; call \`${PLAN_TOOL_PROPOSE}\` when ready for user approval.`,
          presentationMeta: { kind: 'save', title, version, lineCount, charCount },
        }
      })
    },
  })

  ctx.tool<Infer<typeof PLAN_PROPOSE_INPUT_SCHEMA>>({
    name: PLAN_TOOL_PROPOSE,
    description: 'Submit the current saved plan draft for human approval via AskDoc (plan mode only).',
    promptGuidelines: [
      'Call plan_propose only after saving a self-contained draft with plan_save; pass a concise plain-text summary (1-300 chars, no code fences) and avoid repeating the full plan in your chat reply.',
    ],
    inputSchema: PLAN_PROPOSE_INPUT_SCHEMA,
    presentationMetaSchema: PLAN_TOOL_META_SCHEMA,
    async execute(input, context): Promise<PluginToolResultEnvelope> {
      const checkedSummary = validateProposeSummary(ctx, input?.summary)
      if (!checkedSummary.ok) return checkedSummary.result
      if (context.signal?.aborted) return toolError('plan_propose aborted before creating approval prompt.')

      const conversationId = context.conversationId
      const prepared = await preparePlanningAsk({ ctx, state, conversationId, toolName: PLAN_TOOL_PROPOSE })
      if (!prepared.ok) return prepared.result

      const { askId, expectedStateSeq, draft, currentProfileId, activeProfiles } = prepared
      return awaitPlanAsk({
        ctx,
        state,
        conversationId,
        askId,
        askSpec: buildPlanApprovalAskSpec({
          askId,
          conversationId,
          expectedStateSeq,
          draft,
          summary: checkedSummary.summary,
          configuredExecutionModel: getExecutionModel(),
          currentProfileId,
          activeProfiles,
        }),
        signal: context.signal,
        onSettled: (settled) => settlePlanProposal({ ctx, state, conversationId, draft, settled }),
      })
    },
  })
}
