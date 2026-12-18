/**
 * builtin:json-render `SchemaForm` primitive & `JsonRenderCodeBlock` tests (real esbuild-compiled bundle):
 * `$form` expression evaluation, JSON Schema controls, validation & draft preservation,
 * invalid/dynamic schema callouts, `helmx:action`/`helmx:send` dispatch, embedded chrome & readOnlyPreview.
 */
import assert from 'node:assert/strict'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { afterAll, test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import type { HostModelsSlice, HostNodesSlice, HostProfilesSlice } from '@helmx/protocol'
import { evaluateSpecValue, type EvalScope } from '../src/json-render/client/evaluator.js'
import { resolveSpecAction } from '../src/json-render/client/spec-action.js'
import { normalizeSpec, type NormalizedSpecNode } from '../src/json-render/client/spec-normalize.js'

ensureHappyDom()

const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')

const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
const React = req('react') as typeof import('react')
const ReactDOMClient = req('react-dom/client') as { createRoot: (c: Element) => { render(n: import('react').ReactNode): void; unmount(): void } }
const ReactDOMServer = req('react-dom/server') as { renderToString: (n: import('react').ReactNode) => string }

const g = globalThis as Record<string, unknown>
g[CLIENT_SHARED_GLOBALS['react']!] = React
g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = req('react/jsx-runtime')
g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
g[CLIENT_SHARED_GLOBALS['lucide-react']!] = req('lucide-react')
g['IS_REACT_ACT_ENVIRONMENT'] = true

const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src/json-render/client')
const cacheDir = await makeTempDir('helmx-jr-schema-form-')
afterAll(() => cleanupDir(cacheDir))
async function loadBundle<T>(entry: string, outName: string): Promise<T> {
  const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, entry, cacheDir)
  const modPath = join(cacheDir, outName)
  writeFileSync(modPath, compiled.code, 'utf8')
  return (await import(pathToFileURL(modPath).href)) as T
}
const { SpecNodeList } = await loadBundle<{ SpecNodeList: React.ComponentType<{ nodes: NormalizedSpecNode[]; ctx: Record<string, unknown> }> }>('spec-primitives.tsx', 'spec-primitives.mjs')
const { JsonRenderCodeBlock } = await loadBundle<{
  JsonRenderCodeBlock: React.ComponentType<{ language: string; code: string; conversationId?: number; chrome?: 'standalone' | 'embedded'; readOnlyPreview?: boolean }>
}>('index.tsx', 'index.mjs')

function mountRoot(t: { onTestFinished: (fn: () => void | Promise<void>) => void }) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  return { container, root }
}

function setReactInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value)
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(key !== undefined)
  const props = (input as unknown as Record<string, Record<string, unknown>>)[key]!
  ;(props['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({ target: input, currentTarget: input })
}

function makeCtx(options: { scope?: EvalScope; locale?: 'en' | 'zh-CN'; pending?: boolean; succeeded?: boolean; onAction?: (a: unknown, s: EvalScope, k: string) => void }) {
  const ctx: Record<string, unknown> = {
    scope: options.scope ?? {},
    locale: options.locale ?? 'en',
    runAction: options.onAction ?? (() => {}),
    isPending: () => options.pending === true,
    isSucceeded: () => options.succeeded === true,
    renderChildren: (children: NormalizedSpecNode[]) => React.createElement(SpecNodeList, { nodes: children, ctx }),
  }
  return ctx
}

function makeHostPort(listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }>) {
  const nodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }]
  const profiles: HostProfilesSlice = [{ id: 'ops', name: 'Ops Engineer' }]
  const models: HostModelsSlice = { models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off'] }] }
  return {
    getLocale: () => 'en', subscribePrefs: () => () => {},
    getModels: () => models, subscribeModels: () => () => {},
    getNodes: () => nodes, subscribeNodes: () => () => {},
    getProfiles: () => profiles, subscribeProfiles: () => () => {},
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      return { nodeId, platform: 'posix' as const, home: '/srv/app', path: opts?.path ?? '/srv/app', parent: '/srv', entries: [{ name: 'config.yaml', path: '/srv/app/config.yaml', kind: 'file' as const }], truncated: false }
    },
  } as unknown as PluginClientHostPort
}

