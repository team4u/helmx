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
import { setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { createViewport } from './helpers/shell-viewport.js'
import { clickAndWait } from './helpers/shell-interactions.js'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Screen, useScreenTabHost } from '@helmx/ui'
import { useScreenParams } from '@helmx/plugin-client'
import type { ScreenProps } from '@helmx/protocol/browser'
import { actClick, actEvent, actKey, actType, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, clickMenuItem, getByRole, openMenuAndClick } from './helpers/dom-interactions.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { resetPluginClientCache } from '../src/lib/plugin-client.js'
import { useHelmxExternalStore, useHelmxStore } from '../src/lib/store-context.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import {
  doAndSettle, host, mockViewportWidth, mountDocumentApp, navHash, originalMatchMedia,
  reset, sendSseEvent, settle,
} from './helpers/right-stage-nav-harness.js'

const PLUGIN = 'ext-drafts'
type GuardMode = 'allow' | 'veto' | 'async'
type StoreHandle = ReturnType<typeof useHelmxStore>
const control = {
  /** Captured by the seeded screen, which renders inside the real App's store providers. */
  store: null as StoreHandle | null,
  external: null as ReturnType<typeof useHelmxExternalStore>,
  guards: [] as string[],
  modes: {} as Record<string, GuardMode>,
  pendingResolvers: [] as Array<() => void>,
  writeParams: new Map<string, () => void>(),
}
const resetControl = (): void => {
  control.store = null; control.external = null; control.guards = []; control.modes = {}; control.pendingResolvers = []; control.writeParams.clear()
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
  control.external = useHelmxExternalStore()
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
const openPaths = () => S().rightStage.tabs.map(frame => frame.kind === 'screen' ? frame.params?.path : undefined)
const visibleDocPath = (): string => q('[data-testid="doc-path"]', activeFrame())?.textContent ?? ''
const draftInput = (path: string): HTMLInputElement => {
  const frame = qa<HTMLElement>('.right-stage-frame').find((f) => q('[data-testid="doc-path"]', f)?.textContent === path)
  assert.ok(frame !== undefined, `no frame for ${path}`)
  return q<HTMLInputElement>('[data-testid="draft-input"]', frame)!
}
const openDoc = (path: string, opts?: { tabMode?: 'preview' | 'pinned' }) => doAndSettle(() => S().openTarget(
  { kind: 'screen', pluginId: PLUGIN, screenId: 'docs', params: { path } }, { split: true, ...(opts?.tabMode ? { tabMode: opts.tabMode } : {}) },
))
const dialogButton = (name: string): HTMLButtonElement => getByRole<HTMLButtonElement>(getByRole(document, 'alertdialog'), 'button', { name, exact: true })
const selectDoc = (path: string) => actClick(q(`.helmx-tab-strip-item[data-tab-key="${frameKey(path)}"] [role="tab"]`))
const closeBtn = (path: string): HTMLButtonElement => q<HTMLButtonElement>(`.helmx-tab-strip-item[data-tab-key="${frameKey(path)}"] .helmx-tab-strip-close`)!
async function mountDrafts(path: string, inline = true): Promise<void> {
  mockViewportWidth(inline)
  await mountDraftApp(path)
}
async function mountDraftApp(path: string): Promise<void> {
  await mountDocumentApp(docHash(path), {
    pluginId: PLUGIN, screenId: 'docs', label: 'Drafts', version: '0.0.0', clientHash: 'drafts-hash-1',
    component: DocsScreen, exportName: 'DocsScreen',
    workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path'], titleParam: 'path', itemIcon: 'file-text' },
  })
  await waitForCondition(() => q('.helmx-shell', host!) !== null && control.store !== null && control.store.sseConnected)
}

describe('right-stage-draft-guard', () => {
  beforeAll(() => { mountSharedPluginNamespaces({ realHooks: true }) })
  afterEach(() => { reset(); resetPluginClientCache(); resetControl(); window.matchMedia = originalMatchMedia })

  test('document frames bind to their own params: sibling docs show independent titles/content, hidden writes never leak, evicted docs keep their title and dirty docs stay mounted', async () => {
    await mountDrafts('test.md')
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
    for (let i = 3; i <= 7; i++) await openDoc(`a${i}.md`)
    assert.equal(S().rightStage.tabs.length, 8)
    assert.deepEqual(mountedPaths().includes('第二篇笔记.md'), true)
    // The clean frames were evicted; the edited preview (dirty) survived too.
    assert.deepEqual([mountedPaths().includes('test.md'), mountedPaths().includes('preview.md')], [false, true])
    assert.equal(tabLabel('第二篇笔记.md'), '第二篇笔记')
    assert.equal(tabLabel('preview.md'), 'preview')
    assert.equal(tabLabel('test.md'), 'test.md')
    assert.equal(tabLabel('a3.md'), 'a3.md')
    assert.equal(qa('.right-stage-tab-bar .helmx-tab-strip-label').some((el) => el.textContent === 'Drafts'), false)

    // Evict test.md, then force the tab cap to skip both older dirty documents.
    await doAndSettle(() => {
      for (let i = 8; i <= 13; i++) S().openTarget({ kind: 'screen', pluginId: PLUGIN, screenId: 'docs', params: { path: `a${i}.md` } }, { split: true })
    })
    assert.equal(S().rightStage.tabs.length, 12)
    assert.ok(!openPaths().includes('a3.md') && openPaths().includes('a13.md'))
    assert.equal(draftInput('preview.md').value, 'unsaved preview text')
    assert.equal(draftInput('第二篇笔记.md').value, 'unsaved draft')

    // Re-activating an evicted document remounts it and the live title takes over again.
    assert.ok(!mountedPaths().includes('a7.md'))
    await selectDoc('a7.md')
    await waitForCondition(() => tabLabel('a7.md') === 'a7' && visibleDocPath() === 'a7.md')
    assert.equal(qa('[data-testid="doc-path"]').filter((el) => el.textContent === 'a7.md').length, 1)
  })

  test('primary navigation reveals an existing split draft and preserves the editor across unrelated primary tabs', async () => {
    await mountDrafts('a.md')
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

  test('moving a conversation preserves one live composer, selection and panel focus', async () => {
    await mountDrafts('a.md')
    await doAndSettle(() => S().openRightConversation(11))
    const composer = await waitForComposerEditor(activeFrame())
    await doAndSettle(() => { setComposerText(composer, 'discussion'); composer.setSelectionRange(2, 7) })
    await doAndSettle(() => mockViewportWidth(false))
    assert.ok(q('.right-stage-overlay-dialog')?.contains(composer))
    await doAndSettle(() => S().collapseRightStage())
    await doAndSettle(() => S().openTarget('conversation:999'))
    assert.ok(composer.isConnected)
    await doAndSettle(() => S().activateWorkspaceTab('c/1'))
    await doAndSettle(() => S().expandRightStage())
    await doAndSettle(() => mockViewportWidth(true))
    assert.ok(activeFrame().contains(composer))
    await doAndSettle(() => { composer.focus(); composer.setSelectionRange(2, 7) })
    await doAndSettle(() => S().promoteRightTargetToPrimary())
    assert.ok(q('.helmx-primary-pane')!.contains(composer))
    assert.deepEqual([control.external!.getNavSlice().focusedPanel, composer.value, composer.selectionStart, composer.selectionEnd], ['primary', 'discussion', 2, 7])
    assert.ok(document.activeElement === composer, `${control.external!.getNavSlice().focusedPanel}: ${document.activeElement?.tagName} ${document.activeElement?.className}`)
    await doAndSettle(() => S().moveWorkspaceTabToRightStage())
    assert.ok(activeFrame().contains(composer))
    assert.deepEqual([control.external!.getNavSlice().focusedPanel, composer.value, composer.selectionStart, composer.selectionEnd], ['split', 'discussion', 2, 7])
    assert.ok(document.activeElement === composer, `${control.external!.getNavSlice().focusedPanel}: ${document.activeElement?.tagName} ${document.activeElement?.className}`)
  })

  test('the same non-document screen can display different route parameters side by side', async () => {
    await mountDrafts('a.md')
    const page = { kind: 'screen' as const, pluginId: PLUGIN, screenId: 'docs' }
    await doAndSettle(() => S().openTarget({ ...page, params: { folder: 'left' } }))
    await doAndSettle(() => S().openTarget({ ...page, params: { folder: 'right' } }, { split: true }))
    const primary = q('.helmx-primary-pane [data-testid="draft-input"]')
    const right = q('[data-testid="draft-input"]', activeFrame())
    assert.ok(primary && right && right !== primary)
  })

  test('a moved editor ignores a late parameter update targeting its previous panel', async () => {
    await mountDrafts('a.md')
    const lateWrite = control.writeParams.get('a.md')!
    await doAndSettle(() => S().promoteRightTargetToPrimary())
    await openDoc('b.md')
    await doAndSettle(lateWrite)
    assert.equal(visibleDocPath(), 'b.md')
  })

  test('first lazy route and tab context menu keep the same primary document and focus', async () => {
    await mountDrafts('lazy.md')
    const input = draftInput('lazy.md')
    const store = control.external!
    await doAndSettle(() => store.actions.promoteRightTargetToPrimary())
    const key = store.getWorkspaceTabs().strip.activeKey
    await actType(input, 'local')
    await doAndSettle(() => store.actions.openTarget({ kind: 'overview' }))
    await doAndSettle(() => store.actions.activateWorkspaceTab(key))
    assert.ok(input.isConnected && input.value === 'local')
    await doAndSettle(() => input.focus())
    const trigger = q(`[role="tab"][data-tab-key="${key}"]`)!
    await actEvent(trigger, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 15, clientY: 15 }))
    await clickMenuItem(getByRole(document, 'menuitem', { name: 'Move to workbench' }))
    await waitForCondition(() => activeFrame()?.contains(input) && document.activeElement === input)
  })

  test.each([true, false])('a deleted owner leaves its independent draft in the surviving workbench (locked=%s)', async locked => {
    await mountDrafts('orphan.md')
    const input = draftInput('orphan.md')
    const store = control.external!
    await actType(input, 'local')
    if (locked) await doAndSettle(() => store.actions.setRightLocked(true))
    await doAndSettle(() => store.actions.openTarget('conversation:11'))
    await doAndSettle(() => sendSseEvent!(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ seq: 2, event: { type: 'conversation.deleted', conversationId: 1 } })}\n\n`)))
    await waitForCondition(() => !store.getConversationSummary(1))
    assert.equal(store.getNavSlice().rightLockKey, null)
    assert.ok(input.isConnected && input.value === 'local')
    assert.ok(store.getState().rightTabMeta.get(frameKey('orphan.md'))?.dirty)
  })

  test('reopening a document with a workbench draft leaves the actual main tab selected', async () => {
    await mountDrafts('last.md')
    const store = control.external!
    await doAndSettle(() => store.actions.promoteRightTargetToPrimary())
    await doAndSettle(() => store.actions.closeWorkspaceTab(store.getWorkspaceTabs().strip.activeKey))
    await doAndSettle(() => store.actions.openTarget(`screen:${PLUGIN}/docs?path=last.md`, { split: true }))
    const input = draftInput('last.md')
    await actType(input, 'editing')
    await doAndSettle(() => store.actions.reopenLastClosedWorkspaceTab())
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')
    assert.ok(input === draftInput('last.md') && input.value === 'editing')
  })

  test('unlock restores the current tab’s editor and leaves the locked workspace with its source', async () => {
    await mountDrafts('a.md')
    await doAndSettle(() => S().openTarget('conversation:11'))
    await openDoc('b.md')
    const editor = draftInput('b.md')
    await actType(editor, 'local only')
    await doAndSettle(() => S().activateWorkspaceTab('c/1'))
    await doAndSettle(() => S().setRightLocked(true))
    await doAndSettle(() => S().activateWorkspaceTab('c/11'))
    assert.equal(visibleDocPath(), 'a.md')
    await doAndSettle(() => S().setRightLocked(false))
    assert.equal(visibleDocPath(), 'b.md')
    assert.ok(editor === draftInput('b.md') && editor.value === 'local only')
    assert.deepEqual(control.guards, [])
    await doAndSettle(() => S().activateWorkspaceTab('c/1'))
    assert.equal(visibleDocPath(), 'a.md')
  })

  test.each(['same-key reopen', 'continued typing'])('a late guard cannot discard the new draft after %s', async change => {
    const path = 'delayed.md'
    await mountDrafts(path)
    await actType(draftInput(path), 'first')
    control.modes[path] = 'async'
    await clickAndWait(closeBtn(path), () => control.pendingResolvers.length === 1)
    if (change === 'same-key reopen') {
      await doAndSettle(() => S().closeRightTab(frameKey(path), { force: true }))
      await openDoc(path)
    }
    const editor = draftInput(path)
    await actType(editor, 'second')
    await act(async () => { control.pendingResolvers[0]!() })
    assert.ok(editor === draftInput(path))
    assert.equal(editor.value, 'second')
  })

  test('every close path shares one guard: Alt+W / × / batch stop at the first veto, reveal the asking frame, never stack dialogs, and only close what was requested', async () => {
    await mountDrafts('a.md')
    await openDoc('b.md'); await openDoc('c.md')
    await selectDoc('a.md')
    await actType(draftInput('a.md'), 'conflicting draft')
    await actType(draftInput('b.md'), 'b draft')
    await actType(draftInput('c.md'), 'c draft')
    control.modes['a.md'] = 'veto'
    await selectDoc('a.md')
    await waitForCondition(() => S().focusedPanel === 'split')

    // Exercise each real trigger on the same draft. The batch must stop before
    // consulting b or c, and surface the single confirmation for background a.
    const triggers = [
      () => actKey(window, 'w', { altKey: true, code: 'KeyW' }),
      () => actClick(closeBtn('a.md')),
      async () => {
        await selectDoc('b.md')
        await openMenuAndClick(q('.right-stage-tab-bar .helmx-tab-strip-menu-btn'), 'Close all', { exact: true })
      },
    ]
    for (const [index, trigger] of triggers.entries()) {
      await trigger()
      await waitForCondition(() => q('[role="alertdialog"]') !== null && S().rightStage.activeKey === frameKey('a.md'))
      assert.equal(qa('[role="alertdialog"]').length, 1)
      assert.equal(q('[data-testid="confirm-path"]')?.textContent, 'a.md')
      assert.deepEqual(control.guards, Array(index + 1).fill('a.md'))
      assert.deepEqual(openPaths(), ['a.md', 'b.md', 'c.md'])
      if (index < triggers.length - 1) await clickAndWait(dialogButton('Keep editing'), () => !q('[role="alertdialog"]'))
      assert.equal(draftInput('a.md').value, 'conflicting draft')
    }

    // Discard confirms through the screen's own forced close: only the vetoed tab goes away.
    await clickAndWait(dialogButton('Discard changes'), () => S().rightStage.tabs.length === 2)
    assert.deepEqual(openPaths(), ['b.md', 'c.md'])

    // Async guards: a tab opened while the guard is pending is never swept into the close.
    control.modes['b.md'] = 'async'
    await clickAndWait(closeBtn('b.md'), () => control.pendingResolvers.length === 1)
    assert.equal(S().rightStage.tabs.length, 2)
    await openDoc('d.md')
    assert.equal(S().rightStage.tabs.length, 3)
    await act(async () => { control.pendingResolvers.splice(0).forEach((resolve) => resolve()) })
    await waitForCondition(() => S().rightStage.tabs.length === 2)
    assert.deepEqual(openPaths().toSorted(), ['c.md', 'd.md'])

    // Repeated × on a pending guard does not start a second confirmation.
    control.modes['c.md'] = 'async'
    await actClick(closeBtn('c.md')); await actClick(closeBtn('c.md'))
    await waitForCondition(() => control.pendingResolvers.length >= 1)
    assert.equal(control.guards.filter((p) => p === 'c.md').length, 1)
    await act(async () => { control.pendingResolvers.splice(0).forEach((resolve) => resolve()) })
    await waitForCondition(() => S().rightStage.tabs.length === 1)
  })

  test('background and collapsed vetoes surface a visible confirmation; ctx.closeScreen is guarded unless forced; moves preserve the dirty editor and its close guard', async () => {
    await mountDrafts('e.md')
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

    const input = draftInput('f.md')
    await actType(input, 'f draft')
    await waitForCondition(() => q(`.helmx-tab-strip-item[data-tab-key="${frameKey('f.md')}"]`)?.getAttribute('data-dirty') === 'true')
    const calls = control.guards.length
    control.modes['f.md'] = 'veto'
    await doAndSettle(() => S().promoteRightTargetToPrimary(frameKey('f.md')))
    assert.equal(S().primaryTarget.kind, 'screen')
    assert.equal(S().rightStage.tabs.length, 0)
    assert.ok(q('.helmx-primary-pane [data-testid="draft-input"]') === input && input.value === 'f draft')
    const main = S().workspaceTabs.strip.activeKey
    assert.ok(S().workspaceTabs.strip.tabs.find(tab => tab.key === main)?.dirty)
    await doAndSettle(() => S().moveWorkspaceTabToRightStage(main))
    assert.equal(visibleDocPath(), 'f.md')
    assert.ok(input === draftInput('f.md') && input.value === 'f draft')
    assert.equal(control.guards.length, calls)
    assert.deepEqual(S().workspaceTabs.recentlyClosed, [])
    await doAndSettle(() => S().closeRightTab(frameKey('f.md')))
    await waitForCondition(() => q('[role="alertdialog"]') !== null)
    assert.equal(control.guards.length, calls + 1)
    await actClick(dialogButton('Keep editing'))
    assert.ok(input === draftInput('f.md') && input.value === 'f draft')
  })

  test('mobile Open yields to a collapsed right editor’s confirmation and keeps its draft on cancel', async () => {
    const viewport = createViewport()
    viewport.set(390)
    try {
      await mountDraftApp('pending.md')
      await waitForCondition(() => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'pending.md')
      await actType(draftInput('pending.md'), 'draft to keep')
      control.modes['pending.md'] = 'veto'
      await clickAndWait(q('.right-stage-back-btn'), () => !S().rightOpen)
      await clickAndWait(q('[data-testid="mobile-nav-tabs"]'), () => q('.task-view') !== null)
      await clickAndWait(q('.task-view [data-tab-key^="right:"] .helmx-tab-switcher-close'), () => q('[role="alertdialog"]') !== null)
      assert.ok(!q('.task-view') && S().rightOpen)
      assert.deepEqual(control.guards, ['pending.md'])
      await clickAndWait(dialogButton('Keep editing'), () => !q('[role="alertdialog"]'))
      assert.equal(draftInput('pending.md').value, 'draft to keep')
    } finally {
      viewport.restore()
    }
  })

  test('phone overlay: collapse is not close — the draft DOM survives back → reopen and inline/overlay breakpoint switches, and hiding leaves no focus trap, menu or dialog behind', async () => {
    await mountDrafts('m.md', false)
    await waitForCondition(() => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'm.md')
    const input = draftInput('m.md')
    await actType(input, 'keep this draft')

    await clickAndWait(q('.right-stage-back-btn'), () => q('.right-stage-overlay-dialog') === null)
    assert.deepEqual([S().rightOpen, input.isConnected, input.value], [false, true, 'keep this draft'])
    const parked = q('.right-stage-shell.is-inline[hidden]')!
    assert.ok(parked.contains(input) && parked.getAttribute('aria-hidden') === 'true')
    assert.equal(parked.contains(document.activeElement), false)
    assert.equal(qa('[role="dialog"], [role="alertdialog"]').length, 0)

    await doAndSettle(() => S().expandRightStage(), () => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'm.md')
    assert.ok(draftInput('m.md') === input && input.value === 'keep this draft')

    // Crossing the breakpoint inline → overlay keeps the very same mounted editor.
    for (const inline of [true, false]) {
      await act(async () => { mockViewportWidth(inline) })
      const parent = inline ? '.helmx-panes.has-right .helmx-right-pane:not([hidden])' : '.right-stage-overlay-dialog'
      await waitForCondition(() => q(`${parent} [data-testid="doc-path"]`)?.textContent === 'm.md')
      assert.ok(draftInput('m.md') === input && input.value === 'keep this draft')
      assert.equal(qa('.right-stage-overlay-dialog').length, inline ? 0 : 1)
      assert.equal(qa('[data-testid="doc-path"]').length, 1)
    }

    // An open menu inside the stage is dismissed when the stage collapses.
    await actPointerDown(q('.right-stage-overlay-dialog [data-testid="doc-more"]'))
    await waitForCondition(() => qa('[role="menuitem"]', document.body).length > 0)
    await clickAndWait(q('.right-stage-back-btn'), () => q('.right-stage-overlay-dialog') === null)
    assert.equal(qa('[role="menuitem"]').length, 0)

    // A conflict confirmation left open is cancelled safely (never auto-discarding) when the
    // browser history collapses the stage; the draft is still there when the stage reopens.
    await doAndSettle(() => S().expandRightStage(), () => q('.right-stage-overlay-dialog') !== null)
    // The compact `[N]` switcher closes through the same guard (Alt+W is desktop-only).
    control.modes['m.md'] = 'veto'
    await clickAndWait(q('.right-stage-tab-count-btn'), () => q('.helmx-tab-switcher .helmx-tab-switcher-close') !== null)
    await actClick(q<HTMLButtonElement>('.helmx-tab-switcher .helmx-tab-switcher-close')!)
    await waitForCondition(() => q('[role="alertdialog"]') !== null && q('.helmx-tab-switcher') === null)
    assert.deepEqual(control.guards, ['m.md'])
    await navHash('#/c/1')
    await waitForCondition(() => q('.right-stage-overlay-dialog') === null)
    await waitForCondition(() => q('[role="alertdialog"]') === null)
    assert.deepEqual([S().rightStage.tabs.length, input.value], [1, 'keep this draft'])
    await doAndSettle(() => S().expandRightStage(), () => q('.right-stage-overlay-dialog [data-testid="doc-path"]')?.textContent === 'm.md')
    assert.ok(draftInput('m.md') === input && input.value === 'keep this draft' && q('[role="alertdialog"]') === null)
    await flushMacrotask(0)
  })
})
