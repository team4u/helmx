import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeEach, test, type TestContext } from 'vitest'
import { createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { buttonByText, createMemoryStorage, createReactDomHarness, mustQuery, resetHappyDom } from '@helmx/test-kit/dom'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import { computeCardId, PINNED_CARDS_PERSIST_KEY, type PinnedCardEntry } from '../src/openui/client/workspace/pinned-model.js'
import { setupOpenUiClient } from './helpers/openui-client.js'

const { React, ReactDOMClient, HelmxUi, HelmxPluginClient, loadBundle } = await setupOpenUiClient()
const { OpenUiWorkbenchPanel } = await loadBundle<{
  OpenUiWorkbenchPanel: React.ComponentType<WorkbenchPanelProps>
}>('workspace/workbench.tsx')
const dom = createReactDomHarness({ react: React, act: (fn) => React.act(fn), loadCreateRoot: async () => ReactDOMClient.createRoot })
beforeEach(() => resetHappyDom())

function card(title: string, env: string): PinnedCardEntry {
  const code = `root = Card([TextInput("Env", $env), Button("Submit", @Send("Go"))], "${title}")
$env = "local"`
  return { id: computeCardId(code, 7), title, code, params: { env }, createdAt: 1_700_000_000_000, conversationId: 7 }
}
const a = card('Card A', 'dev')
const b = card('Card B', 'prod')

async function mount(t: TestContext, initialEntryId?: string, first = a) {
  const local = createMemoryStorage()
  const key = `helmx:state:v1:${encodeURIComponent('plugin:builtin:openui')}:${PINNED_CARDS_PERSIST_KEY}@${encodeURIComponent('conv:7')}`
  const injected = { ...first, params: { ...first.params, unbound: 1, apiKey: 'unsafe', nested: { value: 2 } }, result: 'private' }
  local.setItem(key, JSON.stringify({ v: [injected, b], t: 1 }))
  const store = new HelmxUi.UiStateStore({ localStorage: local, autoBindUnload: false })
  const actions: string[] = []
  const port = createProxyMock<PluginClientHostPort>({
    getTheme: () => 'light', getLocale: () => 'en', subscribePrefs: () => () => {}, notify: () => {},
    subscribeActionCatalog: () => () => {}, isActionCatalogReady: () => true,
    invokePluginAction: async () => { actions.push('call') },
    submitConversationInput: async () => { actions.push('send') },
  } satisfies Partial<PluginClientHostPort>, () => undefined)
  const render = (id: number, entryId?: string) => {
    const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:openui', id)
    return React.createElement(HelmxUi.UiLocaleProvider, { locale: 'en' },
      React.createElement(HelmxUi.UiStateProvider, { store },
        React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:openui', lockOwner: true },
          React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
            React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx },
              React.createElement(OpenUiWorkbenchPanel, { conversation: makeConversationSummary({ id }), params: { entryId } }))))))
  }
  const mounted = await dom.mountDomRoot(render(7, initialEntryId))
  t.onTestFinished(mounted.unmount)
  const saved = (): PinnedCardEntry[] => JSON.parse(local.getItem(key)!).v
  return { host: mounted.host, actions, saved, navigate: (id: number, entryId?: string) => mounted.rerender(render(id, entryId)) }
}

