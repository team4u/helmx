import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, type HostModelsSlice, type HostProfilesSlice } from '@helmx/protocol'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'
import {
  STABLE_NODES, actClick, actEvent, actKey, actRender, actType, e, makeDirListing,
  makeStubHostPort, mustQuery, resetHappyDom, waitForCondition, withHost, withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

function draftForm(initial: SDK.SchemaFormValues, props: Omit<SDK.SchemaFormProps, 'values' | 'onFieldChange'>) {
  let current = initial
  const edits: Array<{ key: string; value: SDK.SchemaFormDraftValue | undefined }> = []
  function Form({ disabled = false }: { disabled?: boolean }) {
    const [values, setValues] = React.useState(initial)
    current = values
    return e(SDK.SchemaForm, { ...props, values, disabled, onFieldChange: (key, value) => {
      edits.push({ key, value })
      if (value !== undefined) setValues(prev => ({ ...prev, [key]: value }))
    } })
  }
  return { Form, edits, values: () => current }
}

const ALL_KINDS_SCHEMA = {
  type: 'object', required: ['title', 'env', 'count'],
  properties: {
    title: { type: 'string', title: 'Task Title', description: 'Short summary' },
    ratio: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
    count: { type: 'integer', minimum: 1, maximum: 10 },
    dryRun: { type: 'boolean', default: false, description: 'Preview without executing' },
    env: { type: 'string', enum: ['staging', 'prod'] }, level: { enum: [1, 2, 3], default: 2 },
    scopes: { type: 'array', items: { type: 'string', enum: ['lint', 'test', 'build'] }, minItems: 1, maxItems: 2, default: ['test'] },
    paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
    model: { type: 'string', format: 'model' }, node: { type: 'string', format: 'node', default: 'local' },
    profile: { type: 'string', format: 'profile' }, repoDir: { type: 'string', format: 'directory' },
    configFile: { type: 'string', format: 'file' }, extra: { type: 'object', description: 'Arbitrary JSON object' },
  },
}

test('schema-form exports, field extraction (13 kinds + invalid + proto guard), defaults, validation, JSON round-trip', () => {
  const syms = [
    'SchemaForm', 'SCHEMA_FORM_ENUM_UNSET_VALUE', 'allowsUnsetChoice', 'toSchemaFieldSpec',
    'resolveSchemaFieldPlaceholder', 'resolveSchemaFormCopy', 'mergeSchemaFormCopy',
    'extractSchemaFormFields', 'buildSchemaFormInitialState', 'buildSchemaFormInitialValues',
    'validateAndBuildSchemaFormPayload', 'serializeSchemaFormValuesToJson', 'hydrateSchemaFormValuesFromJson',
  ] as const
  for (const name of syms) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name) && (SDK as Record<string, unknown>)[name] !== undefined)
    if (name !== 'SchemaForm') assert.ok((SDK as Record<string, unknown>)[name] === (PureSDK as Record<string, unknown>)[name])
  }

  const extracted = SDK.extractSchemaFormFields(ALL_KINDS_SCHEMA)
  assert.equal(extracted.supported, true)
  assert.deepEqual(extracted.fields.map((f) => [f.key, f.kind]), [
    ['title', 'string'], ['ratio', 'number'], ['count', 'integer'], ['dryRun', 'boolean'],
    ['env', 'enum'], ['level', 'enum'], ['scopes', 'multi-enum'], ['paths', 'string-list'],
    ['model', 'model'], ['node', 'node'], ['profile', 'profile'], ['repoDir', 'directory'],
    ['configFile', 'file'], ['extra', 'json'],
  ])
  for (const [key, kind] of [['repoDir', 'directory'], ['configFile', 'file']] as const) {
    assert.deepEqual(SDK.toSchemaFieldSpec(extracted.fields.find((f) => f.key === key)!, undefined, 'gpu-1'), { kind, nodeId: 'gpu-1' })
  }
  for (const bad of [
    undefined, null, 'object', [], {}, { type: 'string', properties: { a: { type: 'string' } } },
    { properties: { a: { type: 'string' } } }, { type: 'object' }, { type: 'object', properties: {} },
    { type: 'object', properties: { broken: 'not-a-schema' } },
  ]) assert.deepEqual(SDK.extractSchemaFormFields(bad), { supported: false, fields: [] })
  const protoSchema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"},"prototype":{"type":"string"},"safe":{"type":"string"}}}')
  assert.deepEqual(SDK.extractSchemaFormFields(protoSchema).fields.map((f) => f.key), ['safe'])

  const { fields } = extracted
  const defaults = SDK.buildSchemaFormInitialValues(fields)
  assert.deepEqual([defaults['title'], defaults['ratio'], defaults['dryRun'], defaults['level'], defaults['scopes'], defaults['node']],
    ['', '0.5', false, 'opt:1', ['test'], 'local'])

  const seeded = SDK.buildSchemaFormInitialValues(fields, {
    title: 'Deploy v2', count: 3, dryRun: true, env: 'prod', level: 3, scopes: ['lint', 'build'],
    paths: ['src', 'tests'], repoDir: '/srv/repo', configFile: '/srv/repo/app.toml', extra: { owner: 'ops' },
  })
  assert.deepEqual([seeded['title'], seeded['count'], seeded['dryRun'], seeded['env'], seeded['level'], seeded['scopes'], seeded['extra']],
    ['Deploy v2', '3', true, 'opt:1', 'opt:2', ['lint', 'build'], '{"owner":"ops"}'])

  const valid = SDK.validateAndBuildSchemaFormPayload(fields, seeded, 'en')
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.deepEqual(valid.payload, {
      title: 'Deploy v2', ratio: 0.5, count: 3, dryRun: true, env: 'prod', level: 3, scopes: ['lint', 'build'],
      paths: ['src', 'tests'], node: 'local', repoDir: '/srv/repo', configFile: '/srv/repo/app.toml', extra: { owner: 'ops' },
    })
  }

  const invalidValues: SDK.SchemaFormValues = {
    ...defaults, title: '', ratio: '2.5', count: '1.5', env: '',
    scopes: ['lint', 'test', 'build'], paths: ['a', 'b', 'c', 'd'], extra: '{bad json}',
  }
  const errEn = SDK.validateAndBuildSchemaFormPayload(fields, invalidValues, 'en')
  assert.equal(errEn.ok, false)
  if (!errEn.ok) {
    for (const [k, re] of [
      ['title', /Task Title is required/], ['ratio', /between 0 and 1/], ['count', /must be an integer/],
      ['env', /env is required/], ['scopes', /at most 2 items/], ['paths', /at most 3 items/], ['extra', /Invalid JSON/],
    ] as const) assert.match(errEn.fieldErrors[k] ?? '', re)
    assert.match(errEn.summary, /7 fields invalid/)
  }
  const errZh = SDK.validateAndBuildSchemaFormPayload(fields, invalidValues, 'zh-CN')
  assert.equal(errZh.ok, false)
  if (!errZh.ok) {
    for (const [k, re] of [
      ['title', /必填项/], ['ratio', /介于 0 和 1 之间/], ['count', /必须为整数/], ['scopes', /最多允许 2 项/], ['extra', /JSON 无效/],
    ] as const) assert.match(errZh.fieldErrors[k] ?? '', re)
    assert.match(errZh.summary, /有 7 个字段校验未通过/)
  }

  const boundsFields = SDK.extractSchemaFormFields({
    type: 'object', properties: { minOnly: { type: 'number', minimum: 5 }, maxOnly: { type: 'number', maximum: 10 }, tags: { type: 'array', items: { type: 'string' }, minItems: 1 } },
  }).fields
  const boundsErr = SDK.validateAndBuildSchemaFormPayload(boundsFields, { minOnly: '2', maxOnly: '20', tags: [] }, 'en', { touched: { tags: true } })
  assert.equal(boundsErr.ok, false)
  if (!boundsErr.ok) {
    assert.match(boundsErr.fieldErrors['minOnly'] ?? '', />= 5/)
    assert.match(boundsErr.fieldErrors['maxOnly'] ?? '', /<= 10/)
    assert.match(boundsErr.fieldErrors['tags'] ?? '', /at least 1 item$/)
  }
  const hydrated = SDK.hydrateSchemaFormValuesFromJson(fields, SDK.serializeSchemaFormValuesToJson(fields, seeded))
  assert.equal(hydrated.ok, true)
  if (hydrated.ok) assert.deepEqual([hydrated.values['title'], hydrated.values['env'], hydrated.values['level'], hydrated.values['count']], ['Deploy v2', 'opt:1', 'opt:2', '3'])
})

