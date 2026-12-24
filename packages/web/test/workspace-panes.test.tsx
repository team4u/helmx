import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, beforeAll, describe, test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { Screen } from '@helmx/ui'
import { useScreenParams } from '@helmx/plugin-client'
import { useHelmxExternalStore } from '../src/lib/store-context.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { PaneActionsContext, type PaneActions } from '../src/shell/pane-actions.js'
import { changeMembers, PaneEditors } from '../src/shell/pane-operations.js'
import type { WorkspaceGroup } from '../src/lib/split-group-model.js'
import { actClick, actKey, actType, waitForCondition } from './helpers/dom-harness.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { makePlugin } from './helpers/fixtures.js'
import { conversations, doAndSettle, mockViewportWidth, mountReal, originalMatchMedia, reset, settle } from './helpers/right-stage-nav-harness.js'

const pluginId = 'ext-pane-docs'
const screenId = 'reader'
const client = { module: 'docs.tsx', export: 'Document' }
const doc = (path: string) => ({ kind: 'screen' as const, pluginId, screenId, params: { path } })
const conv = (conversationId: number) => ({ kind: 'conversation' as const, conversationId })
const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)
const visibleEditors = () => Array.from(document.querySelectorAll<HTMLTextAreaElement>('.workspace-pane-slot textarea[data-composer-draft-managed]'))
let store: NonNullable<ReturnType<typeof useHelmxExternalStore>>
let panes: PaneActions
let veto = ''
let deferredClose: (() => Promise<boolean>) | undefined
const requests: string[] = []

function Document() {
  store = useHelmxExternalStore()!
  panes = React.useContext(PaneActionsContext)!
  const { params, setParams } = useScreenParams()!
  const path = params.path!
  const [dirty, setDirty] = React.useState(false)
  const close = React.useCallback(() => { requests.push(path); return path === 'wait' && deferredClose ? deferredClose() : veto !== path }, [path])
  return <Screen title={path} tabDirty={dirty} onBeforeTabClose={close}>
    <input aria-label={path} data-document={path} onChange={() => setDirty(true)} />
    <button type="button" data-change={path} onClick={() => setParams({ mode: 'detail' })}>{params.mode ?? 'list'}</button>
  </Screen>
}

async function mount() {
  mockViewportWidth(true)
  seedPluginClientModule(pluginId, client.module, { Document }, 'test-pane')
  await mountReal(`#/views/${pluginId}/${screenId}?sp.path=home`, {
    list: conversations, ui: [{ pluginId, surface: 'screen', spec: { id: screenId, label: 'Reader', client, workspaceTabs: { keyParams: ['path'], titleParam: 'path' } } }],
    plugins: [makePlugin({ id: pluginId, name: 'Reader', version: '1.0.0', clientHashes: { [client.module]: 'test-pane' } })],
    onFetch: (url) => url.includes(`/api/plugins/${pluginId}/client.mjs`) ? new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'test-pane' } }) : undefined,
  }, { waitForRightStage: false })
  await waitForCondition(() => !!q('[data-document="home"]'))
}

function currentGroup(): WorkspaceGroup {
  const target = store.getPrimaryTarget()
  assert.ok(target.kind === 'group')
  return store.getState().splitGroups[target.groupId]!
}

