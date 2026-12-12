import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import {
  PLUGIN_CLIENT_SHARED_EXPORTS,
  type HostModelsSlice,
  type HostNodesSlice,
  type HostProfilesSlice,
} from '@helmx/protocol'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  actType,
  makeStubHostPort,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

const ALL_KINDS_SCHEMA = {
  type: 'object',
  required: ['title', 'env', 'count'],
  properties: {
    title: { type: 'string', title: 'Task Title', description: 'Short summary' },
    ratio: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
    count: { type: 'integer', minimum: 1, maximum: 10 },
    dryRun: { type: 'boolean', default: false, description: 'Preview without executing' },
    env: { type: 'string', enum: ['staging', 'prod'] },
    level: { enum: [1, 2, 3], default: 2 },
    scopes: {
      type: 'array',
      items: { type: 'string', enum: ['lint', 'test', 'build'] },
      minItems: 1,
      maxItems: 2,
      default: ['test'],
    },
    paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
    model: { type: 'string', format: 'model' },
    node: { type: 'string', format: 'node', default: 'local' },
    profile: { type: 'string', format: 'profile' },
    repoDir: { type: 'string', format: 'directory' },
    configFile: { type: 'string', format: 'file' },
    extra: { type: 'object', description: 'Arbitrary JSON object' },
  },
}

test('schema-form exports are locked in PLUGIN_CLIENT_SHARED_EXPORTS and shared with pure entry', () => {
  const runtimeSymbols = [
    'SchemaForm', 'SCHEMA_FORM_ENUM_UNSET_VALUE', 'allowsUnsetChoice', 'toSchemaFieldSpec',
    'resolveSchemaFieldPlaceholder', 'resolveSchemaFormCopy', 'mergeSchemaFormCopy',
    'extractSchemaFormFields', 'buildSchemaFormInitialState', 'buildSchemaFormInitialValues',
    'validateAndBuildSchemaFormPayload', 'serializeSchemaFormValuesToJson', 'hydrateSchemaFormValuesFromJson',
  ] as const
  for (const name of runtimeSymbols) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name))
    assert.ok((SDK as Record<string, unknown>)[name] !== undefined)
  }
  for (const pureName of runtimeSymbols.filter((n) => n !== 'SchemaForm')) {
    assert.ok((SDK as Record<string, unknown>)[pureName] === (PureSDK as Record<string, unknown>)[pureName])
  }
})

test('extractSchemaFormFields: classifies all 13 kinds and rejects invalid schemas and prototype keys', () => {
  const extracted = SDK.extractSchemaFormFields(ALL_KINDS_SCHEMA)
  assert.equal(extracted.supported, true)
  assert.deepEqual(extracted.fields.map((f) => [f.key, f.kind]), [
    ['title', 'string'], ['ratio', 'number'], ['count', 'integer'], ['dryRun', 'boolean'],
    ['env', 'enum'], ['level', 'enum'], ['scopes', 'multi-enum'], ['paths', 'string-list'],
    ['model', 'model'], ['node', 'node'], ['profile', 'profile'], ['repoDir', 'directory'],
    ['configFile', 'file'], ['extra', 'json'],
  ])
  assert.deepEqual(
    SDK.toSchemaFieldSpec(extracted.fields.find((f) => f.key === 'repoDir')!, undefined, 'gpu-1'),
    { kind: 'directory', nodeId: 'gpu-1' },
  )
  assert.deepEqual(
    SDK.toSchemaFieldSpec(extracted.fields.find((f) => f.key === 'configFile')!, undefined, 'gpu-1'),
    { kind: 'file', nodeId: 'gpu-1' },
  )

  for (const bad of [
    undefined, null, 'object', [], {}, { type: 'string', properties: { a: { type: 'string' } } },
    { properties: { a: { type: 'string' } } }, { type: 'object' }, { type: 'object', properties: {} },
    { type: 'object', properties: { broken: 'not-a-schema' } },
  ]) {
    const res = SDK.extractSchemaFormFields(bad)
    assert.equal(res.supported, false)
    assert.deepEqual(res.fields, [])
  }

  const protoSchema = JSON.parse(
    '{"type":"object","properties":{' +
      '"__proto__":{"type":"string"},"constructor":{"type":"string"},' +
      '"prototype":{"type":"string"},"safe":{"type":"string"}}}',
  ) as Record<string, unknown>
  assert.deepEqual(SDK.extractSchemaFormFields(protoSchema).fields.map((f) => f.key), ['safe'])
})

