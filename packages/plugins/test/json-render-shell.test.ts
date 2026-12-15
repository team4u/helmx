/**
 * builtin:json-render card shell + pinned model tests (real esbuild-compiled bundle):
 * unified toolbar (source / copy / pin / fullscreen / fold), refresh visibility bound to the runtime's
 * `refresh` declaration, streaming hand-off with zero interaction, and pinned-model sanitisation.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import type { UiStateStorageLike } from '@helmx/ui'
import {
  collectBindKeys, computeCardId, derivePinnedTitle, isPinnedCardEntry, isSecretParamKey, parsePersistedPinnedCards, pickPinnableParams,
  pinnedCardsByteSize, pinnedCardsEqual, removePinnedCard, upsertPinnedCard, PINNED_CARDS_MAX_BYTES, PINNED_CARDS_MAX_ENTRIES,
  type PinnedCardEntry,
} from '../src/json-render/client/workspace/pinned-model.js'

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
const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-jr-shell-'))
process.on('exit', () => { try { rmSync(cacheDir, { recursive: true, force: true }) } catch { /* ignore */ } })
async function loadBundle<T>(entry: string, outName: string): Promise<T> {
  const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, entry, cacheDir)
  const modPath = join(cacheDir, outName)
  writeFileSync(modPath, compiled.code, 'utf8')
  return (await import(pathToFileURL(modPath).href)) as T
}

type CodeBlockProps = { language: string; code: string; conversationId?: number; chrome?: 'standalone' | 'embedded'; readOnlyPreview?: boolean; streaming?: boolean; interrupted?: boolean }
const { JsonRenderCodeBlock } = await loadBundle<{ JsonRenderCodeBlock: React.ComponentType<CodeBlockProps> }>('index.tsx', 'index.mjs')

// ---------------------------------------------------------------------------
// Pure model
// ---------------------------------------------------------------------------

test('pickPinnableParams: only safe, non-secret scalar keys survive; results/objects/prototype keys are dropped', () => {
  const picked = pickPinnableParams({
    env: 'prod', retries: 3, dryRun: false, 'target-dir': '/srv',
    apiKey: 'sk-live-xxxxxxxx', password: 'hunter2', 'x-secret': 'v', token: 't',
    __proto__: 'x', constructor: 'y', 'bad key': 'z',
    nested: { a: 1 }, list: [1], nil: null, unf: undefined, nan: Number.NaN, inf: Number.POSITIVE_INFINITY,
    leaked: 'Bearer abcdefghijklmnop', big: 'x'.repeat(2_001),
  } as Record<string, unknown>)
  assert.deepEqual(picked, { env: 'prod', retries: 3, dryRun: false, 'target-dir': '/srv' })
  assert.equal(isSecretParamKey('API_KEY'), true)
  assert.equal(isSecretParamKey('environment'), false)
  assert.deepEqual(pickPinnableParams(undefined as unknown as Record<string, unknown>), {})
  assert.deepEqual(pickPinnableParams(null as unknown as Record<string, unknown>), {})
})

test('parsePersistedPinnedCards drops malformed entries, re-sanitises params, caps the list; upsert/remove are pure', () => {
  const good = { id: 'a', title: 'A', code: '{"component":"Text"}', params: { env: 'prod', apiKey: 'sk-live-xxxxxxxxxx' }, createdAt: 1, conversationId: 7 }
  const parsed = parsePersistedPinnedCards([good, { id: 'b' }, 'junk', null, { ...good, id: 'c', code: '' }])!
  assert.equal(parsed.length, 1)
  assert.deepEqual(parsed[0]!.params, { env: 'prod' })
  assert.equal(parsePersistedPinnedCards('nope'), undefined)

  let list: PinnedCardEntry[] = []
  for (let i = 0; i < PINNED_CARDS_MAX_ENTRIES + 3; i++) list = upsertPinnedCard(list, { id: `c${i}`, title: `t${i}`, code: '{}', params: {}, createdAt: i })
  assert.equal(list.length, PINNED_CARDS_MAX_ENTRIES)
  assert.equal(list[0]!.id, `c${PINNED_CARDS_MAX_ENTRIES + 2}`, 'most recent first')
  assert.equal(list.some((e) => e.id === 'c0'), false, 'oldest overflow dropped')
  const rePinned = upsertPinnedCard(list, { ...list[5]!, title: 'renamed', createdAt: 999 })
  assert.equal(rePinned[0]!.id, list[5]!.id, 're-pin moves the entry to the top')
  assert.equal(rePinned.length, PINNED_CARDS_MAX_ENTRIES)
  assert.deepEqual(removePinnedCard(rePinned, rePinned[0]!.id).length, PINNED_CARDS_MAX_ENTRIES - 1, 'remove is pure')
  assert.equal(isPinnedCardEntry({ id: 'x', title: 't', code: '{}', params: {}, createdAt: 1, conversationId: 0 }), false)
})