function makeCodeBlockPort(conversationId: number) {
  const actionsLog: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  const inputsLog: Array<{ conversationId: number; text: string }> = []
  const noticesLog: Array<{ message: string; tone: string }> = []
  const port = {
    getAuthenticated: () => true, subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark' as const, getLocale: () => 'en' as const, subscribePrefs: () => () => {},
    invokePluginAction: async (pluginId: string, actionId: string, input: unknown, cid?: number) => { actionsLog.push({ pluginId, actionId, input, conversationId: cid }); return { ok: true } },
    submitConversationInput: async (cid: number, input: { text: string }) => { inputsLog.push({ conversationId: cid, text: input.text }) },
    notify: (message: string, tone: string) => { noticesLog.push({ message, tone }) },
  } as unknown as PluginClientHostPort
  const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', conversationId)
  return { port, pluginCtx, actionsLog, inputsLog, noticesLog }
}

test('evaluator & spec-action: $form paths preserve raw types, interpolate strings, and block prototype keys', () => {
  const form = { env: 'prod', retries: 3, dryRun: false, scopes: ['lint', 'test'], 'target-dir': '/srv/app' }
  const scope: EvalScope = { $form: form, $value: form }

  assert.strictEqual(evaluateSpecValue('{$form.retries}', scope), 3)
  assert.strictEqual(evaluateSpecValue('{$form.dryRun}', scope), false)
  assert.deepEqual(evaluateSpecValue('{$form.scopes}', scope), ['lint', 'test'])
  assert.equal(evaluateSpecValue('{$form["target-dir"]}', scope), '/srv/app')
  assert.equal(evaluateSpecValue('/$form/env', scope), 'prod')
  assert.equal(evaluateSpecValue('{$form.__proto__}', scope), undefined)
  assert.equal(evaluateSpecValue('{$form.constructor}', scope), undefined)

  assert.deepEqual(
    resolveSpecAction({ type: 'helmx:send', target: 'current', text: 'Deploy {$form.env} ({$form.retries} retries, dir={$form["target-dir"]})' }, scope, 42),
    { kind: 'send', conversationId: 42, text: 'Deploy prod (3 retries, dir=/srv/app)' },
  )
  const pluginAction = resolveSpecAction(
    { type: 'helmx:action', pluginId: 'builtin:workflow', actionId: 'run', input: { name: 'release', args: '{$form}', retries: '{$form.retries}', dryRun: '{$form.dryRun}' } },
    scope, 42,
  )
  assert.deepEqual(pluginAction, { kind: 'action', pluginId: 'builtin:workflow', actionId: 'run', input: { name: 'release', args: form, retries: 3, dryRun: false } })
})

