import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { PluginClientContext, ScreenParamsContext, useScreenParams } from '@helmx/plugin-client'
import { ScreenHostContext, type ScreenBeforeTabCloseHandler } from '@helmx/ui'
import type { HostNodesSlice, HostProfilesSlice, ScreenProps, WorkbenchPanelProps } from '@helmx/protocol/browser'
import type { Project, ProjectActivityItem, ProjectDirectory } from '../../plugins/src/projects/contracts.js'
import { typePluginSearch } from './helpers/plugin-query-clock.js'
import { createBuiltinHostHarness, importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { dropdownMenuItems, openDropdownTrigger } from './helpers/overview-harness.js'
import { resolveTargetString } from '../src/lib/types.js'
import { makeTestStore } from './helpers/store.js'
import { deferred, makeAsk, makeConversation, makePlugin } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
let Screen: ComponentType<ScreenProps>
let Picker: ComponentType<Record<string, unknown>>
let Panel: ComponentType<WorkbenchPanelProps>
const collaborationId = 'builtin:collaboration'
type Slot = ComponentType<Record<string, unknown>>
const collaborationSlots = new Map<string, Slot>()
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url))
  const client = await importCompiledPluginClient(pluginId, root)
  Screen = client.ProjectsScreen as typeof Screen
  Picker = (await importBuiltinClientModule('builtin:notes', 'notes-picker.tsx')).NotesPicker as typeof Picker
  Panel = client.ProjectsPanel as typeof Panel
  const collaboration = fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url))
  for (const [name, module, component] of [
    ['tracking', 'tracking.tsx', 'TrackingActions'], ['requests', 'history.tsx', 'DispatchHistory'], ['results', 'results.tsx', 'RecentResults'],
  ] as const) {
    const client = await importCompiledPluginClient(collaborationId, collaboration, module)
    collaborationSlots.set(`${collaborationId}/${name}`, client[component] as Slot)
  }
})
beforeEach(() => resetHappyDom())
function Page() {
  return <Screen pluginId={pluginId} screenId="projects" {...useScreenParams()!} />
}
const dialog = () => mustQuery<HTMLElement>(document.body, '[role="dialog"]')
const confirm = () => mustQuery<HTMLElement>(document.body, '[role="alertdialog"]')
const labeled = (label: string) => mustQuery<HTMLButtonElement>(document.body, `button[aria-label="${label}"]`)
const click = (text: string | RegExp, root: ParentNode = document.body) => actClick(buttonByText(root, text))
const select = async (index: number, option: string) => {
  await actClick(dialog().querySelectorAll('[role="combobox"]')[index])
  await actClick([...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes(option)))
}
const note = { provider: 'builtin:notes', id: 'work:plan.md', label: 'Roadmap', hint: 'Work / plan.md', target: 'screen:builtin:notes/library?vault=work&path=plan.md' }
const vaults = [
  { id: 'default', label: 'Personal', path: '/notes', nodeId: 'local', isDefault: true, online: true, exists: true },
  { id: 'work', label: 'Work', path: '/work', nodeId: 'build', isDefault: false, online: true, exists: true },
  { id: 'away', label: 'Travel', path: '/travel', nodeId: 'away', isDefault: false, online: false, exists: false },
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
  id: 'alpha', name: 'Alpha', createdAt: 1, updatedAt: 12, mainConversationId: 1, description: 'First draft',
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
const member = { projectId: 'alpha', joinedAt: 1 }
const item = (c: typeof conversation, bucket: ProjectActivityItem['bucket']): ProjectActivityItem => ({
  conversation: c, bucket, targetConversationId: c.id, membership: member, executions: [],
})
const initialItems: ProjectActivityItem[] = [
  item(conversation, 'recent'), { ...item(review, 'attention'), targetConversationId: 9, report: { kind: 'blocked', summary: 'Approval required', entryId: 25, createdAt: 1 },
    executions: [{ kind: 'workflow', title: 'Build details', id: 'job', status: 'running', target: 'screen:builtin:workflow/library?run=job' }] },
  item(makeConversation(3, { title: 'Running build', status: 'working' }), 'running'),
  { ...item(makeConversation(4, { title: 'Monitor' }), 'tracking'), tracking: 'open' },
  { ...item(makeConversation(5, { title: 'Done' }), 'resolved'), tracking: 'resolved' },
  item(makeConversation(6, { title: 'Newer', updatedAt: 75 }), 'recent'),
]
const basicItems = initialItems.filter(({ conversation }) => [1, 2, 4].includes(conversation.id))
const noMain = { ...project, mainConversationId: undefined }
function setup(locale: 'en' | 'zh-CN' = 'en', initial: Project = project) {
  let directory: ProjectDirectory = {
    revision: 1, groups: [{ id: 'alpha', label: 'Alpha', mainConversationId: initial.mainConversationId }, { id: 'other', label: 'Other' }],
    byConversation: { 1: 'alpha', 2: 'alpha', 7: 'other' },
  }
  const state = { project: initial, items: basicItems, assigned: true, failure: '', unavailable: [] as string[], results: [] as object[] }
  let libraryVaults = vaults
  let sources = { vaults: vaults.slice(1) }
  let hostNodes = nodes
  const archive = { ...project, id: 'old', name: 'Old project', archivedAt: 4 }
  const standby: unknown[] = []
  const h = createBuiltinHostHarness({ pluginId, locale, conversations: [conversation, review, makeConversation(7, { title: 'Transferred' }), makeConversation(8, { title: 'Unassigned' })],
    plugins: [makePlugin({ id: 'builtin:notes' }), makePlugin({ id: collaborationId })], onAction: (_id, action, args) => {
      if (action === state.failure) throw new Error('project_conflict')
      if (_id === note.provider) {
        if (action === 'vaults') return { vaults: libraryVaults }
        if (action === 'index') return noteIndex[args.vault as keyof typeof noteIndex]
        if (action === 'search') return { hits: args.query === 'body only' ? [
          { vault: 'default', path: 'Research/Interviews/one & two.md', target: `${library}?path=Research%2FInterviews%2Fone%20%26%20two.md&anchor=L12` },
        ] : [], hasMore: false }
        throw new Error(`Unexpected Notes action ${action}`)
      }
      if (['dispatches', 'close_dispatch', 'track'].includes(action)) assert.equal(_id, collaborationId)
      switch (action) {
        case 'get': return args.projectId === 'old' ? archive : state.project
        case 'list': return { projects: [archive, state.project] }
        case 'create': return { ...project, name: args.name }
        case 'current': return state.assigned ? { project: state.project, membership: member } : { project: null, membership: null }
        case 'attach': state.assigned = true; return {}
        case 'close_dispatch': return { closed: true }
        case 'dispatches': return args.orderBy === 'resultAt' ? { total: state.results.length, dispatches: state.results.slice(0, Number(args.limit)) }
          : args.targetConversationId === 4
          ? { total: 1, dispatches: [{ dispatchId: 'review', text: 'Review code', status: 'pending', scope: { pluginId, id: 'alpha' }, sourceConversationId: 1, targetConversationId: 4, reports: [] }] }
          : { total: 0, dispatches: [] }
        case 'artifacts': return { total: 0, items: [] }
        case 'activity': {
          const items = args.rootId ? state.items.filter(i => i.conversation.id === args.rootId) : state.items
          const preview = Number(args.previewLimit)
          const rows = preview ? [
            ...items.filter(i => i.bucket === 'attention').slice(0, preview),
            ...items.filter(i => i.bucket !== 'attention' && i.bucket !== 'resolved').slice(0, preview),
          ] : items
          return { items: rows, total: rows.length, unavailable: state.unavailable }
        }
        case 'search': return { hits: [{ title: 'Indexed result', snippet: 'matching words', conversationId: 2, entryId: 33 }], hasMore: false }
        case 'read_resource': return { content: `Page from ${args.offset}`, totalLines: 242, truncated: args.offset === 1, nextOffset: args.offset === 1 ? 77 : undefined }
        case 'archive': case 'restore': case 'delete': case 'update': case 'set_main': case 'track': case 'detach': return {}
        default: throw new Error(`Unexpected action ${action}`)
      }
    } })
  const approvals = [makeAsk({ conversationId: 9, title: 'Approval required' })]
  const otherAsks = h.port.getConversationPendingAsks
  h.port.getConversationPendingAsks = id => id === 9 ? approvals : otherAsks(id)
  h.port.groupComposer = ({ draftScope }) => <div data-group-composer={`${draftScope.pluginId}/${draftScope.id}`} />
  h.ctx.openAgentStandby = (profileId, opts) => standby.push({ profileId, opts })
  h.port.listNodeDirs = async (nodeId, opts) => ({ nodeId, path: opts?.path ?? '/', parent: null, entries: [], truncated: false })
  h.port.getNodes = () => hostNodes
  h.port.getProfiles = () => profiles
  h.port.subscribeProfiles = () => () => {}
  const revision = { revision: 1 }
  h.port.getPluginDocValue = key => key === 'builtin:projects/directory' ? directory
    : key === 'builtin:notes/sources' ? sources : key === `${collaborationId}/revision` ? revision : undefined
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }
  h.port.subscribeNodes = h.port.subscribePlugins = subscribe
  h.port.subscribePluginDoc = (_key, listener) => subscribe(listener)
  let registry = h.port.getPluginsSnapshot()
  h.port.getPluginsSnapshot = () => registry
  const enableNotes = (enabled: boolean) => act(async () => {
    registry = { ...registry, plugins: [makePlugin({ id: note.provider, enabled }), makePlugin({ id: collaborationId })] }
    for (const listener of listeners) listener()
  })
  const setVaults = (next: typeof vaults) => act(async () => {
    libraryVaults = next
    sources = { vaults: next.slice(1) }
    for (const listener of listeners) listener()
  })
  const setOnline = (online: boolean) => act(async () => {
    hostNodes = nodes.map(n => n.id === 'build' ? { ...n, online } : n)
    libraryVaults = vaults.map(v => v.id === 'work' ? { ...v, online, exists: online } : v)
    for (const listener of listeners) listener()
  })
  const revise = (patch?: Partial<ProjectDirectory>) => act(async () => {
    directory = { ...directory, ...patch, revision: directory.revision + 1 }
    for (const listener of listeners) listener()
  })
  const notesContext = { ...h.ctx, pluginId: note.provider, callAction: (id: string, input: unknown) => h.ctx.callAction(id, input, { pluginId: note.provider }) }
  const collaborationContext = { ...h.ctx, pluginId: collaborationId, callAction: (id: string, input: unknown) => h.ctx.callAction(id, input, { pluginId: collaborationId }) }
  h.port.slots = {
    collectItems: target => collaborationSlots.has(target) && registry.plugins.some(p => p.id === collaborationId && p.enabled)
      ? [{ pluginId: collaborationId, contributionId: target, spec: { id: target, target, client: { module: 'test', export: 'Component' } } }]
      : target === 'builtin:projects/memory'
      ? [{ pluginId: 'builtin:memory', contributionId: 'p', spec: { id: 'p', target, client: { module: 'test', export: 'Memory' } } }]
      : target === 'builtin:notes/picker' && registry.plugins[0]!.enabled
        ? [{ pluginId: note.provider, contributionId: 'notes-picker', spec: { id: 'notes-picker', target, client: { module: 'notes-picker.tsx', export: 'NotesPicker' } } }]
        : [],
    renderItem: (item, { slotProps }) => {
      const Contribution = collaborationSlots.get(item.spec.target)
      if (Contribution) return <PluginClientContext.Provider value={collaborationContext}><Contribution {...slotProps} /></PluginClientContext.Provider>
      return item.pluginId === note.provider
        ? <PluginClientContext.Provider value={notesContext}><Picker {...slotProps} /></PluginClientContext.Provider>
        : <div>Memory for {String(slotProps?.projectId)}</div>
    },
  }
  const last = (id: string) => h.logs.actions.findLast(a => a.actionId === id)?.input
  return { ...h, standby, revise, state, last, setVaults, setOnline, enableNotes }
}
async function projectAction(label: string, menu = 'Project actions') {
  await openDropdownTrigger(labeled(menu))
  await actClick(dropdownMenuItems().find(item => item.textContent === label))
}
const detail = { projectId: 'alpha' }
const resources = { ...detail, tab: 'resources' }
const allConversations = 'overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Falpha&fixed=1'
const home = { ...detail, tab: 'home' }

