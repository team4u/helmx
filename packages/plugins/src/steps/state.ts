/** builtin:steps state persistence, per-conversation serialization, sessionDoc projection, and lifecycle convergence. */
import { HelmxError, isJsonObject, type HelmxPluginContext, type PluginSessionDocHandle } from '@helmx/protocol'
import { createKeyedQueue, getConversationOrUndefined, ignoreConversationNotFound, isConversationNotFoundError } from '../shared-helpers.js'
import {
  STEPS_TOOL_UPDATE,
  buildStepsPresentationMeta,
  createEmptyStepsSessionView,
  isStepsAllCompleted,
  isStepsAllTerminal,
  isStepsConversationEligible,
  normalizeStepItems,
  parseStepsConversationRecord,
  parseStepsToolPresentationMeta,
  toStepsActionView,
  toStepsSessionView,
  type StepsConversationRecord,
  type StepsSessionView,
  type StepsSettledOutcome,
  type StepsToolPresentationMeta,
} from './contracts.js'

const REWIND_SCAN_PAGE_LIMIT = 500

export interface StepsStateManager {
  isStopping(): boolean
  setStopping(stopping: boolean): void
  hydrate(): void
  stop(): Promise<void>
  updateSteps(conversationId: number, rawSteps: unknown): Promise<{ view: StepsSessionView | null; meta: StepsToolPresentationMeta }>
  getView(conversationId: number): StepsSessionView
  clear(conversationId: number): Promise<StepsSessionView>
  dismiss(conversationId: number): Promise<StepsSessionView>
  handleHumanInput(conversationId: number): Promise<void>
  handleTurnSettled(conversationId: number, outcome: StepsSettledOutcome): Promise<void>
  handleReset(conversationId: number): Promise<void>
  handleRewind(conversationId: number): Promise<void>
  handleConversationDeleted(conversationId: number): Promise<void>
}

function extractStepsMetaFromEntry(entry: { kind: string; model?: unknown[] }): StepsToolPresentationMeta | undefined {
  if (entry.kind !== 'pi.tool-result' || !Array.isArray(entry.model)) return undefined
  for (let i = entry.model.length - 1; i >= 0; i--) {
    const m = entry.model[i]
    if (!isJsonObject(m) || (m['role'] !== 'toolResult' && m['role'] !== 'tool') || m['toolName'] !== STEPS_TOOL_UPDATE || m['isError'] === true) continue
    const parsed = parseStepsToolPresentationMeta(m['details'])
    if (parsed !== undefined) return parsed
  }
  return undefined
}

