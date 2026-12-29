// A rule describes one tool interaction in the closed evaluation environment.
// Calls within a stage can run in parallel. Later stages require the earlier receipts.
export type Fields = Record<string, unknown>
export type Rule = { action: string; input: Fields; output: unknown; stage: number }
export type Turn = {
  event: string; calls: Rule[]; reply: RegExp[]; forbid: RegExp[]
  actor?: number; reset?: boolean; references?: { provider: string; id: string }[]
}
export type Step = Turn & { actor: number; session: string; index: number; user: string; why: string; title: string }
export type Scenario = { id: string; name: string; steps: Step[] }
export const turn = (event = '', calls: Rule[] = [], reply: RegExp[] = [], forbid: RegExp[] = []): Turn =>
  ({ event, calls, reply, forbid })
export const call = (name: string, input: Fields, output: unknown, stage = 0): Rule =>
  ({ action: name.includes(':') ? name : `builtin:collaboration.${name}`, input, output, stage })
export const requestId = /\S/
export const helmx = { pluginId: 'builtin:projects', id: 'helmx' }
export const projectRef = { provider: 'builtin:projects', id: 'helmx' }
export const brief = (all: RegExp[], none: RegExp[] = []) => ({ all, none })

// Stable synthetic identities. Two work items may share one target conversation.
export const personal = 7
export const planning = 8
const jobs = {
  phone: [11, '手机输入框遮挡'], trip: [12, '周六苏州行程'], perf: [13, '长对话滚动'],
  team: [14, '迁移方案评审'], doc: [15, '接入指南'], note: [16, '访谈纪要'],
  cash: [17, '家庭账单'], plan: [18, '周日上海行程'], sdk: [19, 'SDK 示例校验'],
  service: [20, 'Helmx 发布预检'], mail: [personal, '报价草稿'], qa: [personal, '安卓真机复测'],
  later: [12, '苏州行程调整'], rotate: [11, '旋转后输入框遮挡'], extra: [15, '卸载说明'],
  package: [21, '安装包核对', planning],
} as const
export type Job = keyof typeof jobs
const hex = (n: number) => n.toString(16).padStart(32, '0')
export const id = (job: Job) => hex(Object.keys(jobs).indexOf(job) + 1)
export const reportId = (job: Job, revision: number) => hex(100 * (1 + Object.keys(jobs).indexOf(job)) + revision)
const source = (job: Job): number => jobs[job][2] ?? personal
const identity = (job: Job) => ({ sourceConversationId: source(job), targetConversationId: jobs[job][0] })
export function view(job: Job, revision = 1, phase = 'active', summary: string = jobs[job][1], extra: Fields = {}, owner: number | null = source(job)) {
  return { workId: id(job), ...identity(job), ...(owner && { ownerConversationId: owner }), ownerVersion: 0, revision, phase, title: jobs[job][1], summary,
    next: !owner ? 'user' : phase === 'active' ? 'worker' : phase === 'waiting' ? 'event' : ['completed', 'cancelled'].includes(phase) ? 'none' : 'owner',
    ...(jobs[job][0] === source(job) && { local: true }), updatedAt: 1800000000000, ...extra }
}
export const work = (items: Fields[], input: Fields = {}, unavailable: string[] = []) =>
  call('work', input, { items, total: items.length, unavailable })
export const dispatch = (job: Job, text: ReturnType<typeof brief>, target: Fields = {}, stage = 0) =>
  call('dispatch', { ...target, text, requestId }, { workId: id(job), ...identity(job), revision: 1, ownerVersion: 0, next: 'worker' }, stage)
export const create = (job: Job, text: ReturnType<typeof brief>) =>
  call('work_create', { title: /\S/, text, requestId }, view(job))
export const wait = (job: Job, condition: Fields) =>
  call('work_wait', { workId: id(job), expectedOwnerVersion: 0, expectedRevision: 1, wait: condition, requestId }, view(job, 1, 'waiting'))
export function update(job: Job, revision: number, operation: 'pause' | 'cancel' | 'resume' | 'amend' | 'accept',
  fields: Fields = {}, stage = 1, result: Fields = {}) {
  const phase = { pause: 'paused', cancel: 'cancelled', resume: 'active', amend: 'active', accept: 'completed' }[operation]
  return call('work_update', { workId: id(job), expectedOwnerVersion: 0, expectedRevision: revision, operation, requestId, ...fields },
    view(job, operation === 'accept' ? revision : revision + 1, phase, undefined, result), stage)
}
export const amend = (job: Job, revision: number, text: ReturnType<typeof brief>, stage = 1) =>
  update(job, revision, 'amend', { text }, stage)
export const publish = (...jobs: Job[]) => call('work_publish', { workIds: jobs.map(id).sort() }, { published: true }, 2)
export function history(job: Job, revision: number, summary: string, reportRevision = revision, extra: Fields = {}, delivery: 'delivered' | 'stored' = 'delivered') {
  const workId = id(job)
  const current = summary && reportRevision === revision
  return call('work_detail', { workId }, { ...view(job, revision, current ? 'review' : 'active'),
    ...(current && { reportId: reportId(job, revision), delivery }), changes: [], unavailable: [], deliveryIssues: [], text: jobs[job][1], submissionId: 500 + jobs[job][0],
    reports: summary ? [{ reportId: reportId(job, reportRevision), revision: reportRevision, workId, ...identity(job), kind: 'result',
      delivery, ...(delivery === 'delivered' && { recipientConversationId: source(job) }),
      summary, evidence: [{ conversationId: jobs[job][0], entryId: 700 + reportRevision }] }] : [], ...extra })
}
export const accept = (job: Job, revision: number, ownerConversationId = source(job)) =>
  update(job, revision, 'accept', { reportId: reportId(job, revision) }, 1, { ownerConversationId, reportId: reportId(job, revision) })
export const review = (job: Job, revision: number, summary: string) => [history(job, revision, summary), accept(job, revision)]
export const delivered = (job: Job, revision: number, summary: string, reply: RegExp[], forbid: RegExp[] = []) =>
  turn(`内部审核，收到交付 ${id(job)} v${revision}。`, [...review(job, revision, summary), publish(job)], reply, forbid)
