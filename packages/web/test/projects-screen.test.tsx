import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { afterAll, beforeAll, beforeEach, onTestFinished, test } from 'vitest'
import { PluginClientContext, ScreenParamsContext, useScreenParams } from '@helmx/plugin-client'
import { KeepAliveBoundary, ScreenHostContext, type ScreenBeforeTabCloseHandler } from '@helmx/ui'
import type { ContextReference, ConversationHeaderSlotProps, ProfileResource, HostNodesSlice, HostProfilesSlice, ScreenProps, WorkbenchPanelProps } from '@helmx/protocol/browser'
import type { ProjectMoveCandidates, ProjectSummary } from '../../plugins/src/projects/conversation-catalog.js'
import type { Project, ProjectActivityItem, ProjectDirectory } from '../../plugins/src/projects/contracts.js'
import { typePluginSearch } from './helpers/plugin-query-clock.js'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { archiveQueryResponse } from './helpers/overview-harness.js'
import { GroupActivityHost } from '../src/overview/GroupActivityHost.js'
import { ProfileResourcesCard } from '../src/profiles/profile-detail/ProfileResourcesCard.js'
import { resolveTargetString } from '../src/lib/types.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'
import { deferred, makeAsk, makeConversation, makePlugin } from './helpers/fixtures.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
let Screen: ComponentType<ScreenProps>
let Panel: ComponentType<WorkbenchPanelProps>
let ReferencePreview: ComponentType<{ reference: ContextReference; onClose: (navigate?: () => void) => void; onOpenInWorkbench?: () => void }>
const collaborationId = 'builtin:collaboration'
const memoryId = 'builtin:memory'
const slot = (pluginId: string, id: string, target: string, module: string, component: string) => ({
  pluginId, surface: 'plugin.slot' as const, spec: { id, target, client: { module, export: component } },
})
const slots = [
  slot('builtin:notes', 'notes-profile-picker', 'builtin:profile/resource-picker', 'notes-picker.tsx', 'NotesPicker'),
  slot('builtin:notes', 'notes-picker', 'builtin:notes/picker', 'notes-picker.tsx', 'NotesPicker'),
  slot(memoryId, 'p', 'builtin:projects/memory', 'index.tsx', 'ProjectMemorySection'),
  slot(collaborationId, 'requests', 'builtin:collaboration/requests', 'history.tsx', 'MessageHistory'),
]
const registry = (enabled: boolean) => ({
  plugins: [note.provider, collaborationId, memoryId].map(id => makePlugin({
    id, enabled: id !== note.provider || enabled,
    clientHashes: Object.fromEntries(slots.filter(s => s.pluginId === id).map(s => [s.spec.client.module, 'seeded'])),
  })),
  uiContributions: slots.filter(s => enabled || s.pluginId !== note.provider),
})
beforeAll(async () => {
  const client = await importBuiltinClientModule(pluginId)
  Screen = client.ProjectsScreen as typeof Screen
  Panel = client.ProjectsPanel as typeof Panel
  ReferencePreview = client.ProjectReferencePreview as typeof ReferencePreview
  for (const { pluginId: owner, spec: { client: { module } } } of slots) {
    if (owner !== memoryId) seedPluginClientModule(owner, module, await importBuiltinClientModule(owner, module))
  }
})
afterAll(resetPluginClientCache)
beforeEach(() => resetHappyDom())
function Page() {
  return <Screen pluginId={pluginId} screenId="projects" {...useScreenParams()!} />
}
const dialog = () => mustQuery<HTMLElement>(document.body, '[role="dialog"]')
const confirm = () => mustQuery<HTMLElement>(document.body, '[role="alertdialog"]')
const settingsActions = () => mustQuery<HTMLElement>(document.body, '.helmx-editor-actions[data-sticky]')
const saveSettings = () => buttonByText(settingsActions(), /^Save$/)
const labeled = (label: string) => mustQuery<HTMLButtonElement>(document.body, `button[aria-label="${label}"]`)
const click = (text: string | RegExp, root: ParentNode = document.body) => actClick(buttonByText(root, text))
const select = async (index: number, option: string, root: ParentNode = dialog()) => {
  await actClick(root.querySelectorAll('[role="combobox"]')[index])
  const options = [...document.querySelectorAll('[role="option"]')]
  const match = options.find(el => el.textContent?.includes(option))
  assert.ok(match, `Missing ${option} in ${options.map(el => el.textContent).join(', ')}`)
  await actClick(match)
}
const homeBinding = 'a'.repeat(32), workBinding = 'b'.repeat(32)
const homeNoteId = (path: string) => JSON.stringify(['local', 'default', homeBinding, path])
const workNoteId = (path: string) => JSON.stringify(['build', 'work', workBinding, path])
const note = { provider: 'builtin:notes', kind: 'note', id: workNoteId('plan.md'), label: 'Roadmap', hint: 'Work / plan.md', target: `screen:builtin:notes/library?vault=work&path=plan.md&binding=${workBinding}` }
const vaults = [
  { id: 'default', bindingId: homeBinding, label: 'Personal', path: '/notes', nodeId: 'local', isDefault: true, online: true, exists: true },
  { id: 'work', bindingId: workBinding, label: 'Work', path: '/work', nodeId: 'build', isDefault: false, online: true, exists: true },
  { id: 'away', bindingId: 'c'.repeat(32), label: 'Travel', path: '/travel', nodeId: 'away', isDefault: false, online: false, exists: false },
]
const library = 'screen:builtin:notes/library'
const noteIndex = {
  default: { vault: 'default', target: library, tree: [{
    kind: 'dir', name: 'Research', path: 'Research', children: [
      { kind: 'dir', name: 'Interviews', path: 'Research/Interviews', children: [
        { kind: 'file', name: 'one & two.md', path: 'Research/Interviews/one & two.md', title: 'Guide' },
      ] },
      { kind: 'file', name: 'draft.md', path: 'Research/draft.md', title: 'guide' },
    ],
  }] },
  work: { vault: 'work', target: `${library}?vault=work`, tree: [
    { kind: 'file', name: 'plan.md', path: 'plan.md', title: 'Roadmap' },
    { kind: 'file', name: 'plan 2.md', path: 'plan 2.md', title: 'Guide' },
  ] },
}
const nodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }, { id: 'build', kind: 'byom', online: true }, { id: 'away', kind: 'byom', online: false }]
const profiles: HostProfilesSlice = [{ id: 'design' }, { id: 'editor' }]
const project: Project = {
  id: 'alpha', name: 'Alpha', createdAt: 1, updatedAt: 12, description: 'First draft',
  defaultProfileId: 'design', defaultWorkspaceId: 'src', resources: [
    { id: 'src', kind: 'workspace', nodeId: 'build', cwd: '/code', name: 'Source' },
    { id: 'doc', kind: 'workspace', nodeId: 'local', cwd: '/docs', name: 'Documents' },
    { id: 'readme', kind: 'file', nodeId: 'build', path: '/code/README.md', name: 'Readme' },
    { id: 'guide', kind: 'file', nodeId: 'local', path: '/guide.txt', name: 'Guide' },
    { id: 'hidden', kind: 'file', nodeId: 'away', path: '/private', name: 'Remote' },
    { id: 'note', kind: 'reference', name: 'Milestones', reference: note },
  ],
}
const conversation = makeConversation(1, { title: 'Design', nodeId: 'build', updatedAt: 55 })
const review = makeConversation(2, { title: 'Check tests', status: 'blocked', pendingAskCount: 1, nodeId: 'build', updatedAt: 54 })
const member = { projectId: 'alpha', joinedAt: 1, generation: 1 }
const item = (c: typeof conversation, bucket: ProjectActivityItem['bucket']): ProjectActivityItem => ({
  conversation: c, bucket, targetConversationId: c.id, membership: member, executions: [],
})
const initialItems: ProjectActivityItem[] = [
  item(conversation, 'idle'), { ...item(review, 'needs_attention'), targetConversationId: 9, report: { kind: 'blocked', summary: 'Approval required', entryId: 25, createdAt: 1 },
    executions: [{ kind: 'workflow', title: 'Build details', id: 'job', status: 'running', target: 'screen:builtin:workflow/library?run=job' }] },
  item(makeConversation(3, { title: 'Running build', status: 'working' }), 'running'),
  item(makeConversation(4, { title: 'Monitor' }), 'idle'),
  item(makeConversation(5, { title: 'Done' }), 'idle'),
  item(makeConversation(6, { title: 'Newer', updatedAt: 75 }), 'idle'),
]
const basicItems = initialItems.filter(({ conversation }) => [1, 2, 4].includes(conversation.id))
function setup(locale: 'en' | 'zh-CN' = 'en', initial: Project = project, memory?: Record<string, unknown>, conversationId?: number) {
  seedPluginClientModule(memoryId, 'index.tsx', memory ?? {
    ProjectMemorySection: ({ projectId }: { projectId: string }) => <div>Memory for {projectId}</div>,
  })
  let directory: ProjectDirectory = {
    revision: 1, defaultGroupId: 'personal', groups: [{ id: 'alpha', label: 'Alpha' }, { id: 'other', label: 'Other' }, { id: 'personal', label: 'Home' }],
    membership: 'session',
  }
  let members: Record<string, string> = { 1: 'alpha', 2: 'alpha', 7: 'other', 8: 'personal', 40: 'personal' }
  const membershipListeners = new Set<() => void>()
  const errors: Partial<Record<string, Error>> = {}
  const state = { project: initial, items: basicItems, assigned: true, failure: '', unavailable: [] as string[], workDetail: undefined as { workId: string } | undefined, cold: [] as typeof conversation[] }
  const seed = [conversation, review, makeConversation(7, { title: 'Transferred' }), makeConversation(8, { title: 'Personal topic' })]
  const candidates = new Map(seed.map(c => [c.id, c]))
  let summaries: ProjectSummary[] = [{ projectId: 'alpha', count: 2, running: 0, recent: conversation, waiting: review }]
  let revision = 0
  let libraryVaults = vaults
  let notesRevision = 1
  const archive = { ...project, id: 'old', name: 'Old project', archivedAt: 4 }
  const standby: unknown[] = []
  const h = createBuiltinHostHarness({ pluginId, locale, conversationId, conversations: seed,
    ...registry(true),
    nodes: [...nodes], profiles: [...profiles], pendingAsks: [makeAsk({ conversationId: 9, title: 'Approval required' })],
    docs: { directory, 'query-revision': { generation: 'test', revision: 0, base: 0, byProject: {} } }, pluginDocs: { 'builtin:notes/meta': { rev: notesRevision }, [`${collaborationId}/revision`]: { revision: 1 } },
    onAction: (_id, action, args) => {
      if (_id === memoryId) {
        if (action === 'get') return { ...detail, enabled: true, content: 'Saved', topics: [] }
        if (action === 'dream_status') return { ...detail, config: { enabled: true, hour: 8, timezone: 'UTC' }, globalEnabled: true,
          running: [], projects: [{ ...detail, autoEnabled: true, candidateCount: 2 }] }
        throw new Error(`Unexpected memory action ${action}`)
      }
      if (action === state.failure) throw new Error('project_conflict')
      if (errors[action]) throw errors[action]
      if (_id === note.provider) {
        if (action === 'vaults') return { vaults: libraryVaults }
        if (action === 'index') return noteIndex[args.vault as keyof typeof noteIndex]
        if (action === 'search') return { hits: args.query === 'body only' ? [
          { vault: 'default', path: 'Research/Interviews/one & two.md', target: `${library}?path=Research%2FInterviews%2Fone%20%26%20two.md&anchor=L12` },
        ] : [], hasMore: false }
        throw new Error(`Unexpected Notes action ${action}`)
      }
      if (action === 'messages') assert.equal(_id, collaborationId)
      switch (action) {
        case 'get': return args.projectId === 'old' ? archive : state.project
        case 'list': return { projects: [archive, state.project, { ...project, id: 'personal', name: 'Home', resources: [] }],
          summaries: [...summaries, { projectId: 'old', count: 7, running: 0 }] }
        case 'move_candidates': {
          const needle = String(args.q ?? '').toLowerCase()
          const rows = [...candidates.values()].filter(c => members[c.id] !== args.projectId &&
            `#${c.id} ${c.title} ${c.profileId} ${c.cwd}`.toLowerCase().includes(needle))
          const result: ProjectMoveCandidates = { items: rows.map(row => ({ ...row, projectId: members[row.id]! })) }
          return result
        }
        case 'create': return { ...project, name: args.name }
        case 'current': return state.assigned ? { project: state.project, membership: member, membershipGeneration: member.generation } : { project: null, membership: null }
        case 'move': state.assigned = true; return {}
        case 'messages': {
          const rows = args.conversationId === 4 ? [
            { messageId: 'b'.repeat(32), title: 'Review code', text: 'Check the release', sourceConversationId: 1, targetConversationId: 4, createdAt: 40 },
          ] : []
          const items = rows.filter(row => (!args.messageId || 'messageId' in row && row.messageId === args.messageId)
            && (!args.q || 'title' in row && String(row.title).includes(String(args.q))))
          return { total: items.length, items: items.slice(0, Number(args.limit ?? 10)), unavailable: [] }
        }
        case 'file_conversation': return { conversationId: args.resourceId === 'readme' ? 1 : null }
        case 'activity': {
          const items = args.rootId ? state.items.filter(i => i.conversation.id === args.rootId) : state.items
          const preview = Number(args.previewLimit)
          const rows = preview ? [
            ...items.filter(i => i.bucket === 'needs_attention').slice(0, preview),
            ...items.filter(i => i.bucket !== 'needs_attention').slice(0, preview),
          ] : items
          return { items: rows, total: rows.length, unavailable: state.unavailable,
            ...(preview && { conversationCount: Object.values(members).filter(id => id === args.projectId).length }) }
        }
        case 'search': return { hits: [{ title: 'Indexed result', snippet: 'matching words', conversationId: 2, entryId: 33 }], hasMore: false }
        case 'read_resource': return { content: `Page from ${args.offset}`, totalLines: 242, truncated: args.offset === 1, nextOffset: args.offset === 1 ? 77 : undefined }
        case 'archive': case 'restore': {
          const source = args.projectId === archive.id ? archive : state.project
          const next = { ...source, updatedAt: source.updatedAt + 1, archivedAt: action === 'archive' ? 20 : undefined }
          if (source === archive) Object.assign(archive, next)
          else state.project = next
          return next
        }
        case 'delete': return { deleted: true }
        case 'update': {
          const { expectedUpdatedAt, projectId, ...patch } = args
          assert.equal(projectId, state.project.id)
          if (expectedUpdatedAt !== state.project.updatedAt) throw new Error('project_conflict')
          const next = { ...state.project, ...patch, updatedAt: state.project.updatedAt + 1 }
          for (const key of ['description', 'instructions', 'defaultProfileId', 'defaultWorkspaceId'] as const) {
            if (patch[key] === null) delete next[key]
          }
          state.project = next
          return next
        }
        default: throw new Error(`Unexpected action ${action}`)
      }
    } })
  const readGroupMemberships: typeof h.store.actions.readGroupMemberships = async ({ conversationIds }) => ({
    items: conversationIds.map(conversationId => ({ conversationId, status: 'known', groupId: members[conversationId] ?? null })),
  })
  stubStoreActions(h.store, { readGroupMemberships })
  h.port.readGroupMemberships = readGroupMemberships
  h.store.actions.queryConversationTrees = async input => archiveQueryResponse(input, {
    ...h.store.getLiveState(), conversations: [...h.store.getConversationWorkingSet(), ...state.cold], activePlugins: new Set([pluginId]),
    uiContributions: [{ pluginId, surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', target: 'screen:builtin:projects/projects',
      conversationGroups: { doc: 'directory', membershipDoc: 'membership', membershipField: 'projectId', label: 'Project', groupParam: 'projectId' } } }],
    membershipReader: () => id => members[id] ?? null,
  })
  const states = new Map<string | null, ReturnType<typeof h.port.getSessionDocState>>()
  h.port.getSessionDocState = ({ conversationId }) => {
    const projectId = members[conversationId] ?? null
    if (!states.has(projectId)) states.set(projectId, { hasValue: true, connected: true, deleted: false,
      value: projectId ? { ...member, projectId } : null })
    return states.get(projectId)!
  }
  h.port.subscribeSessionDoc = (_key, listener) => { membershipListeners.add(listener); return () => membershipListeners.delete(listener) }
  h.port.subscribeConversationWorkingSet = () => assert.fail('Projects must not subscribe to all conversation summaries')
  const invalidateProject = (projectId = 'alpha') => act(async () => {
    revision++
    h.publishDoc('query-revision', { generation: 'test', revision, base: 0, byProject: { [projectId]: revision } })
  })
  h.port.groupActivity = ({ children, attentionLimit }) => {
    const pending = state.items.filter(i => i.bucket === 'needs_attention')
    return children({ needsAttention: pending.length, unreadDone: state.items.filter(i => i.bucket === 'unread_done').length, running: 0, attention: pending.slice(0, attentionLimit).map(i => ({
      root: h.port.getConversationSummary(i.conversation.id) ?? i.conversation,
      target: makeConversation(i.targetConversationId),
    })) })
  }
  h.ctx.openAgentStandby = (profileId, opts) => { standby.push({ profileId, opts }); return true }
  h.port.listNodeDirs = async (nodeId, opts) => ({ nodeId, path: opts?.path ?? '/', parent: null, entries: [], truncated: false })
  const enableNotes = (enabled: boolean) => act(async () => {
    h.store.updateLive(live => ({ ...live, ...registry(enabled) }))
  })
  const setVaults = (next: typeof vaults) => act(async () => {
    libraryVaults = next
    h.publishDoc('meta', { rev: ++notesRevision }, note.provider)
  })
  const setOnline = (online: boolean) => act(async () => {
    libraryVaults = vaults.map(v => v.id === 'work' ? { ...v, online, exists: online } : v)
    h.store.updateLive(live => ({ ...live, nodes: nodes.map(n => n.id === 'build' ? { ...n, online } : n) }))
  })
  const publishCatalog = (patch?: Partial<ProjectDirectory> & { byConversation?: Record<string, string> }) => {
    const { byConversation, ...catalog } = patch ?? {}
    if (byConversation) members = byConversation
    directory = { ...directory, ...catalog, revision: directory.revision + 1 }
    h.publishDoc('directory', directory)
    for (const listener of membershipListeners) listener()
  }
  const revise = (patch?: Parameters<typeof publishCatalog>[0]) => act(async () => publishCatalog(patch))
  const last = (id: string) => h.logs.actions.findLast(a => a.actionId === id)?.input
  const saveResources = async () => {
    const base = state.project
    await click('Save', dialog())
    const update = last('update')!
    assert.equal(update.projectId, base.id)
    assert.equal(update.expectedUpdatedAt, base.updatedAt)
    return update.resources as Project['resources']
  }
  return { ...h, standby, revise, publishCatalog, state, errors, last, setVaults, setOnline, enableNotes, saveResources, candidates, invalidateProject,
    setSummaries: (rows: ProjectSummary[]) => { summaries = rows },
    updateConversation: (next: typeof conversation) => { candidates.set(next.id, next); return h.updateConversation(next) },
  }
}
const detail = { projectId: 'alpha' }
const allConversations = 'overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Falpha&fixed=1'

