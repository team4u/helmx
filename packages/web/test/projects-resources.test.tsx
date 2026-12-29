import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test, vi } from 'vitest'
import type { Project } from '../../plugins/src/projects/contracts.js'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
const resources = 'screen:builtin:projects/projects?projectId=alpha'
let Quick: ComponentType<{ project: Project; onNavigate?: () => void }>
beforeAll(async () => {
  Quick = (await importBuiltinClientModule(pluginId, 'resources.tsx')).ProjectQuickResources as typeof Quick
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
function setup() {
  const directory = { revision: 1, groups: [{ id: 'alpha', label: 'Alpha' }], membership: 'session' }
  const state = { path: '/notes', fileSource: undefined as Promise<number | null> | undefined }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 8, conversations: [makeConversation(8), makeConversation(1)],
    plugins: [makePlugin({ id: note.provider })], docs: { directory },
    nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'remote', kind: 'byom', online: true }],
    uiContributions: [{ pluginId: 'builtin:memory', surface: 'plugin.slot', spec: { id: 'p', target: `${pluginId}/memory`, client: { module: 'test', export: 'Memory' } } }],
    onAction: (_, action, input) => {
      if (action === 'vaults') return { vaults: [{ id: 'default', nodeId: 'local', path: state.path, online: true, exists: true }] }
      if (action === 'file_conversation') return state.fileSource?.then(conversationId => ({ conversationId })) ?? { conversationId: input.resourceId === 'doc' ? 1 : null }
      throw new Error(`Unexpected action ${action}`)
    } })
  h.port.subscribeConversationWorkingSet = () => assert.fail('Resources must not subscribe to all summaries')
  return { ...h, state }
}

test('workbench keeps resource management available without a memory contribution', async () => {
  const h = setup()
  h.port.slots.collectItems = () => []
  await h.withMount(<Quick project={project} />, async ({ container }) => {
    assert.doesNotMatch(container.textContent!, /Project memory/)
    await click('Manage resources')
    assert.deepEqual(h.logs.screens, [resources])
  })
})

test('opening an absolute file waits for the server to choose a cold source', async () => {
  const h = setup()
  const gate = deferred<number>()
  h.state.fileSource = gate.promise
  const query = vi.fn(async () => assert.fail('File lookup must not scan conversations'))
  h.store.actions.queryConversationTrees = query
  const lookups = () => h.logs.actions.filter(call => call.actionId === 'file_conversation').map(call => call.input)
  await h.withMount(<Quick project={project} />, async () => {
    assert.deepEqual(lookups(), [])
    await click(/Manual/)
    assert.deepEqual(h.logs.workspaceFileOpens, [])
    assert.deepEqual(lookups(), [{ projectId: 'alpha', resourceId: 'doc' }])
    await act(async () => gate.resolve(10))
    assert.deepEqual(h.logs.workspaceFileOpens, [{ path: '/code/manual.txt', conversationId: 10 }])
    assert.equal(query.mock.calls.length, 0)
  })
})

test('quick resources use member files and verified notes, and leave the sheet only on navigation', async () => {
  const h = setup()
  const leave = vi.fn()
  const standby = vi.fn()
  h.ctx.openAgentStandby = standby
  await h.withMount(<Quick project={project} onNavigate={leave} />, async ({ container }) => {
    assert.match(container.textContent!, /Reference materials/)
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
    assert.deepEqual(standby.mock.calls, [[undefined, { workspaceId: 'src', nodeId: 'local', cwd: '/code', draftScope: { pluginId, id: 'alpha' } }]])
    assert.deepEqual(h.logs.screens, [`${resources}&dialog=file-remote`, note.target,
      'screen:builtin:notes/library?vault=default&folder=Design%20%26%20UX', resources, resources])
    assert.equal(leave.mock.calls.length, 7)
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 0)
  })
})
