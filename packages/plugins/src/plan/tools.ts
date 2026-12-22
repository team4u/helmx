/**
 * builtin:plan model tools (`plan_save` and `plan_propose`).
 */
import { randomUUID } from 'node:crypto'
import {
  HelmxError, MODEL_THINKING_LEVELS, isPlainObject, s,
  type AskCreateSpec, type JsonSchema, type AskResult, type ConversationSummary,
  type HelmxPluginContext, type Infer, type PluginToolResultEnvelope, type Profile,
} from '@helmx/protocol'
import { errorMessageOf } from '../shared-helpers.js'
import {
  PLAN_MARKDOWN_MAX_BYTES, PLAN_PLUGIN_ID, PLAN_SUMMARY_MAX_CHARS, PLAN_TITLE_MAX_CHARS,
  PLAN_TOOL_META_SCHEMA, PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE, isPlanConversationEligible, validateAndRedactPlanDraft,
  type PlanApprovedInfo, type PlanConversationRecord, type PlanDraftSummary, type PlanProposeOutcome, type PlanToolPresentationMeta,
} from './contracts.js'
import { buildPlanHandoffText, executeCrossProfilePlanApprovalHandoff, loadActiveProfiles } from './handoff.js'
import type { PlanStateManager } from './state.js'

const utf8Encoder = new TextEncoder()

type AwaitPlanAskSettled = ({ ok: true; askResult: AskResult } | { ok: false; error: unknown }) & {
  latest: PlanConversationRecord | undefined
  clearPendingOnly: () => Promise<void>
}

interface ProposeMetaExtra {
  artifactId?: string
  artifactName?: string
  executionModel?: string
  executionProfileId?: string
  handoffConversationId?: number
}

const toolError = (output: string, presentationMeta?: PlanToolPresentationMeta): PluginToolResultEnvelope => ({
  output, isError: true, ...(presentationMeta !== undefined ? { presentationMeta } : {}),
})

const proposeMeta = (draft: PlanDraftSummary, outcome: PlanProposeOutcome, extra?: ProposeMetaExtra): PlanToolPresentationMeta => {
  const base: PlanToolPresentationMeta = { kind: 'propose', title: draft.title, version: draft.version, outcome }
  if (!extra) return base
  return {
    ...base,
    ...(extra.artifactId !== undefined ? { artifactId: extra.artifactId } : {}),
    ...(extra.artifactName !== undefined ? { artifactName: extra.artifactName } : {}),
    ...(extra.executionModel !== undefined ? { executionModel: extra.executionModel } : {}),
    ...(extra.executionProfileId !== undefined ? { executionProfileId: extra.executionProfileId } : {}),
    ...(extra.handoffConversationId !== undefined ? { handoffConversationId: extra.handoffConversationId } : {}),
  }
}

function checkPlanningPrecondition(
  ctx: HelmxPluginContext,
  state: PlanStateManager,
  conversationId: number,
  toolName: string,
  stoppingAction: string,
): { ok: true; conv: ConversationSummary; current: PlanConversationRecord } | { ok: false; result: PluginToolResultEnvelope } {
  if (state.isStopping()) return { ok: false, result: toolError(`builtin:plan is stopping; cannot ${stoppingAction}.`) }
  const conv = ctx.host.getConversation(conversationId)
  if (!isPlanConversationEligible(conv)) return { ok: false, result: toolError(`${toolName} is only allowed in top-level human conversations.`) }
  const current = state.getRecord(conversationId)
  if (!current || current.mode !== 'planning') return { ok: false, result: toolError(`${toolName} is only allowed while in planning mode.`) }
  return { ok: true, conv, current }
}