function SplitProjects() {
  const scope = useScreenParams()!
  return <ScreenParamsContext.Provider value={{ ...scope, isSplit: true }}><Page /></ScreenParamsContext.Provider>
}

test('new conversations and pending links stay in the project screen’s split panel', async () => {
  const h = setup('en', noMain)
  await h.withMount(<SplitProjects />, async () => {
    await actClick(labeled('Review Check tests'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
    await actClick(labeled('New conversation in Alpha'))
    await click(/Alpha/)
    await click('Review approval')
    assert.deepEqual(h.logs.splitScreens, ['conversation:2', 'conversation:9'])
    await projectAction('View all conversations')
    assert.deepEqual(resolveTargetString(h.logs.splitScreens.at(-1)!, []), { kind: 'overview', params: { scope: 'groups:builtin:projects/directory/alpha', fixed: '1' } })
    await click('Shared resources')
    await actClick(labeled('New conversation in Documents'))
    const draftScope = { pluginId, id: 'alpha' }
    assert.deepEqual(h.standby, [
      { profileId: 'design', opts: { nodeId: 'build', cwd: '/code', draftScope, split: true } },
      { profileId: 'design', opts: { nodeId: 'local', cwd: '/docs', draftScope, split: true } },
    ])
  })
})

test('catalog names go directly to the verified main, independently of the latest approval', async () => {
  const h = setup()
  await h.withMount(<Page />, async ({ rerender }) => {
    await click(/Alpha/)
    assert.deepEqual(h.logs.screens, ['conversation:1'])
    await rerender(<SplitProjects />)
    await click(/Alpha/)
    assert.deepEqual(h.logs.splitScreens, ['conversation:1'])
    assert.ok(!h.last('get') && !h.last('set_main') && !h.logs.paramUpdates.length)
    assert.deepEqual(h.logs.workbenchOpens, [])
  })
})

test('only a visible bare project redirects once with replace in its own panel', async () => {
  for (const split of [false, true]) {
    const h = setup()
    const opens: unknown[] = []
    h.ctx[split ? 'openSplitScreen' : 'openScreen'] = (target, options) => opens.push({ target, options })
    const page = (active: boolean) => <ScreenHostContext.Provider value={{ hosted: true, active }}>
      {split ? <SplitProjects /> : <Page />}
    </ScreenHostContext.Provider>
    await h.withMount(page(false), async ({ rerender }) => {
      assert.deepEqual(opens, [])
      assert.ok(!h.last('activity'))
      await rerender(page(true))
      await h.revise()
      await rerender(page(false))
      await rerender(page(true))
      assert.deepEqual(opens, [{ target: 'conversation:1', options: { history: 'replace' } }])
      assert.deepEqual([...h.logs.screens, ...h.logs.splitScreens, ...h.logs.paramUpdates], [])
    }, detail)
  }
})

test('replacing a bare project URL leaves the locked right stage intact', async () => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const store = makeTestStore({ conversations: [conversation, review],
    primaryTarget: { kind: 'screen', pluginId, screenId: 'projects', params: detail },
    rightTarget: { kind: 'conversation', conversationId: review.id }, rightLocked: true,
  })
  const h = setup()
  h.ctx.openScreen = createPluginClientHostPort(store).openTarget
  const before = store.getRightStage()
  await h.withMount(<Page />, async () => {
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: conversation.id })
    assert.equal(store.pendingHistoryMode, 'replace')
    assert.ok(store.getNavSlice().rightLocked)
    assert.deepEqual(store.getRightStage(), before)
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: review.id })
  }, detail)
})

