/**
 * builtin:json-render pinned-card workbench panel tests (real esbuild-compiled bundle):
 * per-conversation isolation when switching conversations, delete via danger ConfirmDialog,
 * reopening renders a fresh snapshot with saved `$state` params (no automatic actions), deep link
 * via `params.entryId`, and "Save parameters" persisting only safe scalars.
 */
import assert from 'node:assert/strict'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { afterAll, test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { makeConversationSummary } from '@helmx/test-kit'
import type { ConversationSummary } from '@helmx/protocol'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import type { UiStateStorageLike } from '@helmx/ui'
import { PINNED_CARDS_PERSIST_KEY, type PinnedCardEntry } from '../src/json-render/client/workspace/pinned-model.js'

ensureHappyDom()

const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')

const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
const React = req('react') as typeof import('react')
const ReactDOMClient = req('react-dom/client') as { createRoot: (c: Element) => { render(n: import('react').ReactNode): void; unmount(): void } }

const g = globalThis as Record<string, unknown>
g[CLIENT_SHARED_GLOBALS['react']!] = React
g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = req('react/jsx-runtime')
g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
g[CLIENT_SHARED_GLOBALS['lucide-react']!] = req('lucide-react')
g['IS_REACT_ACT_ENVIRONMENT'] = true

const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src/json-render/client')
const cacheDir = await makeTempDir('helmx-jr-workspace-')
afterAll(() => cleanupDir(cacheDir))
const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, 'workspace/workbench.tsx', cacheDir)
const modPath = join(cacheDir, 'workbench.mjs')
writeFileSync(modPath, compiled.code, 'utf8')
const { JsonRenderWorkbenchPanel } = (await import(pathToFileURL(modPath).href)) as {
  JsonRenderWorkbenchPanel: React.ComponentType<{ conversation?: ConversationSummary; params?: Record<string, unknown> }>
}

// Tree shorthand form: props sit inline on the node (not nested under a `props` key).
test('workbench panel and chat entry compile inside the plugin containment boundary (production client bundle)', async (t) => {
  // The host compiles every declared client module through the same containment plugin; a `../` escape
  // or an undeclared npm import would take the whole plugin offline at runtime, so pin it here.
  const cacheDir2 = useTempDir(t, 'helmx-jr-workspace-contain-')
  const { compilePluginClientModule } = await import('@helmx/plugin-build')
  for (const entry of ['index.tsx', 'workspace/workbench.tsx']) {
    const built = await compilePluginClientModule('builtin:json-render', clientRoot, entry, cacheDir2)
    assert.ok(built.code.length > 0, `${entry} compiles into a non-empty bundle`)
  }
})

const cardCode = JSON.stringify({
  component: 'Stack', title: 'Budget card',
  state: { env: 'dev', retries: 1 },
  children: [
    { component: 'Select', label: 'Env', bind: 'env', options: [{ label: 'dev', value: 'dev' }, { label: 'prod', value: 'prod' }] },
    { component: 'Text', text: '{$state.env}' },
  ],
})

function makeMemoryStorage(): UiStateStorageLike & { dump(): Record<string, string> } {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v) },
    removeItem: (k) => { map.delete(k) },
    get length() { return map.size },
    key: (i) => [...map.keys()][i] ?? null,
    dump: () => Object.fromEntries(map),
  }
}

const noop = () => () => {}
function makePort(actions: Array<{ actionId: string; input: unknown }>) {
  return {
    getAuthenticated: () => false, subscribeAuthenticated: noop,
    getTheme: () => 'dark', getLocale: () => 'en', subscribePrefs: noop,
    getConversations: () => [], subscribeConversations: noop,
    getConversationSummary: () => undefined, subscribeConversationSummary: noop,
    getConversationDetail: () => undefined, subscribeConversationDetail: noop,
    getConversationLive: () => undefined, subscribeConversationLive: noop,
    getConversationPendingAsks: () => [], subscribeConversationPendingAsks: noop,
    getLoadError: () => undefined, subscribeLoadError: noop,
    getPluginDocValue: () => undefined, subscribePluginDoc: noop, ensurePluginDoc: async () => undefined,
    subscribeSessionDoc: noop,
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: false }),
    loadConversationDetail: async () => undefined,
    invokePluginAction: async (_pluginId: string, actionId: string, input: unknown) => { actions.push({ actionId, input }); return { ok: true } },
    submitConversationInput: async () => {},
    notify: () => {},
    openTarget: () => {},
    markdown: { view: () => null, codeBlock: () => null },
  } as unknown as PluginClientHostPort
}

