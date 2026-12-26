import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeEach, test, type TestContext } from 'vitest'
import { createProxyMock } from '@helmx/test-kit'
import { buttonByText, createMemoryStorage, mustQuery, resetHappyDom, stubResizeObserver, withMockClipboard } from '@helmx/test-kit/dom'
import type { MarkdownCodeBlockProps, ToolViewProps } from '@helmx/protocol/browser'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import {
  computeCardId, createPinnedCardEntry, parsePersistedPinnedCards, pickPinnableParams, pinnedCardsByteSize, upsertPinnedCard,
  PINNED_CARDS_MAX_BYTES, PINNED_CARDS_MAX_ENTRIES, PINNED_CARDS_PERSIST_KEY, type PinnedCardEntry,
} from '../src/openui/client/workspace/pinned-model.js'
import { setupOpenUiClient } from './helpers/openui-client.js'

const { React, dom, persisted, loadBundle, choose, menu } = await setupOpenUiClient()
type Block = MarkdownCodeBlockProps & Pick<ToolViewProps, 'detail'>
const { OpenUiCodeBlock } = await loadBundle<{ OpenUiCodeBlock: React.ComponentType<Block> }>('index.tsx')
beforeEach(() => resetHappyDom())

const plain = 'root = Card([Text("Hello")], "Welcome")'
const editable = `root = Card([TextInput("Region", $region)], "Settings")
$region = "west"`
const refreshable = `root = Card([Text($quota)], "Quota", @Refresh("builtin:nodes.quota", {}, "quota"))
$quota = "Original"`

test('bound scalar parameters only, including on restore from untrusted storage', () => {
  const state = {
    region: 'east', enabled: false, count: 0, apiKey: 'sensitive', password: 'unsafe', credential: 'unsafe',
    env: 'derived', leaked: 'Authorization: Bearer abcdefghijklmnop', bad: Number.NaN, big: 'x'.repeat(2001),
    nested: { value: 1 }, array: [2], ['__proto__']: 'unsafe', constructor: 'unsafe', '$region': 'bad',
  }
  const keys = new Set(Object.keys(state))
  keys.delete('env')
  assert.deepEqual(pickPinnableParams(state, keys), { region: 'east', enabled: false, count: 0 })
  assert.deepEqual(pickPinnableParams(state, new Set()), {})
  const entry = createPinnedCardEntry({ title: 'Settings', code: editable, params: state, conversationId: 7, createdAt: 1 })
  assert.ok(entry)
  assert.deepEqual(entry.params, { region: 'east' })
  const polluted = { ...entry, params: state, result: { data: 'private' } }
  assert.deepEqual(parsePersistedPinnedCards([polluted, polluted, null, {}, { ...entry, conversationId: 8 }], 7), [entry])
  assert.deepEqual(parsePersistedPinnedCards([polluted], 8), [])
  assert.equal(parsePersistedPinnedCards('invalid', 7), undefined)
  assert.equal(createPinnedCardEntry({ ...entry, code: 'root = Card([Text("Bearer abcdefghijklmnop")])' }), undefined)
  assert.equal(createPinnedCardEntry({ ...entry, code: '{"component":"Text"}' }), undefined)
})

test('pin identity is scoped and stable, newest first, count and UTF-8 quotas preserve existing pins', () => {
  const id = computeCardId(plain, 7)
  assert.equal(id, computeCardId(plain, 7))
  assert.notEqual(id, computeCardId(plain, 8))
  assert.notEqual(id, computeCardId(editable, 7))
  const entry = { id, code: plain, title: 'Welcome', conversationId: 7, params: {}, createdAt: 1 }
  let list: readonly PinnedCardEntry[] = []
  for (let i = 0; i < PINNED_CARDS_MAX_ENTRIES + 3; i++) list = upsertPinnedCard(list, { ...entry, id: String(i) })
  assert.equal(list.length, PINNED_CARDS_MAX_ENTRIES)
  const moved = upsertPinnedCard(list, list[3]!)
  assert.equal(moved[0]!.id, list[3]!.id)
  assert.equal(moved.length, list.length)
  const huge = { ...entry, code: '大'.repeat(10_000) }
  assert.ok(pinnedCardsByteSize([huge]) > PINNED_CARDS_MAX_BYTES)
  assert.deepEqual(upsertPinnedCard(list, huge), list)
  for (let i = 0; i < 6; i++) list = upsertPinnedCard(list, { ...entry, id: `large${i}`, code: '大'.repeat(3_000) })
  assert.ok(pinnedCardsByteSize(list) <= PINNED_CARDS_MAX_BYTES)
  assert.ok(list.length < 6 && list[0]!.id === 'large5')
})