test('SchemaForm: SSR safe outside provider and DOM interactive with errors, disabled, browseNodeId', async () => {
  const { fields } = SDK.extractSchemaFormFields(ALL_KINDS_SCHEMA)
  const initialValues = SDK.buildSchemaFormInitialValues(fields)
  const html = renderToString(e(SDK.SchemaForm, {
    fields, values: initialValues, onFieldChange: () => {}, fieldErrors: { title: 'Task Title is required' }, locale: 'en',
  }))
  for (const pat of [/Task Title/, /Task Title is required/, /role="combobox"/]) assert.match(html, pat)

  const listCalls: Array<{ nodeId: string; includeFiles?: boolean }> = []
  const stableProfiles: HostProfilesSlice = [{ id: 'ops', name: 'Ops' }]
  const stableModels: HostModelsSlice = { models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off'] }] }
  const port = makeStubHostPort({
    getLocale: () => 'zh-CN', getModels: () => stableModels, subscribeModels: () => () => {},
    getNodes: () => STABLE_NODES, getProfiles: () => stableProfiles, subscribeProfiles: () => () => {},
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, includeFiles: opts?.includeFiles })
      return makeDirListing(opts?.path ?? '/srv/work', [{ name: 'app.toml', path: '/srv/work/app.toml', kind: 'file' }], { nodeId, home: '/srv/work' })
    },
  })
  const { Form, edits } = draftForm(initialValues, {
    fields, inline: true, browseNodeId: 'gpu-1', locale: 'zh-CN', fieldErrors: { count: '“count” 为必填项' },
  })
  await withMountedRoot(withHost(port, e(Form)), async ({ host, rerender }) => {
    assert.equal(host.querySelectorAll('select:not([aria-hidden="true"])').length, 0)
    assert.ok(host.querySelectorAll('button[role="combobox"]').length >= 4)
    assert.match(host.textContent ?? '', /“count” 为必填项/)
    const titleInput = mustQuery<HTMLInputElement>(host, 'input[type="text"]')
    await actType(titleInput, 'Release check')
    assert.deepEqual(edits[0], { key: 'title', value: 'Release check' })
    const browseButtons = [...host.querySelectorAll<HTMLButtonElement>('button.cwd-picker-trigger')]
    assert.equal(browseButtons.length, 2)
    await actClick(browseButtons[1])
    await waitForCondition(() => listCalls.length > 0)
    assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', includeFiles: true })
    await rerender(withHost(port, e(Form, { disabled: true })))
    assert.deepEqual([titleInput.disabled, browseButtons[0]!.disabled], [true, true])
  })
})