export function createStepsStateManager(deps: {
  ctx: HelmxPluginContext
  recordDoc: PluginSessionDocHandle<StepsConversationRecord | null>
  stepsDoc: PluginSessionDocHandle<StepsSessionView | null>
  now: () => number
}): StepsStateManager {
  const { ctx, recordDoc, stepsDoc, now } = deps
  const queue = createKeyedQueue<number>()
  const records = new Map<number, StepsConversationRecord>()
  let stopping = false

  const syncSessionDoc = (conversationId: number, record: StepsConversationRecord | undefined): void => {
    const view = toStepsSessionView(record)
    ignoreConversationNotFound(() => { if (view === null) stepsDoc.delete(conversationId); else stepsDoc.set(conversationId, view) })
  }

  const writeRecord = (conversationId: number, record: StepsConversationRecord | undefined, tolerateMissing: boolean): void => {
    if (!record || record.steps.length === 0) {
      records.delete(conversationId)
      ignoreConversationNotFound(() => recordDoc.delete(conversationId))
    } else {
      records.set(conversationId, record)
      if (tolerateMissing) ignoreConversationNotFound(() => recordDoc.set(conversationId, record))
      else recordDoc.set(conversationId, record)
    }
  }

  const persistRecord = async (conversationId: number, nextRecord: StepsConversationRecord | undefined): Promise<void> => {
    const prevRecord = records.get(conversationId)
    writeRecord(conversationId, nextRecord, false)
    try {
      await recordDoc.flush()
    } catch (err) {
      // Revert synchronous mirror on flush failure so memory stays aligned with SQLite.
      writeRecord(conversationId, prevRecord, true)
      throw err
    }
    syncSessionDoc(conversationId, nextRecord)
  }

  const assertActive = (conversationId: number): void => {
    if (stopping) throw new HelmxError('plugin_stopping', 'builtin:steps is stopping', 409, { conversationId })
  }

  const requireEligible = (conversationId: number): void => {
    const conv = ctx.host.getConversation(conversationId)
    if (!isStepsConversationEligible(conv)) {
      throw new HelmxError(
        'steps_unsupported_conversation',
        `Live steps checklist is only supported on top-level conversations (conversation ${conv.id} is not eligible)`,
        403,
        { conversationId: conv.id },
      )
    }
  }

  const enqueueEligible = <T>(conversationId: number, fn: () => Promise<T>): Promise<T> => {
    assertActive(conversationId)
    requireEligible(conversationId)
    return queue.enqueue(conversationId, async () => { assertActive(conversationId); requireEligible(conversationId); return fn() })
  }

  const enqueueExisting = (conversationId: number, fn: (current: StepsConversationRecord) => Promise<void>): Promise<void> => {
    if (stopping || !records.has(conversationId)) return Promise.resolve()
    return queue.enqueue(conversationId, async () => {
      const current = stopping ? undefined : records.get(conversationId)
      if (current) await fn(current)
    })
  }

  const clearSettledOutcome = async (conversationId: number, current: StepsConversationRecord): Promise<void> => {
    if (current.settledOutcome === undefined) return
    const { settledOutcome: _cleared, ...rest } = current
    await persistRecord(conversationId, rest)
  }

  const findLatestVisibleStepsBeforeRewind = async (conversationId: number): Promise<StepsToolPresentationMeta | undefined> => {
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      if (stopping) return undefined
      const detail = await ctx.host.getConversationDetail(conversationId, { limit: REWIND_SCAN_PAGE_LIMIT, ...(cursor ? { cursor } : {}) })
      if (stopping) return undefined
      for (let i = detail.entries.length - 1; i >= 0; i--) {
        const entry = detail.entries[i]!
        if (entry.kind === 'pi.reset') return undefined
        const meta = extractStepsMetaFromEntry(entry)
        if (meta !== undefined) return meta
      }
      const next = detail.nextCursor
      if (!next || next === cursor || seenCursors.has(next)) break
      seenCursors.add(next)
      cursor = next
    }
    return undefined
  }

  return {
    isStopping: () => stopping,
    setStopping: (value) => { stopping = value },

    hydrate() {
      records.clear()
      for (const convId of recordDoc.listConversationIds()) {
        const raw = ignoreConversationNotFound(() => recordDoc.get(convId))
        if (raw == null) continue
        const parsed = parseStepsConversationRecord(raw)
        const conv = getConversationOrUndefined(ctx.host, convId)
        if (!parsed || !isStepsConversationEligible(conv)) {
          ignoreConversationNotFound(() => recordDoc.delete(convId))
          continue
        }
        records.set(convId, parsed)
        syncSessionDoc(convId, parsed)
      }
    },

    async stop() { stopping = true; await queue.drain(); records.clear() },

    async updateSteps(conversationId, rawSteps) {
      assertActive(conversationId)
      const normalized = normalizeStepItems(rawSteps, (text) => ctx.host.redact(text))
      return enqueueEligible(conversationId, async () => {
        const nextVersion = (records.get(conversationId)?.version ?? 0) + 1
        const meta = buildStepsPresentationMeta(normalized, nextVersion)
        if (normalized.length === 0) {
          await persistRecord(conversationId, undefined)
          return { view: null, meta }
        }
        const nextRecord: StepsConversationRecord = { steps: normalized, version: nextVersion, updatedAt: now() }
        await persistRecord(conversationId, nextRecord)
        return { view: toStepsSessionView(nextRecord), meta }
      })
    },

    getView: (conversationId) =>
      isStepsConversationEligible(ctx.host.getConversation(conversationId))
        ? toStepsActionView(records.get(conversationId))
        : createEmptyStepsSessionView(),

    clear: (conversationId) =>
      enqueueEligible(conversationId, async () => {
        if (records.has(conversationId)) await persistRecord(conversationId, undefined)
        else ignoreConversationNotFound(() => stepsDoc.delete(conversationId))
        return createEmptyStepsSessionView()
      }),

    dismiss: (conversationId) =>
      enqueueEligible(conversationId, async () => {
        const current = records.get(conversationId)
        if (!current) return createEmptyStepsSessionView()
        if (current.dismissedAtVersion === current.version) return toStepsActionView(current)
        const nextRecord: StepsConversationRecord = { ...current, dismissedAtVersion: current.version }
        await persistRecord(conversationId, nextRecord)
        return toStepsActionView(nextRecord)
      }),

    handleHumanInput: (conversationId) =>
      enqueueExisting(conversationId, (cur) =>
        isStepsAllTerminal(cur.steps) ? persistRecord(conversationId, undefined) : clearSettledOutcome(conversationId, cur),
      ),

    handleTurnSettled: (conversationId, outcome) =>
      enqueueExisting(conversationId, async (cur) => {
        if (isStepsAllCompleted(cur.steps)) await persistRecord(conversationId, undefined)
        else if (isStepsAllTerminal(cur.steps)) await clearSettledOutcome(conversationId, cur)
        else if (cur.settledOutcome !== outcome) await persistRecord(conversationId, { ...cur, settledOutcome: outcome })
      }),

    handleReset: (conversationId) => enqueueExisting(conversationId, () => persistRecord(conversationId, undefined)),

    handleRewind(conversationId) {
      if (stopping || !isStepsConversationEligible(getConversationOrUndefined(ctx.host, conversationId))) {
        return Promise.resolve()
      }
      return queue.enqueue(conversationId, async () => {
        if (stopping) return
        let latestMeta: StepsToolPresentationMeta | undefined
        try {
          latestMeta = await findLatestVisibleStepsBeforeRewind(conversationId)
        } catch (err) {
          if (isConversationNotFoundError(err)) {
            if (records.has(conversationId)) await persistRecord(conversationId, undefined)
            return
          }
          throw err
        }
        if (stopping) return
        // Only active/incomplete checklists before the rewind cut remain active.
        if (!latestMeta || latestMeta.steps.length === 0 || latestMeta.allTerminal) {
          if (records.has(conversationId)) await persistRecord(conversationId, undefined)
          else ignoreConversationNotFound(() => stepsDoc.delete(conversationId))
          return
        }
        const nextRecord: StepsConversationRecord = {
          steps: latestMeta.steps.map((s) => ({ title: s.title, status: s.status })),
          version: (records.get(conversationId)?.version ?? 0) + 1,
          updatedAt: now(),
        }
        await persistRecord(conversationId, nextRecord)
      })
    },

    handleConversationDeleted(conversationId) {
      if (!records.has(conversationId)) {
        ignoreConversationNotFound(() => recordDoc.delete(conversationId))
        return Promise.resolve()
      }
      return queue.enqueue(conversationId, async () => {
        records.delete(conversationId)
        ignoreConversationNotFound(() => recordDoc.delete(conversationId))
        await recordDoc.flush().catch(() => {})
        ignoreConversationNotFound(() => stepsDoc.delete(conversationId))
      })
    },
  }
}