async function finalizeApprovedRecord(
  state: PlanStateManager,
  conversationId: number,
  latest: PlanConversationRecord,
  approved: PlanApprovedInfo,
): Promise<void> {
  const { pendingAskId: _cleared, ...rest } = latest
  await state.commitRecord(conversationId, latest, { ...rest, conversationId, mode: 'normal', approved })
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
    await state.commitRecord(conversationId, latest, rest)
  }

  const runPromise = (async (): Promise<PluginToolResultEnvelope> => {
    const onAbort = () => void state.cancelAskSafe(askId, 'cancelled').catch(() => {})
    // createAsk waits for settlement. Retry invalidation if cancellation raced with publication.
    const unsubscribe = ctx.host.onEvent('ask.upsert', (event) => {
      if (!isPlainObject(event) || !isPlainObject(event['ask']) || event['ask']['id'] !== askId) return
      return state.enqueueConversation(conversationId, async () => {
        const record = state.getRecord(conversationId)
        if (signal?.aborted || state.isStopping() || record?.mode === 'normal') {
          await state.cancelAskSafe(askId, 'cancelled')
        } else if (record?.pendingAskId !== askId) {
          await state.cancelAskSafe(askId, 'superseded')
        }
      })
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    let askOutcome: { ok: true; askResult: AskResult } | { ok: false; error: unknown }
    try {
      const askResult: AskResult = signal?.aborted || state.isStopping()
        ? { id: askId, status: 'cancelled', answers: {} }
        : await ctx.host.createAsk(askSpec)
      askOutcome = { ok: true, askResult }
    } catch (error) {
      askOutcome = { ok: false, error }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      unsubscribe()
    }
    return state.enqueueConversation(conversationId, () => {
      const latest = state.getRecord(conversationId)
      return onSettled({ ...askOutcome, latest, clearPendingOnly: () => clearIfMatching(latest) })
    })
  })()

  state.trackInFlightAsk(askId, conversationId, runPromise)
  let settled: { ok: true; value: PluginToolResultEnvelope } | { ok: false; error: unknown }
  try {
    settled = { ok: true, value: await runPromise }
  } catch (error) {
    settled = { ok: false, error }
  } finally {
    state.deleteInFlightAsk(askId)
  }

  try {
    await state.enqueueConversation(conversationId, () => clearIfMatching(state.getRecord(conversationId)))
  } catch (cleanupErr) {
    const ignorable = cleanupErr instanceof HelmxError && (cleanupErr.code === 'plugin_context_closed' || cleanupErr.status === 404)
    if (!ignorable && settled.ok) throw cleanupErr
  }
  if (!settled.ok) throw settled.error
  return settled.value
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
    return { ok: false, result: toolError(`plan_propose summary after redaction must be 1-${PLAN_SUMMARY_MAX_CHARS} plain-text characters without code fences.`) }
  }
  return { ok: true, summary: safeSummary }
}

function buildExecutionProfileField(activeProfiles: ReadonlyArray<Profile>, currentProfileId: string): JsonSchema | undefined {
  if (activeProfiles.length === 0) return undefined
  const sorted = [...activeProfiles].sort((a, b) =>
    a.id === currentProfileId ? -1 : b.id === currentProfileId ? 1 : a.id.localeCompare(b.id),
  )
  return {
    type: 'string',
    'x-helmx': { title: { en: 'Execution profile (for fresh-context handoff)', 'zh-CN': '执行角色（新上下文交接，可选）' } },
    oneOf: sorted.map((p) => {
      const display = p.name?.trim()
      const base = display && display !== p.id ? `${display} (${p.id})` : p.id
      return {
        const: p.id,
        'x-helmx': { title: p.id === currentProfileId ? { en: `${base} (current)`, 'zh-CN': `${base}（当前）` } : base },
      }
    }),
  }
}

function buildPlanApprovalAskSpec(params: {
  askId: string; conversationId: number; expectedStateSeq: number; draft: PlanDraftSummary; summary: string
  configuredExecutionModel?: string; currentProfileId: string; activeProfiles: ReadonlyArray<Profile>
}): AskCreateSpec {
  const { askId, conversationId, expectedStateSeq, draft, summary, configuredExecutionModel, currentProfileId, activeProfiles } = params
  const profileField = buildExecutionProfileField(activeProfiles, currentProfileId)
  return {
    id: askId, conversationId, ownerPluginId: PLAN_PLUGIN_ID, kind: 'approval', cancelOnRestart: true, expectedStateSeq, description: summary,
    title: { en: `Plan Approval v${draft.version}: ${draft.title}`, 'zh-CN': `计划审批 v${draft.version}：${draft.title}` },
    hint: { en: 'Tip: To request changes, you can also reply directly in the composer below.', 'zh-CN': '提示：如需修改计划，也可直接在下方输入框发送意见。' },
    decisions: [
      {
        value: 'approve_handoff', label: { en: 'Approve & start fresh context', 'zh-CN': '批准并在新上下文执行' }, recommended: true, validateAnswers: true,
        description: { en: 'Archive plan and start execution with a clean context (or hand off to another profile)', 'zh-CN': '归档计划并以干净上下文开始执行（可选交接给其他角色）' },
      },
      { value: 'approve', label: { en: 'Approve & keep current context', 'zh-CN': '批准并在当前上下文继续' }, validateAnswers: true },
      { value: 'revise', label: { en: 'Request revisions', 'zh-CN': '退回修改' }, validateAnswers: false },
    ],
    inputSchema: {
      type: 'object', additionalProperties: false, properties: {
        ...(profileField !== undefined ? { executionProfileId: profileField } : {}),
        executionModel: { type: 'string', format: 'model', 'x-helmx': { title: { en: 'Execution model (optional)', 'zh-CN': '执行模型（可选）' }, thinkingLevelField: 'executionThinkingLevel' } },
        executionThinkingLevel: { type: 'string', enum: ['', ...MODEL_THINKING_LEVELS], 'x-helmx': { title: { en: 'Thinking level', 'zh-CN': '思考级别' } } },
        feedback: { type: 'string', 'x-helmx': { title: { en: 'Additional notes (optional)', 'zh-CN': '补充说明（可选）' } } },
      },
    },
    initialValues: {
      ...(profileField !== undefined && activeProfiles.some((p) => p.id === currentProfileId) ? { executionProfileId: currentProfileId } : {}),
      ...(configuredExecutionModel ? { executionModel: configuredExecutionModel } : {}),
    },
  }
}

