import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { test, vi, type TestContext } from 'vitest'
import { compilePluginClientModule } from '@helmx/plugin-build'
import { CardLayoutPreview, PluginClientContext, type CardMeasurement } from '@helmx/plugin-client'
import type { PluginClientContext as ClientContext } from '@helmx/protocol/browser'
import { createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { buttonByText, ensureHappyDom, resetHappyDom, withMockClipboard } from '@helmx/test-kit/dom'
import { useTempDir } from '@helmx/test-kit/node'
import { UiStateProvider, UiStateScope, UiStateStore } from '@helmx/ui'
import { CardAnswer, VisualCodeBlock, VisualWorkbenchPanel } from '../src/visual/client/index.tsx'
import { themeCss } from '../src/visual/client/document.ts'
import { newPin, parsePins, type Pin } from '../src/visual/client/pins.ts'

const pluginId = 'builtin:visual'
const owner = `plugin:${pluginId}`
const addr = { owner, scopeKey: 'conv:12', key: 'visual-cards' }
const code = '<p>Reservoir capacity</p>'

test('the production client compiler resolves every card surface with only the declared parser dependencies', async (t) => {
  const dir = fileURLToPath(new URL('../', import.meta.url))
  const result = await compilePluginClientModule(pluginId, `${dir}src/visual/client`, 'index.tsx', useTempDir(t, 'visual-'), {
    npmRoots: [{ packageRoot: dir, specifiers: ['parse5', 'css-tree'] }],
  })
  assert.ok(result.exports.includes('VisualCodeBlock') && result.exports.includes('VisualWorkbenchPanel') && result.exports.includes('CardAnswer'))
})

test('the sandbox receives a concrete foreground color and never inherits arbitrary custom properties', () => {
  ensureHappyDom()
  const root = document.documentElement
  const saved = root.style.cssText
  try {
    root.style.setProperty('--fg', '#e4e5ea')
    root.style.setProperty('--private', 'do-not-copy')
    const styles = themeCss('dark')
    assert.ok(styles.includes('--text:#e4e5ea;'))
    assert.ok(!styles.includes('do-not-copy'))
  } finally { root.style.cssText = saved }
})

function mount(t: TestContext, detached = false) {
  ensureHappyDom()
  // happy-dom blocks iframe loads. Exercise the offscreen state and its controls here.
  if (!detached) vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  const container = document.createElement('div')
  if (!detached) document.body.appendChild(container)
  const root = createRoot(container)
  const opens: unknown[] = []
  const sends: unknown[] = []
  const ctx = createProxyMock<ClientContext>({
    conversationId: 12, submitInput: async (text, options) => { sends.push({ text, ...options }) },
    pluginId, locale: 'en', theme: 'dark', notify: vi.fn(), openWorkbench: (tab, params) => { opens.push({ tab, params }) },
  } satisfies Partial<ClientContext>)
  const store = new UiStateStore({ localStorage: null, sessionStorage: null, autoBindUnload: false })
  const render = (children: React.ReactNode) => React.act(async () => {
    root.render(<UiStateProvider store={store}><UiStateScope owner={owner} lockOwner>
      <PluginClientContext.Provider value={ctx}>{children}</PluginClientContext.Provider>
    </UiStateScope></UiStateProvider>)
  })
  const openMenu = async () => {
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Card options"]')
    assert.ok(button)
    await React.act(async () => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  }
  const click = (label: string | RegExp, root: ParentNode = container) => React.act(async () => buttonByText(root, label).click())
  async function choose(label: string, also?: string) {
    const items = await openMenu()
    const item = items.find(button => button.textContent === label)
    if (also) assert.ok(items.some(button => button.textContent === also), also)
    assert.ok(item, label)
    await React.act(async () => item.click())
  }
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); resetHappyDom() })
  return { render, container, opens, store, openMenu, sends, choose, click }
}

