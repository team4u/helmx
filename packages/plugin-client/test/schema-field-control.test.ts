/**
 * Shared `<SchemaFieldControl />` and `schema-field-model` tests:
 * - Covers all 9 control kinds (`boolean`, `select`, `multi-select`, `string-list`,
 *   `number` blank-preservation without snapping to `0`, `model`, `node`, `profile`, `text` + `secret`);
 * - Standalone `renderToString` outside `<PluginClientHostContext.Provider>` never throws;
 * - Selective catalog subscriptions: unrelated `text`/`boolean` rows re-render zero times
 *   when `nodes`/`profiles` revisions emit;
 * - Honest preservation of unlisted references (`appendMissingSelectReference`) and
 *   bilingual SDK copy helpers (`resolveModelPickerCopy`, `resolveSchemaFieldCopy`).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import * as ReactDOMClient from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type { HostModelsSlice, HostNodesSlice, HostProfilesSlice } from '@helmx/protocol'
import {
  PluginClientHostContext,
  SchemaFieldControl,
  appendMissingSelectReference,
  buildEnumSelectOptions,
  cleanStringListValues,
  resolveModelPickerCopy,
  resolveSchemaFieldCopy,
  type PluginClientHostPort,
  type SchemaFieldDraftValue,
  type SchemaFieldSpec,
} from '../src/index.js'
import { buildResourceSelectOptions } from '../src/ui/schema-field-model.js'

const e = React.createElement

function setInputVal(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(input)
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  const reactPropsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(reactPropsKey !== undefined, 'expected React props handle on input')
  const props = (input as unknown as Record<string, Record<string, unknown>>)[reactPropsKey]!
  ;(props['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({
    target: input,
    currentTarget: input,
  })
}

test('schema-field-model: bilingual copy, string-list cleaning, and honest missing references', () => {
  const zhPicker = resolveModelPickerCopy('zh-CN')
  const enPicker = resolveModelPickerCopy('en')
  assert.equal(zhPicker.searchPlaceholder, '搜索模型…')
  assert.equal(enPicker.searchPlaceholder, 'Search models…')

  const zhField = resolveSchemaFieldCopy('zh-CN')
  const enField = resolveSchemaFieldCopy('en')
  assert.equal(zhField.unsetOption, '未设置')
  assert.equal(enField.unsetOption, 'Not set')
  assert.ok(zhField.modelPicker === zhPicker)

  assert.deepEqual(cleanStringListValues(['  alpha  ', '', '   ', 'beta']), ['alpha', 'beta'])
  assert.deepEqual(cleanStringListValues(' one \r\n\r\n two \n '), ['one', 'two'])

  const opts = buildEnumSelectOptions(
    [{ value: 'fast', label: 'fast' }],
    ['fast', 'legacy'],
    enField,
    { allowUnset: true, unsetValue: '__unset__', unsetLabel: '(unset)' },
  )
  assert.deepEqual(opts, [
    { value: '__unset__', label: '(unset)' },
    { value: 'fast', label: 'fast' },
    { value: 'legacy', label: 'legacy (not found)' },
  ])

  const extra: Array<{ value: string; label: string }> = [{ value: 'a', label: 'a' }]
  appendMissingSelectReference(extra, '  ', zhField.referenceNotFound)
  assert.equal(extra.length, 1, 'blank value does not produce bogus missing entry')
  appendMissingSelectReference(extra, 'ghost', zhField.referenceNotFound)
  assert.deepEqual(extra[1], { value: 'ghost', label: 'ghost（不存在）' })
})

test('SchemaFieldControl: SSR outside PluginClientHostContext never throws even for model/node/profile', () => {
  const specs: SchemaFieldSpec[] = [
    { kind: 'boolean' },
    { kind: 'select', options: [{ value: 'a', label: 'A' }], allowUnset: true },
    { kind: 'multi-select', options: [{ value: 'x', label: 'X' }] },
    { kind: 'string-list', rows: 2 },
    { kind: 'number', minimum: 1, maximum: 10, integer: true },
    { kind: 'model' },
    { kind: 'node' },
    { kind: 'profile' },
    { kind: 'directory' },
    { kind: 'text', secret: true },
  ]
  for (const spec of specs) {
    const html = renderToString(
      e(SchemaFieldControl, {
        spec,
        value: spec.kind === 'boolean' ? false : spec.kind === 'multi-select' || spec.kind === 'string-list' ? [] : '',
        locale: 'zh-CN',
        ariaLabel: spec.kind,
        onChange: () => {},
      }),
    )
    assert.ok(html.length > 0, `SSR output for ${spec.kind} must not be empty`)
  }
})

test('SchemaFieldControl: renders all 9 kinds, preserves blank number without snapping to 0, and isolates catalog updates', async () => {
  const nodes: HostNodesSlice = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: false },
  ]
  const profiles: HostProfilesSlice = [
    { id: 'coder', name: 'Coder' },
  ]
  const models: HostModelsSlice = {
    models: [
      { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] },
    ],
  }
  const nodeListeners = new Set<() => void>()
  const profileListeners = new Set<() => void>()
  let currentNodes: HostNodesSlice = nodes
  let currentProfiles: HostProfilesSlice = profiles

  const port = {
    getModels: () => models,
    subscribeModels: () => () => {},
    getNodes: () => currentNodes,
    subscribeNodes: (fn: () => void) => {
      nodeListeners.add(fn)
      return () => nodeListeners.delete(fn)
    },
    getProfiles: () => currentProfiles,
    subscribeProfiles: (fn: () => void) => {
      profileListeners.add(fn)
      return () => profileListeners.delete(fn)
    },
  } as unknown as PluginClientHostPort

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const changes: Array<{ kind: string; value: SchemaFieldDraftValue }> = []
  let textRenderCount = 0

  const TrackedText = React.memo(function TrackedText(props: { value: SchemaFieldDraftValue; onChange: (next: SchemaFieldDraftValue) => void }) {
    textRenderCount += 1
    return e(SchemaFieldControl, {
      spec: { kind: 'text' },
      value: props.value,
      ariaLabel: 'text-field',
      onChange: props.onChange,
    })
  })

  function Harness() {
    const [numVal, setNumVal] = React.useState<SchemaFieldDraftValue>('5')
    const [textVal, setTextVal] = React.useState<SchemaFieldDraftValue>('hello')
    const handleTextChange = React.useCallback((next: SchemaFieldDraftValue) => {
      setTextVal(next)
      changes.push({ kind: 'text', value: next })
    }, [])

    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(
        'div',
        null,
        e(SchemaFieldControl, {
          spec: { kind: 'boolean' },
          value: true,
          ariaLabel: 'bool-field',
          onChange: (v) => changes.push({ kind: 'boolean', value: v }),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'select', options: [{ value: 'fast', label: 'fast' }], allowUnset: true, unsetValue: '__unset__' },
          value: 'legacy',
          inline: true,
          ariaLabel: 'select-field',
          onChange: (v) => changes.push({ kind: 'select', value: v }),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'multi-select', options: [{ value: 'lint', label: 'lint' }, { value: 'test', label: 'test' }] },
          value: ['lint'],
          inline: true,
          ariaLabel: 'multi-field',
          onChange: (v) => changes.push({ kind: 'multi-select', value: v }),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'string-list', rows: 2 },
          value: ['a', 'b'],
          ariaLabel: 'list-field',
          onChange: (v) => changes.push({ kind: 'string-list', value: v }),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'number', minimum: 1, maximum: 10, integer: true },
          value: numVal,
          ariaLabel: 'number-field',
          onChange: (v) => {
            setNumVal(v)
            changes.push({ kind: 'number', value: v })
          },
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'model' },
          value: 'openai/gpt-5',
          ariaLabel: 'model-field',
          onChange: (v) => changes.push({ kind: 'model', value: v }),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'node' },
          value: 'gone-node',
          inline: true,
          ariaLabel: 'node-field',
          onChange: (v) => changes.push({ kind: 'node', value: v }),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'profile' },
          value: 'coder',
          inline: true,
          ariaLabel: 'profile-field',
          onChange: (v) => changes.push({ kind: 'profile', value: v }),
        }),
        e(TrackedText, { value: textVal, onChange: handleTextChange }),
      ),
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness))
    })

    // Clearing number field keeps '' rather than snapping to 0
    const numInput = container.querySelector('input[type="number"]') as HTMLInputElement | null
    assert.ok(numInput !== null)
    assert.equal(numInput.value, '5')
    await act(async () => {
      setInputVal(numInput, '')
    })
    assert.equal(numInput.value, '', 'clearing number input must preserve empty string instead of snapping to 0')
    assert.deepEqual(changes.at(-1), { kind: 'number', value: '' })

    // String list edits split lines while preserving entries
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement | null
    assert.ok(textarea !== null)
    assert.equal(textarea.value, 'a\nb')
    await act(async () => {
      setInputVal(textarea, 'x\n  y  \n')
    })
    assert.deepEqual(changes.at(-1), { kind: 'string-list', value: ['x', '  y  ', ''] })

    // Node & Select missing references remain visible
    const nodeTrigger = container.querySelector('button[aria-label="node-field"]') as HTMLButtonElement | null
    assert.ok(nodeTrigger !== null)
    assert.match(nodeTrigger.textContent ?? '', /gone-node \(not found\)/)

    const selectTrigger = container.querySelector('button[aria-label="select-field"]') as HTMLButtonElement | null
    assert.ok(selectTrigger !== null)
    assert.match(selectTrigger.textContent ?? '', /legacy \(not found\)/)

    // Catalog updates must NOT re-render unrelated text field
    const baselineTextRenders = textRenderCount
    currentNodes = [...nodes, { id: 'edge-2', kind: 'byom', online: true }]
    currentProfiles = [...profiles, { id: 'ops', name: 'Ops' }]
    await act(async () => {
      for (const fn of nodeListeners) fn()
      for (const fn of profileListeners) fn()
    })
    assert.equal(textRenderCount, baselineTextRenders, 'nodes/profiles revisions must not re-render non-catalog fields')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('SchemaFieldControl: kind="directory" renders DirectoryInput targeting browseNodeId / spec.nodeId', async () => {
  const listCalls: Array<{ nodeId: string; path?: string }> = []
  const stableNodes: HostNodesSlice = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: true },
  ]
  const port = {
    getLocale: () => 'en',
    subscribePrefs: () => () => {},
    getNodes: (): HostNodesSlice => stableNodes,
    subscribeNodes: () => () => {},
    listNodeDirs: async (nodeId: string, opts?: { path?: string }) => {
      listCalls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}) })
      return {
        nodeId,
        platform: 'posix' as const,
        path: '/srv/work',
        parent: '/srv',
        home: '/srv',
        entries: [{ name: 'repo', path: '/srv/work/repo' }],
        truncated: false,
      }
    },
  } as unknown as PluginClientHostPort

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  let latestVal: SchemaFieldDraftValue = ''

  function Harness() {
    const [val, setVal] = React.useState<SchemaFieldDraftValue>('')
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(SchemaFieldControl, {
        spec: { kind: 'directory' },
        browseNodeId: 'gpu-1',
        inline: true,
        ariaLabel: 'repo-dir',
        value: val,
        onChange: (next) => {
          latestVal = next
          setVal(next)
        },
      }),
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness))
    })
    const browseBtn = container.querySelector('button.cwd-picker-trigger') as HTMLButtonElement | null
    assert.ok(browseBtn !== null)
    assert.equal(browseBtn.disabled, false)

    await act(async () => {
      browseBtn.click()
    })
    for (let i = 0; i < 40; i += 1) {
      if (container.querySelector('.dir-picker-footer-actions button.btn-primary') !== null && listCalls.length > 0) {
        const footerPath = container.querySelector('.dir-picker-footer-path')?.textContent ?? ''
        if (footerPath === '/srv/work') break
      }
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
    }
    assert.equal(listCalls[0]?.nodeId, 'gpu-1')
    const confirmBtn = container.querySelector('.dir-picker-footer-actions button.btn-primary') as HTMLButtonElement | null
    assert.ok(confirmBtn !== null && !confirmBtn.disabled)
    await act(async () => {
      confirmBtn.click()
    })
    assert.equal(latestVal, '/srv/work')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('SchemaFieldControl: { kind: "file", nodeId } SSR without provider + DOM file browse forwards includeFiles=true and updates value', async () => {
  const ssrHtml = renderToString(
    e(SchemaFieldControl, {
      spec: { kind: 'file', nodeId: 'gpu-1' },
      value: '/srv/work/config.json',
      ariaLabel: 'config-file',
      onChange: () => {},
    }),
  )
  assert.match(ssrHtml, /config-file/)
  assert.match(ssrHtml, /Browse file/)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const stableNodes: HostNodesSlice = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: true },
  ]
  const noopUnsub = () => () => {}
  const emptyConversations: [] = []
  const emptyPlugins = { plugins: [], screens: [] }
  const emptyAsks: [] = []
  const port: PluginClientHostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: noopUnsub,
    getTheme: () => 'dark',
    subscribePrefs: noopUnsub,
    getLoadError: () => undefined,
    subscribeLoadError: noopUnsub,
    getConversations: () => emptyConversations,
    subscribeConversations: noopUnsub,
    getConversationSummary: () => undefined,
    subscribeConversationSummary: noopUnsub,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: noopUnsub,
    getConversationLive: () => undefined,
    subscribeConversationLive: noopUnsub,
    getConversationPendingAsks: () => emptyAsks,
    subscribeConversationPendingAsks: noopUnsub,
    loadConversationDetail: () => undefined,
    getPluginsSnapshot: () => emptyPlugins,
    subscribePlugins: noopUnsub,
    getNodes: () => stableNodes,
    subscribeNodes: noopUnsub,
    listNodeDirs: async (nodeId, opts) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      return {
        nodeId,
        platform: 'posix',
        home: '/srv/work',
        path: opts?.path ?? '/srv/work',
        parent: '/srv',
        entries: [
          { name: 'logs', path: '/srv/work/logs', kind: 'directory' },
          { name: 'secret.key', path: '/srv/work/secret.key', kind: 'file' },
        ],
        truncated: false,
      }
    },
    getPluginDocValue: () => undefined,
    subscribePluginDoc: noopUnsub,
    ensurePluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: noopUnsub,
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: false }),
    invokePluginAction: async () => undefined,
    submitConversationInput: async () => undefined,
    openTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: () => {},
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: {
      view: ({ text }) => e('div', null, text),
      codeBlock: ({ code }) => e('pre', null, code),
    },
  }

  let latestVal: SchemaFieldDraftValue = ''

  function Harness() {
    const [val, setVal] = React.useState<SchemaFieldDraftValue>('')
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(SchemaFieldControl, {
        spec: { kind: 'file', nodeId: 'gpu-1' },
        inline: true,
        ariaLabel: 'secret-key-file',
        value: val,
        onChange: (next) => {
          latestVal = next
          setVal(next)
        },
      }),
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness))
    })
    const browseBtn = container.querySelector('button.cwd-picker-trigger') as HTMLButtonElement | null
    assert.ok(browseBtn !== null)
    assert.equal(browseBtn.disabled, false)

    await act(async () => {
      browseBtn.click()
    })
    for (let i = 0; i < 40; i += 1) {
      if (container.querySelector('.dir-picker-body')?.textContent?.includes('secret.key') === true) break
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
    }
    assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', path: undefined, includeFiles: true })
    const useBtn = container.querySelector('.helmx-list-row-actions button') as HTMLButtonElement | null
    assert.ok(useBtn !== null)
    await act(async () => {
      useBtn.click()
    })
    assert.equal(latestVal, '/srv/work/secret.key')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('buildResourceSelectOptions preserves unset option and unknown current value across node/profile catalogs', () => {
  const options = buildResourceSelectOptions(
    [{ id: 'n1', label: 'Node 1' }],
    'stale-node',
    { allowUnset: true, unsetLabel: 'Default', missingLabel: (id) => `${id} (missing)` },
  )
  assert.deepEqual(
    options.map((o) => ({ value: o.value, label: o.label })),
    [
      { value: '', label: 'Default' },
      { value: 'stale-node', label: 'stale-node (missing)' },
      { value: 'n1', label: 'Node 1' },
    ],
  )
})

test('SchemaFieldControl forwards ariaLabel to Input (text/number), Textarea, and Switch', () => {
  const textHtml = renderToString(
    e(SchemaFieldControl, { spec: { kind: 'text' }, value: '', ariaLabel: 'API Base URL', onChange: () => {} }),
  )
  assert.match(textHtml, /<input[^>]*aria-label="API Base URL"/)

  const numberHtml = renderToString(
    e(SchemaFieldControl, { spec: { kind: 'number', integer: true }, value: '5', ariaLabel: 'Max Retries', onChange: () => {} }),
  )
  assert.match(numberHtml, /<input[^>]*type="number"[^>]*aria-label="Max Retries"|<input[^>]*aria-label="Max Retries"[^>]*type="number"/)

  const textareaHtml = renderToString(
    e(SchemaFieldControl, { spec: { kind: 'string-list' }, value: ['a'], ariaLabel: 'Allowed Paths', onChange: () => {} }),
  )
  assert.match(textareaHtml, /<textarea[^>]*aria-label="Allowed Paths"/)

  const switchHtml = renderToString(
    e(SchemaFieldControl, { spec: { kind: 'boolean' }, value: true, ariaLabel: 'Enable Telemetry', onChange: () => {} }),
  )
  assert.match(switchHtml, /role="switch"[^>]*aria-label="Enable Telemetry"/)
})