test('directory changes do not navigate away from an open project or a split search result', async () => {
  const h = setup('en', noMain)
  await h.withMount(<SplitProjects />, async ({ container }) => {
    h.state.project = project
    await h.revise({ groups: [{ id: project.id, label: project.name, mainConversationId: 1 }] })
    assert.deepEqual(h.logs.splitScreens, [])
    await actClick(labeled('Search project history'))
    await typePluginSearch(mustQuery<HTMLInputElement>(container, 'input[aria-label="Search project history"]'), 'match')
    assert.ok(container.textContent?.includes('matching words'))
    await click(/Indexed result/)
    assert.deepEqual(h.logs.splitScreens, ['conversation:2?entry=33'])
    assert.deepEqual(h.logs.screens, [])
  }, detail)
})

test('a transferred main or archived project stays on the project screen', async () => {
  const h = setup('en', { ...project, mainConversationId: 7 })
  await h.withMount(<Page />, async ({ container, setParams }) => {
    await click(/Alpha/)
    assert.ok(container.querySelector('[data-group-composer]'))
    await setParams({ projectId: 'old' })
    assert.match(container.textContent!, /Archived/)
    assert.ok(!container.querySelector('[data-group-composer]'))
    assert.ok(!h.logs.screens.length && !h.last('set_main'))
  })
})

test('archiving the main conversation keeps the catalog and direct project link on the home page', async () => {
  const h = setup()
  await h.withMount(<Page />, async ({ container }) => {
    await h.updateConversation({ ...conversation, tags: ['helmx:archived'] })
    await click(/Alpha/)
    assert.ok(container.querySelector('[data-group-composer]'))
    assert.deepEqual(h.logs.screens, [])
  })
})

test('closing project dialogs and clearing history search stay on home even with a main conversation', async () => {
  const h = setup()
  await h.withMount(<Page />, async ({ container, setParams }) => {
    for (const id of ['settings', 'attach', 'conversation-2']) {
      await setParams({ ...detail, dialog: id })
      await actKey(dialog(), 'Escape')
      assert.ok(!document.querySelector('[role="dialog"]'))
      assert.equal(h.logs.paramUpdates.at(-1)?.patch.tab, 'home')
    }
    await setParams({ ...detail, q: 'words' })
    await waitForCondition(() => !!container.textContent?.includes('matching words'))
    await actType(mustQuery<HTMLInputElement>(container, 'input[aria-label="Search project history"]'), '')
    assert.equal(h.logs.paramUpdates.at(-1)?.patch.tab, 'home')
    assert.ok(container.querySelector('[data-group-composer]'))
    assert.deepEqual(h.logs.screens, [])
  }, home)
})

test('home embeds the scoped editor, expands history on demand and keeps resource search and management reachable', async () => {
  const h = setup('en', noMain)
  await h.withMount(<Page />, async ({ container }) => {
    const history = 'Search project history'
    const field = () => mustQuery<HTMLInputElement>(container, `input[aria-label="${history}"]`)
    assert.match(container.textContent!, /First draft/)
    assert.ok(container.querySelector('[data-group-composer="builtin:projects/alpha"]'))
    assert.ok(!container.querySelector('input[aria-label="Search project history"]'))
    assert.ok(!h.logs.screens.length && !h.last('set_main'))
    await actClick(labeled(history))
    assert.ok(document.activeElement === field())
    await typePluginSearch(field(), 'words')
    assert.ok(container.textContent?.includes('matching words'))
    await actClick(labeled(history))
    await click('Shared resources')
    await actClick(labeled(history))
    await typePluginSearch(field(), 'more')
    assert.equal(h.last('search')?.q, 'more')
    await actClick(labeled('Project home'))
    assert.ok(container.querySelector('[data-group-composer]'))
    await projectAction('View all conversations')
    assert.deepEqual(h.logs.screens, [allConversations])
  }, detail)
})

test('desktop project list, filters, push navigation, standby scope and directory updates', async () => {
  const h = setup('en', noMain)
  await h.withMount(<Page />, async ({ container }) => {
    assert.deepEqual(h.last('list'), { includeArchived: true })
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
    assert.deepEqual(h.standby, [{ profileId: 'design', opts: { nodeId: 'build', cwd: '/code', draftScope: { pluginId, id: 'alpha' } } }])
    assert.ok(!h.last('get'))
    await click(/Alpha/)
    assert.ok(h.logs.paramUpdates.at(-1)?.push && h.last('get')?.projectId === 'alpha')
    assert.ok(container.querySelector('[data-group-composer="builtin:projects/alpha"]'))
    h.state.project = { ...noMain, name: 'Renamed' }
    await h.revise()
    assert.match(container.textContent!, /Renamed/)
    await projectAction('All projects')
    assert.ok(container.querySelector('[data-project-id="alpha"]'))
  })
})

test('mobile deep link opens a name-only create dialog and replaces its hash with the created project', async () => {
  const viewport = mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 })
  try {
    const h = setup('zh-CN', noMain)
    await h.withMount(<Page />, async ({ container }) => {
      assert.ok(dialog().closest('.helmx-modal-backdrop-mobile-fullscreen'))
      assert.equal(dialog().querySelectorAll('input, textarea, [role="combobox"]').length, 1)
      const input = mustQuery<HTMLInputElement>(dialog(), 'input')
      await actType(input, '  ')
      assert.ok(buttonByText(dialog(), '创建').disabled)
      await actType(input, '  新项目  ')
      await click('创建', dialog())
      assert.deepEqual(h.last('create'), { name: '新项目' })
      assert.ok(h.logs.paramUpdates.at(-1)?.patch.projectId === 'alpha' && !h.logs.paramUpdates.at(-1)?.push)
      assert.ok(!document.querySelector('[role="dialog"]') && container.textContent?.includes('需处理'))
      await click('共享资料')
      assert.equal(h.logs.paramUpdates.at(-1)?.patch.tab, 'resources')
      assert.ok(labeled('添加资料') && container.textContent?.includes('节点离线'))
      await projectAction('项目设置', '项目操作')
      assert.match(dialog().textContent!, /默认工作目录/)
      await click('取消', dialog())
    }, { dialog: 'create' })
  } finally { viewport.restore() }
})

test('settings preserve edit revision during external changes, clear optional fields and surface conflicts', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await projectAction('Project settings')
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    const [description, instructions] = dialog().querySelectorAll('textarea')
    await actType(description!, '')
    await actType(instructions!, 'Check changes')
    await select(0, 'editor')
    await select(1, 'Use profile default')
    h.state.project = { ...project, updatedAt: 45 }
    h.state.failure = 'update'
    await h.revise()
    await click('Save', dialog())
    assert.deepEqual(h.last('update'), { projectId: 'alpha', expectedUpdatedAt: 12, name: 'Alpha', description: null, instructions: 'Check changes', defaultProfileId: 'editor', defaultWorkspaceId: null })
    assert.match(dialog().textContent!, /project_conflict/)
    assert.equal(instructions!.value, 'Check changes')
  }, home)
})

