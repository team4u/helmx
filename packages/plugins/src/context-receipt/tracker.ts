/**
 * Pure per-conversation state machine for `builtin:context-receipt`.
 *
 * Tracks a bounded FIFO ring buffer of recent request receipts and evaluates
 * Prompt Cache prefix drift only within the same `(model, boundaryEpoch)` baseline
 * so model switches and expected compaction/rewind/reset boundaries never raise false alarms.
 */
import type { ConversationTurnContextEvent } from '@helmx/protocol/browser'
import {
  CONTEXT_RECEIPT_MAX_HISTORY,
  type ContextReceiptBaselineStatus,
  type ContextReceiptChangeReason,
  type ContextReceiptGetResult,
  type ContextReceiptHistoryResult,
  type ContextReceiptRecord,
  type ContextReceiptResetReason,
  type ContextReceiptSection,
  type ContextReceiptSectionDiff,
  type ContextReceiptSessionDoc,
} from './contracts.js'

interface ConversationReceiptState {
  seq: number
  boundaryEpoch: number
  last?: ContextReceiptRecord
  history: ContextReceiptRecord[]
}

const REASON_ORDER: ReadonlyArray<ContextReceiptChangeReason> = [
  'base_system',
  'sections_changed',
  'sections_added',
  'sections_removed',
  'sections_reordered',
  'tools_changed',
]

function estTokensOfChars(chars: number): number {
  return Math.ceil(chars / 4)
}

function commonRelativeOrderChangedIds(
  prevSections: ReadonlyArray<ContextReceiptSection>,
  currSections: ReadonlyArray<{ readonly id: string }>,
): ReadonlySet<string> {
  const prevIdSet = new Set(prevSections.map((s) => s.id))
  const currIdSet = new Set(currSections.map((s) => s.id))
  const prevCommon = prevSections.map((s) => s.id).filter((id) => currIdSet.has(id))
  const currCommon = currSections.map((s) => s.id).filter((id) => prevIdSet.has(id))
  const reordered = new Set<string>()
  for (let i = 0; i < currCommon.length; i += 1) {
    if (currCommon[i] !== prevCommon[i]) {
      reordered.add(currCommon[i]!)
    }
  }
  return reordered
}

export class ContextReceiptTracker {
  private readonly maxHistory: number
  private readonly states = new Map<number, ConversationReceiptState>()

  constructor(options?: { maxHistory?: number }) {
    const raw = options?.maxHistory ?? CONTEXT_RECEIPT_MAX_HISTORY
    this.maxHistory =
      typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? raw : CONTEXT_RECEIPT_MAX_HISTORY
  }

