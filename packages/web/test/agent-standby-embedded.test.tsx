import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { afterEach, test } from 'vitest'
import { CORE_CONVERSATION_GROUPS } from '@helmx/protocol/browser'
import { ScreenHostContext, UiScope, UiStateScope, UiStateStore } from '@helmx/ui'
import { getStandbyDraft, resolveTopicDraft, standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { getStandbyFocusRequest, requestStandbyFocus } from '../src/conversation/standby-focus.js'
import { actClick, actType, mockMatchMedia, mountDomRoot, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { openMenuAndClick } from './helpers/dom-interactions.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import type { AgentTarget } from '../src/lib/target-path-model.js'
import { makePlugin } from './helpers/fixtures.js'
import { createMemoryUiStateStorage, makeTestStore } from './helpers/store.js'
import { getLastCreatedDraftScope } from '../src/conversation/last-created-draft-scope.js'
import {
  DEFAULT_STANDBY_PROFILES, hasNotice, installStandbyFetch, makeGate, resetStandbyHarness, standbyState as state,
} from './helpers/standby-app-harness.js'

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { GroupComposerHost } = await import('../src/conversation/GroupComposerHost.js')
const { startNewTopic } = await import('../src/shell/contextual-new-topic.js')
const project = { kind: 'screen' as const, pluginId: 'team', screenId: 'list', params: { team: 'alpha' } }
const draft = { profileId: 'assistant', nodeId: 'remote-1', cwd: '/project', draftScope: { pluginId: 'team', id: 'alpha' } }
const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!
let mounted: MountedDomRoot | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  resetStandbyHarness()
})

async function mountProject(split = false, uiState?: UiStateStore) {
  installStandbyFetch()
  const store = makeTestStore({
    profiles: DEFAULT_STANDBY_PROFILES, conversations: state.conversations,
    nodes: [{ id: 'remote-1', kind: 'byom', online: true }],
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }],
    modelDefaults: { defaultModel: 'test/model' },
    plugins: [makePlugin({ id: 'team', enabled: true })],
    uiContributions: [
      { pluginId: 'team', surface: 'screen', spec: { id: 'list', label: 'Projects', client: { module: 'index.tsx', export: 'List' } } },
      { pluginId: 'team', surface: 'sidebar.item', spec: { id: 'team-nav', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' } } },
    ],
    pluginDocs: { 'team/groups': { revision: 1, groups: [{ id: 'alpha', label: 'Alpha' }], byConversation: {} } },
    primaryTarget: split ? { kind: 'conversation', conversationId: 1 } : project,
    rightTarget: split ? project : null, focusedPanel: split ? 'split' : 'primary', uiState,
  })
  const topic = resolveTopicDraft({ kind: 'agent', ...draft })
  const key = topic.draftId
  const view = (active = true, duplicate = false, target = topic) => (
    <HostStoreProviders value={store}>
      <ScreenHostContext.Provider value={{ hosted: true, active }}>
        <UiStateScope owner="plugin:team" lockOwner>
          <UiScope scopeId="team"><AgentStandbyPane {...target} embedded isSplit={split} /></UiScope>
        </UiStateScope>
      </ScreenHostContext.Provider>
      {duplicate && <AgentStandbyPane {...target} isSplit={!split} />}
    </HostStoreProviders>
  )
  mounted = await mountDomRoot(view())
  if (!getStandbyDraft(key).templateSession) await waitForComposerEditor(mounted.host)
  return { store, root: mounted, view, key }
}

function assertDraftMoved(store: ReturnType<typeof makeTestStore>, source: string, next: AgentTarget & { draftId: string }, text: string) {
  assert.deepEqual(store.getPrimaryTarget(), next)
  assert.ok(store.getWorkspaceTabs().strip.tabs.some(tab => tab.key === source))
  assert.equal(store.getWorkspaceTabs().strip.activeKey, `agent:draft:${next.draftId}`)
  assert.equal(getStandbyDraft(next.draftId).text, text)
  assert.equal(getStandbyFocusRequest()?.draftId, next.draftId)
}

