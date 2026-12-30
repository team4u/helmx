/**
 * builtin:plan state persistence, projection sync, per-conversation serialization, and lifecycle tracking.
 */
import { createKeyedMutex } from '@helmx/env-io'
import {
  HelmxError,
  type ConversationSummary,
  type HelmxPluginContext,
  type PluginInUseItem,
} from '@helmx/protocol'
import { ensureCompanionSkill } from '../companion-skill.js'
import { canAccess } from '../resource-access.js'
import { getConversationOrUndefined, ignoreConversationNotFound } from '../shared-helpers.js'
import {
  PLAN_BADGES_DOC, PLAN_RECORD_DOC, PLAN_SESSION_DOC, isPlanConversationEligible,
  validateAndRedactPlanDraft,
  type PlanBadgeEntry,
  type PlanBadgesDoc,
  type PlanConversationRecord,
  type PlanDraftSummary,
  type PlanMode,
  type PlanSessionView,
} from './contracts.js'

export const PLAN_SKILL_ID = 'plan' as const
export const MAX_PLAN_BADGE_ENTRIES = 200

export function resolveNextPreviousDraft(current: PlanConversationRecord | undefined): PlanDraftSummary | undefined {
  if (!current?.draft) return undefined
  return current.lastProposedVersion !== undefined &&
    current.previousDraft?.version === current.lastProposedVersion &&
    current.draft.version !== current.lastProposedVersion
    ? current.previousDraft
    : current.draft
}

export const createEmptyPlanSessionView = (): PlanSessionView => ({ mode: 'normal', awaitingApproval: false })

export function toPlanSessionView(record: PlanConversationRecord | undefined): PlanSessionView {
  if (!record) return createEmptyPlanSessionView()
  const previousDraft =
    record.previousDraft && record.draft && record.previousDraft.version !== record.draft.version ? record.previousDraft : undefined
  return {
    mode: record.mode,
    awaitingApproval: record.mode === 'planning' && record.pendingAskId !== undefined,
    ...(record.draft ? { draft: record.draft } : {}),
    ...(previousDraft ? { previousDraft } : {}),
    ...(record.approved ? { approved: record.approved } : {}),
  }
}

export function toPlanBadgeEntry(record: PlanConversationRecord | undefined): PlanBadgeEntry | undefined {
  if (!record) return undefined
  if (record.mode === 'planning') {
    if (record.pendingAskId !== undefined) {
      return { count: 1, tone: 'warn', footerText: { en: 'Awaiting plan approval', 'zh-CN': '等待计划审批' } }
    }
    return {
      count: 1,
      tone: 'accent',
      footerText: record.draft
        ? { en: `Plan draft v${record.draft.version}`, 'zh-CN': `计划草稿 v${record.draft.version}` }
        : { en: 'Planning mode', 'zh-CN': '计划模式' },
    }
  }
  if (record.approved) {
    return { count: 1, tone: 'neutral', footerText: { en: `Approved v${record.approved.version}`, 'zh-CN': `已批准 v${record.approved.version}` } }
  }
  if (record.draft) {
    return { count: 1, tone: 'neutral', footerText: { en: `Draft v${record.draft.version}`, 'zh-CN': `草稿 v${record.draft.version}` } }
  }
  return undefined
}

export const shouldPersistPlanRecord = (r: PlanConversationRecord): boolean =>
  r.mode === 'planning' || r.pendingAskId !== undefined || r.draft !== undefined || r.approved !== undefined

const isNotFoundOrSettledError = (err: unknown): boolean =>
  err instanceof HelmxError &&
  (err.status === 404 || err.code === 'ask_already_settled')

const planBadgeRecencyMs = (record: PlanConversationRecord | undefined): number =>
  record ? Math.max(record.approved?.approvedAt ?? 0, record.draft?.updatedAt ?? 0) : 0