function SplitProjects() {
  const scope = useScreenParams()!
  return <ScreenParamsContext.Provider value={{ ...scope, isSplit: true }}><Page /></ScreenParamsContext.Provider>
}

async function mountPage(params: Record<string, string> = {}, h = setup(), page = <Page />) {
  const view = await h.mount(page, params)
  onTestFinished(view.unmount)
  return { ...h, ...view }
}

test('new conversations and pending links stay in the project screen’s split panel', async () => {
  const h = setup()
  const { setParams } = await mountPage({}, h, <SplitProjects />)
  await actClick(labeled('Review Check tests'))
  assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
  await actClick(labeled('New conversation in Alpha'))
  await click(/Alpha/)
  assert.deepEqual(h.logs.splitScreens, ['conversation:2', allConversations])
  await setParams(detail)
  await actClick(labeled('View all conversations'))
  assert.deepEqual(resolveTargetString(h.logs.splitScreens.at(-1)!, []), { kind: 'overview', params: { scope: 'groups:builtin:projects/directory/alpha', fixed: '1' } })
  await actClick(labeled('New conversation in Documents'))
  const draftScope = { pluginId, id: 'alpha' }
  assert.deepEqual(h.standby, [
    { profileId: 'design', opts: { draftScope, split: true } },
    { profileId: 'design', opts: { workspaceId: 'doc', nodeId: 'local', cwd: '/docs', draftScope, split: true } },
  ])
})

test('opening project resources leaves the locked right stage intact', async () => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const store = makeTestStore({ conversations: [conversation, review],
    primaryTarget: { kind: 'screen', pluginId, screenId: 'projects', params: detail },
    rightTarget: { kind: 'conversation', conversationId: review.id }, rightLocked: true,
  })
  const h = setup()
  h.ctx.openScreen = createPluginClientHostPort(store).openTarget
  const before = store.getRightStage()
  await mountPage(detail, h)
  assert.deepEqual(h.logs.actions.map(action => action.actionId), ['get'])
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId, screenId: 'projects', params: detail })
  assert.ok(store.getNavSlice().rightLocked)
  assert.deepEqual(store.getRightStage(), before)
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: review.id })
})

test('directory changes do not navigate away from an open project or a split search result', async () => {
  const h = setup()
  const { container } = await mountPage(detail, h, <SplitProjects />)
  h.state.project = project
  await h.revise({ groups: [{ id: project.id, label: project.name }] })
  assert.deepEqual(h.logs.splitScreens, [])
  await actClick(labeled('Search project history'))
  await typePluginSearch(mustQuery<HTMLInputElement>(container, 'input[aria-label="Search project history"]'), 'match')
  assert.ok(container.textContent?.includes('matching words'))
  await click(/Indexed result/)
  assert.deepEqual(h.logs.splitScreens, ['conversation:2?entry=33'])
  assert.deepEqual(h.logs.screens, [])
})

test('closing project dialogs and clearing history search stay in project settings', async () => {
  const h = await mountPage(detail)
  const { container, setParams } = h
  for (const id of ['add-workspace', 'add-resource', 'move', 'conversation-2']) {
    await setParams({ ...detail, dialog: id })
    await actKey(dialog(), 'Escape')
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.equal(h.logs.paramUpdates.at(-1)?.patch.dialog, undefined)
  }
  await setParams({ ...detail, q: 'words' })
  await waitForCondition(() => !!container.textContent?.includes('matching words'))
  await actType(mustQuery<HTMLInputElement>(container, 'input[aria-label="Search project history"]'), '')
  assert.equal(h.logs.paramUpdates.at(-1)?.patch.q, undefined)
  assert.match(container.textContent!, /Memory for alpha/)
  assert.deepEqual(h.logs.screens, [])
})

test('project cards skip temporary consultations in recent topics and running counts while keeping their requests visible', async () => {
  const h = setup()
  h.store.updateLive(live => ({ ...live, conversations: [] }))
  h.setSummaries([{ projectId: 'alpha', count: 1, running: 0, recent: conversation }])
  const { container } = await mountPage({}, h)
  assert.match(container.textContent!, /1 conversation/)
  assert.doesNotMatch(container.textContent!, /running|Check tests/)
  assert.ok(labeled('Continue Design'))
  h.setSummaries([{ projectId: 'alpha', count: 1, running: 0, recent: conversation, waiting: review }])
  await h.invalidateProject()
  await actClick(labeled('Review Check tests'))
  assert.deepEqual(h.logs.screens, ['conversation:2'])
})