test('collectBindKeys gathers only safe bind keys; pickPinnableParams with bindKeys drops derived state', () => {
  const root = {
    props: { bind: 'region' },
    children: [
      { props: { bind: '__proto__' }, children: [] },
      { props: { bind: 'bad key' }, children: [] },
      { props: { bind: 'target-dir' }, children: [{ props: { bind: 'nested' }, children: [] }] },
      { props: { value: 'x' }, children: [] },
    ],
  }
  assert.deepEqual([...collectBindKeys(root)].sort(), ['nested', 'region', 'target-dir'])
  assert.equal(collectBindKeys(null).size, 0)
  const state = { region: 'west', env: 'prod', apiKey: 'sk-live-xxxxxxxxxx', nested: true, 'target-dir': '/srv' }
  assert.deepEqual(pickPinnableParams(state, collectBindKeys(root)), { region: 'west', nested: true, 'target-dir': '/srv' })
  // Without a whitelist (re-sanitising stored entries) every safe non-secret scalar survives.
  assert.deepEqual(pickPinnableParams(state), { region: 'west', env: 'prod', nested: true, 'target-dir': '/srv' })
})

test('upsert respects the storage byte budget without letting one huge card evict the workspace; equality compares params', () => {
  const base: PinnedCardEntry = { id: 'a', title: 'A', code: '{}', params: { env: 'dev' }, createdAt: 1 }
  const huge: PinnedCardEntry = { id: 'huge', title: 'H', code: 'x'.repeat(PINNED_CARDS_MAX_BYTES + 10), params: {}, createdAt: 2 }
  assert.deepEqual(upsertPinnedCard([base], huge), [base], 'an entry larger than the budget is rejected, existing entries untouched')

  // Many medium entries: oldest are evicted until the list fits the budget.
  const medium: PinnedCardEntry = { id: 'm', title: 'M', code: 'y'.repeat(6_000), params: {}, createdAt: 0 }
  let list: PinnedCardEntry[] = []
  for (let i = 0; i < 10; i++) list = upsertPinnedCard(list, { ...medium, id: `m${i}`, createdAt: i })
  assert.ok(pinnedCardsByteSize(list) <= PINNED_CARDS_MAX_BYTES, 'list fits the byte budget')
  assert.ok(list.length < 10, 'oldest entries evicted to meet the budget')
  assert.equal(list[0]!.id, 'm9', 'most recent kept')

  assert.equal(pinnedCardsEqual([base], [{ ...base, params: { env: 'dev' } }]), true)
  assert.equal(pinnedCardsEqual([base], [{ ...base, params: { env: 'prod' } }]), false, 'param value difference detected')
  assert.equal(pinnedCardsEqual([base], [{ ...base, params: { env: 'dev', extra: 1 } }]), false, 'param key count difference detected')
  assert.equal(pinnedCardsEqual([base, base], [base]), false)
})

test('computeCardId is stable per (source, conversation) and differs across conversations; derivePinnedTitle prefers root title', () => {
  const id1 = computeCardId('{"component":"Text"}', 7)
  assert.equal(id1, computeCardId('{"component":"Text"}', 7))
  assert.notEqual(id1, computeCardId('{"component":"Text"}', 8))
  assert.notEqual(id1, computeCardId('{"component":"Text","x":1}', 7))
  assert.match(computeCardId('x', undefined), /^jr-[0-9a-z]+$/)
  assert.equal(derivePinnedTitle({ title: '  Deploy  ' }, 'ui'), 'Deploy')
  assert.equal(derivePinnedTitle({ props: { title: 'Nested' } }, 'ui'), 'Nested')
  assert.equal(derivePinnedTitle({ component: 'Text' }, 'ui'), 'ui')
  assert.equal(derivePinnedTitle({ title: 'x'.repeat(100) }, 'ui').length, 80)
})

