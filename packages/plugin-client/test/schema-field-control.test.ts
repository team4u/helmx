import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test, vi } from 'vitest'
import type { HostModelsSlice, HostNodesSlice, HostProfilesSlice } from '@helmx/protocol'
import { createReactivePort } from '@helmx/test-kit'
import {
  SchemaFieldControl, appendMissingSelectReference, buildEnumSelectOptions, cleanStringListValues,
  resolveModelPickerCopy, resolveSchemaFieldCopy, type SchemaFieldDraftValue, type SchemaFieldSpec,
} from '../src/index.js'
import { buildResourceSelectOptions } from '../src/ui/schema-field-model.js'
import {
  STABLE_NODES, actClick, actKey, actRender, actType, e, makeDirListing, makeStubHostPort, mustQuery,
  resetHappyDom, waitForCondition, withHost, withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('schema-field-model & SSR: bilingual copy, string-list cleaning, missing refs, SSR outside host, ariaLabel', () => {
  const [zhPicker, enPicker] = [resolveModelPickerCopy('zh-CN'), resolveModelPickerCopy('en')]
  assert.deepEqual([zhPicker.searchPlaceholder, enPicker.searchPlaceholder], ['搜索模型…', 'Search models…'])
  const [zhField, enField] = [resolveSchemaFieldCopy('zh-CN'), resolveSchemaFieldCopy('en')]
  assert.ok(zhField.unsetOption === '未设置' && enField.unsetOption === 'Not set' && zhField.modelPicker === zhPicker)
  assert.deepEqual(cleanStringListValues(['  alpha  ', '', '   ', 'beta']), ['alpha', 'beta'])
  assert.deepEqual(cleanStringListValues(' one \r\n\r\n two \n '), ['one', 'two'])
  assert.deepEqual(
    buildEnumSelectOptions([{ value: 'fast', label: 'fast' }], ['fast', 'legacy'], enField, { allowUnset: true, unsetValue: '__unset__', unsetLabel: '(unset)' }),
    [{ value: '__unset__', label: '(unset)' }, { value: 'fast', label: 'fast' }, { value: 'legacy', label: 'legacy (not found)' }],
  )
  const extra = [{ value: 'a', label: 'a' }]
  appendMissingSelectReference(extra, '  ', zhField.referenceNotFound)
  assert.equal(extra.length, 1)
  appendMissingSelectReference(extra, 'ghost', zhField.referenceNotFound)
  assert.deepEqual(extra[1], { value: 'ghost', label: 'ghost（不存在）' })
  assert.deepEqual(
    buildResourceSelectOptions([{ id: 'n1', label: 'Node 1' }], 'stale-node', { allowUnset: true, unsetLabel: 'Default', missingLabel: (id) => `${id} (missing)` })
      .map(({ value, label }) => ({ value, label })),
    [{ value: '', label: 'Default' }, { value: 'stale-node', label: 'stale-node (missing)' }, { value: 'n1', label: 'Node 1' }],
  )

  const specs: SchemaFieldSpec[] = [
    { kind: 'boolean' }, { kind: 'select', options: [{ value: 'a', label: 'A' }], allowUnset: true },
    { kind: 'multi-select', options: [{ value: 'x', label: 'X' }] }, { kind: 'string-list', rows: 2 },
    { kind: 'number', minimum: 1, maximum: 10, integer: true }, { kind: 'model' }, { kind: 'node' },
    { kind: 'profile' }, { kind: 'directory' }, { kind: 'text', secret: true },
  ]
  for (const spec of specs) {
    const value = spec.kind === 'boolean' ? false : spec.kind === 'multi-select' || spec.kind === 'string-list' ? [] : ''
    assert.ok(renderToString(e(SchemaFieldControl, { spec, value, locale: 'zh-CN', ariaLabel: spec.kind, onChange: () => {} })).length > 0)
  }
  const ariaCases: Array<[SchemaFieldSpec, SchemaFieldDraftValue, string, RegExp]> = [
    [{ kind: 'text' }, '', 'API Base URL', /<input[^>]*aria-label="API Base URL"/],
    [{ kind: 'number', integer: true }, '5', 'Max Retries', /<input[^>]*type="number"[^>]*aria-label="Max Retries"|<input[^>]*aria-label="Max Retries"[^>]*type="number"/],
    [{ kind: 'string-list' }, ['a'], 'Allowed Paths', /<textarea[^>]*aria-label="Allowed Paths"/],
    [{ kind: 'boolean' }, true, 'Enable Telemetry', /role="switch"[^>]*aria-label="Enable Telemetry"/],
  ]
  for (const [spec, value, ariaLabel, re] of ariaCases) {
    assert.match(renderToString(e(SchemaFieldControl, { spec, value, ariaLabel, onChange: () => {} })), re)
  }
})

test('SchemaFieldControl: renders all 9 kinds, preserves blank number, and isolates catalog updates', async () => {
  const nodesPort = createReactivePort<HostNodesSlice>([{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: false }])
  const profilesPort = createReactivePort<HostProfilesSlice>([{ id: 'coder', name: 'Coder' }])
  const models: HostModelsSlice = { models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] }] }
  const port = makeStubHostPort({
    getModels: () => models, subscribeModels: () => () => {},
    getNodes: () => nodesPort.get(), subscribeNodes: (fn: () => void) => nodesPort.subscribe(fn),
    getProfiles: () => profilesPort.get(), subscribeProfiles: (fn: () => void) => profilesPort.subscribe(fn),
  })
  const changes: Array<{ kind: string; value: SchemaFieldDraftValue }> = []
  let textRenderCount = 0
  const TrackedText = React.memo((props: { value: SchemaFieldDraftValue; onChange: (next: SchemaFieldDraftValue) => void }) => {
    textRenderCount += 1
    return e(SchemaFieldControl, { spec: { kind: 'text' }, value: props.value, ariaLabel: 'text-field', onChange: props.onChange })
  })
  const staticControls: Array<[SchemaFieldSpec, SchemaFieldDraftValue, string, boolean?]> = [
    [{ kind: 'boolean' }, true, 'bool-field'],
    [{ kind: 'select', options: [{ value: 'fast', label: 'fast' }], allowUnset: true, unsetValue: '__unset__' }, 'legacy', 'select-field', true],
    [{ kind: 'multi-select', options: [{ value: 'lint', label: 'lint' }, { value: 'test', label: 'test' }] }, ['lint'], 'multi-field', true],
    [{ kind: 'string-list', rows: 2 }, ['a', 'b'], 'list-field'],
    [{ kind: 'model' }, 'openai/gpt-5', 'model-field'],
    [{ kind: 'node' }, 'gone-node', 'node-field', true],
    [{ kind: 'profile' }, 'coder', 'profile-field', true],
  ]
  function Harness() {
    const [numVal, setNumVal] = React.useState<SchemaFieldDraftValue>('5')
    const [textVal, setTextVal] = React.useState<SchemaFieldDraftValue>('hello')
    const handleText = React.useCallback((next: SchemaFieldDraftValue) => { setTextVal(next); changes.push({ kind: 'text', value: next }) }, [])
    return withHost(port, e('div', null,
      ...staticControls.map(([spec, value, ariaLabel, inline]) =>
        e(SchemaFieldControl, { key: ariaLabel, spec, value, ariaLabel, inline, onChange: (v) => changes.push({ kind: spec.kind, value: v }) })),
      e(SchemaFieldControl, { spec: { kind: 'number', minimum: 1, maximum: 10, integer: true }, value: numVal, ariaLabel: 'number-field', onChange: (v) => { setNumVal(v); changes.push({ kind: 'number', value: v }) } }),
      e(TrackedText, { value: textVal, onChange: handleText }),
    ))
  }
  await withMountedRoot(e(Harness), async ({ host }) => {
    const numInput = mustQuery<HTMLInputElement>(host, 'input[type="number"]')
    assert.equal(numInput.value, '5')
    await actType(numInput, '')
    assert.equal(numInput.value, '')
    assert.deepEqual(changes.at(-1), { kind: 'number', value: '' })

    const textarea = mustQuery<HTMLTextAreaElement>(host, 'textarea')
    assert.equal(textarea.value, 'a\nb')
    await actType(textarea, 'x\n  y  \n')
    assert.deepEqual(changes.at(-1), { kind: 'string-list', value: ['x', '  y  ', ''] })
    assert.match(host.querySelector('button[aria-label="node-field"]')?.textContent ?? '', /gone-node \(not found\)/)
    assert.match(host.querySelector('button[aria-label="select-field"]')?.textContent ?? '', /legacy \(not found\)/)

    const baseline = textRenderCount
    await actRender(() => {
      nodesPort.set((prev) => [...prev, { id: 'edge-2', kind: 'byom', online: true }])
      profilesPort.set((prev) => [...prev, { id: 'ops', name: 'Ops' }])
    })
    assert.equal(textRenderCount, baseline)
  })
})

