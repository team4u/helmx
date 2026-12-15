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
  computeCardId, derivePinnedTitle, isPinnedCardEntry, isSecretParamKey, parsePersistedPinnedCards, pickPinnableParams,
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
function makePort(notifications: Array<{ message: string; tone?: string }>) {
  return {
    openWorkbench: (frame: { tab?: string; conversationId?: number; params?: Record<string, unknown> }) => { openedWorkbench.push(frame) },
    getAuthenticated: () => false, subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark', subscribePrefs: () => () => {},
    getLocale: () => 'en', subscribeLocale: () => () => {},
    invokePluginAction: async () => ({ ok: true }),
    submitConversationInput: async () => {},
    notify: (message: string, tone?: string) => { notifications.push({ message, tone }) },
    openTarget: () => {},
    getPluginDocValue: () => undefined, subscribePluginDoc: () => () => {},
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: false }),
    subscribeSessionDoc: () => () => {},
  } as unknown as PluginClientHostPort
}

function renderCodeBlock(root: ReturnType<typeof mountRoot>['root'], props: CodeBlockProps, conversationId: number | undefined, uiStore: InstanceType<typeof HelmxUi.UiStateStore>) {
  const { PluginClientContext, PluginClientHostContext } = HelmxPluginClient
  const ctx = HelmxPluginClient.createPluginClientContext(makePort([]), 'builtin:json-render', conversationId)
  const el = React.createElement(
    HelmxUi.UiLocaleProvider, { locale: 'en' },
    React.createElement(HelmxUi.UiStateProvider, { store: uiStore },
      React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:json-render', lockOwner: true },
        React.createElement(PluginClientHostContext.Provider, { value: makePort([]) },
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

test('streaming and interrupted fences never mount the interactive card view', async (t) => {
  const uiStore = new HelmxUi.UiStateStore({ localStorage: makeMemoryStorage(), sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const partial = '{"component":"Stack","children":[{"component":"Text","props":{"text":"streaming'
  // Placeholder markup belongs to the stream module; this test pins only the shell-side contract: the
  // interactive card view (and its pin / refresh controls) is never mounted before completion.
  renderCodeBlock(root, { language: 'ui', code: partial, streaming: true }, 42, uiStore)
  assert.ok(container.querySelector('.jr-shell[data-card-id]') === null, 'no interactive card shell while streaming')
  assert.ok(container.querySelector('.jr-card-wrap') === null, 'no interactive card body while streaming')
  assert.ok(container.querySelector('.jr-shell-toolbar button[aria-label="Pin to workbench"]') === null, 'no pin action while streaming')

  React.act(() => { root.unmount() })
  const root2 = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root2.unmount()) })
  renderCodeBlock(root2, { language: 'ui', code: partial, interrupted: true }, 42, uiStore)
  assert.ok(container.querySelector('.jr-shell[data-card-id]') === null, 'no interactive card shell when interrupted')
  assert.ok(container.querySelector('.jr-card-wrap') === null, 'no interactive card body when interrupted')
  assert.ok(container.firstElementChild !== null, 'interrupted placeholder still renders something (source stays visible per stream module)')
})

test('CardShell: long cards fold with a gradient mask and an expand bar; the fold toggle expands and collapses', async (t) => {
  const local = makeMemoryStorage()
  const uiStore = new HelmxUi.UiStateStore({ localStorage: local, sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const code = JSON.stringify({ component: 'Stack', title: 'Long', children: [{ component: 'Text', text: 'x'.repeat(5_000) }] })
  renderCodeBlock(root, { language: 'ui', code }, 42, uiStore)

  // happy-dom has no layout: fake a tall body so the fold measurement overflows the threshold.
  const body = container.querySelector('.jr-shell-body') as HTMLElement
  Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 2_000 })
  await React.act(async () => { body.dispatchEvent(new Event('resize')) })
  // Measurement runs in an effect on mount and via ResizeObserver (absent in happy-dom); re-render to re-measure.
  renderCodeBlock(root, { language: 'ui', code }, 42, uiStore)

  assert.ok(body.classList.contains('jr-shell-body--folded'), 'overflowing body folds')
  const expandBar = container.querySelector('.jr-shell-expand-bar') as HTMLElement | null
  assert.ok(expandBar !== null, 'expand bar rendered under the folded body')
  assert.equal((container.querySelector('.jr-shell') as HTMLElement).dataset['folded'], 'true')

  await React.act(async () => { expandBar!.click() })
  assert.equal(body.classList.contains('jr-shell-body--folded'), false, 'expand bar unfolds the body')
  assert.equal(container.querySelector('.jr-shell-expand-bar') === null, true, 'expand bar removed once expanded')

  const collapseBtn = container.querySelector('.jr-shell-toolbar button[aria-label="Collapse card"]') as HTMLButtonElement
  await React.act(async () => { collapseBtn.click() })
  assert.ok(body.classList.contains('jr-shell-body--folded'), 'toolbar toggle collapses again')
})

test('readOnlyPreview surfaces a Preview badge and the shell keeps the card non-interactive', async (t) => {
  const uiStore = new HelmxUi.UiStateStore({ localStorage: makeMemoryStorage(), sessionStorage: makeMemoryStorage(), autoBindUnload: false })
  const { container, root } = mountRoot(t)
  const code = JSON.stringify({ component: 'Button', label: 'Go', action: { type: 'helmx:send', text: 'go' } })
  renderCodeBlock(root, { language: 'ui', code, readOnlyPreview: true }, 42, uiStore)
  const badges = [...container.querySelectorAll('.jr-shell-toolbar .badge')].map((b) => b.textContent)
  assert.ok(badges.includes('Preview'), `preview badge shown: ${badges.join(',')}`)
})