test('buildSchemaFormInitialValues & validateAndBuildSchemaFormPayload: defaults & JSON round-trip', () => {
  const { fields } = SDK.extractSchemaFormFields(ALL_KINDS_SCHEMA)
  const defaults = SDK.buildSchemaFormInitialValues(fields)
  assert.equal(defaults['title'], '')
  assert.equal(defaults['ratio'], '0.5')
  assert.equal(defaults['dryRun'], false)
  assert.equal(defaults['level'], 'opt:1')
  assert.deepEqual(defaults['scopes'], ['test'])
  assert.equal(defaults['node'], 'local')

  const seeded = SDK.buildSchemaFormInitialValues(fields, {
    title: 'Deploy v2', count: 3, dryRun: true, env: 'prod', level: 3, scopes: ['lint', 'build'],
    paths: ['src', 'tests'], repoDir: '/srv/repo', configFile: '/srv/repo/app.toml', extra: { owner: 'ops' },
  })
  assert.equal(seeded['title'], 'Deploy v2')
  assert.equal(seeded['count'], '3')
  assert.equal(seeded['dryRun'], true)
  assert.equal(seeded['env'], 'opt:1')
  assert.equal(seeded['level'], 'opt:2')
  assert.deepEqual(seeded['scopes'], ['lint', 'build'])
  assert.equal(seeded['extra'], '{"owner":"ops"}')

  const valid = SDK.validateAndBuildSchemaFormPayload(fields, seeded, 'en')
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.deepEqual(valid.payload, {
      title: 'Deploy v2', ratio: 0.5, count: 3, dryRun: true, env: 'prod', level: 3,
      scopes: ['lint', 'build'], paths: ['src', 'tests'], node: 'local',
      repoDir: '/srv/repo', configFile: '/srv/repo/app.toml', extra: { owner: 'ops' },
    })
  }

  const invalidValues: Record<string, SDK.SchemaFieldDraftValue> = {
    ...defaults, title: '', ratio: '2.5', count: '1.5', env: '',
    scopes: ['lint', 'test', 'build'], paths: ['a', 'b', 'c', 'd'], extra: '{bad json}',
  }
  const errEn = SDK.validateAndBuildSchemaFormPayload(fields, invalidValues, 'en')
  assert.equal(errEn.ok, false)
  if (!errEn.ok) {
    assert.match(errEn.fieldErrors['title'] ?? '', /Task Title is required/)
    assert.match(errEn.fieldErrors['ratio'] ?? '', /between 0 and 1/)
    assert.match(errEn.fieldErrors['count'] ?? '', /must be an integer/)
    assert.match(errEn.fieldErrors['env'] ?? '', /env is required/)
    assert.match(errEn.fieldErrors['scopes'] ?? '', /at most 2 items/)
    assert.match(errEn.fieldErrors['paths'] ?? '', /at most 3 items/)
    assert.match(errEn.fieldErrors['extra'] ?? '', /Invalid JSON/)
    assert.match(errEn.summary, /7 fields invalid/)
  }

  const errZh = SDK.validateAndBuildSchemaFormPayload(fields, invalidValues, 'zh-CN')
  assert.equal(errZh.ok, false)
  if (!errZh.ok) {
    assert.match(errZh.fieldErrors['title'] ?? '', /必填项/)
    assert.match(errZh.fieldErrors['ratio'] ?? '', /介于 0 和 1 之间/)
    assert.match(errZh.fieldErrors['count'] ?? '', /必须为整数/)
    assert.match(errZh.fieldErrors['scopes'] ?? '', /最多允许 2 项/)
    assert.match(errZh.fieldErrors['extra'] ?? '', /JSON 无效/)
    assert.match(errZh.summary, /有 7 个字段校验未通过/)
  }

  const boundsFields = SDK.extractSchemaFormFields({
    type: 'object',
    properties: {
      minOnly: { type: 'number', minimum: 5 },
      maxOnly: { type: 'number', maximum: 10 },
      tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
    },
  }).fields
  const boundsErr = SDK.validateAndBuildSchemaFormPayload(
    boundsFields,
    { minOnly: '2', maxOnly: '20', tags: [] },
    'en',
    { touched: { tags: true } },
  )
  assert.equal(boundsErr.ok, false)
  if (!boundsErr.ok) {
    assert.match(boundsErr.fieldErrors['minOnly'] ?? '', />= 5/)
    assert.match(boundsErr.fieldErrors['maxOnly'] ?? '', /<= 10/)
    assert.match(boundsErr.fieldErrors['tags'] ?? '', /at least 1 item$/)
  }

  const hydrated = SDK.hydrateSchemaFormValuesFromJson(fields, SDK.serializeSchemaFormValuesToJson(fields, seeded))
  assert.equal(hydrated.ok, true)
  if (hydrated.ok) {
    assert.equal(hydrated.values['title'], 'Deploy v2')
    assert.equal(hydrated.values['env'], 'opt:1')
    assert.equal(hydrated.values['level'], 'opt:2')
    assert.equal(hydrated.values['count'], '3')
  }
})