async function mount(t: TestContext, code: string, overrides: Partial<Block> = {}, local = createMemoryStorage()) {
  const opened: unknown[] = []
  const actions: string[] = []
  const port = createProxyMock<PluginClientHostPort>({
    getTheme: () => 'light', getLocale: () => 'en', subscribePrefs: () => () => {},
    subscribeActionCatalog: () => () => {},
    isActionCatalogReady: () => true,
    getActionManifest: id => id === 'builtin:nodes.quota' ? { pluginId: 'builtin:nodes', id: 'quota', description: 'Quota', readOnly: true, inputSchema: {}, outputSchema: {} } : undefined,
    invokePluginAction: async (_plugin, id) => { actions.push(id); return 'Updated' },
    submitConversationInput: async () => { actions.push('send') },
    notify: () => {}, openWorkbench: (frame) => { opened.push(frame) },
  } satisfies Partial<PluginClientHostPort>, () => undefined)
  const wrap = persisted(port, local)
  const render = (props: Partial<Block>) => {
    const block = { conversationId: 42, language: 'ui', code, ...props }
    return wrap(block.conversationId, React.createElement(OpenUiCodeBlock, block))
  }
  const mounted = await dom.mountDomRoot(render(overrides))
  t.onTestFinished(mounted.unmount)
  return { ...mounted, opened, actions, local, update: (props: Partial<Block>) => mounted.rerender(render(props)) }
}

test('only More is permanent, pin preserves verbatim source and opens the scoped workbench, unpin survives a cold restore', async (t) => {
  const first = await mount(t, editable)
  assert.equal(first.host.querySelectorAll('.openui-card > .helmx-card-header .openui-more').length, 1)
  assert.ok(first.host.textContent?.includes('Settings'))
  await dom.actType(mustQuery<HTMLInputElement>(first.host, 'input'), 'east')
  await choose(first.host, 'Pin to workbench')
  const entryId = computeCardId(editable, 42)
  assert.deepEqual(first.opened, [{ tab: 'plugin:builtin:openui/pinned-cards', conversationId: 42, params: { entryId } }])
  const key = first.local.key(0)!
  assert.ok(key.includes(PINNED_CARDS_PERSIST_KEY) && decodeURIComponent(key).includes('conv:42'))
  const [entry] = JSON.parse(first.local.getItem(key)!).v as PinnedCardEntry[]
  assert.equal(entry?.code, editable)
  assert.deepEqual(entry?.params, { region: 'east' })
  await first.unmount()
  const second = await mount(t, editable, {}, first.local)
  await choose(second.host, 'Unpin from workbench')
  assert.deepEqual(JSON.parse(first.local.getItem(key)!).v, [])
  assert.deepEqual(second.actions, [])
})

test('source dialog and clipboard use the original program, fullscreen moves one live card in both directions', async (t) => {
  const { host, actions } = await mount(t, editable)
  const field = mustQuery<HTMLInputElement>(host, 'input')
  await withMockClipboard(async ({ copied }) => {
    await choose(host, 'Copy source')
    assert.deepEqual(copied, [editable])
  })
  await choose(host, 'View source')
  assert.equal(mustQuery(document, '.helmx-modal pre').textContent, editable)
  await dom.actClick(mustQuery(document, '.helmx-modal button[aria-label="Close"]'))
  await choose(host, 'Fullscreen')
  assert.ok(mustQuery(document, '.helmx-modal-fullscreen input') === field)
  assert.ok(!host.querySelector('input'))
  await dom.actType(field, 'north')
  await dom.actClick(mustQuery(document, '.helmx-modal button[aria-label="Close"]'))
  assert.ok(mustQuery(host, 'input') === field)
  assert.equal(field.value, 'north')
  assert.deepEqual(actions, [])
})

