import { HelmxError, isConversationArchived, s, type ConversationSummary, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { collectTrees } from '../collaboration/query-scope.js'
import { projectConversationIdSchema, projectIdSchema } from './contracts.js'
import type { ProjectStore } from './store.js'
import { isConsultation } from './visibility.js'

const conversationLabel = { id: projectConversationIdSchema, title: s.string() }
const recent = s.object({ ...conversationLabel, updatedAt: s.number() })
export const projectSummarySchema = s.object({
  projectId: projectIdSchema, count: s.integer({ minimum: 0 }), running: s.integer({ minimum: 0 }),
  recent: s.optional(recent), waiting: s.optional(s.object(conversationLabel)),
})
export type ProjectSummary = Infer<typeof projectSummarySchema>

type ConversationPosition = Pick<ConversationSummary, 'id' | 'updatedAt'>
const newest = (a: ConversationPosition, b: ConversationPosition) => b.updatedAt - a.updatedAt || a.id - b.id

export function readProjectSummaries(ctx: HelmxPluginContext, projectIds: readonly string[], membership: ProjectStore['membership']) {
  const summaries = new Map<string, ProjectSummary>(projectIds.map(projectId => [projectId, { projectId, count: 0, running: 0 }]))
  if (!summaries.size) return []
  const groups = new Map<number, ProjectSummary>()
  const { trees } = collectTrees(ctx, root => {
    const projectId = membership(root.id)?.projectId
    const summary = projectId === undefined ? undefined : summaries.get(projectId)
    if (!summary) return false
    groups.set(root.id, summary)
    return true
  })
  const waiting = new Map<string, ConversationSummary>()
  for (const { root, members } of trees) {
    const group = groups.get(root.id)!
    const consultation = isConsultation(root)
    if (!consultation) group.count++
    if (isConversationArchived(root)) continue
    for (const c of members) {
      const current = waiting.get(group.projectId)
      if (c.pendingAskCount > 0 && (!current || newest(c, current) < 0)) waiting.set(group.projectId, c)
      if (!consultation && c.status === 'working') group.running++
    }
    const current = group.recent
    if (!consultation && (!current || newest(root, current) < 0)) {
      group.recent = { id: root.id, title: ctx.host.redact(root.title), updatedAt: root.updatedAt }
    }
  }
  for (const [projectId, c] of waiting) summaries.get(projectId)!.waiting = { id: c.id, title: ctx.host.redact(c.title) }
  return [...summaries.values()]
}

const linkCandidate = s.object({ ...conversationLabel, profileId: s.string(), cwd: s.string(), projectId: s.nullable(projectIdSchema) })
const position = s.object({ updatedAt: s.number(), id: projectConversationIdSchema })
const candidatesInput = s.object({
  projectId: projectIdSchema, q: s.optional(s.string({ maxLength: 1000 })), after: s.optional(position),
})
const candidatesOutput = s.object({ items: s.array(linkCandidate), next: s.optional(position) })
export type ProjectAttachCandidates = Infer<typeof candidatesOutput>
export type ProjectAttachCursor = Infer<typeof position>

const pageSize = 50
export function registerProjectAttachCandidates(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'membership'>) {
  ctx.action<Infer<typeof candidatesInput>, ProjectAttachCandidates>({
    id: 'attach_candidates', visibility: 'public', idempotent: true, readOnly: true, exposeToPrompt: false,
    description: 'Find conversations eligible to link or move to the project, 50 at a time, newest first. Pass next as after with the same project and search.',
    inputSchema: candidatesInput, outputSchema: candidatesOutput,
    handler({ projectId, q, after }) {
      const project = store.require(projectId)
      if (project.archivedAt !== undefined) throw new HelmxError('project_archived', `Restore project '${project.name}' before attaching conversations`, 409)
      const term = q?.trim().toLowerCase() ?? ''
      const rows = ctx.host.listConversations({ level: 'top' })
        .filter(c => !isConsultation(c) && store.membership(c.id)?.projectId !== projectId &&
          (!after || newest(c, after) > 0))
        .map(({ id, title, profileId, cwd, updatedAt }) => ({
          id, title: ctx.host.redact(title), profileId: ctx.host.redact(profileId), cwd: ctx.host.redact(cwd), updatedAt,
        }))
        .filter(c => `#${c.id} ${c.title} ${c.profileId} ${c.cwd}`.toLowerCase().includes(term))
        .sort(newest)
      const page = rows.slice(0, pageSize)
      const last = page.at(-1)
      return {
        items: page.map(({ id, title, profileId, cwd }) => ({ id, title, profileId, cwd, projectId: store.membership(id)?.projectId ?? null })),
        ...(last && rows.length > pageSize && { next: { id: last.id, updatedAt: last.updatedAt } }),
      }
    },
  })
}