  observe(event: ConversationTurnContextEvent): ContextReceiptSessionDoc {
    let state = this.states.get(event.conversationId)
    if (!state) {
      state = { seq: 0, boundaryEpoch: 0, history: [] }
      this.states.set(event.conversationId, state)
    }

    const seq = state.seq + 1
    state.seq = seq
    const boundaryEpoch = state.boundaryEpoch
    const prev = state.last

    let baselineStatus: ContextReceiptBaselineStatus
    let prefixChanged = false
    let resetReason: ContextReceiptResetReason | undefined
    const reasonSet = new Set<ContextReceiptChangeReason>()
    let sections: ContextReceiptSection[]
    let removedSectionIds: string[] = []
    let addedToolNames: string[] = []
    let removedToolNames: string[] = []

    const buildPlainSections = (): ContextReceiptSection[] =>
      event.sections.map((section) => ({
        id: section.id,
        chars: section.chars,
        estimatedTokens: estTokensOfChars(section.chars),
        sha256: section.sha256,
        diff: 'unchanged',
        ...(section.tone !== undefined ? { tone: section.tone } : {}),
      }))

    if (!prev) {
      baselineStatus = 'reset'
      resetReason = boundaryEpoch > 0 ? 'context_boundary' : 'initial'
      sections = buildPlainSections()
    } else if (prev.boundaryEpoch !== boundaryEpoch) {
      baselineStatus = 'reset'
      resetReason = 'context_boundary'
      sections = buildPlainSections()
    } else if (prev.model !== event.model) {
      baselineStatus = 'reset'
      resetReason = 'model_changed'
      sections = buildPlainSections()
    } else {
      prefixChanged = prev.prefixSha256 !== event.prefixSha256
      baselineStatus = prefixChanged ? 'drifted' : 'stable'

      if (prev.baseSystemSha256 !== event.baseSystemSha256) {
        reasonSet.add('base_system')
      }

      const prevById = new Map(prev.sections.map((s) => [s.id, s]))
      const currIdSet = new Set(event.sections.map((s) => s.id))
      const reorderedCommon = commonRelativeOrderChangedIds(prev.sections, event.sections)
      if (reorderedCommon.size > 0) {
        reasonSet.add('sections_reordered')
      }

      sections = event.sections.map((section) => {
        const prior = prevById.get(section.id)
        let diff: ContextReceiptSectionDiff = 'unchanged'
        if (!prior) {
          diff = 'added'
          reasonSet.add('sections_added')
        } else if (prior.sha256 !== section.sha256) {
          diff = 'changed'
          reasonSet.add('sections_changed')
        } else if (reorderedCommon.has(section.id)) {
          diff = 'reordered'
          reasonSet.add('sections_reordered')
        }
        return {
          id: section.id,
          chars: section.chars,
          estimatedTokens: estTokensOfChars(section.chars),
          sha256: section.sha256,
          diff,
          ...(section.tone !== undefined ? { tone: section.tone } : {}),
        }
      })

      removedSectionIds = prev.sections.filter((s) => !currIdSet.has(s.id)).map((s) => s.id)
      if (removedSectionIds.length > 0) {
        reasonSet.add('sections_removed')
      }

      const prevTools = new Set(prev.toolNames)
      const currTools = new Set(event.toolNames)
      addedToolNames = event.toolNames.filter((name) => !prevTools.has(name))
      removedToolNames = prev.toolNames.filter((name) => !currTools.has(name))
      if (prev.toolsSha256 !== event.toolsSha256) {
        reasonSet.add('tools_changed')
      }
    }

    const changedReasons = REASON_ORDER.filter((reason) => reasonSet.has(reason))
    const warnCount = sections.reduce((count, section) => count + (section.tone === 'warn' ? 1 : 0), 0)

    const record: ContextReceiptRecord = {
      seq,
      conversationId: event.conversationId,
      taskId: event.taskId,
      attempt: event.attempt,
      model: event.model,
      boundaryEpoch,
      at: event.at,
      baseSystemChars: event.baseSystemChars,
      baseSystemEstimatedTokens: estTokensOfChars(event.baseSystemChars),
      baseSystemSha256: event.baseSystemSha256,
      sections,
      sectionsChars: event.sectionsChars,
      sectionsEstimatedTokens: estTokensOfChars(event.sectionsChars),
      sectionsSha256: event.sectionsSha256,
      toolCount: event.toolCount,
      toolNames: [...event.toolNames],
      toolsChars: event.toolsChars,
      toolsEstimatedTokens: estTokensOfChars(event.toolsChars),
      toolsSha256: event.toolsSha256,
      prefixSha256: event.prefixSha256,
      historyMessageCount: event.historyMessageCount,
      historyChars: event.historyChars,
      historyEstimatedTokens: event.historyEstimatedTokens,
      totalEstimatedTokens: event.totalEstimatedTokens,
      baselineStatus,
      prefixChanged,
      ...(resetReason !== undefined ? { resetReason } : {}),
      changedReasons,
      removedSectionIds,
      addedToolNames,
      removedToolNames,
      warnCount,
    }

    state.last = record
    state.history.push(record)
    while (state.history.length > this.maxHistory) {
      state.history.shift()
    }

    return {
      latest: record,
      historyCount: state.history.length,
    }
  }

  /**
   * Record a context invalidation boundary (`pi.reset`, `pi.compaction`, `helmx.rewind`) so the next
   * turn treats the new prefix as an intentional baseline reset instead of a cache drift warning.
   * Returns true when the latest receipt should also be cleared (`clearLatest: true`).
   */
  markContextBoundary(conversationId: number, options?: { clearLatest?: boolean }): boolean {
    let state = this.states.get(conversationId)
    if (!state) {
      state = { seq: 0, boundaryEpoch: 0, history: [] }
      this.states.set(conversationId, state)
    }
    state.boundaryEpoch += 1
    if (options?.clearLatest === true) {
      state.last = undefined
      return true
    }
    return false
  }

  getLatest(conversationId: number): ContextReceiptGetResult {
    const state = this.states.get(conversationId)
    return {
      conversationId,
      latest: state?.last ?? null,
      historyCount: state?.history.length ?? 0,
    }
  }

  getHistory(conversationId: number, limit?: number): ContextReceiptHistoryResult {
    const state = this.states.get(conversationId)
    if (!state || state.history.length === 0) {
      return { conversationId, receipts: [], totalStored: 0 }
    }
    const clampedLimit =
      limit === undefined
        ? this.maxHistory
        : Math.max(1, Math.min(this.maxHistory, Math.trunc(limit)))
    return {
      conversationId,
      receipts: [...state.history].reverse().slice(0, clampedLimit),
      totalStored: state.history.length,
    }
  }

  deleteConversation(conversationId: number): void {
    this.states.delete(conversationId)
  }

  clear(): void {
    this.states.clear()
  }
}