test('SchemaFieldControl: kind="directory" & kind="file" browse remote node and update value', async () => {
  const ssrHtml = renderToString(e(SchemaFieldControl, { spec: { kind: 'file', nodeId: 'gpu-1' }, value: '/srv/work/config.json', ariaLabel: 'config-file', onChange: () => {} }))
  assert.ok(/config-file/.test(ssrHtml) && /Browse file/.test(ssrHtml))

  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const port = makeStubHostPort({
    getNodes: () => STABLE_NODES,
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      return makeDirListing(opts?.path ?? '/srv/work', [
        { name: 'repo', path: '/srv/work/repo', kind: 'directory' },
        { name: 'secret.key', path: '/srv/work/secret.key', kind: 'file' },
      ], { nodeId, home: '/srv/work' })
    },
  })
  function BrowseHarness({ spec, browseNodeId, ariaLabel, onPick }: {
    spec: SchemaFieldSpec; browseNodeId?: string; ariaLabel: string; onPick: (v: SchemaFieldDraftValue) => void
  }) {
    const [val, setVal] = React.useState<SchemaFieldDraftValue>('')
    return withHost(port, e(SchemaFieldControl, { spec, browseNodeId, inline: true, ariaLabel, value: val, onChange: (n) => { onPick(n); setVal(n) } }))
  }

  let dirVal: SchemaFieldDraftValue = ''
  await withMountedRoot(e(BrowseHarness, { spec: { kind: 'directory' }, browseNodeId: 'gpu-1', ariaLabel: 'repo-dir', onPick: (v) => { dirVal = v } }), async ({ host }) => {
    const browseBtn = mustQuery<HTMLButtonElement>(host, 'button.cwd-picker-trigger')
    assert.equal(browseBtn.disabled, false)
    await actClick(browseBtn)
    await waitForCondition(() => listCalls.length > 0 && host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work')
    assert.equal(listCalls[0]?.nodeId, 'gpu-1')
    const confirmBtn = mustQuery<HTMLButtonElement>(host, '.dir-picker-footer-actions button.btn-primary')
    assert.equal(confirmBtn.disabled, false)
    await actClick(confirmBtn)
    assert.equal(dirVal, '/srv/work')
  })

  listCalls.length = 0
  let fileVal: SchemaFieldDraftValue = ''
  await withMountedRoot(e(BrowseHarness, { spec: { kind: 'file', nodeId: 'gpu-1' }, ariaLabel: 'secret-key-file', onPick: (v) => { fileVal = v } }), async ({ host }) => {
    const browseBtn = mustQuery<HTMLButtonElement>(host, 'button.cwd-picker-trigger')
    assert.equal(browseBtn.disabled, false)
    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('secret.key') === true)
    assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', path: undefined, includeFiles: true })
    await actClick(host.querySelector('.helmx-list-row-actions button'))
    assert.equal(fileVal, '/srv/work/secret.key')
  })
})

