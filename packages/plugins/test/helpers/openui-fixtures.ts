import type { TestContext } from 'vitest'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { createProxyMock } from '@helmx/test-kit'
import { buttonByText, createReactDomHarness, mustQuery, queryByText } from '@helmx/test-kit/dom'
import { setupOpenUiClient } from './openui-client.js'

const actions = new Map<string, ReturnType<PluginClientHostPort['getActionManifest']>>()
for (const [pluginId, ids] of Object.entries({
  'test:jobs': ['one', 'two', 'read', 'start', 'get', 'save', 'remove'],
  'test:rows': ['delete', 'export', 'open', 'purge', 'list'],
  'test:charts': ['pick'], 'test:deploy': ['check', 'publish'], 'test:settings': ['budget', 'save'],
  'builtin:workflow': ['run'], 'my-plugin': ['run'], 'core:conversations': ['send'],
})) {
  for (const id of ids) actions.set(`${pluginId}:${id}`, {
    pluginId, id, description: 'Test action', outputSchema: {}, readOnly: id === 'read' || id === 'list',
    inputSchema: pluginId === 'test:settings' && id === 'save'
      ? { type: 'object', properties: { token: { type: 'string', 'x-helmx': { secret: true } } } }
      : { type: 'object' },
  })
}

interface MountOptions {
  locale?: 'en' | 'zh-CN'
  readOnlyPreview?: boolean
  chrome?: MarkdownCodeBlockProps['chrome']
  host?: Partial<PluginClientHostPort>
  onStateChange?: (state: Readonly<Record<string, unknown>>) => void
  invoke?: PluginClientHostPort['invokePluginAction']
}

/** Use the compiled chat entry so the parser, variable store and dispatch all run together. */
export async function setupOpenUiFixtures() {
  const { React, ReactDOMClient, HelmxPluginClient, HelmxUi, loadBundle } = await setupOpenUiClient()
  const { OpenUiCodeBlock } = await loadBundle<{
    OpenUiCodeBlock: React.ComponentType<MarkdownCodeBlockProps>
  }>('index.tsx')
  const dom = createReactDomHarness({
    react: React,
    act: async fn => {
      await React.act(fn)
    },
    loadCreateRoot: async () => ReactDOMClient.createRoot,
  })

  async function mount(t: TestContext, code: string, options: MountOptions = {}) {
    const calls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number; intent?: 'query' }> = []
    const sends: Array<{ conversationId: number; text: string; whenBusy?: string }> = []
    const notices: Array<{ message: string; tone: string }> = []
    const port = createProxyMock<PluginClientHostPort>(
      {
        getAuthenticated: () => true,
        subscribeAuthenticated: () => () => {},
        getTheme: () => 'light',
        getLocale: () => options.locale ?? 'en',
        subscribePrefs: () => () => {},
        subscribeActionCatalog: () => () => {},
        isActionCatalogReady: () => true,
        getActionManifest: id => actions.get(id),
        ...options.host,
        invokePluginAction: async (pluginId, actionId, input, conversationId, opts) => {
          calls.push({ pluginId, actionId, input, conversationId, ...opts })
          return options.invoke ? options.invoke(pluginId, actionId, input, conversationId, opts) : { ok: true }
        },
        submitConversationInput: async (conversationId, input) => {
          sends.push({ conversationId, ...input })
        },
        notify: (message, tone) => {
          notices.push({ message, tone })
        },
      } satisfies Partial<PluginClientHostPort>,
      () => undefined,
    )
    const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:openui', 19)
    const view = options.onStateChange
      ? await loadBundle<typeof import('../../src/openui/client/card-view.js')>('card-view.tsx')
      : undefined
    const entry = (source: string, active = true) => {
      const props = { code: source, conversationId: 19, chrome: options.chrome, readOnlyPreview: options.readOnlyPreview }
      const card = view
        ? React.createElement(view.OpenUiCardView, { ...props, onStateChange: options.onStateChange })
        : React.createElement(OpenUiCodeBlock, { ...props, language: 'ui' })
      return React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: port },
        React.createElement(
          HelmxPluginClient.PluginClientContext.Provider,
          { value: pluginCtx },
          React.createElement(HelmxUi.KeepAliveBoundary, { active } as import('@helmx/ui').KeepAliveBoundaryProps, card),
        ),
      )
    }
    const { container, rerender, unmount } = await dom.mountDomRoot(entry(code))
    t.onTestFinished(unmount)
    return { container, calls, sends, notices, render: (source: string, active = true) => rerender(entry(source, active)) }
  }

  async function pickOption(container: HTMLElement, label: string) {
    const trigger = mustQuery<HTMLButtonElement>(container, 'button.helmx-select-trigger')
    await dom.actRender(() => trigger.focus())
    await dom.actKey(trigger, 'Enter')
    const option = () => queryByText(document, label, '[role="option"]')
    await dom.waitForCondition(() => option() !== null)
    await dom.actClick(option())
  }

  async function respondToDialog(answer: 'Cancel' | 'Confirm') {
    const dialog = mustQuery(document, '[role="alertdialog"], [role="dialog"]')
    await dom.actClick(buttonByText(dialog, answer))
  }

  return { React, ReactDOMClient, loadBundle, mount, dom, pickOption, respondToDialog }
}