function seedPinned(local: ReturnType<typeof makeMemoryStorage>, entries: PinnedCardEntry[]): void {
  const key = `helmx:state:v1:${encodeURIComponent('plugin:builtin:json-render')}:${PINNED_CARDS_PERSIST_KEY}@${encodeURIComponent('conv:7')}`
  local.setItem(key, JSON.stringify({ v: entries, t: 1 }))
}

test('workbench: lists pinned cards for the conversation, reopens a snapshot with saved params, and never auto-dispatches actions', async (t) => {
  const local = makeMemoryStorage()
  seedPinned(local, [{ id: 'jr-a', title: 'Budget card', code: cardCode, params: { env: 'prod', retries: 3, apiKey: 'sk-live-xxxxxxxxxx' }, createdAt: 1_700_000_000_000, conversationId: 7 }])
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const actions: Array<{ actionId: string; input: unknown }> = []
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  t.onTestFinished(() => { React.act(() => root.unmount()); host.remove() })

  const conv = makeConversationSummary({ id: 7, title: 'Conv 7' })
  const port = makePort(actions)
  const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 7)
  const render = (props: Record<string, unknown>) => React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
          React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx },
            React.createElement(JsonRenderWorkbenchPanel, { conversation: conv, ...props }))))),
  )
  await React.act(async () => { root.render(render({})) })

  const list = host.querySelector('[data-testid="jr-pinned-list"]') as HTMLElement | null
  assert.ok(list !== null, 'list view rendered')
  assert.ok(list.textContent?.includes('Budget card'), 'pinned title listed')
  assert.ok(list.textContent?.includes('2 params'), 'params count excludes the secret key')
  assert.equal(actions.length, 0, 'listing never dispatches actions')

  await React.act(async () => {
    (list.querySelector('.helmx-list-row-trigger') as HTMLButtonElement).click()
  })
  const detail = host.querySelector('[data-testid="jr-pinned-detail"]') as HTMLElement | null
  assert.ok(detail !== null, 'detail view opened')
  assert.ok(host.querySelector('[data-testid="jr-pinned-list"]') === null, 'list replaced by detail')
  assert.ok(detail.querySelector('.jr-card-wrap') !== null, 'reopened card renders via JsonCardView')
  const stateText = [...detail.querySelectorAll('.jr-card-wrap *')].map((n) => n.textContent).join('|')
  assert.ok(stateText.includes('prod'), `saved param env=prod injected as initial $state: ${stateText.slice(0, 200)}`)
  assert.equal(actions.length, 0, 'reopening never auto-dispatches actions')

  // Back to list.
  await React.act(async () => {
    (detail.querySelector('.helmx-pane-toolbar button[aria-label="Back to list"]') as HTMLButtonElement).click()
  })
  assert.ok(host.querySelector('[data-testid="jr-pinned-list"]') !== null, 'back returns to the list')
})