test('desktop project list filters and opens the selected project conversation overview', async () => {
  const h = setup()
  const { container } = await mountPage({}, h)
  assert.deepEqual(h.last('list'), { includeArchived: true, includeActivity: true })
  assert.doesNotMatch(container.textContent!, /Old project/)
  await click(/Archived/)
  assert.equal(h.logs.paramUpdates.at(-1)?.patch.archived, '1')
  assert.match(container.textContent!, /Old project/)
  await click(/Active/)
  assert.equal(h.logs.paramUpdates.at(-1)?.patch.archived, undefined)
  const input = mustQuery<HTMLInputElement>(container, 'input')
  await actType(input, 'no match')
  assert.match(container.textContent!, /No matching projects/)
  await actType(input, '')
  assert.match(container.textContent!, /2 conversations.*6 resources/)
  await actClick(labeled('Review Check tests'))
  assert.deepEqual(h.logs.screens, ['conversation:2'])
  await actClick(labeled('New conversation in Alpha'))
  assert.deepEqual(h.standby, [{ profileId: 'design', opts: { draftScope: { pluginId, id: 'alpha' } } }])
  assert.ok(!h.last('get'))
  await click(/Alpha/)
  assert.deepEqual(h.logs.screens, ['conversation:2', allConversations])
  assert.ok(!h.last('get'))
})

test('mobile deep link opens a name-only create dialog and opens the created project’s conversation overview', async () => {
  onTestFinished(mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 }).restore)
  const h = setup('zh-CN')
  await h.withMount(<Page />, async () => {
    assert.ok(dialog().matches('.helmx-mobile-sheet'))
    assert.equal(dialog().querySelectorAll('input, textarea, [role="combobox"]').length, 1)
    const input = mustQuery<HTMLInputElement>(dialog(), 'input')
    await actType(input, '  ')
    assert.ok(buttonByText(dialog(), '创建').disabled)
    await actType(input, '  新项目  ')
    await click('取消', dialog())
    await click('取消', confirm())
    assert.equal(input.value, '  新项目  ')
    await click('创建', dialog())
    assert.deepEqual(h.last('create'), { name: '新项目' })
    assert.deepEqual(h.logs.screens, [allConversations])
    assert.ok(!document.querySelector('[role="dialog"]'))
  }, { dialog: 'create' })
})

