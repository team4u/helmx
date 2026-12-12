import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import type { HostModelsSlice, HostNodesSlice, HostProfilesSlice } from '@helmx/protocol'
import {
  PluginClientHostContext,
  SchemaFieldControl,
  appendMissingSelectReference,
  buildEnumSelectOptions,
  cleanStringListValues,
  resolveModelPickerCopy,
  resolveSchemaFieldCopy,
  type SchemaFieldDraftValue,
  type SchemaFieldSpec,
} from '../src/index.js'
import { buildResourceSelectOptions } from '../src/ui/schema-field-model.js'
import {
  actClick,
  actRender,
  actType,
  makeStubHostPort,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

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
  assert.deepEqual(
    buildEnumSelectOptions([{ value: 'fast', label: 'fast' }], ['fast', 'legacy'], enField, {
      allowUnset: true, unsetValue: '__unset__', unsetLabel: '(unset)',
    }),
    [
      { value: '__unset__', label: '(unset)' },
      { value: 'fast', label: 'fast' },
      { value: 'legacy', label: 'legacy (not found)' },
    ],
  )

  const extra = [{ value: 'a', label: 'a' }]
  appendMissingSelectReference(extra, '  ', zhField.referenceNotFound)
  assert.equal(extra.length, 1)
  appendMissingSelectReference(extra, 'ghost', zhField.referenceNotFound)
  assert.deepEqual(extra[1], { value: 'ghost', label: 'ghost（不存在）' })
})

test('SchemaFieldControl: SSR outside PluginClientHostContext never throws and forwards ariaLabel', () => {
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
    const value =
      spec.kind === 'boolean' ? false : spec.kind === 'multi-select' || spec.kind === 'string-list' ? [] : ''
    const html = renderToString(
      e(SchemaFieldControl, { spec, value, locale: 'zh-CN', ariaLabel: spec.kind, onChange: () => {} }),
    )
    assert.ok(html.length > 0)
  }

  assert.match(
    renderToString(
      e(SchemaFieldControl, { spec: { kind: 'text' }, value: '', ariaLabel: 'API Base URL', onChange: () => {} }),
    ),
    /<input[^>]*aria-label="API Base URL"/,
  )
  assert.match(
    renderToString(
      e(SchemaFieldControl, {
        spec: { kind: 'number', integer: true },
        value: '5',
        ariaLabel: 'Max Retries',
        onChange: () => {},
      }),
    ),
    /<input[^>]*type="number"[^>]*aria-label="Max Retries"|<input[^>]*aria-label="Max Retries"[^>]*type="number"/,
  )
  assert.match(
    renderToString(
      e(SchemaFieldControl, {
        spec: { kind: 'string-list' },
        value: ['a'],
        ariaLabel: 'Allowed Paths',
        onChange: () => {},
      }),
    ),
    /<textarea[^>]*aria-label="Allowed Paths"/,
  )
  assert.match(
    renderToString(
      e(SchemaFieldControl, {
        spec: { kind: 'boolean' },
        value: true,
        ariaLabel: 'Enable Telemetry',
        onChange: () => {},
      }),
    ),
    /role="switch"[^>]*aria-label="Enable Telemetry"/,
  )
})