test('streaming is inert, interrupted and rejected sources remain literal, closed blocks are independent', async (t) => {
  const { render, container, click } = mount(t)
  const unsafe = '<img src="https://example.invalid/x" onerror="parent.hack()">'
  await render(<VisualCodeBlock language="visual" code={unsafe} streaming interrupted />)
  assert.match(container.textContent!, /Generating/)
  assert.ok(!container.querySelector('button,iframe,pre,img'))
  await render(<VisualCodeBlock language="visual" code={unsafe} interrupted />)
  assert.match(container.textContent!, /stopped/)
  assert.ok(!container.querySelector('pre'))
  await click(/^Source$/)
  assert.equal(container.querySelector('code')?.textContent, unsafe)
  await render(<>
    <VisualCodeBlock language="visual" code={code} />
    <VisualCodeBlock language="SVG" code={'<svg viewBox="0 0 6 8"><circle id="unique-point" r="3"/></svg>'} />
    <VisualCodeBlock language="visual" code={unsafe} />
    <VisualCodeBlock language="html" code={code} />
    <VisualCodeBlock language="css" code="div{display:flex}" />
  </>)
  assert.equal(container.querySelectorAll('.visual-frame').length, 2)
  assert.equal(container.querySelectorAll('.visual-drawing + .helmx-card-surface-actions button[aria-label="Card options"]').length, 2)
  assert.ok(!container.querySelector('img,#unique-point'))
  assert.match(container.textContent!, /blocked element/i)
  assert.ok(!container.textContent!.includes(unsafe))
  await click(/^Source$/)
  assert.deepEqual([...container.querySelectorAll('pre code')].map((n) => n.textContent), [unsafe, code, 'div{display:flex}'])
})

test('frames have unique blob URLs, isolated sandbox flags and a private validated sizing port', async (t) => {
  const { container, render } = mount(t, true)
  const receivers = new Map<MessagePort, MessagePort>()
  vi.stubGlobal('MessageChannel', class extends MessageChannel {
    constructor() { super(); receivers.set(this.port2, this.port1) }
  })
  await render(<><VisualCodeBlock language="visual" code={code} /><VisualCodeBlock language="visual" code={code} /></>)
  const [a, b] = container.querySelectorAll('iframe')
  assert.ok(a && b && a.src !== b.src && a.src.startsWith('blob:'))
  assert.equal(a.getAttribute('sandbox'), 'allow-scripts')
  assert.equal(a.referrerPolicy, 'no-referrer')
  assert.ok(!container.innerHTML.includes('Reservoir capacity'))
  let port: MessagePort | undefined
  Object.defineProperty(a, 'contentWindow', { value: {
    postMessage(_: string, origin: string, ports: MessagePort[]) {
      assert.equal(origin, '*')
      assert.equal(ports.length, 1)
      port = ports[0]
    },
  } })
  a.dispatchEvent(new Event('load'))
  assert.ok(port)
  const receiver = receivers.get(port)
  assert.ok(receiver)
  await React.act(async () => {
    const delivered = new Promise<void>((resolve) => {
      receiver.addEventListener('message', ({ data }) => { if (data.height === 99) resolve() })
    })
    port!.postMessage(404)
    port!.postMessage({ height: 99 })
    await delivered
  })
  assert.equal(a.parentElement?.style.height, '404px')
  assert.equal(b.parentElement?.style.height, '96px')
  port.close()
})

test('read-only previews expose inspection and copy only', async (t) => {
  const { render, openMenu } = mount(t)
  await render(<VisualCodeBlock language="visual" code={code} conversationId={12} readOnlyPreview />)
  const items = await openMenu()
  assert.deepEqual(items.map((item) => item.textContent), ['Enlarge', 'View source', 'Copy source'])
})