test('personal retry checks server membership before reupload, retains the draft and submits with an independent guard after detach', async () => {
  installStandbyFetch()
  const target = resolveTopicDraft({ kind: 'agent', profileId: 'assistant' })
  const store = makeTestStore({
    profiles: DEFAULT_STANDBY_PROFILES, conversations: state.conversations, primaryTarget: target,
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }],
    modelDefaults: { defaultModel: 'test/model' },
  })
  mounted = await mountDomRoot(<HostStoreProviders value={store}><AgentStandbyPane {...target} /></HostStoreProviders>)
  const editor = await waitForComposerEditor(mounted.host)
  const personal = target.draftId
  const file = new File(['private'], 'private.txt', { type: 'text/plain' })
  await actType(editor, 'private draft')
  act(() => updateStandbyDraft(personal, { localFiles: [{ key: 'local', file, name: file.name, size: file.size, mimeType: file.type }] }))
  state.uploadFailures = 1
  await actClick(q('.btn-send'))
  await waitForCondition(() => !!q('.agent-standby-error'))
  assert.equal(state.uploadCalls.length, 1)
  assert.equal(getStandbyDraft(personal).conversationId, 9)
  // No directory or SSE update in the sending window.
  const setMembership = (member: boolean) => {
    state.conversations = state.conversations.map(c => c.id === 9 ? { ...c, hasGroupMembership: member } : c)
  }
  setMembership(true)
  await actClick(q('.agent-standby-error button'))
  await waitForCondition(() => !!q('.agent-standby-error')?.textContent?.includes('belongs to a group'))
  assert.equal(state.uploadCalls.length, 1)
  assert.deepEqual(state.submitCalls, [])
  assert.equal(getStandbyDraft(personal).text, 'private draft')
  assert.ok(getStandbyDraft(personal).localFiles[0]?.file === file)
  setMembership(false)
  await actClick(q('.agent-standby-error button'))
  await waitForCondition(() => state.submitCalls.length === 1)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  assert.equal(store.pendingHistoryMode, 'replace')
  assert.equal(state.createCalls.length, 1)
  assert.deepEqual(state.submitCalls, [{ id: 9, body: {
    text: 'private draft', attachments: ['art-2'], meta: { [CORE_CONVERSATION_GROUPS]: { scopeId: null } },
  } }])
  assert.equal(getStandbyDraft(personal).text, '')
})

test('assistant standby uses the full editor, keeps a private draft across panels and replaces only the split on first send', async () => {
  installStandbyFetch()
  const target = resolveTopicDraft({ kind: 'agent', profileId: 'assistant' })
  const store = makeTestStore({ profiles: DEFAULT_STANDBY_PROFILES, conversations: state.conversations, primaryTarget: target,
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }],
    modelDefaults: { defaultModel: 'test/model' } })
  const regular = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
  updateStandbyDraft(regular, { text: 'another topic' })
  const view = (split: boolean) => <HostStoreProviders value={store}><AgentStandbyPane {...target} key={String(split)} isSplit={split} /></HostStoreProviders>
  mounted = await mountDomRoot(view(false))
  assert.ok(mounted.host.querySelector('.agent-standby-pane .agent-standby-hero'))
  assert.ok(mounted.host.querySelector('.agent-standby-profile-trigger'))
  assert.ok(mounted.host.querySelector('.agent-standby-env-bar'))
  const editor = await waitForComposerEditor(mounted.host)
  assert.equal(editor.value, '')
  await actType(editor, 'my first task')
  assert.equal(state.createCalls.length, 0)
  act(() => {
    store.actions.openTarget('conversation:1')
    store.actions.moveWorkspaceTabToRightStage(`agent:draft:${target.draftId}`)
  })
  assert.deepEqual(store.getRightTarget(), target)
  assert.equal(store.getRightStage().activeKey, `a:draft:${target.draftId}`)
  await mounted.rerender(view(true))
  assert.equal((await waitForComposerEditor(mounted.host)).value, 'my first task')
  await actClick(q('.btn-send'))
  await waitForCondition(() => state.submitCalls.length === 1)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 9 }])
  assert.equal(getStandbyDraft(regular).text, 'another topic')
  assert.equal(store.pendingHistoryMode, 'replace')
})

