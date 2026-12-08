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

export interface PlanInFlightAsk {
  askId: string
  conversationId: number
  promise: Promise<unknown>
}

export interface PlanStateManager {
  isStopping(): boolean
  setStopping(stopping: boolean): void
  enqueueConversation<T>(conversationId: number, op: () => Promise<T>): Promise<T>
  getRecord(conversationId: number): PlanConversationRecord | undefined
  writeRecord(conversationId: number, record: PlanConversationRecord): void
  deleteRecord(conversationId: number): void
  listAllRecords(): PlanConversationRecord[]
  flushStorage(): Promise<void>
  syncProjections(conversationId: number, record: PlanConversationRecord | undefined): void
  hydrateRecords(): void
  hydrateProjections(): void
  cancelAskSafe(askId: string, reason: 'cancelled' | 'superseded'): Promise<void>
  trackInFlightAsk(askId: string, conversationId: number, promise: Promise<unknown>): void
  deleteInFlightAsk(askId: string): void
  hasInFlightAsk(conversationId: number): boolean
  liveTaskLabels(): string[]
  inUseItems(): PluginInUseItem[]
  requireEligibleConversation(conversationId: number): ConversationSummary
  getView(conversationId: number): PlanSessionView
  enterPlanningMode(conversationId: number): Promise<PlanSessionView>
  supersedePendingAsk(conversationId: number): Promise<void>
  setMode(conversationId: number, mode: PlanMode): Promise<PlanSessionView>
  toggleMode(conversationId: number): Promise<PlanSessionView>
  updateDraft(
    conversationId: number,
    input: { title: string; markdown: string; expectedVersion?: number },
  ): Promise<PlanSessionView>
  markExpectedHandoffReset(conversationId: number): void
  consumeExpectedHandoffReset(conversationId: number): boolean
  clearExpectedHandoffReset(conversationId: number): void
  resetConversationState(conversationId: number): Promise<void>
  cleanupDeletedConversation(conversationId: number): Promise<void>
  reconcileOrphanedAsks(): Promise<void>
  stopAll(): Promise<void>
}

export const MAX_PLAN_BADGE_ENTRIES = 200

export function resolveNextPreviousDraft(
  current: PlanConversationRecord | undefined,
): PlanDraftSummary | undefined {
  if (!current?.draft) return undefined
  if (
    current.lastProposedVersion !== undefined &&
    current.previousDraft?.version === current.lastProposedVersion &&
    current.draft.version !== current.lastProposedVersion
  ) {
    return current.previousDraft
  }
  return current.draft
}

export const createEmptyPlanSessionView = (): PlanSessionView => ({
  mode: 'normal',
  awaitingApproval: false,
})

export function toPlanSessionView(record: PlanConversationRecord | undefined): PlanSessionView {
  if (!record) return createEmptyPlanSessionView()
  const previousDraft =
    record.previousDraft && record.draft && record.previousDraft.version !== record.draft.version
      ? record.previousDraft
      : undefined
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
    return {
      count: 1,
      tone: 'neutral',
      footerText: { en: `Approved v${record.approved.version}`, 'zh-CN': `已批准 v${record.approved.version}` },
    }
  }
  if (record.draft) {
    return {
      count: 1,
      tone: 'neutral',
      footerText: { en: `Draft v${record.draft.version}`, 'zh-CN': `草稿 v${record.draft.version}` },
    }
  }
  return undefined
}

export const shouldPersistPlanRecord = (record: PlanConversationRecord): boolean =>
  record.mode === 'planning' ||
  record.pendingAskId !== undefined ||
  record.draft !== undefined ||
  record.approved !== undefined

const isNotFoundOrSettledError = (err: unknown): boolean =>
  err instanceof HelmxError &&
  (err.status === 404 || err.status === 409 || err.code === 'not_found' || err.code === 'ask_already_settled')

const planBadgeRecencyMs = (record: PlanConversationRecord | undefined): number =>
  record ? Math.max(record.approved?.approvedAt ?? 0, record.draft?.updatedAt ?? 0) : 0

function prunePlanBadgesMap(
  badgesByConv: Record<string, PlanBadgeEntry>,
  recencyByConv: Map<string, number>,
  writtenJsonByConv: Map<string, string>,
  maxEntries: number,
): boolean {
  const keys = Object.keys(badgesByConv)
  if (keys.length <= maxEntries) return false
  const terminalKeys = keys
    .filter((k) => badgesByConv[k]?.tone === 'neutral')
    .sort((a, b) => (recencyByConv.get(a) ?? 0) - (recencyByConv.get(b) ?? 0))
  const toRemove = terminalKeys.slice(0, keys.length - maxEntries)
  for (const key of toRemove) {
    delete badgesByConv[key]
    writtenJsonByConv.delete(key)
    recencyByConv.delete(key)
  }
  return toRemove.length > 0
}

