import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { createPortal } from 'react-dom'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS } from '@helmx/protocol'
import { ScreenHostContext, type ScreenHostState } from '@helmx/ui'
import * as SDK from '../src/index.js'
import { PaneShortcutContext, ScreenParamsContext, usePanelShortcut, usePluginCommand } from '../src/index.js'
import { actEvent, e, makeStubPluginCtx, resetHappyDom, withMountedRoot, withPluginCtx } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())
const fire = (detail: Record<string, unknown>, cancelable = false) => {
  const ev = new CustomEvent('helmx:shortcut', { detail, cancelable })
  return actEvent(window, ev).then(() => ev)
}

test('usePluginCommand: manifest locked and routes by pluginId, commandId, active, enabled, panel, containerRef', async () => {
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('usePluginCommand'))
  assert.equal(typeof SDK.usePluginCommand, 'function')

  const calls: string[] = []
  const Consumer = ({ commandId, enabled, tag }: { commandId: string; enabled?: boolean; tag: string }) => {
    usePluginCommand(commandId, () => { calls.push(tag) }, { enabled })
    return e('div', null, tag)
  }
  const tree = (o: { pluginId?: string; active?: boolean; isSplit?: boolean; enabled?: boolean; tag?: string }) =>
    e(ScreenHostContext.Provider, { value: { hosted: true, active: o.active ?? true } satisfies ScreenHostState },
      e(ScreenParamsContext.Provider, { value: { isSplit: o.isSplit ?? false, params: {}, setParams: () => {} } },
        withPluginCtx(makeStubPluginCtx(o.pluginId ?? 'builtin:notes'),
          e(Consumer, { commandId: 'create-note', enabled: o.enabled, tag: o.tag ?? 'primary-v1' }))))
  const cmd = (o: Record<string, unknown> = {}) =>
    fire({ action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:notes', commandId: 'create-note', ...o })

  await withMountedRoot(tree({ isSplit: false, active: true, tag: 'primary-v1' }), async ({ rerender }) => {
    await cmd()
    assert.deepEqual(calls, ['primary-v1'])
    for (const o of [{ panel: 'split' }, { pluginId: 'builtin:other' }, { commandId: 'delete-note' }, { action: 'toggle-model-picker' }]) await cmd(o)
    await rerender(tree({ active: false, tag: 'hidden' })); await cmd()
    await rerender(tree({ active: true, enabled: false, tag: 'disabled' })); await cmd()
    assert.deepEqual(calls, ['primary-v1'])
    await rerender(tree({ isSplit: true, active: true, enabled: true, tag: 'split-v2' }))
    await cmd(); await cmd({ panel: 'split' })
    assert.deepEqual(calls, ['primary-v1', 'split-v2'])
  })

  const widgetCalls: string[] = []
  function SplitWidget() {
    const ref = React.useRef<HTMLDivElement | null>(null)
    usePluginCommand('quick-action', () => { widgetCalls.push('split-widget') }, { containerRef: ref })
    return e('div', { 'data-helmx-panel': 'split' }, e('div', { ref }, 'widget'))
  }
  await withMountedRoot(withPluginCtx(makeStubPluginCtx('ext:tool'), e(SplitWidget)), async () => {
    const base = { action: 'run-plugin-command', pluginId: 'ext:tool', commandId: 'quick-action' }
    await fire({ ...base, panel: 'primary' })
    assert.deepEqual(widgetCalls, [])
    await fire({ ...base, panel: 'split' })
    assert.deepEqual(widgetCalls, ['split-widget'])
  })
})

test('usePanelShortcut calls preventDefault on cancelable helmx:shortcut only when handler returns true', async () => {
  let shouldClaim = false
  const calls: string[] = []
  function ClaimableSurface() {
    const ref = React.useRef<HTMLDivElement | null>(null)
    usePanelShortcut(ref, 'focus-composer', () => { calls.push(shouldClaim ? 'claimed' : 'ignored'); return shouldClaim })
    return e('div', { 'data-helmx-panel': 'split' }, e('div', { ref }, 'surface'))
  }
  await withMountedRoot(e(ClaimableSurface), async () => {
    assert.equal((await fire({ action: 'focus-composer', panel: 'primary' }, true)).defaultPrevented, false)
    assert.deepEqual(calls, [])
    assert.equal((await fire({ action: 'focus-composer', panel: 'split' }, true)).defaultPrevented, false)
    assert.deepEqual(calls, ['ignored'])
    shouldClaim = true
    assert.equal((await fire({ action: 'focus-composer', panel: 'split' }, true)).defaultPrevented, true)
    assert.deepEqual(calls, ['ignored', 'claimed'])
  })
})


test('pane context isolates matching plugin commands with or without a ref through portals', async () => {
  const calls: Array<string | undefined> = []
  function Consumer({ paneId, withRef }: { paneId?: string; withRef?: boolean }) {
    const ref = React.useRef<HTMLButtonElement>(null)
    usePluginCommand('quick-action', () => { calls.push(paneId) }, withRef ? { containerRef: ref } : undefined)
    return createPortal(e('button', { ref }, paneId ?? 'main'), document.body)
  }
  const pane = (paneId?: string, withRef?: boolean) => e(PaneShortcutContext.Provider, { value: paneId }, e(Consumer, { paneId, withRef }))
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('PaneShortcutContext'))
  await withMountedRoot(withPluginCtx(makeStubPluginCtx('ext:tool'), pane(), pane('group:one'), pane('float:one', true)), async () => {
    const detail = { action: 'run-plugin-command', pluginId: 'ext:tool', commandId: 'quick-action', panel: 'primary' }
    await fire({ ...detail, paneId: 'group:one' })
    await fire({ ...detail, paneId: 'float:one' })
    await fire({ ...detail, paneId: 'group:missing' })
    await fire(detail)
    assert.deepEqual(calls, ['group:one', 'float:one', undefined])
  })
})