test('an embedded editor waits for the catalog to separate two model destinations', async () => {
  const { store, root } = await mountProject()
  const target = { kind: 'agent' as const, profileId: 'assistant', draftScope: draft.draftScope }
  const models = [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] },
    { id: 'test/alternate', provider: 'test', modelId: 'alternate', defaultCwd: '/other', available: true, thinkingLevels: ['off'] }]
  act(() => {
    store.patchCatalog({ models })
    updateStandbyDraft(resolveTopicDraft(target, store)!.draftId, { text: 'AAA', model: 'test/alternate' })
    updateStandbyDraft(resolveTopicDraft(target, store)!.draftId, { text: 'BBB' })
    store.patchCatalog({ assetsLoaded: false })
  })
  await root.rerender(<HostStoreProviders value={store}><GroupComposerHost draftScope={draft.draftScope} isSplit={false} /></HostStoreProviders>)
  act(() => store.patchCatalog({ assetsLoaded: true, models }))
  assert.equal((await waitForComposerEditor(root.host)).value, 'BBB')
})

test('group host follows changed defaults only after the current draft is clear', async () => {
  const { store, root, key } = await mountProject()
  const setDefault = (profileId: string, cwd: string) => act(async () => store.updateLive(s => ({ ...s,
    pluginDocs: { 'team/groups': { revision: 2, byConversation: {}, groups: [{ id: 'alpha', label: 'Alpha', profileId, nodeId: 'remote-1', cwd }] } },
  })))
  await setDefault('assistant', '/project')
  await root.rerender(<HostStoreProviders value={store}><GroupComposerHost draftScope={draft.draftScope} isSplit={false} /></HostStoreProviders>)
  await actType(await waitForComposerEditor(root.host), 'scoped draft')
  await setDefault('coder', '/new')
  await root.rerender(<HostStoreProviders value={store}><div>Resources</div></HostStoreProviders>)
  const other = resolveTopicDraft({ kind: 'agent', ...draft, cwd: '/other' })
  assert.notEqual(other.draftId, key)
  updateStandbyDraft(other.draftId, { text: 'draft at a different path' })
  await root.rerender(<HostStoreProviders value={store}><GroupComposerHost draftScope={draft.draftScope} isSplit={false} /></HostStoreProviders>)
  assert.equal((await waitForComposerEditor(root.host)).value, 'scoped draft')
  assert.equal(getStandbyDraft(key).text, 'scoped draft')
  assert.ok(root.host.querySelector('[data-agent="assistant"]'))
  await act(async () => { updateStandbyDraft(key, { text: '' }) })
  assert.ok(root.host.querySelector('[data-agent="coder"]'))
  assert.match(root.host.textContent ?? '', /\/new/)
  assert.equal(getStandbyDraft(other.draftId).text, 'draft at a different path')
})

