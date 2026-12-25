/**
 * builtin:plan state persistence, projection sync, per-conversation serialization, and lifecycle tracking.
 */
import {
  HelmxError,
  type ConversationSummary,
  type HelmxPluginContext,
  type PluginDocHandle,
  type PluginInUseItem,
  type PluginSessionDocHandle,
} from '@helmx/protocol'
import { createKeyedQueue, getConversationOrUndefined, ignoreConversationNotFound } from '../shared-helpers.js'
import {
  isPlanConversationEligible,
  validateAndRedactPlanDraft,
  type PlanBadgeEntry,
  type PlanBadgesDoc,
  type PlanConversationRecord,
  type PlanDraftSummary,
  type PlanMode,
  type PlanSessionView,
} from './contracts.js'

interface PlanInFlightAsk {
  askId: string
  conversationId: number
  promise: Promise<unknown>
}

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

export function createPlanStateManager(deps: {
  ctx: HelmxPluginContext
  recordDoc: PluginSessionDocHandle<PlanConversationRecord | null>
  planDoc: PluginSessionDocHandle<PlanSessionView>
  badgesDoc: PluginDocHandle<PlanBadgesDoc>
}) {
  const { ctx, recordDoc, planDoc, badgesDoc } = deps

  let stopping = false
  let badgeSequence = 0
  let badgesHydrated = false
  const { enqueue: enqueueConversation } = createKeyedQueue<number>()
  const inFlightAsks = new Map<string, PlanInFlightAsk>()
  const expectedHandoffResets = new Map<number, number>()
  const badges = new Map<string, { entry: PlanBadgeEntry; json: string; recency: number }>()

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
  const publishBadgesDoc = () => badgesDoc.set({
    byConversation: Object.fromEntries(Array.from(badges, ([key, value]) => [key, value.entry])),
  })

  const pruneBadges = (): boolean => {
    if (badges.size <= MAX_PLAN_BADGE_ENTRIES) return false
    const toRemove = [...badges.entries()]
      .filter(([, v]) => v.entry.tone === 'neutral')
      .sort((a, b) => a[1].recency - b[1].recency)
      .slice(0, badges.size - MAX_PLAN_BADGE_ENTRIES)
    for (const [key] of toRemove) badges.delete(key)
    return toRemove.length > 0
  }

  const updateBadge = (conversationId: number, record?: PlanConversationRecord): boolean => {
    const key = String(conversationId)
    const entry = toPlanBadgeEntry(record)
    if (!entry) return badges.delete(key)
    const previous = badges.get(key)
    const json = JSON.stringify(entry)
    const timestamp = planBadgeRecencyMs(record)
    badgeSequence += 1
    badges.set(key, { entry, json, recency: timestamp > 0 ? timestamp : badgeSequence })
    return previous?.json !== json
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
    badges.clear()
    for (const record of readLiveRecords()) {
      updateBadge(record.conversationId, record)
      ignoreConversationNotFound(() => planDoc.set(record.conversationId, toPlanSessionView(record)))
    }
    pruneBadges()
    badgesHydrated = true
    publishBadgesDoc()
  }

  const syncProjections = (conversationId: number, record: PlanConversationRecord | undefined): void => {
    if (!badgesHydrated) {
      for (const [k, entry] of Object.entries(badgesDoc.get().byConversation)) {
        badges.set(k, { entry, json: JSON.stringify(entry), recency: 0 })
      }
      badgesHydrated = true
    }
    ignoreConversationNotFound(() => {
      if (record) planDoc.set(conversationId, toPlanSessionView(record))
      else planDoc.delete(conversationId)
    })
    if (updateBadge(conversationId, record) || pruneBadges()) publishBadgesDoc()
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

  const saveDraft = async (
    conversationId: number,
    current: PlanConversationRecord | undefined,
    content: Pick<PlanDraftSummary, 'title' | 'markdown'>,
  ): Promise<PlanConversationRecord & { draft: PlanDraftSummary }> => {
    if (current?.draft?.title === content.title && current.draft.markdown === content.markdown) {
      return { ...current, draft: current.draft }
    }
    const { pendingAskId, ...rest } = current ?? { conversationId, mode: 'planning' as const }
    if (pendingAskId !== undefined) await cancelAskSafe(pendingAskId, 'superseded')
    const previousDraft = resolveNextPreviousDraft(current)
    const next = {
      ...rest,
      draft: { ...content, version: (current?.draft?.version ?? 0) + 1, updatedAt: Date.now() },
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
    supersedePending = false,
  ): Promise<PlanSessionView> => {
    const current = getRecord(conversationId)
    let cancelledPendingAskId: string | undefined
    if (current?.pendingAskId !== undefined && (nextMode === 'normal' || supersedePending)) {
      cancelledPendingAskId = current.pendingAskId
      await cancelAskSafe(current.pendingAskId, nextMode === 'normal' ? 'cancelled' : 'superseded')
    }
    const latest = getRecord(conversationId)
    const { pendingAskId: latestAskId, ...latestRest } = latest ?? { conversationId, mode: nextMode }
    const keepAsk = nextMode === 'planning' && latestAskId !== undefined && latestAskId !== cancelledPendingAskId
    const nextRecord: PlanConversationRecord = { ...latestRest, conversationId, mode: nextMode, ...(keepAsk ? { pendingAskId: latestAskId } : {}) }
    await commitRecord(conversationId, latest, nextRecord)
    return toPlanSessionView(nextRecord)
  }

  const changeMode = (id: number, mode?: PlanMode) => enqueueConversation(id, async () => {
    requireEligibleConversation(id)
    return applyModeTransition(id, mode ?? (getRecord(id)?.mode === 'planning' ? 'normal' : 'planning'))
  })

  return {
    isStopping: () => stopping,
    setStopping: (value: boolean) => { stopping = value },
    enqueueConversation,
    getRecord,
    listAllRecords,
    commitRecord,
    saveDraft,
    pruneRecords: () => { readLiveRecords() },
    hydrateProjections,
    cancelAskSafe,
    trackInFlightAsk: (askId: string, conversationId: number, promise: Promise<unknown>) => {
      inFlightAsks.set(askId, { askId, conversationId, promise })
    },
    deleteInFlightAsk: (askId: string) => { inFlightAsks.delete(askId) },
    hasInFlightAsk: (conversationId: number) => [...inFlightAsks.values()].some((task) => task.conversationId === conversationId),
    liveTaskLabels: () => Array.from(inFlightAsks.values(), (t) => `plan:ask:${t.conversationId}:${t.askId}`),
    inUseItems: (): PluginInUseItem[] =>
      listAllRecords()
        .filter((r) => r.mode === 'planning')
        .map((r) => ({ kind: 'plan_session', id: String(r.conversationId), label: `Conversation #${r.conversationId} is currently in planning mode` })),
    requireEligibleConversation,
    getView: (conversationId: number): PlanSessionView =>
      isPlanConversationEligible(ctx.host.getConversation(conversationId))
        ? toPlanSessionView(getRecord(conversationId))
        : createEmptyPlanSessionView(),
    enterPlanningMode: (conversationId: number) =>
      enqueueConversation(conversationId, () => applyModeTransition(conversationId, 'planning', true)),
    supersedePendingAsk: (conversationId: number) =>
      enqueueConversation(conversationId, async () => {
        const askId = getRecord(conversationId)?.pendingAskId
        if (!askId) return
        await cancelAskSafe(askId, 'superseded')
        const latest = getRecord(conversationId)
        if (!latest || latest.pendingAskId !== askId) return
        const { pendingAskId: _removed, ...rest } = latest
        await commitRecord(conversationId, latest, rest)
      }),
    setMode: (id: number, mode: PlanMode) => changeMode(id, mode),
    toggleMode: (id: number) => changeMode(id),
    updateDraft: (conversationId: number, input: { title: string; markdown: string; expectedVersion?: number }) =>
      enqueueConversation(conversationId, async () => {
        if (stopping) throw new HelmxError('plugin_stopping', 'builtin:plan is stopping', 409, { conversationId })
        requireEligibleConversation(conversationId)
        const current = getRecord(conversationId)
        const mode = current?.mode ?? 'normal'
        if (!current?.draft && mode !== 'planning') {
          throw new HelmxError('validation_error', 'Cannot update plan draft when no draft exists and conversation is not in planning mode', 400, { conversationId })
        }
        const currentVersion = current?.draft?.version ?? 0
        if (input.expectedVersion !== undefined) {
          if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
            throw new HelmxError('validation_error', 'expectedVersion must be a non-negative integer', 400)
          }
          if (currentVersion !== input.expectedVersion) {
            throw new HelmxError('plan_draft_conflict', `Plan draft conflict: expected v${input.expectedVersion}, current is v${currentVersion}`, 409, {
              expectedVersion: input.expectedVersion,
              currentVersion,
            })
          }
        }
        const validated = validateAndRedactPlanDraft(input.title, input.markdown, (text) => ctx.host.redact(text))
        if (!validated.ok) throw new HelmxError('validation_error', validated.message, 400, { conversationId })
        return toPlanSessionView(await saveDraft(conversationId, current, { title: validated.title, markdown: validated.markdown }))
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
      for (const task of inFlightAsks.values()) {
        if (task.conversationId === conversationId) await cancelAskSafe(task.askId, 'cancelled')
      }
      syncProjections(conversationId, undefined)
    }),
    reconcileOrphanedAsks: async () => {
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
    stopAll: async () => {
      stopping = true
      expectedHandoffResets.clear()
      const active = [...inFlightAsks.values()]
      for (const task of active) void cancelAskSafe(task.askId, 'cancelled').catch(() => {})
      if (active.length > 0) await Promise.allSettled(active.map((task) => task.promise))
      await recordDoc.flush()
    },
  }
}

export type PlanStateManager = ReturnType<typeof createPlanStateManager>