test('archive, restore and confirmed deletion use the project identity and leave conversations intact', async () => {
  const h = setup()
  await h.withMount(<Page />, async ({ setParams }) => {
    await click('Archive project', dialog())
    await click('Archive project', confirm())
    assert.deepEqual(h.last('archive'), detail)
    await setParams({ projectId: 'old', dialog: 'settings' })
    await click('Restore project', dialog())
    assert.deepEqual(h.last('restore'), { projectId: 'old' })
    await projectAction('Project settings')
    await click('Delete project', dialog())
    assert.ok(!h.last('delete'))
    await click('Delete project', confirm())
    assert.deepEqual(h.last('delete'), { projectId: 'old' })
    assert.equal(h.logs.paramUpdates.at(-1)?.patch.projectId, undefined)
  }, { ...detail, dialog: 'settings' })
})

test('pending preview opens approvals, source entries and executions and follows live updates', async () => {
  const h = setup()
  h.state.items = initialItems
  h.state.unavailable = ['workflow']
  await h.withMount(<Page />, async ({ container }) => {
    const rows = () => [...container.querySelectorAll('[data-conversation-id]')].map(el => el.getAttribute('data-conversation-id'))
    assert.deepEqual(rows(), ['2'])
    assert.match(container.textContent!, /Unavailable · workflow/)
    await click(/Check tests/)
    await click('Review approval')
    await actClick(labeled('Conversation details #2'))
    await click('Build details', dialog())
    await actClick(labeled('Conversation details #2'))
    await click('View source', dialog())
    assert.deepEqual(h.logs.screens, ['conversation:2', 'conversation:9', 'screen:builtin:workflow/library?run=job', 'conversation:2?entry=25'])
    const revised = { ...review, updatedAt: 120, title: 'Revised' }
    h.state.items = [item(conversation, 'attention'), item(revised, 'attention')]
    await h.updateConversation(revised)
    assert.match(container.textContent!, /Revised/)
    await waitForCondition(() => h.logs.actions.filter(a => a.actionId === 'activity').length >= 2)
    assert.deepEqual(rows(), ['2', '1'])
    await actClick(labeled('Search project history'))
    const search = mustQuery<HTMLInputElement>(container, 'input[aria-label="Search project history"]')
    await typePluginSearch(search, 'words')
    assert.ok(container.textContent?.includes('matching words'))
    assert.ok(!container.querySelector('[data-group-composer]'))
    assert.deepEqual(h.last('search'), { ...detail, q: 'words', limit: 30, offset: 0 })
    await click(/Indexed result/)
    assert.equal(h.logs.screens.at(-1), 'conversation:2?entry=33')
  }, home)
})

test('conversation details support replacing or clearing main, tracking, resolving, reopening and detaching', async () => {
  const h = setup()
  h.state.items = initialItems
  await h.withMount(<Page />, async ({ setParams }) => {
    const manage = async (id: number, text: string) => {
      await setParams({ ...home, dialog: `conversation-${id}` })
      await click(text, dialog())
    }
    await manage(2, 'Replace main conversation #1')
    assert.deepEqual(h.last('set_main'), { ...detail, conversationId: 2, expectedMainConversationId: 1 })
    await manage(1, 'Unset main conversation')
    assert.deepEqual(h.last('set_main'), { ...detail, conversationId: null, expectedMainConversationId: 1 })
    await manage(2, 'Follow up')
    await manage(4, 'Resolve')
    await manage(4, 'Stop following')
    await manage(5, 'Reopen')
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'track').map(a => a.input), [
      { conversationId: 2, tracking: 'open' }, { conversationId: 4, tracking: 'resolved' },
      { conversationId: 4, tracking: null }, { conversationId: 5, tracking: 'open' },
    ])
    await manage(4, 'Close request')
    await click('Close request', confirm())
    assert.deepEqual(h.last('close_dispatch'), { dispatchId: 'review' })
    await manage(4, 'Remove from project')
    assert.ok(!h.last('detach'))
    await click('Remove', confirm())
    assert.deepEqual(h.last('detach'), { ...detail, conversationId: 4 })
  }, home)
})

test('link picker excludes members and requires explicit confirmation before moving from another project', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await projectAction('Link conversation')
    assert.doesNotMatch(dialog().textContent!, /Check tests/)
    await click(/Transferred/, dialog())
    assert.match(confirm().textContent!, /Other/)
    assert.ok(!h.last('attach'))
    await click('Move', confirm())
    assert.deepEqual(h.last('attach'), { ...detail, conversationId: 7, fromProjectId: 'other' })
    await projectAction('Link conversation')
    await click(/Unassigned/, dialog())
    assert.deepEqual(h.last('attach'), { ...detail, conversationId: 8 })
  }, home)
})

test('resource links use the right node, preserve note targets, expose memory, and page non-member files from line one', async () => {
  const h = setup()
  await h.withMount(<Page />, async ({ container }) => {
    assert.match(container.textContent!, /Memory for alpha/)
    await click(/Milestones/)
    assert.equal(h.logs.screens.at(-1), note.target)
    await click(/Documents/)
    assert.match(dialog().textContent!, /Documents · local/)
    await click('New conversation here', dialog())
    assert.deepEqual(h.standby.at(-1), { profileId: 'design', opts: { nodeId: 'local', cwd: '/docs', draftScope: { pluginId, id: 'alpha' } } })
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
  }, resources)
})

test('project resources keep the Memory draft through collapse, view changes and failed refresh, and guard leaving', async () => {
  const h = setup()
  const root = fileURLToPath(new URL('../../plugins/src/memory/client', import.meta.url))
  const client = await importCompiledPluginClient('builtin:memory', root)
  const Memory = client.ProjectMemorySection as ComponentType<Record<string, unknown>>
  const ctx = { ...h.ctx, pluginId: 'builtin:memory', callAction: async (action: string) => {
    if (action === 'get') return { ...detail, enabled: true, content: 'Saved', topics: [] }
    if (action === 'dream_status') return { ...detail, config: { enabled: true, hour: 8, timezone: 'UTC' }, globalEnabled: true,
      running: [], projects: [{ ...detail, autoEnabled: true, candidateCount: 2 }] }
    throw new Error(`Unexpected memory action ${action}`)
  } }
  const render = h.port.slots.renderItem
  h.port.slots.renderItem = (item, options) => item.pluginId === ctx.pluginId
    ? <PluginClientContext.Provider value={ctx}><Memory {...options.slotProps} /></PluginClientContext.Provider>
    : render(item, options)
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
    await click('Project home')
    assert.ok(container.querySelector('[data-conversation-id]'))
    await click('Shared resources')
    h.state.failure = 'get'
    await h.revise()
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
    assert.ok(!dirty && !guard)
  }, resources)
})

test('resource editor saves named remote paths and clears a removed default atomically', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    for (const kind of ['workspace', 'file'] as const) {
      await actClick(labeled('Add resource'))
      if (kind === 'file') await click('File', dialog())
      await select(0, 'build')
      const [path, name] = dialog().querySelectorAll('input')
      await actType(path!, '/code/plan')
      await actType(name!, 'Plan')
      await click('Save', dialog())
      const update = h.last('update')!
      assert.equal(update.expectedUpdatedAt, 12)
      const resources = update.resources as Project['resources']
      assert.deepEqual(resources.slice(0, -1), project.resources)
      const last = resources.at(-1)!
      assert.match(last.id, /^[a-zA-Z0-9-]+$/)
      assert.deepEqual(last, { kind, id: last.id, name: 'Plan', nodeId: 'build', [kind === 'file' ? 'path' : 'cwd']: '/code/plan' })
    }
    await actClick(labeled('Edit Source'))
    await click('Remove resource', dialog())
    await click('Remove', confirm())
    assert.deepEqual(h.last('update'), { ...detail, expectedUpdatedAt: 12, resources: project.resources.slice(1), defaultWorkspaceId: null })
  }, resources)
})