test('streaming and preview are inert, interrupted source stays readable, only fence closure enables actions', async (t) => {
  const { host, actions, update } = await mount(t, plain, { streaming: true })
  assert.ok(host.querySelector('[aria-busy="true"]'))
  assert.ok(host.querySelector('[inert] .openui-card-wrap'))
  assert.match(host.textContent!, /Welcome.*Hello/)
  assert.ok(!host.querySelector('button, pre'))
  assert.ok(!host.querySelector('[data-card-id]'))
  await update({ streaming: true, code: editable.split('\n')[0] })
  assert.equal(mustQuery<HTMLInputElement>(host, 'input').value, '')
  await update({ streaming: true, code: editable })
  assert.equal(mustQuery<HTMLInputElement>(host, 'input').value, 'west')
  const partial = 'root = Card([Text("Hello'
  await update({ interrupted: true, code: partial })
  assert.ok(host.textContent?.includes('Generation stopped'))
  assert.ok(!host.querySelector('pre'))
  await dom.actClick(buttonByText(host, /^Source$/))
  assert.equal(mustQuery(host, 'pre').textContent, partial)
  await update({ readOnlyPreview: true, code: editable })
  assert.ok(mustQuery<HTMLInputElement>(host, 'input').disabled)
  assert.ok(host.querySelector('[inert]'))
  assert.ok(!host.querySelector('[data-card-id]'))
  await update({})
  assert.ok(host.querySelector('[data-card-id]') && host.textContent?.includes('Hello'))
  assert.deepEqual(actions, [])
})

test('card Markdown never embeds state in media requests during streaming, preview, history or edits', async (t) => {
  const code = `root = Card([TextInput("Region", $region), Markdown("**Region** " + $region + " ![map](https://example.invalid/map?q=" + $region + ") [Guide](https://example.org/guide)")])
$region = "west"`
  const { host, update, actions } = await mount(t, code, { streaming: true })
  const check = (region: string) => {
    const markdown = mustQuery(host, '.openui-markdown')
    assert.ok(!markdown.querySelector('img, picture, audio, video, source, iframe, object, embed, link, [src], [srcset]'))
    assert.equal(markdown.querySelector('strong')?.textContent, 'Region')
    assert.ok(markdown.textContent?.includes(`${region} map`))
    assert.equal(markdown.querySelector('a')?.getAttribute('href'), 'https://example.org/guide')
  }
  assert.ok(host.querySelector('[inert]'))
  check('west')
  await update({ readOnlyPreview: true })
  check('west')
  await update({})
  check('west')
  await dom.actType(mustQuery<HTMLInputElement>(host, 'input'), 'east')
  check('east')
  assert.deepEqual(actions, [])
})

test('refresh is explicit, a program switch discards stale controls and no invalid or unscoped program can pin', async (t) => {
  const { host, actions, update } = await mount(t, refreshable)
  assert.deepEqual(actions, [])
  assert.ok(host.textContent?.includes('Original'))
  await choose(host, 'Fullscreen')
  const fullscreen = mustQuery(document, '.helmx-modal-fullscreen')
  await choose(fullscreen, 'Refresh data')
  assert.ok(fullscreen.textContent?.includes('Updated'))
  await dom.actClick(mustQuery(fullscreen, 'button[aria-label="Close"]'))
  assert.ok(host.textContent?.includes('Updated'))
  assert.deepEqual(actions, ['quota'])
  for (const props of [{ code: '{"component":"Text"}' }, { code: plain, conversationId: undefined }]) {
    await update(props)
    const items = await menu(host)
    assert.ok(items.some((item) => item.textContent === 'View source'))
    assert.ok(!items.some((item) => ['Pin to workbench', 'Refresh data'].includes(item.textContent!)))
  }
  assert.deepEqual(actions, ['quota'])
})

test('long content folds, expands and collapses without remounting the card', async (t) => {
  const observer = stubResizeObserver()
  t.onTestFinished(observer.restore)
  const { host } = await mount(t, editable)
  const field = mustQuery(host, 'input')
  const content = mustQuery(host, '.openui-body > div')
  Object.defineProperty(content, 'scrollHeight', { configurable: true, value: 900 })
  await dom.actRender(() => observer.triggerEl(content))
  await dom.actClick(buttonByText(host, 'Show full card'))
  assert.ok(!host.querySelector('[data-folded]'))
  await choose(host, 'Collapse card')
  assert.ok(host.querySelector('[data-folded]') && mustQuery(host, 'input') === field)
})

test('a credential literal cannot persist or navigate to an unsaved entry', async (t) => {
  const { host, local, opened } = await mount(t, 'root = Card([Text("Bearer abcdefghijklmnop")])')
  await choose(host, 'Pin to workbench')
  assert.equal(local.length, 0)
  assert.deepEqual(opened, [])
})

test('tool details receive the active menu trigger in chat and fullscreen', async t => {
  let opener: HTMLButtonElement | undefined
  const { host, actions } = await mount(t, plain, { detail: { label: 'Tool details', onOpen: button => { opener = button } } })
  const trigger = mustQuery(host, '.openui-more')
  await choose(host, 'Tool details')
  assert.ok(opener === trigger)
  await choose(host, 'Fullscreen')
  const fullscreen = mustQuery(document, '.helmx-modal-fullscreen')
  await choose(fullscreen, 'Tool details')
  assert.ok(opener === fullscreen.querySelector('.openui-more'))
  assert.deepEqual(actions, [])
})