async function choose(host: ParentNode, label: string) {
  const trigger = mustQuery(host, 'button[aria-label="More card actions"]')
  await dom.actEvent(trigger, new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
  await dom.actClick(items.find((el) => el.textContent === label))
}

const dialog = () => mustQuery(document, '.helmx-modal')
const input = (host: ParentNode) => mustQuery<HTMLInputElement>(host, 'input')

test('list opens an isolated snapshot, back and reopen restore only saved fields and never submit', async (t) => {
  const { host, actions } = await mount(t)
  assert.equal(host.querySelectorAll('[role="listitem"]').length, 2)
  assert.ok(host.textContent?.includes('Card A'))
  assert.ok(!host.textContent?.includes('2 params'))
  await dom.actClick(mustQuery(host, '.helmx-list-row-trigger'))
  assert.equal(input(host).value, 'dev')
  await dom.actType(input(host), 'unsaved')
  await dom.actClick(mustQuery(host, 'button[aria-label="Back to list"]'))
  await choose(host, 'Open')
  assert.equal(input(host).value, 'dev')
  assert.deepEqual(actions, [])
})

test('deep links, unknown entry and scope changes reset both runtime and editor', async (t) => {
  const { host, actions, navigate } = await mount(t, a.id)
  assert.equal(input(host).value, 'dev')
  await navigate(7, b.id)
  assert.equal(input(host).value, 'prod')
  assert.ok(!host.textContent?.includes('Card A'))
  await choose(host, 'Edit parameters')
  assert.equal(input(dialog()).value, 'prod')
  await navigate(8, b.id)
  assert.ok(!document.querySelector('.helmx-modal'))
  assert.ok(host.textContent?.includes('No pinned cards') && host.textContent.includes('Pin to workbench'))
  assert.ok(!host.querySelector('.helmx-pane-toolbar') && !host.textContent.includes('Card B'))
  await navigate(7, 'missing')
  assert.equal(host.querySelectorAll('[role="listitem"]').length, 2)
  assert.deepEqual(actions, [])
})

test('rename preserves identity and sanitized params, delete requires confirmation and targets just one pin', async (t) => {
  const { host, saved } = await mount(t)
  await choose(host, 'Rename')
  await dom.actType(input(dialog()), '  Release  ')
  await dom.actClick(buttonByText(dialog(), 'Save'))
  assert.deepEqual(saved(), [{ ...a, title: 'Release' }, b])
  assert.ok(host.textContent?.includes('Release'))
  await choose(host, 'Delete')
  assert.ok(dialog().textContent?.includes('Release'))
  assert.equal(saved().length, 2)
  await dom.actClick(buttonByText(dialog(), 'Delete'))
  assert.deepEqual(saved(), [b])
  assert.equal(host.querySelectorAll('[role="listitem"]').length, 1)
})

test('parameters show only current bindings, reject credentials and reload the saved value without replay', async (t) => {
  const { host, saved, actions, navigate } = await mount(t, a.id)
  await choose(host, 'Edit parameters')
  assert.equal(dialog().querySelectorAll('input').length, 1)
  const field = input(dialog())
  assert.equal(field.value, 'dev')
  await dom.actType(field, 'Bearer abcdefghijklmnop')
  assert.ok(buttonByText(dialog(), 'Save parameters').disabled)
  await dom.actType(field, 'staging')
  await dom.actClick(buttonByText(dialog(), 'Save parameters'))
  assert.deepEqual(saved(), [{ ...a, params: { env: 'staging' } }, b])
  assert.equal(input(host).value, 'staging')
  await navigate(7, b.id)
  await navigate(7, a.id)
  assert.equal(input(host).value, 'staging')
  assert.deepEqual(actions, [])
})

test('editing a new binding keeps untouched saved values and drops unbound or sensitive storage fields', async (t) => {
  const code = `root = Card([TextInput("Env", $env), TextInput("Region", $region)], "Settings")
$env = "local"
$region = "north"`
  const entry = { ...a, id: computeCardId(code, 7), code }
  const { host, saved, actions } = await mount(t, entry.id, entry)
  const fields = host.querySelectorAll<HTMLInputElement>('input')
  await dom.actType(fields[1], 'south')
  await choose(host, 'Fullscreen')
  const fullscreen = dialog()
  await choose(fullscreen, 'Edit parameters')
  const editor = mustQuery(document, '.helmx-modal-sm')
  assert.equal(mustQuery<HTMLInputElement>(editor, 'input[aria-label="env"]').value, 'dev')
  assert.equal(mustQuery<HTMLInputElement>(editor, 'input[aria-label="region"]').value, 'south')
  await dom.actClick(buttonByText(editor, 'Save parameters'))
  assert.ok(fullscreen.isConnected && dialog() === fullscreen)
  assert.deepEqual(saved()[0]?.params, { env: 'dev', region: 'south' })
  assert.deepEqual(actions, [])
})
