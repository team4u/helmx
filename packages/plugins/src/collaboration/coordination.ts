import { pickDefinedFields, type ConversationTrackingDoc, type HelmxPluginContext } from '@helmx/protocol'
import { sameScope, type ConversationReport, type Coordination } from './contracts.js'
import { active, latestReport, unfinished, type Work, type WorkLedger } from './work-ledger.js'
import { assignedOwner, type DispatchScope } from './dispatch-scope.js'
import type { createWorkIndex } from './work-index.js'
import { workExecutions } from './executions.js'

export function createCoordination(
  ctx: HelmxPluginContext, ledger: WorkLedger, index: ReturnType<typeof createWorkIndex>,
  directory: DispatchScope, assertRunning: () => void,
) {
  function pending(task: Work) {
    if (ledger.outbox.has(task)) return true
    if (!unfinished(task) || directory.placement(task) === 'moved') return false
    return task.state === 'sending' || task.state === 'pending' || !directory.exists(task.targetConversationId)
  }

  const coordination: Coordination & { projection(): ConversationTrackingDoc['work'] } = {
    projection() {
      const items = [...ledger.open].filter(directory.allowed)
      const runs = workExecutions(ctx, new Set(items.map(t => t.targetConversationId)))
      return items.map(t => {
        const { workId, title, sourceConversationId, targetConversationId, phase, updatedAt, ...rest } = index.view(t, runs.get(t.workId) ?? [])
        const result = phase === 'review' ? latestReport(t) : undefined
        return {
          workId, title, sourceConversationId, targetConversationId, phase, updatedAt,
          ...((rest.requiresUser || phase === 'blocked' || phase === 'uncertain' || phase === 'waiting' && !rest.ask) && { summary: rest.summary }),
          ...pickDefinedFields(rest, 'executionFailed', 'requiresUser', 'ownerConversationId', 'ask', 'scope', 'sourceScope', 'targetScope', 'ownerScope', 'submissionId'),
          ...(result?.kind === 'result' && result.entryId && { resultEntryId: result.entryId }),
        }
      })
    },
    workAttention(id, scope, executions) {
      assertRunning()
      let owner = false
      for (const task of ledger.byTarget.get(id) ?? []) {
        if (!unfinished(task) || !directory.allowed(task) || (scope && !sameScope(task.scope ?? task.targetScope, scope))) continue
        const work = index.view(task, executions?.filter(e => e.workId === task.workId))
        if (work.executionFailed) return 'failed'
        owner ||= !!work.requiresUser
      }
      return owner ? 'owner' : undefined
    },
    pending(id) {
      assertRunning()
      return [...ledger.records.values()].some(t => pending(t) && (t.targetConversationId === id || assignedOwner(t) === id))
    },
    instruction(id) {
      assertRunning()
      return index.context(id)
    },
    latest(id, scope) {
      assertRunning()
      let latest: ConversationReport | undefined
      let blocker: ConversationReport | undefined
      for (const task of ledger.byTarget.get(id) ?? []) {
        if (scope && !sameScope(task.scope ?? task.targetScope, scope)) continue
        const last = latestReport(task)
        if (task.state === 'closed') continue
        if (last?.kind === 'blocked') {
          if (!active(task) || !ledger.currentBlocker(task, last)) continue
          if (!blocker || last.createdAt > blocker.createdAt) blocker = last
        }
        if (last && (!latest || last.createdAt >= latest.createdAt)) latest = last
      }
      latest = blocker ?? latest
      if (!latest) return undefined
      const { kind, summary, createdAt, entryId } = latest
      return { kind, summary, createdAt, ...(entryId !== undefined ? { entryId } : {}) }
    },
  }
  return coordination
}
