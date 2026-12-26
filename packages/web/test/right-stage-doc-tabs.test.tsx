/**
 * Right-stage document tabs: `workspaceTabs.keyParams` derive independent right-stage
 * frame keys, dedupe by target, and stay closed per target.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { clickAndWait, dismissWithEscape } from './helpers/shell-interactions.js'
import { afterEach, describe, test } from 'vitest'
import { act, useState } from 'react'
import { buttonByText, flushMacrotask, mockMatchMedia, mountDomRoot, waitForCondition } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/fixtures.js'
import { rightStageFrameKey } from '../src/lib/right-stage-model.js'
import {
  conversations, doAndSettle, mockViewportWidth, mount, originalMatchMedia, reset, storeHandle,
} from './helpers/right-stage-nav-harness.js'

const NOTES_UI = {
  pluginId: 'builtin:notes',
  surface: 'screen',
  spec: {
    id: 'library', label: 'Notes Library', icon: 'book-open',
    workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' },
  },
}

describe('right-stage-doc-tabs', () => {
  afterEach(() => { reset(); window.matchMedia = originalMatchMedia })

  test('split note targets become independent right-stage tabs derived from keyParams', async () => {
    await mount('#/c/1', { list: conversations, ui: [NOTES_UI] })
    await doAndSettle(() => {
      storeHandle!.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/a.md' } }, { split: true })
      storeHandle!.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/b.md' } }, { split: true })
    })
    const stage = storeHandle!.rightStage
    assert.equal(stage.tabs.length, 2)
    assert.deepEqual(stage.tabs.map(rightStageFrameKey), [
      'views:builtin:notes/library?path=inbox%2Fa.md',
      'views:builtin:notes/library?path=inbox%2Fb.md',
    ])
    assert.equal(stage.activeKey, 'views:builtin:notes/library?path=inbox%2Fb.md')

    await doAndSettle(() => {
      storeHandle!.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/a.md' } }, { split: true })
    })
    assert.equal(storeHandle!.rightStage.tabs.length, 2)
    assert.equal(storeHandle!.rightStage.activeKey, 'views:builtin:notes/library?path=inbox%2Fa.md')

    await doAndSettle(() => { storeHandle!.setScreenParams({ anchor: 'section' }, { split: true }) })
    await doAndSettle(() => { storeHandle!.closeTarget('screen:builtin:notes/library?path=inbox%2Fa.md', { force: true }) })
    await waitForCondition(() => storeHandle!.rightStage.tabs.length === 1)
    assert.deepEqual(storeHandle!.rightStage.tabs.map(rightStageFrameKey), ['views:builtin:notes/library?path=inbox%2Fb.md'])
    assert.equal(storeHandle!.rightStage.activeKey, 'views:builtin:notes/library?path=inbox%2Fb.md')
  })

  test.each([true, false])('a portalled dialog closes independently of the right-stage overlay (compact=%s)', async (compact) => {
    const { ModalDialog, TooltipProvider } = await import('@helmx/ui')
    const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
    const { HostStoreProviders } = await import('./helpers/host-store.js')
    if (compact) mockViewportWidth(false)
    else mockMatchMedia(() => false)
    const target = { kind: 'screen' as const, pluginId: 'builtin:notes', screenId: 'library' }
    const store = makeTestStore({ primaryTarget: { kind: 'overview' }, rightTarget: target, rightCollapsed: false, focusedPanel: 'split' })
    function SheetExample() {
      const [open, setOpen] = useState(false)
      return <>
        <button type="button" onClick={() => setOpen(true)}>Open inspector</button>
        <ModalDialog open={open} onClose={() => setOpen(false)} dockable defaultWindowMode="docked" title="Inspector" className="test-stage-inspector">
          <p>Inspector contents</p>
        </ModalDialog>
      </>
    }
    const mounted = await mountDomRoot(<HostStoreProviders value={store}><TooltipProvider>
      <RightStageShell inline={false} activeConversationId={undefined} renderTargetPane={() => <SheetExample />} />
    </TooltipProvider></HostStoreProviders>)
    try {
      const stage = document.querySelector<HTMLElement>('.right-stage-overlay-dialog')!
      const trigger = buttonByText(stage, 'Open inspector')
      assert.equal(stage.querySelector('.right-stage-tab-bar') === null, compact)
      const inspector = () => document.querySelector<HTMLElement>('.test-stage-inspector')
      const openInspector = async () => {
        await act(async () => trigger.focus())
        await clickAndWait(trigger, () => inspector() !== null)
        await flushMacrotask()
        return inspector()!
      }
      const clickPointer = async (element: HTMLElement, pointerType: 'touch' | 'mouse') => {
        await act(async () => {
          for (const type of ['pointerdown', 'pointerup', 'click']) {
            element.dispatchEvent(new PointerEvent(type, { pointerType, button: 0, bubbles: true, cancelable: true }))
          }
        })
      }
      for (const pointerType of ['touch', 'mouse'] as const) {
        const panel = await openInspector()
        await clickPointer(panel.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!, pointerType)
        await waitForCondition(() => inspector() === null)
        assert.equal(store.getRightOpen(), true)
        await waitForCondition(() => document.activeElement === trigger)
      }
      const innerBackdrop = (await openInspector()).parentElement!
      await clickPointer(innerBackdrop, 'mouse')
      await waitForCondition(() => inspector() === null && document.activeElement === trigger)
      assert.equal(store.getRightOpen(), true)

      await dismissWithEscape(await openInspector(), () => inspector() === null && document.activeElement === trigger)
      assert.equal(store.getRightOpen(), true)
      await clickPointer(document.querySelector<HTMLElement>('.right-stage-overlay-backdrop')!, 'mouse')
      await waitForCondition(() => !store.getRightOpen())
    } finally {
      mounted.unmount()
      store.dispose()
    }
  })
})