export function createPlanStateManager(deps: {
  ctx: HelmxPluginContext
  recordDoc: PluginSessionDocHandle<PlanConversationRecord | null>
  planDoc: PluginSessionDocHandle<PlanSessionView>
  badgesDoc: PluginDocHandle<PlanBadgesDoc>
}): PlanStateManager {
  const { ctx, recordDoc, planDoc, badgesDoc } = deps

  let stopping = false
  const convQueue = createKeyedQueue<number>()
  const records = new Map<number, PlanConversationRecord>()
  const inFlightAsks = new Map<string, PlanInFlightAsk>()
  const expectedHandoffResets = new Map<number, number>()
  const writtenBadgeJsonByConv = new Map<string, string>()
  const badgeRecencyByConv = new Map<string, number>()
  let badgeSequence = 0
  let badgesByConv: Record<string, PlanBadgeEntry> = {}
  let badgesHydrated = false

  const enqueueConversation = <T>(conversationId: number, op: () => Promise<T>): Promise<T> =>
    convQueue.enqueue(conversationId, op)
  const badgeKey = (conversationId: number): string => String(conversationId)
  const getRecord = (conversationId: number): PlanConversationRecord | undefined => records.get(conversationId)
  const writeRecord = (conversationId: number, record: PlanConversationRecord): void => {
    if (shouldPersistPlanRecord(record)) {
      records.set(conversationId, record)
      recordDoc.set(conversationId, record)
    } else {
      records.delete(conversationId)
      ignoreConversationNotFound(() => recordDoc.delete(conversationId))
    }
  }
  const deleteRecord = (conversationId: number): void => {
    records.delete(conversationId)
    ignoreConversationNotFound(() => recordDoc.delete(conversationId))
  }
  const listAllRecords = (): PlanConversationRecord[] => [...records.values()]
  const flushStorage = (): Promise<void> => recordDoc.flush()

  const hydrateRecords = (): void => {
    records.clear()
    for (const cid of recordDoc.listConversationIds()) {
      let stored: PlanConversationRecord | null | undefined
      ignoreConversationNotFound(() => {
        stored = recordDoc.get(cid)
      })
      if (stored == null) continue
      const conv = getConversationOrUndefined(ctx.host, cid)
      if (conv === undefined || !isPlanConversationEligible(conv) || !shouldPersistPlanRecord(stored)) {
        ignoreConversationNotFound(() => recordDoc.delete(cid))
        continue
      }
      records.set(cid, stored)
    }
  }

  const applyBadgeEntry = (
    conversationId: number,
    entry: PlanBadgeEntry | undefined,
    recencyMs: number,
  ): boolean => {
    const key = badgeKey(conversationId)
    const nextJson = entry ? JSON.stringify(entry) : ''
    if (entry) {
      badgeSequence += 1
      badgeRecencyByConv.set(key, recencyMs > 0 ? recencyMs : badgeSequence)
    }
    if (writtenBadgeJsonByConv.get(key) === nextJson) return false
    if (!entry) {
      delete badgesByConv[key]
      writtenBadgeJsonByConv.delete(key)
      badgeRecencyByConv.delete(key)
    } else {
      badgesByConv[key] = entry
      writtenBadgeJsonByConv.set(key, nextJson)
    }
    return true
  }

  const hydrateProjections = (): void => {
    hydrateRecords()
    badgesByConv = {}
    writtenBadgeJsonByConv.clear()
    badgeRecencyByConv.clear()
    for (const record of listAllRecords()) {
      applyBadgeEntry(record.conversationId, toPlanBadgeEntry(record), planBadgeRecencyMs(record))
      ignoreConversationNotFound(() => planDoc.set(record.conversationId, toPlanSessionView(record)))
    }
    prunePlanBadgesMap(badgesByConv, badgeRecencyByConv, writtenBadgeJsonByConv, MAX_PLAN_BADGE_ENTRIES)
    badgesHydrated = true
    badgesDoc.set({ byConversation: { ...badgesByConv } })
  }

  const syncProjections = (conversationId: number, record: PlanConversationRecord | undefined): void => {
    if (!badgesHydrated) {
      badgesByConv = { ...badgesDoc.get().byConversation }
      for (const [k, v] of Object.entries(badgesByConv)) writtenBadgeJsonByConv.set(k, JSON.stringify(v))
      badgesHydrated = true
    }
    ignoreConversationNotFound(() => {
      if (record) planDoc.set(conversationId, toPlanSessionView(record))
      else planDoc.delete(conversationId)
    })
    const updated = applyBadgeEntry(conversationId, toPlanBadgeEntry(record), planBadgeRecencyMs(record))
    const pruned = prunePlanBadgesMap(badgesByConv, badgeRecencyByConv, writtenBadgeJsonByConv, MAX_PLAN_BADGE_ENTRIES)
    if (updated || pruned) badgesDoc.set({ byConversation: { ...badgesByConv } })
  }

  const commitRecord = async (
    conversationId: number,
    prev: PlanConversationRecord | undefined,
    next: PlanConversationRecord,
  ): Promise<void> => {
    writeRecord(conversationId, next)
    try {
      await flushStorage()
    } catch (err) {
      // Revert synchronous sessionDoc/memory mirror on flush failure so memory never diverges from SQLite.
      if (prev !== undefined) {
        records.set(conversationId, prev)
        ignoreConversationNotFound(() => recordDoc.set(conversationId, prev))
      } else {
        records.delete(conversationId)
        ignoreConversationNotFound(() => recordDoc.delete(conversationId))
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
    options?: { supersedePending?: boolean },
  ): Promise<PlanSessionView> => {
    const current = getRecord(conversationId)
    let cancelledPendingAskId: string | undefined
    if (current?.pendingAskId !== undefined) {
      if (nextMode === 'normal') {
        cancelledPendingAskId = current.pendingAskId
        await cancelAskSafe(current.pendingAskId, 'cancelled')
      } else if (options?.supersedePending === true) {
        cancelledPendingAskId = current.pendingAskId
        await cancelAskSafe(current.pendingAskId, 'superseded')
      }
    }
    const latest = getRecord(conversationId)
    const keepPendingAskId =
      nextMode === 'planning' &&
      latest?.pendingAskId !== undefined &&
      latest.pendingAskId !== cancelledPendingAskId
        ? latest.pendingAskId
        : undefined
    const nextRecord: PlanConversationRecord = {
      conversationId,
      mode: nextMode,
      ...(keepPendingAskId !== undefined ? { pendingAskId: keepPendingAskId } : {}),
      ...(latest?.draft ? { draft: latest.draft } : {}),
      ...(latest?.previousDraft ? { previousDraft: latest.previousDraft } : {}),
      ...(latest?.lastProposedVersion !== undefined ? { lastProposedVersion: latest.lastProposedVersion } : {}),
      ...(latest?.approved ? { approved: latest.approved } : {}),
    }
    await commitRecord(conversationId, latest, nextRecord)
    return toPlanSessionView(nextRecord)
  }

  const clearConversationState = async (
    conversationId: number,
    cancelReason: 'cancelled' | 'superseded',
    skipIfStopping: boolean,
  ): Promise<void> => {
    if (skipIfStopping && stopping) return
    if (cancelReason === 'cancelled') expectedHandoffResets.delete(conversationId)
    const existing = getRecord(conversationId)
    if (skipIfStopping && !existing) return
    if (existing?.pendingAskId !== undefined) await cancelAskSafe(existing.pendingAskId, cancelReason)
    deleteRecord(conversationId)
    await flushStorage()
    syncProjections(conversationId, undefined)
  }

  return {
    isStopping: () => stopping,
    setStopping: (value) => {
      stopping = value
    },
    enqueueConversation,
    getRecord,
    writeRecord,
    deleteRecord,
    listAllRecords,
    flushStorage,
    syncProjections,
    hydrateRecords,
    hydrateProjections,
    cancelAskSafe,
    trackInFlightAsk: (askId, conversationId, promise) => {
      inFlightAsks.set(askId, { askId, conversationId, promise })
    },
    deleteInFlightAsk: (askId) => {
      inFlightAsks.delete(askId)
    },
    hasInFlightAsk: (conversationId) =>
      [...inFlightAsks.values()].some((task) => task.conversationId === conversationId),
    liveTaskLabels: () =>
      Array.from(inFlightAsks.values(), (task) => `plan:ask:${task.conversationId}:${task.askId}`),
    inUseItems: () =>
      listAllRecords()
        .filter((record) => record.mode === 'planning')
        .map((record) => ({
          kind: 'plan_session',
          id: String(record.conversationId),
          label: `Conversation #${record.conversationId} is currently in planning mode`,
        })),
    requireEligibleConversation,
    getView: (conversationId) =>
      isPlanConversationEligible(ctx.host.getConversation(conversationId))
        ? toPlanSessionView(getRecord(conversationId))
        : createEmptyPlanSessionView(),
    enterPlanningMode: (conversationId) =>
      enqueueConversation(conversationId, () => applyModeTransition(conversationId, 'planning', { supersedePending: true })),
    supersedePendingAsk: (conversationId) =>
      enqueueConversation(conversationId, async () => {
        const askId = getRecord(conversationId)?.pendingAskId
        if (!askId) return
        await cancelAskSafe(askId, 'superseded')
        const latest = getRecord(conversationId)
        if (!latest || latest.pendingAskId !== askId) return
        const { pendingAskId: _removed, ...rest } = latest
        await commitRecord(conversationId, latest, rest)
      }),
    setMode: (conversationId, mode) =>
      enqueueConversation(conversationId, async () => {
        requireEligibleConversation(conversationId)
        return applyModeTransition(conversationId, mode)
      }),
    toggleMode: (conversationId) =>
      enqueueConversation(conversationId, async () => {
        requireEligibleConversation(conversationId)
        const currentMode = getRecord(conversationId)?.mode ?? 'normal'
        return applyModeTransition(conversationId, currentMode === 'planning' ? 'normal' : 'planning')
      }),
    updateDraft: (conversationId, input) =>
      enqueueConversation(conversationId, async () => {
        if (stopping) {
          throw new HelmxError('plugin_stopping', 'builtin:plan is stopping', 409, { conversationId })
        }
        requireEligibleConversation(conversationId)
        const current = getRecord(conversationId)
        const mode = current?.mode ?? 'normal'
        if (!current?.draft && mode !== 'planning') {
          throw new HelmxError(
            'validation_error',
            'Cannot update plan draft when no draft exists and conversation is not in planning mode',
            400,
            { conversationId },
          )
        }
        const currentVersion = current?.draft?.version ?? 0
        if (input.expectedVersion !== undefined) {
          if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
            throw new HelmxError('validation_error', 'expectedVersion must be a non-negative integer', 400)
          }
          if (currentVersion !== input.expectedVersion) {
            throw new HelmxError(
              'plan_draft_conflict',
              `Plan draft conflict: expected v${input.expectedVersion}, current is v${currentVersion}`,
              409,
              { expectedVersion: input.expectedVersion, currentVersion },
            )
          }
        }
        const validated = validateAndRedactPlanDraft(input.title, input.markdown, (text) => ctx.host.redact(text))
        if (!validated.ok) throw new HelmxError('validation_error', validated.message, 400, { conversationId })
        if (current?.draft?.title === validated.title && current.draft.markdown === validated.markdown) {
          return toPlanSessionView(current)
        }
        const previousDraft = resolveNextPreviousDraft(current)
        const nextRecord: PlanConversationRecord = {
          ...current,
          conversationId,
          mode,
          draft: { title: validated.title, markdown: validated.markdown, version: currentVersion + 1, updatedAt: Date.now() },
          ...(previousDraft ? { previousDraft } : {}),
        }
        await commitRecord(conversationId, current, nextRecord)
        return toPlanSessionView(nextRecord)
      }),
    markExpectedHandoffReset: (conversationId) => {
      expectedHandoffResets.set(conversationId, (expectedHandoffResets.get(conversationId) ?? 0) + 1)
    },
    consumeExpectedHandoffReset: (conversationId) => {
      const count = expectedHandoffResets.get(conversationId) ?? 0
      if (count <= 0) return false
      if (count === 1) expectedHandoffResets.delete(conversationId)
      else expectedHandoffResets.set(conversationId, count - 1)
      return true
    },
    clearExpectedHandoffReset: (conversationId) => {
      expectedHandoffResets.delete(conversationId)
    },
    resetConversationState: (conversationId) =>
      enqueueConversation(conversationId, () => clearConversationState(conversationId, 'superseded', true)),
    cleanupDeletedConversation: (conversationId) =>
      enqueueConversation(conversationId, () => clearConversationState(conversationId, 'cancelled', false)),
    reconcileOrphanedAsks: async () => {
      const candidates = listAllRecords().filter((r) => r.pendingAskId && !inFlightAsks.has(r.pendingAskId))
      if (candidates.length === 0) return
      let changed = false
      for (const candidate of candidates) {
        await enqueueConversation(candidate.conversationId, async () => {
          const latest = getRecord(candidate.conversationId)
          if (!latest?.pendingAskId || latest.pendingAskId !== candidate.pendingAskId) return
          await cancelAskSafe(latest.pendingAskId, 'superseded')
          const { pendingAskId: _removed, ...rest } = latest
          writeRecord(candidate.conversationId, rest)
          changed = true
        })
      }
      if (changed) {
        await flushStorage()
        hydrateProjections()
      }
    },
    stopAll: async () => {
      stopping = true
      expectedHandoffResets.clear()
      const active = [...inFlightAsks.values()]
      for (const task of active) void cancelAskSafe(task.askId, 'cancelled').catch(() => {})
      if (active.length > 0) await Promise.allSettled(active.map((task) => task.promise))
      records.clear()
      await flushStorage()
    },
  }
}
