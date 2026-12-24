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
import type { SplitGroup } from '../src/lib/split-group-model.js'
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
const requests: string[] = []

function Document() {
  store = useHelmxExternalStore()!
  panes = React.useContext(PaneActionsContext)!
  const { params, setParams } = useScreenParams()!
  const path = params.path!
  const [dirty, setDirty] = React.useState(false)
  const close = React.useCallback(() => { requests.push(path); return veto !== path }, [path])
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

function currentGroup(): SplitGroup {
  const target = store.getPrimaryTarget()
  assert.ok(target.kind === 'group')
  return store.getState().splitGroups[target.groupId]!
}

describe('workspace pane ownership', () => {
  beforeAll(() => mountSharedPluginNamespaces({ realHooks: true }))
  afterEach(() => { reset(); resetPluginClientCache(); window.matchMedia = originalMatchMedia; requests.length = 0; veto = '' })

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

  test('a floating editor returns to its original page after minimization without a second copy', async () => {
    await mount()
    const home = q<HTMLInputElement>('[data-document="home"]')!
    await actType(home, 'still here')
    await doAndSettle(() => panes.float(doc('home')))
    await waitForCondition(() => q('.workspace-floating-page [data-document="home"]') === home)
    assert.equal(document.querySelectorAll('[data-document="home"]').length, 1)
    await actClick(q<HTMLButtonElement>('.workspace-floating-page button[aria-label="Minimize"]')!)
    await waitForCondition(() => !!q('.helmx-modal-minimized-restore'))
    assert.ok(q('.screen-window-stage [data-document="home"]') === home)
    await actClick(q<HTMLButtonElement>('.helmx-modal-minimized-restore')!)
    await waitForCondition(() => q('.workspace-floating-page [data-document="home"]') === home)
    assert.equal(home.value, 'still here')
  })

  test('replacing with an existing object focuses it, and a delayed guard cannot close a replacement editor', async () => {
    const panes = [1, 11].map((id) => ({ id: String(id), target: conv(id) }))
    const group: SplitGroup = { title: 'Group', panes, layout: 'auto', focusedId: '1', id: 'group' }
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