export function createPlanStateManager(ctx: HelmxPluginContext) {
  const recordDoc = ctx.sessionDoc<PlanConversationRecord | null>(PLAN_RECORD_DOC, null, { public: false, durable: true })
  const readable = (id: number) => ignoreConversationNotFound(() => canAccess(() => ctx.host.guardConversationAccess(id, 'read')))
  const projectView = (view: PlanSessionView): PlanSessionView => {
    if (view.approved?.handoffConversationId === undefined || readable(view.approved.handoffConversationId)) return view
    const { handoffConversationId: _id, executionProfileId: _profile, ...approved } = view.approved
    return { ...view, approved }
  }
  const planDoc = ctx.sessionDoc(PLAN_SESSION_DOC, createEmptyPlanSessionView(), {
    public: true, durable: false,
    project(view, id) {
      if (id === undefined) throw new HelmxError('session_doc_requires_conversation', 'Plan requires a conversation', 400)
      ctx.host.guardConversationAccess(id, 'read')
      return projectView(view)
    },
  })
  const badgesDoc = ctx.doc<PlanBadgesDoc>(PLAN_BADGES_DOC, { byConversation: {} }, {
    public: true, durable: false,
    project: ({ byConversation }) => ({
      byConversation: Object.fromEntries(Object.entries(byConversation).filter(([id]) => readable(Number(id)))),
    }),
  })

  let stopping = false
  let badgeSequence = 0
  const { run: enqueueConversation } = createKeyedMutex<number>()
  const inFlightAsks = new Map<string, { conversationId: number; promise: Promise<unknown> }>()
  const expectedHandoffResets = new Map<number, number>()
  const recency = new Map<string, number>()

  const getRecord = (conversationId: number): PlanConversationRecord | undefined =>
    ignoreConversationNotFound(() => recordDoc.get(conversationId)) ?? undefined
  const deleteRecord = (conversationId: number): void => {
    ignoreConversationNotFound(() => recordDoc.delete(conversationId))
  }
  const writeRecord = (conversationId: number, record: PlanConversationRecord): void => {
    if (shouldPersistPlanRecord(record)) recordDoc.set(conversationId, record)
    else deleteRecord(conversationId)
  }
  const listAllRecords = (): PlanConversationRecord[] => recordDoc.listConversationIds().map(getRecord).filter(r => !!r)
  // Only retain ordering metadata outside the public projection. Never evict an active plan.
  const updateBadge = (doc: PlanBadgesDoc, id: number, record?: PlanConversationRecord) => {
    const key = String(id)
    const previous = doc.byConversation[key]
    const entry = toPlanBadgeEntry(record)
    if (entry) {
      doc.byConversation[key] = entry
      badgeSequence++
      recency.set(key, planBadgeRecencyMs(record) || badgeSequence)
    } else {
      delete doc.byConversation[key]
      recency.delete(key)
    }
    return previous?.tone !== entry?.tone || previous?.count !== entry?.count ||
      previous?.footerText?.en !== entry?.footerText?.en || previous?.footerText?.['zh-CN'] !== entry?.footerText?.['zh-CN']
  }

  const publishBadges = (doc: PlanBadgesDoc, changed = true) => {
    const overflow = recency.size - MAX_PLAN_BADGE_ENTRIES
    if (overflow > 0) {
      const oldest = [...recency].filter(([key]) => doc.byConversation[key]?.tone === 'neutral')
        .sort((a, b) => a[1] - b[1]).slice(0, overflow)
      for (const [key] of oldest) {
        delete doc.byConversation[key]
        recency.delete(key)
      }
      changed ||= oldest.length > 0
    }
    if (changed) badgesDoc.set(doc)
  }

  const readLiveRecords = (): PlanConversationRecord[] => {
    const live: PlanConversationRecord[] = []
    for (const id of recordDoc.listConversationIds()) {
      const record = getRecord(id)
      const conversation = getConversationOrUndefined(ctx.host, id)
      if (record && conversation && isPlanConversationEligible(conversation) && shouldPersistPlanRecord(record)) live.push(record)
      else deleteRecord(id)
    }
    return live
  }

  const hydrateProjections = (): void => {
    recency.clear()
    const doc: PlanBadgesDoc = { byConversation: {} }
    for (const record of readLiveRecords()) {
      updateBadge(doc, record.conversationId, record)
      ignoreConversationNotFound(() => planDoc.set(record.conversationId, toPlanSessionView(record)))
    }
    publishBadges(doc)
  }

  const syncProjections = (conversationId: number, record: PlanConversationRecord | undefined): void => {
    ignoreConversationNotFound(() => {
      if (record) planDoc.set(conversationId, toPlanSessionView(record))
      else planDoc.delete(conversationId)
    })
    const doc = badgesDoc.get()
    publishBadges(doc, updateBadge(doc, conversationId, record))
  }

  const commitRecord = async (
    conversationId: number,
    prev: PlanConversationRecord | undefined,
    next: PlanConversationRecord,
  ): Promise<void> => {
    writeRecord(conversationId, next)
    try {
      await recordDoc.flush()
    } catch (err) {
      if (prev !== undefined) {
        ignoreConversationNotFound(() => recordDoc.set(conversationId, prev))
      } else {
        deleteRecord(conversationId)
      }
      throw err
    }
    syncProjections(conversationId, shouldPersistPlanRecord(next) ? next : undefined)
  }

  const cancelAskSafe = async (askId: string, reason: 'cancelled' | 'superseded'): Promise<void> => {
    try {
      await ctx.host.cancelAsk(askId, reason)
    } catch (err) {
      if (!isNotFoundOrSettledError(err)) throw err
    }
  }

  // Capture membership before waiting for the previous edit.
  const mutate = <T>(id: number, run: (assertWrite: () => void) => Promise<T>) => {
    const delegation = ctx.host.captureDelegation()
    const assertWrite = ctx.host.guardConversationAccess(id, 'write', delegation)
    const assertRead = ctx.host.guardConversationAccess(id, 'read', delegation)
    return enqueueConversation(id, () => ctx.host.withDelegation(delegation, async () => {
      assertWrite()
      const result = await run(assertWrite)
      assertRead()
      return result
    }))
  }

  const saveDraft = async (
    conversationId: number,
    current: PlanConversationRecord | undefined,
    assertWrite: () => void,
    content: Pick<PlanDraftSummary, 'title' | 'markdown'>,
    expectedVersion?: number,
  ): Promise<PlanConversationRecord & { draft: PlanDraftSummary }> => {
    const currentVersion = current?.draft?.version ?? 0
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new HelmxError('plan_draft_conflict', `Plan draft conflict: expected v${expectedVersion}, current is v${currentVersion}`, 409, {
        expectedVersion, currentVersion,
      })
    }
    if (current?.draft?.title === content.title && current.draft.markdown === content.markdown) {
      return { ...current, draft: current.draft }
    }
    const { pendingAskId, ...rest } = current ?? { conversationId, mode: 'planning' as const }
    if (pendingAskId !== undefined) await cancelAskSafe(pendingAskId, 'superseded')
    assertWrite()
    const previousDraft = resolveNextPreviousDraft(current)
    const next = {
      ...rest,
      draft: { ...content, version: currentVersion + 1, updatedAt: Date.now() },
      ...(previousDraft ? { previousDraft } : {}),
    }
    await commitRecord(conversationId, current, next)
    return next
  }

  const requireEligibleConversation = (conversationId: number): ConversationSummary => {
    const conv = ctx.host.getConversation(conversationId)
    if (!isPlanConversationEligible(conv)) {
      throw new HelmxError(
        'plan_unsupported_conversation',
        `Plan mode is only supported on top-level conversations (conversation ${conv.id} is not eligible)`,
        400,
        { conversationId: conv.id },
      )
    }
    return conv
  }

  const applyModeTransition = async (
    conversationId: number,
    nextMode: PlanMode,
    assertWrite: () => void,
    supersedePending = false,
  ): Promise<PlanSessionView> => {
    const current = getRecord(conversationId)
    let cancelledPendingAskId: string | undefined
    if (current?.pendingAskId !== undefined && (nextMode === 'normal' || supersedePending)) {
      cancelledPendingAskId = current.pendingAskId
      await cancelAskSafe(current.pendingAskId, nextMode === 'normal' ? 'cancelled' : 'superseded')
    }
    assertWrite()
    const latest = getRecord(conversationId)
    const { pendingAskId: latestAskId, ...latestRest } = latest ?? { conversationId, mode: nextMode }
    const keepAsk = nextMode === 'planning' && latestAskId !== undefined && latestAskId !== cancelledPendingAskId
    const nextRecord: PlanConversationRecord = { ...latestRest, conversationId, mode: nextMode, ...(keepAsk ? { pendingAskId: latestAskId } : {}) }
    await commitRecord(conversationId, latest, nextRecord)
    return toPlanSessionView(nextRecord)
  }

  const changeMode = (id: number, mode?: PlanMode) => mutate(id, async assertWrite => {
    requireEligibleConversation(id)
    return applyModeTransition(id, mode ?? (getRecord(id)?.mode === 'planning' ? 'normal' : 'planning'), assertWrite)
  })

  ctx.service({
    id: 'plan-runtime',
    prepare() {
      stopping = false
      readLiveRecords()
    },
    async start() {
      stopping = false
      await ensureCompanionSkill(ctx, PLAN_SKILL_ID)
      hydrateProjections()
    },
    liveTasks: () => Array.from(inFlightAsks, ([id, task]) => `plan:ask:${task.conversationId}:${id}`),
    inUse: (): PluginInUseItem[] =>
      listAllRecords()
        .filter((r) => r.mode === 'planning')
        .map((r) => ({ kind: 'plan_session', id: String(r.conversationId), label: `Conversation #${r.conversationId} is currently in planning mode` })),
    async reconcile() {
      const candidates = listAllRecords().filter((r) => r.pendingAskId && !inFlightAsks.has(r.pendingAskId))
      if (candidates.length === 0) return
      let changed = false
      for (const candidate of candidates) {
        await enqueueConversation(candidate.conversationId, async () => {
          const latest = getRecord(candidate.conversationId)
          if (!latest?.pendingAskId || latest.pendingAskId !== candidate.pendingAskId || inFlightAsks.has(latest.pendingAskId)) return
          await cancelAskSafe(latest.pendingAskId, 'superseded')
          const { pendingAskId: _removed, ...rest } = latest
          writeRecord(candidate.conversationId, rest)
          changed = true
        })
      }
      if (changed) {
        await recordDoc.flush()
        hydrateProjections()
      }
    },
    async stop() {
      stopping = true
      expectedHandoffResets.clear()
      const active = [...inFlightAsks]
      for (const [id] of active) void cancelAskSafe(id, 'cancelled').catch(() => {})
      if (active.length > 0) await Promise.allSettled(active.map(([, task]) => task.promise))
      await recordDoc.flush()
    },
  })

  const clearPendingAsk = async (conversationId: number, askId: string, latest = getRecord(conversationId)) => {
    if (latest?.pendingAskId !== askId) return
    const { pendingAskId: _removed, ...rest } = latest
    await commitRecord(conversationId, latest, rest)
  }

  return {
    isStopping: () => stopping,
    enqueueConversation, mutate, getRecord, commitRecord, saveDraft, cancelAskSafe, clearPendingAsk,
    hasInFlightAsk: (conversationId: number) => [...inFlightAsks.values()].some(task => task.conversationId === conversationId),
    projectView,
    async trackAsk<T>(conversationId: number, askId: string, promise: Promise<T>): Promise<T> {
      inFlightAsks.set(askId, { conversationId, promise })
      const cleanup = () => {
        inFlightAsks.delete(askId)
        return enqueueConversation(conversationId, () => clearPendingAsk(conversationId, askId))
      }
      let result: T
      try { result = await promise } catch (err) {
        // Preserve the original proposal error when cleanup fails too.
        await cleanup().catch(() => {})
        throw err
      }
      try { await cleanup() } catch (err) {
        if (!(err instanceof HelmxError && (err.code === 'plugin_context_closed' || err.status === 404))) throw err
      }
      return result
    },
    requireEligibleConversation,
    getView: (conversationId: number): PlanSessionView =>
      isPlanConversationEligible(ctx.host.getConversation(conversationId))
        ? toPlanSessionView(getRecord(conversationId))
        : createEmptyPlanSessionView(),
    enterPlanningMode: (conversationId: number) =>
      mutate(conversationId, assertWrite => applyModeTransition(conversationId, 'planning', assertWrite, true)),
    supersedePendingAsk: (conversationId: number) =>
      enqueueConversation(conversationId, async () => {
        const askId = getRecord(conversationId)?.pendingAskId
        if (!askId) return
        await cancelAskSafe(askId, 'superseded')
        await clearPendingAsk(conversationId, askId)
      }),
    setMode: (id: number, mode: PlanMode) => changeMode(id, mode),
    toggleMode: (id: number) => changeMode(id),
    updateDraft: (conversationId: number, input: { title: string; markdown: string; expectedVersion?: number }) =>
      mutate(conversationId, async assertWrite => {
        if (stopping) throw new HelmxError('plugin_stopping', 'builtin:plan is stopping', 409, { conversationId })
        requireEligibleConversation(conversationId)
        const current = getRecord(conversationId)
        const mode = current?.mode ?? 'normal'
        if (!current?.draft && mode !== 'planning') {
          throw new HelmxError('validation_error', 'Cannot update plan draft when no draft exists and conversation is not in planning mode', 400, { conversationId })
        }
        const validated = validateAndRedactPlanDraft(input.title, input.markdown, (text) => ctx.host.redact(text))
        if (!validated.ok) throw new HelmxError('validation_error', validated.message, 400, { conversationId })
        return toPlanSessionView(await saveDraft(conversationId, current, assertWrite, { title: validated.title, markdown: validated.markdown }, input.expectedVersion))
      }),
    markExpectedHandoffReset: (conversationId: number) => {
      expectedHandoffResets.set(conversationId, (expectedHandoffResets.get(conversationId) ?? 0) + 1)
    },
    consumeExpectedHandoffReset: (conversationId: number): boolean => {
      const count = expectedHandoffResets.get(conversationId) ?? 0
      if (count <= 0) return false
      if (count === 1) expectedHandoffResets.delete(conversationId)
      else expectedHandoffResets.set(conversationId, count - 1)
      return true
    },
    clearExpectedHandoffReset: (conversationId: number) => { expectedHandoffResets.delete(conversationId) },
    resetConversationState: (conversationId: number) => enqueueConversation(conversationId, async () => {
      if (stopping) return
      const existing = getRecord(conversationId)
      if (!existing) return
      if (existing.pendingAskId !== undefined) await cancelAskSafe(existing.pendingAskId, 'superseded')
      deleteRecord(conversationId)
      await recordDoc.flush()
      syncProjections(conversationId, undefined)
    }),
    cleanupDeletedConversation: (conversationId: number) => enqueueConversation(conversationId, async () => {
      expectedHandoffResets.delete(conversationId)
      // The kernel has removed the session doc by the time it publishes conversation.deleted.
      for (const [askId, task] of inFlightAsks) {
        if (task.conversationId === conversationId) await cancelAskSafe(askId, 'cancelled')
      }
      syncProjections(conversationId, undefined)
    }),
  }
}

export type PlanStateManager = ReturnType<typeof createPlanStateManager>
