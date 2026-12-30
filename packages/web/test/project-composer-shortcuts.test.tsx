import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { afterEach, test } from 'vitest'
import { ScreenHostContext } from '@helmx/ui'
import { getStandbyDraft, standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { getStandbyFocusRequest } from '../src/conversation/standby-focus.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { actClick, actType, ensureHappyDom, flushMicrotasks, mockMatchMedia, mountDomRoot, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'
import { dispatchWindowKey, modInit } from './helpers/shortcuts-harness.js'
import { DEFAULT_STANDBY_PROFILES, hasNotice, installStandbyFetch, makeGate, resetStandbyHarness, standbyState } from './helpers/standby-app-harness.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
const { usePanelShortcut } = await import('@helmx/plugin-client')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { GroupComposerHost } = await import('../src/conversation/GroupComposerHost.js')
const { matchesWorkspaceNewTopic, startNewTopic } = await import('../src/shell/contextual-new-topic.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { useGlobalShortcuts } = await import('../src/lib/use-global-shortcuts.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const project = { kind: 'screen' as const, pluginId: 'team', screenId: 'list', params: { team: 'alpha' } }
const draftScope = { pluginId: 'team', id: 'alpha' }
const plus = { key: ';', ctrlKey: true }
const toggleProfile = { ...modInit('o'), shiftKey: true }
const sync = { key: 's', ctrlKey: true, altKey: true }
let mounted: MountedDomRoot | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  resetStandbyHarness()
})

