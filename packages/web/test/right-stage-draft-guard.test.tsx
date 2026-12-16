/**
 * Right-stage drafts: document frames are isolated from each other, unsaved edits survive collapse /
 * reopen / breakpoint changes, and every close path (×, `Alt+W`, strip menus, omnibox-style batch,
 * `ctx.closeScreen`) runs the same `Screen.onBeforeTabClose` guard with a visible confirmation.
 *
 * A seeded plugin screen (`ext-drafts/docs`) stands in for a multi-document editor: it reports
 * `tabTitle` / `tabDirty`, pins itself on edit, keeps its draft in an uncontrolled input (so a
 * remount is observable as a lost value) and can veto / delay its close guard.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Screen, useScreenTabHost } from '@helmx/ui'
import { useScreenParams } from '@helmx/plugin-client'
import type { ScreenProps } from '@helmx/protocol/browser'
import { actClick, actKey, actType, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { makePlugin } from './helpers/fixtures.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import {
  conversations, doAndSettle, host, mockViewportWidth, mountReal, navHash, originalMatchMedia,
  reset, settle,
} from './helpers/right-stage-nav-harness.js'

const PLUGIN = 'ext-drafts'
const MODULE = 'docs.tsx'
const HASH = 'drafts-hash-1'
const DOCS_UI = {
  pluginId: PLUGIN, surface: 'screen',
  spec: { id: 'docs', label: 'Drafts', client: { module: MODULE, export: 'DocsScreen' }, workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path'], titleParam: 'path', itemIcon: 'file-text' } },
}

type GuardMode = 'allow' | 'veto' | 'async'
type StoreHandle = ReturnType<typeof useHelmxStore>
const control = {
  /** Captured by the seeded screen, which renders inside the real App's store providers. */
  store: null as StoreHandle | null,
  guards: [] as string[],
  modes: {} as Record<string, GuardMode>,
  pendingResolvers: [] as Array<() => void>,
  writeParams: new Map<string, () => void>(),
}
const resetControl = (): void => {
  control.store = null; control.guards = []; control.modes = {}; control.pendingResolvers = []; control.writeParams.clear()
}
const S = (): StoreHandle => { assert.ok(control.store !== null, "store not captured"); return control.store }
const docHash = (path: string): string => formatLocationHash({
  primaryTarget: { kind: 'conversation', conversationId: 1 }, activeModal: null,
  rightFrame: { kind: 'screen', pluginId: PLUGIN, screenId: 'docs', params: { path } },
})