const openNotes = async () => {
  await actClick(labeled('Add resource'))
  await click('Note', dialog())
}
const checked = (label: string) => labeled(label).getAttribute('aria-checked')
const draft = 'guide · Personal · Research/draft.md'
const interview = 'Guide · Personal · Research/Interviews/one & two.md'
const workGuide = 'Guide · Work · plan 2.md'
const folder = 'Select Personal · Research'

test('a flat remote vault and a directory each consume one live project resource', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await openNotes()
    await actClick(labeled('Select Work'))
    await actClick(labeled(folder))
    assert.match(dialog().textContent!, /2 selected · 56 remaining/)
    await click('Save', dialog())
    const update = h.last('update')!
    const saved = update.resources as Project['resources']
    assert.deepEqual(saved.slice(0, -2), project.resources)
    assert.equal(update.expectedUpdatedAt, project.updatedAt)
    assert.deepEqual(saved.slice(-2).map(({ id, ...r }) => r), [
      { kind: 'noteScope', name: 'Work', vault: 'work', folder: '', nodeId: 'build', vaultPath: '/work' },
      { kind: 'noteScope', name: 'Research', vault: 'default', folder: 'Research', nodeId: 'local', vaultPath: '/notes' },
    ])
    assert.equal(h.logs.actions.filter(a => a.actionId === 'update').length, 1)
  }, resources)
})

test('open a saved folder in Notes, block an unmounted vault, and allow removal without the provider', async () => {
  const h = setup()
  const saved = { id: 'scope', kind: 'noteScope' as const, name: 'Shared library', vault: 'work', folder: '', nodeId: 'build', vaultPath: '/work' }
  const dir = { ...saved, id: 'folder', name: 'Design folder', vault: 'default', folder: 'Research/Interviews', nodeId: 'local', vaultPath: '/notes' }
  h.state.project = { ...project, resources: [saved, dir] }
  await h.withMount(<Page />, async ({ container }) => {
    await click(/Design folder/, container)
    assert.equal(h.logs.screens.at(-1), `${library}?vault=default&folder=Research%2FInterviews`)
    await click(/Shared library/, container)
    assert.equal(h.logs.screens.at(-1), `${library}?vault=work`)
    await h.setOnline(false)
    assert.match(container.textContent!, /Offline/)
    await h.setOnline(true)
    await h.setVaults(vaults.filter(v => v.id !== 'work'))
    assert.match(container.textContent!, /Vault unavailable or changed/)
    await h.enableNotes(false)
    await actClick(labeled('Edit Shared library'))
    await click('Remove resource', dialog())
    await click('Remove', confirm())
    assert.deepEqual(h.last('update')?.resources, [dir])
  }, resources)
})

test('an individual note can become a scope and keep its project name and ID', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await actClick(labeled('Edit Milestones'))
    await actClick(labeled(folder))
    await click('Save', dialog())
    const saved = h.last('update')!.resources as Project['resources']
    assert.deepEqual(saved.at(-1), { kind: 'noteScope', id: 'note', name: 'Milestones', vault: 'default', folder: 'Research', nodeId: 'local', vaultPath: '/notes' })
  }, resources)
})

test('editing a stored vault can narrow it to one note without replacing its identity', async () => {
  const h = setup()
  const saved = { id: 'scope', kind: 'noteScope' as const, name: 'Shared library', vault: 'work', folder: '', nodeId: 'build', vaultPath: '/work' }
  h.state.project = { ...project, resources: [saved] }
  await h.withMount(<Page />, async () => {
    await actClick(labeled('Edit Shared library'))
    assert.equal(checked('Select Work'), 'true')
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    await actClick(labeled('Select Work'))
    if (labeled('Work').getAttribute('aria-expanded') !== 'true') await actClick(labeled('Work'))
    await actClick(labeled(workGuide))
    await click('Save', dialog())
    const all = h.last('update')!.resources as Project['resources']
    assert.equal(all.length, 1)
    const edited = all[0]!
    assert.ok(edited.kind === 'reference' && edited.name === saved.name && edited.id === saved.id)
    assert.equal(edited.reference.id, 'work:plan 2.md')
  }, resources)
})

test('project note tree selects across vaults and folders, filters by body, and writes one guarded batch of whole notes', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await openNotes()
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
    await click('Save', dialog())
    assert.equal(h.logs.actions.filter(a => a.actionId === 'update').length, 1)
    const update = h.last('update')!
    assert.equal(update.projectId, project.id)
    assert.equal(update.expectedUpdatedAt, project.updatedAt)
    const all = update.resources as Project['resources']
    assert.deepEqual(all.slice(0, -3), project.resources)
    assert.equal(new Set(all.map(r => r.id)).size, all.length)
    const added = all.slice(-3)
    assert.deepEqual(added.map(r => r.name), ['guide (2)', 'Guide (3)', 'Guide (4)'])
    assert.deepEqual(added.map(r => r.kind === 'reference' && r.reference), [
      { provider: note.provider, id: 'Research/draft.md', label: 'guide', hint: 'Research/draft.md', icon: 'file-text', target: `${library}?path=Research%2Fdraft.md` },
      { provider: note.provider, id: 'work:plan 2.md', label: 'Guide', hint: 'Work · plan 2.md', icon: 'file-text', target: `${library}?vault=work&path=plan%202.md` },
      { provider: note.provider, id: 'Research/Interviews/one & two.md', label: 'Guide', hint: 'Research/Interviews/one & two.md', icon: 'file-text', target: `${library}?path=Research%2FInterviews%2Fone%20%26%20two.md` },
    ])
  }, resources)
})

async function pickAcrossVaults() {
  await openNotes()
  await click('Research', dialog())
  await actClick(labeled(draft))
  await click('Work', dialog())
  await actClick(labeled(workGuide))
  assert.ok(!buttonByText(dialog(), 'Save').disabled)
}

for (const change of ['unlinked', 'remounted'] as const) {
  test(`batch submission is blocked after a vault is ${change} until the unavailable choices are removed`, async () => {
    const h = setup()
    await h.withMount(<Page />, async () => {
      await pickAcrossVaults()
      await click('Work', dialog())
      await h.setVaults(change === 'unlinked' ? vaults.filter(v => v.id !== 'work')
        : vaults.map(v => v.id === 'work' ? { ...v, path: '/other' } : v))
      assert.ok(buttonByText(dialog(), 'Save').disabled)
      await waitForCondition(() => !!dialog().textContent?.includes('Remove unavailable'))
      assert.match(dialog().textContent!, /2 selected/)
      await actKey(dialog(), 'Enter', { ctrlKey: true })
      assert.ok(!h.last('update'))
      await click('Remove unavailable', dialog())
      assert.equal(checked(draft), 'true')
      await click('Save', dialog())
      const all = h.last('update')!.resources as Project['resources']
      assert.deepEqual(all.slice(0, -1), project.resources)
      const added = all.at(-1)
      assert.ok(added?.kind === 'reference' && added.reference.id === 'Research/draft.md')
    }, resources)
  })
}

test('selected notes survive a node outage and become usable when the vault recovers', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await pickAcrossVaults()
    await h.setOnline(false)
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    await waitForCondition(() => !!dialog().textContent?.includes('Remove unavailable'))
    assert.ok(labeled('Work').disabled)
    await h.setOnline(true)
    await waitForCondition(() => !buttonByText(dialog(), 'Save').disabled)
    assert.equal(checked(workGuide), 'true')
    assert.equal(checked(draft), 'true')
    await click('Save', dialog())
    const all = h.last('update')!.resources as Project['resources']
    assert.deepEqual(all.slice(-2).map(r => r.kind === 'reference' && r.reference.id), ['Research/draft.md', 'work:plan 2.md'])
  }, resources)
})

