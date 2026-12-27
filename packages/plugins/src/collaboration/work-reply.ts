import {
  QUIET_REPLY_CAPABILITY_ID, type HelmxPluginContext, type PluginActionContext, type QuietReplyCapability, type QuietReplyInputs,
} from '@helmx/protocol'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { sameScope } from './contracts.js'
import { latestReport, reportInputKey, type Dispatch, type DispatchLedger } from './dispatch-ledger.js'
import { assignedScope } from './dispatch-scope.js'
import { invalidWork, type createWorkIndex } from './work-index.js'

// Submission IDs are local to the recipient. A batch key proves receipt, never acceptance.
function reviewInput(task: Dispatch, actor: number, inputs: readonly { id: string }[]) {
  const report = latestReport(task)
  if (task.parentWorkId || task.local || report?.delivery !== 'delivered' ||
    report.recipientConversationId !== actor || report.askKey) return
  const key = reportInputKey(report)
  if (!inputs.some(i => i.id === key)) return
  return report.ownerVersion === (task.takeover?.version ?? 0) ? key : undefined
}

// Commit the public message with the decision. A resumed turn can finish without replaying any tools.
export function recordReview(task: Dispatch, actor: number, context: PluginActionContext, message?: string) {
  const inputId = reviewInput(task, actor, context.turnInputs ?? [])
  if (!task.userRequested || !context.publishTurnReply) return
  if (!inputId) throw invalidWork('This review does not match the current report and owner')
  task.review = { inputId, ownerVersion: task.takeover?.version ?? 0, ...(message && { message }) }
}

export function registerWorkReplies(ctx: HelmxPluginContext, ledger: DispatchLedger, index: ReturnType<typeof createWorkIndex>, running: () => boolean) {
  function outcome(task: Dispatch, actor: number, inputId: string) {
    const review = task.review
    if (!review || review.inputId !== inputId || review.ownerVersion !== (task.takeover?.version ?? 0) || index.ownerOf(task) !== actor) return
    const change = task.lastCommand?.change
    if (change?.actor !== actor || change.revision !== task.revision) return
    if (task.decision?.revision === task.revision && task.decision.actor === actor && task.decision.reportId === latestReport(task)?.reportId)
      return '已完成并通过验收'
    if (change.operation === 'cancel' && task.state === 'closed') return '未完成，已停止'
    if (change.operation === 'pause' && task.paused && review.message && !index.view(task).ask) return '已暂停'
  }

  function render(task: Dispatch, status: string) {
    const target = task.targetConversationId
    const local = sameScope(assignedScope(task), task.scope ?? task.sourceScope)
    const title = local && task.named ? task.title.replace(/[\\`*_{}[\]()<>~|]/g, '\\$&') : '委托工作'
    const link = getConversationOrUndefined(ctx.host, target)
      ? `[查看执行会话 #${target}](conversation:${target})` : '执行会话已删除，可在工作历史中回看。'
    const detail = task.review?.message ?? (task.state === 'closed' ? '负责人已取消工作，交付未通过验收。如需继续，请在执行会话确认剩余事项。' : undefined)
    return `「${title}」${status}。${detail ? `${detail}\n\n` : ''}${link}`
  }

  function conclusions(actor: number, inputs: QuietReplyInputs) {
    const lines = new Map<string, string>()
    for (const { id, meta } of inputs) {
      const keys = meta?.renderer === 'collaboration:batch' && Array.isArray(meta.workIds) ? meta.workIds : [meta?.dispatchId]
      for (const key of keys) {
        const task = typeof key === 'string' && ledger.records.get(key)
        if (!task) continue
        const status = outcome(task, actor, id)
        if (status) lines.set(key, render(task, status))
      }
    }
    return lines
  }

  // Only the current review can publish. Bind the request to the exact reports, including
  // the whole batch, and recheck ownership and approvals before committing any text.
  type Publication = { workIds: string[]; inputs: string[]; needsUser: boolean }
  const publication = ctx.sessionDoc<Publication | null>('publication', null, { public: false, durable: true })
  function eligible(actor: number, request: Publication) {
    const inputs = request.inputs.map(id => ({ id }))
    return running() && request.workIds.every(id => {
      const task = ledger.records.get(id)
      if (!task || index.ownerOf(task) !== actor) return false
      const { phase, ask } = index.view(task)
      if (ask) return false
      if (phase === 'cancelled' || phase === 'paused') return inputs.some(i => outcome(task, actor, i.id))
      return (phase === 'completed' || (request.needsUser && (phase === 'blocked' || phase === 'uncertain'))) && !!reviewInput(task, actor, inputs)
    })
  }

  function canPublish(actor: number, inputs: QuietReplyInputs) {
    const request = publication.get(actor)
    return !!request && inputs.length === request.inputs.length && inputs.every((i, n) => i.id === request.inputs[n]) &&
      eligible(actor, request) && [...conclusions(actor, inputs).keys()].every(id => request.workIds.includes(id))
  }

  ctx.provide<QuietReplyCapability>(QUIET_REPLY_CAPABILITY_ID, {
    source(inputs) {
      const peers = new Set<number>()
      for (const { meta } of inputs) {
        if (meta?.renderer === 'collaboration:batch') return '工作回报'
        if (meta?.renderer === 'collaboration:report' && typeof meta.targetConversationId === 'number' &&
          Number.isSafeInteger(meta.targetConversationId) && meta.targetConversationId > 0) peers.add(meta.targetConversationId)
      }
      if (peers.size) return peers.size === 1 ? `工作回报 · #${[...peers][0]}` : '工作回报'
    },
    publish: canPublish,
    resolve(actor, inputs) {
      return [...conclusions(actor, inputs).values()].join('\n\n') || undefined
    },
  })

  return async (workIds: string[], actor: number, context: PluginActionContext, needsUser?: boolean) => {
    if (!context.publishTurnReply) throw invalidWork('No current model turn to publish')
    const request = { workIds, inputs: context.turnInputs?.map(i => i.id) ?? [], needsUser: !!needsUser }
    if (!eligible(actor, request)) throw invalidWork('Publish only current verified outcomes or a necessary user decision without a pending ask')
    // Check the live turn token before recording the durable request. The provider
    // also evaluates this policy on a continuation with a new token.
    context.publishTurnReply(inputs => canPublish(actor, inputs))
    publication.set(actor, request)
    await publication.flush()
    return { published: true as const }
  }
}
