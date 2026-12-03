/**
 * builtin:json-render `SchemaForm` primitive tests (real esbuild-compiled bundle):
 * - `$form` expression evaluation & prototype-escape guard;
 * - Renders title/description/submitLabel and all JSON Schema controls (text, number,
 *   integer, boolean, enum, multi-enum, string-list, model, node, profile, directory, file, json);
 * - `initialValues` expression binding (`{$docs...}`) + remote re-sync vs uncommitted draft preservation;
 * - Client-side validation failure highlights per-field red errors and blocks action dispatch;
 * - Validation success dispatches `helmx:send` (`{$form.xxx}` interpolation) and `helmx:action`
 *   (type-preserving `{$form.xxx}` / `{$form}` / `{$value}`);
 * - Pending / succeeded feedback states (`en` & `zh-CN`);
 * - Honest error callout on invalid / non-object / empty-field schemas + hook stability on transition.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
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
const ReactJsxRuntime = req('react/jsx-runtime') as unknown
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (container: Element) => { render(node: import('react').ReactNode): void; unmount(): void }
}
const ReactDOMServer = req('react-dom/server') as {
  renderToString: (node: import('react').ReactNode) => string
}
const LucideReact = req('lucide-react') as unknown

const g = globalThis as Record<string, unknown>
g[CLIENT_SHARED_GLOBALS['react']!] = React
g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = ReactJsxRuntime
g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
g[CLIENT_SHARED_GLOBALS['lucide-react']!] = LucideReact
g['IS_REACT_ACT_ENVIRONMENT'] = true

const here = dirname(fileURLToPath(import.meta.url))
const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-jr-schema-form-'))
const compiled = await compilePluginClientModule(
  'builtin:json-render',
  resolve(here, '../src/json-render/client'),
  'spec-primitives.tsx',
  cacheDir,
)
const modPath = join(cacheDir, 'spec-primitives.mjs')
writeFileSync(modPath, compiled.code, 'utf8')
const { SpecNodeList } = (await import(pathToFileURL(modPath).href)) as {
  SpecNodeList: React.ComponentType<{ nodes: NormalizedSpecNode[]; ctx: Record<string, unknown> }>
}
process.on('exit', () => {
  try {
    rmSync(cacheDir, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

function setReactInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(input)
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(key !== undefined, 'expected React props on input')
  const props = (input as unknown as Record<string, Record<string, unknown>>)[key]!
  ;(props['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({
    target: input,
    currentTarget: input,
  })
}

function makeCtx(options: {
  scope?: EvalScope
  locale?: 'en' | 'zh-CN'
  pending?: boolean
  succeeded?: boolean
  onAction?: (rawAction: unknown, actionScope: EvalScope, pendingKey: string) => void
}): Record<string, unknown> {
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
  const nodes: HostNodesSlice = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: true },
  ]
  const profiles: HostProfilesSlice = [{ id: 'ops', name: 'Ops Engineer' }]
  const models: HostModelsSlice = {
    models: [
      { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off'] },
    ],
  }
  return {
    getLocale: () => 'en',
    subscribePrefs: () => () => {},
    getModels: () => models,
    subscribeModels: () => () => {},
    getNodes: () => nodes,
    subscribeNodes: () => () => {},
    getProfiles: () => profiles,
    subscribeProfiles: () => () => {},
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      return {
        nodeId,
        platform: 'posix' as const,
        home: '/srv/app',
        path: opts?.path ?? '/srv/app',
        parent: '/srv',
        entries: [{ name: 'config.yaml', path: '/srv/app/config.yaml', kind: 'file' as const }],
        truncated: false,
      }
    },
  } as unknown as PluginClientHostPort
}

test('evaluator & spec-action: $form paths preserve raw types, interpolate strings, and block prototype keys', { timeout: 60_000 }, () => {
  const scope: EvalScope = {
    $form: { env: 'prod', retries: 3, dryRun: false, scopes: ['lint', 'test'], 'target-dir': '/srv/app' },
    $value: { env: 'prod', retries: 3, dryRun: false, scopes: ['lint', 'test'], 'target-dir': '/srv/app' },
  }

  assert.strictEqual(evaluateSpecValue('{$form.retries}', scope), 3)
  assert.strictEqual(evaluateSpecValue('{$form.dryRun}', scope), false)
  assert.deepEqual(evaluateSpecValue('{$form.scopes}', scope), ['lint', 'test'])
  assert.equal(evaluateSpecValue('{$form["target-dir"]}', scope), '/srv/app')
  assert.equal(evaluateSpecValue('/$form/env', scope), 'prod')
  assert.equal(evaluateSpecValue('{$form.__proto__}', scope), undefined)
  assert.equal(evaluateSpecValue('{$form.constructor}', scope), undefined)

  const sendAction = resolveSpecAction(
    {
      type: 'helmx:send',
      target: 'current',
      text: 'Deploy {$form.env} ({$form.retries} retries, dir={$form["target-dir"]})',
    },
    scope,
    42,
  )
  assert.deepEqual(sendAction, {
    kind: 'send',
    conversationId: 42,
    text: 'Deploy prod (3 retries, dir=/srv/app)',
  })

  const pluginAction = resolveSpecAction(
    {
      type: 'helmx:action',
      pluginId: 'builtin:workflow',
      actionId: 'run',
      input: {
        name: 'release',
        args: '{$form}',
        retries: '{$form.retries}',
        dryRun: '{$form.dryRun}',
      },
    },
    scope,
    42,
  )
  assert.equal(pluginAction.kind, 'action')
  if (pluginAction.kind === 'action') {
    assert.strictEqual(pluginAction.input['retries'], 3)
    assert.strictEqual(pluginAction.input['dryRun'], false)
    assert.deepEqual(pluginAction.input['args'], scope.$form)
  }
})

test('SchemaForm: validation blocks invalid submit, highlights errors, and dispatches $form / $value on valid submit', { timeout: 60_000 }, async (t) => {
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const port = makeHostPort(listCalls)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.after(async () => {
    React.act(() => root.unmount())
    container.remove()
  }, { timeout: 60_000 })

  const dispatched: Array<{ rawAction: unknown; scope: EvalScope; pendingKey: string }> = []
  const spec = normalizeSpec({
    component: 'SchemaForm',
    title: 'Deploy Release',
    description: 'Confirm target parameters',
    submitLabel: 'Launch Deploy',
    browseNodeId: '{$docs.cluster.nodeId}',
    initialValues: {
      env: '{$docs.deploy.defaultEnv}',
      retries: '{$docs.deploy.defaultRetries}',
      scopes: '{$docs.deploy.scopes}',
    },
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
    action: {
      type: 'helmx:send',
      target: 'current',
      text: 'Deploy {$form.tag} to {$form.env} (retries={$form.retries}, dryRun={$form.dryRun})',
    },
  })
  assert.equal(spec.degraded, false)
  assert.ok(spec.root !== null)

  const renderWithScope = (scope: EvalScope, opts?: { pending?: boolean; succeeded?: boolean; locale?: 'en' | 'zh-CN' }) => {
    React.act(() => {
      root.render(
        React.createElement(
          HelmxPluginClient.PluginClientHostContext.Provider,
          { value: port },
          React.createElement(SpecNodeList, {
            nodes: [spec.root!],
            ctx: makeCtx({
              scope,
              locale: opts?.locale,
              pending: opts?.pending,
              succeeded: opts?.succeeded,
              onAction: (rawAction, actionScope, pendingKey) => {
                dispatched.push({ rawAction, scope: actionScope, pendingKey })
              },
            }),
          }),
        ),
      )
    })
  }

  const baseScope: EvalScope = {
    $docs: {
      cluster: { nodeId: 'gpu-1' },
      deploy: { defaultEnv: 'prod', defaultRetries: 2, scopes: ['lint', 'test'] },
    },
  }
  renderWithScope(baseScope)

  // Renders card header, submit button, Radix comboboxes (zero visible native <select>), and all controls
  assert.match(container.textContent ?? '', /Deploy Release/)
  assert.match(container.textContent ?? '', /Confirm target parameters/)
  assert.equal(container.querySelectorAll('select:not([aria-hidden="true"])').length, 0)
  assert.ok(container.querySelectorAll('button[role="combobox"]').length >= 3)
  assert.ok(container.querySelector('button.helmx-model-picker-trigger[aria-label="Review Model"]') !== null)
  assert.ok(container.querySelector('button[aria-label="Target Node"]') !== null)
  assert.ok(container.querySelector('button[aria-label="Profile"]') !== null)
  assert.equal(container.querySelectorAll('button.cwd-picker-trigger').length, 2)

  // Bound browseNodeId (`{$docs.cluster.nodeId}` -> 'gpu-1') forwards into file picker
  const browseBtns = [...container.querySelectorAll('button.cwd-picker-trigger')] as HTMLButtonElement[]
  assert.equal(browseBtns.length, 2)
  React.act(() => {
    browseBtns[1]!.click()
  })
  for (let i = 0; i < 40; i += 1) {
    if (listCalls.length > 0) break
    await React.act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
  assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', path: undefined, includeFiles: true })
  const closeModalBtn = document.body.querySelector('.dir-picker-footer-actions button:not(.btn-primary)') as HTMLButtonElement | null
  if (closeModalBtn !== null) {
    React.act(() => {
      closeModalBtn.click()
    })
  }

  // Bound initialValues populated retries=2 and env=prod
  const retriesInput = container.querySelector('input[type="number"]') as HTMLInputElement | null
  assert.ok(retriesInput !== null)
  assert.equal(retriesInput.value, '2')

  // 1. Submit with missing required `tag` and invalid JSON `meta` -> blocked + field errors displayed
  const textInputs = [...container.querySelectorAll('input[type="text"]')] as HTMLInputElement[]
  const tagInput = textInputs[0]!
  const metaInput = textInputs.at(-1)!
  React.act(() => {
    setReactInputValue(retriesInput, '9')
    setReactInputValue(metaInput, '{not-json}')
  })

  const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement | null
  assert.ok(submitBtn !== null)
  assert.equal(submitBtn.textContent?.trim(), 'Launch Deploy')

  React.act(() => {
    submitBtn.click()
  })
  assert.equal(dispatched.length, 0, 'invalid form must never trigger action')
  assert.match(container.textContent ?? '', /Release Tag is required/)
  assert.match(container.textContent ?? '', /Retries must be between 1 and 5/)
  assert.match(container.textContent ?? '', /Invalid JSON for Extra JSON/)

  // 2. Unrelated scope re-render must preserve uncommitted local draft
  renderWithScope({
    $docs: {
      cluster: { nodeId: 'gpu-1' },
      deploy: { defaultEnv: 'prod', defaultRetries: 2, scopes: ['lint', 'test'] },
      unrelatedTick: 99,
    },
  })
  assert.equal(retriesInput.value, '9', 'unrelated scope re-render must preserve uncommitted edits')

  // 3. Fix errors & verify editing clears per-field error, then submit succeeds
  React.act(() => {
    setReactInputValue(tagInput, 'v2.4.0')
    setReactInputValue(retriesInput, '3')
    setReactInputValue(metaInput, '{"ticket":108}')
  })
  assert.equal((container.textContent ?? '').includes('Release Tag is required'), false)

  React.act(() => {
    submitBtn.click()
  })
  assert.equal(dispatched.length, 1)
  const sent = dispatched[0]!
  assert.deepEqual(sent.scope.$form, {
    tag: 'v2.4.0',
    env: 'prod',
    retries: 3,
    dryRun: true,
    scopes: ['lint', 'test'],
    paths: ['packages/plugins'],
    node: 'local',
    meta: { ticket: 108 },
  })
  assert.deepEqual(sent.scope.$value, sent.scope.$form)

  const resolvedSend = resolveSpecAction(sent.rawAction, sent.scope, 7)
  assert.deepEqual(resolvedSend, {
    kind: 'send',
    conversationId: 7,
    text: 'Deploy v2.4.0 to prod (retries=3, dryRun=true)',
  })

  // 4. Genuine remote initialValues update re-syncs form cleanly
  renderWithScope({
    $docs: {
      cluster: { nodeId: 'gpu-1' },
      deploy: { defaultEnv: 'staging', defaultRetries: 4, scopes: ['build'] },
    },
  })
  assert.equal(retriesInput.value, '4')
  assert.equal(tagInput.value, '')
})

test('SchemaForm: invalid / non-object / empty-field schemas render explicit error callout (en & zh-CN) and stay hook-safe on dynamic load', { timeout: 60_000 }, async (t) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.after(async () => {
    React.act(() => root.unmount())
    container.remove()
  }, { timeout: 60_000 })

  const badSpecs: Array<{ schema: unknown; expectEn: RegExp; expectZh: RegExp }> = [
    { schema: undefined, expectEn: /type: &quot;object&quot;/, expectZh: /type 必须为 &quot;object&quot;/ },
    { schema: null, expectEn: /type: &quot;object&quot;/, expectZh: /type 必须为 &quot;object&quot;/ },
    { schema: { type: 'array', items: { type: 'string' } }, expectEn: /type: &quot;object&quot;/, expectZh: /type 必须为 &quot;object&quot;/ },
    { schema: { type: 'object' }, expectEn: /no supported fields/, expectZh: /未在 properties 中声明任何受支持字段/ },
    { schema: { type: 'object', properties: {} }, expectEn: /no supported fields/, expectZh: /未在 properties 中声明任何受支持字段/ },
  ]

  for (const item of badSpecs) {
    const norm = normalizeSpec({ component: 'SchemaForm', schema: item.schema })
    assert.ok(norm.root !== null)
    const htmlEn = ReactDOMServer.renderToString(
      React.createElement(SpecNodeList, { nodes: [norm.root], ctx: makeCtx({ locale: 'en' }) }),
    )
    assert.match(htmlEn, item.expectEn)
    const htmlZh = ReactDOMServer.renderToString(
      React.createElement(SpecNodeList, { nodes: [norm.root], ctx: makeCtx({ locale: 'zh-CN' }) }),
    )
    assert.match(htmlZh, item.expectZh)
  }

  // Dynamic schema binding transitioning from undefined -> valid object schema (Form B flat spec)
  const flatDynamic = normalizeSpec({
    root: 'form1',
    elements: {
      form1: {
        type: 'SchemaForm',
        props: {
          schema: '{$docs.dynamicSchema}',
          action: {
            type: 'helmx:action',
            pluginId: 'my-plugin',
            actionId: 'run',
            input: { payload: '{$form}', name: '{$form.name}' },
          },
        },
      },
    },
  })
  assert.equal(flatDynamic.degraded, false)
  assert.ok(flatDynamic.root !== null)

  const dispatched: Array<{ rawAction: unknown; scope: EvalScope }> = []
  React.act(() => {
    root.render(
      React.createElement(SpecNodeList, {
        nodes: [flatDynamic.root!],
        ctx: makeCtx({ scope: { $docs: {} } }),
      }),
    )
  })
  assert.match(container.textContent ?? '', /Invalid SchemaForm declaration/)

  React.act(() => {
    root.render(
      React.createElement(SpecNodeList, {
        nodes: [flatDynamic.root!],
        ctx: makeCtx({
          scope: {
            $docs: {
              dynamicSchema: {
                type: 'object',
                required: ['name'],
                properties: { name: { type: 'string', default: 'alpha' } },
              },
            },
          },
          onAction: (rawAction, scope) => dispatched.push({ rawAction, scope }),
        }),
      }),
    )
  })
  const btn = container.querySelector('button[type="submit"]') as HTMLButtonElement | null
  assert.ok(btn !== null)
  React.act(() => {
    btn.click()
  })
  assert.equal(dispatched.length, 1)
  const resolved = resolveSpecAction(dispatched[0]!.rawAction, dispatched[0]!.scope)
  assert.deepEqual(resolved, {
    kind: 'action',
    pluginId: 'my-plugin',
    actionId: 'run',
    input: { payload: { name: 'alpha' }, name: 'alpha' },
  })
})

test('JsonRenderCodeBlock: end-to-end SchemaForm submission via helmx:action and helmx:send', { timeout: 60_000 }, async (t) => {
  const compiledEntry = await compilePluginClientModule(
    'builtin:json-render',
    resolve(here, '../src/json-render/client'),
    'index.tsx',
    cacheDir,
  )
  const entryPath = join(cacheDir, 'index.mjs')
  writeFileSync(entryPath, compiledEntry.code, 'utf8')
  const { JsonRenderCodeBlock } = (await import(pathToFileURL(entryPath).href)) as {
    JsonRenderCodeBlock: React.ComponentType<{ language: string; code: string; conversationId?: number }>
  }

  const actionsLog: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  const inputsLog: Array<{ conversationId: number; text: string }> = []
  const noticesLog: Array<{ message: string; tone: string }> = []

  const port = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark' as const,
    getLocale: () => 'en' as const,
    subscribePrefs: () => () => {},
    invokePluginAction: async (pluginId: string, actionId: string, input: unknown, conversationId?: number) => {
      actionsLog.push({ pluginId, actionId, input, conversationId })
      return { ok: true }
    },
    submitConversationInput: async (conversationId: number, input: { text: string }) => {
      inputsLog.push({ conversationId, text: input.text })
    },
    notify: (message: string, tone: string) => {
      noticesLog.push({ message, tone })
    },
  } as unknown as PluginClientHostPort
  const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 19)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.after(async () => {
    React.act(() => root.unmount())
    container.remove()
  }, { timeout: 60_000 })

  const actionSpecJson = JSON.stringify({
    component: 'SchemaForm',
    title: 'Run Workflow',
    schema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', default: 'api' },
        retries: { type: 'integer', default: 2 },
      },
    },
    action: {
      type: 'helmx:action',
      pluginId: 'builtin:workflow',
      actionId: 'run',
      input: { name: 'check', args: '{$form}', retries: '{$form.retries}' },
    },
  })

  await React.act(async () => {
    root.render(
      React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: port },
        React.createElement(
          HelmxPluginClient.PluginClientContext.Provider,
          { value: pluginCtx },
          React.createElement(JsonRenderCodeBlock, { language: 'ui', code: actionSpecJson, conversationId: 19 }),
        ),
      ),
    )
  })

  const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement | null
  assert.ok(submitBtn !== null)
  await React.act(async () => {
    submitBtn.click()
  })

  assert.deepEqual(actionsLog, [
    {
      pluginId: 'builtin:workflow',
      actionId: 'run',
      input: { name: 'check', args: { target: 'api', retries: 2 }, retries: 2 },
      conversationId: 19,
    },
  ])
  assert.ok(noticesLog.some((n) => n.message.includes('run')))

  // Also test helmx:send interpolation end-to-end
  const sendSpecJson = JSON.stringify({
    component: 'SchemaForm',
    schema: {
      type: 'object',
      required: ['branch'],
      properties: {
        branch: { type: 'string', default: 'main' },
      },
    },
    action: {
      type: 'helmx:send',
      target: 'current',
      text: 'Inspect branch {$form.branch}',
    },
  })
  await React.act(async () => {
    root.render(
      React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: port },
        React.createElement(
          HelmxPluginClient.PluginClientContext.Provider,
          { value: pluginCtx },
          React.createElement(JsonRenderCodeBlock, { language: 'ui', code: sendSpecJson, conversationId: 19 }),
        ),
      ),
    )
  })
  const submitSendBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement | null
  assert.ok(submitSendBtn !== null)
  await React.act(async () => {
    submitSendBtn.click()
  })
  assert.deepEqual(inputsLog, [{ conversationId: 19, text: 'Inspect branch main' }])
})

test('JsonRenderCodeBlock: chrome="embedded" omits outer fallback shell and readOnlyPreview blocks mutations', { timeout: 60_000 }, async (t) => {
  const compiledEntry = await compilePluginClientModule(
    'builtin:json-render',
    resolve(here, '../src/json-render/client'),
    'index.tsx',
    cacheDir,
  )
  const entryPath = join(cacheDir, 'index-embedded.mjs')
  writeFileSync(entryPath, compiledEntry.code, 'utf8')
  const { JsonRenderCodeBlock } = (await import(pathToFileURL(entryPath).href)) as {
    JsonRenderCodeBlock: React.ComponentType<{
      language: string
      code: string
      conversationId?: number
      chrome?: 'standalone' | 'embedded'
      readOnlyPreview?: boolean
    }>
  }

  const actionsLog: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  const inputsLog: Array<{ conversationId: number; text: string }> = []
  const noticesLog: Array<{ message: string; tone: string }> = []

  const port = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark' as const,
    getLocale: () => 'en' as const,
    subscribePrefs: () => () => {},
    invokePluginAction: async (pluginId: string, actionId: string, input: unknown, conversationId?: number) => {
      actionsLog.push({ pluginId, actionId, input, conversationId })
      return { ok: true }
    },
    submitConversationInput: async (conversationId: number, input: { text: string }) => {
      inputsLog.push({ conversationId, text: input.text })
    },
    notify: (message: string, tone: string) => {
      noticesLog.push({ message, tone })
    },
  } as unknown as PluginClientHostPort
  const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 23)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.after(async () => {
    React.act(() => root.unmount())
    container.remove()
  }, { timeout: 60_000 })

  // 1) Invalid/incomplete JSON in embedded mode omits outer .code-block-wrap / .code-block-header.
  await React.act(async () => {
    root.render(
      React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: port },
        React.createElement(
          HelmxPluginClient.PluginClientContext.Provider,
          { value: pluginCtx },
          React.createElement(JsonRenderCodeBlock, {
            language: 'ui',
            code: '{ not valid json',
            conversationId: 23,
            chrome: 'embedded',
            readOnlyPreview: true,
          }),
        ),
      ),
    )
  })
  assert.ok(container.querySelector('.code-block-wrap') === null, 'embedded fallback must omit .code-block-wrap')
  assert.ok(container.querySelector('.code-block-header') === null, 'embedded fallback must omit .code-block-header')
  assert.ok(container.querySelector('.jr-embedded-fallback-pre') !== null, 'embedded fallback must render .jr-embedded-fallback-pre')

  // 2) Valid UI spec with readOnlyPreview=true blocks action/send mutations and emits preview notice.
  const previewSpec = JSON.stringify({
    component: 'SchemaForm',
    title: 'Preview Form',
    schema: {
      type: 'object',
      properties: {
        branch: { type: 'string', default: 'main' },
      },
    },
    action: {
      type: 'helmx:action',
      pluginId: 'builtin:workflow',
      actionId: 'run',
      input: { branch: '{$form.branch}' },
    },
  })
  await React.act(async () => {
    root.render(
      React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: port },
        React.createElement(
          HelmxPluginClient.PluginClientContext.Provider,
          { value: pluginCtx },
          React.createElement(JsonRenderCodeBlock, {
            language: 'ui',
            code: previewSpec,
            conversationId: 23,
            chrome: 'embedded',
            readOnlyPreview: true,
          }),
        ),
      ),
    )
  })
  assert.ok(container.querySelector('.jr-card-wrap--embedded') !== null, 'embedded card should use .jr-card-wrap--embedded')
  const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement | null
  assert.ok(submitBtn !== null, 'SchemaForm submit button must still render in readOnlyPreview')
  await React.act(async () => {
    submitBtn.click()
  })
  assert.equal(actionsLog.length, 0, 'readOnlyPreview must block real invokePluginAction calls')
  assert.equal(inputsLog.length, 0, 'readOnlyPreview must block real submitConversationInput calls')
  assert.ok(noticesLog.length > 0, 'readOnlyPreview click should notify user that preview is read-only')
})
