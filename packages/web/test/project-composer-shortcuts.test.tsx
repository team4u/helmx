import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { afterEach, test } from 'vitest'
import { ScreenHostContext } from '@helmx/ui'
import { standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { ensureHappyDom, flushMicrotasks, mockMatchMedia, mountDomRoot, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'
import { dispatchWindowKey, modInit } from './helpers/shortcuts-harness.js'
import { DEFAULT_STANDBY_PROFILES, hasNotice, installStandbyFetch, makeGate, resetStandbyHarness, standbyState } from './helpers/standby-app-harness.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
const { usePanelShortcut } = await import('@helmx/plugin-client')
const { GroupComposerHost } = await import('../src/conversation/GroupComposerHost.js')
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

async function mountProject({ overlay = false, split = false, claim = false } = {}) {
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
  await deactivate()
  for (const shortcut of [modInit('i'), plus]) assert.ok(!dispatchWindowKey(shortcut).defaultPrevented)
  assert.ok(dispatchWindowKey(toggleProfile).defaultPrevented)
  assert.equal(store.getPrimaryTarget().kind, 'agent')
})