test('project settings open directly and guard fields, resource drafts and destructive operations', async () => {
  let guard: ScreenBeforeTabCloseHandler | null = null
  let dirty = false
  const h = setup()
  const host = <ScreenHostContext.Provider value={{ hosted: true, setBeforeTabClose: handler => { guard = handler },
    onTabMetaChange: meta => { dirty = !!meta.dirty } }}><Page /></ScreenHostContext.Provider>
  const { container } = await mountPage(detail, h, host)
  assert.match(container.textContent!, /Basic information.*Default profile.*Working directories.*Project instructions.*Memory for alpha.*Reference materials/)
  assert.ok(labeled('Add working directory').closest('section')?.querySelector('[role="combobox"]'))
  assert.ok(labeled('Edit Documents').querySelector('svg.lucide-pencil'))
  assert.ok(!document.querySelector('[role="dialog"]'))
  const actions = () => Array.from(settingsActions().querySelectorAll('button'), button => button.textContent)
  assert.deepEqual(actions(), ['Delete', 'Archive', 'Save'])
  const name = mustQuery<HTMLInputElement>(container, 'input')
  await actType(name, 'Draft')
  assert.deepEqual(actions(), ['Delete', 'Archive', 'Cancel', 'Save'])
  assert.ok(dirty && buttonByText(settingsActions(), /^Archive$/).disabled && buttonByText(settingsActions(), /^Delete$/).disabled)
  assert.ok(!window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
  await actClick(labeled('All projects'))
  await click('Cancel', confirm())
  assert.equal(name.value, 'Draft')
  await act(async () => { assert.equal(guard?.(), false) })
  await click('Cancel', confirm())
  await actClick(saveSettings())
  assert.equal(h.state.project.name, 'Draft')
  assert.ok(!dirty && !guard && window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
  await actClick(labeled('Edit Documents'))
  const path = mustQuery<HTMLInputElement>(dialog(), 'input')
  await actType(path, '/draft')
  assert.ok(dirty)
  await actKey(dialog(), 'Escape')
  await click('Cancel', confirm())
  assert.equal(path.value, '/draft')
  await click('Cancel', dialog())
  await click('Discard', confirm())
  assert.ok(!dirty && !guard)
  await actType(name, 'Another draft')
  await actClick(labeled('All projects'))
  await click('Discard', confirm())
  assert.equal(h.logs.paramUpdates.at(-1)?.patch.projectId, undefined)
})

test('route changes and external archive keep resource edits until the user discards them', async () => {
  const h = await mountPage(detail)
  await actClick(labeled('Edit Documents'))
  await actType(mustQuery<HTMLInputElement>(dialog(), 'input'), '/draft')
  await h.setParams(detail)
  await click('Cancel', confirm())
  assert.equal(mustQuery<HTMLInputElement>(dialog(), 'input').value, '/draft')
  h.state.project = { ...project, archivedAt: 14, updatedAt: 14 }
  await h.revise()
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  assert.equal(mustQuery<HTMLInputElement>(dialog(), 'input').value, '/draft')
  await h.setParams(detail)
  await click('Discard', confirm())
  assert.ok(!document.querySelector('[role="dialog"]'))
  assert.ok(!h.last('update'))
})

test('a delayed directory removal blocks closing and settings saves until its version arrives', async () => {
  let guard: ScreenBeforeTabCloseHandler | null = null
  const h = setup()
  const host = <ScreenHostContext.Provider value={{ hosted: true, setBeforeTabClose: handler => { guard = handler } }}><Page /></ScreenHostContext.Provider>
  const page = (active: boolean) => <KeepAliveBoundary active={active}>{host}</KeepAliveBoundary>
  const { container, rerender } = await mountPage(detail, h, page(true))
  const gate = deferred<void>()
  const invoke = h.port.invokePluginAction
  h.port.invokePluginAction = async (...args) => {
    const result = invoke(...args)
    if (args[1] === 'update') await gate.promise
    return result
  }
  await actType(mustQuery<HTMLInputElement>(container, 'input'), 'Draft')
  await actClick(labeled('Edit Source'))
  await click(/^Remove$/, dialog())
  await click('Remove', confirm())
  await h.revise()
  assert.ok(saveSettings().disabled && labeled('All projects').disabled)
  assert.ok(mustQuery(dialog(), 'input').closest('[inert]'))
  await act(async () => { assert.equal(guard?.(), false) })
  assert.ok(!document.querySelector('[role="alertdialog"]'))
  await rerender(page(false))
  await act(async () => gate.resolve())
  await rerender(page(true))
  assert.ok(!document.querySelector('[role="dialog"]'))
  await actClick(saveSettings())
  assert.equal(h.last('update')?.expectedUpdatedAt, 13)
  assert.equal(h.last('update')?.defaultWorkspaceId, null)
  assert.equal(h.state.project.name, 'Draft')
})

test('removing the saved default preserves a pending replacement and advances only the local draft revision', async () => {
  const h = await mountPage(detail)
  const name = mustQuery<HTMLInputElement>(h.container, 'input')
  await actType(name, 'Unsaved')
  await select(1, 'Documents', h.container)
  assert.ok(!h.last('update'))
  await actClick(labeled('Edit Source'))
  await click(/^Remove$/, dialog())
  await click('Remove', confirm())
  assert.deepEqual(h.last('update'), { ...detail, expectedUpdatedAt: 12, resources: project.resources.slice(1), defaultWorkspaceId: null })
  assert.equal(name.value, 'Unsaved')
  assert.equal(h.state.project.name, 'Alpha')
  assert.match(h.container.querySelectorAll('[role="combobox"]')[1]!.textContent!, /Documents/)
  await h.revise()
  await actClick(saveSettings())
  assert.equal(h.last('update')?.expectedUpdatedAt, 13)
  assert.equal(h.last('update')?.defaultWorkspaceId, 'doc')
  assert.equal(h.state.project.name, 'Unsaved')
  assert.ok(!h.last('update')?.resources && saveSettings().disabled)
})

test('resource edits keep an explicit system default and never adopt an external revision for pending fields', async () => {
  const h = await mountPage(detail)
  await select(1, 'Use system default', h.container)
  await actClick(labeled('Edit Documents'))
  await actType(mustQuery<HTMLInputElement>(dialog(), 'input'), '/books')
  await h.saveResources()
  assert.ok(!saveSettings().disabled)
  assert.match(h.container.querySelectorAll('[role="combobox"]')[1]!.textContent!, /Use system default/)
  h.state.project = { ...h.state.project, name: 'Changed elsewhere', updatedAt: 44 }
  await h.revise()
  await actClick(labeled('Edit Documents'))
  await actType(mustQuery<HTMLInputElement>(dialog(), 'input'), '/library')
  await h.saveResources()
  await actClick(saveSettings())
  assert.equal(h.last('update')?.expectedUpdatedAt, 13)
  assert.equal(h.last('update')?.defaultWorkspaceId, null)
  assert.match(h.container.textContent!, /project_conflict/)
  assert.equal(h.state.project.name, 'Changed elsewhere')
})

test('settings preserve edit revision during external changes, clear optional fields and surface conflicts', async () => {
  const h = await mountPage(detail)
  const { container } = h
  assert.ok(saveSettings().disabled)
  const [description, instructions] = container.querySelectorAll('textarea')
  await actType(description!, '')
  await actType(instructions!, 'Check changes')
  await select(0, 'editor', container)
  // Let Radix return focus before opening the next selector.
  await flushMacrotask(0)
  await select(1, 'Use system default', container)
  h.state.project = { ...project, name: 'External', updatedAt: 45 }
  await h.revise()
  assert.match(container.textContent!, /changed elsewhere/)
  await actClick(saveSettings())
  assert.deepEqual(h.last('update'), { projectId: 'alpha', expectedUpdatedAt: 12, name: 'Alpha', description: null, instructions: 'Check changes', defaultProfileId: 'editor', defaultWorkspaceId: null })
  assert.match(container.textContent!, /project_conflict/)
  assert.equal(instructions!.value, 'Check changes')
  await click('Cancel', settingsActions())
  await click('Discard', confirm())
  assert.equal(mustQuery<HTMLInputElement>(container, 'input').value, 'External')
  assert.ok(saveSettings().disabled)
})

test('renaming the default project keeps its settings editable and protects it from archive and deletion', async () => {
  const personal = { ...project, id: 'personal', name: 'My library' }
  const h = await mountPage({ projectId: personal.id }, setup('en', personal))
  assert.deepEqual(Array.from(settingsActions().querySelectorAll('button'), button => button.textContent), ['Save'])
  await actType(mustQuery<HTMLInputElement>(h.container, 'input'), 'Home')
  await actClick(saveSettings())
  assert.equal(h.last('update')?.projectId, personal.id)
})

test('archive, restore and confirmed deletion use the project identity and leave conversations intact', async () => {
  const h = await mountPage(detail)
  const { setParams, container } = h
  await click(/^Archive$/, settingsActions())
  assert.match(confirm().textContent!, /Archive project.*Alpha/)
  await click(/^Archive$/, confirm())
  assert.deepEqual(h.last('archive'), detail)
  assert.ok(mustQuery<HTMLInputElement>(container, 'input').disabled)
  await setParams({ projectId: 'old' })
  assert.ok(mustQuery<HTMLTextAreaElement>(container, 'textarea').disabled)
  assert.doesNotMatch(container.textContent!, /Add resource|Add working directory/)
  assert.deepEqual(Array.from(settingsActions().querySelectorAll('button'), button => button.textContent), ['Delete', 'Restore'])
  assert.ok(!container.querySelector('button[aria-label="Edit Source"]'))
  await click(/^Restore$/, settingsActions())
  assert.deepEqual(h.last('restore'), { projectId: 'old' })
  assert.ok(!mustQuery<HTMLInputElement>(container, 'input').disabled)
  h.errors.list = new Error('review unavailable')
  await click(/^Delete$/, settingsActions())
  assert.ok(buttonByText(confirm(), /^Delete$/).disabled)
  assert.match(confirm().textContent!, /review unavailable/)
  await click('Cancel', confirm())
  delete h.errors.list
  await click(/^Delete$/, settingsActions())
  assert.ok(!h.last('delete'))
  assert.match(confirm().textContent!, /7 top-level conversations.*Home.*searchable.*memory.*deleted/)
  await click(/^Delete$/, confirm())
  assert.deepEqual(h.last('delete'), { projectId: 'old' })
  assert.equal(h.logs.paramUpdates.at(-1)?.patch.projectId, undefined)
})

test('project conversation details open execution and source links', async () => {
  const h = setup()
  h.state.items = initialItems
  const { setParams } = await mountPage({ ...detail, dialog: 'conversation-2' }, h)
  assert.deepEqual(h.last('activity'), { ...detail, rootId: 2 })
  await click('Build details', dialog())
  await setParams({ ...detail, dialog: 'conversation-2' })
  await click('View source', dialog())
  assert.deepEqual(h.logs.screens, ['screen:builtin:workflow/library?run=job'])
  assert.deepEqual(h.logs.previews, [[2, 25]])
  assert.deepEqual(h.logs.splitScreens, [])
})

test('move picker excludes members and requires explicit confirmation before moving from another project', async () => {
  const h = await mountPage({ ...detail, dialog: 'move' })
  assert.doesNotMatch(dialog().textContent!, /Check tests/)
  await click(/Transferred/, dialog())
  assert.match(confirm().textContent!, /entire history.*instructions and memory.*profile, model, node and working directory.*#7 Transferred.*Other.*Alpha/)
  assert.ok(!h.last('move'))
  await click('Cancel', confirm())
  const input = mustQuery<HTMLInputElement>(dialog(), 'input')
  await typePluginSearch(input, '#8')
  await click(/Personal topic/, dialog())
  assert.match(confirm().textContent!, /entire history.*instructions and memory.*profile, model, node and working directory.*#8 Personal topic.*Alpha/)
  await click('Cancel', confirm())
  assert.equal(input.value, '#8')
  assert.equal(buttonByText(dialog(), /Personal topic/).getAttribute('aria-pressed'), 'true')
  assert.ok(!h.last('move'))
  await click(/Personal topic/, dialog())
  h.state.failure = 'move'
  await click('Move', confirm())
  assert.match(confirm().textContent!, /project_conflict/)
  assert.equal(input.value, '#8')
  h.state.failure = ''
  await click('Move', confirm())
  assert.deepEqual(h.last('move'), { ...detail, conversationId: 8, fromProjectId: 'personal' })
  assert.ok(!document.querySelector('[role="alertdialog"], [role="dialog"]'))
})

test('move review survives unrelated events and invalidates changed names, ownership and unavailable targets', async () => {
  const h = await mountPage({ ...detail, dialog: 'move' })
  const choose = () => click(/Personal topic/, dialog())
  const stale = () => {
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.match(dialog().textContent!, /Select again/)
    assert.ok(!h.last('move'))
  }
  await choose()
  await h.revise({ byConversation: { 1: 'alpha', 7: 'alpha', 8: 'personal' } })
  assert.ok(buttonByText(confirm(), 'Move'))
  await h.revise({ byConversation: { 8: 'other' } })
  stale()
  await choose()
  assert.ok(buttonByText(confirm(), 'Move'))
  await h.revise({ groups: [{ id: 'other', label: 'Other' }, { id: 'alpha', label: 'Renamed' }] })
  stale()
  await choose()
  assert.match(confirm().textContent!, /Other.*Renamed/)
  await h.updateConversation(makeConversation(8, { title: 'Personal topic again' }))
  stale()
  await choose()
  await h.revise({ groups: [{ id: 'other', label: 'Other' }, { id: 'alpha', label: 'Renamed', archived: true }] })
  stale()
  assert.doesNotMatch(dialog().textContent!, /Personal topic again/)
})

test('confirm rechecks the live directory in the click batch and submits a move only once while pending', async () => {
  const h = await mountPage({ ...detail, dialog: 'move' })
  await click(/Personal topic/, dialog())
  const link = buttonByText(confirm(), 'Move')
  await act(async () => {
    h.publishCatalog({ byConversation: { 8: 'other' } })
    link.click()
  })
  assert.ok(!h.last('move'))
  assert.match(dialog().textContent!, /Select again/)
  await click(/Personal topic/, dialog())
  const gate = deferred<void>()
  const invoke = h.port.invokePluginAction
  h.port.invokePluginAction = async (...args) => {
    const result = invoke(...args)
    if (args[1] === 'move') await gate.promise
    return result
  }
  const move = buttonByText(confirm(), 'Move')
  await act(async () => { move.click(); move.click() })
  assert.ok(move.disabled && buttonByText(confirm(), 'Cancel').disabled)
  await actKey(confirm(), 'Escape')
  assert.ok(move.isConnected)
  assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'move').map(a => a.input), [{ ...detail, conversationId: 8, fromProjectId: 'other' }])
  await act(async () => gate.resolve())
  assert.ok(!document.querySelector('[role="alertdialog"], [role="dialog"]'))
})

test('move review waits for cold candidate verification and distinguishes a deleted candidate', async () => {
  const h = setup()
  const cold = makeConversation(40, { title: 'Cold candidate' })
  h.candidates.set(cold.id, cold)
  const reply = deferred<Response>()
  await withFetchJson([{ match: 'GET /api/conversations', respond: () => reply.promise }], async ({ calls }) => {
    await mountPage({ ...detail, dialog: 'move' }, h)
    assert.equal(calls.length, 0)
    await click(/Cold candidate/, dialog())
    assert.deepEqual(calls.map(call => new URLSearchParams(call.search).get('conversationIds')), ['[40]'])
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.doesNotMatch(dialog().textContent!, /Select again/)
    await act(async () => reply.resolve(jsonOk({ conversations: [], watermark: { bootId: 'boot', seq: 0 } })))
    assert.match(dialog().textContent!, /Select again/)
    assert.ok(!h.last('move'))
  })
})

test('resource links use the right node, preserve note targets, expose memory, and page non-member files from line one', async () => {
  const h = await mountPage(detail)
  const { container } = h
  assert.match(container.textContent!, /Memory for alpha/)
  await click(/Milestones/)
  assert.equal(h.logs.screens.at(-1), note.target)
  await click(/Documents/)
  assert.match(dialog().textContent!, /Documents · local/)
  await click('New conversation here', dialog())
  assert.deepEqual(h.standby.at(-1), { profileId: 'design', opts: { workspaceId: 'doc', nodeId: 'local', cwd: '/docs', draftScope: { pluginId, id: 'alpha' } } })
  assert.ok(buttonByText(container, /Remote/).disabled)
  assert.match(container.textContent!, /Offline · away/)
  await click(/Readme/)
  assert.deepEqual(h.logs.workspaceFileOpens, [{ conversationId: 1, path: '/code/README.md' }])
  await click(/Guide/)
  assert.deepEqual(h.last('read_resource'), { ...detail, resourceId: 'guide', offset: 1, limit: 200 })
  assert.match(dialog().textContent!, /Page from 1/)
  await actClick(labeled('Next page'))
  assert.match(dialog().textContent!, /Page from 77/)
  assert.ok(labeled('Next page').disabled)
  await actClick(labeled('Previous page'))
  assert.match(dialog().textContent!, /Page from 1/)
})

test('references without navigation targets use an explicit member and explain an unavailable provider or project context', async () => {
  const h = setup('en', { ...project, resources: [{ id: 'ref', kind: 'reference', name: 'Spec', reference: {
    provider: note.provider, kind: note.kind, id: note.id, label: note.label,
  } }] })
  const { container } = await mountPage(detail, h)
  await click(/Spec/)
  assert.ok(!h.last('read_resource'))
  await select(0, 'Design #1')
  assert.deepEqual(h.last('read_resource'), { ...detail, resourceId: 'ref', conversationId: 1, offset: 1, limit: 200 })
  assert.match(dialog().textContent!, /Page from 1/)
  await h.revise({ byConversation: {} })
  assert.doesNotMatch(dialog().textContent!, /Page from 1/)
  assert.match(dialog().textContent!, /Start an active conversation/)
  await actKey(dialog(), 'Escape')
  await h.enableNotes(false)
  assert.match(container.textContent!, /Provider unavailable · builtin:notes/)
})

test('reference discovery pages into automated project members and verifies a cold selection before reading', async () => {
  const h = setup('en', { ...project, resources: [{ id: 'ref', kind: 'reference', name: 'Spec', reference: {
    provider: note.provider, kind: note.kind, id: note.id, label: note.label,
  } }] })
  const cold = makeConversation(42, { title: 'Automated review', ownedBy: 'helmx' })
  const consult = makeConversation(43, { title: 'Private consultation', ownedBy: 'helmx', tags: ['consult'] })
  await h.revise({ byConversation: { 1: 'alpha', 42: 'alpha', 43: 'alpha' } })
  h.state.cold = [cold, consult]
  const scopes: (string | undefined)[] = []
  const query = h.store.actions.queryConversationTrees!
  h.store.actions.queryConversationTrees = (input, signal) => { scopes.push(input.scope); return query(input, signal) }
  const summary = deferred<Response>()
  await withFetchJson({ '/api/conversations': () => summary.promise }, async ({ calls }) => {
    await mountPage(detail, h)
    await click(/Spec/)
    await click('Next page', dialog())
    await actClick(dialog().querySelector('[role="combobox"]'))
    const options = [...document.querySelectorAll('[role="option"]')]
    assert.deepEqual(options.map(o => o.textContent), ['Automated review #42'])
    assert.deepEqual(scopes, ['groups:builtin:projects/directory/alpha', 'groups:builtin:projects/directory/alpha'])
    assert.equal(calls.length, 0)
    await actClick(options[0])
    assert.equal(calls.length, 1)
    assert.equal(h.last('read_resource'), undefined)
    await act(async () => summary.resolve(jsonOk({ conversations: [cold], watermark: { bootId: 'fixture-boot', seq: 0 } })))
    assert.equal(h.last('read_resource')?.conversationId, 42)
    await click('Previous page', dialog())
    assert.match(dialog().textContent!, /Automated review #42/)
    await h.revise({ byConversation: { 1: 'alpha' } })
    assert.doesNotMatch(dialog().textContent!, /Page from 1/)
    assert.match(dialog().textContent!, /Conversation unavailable/)
  })
})

test('project resources keep the Memory draft through collapse, view changes and failed refresh, and guard leaving', async () => {
  const h = setup('en', project, await importBuiltinClientModule(memoryId))
  let guard: ScreenBeforeTabCloseHandler | null = null
  let dirty = false
  let closed = false
  const host = <ScreenHostContext.Provider value={{ hosted: true, setBeforeTabClose: handler => { guard = handler },
    onTabMetaChange: meta => { dirty = !!meta.dirty }, onCloseTab: options => { closed = !!options?.force } }}><Page /></ScreenHostContext.Provider>
  await h.withMount(host, async ({ container }) => {
    const toggle = () => click(/Project memory/, container)
    const slug = () => mustQuery<HTMLInputElement>(container, 'input[aria-label="Topic slug"]')
    assert.ok(!container.querySelector('.helmx-md-root'))
    await toggle()
    await click('New topic')
    await actType(slug(), 'draft')
    assert.ok(dirty)
    await toggle()
    assert.match(container.textContent!, /Unsaved changes/)
    await click('View all conversations')
    assert.deepEqual(h.logs.screens, [allConversations])
    h.state.failure = 'get'
    await h.revise()
    assert.match(container.textContent!, /Could not load the project/)
    await click('Error details', container)
    assert.match(container.textContent!, /project_conflict/)
    h.state.failure = ''
    await click('Retry')
    await actClick(labeled('All projects'))
    await click('Cancel', confirm())
    await toggle()
    assert.equal(slug().value, 'draft')
    await act(async () => { assert.equal(guard?.(), false) })
    assert.ok(!closed)
    await click('Discard', confirm())
    assert.ok(closed)
    await click('Cancel', container)
    assert.ok(dirty && guard && slug().value === 'draft')
    await click('Discard', confirm())
    assert.ok(!dirty && !guard)
  }, detail)
})

test('resource editor saves named remote paths and clears a removed default atomically', async () => {
  const h = await mountPage(detail)
  for (const kind of ['workspace', 'file'] as const) {
    const previous = h.state.project.resources
    await actClick(labeled(kind === 'workspace' ? 'Add working directory' : 'Add resource'))
    assert.match(dialog().textContent!, kind === 'workspace' ? /Working directory/ : /File path/)
    await select(0, 'build')
    const [path, name] = dialog().querySelectorAll('input')
    await actType(path!, '/code/plan')
    await actType(name!, `Plan ${kind}`)
    const updated = await h.saveResources()
    assert.deepEqual(updated.slice(0, -1), previous)
    const last = updated.at(-1)!
    assert.match(last.id, /^[a-zA-Z0-9-]+$/)
    assert.deepEqual(last, { kind, id: last.id, name: `Plan ${kind}`, nodeId: 'build', [kind === 'file' ? 'path' : 'cwd']: '/code/plan' })
  }
  const previous = h.state.project
  await actClick(labeled('Edit Source'))
  await click(/^Remove$/, dialog())
  await click('Remove', confirm())
  assert.deepEqual(h.last('update'), { ...detail, expectedUpdatedAt: previous.updatedAt, resources: previous.resources.slice(1), defaultWorkspaceId: null })
})

const openNotes = async () => {
  await actClick(labeled('Add resource'))
  await click('Note', dialog())
}
async function mountNotesPicker() {
  const h = await mountPage(detail)
  await openNotes()
  return h
}
async function editMilestones(notesEnabled = true) {
  const h = setup()
  if (!notesEnabled) await h.enableNotes(false)
  await mountPage(detail, h)
  await actClick(labeled('Edit Milestones'))
  return h
}
const checked = (label: string) => labeled(label).getAttribute('aria-checked')
const draft = 'guide · Personal · Research/draft.md'
const interview = 'Guide · Personal · Research/Interviews/one & two.md'
const workGuide = 'Guide · Work · plan 2.md'
const folder = 'Select Personal · Research'

test('a flat remote vault and a directory each consume one live project resource', async () => {
  const h = await mountNotesPicker()
  await actClick(labeled('Select Work'))
  await actClick(labeled(folder))
  assert.match(dialog().textContent!, /2 selected · 56 remaining/)
  const saved = await h.saveResources()
  assert.deepEqual(saved.slice(0, -2), project.resources)
  assert.deepEqual(saved.slice(-2).map(({ id, ...r }) => r), [
    { kind: 'noteScope', name: 'Work', vault: 'work', folder: '', nodeId: 'build', vaultPath: '/work', bindingId: workBinding },
    { kind: 'noteScope', name: 'Research', vault: 'default', folder: 'Research', nodeId: 'local', vaultPath: '/notes', bindingId: homeBinding },
  ])
  assert.equal(h.logs.actions.filter(a => a.actionId === 'update').length, 1)
})

test('open a saved folder in Notes, block an unmounted vault, and allow removal without the provider', async () => {
  const h = setup()
  const saved = { id: 'scope', kind: 'noteScope' as const, name: 'Shared library', vault: 'work', folder: '', nodeId: 'build', vaultPath: '/work', bindingId: workBinding }
  const dir = { ...saved, id: 'folder', name: 'Design folder', vault: 'default', folder: 'Research/Interviews', nodeId: 'local', vaultPath: '/notes', bindingId: homeBinding }
  h.state.project = { ...project, resources: [saved, dir] }
  const { container } = await mountPage(detail, h)
  await click(/Design folder/, container)
  assert.equal(h.logs.screens.at(-1), `${library}?vault=default&folder=Research%2FInterviews`)
  await click(/Shared library/, container)
  assert.equal(h.logs.screens.at(-1), `${library}?vault=work`)
  await h.setOnline(false)
  assert.match(container.textContent!, /Offline/)
  await h.setOnline(true)
  await h.setVaults(vaults.map(v => v.id === 'work' ? { ...v, bindingId: 'd'.repeat(32) } : v))
  assert.match(container.textContent!, /Vault unavailable or changed/)
  await h.setVaults(vaults)
  assert.doesNotMatch(container.textContent!, /Vault unavailable or changed/)
  await h.setVaults(vaults.filter(v => v.id !== 'work'))
  assert.match(container.textContent!, /Vault unavailable or changed/)
  await h.enableNotes(false)
  await actClick(labeled('Edit Shared library'))
  await click(/^Remove$/, dialog())
  await click('Remove', confirm())
  assert.deepEqual(h.last('update')?.resources, [dir])
})

test('an individual note can become a scope and keep its project name and ID', async () => {
  const h = await editMilestones()
  await actClick(labeled(folder))
  const saved = await h.saveResources()
  assert.deepEqual(saved.at(-1), { kind: 'noteScope', id: 'note', name: 'Milestones', vault: 'default', folder: 'Research', nodeId: 'local', vaultPath: '/notes', bindingId: homeBinding })
})

test('editing a stored vault can narrow it to one note without replacing its identity', async () => {
  const h = setup()
  const saved = { id: 'scope', kind: 'noteScope' as const, name: 'Shared library', vault: 'work', folder: '', nodeId: 'build', vaultPath: '/work', bindingId: workBinding }
  h.state.project = { ...project, resources: [saved] }
  await mountPage(detail, h)
  await actClick(labeled('Edit Shared library'))
  assert.equal(checked('Select Work'), 'true')
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  await actClick(labeled('Select Work'))
  if (labeled('Work').getAttribute('aria-expanded') !== 'true') await actClick(labeled('Work'))
  await actClick(labeled(workGuide))
  const all = await h.saveResources()
  assert.equal(all.length, 1)
  const edited = all[0]!
  assert.ok(edited.kind === 'reference' && edited.name === saved.name && edited.id === saved.id)
  assert.equal(edited.reference.id, workNoteId('plan 2.md'))
})

test('profile editor reuses the Notes picker for individual references without project context or note scopes', async () => {
  const h = setup()
  let saved: ProfileResource[] = []
  await h.withMount(<PluginClientContext.Provider value={null}>
    <ProfileResourcesCard disabled={false} resources={[]} onChange={next => { saved = next }} />
  </PluginClientContext.Provider>, async ({ container }) => {
    await actClick(container.querySelector('button[aria-label="Add resource"]'))
    await click('Reference', dialog())
    await click('Research', dialog())
    assert.ok(!dialog().querySelector('[aria-label="Select Work"]'))
    await actClick(labeled(folder))
    await click('Work', dialog())
    await actClick(labeled(workGuide))
    await click('Apply', dialog())
    assert.deepEqual(saved.map(r => r.kind === 'reference' && [r.name, r.reference.id]), [
      ['Guide', homeNoteId('Research/Interviews/one & two.md')], ['guide (2)', homeNoteId('Research/draft.md')], ['Guide (3)', workNoteId('plan 2.md')],
    ])
    assert.ok(h.logs.actions.every(a => a.pluginId === note.provider))
  })
})

test('project note tree selects across vaults and folders, filters by body, and writes one guarded batch of whole notes', async () => {
  const h = await mountNotesPicker()
  assert.ok(labeled('Travel').disabled)
  assert.match(dialog().textContent!, /Offline/)
  assert.equal(labeled('Research').getAttribute('aria-expanded'), 'false')
  await click('Research', dialog())
  await actClick(labeled(draft))
  assert.equal(checked(folder), 'mixed')
  await actClick(labeled(folder))
  assert.equal(checked(folder), 'true')
  await actClick(labeled(folder))
  assert.equal(checked(draft), 'false')
  await actClick(labeled(draft))
  await click('Research', dialog())
  await click('Work', dialog())
  assert.ok(labeled('Roadmap · Work · plan.md').disabled)
  assert.match(dialog().textContent!, /Already added/)
  await actClick(labeled(workGuide))
  const search = mustQuery<HTMLInputElement>(dialog(), 'input[aria-label="Search existing notes"]')
  await typePluginSearch(search, 'body only')
  assert.ok(dialog().querySelector(`[aria-label="${interview}"]`))
  assert.deepEqual(h.last('search'), { query: 'body only', limit: 100 })
  await actClick(labeled(interview))
  assert.equal(checked(interview), 'true')
  await actType(search, '')
  assert.equal(labeled('Research').getAttribute('aria-expanded'), 'false')
  assert.equal(checked(folder), 'mixed')
  assert.equal(checked(workGuide), 'true')
  assert.match(dialog().textContent!, /3 selected · 55 remaining/)
  assert.ok(!h.logs.actions.some(a => a.actionId === 'index' && a.input.vault === 'away'))
  const all = await h.saveResources()
  assert.equal(h.logs.actions.filter(a => a.actionId === 'update').length, 1)
  assert.deepEqual(all.slice(0, -3), project.resources)
  assert.equal(new Set(all.map(r => r.id)).size, all.length)
  const added = all.slice(-3)
  assert.deepEqual(added.map(r => r.name), ['guide (2)', 'Guide (3)', 'Guide (4)'])
  assert.deepEqual(added.map(r => r.kind === 'reference' && r.reference), [
    { provider: note.provider, kind: 'note', id: homeNoteId('Research/draft.md'), label: 'guide', hint: 'Research/draft.md', icon: 'file-text', target: `${library}?path=Research%2Fdraft.md&binding=${homeBinding}` },
    { provider: note.provider, kind: 'note', id: workNoteId('plan 2.md'), label: 'Guide', hint: 'Work · plan 2.md', icon: 'file-text', target: `${library}?vault=work&path=plan%202.md&binding=${workBinding}` },
    { provider: note.provider, kind: 'note', id: homeNoteId('Research/Interviews/one & two.md'), label: 'Guide', hint: 'Research/Interviews/one & two.md', icon: 'file-text', target: `${library}?path=Research%2FInterviews%2Fone%20%26%20two.md&binding=${homeBinding}` },
  ])
})

async function pickAcrossVaults() {
  const h = await mountNotesPicker()
  await click('Research', dialog())
  await actClick(labeled(draft))
  await click('Work', dialog())
  await actClick(labeled(workGuide))
  assert.ok(!buttonByText(dialog(), /^Save$/).disabled)
  return h
}

test('unlinking a vault or remounting it elsewhere blocks submission until unavailable notes are removed', async () => {
  const h = await pickAcrossVaults()
  await click('Work', dialog())
  const assertBlocked = async () => {
    assert.ok(buttonByText(dialog(), /^Save$/).disabled)
    await waitForCondition(() => !!dialog().textContent?.includes('Remove unavailable'))
    assert.match(dialog().textContent!, /2 selected/)
    await actKey(dialog(), 'Enter', { ctrlKey: true })
    assert.ok(!h.last('update'))
  }
  await h.setVaults(vaults.filter(v => v.id !== 'work'))
  await assertBlocked()
  await h.setVaults(vaults)
  await waitForCondition(() => !buttonByText(dialog(), /^Save$/).disabled)
  await h.setVaults(vaults.map(v => v.id === 'work' ? { ...v, path: '/other' } : v))
  await assertBlocked()
  await click('Remove unavailable', dialog())
  assert.equal(checked(draft), 'true')
  const all = await h.saveResources()
  assert.deepEqual(all.slice(0, -1), project.resources)
  const added = all.at(-1)
  assert.ok(added?.kind === 'reference' && added.reference.id === homeNoteId('Research/draft.md'))
})

test('selected notes survive a node outage and become usable when the vault recovers', async () => {
  const h = await pickAcrossVaults()
  await h.setOnline(false)
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  await waitForCondition(() => !!dialog().textContent?.includes('Remove unavailable'))
  assert.ok(labeled('Work').disabled)
  await h.setOnline(true)
  await waitForCondition(() => !buttonByText(dialog(), /^Save$/).disabled)
  assert.equal(checked(workGuide), 'true')
  assert.equal(checked(draft), 'true')
  const all = await h.saveResources()
  assert.deepEqual(all.slice(-2).map(r => r.kind === 'reference' && r.reference.id), [homeNoteId('Research/draft.md'), workNoteId('plan 2.md')])
})

test('disabling Notes blocks new references and preserves the selection for revalidation on enable', async () => {
  const h = await pickAcrossVaults()
  await h.enableNotes(false)
  assert.match(dialog().textContent!, /Notes is unavailable/)
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  await actKey(dialog(), 'Enter', { ctrlKey: true })
  assert.ok(!h.last('update'))
  await h.setVaults(vaults.filter(v => v.id !== 'work'))
  await h.enableNotes(true)
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  assert.match(dialog().textContent!, /2 selected/)
  await click('Remove unavailable', dialog())
  assert.equal(checked(draft), 'true')
  assert.ok(!buttonByText(dialog(), /^Save$/).disabled)
})

test('empty search keeps selected notes, avoids unrelated vault scans and restores expanded folders', async () => {
  const h = await mountNotesPicker()
  await click('Research', dialog())
  await actClick(labeled(draft))
  const search = mustQuery<HTMLInputElement>(dialog(), 'input[aria-label="Search existing notes"]')
  await typePluginSearch(search, 'missing')
  assert.ok(dialog().textContent?.includes('No notes found'))
  assert.match(dialog().textContent!, /1 selected/)
  await actType(search, '')
  assert.equal(checked(draft), 'true')
  assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'index').map(a => a.input.vault), ['default'])
  await actType(mustQuery<HTMLInputElement>(dialog(), 'input[placeholder="guide (2)"]'), 'New title')
  const added = (await h.saveResources()).at(-1)
  assert.ok(added?.kind === 'reference' && added.name === 'New title' && added.reference.label === 'guide')
})

test('note batches respect the combined 64 resource cap and keep the selection on conflicts', async () => {
  const h = setup()
  const extra = Array.from({ length: 63 - project.resources.length }, (_, i) => ({ kind: 'file' as const, nodeId: 'local', path: `/file${i}`, name: `File ${i}`, id: `file${i}` }))
  h.state.project = { ...project, resources: [...project.resources, ...extra] }
  await mountPage(detail, h)
  await openNotes()
  await actClick(labeled(folder))
  assert.match(dialog().textContent!, /1 selected · 0 remaining/)
  assert.ok(!buttonByText(dialog(), /^Save$/).disabled)
  await actClick(labeled('Select Work'))
  assert.match(dialog().textContent!, /Limit of 64 resources. You can add 1 more/)
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  assert.equal(h.last('update'), undefined)
  await click('Clear selection', dialog())
  await click('Research', dialog())
  await actClick(labeled(draft))
  const name = mustQuery<HTMLInputElement>(dialog(), 'input[placeholder="guide (2)"]')
  await actType(name, 'GUIDE')
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  await actType(name, 'Outline')
  h.state.failure = 'update'
  await click('Save', dialog())
  assert.match(dialog().textContent!, /project_conflict/)
  assert.equal(checked(draft), 'true')
  assert.equal(name.value, 'Outline')
  const all = h.last('update')!.resources as Project['resources']
  assert.equal(all.length, 64)
  assert.equal(all.at(-1)?.name, 'Outline')
})

test('renaming a saved note validates its original source even without node metadata', async () => {
  const h = await editMilestones()
  await actType(mustQuery<HTMLInputElement>(dialog(), 'input[placeholder="Milestones"]'), 'Renamed')
  assert.ok(!buttonByText(dialog(), /^Save$/).disabled)
  await h.setVaults(vaults.map(v => v.id === 'work' ? { ...v, nodeId: 'local' } : v))
  await waitForCondition(() => !!dialog().textContent?.includes('Remove unavailable'))
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  await click('Research', dialog())
  await actClick(labeled(draft))
  const edited = (await h.saveResources()).at(-1)
  assert.ok(edited?.kind === 'reference' && edited.name === 'Renamed' && edited.reference.id === homeNoteId('Research/draft.md'))
})

test('with Notes disabled the editor still permits renaming an unchanged stored reference', async () => {
  const h = await editMilestones(false)
  assert.match(dialog().textContent!, /Notes is unavailable/)
  await actType(mustQuery<HTMLInputElement>(dialog(), 'input[placeholder="Milestones"]'), 'Renamed')
  const edited = (await h.saveResources()).at(-1)
  assert.deepEqual(edited, { id: 'note', kind: 'reference', name: 'Renamed', reference: note })
  assert.ok(!h.last('vaults'))
})

test('editing a note replaces one reference and preserves the resource ID and custom name', async () => {
  const h = await editMilestones()
  assert.equal(checked('Roadmap · Work · plan.md'), 'true')
  assert.ok(buttonByText(dialog(), /^Save$/).disabled)
  await actClick(labeled(workGuide))
  assert.equal(checked('Roadmap · Work · plan.md'), 'false')
  const all = await h.saveResources()
  assert.deepEqual(all.slice(0, -1), project.resources.slice(0, -1))
  const edited = all.at(-1)
  assert.ok(edited?.kind === 'reference' && edited.id === 'note' && edited.name === 'Milestones')
  assert.equal(edited.reference.id, workNoteId('plan 2.md'))
})

const resourceTarget = 'screen:builtin:projects/projects?projectId=alpha'

test('workbench shows shared resources and compares anchored history results only when permitted', async () => {
  const h = setup()
  h.state.items = initialItems.filter(i => i.bucket !== 'needs_attention')
  let nav = { active: true, canCompare: true, toggle() {}, openIfEmpty: () => false }
  h.port.workbenchNavigation = source => {
    assert.equal(source.tab, undefined)
    return { getSnapshot: () => nav, subscribe: () => () => {} }
  }
  await h.withMount(<Panel conversation={conversation} primaryConversationId={conversation.id} />, async ({ container }) => {
    assert.ok(!h.last('activity') && !container.querySelector('[data-conversation-id]'))
    assert.deepEqual(h.logs.actions.map(action => action.actionId), ['current'])
    assert.match(container.textContent!, /Working directories/)
    assert.match(container.textContent!, /Reference materials/)
    assert.doesNotMatch(container.textContent!, /Memory for alpha/)
    assert.ok(!container.querySelector('input'))
    await click('View all conversations')
    await actClick(labeled('Project settings'))
    const target = 'screen:builtin:projects/projects?projectId=alpha'
    assert.deepEqual(h.logs.screens, [allConversations, target])
    await actClick(labeled('Search project history'))
    const input = mustQuery<HTMLInputElement>(container, 'input[aria-label="Search project history"]')
    assert.ok(document.activeElement === input)
    await typePluginSearch(input, 'words')
    assert.ok(container.textContent?.includes('matching words'))
    await click(/Indexed result/)
    assert.deepEqual(h.logs.splitScreens, ['conversation:2?entry=33'])
    nav = { ...nav, canCompare: false }
    await click(/Indexed result/)
    assert.equal(h.logs.screens.at(-1), 'conversation:2?entry=33')
    await actKey(input, 'Escape')
    assert.equal(input.value, '')
    await actKey(input, 'Escape')
    assert.ok(document.activeElement === labeled('Search project history'))
    assert.match(container.textContent!, /Reference materials/)
    assert.ok(!h.last('activity'))
  })
})

test('workbench previews the real request, checks comparison availability on click and uses primary navigation when comparison is unavailable', async () => {
  const h = setup()
  let canCompare = true
  h.port.workbenchNavigation = () => ({ getSnapshot: () => ({ active: true, canCompare, toggle() {}, openIfEmpty: () => false }), subscribe: () => () => {} })
  h.port.groupActivity = ({ children, attentionLimit }) => {
    assert.equal(attentionLimit, 3)
    return children({ needsAttention: 1, unreadDone: 0, running: 0, attention: [{ root: review, target: makeConversation(9, { pendingAskCount: 1 }) }] })
  }
  await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
    assert.match(container.textContent!, /Check testsApproval required/)
    assert.ok(!h.last('activity'))
    await click('Review approval')
    assert.deepEqual(h.logs.splitScreens, ['conversation:9'])
    canCompare = false
    await click(/Check testsApproval required/)
    assert.deepEqual(h.logs.screens, ['conversation:9'])
    assert.deepEqual(h.logs.splitScreens, ['conversation:9'])
  })
})

