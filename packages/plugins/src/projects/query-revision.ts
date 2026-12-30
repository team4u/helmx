import { randomUUID } from 'node:crypto'
import { HelmxError, type ConversationSummary, type HelmxPluginContext } from '@helmx/protocol'
import { watchActivity } from '../collaboration/activity.js'
import { collectTrees } from '../collaboration/query-scope.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { PROJECT_QUERY_REVISION_DOC, type ProjectQueryRevision } from './contracts.js'
import type { ProjectStore } from './store.js'
import { canRead, projectRef } from './store-fields.js'

const maxProjects = 64

export function registerProjectQueryRevision(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'resolveMembership' | 'memberIds'>) {
  const doc = ctx.doc<ProjectQueryRevision>(PROJECT_QUERY_REVISION_DOC,
    { generation: randomUUID(), revision: 0, base: 0, byProject: {} }, {
      public: true, durable: false,
      project: value => ({ ...value, byProject: Object.fromEntries(Object.entries(value.byProject)
        .filter(([id]) => canRead(ctx, [projectRef(id)]))) }),
    })
  const pending = new Set<string>()
  let invalidateAll = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function publish() {
    timer = undefined
    try {
      doc.update(current => {
        const revision = current.revision + 1
        const byProject = { ...current.byProject }
        for (const projectId of pending) byProject[projectId] = revision
        if (invalidateAll || Object.keys(byProject).length > maxProjects) {
          return { ...current, revision, base: revision, byProject: {} }
        }
        return { ...current, revision, byProject }
      })
    } catch (error) {
      // The host expires document handles before all services reach stop().
      if (!(error instanceof HelmxError && ['plugin_context_expired', 'plugin_host_disposed'].includes(error.code))) throw error
    } finally {
      pending.clear()
      invalidateAll = false
    }
  }
  function schedule() {
    timer ??= setTimeout(publish, 200)
    timer.unref?.()
  }
  function invalidate(conversation: ConversationSummary | undefined) {
    if (!conversation) return
    const { projectId } = store.resolveMembership(conversation)
    if (!invalidateAll) {
      pending.add(projectId)
      if (pending.size > maxProjects) {
        invalidateAll = true
        pending.clear()
      }
    }
    schedule()
  }
  function reset() {
    invalidateAll = true
    pending.clear()
    schedule()
  }
  ctx.host.onEvent('conversation.upsert', ({ conversation }) => invalidate(conversation))
  // The deletion event carries only the ID, and its ancestry is already gone.
  ctx.host.onEvent('conversation.deleted', reset)
  let stopWatching: () => void
  ctx.service({
    id: 'project-query-revision',
    start() {
      stopWatching = watchActivity(ctx, {
        scope: () => collectTrees(ctx, store.memberIds()).ids,
        changed(ids, availabilityChanged) {
          // Every project activity page includes the unavailable sources, even empty ones.
          if (availabilityChanged) return reset()
          for (const id of ids) invalidate(getConversationOrUndefined(ctx.host, id))
        },
      })
    },
    stop() { stopWatching(); clearTimeout(timer) },
  })
}
