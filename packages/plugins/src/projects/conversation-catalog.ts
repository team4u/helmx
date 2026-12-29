import { HelmxError, isConversationArchived, s, type ConversationSummary, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { activitySnapshot } from '../collaboration/activity.js'
import { collectTrees } from '../collaboration/query-scope.js'
import { PROJECT_MEMBERSHIP_DOC, projectConversationIdSchema, projectIdSchema } from './contracts.js'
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

export function readProjectSummaries(ctx: HelmxPluginContext, projectIds: readonly string[], store: Pick<ProjectStore, 'memberIds' | 'membership'>) {
  const summaries = new Map<string, ProjectSummary>(projectIds.map(projectId => [projectId, { projectId, count: 0, running: 0 }]))
  if (!summaries.size) return []
  const waiting = new Map<string, ConversationPosition>()
  const { trees, ids } = collectTrees(ctx, store.memberIds())
  const activity = activitySnapshot(ctx, ids)
  for (const members of trees) {
    const id = members[0]
    const projectId = store.membership(id)?.projectId
    const group = projectId && summaries.get(projectId)
    if (!group) continue
    const root = ctx.host.getConversation(id)
    if (root.parentConversationId !== undefined) continue
    const consultation = isConsultation(root)
    if (!consultation) group.count++
    if (isConversationArchived(root)) continue
    const { states, bucket } = activity.summarize(root, members, { pluginId: ctx.pluginId, id: group.projectId })
    if (!consultation && bucket === 'running') group.running++
    for (const c of states) {
      const current = waiting.get(group.projectId)
      if (c.pendingAskCount > 0 && (!current || newest(c, current) < 0)) {
        waiting.set(group.projectId, { id: c.id, updatedAt: c.updatedAt })
        group.waiting = { id: c.id, title: ctx.host.redact(c.title) }
      }
    }
    const current = group.recent
    if (!consultation && (!current || newest(root, current) < 0)) {
      group.recent = { id: root.id, title: ctx.host.redact(root.title), updatedAt: root.updatedAt }
    }
  }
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
      const items: ProjectAttachCandidates['items'] = []
      let timestamp: number | undefined, start = 0, more = false
      // The index breaks ties by descending ID. This cursor uses ascending IDs within each timestamp.
      ctx.host.visitConversations({ level: 'top', sort: 'updatedAt', after: after && { value: after.updatedAt, id: Infinity }, visit(c) {
        if (more && c.updatedAt !== timestamp) return false
        if ((after && newest(c, after) <= 0) || isConsultation(c)) return
        const { id, updatedAt } = c
        const title = ctx.host.redact(c.title), profileId = ctx.host.redact(c.profileId), cwd = ctx.host.redact(c.cwd)
        if (term && !`#${id} ${title} ${profileId} ${cwd}`.toLowerCase().includes(term)) return
        // A missing document rules out membership without hydrating the sessionDoc guard's live summary.
        const stored = ctx.host.hasStoredSessionDoc(ctx.pluginId, PROJECT_MEMBERSHIP_DOC, id)
        const current = stored === false ? null : store.membership(id)?.projectId ?? null
        if (current === projectId) return
        if (timestamp !== updatedAt) {
          if (items.length === pageSize) { more = true; return false }
          timestamp = updatedAt
          start = items.length
        }
        items.splice(start, 0, { id, title, profileId, cwd, projectId: current })
        if (items.length > pageSize) { items.pop(); more = true }
      } })
      return more ? { items, next: { id: items.at(-1)!.id, updatedAt: timestamp! } } : { items }
    },
  })
}
