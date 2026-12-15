/**
 * Pure per-conversation state machine for `builtin:context-receipt`.
 * Tracks a bounded FIFO ring buffer and evaluates Prompt Cache prefix drift only within the same `(model, boundaryEpoch)`.
 */
import type { ConversationTurnContextEvent } from '@helmx/protocol/browser'
import {
  CONTEXT_RECEIPT_MAX_HISTORY,
  type ContextReceiptAssistantEntryFact, type ContextReceiptBaselineStatus, type ContextReceiptChangeReason,
  type ContextReceiptGetResult, type ContextReceiptHistoryResult, type ContextReceiptRecord,
  type ContextReceiptResetReason, type ContextReceiptSection, type ContextReceiptSectionDiff, type ContextReceiptSessionDoc,
} from './contracts.js'

interface ConversationReceiptState {
  seq: number
  boundaryEpoch: number
  last?: ContextReceiptRecord
  history: ContextReceiptRecord[]
}

const REASON_ORDER: ReadonlyArray<ContextReceiptChangeReason> = [
  'base_system', 'sections_changed', 'sections_added', 'sections_removed', 'sections_reordered', 'tools_changed',
]
const estTokensOfChars = (chars: number): number => Math.ceil(chars / 4)

function commonRelativeOrderChangedIds(
  prevSections: ReadonlyArray<ContextReceiptSection>,
  currSections: ReadonlyArray<{ readonly id: string }>,
): ReadonlySet<string> {
  const prevIdSet = new Set(prevSections.map((s) => s.id))
  const currIdSet = new Set(currSections.map((s) => s.id))
  const prevCommon = prevSections.map((s) => s.id).filter((id) => currIdSet.has(id))
  const currCommon = currSections.map((s) => s.id).filter((id) => prevIdSet.has(id))
  return new Set(currCommon.filter((id, i) => id !== prevCommon[i]))
}

export class ContextReceiptTracker {
  private readonly maxHistory: number
  private readonly states = new Map<number, ConversationReceiptState>()

  constructor(options?: { maxHistory?: number }) {
    const raw = options?.maxHistory ?? CONTEXT_RECEIPT_MAX_HISTORY
    this.maxHistory = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? raw : CONTEXT_RECEIPT_MAX_HISTORY
  }

  private getOrCreate(conversationId: number): ConversationReceiptState {
    let state = this.states.get(conversationId)
    if (!state) {
      state = { seq: 0, boundaryEpoch: 0, history: [] }
      this.states.set(conversationId, state)
    }
    return state
  }

  observe(event: ConversationTurnContextEvent): ContextReceiptSessionDoc {
    const state = this.getOrCreate(event.conversationId)
    const seq = ++state.seq
    const { boundaryEpoch, last: prev } = state

    let baselineStatus: ContextReceiptBaselineStatus = 'reset'
    let prefixChanged = false
    let resetReason: ContextReceiptResetReason | undefined
    const reasonSet = new Set<ContextReceiptChangeReason>()
    let removedSectionIds: string[] = []
    let addedToolNames: string[] = []
    let removedToolNames: string[] = []
    let sections: ContextReceiptSection[]

    const toSection = (s: ConversationTurnContextEvent['sections'][number], diff: ContextReceiptSectionDiff): ContextReceiptSection => ({
      id: s.id, chars: s.chars, estimatedTokens: estTokensOfChars(s.chars), sha256: s.sha256, diff,
      ...(s.tone !== undefined ? { tone: s.tone } : {}),
    })

    if (!prev || prev.boundaryEpoch !== boundaryEpoch || prev.model !== event.model) {
      resetReason = !prev ? (boundaryEpoch > 0 ? 'context_boundary' : 'initial') : prev.boundaryEpoch !== boundaryEpoch ? 'context_boundary' : 'model_changed'
      sections = event.sections.map((s) => toSection(s, 'unchanged'))
    } else {
      prefixChanged = prev.prefixSha256 !== event.prefixSha256
      baselineStatus = prefixChanged ? 'drifted' : 'stable'
      if (prev.baseSystemSha256 !== event.baseSystemSha256) reasonSet.add('base_system')

      const prevById = new Map(prev.sections.map((s) => [s.id, s]))
      const currIdSet = new Set(event.sections.map((s) => s.id))
      const reorderedCommon = commonRelativeOrderChangedIds(prev.sections, event.sections)
      if (reorderedCommon.size > 0) reasonSet.add('sections_reordered')

      sections = event.sections.map((section) => {
        const prior = prevById.get(section.id)
        let diff: ContextReceiptSectionDiff = 'unchanged'
        if (!prior) { diff = 'added'; reasonSet.add('sections_added') }
        else if (prior.sha256 !== section.sha256) { diff = 'changed'; reasonSet.add('sections_changed') }
        else if (reorderedCommon.has(section.id)) { diff = 'reordered'; reasonSet.add('sections_reordered') }
        return toSection(section, diff)
      })

      removedSectionIds = prev.sections.filter((s) => !currIdSet.has(s.id)).map((s) => s.id)
      if (removedSectionIds.length > 0) reasonSet.add('sections_removed')

      const prevTools = new Set(prev.toolNames)
      const currTools = new Set(event.toolNames)
      addedToolNames = event.toolNames.filter((name) => !prevTools.has(name))
      removedToolNames = prev.toolNames.filter((name) => !currTools.has(name))
      if (prev.toolsSha256 !== event.toolsSha256) reasonSet.add('tools_changed')
    }

    const estimatedTokensDelta = baselineStatus !== 'reset' && prev !== undefined ? event.totalEstimatedTokens - prev.totalEstimatedTokens : undefined
    const record: ContextReceiptRecord = {
      seq, conversationId: event.conversationId, taskId: event.taskId, attempt: event.attempt, model: event.model,
      boundaryEpoch, at: event.at, outcome: 'pending',
      baseSystemChars: event.baseSystemChars, baseSystemEstimatedTokens: estTokensOfChars(event.baseSystemChars), baseSystemSha256: event.baseSystemSha256,
      sections, sectionsChars: event.sectionsChars, sectionsEstimatedTokens: estTokensOfChars(event.sectionsChars), sectionsSha256: event.sectionsSha256,
      toolCount: event.toolCount, toolNames: [...event.toolNames],
      toolsChars: event.toolsChars, toolsEstimatedTokens: estTokensOfChars(event.toolsChars), toolsSha256: event.toolsSha256,
      prefixSha256: event.prefixSha256,
      historyMessageCount: event.historyMessageCount, historyChars: event.historyChars, historyEstimatedTokens: event.historyEstimatedTokens,
      totalEstimatedTokens: event.totalEstimatedTokens,
      ...(estimatedTokensDelta !== undefined ? { estimatedTokensDelta } : {}),
      baselineStatus, prefixChanged, ...(resetReason !== undefined ? { resetReason } : {}),
      changedReasons: REASON_ORDER.filter((r) => reasonSet.has(r)),
      removedSectionIds, addedToolNames, removedToolNames,
      warnCount: sections.reduce((n, s) => n + (s.tone === 'warn' ? 1 : 0), 0),
    }

    state.last = record
    state.history.push(record)
    while (state.history.length > this.maxHistory) state.history.shift()
    return { latest: record, historyCount: state.history.length }
  }

