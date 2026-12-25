import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import type { ComponentType } from 'react'
import { beforeAll, beforeEach, test, vi } from 'vitest'
import type { Project } from '../../plugins/src/projects/contracts.js'
import type { ProjectArtifactPage } from '../../plugins/src/projects/artifacts.js'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
const resources = 'screen:builtin:projects/projects?projectId=alpha&tab=resources'
let Artifacts: ComponentType<{ projectId: string; compact: boolean; onNavigate?: () => void }>
let Quick: ComponentType<{ project: Project; onNavigate?: () => void }>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url))
  Artifacts = (await importCompiledPluginClient(pluginId, root, 'artifacts.tsx')).ProjectArtifacts as typeof Artifacts
  Quick = (await importCompiledPluginClient(pluginId, root, 'resources.tsx')).ProjectQuickResources as typeof Quick
})
beforeEach(() => resetHappyDom())
const labeled = (label: string) => mustQuery<HTMLButtonElement>(document.body, `button[aria-label="${label}"]`)
const click = (label: string | RegExp) => actClick(buttonByText(document.body, label))
const note = { provider: 'builtin:notes', id: 'plan.md', label: 'Plan', target: 'screen:builtin:notes/library?vault=default&path=plan.md' }
const project: Project = {
  id: 'alpha', name: 'Alpha', createdAt: 1, updatedAt: 1, defaultWorkspaceId: 'src', resources: [
    { id: 'src', name: 'Source', kind: 'workspace', nodeId: 'local', cwd: '/code' },
    { id: 'doc', name: 'Manual', kind: 'file', nodeId: 'local', path: '/code/manual.txt' },
    { id: 'remote', name: 'Other node', kind: 'file', nodeId: 'remote', path: '/remote.txt' },
    { id: 'note', name: 'Plan', kind: 'reference', reference: note },
    { id: 'folder', name: 'Design', kind: 'noteScope', vault: 'default', folder: 'Design & UX', nodeId: 'local', vaultPath: '/notes' },
  ],
}
const items: ProjectArtifactPage['items'] = ['report', 'draft'].map((id, i) => ({
  artifact: { id, name: `${id}.md`, kind: 'upload', mimeType: 'text/markdown', size: 43, conversationId: 9, createdAt: 50 }, conversationTitle: 'Review',
  ...(i ? { source: 'user' as const } : { source: 'generated' as const, entryId: 89 }),
}))
function setup() {
  const directory = { revision: 1, groups: [], byConversation: { 1: 'alpha' } }
  const state = { path: '/notes', fail: false }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 8, conversations: [makeConversation(8), makeConversation(1), makeConversation(9, { parentConversationId: 1 })],
    plugins: [makePlugin({ id: note.provider })], onAction: (_, action, input) => {
      if (action === 'vaults') return { vaults: [{ id: 'default', nodeId: 'local', path: state.path, online: true, exists: true }] }
      if (action !== 'artifacts') throw new Error(`Unexpected action ${action}`)
      if (state.fail) throw new Error('project_membership_changed')
      if (input.q) return { total: 0, items: [] }
      return { total: 31, items: input.offset ? items.slice(1) : items }
    } })
  const previews: unknown[] = []
  h.ctx.openArtifact = (id, options) => { previews.push({ id, options }) }
  const nodes = [{ id: 'local', kind: 'local' as const, online: true }, { id: 'remote', kind: 'byom' as const, online: true }]
  h.port.getNodes = () => nodes
  h.port.subscribeNodes = () => () => {}
  h.port.getPluginDocValue = key => key === `${pluginId}/directory` ? directory : undefined
  h.port.slots.collectItems = target => target === `${pluginId}/memory`
    ? [{ pluginId: 'builtin:memory', contributionId: 'p', spec: { id: 'p', target, client: { module: 'test', export: 'Memory' } } }] : []
  return { ...h, previews, state }
}