async function settlePlanProposal(params: {
  ctx: HelmxPluginContext; state: PlanStateManager; conversationId: number; askId: string; draft: PlanDraftSummary; settled: AwaitPlanAskSettled
}): Promise<PluginToolResultEnvelope> {
  const { ctx, state, conversationId, askId, draft, settled } = params
  const { latest, clearPendingOnly } = settled
  const fail = async (message: string, extra?: ProposeMetaExtra): Promise<PluginToolResultEnvelope> => {
    await clearPendingOnly()
    return toolError(message, proposeMeta(draft, 'error', extra))
  }

  if (!settled.ok) return fail(`Failed to create plan approval ask: ${ctx.host.redact(errorMessageOf(settled.error))}`)

  const { askResult } = settled
  if (askResult.status === 'cancelled') {
    await clearPendingOnly()
    return {
      output: !latest || latest.mode === 'normal'
        ? 'Plan proposal was cancelled and plan mode was exited.'
        : 'Plan proposal was cancelled. Remaining in plan mode so you can revise or ask the user how to proceed.',
      presentationMeta: proposeMeta(draft, 'cancelled'),
    }
  }

  // An answer can be accepted by AskDoc while a draft edit holds the Plan queue.
  const currentDraft = latest?.draft
  if (
    askResult.status === 'superseded' || askResult.id !== askId ||
    latest?.mode !== 'planning' || latest.pendingAskId !== askId || latest.lastProposedVersion !== draft.version ||
    currentDraft?.version !== draft.version || currentDraft.title !== draft.title || currentDraft.markdown !== draft.markdown
  ) {
    await clearPendingOnly()
    return {
      output: 'Plan proposal was superseded before approval took effect. Review the current draft and propose again when ready.',
      presentationMeta: proposeMeta(draft, 'superseded'),
    }
  }

  const redactOpt = (raw: unknown): string | undefined =>
    typeof raw === 'string' && raw.trim() !== '' ? ctx.host.redact(raw.trim()).trim() || undefined : undefined
  const decision = askResult.decision
  const feedback = typeof askResult.answers['feedback'] === 'string' ? ctx.host.redact(askResult.answers['feedback']).trim() : ''
  const selectedProfileId = redactOpt(askResult.answers['executionProfileId'])
  const selectedModel = redactOpt(askResult.answers['executionModel'])
  const selectedThinkingLevel = redactOpt(askResult.answers['executionThinkingLevel'])

  if (decision === 'revise') {
    await clearPendingOnly()
    return {
      output: feedback
        ? `User requested revisions to plan v${draft.version} ("${draft.title}"):\n${feedback}\n\nUpdate the draft via \`${PLAN_TOOL_SAVE}\` and call \`${PLAN_TOOL_PROPOSE}\` again.`
        : `User requested revisions to plan v${draft.version} ("${draft.title}"). Clarify any needed details or update the draft via \`${PLAN_TOOL_SAVE}\`.`,
      presentationMeta: proposeMeta(draft, 'revised'),
    }
  }
  if (decision !== 'approve' && decision !== 'approve_handoff') return fail(`Unsupported plan approval decision: ${String(decision)}`)

  const handoffUsed = decision === 'approve_handoff'
  const sourceConv = ctx.host.getConversation(conversationId)
  const targetProfileId = handoffUsed && selectedProfileId && selectedProfileId !== sourceConv.profileId ? selectedProfileId : undefined

  if (targetProfileId !== undefined) {
    let handoffResult: Awaited<ReturnType<typeof executeCrossProfilePlanApprovalHandoff>>
    try {
      handoffResult = await executeCrossProfilePlanApprovalHandoff({
        ctx, sourceConversation: sourceConv, targetProfileId, draft, feedback,
        ...(selectedModel ? { executionModel: selectedModel } : {}),
        ...(selectedThinkingLevel ? { executionThinkingLevel: selectedThinkingLevel } : {}),
      })
    } catch (err) {
      return fail(
        `Failed to hand off plan to profile "${targetProfileId}": ${ctx.host.redact(errorMessageOf(err))}. Staying in planning mode.`,
        { executionProfileId: targetProfileId, executionModel: selectedModel },
      )
    }
    const { artifact, conversation: targetConv } = handoffResult
    await finalizeApprovedRecord(state, conversationId, latest, {
      title: draft.title, version: draft.version, artifactId: artifact.id, artifactName: artifact.name,
      approvedAt: Date.now(), handoffUsed: true, executionProfileId: targetProfileId, handoffConversationId: targetConv.id,
      ...(selectedModel ? { executionModel: selectedModel } : {}),
    })
    const modelClause = selectedModel ? ` using model ${selectedModel}` : ''
    return {
      output: `Plan v${draft.version} ("${draft.title}") approved, saved as ${artifact.name} (${artifact.id}), and handed off to profile "${targetProfileId}"${modelClause} in conversation #${targetConv.id} (conversation:${targetConv.id}). Plan mode exited on this conversation; execution has moved to conversation #${targetConv.id}.`,
      presentationMeta: proposeMeta(draft, 'approved_handoff', {
        artifactId: artifact.id, artifactName: artifact.name, executionProfileId: targetProfileId,
        handoffConversationId: targetConv.id, executionModel: selectedModel,
      }),
    }
  }

  let appliedExecutionModel: string | undefined
  if (selectedModel) {
    try {
      await ctx.host.setConversationRuntimeModel(conversationId, {
        model: selectedModel, ...(selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}), resetOnRunEnd: true,
      })
      appliedExecutionModel = selectedModel
    } catch (err) {
      return fail(
        `Failed to switch conversation model to "${selectedModel}": ${ctx.host.redact(errorMessageOf(err))}. Staying in planning mode.`,
        { executionModel: selectedModel },
      )
    }
  }

  const artifactName = `plan-v${draft.version}.md`
  let artifact: Awaited<ReturnType<typeof ctx.host.createArtifact>>
  try {
    artifact = await ctx.host.createArtifact(conversationId, {
      name: artifactName, bytes: utf8Encoder.encode(draft.markdown), mimeType: 'text/markdown',
    })
  } catch (err) {
    return fail(
      `Failed to save approved plan artifact ${artifactName}: ${ctx.host.redact(errorMessageOf(err))}. Staying in planning mode.`,
      { executionModel: appliedExecutionModel },
    )
  }

  await finalizeApprovedRecord(state, conversationId, latest, {
    title: draft.title, version: draft.version, artifactId: artifact.id, artifactName: artifact.name,
    approvedAt: Date.now(), handoffUsed, ...(appliedExecutionModel ? { executionModel: appliedExecutionModel } : {}),
  })

  const metaExtra: ProposeMetaExtra = { artifactId: artifact.id, artifactName: artifact.name, executionModel: appliedExecutionModel }
  if (!handoffUsed) {
    const modelClause = appliedExecutionModel ? ` Conversation model switched to ${appliedExecutionModel}.` : ''
    const fbClause = feedback ? `\nUser feedback: ${feedback}` : ''
    return {
      output: `Plan v${draft.version} ("${draft.title}") approved and saved as artifact ${artifact.name} (${artifact.id}).${modelClause} Plan mode exited. Read this artifact for the approved plan before implementing it.${fbClause}`,
      presentationMeta: proposeMeta(draft, 'approved', metaExtra),
    }
  }

  const handoff = buildPlanHandoffText({
    draft, artifactId: artifact.id, artifactName: artifact.name, feedback,
    executionModel: appliedExecutionModel, redact: (text) => ctx.host.redact(text),
  })
  state.markExpectedHandoffReset(conversationId)
  return {
    output: appliedExecutionModel
      ? `Plan v${draft.version} ("${draft.title}") approved, saved as ${artifact.name} (${artifact.id}), and handing off to ${appliedExecutionModel}.`
      : `Plan v${draft.version} ("${draft.title}") approved, saved as ${artifact.name} (${artifact.id}), and handing off to a fresh context.`,
    presentationMeta: proposeMeta(draft, 'approved_handoff', metaExtra),
    control: { handoff },
  }
}

