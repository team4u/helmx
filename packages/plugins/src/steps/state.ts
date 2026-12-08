/**
 * builtin:steps state persistence, per-conversation serialization, sessionDoc projection,
 * and lifecycle convergence (turn settlement, human input auto-clear, reset, rewind, delete).
 */
import {
  HelmxError,
  isJsonObject,
  type HelmxPluginContext,
  type PluginSessionDocHandle,
} from '@helmx/protocol'
import {
  createKeyedQueue,
  getConversationOrUndefined,
  ignoreConversationNotFound,
  isConversationNotFoundError,
} from '../shared-helpers.js'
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

const REWIND_SCAN_PAGE_LIMIT = 500

export interface StepsStateManager {
  isStopping(): boolean
  setStopping(stopping: boolean): void
  hydrate(): void
  stop(): Promise<void>
  updateSteps(
    conversationId: number,
    rawSteps: unknown,
  ): Promise<{ view: StepsSessionView | null; meta: StepsToolPresentationMeta }>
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
    const message = entry.model[i]
    if (!isJsonObject(message)) continue
    if (message['role'] !== 'toolResult' && message['role'] !== 'tool') continue
    if (message['toolName'] !== STEPS_TOOL_UPDATE) continue
    if (message['isError'] === true) continue
    const parsed = parseStepsToolPresentationMeta(message['details'])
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
    ignoreConversationNotFound(() => {
      if (view === null) stepsDoc.delete(conversationId)
      else stepsDoc.set(conversationId, view)
    })
  }

  const persistRecord = async (
    conversationId: number,
    nextRecord: StepsConversationRecord | undefined,
  ): Promise<void> => {
    const prevRecord = records.get(conversationId)
    if (nextRecord === undefined || nextRecord.steps.length === 0) {
      records.delete(conversationId)
      ignoreConversationNotFound(() => recordDoc.delete(conversationId))
    } else {
      records.set(conversationId, nextRecord)
      recordDoc.set(conversationId, nextRecord)
    }
    try {
      await recordDoc.flush()
    } catch (err) {
      // Revert synchronous in-memory/sessionDoc mirror on flush failure so memory stays aligned with SQLite.
      if (prevRecord !== undefined) {
        records.set(conversationId, prevRecord)
        ignoreConversationNotFound(() => recordDoc.set(conversationId, prevRecord))
      } else {
        records.delete(conversationId)
        ignoreConversationNotFound(() => recordDoc.delete(conversationId))
      }
      throw err
    }
    syncSessionDoc(conversationId, nextRecord)
  }

  const assertActive = (conversationId: number): void => {
    if (stopping) {
      throw new HelmxError('plugin_stopping', 'builtin:steps is stopping', 409, { conversationId })
    }
  }

  const requireEligibleConversation = (conversationId: number): void => {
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
    requireEligibleConversation(conversationId)
    return queue.enqueue(conversationId, async () => {
      assertActive(conversationId)
      requireEligibleConversation(conversationId)
      return fn()
    })
  }

  const clearSettledOutcome = async (conversationId: number, current: StepsConversationRecord): Promise<void> => {
    if (current.settledOutcome === undefined) return
    const { settledOutcome: _cleared, ...rest } = current
    await persistRecord(conversationId, rest)
  }

  const findLatestVisibleStepsBeforeRewind = async (
    conversationId: number,
  ): Promise<StepsToolPresentationMeta | undefined> => {
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      if (stopping) return undefined
      const detail = await ctx.host.getConversationDetail(conversationId, {
        limit: REWIND_SCAN_PAGE_LIMIT,
        ...(cursor !== undefined ? { cursor } : {}),
      })
      if (stopping) return undefined
      for (let i = detail.entries.length - 1; i >= 0; i--) {
        const entry = detail.entries[i]!
        if (entry.kind === 'pi.reset') {
          return undefined
        }
        const meta = extractStepsMetaFromEntry(entry)
        if (meta !== undefined) {
          return meta
        }
      }
      const next = detail.nextCursor
      if (next === undefined || next === '' || next === cursor || seenCursors.has(next)) break
      seenCursors.add(next)
      cursor = next
    }
    return undefined
  }

  return {
    isStopping: () => stopping,
    setStopping: (value) => {
      stopping = value
    },

    hydrate() {
      records.clear()
      for (const convId of recordDoc.listConversationIds()) {
        let raw: StepsConversationRecord | null | undefined
        ignoreConversationNotFound(() => {
          raw = recordDoc.get(convId)
        })
        if (raw == null) continue
        const parsed = parseStepsConversationRecord(raw)
        const conv = getConversationOrUndefined(ctx.host, convId)
        if (parsed === undefined || conv === undefined || !isStepsConversationEligible(conv)) {
          ignoreConversationNotFound(() => recordDoc.delete(convId))
          continue
        }
        records.set(convId, parsed)
        syncSessionDoc(convId, parsed)
      }
    },

    async stop() {
      stopping = true
      await queue.drain()
      records.clear()
    },

    async updateSteps(conversationId, rawSteps) {
      assertActive(conversationId)
      const normalizedSteps: StepItem[] = normalizeStepItems(rawSteps, (text) => ctx.host.redact(text))
      return enqueueEligible(conversationId, async () => {
        const nextVersion = (records.get(conversationId)?.version ?? 0) + 1
        const meta = buildStepsPresentationMeta(normalizedSteps, nextVersion)
        if (normalizedSteps.length === 0) {
          await persistRecord(conversationId, undefined)
          return { view: null, meta }
        }
        const nextRecord: StepsConversationRecord = { steps: normalizedSteps, version: nextVersion, updatedAt: now() }
        await persistRecord(conversationId, nextRecord)
        return { view: toStepsSessionView(nextRecord), meta }
      })
    },

    getView(conversationId) {
      const conv = ctx.host.getConversation(conversationId)
      return isStepsConversationEligible(conv) ? toStepsActionView(records.get(conversationId)) : createEmptyStepsSessionView()
    },

    clear(conversationId) {
      return enqueueEligible(conversationId, async () => {
        if (records.has(conversationId)) await persistRecord(conversationId, undefined)
        else ignoreConversationNotFound(() => stepsDoc.delete(conversationId))
        return createEmptyStepsSessionView()
      })
    },

    dismiss(conversationId) {
      return enqueueEligible(conversationId, async () => {
        const current = records.get(conversationId)
        if (current === undefined) return createEmptyStepsSessionView()
        if (current.dismissedAtVersion === current.version) return toStepsActionView(current)
        const nextRecord: StepsConversationRecord = { ...current, dismissedAtVersion: current.version }
        await persistRecord(conversationId, nextRecord)
        return toStepsActionView(nextRecord)
      })
    },

    handleHumanInput(conversationId) {
      if (stopping || !records.has(conversationId)) return Promise.resolve()
      return queue.enqueue(conversationId, async () => {
        if (stopping) return
        const current = records.get(conversationId)
        if (current === undefined) return
        if (isStepsAllTerminal(current.steps)) await persistRecord(conversationId, undefined)
        else await clearSettledOutcome(conversationId, current)
      })
    },

    handleTurnSettled(conversationId, outcome) {
      if (stopping || !records.has(conversationId)) return Promise.resolve()
      return queue.enqueue(conversationId, async () => {
        if (stopping) return
        const current = records.get(conversationId)
        if (current === undefined) return
        if (isStepsAllCompleted(current.steps)) {
          await persistRecord(conversationId, undefined)
          return
        }
        if (isStepsAllTerminal(current.steps)) {
          await clearSettledOutcome(conversationId, current)
          return
        }
        if (current.settledOutcome !== outcome) await persistRecord(conversationId, { ...current, settledOutcome: outcome })
      })
    },

    handleReset(conversationId) {
      if (stopping || !records.has(conversationId)) return Promise.resolve()
      return queue.enqueue(conversationId, async () => {
        if (stopping || !records.has(conversationId)) return
        await persistRecord(conversationId, undefined)
      })
    },

    handleRewind(conversationId) {
      if (stopping) return Promise.resolve()
      const conv = getConversationOrUndefined(ctx.host, conversationId)
      if (conv === undefined || !isStepsConversationEligible(conv)) {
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

        // Avoid resurrecting an already-completed checklist when rewinding a subsequent turn;
        // only active/incomplete checklists before the rewind cut remain active.
        if (latestMeta === undefined || latestMeta.steps.length === 0 || latestMeta.allTerminal) {
          if (records.has(conversationId)) {
            await persistRecord(conversationId, undefined)
          } else {
            ignoreConversationNotFound(() => stepsDoc.delete(conversationId))
          }
          return
        }

        const current = records.get(conversationId)
        const nextVersion = (current?.version ?? 0) + 1
        const nextRecord: StepsConversationRecord = {
          steps: latestMeta.steps.map((step) => ({ title: step.title, status: step.status })),
          version: nextVersion,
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