test('timezone field searches IANA options and falls back to UTC and the saved identifier', async () => {
  const spec = { kind: 'timezone', allowUnset: true } as const
  const widget = (value: string, onChange: (next: SchemaFieldDraftValue) => void) => e(SchemaFieldControl, {
    spec, value, onChange, ariaLabel: 'Time zone', inline: true, locale: 'en',
  })
  const catalog = vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue([
    'UTC', 'America/New_York', 'Asia/Shanghai', 'Asia/Tokyo', 'Europe/Paris',
  ])
  const changes: SchemaFieldDraftValue[] = []
  const collect = (value: SchemaFieldDraftValue) => { changes.push(value) }
  try {
    await withMountedRoot(widget('America/New_York', collect), async ({ host }) => {
      await actClick(mustQuery(host, 'button[aria-label="Time zone"]'))
      const search = mustQuery<HTMLInputElement>(host, '.helmx-select-search input')
      await actType(search, 'tokyo')
      assert.deepEqual([...host.querySelectorAll('[role="option"]')].map((option) => option.textContent), ['Asia/Tokyo'])
      await actKey(search, 'ArrowDown')
      await actKey(search, 'Enter')
      assert.deepEqual(changes, ['Asia/Tokyo'])
    })
  } finally {
    catalog.mockRestore()
  }
  vi.stubGlobal('Intl', Object.create(Intl, { supportedValuesOf: { value: undefined } }))
  try {
    await withMountedRoot(widget('US/Eastern', collect), async ({ host }) => {
      const trigger = mustQuery(host, 'button[aria-label="Time zone"]')
      assert.equal(trigger.textContent, 'US/Eastern')
      await actClick(trigger)
      const options = [...host.querySelectorAll('[role="option"]')]
      assert.deepEqual(options.map((option) => option.textContent), ['Not set', 'US/Eastern', 'UTC'])
      await actClick(options[0])
      assert.deepEqual(changes, ['Asia/Tokyo', ''])
    })
  } finally {
    vi.unstubAllGlobals()
  }
})