async function mountProject({ overlay = false, split = false, claim = false, tabs = false } = {}) {
  installStandbyFetch()
  const store = makeTestStore({
    profiles: DEFAULT_STANDBY_PROFILES, conversations: standbyState.conversations,
    plugins: [makePlugin({ id: 'team', enabled: true, actions: ['sync'] })],
    uiContributions: [
      { pluginId: 'team', surface: 'screen', spec: { id: 'list', label: 'Projects', client: { module: 'index.tsx', export: 'List' } } },
      { pluginId: 'team', surface: 'sidebar.item', spec: { id: 'teams', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' } } },
      { pluginId: 'team', surface: 'commandPalette', spec: { id: 'sync', title: 'Sync', shortcut: 'Ctrl+Alt+S', actionId: 'sync', input: { id: 'alpha' } } },
    ],
    pluginDocs: { 'team/groups': { revision: 1, groups: [{ id: 'alpha', label: 'Alpha', profileId: 'assistant' }, { id: 'beta', label: 'Beta', profileId: 'coder' }], byConversation: {} } },
    primaryTarget: overlay ? { ...project, params: { team: 'beta' } } : split ? { kind: 'conversation', conversationId: 1 } : project,
    rightTarget: split ? project : null, focusedPanel: split && !overlay ? 'split' : 'primary',
  })
  const claims: string[] = []
  function ScreenActions() {
    const ref = React.useRef<HTMLInputElement>(null)
    const take = (event: Event) => { claims.push((event as CustomEvent).detail.action); return true }
    usePanelShortcut(ref, 'focus-composer', take)
    usePanelShortcut(ref, 'toggle-plus-menu', take)
    usePanelShortcut(ref, 'toggle-profile-picker', take)
    usePanelShortcut(ref, 'run-plugin-command', take)
    return <input ref={ref} />
  }
  function Project({ active }: { active: boolean }) {
    useGlobalShortcuts(store)
    return (
      <HostStoreProviders value={store}>
        {tabs && <WorkspaceTabBar />}
        {overlay && <div data-helmx-panel="primary">
          <GroupComposerHost draftScope={{ pluginId: 'team', id: 'beta' }} isSplit={false} />
        </div>}
        <ScreenHostContext.Provider value={{ hosted: true, active }}>
          <div {...(overlay && { role: 'dialog', className: 'right-stage-overlay-dialog' })} data-helmx-panel={split ? 'split' : 'primary'}>
            {claim && <ScreenActions />}
            <GroupComposerHost draftScope={draftScope} isSplit={split} />
          </div>
        </ScreenHostContext.Provider>
      </HostStoreProviders>
    )
  }
  mounted = await mountDomRoot(<Project active />)
  const root = mounted
  return { store, claims, root, deactivate: () => root.rerender(<Project active={false} />) }
}

test('an embedded Composer handles one action per keypress and the host still runs unclaimed actions', async () => {
  const { root, deactivate, store } = await mountProject()
  const gate = standbyState.actionGate = makeGate()
  const editor = await waitForComposerEditor(root.host)
  const action = { pluginId: 'team', actionId: 'sync', body: { input: { id: 'alpha' } } }
  assert.ok(dispatchWindowKey(sync, editor).defaultPrevented)
  await waitForCondition(() => standbyState.actionCalls.length > 0)
  assert.deepEqual(standbyState.actionCalls, [action])
  // A second press during the write must not bypass the editor's pending guard via host fallback.
  assert.ok(dispatchWindowKey(sync, editor).defaultPrevented)
  await act(async () => gate.resolve())
  await waitForCondition(() => hasNotice(store, 'Executed Sync'))
  assert.deepEqual(standbyState.actionCalls, [action])
  await deactivate()
  assert.ok(dispatchWindowKey(sync).defaultPrevented)
  await flushMicrotasks()
  assert.deepEqual(standbyState.actionCalls, [action, action])
})

for (const panel of ['primary', 'split', 'overlay']) {
  test(`project shortcuts focus the editor and toggle the actions and profile menus in ${panel}`, async (t) => {
    const split = panel !== 'primary'
    const overlay = panel === 'overlay'
    if (overlay) {
      const media = mockMatchMedia(query => query.startsWith('(max-width:'))
      t.onTestFinished(() => media.restore())
    }
    const { root, store, deactivate } = await mountProject({ split, overlay })
    const pane = root.host.querySelector(`[data-helmx-panel="${split ? 'split' : 'primary'}"]`)!
    const editor = await waitForComposerEditor(pane)
    if (overlay) {
      assert.equal(store.getFocusedPanel(), 'primary')
      assert.ok(!dispatchWindowKey(sync).defaultPrevented)
      assert.deepEqual(standbyState.actionCalls, [])
    }
    assert.ok(document.activeElement !== editor)
    assert.ok(dispatchWindowKey(toggleProfile).defaultPrevented)
    assert.ok(document.activeElement === editor && !document.querySelector('.agent-standby-profile-popover'))
    act(() => editor.blur())
    assert.ok(dispatchWindowKey(modInit('i')).defaultPrevented)
    assert.ok(document.activeElement === editor)
    assert.ok(dispatchWindowKey(plus, editor).defaultPrevented)
    await waitForCondition(() => !!document.querySelector('.composer-plus-menu'))
    assert.equal(pane.querySelector('.composer-plus-trigger')?.getAttribute('aria-expanded'), 'true')
    assert.ok(dispatchWindowKey(plus, document.activeElement!).defaultPrevented)
    await waitForCondition(() => !document.querySelector('.composer-plus-menu') && document.activeElement === editor)
    assert.ok(dispatchWindowKey(toggleProfile, editor).defaultPrevented)
    assert.deepEqual(split ? store.getRightTarget() : store.getPrimaryTarget(), project)
    await waitForCondition(() => !!document.querySelector('.agent-standby-profile-popover'))
    assert.equal(pane.querySelector('.agent-standby-profile-trigger')?.getAttribute('aria-expanded'), 'true')
    assert.ok(dispatchWindowKey(toggleProfile, document.activeElement!).defaultPrevented)
    await waitForCondition(() => !document.querySelector('.agent-standby-profile-popover'))
    assert.deepEqual(split ? store.getRightTarget() : store.getPrimaryTarget(), project)
    if (overlay) {
      await deactivate()
      for (const shortcut of [modInit('i'), plus, toggleProfile]) assert.ok(!dispatchWindowKey(shortcut).defaultPrevented)
      assert.deepEqual(store.getPrimaryTarget(), { ...project, params: { team: 'beta' } })
    }
  })
}

test('the embedded editor yields to actions already claimed by the screen', async () => {
  const { root, claims, store } = await mountProject({ claim: true })
  const editor = await waitForComposerEditor(root.host)
  for (const key of [modInit('i'), plus, toggleProfile, sync]) assert.ok(dispatchWindowKey(key).defaultPrevented)
  await flushMicrotasks()
  assert.deepEqual(claims, ['focus-composer', 'toggle-plus-menu', 'toggle-profile-picker', 'run-plugin-command'])
  assert.deepEqual(store.getPrimaryTarget(), project)
  assert.ok(document.activeElement !== editor && !document.querySelector('.composer-plus-menu, .agent-standby-profile-popover'))
  assert.deepEqual(standbyState.actionCalls, [])
})

test('a restored slot can take focus, while an inert or inactive editor does not consume shortcuts', async () => {
  const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope })
  updateStandbyDraft(key, { templateSession: { template: 'review {{module}}', values: {} } })
  const { root, deactivate, store } = await mountProject()
  const field = root.host.querySelector<HTMLInputElement>('.template-slot-composer input')!
  assert.ok(field && document.activeElement !== field)
  root.host.setAttribute('inert', '')
  for (const shortcut of [modInit('i'), plus]) assert.ok(!dispatchWindowKey(shortcut).defaultPrevented)
  root.host.removeAttribute('inert')
  assert.ok(dispatchWindowKey(modInit('i')).defaultPrevented && document.activeElement === field)
  act(() => field.blur())
  await act(async () => startNewTopic(store))
  assert.ok(document.activeElement === field)
  assert.deepEqual(store.getPrimaryTarget(), project)
  act(() => field.blur())
  await deactivate()
  for (const shortcut of [modInit('i'), plus]) assert.ok(!dispatchWindowKey(shortcut).defaultPrevented)
  assert.ok(dispatchWindowKey(toggleProfile).defaultPrevented)
  assert.equal(store.getPrimaryTarget().kind, 'agent')
})

