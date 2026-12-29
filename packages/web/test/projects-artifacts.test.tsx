import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test, vi } from 'vitest'
import type { Project } from '../../plugins/src/projects/contracts.js'
import type { ProjectArtifactPage } from '../../plugins/src/projects/artifacts.js'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { archiveQueryResponse } from './helpers/overview-harness.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
const resources = 'screen:builtin:projects/projects?projectId=alpha'
let Artifacts: ComponentType<{ projectId: string; compact: boolean; onNavigate?: (navigate: () => void) => void }>
let Quick: ComponentType<{ project: Project; onNavigate?: () => void }>
beforeAll(async () => {
  Artifacts = (await importBuiltinClientModule(pluginId, 'artifacts.tsx')).ProjectArtifacts as typeof Artifacts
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
const items: ProjectArtifactPage['items'] = ['report', 'draft'].map((id, i) => ({
  artifact: { id, name: `${id}.md`, kind: 'upload', mimeType: 'text/markdown', size: 43, conversationId: 9, createdAt: 50 }, conversationTitle: 'Review',
  ...(i ? { source: 'user' as const } : { source: 'generated' as const, entryId: 89 }),
}))
function setup() {
  const directory = { revision: 1, groups: [{ id: 'alpha', label: 'Alpha' }], membership: 'session' }
  const members: Record<number, string> = { 1: 'alpha' }
  const state = { path: '/notes', fail: false, cold: [] as ReturnType<typeof makeConversation>[], fileSource: undefined as Promise<number | null> | undefined }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 8, conversations: [makeConversation(8), makeConversation(1), makeConversation(9, { parentConversationId: 1 })],
    plugins: [makePlugin({ id: note.provider })], docs: { directory, 'query-revision': { generation: 'test', revision: 0, base: 0, byProject: {} } },
    nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'remote', kind: 'byom', online: true }],
    uiContributions: [{ pluginId: 'builtin:memory', surface: 'plugin.slot', spec: { id: 'p', target: `${pluginId}/memory`, client: { module: 'test', export: 'Memory' } } }],
    onAction: (_, action, input) => {
      if (action === 'vaults') return { vaults: [{ id: 'default', nodeId: 'local', path: state.path, online: true, exists: true }] }
      if (action === 'file_conversation') return state.fileSource?.then(conversationId => ({ conversationId })) ?? { conversationId: input.resourceId === 'doc' ? 1 : null }
      if (action !== 'artifacts') throw new Error(`Unexpected action ${action}`)
      if (state.fail) throw new Error('project_membership_changed')
      if (input.q) return { total: 0, items: [] }
      return { total: 31, items: input.offset ? items.slice(1) : items }
    } })
  h.port.subscribeConversationWorkingSet = () => assert.fail('Artifacts and resources must not subscribe to all summaries')
  const queryMembers: NonNullable<typeof h.store.actions.queryConversationTrees> = async input => archiveQueryResponse(input, {
    ...h.store.getLiveState(), conversations: [...h.store.getConversationWorkingSet(), ...state.cold], activePlugins: new Set([pluginId]),
    uiContributions: [{ pluginId, surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', target: 'screen:builtin:projects/projects',
      conversationGroups: { doc: 'directory', membershipDoc: 'membership', membershipField: 'projectId', label: 'Project', groupParam: 'projectId' } } }],
    membershipReader: () => id => members[id] ?? null,
  })
  h.store.actions.queryConversationTrees = queryMembers
  const previews: unknown[] = []
  h.ctx.openArtifact = (id, options) => { previews.push({ id, options }) }
  return { ...h, previews, state, members, queryMembers }
}

test('compact artifacts preview the owning conversation, copy without navigating and jump only to evidenced entries', async () => {
  const h = setup()
  const leave = vi.fn((navigate: () => void) => navigate())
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
    await act(async () => h.publishDoc('query-revision', { generation: 'test', revision: 1, base: 0, byProject: { alpha: 1 } }))
    assert.match(container.textContent!, /Could not load project artifacts/)
    assert.doesNotMatch(container.textContent!, /project_membership_changed/)
    await click('Error details')
    assert.match(container.textContent!, /project_membership_changed/)
    assert.doesNotMatch(container.textContent!, /report\.md/)
    h.state.fail = false
    await click('Retry')
    assert.match(container.textContent!, /report\.md/)
  })
})

test('opening an absolute file waits for the server to choose a cold source', async () => {
  const h = setup()
  const gate = deferred<number>()
  h.state.fileSource = gate.promise
  const query = vi.fn(h.queryMembers)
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