test('SchemaForm: validation blocks invalid submit, highlights errors, and dispatches $form / $value on valid submit', async (t) => {
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const port = makeHostPort(listCalls)
  const { container, root } = mountRoot(t)

  const dispatched: Array<{ rawAction: unknown; scope: EvalScope; pendingKey: string }> = []
  const spec = normalizeSpec({
    component: 'SchemaForm',
    title: 'Deploy Release',
    description: 'Confirm target parameters',
    submitLabel: 'Launch Deploy',
    browseNodeId: '{$docs.cluster.nodeId}',
    initialValues: { env: '{$docs.deploy.defaultEnv}', retries: '{$docs.deploy.defaultRetries}', scopes: '{$docs.deploy.scopes}' },
    schema: {
      type: 'object',
      required: ['tag', 'env', 'retries'],
      properties: {
        tag: { type: 'string', title: 'Release Tag' },
        env: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] },
        retries: { type: 'integer', title: 'Retries', minimum: 1, maximum: 5 },
        dryRun: { type: 'boolean', title: 'Dry Run', default: true },
        scopes: { type: 'array', title: 'Scopes', items: { type: 'string', enum: ['lint', 'test', 'build'] }, minItems: 1 },
        paths: { type: 'array', title: 'Paths', items: { type: 'string' }, default: ['packages/plugins'] },
        model: { type: 'string', format: 'model', title: 'Review Model' },
        node: { type: 'string', format: 'node', title: 'Target Node', default: 'local' },
        profile: { type: 'string', format: 'profile', title: 'Profile' },
        repoDir: { type: 'string', format: 'directory', title: 'Repo Dir' },
        configFile: { type: 'string', format: 'file', title: 'Config File' },
        meta: { type: 'object', title: 'Extra JSON' },
      },
    },
    action: { type: 'helmx:send', target: 'current', text: 'Deploy {$form.tag} to {$form.env} (retries={$form.retries}, dryRun={$form.dryRun})' },
  })
  assert.equal(spec.degraded, false)

  const renderWithScope = (scope: EvalScope) => React.act(() => {
    root.render(React.createElement(
      HelmxPluginClient.PluginClientHostContext.Provider,
      { value: port },
      React.createElement(SpecNodeList, { nodes: [spec.root!], ctx: makeCtx({ scope, onAction: (rawAction, s, pendingKey) => dispatched.push({ rawAction, scope: s, pendingKey }) }) }),
    ))
  })

  renderWithScope({ $docs: { cluster: { nodeId: 'gpu-1' }, deploy: { defaultEnv: 'prod', defaultRetries: 2, scopes: ['lint', 'test'] } } })

  assert.match(container.textContent ?? '', /Deploy Release/)
  assert.match(container.textContent ?? '', /Confirm target parameters/)
  assert.equal(container.querySelectorAll('select:not([aria-hidden="true"])').length, 0)
  assert.ok(container.querySelectorAll('button[role="combobox"]').length >= 3)
  assert.ok(container.querySelector('button.helmx-model-picker-trigger[aria-label="Review Model"]') !== null)
  assert.ok(container.querySelector('button[aria-label="Target Node"]') !== null)
  assert.ok(container.querySelector('button[aria-label="Profile"]') !== null)

  const browseBtns = [...container.querySelectorAll('button.cwd-picker-trigger')] as HTMLButtonElement[]
  assert.equal(browseBtns.length, 2)
  React.act(() => browseBtns[1]!.click())
  for (let i = 0; i < 40 && listCalls.length === 0; i += 1) await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', path: undefined, includeFiles: true })
  const closeModalBtn = document.body.querySelector('.dir-picker-footer-actions button:not(.btn-primary)') as HTMLButtonElement | null
  if (closeModalBtn) React.act(() => closeModalBtn.click())

  const retriesInput = container.querySelector('input[type="number"]') as HTMLInputElement
  assert.equal(retriesInput.value, '2')
  const tagInput = container.querySelector<HTMLInputElement>('input[aria-label="Release Tag"]')!
  const metaInput = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Extra JSON"]')!
  React.act(() => { setReactInputValue(retriesInput, '9'); setReactInputValue(metaInput, '{not-json}') })

  const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement
  assert.equal(submitBtn.textContent?.trim(), 'Launch Deploy')
  React.act(() => submitBtn.click())
  assert.equal(dispatched.length, 0)
  assert.match(container.textContent ?? '', /Release Tag is required/)
  assert.match(container.textContent ?? '', /Retries must be between 1 and 5/)
  assert.match(container.textContent ?? '', /Invalid JSON for Extra JSON/)

  // Unrelated re-render preserves local draft
  renderWithScope({ $docs: { cluster: { nodeId: 'gpu-1' }, deploy: { defaultEnv: 'prod', defaultRetries: 2, scopes: ['lint', 'test'] }, unrelatedTick: 99 } })
  assert.equal(retriesInput.value, '9')

  // Fix errors -> valid submit
  React.act(() => { setReactInputValue(tagInput, 'v2.4.0'); setReactInputValue(retriesInput, '3'); setReactInputValue(metaInput, '{"ticket":108}') })
  assert.equal((container.textContent ?? '').includes('Release Tag is required'), false)
  React.act(() => submitBtn.click())
  assert.equal(dispatched.length, 1)
  const sent = dispatched[0]!
  assert.deepEqual(sent.scope.$form, { tag: 'v2.4.0', env: 'prod', retries: 3, dryRun: true, scopes: ['lint', 'test'], paths: ['packages/plugins'], node: 'local', meta: { ticket: 108 } })
  assert.deepEqual(sent.scope.$value, sent.scope.$form)
  assert.deepEqual(resolveSpecAction(sent.rawAction, sent.scope, 7), { kind: 'send', conversationId: 7, text: 'Deploy v2.4.0 to prod (retries=3, dryRun=true)' })

  // Remote initialValues update re-syncs cleanly
  renderWithScope({ $docs: { cluster: { nodeId: 'gpu-1' }, deploy: { defaultEnv: 'staging', defaultRetries: 4, scopes: ['build'] } } })
  assert.equal(retriesInput.value, '4')
  assert.equal(tagInput.value, '')
})