describe('workspace pane ownership', () => {
  beforeAll(() => mountSharedPluginNamespaces({ realHooks: true }))
  afterEach(() => { reset(); resetPluginClientCache(); window.matchMedia = originalMatchMedia; requests.length = 0; veto = ''; deferredClose = undefined })

  test('one editor instance follows its placement, keeps draft and writes only its document params', async () => {
    await mount()
    const home = q<HTMLInputElement>('[data-document="home"]')!
    await actType(home, 'unsaved draft')
    await doAndSettle(() => panes.create([doc('home'), doc('other'), conv(1)]))
    await waitForCondition(() => !!q('.workspace-pane-slot [data-document="other"]'))
    assert.ok(q('.workspace-pane-slot [data-document="home"]') === home)
    await actClick(q<HTMLButtonElement>('[data-change="other"]')!)
    await waitForCondition(() => q('[data-change="other"]')?.textContent === 'detail')
    assert.equal(q('[data-change="home"]')?.textContent, 'list')
    const group = currentGroup()
    await doAndSettle(() => store.actions.openTarget(doc('home')))
    await waitForCondition(() => q('.screen-window-stage [data-document="home"]') === home)
    assert.equal(home.value, 'unsaved draft')
    await doAndSettle(() => store.actions.activateWorkspaceTab(`group:${group.id}`))
    assert.ok(q('.workspace-pane-slot [data-document="home"]') === home)
    assert.equal(home.value, 'unsaved draft')
  })

  test('moving live tabs into a group and ungrouping keeps the dirty editor and route intact', async () => {
    await mount()
    const home = q<HTMLInputElement>('[data-document="home"]')!
    await actType(home, 'draft before grouping')
    const homeKey = store.getWorkspaceTabs().strip.activeKey
    await doAndSettle(() => store.actions.openTarget(doc('extra'), { tabMode: 'pinned' }))
    const otherKey = store.getWorkspaceTabs().strip.activeKey
    await doAndSettle(() => store.actions.activateWorkspaceTab(homeKey))
    await doAndSettle(() => panes.move([homeKey, otherKey], 'single'))
    const group = currentGroup()
    assert.ok(q('.workspace-pane-slot [data-document="home"]') === home)
    assert.equal(group.mode, 'single')
    const groupTab = q(`[data-tab-key="group:${group.id}"]`)
    assert.ok(groupTab?.textContent?.includes('2'))
    await doAndSettle(() => store.actions.updateSplitGroup({ ...group, mode: 'tiled' }))
    await waitForCondition(() => !!q('.workspace-pane-slot [data-document="extra"]'))
    await doAndSettle(() => store.actions.dissolveGroup(group.id))
    await waitForCondition(() => q('.screen-window-stage [data-document="home"]') === home)
    assert.equal(home.value, 'draft before grouping')
    assert.deepEqual(requests, [])
    assert.equal(store.getWorkspaceTabs().strip.activeKey, homeKey)
  })

  test('moving a pane transfers a live draft to a pinned tab, reuses an existing tab and retires the empty group', async () => {
    await mount()
    await doAndSettle(() => panes.create([doc('home'), doc('other')]))
    const group = currentGroup()
    const key = `group:${group.id}`
    const editor = q<HTMLInputElement>('.workspace-pane-slot [data-document="other"]')!
    await actType(editor, 'draft in group')
    veto = 'other'
    await doAndSettle(() => store.actions.moveSplitPaneToTab(group.panes[1]!.id))
    await waitForCondition(() => q('.screen-window-stage [data-document="other"]') === editor)
    assert.equal(editor.value, 'draft in group')
    assert.deepEqual(requests, [])
    const after = store.getWorkspaceTabs()
    const { tabs, activeKey } = after.strip
    assert.equal(tabs.find((tab) => tab.key === activeKey)?.preview, false)
    assert.equal(tabs.filter((tab) => tab.label === 'home').length, 1)
    assert.ok(!after.strip.tabs.some((t) => t.key === key))
    assert.ok(!after.recentlyClosed.some((t) => t.key === key))
    assert.equal(store.getState().splitGroups[group.id], undefined)
    assert.deepEqual(requests, [])
  })

  test('all visible conversations update, only the active pane is read and Alt+W removes that pane', async () => {
    await mount()
    await doAndSettle(() => panes.create([conv(1), conv(11), conv(111), conv(999)]))
    await waitForCondition(() => visibleEditors().length === 4)
    assert.deepEqual([...store.getState().visiblePaneConversationIds].sort((a, b) => a - b), [1, 11, 111, 999])
    const second = visibleEditors()[1]!
    await doAndSettle(() => second.focus())
    await actType(second, 'draft in pane two')
    assert.deepEqual(store.getState().readingPaneTarget, conv(11))
    assert.equal(visibleEditors()[0]!.value, '')
    const group = currentGroup()
    await doAndSettle(() => store.actions.updateSplitGroup({ ...group, maximizedId: group.focusedId }))
    await waitForCondition(() => visibleEditors().length === 1)
    assert.ok(visibleEditors()[0] === second)
    await actKey(window, 'Escape')
    await waitForCondition(() => visibleEditors().length === 4)
    assert.equal(second.value, 'draft in pane two')
    await doAndSettle(() => visibleEditors()[2]!.focus())
    await actKey(window, 'w', { altKey: true }); await settle()
    assert.deepEqual(currentGroup().panes.map((p) => p.target), [conv(1), conv(11), conv(999)])
    assert.equal(second.value, 'draft in pane two')
  })

  test('single mode only reports the selected conversation as visible and preserves its draft', async () => {
    await mount()
    await doAndSettle(() => panes.create([conv(1), conv(11)]))
    const group = currentGroup()
    const single = { ...group, mode: 'single' as const, focusedId: group.panes[0]!.id }
    await doAndSettle(() => store.actions.updateSplitGroup(single))
    await waitForCondition(() => visibleEditors().length === 1)
    const editor = visibleEditors()[0]!
    await actType(editor, 'retained draft')
    assert.deepEqual(store.getState().visiblePaneConversationIds, [1])
    await doAndSettle(() => store.actions.updateSplitGroup({ ...single, focusedId: group.panes[1]!.id }))
    await waitForCondition(() => store.getState().visiblePaneConversationIds[0] === 11)
    assert.deepEqual(store.getState().visiblePaneConversationIds, [11])
    assert.equal(store.getState().readingPaneTarget, null)
    await doAndSettle(() => store.actions.updateSplitGroup(single))
    await waitForCondition(() => visibleEditors()[0] === editor)
    assert.equal(editor.value, 'retained draft')
  })

  test('closing a group checks its editors in order and reveals the vetoing pane', async () => {
    await mount()
    await doAndSettle(() => panes.create([doc('a'), doc('b'), doc('c')]))
    await waitForCondition(() => !!q('.workspace-pane-slot [data-document="c"]'))
    await actType(q<HTMLInputElement>('[data-document="b"]')!, 'pending')
    veto = 'b'
    const group = currentGroup()
    await doAndSettle(() => store.actions.closeWorkspaceTab(`group:${group.id}`))
    await waitForCondition(() => currentGroup().maximizedId === group.panes[1]!.id)
    assert.deepEqual(requests, ['a', 'b'])
    assert.equal(q<HTMLInputElement>('.workspace-pane-slot [data-document="b"]')?.value, 'pending')
  })

  test('a hidden member can veto group close without switching single mode to a maximized tile', async () => {
    await mount()
    await doAndSettle(() => panes.create([doc('a'), doc('b')]))
    await waitForCondition(() => !!q('.workspace-pane-slot [data-document="b"]'))
    const editor = q<HTMLInputElement>('[data-document="b"]')!
    await actType(editor, 'pending')
    const group = currentGroup()
    const single = { ...group, mode: 'single' as const, focusedId: group.panes[0]!.id }
    await doAndSettle(() => store.actions.updateSplitGroup(single))
    await waitForCondition(() => !q('.workspace-pane-slot [data-document="b"]'))
    veto = 'b'
    await doAndSettle(() => store.actions.closeWorkspaceTab(`group:${group.id}`))
    await waitForCondition(() => currentGroup().focusedId === group.panes[1]!.id)
    assert.equal(currentGroup().maximizedId, undefined)
    assert.deepEqual(requests, ['a', 'b'])
    assert.ok(q('.workspace-pane-slot [data-document="b"]') === editor)
    assert.equal(editor.value, 'pending')
  })

  test('the same conversation minimizes and reopens on repeat without losing its draft', async () => {
    await mount()
    await doAndSettle(() => panes.float(conv(1)))
    const composer = '.workspace-floating-page textarea[data-composer-draft-managed]'
    await waitForCondition(() => !!q(composer))
    const input = q<HTMLTextAreaElement>(composer)!
    await actType(input, 'draft across minimization')
    await actClick(q<HTMLButtonElement>('.workspace-floating-page button[aria-label="Minimize"]')!)
    await waitForCondition(() => !!q('.helmx-modal-minimized-restore'))
    assert.equal(store.getState().readingPaneTarget, null)
    assert.ok(!store.getState().visiblePaneConversationIds.includes(1))
    await doAndSettle(() => panes.float(conv(1)))
    await waitForCondition(() => q(composer) === input)
    assert.equal(store.getState().floatingPages.length, 1)
    assert.equal(input.value, 'draft across minimization')
  })

  test('floating a background tab preserves selection and restores its position', async () => {
    await mount()
    await doAndSettle(() => store.actions.openTarget(conv(1), { tabMode: 'pinned' }))
    const before = store.getState().workspaceTabs.strip
    await doAndSettle(() => panes.float(doc('home')))
    assert.equal(store.getState().workspaceTabs.strip.activeKey, before.activeKey)
    assert.equal(store.getState().workspaceTabs.strip.tabs.length, before.tabs.length - 1)
    await doAndSettle(() => store.actions.restoreFloatingPage(store.getState().floatingPages[0]!.id))
    assert.deepEqual(store.getState().workspaceTabs.strip.tabs.map(tab => tab.key), before.tabs.map(tab => tab.key))
  })

  test('floating a group member moves it out of the layout and restores it to that group', async () => {
    await mount()
    await doAndSettle(() => panes.create([doc('one'), doc('two'), doc('three')]))
    const group = currentGroup()
    await doAndSettle(() => panes.float(doc('two'), group.id))
    await waitForCondition(() => !!q('.workspace-floating-page [data-document="two"]'))
    assert.equal(currentGroup().panes.length, 2)
    assert.equal(q('.workspace-page-notice'), null)
    await doAndSettle(() => store.actions.restoreFloatingPage(store.getState().floatingPages[0]!.id))
    assert.equal(currentGroup().panes.length, 3)
    assert.equal(currentGroup().id, group.id)
    assert.equal(store.getState().floatingPages.length, 0)
  })

  test('a floating editor returns to its original page after minimization without a second copy', async () => {
    await mount()
    const home = q<HTMLInputElement>('[data-document="home"]')!
    await actType(home, 'still here')
    const original = store.getState().workspaceTabs
    await doAndSettle(() => panes.float(doc('home')))
    const moved = store.getState().workspaceTabs
    assert.ok(!moved.strip.tabs.some(tab => tab.key === original.strip.activeKey))
    assert.deepEqual(moved.recentlyClosed, original.recentlyClosed)
    assert.equal(q('.workspace-page-notice'), null)
    await waitForCondition(() => q('.workspace-floating-page [data-document="home"]') === home)
    assert.equal(document.querySelectorAll('[data-document="home"]').length, 1)
    await actClick(q<HTMLButtonElement>('.workspace-floating-page button[aria-label="Minimize"]')!)
    await waitForCondition(() => !!q('.helmx-modal-minimized-restore'))
    assert.ok(q('.screen-window-stage [data-document="home"]') === home)
    await actClick(q<HTMLButtonElement>('.helmx-modal-minimized-restore')!)
    await waitForCondition(() => q('.workspace-floating-page [data-document="home"]') === home)
    await actClick(q<HTMLButtonElement>('.workspace-floating-page button[aria-label="Return to tab bar"]')!)
    await waitForCondition(() => !q('.workspace-floating-page'))
    assert.equal(store.getState().workspaceTabs.strip.activeKey, original.strip.activeKey)
    assert.ok(q('[data-document="home"]') === home)
    assert.equal(home.value, 'still here')
  })

  test('floating the last split tab collapses the empty right stage', async () => {
    await mount()
    await doAndSettle(() => store.actions.openTarget(doc('right'), { split: true }))
    await waitForCondition(() => !!q('.right-stage-body [data-document="right"]'))
    await doAndSettle(() => panes.float(doc('right')))
    assert.equal(store.getRightStage().tabs.length, 0)
    assert.equal(store.getRightOpen(), false)
    assert.ok(q('.workspace-floating-page [data-document="right"]'))
  })

  test('a dirty right-side editor stays unique when its document is added to a group', async () => {
    await mount()
    await doAndSettle(() => store.actions.openTarget(doc('right'), { split: true }))
    await waitForCondition(() => !!q('.right-stage-body [data-document="right"]'))
    const input = q<HTMLInputElement>('[data-document="right"]')!
    await actType(input, 'right draft')
    await doAndSettle(() => panes.create([conv(1), doc('right')]))
    await waitForCondition(() => !!q('.split-group-pane .workspace-page-notice button'))
    assert.equal(document.querySelectorAll('[data-document="right"]').length, 1)
    await actClick(q<HTMLButtonElement>('.split-group-pane .workspace-page-notice button')!)
    await waitForCondition(() => store.getRightOpen())
    assert.ok(q('.right-stage-body [data-document="right"]') === input)
    assert.equal(input.value, 'right draft')
  })

  test('a group waiting for confirmation rechecks an earlier pane that became dirty', async () => {
    await mount()
    await doAndSettle(() => panes.create([doc('first'), doc('wait')]))
    await waitForCondition(() => !!q('.workspace-pane-slot [data-document="wait"]'))
    const group = currentGroup()
    const answer = deferred<boolean>()
    deferredClose = () => answer.promise
    await doAndSettle(() => store.actions.closeWorkspaceTab(`group:${group.id}`))
    await waitForCondition(() => requests.includes('wait'))
    const input = q<HTMLInputElement>('[data-document="first"]')!
    await actType(input, 'late edit')
    await doAndSettle(() => answer.resolve(true))
    assert.equal(currentGroup().id, group.id)
    assert.ok(input.isConnected && input.value === 'late edit')
  })

  test('a shared window cannot release the last draft while another group guard is pending', async () => {
    await mount()
    await doAndSettle(() => panes.create([doc('shared'), doc('wait')]))
    await waitForCondition(() => !!q('.workspace-pane-slot [data-document="wait"]'))
    const group = currentGroup()
    await doAndSettle(() => panes.float(doc('shared')))
    await waitForCondition(() => !!q('.workspace-floating-page [data-document="shared"]'))
    const answer = deferred<boolean>()
    deferredClose = () => answer.promise
    veto = 'shared'
    await doAndSettle(() => store.actions.closeWorkspaceTab(`group:${group.id}`))
    await waitForCondition(() => requests.includes('wait'))
    const title = q<HTMLElement>('.workspace-floating-page .helmx-modal-header-main')!
    await doAndSettle(() => { title.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
    await actKey(title, 'w', { altKey: true })
    await doAndSettle(() => answer.resolve(true))
    await waitForCondition(() => store.getPrimaryTarget().kind !== 'group')
    assert.ok(q('.workspace-floating-page [data-document="shared"]'))
    await doAndSettle(() => { title.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
    await actKey(title, 'w', { altKey: true }); await settle()
    assert.ok(requests.includes('shared'))
    assert.ok(q('.workspace-floating-page [data-document="shared"]'))
  })

  test('existing pane and floating window take new parameters and follow document renames', async () => {
    await mount()
    await doAndSettle(() => panes.create([doc('before'), conv(1)]))
    await waitForCondition(() => !!q('.workspace-pane-slot [data-document="before"]'))
    const group = currentGroup()
    const input = q<HTMLInputElement>('[data-document="before"]')!
    const detail = { ...doc('before'), params: { path: 'before', mode: 'detail' } }
    await doAndSettle(() => store.actions.openTarget(detail, { split: true }))
    assert.equal(q('[data-change="before"]')?.textContent, 'detail')
    assert.equal(currentGroup().panes.length, 2)
    await doAndSettle(() => panes.float(doc('before')))
    await waitForCondition(() => q('.workspace-floating-page [data-document="before"]') === input)
    await doAndSettle(() => panes.float(detail))
    assert.equal(q('.workspace-floating-page [data-change="before"]')?.textContent, 'detail')
    await actType(input, 'draft')
    await doAndSettle(() => store.actions.openTarget(doc('after'), { replaceTarget: doc('before'), history: 'replace', tabMode: 'pinned' }))
    await waitForCondition(() => !!q('.workspace-floating-page [data-document="after"]'))
    assert.ok(q('[data-document="after"]') === input)
    assert.equal(input.value, 'draft')
    assert.equal(currentGroup().id, group.id)
    assert.equal(store.getState().floatingPages.length, 1)
    assert.deepEqual(store.getState().floatingPages[0]?.target, doc('after'))
    const frame = store.getState().splitGroups[group.id]?.panes[0]?.target
    assert.ok(frame?.kind === 'screen' && frame.params?.path === 'after')
    assert.ok(!q('[data-document="before"]'))
  })

  test('replacing with an existing object focuses it, and a delayed guard cannot close a replacement editor', async () => {
    const panes = [1, 11].map((id) => ({ id: String(id), target: conv(id) }))
    const group: WorkspaceGroup = { title: 'Group', panes, mode: 'tiled', layout: 'auto', focusedId: '1', id: 'group' }
    const next = changeMembers(group, [conv(11)], '1', [])
    assert.deepEqual(next.panes, panes)
    assert.equal(next.focusedId, '11')
    const editors = new PaneEditors()
    const approval = deferred<boolean>()
    editors.setGuard('doc', () => approval.promise)
    const pending = editors.confirm('doc')
    assert.equal(await editors.confirm('doc'), false)
    editors.setGuard('doc', () => true)
    approval.resolve(true)
    assert.equal(await pending, false)
  })
})