test('a profile directory overrides the explicit project environment only on selection and keeps the project on first send', async () => {
  const { store, key } = await mountProject()
  await act(async () => {
    store.patchCatalog({ profiles: [{ id: 'assistant', nodeId: 'local', cwd: '/default', restrictToCwd: true, resources: [
      { kind: 'file', id: 'plan', name: 'Plan', nodeId: 'local', path: '/plan.md' },
      { kind: 'workspace', id: 'offline', name: 'Staging', nodeId: 'away', cwd: '/offline' },
      { kind: 'workspace', id: 'gone', name: 'Missing', nodeId: 'gone', cwd: '/gone' },
      { kind: 'workspace', id: 'remote', name: 'Build', nodeId: 'remote-2', cwd: '/src' },
      { kind: 'workspace', id: 'local', name: 'Local', nodeId: 'local', cwd: '/src' },
    ] }] })
    store.updateLive(live => ({ ...live, nodes: [
      { id: 'local', kind: 'local', online: true }, { id: 'remote-1', kind: 'byom', online: true },
      { id: 'remote-2', kind: 'byom', online: true }, { id: 'away', kind: 'byom', online: false },
    ] }))
  })
  await actType(q<HTMLTextAreaElement>('textarea.composer-textarea'), 'Build this')
  await actClick(q('.agent-standby-env-bar'))
  assert.equal(q('.agent-standby-env-bar').title, 'remote-1 · /project')
  const selector = q('button[aria-label="Profile directory"]')
  await actClick(selector)
  const options = [...document.querySelectorAll('[role="option"]')]
  assert.equal(options.length, 4)
  assert.equal(options[0]?.getAttribute('aria-disabled'), 'true')
  assert.equal(options[1]?.getAttribute('aria-disabled'), 'true')
  await actClick(options[0])
  assert.equal(getStandbyDraft(key).envCustomized, false)
  await actClick(options.find(o => o.textContent?.includes('Build')))
  assert.equal(selector.textContent, 'Build · remote-2 · /src')
  assert.equal(q<HTMLInputElement>('input.composer-env-cwd-input').value, '/src')
  await actClick(q('.agent-standby-env-actions button:last-child'))
  assert.deepEqual(store.getPrimaryTarget(), project)
  assert.equal(q('.agent-standby-env-bar').title, 'remote-2 · /src')
  await actClick(q('.btn-send'))
  await waitForCondition(() => state.submitCalls.length === 1)
  assert.deepEqual(state.createCalls, [{ profileId: 'assistant', nodeId: 'remote-2', cwd: '/src' }])
  assert.deepEqual(state.submitCalls[0], { id: 9, body: { text: 'Build this', meta: { team: { scopeId: 'alpha' } } } })
})

test('embedded first send leaves focus alone, retains the anchored draft on failure and opens a pinned conversation on retry', async () => {
  const prior = document.body.appendChild(document.createElement('input'))
  prior.focus()
  const seq = requestStandbyFocus({ panel: 'primary', ...draft, explicit: true })
  const { store, key } = await mountProject()
  await act(async () => { await new Promise(requestAnimationFrame) })
  assert.ok(document.activeElement === prior)
  assert.equal(getStandbyFocusRequest()?.seq, seq)
  assert.ok(!q('.pane-topbar, .agent-standby-hero, .timeline-starters, .timeline-empty-state'))
  const originalTab = store.getWorkspaceTabs().strip.activeKey
  state.submitFailures = 1
  await actType(q<HTMLTextAreaElement>('textarea.composer-textarea'), 'review project')
  await actClick(q('.btn-send'))
  await waitForCondition(() => !!q('.agent-standby-error'))
  assert.equal(getStandbyDraft(key).text, 'review project')
  assert.equal(getStandbyDraft(key).conversationId, 9)
  assert.deepEqual(store.getPrimaryTarget(), project)
  await actClick(q('.agent-standby-error button'))
  await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
  assert.deepEqual(state.createCalls, [{ profileId: 'assistant', nodeId: 'remote-1', cwd: '/project' }])
  assert.deepEqual(state.submitCalls[1], { id: 9, body: { text: 'review project', meta: { team: { scopeId: 'alpha' } } } })
  assert.equal(getStandbyDraft(key).text, '')
  assert.equal(store.pendingHistoryMode, 'push')
  assert.ok(store.getWorkspaceTabs().strip.tabs.some(tab => tab.key === originalTab))
  // Deliver the conversation directory as SSE would after the HTTP response.
  act(() => store.updateLive(live => ({ ...live, conversations: state.conversations })))
  assert.ok(store.getWorkspaceTabs().strip.tabs.some(tab => tab.key === 'c/9' && !tab.preview))
  act(() => store.actions.activateWorkspaceTab(originalTab))
  await openMenuAndClick(q('.composer-plus-trigger'), 'Input history')
  await waitForCondition(() => !!q('.composer-history-item'))
  assert.match(q('.composer-history-item').textContent!, /review project/)
})

