import { randomUUID } from 'node:crypto'
import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { PROJECT_QUERY_REVISION_DOC, type ProjectQueryRevision } from './contracts.js'
import type { ProjectStore } from './store.js'

const maxProjects = 64

export function registerProjectQueryRevision(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'resolveMembership'>) {
  const doc = ctx.doc<ProjectQueryRevision>(PROJECT_QUERY_REVISION_DOC,
    { generation: randomUUID(), revision: 0, base: 0, byProject: {} }, { public: true, durable: false })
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
  ctx.host.onEvent('conversation.upsert', ({ conversation }) => {
    const projectId = store.resolveMembership(conversation)?.projectId
    if (projectId === undefined) return
    if (!invalidateAll) {
      pending.add(projectId)
      if (pending.size > maxProjects) {
        invalidateAll = true
        pending.clear()
      }
    }
    schedule()
  })
  ctx.host.onEvent('conversation.deleted', () => {
    // The deletion event carries only the ID, and its ancestry is already gone.
    invalidateAll = true
    pending.clear()
    schedule()
  })
  ctx.service({ id: 'project-query-revision', start() {}, stop() { clearTimeout(timer) } })
}