test('SchemaForm: missing schema is caught by the shared contract; malformed schema keeps the component diagnostic (en & zh-CN)', (t) => {
  const { container, root } = mountRoot(t)
  // A *missing* required `schema` is diagnosed by the shared contract (more precise: it names the property and
  // the JSON path), so the root degrades before the component renders. Still explicit — never silent.
  const absent = normalizeSpec({ component: 'SchemaForm' })
  assert.equal(absent.degraded, true, 'an absent schema degrades the root')
  assert.match(String(absent.root!.props['reason']), /requires "schema"/)
  assert.match(String(absent.root!.props['reason']), /\/schema/)
  const undef = normalizeSpec({ component: 'SchemaForm', schema: undefined })
  assert.equal(undef.degraded, true, 'schema: undefined is treated as missing')
  assert.match(String(undef.root!.props['reason']), /requires "schema"/)
  // A *present but malformed* schema keeps SchemaForm's own, more specific diagnostic.
  const badSpecs: Array<[unknown, RegExp, RegExp]> = [
    // `null` is a *present* (malformed) value, so the component diagnostic keeps it rather than the contract.
    [null, /type: &quot;object&quot;/, /type 必须为 &quot;object&quot;/],
    [{ type: 'array', items: { type: 'string' } }, /type: &quot;object&quot;/, /type 必须为 &quot;object&quot;/],
    [{ type: 'object' }, /no supported fields/, /未在 properties 中声明任何受支持字段/],
    [{ type: 'object', properties: {} }, /no supported fields/, /未在 properties 中声明任何受支持字段/],
  ]
  for (const [schema, expectEn, expectZh] of badSpecs) {
    const norm = normalizeSpec({ component: 'SchemaForm', schema })
    assert.equal(norm.degraded, false, 'a malformed (present) schema is diagnosed by the component, not degraded by the contract')
    assert.match(ReactDOMServer.renderToString(React.createElement(SpecNodeList, { nodes: [norm.root!], ctx: makeCtx({ locale: 'en' }) })), expectEn)
    assert.match(ReactDOMServer.renderToString(React.createElement(SpecNodeList, { nodes: [norm.root!], ctx: makeCtx({ locale: 'zh-CN' }) })), expectZh)
  }

  const flatDynamic = normalizeSpec({
    root: 'form1',
    elements: {
      form1: { type: 'SchemaForm', props: { schema: '{$docs.dynamicSchema}', action: { type: 'helmx:action', pluginId: 'my-plugin', actionId: 'run', input: { payload: '{$form}', name: '{$form.name}' } } } },
    },
  })
  const dispatched: Array<{ rawAction: unknown; scope: EvalScope }> = []
  React.act(() => root.render(React.createElement(SpecNodeList, { nodes: [flatDynamic.root!], ctx: makeCtx({ scope: { $docs: {} } }) })))
  assert.match(container.textContent ?? '', /Invalid SchemaForm declaration/)

  React.act(() => root.render(React.createElement(SpecNodeList, {
    nodes: [flatDynamic.root!],
    ctx: makeCtx({ scope: { $docs: { dynamicSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string', default: 'alpha' } } } } }, onAction: (rawAction, scope) => dispatched.push({ rawAction, scope }) }),
  })))
  React.act(() => (container.querySelector('button[type="submit"]') as HTMLButtonElement).click())
  assert.deepEqual(resolveSpecAction(dispatched[0]!.rawAction, dispatched[0]!.scope), { kind: 'action', pluginId: 'my-plugin', actionId: 'run', input: { payload: { name: 'alpha' }, name: 'alpha' } })
})

test('SchemaForm applies the same limits to inline and bound schemas and refuses mismatched initial values', (t) => {
  const { container, root } = mountRoot(t)
  const dynamic = normalizeSpec({ component: 'SchemaForm', schema: '{$docs.schema}', initialValues: '{$docs.values}', action: { type: 'state:set', key: 'output', value: '{$form}' } })
  const render = (schema: Record<string, unknown>, values?: Record<string, unknown>) => {
    React.act(() => root.render(React.createElement(SpecNodeList, { nodes: [dynamic.root!], ctx: makeCtx({ scope: { $docs: { schema, values } } }) })))
  }
  const secret = { type: 'object', properties: { extra: { type: 'object', 'x-helmx': { widget: 'json' }, anyOf: [{ properties: { token: { type: 'string', writeOnly: true } } }] } } }
  assert.equal(normalizeSpec({ component: 'SchemaForm', schema: secret }).degraded, true)
  render(secret)
  assert.match(container.textContent ?? '', /declares a secret field/)
  assert.ok(container.querySelector('button[type="submit"]') === null)

  const rows = { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } }
  render({ type: 'object', properties: { first: rows, second: rows } }, {
    first: Array.from({ length: 32 }, () => ({ name: 'a' })), second: Array.from({ length: 33 }, () => ({ name: 'b' })),
  })
  assert.match(container.textContent ?? '', /initial values.*row limit/)
  assert.ok(container.querySelector('button[type="submit"]') === null)
  render({ type: 'object', properties: { settings: rows.items } }, { settings: { name: 'keep', extra: 'do not discard' } })
  assert.match(container.textContent ?? '', /initial values do not match/)
})

test('JsonRenderCodeBlock: end-to-end SchemaForm submission, embedded chrome fallback & readOnlyPreview guard', async (t) => {
  const { container, root } = mountRoot(t)
  const { port, pluginCtx, actionsLog, inputsLog, noticesLog } = makeCodeBlockPort(19)
  const renderBlock = (props: { code: string; conversationId?: number; chrome?: 'standalone' | 'embedded'; readOnlyPreview?: boolean }) =>
    React.act(async () => {
      root.render(React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
        React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: pluginCtx },
          React.createElement(JsonRenderCodeBlock, { language: 'ui', conversationId: 19, ...props }),
        ),
      ))
    })

  // 1) helmx:action dispatch
  await renderBlock({
    code: JSON.stringify({
      component: 'SchemaForm', title: 'Run Workflow',
      schema: { type: 'object', required: ['target'], properties: { target: { type: 'string', default: 'api' }, retries: { type: 'integer', default: 2 } } },
      action: { type: 'helmx:action', pluginId: 'builtin:workflow', actionId: 'run', input: { name: 'check', args: '{$form}', retries: '{$form.retries}' } },
    }),
  })
  await React.act(async () => (container.querySelector('button[type="submit"]') as HTMLButtonElement).click())
  assert.deepEqual(actionsLog, [{ pluginId: 'builtin:workflow', actionId: 'run', input: { name: 'check', args: { target: 'api', retries: 2 }, retries: 2 }, conversationId: 19 }])
  assert.ok(noticesLog.some((n) => n.message.includes('run')))

  // 2) helmx:send interpolation
  await renderBlock({
    code: JSON.stringify({
      component: 'SchemaForm',
      schema: { type: 'object', required: ['branch'], properties: { branch: { type: 'string', default: 'main' } } },
      action: { type: 'helmx:send', target: 'current', text: 'Inspect branch {$form.branch}' },
    }),
  })
  await React.act(async () => (container.querySelector('button[type="submit"]') as HTMLButtonElement).click())
  assert.deepEqual(inputsLog, [{ conversationId: 19, text: 'Inspect branch main' }])

  // 3) chrome="embedded" omits outer fallback shell on invalid JSON
  actionsLog.length = 0
  inputsLog.length = 0
  noticesLog.length = 0
  await renderBlock({ code: '{ not valid json', conversationId: 23, chrome: 'embedded', readOnlyPreview: true })
  assert.ok(container.querySelector('.code-block-wrap') === null && container.querySelector('.code-block-header') === null && container.querySelector('.jr-embedded-fallback-pre') !== null)

  // 4) readOnlyPreview: UI gate disables every control (nothing dispatches); runtime refusal is unit-tested
  await renderBlock({
    code: JSON.stringify({
      component: 'SchemaForm', title: 'Preview Form',
      schema: { type: 'object', properties: { branch: { type: 'string', default: 'main' } } },
      action: { type: 'helmx:action', pluginId: 'builtin:workflow', actionId: 'run', input: { branch: '{$form.branch}' } },
    }),
    conversationId: 23, chrome: 'embedded', readOnlyPreview: true,
  })
  assert.ok(container.querySelector('.jr-card-wrap--embedded') !== null)
  // UI gate (#148): under read-only the submit button and every field are explicitly disabled, so a click
  // dispatches nothing at all.
  const roSubmit = container.querySelector('button[type="submit"]') as HTMLButtonElement
  assert.equal(roSubmit.disabled, true, 'read-only: the submit button is disabled')
  const roField = container.querySelector('input') as HTMLInputElement | null
  assert.equal(roField?.disabled, true, 'read-only: the form field is disabled')
  await React.act(async () => roSubmit.click())
  assert.equal(actionsLog.length, 0, 'read-only: no host action is invoked')
  assert.equal(inputsLog.length, 0, 'read-only: no conversation input is submitted')
  // With the UI gate in place nothing is dispatched, so no "Preview only" notice is needed here; the
  // runtime-level refusal of a bypassing dispatch is asserted in json-render-controls.test.tsx.
  assert.equal(noticesLog.length, 0, 'read-only: a disabled control triggers no dispatch and no notice')
})
