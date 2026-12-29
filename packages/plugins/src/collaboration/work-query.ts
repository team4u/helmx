import { compareCodeUnit, HelmxError, pickDefinedFields, redactJsonValue, type DraftScope, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import type { ConversationExecution } from '../contracts.js'
import { sampleWork } from './executions.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { sameScope, scopeProvider } from './contracts.js'
import { assignedOwner, assignedScope } from './dispatch-scope.js'
import { memberId, topLevel } from './member.js'
import { detailQuery, workDetail, workPage, workQuery, type DetailQuery, type WorkDetail, type WorkPhase, type WorkQuery, type WorkSummary } from './work-contracts.js'
import { involvesScope, latestReport, reportHistory, type Work, type WorkLedger } from './work-ledger.js'

const priority: Record<WorkPhase, number> = { uncertain: 0, blocked: 1, review: 2, active: 3, waiting: 4, paused: 5, completed: 6, cancelled: 7 }

function attentionRank(work: WorkSummary) {
  return work.ask ? 0 : work.requiresUser || work.executionFailed ? 1 : 2
}

export function registerWorkQueries(ctx: HelmxPluginContext, ledger: WorkLedger, index: {
  ownerOf(task: Work): number | undefined
  allowed(task: Work): boolean
  view(task: Work, runs: ConversationExecution[], missing: boolean): WorkSummary
}) {
  const { host } = ctx
  function viewer(input: WorkQuery, context: PluginActionContext) {
    if (!context.callerPrincipal && !context.conversationId && !input.conversationId && (input.scope || input.range === 'global')) return
    const id = memberId(input.conversationId, context)
    topLevel(ctx, id)
    return id
  }

  // Resolve directory membership once per endpoint per query, even for count-only result pages.
  function select(id: number | undefined, input: WorkQuery, unavailable: string[]) {
    const { range = input.scope ? 'project' : 'related', phase, workId, includeClosed, afterResult } = input
    const results = input.orderBy === 'resultAt'
    if (afterResult && (!results || input.offset)) throw new HelmxError('validation_error', 'afterResult requires resultAt and excludes offset', 400)
    if (input.scope && range !== 'project') throw new HelmxError('validation_error', 'scope requires the project range', 400)
    const provider = range === 'project' ? scopeProvider(ctx, input.scope?.pluginId) : undefined
    const group = input.scope ? provider?.impl.get(input.scope.id) : id === undefined ? undefined : provider?.impl.resolve(id)
    const history = !results && (includeClosed || workId || phase === 'completed' || phase === 'cancelled')
    const historicalScope = history && provider && input.scope
    if (range === 'project' && !group && !historicalScope) throw new HelmxError('work_scope_unavailable', 'Project unavailable', 409)
    const scope = input.scope ?? (provider && group && { pluginId: provider.pluginId, id: group.id })
    const members = new Map<string, boolean>()
    function validEndpoint(cid: number, origin?: DraftScope, source = false) {
      const key = JSON.stringify([origin?.pluginId, origin?.id, cid, source])
      if (!members.has(key)) {
        const c = getConversationOrUndefined(host, cid)
        const directory = scopeProvider(ctx, origin?.pluginId)?.impl
        const current = origin ? (sameScope(origin, scope) || !!directory?.get(origin.id)) && (!c || directory?.rootScopeId(cid) === origin.id)
          : !c || (!c.hasGroupMembership && !directory?.rootScopeId(cid))
        members.set(key, current && (c ? c.parentConversationId === undefined : source))
      }
      return members.get(key)
    }
    const needle = input.q?.trim().toLowerCase()
    const participant = needle && /^#([1-9][0-9]*)$/.exec(needle)
    const titles = new Map<number, boolean>()
    function matches(t: Work) {
      if (!needle) return true
      const ids = [t.sourceConversationId, t.targetConversationId, index.ownerOf(t)]
      if (participant) return ids.includes(Number(participant[1]))
      return [t.title, t.text, ledger.amendment(t), latestReport(t)?.summary].some(x => x?.toLowerCase().includes(needle)) || ids.some(cid => {
        if (cid === undefined) return false
        if (!titles.has(cid)) titles.set(cid, !!getConversationOrUndefined(host, cid)?.title.toLowerCase().includes(needle))
        return titles.get(cid)
      })
    }
    const candidates = workId ? [ledger.records.get(workId)]
      : results || includeClosed || phase === 'completed' || phase === 'cancelled' ? ledger.records.values() : ledger.open
    const rows: Work[] = []
    for (const t of candidates) {
      if (!t || (input.sourceConversationId && t.sourceConversationId !== input.sourceConversationId)
        || (input.targetConversationId && t.targetConversationId !== input.targetConversationId)
        || (input.ownerConversationId && index.ownerOf(t) !== input.ownerConversationId)) continue
      if (range === 'related' && t.targetConversationId !== id && t.sourceConversationId !== id && index.ownerOf(t) !== id) continue
      if (scope && !involvesScope(t, scope)) continue
      if (results) {
        const report = latestReport(t)
        if (t.state === 'closed' || report?.kind !== 'result') continue
        if (afterResult && (report.createdAt > afterResult.createdAt || (report.createdAt === afterResult.createdAt && t.workId <= afterResult.workId))) continue
        if (!validEndpoint(t.targetConversationId, t.scope ?? t.targetScope) || !validEndpoint(assignedOwner(t), assignedScope(t), true)) continue
      }
      // Historical membership preserves evidence even after a move. Current results still require live membership.
      const formerSource = t.takeover && scope && !sameScope(t.scope ?? t.targetScope, scope) && !sameScope(assignedScope(t), scope)
        && !validEndpoint(t.sourceConversationId, t.sourceScope, true)
      if (formerSource || (!results && (!index.allowed(t) || (scope && !group)))) {
        if (results) continue
        unavailable.push(t.workId)
        if (!history || range === 'related') continue
      }
      if (matches(t)) rows.push(t)
    }
    return rows
  }

  function summaries(rows: Work[], unavailable: string[], detail = false) {
    const excluded = new Set(unavailable)
    const sample = sampleWork(ctx, ledger, new Set(rows.map(t => t.targetConversationId)), unavailable)
    return rows.map(task => {
      const { runs: executions, missing } = sample(task.workId)
      const item = index.view(task, executions, missing)
      if (excluded.has(task.workId)) item.operations = []
      if (!detail || excluded.has(task.workId)) return item
      return executions.length ? { ...item, executions: redactJsonValue(executions, text => host.redact(text), { stripUndefined: 'plain' }) as ConversationExecution[] } : item
    })
  }

  function query(id: number | undefined, input: WorkQuery = {}) {
    const { offset = 0, limit = 30, phase, orderBy } = input
    const unavailable: string[] = []
    const rows = select(id, input, unavailable)
    if (!limit && !phase) return { items: [], total: rows.length, unavailable }
    if (orderBy) {
      const timestamp = (t: Work) => orderBy === 'resultAt' ? latestReport(t)!.createdAt : t.createdAt
      rows.sort((a, b) => timestamp(b) - timestamp(a) || compareCodeUnit(a.workId, b.workId))
    }
    const paged = orderBy && !phase
    const items = summaries(paged ? rows.slice(offset, offset + limit) : rows, unavailable).filter(x => !phase || x.phase === phase)
    if (!orderBy) items.sort((a, b) => attentionRank(a) - attentionRank(b) || priority[a.phase] - priority[b.phase]
      || b.updatedAt - a.updatedAt || compareCodeUnit(a.workId, b.workId))
    return { items: paged ? items : items.slice(offset, offset + limit), total: paged ? rows.length : items.length, unavailable }
  }
  ctx.action({
    id: 'work', exposeToPrompt: false, idempotent: true, readOnly: true,
    description: 'List work summaries. Default related to this conversation. Use global or project with optional scope. Filter by participant, phase or q (#ID, titles, requirements, latest report). Use includeClosed for history or orderBy=resultAt for current results including accepted work. Page with afterResult {createdAt: reportAt, workId}. Use limit=0 to count, work_detail for evidence.',
    inputSchema: workQuery, outputSchema: workPage,
    handler: (input: WorkQuery, context) => query(viewer(input, context), input),
  })
  ctx.action({
    id: 'work_detail', exposeToPrompt: false, idempotent: true, readOnly: true,
    description: 'Read one work by workId including requirements, changes, reports, evidence, open executions across all revisions, delivery issues and current operations. Same ranges as work. Only the current revision and reportId are eligible for acceptance.',
    inputSchema: detailQuery, outputSchema: workDetail,
    handler({ resultOnly, ...input }: DetailQuery, context): WorkDetail {
      const unavailable: string[] = []
      const [task] = select(viewer(input, context), { ...input, ...(resultOnly && { orderBy: 'resultAt' }) }, unavailable)
      if (!task) throw new HelmxError('not_found', 'Work unavailable in this range', 404)
      const [summary] = summaries([task], unavailable, true)
      const history = ledger.history(task)
      return {
        ...summary!, unavailable, text: task.text, ...pickDefinedFields(task, 'independent', 'worktreeId', 'turnEnded', 'error', 'decision'),
        ...(task.submissionId && !summary?.submissionId && { lastSubmissionId: task.submissionId }),
        reports: history.map(r => ({ ...reportHistory(r), ...(r.askKey && { automaticAsk: true as const }) })),
        changes: ledger.changes(task), deliveryIssues: ledger.deliveryIssues(task, history),
      }
    },
  })
  return query
}