function DocsScreen(_props: Partial<ScreenProps>): React.ReactElement {
  const scope = useScreenParams()!
  const params = scope.params
  const setParams = scope.setParams
  const { pinTab, closeTab } = useScreenTabHost()
  control.store = useHelmxStore()
  const path = params['path'] ?? ''
  const [dirty, setDirty] = React.useState(false)
  const [confirming, setConfirming] = React.useState(false)
  React.useEffect(() => {
    control.writeParams.set(path, () => setParams({ path }))
  }, [path, setParams])
  React.useEffect(() => { if (dirty) pinTab?.() }, [dirty, pinTab])
  const onBeforeTabClose = React.useCallback(async (): Promise<boolean> => {
    control.guards.push(path)
    if (!dirty) return true
    const mode = control.modes[path] ?? 'allow'
    if (mode === 'veto') { setConfirming(true); return false }
    if (mode === 'async') { await new Promise<void>((resolve) => { control.pendingResolvers.push(resolve) }) }
    return true
  }, [dirty, path])
  return (
    <Screen title="Drafts" tabTitle={path.replace(/\.md$/, '')} tabTooltip={path} tabDirty={dirty} onBeforeTabClose={onBeforeTabClose}
      actions={<button type="button" data-testid="mark-clean" onClick={() => setDirty(false)}>Mark clean</button>}>
      <div data-testid="doc-path">{path}</div>
      <input data-testid="draft-input" aria-label="Draft" onChange={() => setDirty(true)} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton variant="ghost" size="sm" icon="more-horizontal" label="Doc actions" data-testid="doc-more" /></DropdownMenuTrigger>
        <DropdownMenuContent align="end"><DropdownMenuItem icon="file-text">Doc action</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
      {confirming ? (
        <ConfirmDialog
          open onOpenChange={(open) => { if (!open) setConfirming(false) }} title="Discard draft?"
          confirmText="Discard changes" cancelText="Keep editing" danger
          onConfirm={() => { setConfirming(false); closeTab?.({ force: true }) }} onCancel={() => setConfirming(false)}
        >
          <span data-testid="confirm-path">{path}</span>
        </ConfirmDialog>
      ) : null}
    </Screen>
  )
}

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)
const qa = <T extends HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)]
const frameKey = (path: string): string => `views:${PLUGIN}/docs?path=${encodeURIComponent(path)}`
const tabLabel = (path: string): string | undefined => q(`.helmx-tab-strip-item[data-tab-key="${frameKey(path)}"] .helmx-tab-strip-label`)?.textContent ?? undefined
const activeFrame = (): HTMLElement => q('.right-stage-frame[data-right-frame-visible="true"]')!
/** Document paths whose frame instance is currently mounted (hidden frames included). */
const mountedPaths = (): string[] => qa('[data-testid="doc-path"]').map((el) => el.textContent ?? '')
const visibleDocPath = (): string => q('[data-testid="doc-path"]', activeFrame())?.textContent ?? ''
const stageRoot = (): ParentNode => q('.right-stage-shell.is-inline') ?? document
const draftInput = (path: string): HTMLInputElement => {
  const frame = qa<HTMLElement>('.right-stage-frame').find((f) => q('[data-testid="doc-path"]', f)?.textContent === path)
  assert.ok(frame !== undefined, `no frame for ${path}`)
  return q<HTMLInputElement>('[data-testid="draft-input"]', frame)!
}
const openDoc = (path: string, opts?: { tabMode?: 'preview' | 'pinned' }) => doAndSettle(() => S().openTarget(
  { kind: 'screen', pluginId: PLUGIN, screenId: 'docs', params: { path } }, { split: true, ...(opts?.tabMode ? { tabMode: opts.tabMode } : {}) },
))
const dialogButton = (text: string): HTMLButtonElement => {
  const btn = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) => (b.textContent ?? '').trim() === text)
  assert.ok(btn !== undefined, `no alertdialog button "${text}"`)
  return btn
}
const closeBtn = (path: string): HTMLButtonElement => q<HTMLButtonElement>(`.helmx-tab-strip-item[data-tab-key="${frameKey(path)}"] .helmx-tab-strip-close`)!
async function mountDrafts(hash: string): Promise<void> {
  seedPluginClientModule(PLUGIN, MODULE, { DocsScreen }, HASH)
  await mountReal(hash, {
    list: conversations, ui: [DOCS_UI],
    plugins: [makePlugin({ id: PLUGIN, name: 'Drafts', version: '0.0.0', clientHashes: { [MODULE]: HASH } })],
    onFetch: (url) => url.includes(`/api/plugins/${PLUGIN}/client.mjs`)
      ? new Response('', { status: 200, headers: { 'x-helmx-client-hash': HASH } })
      : undefined,
  }, { waitForRightStage: false })
  await waitForCondition(() => q('.helmx-shell', host!) !== null && control.store !== null && control.store.sseConnected)
}