test('SchemaForm onSubmit: renders <form>, Mod+Enter with IME guard, auto-focuses first invalid', async () => {
  const { supported, fields } = SDK.extractSchemaFormFields({
    type: 'object', required: ['name', 'count'],
    properties: { name: { type: 'string', title: 'Name' }, count: { type: 'integer', title: 'Count', minimum: 1 } },
  })
  assert.equal(supported, true)
  let submitCount = 0
  function FormHarness({ disabled = false }: { disabled?: boolean }) {
    const [values, setValues] = React.useState<Record<string, SDK.SchemaFormDraftValue | undefined>>({ name: 'ok', count: '' })
    const [errors, setErrors] = React.useState<Record<string, string | undefined>>({})
    return e(SDK.SchemaForm, {
      id: 'demo-schema-form', fields, values, fieldErrors: errors, disabled,
      onFieldChange: (k, v) => setValues((prev) => ({ ...prev, [k]: v })),
      onSubmit: () => {
        submitCount += 1
        const res = SDK.validateAndBuildSchemaFormPayload(fields, values)
        setErrors(res.ok ? {} : res.fieldErrors)
      },
    })
  }
  await withMountedRoot(e(FormHarness), async ({ host, rerender }) => {
    const form = mustQuery<HTMLFormElement>(host, 'form#demo-schema-form')
    const nameInput = mustQuery<HTMLInputElement>(host, 'input[aria-label="Name"]')
    const countInput = mustQuery<HTMLInputElement>(host, 'input[aria-label="Count"]')
    await actRender(() => {
      nameInput.focus()
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }))
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, keyCode: 229, bubbles: true, cancelable: true }))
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