test('disabling Notes blocks new references and preserves the selection for revalidation on enable', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await pickAcrossVaults()
    await h.enableNotes(false)
    assert.match(dialog().textContent!, /Notes is unavailable/)
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    await actKey(dialog(), 'Enter', { ctrlKey: true })
    assert.ok(!h.last('update'))
    await h.setVaults(vaults.filter(v => v.id !== 'work'))
    await h.enableNotes(true)
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    assert.match(dialog().textContent!, /2 selected/)
    await click('Remove unavailable', dialog())
    assert.equal(checked(draft), 'true')
    assert.ok(!buttonByText(dialog(), 'Save').disabled)
  }, resources)
})

test('empty search keeps selected notes, avoids unrelated vault scans and restores expanded folders', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await openNotes()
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
    await click('Save', dialog())
    const added = (h.last('update')!.resources as Project['resources']).at(-1)
    assert.ok(added?.kind === 'reference' && added.name === 'New title' && added.reference.label === 'guide')
  }, resources)
})

test('note batches respect the combined 64 resource cap and keep the selection on conflicts', async () => {
  const h = setup()
  const extra = Array.from({ length: 63 - project.resources.length }, (_, i) => ({ kind: 'file' as const, nodeId: 'local', path: `/file${i}`, name: `File ${i}`, id: `file${i}` }))
  h.state.project = { ...project, resources: [...project.resources, ...extra] }
  await h.withMount(<Page />, async () => {
    await openNotes()
    await actClick(labeled(folder))
    assert.match(dialog().textContent!, /1 selected · 0 remaining/)
    assert.ok(!buttonByText(dialog(), 'Save').disabled)
    await actClick(labeled('Select Work'))
    assert.match(dialog().textContent!, /Limit of 64 resources. You can add 1 more/)
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    assert.equal(h.last('update'), undefined)
    await click('Clear selection', dialog())
    await click('Research', dialog())
    await actClick(labeled(draft))
    const name = mustQuery<HTMLInputElement>(dialog(), 'input[placeholder="guide (2)"]')
    await actType(name, 'GUIDE')
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    await actType(name, 'Outline')
    h.state.failure = 'update'
    await click('Save', dialog())
    assert.match(dialog().textContent!, /project_conflict/)
    assert.equal(checked(draft), 'true')
    assert.equal(name.value, 'Outline')
    const all = h.last('update')!.resources as Project['resources']
    assert.equal(all.length, 64)
    assert.equal(all.at(-1)?.name, 'Outline')
  }, resources)
})

test('renaming a saved note validates its original source even without node metadata', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await actClick(labeled('Edit Milestones'))
    await actType(mustQuery<HTMLInputElement>(dialog(), 'input[placeholder="Milestones"]'), 'Renamed')
    assert.ok(!buttonByText(dialog(), 'Save').disabled)
    await h.setVaults(vaults.map(v => v.id === 'work' ? { ...v, nodeId: 'local' } : v))
    await waitForCondition(() => !!dialog().textContent?.includes('Remove unavailable'))
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    await click('Research', dialog())
    await actClick(labeled(draft))
    await click('Save', dialog())
    const edited = (h.last('update')!.resources as Project['resources']).at(-1)
    assert.ok(edited?.kind === 'reference' && edited.name === 'Renamed' && edited.reference.id === 'Research/draft.md')
  }, resources)
})

test('with Notes disabled the editor still permits renaming an unchanged stored reference', async () => {
  const h = setup()
  await h.enableNotes(false)
  await h.withMount(<Page />, async () => {
    await actClick(labeled('Edit Milestones'))
    assert.match(dialog().textContent!, /Notes is unavailable/)
    await actType(mustQuery<HTMLInputElement>(dialog(), 'input[placeholder="Milestones"]'), 'Renamed')
    await click('Save', dialog())
    const edited = (h.last('update')!.resources as Project['resources']).at(-1)
    assert.deepEqual(edited, { id: 'note', kind: 'reference', name: 'Renamed', reference: note })
    assert.ok(!h.last('vaults'))
  }, resources)
})

test('editing a note replaces one reference and preserves the resource ID and custom name', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    await actClick(labeled('Edit Milestones'))
    assert.equal(checked('Roadmap · Work · plan.md'), 'true')
    assert.ok(buttonByText(dialog(), 'Save').disabled)
    await actClick(labeled(workGuide))
    assert.equal(checked('Roadmap · Work · plan.md'), 'false')
    await click('Save', dialog())
    const all = h.last('update')!.resources as Project['resources']
    assert.deepEqual(all.slice(0, -1), project.resources.slice(0, -1))
    const edited = all.at(-1)
    assert.ok(edited?.kind === 'reference' && edited.id === 'note' && edited.name === 'Milestones')
    assert.equal(edited.reference.id, 'work:plan 2.md')
  }, resources)
})

const projectHome = 'screen:builtin:projects/projects?projectId=alpha&tab=home'
const projectClient = (module: string) => importCompiledPluginClient(pluginId,
  fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url)), module)

test('workbench shows shared resources and compares anchored history results only when permitted', async () => {
  const h = setup()
  h.state.items = initialItems
  let nav = { active: true, canCompare: true, toggle() {}, openIfEmpty: () => false }
  h.port.workbenchNavigation = source => {
    assert.equal(source.tab, undefined)
    return { getSnapshot: () => nav, subscribe: () => () => {} }
  }
  await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
    assert.ok(!h.last('activity') && !container.querySelector('[data-conversation-id]'))
    assert.deepEqual(h.last('dispatches'), { scope: { pluginId, id: 'alpha' }, orderBy: 'resultAt', limit: 0 })
    assert.match(container.textContent!, /Working directories/)
    assert.match(container.textContent!, /Reference materials/)
    assert.match(container.textContent!, /Recent artifacts/)
    assert.doesNotMatch(container.textContent!, /Memory for alpha/)
    assert.ok(!container.querySelector('input'))
    await click('Project home')
    await click('Project memory')
    await click('Manage resources')
    const target = 'screen:builtin:projects/projects?projectId=alpha'
    assert.deepEqual(h.logs.screens, [`${target}&tab=home`, `${target}&tab=resources`, `${target}&tab=resources`])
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
    assert.match(container.textContent!, /Recent artifacts/)
    assert.ok(!h.last('activity'))
  })
})

