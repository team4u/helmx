/**
 * `usePluginCommand` hook tests:
 * - Bidirectional manifest lock (`PLUGIN_CLIENT_SHARED_EXPORTS`);
 * - Plugin ID, command ID, action, and panel (`ScreenParamsContext.isSplit` + `containerRef`) filtering;
 * - Hidden `<Activity mode="hidden">` screen suppression via `ScreenHostContext` (`useScreenTabHost().active`);
 * - `options.enabled` gating and fresh handler closure invocation without listener churn.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import * as ReactDOMClient from 'react-dom/client'
import { PLUGIN_CLIENT_SHARED_EXPORTS, type PluginClientContext as PluginClientContextType } from '@helmx/protocol'
import { ScreenHostContext, type ScreenHostState } from '@helmx/ui'
import * as SDK from '../src/index.js'
import {
  PluginClientContext,
  ScreenParamsContext,
  usePluginCommand,
} from '../src/index.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()

const e = React.createElement

function makePluginCtx(pluginId: string): PluginClientContextType {
  return {
    pluginId,
    callAction: async () => ({}),
    getDoc: async () => undefined,
    setDoc: async () => {},
    notify: () => {},
    navigate: () => {},
  } as unknown as PluginClientContextType
}

function dispatchShortcut(detail: Record<string, unknown>): void {
  window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail }))
}

afterEach(() => {
  resetHappyDom()
})

test('usePluginCommand is locked in PLUGIN_CLIENT_SHARED_EXPORTS and exported by @helmx/plugin-client', () => {
  assert.ok(
    (PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('usePluginCommand'),
    'PLUGIN_CLIENT_SHARED_EXPORTS must include usePluginCommand',
  )
  assert.equal(typeof SDK.usePluginCommand, 'function', '@helmx/plugin-client must export usePluginCommand')
})

test('usePluginCommand routes by pluginId, commandId, active visibility, enabled flag, and primary/split panel', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const calls: string[] = []

  function Consumer({
    commandId,
    enabled,
    tag,
  }: {
    commandId: string
    enabled?: boolean
    tag: string
  }) {
    usePluginCommand(commandId, () => {
      calls.push(tag)
    }, { enabled })
    return e('div', null, tag)
  }

  function renderTree(opts: {
    pluginId?: string
    active?: boolean
    isSplit?: boolean
    enabled?: boolean
    tag?: string
  }) {
    const hostState: ScreenHostState = {
      hosted: true,
      active: opts.active ?? true,
    }
    return e(
      ScreenHostContext.Provider,
      { value: hostState },
      e(
        ScreenParamsContext.Provider,
        {
          value: {
            isSplit: opts.isSplit ?? false,
            params: {},
            setParams: () => {},
          },
        },
        e(
          PluginClientContext.Provider,
          { value: makePluginCtx(opts.pluginId ?? 'builtin:notes') },
          e(Consumer, {
            commandId: 'create-note',
            enabled: opts.enabled,
            tag: opts.tag ?? 'primary-v1',
          }),
        ),
      ),
    )
  }

  try {
    await act(async () => {
      root.render(renderTree({ isSplit: false, active: true, tag: 'primary-v1' }))
    })

    // Exact match fires
    await act(async () => {
      dispatchShortcut({
        action: 'run-plugin-command',
        panel: 'primary',
        pluginId: 'builtin:notes',
        commandId: 'create-note',
      })
    })
    assert.deepEqual(calls, ['primary-v1'])

    // Wrong panel / pluginId / commandId / action ignored
    await act(async () => {
      dispatchShortcut({ action: 'run-plugin-command', panel: 'split', pluginId: 'builtin:notes', commandId: 'create-note' })
      dispatchShortcut({ action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:other', commandId: 'create-note' })
      dispatchShortcut({ action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:notes', commandId: 'delete-note' })
      dispatchShortcut({ action: 'toggle-model-picker', panel: 'primary', pluginId: 'builtin:notes', commandId: 'create-note' })
    })
    assert.deepEqual(calls, ['primary-v1'])

    // Hidden <Activity mode="hidden"> (active: false) never fires
    await act(async () => {
      root.render(renderTree({ isSplit: false, active: false, tag: 'hidden' }))
    })
    await act(async () => {
      dispatchShortcut({ action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:notes', commandId: 'create-note' })
    })
    assert.deepEqual(calls, ['primary-v1'])

    // enabled: false ignores events
    await act(async () => {
      root.render(renderTree({ isSplit: false, active: true, enabled: false, tag: 'disabled' }))
    })
    await act(async () => {
      dispatchShortcut({ action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:notes', commandId: 'create-note' })
    })
    assert.deepEqual(calls, ['primary-v1'])

    // Split screen (isSplit: true) responds only to panel: 'split' and uses latest closure
    await act(async () => {
      root.render(renderTree({ isSplit: true, active: true, enabled: true, tag: 'split-v2' }))
    })
    await act(async () => {
      dispatchShortcut({ action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:notes', commandId: 'create-note' })
      dispatchShortcut({ action: 'run-plugin-command', panel: 'split', pluginId: 'builtin:notes', commandId: 'create-note' })
    })
    assert.deepEqual(calls, ['primary-v1', 'split-v2'])
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('usePluginCommand resolves owning [data-helmx-panel] via containerRef outside ScreenHost', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const calls: string[] = []

  function SplitWidget() {
    const ref = React.useRef<HTMLDivElement | null>(null)
    usePluginCommand('quick-action', () => {
      calls.push('split-widget')
    }, { containerRef: ref })
    return e('div', { 'data-helmx-panel': 'split' }, e('div', { ref }, 'widget'))
  }

  try {
    await act(async () => {
      root.render(
        e(PluginClientContext.Provider, { value: makePluginCtx('ext:tool') }, e(SplitWidget)),
      )
    })

    await act(async () => {
      dispatchShortcut({ action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:tool', commandId: 'quick-action' })
    })
    assert.deepEqual(calls, [])

    await act(async () => {
      dispatchShortcut({ action: 'run-plugin-command', panel: 'split', pluginId: 'ext:tool', commandId: 'quick-action' })
    })
    assert.deepEqual(calls, ['split-widget'])
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