const PLAN_SAVE_INPUT_SCHEMA = s.object({
  title: s.string({ minLength: 1, maxLength: PLAN_TITLE_MAX_CHARS, description: `Concise plan title (1-${PLAN_TITLE_MAX_CHARS} characters)` }),
  markdown: s.string({ minLength: 1, description: `Full self-contained implementation plan in Markdown (1-${PLAN_MARKDOWN_MAX_BYTES} UTF-8 bytes)` }),
})

const PLAN_PROPOSE_INPUT_SCHEMA = s.object({
  summary: s.string({
    minLength: 1, maxLength: PLAN_SUMMARY_MAX_CHARS,
    description: `Concise plain-text summary of the proposed plan (1-${PLAN_SUMMARY_MAX_CHARS} chars, no triple-backtick code fences)`,
  }),
})

export function registerPlanTools(ctx: HelmxPluginContext, state: PlanStateManager, getExecutionModel: () => string | undefined): void {
  ctx.tool<Infer<typeof PLAN_SAVE_INPUT_SCHEMA>>({
    name: PLAN_TOOL_SAVE,
    description: 'Save or update the current plan draft (plan mode only, top-level human conversations only).',
    promptGuidelines: [
      'Use plan_save only while in plan mode to record or refine a self-contained, review-friendly Markdown implementation plan before calling plan_propose; do not duplicate the plan body in chat.',
    ],
    inputSchema: PLAN_SAVE_INPUT_SCHEMA,
    presentationMetaSchema: PLAN_TOOL_META_SCHEMA,
    async execute(input, { conversationId }): Promise<PluginToolResultEnvelope> {
      const validated = validateAndRedactPlanDraft(input?.title, input?.markdown, (text) => ctx.host.redact(text))
      if (!validated.ok) return toolError(validated.message)
      const { title, markdown } = validated
      return state.enqueueConversation(conversationId, async () => {
        const pre = checkPlanningPrecondition(ctx, state, conversationId, PLAN_TOOL_SAVE, 'save plan draft')
        if (!pre.ok) return pre.result
        const { current } = pre
        const lineCount = markdown.split(/\r?\n/).length
        const charCount = markdown.length
        const saved = await state.saveDraft(conversationId, current, { title, markdown })
        const { version } = saved.draft
        const unchanged = version === current.draft?.version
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

      const { conversationId } = context
      const { result } = await state.enqueueConversation(conversationId, async () => {
        const pre = checkPlanningPrecondition(ctx, state, conversationId, PLAN_TOOL_PROPOSE, `run ${PLAN_TOOL_PROPOSE}`)
        if (!pre.ok) return pre
        const { conv, current } = pre
        if (!current.draft) return { result: toolError(`No plan draft exists yet. Call \`${PLAN_TOOL_SAVE}\` first.`) }
        if (current.pendingAskId !== undefined || state.hasInFlightAsk(conversationId)) {
          return {
            result: toolError(`A plan ask (${current.pendingAskId ?? 'in-flight'}) is already pending for this conversation.`, proposeMeta(current.draft, 'error')),
          }
        }
        const activeProfiles = await loadActiveProfiles(ctx)
        const askId = randomUUID()
        const draft = { ...current.draft }
        const askSpec = buildPlanApprovalAskSpec({
          askId, conversationId, expectedStateSeq: conv.stateChangeSeq, draft, summary: checkedSummary.summary,
          configuredExecutionModel: getExecutionModel(), currentProfileId: conv.profileId, activeProfiles,
        })
        await state.commitRecord(conversationId, current, {
          ...current, conversationId, mode: 'planning', pendingAskId: askId, lastProposedVersion: draft.version,
        })
        // Start the waiter before releasing the queue without holding it through human approval.
        const result = awaitPlanAsk({
          ctx, state, conversationId, askId, askSpec, signal: context.signal,
          onSettled: (settled) => settlePlanProposal({ ctx, state, conversationId, askId, draft, settled }),
        })
        return { result }
      })
      return result
    },
  })
}