test('pin opens its scoped workbench, restores only that conversation and requires confirmation for removal', async (t) => {
  const { render, choose, store, container, opens, click } = mount(t)
  await render(<VisualCodeBlock language="visual" code={code} conversationId={12} />)
  await choose('Pin to workbench')
  const [entry] = store.get<Pin[]>(addr, [])
  assert.ok(entry && entry.code === code)
  assert.deepEqual(opens, [{ tab: 'visual-cards', params: { entryId: entry.id } }])
  const panel = (id: number) => render(<VisualWorkbenchPanel conversation={makeConversationSummary({ id })} params={{ entryId: entry.id }} />)
  await panel(13)
  assert.match(container.textContent!, /No pinned cards/)
  await panel(12)
  assert.match(container.textContent!, /Reservoir capacity/)
  const remove = () => React.act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Remove pin"]')!.click())
  await remove()
  assert.ok(document.querySelector('[role=alertdialog]'))
  await panel(13)
  await panel(12)
  assert.ok(!document.querySelector('[role=alertdialog]'))
  await remove()
  assert.ok(store.has(addr))
  await click('Remove pin', document.querySelector('[role=alertdialog]')!)
  assert.ok(!store.has(addr))
  assert.match(container.textContent!, /No pinned cards/)
})

test('storage is bounded, strips extra fields, and never trusts restored content as markup', async (t) => {
  const entry = newPin({ language: 'visual', code: '<script>parent.hack()</script>' }, 'Tampered')
  assert.deepEqual(parsePins([{ ...entry, markup: '<b>injected</b>' }]), [entry])
  for (const bad of [null, [{}], [entry, entry], [{ ...entry, language: 'html' }], [{ ...entry, code: 'a'.repeat(65536) }]]) {
    assert.equal(parsePins(bad), undefined)
  }
  const { store, render, container, click } = mount(t)
  store.set(addr, [entry])
  await render(<VisualWorkbenchPanel conversation={makeConversationSummary({ id: 12 })} />)
  assert.ok(!container.querySelector('script,iframe,.visual-frame'))
  assert.ok(!container.querySelector('pre'))
  await click(/^Source$/)
  assert.equal(container.querySelector('pre code')?.textContent, entry.code)
  React.act(() => store.evictScope('conv:12'))
  assert.match(container.textContent!, /No pinned cards/)
})

test('pending titles stay literal, visual details open from the menu button and no card action runs automatically', async t => {
  const { render, container, choose, sends } = mount(t)
  const onOpen = vi.fn()
  const detail = { label: 'Tool details', onOpen }
  await render(<VisualCodeBlock language="svg" code="<svg><title>Wind</title><path" streaming detail={detail} />)
  assert.match(container.textContent!, /Generating SVG…Wind/)
  assert.ok(!container.querySelector('svg title, iframe, button, pre'))
  await render(<VisualCodeBlock language="visual" code={code} conversationId={12} detail={detail} />)
  const trigger = container.querySelector('button')
  await choose(detail.label, 'Export HTML')
  assert.ok(onOpen.mock.calls[0]?.[0] === trigger)
  assert.deepEqual(sends, [])
})

test('visual diagnostics and source copy independently. Only confirmation targets the scoped conversation', async t => {
  const { render, container, sends, click } = mount(t)
  const invalid = '<section><script>never()</script>```</section>'
  await render(<VisualCodeBlock language="visual" code={invalid} conversationId={12} />)
  await withMockClipboard(async ({ copied }) => {
    await click('Copy source')
    await click('Copy error')
    assert.equal(copied[0], invalid)
    assert.match(copied[1]!, /element.*script/)
  })
  assert.ok(!container.querySelector('script, pre'))
  await click('Technical details')
  assert.match(container.querySelector('pre')!.textContent!, /element.*script/)
  await click('Request regeneration')
  const preview = document.querySelector('[role="dialog"] pre')!.textContent!
  assert.ok(preview.includes(invalid) && preview.includes('````text'))
  await click('Cancel', document)
  assert.deepEqual(sends, [])
  await click('Request regeneration')
  await click('Send request', document)
  assert.deepEqual(sends, [{ conversationId: 12, text: preview, whenBusy: 'followUp' }])
  for (const props of [{ readOnlyPreview: true }, { conversationId: 13 }, { streaming: true }, { code: '<p>token="private"</p><script>' }]) {
    await render(<VisualCodeBlock language="visual" code={invalid} conversationId={12} {...props} />)
    assert.doesNotMatch(container.textContent!, /Request regeneration/)
  }
  assert.equal(sends.length, 1)
})