test('workbench project navigation preserves the main pane when bound to a different conversation', async () => {
  const h = setup()
  await h.withMount(<Panel conversation={conversation} primaryConversationId={2} />, async () => {
    await click('View all conversations')
    await actClick(labeled('Project settings'))
    await actClick(labeled('Project conversation details'))
    assert.deepEqual(h.logs.splitScreens, [allConversations, resourceTarget, `${resourceTarget}&dialog=conversation-1`])
    assert.deepEqual(h.logs.screens, [])
  })
})

test('workbench opens settings and conversation details directly', async () => {
  const h = setup('zh-CN')
  await h.withMount(<Panel conversation={conversation} primaryConversationId={conversation.id} />, async ({ container }) => {
    assert.deepEqual(h.last('current'), { conversationId: 1 })
    await actClick(labeled('项目设置'))
    await actClick(labeled('项目会话详情'))
    assert.deepEqual(h.logs.screens, [resourceTarget, `${resourceTarget}&dialog=conversation-1`])
    assert.equal(h.logs.paramUpdates.length, 0)
    h.state.project = { ...project, defaultWorkspaceId: 'src', resources: [{ kind: 'workspace', id: 'src', name: 'Blocked', nodeId: 'away', cwd: '/work' }] }
    await h.revise()
    assert.ok(labeled('新话题').disabled)
    assert.match(container.textContent!, /节点离线 · away/)
    assert.deepEqual(h.standby, [])
    h.state.project = { ...project, archivedAt: 42 }
    await h.revise()
    assert.match(container.textContent!, /已归档/)
    assert.ok(!container.querySelector('[aria-label="新话题"]'))
    assert.ok(!labeled('项目设置').disabled)
  })
})