describe('right-stage-draft-guard', () => {
  beforeAll(() => { mountSharedPluginNamespaces({ realHooks: true }) })
  afterEach(() => { reset(); resetPluginClientCache(); resetControl(); window.matchMedia = originalMatchMedia })

  test('document frames bind to their own params: sibling docs show independent titles/content, hidden writes never leak, evicted docs keep their title and dirty docs stay mounted', async () => {
    mockViewportWidth(true)
    await mountDrafts(docHash('test.md'))
    await openDoc('第二篇笔记.md')
    await waitForCondition(() => tabLabel('test.md') === 'test' && tabLabel('第二篇笔记.md') === '第二篇笔记')
    assert.equal(visibleDocPath(), '第二篇笔记.md')
    assert.ok(qa('[data-testid="doc-path"]').map((el) => el.textContent).includes('test.md'))

    // A late callback captured before Activity hid the document tries to rewrite its path: the active frame and URL must stay untouched.
    await act(async () => control.writeParams.get('test.md')!())
    await settle()
    assert.deepEqual([visibleDocPath(), S().rightTarget], ['第二篇笔记.md', { kind: 'screen', pluginId: PLUGIN, screenId: 'docs', params: { path: '第二篇笔记.md' } }])
    control.writeParams.clear()

    // Entering edit pins the single-slot preview so the next preview cannot replace the draft.
    await openDoc('preview.md', { tabMode: 'preview' })
    assert.equal(S().rightStage.previewKey, frameKey('preview.md'))
    await actType(draftInput('preview.md'), 'unsaved preview text')
    await waitForCondition(() => S().rightStage.previewKey === undefined)
    assert.equal(tabLabel('preview.md'), 'preview.md'.replace('.md', ''))

    // Dirty frames are never evicted; clean evicted frames fall back to their document title.
    await actType(draftInput('第二篇笔记.md'), 'unsaved draft')
    await waitForCondition(() => q(`.helmx-tab-strip-item[data-tab-key="${frameKey('第二篇笔记.md')}"]`)?.getAttribute('data-dirty') === 'true')
    for (const p of ['a3.md', 'a4.md', 'a5.md', 'a6.md', 'a7.md', 'a8.md', 'a9.md']) await openDoc(p)
    assert.equal(S().rightStage.tabs.length, 10)
    assert.deepEqual(mountedPaths().includes('第二篇笔记.md'), true)
    // The clean frames were evicted; the edited preview (dirty) survived too.
    assert.deepEqual([mountedPaths().includes('test.md'), mountedPaths().includes('preview.md')], [false, true])
    assert.equal(tabLabel('第二篇笔记.md'), '第二篇笔记')
    assert.equal(tabLabel('preview.md'), 'preview')
    assert.equal(tabLabel('test.md'), 'test.md')
    assert.equal(tabLabel('a3.md'), 'a3.md')
    assert.equal(qa('.right-stage-tab-bar .helmx-tab-strip-label').some((el) => el.textContent === 'Drafts'), false)

    for (const p of ['a10.md', 'a11.md', 'a12.md', 'a13.md', 'a14.md']) await openDoc(p)
    assert.equal(S().rightStage.tabs.length, 12)
    assert.equal(draftInput('preview.md').value, 'unsaved preview text')
    assert.equal(draftInput('第二篇笔记.md').value, 'unsaved draft')

    // Re-activating an evicted document remounts it and the live title takes over again.
    await actClick(q<HTMLButtonElement>(`.helmx-tab-strip-item[data-tab-key="${frameKey('a7.md')}"] [role="tab"]`)!)
    await waitForCondition(() => tabLabel('a7.md') === 'a7' && visibleDocPath() === 'a7.md')
    assert.equal(qa('[data-testid="doc-path"]').filter((el) => el.textContent === 'a7.md').length, 1)
  })

  test('primary navigation reveals an existing split draft and preserves the editor across unrelated primary tabs', async () => {
    mockViewportWidth(true)
    await mountDrafts(docHash('a.md'))
    const input = draftInput('a.md')
    await actType(input, 'local only')
    await doAndSettle(() => S().collapseRightStage())
    await doAndSettle(() => S().openTarget(`screen:${PLUGIN}/docs?path=a.md`))
    assert.equal(S().primaryTarget.kind, 'conversation')
    assert.ok(S().rightOpen && input === draftInput('a.md'))
    await navHash(`#/views/${PLUGIN}/docs?sp.path=a.md`)
    assert.equal(S().primaryTarget.kind, 'conversation')
    assert.ok(window.location.hash.startsWith('#/c/1?right='))
    await navHash('#/c/11')
    assert.ok(!S().rightOpen && input.isConnected)
    await doAndSettle(() => S().closeWorkspaceTab('c/1'))
    assert.ok(S().rightOpen && input === draftInput('a.md') && input.value === 'local only')
  })

  test('a late guard may not close a newly opened instance with the same key', async () => {
    mockViewportWidth(true)
    await mountDrafts(docHash('delayed.md'))
    await actType(draftInput('delayed.md'), 'first')
    control.modes['delayed.md'] = 'async'
    await actClick(closeBtn('delayed.md'))
    await waitForCondition(() => control.pendingResolvers.length === 1)
    await doAndSettle(() => S().closeRightTab(frameKey('delayed.md'), { force: true }))
    await openDoc('delayed.md')
    await actType(draftInput('delayed.md'), 'second')
    await act(async () => { control.pendingResolvers[0]!() })
    assert.equal(draftInput('delayed.md').value, 'second')
  })

  test('every close path shares one guard: Alt+W / × / batch stop at the first veto, reveal the asking frame, never stack dialogs, and only close what was requested', async () => {
    mockViewportWidth(true)
    await mountDrafts(docHash('a.md'))
    await openDoc('b.md'); await openDoc('c.md')
    await actClick(q<HTMLButtonElement>(`.helmx-tab-strip-item[data-tab-key="${frameKey('a.md')}"] [role="tab"]`)!)
    await actType(draftInput('a.md'), 'conflicting draft')
    await actType(draftInput('b.md'), 'b draft')
    await actType(draftInput('c.md'), 'c draft')
    control.modes['a.md'] = 'veto'
    await actClick(q<HTMLButtonElement>(`.helmx-tab-strip-item[data-tab-key="${frameKey('a.md')}"] [role="tab"]`)!)
    await waitForCondition(() => S().focusedPanel === 'split')

    // Alt+W used to close without asking: now it runs the same guard as × and keeps the tab.
    await actKey(window, 'w', { altKey: true, code: 'KeyW' })
    await waitForCondition(() => q('[role="alertdialog"]') !== null)
    assert.deepEqual([S().rightStage.tabs.length, control.guards], [3, ['a.md']])
    assert.equal(q('[data-testid="confirm-path"]')?.textContent, 'a.md')
    await actClick(dialogButton('Keep editing'))
    await waitForCondition(() => q('[role="alertdialog"]') === null)
    assert.equal(draftInput('a.md').value, 'conflicting draft')

    await actClick(closeBtn('a.md'))
    await waitForCondition(() => q('[role="alertdialog"]') !== null)
    assert.deepEqual(control.guards, ['a.md', 'a.md'])

    // "Close all" from the strip menu with a clean tab active: the background veto wins attention,
    // later guards are not consulted, and exactly one confirmation is on screen.
    await actClick(dialogButton('Keep editing'))
    await waitForCondition(() => q('[role="alertdialog"]') === null)
    await actClick(q<HTMLButtonElement>(`.helmx-tab-strip-item[data-tab-key="${frameKey('b.md')}"] [role="tab"]`)!)
    await act(async () => { q<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-menu-btn')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
    await waitForCondition(() => qa('[role="menuitem"]', document.body).length > 0)
    await actClick(qa<HTMLElement>('[role="menuitem"]', document.body).find((el) => el.textContent?.trim() === 'Close all')!)
    await waitForCondition(() => q('[role="alertdialog"]') !== null && S().rightStage.activeKey === frameKey('a.md'))
    assert.equal(qa('[role="alertdialog"]').length, 1)
    assert.deepEqual(control.guards, ['a.md', 'a.md', 'a.md'])
    assert.deepEqual(S().rightStage.tabs.map((f) => (f as { params?: { path?: string } }).params?.path), ['a.md', 'b.md', 'c.md'])

    // Discard confirms through the screen's own forced close: only the vetoed tab goes away.
    await actClick(dialogButton('Discard changes'))
    await waitForCondition(() => S().rightStage.tabs.length === 2)
    assert.deepEqual(S().rightStage.tabs.map((f) => (f as { params?: { path?: string } }).params?.path), ['b.md', 'c.md'])

    // Async guards: a tab opened while the guard is pending is never swept into the close.
    control.modes['b.md'] = 'async'
    await actClick(closeBtn('b.md'))
    await waitForCondition(() => control.pendingResolvers.length === 1)
    assert.equal(S().rightStage.tabs.length, 2)
    await openDoc('d.md')
    assert.equal(S().rightStage.tabs.length, 3)
    await act(async () => { control.pendingResolvers.splice(0).forEach((resolve) => resolve()) })
    await waitForCondition(() => S().rightStage.tabs.length === 2)
    assert.deepEqual(S().rightStage.tabs.map((f) => (f as { params?: { path?: string } }).params?.path).toSorted(), ['c.md', 'd.md'])

    // Repeated × on a pending guard does not start a second confirmation.
    control.modes['c.md'] = 'async'
    await actClick(closeBtn('c.md')); await actClick(closeBtn('c.md'))
    await waitForCondition(() => control.pendingResolvers.length >= 1)
    assert.equal(control.guards.filter((p) => p === 'c.md').length, 1)
    await act(async () => { control.pendingResolvers.splice(0).forEach((resolve) => resolve()) })
    await waitForCondition(() => S().rightStage.tabs.length === 1)
  })

  test('background and collapsed vetoes surface a visible confirmation; ctx.closeScreen is guarded unless forced; promoting a dirty frame is blocked', async () => {
    mockViewportWidth(true)
    await mountDrafts(docHash('e.md'))
    await openDoc('f.md')
    await actType(draftInput('e.md'), 'e draft')
    control.modes['e.md'] = 'veto'

    // Collapsed stage + "close all" (omnibox command): the stage expands on the asking frame.
    await doAndSettle(() => S().collapseRightStage())
    assert.equal(S().rightOpen, false)
    await act(async () => S().closeRightStage())
    await waitForCondition(() => q('[role="alertdialog"]') !== null)
    // The confirmation is visible and the asking frame was brought to the front of the reopened stage.
    assert.deepEqual([S().rightOpen, S().rightStage.activeKey, q('[data-testid="confirm-path"]')?.textContent, q('.right-stage-frame[data-right-frame-visible="true"] [data-testid="doc-path"]')?.textContent], [true, frameKey('e.md'), 'e.md', 'e.md'])
    await actClick(dialogButton('Keep editing'))

    // Plugin-initiated close without force runs the guard; force closes immediately.
    const before = control.guards.length
    await act(async () => S().closeTarget(`screen:${PLUGIN}/docs?path=e.md`))
    await waitForCondition(() => control.guards.length === before + 1 && q('[role="alertdialog"]') !== null)
    assert.equal(S().rightStage.tabs.length, 2)
    await act(async () => S().closeTarget(`screen:${PLUGIN}/docs?path=e.md`, { force: true }))
    await waitForCondition(() => S().rightStage.tabs.length === 1)
    assert.equal(q('[role="alertdialog"]'), null)

    // Promoting moves the frame away: dirty frames are refused with the same notice as swapping.
    await actType(draftInput('f.md'), 'f draft')
    await waitForCondition(() => q(`.helmx-tab-strip-item[data-tab-key="${frameKey('f.md')}"]`)?.getAttribute('data-dirty') === 'true')
    await act(async () => S().promoteRightTargetToPrimary(frameKey('f.md')))
    await waitForCondition(() => S().notices.some((n) => n.title.length > 0))
    assert.deepEqual([S().primaryTarget.kind, S().rightStage.tabs.length], ['conversation', 1])
    await actClick(q<HTMLButtonElement>('[data-testid="mark-clean"]')!)
    await waitForCondition(() => q(`.helmx-tab-strip-item[data-tab-key="${frameKey('f.md')}"]`)?.getAttribute('data-dirty') === null)
    await act(async () => S().promoteRightTargetToPrimary(frameKey('f.md')))
    await waitForCondition(() => S().primaryTarget.kind === 'screen')
    assert.equal(S().rightStage.tabs.length, 0)
  })

  test('phone overlay: collapse is not close — the draft DOM survives back → reopen and inline/overlay breakpoint switches, and hiding leaves no focus trap, menu or dialog behind', async () => {
    mockViewportWidth(false)
    await mountDrafts(docHash('m.md'))
    await waitForCondition(() => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'm.md')
    const input = draftInput('m.md')
    await actType(input, 'keep this draft')

    await actClick(q<HTMLButtonElement>('.right-stage-back-btn')!)
    await waitForCondition(() => q('.right-stage-overlay-dialog') === null)
    assert.deepEqual([S().rightOpen, input.isConnected, input.value], [false, true, 'keep this draft'])
    const parked = q('.right-stage-shell.is-inline[hidden]')!
    assert.ok(parked.contains(input) && parked.getAttribute('aria-hidden') === 'true')
    assert.equal(parked.contains(document.activeElement), false)
    assert.equal(qa('[role="dialog"], [role="alertdialog"]').length, 0)

    await doAndSettle(() => S().expandRightStage())
    await waitForCondition(() => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'm.md')
    assert.ok(draftInput('m.md') === input && input.value === 'keep this draft')

    // Crossing the breakpoint inline → overlay keeps the very same mounted editor.
    await act(async () => { mockViewportWidth(true) })
    await waitForCondition(() => q('.helmx-panes.has-right .helmx-right-pane:not([hidden]) [data-testid="doc-path"]')?.textContent === 'm.md')
    assert.ok(draftInput('m.md') === input && input.value === 'keep this draft' && q('.right-stage-overlay-dialog') === null)
    await act(async () => { mockViewportWidth(false) })
    await waitForCondition(() => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'm.md')
    assert.ok(draftInput('m.md') === input && input.value === 'keep this draft' && qa('[data-testid="doc-path"]').length === 1)

    // An open menu inside the stage is dismissed when the stage collapses.
    await act(async () => { q<HTMLButtonElement>('.right-stage-overlay-dialog [data-testid="doc-more"]')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
    await waitForCondition(() => qa('[role="menuitem"]', document.body).length > 0)
    await actClick(q<HTMLButtonElement>('.right-stage-back-btn')!)
    await waitForCondition(() => q('.right-stage-overlay-dialog') === null)
    assert.equal(qa('[role="menuitem"]').length, 0)

    // A conflict confirmation left open is cancelled safely (never auto-discarding) when the
    // browser history collapses the stage; the draft is still there when the stage reopens.
    await doAndSettle(() => S().expandRightStage())
    await waitForCondition(() => q('.right-stage-overlay-dialog') !== null)
    // The compact `[N]` switcher closes through the same guard (Alt+W is desktop-only).
    control.modes['m.md'] = 'veto'
    await actClick(q<HTMLButtonElement>('.right-stage-tab-count-btn')!)
    await waitForCondition(() => q('.helmx-tab-switcher .helmx-tab-switcher-close') !== null)
    await actClick(q<HTMLButtonElement>('.helmx-tab-switcher .helmx-tab-switcher-close')!)
    await waitForCondition(() => q('[role="alertdialog"]') !== null && q('.helmx-tab-switcher') === null)
    assert.deepEqual(control.guards, ['m.md'])
    await navHash('#/c/1')
    await waitForCondition(() => q('.right-stage-overlay-dialog') === null)
    await waitForCondition(() => q('[role="alertdialog"]') === null)
    assert.deepEqual([S().rightStage.tabs.length, input.value], [1, 'keep this draft'])
    await doAndSettle(() => S().expandRightStage())
    await waitForCondition(() => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'm.md')
    assert.ok(draftInput('m.md') === input && input.value === 'keep this draft' && q('[role="alertdialog"]') === null)
    await flushMacrotask(0)
  })
})