test('new topic restores the last created project across reloads and clears it when an independent conversation is created', async () => {
  const localStorage = createMemoryUiStateStorage()
  const newUiState = () => new UiStateStore({ localStorage, sessionStorage: null, autoBindUnload: false })
  const { store, root } = await mountProject(false, newUiState())
  await actType(await waitForComposerEditor(root.host), 'project topic')
  await actClick(q('.btn-send'))
  await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')

  const reloaded = newUiState()
  try { assert.deepEqual(getLastCreatedDraftScope(reloaded), draft.draftScope) }
  finally { reloaded.dispose() }
  const source = { kind: 'overview' } as const
  await root.rerender(<HostStoreProviders value={store}><div /></HostStoreProviders>)
  await act(async () => {
    store.actions.openTarget(source)
    await startNewTopic(store)
  })
  const scoped = store.getPrimaryTarget()
  assert.ok(scoped.kind === 'agent' && scoped.draftId)
  assert.deepEqual(scoped, { kind: 'agent', profileId: 'assistant', draftScope: draft.draftScope, draftId: scoped.draftId })

  await act(async () => startNewTopic(store, { source, scope: null }))
  const standalone = store.getPrimaryTarget()
  assert.ok(standalone.kind === 'agent' && standalone.draftId)
  assert.deepEqual(standalone, { kind: 'agent', profileId: 'assistant', draftId: standalone.draftId })
  assert.notEqual(standalone.draftId, scoped.draftId)
  await root.rerender(<HostStoreProviders value={store}><AgentStandbyPane {...standalone} /></HostStoreProviders>)
  await actType(await waitForComposerEditor(root.host), 'independent topic')
  await actClick(q('.btn-send'))
  await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
  await act(async () => startNewTopic(store, { source }))
  const next = store.getPrimaryTarget()
  assert.ok(next.kind === 'agent' && next.draftId)
  assert.deepEqual(next, { kind: 'agent', profileId: 'assistant', draftId: next.draftId })
})

test('restoring a template inside a screen leaves the existing input focused and makes slots editable', async () => {
  const prior = document.body.appendChild(document.createElement('input'))
  prior.focus()
  const key = standbyDraftKey({ panel: 'primary', ...draft })
  updateStandbyDraft(key, { templateSession: { template: 'review {{module}}', values: {} } })
  await mountProject()
  const field = q<HTMLInputElement>('.template-slot-composer input')
  assert.ok(field && document.activeElement === prior)
  act(() => field.focus())
  assert.ok(document.activeElement === field)
})

test('embedded split sends in the same panel, retains its screen and shares a single editor with a regular page', async () => {
  const { store, root, view } = await mountProject(true)
  await actType(q<HTMLTextAreaElement>('textarea.composer-textarea'), 'from split')
  await root.rerender(view(true, true))
  assert.equal(document.querySelectorAll('textarea.composer-textarea').length, 1)
  assert.equal(q<HTMLTextAreaElement>('.agent-standby-pane textarea.composer-textarea').value, 'from split')
  await root.rerender(view())
  await waitForComposerEditor(root.host)
  await actClick(q('.btn-send'))
  await waitForCondition(() => store.getRightTarget()?.kind === 'conversation')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.ok(store.getRightStage().tabs.some(frame => frame.kind === 'screen' && frame.screenId === project.screenId))
  assert.equal(store.pendingHistoryMode, 'push')
})