test('mobile overview dismisses its sheet on navigation and hands details off to the project screen', async () => {
  const { Dialog, DialogTitle, MobileSheet } = await import('@helmx/ui')
  const { useState } = await import('react')
  const Overview = (await importBuiltinClientModule(pluginId, 'overview.tsx')).ProjectOverview as ComponentType<WorkbenchPanelProps & { onNavigate: () => void }>
  function Sheet() {
    const [open, setOpen] = useState(true)
    return <Dialog open={open} onOpenChange={setOpen}>
      <MobileSheet heading={<DialogTitle>Alpha</DialogTitle>}>
        <Overview conversation={conversation} onNavigate={() => setOpen(false)} />
      </MobileSheet>
    </Dialog>
  }
  const h = setup()
  h.state.items = []
  onTestFinished(mockMatchMedia(q => /max-width|coarse/.test(q), { innerWidth: 390 }).restore)
  await h.withMount(<Sheet />, async ({ rerender }) => {
    const closed = () => assert.ok(!document.querySelector('[role="dialog"]'))
    assert.deepEqual(h.logs.actions.map(action => action.actionId), ['current'])
    await actClick(labeled('Project settings'))
    closed()
    await rerender(<Sheet key="details" />)
    await actClick(labeled('Project conversation details'))
    closed()
    assert.deepEqual(h.logs.screens, ['screen:builtin:projects/projects?projectId=alpha', `${resourceTarget}&dialog=conversation-1`])
    assert.deepEqual(h.logs.splitScreens, [])
    await rerender(<Sheet key="resources" />)
    assert.ok(!dialog().querySelector('[data-conversation-id]'))
    await click(/Guide/, dialog())
    closed()
    assert.equal(h.logs.screens.at(-1), 'screen:builtin:projects/projects?projectId=alpha&dialog=file-guide')
    await rerender(<Sheet key="standby" />)
    const open = h.ctx.openAgentStandby
    h.ctx.openAgentStandby = () => { throw new Error('No selectable profile') }
    await actClick(labeled('New topic'))
    assert.equal(h.logs.notices.at(-1)?.message, 'No selectable profile')
    assert.ok(dialog().querySelector('[aria-label="New topic"]'))
    h.ctx.openAgentStandby = open
    await actClick(labeled('New topic'))
    closed()
    assert.deepEqual(h.standby, [{ profileId: 'design', opts: { draftScope: { pluginId, id: 'alpha' } } }])
  })
})