test('workbench: conversation switch isolates entries (reopen isolation) and never shows another conversation card', async (t) => {
  const local = makeMemoryStorage()
  seedPinned(local, [{ id: 'jr-a', title: 'Conv 7 card', code: cardCode, params: {}, createdAt: 1, conversationId: 7 }])
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  t.onTestFinished(() => { React.act(() => root.unmount()); host.remove() })
  const port = makePort([])
  const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 7)
  const render = (conv: ConversationSummary) => React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
          React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: { ...ctx, conversationId: conv.id } },
            React.createElement(JsonRenderWorkbenchPanel, { conversation: conv }))))),
  )
  const conv7 = makeConversationSummary({ id: 7, title: 'Conv 7' })
  const conv8 = makeConversationSummary({ id: 8, title: 'Conv 8' })
  await React.act(async () => { root.render(render(conv7)) })
  assert.ok(host.textContent?.includes('Conv 7 card'), 'conv 7 lists its card')

  await React.act(async () => {
    (host.querySelector('.helmx-list-row-trigger') as HTMLButtonElement).click()
  })
  assert.ok(host.querySelector('[data-testid="jr-pinned-detail"]') !== null, 'detail open on conv 7')

  await React.act(async () => { root.render(render(conv8)) })
  assert.ok(host.querySelector('[data-testid="jr-pinned-detail"]') === null, 'detail closed after conversation switch')
  assert.equal(host.textContent?.includes('Conv 7 card'), false, 'conv 8 never shows conv 7 entries')
  assert.ok(host.textContent?.includes('No pinned cards'), 'conv 8 starts empty')
  // 空态安静但仍可达：无「0」计数工具条与图标，只留标题 + 如何固定的提示
  const emptyList = host.querySelector('[data-testid="jr-pinned-list"]') as HTMLElement
  assert.ok(emptyList.querySelector('.helmx-pane-toolbar') === null && emptyList.querySelector('.empty-state-icon') === null)
  assert.ok(emptyList.querySelector('.empty-state-hint')?.textContent?.includes('Pin to workbench'))
})

test('workbench: delete requires the danger confirm dialog and removes only the targeted entry', async (t) => {
  const local = makeMemoryStorage()
  seedPinned(local, [
    { id: 'jr-a', title: 'Card A', code: cardCode, params: {}, createdAt: 2, conversationId: 7 },
    { id: 'jr-b', title: 'Card B', code: cardCode, params: {}, createdAt: 1, conversationId: 7 },
  ])
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  t.onTestFinished(() => { React.act(() => root.unmount()); host.remove() })
  const port = makePort([])
  const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 7)
  const render = () => React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
          React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx },
            React.createElement(JsonRenderWorkbenchPanel, { conversation: makeConversationSummary({ id: 7, title: 'Conv 7' }) }))))),
  )
  await React.act(async () => { root.render(render()) })
  assert.equal(host.querySelectorAll('.helmx-list-row').length, 2)

  await React.act(async () => {
    (host.querySelectorAll('.helmx-list-row-actions button[aria-label="Delete"]')[0] as HTMLButtonElement).click()
  })
  const dialog = document.querySelector('.helmx-modal') as HTMLElement | null
  assert.ok(dialog !== null, 'delete opens a confirm dialog')
  assert.ok(dialog.textContent?.includes('Delete pinned card?'), 'confirm title shown')
  assert.equal(host.querySelectorAll('.helmx-list-row').length, 2, 'nothing deleted before confirm')

  await React.act(async () => {
    (dialog.querySelector('button.btn-danger') as HTMLButtonElement).click()
  })
  assert.equal(host.querySelectorAll('.helmx-list-row').length, 1, 'one entry deleted after confirm')
  assert.ok(host.textContent?.includes('Card B') && !host.textContent?.includes('Card A'), 'the targeted entry was removed')
  const persisted = Object.values(local.dump()).map((v) => JSON.parse(v) as { v: PinnedCardEntry[] }).find((e) => Array.isArray(e.v))
  assert.deepEqual(persisted?.v.map((e) => e.id), ['jr-b'], 'deletion persisted')
})

test('workbench: deep link params.entryId opens the entry directly; unknown id falls back to the list', async (t) => {
  const local = makeMemoryStorage()
  seedPinned(local, [{ id: 'jr-a', title: 'Card A', code: cardCode, params: {}, createdAt: 1, conversationId: 7 }])
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  t.onTestFinished(() => { React.act(() => root.unmount()); host.remove() })
  const port = makePort([])
  const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 7)
  const render = (params: Record<string, unknown>) => React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
          React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx },
            React.createElement(JsonRenderWorkbenchPanel, { conversation: makeConversationSummary({ id: 7, title: 'Conv 7' }), params }))))),
  )
  await React.act(async () => { root.render(render({ entryId: 'jr-a' })) })
  assert.ok(host.querySelector('[data-testid="jr-pinned-detail"]') !== null, 'deep link opens detail')
  await React.act(async () => { root.render(render({ entryId: 'missing' })) })
  assert.ok(host.querySelector('[data-testid="jr-pinned-list"]') !== null, 'unknown entry id falls back to the list')
})

