import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS } from '@helmx/protocol'
import { ScreenHostContext, type ScreenHostState } from '@helmx/ui'
import * as SDK from '../src/index.js'
import { PluginClientContext, ScreenParamsContext, usePanelShortcut, usePluginCommand } from '../src/index.js'
import { actEvent, makeStubPluginCtx, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

const fireShortcut = (detail: Record<string, unknown>) =>
  actEvent(window, new CustomEvent('helmx:shortcut', { detail }))

test('usePluginCommand is locked in PLUGIN_CLIENT_SHARED_EXPORTS and exported by @helmx/plugin-client', () => {
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('usePluginCommand'))
  assert.equal(typeof SDK.usePluginCommand, 'function')
})

test('usePluginCommand routes by pluginId, commandId, active, enabled, and primary/split panel', async () => {
  const calls: string[] = []
  const Consumer = ({ commandId, enabled, tag }: { commandId: string; enabled?: boolean; tag: string }) => {
    usePluginCommand(commandId, () => { calls.push(tag) }, { enabled })
    return e('div', null, tag)
  }
  const tree = (opts: { pluginId?: string; active?: boolean; isSplit?: boolean; enabled?: boolean; tag?: string }) =>
    e(
      ScreenHostContext.Provider,
      { value: { hosted: true, active: opts.active ?? true } satisfies ScreenHostState },
      e(
        ScreenParamsContext.Provider,
        { value: { isSplit: opts.isSplit ?? false, params: {}, setParams: () => {} } },
        e(
          PluginClientContext.Provider,
          { value: makeStubPluginCtx(opts.pluginId ?? 'builtin:notes') },
          e(Consumer, { commandId: 'create-note', enabled: opts.enabled, tag: opts.tag ?? 'primary-v1' }),
        ),
      ),
    )

  await withMountedRoot(tree({ isSplit: false, active: true, tag: 'primary-v1' }), async ({ rerender }) => {
    await fireShortcut({
      action: 'run-plugin-command',
      panel: 'primary',
      pluginId: 'builtin:notes',
      commandId: 'create-note',
    })
    assert.deepEqual(calls, ['primary-v1'])

    for (const d of [
      { action: 'run-plugin-command', panel: 'split', pluginId: 'builtin:notes', commandId: 'create-note' },
      { action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:other', commandId: 'create-note' },
      { action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:notes', commandId: 'delete-note' },
      { action: 'toggle-model-picker', panel: 'primary', pluginId: 'builtin:notes', commandId: 'create-note' },
    ]) {
      await fireShortcut(d)
    }
    assert.deepEqual(calls, ['primary-v1'])

    await rerender(tree({ isSplit: false, active: false, tag: 'hidden' }))
    await fireShortcut({
      action: 'run-plugin-command',
      panel: 'primary',
      pluginId: 'builtin:notes',
      commandId: 'create-note',
    })
    assert.deepEqual(calls, ['primary-v1'])

    await rerender(tree({ isSplit: false, active: true, enabled: false, tag: 'disabled' }))
    await fireShortcut({
      action: 'run-plugin-command',
      panel: 'primary',
      pluginId: 'builtin:notes',
      commandId: 'create-note',
    })
    assert.deepEqual(calls, ['primary-v1'])

    await rerender(tree({ isSplit: true, active: true, enabled: true, tag: 'split-v2' }))
    await fireShortcut({
      action: 'run-plugin-command',
      panel: 'primary',
      pluginId: 'builtin:notes',
      commandId: 'create-note',
    })
    await fireShortcut({
      action: 'run-plugin-command',
      panel: 'split',
      pluginId: 'builtin:notes',
      commandId: 'create-note',
    })
    assert.deepEqual(calls, ['primary-v1', 'split-v2'])
  })
})

test('usePluginCommand resolves owning [data-helmx-panel] via containerRef outside ScreenHost', async () => {
  const calls: string[] = []
  function SplitWidget() {
    const ref = React.useRef<HTMLDivElement | null>(null)
    usePluginCommand('quick-action', () => { calls.push('split-widget') }, { containerRef: ref })
    return e('div', { 'data-helmx-panel': 'split' }, e('div', { ref }, 'widget'))
  }
  await withMountedRoot(
    e(PluginClientContext.Provider, { value: makeStubPluginCtx('ext:tool') }, e(SplitWidget)),
    async () => {
      await fireShortcut({
        action: 'run-plugin-command',
        panel: 'primary',
        pluginId: 'ext:tool',
        commandId: 'quick-action',
      })
    assert.deepEqual(calls, [])
    await fireShortcut({
      action: 'run-plugin-command',
      panel: 'split',
      pluginId: 'ext:tool',
      commandId: 'quick-action',
    })
    assert.deepEqual(calls, ['split-widget'])
  })
})

test('usePanelShortcut calls preventDefault on cancelable helmx:shortcut only when handler returns true', async () => {
  let shouldClaim = false
  const calls: string[] = []
  function ClaimableSurface() {
    const ref = React.useRef<HTMLDivElement | null>(null)
    usePanelShortcut(ref, 'focus-composer', () => {
      calls.push(shouldClaim ? 'claimed' : 'ignored')
      return shouldClaim
    })
    return e('div', { 'data-helmx-panel': 'split' }, e('div', { ref }, 'surface'))
  }
  await withMountedRoot(e(ClaimableSurface), async () => {
    const wrongPanelEv = new CustomEvent('helmx:shortcut', {
      detail: { action: 'focus-composer', panel: 'primary' },
      cancelable: true,
    })
    await actEvent(window, wrongPanelEv)
    assert.equal(wrongPanelEv.defaultPrevented, false)
    assert.deepEqual(calls, [])

    const unclaimedEv = new CustomEvent('helmx:shortcut', {
      detail: { action: 'focus-composer', panel: 'split' },
      cancelable: true,
    })
    await actEvent(window, unclaimedEv)
    assert.equal(unclaimedEv.defaultPrevented, false)
    assert.deepEqual(calls, ['ignored'])

    shouldClaim = true
    const claimedEv = new CustomEvent('helmx:shortcut', {
      detail: { action: 'focus-composer', panel: 'split' },
      cancelable: true,
    })
    await actEvent(window, claimedEv)
    assert.equal(claimedEv.defaultPrevented, true)
    assert.deepEqual(calls, ['ignored', 'claimed'])
  })
})