test('SchemaFieldControl: renders all 9 kinds, preserves blank number, and isolates catalog updates', async () => {
  const nodes: HostNodesSlice = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: false },
  ]
  const profiles: HostProfilesSlice = [{ id: 'coder', name: 'Coder' }]
  const models: HostModelsSlice = {
    models: [
      { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] },
    ],
  }
  const nodeL = new Set<() => void>()
  const profileL = new Set<() => void>()
  let currentNodes: HostNodesSlice = nodes
  let currentProfiles: HostProfilesSlice = profiles
  const port = makeStubHostPort({
    getModels: () => models,
    subscribeModels: () => () => {},
    getNodes: () => currentNodes,
    subscribeNodes: (fn: () => void) => {
      nodeL.add(fn)
      return () => nodeL.delete(fn)
    },
    getProfiles: () => currentProfiles,
    subscribeProfiles: (fn: () => void) => {
      profileL.add(fn)
      return () => profileL.delete(fn)
    },
  })

  const changes: Array<{ kind: string; value: SchemaFieldDraftValue }> = []
  let textRenderCount = 0
  const TrackedText = React.memo(
    (props: { value: SchemaFieldDraftValue; onChange: (next: SchemaFieldDraftValue) => void }) => {
      textRenderCount += 1
      return e(SchemaFieldControl, {
        spec: { kind: 'text' },
        value: props.value,
        ariaLabel: 'text-field',
        onChange: props.onChange,
      })
    },
  )

  function Harness() {
    const [numVal, setNumVal] = React.useState<SchemaFieldDraftValue>('5')
    const [textVal, setTextVal] = React.useState<SchemaFieldDraftValue>('hello')
    const handleText = React.useCallback((next: SchemaFieldDraftValue) => {
      setTextVal(next)
      changes.push({ kind: 'text', value: next })
    }, [])
    const rec = (kind: string) => (v: SchemaFieldDraftValue) => changes.push({ kind, value: v })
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
          onChange: rec('boolean'),
        }),
        e(SchemaFieldControl, {
          spec: {
            kind: 'select',
            options: [{ value: 'fast', label: 'fast' }],
            allowUnset: true,
            unsetValue: '__unset__',
          },
          value: 'legacy',
          inline: true,
          ariaLabel: 'select-field',
          onChange: rec('select'),
        }),
        e(SchemaFieldControl, {
          spec: {
            kind: 'multi-select',
            options: [
              { value: 'lint', label: 'lint' },
              { value: 'test', label: 'test' },
            ],
          },
          value: ['lint'],
          inline: true,
          ariaLabel: 'multi-field',
          onChange: rec('multi-select'),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'string-list', rows: 2 },
          value: ['a', 'b'],
          ariaLabel: 'list-field',
          onChange: rec('string-list'),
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
          onChange: rec('model'),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'node' },
          value: 'gone-node',
          inline: true,
          ariaLabel: 'node-field',
          onChange: rec('node'),
        }),
        e(SchemaFieldControl, {
          spec: { kind: 'profile' },
          value: 'coder',
          inline: true,
          ariaLabel: 'profile-field',
          onChange: rec('profile'),
        }),
        e(TrackedText, { value: textVal, onChange: handleText }),
      ),
    )
  }

  await withMountedRoot(e(Harness), async ({ host }) => {
    const numInput = host.querySelector<HTMLInputElement>('input[type="number"]')!
    assert.equal(numInput.value, '5')
    await actType(numInput, '')
    assert.equal(numInput.value, '')
    assert.deepEqual(changes.at(-1), { kind: 'number', value: '' })

    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    assert.equal(textarea.value, 'a\nb')
    await actType(textarea, 'x\n  y  \n')
    assert.deepEqual(changes.at(-1), { kind: 'string-list', value: ['x', '  y  ', ''] })

    assert.match(host.querySelector('button[aria-label="node-field"]')?.textContent ?? '', /gone-node \(not found\)/)
    assert.match(host.querySelector('button[aria-label="select-field"]')?.textContent ?? '', /legacy \(not found\)/)

    const baseline = textRenderCount
    currentNodes = [...nodes, { id: 'edge-2', kind: 'byom', online: true }]
    currentProfiles = [...profiles, { id: 'ops', name: 'Ops' }]
    await actRender(() => {
      for (const fn of nodeL) fn()
      for (const fn of profileL) fn()
    })
    assert.equal(textRenderCount, baseline)
  })
})

test('SchemaFieldControl: kind="directory" & kind="file" browse remote node and update value', async () => {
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

  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const stableNodes: HostNodesSlice = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: true },
  ]
  const port = makeStubHostPort({
    getNodes: () => stableNodes,
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      return {
        nodeId, platform: 'posix' as const, home: '/srv/work', path: opts?.path ?? '/srv/work', parent: '/srv',
        entries: [
          { name: 'repo', path: '/srv/work/repo', kind: 'directory' as const },
          { name: 'secret.key', path: '/srv/work/secret.key', kind: 'file' as const },
        ],
        truncated: false,
      }
    },
  })

  // Directory mode
  let dirVal: SchemaFieldDraftValue = ''
  function DirHarness() {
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
        onChange: (n) => {
          dirVal = n
          setVal(n)
        },
      }),
    )
  }
  await withMountedRoot(e(DirHarness), async ({ host }) => {
    const browseBtn = host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    assert.equal(browseBtn.disabled, false)
    await actClick(browseBtn)
    await waitForCondition(
      () => listCalls.length > 0 && host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work',
    )
    assert.equal(listCalls[0]?.nodeId, 'gpu-1')
    const confirmBtn = host.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!
    assert.equal(confirmBtn.disabled, false)
    await actClick(confirmBtn)
    assert.equal(dirVal, '/srv/work')
  })

  // File mode
  listCalls.length = 0
  let fileVal: SchemaFieldDraftValue = ''
  function FileHarness() {
    const [val, setVal] = React.useState<SchemaFieldDraftValue>('')
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(SchemaFieldControl, {
        spec: { kind: 'file', nodeId: 'gpu-1' },
        inline: true,
        ariaLabel: 'secret-key-file',
        value: val,
        onChange: (n) => {
          fileVal = n
          setVal(n)
        },
      }),
    )
  }
  await withMountedRoot(e(FileHarness), async ({ host }) => {
    const browseBtn = host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    assert.equal(browseBtn.disabled, false)
    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('secret.key') === true)
    assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', path: undefined, includeFiles: true })
    await actClick(host.querySelector('.helmx-list-row-actions button'))
    assert.equal(fileVal, '/srv/work/secret.key')
  })
})

test('buildResourceSelectOptions preserves unset option and unknown current value across catalogs', () => {
  const options = buildResourceSelectOptions([{ id: 'n1', label: 'Node 1' }], 'stale-node', {
    allowUnset: true, unsetLabel: 'Default', missingLabel: (id) => `${id} (missing)`,
  })
  assert.deepEqual(options.map((o) => ({ value: o.value, label: o.label })), [
    { value: '', label: 'Default' },
    { value: 'stale-node', label: 'stale-node (missing)' },
    { value: 'n1', label: 'Node 1' },
  ])
})