for (const split of [false, true]) {
  test(`tab bar New reuses the ${split ? 'split' : 'primary'} editor with its selected environment`, async t => {
    const media = mockMatchMedia(query => query.startsWith('(min-width:'))
    t.onTestFinished(() => media.restore())
    const { store, root, deactivate } = await mountProject({ split, tabs: true })
    const editor = await waitForComposerEditor(root.host)
    const panel = split ? 'split' : 'primary'
    const key = standbyDraftKey({ panel, profileId: 'assistant', draftScope })
    const draft = { text: 'ongoing work', envCustomized: true, envNodeId: 'custom', envCwd: '/custom' }
    act(() => updateStandbyDraft(key, draft))
    const snapshot = getStandbyDraft(key)
    const local = { kind: 'agent' as const, profileId: 'assistant', draftScope }
    assert.equal(matchesWorkspaceNewTopic(store, local), !split)
    assert.equal(matchesWorkspaceNewTopic(store, { ...local, profileId: 'coder' }), false)
    assert.equal(matchesWorkspaceNewTopic(store, { ...local, draftScope: { ...draftScope, id: 'beta' } }), false)
    const add = root.host.querySelector<HTMLButtonElement>('.workspace-tab-add-btn')!
    await actClick(add)
    assert.ok(document.activeElement === editor && editor.value === draft.text)
    assert.ok(getStandbyDraft(key) === snapshot)
    assert.deepEqual(split ? store.getRightTarget() : store.getPrimaryTarget(), project)
    assert.equal(getStandbyFocusRequest(), null)
    await deactivate()
    await actClick(add)
    const target = split ? store.getRightTarget() : store.getPrimaryTarget()
    assert.ok(target?.kind === 'agent')
    assert.deepEqual(target, { ...local })
    assert.ok(getStandbyDraft(key) === snapshot)
  })
}

test('the primary sidebar can focus an existing matching project editor in the split without switching tabs', async t => {
  const media = mockMatchMedia(query => query.startsWith('(min-width:'))
  t.onTestFinished(() => media.restore())
  const { store, root } = await mountProject({ split: true })
  const editor = await waitForComposerEditor(root.host)
  const primary = store.getPrimaryTarget()
  act(() => { store.actions.setFocusedPanel('primary'); editor.blur() })
  await act(async () => startNewTopic(store, { panel: 'primary', source: project, profileId: 'assistant' }))
  assert.ok(document.activeElement === editor)
  assert.deepEqual(store.getPrimaryTarget(), primary)
  assert.deepEqual(store.getRightTarget(), project)
  assert.equal(store.getFocusedPanel(), 'split')
})

test('new topic from another group or role does not claim the project editor', async () => {
  const { store, root } = await mountProject()
  const editor = await waitForComposerEditor(root.host)
  await act(async () => startNewTopic(store, { profileId: 'coder' }))
  const coder = store.getPrimaryTarget()
  assert.ok(coder.kind === 'agent')
  assert.deepEqual(coder, { kind: 'agent', profileId: 'coder', draftScope })
  act(() => store.actions.openTarget(project))
  await act(async () => startNewTopic(store, { source: { ...project, params: { team: 'beta' } }, profileId: 'assistant' }))
  const beta = store.getPrimaryTarget()
  assert.ok(beta.kind === 'agent')
  assert.deepEqual(beta, { kind: 'agent', profileId: 'assistant', draftScope: { ...draftScope, id: 'beta' } })
  assert.ok(document.activeElement !== editor)
})