const STRUCTURED_SCHEMA = {
  type: 'object', required: ['window'],
  properties: {
    window: { type: 'object', 'x-helmx': { widget: 'date-range', collapsed: true }, required: ['start', 'end'], properties: {
      start: { type: 'string', format: 'date', title: 'Start date' },
      end: { type: 'string', format: 'date', title: 'End date' },
      at: { type: 'string', format: 'date-time' },
    } },
    targets: { type: 'array', items: { type: 'object', properties: {
      node: { type: 'string', format: 'node', default: 'local' },
      folder: { type: 'string', format: 'directory', 'x-helmx': { nodeRef: './node' } },
    } } },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    ids: { type: 'array', items: { type: 'integer' }, uniqueItems: true },
    kind: { type: 'string', oneOf: [{ const: 'daily', title: 'Daily' }, { const: 'weekly', title: 'Weekly' }] },
    notes: { type: 'string', 'x-helmx': { widget: 'textarea' } },
  },
}

test('structured SchemaForm round-trips values and reports nested errors without inventing optional objects', () => {
  const { fields } = SDK.extractSchemaFormFields(STRUCTURED_SCHEMA)
  assert.deepEqual(fields.map(({ kind }) => kind), ['object', 'array', 'dictionary', 'array', 'enum', 'string'])
  assert.equal(SDK.buildSchemaFormInitialValues(fields).targets, undefined)
  const args = {
    window: { start: '2026-03-01', end: '2026-03-31', at: '2026-03-01T10:30:00+08:00' },
    targets: [{ node: 'gpu-1', folder: '/var/project' }], env: { 'A/B': '' }, ids: [1, 2], kind: 'weekly', notes: 'First line\nSecond line',
  }
  const initial = SDK.hydrateSchemaFormValuesFromJson(fields, JSON.stringify(args))
  assert.ok(initial.ok)
  const compiled = SDK.validateAndBuildSchemaFormPayload(fields, initial.values, 'en', { touched: initial.touched, omitDefaults: true })
  assert.deepEqual(compiled, { ok: true, payload: args })
  assert.deepEqual(JSON.parse(SDK.serializeSchemaFormValuesToJson(fields, initial.values, initial.touched)), args)

  const invalid = SDK.hydrateSchemaFormValuesFromJson(fields, JSON.stringify({ ...args, window: { start: '2026-02-29', end: '2026-01-01' }, ids: [1, 1] }))
  assert.ok(invalid.ok)
  const checked = SDK.validateAndBuildSchemaFormPayload(fields, invalid.values, 'en', { touched: invalid.touched })
  assert.ok(!checked.ok)
  assert.match(checked.fieldErrors['/window/start'] ?? '', /format/)
  assert.match(checked.fieldErrors['ids'] ?? '', /duplicate/)
  assert.throws(() => SDK.serializeSchemaFormValuesToJson(fields, invalid.values, invalid.touched), /field/)
  assert.equal(SDK.hydrateSchemaFormValuesFromJson(fields, '{"window":{"unknown":1}}').ok, false)
  assert.equal(SDK.extractSchemaFormFields(STRUCTURED_SCHEMA, { maxDepth: 2 }).supported, false)
})