test('frame load failures expose a local retry and a separate regeneration request', async t => {
  const { render, container, sends, click } = mount(t, true)
  await render(<VisualCodeBlock language="visual" code={code} conversationId={12} />)
  const frame = container.querySelector('iframe')!
  await React.act(async () => { frame.dispatchEvent(new Event('error')) })
  assert.ok(!container.querySelector('iframe, pre'))
  assert.match(container.textContent!, /Request regeneration/)
  await click('Technical details')
  assert.match(container.textContent!, /frame_load_failed/)
  await click('Render again')
  assert.ok(container.querySelector('iframe') && !container.querySelector('[role="alert"]'))
  assert.deepEqual(sends, [])
})

test('layout feedback uses only the current reading and original source, with explicit review', async t => {
  const { render, sends, click } = mount(t)
  let measure!: (reading: CardMeasurement) => void
  let fail!: () => void
  await render(<CardLayoutPreview isolated source={{ code, language: 'visual', conversationId: 12 }} onClose={() => {}}>
    {(update, failed) => { measure = update; fail = failed; return <div>private preview content</div> }}
  </CardLayoutPreview>)
  const reading = { width: 280, height: 330, smallText: 2, collisions: 0, overflow: 0 }
  await React.act(async () => measure(reading))
  await click('Request regeneration', document)
  const preview = document.querySelector('[role="dialog"] pre')!.textContent!
  assert.ok(preview.includes(code) && preview.includes('280 × 330') && !preview.includes('private preview content'))
  assert.deepEqual(sends, [])
  await click('Send request', document)
  assert.deepEqual(sends, [{ conversationId: 12, text: preview, whenBusy: 'followUp' }])
  await React.act(async () => measure({ ...reading, smallText: 0 }))
  assert.doesNotMatch(document.body.textContent!, /Request regeneration/)
  await React.act(async () => fail())
  assert.match(document.body.textContent!, /Preview unavailable/)
  assert.doesNotMatch(document.body.textContent!, /Measuring|280 × 330/)
})

const demo = { language: 'html-preview', code: '<html><head><title>Count</title></head><body><button>0</button><script>let n = 0</script></body></html>' }

test('HTML preview requires a complete explicit fence or a verified receipt and stays inert in read-only views', async t => {
  const { render, container, openMenu } = mount(t)
  await render(<VisualCodeBlock {...demo} streaming />)
  assert.match(container.textContent!, /Generating HTML demo…Count/)
  assert.ok(!container.querySelector('button, iframe, script, pre'))
  for (const props of [{ interrupted: true }, { code: demo.code.slice(0, -7) }]) {
    await render(<VisualCodeBlock {...demo} {...props} />)
    assert.ok(container.querySelector('[role="alert"]') && !container.querySelector('iframe, script, pre, .visual-demo'))
  }
  await render(<VisualCodeBlock {...demo} language="html" />)
  assert.equal(container.querySelector('code')?.textContent, demo.code)
  const inputSha256 = createHash('sha256').update(JSON.stringify({ code: demo.code, language: demo.language })).digest('hex')
  const call = { callId: '1', conversationId: 12, toolName: 'present_visual', status: 'done',
    presentationMeta: { accepted: true, inputSha256, language: demo.language } } as const
  await render(<CardAnswer {...call} input={{ ...demo, code: demo.code + ' ' }} />)
  assert.match(container.textContent!, /Card unavailable/)
  await render(<CardAnswer {...call} input={demo} />)
  assert.match(container.textContent!, /Static preview/)
  assert.ok(buttonByText(container, 'Run').disabled)
  await render(<VisualCodeBlock {...demo} conversationId={12} readOnlyPreview />)
  assert.doesNotMatch(container.textContent!, /Run|Stop/)
  const items = await openMenu()
  assert.deepEqual(items.map(item => item.textContent), ['Enlarge', 'View source', 'Copy source'])
  await React.act(async () => items[0]!.click())
  const dialog = document.querySelector('[role="dialog"]')
  assert.ok(dialog && dialog.querySelector('.visual-demo'))
  assert.match(dialog.textContent!, /Static preview/)
  assert.doesNotMatch(dialog.textContent!, /Run|Stop/)
  assert.ok(!document.querySelector('[aria-label="Reload"], script'))
})