test('workbench previews the real request, checks comparison availability on click and uses primary navigation when comparison is unavailable', async () => {
  const h = setup()
  let canCompare = true
  h.port.workbenchNavigation = () => ({ getSnapshot: () => ({ active: true, canCompare, toggle() {}, openIfEmpty: () => false }), subscribe: () => () => {} })
  h.port.groupActivity = ({ children, attentionLimit }) => {
    assert.equal(attentionLimit, 3)
    return children({ needsAttention: 1, running: 0, attention: [{ root: review, target: makeConversation(9, { pendingAskCount: 1 }), tracked: false }] })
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

test('workbench links an unassigned conversation and keeps settings, linking and management in the project menu', async () => {
  const h = setup('zh-CN')
  h.state.assigned = false
  await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
    assert.deepEqual(h.last('current'), { conversationId: 1 })
    await actClick(labeled('新建项目'))
    await click(/Alpha/)
    assert.deepEqual(h.last('attach'), { projectId: project.id, conversationId: 1 })
    assert.match(container.textContent!, /最近成果/)
    const { flushMacrotask } = await import('./helpers/dom-harness.js')
    for (const label of ['项目设置', '关联已有会话', '查看全部会话', '项目会话详情']) {
      await projectAction(label, '项目操作')
      await waitForCondition(() => !dropdownMenuItems().length && labeled('项目操作').getAttribute('aria-expanded') === 'false')
      await flushMacrotask()
    }
    assert.deepEqual(h.logs.screens, ['screen:builtin:projects/projects?dialog=create', `${projectHome}&dialog=settings`,
      `${projectHome}&dialog=attach`, allConversations, `${projectHome}&dialog=conversation-1`])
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
    await openDropdownTrigger(labeled('项目操作'))
    assert.ok(!dropdownMenuItems().some(item => item.textContent === '关联已有会话'))
  })
})

test('mobile overview dismisses its sheet on navigation and hands details off to the project screen', async () => {
  const { Dialog, DialogTitle, MobileSheet } = await import('@helmx/ui')
  const { useState } = await import('react')
  const Overview = (await projectClient('overview.tsx')).ProjectOverview as ComponentType<WorkbenchPanelProps & { onNavigate: () => void }>
  function Sheet() {
    const [open, setOpen] = useState(true)
    return <Dialog open={open} onOpenChange={setOpen}>
      <MobileSheet heading={<DialogTitle>Alpha</DialogTitle>}>
        <Overview conversation={conversation} onNavigate={() => setOpen(false)} />
      </MobileSheet>
    </Dialog>
  }
  const h = setup()
  const viewport = mockMatchMedia(q => /max-width|coarse/.test(q), { innerWidth: 390 })
  try {
    await h.withMount(<Sheet />, async ({ rerender }) => {
      const closed = () => assert.ok(!document.querySelector('[role="dialog"]'))
      await click('Project memory', dialog())
      closed()
      await rerender(<Sheet key="details" />)
      await projectAction('Project conversation details')
      closed()
      assert.deepEqual(h.logs.screens, ['screen:builtin:projects/projects?projectId=alpha&tab=resources', `${projectHome}&dialog=conversation-1`])
      assert.deepEqual(h.logs.splitScreens, [])
      await rerender(<Sheet key="resources" />)
      assert.ok(!dialog().querySelector('[data-conversation-id]'))
      await click(/Guide/, dialog())
      closed()
      assert.equal(h.logs.screens.at(-1), 'screen:builtin:projects/projects?projectId=alpha&tab=resources&dialog=file-guide')
      await rerender(<Sheet key="standby" />)
      const open = h.ctx.openAgentStandby
      h.ctx.openAgentStandby = () => { throw new Error('No selectable profile') }
      await actClick(labeled('New topic'))
      assert.equal(h.logs.notices.at(-1)?.message, 'No selectable profile')
      assert.ok(dialog().querySelector('[aria-label="New topic"]'))
      h.ctx.openAgentStandby = open
      await actClick(labeled('New topic'))
      closed()
      assert.deepEqual(h.standby, [{ profileId: 'design', opts: { nodeId: 'build', cwd: '/code', draftScope: { pluginId, id: 'alpha' } } }])
    })
  } finally { viewport.restore() }
})

test('pending preview shows the actual question, progress and report of attention items without promoting tool errors', async () => {
  const h = setup()
  const questions = [makeAsk({ conversationId: 9, kind: 'question', title: 'Clarifying Questions',
    inputSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Which branch should we merge?' } } } })]
  const getAsks = h.port.getConversationPendingAsks
  h.port.getConversationPendingAsks = id => id === 9 ? questions : getAsks(id)
  h.port.loadConversationDetail = async () => { assert.fail('The preview must not fetch conversation details') }
  h.state.items = [initialItems[1]!, item(makeConversation(3, { title: 'Build', profileId: 'editor', status: 'working', doing: 'Checking types', lastError: 'Tool failed' }), 'attention'),
    { ...initialItems[3]!, bucket: 'attention', report: { kind: 'result', summary: 'Shipped the fix', createdAt: 9 } }]
  await h.withMount(<Page />, async ({ container }) => {
    assert.match(container.textContent!, /Which branch should we merge\?/)
    assert.match(container.textContent!, /Checking types · editor/)
    assert.match(container.textContent!, /Shipped the fix/)
    assert.doesNotMatch(container.textContent!, /Tool failed/)
    assert.equal(container.querySelectorAll('[aria-label="Needs attention"] [data-conversation-id]').length, 3)
    await click('Answer')
    assert.equal(h.logs.screens.at(-1), 'conversation:9')
    const activityCount = () => h.logs.actions.filter(a => a.actionId === 'activity').length
    await h.updateConversation(makeConversation(7, { status: 'working', updatedAt: 80 }))
    await h.updateConversation(makeConversation(11, { parentConversationId: 3, status: 'blocked', pendingAskCount: 1 }))
    await waitForCondition(() => activityCount() > 1)
    assert.equal(activityCount(), 2)
  }, home)
})

test('explicit home with a main conversation keeps the scoped composer, pending work and recent artifacts', async () => {
  const h = setup()
  await h.withMount(<Page />, async ({ container }) => {
    assert.ok(container.querySelector('[data-group-composer="builtin:projects/alpha"]'))
    assert.match(container.textContent!, /First draft/)
    assert.match(container.textContent!, /Recent artifacts/)
    assert.deepEqual(h.last('dispatches'), { scope: { pluginId, id: 'alpha' }, orderBy: 'resultAt', preview: true, limit: 3 })
    assert.deepEqual(h.last('artifacts'), { projectId: 'alpha', offset: 0, limit: 3 })
    assert.deepEqual(h.last('activity'), { projectId: 'alpha', previewLimit: 3 })
    assert.deepEqual([...container.querySelectorAll<HTMLElement>('[data-conversation-id]')].map(row => row.dataset.conversationId), ['2'])
    await actClick(labeled('Conversation details #2'))
    await click('View source', dialog())
    assert.deepEqual(h.logs.screens, ['conversation:2?entry=25'])
    await click('Project memory')
    assert.match(container.textContent!, /Memory for alpha/)
    await click('Project home')
    assert.equal(h.logs.paramUpdates.at(-1)?.patch.tab, 'home')
    assert.ok(container.querySelector('[data-group-composer]'))
    await click('Continue main conversation')
    assert.deepEqual(h.logs.screens, ['conversation:2?entry=25', 'conversation:1'])
  }, home)
})

test('home limits pending rows and resolves a linked detail outside the preview', async () => {
  const h = setup()
  h.state.items = [conversation, review, makeConversation(11), makeConversation(12)].map(c => item(c, 'attention'))
  await h.withMount(<Page />, async ({ container }) => {
    assert.deepEqual(h.last('activity'), { projectId: 'alpha', rootId: 12 })
    assert.ok(buttonByText(dialog(), 'Open conversation'))
    await actKey(dialog(), 'Escape')
    assert.equal(h.logs.paramUpdates.at(-1)?.patch.tab, 'home')
    assert.equal(container.querySelectorAll('[data-conversation-id]').length, 3)
    assert.ok(container.querySelector('[data-conversation-id="1"]'))
    await click('View all')
    await projectAction('View all conversations')
    assert.deepEqual(h.logs.screens, [`${allConversations}&bucket=needs_attention&source=all`, allConversations])
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'activity').map(a => a.input), [
      { ...detail, previewLimit: 3 }, { ...detail, rootId: 12 },
    ])
  }, { ...home, dialog: 'conversation-12' })
})

test('refreshing another member preserves an open confirmation for a detail outside the preview', async () => {
  const h = setup()
  h.state.items = initialItems
  await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 5: 'alpha' } })
  await h.withMount(<Page />, async () => {
    await click('Remove from project', dialog())
    const pending = confirm()
    await h.revise({ byConversation: { 1: 'alpha', 5: 'alpha' } })
    assert.ok(document.querySelector('[role="alertdialog"]') === pending)
    await click('Remove', confirm())
    assert.deepEqual(h.last('detach'), { ...detail, conversationId: 5 })
  }, { ...home, dialog: 'conversation-5' })
})