for (const change of ['inactive', 'reactivated', 'unmounted', 'navigated', 'collapsed', 'other draft'] as const) {
  test(`embedded send finishes in the background after ${change}`, async () => {
    const { store, root, view, key } = await mountProject(change === 'collapsed')
    const gate = state.createGate = makeGate()
    act(() => { updateStandbyDraft(key, { text: 'background' }) })
    await actClick(q('.btn-send'))
    await waitForCondition(() => state.createCalls.length === 1)
    if (change === 'inactive' || change === 'reactivated') await root.rerender(view(false))
    if (change === 'reactivated') await root.rerender(view())
    if (change === 'unmounted') await root.rerender(<div />)
    if (change === 'navigated') act(() => store.actions.openTarget({ kind: 'overview' }))
    if (change === 'collapsed') act(() => store.actions.collapseRightStage())
    if (change === 'other draft') await root.rerender(view(true, false, resolveTopicDraft({ kind: 'agent', ...draft, cwd: '/other' })))
    const before = store.getPrimaryTarget()
    await act(async () => { gate.resolve() })
    await waitForCondition(() => hasNotice(store, 'Sent and conversation created'))
    assert.equal(state.submitCalls.length, 1)
    assert.deepEqual(store.getPrimaryTarget(), before)
    assert.ok(!store.getRightOpen())
  })
}

async function switchToCoder() {
  await actType(q<HTMLTextAreaElement>('textarea.composer-textarea'), 'follow me')
  await actClick(q('.agent-standby-profile-trigger'))
  await actClick(q('.agent-standby-profile-item[data-profile-id="coder"]'))
}

test('explicit profile selection from an embed transfers the scoped draft and keeps the project tab', async () => {
  const { store, key } = await mountProject()
  const source = store.getWorkspaceTabs().strip.activeKey
  await switchToCoder()
  const next = { kind: 'agent' as const, ...draft, profileId: 'coder', draftId: key }
  assertDraftMoved(store, source, next, 'follow me')
  assert.equal(store.pendingHistoryMode, 'push')

  assert.equal(getStandbyFocusRequest()?.profileId, 'coder')
})

test('an overlay project sends into the visible workbench after a deep link', async () => {
  const viewport = mockMatchMedia(query => /max-width/.test(query), { innerWidth: 375 })
  try {
    const { store, root, key } = await mountProject(true)
    await actType(await waitForComposerEditor(root.host), 'overlay')
    act(() => store.actions.setFocusedPanel('primary'))
    await actClick(q('.btn-send'))
    await waitForCondition(() => state.submitCalls.length === 1 && !getStandbyDraft(key).sending)
    assert.equal(store.getRightTarget()?.kind, 'conversation')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  } finally { viewport.restore() }
})

test('switching the embedded role leaves the other environment draft open in its own tab', async () => {
  const { store, key } = await mountProject()
  const other = resolveTopicDraft({ kind: 'agent', ...draft, profileId: 'coder', cwd: '/other' })
  const otherKey = other.draftId
  act(() => {
    store.actions.openTarget(other, { tabMode: 'pinned' })
    updateStandbyDraft(otherKey, { text: 'other draft' })
    store.actions.openTarget(project)
  })
  await switchToCoder()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', ...draft, profileId: 'coder', draftId: key })
  assert.equal(store.getNotices().length, 0)
  act(() => store.actions.activateWorkspaceTab(`agent:draft:${otherKey}`))
  assert.equal(getStandbyDraft(key).text, 'follow me')
  assert.deepEqual(store.getPrimaryTarget(), other)
  assert.equal(getStandbyDraft(otherKey).text, 'other draft')
})

test('resetting the embedded project environment moves the draft to the regular scoped page', async () => {
  const { store, key } = await mountProject()
  const source = store.getWorkspaceTabs().strip.activeKey
  await actType(q<HTMLTextAreaElement>('textarea.composer-textarea'), 'keep this')
  await actClick(q('.agent-standby-env-bar'))
  await actClick(q('.agent-standby-env-actions button'))
  const next = { kind: 'agent' as const, profileId: draft.profileId, draftScope: draft.draftScope, draftId: key }
  assertDraftMoved(store, source, next, 'keep this')

  assert.deepEqual(getStandbyFocusRequest()?.draftScope, draft.draftScope)
})