test('HTML demo starts static, reloads the current mode and loses execution on stop, offscreen or source replacement', async t => {
  const { render, container, sends } = mount(t, true)
  let intersect!: (entries: { isIntersecting: boolean }[]) => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof intersect) { intersect = callback }
    observe() {}
    disconnect() {}
  })
  const visible = (isIntersecting: boolean) => React.act(async () => intersect([{ isIntersecting }]))
  const click = (name: string) => React.act(async () => buttonByText(container, name).click())
  await render(<VisualCodeBlock {...demo} />)
  assert.ok(!container.querySelector('iframe'))
  await visible(true)
  assert.ok(container.querySelector('iframe') && !container.querySelector('script'))
  assert.match(container.textContent!, /Static preview/)
  await click('Run')
  assert.match(container.textContent!, /Running offline/)
  const running = container.querySelector('iframe')
  const reload = container.querySelector<HTMLButtonElement>('[aria-label="Reload"]')
  assert.ok(running && reload)
  await React.act(async () => reload.click())
  assert.ok(container.querySelector('iframe') && container.querySelector('iframe') !== running)
  await click('Stop')
  assert.match(container.textContent!, /Static preview/)
  await click('Run')
  await visible(false)
  assert.ok(!container.querySelector('iframe'))
  await visible(true)
  assert.match(container.textContent!, /Static preview/)
  await click('Run')
  await React.act(async () => { window.dispatchEvent(new Event('pagehide')) })
  assert.ok(!container.querySelector('iframe'))
  await React.act(async () => { window.dispatchEvent(new Event('pageshow')) })
  await visible(true)
  assert.match(container.textContent!, /Static preview/)
  await click('Run')
  await render(<VisualCodeBlock {...demo} readOnlyPreview />)
  await visible(true)
  assert.doesNotMatch(container.textContent!, /Run|Stop/)
  await render(<VisualCodeBlock {...demo} />)
  await visible(true)
  assert.match(container.textContent!, /Static preview/)
  await click('Run')
  await render(<VisualCodeBlock {...demo} code={demo.code.replace('Count', 'Other')} />)
  await visible(true)
  assert.match(container.textContent!, /Static preview/)
  assert.deepEqual(sends, [])
})

test('HTML demo menu preserves the original file for copying, download and scoped workbench pins', async t => {
  const { render, container, store, opens, choose } = mount(t)
  // Radix restores focus asynchronously. Reopening sooner can dismiss the next non-modal menu.
  const chooseAndReturn = async (label: string) => {
    const trigger = container.querySelector('button[aria-label="Card options"]')
    assert.ok(trigger)
    await choose(label)
    await vi.waitFor(() => assert.ok(document.activeElement === trigger), { interval: 5 })
  }
  await render(<VisualCodeBlock {...demo} conversationId={12} />)
  await withMockClipboard(async ({ copied }) => {
    await chooseAndReturn('Copy source')
    assert.deepEqual(copied, [demo.code])
  })
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:demo')
  let fileName: string | undefined
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    fileName = this.download
  })
  t.onTestFinished(() => { create.mockRestore(); click.mockRestore() })
  await chooseAndReturn('Download HTML source')
  assert.equal(fileName, 'demo.html')
  const file = create.mock.calls[0]?.[0]
  assert.ok(file instanceof Blob && await file.text() === demo.code)
  await chooseAndReturn('Pin to workbench')
  const [entry] = store.get<Pin[]>(addr, [])
  assert.ok(entry && entry.title === 'Count' && entry.language === demo.language && entry.code === demo.code)
  assert.deepEqual(opens, [{ tab: 'visual-cards', params: { entryId: entry.id } }])
  await render(<VisualWorkbenchPanel conversation={makeConversationSummary({ id: 12 })} />)
  assert.match(container.textContent!, /Static preview/)
  await choose('View source')
  assert.equal(document.querySelector('[role="dialog"] code')?.textContent, demo.code)
  assert.ok(!document.querySelector('script'))
})