// ---------------------------------------------------------------------------
// DOM: shell toolbar, pin persistence, streaming hand-off, refresh visibility
// ---------------------------------------------------------------------------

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

function mountRoot(t: { onTestFinished: (fn: () => void | Promise<void>) => void }) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  return { container, root }
}

const openedWorkbench: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> }> = []
const actionCalls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
function makePort(notifications: Array<{ message: string; tone?: string }>, actions = actionCalls) {
  return {
    openWorkbench: (frame: { tab?: string; conversationId?: number; params?: Record<string, unknown> }) => { openedWorkbench.push(frame) },
    invokePluginAction: async (pluginId: string, actionId: string, input: unknown, conversationId?: number) => { actions.push({ pluginId, actionId, input, conversationId }); return { total: 7 } },
    getAuthenticated: () => false, subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark', subscribePrefs: () => () => {},
    getLocale: () => 'en', subscribeLocale: () => () => {},
    submitConversationInput: async () => {},
    notify: (message: string, tone?: string) => { notifications.push({ message, tone }) },
    openTarget: () => {},
    getPluginDocValue: () => undefined, subscribePluginDoc: () => () => {},
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: false }),
    subscribeSessionDoc: () => () => {},
  } as unknown as PluginClientHostPort
}

function renderCodeBlock(root: ReturnType<typeof mountRoot>['root'], props: CodeBlockProps, conversationId: number | undefined, uiStore: InstanceType<typeof HelmxUi.UiStateStore>, actions = actionCalls) {
  const { PluginClientContext, PluginClientHostContext } = HelmxPluginClient
  const port = makePort([], actions)
  const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', conversationId)
  const el = React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(PluginClientHostContext.Provider, { value: port },
          React.createElement(PluginClientContext.Provider, { value: ctx },
            React.createElement(JsonRenderCodeBlock, { ...props, conversationId }))))),
  )
  React.act(() => { root.render(el) })
}

test('CardShell: toolbar renders source/copy/pin/fullscreen; pin persists to conv scope and survives remount; unpin removes', async (t) => {
  const local = makeMemoryStorage()
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const code = JSON.stringify({ component: 'Stack', title: 'Deploy card', children: [{ component: 'Text', text: 'hello' }] })
  renderCodeBlock(root, { language: 'ui', code }, 42, uiStore)

  const shell = container.querySelector('.jr-shell') as HTMLElement | null
  assert.ok(shell !== null, 'card renders inside the unified shell')
  assert.ok(container.querySelector('.jr-shell-title')?.textContent === 'Deploy card')
  const labels = [...container.querySelectorAll('.jr-shell-toolbar button')].map((b) => b.getAttribute('aria-label'))
  for (const expected of ['View source', 'Copy data', 'Pin to workbench', 'Fullscreen']) assert.ok(labels.includes(expected), `toolbar has ${expected}: ${labels.join(',')}`)
  assert.ok(labels.includes('Refresh data') === false, 'no refresh button when the spec declares no refresh')

  await React.act(async () => {
    (container.querySelector('.jr-shell-toolbar button[aria-label="Pin to workbench"]') as HTMLButtonElement).click()
  })
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Unpin from workbench"]') !== null, 'pin toggles to unpin')
  assert.deepEqual(openedWorkbench.at(-1), { tab: 'plugin:builtin:json-render/pinned-cards', conversationId: 42, params: { entryId: shell!.dataset['cardId'] } }, 'pin opens the workbench on the new entry')
  const persistedRaw = Object.entries(local.dump()).find(([k]) => k.includes('jr-pinned-cards'))
  assert.ok(persistedRaw !== undefined, 'pin persisted under plugin owner + conv scope')
  assert.ok(persistedRaw[0].includes('conv%3A42') || persistedRaw[0].includes('conv:42'), `persisted key carries conv scope: ${persistedRaw[0]}`)
  const envelope = JSON.parse(persistedRaw[1]) as { v: PinnedCardEntry[]; t: number }
  assert.equal(envelope.v[0]!.code, code, 'pin stores the verbatim spec source')
  assert.equal(envelope.v[0]!.conversationId, 42)

  // Unmount + remount with the same conversation: pinned state restores from storage.
  React.act(() => { root.unmount() })
  const root2 = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root2.unmount()) })
  renderCodeBlock(root2, { language: 'ui', code }, 42, uiStore)
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Unpin from workbench"]') !== null, 'pinned state survives remount (local tier)')

  await React.act(async () => {
    (container.querySelector('.jr-shell-toolbar button[aria-label="Unpin from workbench"]') as HTMLButtonElement).click()
  })
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Pin to workbench"]') !== null, 'unpin restores pin button')
})