test('compact artifacts preview the owning conversation, copy without navigating and jump only to evidenced entries', async () => {
  const h = setup()
  const leave = vi.fn()
  await h.withMount(<Artifacts compact projectId="alpha" onNavigate={leave} />, async ({ container }) => {
    assert.deepEqual(h.logs.actions[0]?.input, { projectId: 'alpha', offset: 0, limit: 3 })
    assert.match(container.textContent!, /Generated/)
    assert.match(container.textContent!, /User attachment/)
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    try {
      await actClick(labeled('Copy reference to report.md'))
      assert.deepEqual(copy.mock.calls, [['artifact:report']])
      assert.equal(leave.mock.calls.length, 0)
    } finally { copy.mockRestore() }
    await click(/report\.md/)
    assert.deepEqual(h.previews, [{ id: 'report', options: { conversationId: 9, mode: 'modal' } }])
    await actClick(labeled('View source message for report.md'))
    await actClick(labeled('Open source conversation for draft.md'))
    await click('All artifacts')
    assert.deepEqual(h.logs.screens, ['conversation:9?entry=89', 'conversation:9', resources])
    assert.equal(leave.mock.calls.length, 4)
  })
})

test('workbench preview and resource management reuse the host and hide missing memory contributions', async () => {
  const h = setup()
  h.port.slots.collectItems = () => []
  await h.withMount(<Quick project={project} />, async ({ container }) => {
    assert.doesNotMatch(container.textContent!, /Project memory/)
    await click(/report\.md/)
    assert.deepEqual(h.previews, [{ id: 'report', options: { conversationId: 9, mode: 'preview' } }])
    await click('Manage resources')
    assert.deepEqual(h.logs.screens, [resources])
  })
})

test('artifact pagination and filtering are server-owned and failed refresh clears stale data', async () => {
  const h = setup()
  await h.withMount(<Artifacts projectId="alpha" compact={false} />, async ({ container }) => {
    await actClick(labeled('Next page'))
    assert.deepEqual(h.logs.actions.at(-1)?.input, { projectId: 'alpha', offset: 30, limit: 30 })
    assert.doesNotMatch(container.textContent!, /report\.md/)
    await actType(mustQuery<HTMLInputElement>(container, 'input'), '   none ')
    await waitForCondition(() => !!container.textContent?.includes('No matching artifacts'))
    assert.deepEqual(h.logs.actions.at(-1)?.input, { projectId: 'alpha', offset: 0, limit: 30, q: 'none' })
    await actType(mustQuery<HTMLInputElement>(container, 'input'), '')
    h.state.fail = true
    await h.updateConversation(makeConversation(9, { parentConversationId: 1, completionSeq: 27 }))
    assert.match(container.textContent!, /project_membership_changed/)
    assert.doesNotMatch(container.textContent!, /report\.md/)
    h.state.fail = false
    await click('Retry')
    assert.match(container.textContent!, /report\.md/)
  })
})

test('quick resources use member files and verified notes, and leave the sheet only on navigation', async () => {
  const h = setup()
  const leave = vi.fn()
  const standby = vi.fn()
  h.ctx.openAgentStandby = standby
  await h.withMount(<Quick project={project} onNavigate={leave} />, async ({ container }) => {
    assert.match(container.textContent!, /Recent artifacts/)
    assert.equal(container.querySelectorAll('[role="dialog"]').length, 0)
    h.state.path = '/changed'
    await click(/Design/)
    assert.match(h.logs.notices.at(-1)!.message, /Vault unavailable/)
    const openFile = h.ctx.openWorkspaceFile
    h.ctx.openWorkspaceFile = async () => false
    await click(/Manual/)
    assert.equal(leave.mock.calls.length, 0)
    standby.mockImplementationOnce(() => { throw new Error('No selectable profile') })
    await actClick(labeled('New conversation in Source'))
    assert.equal(h.logs.notices.at(-1)?.message, 'No selectable profile')
    assert.equal(leave.mock.calls.length, 0)
    standby.mockClear()
    h.ctx.openWorkspaceFile = openFile
    await click(/Manual/)
    assert.deepEqual(h.logs.workspaceFileOpens, [{ path: '/code/manual.txt', conversationId: 1 }])
    await click(/Other node/)
    await click(/Plan/)
    h.state.path = '/notes'
    await click(/Design/)
    await click('Project memory')
    await click('Manage resources')
    await actClick(labeled('New conversation in Source'))
    assert.deepEqual(standby.mock.calls, [[undefined, { nodeId: 'local', cwd: '/code', draftScope: { pluginId, id: 'alpha' } }]])
    assert.deepEqual(h.logs.screens, [`${resources}&dialog=file-remote`, note.target,
      'screen:builtin:notes/library?vault=default&folder=Design%20%26%20UX', resources, resources])
    assert.equal(leave.mock.calls.length, 7)
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 0)
  })
})