  /** Correlate a settled `pi.assistant` entry with the earliest pending receipt for `(conversationId, taskId)`. */
  observeAssistantEntry(fact: ContextReceiptAssistantEntryFact): ContextReceiptSessionDoc | null {
    const state = this.states.get(fact.conversationId)
    if (!state) return null
    const targetIndex = state.history.findIndex((r) => r.taskId === fact.taskId && r.outcome === 'pending')
    if (targetIndex < 0) return null

    const target = state.history[targetIndex]!
    let promptTokensDelta: number | undefined
    if (fact.outcome === 'ok' && fact.measuredUsage !== undefined) {
      for (let i = targetIndex - 1; i >= 0; i -= 1) {
        const prior = state.history[i]!
        if (prior.boundaryEpoch !== target.boundaryEpoch || prior.model !== target.model) break
        if (prior.outcome === 'ok' && prior.measuredUsage !== undefined) {
          promptTokensDelta = fact.measuredUsage.promptTokens - prior.measuredUsage.promptTokens
          break
        }
      }
    }

    const settled: ContextReceiptRecord = {
      ...target,
      outcome: fact.outcome,
      ...(fact.durationMs !== undefined ? { durationMs: fact.durationMs } : {}),
      ...(fact.outcome === 'ok' && fact.measuredUsage !== undefined ? { measuredUsage: fact.measuredUsage } : {}),
      ...(promptTokensDelta !== undefined ? { promptTokensDelta } : {}),
      ...(fact.outcome !== 'ok' && fact.errorMessage !== undefined ? { errorMessage: fact.errorMessage } : {}),
    }
    state.history[targetIndex] = settled
    if (state.last?.seq === settled.seq) state.last = settled
    return state.last !== undefined ? { latest: state.last, historyCount: state.history.length } : null
  }

  markContextBoundary(conversationId: number, options?: { clearLatest?: boolean }): boolean {
    const state = this.getOrCreate(conversationId)
    state.boundaryEpoch += 1
    if (options?.clearLatest === true) { state.last = undefined; return true }
    return false
  }

  getLatest(conversationId: number): ContextReceiptGetResult {
    const state = this.states.get(conversationId)
    return { conversationId, latest: state?.last ?? null, historyCount: state?.history.length ?? 0 }
  }

  getHistory(conversationId: number, limit?: number): ContextReceiptHistoryResult {
    const state = this.states.get(conversationId)
    if (!state || state.history.length === 0) return { conversationId, receipts: [], totalStored: 0 }
    const clamped = limit === undefined ? this.maxHistory : Math.max(1, Math.min(this.maxHistory, Math.trunc(limit)))
    return { conversationId, receipts: [...state.history].reverse().slice(0, clamped), totalStored: state.history.length }
  }

  deleteConversation(conversationId: number): void { this.states.delete(conversationId) }
  clear(): void { this.states.clear() }
}