test('SchemaForm: SSR safe outside provider and DOM interactive with errors, disabled, browseNodeId', async () => {
  const { fields } = SDK.extractSchemaFormFields(ALL_KINDS_SCHEMA)
  const initialValues = SDK.buildSchemaFormInitialValues(fields)

  const html = renderToString(
    e(SDK.SchemaForm, {
      fields,
      values: initialValues,
      onFieldChange: () => {},
      fieldErrors: { title: 'Task Title is required' },
      locale: 'en',
    }),
  )
  assert.match(html, /Task Title/)
  assert.match(html, /Task Title is required/)
  assert.match(html, /role="combobox"/)

  const listCalls: Array<{ nodeId: string; includeFiles?: boolean }> = []
  const stableNodes: HostNodesSlice = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: true },
  ]
  const stableProfiles: HostProfilesSlice = [{ id: 'ops', name: 'Ops' }]
  const stableModels: HostModelsSlice = {
    models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off'] }],
  }
  const port = makeStubHostPort({
    getLocale: () => 'zh-CN',
    getModels: () => stableModels,
    subscribeModels: () => () => {},
    getNodes: () => stableNodes,
    getProfiles: () => stableProfiles,
    subscribeProfiles: () => () => {},
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, includeFiles: opts?.includeFiles })
      return {
        nodeId, platform: 'posix' as const, home: '/srv/work', path: opts?.path ?? '/srv/work', parent: '/srv',
        entries: [{ name: 'app.toml', path: '/srv/work/app.toml', kind: 'file' as const }], truncated: false,
      }
    },
  })

  const edits: Array<{ key: string; value: SDK.SchemaFieldDraftValue }> = []
  function Harness({ disabled = false }: { disabled?: boolean }) {
    const [vals, setVals] = React.useState(initialValues)
    return e(
      SDK.PluginClientHostContext.Provider,
      { value: port },
      e(SDK.SchemaForm, {
        fields, values: vals, disabled, inline: true, browseNodeId: 'gpu-1', locale: 'zh-CN',
        fieldErrors: { count: '“count” 为必填项' },
        onFieldChange: (key, value) => { edits.push({ key, value }); setVals((prev) => ({ ...prev, [key]: value })) },
      }),
    )
  }

  await withMountedRoot(e(Harness), async ({ host, rerender }) => {
    assert.equal(host.querySelectorAll('select:not([aria-hidden="true"])').length, 0)
    assert.ok(host.querySelectorAll('button[role="combobox"]').length >= 4)
    assert.match(host.textContent ?? '', /“count” 为必填项/)

    const titleInput = host.querySelector<HTMLInputElement>('input[type="text"]')!
    await actType(titleInput, 'Release check')
    assert.deepEqual(edits[0], { key: 'title', value: 'Release check' })

    const browseButtons = [...host.querySelectorAll<HTMLButtonElement>('button.cwd-picker-trigger')]
    assert.equal(browseButtons.length, 2)
    await actClick(browseButtons[1])
    await waitForCondition(() => listCalls.length > 0)
    assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', includeFiles: true })

    await rerender(e(Harness, { disabled: true }))
    assert.equal(titleInput.disabled, true)
    assert.equal(browseButtons[0]!.disabled, true)
  })
})

test('SchemaForm onSubmit: renders <form>, Mod+Enter with IME guard, auto-focuses first invalid', async () => {
  const extracted = SDK.extractSchemaFormFields({
    type: 'object',
    required: ['name', 'count'],
    properties: { name: { type: 'string', title: 'Name' }, count: { type: 'integer', title: 'Count', minimum: 1 } },
  })
  assert.equal(extracted.supported, true)
  let submitCount = 0

  function FormHarness({ disabled = false }: { disabled?: boolean }) {
    const [values, setValues] = React.useState<Record<string, SDK.SchemaFieldDraftValue>>({ name: 'ok', count: '' })
    const [errors, setErrors] = React.useState<Record<string, string | undefined>>({})
    return e(SDK.SchemaForm, {
      id: 'demo-schema-form', fields: extracted.fields, values, fieldErrors: errors, disabled,
      onFieldChange: (k, v) => setValues((prev) => ({ ...prev, [k]: v })),
      onSubmit: () => {
        submitCount += 1
        const res = SDK.validateAndBuildSchemaFormPayload(extracted.fields, values)
        setErrors(res.ok ? {} : res.fieldErrors)
      },
    })
  }

  await withMountedRoot(e(FormHarness), async ({ host, rerender }) => {
    const form = host.querySelector<HTMLFormElement>('form#demo-schema-form')!
    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    const countInput = host.querySelector<HTMLInputElement>('input[aria-label="Count"]')!
    assert.ok(form && nameInput && countInput)

    await actRender(() => {
      nameInput.focus()
      nameInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      )
      nameInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, keyCode: 229, bubbles: true, cancelable: true }),
      )
    })
    assert.equal(submitCount, 0)

    await actKey(nameInput, 'Enter', { ctrlKey: true })
    assert.equal(submitCount, 1)
    assert.ok(document.activeElement === countInput)

    nameInput.focus()
    await actEvent(form, new Event('submit', { bubbles: true, cancelable: true }))
    assert.equal(submitCount, 2)
    assert.ok(document.activeElement === countInput)

    await rerender(e(FormHarness, { disabled: true }))
    await actEvent(form, new Event('submit', { bubbles: true, cancelable: true }))
    await actKey(nameInput, 'Enter', { metaKey: true })
    assert.equal(submitCount, 2)
  })
})