test('browsing a different project cannot expose or submit the pending input', async () => {
  const { store, root } = await mountProject()
  const input = await waitForComposerEditor(root.host)
  await actType(input, 'Alpha only')
  const beta = { pluginId: 'team', id: 'beta' }
  await root.rerender(<HostStoreProviders value={store}><GroupComposerHost draftScope={beta} isSplit={false} /></HostStoreProviders>)
  assert.ok(!root.host.querySelector('textarea, .btn-send'))
  assert.doesNotMatch(root.host.textContent ?? '', /Alpha only/)
  await actClick(root.host.querySelector('button'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder', draftScope: beta })
  assert.equal(getStandbyDraft('new').text, 'Alpha only')
  assert.deepEqual(standbyState.createCalls, [])
})

for (const split of [false, true]) {
  test(`embedded role selection stays in place and closing the host discards the input (split=${split})`, async () => {
    const { store, root } = await mountProject({ split })
    const editor = await waitForComposerEditor(root.host)
    await actType(editor, 'Alpha')
    await actClick(root.host.querySelector('.agent-standby-profile-trigger'))
    await actClick(document.querySelector('.agent-standby-profile-item[data-profile-id="coder"]'))
    assert.deepEqual(split ? store.getRightTarget() : store.getPrimaryTarget(), project)
    assert.ok(root.host.querySelector('[data-agent="coder"] textarea') === editor)
    assert.equal(editor.value, 'Alpha')
    act(() => {
      if (split) store.actions.closeRightTab(store.getRightStage().activeKey)
      else store.actions.closeWorkspaceTab(store.getWorkspaceTabs().strip.activeKey)
    })
    assert.equal(getStandbyDraft('new').text, '')
  })
}

test('project editor opens the same default profile and draft as New topic', async () => {
  const { store, root } = await mountProject()
  const beta = { ...draftScope, id: 'beta' }
  await act(async () => startNewTopic(store, { source: { ...project, params: { team: beta.id } } }))
  const target = store.getPrimaryTarget()
  assert.ok(target.kind === 'agent' && target.profileId === 'coder')
  act(() => updateStandbyDraft('new', { text: 'shared beta draft' }))
  await root.rerender(<HostStoreProviders value={store}><GroupComposerHost draftScope={beta} isSplit={false} /></HostStoreProviders>)
  const editor = await waitForComposerEditor(root.host)
  assert.equal(editor.value, 'shared beta draft')
})

test('new topic reuses an in-progress draft for the same project and role after leaving the project page', async () => {
  const { store } = await mountProject()
  const open = async () => {
    await act(async () => startNewTopic(store, { source: project, profileId: 'coder' }))
    const target = store.getPrimaryTarget()
    assert.ok(target.kind === 'agent')
    assert.deepEqual(target, { kind: 'agent', profileId: 'coder', draftScope })
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'agent:new')
    return 'new'
  }
  const first = await open()
  act(() => updateStandbyDraft(first, { text: 'first' }))
  act(() => store.actions.openTarget(project))
  assert.equal(await open(), first)
  assert.equal(getStandbyDraft(first).text, 'first')
  assert.equal(store.getNotices().length, 0)
})

test('a shared project draft focuses its visible owner and releases it when the split collapses', async t => {
  const media = mockMatchMedia(query => query.startsWith('(min-width:'))
  t.onTestFinished(() => media.restore())
  const { store, root } = await mountProject()
  const target = { kind: 'agent' as const, profileId: 'assistant', draftScope }
  act(() => store.actions.openTarget(target, { split: true }))
  await root.rerender(<HostStoreProviders value={store}>
    <GroupComposerHost draftScope={draftScope} isSplit={false} />
    <AgentStandbyPane {...target} isSplit />
  </HostStoreProviders>)
  const owner = await waitForComposerEditor(root.host, '.agent-standby-pane textarea.composer-textarea')
  assert.ok(!root.host.querySelector('.agent-standby-embedded textarea.composer-textarea'))
  act(() => owner.blur())
  await act(async () => startNewTopic(store, { panel: 'primary', source: project }))
  assert.ok(document.activeElement === owner)
  assert.equal(store.getFocusedPanel(), 'split')
  assert.deepEqual(store.getPrimaryTarget(), project)
  act(() => store.actions.collapseRightStage())
  const embedded = await waitForComposerEditor(root.host, '.agent-standby-embedded textarea.composer-textarea')
  await act(async () => startNewTopic(store))
  assert.ok(document.activeElement === embedded)
  assert.equal(store.getFocusedPanel(), 'primary')
  assert.deepEqual(store.getPrimaryTarget(), project)
})

test('a navigation during drawer dismissal cancels the original focus without opening a stale standby', async () => {
  const { store, root } = await mountProject()
  const editor = await waitForComposerEditor(root.host)
  const next = { ...project, params: { team: 'beta' } }
  await act(async () => startNewTopic(store, { onNavigate: () => store.actions.openTarget(next) }))
  assert.deepEqual(store.getPrimaryTarget(), next)
  assert.ok(document.activeElement !== editor)
  assert.equal(getStandbyFocusRequest(), null)
})