test('structured SchemaForm opens invalid groups and edits a dictionary and date with shared controls', async () => {
  const { fields } = SDK.extractSchemaFormFields(STRUCTURED_SCHEMA)
  const draft = draftForm({}, { fields, locale: 'en', fieldErrors: { '/window/start': 'Select a start date' } })
  await withMountedRoot(e(draft.Form), async ({ host }) => {
    const date = mustQuery<HTMLInputElement>(host, 'input[aria-label="Start date"]')
    assert.equal(date.type, 'date')
    await actType(date, '2026-03-01')
    const env = [...host.querySelectorAll('section')].find((section) => section.querySelector('.screen-section-title-text')?.textContent === 'env')!
    await actClick([...env.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Add')!)
    await actClick([...env.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Add')!)
    await actType(mustQuery<HTMLInputElement>(env, 'input[aria-label="Key 1"]'), 'LOG_LEVEL')
    await actType(mustQuery<HTMLInputElement>(env, 'input[aria-label="Value"]'), 'debug')
    const partial = SDK.validateAndBuildSchemaFormPayload(fields, draft.values(), 'en', { partial: true, touched: { window: true, env: true } })
    assert.deepEqual(partial, { ok: true, payload: { window: { start: '2026-03-01' }, env: { LOG_LEVEL: 'debug' } } })
  })
})

test('partial payload keeps explicit falsy values and marks only the duplicate dictionary row invalid', async () => {
  const { fields } = SDK.extractSchemaFormFields({ type: 'object', properties: {
    env: STRUCTURED_SCHEMA.properties.env, enabled: { type: 'boolean' }, choice: { enum: [1, 0] },
  } })
  const payload = { env: { 'A/B': '' }, enabled: false, choice: 0 }
  const initial = SDK.hydrateSchemaFormValuesFromJson(fields, JSON.stringify(payload))
  assert.ok(initial.ok)
  const { values, touched } = initial
  const env = values.env
  assert.ok(env && typeof env === 'object' && 'kind' in env && env.kind === 'dictionary')
  env.rows.push({ id: 7, name: 'A/B', value: 'duplicate' })
  const result = SDK.validateAndBuildSchemaFormPayload(fields, values, 'en', { touched, partial: true })
  assert.ok(!result.ok)
  assert.deepEqual(result.partialPayload, payload)
  assert.deepEqual(result.fieldErrors, { '/env/1': 'Enter a unique, valid key' })
  await withMountedRoot(e(SDK.SchemaForm, { fields, values, touched, onFieldChange: () => {}, locale: 'en', fieldErrors: result.fieldErrors }), ({ host }) => {
    const keys = [...host.querySelectorAll('input[aria-label^="Key "]')]
    assert.deepEqual(keys.map(input => input.getAttribute('aria-invalid')), [null, 'true'])
  })
})

test('schema form maps dictionary errors to escaped keys and ignores an inactive range endpoint', async () => {
  const schema = {
    type: 'object', properties: {
      env: STRUCTURED_SCHEMA.properties.env,
      range: { type: 'object', 'x-helmx': { widget: 'date-range' }, properties: {
        enabled: { type: 'boolean' }, start: { type: 'string', format: 'date' },
        end: { type: 'string', format: 'date', default: '2026-01-01' },
      }, if: { properties: { enabled: { const: true } }, required: ['enabled'] }, else: { properties: { end: false } } },
    },
  }
  const { fields } = SDK.extractSchemaFormFields(schema)
  const initial = SDK.hydrateSchemaFormValuesFromJson(fields, '{"env":{"A/B":"bad"},"range":{"enabled":false,"start":"2026-03-01"}}')
  assert.ok(initial.ok)
  assert.deepEqual(SDK.validateAndBuildSchemaFormPayload(fields, initial.values, 'en', { omitDefaults: true, touched: initial.touched }), {
    ok: true, payload: { env: { 'A/B': 'bad' }, range: { enabled: false, start: '2026-03-01' } },
  })
  await withMountedRoot(e(SDK.SchemaForm, { fields, values: initial.values, touched: initial.touched, onFieldChange: () => {}, locale: 'en', fieldErrors: { '/env/A~1B': 'Invalid value' } }), async ({ host }) => {
    assert.equal(mustQuery<HTMLInputElement>(host, 'input[aria-label="Value"]').getAttribute('aria-invalid'), 'true')
    assert.ok(host.textContent?.includes('Invalid value'))
  })
})

test('required group resolves the browse node from the defaults visible in the same group', async () => {
  const fields = SDK.extractSchemaFormFields({ type: 'object', required: ['target'], properties: {
    target: { type: 'object', required: ['node'], properties: {
      node: { type: 'string', format: 'node', default: 'gpu-1' },
      directory: { type: 'string', format: 'directory', 'x-helmx': { nodeRef: './node' } },
      unresolved: { type: 'string', format: 'directory', 'x-helmx': { nodeRef: '/missing' } },
    } },
  } }).fields
  const calls: string[] = []
  const port = makeStubHostPort({ getNodes: () => STABLE_NODES, listNodeDirs: async (nodeId) => {
    calls.push(nodeId)
    return makeDirListing('/srv/project', [], { nodeId })
  } })
  await withMountedRoot(withHost(port, e(SDK.SchemaForm, { fields, values: {}, onFieldChange: () => {}, browseNodeId: 'local', inline: true })), async ({ host }) => {
    const [linked, unresolved] = [...host.querySelectorAll<HTMLButtonElement>('button.cwd-picker-trigger')]
    assert.ok(unresolved?.disabled)
    await actClick(linked!)
    await waitForCondition(() => calls.length > 0)
    assert.deepEqual(calls, ['gpu-1'])
  })
})

test('conditional SchemaForm preserves the inactive draft and emits only the selected branch', async () => {
  const { fields } = SDK.extractSchemaFormFields({ type: 'object', properties: {
    manual: { type: 'boolean', title: 'Manual', default: true },
    day: { type: 'string', title: 'Run date', format: 'date' },
  }, if: { properties: { manual: { const: true } }, required: ['manual'] },
  // eslint-disable-next-line unicorn/no-thenable -- JSON Schema keyword with an object value.
  then: { required: ['day'] }, else: { properties: { day: false } } })
  let result: ReturnType<typeof SDK.validateAndBuildSchemaFormPayload> | undefined
  const draft = draftForm({ manual: true, day: '2026-03-02' }, {
    fields, onSubmit: () => { result = SDK.validateAndBuildSchemaFormPayload(fields, draft.values()) },
  })
  await withMountedRoot(e(draft.Form), async ({ host }) => {
    const toggle = mustQuery<HTMLButtonElement>(host, '[role="switch"][aria-label="Manual"]')
    assert.equal(mustQuery<HTMLInputElement>(host, 'input[aria-label="Run date"]').value, '2026-03-02')
    await actClick(toggle)
    assert.ok(host.querySelector('input[aria-label="Run date"]') === null)
    await actKey(toggle, 'Enter', { ctrlKey: true })
    assert.deepEqual(result, { ok: true, payload: { manual: false } })
    await actClick(toggle)
    assert.equal(mustQuery<HTMLInputElement>(host, 'input[aria-label="Run date"]').value, '2026-03-02')
  })
})

const makeRange = (format: 'date' | 'time' | 'date-time', collapsed = false) => ({
  type: 'object', 'x-helmx': { widget: `${format}-range`, collapsed }, required: ['start', 'end'], properties: {
    start: { type: 'string', format }, end: { type: 'string', format },
  },
})

test('range widgets validate inclusive endpoints and report the escaped path using offset-aware ordering', () => {
  const cases = [
    ['date', '2028-02-29', '2028-02-29', true],
    ['date', '2028-03-01', '2028-02-29', false],
    ['time', '09:00:00+02:00', '08:00:00Z', true],
    ['time', '08:00:00Z', '09:00:00+02:00', false],
    ['time', '00:15:00+02:00', '00:10:00Z', true],
    ['date-time', '2026-03-02T00:30:00+02:00', '2026-03-01T23:00:00Z', true],
    ['date-time', '2026-03-01T23:00:00Z', '2026-03-02T00:30:00+02:00', false],
    ['date-time', '2026-03-02T00:30:00.001002+02:00', '2026-03-01T22:30:00.001001Z', false],
    ['date-time', '2026-03-02T00:30:00.10+02:00', '2026-03-01T22:30:00.1z', true],
  ] as const
  for (const [format, start, end, valid] of cases) {
    const { fields } = SDK.extractSchemaFormFields({ type: 'object', properties: {
      'a/b': { type: 'array', items: makeRange(format) },
    } })
    const payload = { 'a/b': [{ start, end }] }
    const values = SDK.buildSchemaFormInitialValues(fields, payload)
    assert.deepEqual(SDK.validateAndBuildSchemaFormPayload(fields, values, 'en'), valid ? { ok: true, payload } : {
      ok: false, fieldErrors: { '/a~1b/0/end': 'End must be on or after start' }, summary: '1 field invalid',
    })
  }
  const { fields } = SDK.extractSchemaFormFields({ type: 'object', properties: { time: makeRange('time') } })
  const values = SDK.buildSchemaFormInitialValues(fields, { time: { start: '09:00:00', end: '08:00:00Z' } })
  const result = SDK.validateAndBuildSchemaFormPayload(fields, values, 'en')
  assert.ok(!result.ok)
  assert.deepEqual(result.fieldErrors, { '/time/start': 'start does not match the required format' })
})

test('timezone widget validates IANA names and allows an optional unselected value', () => {
  const { fields } = SDK.extractSchemaFormFields({ type: 'object', required: ['zone'], properties: {
    zone: { type: 'string', 'x-helmx': { widget: 'timezone' } },
    optional: { type: 'string', 'x-helmx': { widget: 'timezone' } },
  } })
  assert.equal(SDK.toSchemaFieldSpec(fields[0]!).kind, 'timezone')
  for (const zone of ['UTC', 'Asia/Shanghai', 'US/Eastern']) {
    assert.deepEqual(SDK.validateAndBuildSchemaFormPayload(fields, { zone, optional: '' }), { ok: true, payload: { zone } })
  }
  for (const zone of ['+08:00', 'Mars/Olympus', '']) {
    const result = SDK.validateAndBuildSchemaFormPayload(fields, { zone })
    assert.ok(!result.ok)
    assert.match(result.fieldErrors['zone'] ?? '', zone === '' ? /required/ : /format/)
  }
})

test('range endpoints share a row and reopen their enclosing groups on new errors and repeat submit', async () => {
  const { fields } = SDK.extractSchemaFormFields({ type: 'object', properties: {
    settings: { type: 'object', 'x-helmx': { collapsed: true }, properties: {
      window: makeRange('time', true),
      extra: { type: 'string', 'x-helmx': { collapsed: true } },
    } },
  } })
  const values = SDK.buildSchemaFormInitialValues(fields, {
    settings: { window: { start: '09:00:00Z', end: '09:30:00+02:00' }, extra: 'detail' },
  })
  const form = (fieldErrors?: Record<string, string>, advancedError?: string) => e(SDK.SchemaForm, {
    fields, values, fieldErrors, onFieldChange: () => {}, onSubmit: () => {}, locale: 'en',
    presentField: (field) => field.key === 'extra' ? { error: advancedError } : {},
  })
  await withMountedRoot(form(), async ({ host, rerender }) => {
    const settings = mustQuery<HTMLButtonElement>(host, 'button[aria-expanded="false"]')
    const settingsContent = document.getElementById(settings.getAttribute('aria-controls')!)
    assert.ok(settingsContent?.hidden)
    await rerender(form({ '/settings/window/end': 'End precedes start' }))
    const start = mustQuery<HTMLInputElement>(host, 'input[type="time"][aria-label="Start"]')
    const end = mustQuery<HTMLInputElement>(host, 'input[type="time"][aria-label="End"]')
    assert.ok(start.closest('.helmx-field-pair') === end.closest('.helmx-field-pair') && start.closest('.helmx-field-pair') !== null)
    assert.equal(mustQuery<HTMLInputElement>(host, 'input[aria-label="End · Time offset"]').value, '+02:00')
    assert.ok(document.activeElement === end)
    assert.match(document.getElementById(end.getAttribute('aria-describedby')!)?.textContent ?? '', /End precedes start/)

    const windowToggle = [...host.querySelectorAll('button[aria-expanded]')].find((button) => button.textContent === 'window')!
    await actClick(windowToggle)
    assert.equal(windowToggle.getAttribute('aria-expanded'), 'false')
    assert.match(windowToggle.textContent ?? '', /Contains errors/)
    await actEvent(mustQuery(host, 'form'), new Event('submit', { bubbles: true, cancelable: true }))
    assert.ok(document.activeElement === host.querySelector('input[aria-label="End"]'))

    await rerender(form(undefined, 'Check this setting'))
    const extra = mustQuery<HTMLInputElement>(host, 'input[aria-label="extra"]')
    assert.ok(document.activeElement === extra)
    assert.equal(extra.getAttribute('aria-invalid'), 'true')
  })
})
