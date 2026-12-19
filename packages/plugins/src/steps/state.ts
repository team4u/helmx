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
}) {
  const { ctx, recordDoc, stepsDoc, now } = deps
  const queue = createKeyedQueue<number>()
  let stopping = false

  const syncSessionDoc = (conversationId: number, record: StepsConversationRecord | undefined): void => {
    const view = toStepsSessionView(record)
    ignoreConversationNotFound(() => { if (view === null) stepsDoc.delete(conversationId); else stepsDoc.set(conversationId, view) })
  }

  const readRecord = (conversationId: number): StepsConversationRecord | undefined =>
    parseStepsConversationRecord(ignoreConversationNotFound(() => recordDoc.get(conversationId)))

  const persistRecord = async (conversationId: number, next: StepsConversationRecord | undefined): Promise<void> => {
    const previous = readRecord(conversationId)
    if (next === undefined) ignoreConversationNotFound(() => recordDoc.delete(conversationId))
    else recordDoc.set(conversationId, next)
    try {
      await recordDoc.flush()
    } catch (err) {
      ignoreConversationNotFound(() => previous === undefined
        ? recordDoc.delete(conversationId)
        : recordDoc.set(conversationId, previous))
      throw err
    }
    syncSessionDoc(conversationId, next)
  }

  const clearRecord = async (conversationId: number): Promise<void> => {
    if (readRecord(conversationId)) await persistRecord(conversationId, undefined)
    else syncSessionDoc(conversationId, undefined)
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
    if (stopping || !readRecord(conversationId)) return Promise.resolve()
    return queue.enqueue(conversationId, async () => {
      const current = stopping ? undefined : readRecord(conversationId)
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
    setStopping: (value: boolean) => { stopping = value },

    hydrate() {
      for (const convId of recordDoc.listConversationIds()) {
        const parsed = readRecord(convId)
        const conv = getConversationOrUndefined(ctx.host, convId)
        if (!parsed || !isStepsConversationEligible(conv)) {
          ignoreConversationNotFound(() => recordDoc.delete(convId))
          continue
        }
        syncSessionDoc(convId, parsed)
      }
    },

    async stop() { stopping = true; await queue.drain() },

    async updateSteps(conversationId: number, rawSteps: unknown) {
      assertActive(conversationId)
      const normalized = normalizeStepItems(rawSteps, (text) => ctx.host.redact(text))
      return enqueueEligible(conversationId, async () => {
        const nextVersion = (readRecord(conversationId)?.version ?? 0) + 1
        const meta = buildStepsPresentationMeta(normalized, nextVersion)
        await persistRecord(conversationId, normalized.length > 0
          ? { steps: normalized, version: nextVersion, updatedAt: now() }
          : undefined)
        return meta
      })
    },

    getView: (conversationId: number) =>
      isStepsConversationEligible(ctx.host.getConversation(conversationId))
        ? toStepsActionView(readRecord(conversationId))
        : createEmptyStepsSessionView(),

    clear: (conversationId: number) =>
      enqueueEligible(conversationId, async () => {
        await clearRecord(conversationId)
        return createEmptyStepsSessionView()
      }),

    dismiss: (conversationId: number) =>
      enqueueEligible(conversationId, async () => {
        const current = readRecord(conversationId)
        if (!current) return createEmptyStepsSessionView()
        if (current.dismissedAtVersion === current.version) return toStepsActionView(current)
        const nextRecord: StepsConversationRecord = { ...current, dismissedAtVersion: current.version }
        await persistRecord(conversationId, nextRecord)
        return toStepsActionView(nextRecord)
      }),

    handleHumanInput: (conversationId: number) =>
      enqueueExisting(conversationId, (cur) =>
        isStepsAllTerminal(cur.steps) ? persistRecord(conversationId, undefined) : clearSettledOutcome(conversationId, cur),
      ),

    handleTurnSettled: (conversationId: number, outcome: StepsSettledOutcome) =>
      enqueueExisting(conversationId, async (cur) => {
        if (isStepsAllCompleted(cur.steps)) await persistRecord(conversationId, undefined)
        else if (isStepsAllTerminal(cur.steps)) await clearSettledOutcome(conversationId, cur)
        else if (cur.settledOutcome !== outcome) await persistRecord(conversationId, { ...cur, settledOutcome: outcome })
      }),

    handleReset: (conversationId: number) => enqueueExisting(conversationId, () => persistRecord(conversationId, undefined)),

    handleRewind(conversationId: number) {
      if (stopping || !isStepsConversationEligible(getConversationOrUndefined(ctx.host, conversationId))) {
        return Promise.resolve()
      }
      return queue.enqueue(conversationId, async () => {
        if (stopping) return
        let latestMeta: StepsToolPresentationMeta | undefined
        try {
          latestMeta = await findLatestVisibleStepsBeforeRewind(conversationId)
        } catch (err) {
          if (isConversationNotFoundError(err)) return
          throw err
        }
        if (stopping) return
        // Only active/incomplete checklists before the rewind cut remain active.
        if (!latestMeta || latestMeta.steps.length === 0 || latestMeta.allTerminal) {
          return clearRecord(conversationId)
        }
        const nextRecord: StepsConversationRecord = {
          steps: latestMeta.steps.map((s) => ({ title: s.title, status: s.status })),
          version: (readRecord(conversationId)?.version ?? 0) + 1,
          updatedAt: now(),
        }
        await persistRecord(conversationId, nextRecord)
      })
    },
  }
}