test('CardShell: view source opens the source dialog with the raw code; fullscreen re-renders the card inside a fullscreen modal', async (t) => {
  const uiStore = new HelmxUi.UiStateStore({ localStorage: makeMemoryStorage(), sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const code = JSON.stringify({ component: 'Text', text: 'src' }, null, 2)
  renderCodeBlock(root, { language: 'ui', code }, 42, uiStore)

  await React.act(async () => {
    (container.querySelector('.jr-shell-toolbar button[aria-label="View source"]') as HTMLButtonElement).click()
  })
  const pre = document.querySelector('.helmx-modal .jr-shell-pre') as HTMLElement | null
  assert.ok(pre !== null, 'source dialog renders inside ModalDialog')
  assert.equal(pre.textContent, code, 'source dialog shows the verbatim code')

  await React.act(async () => {
    (container.querySelector('.jr-shell-toolbar button[aria-label="Fullscreen"]') as HTMLButtonElement).click()
  })
  const fullscreen = document.querySelector('.helmx-modal.jr-shell-fullscreen-dialog') as HTMLElement | null
  assert.ok(fullscreen !== null, 'fullscreen opens a ModalDialog')
  assert.ok(fullscreen.querySelector('.jr-shell--fullscreen .jr-card-wrap') !== null, 'card body re-renders inside fullscreen')
})

test('streaming / interrupted fences render the stream module and never mount the interactive card; closing the fence swaps to the real card in place', async (t) => {
  const uiStore = new HelmxUi.UiStateStore({ localStorage: makeMemoryStorage(), sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const partial = '{"component":"Stack","title":"Arriving","children":[{"component":"Text","text":"streaming'
  // Streaming frame: the stream module owns the markup (`data-streaming`), the shell / card view are absent.
  renderCodeBlock(root, { language: 'ui', code: partial, streaming: true }, 42, uiStore)
  const stream = container.querySelector('.jr-stream[data-streaming="true"]') as HTMLElement | null
  assert.ok(stream !== null, 'streaming frame renders the stream placeholder')
  assert.ok(container.querySelector('.jr-shell[data-card-id]') === null, 'no interactive card shell while streaming')
  assert.ok(container.querySelector('.jr-card-wrap') === null, 'no interactive card body while streaming')
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Pin to workbench"]') === null, 'no pin action while streaming')
  assert.ok(container.querySelector('.jr-stream-preview[inert]') !== null, 'progressive preview is inert (no interaction)')

  // Interrupted frame (same mounted instance, no remount): distinguished from streaming, still no card.
  renderCodeBlock(root, { language: 'ui', code: partial, interrupted: true }, 42, uiStore)
  assert.ok(container.querySelector('.jr-stream[data-interrupted="true"]') !== null, 'interrupted frame is distinguished from streaming')
  assert.ok(container.querySelector('.jr-stream[data-streaming]') === null, 'interrupted is not reported as still streaming')
  assert.ok(container.querySelector('.jr-card-wrap') === null, 'no interactive card body when interrupted')

  // Closed frame (same instance): the host clears both flags and the real card mounts in place.
  const closed = `${partial}"}]}`
  renderCodeBlock(root, { language: 'ui', code: closed }, 42, uiStore)
  assert.ok(container.querySelector('.jr-stream') === null, 'stream placeholder unmounted once the fence closed')
  const shell = container.querySelector('.jr-shell[data-card-id]') as HTMLElement | null
  assert.ok(shell !== null, 'closed frame renders the unified card shell')
  assert.ok(shell!.querySelector('.jr-card-wrap') !== null, 'closed frame mounts the runtime card view')
  assert.ok(shell!.textContent?.includes('streaming'), 'card content rendered from the now-valid spec')
})

test('refresh: button appears only for a root refresh directive (helmx:action + resultKey), click re-dispatches and the $result snapshot updates in place', async (t) => {
  const local = makeMemoryStorage()
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const actions: typeof actionCalls = []
  const refreshCode = JSON.stringify({
    component: 'Stack', title: 'Quota',
    result: { quota: { total: 1 } },
    refresh: { type: 'helmx:action', pluginId: 'builtin:nodes', actionId: 'quota', input: { node: 'local' }, resultKey: 'quota' },
    children: [{ component: 'Text', text: 'total={$result.quota.total}' }],
  })
  renderCodeBlock(root, { language: 'ui', code: refreshCode }, 42, uiStore, actions)
  assert.ok(container.textContent?.includes('total=1'), 'initial snapshot (root result) shows before any click')
  assert.equal(actions.length, 0, 'mounting a historical card never auto-dispatches the refresh action')

  const refreshBtn = container.querySelector('.jr-shell-toolbar button[aria-label="Refresh data"]') as HTMLButtonElement | null
  assert.ok(refreshBtn !== null, 'refresh button shown when the spec declares a valid refresh directive')
  await React.act(async () => { refreshBtn!.click() })
  await React.act(async () => { await Promise.resolve() })
  assert.deepEqual(actions.map((a) => a.actionId), ['quota'], 'clicking refresh dispatches the declared action once')
  assert.ok(container.textContent?.includes('total=7'), 'the host result replaces the snapshot in place')
  assert.equal(container.querySelector('.jr-shell-toolbar button[aria-label="Refresh data"]') !== null, true, 'refresh stays available for another explicit click')

  // A spec whose root declares no `refresh` never shows the button. (An *invalid* root `refresh` is a
  // different case: whether normalisation degrades the card or only that capability is @schema's call, so
  // the "no button" guarantee for it lives in the dedicated spec-switch test below, written resolution-agnostic.)
  const noRefresh = JSON.stringify({ component: 'Text', text: 'plain card' })
  renderCodeBlock(root, { language: 'ui', code: noRefresh }, 42, uiStore, actions)
  assert.ok(container.querySelector('.jr-card-wrap') !== null, 'a spec without refresh still renders the card')
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Refresh data"]') === null, 'no refresh declaration: no button')
})

test('refresh control is discarded when the card degrades (spec switch): no stale button, no stale handle', async (t) => {
  const local = makeMemoryStorage()
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const actions: typeof actionCalls = []
  const withRefresh = JSON.stringify({
    component: 'Stack', title: 'Quota',
    refresh: { type: 'helmx:action', pluginId: 'builtin:nodes', actionId: 'quota', input: { node: 'local' }, resultKey: 'quota' },
    children: [{ component: 'Text', text: 'x' }],
  })
  renderCodeBlock(root, { language: 'ui', code: withRefresh }, 42, uiStore, actions)
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Refresh data"]') !== null, 'refresh shown for the valid spec')

  // Same mounted instance, now a root whose `refresh` is invalid (#38: send is not a refresh directive).
  // Whether @schema degrades the whole root or only the capability is its call (#276); this test is written
  // resolution-agnostic and pins only the shell's own invariants: no stale control, an honest diagnostic.
  const invalidRefresh = JSON.stringify({ component: 'Text', text: 'x', refresh: { type: 'helmx:send', text: 'nope' } })
  renderCodeBlock(root, { language: 'ui', code: invalidRefresh }, 42, uiStore, actions)
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Refresh data"]') === null, 'no stale refresh button from the previous spec (#275)')
  const diagnosed = container.querySelector('.callout-warn') !== null
  const bodyShown = container.querySelector('.jr-card-wrap') !== null
  assert.ok(diagnosed || bodyShown, 'the invalid refresh yields either a diagnostic callout or a normally rendered card body')
  if (bodyShown) {
    // Capability-only degradation: the card renders and the problem is surfaced inline, never silently dropped.
    assert.ok(diagnosed, 'a rendered card with an invalid refresh must still surface the diagnostic inline (no silent degradation)')
  }

  // Degraded -> valid again re-publishes a fresh control bound to the *new* card's handle.
  const withRefresh2 = JSON.stringify({
    component: 'Stack', title: 'Quota 2',
    refresh: { type: 'helmx:action', pluginId: 'builtin:nodes', actionId: 'quota2', input: { node: 'local' }, resultKey: 'quota' },
    children: [{ component: 'Text', text: 'y' }],
  })
  renderCodeBlock(root, { language: 'ui', code: withRefresh2 }, 42, uiStore, actions)
  const btn = container.querySelector('.jr-shell-toolbar button[aria-label="Refresh data"]') as HTMLButtonElement | null
  assert.ok(btn !== null, 'refresh re-published for the new valid card')
  await React.act(async () => { btn!.click() })
  await React.act(async () => { await Promise.resolve() })
  assert.deepEqual(actions.map((a) => a.actionId), ['quota2'], 'the re-published control dispatches the new card action, never the stale one')
})

test('pin persists only $state keys the spec binds to a control; state:set derivations, secrets, $data and $result never persist', async (t) => {
  const local = makeMemoryStorage()
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  // `region` is bound to a control (reusable parameter); `env` is only ever written by a state:set
  // derivation from $row/$category, so it is runtime state, not a user-authored parameter (#111-1).
  const code = JSON.stringify({
    component: 'Stack', title: 'Params card',
    state: { region: 'all', env: 'dev', apiKey: 'sk-live-xxxxxxxxxx' },
    data: { rows: [1, 2, 3] },
    result: { quota: { total: 9 } },
    children: [
      { component: 'Select', label: 'Region', bind: 'region', options: [{ label: 'All', value: 'all' }, { label: 'West', value: 'west' }] },
      { component: 'Button', label: 'Pick', action: { type: 'state:set', key: 'env', value: 'prod' } },
    ],
  })
  renderCodeBlock(root, { language: 'ui', code }, 42, uiStore)
  await React.act(async () => {
    ;([...container.querySelectorAll('.jr-card-wrap button')].find((b) => b.textContent?.includes('Pick')) as HTMLButtonElement).click()
  })
  await React.act(async () => {
    (container.querySelector('.jr-shell-toolbar button[aria-label="Pin to workbench"]') as HTMLButtonElement).click()
  })
  const persistedRaw = Object.entries(local.dump()).find(([k]) => k.includes('jr-pinned-cards'))
  assert.ok(persistedRaw !== undefined)
  const envelope = JSON.parse(persistedRaw[1]) as { v: PinnedCardEntry[] }
  assert.deepEqual(envelope.v[0]!.params, { region: 'all' }, 'only the control-bound key (with its initial value) is persisted as a parameter')
  assert.equal(JSON.stringify(envelope.v[0]!.params).includes('prod'), false, 'the state:set derivation is runtime state, not a parameter')
  assert.equal(JSON.stringify(envelope.v[0]!.params).includes('dev'), false, 'unbound initial state is not a parameter')
  // Boundary: `params` never carries secrets; the verbatim spec `code` is stored as authored (static data rides
  // with the source per #19), so a model that embeds a secret in the spec itself is a spec problem, not a pin leak.
  assert.equal(JSON.stringify(envelope.v[0]!.params).includes('sk-live'), false, 'secret $state key never lands in params')
  assert.equal(envelope.v[0]!.code, code, 'spec source is stored verbatim (static data rides with the source)')
  assert.equal(JSON.stringify(envelope.v[0]!.params).includes('quota'), false, '$result never persists')
})

test('pin control is hidden on surfaces without a conversation scope instead of persisting nothing silently', async (t) => {
  const local = makeMemoryStorage()
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const code = JSON.stringify({ component: 'Text', text: 'orphan surface' })
  renderCodeBlock(root, { language: 'ui', code }, undefined, uiStore)
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Pin to workbench"]') === null, 'no pin button without a conversation (#111-2)')
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="View source"]') !== null, 'other toolbar actions remain')
  assert.equal(Object.keys(local.dump()).length, 0, 'nothing written to an unscoped store')
})

test('streaming placeholder hands "view source" to the unified source dialog showing the partial code', async (t) => {
  const local = makeMemoryStorage()
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const partial = '{"component":"Stack","title":"Arriving","children":[{"component":"Text","text":"streaming'
  renderCodeBlock(root, { language: 'ui', code: partial, streaming: true }, 42, uiStore)
  const viewSource = [...container.querySelectorAll('.jr-stream button')].find((b) => b.textContent?.includes('View source')) as HTMLButtonElement | undefined
  assert.ok(viewSource !== undefined, 'streaming placeholder exposes a view-source action')
  await React.act(async () => { viewSource!.click() })
  const pre = document.querySelector('.helmx-modal .jr-shell-pre') as HTMLElement | null
  assert.ok(pre !== null, 'unified CardSourceDialog opens for the streaming fence')
  assert.equal(pre.textContent, partial, 'dialog shows the partial source verbatim')
  assert.ok(container.querySelector('.jr-card-wrap') === null, 'still no interactive card while streaming')
})