test('pending preview shows the actual question, progress and blocker without promoting tool errors', async () => {
  const h = setup()
  const questions = [makeAsk({ conversationId: 9, kind: 'question', title: 'Clarifying Questions',
    inputSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Which branch should we merge?' } } } })]
  const getAsks = h.port.getConversationPendingAsks
  h.port.getConversationPendingAsks = id => id === 9 ? questions : getAsks(id)
  h.port.loadConversationDetail = async () => { assert.fail('The preview must not fetch conversation details') }
  h.state.items = [initialItems[1]!, item(makeConversation(3, { title: 'Build', profileId: 'editor', status: 'working', doing: 'Checking types', lastError: 'Tool failed' }), 'needs_attention'),
    { ...initialItems[3]!, bucket: 'needs_attention', report: { kind: 'blocked', summary: 'Missing credentials', createdAt: 9 } }]
  const { container } = await mountPage({}, h, <ReferencePreview reference={projectReference} onClose={navigate => navigate?.()} />)
  assert.match(container.textContent!, /Which branch should we merge\?/)
  assert.match(container.textContent!, /Checking types · editor/)
  assert.match(container.textContent!, /Missing credentials/)
  assert.doesNotMatch(container.textContent!, /Tool failed/)
  assert.equal(container.querySelectorAll('[aria-label="Needs attention"] [data-conversation-id]').length, 3)
  await click('Answer')
  assert.equal(h.logs.screens.at(-1), 'conversation:9')
  const activityCount = () => h.logs.actions.filter(a => a.actionId === 'activity').length
  await h.updateConversation(makeConversation(7, { status: 'working', updatedAt: 80 }))
  await h.invalidateProject('other')
  assert.equal(activityCount(), 1)
  await h.invalidateProject()
  await waitForCondition(() => activityCount() > 1)
  assert.equal(activityCount(), 2)
})

test('project activity keeps quiet execution visible and hides internal content', async () => {
  const h = setup()
  const run = { ...conversation, status: 'working' as const, doing: 'Checking types' }
  const wake = { ...run, quiet: true as const, doing: 'Internal review', stateChangeSeq: run.stateChangeSeq + 1 }
  h.setConversationSummary(run)
  const attention = { ...item(makeConversation(3, { title: 'Check', quiet: true, status: 'blocked', doing: 'Internal wait' }), 'needs_attention'),
    report: { kind: 'result' as const, summary: 'Last report', createdAt: 1 } }
  h.state.items = [item(run, 'running'), attention, { ...item(makeConversation(8, { title: 'Previous topic' }), 'idle'),
    report: { kind: 'result', summary: 'Previous outcome', createdAt: 1 } }]
  const { container } = await mountPage({}, h, <ReferencePreview reference={projectReference} onClose={() => {}} />)
  const recent = () => mustQuery(container, '[aria-label="Recent topics"]').textContent!
  assert.match(recent(), /Running.*Checking types/)
  assert.match(recent(), /Previous topic/)
  assert.doesNotMatch(recent(), /Previous outcome/)
  assert.doesNotMatch(container.textContent!, /Internal wait|Last report/)
  h.state.items = [item(wake, 'running'), attention]
  await h.updateConversation(wake)
  assert.doesNotMatch(recent(), /Internal review|Checking types/)
  await h.invalidateProject()
  await waitForCondition(() => recent().includes('Running'))
  assert.match(recent(), /Design/)
  assert.doesNotMatch(recent(), /Internal review/)
})

test('conversation details move the reviewed root to the selected destination', async () => {
  const h = await mountPage({ ...detail, dialog: 'conversation-2' })
  await click('Move to another project', dialog())
  await click('Other')
  assert.match(confirm().textContent!, /Alpha.*Other/)
  await click('Move', confirm())
  assert.deepEqual(h.last('move'), { fromProjectId: 'alpha', projectId: 'other', conversationId: 2 })
})

test('a detail link reads only the selected member, overlays a newer cold summary and handles transfer', async () => {
  const h = setup()
  await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 4: 'alpha', 40: 'alpha' } })
  const reply = deferred<Response>()
  await withFetchJson([{ match: 'GET /api/conversations', respond: () => reply.promise }], async ({ calls }) => {
    const { container } = await mountPage({ ...detail, dialog: 'conversation-4' }, h, <SplitProjects />)
    assert.match(dialog().textContent!, /Monitor/)
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'activity').map(a => a.input), [{ ...detail, rootId: 4 }])
    assert.deepEqual(calls.map(call => new URLSearchParams(call.search).get('conversationIds')), ['[4]'])
    await act(async () => reply.resolve(jsonOk({ conversations: [makeConversation(4, { title: 'Monitor live', updatedAt: 80 })],
      watermark: { bootId: 'boot', seq: 0 } })))
    assert.match(dialog().textContent!, /Monitor live/)
    h.state.items = h.state.items.filter(item => item.conversation.id !== 4)
    await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 4: 'other' } })
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.match(container.textContent!, /Conversation unavailable/)
    await click('Close', container)
    assert.deepEqual(h.logs.paramUpdates.at(-1)?.patch, { dialog: undefined })
    assert.match(container.textContent!, /Memory for alpha/)
    await actClick(labeled('View all conversations'))
    assert.deepEqual(h.logs.splitScreens, [allConversations])
  })
})

test('project resources retry failures and allow moving an existing conversation', async () => {
  const h = setup()
  h.state.project = { id: 'alpha', name: 'Empty', resources: [], createdAt: 1, updatedAt: 1 }
  h.state.items = []
  h.state.failure = 'get'
  const { container, setParams } = await mountPage(detail, h)
  assert.match(container.textContent!, /Could not load the project/)
  assert.doesNotMatch(container.textContent!, /project_conflict/)
  h.state.failure = ''
  await click('Retry')
  assert.ok(!container.querySelector('[data-conversation-id]'))
  assert.ok(!h.last('create') && !h.last('move'))
  await setParams({ ...detail, dialog: 'move' })
  h.state.items = [item(makeConversation(8, { title: 'Linked just now' }), 'idle')]
  await click(/Personal topic/, dialog())
  assert.ok(!h.last('move'))
  await click('Move', confirm())
  assert.deepEqual(h.last('move'), { projectId: 'alpha', conversationId: 8, fromProjectId: 'personal' })
  assert.ok(!document.querySelector('[role="dialog"]'))
  await actClick(labeled('View all conversations'))
  assert.deepEqual(h.logs.screens, [allConversations])
})

test('workbench membership events hide project resources even before a directory update', async () => {
  const h = setup()
  const listeners = new Set<() => void>()
  h.port.subscribeSessionDoc = (key, listener) => {
    assert.deepEqual(key, { pluginId, conversationId: 1, docName: 'membership' })
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const assigned = { connected: true, hasValue: true, deleted: false, value: member }
  const removed = { connected: true, hasValue: true, deleted: true, value: null }
  h.port.getSessionDocState = () => h.state.assigned ? assigned : removed
  await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
    assert.ok(labeled('Project settings'))
    h.state.assigned = false
    await act(async () => { for (const listener of listeners) listener() })
    assert.ok(!container.querySelector('[aria-label="Project settings"]'))
    assert.match(container.textContent!, /Project membership changed/)
  })
  assert.equal(listeners.size, 0)
})


function delayMembership(h: ReturnType<typeof setup>) {
  const gate = deferred<void>()
  const invoke = h.port.invokePluginAction
  h.port.invokePluginAction = async (...args) => {
    if (args[1] === 'current') await gate.promise
    return invoke(...args)
  }
  return gate
}

test('a pending membership refresh removes stale project commands and a late response cannot reopen them', async () => {
  const h = setup()
  await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
    assert.ok(labeled('New topic'))
    const gate = delayMembership(h)
    await h.revise({ byConversation: { 1: 'other' } })
    assert.ok(!container.querySelector('[aria-label="New topic"], [data-conversation-id]'))
    await act(async () => { gate.resolve(); await gate.promise })
    assert.ok(!container.querySelector('[aria-label="New topic"], [data-conversation-id]'))
    assert.match(container.textContent!, /Project membership changed/)
  })
})


test('project conversation details search message history in the selected scope and open the exact message', async () => {
  const h = await mountPage({ ...detail, dialog: 'conversation-4' })
  assert.deepEqual(h.last('activity'), { ...detail, rootId: 4 })
  const search = mustQuery<HTMLInputElement>(dialog(), 'input[aria-label="Message history"]')
  await typePluginSearch(search, 'Review')
  const query = h.last('messages')
  assert.equal(query?.conversationId, 4)
  assert.equal(query?.targetConversationId, 4)
  assert.deepEqual(query?.scope, { pluginId, id: 'alpha' })
  assert.equal(query?.range, 'project')
  assert.equal(query?.q, 'Review')
  await click(/Review code/, dialog())
  assert.equal(h.last('messages')?.messageId, 'b'.repeat(32))
  assert.match(dialog().textContent!, /Check the release/)
  await click('Back to history', dialog())
  assert.equal(mustQuery<HTMLInputElement>(dialog(), 'input[aria-label="Message history"]').value, 'Review')
})

function enableGroupActivity(h: ReturnType<typeof setup>) {
  h.port.groupActivity = GroupActivityHost
  h.store.updateLive(live => ({ ...live,
    plugins: [...live.plugins, makePlugin({ id: pluginId })],
    uiContributions: [...live.uiContributions, { pluginId, surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', target: 'screen:builtin:projects/projects',
      conversationGroups: { doc: 'directory', membershipDoc: 'membership', membershipField: 'projectId', label: 'Project', groupParam: 'projectId' } } }],
  }))
}

function activityRows(container: ParentNode) {
  return Array.from(container.querySelectorAll('[data-conversation-id]'), el => el.getAttribute('data-conversation-id'))
}

test('a child approval with a missing project root appears in the header, workbench and reference preview', async () => {
  const { ProjectHeader } = await importBuiltinClientModule(pluginId, 'composer.tsx')
  const Header = ProjectHeader as ComponentType<ConversationHeaderSlotProps>
  const h = setup()
  enableGroupActivity(h)
  const child = makeConversation(9, { parentConversationId: 2, ownedBy: 'helmx' })
  const ask = makeAsk({ conversationId: 9, title: 'Approve the build' })
  const root = { ...review, status: 'working' as const, pendingAskCount: 0 }
  h.store.sseCursor = { bootId: 'boot', seq: 0 }
  h.store.observeConversationSnapshot({ ...h.store.sseCursor, conversationCoverage: 'sparse' }, [child])
  h.store.updateLive(live => ({ ...live, conversations: [child], pendingAsks: [ask] }))
  h.state.items = []
  await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 40: 'alpha' } })
  const jumps: unknown[] = []
  h.port.openTarget = (target, options) => jumps.push([target, options?.askId])
  const reply = deferred<Response>()
  await withFetchJson([{ match: 'GET /api/conversations', respond: () => reply.promise }], async ({ calls }) => {
    await h.withMount(<>
      <Header conversation={conversation} mobile={false} isSplit={false} menuOpen={false} registerMenuItems={() => () => {}} />
      <section aria-label="Workbench"><Panel conversation={conversation} /></section>
      <section aria-label="Reference"><ReferencePreview reference={projectReference} onClose={navigate => navigate?.()} /></section>
    </>, async ({ container }) => {
      const workbench = mustQuery(container, '[aria-label="Workbench"]')
      const reference = mustQuery(container, '[aria-label="Reference"]')
      const requestedIds = () => calls.map(call => new URLSearchParams(call.search).get('conversationIds'))
      assert.deepEqual(activityRows(container), [])
      assert.deepEqual(requestedIds(), ['[2]'])
      await act(async () => reply.resolve(jsonOk({ conversations: [root], watermark: { bootId: 'boot', seq: 0 } })))
      assert.ok(labeled('Alpha · Project overview · 1 need attention'))
      assert.equal(h.store.getConversationSummary(2), undefined)
      for (const surface of [workbench, reference]) {
        assert.deepEqual(activityRows(surface), ['2'])
        assert.ok(buttonByText(surface, 'Needs attention 1') && buttonByText(surface, 'Running 0'))
        assert.match(surface.textContent!, /Approve the build/)
        await click('Review approval', surface)
      }
      assert.deepEqual(jumps, [['conversation:9', ask.id], ['conversation:9', ask.id]])
      await h.updateConversation(root)
      assert.deepEqual(activityRows(container), ['2', '2'])
      await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [] })))
      assert.ok(labeled('Alpha · Project overview'))
      assert.deepEqual(activityRows(container), [])
      for (const surface of [workbench, reference]) {
        assert.ok(buttonByText(surface, 'Needs attention 0') && buttonByText(surface, 'Running 1'))
      }
      assert.deepEqual(requestedIds(), ['[2]'])
    })
  })
})