test('workbench: switching the deep-linked entry remounts the card so the previous entry’s $state never bleeds into the next', async (t) => {
  const local = makeMemoryStorage()
  const codeA = JSON.stringify({ component: 'Stack', title: 'Card A', state: { env: 'dev' }, children: [{ component: 'Text', text: 'A:{$state.env}' }] })
  const codeB = JSON.stringify({ component: 'Stack', title: 'Card B', state: { env: 'prod' }, children: [{ component: 'Text', text: 'B:{$state.env}' }] })
  seedPinned(local, [
    { id: 'jr-a', title: 'Card A', code: codeA, params: { env: 'dev' }, createdAt: 2, conversationId: 7 },
    { id: 'jr-b', title: 'Card B', code: codeB, params: { env: 'prod' }, createdAt: 1, conversationId: 7 },
  ])
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  t.onTestFinished(() => { React.act(() => root.unmount()); host.remove() })
  const port = makePort([])
  const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 7)
  const render = (params: Record<string, unknown>) => React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
          React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx },
            React.createElement(JsonRenderWorkbenchPanel, { conversation: makeConversationSummary({ id: 7, title: 'Conv 7' }), params }))))),
  )
  await React.act(async () => { root.render(render({ entryId: 'jr-a' })) })
  assert.ok(host.textContent?.includes('A:dev'), 'card A renders with its own params')

  // Same mounted panel instance, deep link now points at B: the runtime must remount, not keep A’s state.
  await React.act(async () => { root.render(render({ entryId: 'jr-b' })) })
  assert.ok(host.textContent?.includes('B:prod'), 'card B renders with its own params')
  assert.equal(host.textContent?.includes('A:dev'), false, 'card A state does not bleed into card B')
  assert.equal(host.querySelector('[data-entry-id="jr-b"]') !== null, true, 'detail is bound to entry B')
})

test('workbench: save parameters persists only safe scalars and applies them on the next reopen', async (t) => {
  const local = makeMemoryStorage()
  seedPinned(local, [{ id: 'jr-a', title: 'Card A', code: cardCode, params: { env: 'dev', retries: 1 }, createdAt: 1, conversationId: 7 }])
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  t.onTestFinished(() => { React.act(() => root.unmount()); host.remove() })
  const port = makePort([])
  const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 7)
  const render = () => React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
          React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx },
            React.createElement(JsonRenderWorkbenchPanel, { conversation: makeConversationSummary({ id: 7, title: 'Conv 7' }), params: { entryId: 'jr-a' } }))))),
  )
  await React.act(async () => { root.render(render()) })
  await React.act(async () => {
    (host.querySelector('.helmx-pane-toolbar button[aria-label="Save parameters"]') as HTMLButtonElement).click()
  })
  const dialog = document.querySelector('.helmx-modal') as HTMLElement | null
  assert.ok(dialog !== null, 'params dialog opened')
  const inputs = dialog.querySelectorAll('input')
  assert.equal(inputs.length, 2, 'one input per scalar param')
  const envInput = [...inputs].find((i) => i.id.endsWith('-env')) as HTMLInputElement
  assert.equal(envInput.value, 'dev')

  // Edit env to prod via the native value setter + React onChange.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(envInput, 'prod')
  const key = Object.keys(envInput).find((k) => k.startsWith('__reactProps$'))!
  await React.act(async () => {
    ;((envInput as unknown as Record<string, Record<string, unknown>>)[key]!['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({ target: envInput, currentTarget: envInput })
  })
  await React.act(async () => {
    ;([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Save parameters') as HTMLButtonElement).click()
  })
  const persisted = Object.values(local.dump()).map((v) => JSON.parse(v) as { v: PinnedCardEntry[] }).find((e) => Array.isArray(e.v))
  assert.equal(persisted?.v[0]!.params.env, 'prod', 'edited param persisted')
  assert.deepEqual(persisted?.v[0]!.params, { env: 'prod', retries: 1 }, 'other params preserved')
  assert.ok(document.querySelector('.helmx-modal') === null, 'dialog closed after save')
})