test('a detail link in resources loads only the member and can be dismissed after a transfer', async () => {
  const h = setup()
  await h.withMount(<SplitProjects />, async ({ container }) => {
    assert.match(dialog().textContent!, /Monitor/)
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'activity').map(a => a.input), [{ ...detail, rootId: 4 }])
    h.state.items = h.state.items.filter(item => item.conversation.id !== 4)
    await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 4: 'other' } })
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.match(container.textContent!, /Conversation unavailable/)
    await click('Close', container)
    assert.deepEqual(h.logs.paramUpdates.at(-1)?.patch, { tab: 'resources', dialog: undefined })
    assert.match(container.textContent!, /Memory for alpha/)
    await projectAction('View all conversations')
    assert.deepEqual(h.logs.splitScreens, [allConversations])
  }, { ...resources, dialog: 'conversation-4' })
})

test('empty project uses host defaults without creating a conversation, and failed reads can be retried', async () => {
  const h = setup()
  h.state.project = { id: 'alpha', name: 'Empty', resources: [], createdAt: 1, updatedAt: 1 }
  h.state.items = []
  h.state.failure = 'get'
  await h.withMount(<Page />, async ({ container }) => {
    assert.match(container.textContent!, /project_conflict/)
    h.state.failure = ''
    await click('Retry')
    assert.ok(!container.querySelector('[data-conversation-id]'))
    assert.ok(container.querySelector('[data-group-composer="builtin:projects/alpha"]'))
    assert.ok(!h.last('create') && !h.last('attach') && !h.last('set_main'))
    await projectAction('Link conversation')
    h.state.items = [item(makeConversation(8, { title: 'Linked just now' }), 'recent')]
    await click(/Unassigned/, dialog())
    assert.deepEqual(h.last('attach'), { projectId: 'alpha', conversationId: 8 })
    assert.doesNotMatch(container.textContent!, /Linked just now/)
    await projectAction('View all conversations')
    assert.deepEqual(h.logs.screens, [allConversations])
  }, detail)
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
  const removed = { connected: true, hasValue: false, deleted: true }
  h.port.getSessionDocState = () => h.state.assigned ? assigned : removed
  await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
    assert.match(container.textContent!, /Recent artifacts/)
    h.state.assigned = false
    await act(async () => { for (const listener of listeners) listener() })
    assert.doesNotMatch(container.textContent!, /Recent artifacts/)
    assert.match(container.textContent!, /Link this conversation to a project/)
  })
  assert.equal(listeners.size, 0)
})


test('a pending membership refresh removes stale project commands and a late response cannot reopen them', async () => {
  const h = setup()
  const gate = deferred<void>()
  const invoke = h.port.invokePluginAction
  await h.withMount(<Panel conversation={conversation} />, async ({ container }) => {
    assert.ok(labeled('New topic'))
    h.port.invokePluginAction = async (...args) => {
      if (args[1] === 'current') await gate.promise
      return invoke(...args)
    }
    await h.revise({ byConversation: { 1: 'other' } })
    assert.ok(!container.querySelector('[aria-label="New topic"], [data-conversation-id]'))
    await act(async () => { gate.resolve(); await gate.promise })
    assert.ok(!container.querySelector('[aria-label="New topic"], [data-conversation-id]'))
    assert.match(container.textContent!, /Project membership changed/)
  })
})


test('request history retains a transferred sender number without linking outside the project', async () => {
  const h = setup()
  await h.withMount(<Page />, async () => {
    assert.deepEqual(h.last('activity'), { ...detail, rootId: 4 })
    const requests = () => mustQuery<HTMLElement>(dialog(), '[aria-label="Requests"]')
    assert.ok(requests().querySelector('.helmx-list-row-trigger'))
    await h.revise({ byConversation: { 1: 'other', 4: 'alpha' } })
    assert.match(requests().textContent!, /#1/)
    assert.ok(!requests().querySelector('.helmx-list-row-trigger'))
  }, { ...home, dialog: 'conversation-4' })
})

test('the split home offers only the verified main and follows replacements without changing the topic editor', async () => {
  const h = setup('zh-CN', noMain)
  await h.withMount(<SplitProjects />, async ({ container }) => {
    const editor = mustQuery(container, '[data-group-composer]')
    assert.match(container.textContent!, /新话题/)
    assert.doesNotMatch(container.textContent!, /继续主会话/)
    for (const id of [1, 2]) {
      h.state.project = { ...project, mainConversationId: id }
      await h.revise({ groups: [{ id: project.id, label: project.name, mainConversationId: id }] })
      await click('继续主会话')
      assert.ok(container.querySelector('[data-group-composer]') === editor)
    }
    await h.updateConversation({ ...review, tags: ['helmx:archived'] })
    assert.doesNotMatch(container.textContent!, /继续主会话/)
    await h.revise({ byConversation: { 1: 'alpha', 2: 'other' } })
    await h.updateConversation(review)
    assert.doesNotMatch(container.textContent!, /继续主会话/)
    assert.deepEqual(h.logs.splitScreens, ['conversation:1', 'conversation:2'])
    assert.deepEqual(h.logs.screens, [])
  }, home)
})

test('project results follow the home dialog route and leave the topic draft mounted across back, deep link and source jumps', async () => {
  const h = setup()
  const dispatchId = 'abc1'.repeat(8)
  h.state.results = [{ dispatchId, scope: { pluginId, id: 'alpha' }, targetConversationId: 2, text: 'Run unit tests',
    reports: [{ kind: 'result', summary: 'Tests passed', entryId: 17, createdAt: 90, delivery: 'delivered', recipientConversationId: 1 }] }]
  const route = { ...home, dialog: `results-2-${dispatchId}` }
  await h.withMount(<SplitProjects />, async ({ container, setParams }) => {
    const editor = mustQuery(container, '[data-group-composer]')
    await click(/Tests passed/, container)
    assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { tab: 'home', dialog: route.dialog }, push: true })
    assert.match(dialog().textContent!, /Run unit tests/)
    await setParams(home)
    assert.ok(!document.querySelector('[role="dialog"]'))
    await setParams(route)
    await click('View source', dialog())
    assert.deepEqual(h.logs.splitScreens, ['conversation:2?entry=17'])
    assert.deepEqual(h.logs.paramUpdates.at(-1)?.patch, { tab: 'home', dialog: undefined })
    await click('View all', container)
    assert.equal(h.logs.paramUpdates.at(-1)?.patch.dialog, 'results-all')
    await setParams(home)
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.ok(container.querySelector('[data-group-composer]') === editor)
  }, home)
})

test('an unrelated directory revision keeps the active workbench report mounted until its own member moves', async () => {
  const h = setup()
  const assigned = { connected: true, hasValue: true, deleted: false, value: member }
  h.port.getSessionDocState = () => assigned
  h.state.results = [{ dispatchId: 'a'.repeat(32), scope: { pluginId, id: 'alpha' }, targetConversationId: 2, text: 'Run unit tests',
    reports: [{ kind: 'result', summary: 'Tests passed', entryId: 17, createdAt: 90, delivery: 'delivered', recipientConversationId: 1 }] }]
  await h.withMount(<Panel conversation={conversation} />, async () => {
    await click('Recent results 1')
    await click(/Tests passed/, dialog())
    const previous = dialog()
    const gate = deferred<void>()
    const invoke = h.port.invokePluginAction
    h.port.invokePluginAction = async (...args) => {
      if (args[1] === 'current') await gate.promise
      return invoke(...args)
    }
    await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 7: 'other', 8: 'other' } })
    assert.ok(dialog() === previous)
    await act(async () => gate.resolve())
    assert.ok(dialog() === previous)
    assert.match(dialog().textContent!, /Run unit tests/)
    await h.revise({ byConversation: { 1: 'alpha', 2: 'other' } })
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})
