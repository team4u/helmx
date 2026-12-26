import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/styles.css'
import '../../src/responsive.css'
import { DirectoryPickerModal, PluginClientContext, PluginClientHostContext, createPluginClientContext } from '@helmx/plugin-client'
import { Button, Input, ModalDialog, ConfirmDialog, Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle, DropdownMenu, ModalMinimizedBar, ModalWindowProvider, PaneToolbar, PointDropdownMenu, Popover, ScreenFrame, Select, SelectionAskBar, TabStrip, TabSwitcherDialog, WindowViewportProvider } from '@helmx/ui'
import { MermaidPreviewModal } from '../../../plugins/src/mermaid/client/MermaidPreviewModal.tsx'
import { MarkdownView } from '../../src/conversation/MarkdownView.js'
import { preloadWebLocale } from '../../src/i18n/catalog.js'
import { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { createPluginClientHostPort } from '../../src/lib/plugin-client-host.js'
import { HelmxExternalStoreContext } from '../../src/lib/store-context.js'
import { parseLocationHash } from '../../src/lib/url-hash-model.js'
import { ToastOverlay } from '../../src/shell/ToastOverlay.js'
import { ModelDetailDialog } from '../../src/models/ModelDetailDialog.js'
import type { ProviderItem } from '../../src/models/model-center-model.js'

const columns = Array.from({ length: 12 }, (_, i) => `Long column heading ${i + 1}`)
const table = [columns, columns.map(() => '---'), columns].map((row) => `| ${row.join(' | ')} |`).join('\n')
const sampleProvider: ProviderItem = {
  id: 'fixture-model', name: 'Fixture provider', type: 'commercial', configured: true, modelsCount: 1,
  models: [{ id: 'model', name: 'Model', enabled: true }],
}
const diagram = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>'

const sampleTabs = Array.from({ length: 25 }, (_, index) => ({ key: String(index), label: `Conversation tab ${index}` }))

function Fixture({ store }: { store: HelmxExternalStore }) {
  const [showConversationHeader, setShowConversationHeader] = useState(false)
  const [splitPreview, setSplitPreview] = useState(false)
  const [mermaid, setMermaid] = useState(false)
  const [nested, setNested] = useState(false)
  const [directory, setDirectory] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [confirmation, setConfirmation] = useState(false)
  const [providerOpen, setProviderOpen] = useState(false)
  const [undone, setUndone] = useState(false)
  const [selected, setSelected] = useState(false)
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const [choice, setChoice] = useState('first')
  const [activeTab, setActiveTab] = useState('0')
  const [tabs, setTabs] = useState(sampleTabs)
  const closeTab = (key: string) => {
    const remaining = tabs.filter((tab) => tab.key !== key)
    setTabs(remaining)
    if (key === activeTab) setActiveTab(remaining[0]?.key ?? '')
  }
  const [switcher, setSwitcher] = useState(false)
  const [search, setSearch] = useState(false)
  return (
    <main className="helmx-shell" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
      {showConversationHeader ? (
        <div className="helmx-primary-pane" style={{ width: '100%', flex: '0 0 auto', height: 'auto' }}>
          <ScreenFrame title="Conversation" actions={<Button onClick={() => setShowConversationHeader(false)}>Close conversation header</Button>} />
        </div>
      ) : <TabStrip variant="workspace" className="workspace-tab-bar" items={tabs} activeKey={activeTab} onActivate={setActiveTab} onClose={closeTab} ariaLabel="Workspace tabs" collapse="never" />}
      <Button onClick={() => setShowConversationHeader(true)}>Show conversation header</Button>
      <Button onClick={() => setSplitPreview(true)}>Open compact split preview</Button>
      <Dialog open={splitPreview} onOpenChange={setSplitPreview}>
        <DialogPortal>
          <DialogOverlay className="right-stage-overlay-backdrop" />
          <DialogContent className="right-stage-overlay-dialog" aria-describedby={undefined}>
            <DialogTitle className="sr-only">Split file preview</DialogTitle>
            <Button onClick={() => setNested(true)}>Inspect steps</Button>
            {nested && <ModalDialog open dockable allowDock={false} allowMinimize={false} title="Steps" onClose={() => setNested(false)}>
              {sampleTabs.map(tab => <p key={tab.key}>{tab.label}</p>)}
            </ModalDialog>}
            <PaneToolbar className="preview-surface-toolbar" start={<Button onClick={() => setSplitPreview(false)}>Return from split</Button>} meta="notes.md" />
          </DialogContent>
        </DialogPortal>
      </Dialog>
      <Button onClick={() => setSwitcher(true)}>Open tab switcher</Button>
      <TabSwitcherDialog open={switcher} onOpenChange={setSwitcher} title="Tab switcher" items={tabs} activeKey={activeTab} onActivate={setActiveTab} />
      <Button onClick={() => setSearch(true)}>Open search layout</Button>
      <Dialog open={search} onOpenChange={setSearch}>
        <DialogPortal>
          <DialogOverlay className="helmx-modal-backdrop palette-backdrop">
            <DialogContent className="helmx-modal palette-modal" aria-describedby={undefined}>
              <DialogTitle>Search layout</DialogTitle>
              <div className="helmx-modal-body">{sampleTabs.map((tab) => <Button key={tab.key} onClick={() => setSearch(false)}>Result {tab.key}</Button>)}</div>
            </DialogContent>
          </DialogOverlay>
        </DialogPortal>
      </Dialog>
      <Button onClick={() => setMermaid(true)}>Open diagram</Button>
      <Button onClick={() => setDrawer(true)}>Open details</Button>
      <div>
        <Button onClick={() => store.pushNotice({
          type: 'notification', level: 'success', title: 'Conversation archived', durationMs: 60_000,
          action: { label: 'Undo archive', onAction: () => setUndone(true) },
        })}>Archive conversation</Button>
        <Button onClick={() => setProviderOpen(true)}>Open provider configuration</Button>
      </div>
      <ModelDetailDialog provider={sampleProvider} open={providerOpen} onClose={() => setProviderOpen(false)} onSave={() => {}} />
      {undone && <span role="status">Archive undone</span>}
      <Popover>
        <Popover.Trigger asChild><Button>Open popover</Button></Popover.Trigger>
        <Popover.Content side="top" portalled>Popover content</Popover.Content>
      </Popover>
      <Button onClick={() => setContextMenuOpen(true)}>Open point menu</Button>
      <PointDropdownMenu point={contextMenuOpen ? { x: 12, y: 4 } : null} onClose={() => setContextMenuOpen(false)}>
        <DropdownMenu.Item>Point item</DropdownMenu.Item>
      </PointDropdownMenu>
      <Button onClick={() => setSelected(true)}>Show selection actions</Button>
      <SelectionAskBar open={selected} selectionText="Selected text" anchorRect={{ left: 48, top: 8 }} onAskSelection={() => setSelected(false)} />
      <div className="msg-ai-body" style={{ width: 300 }}><MarkdownView text={table} conversationId={1} /></div>
      {mermaid && <MermaidPreviewModal code="graph TD; A-->B" svg={diagram} onClose={() => setMermaid(false)} />}
      <ModalDialog open={drawer} title="Details" size="lg" initialFocus="first-field" onClose={() => setDrawer(false)}
        footer={<Button onClick={() => setDrawer(false)}>Done</Button>}>
        <fieldset hidden disabled><Input aria-label="Unavailable field" /></fieldset>
        <Input aria-label="Draft" />
        <Button onClick={() => setDirectory(true)}>Browse directory</Button>
        <DirectoryPickerModal open={directory} nodeId="local" initialPath="/project/src" onClose={() => setDirectory(false)} onSelect={() => setDirectory(false)}
          listDirs={async () => ({ nodeId: 'local', path: '/project/src', parent: '/project', entries: [{ name: 'components', path: '/project/src/components' }], truncated: false })} />
        <Button onClick={() => {
          store.pushNotice({ type: 'notification', level: 'warning', title: 'Background update' })
          setConfirmation(true)
        }}>Confirm from details</Button>
        <ConfirmDialog open={confirmation} onOpenChange={setConfirmation} title="Confirm details" description="Review the change" onConfirm={() => {}} />
        <Select value={choice} onChange={(event) => setChoice(event.target.value)} direction="up" aria-label="Choice"
          options={[{ value: 'first', label: 'First item' }, { value: 'second', label: 'Second item' }]} />
        <DropdownMenu>
          <DropdownMenu.Trigger asChild><Button>Open menu</Button></DropdownMenu.Trigger>
          <DropdownMenu.Content side="top" portalled><DropdownMenu.Item>Menu item</DropdownMenu.Item></DropdownMenu.Content>
        </DropdownMenu>
      </ModalDialog>
      <ModalMinimizedBar />
      <ToastOverlay />
    </main>
  )
}

function titlebarRule(rules: CSSRuleList): CSSMediaRule | undefined {
  for (const rule of rules) {
    if (rule instanceof CSSMediaRule && rule.conditionText === '(display-mode: window-controls-overlay)') return rule
    const nested = rule instanceof CSSImportRule ? rule.styleSheet?.cssRules : rule instanceof CSSGroupingRule ? rule.cssRules : undefined
    const match = nested && titlebarRule(nested)
    if (match) return match
  }
  return undefined
}

// Headless Chromium has no native window chrome. Enable the same CSS branch and supply its measured inset.
const motion = document.createElement('style')
motion.textContent = '*, *::before, *::after { animation: none !important; transition: none !important; }'
document.head.append(motion)
const titlebar = new URLSearchParams(location.search)
if (titlebar.has('height')) {
  const overlay = new EventTarget()
  Object.defineProperty(navigator, 'windowControlsOverlay', { configurable: true, value: overlay })
  const rule = Array.from(document.styleSheets).map((sheet) => titlebarRule(sheet.cssRules)).find(Boolean)
  if (!rule) throw new Error('Window Controls Overlay CSS missing')
  rule.media.mediaText = 'all'
  for (const [name, value] of titlebar) {
    if (name === 'notice') continue
    document.documentElement.style.setProperty(`--helmx-titlebar-${name}`, `${value}px`)
  }
}
const root = document.getElementById('root')
if (!root) throw new Error('App root missing')
const noticeVersion = titlebar.get('notice')
const providerTitlebar = document.getElementById('helmx-window-titlebar')
if (noticeVersion !== null) {
  const { App } = await import('../../src/App.js')
  const fetchAsset = window.fetch.bind(window)
  window.fetch = async (input, options) => {
    const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.origin).pathname
    switch (path) {
      case '/api/auth/status': return Response.json({ configured: true, authenticated: true })
      case '/api/events': return new Response(new ReadableStream({
        start(controller) {
          const data = { bootId: 'window-viewport', seq: 1, conversations: [], pendingAsks: [], plugins: [], ui: [] }
          const encode = new TextEncoder()
          controller.enqueue(encode.encode(`event: snapshot\ndata: ${JSON.stringify(data)}\n\n`))
          let seq = data.seq
          const signal = options?.signal
          window.addEventListener('fixture-notice', (notice) => {
            if (!(notice instanceof CustomEvent)) return
            const frame = { seq: ++seq, event: { type: 'notification', level: 'warning', title: notice.detail } }
            controller.enqueue(encode.encode(`event: notification\ndata: ${JSON.stringify(frame)}\n\n`))
          }, signal ? { signal } : undefined)
          document.documentElement.dataset.fixtureEvents = 'ready'
        },
      }), { headers: { 'content-type': 'text/event-stream' } })
      case '/api/profiles': return Response.json([{ id: 'assistant', name: 'Assistant' }])
      case '/api/skills': return Response.json([{ id: 'reader', name: 'Reader', description: 'Reading guide', references: [] }])
      case '/api/skills/reader': return Response.json({ text: '# Reader\n\n' + 'Reading guide.\n\n'.repeat(100) })
      case '/api/models': return Response.json({ models: [] })
      case '/api/hub-update/status': return Response.json({ active: true, currentVersion: noticeVersion, upgradedFrom: '0.14.0', changelogAvailable: true })
      case '/api/hub-update/changelog': return Response.json({ available: false, version: noticeVersion, sections: [] })
      default: return path.startsWith('/api/') ? Response.json([]) : fetchAsset(input, options)
    }
  }
  await preloadWebLocale('en')
  createRoot(root).render(<WindowViewportProvider titlebar={providerTitlebar}><App initialProductionEntry={null} /></WindowViewportProvider>)
} else {
  const store = new HelmxExternalStore(parseLocationHash(''))
  store.setLocale('en')
  const hostPort = createPluginClientHostPort(store)
  const mermaidContext = createPluginClientContext(hostPort, 'builtin:mermaid', 1)
  await preloadWebLocale('en')
  createRoot(root).render(
    <WindowViewportProvider titlebar={providerTitlebar}>
      <HelmxExternalStoreContext.Provider value={store}>
        <PluginClientHostContext.Provider value={hostPort}>
          <PluginClientContext.Provider value={mermaidContext}>
            <ModalWindowProvider><Fixture store={store} /></ModalWindowProvider>
          </PluginClientContext.Provider>
        </PluginClientHostContext.Provider>
      </HelmxExternalStoreContext.Provider>
    </WindowViewportProvider>,
  )
}
