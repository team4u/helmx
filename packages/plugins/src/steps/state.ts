/** builtin:steps state persistence, per-conversation serialization, sessionDoc projection, and lifecycle convergence. */
import { createKeyedMutex } from '@helmx/env-io'
import { HelmxError, isJsonObject, type HelmxPluginContext, type PluginSessionDocHandle } from '@helmx/protocol'
import { getConversationOrUndefined, ignoreConversationNotFound, isConversationNotFoundError } from '../shared-helpers.js'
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
  type StepItem,
  type StepsConversationRecord,
  type StepsSessionView,
  type StepsSettledOutcome,
  type StepsToolPresentationMeta,
} from './contracts.js'

type RecordState = StepsConversationRecord | undefined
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
  const queue = createKeyedMutex<number>()
  let stopping = false

  const syncSessionDoc = (conversationId: number, record: RecordState): void => {
    const view = toStepsSessionView(record)
    ignoreConversationNotFound(() => { if (view === null) stepsDoc.delete(conversationId); else stepsDoc.set(conversationId, view) })
  }

  const readRecord = (conversationId: number): RecordState =>
    parseStepsConversationRecord(ignoreConversationNotFound(() => recordDoc.get(conversationId)))

  // The queued read is also the rollback point. Only publish a view after the durable flush succeeds.
  const commit = async (conversationId: number, previous: RecordState, next: RecordState): Promise<void> => {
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

  const replaceSteps = async (id: number, steps: StepItem[]) => {
    const previous = readRecord(id)
    const version = (previous?.version ?? 0) + 1
    await commit(id, previous, steps.length ? { steps, version, updatedAt: now() } : undefined)
    return version
  }

  const clearRecord = (id: number) => {
    const current = readRecord(id)
    return current ? commit(id, current, undefined) : syncSessionDoc(id, undefined)
  }

  const assertActive = (conversationId: number): void => {
    if (stopping) throw new HelmxError('plugin_stopping', 'builtin:steps is stopping', 409, { conversationId })
  }

  const requireEligible = (conversationId: number): void => {
    assertActive(conversationId)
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
    requireEligible(conversationId)
    return queue.run(conversationId, () => { requireEligible(conversationId); return fn() })
  }

  const transition = (id: number, event: StepsSettledOutcome | 'input' | 'reset'): Promise<void> => {
    if (stopping || !readRecord(id)) return Promise.resolve()
    return queue.run(id, async () => {
      const current = stopping ? undefined : readRecord(id)
      if (!current) return
      const terminal = isStepsAllTerminal(current.steps)
      if (event === 'reset' || (terminal && (event === 'input' || isStepsAllCompleted(current.steps)))) {
        return commit(id, current, undefined)
      }
      const outcome = event === 'input' || terminal ? undefined : event
      if (current.settledOutcome === outcome) return
      const { settledOutcome: _previous, ...rest } = current
      return commit(id, current, outcome ? { ...rest, settledOutcome: outcome } : rest)
    })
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
    prepare() { stopping = false },
    start() {
      stopping = false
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
      return enqueueEligible(conversationId, async () =>
        buildStepsPresentationMeta(normalized, await replaceSteps(conversationId, normalized)))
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
        await commit(conversationId, current, nextRecord)
        return toStepsActionView(nextRecord)
      }),

    transition,

    handleRewind(conversationId: number) {
      if (stopping || !isStepsConversationEligible(getConversationOrUndefined(ctx.host, conversationId))) {
        return Promise.resolve()
      }
      return queue.run(conversationId, async () => {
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
        await replaceSteps(conversationId, latestMeta.steps)
      })
    },
  }
}