test('project activity ranks pending requests across roots before newer errors and uses their exact IDs', async () => {
  const h = setup()
  enableGroupActivity(h)
  const first = makeAsk({ conversationId: 9, id: 'old', createdAt: 1, title: 'Earlier approval' })
  const latest = makeAsk({ conversationId: 9, id: 'new', createdAt: 20, kind: 'question', title: 'Which platform?', inputSchema: { type: 'object', properties: { platform: { type: 'string', title: 'Which platform?' } } } })
  const other = makeAsk({ conversationId: 13, id: 'other', createdAt: 10, title: 'Approve deployment' })
  const errors = [10, 11, 12].map(id => makeConversation(id, { status: 'error', lastError: 'Issue', updatedAt: 100 + id }))
  const child = makeConversation(9, { parentConversationId: 2, ownedBy: 'helmx' })
  const lateChild = makeConversation(13, { parentConversationId: 14, ownedBy: 'helmx' })
  const jumps: unknown[] = []
  h.port.openTarget = (target, options) => jumps.push([target, options?.askId])
  h.store.updateLive(live => ({ ...live,
    uiContributions: [...live.uiContributions, { pluginId, surface: 'workbench.panel', spec: { id: 'background', title: 'Background',
      badge: { doc: 'background', byConversationField: 'byConversation' }, client: { module: 'index.tsx', export: 'ProjectsPanel' } } }],
    pluginDocs: { ...live.pluginDocs, [`${pluginId}/background`]: { byConversation: { 15: { count: 1, tone: 'accent' } } } },
    conversations: [conversation, { ...review, status: 'working', pendingAskCount: 0 }, child, ...errors,
      makeConversation(14, { status: 'working' }), makeConversation(15), makeConversation(16, { status: 'done', unread: true }),
      makeConversation(7, { status: 'working' })], pendingAsks: [first, latest, other],
  }))
  await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 7: 'other', 10: 'alpha', 11: 'alpha', 12: 'alpha', 14: 'alpha', 15: 'alpha', 16: 'alpha' } })
  const reply = deferred<Response>()
  await withFetchJson([{ match: 'GET /api/conversations', respond: () => reply.promise }], async ({ calls }) => {
    await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
      assert.deepEqual(activityRows(container), ['2', '12', '11'])
      assert.match(container.textContent!, /Needs attention 4.*Completed 1.*Running 2/)
      await click('Completed 1', container)
      assert.deepEqual(jumps.pop(), [`${allConversations}&bucket=unread_done&source=all`, undefined])
      assert.deepEqual(calls.map(call => new URLSearchParams(call.search).get('conversationIds')), ['[13]'])
      await act(async () => reply.resolve(jsonOk({ conversations: [lateChild], watermark: { bootId: 'boot', seq: 0 } })))
      assert.deepEqual(activityRows(container), ['2', '14', '12'])
      assert.ok(buttonByText(container, 'Needs attention 5') && buttonByText(container, 'Running 1'))
      await click('Answer', container)
      assert.deepEqual(jumps.pop(), ['conversation:9', 'new'])
      await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [first, other] })))
      assert.deepEqual(activityRows(container), ['14', '2', '12'])
      await click('Review approval', mustQuery(container, '[data-conversation-id="14"]'))
      await click('Review approval', mustQuery(container, '[data-conversation-id="2"]'))
      assert.deepEqual(jumps, [['conversation:13', 'other'], ['conversation:9', 'old']])
      await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [] })))
      assert.deepEqual(activityRows(container), ['12', '11', '10'])
      assert.ok(buttonByText(container, 'Needs attention 3') && buttonByText(container, 'Running 3'))
    })
  })
})

const projectReference: ContextReference = {
  provider: pluginId, kind: 'project', id: project.id, label: 'Earlier Alpha label',
  target: 'screen:builtin:projects/projects?projectId=alpha',
}

test('project reference preview reads the referenced project and closes before explicit navigation', async () => {
  const source = { kind: 'conversation', conversationId: 7 } as const
  const h = setup('en', project, undefined, source.conversationId)
  h.store.actions.openTarget(source)
  const comparison = { active: false, canCompare: true, openIfEmpty: () => false, toggle: () => {} }
  h.port.workbenchNavigation = () => ({ subscribe: () => () => {}, getSnapshot: () => comparison })
  const navigation: unknown[] = []
  h.ctx.openSplitScreen = (target, options) => {
    navigation.push(['split', target, options])
    h.store.actions.openTarget(target, { ...options, split: true })
  }
  h.ctx.openScreen = (target, options) => {
    navigation.push([target, options])
    h.store.actions.openTarget(target, options)
  }
  const { container } = await mountPage({}, h, <ReferencePreview reference={projectReference}
    onClose={navigate => { navigation.push('close'); navigate?.() }} onOpenInWorkbench={() => { navigation.push('close', 'workbench') }} />)

  assert.deepEqual(h.last('get'), { projectId: 'alpha' })
  assert.deepEqual(h.last('activity'), { projectId: 'alpha', previewLimit: 3 })
  assert.deepEqual(h.logs.actions.map(action => action.actionId), ['get', 'activity'])
  assert.deepEqual(h.store.getPrimaryTarget(), source)
  for (const content of ['First draft', 'Default profile', 'design', 'Workspace node', 'build', '/code',
    'Needs attention 1', 'Completed 0', 'Running 0', '2 conversations', 'Recent topics', 'Design', 'Project settings', 'Resources']) {
    assert.ok(container.textContent?.includes(content), content)
  }
  assert.ok(container.querySelector('[role="dialog"], input, textarea, [contenteditable], [data-group-composer]') === null)
  assert.doesNotMatch(container.textContent!, /Earlier Alpha label|Manage resources|Move conversation here/)

  await click(/Design/, mustQuery(container, '[aria-label="Recent topics"]'))
  assert.deepEqual(h.store.getRightTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(h.store.getPrimaryTarget(), source)
  await click('Completed 0', container)
  await click('Open in workbench', container)
  await click('Project settings', container)
  await click('Open project', container)
  assert.deepEqual(navigation, [
    'close', ['split', 'conversation:1', { tabMode: 'pinned' }],
    'close', [`${allConversations}&bucket=unread_done&source=all`, { tabMode: 'pinned' }],
    'close', 'workbench',
    'close', ['screen:builtin:projects/projects?projectId=alpha', { tabMode: 'pinned' }],
    'close', [allConversations, { tabMode: 'pinned' }],
  ])
  assert.notDeepEqual(h.store.getPrimaryTarget(), source)
  assert.ok(Object.values(h.store.getWorkspaceTabs().targetByKey).some(target => target.kind === 'conversation' && target.conversationId === 7))
  assert.deepEqual(h.standby, [])
  assert.deepEqual(h.logs.submissions, [])
})

test('a project reference with no conversations remains useful and hides an unrelated workbench destination', async () => {
  const h = setup('zh-CN', { ...project, defaultProfileId: undefined, defaultWorkspaceId: undefined, resources: [] })
  h.state.items = []
  await h.revise({ byConversation: {} })
  const open = () => assert.fail('The mismatched workbench destination must be ignored')
  const { container, rerender } = await mountPage({}, h, <ReferencePreview
    reference={{ ...projectReference, target: 'screen:builtin:projects/projects?projectId=other' }}
    onClose={() => {}} onOpenInWorkbench={open} />)
  assert.match(container.textContent!, /自动选择/)
  assert.match(container.textContent!, /0 个会话/)
  assert.match(container.textContent!, /暂无近期话题/)
  assert.match(container.textContent!, /进入项目/)
  assert.doesNotMatch(container.textContent!, /在工作台打开|新话题/)
  assert.deepEqual(h.last('get'), { projectId: 'alpha' })
  await rerender(<ReferencePreview reference={projectReference} onClose={() => {}} />)
  assert.doesNotMatch(container.textContent!, /在工作台打开/)
})

test('project detail and reference preview explain malformed records and reveal diagnostics on demand', async () => {
  const h = setup('zh-CN')
  const outputError = 'action builtin:projects.get output do not conforms to declaration outputSchema: /mainConversationId schema is false; (root) must not have additional properties'
  h.errors.get = new Error(outputError)
  const { container } = await mountPage(detail, h, <><Page /><ReferencePreview reference={projectReference} onClose={() => {}} /></>)
  assert.equal([...container.querySelectorAll('[role="alert"]')].filter(el => el.textContent === '项目数据格式异常。').length, 2)
  assert.doesNotMatch(container.textContent!, /mainConversationId/)
  for (const disclosure of [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')].filter(el => el.textContent === '错误详情')) {
    await actClick(disclosure)
  }
  assert.equal(container.textContent!.split(outputError).length - 1, 2)

  const invalidRecord = "Invalid project record 'alpha': /resources is invalid"
  h.errors.get = new Error(invalidRecord)
  await h.revise()
  assert.equal([...container.querySelectorAll('[role="alert"]')].filter(el => el.textContent === '项目数据格式异常。').length, 2)
  assert.doesNotMatch(container.textContent!, /Invalid project record/)
  await actClick([...container.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent === '错误详情'))
  assert.match(container.textContent!, /Invalid project record 'alpha'/)
})

test('project reference distinguishes a deleted project from an archived project', async () => {
  const h = setup()
  h.state.items = []
  h.errors.get = new Error("Project 'alpha' does not exist")
  const { container, rerender } = await mountPage({}, h, <ReferencePreview reference={projectReference} onClose={() => {}} />)
  assert.match(container.textContent!, /This project was deleted or is no longer available/)
  assert.doesNotMatch(container.textContent!, /Retry|Open project/)
  await click('Error details', container)
  assert.match(container.textContent!, /Project 'alpha' does not exist/)
  delete h.errors.get
  await rerender(<ReferencePreview reference={{ ...projectReference, id: 'old', label: 'Old project' }} onClose={() => {}} />)
  assert.deepEqual(h.last('get'), { projectId: 'old' })
  assert.match(container.textContent!, /This project is archived/)
  assert.match(container.textContent!, /Open project/)
  assert.doesNotMatch(container.textContent!, /does not exist|New topic/)
  assert.ok(buttonByText(container, 'Project settings'))
})

test('project reference retries the project read and keeps activity failures local', async () => {
  const h = setup()
  h.errors.get = new TypeError('Failed to fetch')
  h.errors.activity = new Error('Activity endpoint unavailable')
  const { container } = await mountPage({}, h, <ReferencePreview reference={projectReference} onClose={() => {}} />)
  assert.match(container.textContent!, /Could not load the project. Please try again/)
  assert.doesNotMatch(container.textContent!, /Failed to fetch/)
  assert.equal(h.last('activity'), undefined)
  delete h.errors.get
  await click('Retry', container)
  assert.match(container.textContent!, /First draft/)
  assert.match(container.textContent!, /Could not load recent activity/)
  assert.match(container.textContent!, /Open project/)

  const activityWarning = [...container.querySelectorAll('[role="alert"]')].find(el => el.textContent === 'Could not load recent activity.')!
  const activityCallout = activityWarning.closest('.callout')!
  delete h.errors.activity
  h.state.unavailable = ['workflow']
  await click('Retry', activityCallout)
  assert.match(container.textContent!, /Some project activity is unavailable/)
  assert.match(container.textContent!, /Recent topics/)
  assert.equal(h.logs.actions.filter(action => action.actionId === 'get').length, 2)
})