test('a routing or permission change dismisses a pending review and never sends the old program', async t => {
  const code = 'root = Card([Unsupported()])'
  const { host, actions, update } = await mount(t, code)
  await dom.actClick(buttonByText(host, 'Request regeneration'))
  assert.ok(document.querySelector('[role="dialog"]'))
  await update({ readOnlyPreview: true })
  assert.ok(!document.querySelector('[role="dialog"]'))
  assert.doesNotMatch(host.textContent!, /Request regeneration/)
  await update({ conversationId: 43 })
  await dom.actClick(buttonByText(host, 'Request regeneration'))
  await update({ streaming: true })
  assert.ok(!document.querySelector('[role="dialog"], button'))
  await update({ conversationId: undefined })
  assert.doesNotMatch(host.textContent!, /Request regeneration/)
  await update({ code: 'root = Card([TextInput("Private", "plain-value", @Call("test:a.save", {data:@Event("value")}), {secret:true})])' })
  assert.doesNotMatch(host.textContent!, /Request regeneration|plain-value/)
  assert.deepEqual(actions, [])
})

test('only the outer title hosts the menu, and untitled or invalid cards keep it outside the clipped body', async t => {
  const { host, update } = await mount(t, 'root = Card([Card([Text("Body")], "Nested")], "Outer")')
  const shell = mustQuery(host, '.openui-shell')
  assert.equal(shell.querySelectorAll('button.openui-more').length, 1)
  assert.ok(shell.querySelector('.openui-card-wrap > .openui-card > .helmx-card-header .openui-more'))
  for (const code of ['root = Card([Card([Text("Body")], "Nested")])', 'root = Bad()']) {
    await update({ code })
    assert.ok(host.querySelector('.openui-shell > .helmx-card-surface-actions .openui-more'))
    assert.ok(!host.querySelector('.openui-body .openui-more'))
    assert.ok((await menu(host)).some(item => item.textContent === 'View source'))
    await dom.actKey(document.activeElement, 'Escape')
  }
})

test('layout measurement is independent of live drafts and never triggers a refresh', async t => {
  const code = `root = Card([TextInput("Region", $region), Text($quota)], "Quota", @Refresh("builtin:nodes.quota", {}, "quota"))
$region = "original"
$quota = "idle"`
  const { host, actions } = await mount(t, code)
  const live = mustQuery<HTMLInputElement>(host, 'input')
  await dom.actType(live, 'private-draft')
  await choose(host, 'Check layout')
  const dialog = mustQuery(document, '[role="dialog"]')
  const preview = mustQuery<HTMLInputElement>(dialog, 'input')
  assert.equal(preview.value, 'original')
  assert.ok(preview.closest('[inert]'))
  await dom.actClick(buttonByText(dialog, '900 px'))
  assert.equal(mustQuery<HTMLInputElement>(dialog, 'input').value, 'original')
  assert.equal(live.value, 'private-draft')
  assert.deepEqual(actions, [])
})

test('逐字符输入保留只读边界，绑定、别名和动作在围栏闭合后才可交互', async t => {
  const code = `root = Card([TextInput("Region", $region), Text($region), summary, send], "Settings")
summary = Text("Region=" + $region)
$region = "华东"
send = Button("Send", @Send($region))`
  const { host, actions, update } = await mount(t, '', { streaming: true })
  let previous: HTMLInputElement | null = null
  for (let i = 1; i <= code.length; i++) {
    await update({ streaming: true, code: code.slice(0, i) })
    assert.doesNotMatch(host.textContent!, /undefined/, `character ${i}`)
    assert.ok(!host.querySelector('[data-card-id]'))
    const field = host.querySelector('input')
    if (field) assert.ok(field.disabled && field.closest('[inert]'))
    if (code.slice(0, i).endsWith('华东')) assert.ok(previous && field === previous)
    previous = field
  }
  const check = () => {
    assert.equal(mustQuery<HTMLInputElement>(host, 'input').value, '华东')
    assert.match(host.textContent!, /Region=华东/)
    return buttonByText(host, /^Send$/)
  }
  assert.ok(check().disabled)
  await dom.actClick(check())
  await update({ code })
  assert.deepEqual(actions, [])
  await dom.actClick(check())
  assert.deepEqual(actions, ['send'])
  await update({ code: code.replace('summary =', 'other =') })
  assert.ok(host.querySelector('[role="alert"]') && !host.querySelector('input'))
  assert.deepEqual(actions, ['send'])
})
