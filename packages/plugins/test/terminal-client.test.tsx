/**
 * Happy-DOM & plugin-build verification tests for `builtin:terminal` frontend:
 * plugin-build bundle hygiene, TerminalWsClient, XtermManager, TerminalViewport,
 * drawers, screens, touch/mobile physics, SendBox popovers, and Windows psmux guidance.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { act } from 'react'
import { ensureHappyDom, makeRect, resetHappyDom } from '@helmx/test-kit/dom'
import { deferred, waitFor } from '@helmx/test-kit'
import { buildPluginClientBundleDir } from '@helmx/plugin-build'
import type { ConversationSummary, PluginSummary } from '@helmx/protocol/browser'
import { asRecord, readTrimmedString } from '@helmx/plugin-client'
import { KeepAliveBoundary, type ScreenHostState, type ScreenTabMetaUpdate } from '@helmx/ui'
import {
  EMOJI_RE, assertTaLocked, assertTextMatches, byTestId, clickTestId, hasTestId, makeScreenDocs, mustButtonByText, patchDescriptors,
  FakeTerminal,
  FakeTerminalWs as FakeWebSocket,
  actClick, actFlush, actKey, actType,
  createFakeXtermAddonConstructors as createFakeXtermCtors,
  createTerminalHostPort as createHarness,
  makeKeybindingItem, makeTerminalSession, makeTerminalViewItem,
  makeTouchEvent, makeViewportFixture, makeWsOptions, mountTerminalTestUi as mountInHost,
  mustQuery, setNativeControlValue,
  stubMatchMedia, stubResizeObserver, withMountedTerminal,
} from './helpers/terminal-test-harness.js'
import type { XtermAddonConstructors } from '../src/terminal/client/xterm-manager.ts'
import { buildHydrationSnapshotPayload } from '../src/terminal/actor.js'

const types = await import('../src/terminal/client/types.ts')
const { TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC, TERMINAL_SESSIONS_DOC, TERMINAL_SUMMARY_DOC } = types
const listModel = await import('../src/terminal/client/list-model.ts')
const wsMod = await import('../src/terminal/client/ws-client.ts')
const xm = await import('../src/terminal/client/xterm-manager.ts')
const clip = await import('../src/terminal/client/clipboard-links.ts')
const mh = await import('../src/terminal/client/mobile-helpers.ts')
const { UrlExtractorDialog } = await import('../src/terminal/client/UrlExtractorDialog.tsx')
const { SendBox } = await import('../src/terminal/client/SendBox.tsx')
const { TerminalViewport } = await import('../src/terminal/client/TerminalViewport.tsx')
type TerminalViewportController = import('../src/terminal/client/TerminalViewport.tsx').TerminalViewportController
const { CreateTerminalDialog, PresetManagerDialog } = await import('../src/terminal/client/TerminalDialogs.tsx')
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')
const { TerminalWorkbenchPanel } = await import('../src/terminal/client/workbench.tsx')
const { getTerminalScreenRuntime } = await import('../src/terminal/client/live-docs.ts')
const { NodeTerminalsSection, TerminalSettingsPanel } = await import('../src/terminal/client/slots.tsx')

const PLUGINS_PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const TERMINAL_CLIENT_ROOT = join(PLUGINS_PKG_ROOT, 'src', 'terminal', 'client')
const readWsFrames = (ws: FakeWebSocket): Array<Record<string, unknown>> =>
  ws.sent.filter((f): f is string => typeof f === 'string').map((f) => JSON.parse(f) as Record<string, unknown>)

const readWsDataFrames = (ws: FakeWebSocket): string[] =>
  readWsFrames(ws).filter((m) => m['type'] === 'data' && typeof m['data'] === 'string').map((m) => m['data'] as string)

const countWsType = (ws: FakeWebSocket, type: string): number => readWsFrames(ws).filter((m) => m['type'] === type).length

async function openWs(ws: FakeWebSocket, ready = false): Promise<void> {
  await act(async () => {
    ws.emitOpen()
    ws.emitJson({ type: 'ok' })
    if (ready) ws.emitJson({ type: 'status', phase: 'ready' })
  })
}

const makeResetFrame = (overrides: Record<string, unknown> = {}) => ({
  type: 'reset' as const, seq: 1, cols: 80, rows: 24, alternateOn: false,
  cursorX: 0, cursorY: 0, cursorVisible: true, ...overrides,
})

const makeClipboardData = (files: File[], plainText = ''): DataTransfer => ({
  items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
  files,
  getData: (mime: string) => (mime === 'text/plain' ? plainText : ''),
}) as unknown as DataTransfer

function makeMockVv(height: number) {
  const listeners = new Map<string, Set<() => void>>()
  return {
    width: 390, height, offsetTop: 0,
    addEventListener: (type: string, fn: () => void) => { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn) },
    removeEventListener: (type: string, fn: () => void) => { listeners.get(type)?.delete(fn) },
    emit: (type: string) => { for (const fn of [...(listeners.get(type) ?? [])]) fn() },
  }
}

function bindMobileHeightGeometry(host: HTMLElement, xtermEl: HTMLElement, getHostH: () => number, top = 0): void {
  const rectFor = (h: number) => makeRect(390, h, { top, bottom: top + h, y: top })
  host.getBoundingClientRect = () => rectFor(getHostH())
  Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => 390 })
  Object.defineProperty(host, 'clientHeight', { configurable: true, get: getHostH })
  const readXtermH = (): number => {
    const inlineH = parseFloat(xtermEl.style.height)
    return Number.isFinite(inlineH) && inlineH > 0 ? inlineH : getHostH()
  }
  xtermEl.getBoundingClientRect = () => rectFor(readXtermH())
  Object.defineProperty(xtermEl, 'clientWidth', { configurable: true, get: () => 390 })
  Object.defineProperty(xtermEl, 'clientHeight', { configurable: true, get: readXtermH })
  Object.defineProperty(xtermEl, 'offsetHeight', { configurable: true, get: readXtermH })
}

async function withDetachedSlots<T>(
  classes: readonly string[],
  fn: (slots: HTMLDivElement[]) => Promise<T> | T,
): Promise<T> {
  ensureHappyDom({ react: React })
  const slots = classes.map((cls) => {
    const el = document.createElement('div')
    if (cls) el.className = cls
    document.body.appendChild(el)
    return el
  })
  try { return await fn(slots) } finally { for (const el of slots) el.remove() }
}

async function openMenuByKey(root: ParentNode, triggerTestId: string, flushMs = 20): Promise<void> {
  await actKey(byTestId<HTMLButtonElement>(root, triggerTestId), 'Enter')
  if (flushMs > 0) await actFlush(flushMs)
}

function makeWorkspaceEl(
  params: Record<string, string> = {},
  extra: Partial<React.ComponentProps<typeof TerminalWorkspaceScreen>> = {},
) {
  return React.createElement(TerminalWorkspaceScreen, { params, inlineDialog: true, ...extra })
}

const mountCreateDrawer = (
  props: Omit<React.ComponentProps<typeof CreateTerminalDialog>, 'open' | 'inline' | 'onClose' | 'onCreated'> & {
    onClose?: () => void
    onCreated?: (id: string) => void
  },
  harness: ReturnType<typeof createHarness>,
  fn: (ctx: { container: HTMLDivElement }) => Promise<void> | void,
) =>
  withMountedTerminal(
    React.createElement(CreateTerminalDialog, { open: true, inline: true, onClose: () => {}, onCreated: () => {}, ...props }),
    harness,
    async ({ container }) => { await actFlush(10); await fn({ container }) },
  )

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('builtin:terminal client frontend', () => {
  afterEach(async () => {
    xm.resetWebglLeaseRegistryForTest()
    resetHappyDom({ react: React })
  })

  test('plugin-build bundles screen, workbench, and slots with @xterm/* devDeps and scoped local CSS', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'helmx-term-build-'))
    try {
      const built = await buildPluginClientBundleDir({
        pluginId: TERMINAL_PLUGIN_ID, clientRoot: TERMINAL_CLIENT_ROOT, outDir,
        modules: ['screen.tsx', 'workbench.tsx', 'slots.tsx'],
        npmRoots: [{
          packageRoot: PLUGINS_PKG_ROOT,
          specifiers: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-web-links', '@xterm/addon-webgl'],
        }],
      })
      for (const [mod, exp] of [
        ['screen.tsx', 'TerminalWorkspaceScreen'], ['screen.tsx', 'TerminalActivityPreview'], ['workbench.tsx', 'TerminalWorkbenchPanel'],
        ['slots.tsx', 'NodeTerminalsSection'], ['slots.tsx', 'TerminalSettingsPanel'],
      ] as const) assert.ok(built.manifest.modules[mod]?.exports.includes(exp))
      const bundle = await readFile(join(outDir, built.manifest.modules['screen.tsx']!.entryFile), 'utf8')
      assert.ok(bundle.includes(':where([data-plugin-id=\\"builtin:terminal\\"])') || bundle.includes(':where([data-plugin-id="builtin:terminal"])'))
      assertTextMatches(bundle, [
        '.term-viewport-root', '.term-sendbox-card', '.term-search-pill', '.term-mobile-keybar-keys--grid', '.term-shortcut-popover',
      ], ['.term-viewport-bar'])
    } finally { await rm(outDir, { recursive: true, force: true }) }
  })

  test('TerminalWsClient exchanges Bearer ticket, authenticates first frame, locks input while reconnecting, triggers resync on seq gap, and backs off reconnects', async () => {
    const sockets: FakeWebSocket[] = [], fetchCalls: Array<{ url: string; init?: RequestInit }> = []
    const phases: string[] = [], resets: number[] = [], receivedBytes: Uint8Array[] = [], runtimeDetails: string[] = []
    const resyncEvents: Array<{ expected: number; received: number }> = []
    const client = new wsMod.TerminalWsClient({
      terminalId: 'term-1', getAuthHeader: () => 'Bearer user-token-xyz', origin: 'http://localhost:3202',
      reconnectDelaysMs: [15, 30], resyncDebounceMs: 10,
      fetchImpl: async (input, init) => {
        fetchCalls.push({ url: typeof input === 'string' ? input : input.toString(), init })
        return new Response(JSON.stringify({ ticket: 'tkt-secret-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
      webSocketFactory: (url) => { const ws = new FakeWebSocket(url); sockets.push(ws); return ws },
      onPhaseChange: (p) => phases.push(p), onReset: (f) => resets.push(f.seq),
      onBinaryData: (b) => receivedBytes.push(b), onRuntime: (d) => runtimeDetails.push(d.id),
      onResyncRequested: (expected, received) => resyncEvents.push({ expected, received }),
    })
    client.connect()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(fetchCalls.length, 1)
    assert.ok(fetchCalls[0]!.url.endsWith(wsMod.TERMINAL_TICKET_ENDPOINT))
    assert.equal((fetchCalls[0]!.init?.headers as Record<string, string>)['Authorization'], 'Bearer user-token-xyz')
    assert.equal(fetchCalls[0]!.init?.body, JSON.stringify({ terminalId: 'term-1' }))
    assert.equal(sockets.length, 1)
    const ws1 = sockets[0]!
    assert.equal(ws1.url, `ws://localhost:3202${wsMod.TERMINAL_WS_PATH}`)
    assert.ok(ws1.url.endsWith('/ws/plugins/builtin%3Aterminal/attach') && !ws1.url.includes('tkt-secret-1') && !ws1.url.includes('user-token-xyz'))
    ws1.emitOpen()
    assert.deepEqual(ws1.sent.map((s) => JSON.parse(s as string)), [{ type: 'auth', ticket: 'tkt-secret-1' }])
    assert.equal(client.isInputLocked, true)
    ws1.emitJson({ type: 'ok' })
    assert.equal(client.isInputLocked, false)
    assert.equal(client.sendData('ls\r'), true)
    ws1.emitJson(makeResetFrame({ seq: 10 }))
    assert.deepEqual(resets, [10])
    ws1.emitBinary(new Uint8Array([0x68, 0x69]))
    assert.equal(receivedBytes.length, 1)
    assert.equal(receivedBytes[0]![0], 0x68)
    ws1.emitJson({ type: 'runtime', detail: { id: 'term-1', processState: 'running' } })
    assert.deepEqual(runtimeDetails, ['term-1'])
    ws1.emitJson({ type: 'seq', seq: 15 })
    await new Promise((r) => setTimeout(r, 25))
    assert.deepEqual(resyncEvents, [{ expected: 11, received: 15 }])
    assert.ok(ws1.sent.includes(JSON.stringify({ type: 'resync' })))
    ws1.emitJson({ type: 'status', phase: 'reconnecting', reason: 'node_restarting' })
    assert.equal(client.isInputLocked, true)
    assert.equal(client.sendData('blocked'), false)
    ws1.emitJson({ type: 'status', phase: 'ready' })
    assert.equal(client.isInputLocked, false)
    ws1.emitClose(1006, 'network_drop')
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(sockets.length, 2)
    sockets[1]!.emitClose(4009, 'plugin_stopped')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(sockets.length, 2)
    assert.equal(client.currentPhase, 'closed')
    assert.ok(phases.includes('connected'))
    client.dispose()
  })

  test('TerminalWsClient releases superseded sockets and ignores an old socket’s pending blob', async () => {
    const sockets: FakeWebSocket[] = []
    const received: number[] = []
    const bytes = deferred<ArrayBuffer>()
    const blob = new Blob()
    Object.defineProperty(blob, 'arrayBuffer', { value: () => bytes.promise })
    const client = new wsMod.TerminalWsClient({
      terminalId: 'term-replaced', requestTicket: async () => 'ticket',
      webSocketFactory: (url) => { const socket = new FakeWebSocket(url); sockets.push(socket); return socket },
      onBinaryData: (frame) => received.push(...frame),
    })
    try {
      client.connect()
      await waitFor(() => sockets.length === 1)
      const first = sockets[0]!
      first.emitOpen()
      first.emitJson({ type: 'ok' })
      first.onmessage?.({ data: blob })
      client.reconnectNow()
      await waitFor(() => sockets.length === 2)
      const second = sockets[1]!
      second.emitOpen()
      second.emitJson({ type: 'ok' })
      second.emitBinary(Uint8Array.of(2))
      bytes.resolve(Uint8Array.of(1).buffer)
      await bytes.promise
      assert.deepEqual([first.onopen, first.onmessage, first.onclose, first.onerror], [null, null, null, null])
      assert.deepEqual(received, [2])
    } finally { client.dispose() }
    assert.deepEqual(sockets[1]?.closedWith, { code: 1000, reason: 'client_disposed' })
  })

  test('TerminalWsClient sends periodic ping/pong heartbeats, reconnects on heartbeat timeout, and never triggers false resync on hydration seq sync', async () => {
    const sockets: FakeWebSocket[] = [], resyncEvents: Array<{ expected: number; received: number }> = []
    const client = new wsMod.TerminalWsClient({
      terminalId: 'term-hb', requestTicket: async () => 'tkt-hb',
      webSocketFactory: (url) => { const ws = new FakeWebSocket(url); sockets.push(ws); return ws },
      reconnectDelaysMs: [15], resyncDebounceMs: 10, heartbeatIntervalMs: 20, heartbeatTimeoutMs: 45,
      onResyncRequested: (expected, received) => resyncEvents.push({ expected, received }),
    })
    try {
      client.connect()
      await new Promise((r) => setTimeout(r, 10))
      const ws1 = sockets[0]!
      ws1.emitOpen(); ws1.emitJson({ type: 'ok' })
      ws1.emitJson({ type: 'status', phase: 'hydrating' })
      ws1.emitJson(makeResetFrame({ seq: 10, cols: 120, rows: 32 }))
      for (const b of [0x61, 0x62, 0x63]) ws1.emitBinary(new Uint8Array([b]))
      ws1.emitJson({ type: 'seq', seq: 25, sync: true })
      ws1.emitJson({ type: 'status', phase: 'ready' })
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(client.lastSequence, 25)
      assert.equal(resyncEvents.length, 0)
      assert.equal(ws1.sent.includes(JSON.stringify({ type: 'resync' })), false)
      await new Promise((r) => setTimeout(r, 25))
      assert.ok(ws1.sent.includes(JSON.stringify({ type: 'ping' })))
      ws1.emitJson({ type: 'pong' })
      await new Promise((r) => setTimeout(r, 25))
      ws1.emitJson({ type: 'pong' })
      assert.equal(client.currentPhase, 'connected')
      assert.equal(sockets.length, 1)
      await new Promise((r) => setTimeout(r, 95))
      assert.ok(sockets.length >= 2 || client.currentPhase === 'reconnecting')
    } finally { client.dispose() }
  })

  test('XtermManager enforces single WebGL lease, guards 0x0 ResizeObserver on hidden Activity, and syncs Quiet Surface theme', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const resizeEventsA: Array<{ cols: number; rows: number }> = []
    const ro = stubResizeObserver()
    const elA = document.createElement('div'), elB = document.createElement('div')
    document.body.append(elA, elB)
    let rectA = { width: 800, height: 480 }
    elA.getBoundingClientRect = () => makeRect(rectA.width, rectA.height)
    elB.getBoundingClientRect = () => makeRect(800, 480)
    const mgrA = new xm.XtermManager({ leaseId: 'term-a', fontSize: 13, active: true, resizeDebounceMs: 15, onResize: (cols, rows) => resizeEventsA.push({ cols, rows }), ctors })
    mgrA.mount(elA)
    assert.equal(mgrA.hasWebgl, true)
    assert.equal(xm.getActiveWebglLeaseOwner(), 'term-a')
    assert.equal(resizeEventsA.length, 1)
    const mgrB = new xm.XtermManager({ leaseId: 'term-b', fontSize: 14, active: true, resizeDebounceMs: 15, ctors })
    mgrB.mount(elB)
    assert.ok(mgrA.hasWebgl && mgrB.hasWebgl && xm.getActiveWebglLeaseOwner() === 'term-b')
    assert.deepEqual(xm.getWebglLeaseOwners(), ['term-a', 'term-b'])
    assert.equal(tracker.webglDisposals, 0)
    const fitsBeforeHidden = tracker.fits
    mgrA.setActive(false); rectA = { width: 0, height: 0 }; ro.trigger(0, 0)
    assert.equal(mgrA.fitIfVisible(true), false)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(tracker.fits, fitsBeforeHidden)
    assert.equal(resizeEventsA.length, 1)
    const darkDef = xm.buildXtermTheme('dark'), darkA = xm.buildXtermTheme('dark', 'bucket-a'), darkB = xm.buildXtermTheme('dark', 'bucket-b')
    const lightDef = xm.buildXtermTheme('light'), lightA = xm.buildXtermTheme('light', 'bucket-a')
    assert.deepEqual([darkDef.background, darkDef.foreground, darkA.background, darkA.foreground], ['#1e1e1e', '#f8f8f2', '#1e1e1e', '#f8f8f2'])
    assert.deepEqual([lightDef.background, lightDef.foreground, lightA.background, lightA.foreground], ['#f4f4f6', '#2e313d', '#f4f4f6', '#2e313d'])
    assert.ok(darkA.blue !== darkDef.blue && darkA.black !== darkDef.black && darkA.brightBlack !== darkDef.brightBlack)
    assert.notEqual(`${darkA.black}:${darkA.brightBlack}:${darkA.blue}`, `${darkB.black}:${darkB.brightBlack}:${darkB.blue}`)
    xm.resetAtlasBucketRegistryForTest()
    const seen = new Set<string>()
    for (let i = 0; i < 600; i += 1) {
      const th = xm.buildXtermTheme('dark', `seq-bucket-${i}`)
      assert.ok(th.background === xm.TERMINAL_DARK_THEME.background && th.foreground === xm.TERMINAL_DARK_THEME.foreground)
      assert.ok(th.black !== xm.TERMINAL_DARK_THEME.black && th.brightBlack !== xm.TERMINAL_DARK_THEME.brightBlack && th.blue !== xm.TERMINAL_DARK_THEME.blue)
      seen.add(`${th.black}:${th.brightBlack}:${th.blue}`)
    }
    assert.equal(seen.size, 600)
    assert.deepEqual(xm.buildXtermTheme('light', 'seq-bucket-42'), xm.buildXtermTheme('light', 'seq-bucket-42'))
    const [wc, wd, ac, rf] = [tracker.webglCreations, tracker.webglDisposals, tracker.atlasClears, tracker.terminals[1]!.refreshCount]
    mgrB.resetRenderer()
    assert.deepEqual([tracker.webglDisposals, tracker.webglCreations, tracker.atlasClears, tracker.terminals[1]!.refreshCount, mgrB.hasWebgl], [wd + 1, wc + 1, ac + 1, rf + 1, true])
    const [wc2, wd2] = [tracker.webglCreations, tracker.webglDisposals]
    mgrA.resetRenderer()
    assert.deepEqual([tracker.webglDisposals, tracker.webglCreations, mgrA.hasWebgl], [wd2 + 1, wc2, false])
    const lightReset = xm.buildXtermTheme('light', 'bucket-a'), darkReset = xm.buildXtermTheme('dark', 'bucket-a')
    assert.equal(tracker.terminals[0]!.options['fontWeight'], '400')
    assert.equal(tracker.terminals[0]!.options['fontWeightBold'], '600')
    mgrA.setTheme('light', 'bucket-a')
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string; blue?: string }).background, '#f4f4f6')
    assert.equal((tracker.terminals[0]!.options['theme'] as { blue?: string }).blue, lightReset.blue)
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], xm.LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
    mgrA.setTheme('dark', 'bucket-a')
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string; blue?: string }).background, '#1e1e1e')
    assert.equal((tracker.terminals[0]!.options['theme'] as { blue?: string }).blue, darkReset.blue)
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], 1)
    assert.ok(mgrA.extractBufferText().includes('line-1: hello from tmux'))
    mgrA.applyReset(makeResetFrame({ seq: 5, cols: 100, rows: 30, alternateOn: true, cursorX: 4, cursorY: 2, cursorVisible: false }))
    mgrA.completeHydration()
    assert.equal(tracker.terminals[0]!.resetCount, 1)
    assert.ok(String(tracker.terminals[0]!.written.at(-1)).includes('\x1b[?1049h'))
    mgrA.dispose(); mgrB.dispose(); elA.remove(); elB.remove()
    assert.equal(xm.getActiveWebglLeaseOwner(), null)
    for (const [raw, expected] of [
      ['\x1b[?2026;0$y\x1b[?2027;0$y\x1b]11;rgb:1818/1818/1c1c\x1b\\', ''],
      ['\x1b[?62;4c\x1b[>0;276;0c\x1b]10;rgb:ffff/ffff/ffff\x07', ''],
      ['\x1b[A', '\x1b[A'], ['\x1b[Z', '\x1b[Z'], ['hi\x1b[?2026;0$y!', 'hi!'],
    ] as const) assert.equal(xm.stripTerminalQueryResponses(raw), expected)
    const emittedData: string[] = [], elC = document.createElement('div')
    document.body.appendChild(elC)
    const mgrC = new xm.XtermManager({ leaseId: 'term-query-filter', fontSize: 13, active: true, ctors, onData: (d) => emittedData.push(d) })
    mgrC.mount(elC)
    const fakeC = tracker.terminals.at(-1)!
    fakeC.emitUserInput('\x1b[?2026;0$y\x1b]11;rgb:1818/1818/1c1c\x1b\\')
    fakeC.emitUserInput('\x1b[?62;4c')
    fakeC.emitUserInput('ls\r')
    assert.deepEqual(emittedData, ['ls\r'])
    mgrC.dispose(); elC.remove()
  })

  test('TerminalViewport renders node-restarting banner, search bar, TextSelectionOverlay with Ask Helmx, and MobileControls + VirtualKeyboard', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'tkt-vp' })
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const terminal = makeTerminalViewItem({
      title: 'agy @ app', presetId: 'agy', unreadAttention: true,
      agentSignal: { kind: 'needs_attention', source: 'hook', confidence: 'high', summary: 'Approve tool call?', updatedAt: 2000 },
    })
    const controllerRef = React.createRef<TerminalViewportController>()
    await withMountedTerminal(
      React.createElement(TerminalViewport, { terminal, active: true, controllerRef, wsOptionsOverride, xtermCtors: ctors }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.equal(sockets.length, 1)
        const ws = sockets[0]!
        await openWs(ws)
        assert.ok(container.querySelector('.term-viewport-bar') === null)
        mustQuery(byTestId(container, 'terminal-xterm-container'), '.xterm-screen')
        assert.equal(document.querySelectorAll('body > .xterm, body > .xterm-screen').length, 0)
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
        await act(async () => { ws.emitJson({ type: 'status', phase: 'reconnecting', reason: 'node_restarting' }) })
        assert.ok(container.querySelector('.term-banner-wrap') === null)
        const banner = byTestId(container, 'terminal-reconnecting-banner')
        assert.ok(banner.classList.contains('term-status-pill') && container.querySelector('.term-canvas-host')?.contains(banner) === true)
        assert.ok((banner.textContent ?? '').includes('节点重启中，进程保持运行'))
        const vp = byTestId(container, 'terminal-viewport')
        assert.equal(vp.getAttribute('data-input-locked'), 'true')
        await actClick(mustQuery<HTMLButtonElement>(banner, 'button'))
        assert.equal(sockets.length, 1)
        assert.ok(ws.sent.includes(JSON.stringify({ type: 'reconnect' })))
        await act(async () => { ws.emitJson({ type: 'status', phase: 'ready' }) })
        assert.equal(vp.getAttribute('data-input-locked'), 'false')
        assert.ok(controllerRef.current !== null)
        const [wd, wc, ac] = [tracker.webglDisposals, tracker.webglCreations, tracker.atlasClears]
        await act(async () => { controllerRef.current?.redraw() })
        assert.ok(tracker.webglDisposals === wd + 1 && tracker.webglCreations === wc + 1 && tracker.atlasClears > ac)
        assert.ok(ws.sent.includes(JSON.stringify({ type: 'redraw' })))
        assert.equal(hasTestId(container, 'terminal-search-bar'), false)
        await act(async () => { controllerRef.current?.openSearch() })
        const searchBar = byTestId(container, 'terminal-search-bar')
        assert.ok(searchBar.classList.contains('term-search-pill') && searchBar.querySelector('input[type="search"]') === null)
        assert.ok(document.activeElement === mustQuery<HTMLInputElement>(searchBar, 'input[type="text"]'))
        assert.ok(tracker.terminals.length >= 1)
        await actKey(document.activeElement as HTMLElement, 'Escape')
        assert.equal(hasTestId(container, 'terminal-search-bar'), false)
        await act(async () => { controllerRef.current?.openSelectMode() })
        const overlay = byTestId(container, 'terminal-select-overlay')
        assert.ok((mustQuery(overlay, 'pre').textContent ?? '').includes('line-1: hello from tmux'))
        await actClick(mustButtonByText(overlay, '问 Helmx', { includes: true }))
        assert.equal(harness.standbyCalls.length, 1)
        const standbyOpts = harness.standbyCalls[0]!.options as { references?: Array<{ provider: string; id: string }>; appendText?: string }
        assert.equal(standbyOpts.references?.[0]?.provider, TERMINAL_PLUGIN_ID)
        assert.equal(standbyOpts.references?.[0]?.id, 'term-1')
        assert.ok((standbyOpts.appendText ?? '').includes('line-1: hello from tmux'))
        assert.equal(hasTestId(container, 'terminal-mobile-controls'), false)
        await act(async () => { controllerRef.current?.toggleKeybar() })
        const mobileRoot = byTestId(container, 'terminal-mobile-controls')
        assert.equal(mobileRoot.getAttribute('data-active-panel'), 'none')
        await actClick(mustButtonByText(mobileRoot, 'Esc'))
        assert.ok(ws.sent.includes(JSON.stringify({ type: 'data', data: '\x1b' })))
        const focusFalseBefore = ws.sent.filter((m) => m === JSON.stringify({ type: 'focus', focused: false })).length
        const helperTa = tracker.terminals[0]?.textarea
        assert.ok(helperTa !== null && helperTa !== undefined)
        await act(async () => { helperTa.dispatchEvent(new Event('focus')); helperTa.dispatchEvent(new Event('blur')) })
        assert.equal(ws.sent.filter((m) => m === JSON.stringify({ type: 'focus', focused: false })).length, focusFalseBefore)
        await clickTestId(mobileRoot, 'terminal-keybar-shortcuts-toggle')
        await actClick(mustButtonByText(container, '裸键', { selector: '.term-deck-tabs button' }))
        const vk = byTestId(container, 'terminal-virtual-keyboard')
        await clickTestId(mobileRoot, 'terminal-keybar-ctrl')
        await actClick(mustButtonByText(vk, 'c'))
        assert.ok(ws.sent.includes(JSON.stringify({ type: 'data', data: '\x03' })))
      },
    )
  })

  test('TerminalViewport enforces native keyboard mutual exclusion for mobile SendBox, VirtualKeyboard, selectMode, and inactive state', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'tkt-mobile-lock' })
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const terminal = makeTerminalViewItem({ id: 'term-mobile-lock', title: 'shell @ mobile' })
    const controllerRef = React.createRef<TerminalViewportController>()
    await withMountedTerminal(
      React.createElement(TerminalViewport, { terminal, active: true, controllerRef, wsOptionsOverride, xtermCtors: ctors }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.equal(sockets.length, 1)
        await openWs(sockets[0]!)
        const liveTerm = tracker.terminals.at(-1)!
        const helperTa = liveTerm.textarea!
        const xtermContainer = byTestId(container, 'terminal-xterm-container')
        const xtermScreen = mustQuery(xtermContainer, '.xterm-screen')
        assertTaLocked(helperTa, false)
        const focusBefore = liveTerm.focusCount
        await actClick(xtermContainer)
        assert.equal(liveTerm.focusCount, focusBefore + 1)
        assert.equal(hasTestId(container, 'terminal-mobile-controls'), false)
        await act(async () => { controllerRef.current?.toggleKeybar() })
        assert.equal(helperTa.readOnly, false)
        const mobileRoot = byTestId(container, 'terminal-mobile-controls')
        const sendBoxToggle = byTestId<HTMLButtonElement>(mobileRoot, 'terminal-keybar-sendbox-toggle')
        const deckToggle = byTestId<HTMLButtonElement>(mobileRoot, 'terminal-keybar-shortcuts-toggle')
        const blurBefore = liveTerm.blurCount
        await actClick(sendBoxToggle)
        assertTaLocked(helperTa, true, true)
        assert.ok(liveTerm.blurCount > blurBefore)
        const sendBoxInput = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input')
        assert.ok(document.activeElement === sendBoxInput)
        const focusDuringSendBox = liveTerm.focusCount
        await act(async () => { xtermScreen.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })); xtermScreen.click() })
        assert.ok(document.activeElement !== sendBoxInput && liveTerm.focusCount === focusDuringSendBox)
        const scrollBefore = liveTerm.scrollBottomCount
        await act(async () => { controllerRef.current?.scrollToBottom() })
        assert.ok(liveTerm.scrollBottomCount === scrollBefore + 1 && liveTerm.focusCount === focusDuringSendBox)
        await actClick(deckToggle)
        await actClick(mustButtonByText(container, '裸键', { selector: '.term-deck-tabs button' }))
        assert.equal(hasTestId(container, 'terminal-sendbox'), false)
        byTestId(container, 'terminal-virtual-keyboard')
        assertTaLocked(helperTa, true, true)
        await actClick(xtermContainer)
        assert.equal(liveTerm.focusCount, focusDuringSendBox)
        await actClick(deckToggle)
        assert.equal(hasTestId(container, 'terminal-virtual-keyboard'), false)
        assert.ok(document.activeElement !== byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input'))
        assertTaLocked(helperTa, true)
        await actClick(sendBoxToggle)
        assert.equal(hasTestId(container, 'terminal-sendbox'), false)
        assertTaLocked(helperTa, false)
        await actClick(xtermContainer)
        assert.equal(liveTerm.focusCount, focusDuringSendBox + 1)
        await act(async () => { controllerRef.current?.openSelectMode() })
        assertTaLocked(helperTa, true, true)
        const focusDuringSelect = liveTerm.focusCount
        await act(async () => { xtermContainer.click(); controllerRef.current?.scrollToBottom() })
        assert.equal(liveTerm.focusCount, focusDuringSelect)
        await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-select-overlay"] button[aria-label="退出选区模式"]'))
        assertTaLocked(helperTa, false)
      },
    )
    await withMountedTerminal(
      React.createElement(TerminalViewport, {
        terminal: { ...terminal, id: 'term-mobile-lock-inactive' }, active: false,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-mobile-lock-inactive' }).wsOptionsOverride, xtermCtors: ctors,
      }),
      harness,
      () => { assertTaLocked(tracker.terminals.at(-1)!.textarea!, true, true) },
    )
  })

  test('CreateTerminalDialog & PresetManagerDialog use Radix Select + DirectoryInput and run probe/create/preset CRUD', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const createdIds: string[] = []
    const presets = types.parsePresetsDoc({ items: [{ id: 'my-agent', name: 'My Agent', command: 'my-agent', probeBinary: 'my-agent' }] })
    await mountCreateDrawer({ nodes: harness.hostPort.getNodes?.(), presets, initialNodeId: 'local', initialCwd: '/workspace/demo', onCreated: (id) => createdIds.push(id) }, harness, async ({ container }) => {
      assert.ok(container.querySelector('select') === null && !EMOJI_RE.test(container.textContent ?? '') && harness.actionCalls.some((c) => c.actionId === 'probe_node'))
      assertTextMatches(container.textContent ?? '', ['tmux 3.5a', '已安装', '未安装'], ['tmux tmux'])
      mustQuery(container, '.cwd-picker-row')
      const cwdInput = mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]')
      const titleInput = mustQuery<HTMLInputElement>(container, 'input[placeholder="留空则按预设与目录自动命名"]')
      await actType(cwdInput, '/workspace/custom-dir'); await actType(titleInput, 'My Custom Session')
      await actClick(mustButtonByText(container, 'Agy', { includes: true }))
      assert.deepEqual([cwdInput.value, titleInput.value], ['/workspace/custom-dir', 'My Custom Session'])
      await actClick(mustButtonByText(container, '创建'))
      const inp = harness.actionCalls.find((c) => c.actionId === 'create')?.input as Record<string, unknown> | undefined
      assert.deepEqual(inp && { nodeId: inp['nodeId'], cwd: inp['cwd'], title: inp['title'], presetId: inp['presetId'] }, { nodeId: 'local', cwd: '/workspace/custom-dir', title: 'My Custom Session', presetId: 'agy' })
      assert.deepEqual(createdIds, ['term-new-1'])
    })
    await withMountedTerminal(React.createElement(PresetManagerDialog, { open: true, inline: true, presets, onClose: () => {} }), harness, async ({ container }) => {
      assert.ok(container.querySelector('select') === null && (container.textContent ?? '').includes('My Agent'))
      await actClick(mustButtonByText(container, '新增预设', { includes: true }))
      assert.ok(container.querySelector('select') === null && (container.textContent ?? '').includes('预设 ID'))
    })
  })

  test('TerminalWorkspaceScreen, TerminalWorkbenchPanel, NodeTerminalsSection, and TerminalSettingsPanel render cleanly and uphold all UI invariants', async () => {
    const { ctors } = createFakeXtermCtors()
    const summaryDoc = {
      attentionCount: 1, attentionTone: 'warn', hasWorking: true,
      terminals: [
        { id: 'term-local-1', title: 'agy · proj', processState: 'running', signalKind: 'needs_attention', unreadAttention: true, attachedClients: 1, statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
        { id: 'term-gpu-1', title: 'train-shell', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0, statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
      ],
    }
    const docs = makeScreenDocs([
      { id: 'term-local-1', cwd: '/workspace/proj', title: 'agy · proj', presetId: 'agy', conversationId: 42 },
      { id: 'term-gpu-1', nodeId: 'gpu-1', cwd: '/data/train', title: 'train-shell', generation: 2, createdAt: 2000 },
    ], summaryDoc)
    assert.equal(types.parseSessionsDoc(docs[`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]).length, 2)
    assert.equal(types.parseSummaryDoc(summaryDoc).attentionCount, 1)
    const harness = createHarness({ locale: 'zh-CN', docs })
    await withMountedTerminal(
      makeWorkspaceEl({ id: 'term-local-1' }, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-screen' }).wsOptionsOverride, xtermCtors: ctors }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.ok(container.querySelector('select') === null && container.querySelector('input[type="search"]') === null && !EMOJI_RE.test(container.textContent ?? ''))
        const splitBtn = byTestId<HTMLButtonElement>(container, 'terminal-split-changes-btn')
        assert.equal(splitBtn.getAttribute('aria-label'), '分屏 Diff')
        await actClick(splitBtn)
        assert.deepEqual(harness.openSplitCalls, ['screen:builtin:changes/inspector?conv=42'])
        await openMenuByKey(container, 'terminal-more-menu-trigger', 0)
        await actClick(mustButtonByText(byTestId(container, 'terminal-more-menu'), '关闭终端', { includes: true, selector: '[role="menuitem"]' }))
        const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').trim() === '关闭终端' && b.getAttribute('aria-label') === null)
        assert.ok(confirmBtn !== undefined)
        await actClick(confirmBtn)
        assert.ok(harness.actionCalls.some((c) => c.actionId === 'close'))
      },
      { multiDocHosted: true, active: true },
    )
    const conv = { id: 42, profileId: 'assistant', nodeId: 'local', cwd: '/workspace/proj', title: 'Project' } as unknown as ConversationSummary
    await withMountedTerminal(
      React.createElement(TerminalWorkbenchPanel, { conversation: conv, inlineDialog: true, wsOptionsOverride: makeWsOptions({ ticket: 'tkt-wb' }).wsOptionsOverride, xtermCtors: ctors }),
      harness,
      ({ container }) => {
        assert.ok(container.querySelector('select') === null)
        assertTextMatches(container.textContent ?? '', ['agy · proj'], ['train-shell'])
      },
    )
    // 空态：节点 · 目录只在空态提示里出现一次，工具栏不再重复连接信息
    await withMountedTerminal(
      React.createElement(TerminalWorkbenchPanel, { inlineDialog: true, conversation: { id: 77, profileId: 'assistant', nodeId: 'local', cwd: '/elsewhere', title: 'Empty' } as unknown as ConversationSummary, xtermCtors: createFakeXtermCtors().ctors }),
      harness,
      ({ container }) => {
        assert.ok(container.querySelector('.term-workbench-scope') === null)
        assert.equal(container.textContent?.match(/local · \/elsewhere/g)?.length, 1)
        assertTextMatches(container.textContent ?? '', ['当前工作区暂无关联终端', '快启'])
      },
    )
    // 远端节点已指定但目录为空且尚无终端：空态仍独立呈现已知节点（快启会带该节点进新建页），不虚构目录
    await withMountedTerminal(
      React.createElement(TerminalWorkbenchPanel, { inlineDialog: true, conversation: { id: 78, profileId: 'assistant', nodeId: 'gpu-9', cwd: '', title: 'Remote no cwd' } as unknown as ConversationSummary, xtermCtors: createFakeXtermCtors().ctors }),
      harness,
      ({ container }) => {
        const hint = container.querySelector('.term-empty-stage .empty-state-hint')
        assert.ok(hint?.textContent === 'gpu-9', `空态提示应为 gpu-9，实得「${hint?.textContent ?? ''}」`)
      },
    )
    await withMountedTerminal(
      React.createElement(NodeTerminalsSection, { nodeId: 'gpu-1', isLocal: false, isOnline: true, isNew: false }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assertTextMatches(container.textContent ?? '', ['train-shell', 'tmux 3.5a'], ['agy · proj', 'tmux tmux'])
        const slotRow = mustQuery(container, '.helmx-list-row')
        mustQuery(slotRow, '.helmx-list-row-leading svg')
        assert.ok(slotRow.querySelector('.helmx-list-row-leading .helmx-status-light') === null)
      },
    )
    await withMountedTerminal(React.createElement(TerminalSettingsPanel), harness, ({ container }) => {
      const txt = container.textContent ?? ''
      assertTextMatches(txt, ['持久终端设置', '14px', '终端配色', '跟随界面', '浅色', '深色'])
      assert.equal(EMOJI_RE.test(txt), false)
    })
  })

  test('resolveTerminalStatusPresentation aligns with ConversationStatusLight and TerminalViewport shows ZERO idle dot or running badge', async () => {
    const baseIdle = {
      processState: 'running' as const,
      agentSignal: { kind: 'unknown' as const, source: 'none' as const, confidence: 'low' as const, updatedAt: 0 },
      unreadAttention: false,
    }
    const statusCases: Array<[Record<string, unknown>, 'zh-CN' | 'en', string | null, string | undefined, string?]> = [
      [{}, 'zh-CN', null, undefined],
      [{ agentSignal: { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', updatedAt: 1 } }, 'zh-CN', null, undefined],
      [{ processState: 'exited', exitCode: 0, unreadAttention: false }, 'zh-CN', null, undefined],
      [{ processState: 'exited', exitCode: 0, unreadAttention: true }, 'zh-CN', 'done', '已退出'],
      [{ processState: 'exited', exitCode: 137, unreadAttention: true }, 'zh-CN', 'failed', '已退出'],
      [{ agentSignal: { kind: 'working', source: 'hook', confidence: 'high', updatedAt: 2 } }, 'zh-CN', 'working', '工作中'],
      [{ agentSignal: { kind: 'needs_attention', source: 'hook', confidence: 'high', summary: 'Approve?', updatedAt: 2 } }, 'zh-CN', 'blocked', '待确认', 'Approve?'],
      [{ unreadAttention: true }, 'zh-CN', 'done', '已完成'],
      [{ processState: 'offline' }, 'en', 'idle', 'Offline'],
      [{ processState: 'error', errorMessage: 'tmux crash' }, 'en', 'failed', 'Error', 'tmux crash'],
    ]
    for (const [override, loc, tone, badgeLabel, tip] of statusCases) {
      const res = types.resolveTerminalStatusPresentation({ ...baseIdle, ...override } as Parameters<typeof types.resolveTerminalStatusPresentation>[0], loc)
      assert.equal(res.tone, tone)
      assert.equal(res.badgeLabel, badgeLabel)
      if (tip) assert.ok(res.tooltip.includes(tip))
    }
    await withMountedTerminal(
      React.createElement(TerminalViewport, {
        terminal: makeTerminalViewItem({ id: 'term-idle-1', agentSignal: { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', updatedAt: 0 } }),
        active: true, inlineDialog: true, wsOptionsOverride: makeWsOptions({ ticket: 'tkt-idle' }).wsOptionsOverride, xtermCtors: createFakeXtermCtors().ctors,
      }),
      createHarness({ locale: 'zh-CN' }),
      ({ container }) => {
        assert.ok(container.querySelector('.term-viewport-bar') === null && container.querySelector('.helmx-status-light') === null)
        assertTextMatches(container.textContent ?? '', [], ['运行中', '静默提示'])
      },
    )
  })

  test('the create drawer offers the builtin catalog on first paint and removes a hidden selected preset when the doc loads', async () => {
    const { savePresetInDoc } = await import('../src/terminal/presets.ts')
    const { nextDoc } = savePresetInDoc({ items: [] }, {
      id: 'custom', name: 'Custom CLI', command: '/private/launch', args: ['--private'], env: { PRIVATE: 'private-env' },
    })
    const screen = makeWorkspaceEl({ create: '1', preset: 'codex', cwd: '/workspace/proj' })
    const before = createHarness({ locale: 'en' })
    const after = createHarness({ locale: 'en', docs: {
      [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { ...nextDoc, hiddenBuiltinIds: ['codex'] },
    } })
    await withMountedTerminal(screen, before, async ({ container, rerender }) => {
      assertTextMatches(container.textContent ?? '', ['Shell', 'Agy', 'Claude Code', 'Codex'], ['Custom CLI'])
      assert.ok(hasTestId(container, 'terminal-model-picker'))
      await rerender(screen, after)
      assertTextMatches(container.textContent ?? '', ['Shell', 'Agy', 'Claude Code', 'Custom CLI'], ['Codex', '/private/launch', '--private', 'private-env'])
      assert.ok(!hasTestId(container, 'terminal-model-picker'))
      await actClick(mustButtonByText(container, 'Create'))
      const create = after.actionCalls.find(({ actionId }) => actionId === 'create')
      assert.equal((create?.input as { presetId?: string } | undefined)?.presetId, 'shell')
    })
  })

  test('CreateTerminalDialog hides Model field for shell, loads preset_models & passes model for agy, and refreshes models on click', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    await mountCreateDrawer({ nodes: harness.hostPort.getNodes?.(), presets: types.parsePresetsDoc({ items: [] }), initialNodeId: 'local', initialCwd: '/workspace/proj' }, harness, async ({ container }) => {
      await actFlush(5)
      assert.ok(!hasTestId(container, 'terminal-model-picker') && !harness.actionCalls.some((c) => c.actionId === 'preset_models'))
      await actClick(mustButtonByText(container, 'Agy', { includes: true }), 20)
      byTestId(container, 'terminal-model-picker')
      assert.ok(container.querySelector('select') === null && harness.actionCalls.some((c) => c.actionId === 'preset_models' && (c.input as { presetId?: string }).presetId === 'agy'))
      await actClick(mustQuery<HTMLButtonElement>(container, 'button[aria-label="刷新模型列表"]'), 15)
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'preset_models' && (c.input as { refresh?: boolean }).refresh === true))
      await actClick(mustButtonByText(container, '创建'))
      assert.equal((harness.actionCalls.find((c) => c.actionId === 'create')?.input as { model?: string } | undefined)?.model, 'gemini-3-pro')
    })
  })

  test('an open create drawer adds a model from a preset doc update while retaining the live result', async () => {
    const preset = { id: 'agy', name: 'Agy', modelFlag: '--model', models: [{ id: 'shared-model', label: 'Shared static label' }] }
    const key = `${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`
    const harness = createHarness({
      locale: 'en', docs: { [key]: { items: [preset] } },
      onAction: (id) => id === 'preset_models' ? {
        presetId: 'agy', supported: true, probed: true,
        items: [{ id: 'shared-model', label: 'Shared live label', source: 'cli' }],
      } : id === 'probe_node' ? {
        nodeId: 'local', online: true, capabilities: { platform: 'linux', backend: 'tmux', supported: true, status: 'ready', available: true }, presets: [],
      } : { items: [] },
    })
    const screen = makeWorkspaceEl({ create: '1', preset: 'agy', cwd: '/workspace/proj' })
    await withMountedTerminal(screen, harness, async ({ container }) => {
      const modelSelect = mustQuery(byTestId(container, 'terminal-model-picker'), '[role="combobox"]')
      await actKey(modelSelect, 'Enter')
      assertTextMatches(container.textContent ?? '', ['Shared live label'], ['Shared static label', 'New static model'])
      await act(async () => harness.setDoc(key, { items: [{ ...preset, models: [...preset.models, { id: 'new-static', label: 'New static model' }] }] }))
      assertTextMatches(container.textContent ?? '', ['Shared live label', 'New static model'], ['Shared static label'])
      const newOption = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.includes('New static model'))
      assert.ok(newOption)
      await actClick(newOption)
      assert.match(modelSelect.textContent ?? '', /New static model/)
      assert.equal(harness.actionCalls.filter(({ actionId }) => actionId === 'preset_models').length, 1)
    })
  })

  test('CreateTerminalDialog retains the static model choices and reports a failed live request', async () => {
    const presets = types.parsePresetsDoc(undefined)
    const harness = createHarness({ locale: 'en', onAction: async (actionId) => {
      if (actionId === 'preset_models') throw new Error('Model service unavailable')
      return { items: [] }
    } })
    await mountCreateDrawer({ nodes: harness.hostPort.getNodes(), presets, initialPresetId: 'codex', initialNodeId: 'local', initialCwd: '/workspace/proj' }, harness, async ({ container }) => {
      await waitFor(() => container.textContent?.includes('Model service unavailable') === true)
      const picker = byTestId(container, 'terminal-model-picker')
      await actKey(mustQuery(picker, '[role="combobox"]'), 'Enter')
      assert.match(container.textContent ?? '', /GPT-5.4 Mini/)
    })
  })

  test('CreateTerminalDialog & PresetManagerDialog parse KEY=VALUE env text into create/preset_save payloads, reject malformed lines without submitting, and keep private preset env blank', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = types.parsePresetsDoc({ items: [{ id: 'my-agent', name: 'My Agent', command: 'my-agent', env: { B_TAIL: '2', A_URL: 'https://x/?a=1' } }] })
    const findEnv = (root: HTMLElement) => mustQuery<HTMLTextAreaElement>(root, 'textarea[placeholder="KEY=VALUE，每行一条"]')
    const countAction = (id: string) => harness.actionCalls.filter((c) => c.actionId === id).length
    const dialogProps = { nodes: harness.hostPort.getNodes?.(), presets, initialNodeId: 'local', initialCwd: '/workspace/proj' }
    await mountCreateDrawer(dialogProps, harness, async ({ container }) => {
      assert.ok((container.textContent ?? '').includes('仅填写非机密变量'))
      await actType(findEnv(container), '\n  NODE_ENV=production\n\nAPI_URL=https://example.com/a=b\nEMPTY=\nDUP=first\nDUP=second  \n')
      await actClick(mustButtonByText(container, '创建'))
      assert.deepEqual((harness.actionCalls.find((c) => c.actionId === 'create')?.input as { env?: unknown })?.env, {
        NODE_ENV: 'production', API_URL: 'https://example.com/a=b', EMPTY: '', DUP: 'second',
      })
    })
    await mountCreateDrawer(dialogProps, harness, async ({ container }) => {
      const before = countAction('create')
      await actType(findEnv(container), 'FOO=bar\nnot an assignment')
      await actClick(mustButtonByText(container, '创建'))
      assert.equal(countAction('create'), before)
      assertTextMatches(container.textContent ?? '', ['环境变量格式错误', '第 2 行', 'not an assignment'])
      await actType(findEnv(container), 'FOO=bar\nBAZ=qux')
      await actClick(mustButtonByText(container, '创建'))
      assert.deepEqual((harness.actionCalls.filter((c) => c.actionId === 'create').at(-1)?.input as { env?: unknown })?.env, { FOO: 'bar', BAZ: 'qux' })
      assert.equal((container.textContent ?? '').includes('环境变量格式错误'), false)
    })
    await withMountedTerminal(React.createElement(PresetManagerDialog, { open: true, inline: true, presets, onClose: () => {} }), harness, async ({ container }) => {
      await actClick(mustButtonByText(container, 'My Agent', { includes: true }))
      assert.equal(findEnv(container).value, '')
      await actType(findEnv(container), 'A_URL=https://x/?a=1\nB_TAIL=2\nNEW=x=y')
      await actClick(mustButtonByText(container, '保存'))
      const editSave = harness.actionCalls.find((c) => c.actionId === 'preset_save')?.input as { id?: string; env?: unknown }
      assert.equal(editSave.id, 'my-agent')
      assert.deepEqual(editSave.env, { A_URL: 'https://x/?a=1', B_TAIL: '2', NEW: 'x=y' })
      const before = countAction('preset_save')
      await actClick(mustButtonByText(container, '新增预设'))
      await actType(mustQuery<HTMLInputElement>(container, 'input[placeholder="my-cli"]'), 'tool-x')
      await actType(mustQuery<HTMLInputElement>(container, 'input[placeholder="My CLI Agent"]'), 'Tool X')
      await actType(findEnv(container), '=value\nOK=1')
      await actClick(mustButtonByText(container, '保存'))
      assert.equal(countAction('preset_save'), before)
      assertTextMatches(container.textContent ?? '', ['环境变量格式错误', '第 1 行'])
      await actType(findEnv(container), 'OK=1')
      await actClick(mustButtonByText(container, '保存'))
      const newSave = harness.actionCalls.filter((c) => c.actionId === 'preset_save').at(-1)?.input as { id?: string; env?: unknown }
      assert.deepEqual([newSave.id, newSave.env], ['tool-x', { OK: '1' }])
      assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
    })
  })

  test('PresetManagerDialog back-fills and submits workingPatterns alongside blockedPatterns', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = types.parsePresetsDoc({ items: [{ id: 'opencode', name: 'OpenCode', statusStrategy: 'agent-heuristic', blockedPatterns: ['Permission required'], workingPatterns: ['ctrl+c to interrupt'] }] })
    assert.deepEqual(presets.find((p) => p.id === 'opencode')?.workingPatterns, ['ctrl+c to interrupt'])
    await withMountedTerminal(<PresetManagerDialog open inline presets={presets} onClose={() => undefined} />, harness, async ({ container }) => {
      await actClick(mustButtonByText(container, 'OpenCode', { includes: true }))
      const ta = mustQuery<HTMLTextAreaElement>(container, 'textarea[placeholder="esc to interrupt"]')
      assert.equal(ta.value, 'ctrl+c to interrupt')
      await actType(ta, 'ctrl+c to interrupt\nagents active')
      await actClick(mustButtonByText(container, '保存'))
      assert.deepEqual((harness.actionCalls.find((c) => c.actionId === 'preset_save')?.input as { workingPatterns?: unknown })?.workingPatterns, ['ctrl+c to interrupt', 'agents active'])
    })
  })

  test('PresetManagerDialog back-fills static models as `id | label` lines after Default Model, submits parsed models in typed order, and blocks saving on an empty-id line with a line-numbered error', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = types.parsePresetsDoc({ items: [{ id: 'p1', name: 'P1', modelFlag: '--model', models: [{ id: 'm1', label: 'm1' }, { id: 'm2', label: 'Model | Two' }] }] })
    const findModels = (root: HTMLElement) => mustQuery<HTMLTextAreaElement>(root, 'textarea[placeholder="model-id | 显示名"]')
    const saves = () => harness.actionCalls.filter((c) => c.actionId === 'preset_save')
    await withMountedTerminal(React.createElement(PresetManagerDialog, { open: true, inline: true, presets, onClose: () => {} }), harness, async ({ container }) => {
      const openP1 = () => actClick(mustButtonByText(container, 'P1', { includes: true }))
      await openP1()
      const ta = findModels(container)
      assert.equal(ta.value, 'm1\nm2 | Model | Two')
      assert.ok((container.textContent ?? '').includes('需填写「模型参数名」后才生效'))
      assert.ok((mustQuery(container, 'input[placeholder="gemini-3-pro"]').compareDocumentPosition(ta) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
      await actType(ta, 'm2 | Renamed\nm3\n\nm1 | m1')
      await actClick(mustButtonByText(container, '保存'))
      const edited = saves().at(-1)?.input as { id?: string; models?: unknown }
      assert.equal(edited.id, 'p1')
      assert.deepEqual(edited.models, [{ id: 'm2', label: 'Renamed' }, { id: 'm3', label: 'm3' }, { id: 'm1', label: 'm1' }])
      await openP1()
      const before = saves().length
      await actType(findModels(container), 'm1\n| label')
      await actClick(mustButtonByText(container, '保存'))
      assert.equal(saves().length, before)
      assertTextMatches(container.textContent ?? '', ['模型列表格式错误', '(第 2 行): | label'])
      await actType(findModels(container), 'm1 | One')
      await actClick(mustButtonByText(container, '保存'))
      assert.deepEqual((saves().at(-1)?.input as { models?: unknown })?.models, [{ id: 'm1', label: 'One' }])
      assert.equal((container.textContent ?? '').includes('模型列表格式错误'), false)
      await openP1()
      await actType(findModels(container), '')
      await actClick(mustButtonByText(container, '保存'))
      assert.equal('models' in (saves().at(-1)!.input as object), false)
      assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
    })
  })

  test('extractTerminalUrls stitches soft-wrapped multi-line URLs and UrlExtractorDialog gates Port Forward on active plugin and remote node', async () => {
    const lines = [
      { text: 'Visit https://example.com/oauth?client=abc', isWrapped: false },
      { text: '&redirect=https%3A%2F%2Fapp.test/cb).', isWrapped: true },
      { text: 'Local dev server: http://localhost:5173/dashboard,', isWrapped: false },
      { text: 'WebSocket ready at ws://127.0.0.1:8080/live', isWrapped: false },
      { text: 'Duplicate older: https://example.com/oauth?client=abc&redirect=https%3A%2F%2Fapp.test/cb', isWrapped: false },
    ]
    const extracted = clip.extractTerminalUrls({
      buffer: { active: { length: lines.length, getLine: (i: number) => lines[i] && { isWrapped: lines[i]!.isWrapped, translateToString: () => lines[i]!.text } } },
    } as never)
    assert.deepEqual(extracted.map((u) => [u.url, u.isLocalhost, u.port]), [
      ['https://example.com/oauth?client=abc&redirect=https%3A%2F%2Fapp.test/cb', false, undefined],
      ['ws://127.0.0.1:8080/live', true, 8080],
      ['http://localhost:5173/dashboard', true, 5173],
    ])
    const remoteTerminal = makeTerminalViewItem({ id: 'term-remote-1', nodeId: 'gpu-1', cwd: '/srv/app', title: 'dev-server' })
    const pfActive = createHarness({ locale: 'zh-CN', plugins: [{ id: 'builtin:port-forward', enabled: true, status: 'active' } as PluginSummary] })
    const pfDisabled = createHarness({ locale: 'zh-CN', plugins: [{ id: 'builtin:port-forward', enabled: false, status: 'disabled' } as PluginSummary] })
    for (const [term, harness, expectedBtns] of [
      [remoteTerminal, pfActive, 2], [remoteTerminal, pfDisabled, 0], [{ ...remoteTerminal, nodeId: 'local' }, pfActive, 0],
    ] as const) {
      await withMountedTerminal(
        React.createElement(UrlExtractorDialog, { open: true, inline: true, terminal: term, urls: extracted, onClose: () => {} }),
        harness,
        async ({ container }) => {
          byTestId(container, 'terminal-url-drawer')
          const pfBtns = [...container.querySelectorAll<HTMLButtonElement>('button')].filter((b) => (b.textContent ?? '').includes('一键端口转发'))
          assert.equal(pfBtns.length, expectedBtns)
          if (expectedBtns > 0) {
            await actClick(pfBtns[0]!)
            const pfCall = harness.actionCalls.find((c) => c.pluginId === 'builtin:port-forward' && c.actionId === 'create')
            assert.deepEqual(pfCall && [(pfCall.input as { nodeId?: string }).nodeId, (pfCall.input as { listenPort?: number }).listenPort], ['gpu-1', 8080])
            assert.match(container.querySelector('[role="dialog"] [role="status"]')?.textContent ?? '', /端口转发已就绪.*8080/)
            assert.deepEqual(harness.notifications, [])
          }
        },
      )
    }

    let closed = false
    const pfConflict = createHarness({ locale: 'zh-CN', onAction: async () => { throw new Error('Port already in use') } })
    await withMountedTerminal(
      React.createElement(UrlExtractorDialog, { open: true, inline: true, terminal: remoteTerminal, urls: extracted, onClose: () => { closed = true } }),
      pfConflict,
      async ({ container }) => {
        await actClick([...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('一键端口转发'))!)
        assert.equal(closed, true)
        assert.deepEqual(pfConflict.openScreenCalls, ['screen:builtin:port-forward/main'])
        assert.equal(pfConflict.notifications.length, 1)
        assert.equal(pfConflict.notifications[0]?.tone, 'warning')
        assert.match(pfConflict.notifications[0]?.message ?? '', /Port already in use/)
      },
    )
  })

  test('XtermManager.setFitFrozen freezes resize emissions and flushes on unfreeze; setTheme calls public clearTextureAtlas and refreshCanvas', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const resizeEvents: Array<{ cols: number; rows: number }> = []
    const el = document.createElement('div')
    document.body.appendChild(el)
    el.getBoundingClientRect = () => makeRect(800, 480)
    const mgr = new xm.XtermManager({ leaseId: 'term-freeze', fontSize: 13, active: true, resizeDebounceMs: 15, onResize: (cols, rows) => resizeEvents.push({ cols, rows }), ctors })
    mgr.mount(el)
    const [initFits, initAtlas] = [tracker.fits, tracker.atlasClears]
    assert.equal(resizeEvents.length, 1)
    mgr.setFitFrozen(true)
    assert.ok(mgr.isFitFrozen && !mgr.fitIfVisible(true))
    mgr.scheduleFit(true)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(tracker.fits, initFits)
    mgr.setFitFrozen(false)
    assert.equal(mgr.isFitFrozen, false)
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(tracker.fits, initFits + 1)
    assert.ok(mgr.getTerminal() === mgr.instance)
    const initRefreshes = tracker.terminals[0]!.refreshCount
    mgr.setTheme('light')
    assert.ok(tracker.atlasClears > initAtlas && tracker.terminals[0]!.refreshCount > initRefreshes)
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], xm.LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
    mgr.dispose(); el.remove()
    assert.equal(mgr.getTerminal(), null)
  })

  test('copy-on-select respects >4px drag threshold, copyTextPreservingFocus restores activeElement, OSC 52 rejects read queries, and mobile viewport pan translates GPU canvas', async () => {
    ensureHappyDom({ react: React })
    const prevExecCommand = document.execCommand
    let execCalled = false
    const restoreClip = patchDescriptors([[navigator, 'clipboard', { value: undefined, configurable: true }]])
    document.execCommand = ((cmd: string) => { if (cmd === 'copy') { execCalled = true; return true } return false }) as typeof document.execCommand
    const focusTarget = document.createElement('textarea')
    document.body.appendChild(focusTarget)
    focusTarget.focus()
    assert.ok(document.activeElement === focusTarget)
    try {
      assert.equal(await clip.copyTextPreservingFocus('hello-lan-clipboard'), true)
      assert.equal(execCalled, true)
      assert.ok(document.activeElement === focusTarget)
    } finally { restoreClip(); document.execCommand = prevExecCommand; focusTarget.remove() }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const copiedTexts: string[] = []
    let currentSel = 'selected-command'
    const detach = clip.attachCopyOnSelect({
      container, getTerminal: () => ({ hasSelection: () => currentSel.length > 0, getSelection: () => currentSel, clearSelection: () => { currentSel = '' } }) as never,
      isEnabled: () => true, copyImpl: async (txt) => { copiedTexts.push(txt); return true },
    })
    const [downEvt, upEvt, EvCtor] = typeof PointerEvent !== 'undefined' ? ['pointerdown', 'pointerup', PointerEvent] as const : ['mousedown', 'mouseup', MouseEvent] as const
    container.dispatchEvent(new EvCtor(downEvt, { clientX: 10, clientY: 10, button: 0 }))
    container.dispatchEvent(new EvCtor(upEvt, { clientX: 13, clientY: 12, button: 0 }))
    await Promise.resolve()
    assert.equal(copiedTexts.length, 0)
    container.dispatchEvent(new EvCtor(downEvt, { clientX: 10, clientY: 10, button: 0 }))
    container.dispatchEvent(new EvCtor(upEvt, { clientX: 40, clientY: 10, button: 0 }))
    await Promise.resolve()
    assert.deepEqual(copiedTexts, ['selected-command'])
    detach(); container.remove()
    assert.equal(clip.decodeOsc52Payload('c;aGVsbG8='), 'hello')
    assert.equal(clip.decodeOsc52Payload('c;?'), null)
    const xtermPkg = await import('@xterm/xterm')
    const RealTermCtor = xtermPkg.Terminal ?? (xtermPkg.default as { Terminal: typeof xtermPkg.Terminal }).Terminal
    const realTerm = new RealTermCtor({ allowProposedApi: true })
    const decodedClipboards: string[] = []
    realTerm.parser.registerOscHandler(52, (p) => { const t = clip.decodeOsc52Payload(p); if (t !== null) decodedClipboards.push(t); return true })
    const writeChunk = (chunk: string) => new Promise<void>((res) => realTerm.write(chunk, res))
    const longReply = 'Copied response: ' + 'x'.repeat(4_000)
    const longB64 = Buffer.from(longReply, 'utf8').toString('base64')
    await writeChunk(`\x1b]52;c;${longB64}\x07`)
    await writeChunk('\x1bPtmux;\x1b')
    await writeChunk(`\x1b]52;c;${longB64.slice(0, 2_500)}`)
    await writeChunk(`${longB64.slice(2_500)}\x07\x1b\\`)
    await writeChunk('\x1bPtmux;\x1b\x1b]52;c;aGVsbG8=\x1b\x1b\\\x1b\\')
    await writeChunk('CLEAN')
    assert.deepEqual(decodedClipboards, [longReply, longReply, 'hello'])
    assert.equal(realTerm.buffer.active.getLine(0)?.translateToString(true), 'CLEAN')
    realTerm.dispose()
    const panEl = document.createElement('div')
    document.body.appendChild(panEl)
    const pan = mh.attachMobileViewportPan(panEl, () => 0.9, { getLockedHeight: () => 600, getVisibleHeight: () => 300 })
    pan.setActive(true)
    assert.ok(pan.getOffsetPx() > 0 && panEl.style.transform.includes('translate3d(0, -'))
    pan.setActive(false)
    assert.ok(pan.getOffsetPx() === 0 && panEl.style.transform === '')
    pan.dispose(); panEl.remove()
  })

  test('TerminalWorkspaceScreen hides builtin:changes split button cleanly when builtin:changes is disabled', async () => {
    await withMountedTerminal(
      makeWorkspaceEl({ id: 'term-local-1' }, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-no-changes' }).wsOptionsOverride, xtermCtors: createFakeXtermCtors().ctors }),
      createHarness({
        locale: 'zh-CN', plugins: [{ id: 'builtin:changes', enabled: false, status: 'disabled' } as PluginSummary],
        docs: makeScreenDocs([{ id: 'term-local-1', cwd: '/workspace/proj', title: 'shell · proj' }], { items: [] }),
      }),
      ({ container }) => { assert.equal(hasTestId(container, 'terminal-split-changes-btn'), false) },
      { multiDocHosted: true, active: true },
    )
  })

  test('TerminalWorkspaceScreen renders single unified 46px topbar (no .term-viewport-bar, no node·cwd in .pane-actions), floating desktop SendBox, ... menu actions, typed Screen tabStatusTone, and mobile-only New Terminal as the first ... menu item', async () => {
    const tabMetaUpdates: ScreenTabMetaUpdate[] = []
    const harness = createHarness({
      locale: 'en',
      docs: makeScreenDocs([{ id: 'term-wired-1', cwd: '/workspace/helmx', title: 'agy · helmx', presetId: 'agy' }], {
        attentionCount: 1, attentionTone: 'warn', hasWorking: false,
        items: [{ id: 'term-wired-1', processState: 'running', signalKind: 'needs_attention', unreadAttention: true, attachedClients: 1 }],
      }),
    })
    await withDetachedSlots(['pane-actions'], async ([hostActionsSlot]) => {
      await withMountedTerminal(
        makeWorkspaceEl({ id: 'term-wired-1' }, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-wired' }).wsOptionsOverride, xtermCtors: createFakeXtermCtors().ctors }),
        harness,
        async ({ container }) => {
          assert.ok(tabMetaUpdates.some((m) => m.title === 'agy · helmx') && tabMetaUpdates.every((m) => m.statusTone === undefined))
          assert.ok(container.querySelector('.term-viewport-bar') === null)
          assertTextMatches(hostActionsSlot!.textContent ?? '', ['New Terminal'], ['/workspace/helmx', 'local ·'])
          assert.ok(byTestId(hostActionsSlot!, 'terminal-topbar-new-terminal').classList.contains('term-topbar-new-terminal-btn'))
          assert.equal(hasTestId(container, 'terminal-sendbox-input'), false)
          await clickTestId(hostActionsSlot!, 'terminal-desktop-sendbox-toggle')
          const sendBoxEl = byTestId(container, 'terminal-sendbox')
          assert.ok(sendBoxEl.getAttribute('data-mode') === 'desktop' && sendBoxEl.classList.contains('term-sendbox-root--desktop'))
          mustQuery(sendBoxEl, '.term-sendbox-card'); mustQuery(sendBoxEl, '.term-sendbox-row')
          assert.ok(sendBoxEl.querySelector('.term-sendbox-footer') === null && !hasTestId(sendBoxEl, 'terminal-sendbox-at-btn'))
          for (const id of ['terminal-sendbox-split-send', 'terminal-sendbox-send', 'terminal-sendbox-send-menu']) byTestId(sendBoxEl, id)
          await actKey(byTestId<HTMLTextAreaElement>(sendBoxEl, 'terminal-sendbox-input'), 'Escape')
          assert.equal(hasTestId(container, 'terminal-sendbox'), false)
          const openMore = async () => { await actFlush(20); await openMenuByKey(hostActionsSlot!, 'terminal-more-menu-trigger', 0); return byTestId(document.body, 'terminal-more-menu') }
          const menu = await openMore()
          assert.ok(menu.querySelector('.helmx-dropdown-label') === null)
          assertTextMatches(menu.textContent ?? '', [
            'Find', 'Links', 'Select Text', 'Rename', 'Clear Screen', 'Redraw', 'Manage Presets', 'Show Bottom Keybar', 'Restart', 'Close Terminal',
          ], ['local · /workspace/helmx', 'Increase Font Size', 'Decrease Font Size'])
          await actClick(mustButtonByText(menu, 'Links', { includes: true, selector: '[role="menuitem"]' }))
          byTestId(container, 'terminal-url-drawer')
          await actClick(mustButtonByText(await openMore(), 'Show Bottom Keybar', { includes: true, selector: '[role="menuitem"]' }))
          assert.equal(byTestId(container, 'terminal-mobile-controls').getAttribute('data-visibility'), 'show')
          assert.ok(container.querySelector('.cwd-picker-row') === null)
          const firstItem = mustQuery<HTMLElement>(await openMore(), '[role="menuitem"]')
          assert.equal(firstItem.getAttribute('data-testid'), 'terminal-menu-new-terminal')
          assert.ok((firstItem.textContent ?? '').includes('New Terminal'))
          await actClick(firstItem)
          mustQuery(container, '.cwd-picker-row')
        },
        { hosted: true, headerActionsSlot: hostActionsSlot!, multiDocHosted: true, active: true, onTabMetaChange: (m) => tabMetaUpdates.push(m) },
      )
    })
  })

  test('buildXtermTheme supports Quiet Paper Light Mode (#f4f4f6) and Dracula Dark Mode (#1e1e1e), follows host theme by default, and allows Light/Dark override via ... menu & settings', async () => {
    const relLum = (hex: string | undefined): number => {
      assert.ok(typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex))
      const [r, g, b] = [1, 3, 5].map((i) => { const s = parseInt(hex.slice(i, i + 2), 16) / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }) as [number, number, number]
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const contrast = (a: string, b: string) => { const la = relLum(a), lb = relLum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05) }
    assert.equal(xm.LIGHT_MODE_MINIMUM_CONTRAST_RATIO, 2.5)
    assert.deepEqual([xm.TERMINAL_DARK_THEME.background, xm.TERMINAL_DARK_THEME.foreground, xm.TERMINAL_DARK_THEME.cursor, xm.TERMINAL_DARK_THEME.green], ['#1e1e1e', '#f8f8f2', '#a78bfa', '#50fa7b'])
    assert.deepEqual([xm.TERMINAL_LIGHT_THEME.background, xm.TERMINAL_LIGHT_THEME.foreground, xm.TERMINAL_LIGHT_THEME.cursor], ['#f4f4f6', '#2e313d', '#5258cc'])
    for (const k of ['foreground', 'cursor', 'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'brightYellow', 'brightWhite'] as const) {
      assert.ok(contrast(xm.TERMINAL_LIGHT_THEME[k], xm.TERMINAL_LIGHT_THEME.background) >= 4.5, k)
    }
    for (const k of ['white', 'brightBlack', 'brightRed', 'brightGreen', 'brightBlue', 'brightMagenta', 'brightCyan'] as const) {
      assert.ok(contrast(xm.TERMINAL_LIGHT_THEME[k], xm.TERMINAL_LIGHT_THEME.background) >= 3.8, k)
    }
    const whiteLum = relLum(xm.TERMINAL_LIGHT_THEME.white)
    for (const k of ['red', 'green', 'blue', 'magenta', 'cyan'] as const) assert.ok(whiteLum > relLum(xm.TERMINAL_LIGHT_THEME[k]), k)
    const lightBuilt = xm.buildXtermTheme('light'), darkBuilt = xm.buildXtermTheme('dark'), darkIso = xm.buildXtermTheme('dark', 'term-theme-dual')
    assert.deepEqual([lightBuilt.background, lightBuilt.foreground, lightBuilt.cursorAccent, lightBuilt.cursor], ['#f4f4f6', '#2e313d', '#f4f4f6', '#5258cc'])
    assert.ok(relLum(lightBuilt.background) > 0.85 && relLum(lightBuilt.foreground) < 0.05)
    assert.deepEqual([darkBuilt.background, darkBuilt.foreground, darkBuilt.cursorAccent, darkBuilt.cursor], ['#1e1e1e', '#f8f8f2', '#1e1e1e', '#a78bfa'])
    assert.ok(relLum(darkBuilt.background) < 0.05 && relLum(darkBuilt.foreground) > 0.7)
    assert.ok(darkIso.background === '#1e1e1e' && darkIso.foreground === '#f8f8f2' && darkIso.cursorAccent === '#1e1e1e' && darkIso.blue !== xm.TERMINAL_DARK_THEME.blue)
    ensureHappyDom({ react: React })
    const { ctors, tracker } = createFakeXtermCtors()
    const mgr = new xm.XtermManager({ leaseId: 'term-theme-dual', theme: 'light', fontSize: 14, active: false, ctors })
    assert.deepEqual([tracker.terminals[0]!.options['fontWeight'], tracker.terminals[0]!.options['fontWeightBold'], tracker.terminals[0]!.options['minimumContrastRatio']], ['400', '600', xm.LIGHT_MODE_MINIMUM_CONTRAST_RATIO])
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string }).background, '#f4f4f6')
    assert.equal((tracker.terminals[0]!.options['theme'] as { foreground?: string }).foreground, '#2e313d')
    mgr.setTheme('dark')
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], 1)
    assert.deepEqual([
      (tracker.terminals[0]!.options['theme'] as { background?: string }).background,
      (tracker.terminals[0]!.options['theme'] as { foreground?: string }).foreground,
      (tracker.terminals[0]!.options['theme'] as { blue?: string }).blue,
    ], ['#1e1e1e', '#f8f8f2', darkIso.blue])
    mgr.setTheme('light')
    assert.ok(tracker.terminals[0]!.options['minimumContrastRatio'] === xm.LIGHT_MODE_MINIMUM_CONTRAST_RATIO && (tracker.terminals[0]!.options['theme'] as { background?: string }).background === '#f4f4f6')
    mgr.dispose()
    await withMountedTerminal(
      makeWorkspaceEl({ id: 'term-light-1' }, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-light' }).wsOptionsOverride, xtermCtors: ctors }),
      createHarness({ locale: 'zh-CN', theme: 'light', docs: makeScreenDocs([{ id: 'term-light-1', cwd: '/workspace/helmx', title: 'agy · helmx', presetId: 'agy' }], { items: [] }) }),
      async ({ container }) => {
        const vp = byTestId(container, 'terminal-viewport')
        const liveTerm = tracker.terminals.at(-1)!
        const assertCanvas = (mode: 'light' | 'dark') => {
          assert.equal(vp.getAttribute('data-canvas-theme'), mode)
          assert.equal(liveTerm.options['minimumContrastRatio'], mode === 'light' ? xm.LIGHT_MODE_MINIMUM_CONTRAST_RATIO : 1)
          const lum = relLum((liveTerm.options['theme'] as { background?: string }).background)
          assert.ok(mode === 'light' ? lum > 0.85 : lum < 0.05)
        }
        assertCanvas('light')
        for (const [labelBefore, expectedAfter] of [['跟随界面', 'light'], ['浅色', 'dark'], ['深色', 'light']] as const) {
          const trigger = byTestId<HTMLButtonElement>(container, 'terminal-more-menu-trigger')
          await actKey(trigger, 'Enter')
          const item = byTestId(container, 'terminal-menu-theme-mode')
          assert.ok((item.textContent ?? '').includes(labelBefore))
          await actClick(item)
          await waitFor(() => document.activeElement === trigger)
          assertCanvas(expectedAfter)
        }
      },
      { multiDocHosted: true, active: true },
    )
  })

  test('XtermManager holds mobile same-width height-only ResizeObserver events for 180ms, debounces remote resizes, keeps single-lease WebGL warm across non-terminal switches until preempted, and sets rescaleOverlappingGlyphs', async () => {
    assert.equal(xm.MOBILE_HEIGHT_SETTLE_MS, 180)
    assert.equal(xm.REMOTE_REPORT_DEBOUNCE_MS, 150)
    ensureHappyDom({ react: React })
    const { ctors, tracker } = createFakeXtermCtors()
    const resizeEvents: Array<{ cols: number; rows: number }> = []
    const ro = stubResizeObserver()
    let rect = { width: 390, height: 700 }
    class DynamicFitAddon {
      private term: FakeTerminal | null = null
      activate(term: FakeTerminal): void { this.term = term }
      fit(): void { tracker.fits += 1; if (this.term) { this.term.cols = Math.max(20, Math.floor(rect.width / 8)); this.term.rows = Math.max(5, Math.floor(rect.height / 20)) } }
      dispose(): void {}
    }
    const dynCtors: XtermAddonConstructors = { ...ctors, FitAddonCtor: DynamicFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'] }
    const el = document.createElement('div')
    document.body.appendChild(el)
    el.getBoundingClientRect = () => makeRect(rect.width, rect.height)
    const mgr = new xm.XtermManager({ leaseId: 'term-mobile-guard', fontSize: 13, active: true, isMobile: () => true, mobileHeightSettleMs: 35, resizeDebounceMs: 15, onResize: (cols, rows) => resizeEvents.push({ cols, rows }), ctors: dynCtors })
    try {
      mgr.mount(el)
      const fakeTerm = tracker.terminals.at(-1)!
      assert.equal(fakeTerm.options['rescaleOverlappingGlyphs'], true)
      assert.deepEqual(resizeEvents, [{ cols: 48, rows: 35 }])
      const fitsAfterMount = tracker.fits
      assert.equal(mgr.fitIfVisible(false), false)
      assert.equal(tracker.fits, fitsAfterMount)
      rect = { width: 390, height: 420 }; ro.trigger(390, 420)
      await new Promise((r) => setTimeout(r, 12))
      assert.ok(tracker.fits === fitsAfterMount && resizeEvents.length === 1)
      mgr.setFitFrozen(true)
      await new Promise((r) => setTimeout(r, 45))
      assert.ok(tracker.fits === fitsAfterMount && resizeEvents.length === 1)
      rect = { width: 390, height: 700 }
      const refreshesBefore = fakeTerm.refreshCount
      mgr.setFitFrozen(false)
      assert.ok(fakeTerm.refreshCount > refreshesBefore)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(resizeEvents.length, 1)
      rect = { width: 390, height: 640 }; ro.trigger(390, 640)
      await new Promise((r) => setTimeout(r, 12))
      assert.equal(resizeEvents.length, 1)
      await new Promise((r) => setTimeout(r, 45))
      assert.deepEqual(resizeEvents[1], { cols: 48, rows: 32 })
      const [wdBefore, wcBefore] = [tracker.webglDisposals, tracker.webglCreations]
      mgr.setActive(false)
      await new Promise((r) => setTimeout(r, 25))
      assert.ok(mgr.hasWebgl && tracker.webglDisposals === wdBefore)
      mgr.setActive(true)
      assert.ok(mgr.hasWebgl && tracker.webglDisposals === wdBefore && tracker.webglCreations === wcBefore)
      mgr.setActive(false); xm.setMaxWebglLeasesForTest(1)
      const peerEl = document.createElement('div'); document.body.appendChild(peerEl)
      const peerMgr = new xm.XtermManager({ leaseId: 'term-mobile-peer', fontSize: 13, active: true, ctors: dynCtors })
      try {
        peerMgr.mount(peerEl)
        assert.ok(!mgr.hasWebgl && peerMgr.hasWebgl && tracker.webglDisposals === wdBefore + 1)
      } finally { peerMgr.dispose(); peerEl.remove(); xm.setMaxWebglLeasesForTest(null) }
      fakeTerm.bufferLines.splice(0, fakeTerm.bufferLines.length, ...Array.from({ length: 12 }, (_, i) => ({
        text: i === 2 ? '> /model' : i >= 4 && i <= 7 ? `  option-${i}` : '', isWrapped: false,
      })))
      fakeTerm.buffer.active.cursorY = 2; fakeTerm.buffer.active.baseY = 0
      const metrics = mgr.getMobilePanMetrics()
      assert.ok(metrics !== null && metrics.cursorY === 2 && metrics.contentBottomRow === 7)
    } finally { mgr.dispose(); el.remove() }
  })

  test('proposeExactDimensions computes full-bleed cols/rows using public DOM metrics with mobile 0px vs desktop 4px scrollbar width and headless fallback', async () => {
    ensureHappyDom({ react: React })
    const container = document.createElement('div')
    const screen = Object.assign(document.createElement('div'), { className: 'xterm-screen' })
    container.appendChild(screen); document.body.appendChild(container)
    try {
      Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => 800 })
      Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => 480 })
      container.style.padding = '0px'
      screen.getBoundingClientRect = () => makeRect(640, 384)
      const term = { cols: 80, rows: 24, element: container }
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 50, rows: 10 }), true), { cols: 100, rows: 30 })
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 50, rows: 10 }), false), { cols: 99, rows: 30 })
      container.style.padding = '16px 8px'
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 50, rows: 10 }), true), { cols: 98, rows: 28 })
      screen.getBoundingClientRect = () => makeRect(0, 0)
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 77, rows: 22 }), false), { cols: 77, rows: 22 })
      container.style.padding = '0px'; screen.style.width = '640px'; screen.style.height = '384px'
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), false), { cols: 99, rows: 30 })
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), true), { cols: 100, rows: 30 })
      screen.style.width = ''; screen.style.height = ''
      const charMeasure = Object.assign(document.createElement('span'), { className: 'xterm-char-measure-element', textContent: 'W'.repeat(32) })
      charMeasure.getBoundingClientRect = () => makeRect(256, 16)
      container.appendChild(charMeasure)
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), false), { cols: 99, rows: 30 })
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), true), { cols: 100, rows: 30 })
      charMeasure.remove()
      const viewport = Object.assign(document.createElement('div'), { className: 'xterm-viewport' })
      Object.defineProperty(viewport, 'offsetWidth', { configurable: true, get: () => 800 })
      container.appendChild(viewport)
      assert.deepEqual(xm.proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), false), { cols: 99, rows: 30 })
      viewport.remove()
    } finally { container.remove() }
  })

  test('attachTouchInertiaScroll triggers 320ms long-press drag-selection (mousedown/mousemove/mouseup), vibrates 40ms, auto-copies selection without clearing it, suppresses ghost-click touchend, and cancels when moved >8px', async () => {
    ensureHappyDom({ react: React })
    const container = document.createElement('div')
    const screen = Object.assign(document.createElement('div'), { className: 'xterm-screen' })
    container.appendChild(screen); document.body.appendChild(container)
    const mouseEvents: Array<Record<string, unknown>> = []
    for (const type of ['mousedown', 'mousemove', 'mouseup'] as const) {
      screen.addEventListener(type, (ev) => {
        const me = ev as MouseEvent
        mouseEvents.push({ type, clientX: me.clientX, clientY: me.clientY, button: me.button, buttons: me.buttons, shiftKey: me.shiftKey, altKey: me.altKey })
      })
    }
    const vibrated: number[] = [], copiedTexts: string[] = [], notifiedCopied: string[] = []
    let currentSelection = '', clearSelectionCalls = 0
    const restoreVib = patchDescriptors([[navigator, 'vibrate', { configurable: true, value: (p: number) => { vibrated.push(p); return true } }]])
    const detach = mh.attachTouchInertiaScroll({
      container, getWheelTarget: () => screen, longPressMs: 30,
      getTerm: () => ({ hasSelection: () => currentSelection.length > 0, getSelection: () => currentSelection, clearSelection: () => { clearSelectionCalls += 1; currentSelection = '' } } as unknown as import('../src/terminal/client/mobile-helpers.ts').XtermTouchSelectionTarget),
      copyImpl: async (t) => { copiedTexts.push(t); return true }, onCopied: (t) => notifiedCopied.push(t),
    })
    try {
      assert.deepEqual([mh.LONG_PRESS_MS, mh.MOVE_SLOP_PX], [320, 8])
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]))
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 60, clientY: 50 }]))
      await new Promise((r) => setTimeout(r, 45))
      const cancelEnd = makeTouchEvent('touchend', [], [{ clientX: 60, clientY: 50 }])
      container.dispatchEvent(cancelEnd)
      assert.ok(mouseEvents.length === 0 && !cancelEnd.defaultPrevented)
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 40, clientY: 40 }]))
      const tapEnd = makeTouchEvent('touchend', [], [{ clientX: 40, clientY: 40 }])
      container.dispatchEvent(tapEnd)
      assert.equal(tapEnd.defaultPrevented, false)
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 120 }]))
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(vibrated[0], 40)
      assert.deepEqual(mouseEvents[0], { type: 'mousedown', clientX: 100, clientY: 120, button: 0, buttons: 1, shiftKey: false, altKey: false })
      const moveEv = makeTouchEvent('touchmove', [{ clientX: 180, clientY: 125 }])
      container.dispatchEvent(moveEv)
      assert.equal(moveEv.defaultPrevented, true)
      assert.deepEqual(mouseEvents[1], { type: 'mousemove', clientX: 180, clientY: 125, button: 0, buttons: 1, shiftKey: false, altKey: false })
      currentSelection = 'selected-command-output'
      const endEv = makeTouchEvent('touchend', [], [{ clientX: 180, clientY: 125 }])
      container.dispatchEvent(endEv)
      await Promise.resolve()
      assert.equal(endEv.defaultPrevented, true)
      assert.deepEqual(mouseEvents[2], { type: 'mouseup', clientX: 180, clientY: 125, button: 0, buttons: 0, shiftKey: false, altKey: false })
      assert.deepEqual([copiedTexts, notifiedCopied, clearSelectionCalls, currentSelection], [['selected-command-output'], ['selected-command-output'], 0, 'selected-command-output'])
    } finally { detach(); restoreVib(); container.remove() }
  })

  test('mobile TUI touch-selection captures touchmove before .xterm-screen, enforces force-selection modifiers, locks textarea before mousedown, dispatches deterministically on .xterm-screen, and deduplicates touch copy', async () => {
    ensureHappyDom({ react: React })
    const modContainer = document.createElement('div')
    const xtermRoot = Object.assign(document.createElement('div'), { className: 'terminal xterm' })
    modContainer.appendChild(xtermRoot); document.body.appendChild(modContainer)
    try {
      for (const p of ['iPhone', 'MacIntel']) assert.deepEqual(mh.resolveTouchSelectionModifiers(modContainer, p), { shiftKey: false, altKey: false })
      xtermRoot.classList.add('enable-mouse-events')
      for (const [p, expected] of [
        ['iPhone', { shiftKey: true, altKey: false }], ['Linux armv8l', { shiftKey: true, altKey: false }],
        ['Win32', { shiftKey: true, altKey: false }], ['MacIntel', { shiftKey: false, altKey: true }], ['Macintosh', { shiftKey: false, altKey: true }],
      ] as const) assert.deepEqual(mh.resolveTouchSelectionModifiers(modContainer, p), expected)
    } finally { modContainer.remove() }
    const { ctors, tracker } = createFakeXtermCtors()
    const optMgr = new xm.XtermManager({ leaseId: 'term-mac-opt-force', fontSize: 13, active: false, ctors })
    assert.equal(tracker.terminals[0]!.options['macOptionClickForcesSelection'], true)
    optMgr.dispose()
    const container = document.createElement('div')
    const xtermEl = Object.assign(document.createElement('div'), { className: 'terminal xterm enable-mouse-events' })
    const screen = Object.assign(document.createElement('div'), { className: 'xterm-screen' })
    const helperTa = Object.assign(document.createElement('textarea'), { className: 'xterm-helper-textarea' })
    const keybarOutside = Object.assign(document.createElement('div'), { className: 'term-mobile-keybar' })
    xtermEl.appendChild(screen); container.append(xtermEl, helperTa); document.body.append(container, keybarOutside)
    const restorePlat = patchDescriptors([[navigator, 'platform', { configurable: true, value: 'iPhone' }]])
    const origElFromPt = document.elementFromPoint
    document.elementFromPoint = () => keybarOutside
    let childMoves = 0, wheelEvents = 0, panStarts = 0, panEnds = 0, panDeltas = 0, synthCount = 0
    const timeline: string[] = []
    const captured: Array<{ targetIsScreen: boolean; clientY: number; shiftKey: boolean; altKey: boolean; locked: boolean }> = []
    screen.addEventListener('touchmove', () => { childMoves += 1 })
    screen.addEventListener('wheel', () => { wheelEvents += 1 })
    for (const type of ['mousedown', 'mousemove', 'mouseup'] as const) {
      screen.addEventListener(type, (ev) => {
        const me = ev as MouseEvent
        timeline.push(type)
        captured.push({ targetIsScreen: ev.target === screen, clientY: me.clientY, shiftKey: me.shiftKey, altKey: me.altKey, locked: helperTa.readOnly && helperTa.inputMode === 'none' })
      })
    }
    const detach = mh.attachTouchInertiaScroll({
      container, getWheelTarget: () => screen, longPressMs: 30,
      getTerm: () => ({ hasSelection: () => true, getSelection: () => 'tui-line-selected', textarea: helperTa }),
      onSelectionActiveChange: (active) => {
        timeline.push(`selection:${active}`)
        helperTa.readOnly = active
        if (active) helperTa.setAttribute('inputmode', 'none'); else helperTa.removeAttribute('inputmode')
        helperTa.inputMode = active ? 'none' : 'text'
      },
      onSyntheticDispatch: (run) => { synthCount += 1; run() },
      onPanStart: () => { panStarts += 1 }, onPanEnd: () => { panEnds += 1 }, onVerticalPanDelta: (dy) => { panDeltas += 1; return dy },
      copyImpl: async () => true,
    })
    try {
      let bubbled = 0
      const onBodyMove = () => { bubbled += 1 }
      document.body.addEventListener('touchmove', onBodyMove)
      try {
        screen.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]))
        assert.equal(panStarts, 0)
        const jitterEv = makeTouchEvent('touchmove', [{ clientX: 54, clientY: 50 }])
        screen.dispatchEvent(jitterEv)
        assert.equal(jitterEv.defaultPrevented, false)
        const horizEv = makeTouchEvent('touchmove', [{ clientX: 80, clientY: 52 }])
        screen.dispatchEvent(horizEv)
        assert.ok(horizEv.defaultPrevented && bubbled === 2 && panStarts === 0 && wheelEvents === 0)
        screen.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 80, clientY: 52 }]))
      } finally { document.body.removeEventListener('touchmove', onBodyMove) }
      childMoves = 0; wheelEvents = 0; panDeltas = 0
      screen.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 120 }]))
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(container.classList.contains('term-touch-selecting'), true)
      const dragDownEv = makeTouchEvent('touchmove', [{ clientX: 120, clientY: 9999 }])
      screen.dispatchEvent(dragDownEv)
      assert.ok(dragDownEv.defaultPrevented && childMoves === 0 && wheelEvents === 0 && panDeltas === 0 && panStarts === 0)
      const endEv = makeTouchEvent('touchend', [], [{ clientX: 120, clientY: 9999 }])
      screen.dispatchEvent(endEv)
      assert.ok(endEv.defaultPrevented && !container.classList.contains('term-touch-selecting') && !helperTa.readOnly)
      assert.deepEqual(timeline, ['selection:true', 'mousedown', 'mousemove', 'mouseup', 'selection:false'])
      assert.equal(captured.length, 3)
      assert.ok(captured.every((m) => m.targetIsScreen && m.shiftKey && !m.altKey && m.locked))
      assert.ok(captured[1]!.clientY === 9999 && synthCount === 3)
      childMoves = 0; wheelEvents = 0
      screen.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 200 }]))
      assert.equal(panStarts, 0)
      screen.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 100, clientY: 150 }]))
      assert.ok(panStarts === 1 && childMoves === 0 && wheelEvents >= 1)
      screen.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 100, clientY: 150 }]))
      assert.equal(panEnds, 1)
    } finally { detach(); restorePlat(); document.elementFromPoint = origElFromPt; container.remove(); keybarOutside.remove() }
    if (typeof PointerEvent !== 'undefined') {
      const copyContainer = document.createElement('div'); document.body.appendChild(copyContainer)
      const copied: string[] = []
      const detachCopy = clip.attachCopyOnSelect({
        container: copyContainer, getTerminal: () => ({ hasSelection: () => true, getSelection: () => 'copied-once-only' }) as never,
        isEnabled: () => true, copyImpl: async (txt) => { copied.push(txt); return true },
      })
      try {
        for (const [ptrType, expected] of [['touch', []], ['mouse', ['copied-once-only']]] as const) {
          copyContainer.dispatchEvent(new PointerEvent('pointerdown', { pointerType: ptrType, clientX: 10, clientY: 10, button: 0 }))
          copyContainer.dispatchEvent(new PointerEvent('pointerup', { pointerType: ptrType, clientX: 80, clientY: 40, button: 0 }))
          await Promise.resolve()
          assert.deepEqual(copied, [...expected])
        }
      } finally { detachCopy(); copyContainer.remove() }
    }
    const vpSetup = createFakeXtermCtors()
    mh.setLongPressMsForTest(30)
    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: makeTerminalViewItem({ id: 'term-touch-select-vp', title: 'tui @ mobile' }), active: true,
          wsOptionsOverride: makeWsOptions({ ticket: 'tkt-touch-vp' }).wsOptionsOverride, xtermCtors: vpSetup.ctors,
        }),
        createHarness({ locale: 'zh-CN', theme: 'dark' }),
        async ({ container: c }) => {
          await actFlush(10)
          const liveTerm = vpSetup.tracker.terminals.at(-1)!
          const helper = liveTerm.textarea!
          const xtermHost = byTestId(c, 'terminal-xterm-container')
          const screenEl = mustQuery(xtermHost, '.xterm-screen')
          let lockedAtDown = false
          screenEl.addEventListener('mousedown', () => { lockedAtDown = helper.readOnly && helper.inputMode === 'none' })
          await act(async () => { screenEl.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 60, clientY: 60 }])); await new Promise((r) => setTimeout(r, 45)) })
          assert.ok(lockedAtDown && xtermHost.classList.contains('term-touch-selecting'))
          assert.ok((byTestId(c, 'terminal-touch-selecting-indicator').textContent ?? '').includes('拖动划选，松手自动复制'))
          const focusBefore = liveTerm.focusCount
          await actClick(xtermHost)
          assert.equal(liveTerm.focusCount, focusBefore)
          await act(async () => { screenEl.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 120, clientY: 160 }])) })
          assert.ok(!xtermHost.classList.contains('term-touch-selecting') && !hasTestId(c, 'terminal-touch-selecting-indicator'))
          assertTaLocked(helper, false)
        },
      )
    } finally { mh.setLongPressMsForTest(undefined) }
  })

  test('TerminalViewport shows mobile link confirmation pill (Open/Copy/Port Forward/Dismiss), scroll-to-bottom unread line counter, and TextSelectionOverlay Extract Links button', async () => {
    ensureHappyDom({ react: React })
    const origOpen = window.open
    const openedUrls: Array<{ url: string; target?: string; features?: string }> = []
    const mm = stubMatchMedia((q) => q.includes('860px') || q.includes('coarse'), { innerWidth: 390 })
    window.open = ((url?: string | URL, target?: string, features?: string) => { openedUrls.push({ url: String(url ?? ''), target, features }); return null }) as typeof window.open
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN' })
    const controllerRef = React.createRef<TerminalViewportController | null>()
    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: makeTerminalViewItem({ id: 'term-remote-mobile', nodeId: 'gpu-1', title: 'dev-server' }),
          active: true, inlineDialog: true, controllerRef, wsOptionsOverride: makeWsOptions({ ticket: 'tkt-mobile' }).wsOptionsOverride, xtermCtors: ctors,
        }),
        harness,
        async ({ container }) => {
          const fakeTerm = tracker.terminals.at(-1)!
          fakeTerm.bufferLines.splice(0, fakeTerm.bufferLines.length, { text: 'Local server ready at http://localhost:5173/dashboard', isWrapped: false })
          assert.ok(fakeTerm.linkProviders.length > 0)
          let links: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> = []
          fakeTerm.linkProviders[0]!.provideLinks(1, (ls) => { links = ls ?? [] })
          assert.equal(links.length, 1)
          assert.equal(links[0]!.text, 'http://localhost:5173/dashboard')
          await act(async () => { links[0]!.activate(new MouseEvent('click'), links[0]!.text) })
          assert.equal(openedUrls.length, 0)
          const pill = byTestId(container, 'terminal-mobile-link-pill')
          assertTextMatches(pill.textContent ?? '', ['http://localhost:5173/dashboard', '复制', '端口映射', '打开'])
          await actClick(mustButtonByText(pill, '端口映射', { includes: true }))
          assert.deepEqual(harness.actionCalls.find((c) => c.pluginId === 'builtin:port-forward' && c.actionId === 'create')?.input, {
            nodeId: 'gpu-1', listenPort: 5173, targetPort: 5173, name: 'dev-server :5173',
          })
          assert.equal(hasTestId(container, 'terminal-mobile-link-pill'), false)
          await act(async () => { links[0]!.activate(new MouseEvent('click'), links[0]!.text) })
          await actClick(mustButtonByText(byTestId(container, 'terminal-mobile-link-pill'), '打开', { includes: true }))
          assert.ok(openedUrls.length === 1 && openedUrls[0]!.url === 'http://localhost:5173/dashboard' && !hasTestId(container, 'terminal-mobile-link-pill'))
          await act(async () => { links[0]!.activate(new MouseEvent('click'), links[0]!.text) })
          byTestId(container, 'terminal-mobile-link-pill')
          await actKey(window, 'Escape')
          assert.equal(hasTestId(container, 'terminal-mobile-link-pill'), false)
          fakeTerm.buffer.active.baseY = 20; fakeTerm.buffer.active.viewportY = 5
          await act(async () => { fakeTerm.emitScroll() })
          const scrollPill = byTestId<HTMLButtonElement>(container, 'terminal-scroll-bottom-pill')
          assertTextMatches(scrollPill.textContent ?? '', ['回到底部'], ['新输出'])
          fakeTerm.buffer.active.baseY = 27
          await act(async () => { fakeTerm.emitWriteParsed() })
          assert.ok((scrollPill.textContent ?? '').includes('回到底部 (7 条新输出)'))
          await actClick(scrollPill)
          assert.ok(fakeTerm.scrollBottomCount === 1 && !hasTestId(container, 'terminal-scroll-bottom-pill'))
          await act(async () => { controllerRef.current?.openSelectMode() })
          byTestId(container, 'terminal-select-overlay')
          const extractBtn = byTestId<HTMLButtonElement>(container, 'terminal-select-extract-links-btn')
          assert.ok((extractBtn.textContent ?? '').includes('提取链接'))
          await actClick(extractBtn)
          assert.equal(hasTestId(container, 'terminal-select-overlay'), false)
          assert.ok((byTestId(container, 'terminal-url-drawer').textContent ?? '').includes('http://localhost:5173/dashboard'))
        },
      )
    } finally { mm.restore(); window.open = origOpen }
  })

  test('TerminalOverviewStage hydrates via list action, aligns status buckets 1:1 with StatusLight, never reorders on click, and uses shared TriageCard & WorkingSet primitives', async () => {
    const docs = makeScreenDocs([
      { id: 'term-old', cwd: '/workspace/legacy', title: 'legacy-shell', createdAt: 1000 },
      { id: 'term-active', nodeId: 'gpu-1', cwd: '/workspace/helmx', title: 'agy · helmx', presetId: 'agy', model: 'gemini-4-neon-high', createdAt: 1500 },
      { id: 'term-idle-shell', cwd: '/workspace/docs', title: 'docs-claude', presetId: 'claude', createdAt: 1200 },
    ], {
      attentionCount: 1, attentionTone: 'warn', hasWorking: true,
      items: [
        { id: 'term-old', processState: 'running', signalKind: 'needs_attention', unreadAttention: true, attachedClients: 0 },
        { id: 'term-active', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 2 },
        { id: 'term-idle-shell', processState: 'running', signalKind: 'unknown', unreadAttention: false, attachedClients: 0 },
      ],
    })
    const harness = createHarness({
      locale: 'zh-CN', docs,
      onAction: (actionId) => actionId === 'list' ? {
        items: [
          { id: 'term-old', processState: 'running', unreadAttention: true, attachedClients: 0, lastActivityAt: 2000, nodeOnline: true, agentSignal: { kind: 'needs_attention', source: 'hook', confidence: 'high', summary: 'Waiting for approval', updatedAt: 2000 } },
          { id: 'term-active', processState: 'running', unreadAttention: false, attachedClients: 2, foregroundCommand: 'pnpm test', lastActivityAt: 9000, nodeOnline: true, agentSignal: { kind: 'working', source: 'tmux_meta', confidence: 'medium', updatedAt: 9000 } },
          { id: 'term-idle-shell', processState: 'running', unreadAttention: false, attachedClients: 0, lastActivityAt: 3000, nodeOnline: true, agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 0 } },
        ],
      } : { ok: true },
    })
    await withDetachedSlots(['', ''], async ([sidebarSlot, toolbarSlot]) => {
      await withMountedTerminal(
        makeWorkspaceEl({}, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-overview' }).wsOptionsOverride, xtermCtors: createFakeXtermCtors().ctors }),
        harness,
        async ({ container }) => {
          await actFlush(10)
          assert.ok(harness.actionCalls.some((c) => c.actionId === 'list'))
          assert.equal(container.querySelector('.screen-container')?.getAttribute('data-screen-layout'), 'contained')
          assert.ok(toolbarSlot!.querySelectorAll('input').length === 1 && sidebarSlot!.querySelectorAll('input').length === 0)
          assertTextMatches(toolbarSlot!.textContent ?? '', ['全部', '需处理', '进行中', '空闲', '已退出', '按状态'])
          assert.deepEqual([...container.querySelectorAll('.term-overview-section')].map((el) => el.getAttribute('data-group-key')), ['status:attention', 'status:running', 'status:idle'])
          const cards = [...container.querySelectorAll('[data-testid="terminal-overview-card"]')]
          assert.deepEqual(cards.map((c) => c.getAttribute('data-terminal-id')), ['term-old', 'term-active', 'term-idle-shell'])
          assert.ok(cards[0]!.classList.contains('helmx-triage-card-attention') && (cards[0]!.textContent ?? '').includes('Waiting for approval') && cards[0]!.querySelector('.helmx-select-card-icon') === null)
          assert.ok(cards[1]!.classList.contains('helmx-triage-card-running'))
          assertTextMatches(cards[1]!.textContent ?? '', ['pnpm test', 'gemini-4-neon-high', '2 连接'])
          assert.ok(cards[2]!.classList.contains('helmx-triage-card-quiet') && cards[2]!.querySelector('.helmx-status-light') === null)
          const trigger = mustQuery<HTMLButtonElement>(cards[1]!, '.helmx-triage-card-open')
          const actionsBtn = byTestId<HTMLButtonElement>(cards[1]!, 'terminal-overview-actions-term-active')
          assert.ok(!trigger.contains(actionsBtn) && cards[1]!.querySelectorAll('.helmx-triage-card-actions button').length === 1)
          assert.equal(sidebarSlot!.querySelectorAll('.helmx-working-set-row-open svg').length, 0)
          assert.equal(sidebarSlot!.querySelectorAll('.helmx-working-set-row-quiet').length, 1)
          assert.equal(sidebarSlot!.querySelectorAll('.helmx-working-set-row:not(.helmx-working-set-row-quiet)').length, 2)
          await clickTestId(sidebarSlot!, 'terminal-sidebar-filter-toggle')
          assert.equal(sidebarSlot!.querySelectorAll('input').length, 1)
          await actKey(actionsBtn, 'Enter'); await actFlush(20)
          const renameItem = byTestId(document.body, 'terminal-overview-rename-term-active')
          byTestId(document.body, 'terminal-overview-close-term-active')
          await actClick(renameItem)
          assert.equal(harness.openScreenCalls.length, 0)
          mustQuery(container, 'input[placeholder="输入终端标题"]')
          await actClick(mustButtonByText(container, '取消'))
          await actClick(trigger)
          assert.deepEqual(harness.openScreenCalls, ['screen:builtin:terminal/workspace?id=term-active'])
          assert.ok(!EMOJI_RE.test(container.textContent ?? '') && container.querySelector('select') === null && container.querySelector('input[type="search"]') === null)
        },
        { hosted: true, multiDocHosted: true, active: true, sidebarSlot: sidebarSlot!, toolbarSlot: toolbarSlot! },
      )
    })
  })

  test('TerminalWorkspaceScreen integrates shortcuts popover, overview/active management menus, right-side drawers, and 3-modifier xterm onData passthrough', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({
      locale: 'zh-CN',
      docs: makeScreenDocs([{ id: 'term-int-1', cwd: '/repo/app', title: 'Integration Shell', desiredState: 'running' as 'open' }], {
        items: [{ id: 'term-int-1', processState: 'running', signalKind: 'idle', unreadAttention: false }],
      }),
    })
    await withMountedTerminal(
      makeWorkspaceEl({}, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-overview-menu' }).wsOptionsOverride, xtermCtors: ctors }),
      harness,
      async ({ container }) => {
        assert.equal(hasTestId(container, 'terminal-desktop-shortcuts-trigger'), false)
        await openMenuByKey(container, 'terminal-more-menu-trigger', 0)
        const menu = byTestId(container, 'terminal-more-menu')
        assert.equal(menu.querySelector('[role="menuitem"]')?.getAttribute('data-testid'), 'terminal-menu-new-terminal')
        assertTextMatches(menu.textContent ?? '', ['管理预设', '快捷按键与宏'], ['查找', '提取链接', '选择文本', '字体放大', '重绘终端', '重启终端', '关闭终端'])
      },
      { hosted: true, multiDocHosted: true, active: true },
    )
    tracker.terminals.length = 0
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-active-int' })
    await withMountedTerminal(
      makeWorkspaceEl({ id: 'term-int-1' }, { wsOptionsOverride, xtermCtors: ctors }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        const ws = sockets[0]!
        await act(async () => { ws.emitOpen(); ws.emitJson({ type: 'ok', terminalId: 'term-int-1' }) })
        const shortcutsTrigger = byTestId<HTMLButtonElement>(container, 'terminal-desktop-shortcuts-trigger')
        assert.ok(shortcutsTrigger.classList.contains('term-topbar-desktop-only'))
        await actClick(shortcutsTrigger)
        ws.sent.length = 0
        await actClick(mustButtonByText(byTestId(document.body, 'terminal-desktop-shortcut-popover'), 'Shift+Tab', { includes: true }), 20)
        assert.ok(readWsDataFrames(ws).includes('\x1b[Z'))
        await actFlush(20)
        await openMenuByKey(container, 'terminal-more-menu-trigger', 0)
        await clickTestId(container, 'terminal-menu-manage-shortcuts')
        byTestId(container, 'terminal-keybinding-manager-drawer')
        const keybarTab = byTestId<HTMLButtonElement>(container, 'terminal-shortcuts-tab-keybar')
        await act(async () => { keybarTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); keybarTab.click() })
        const toolbarDrawer = byTestId(container, 'terminal-toolbar-manager-drawer')
        await actClick(mustButtonByText(toolbarDrawer.closest('[role=dialog]') ?? container, '取消'))
        await act(async () => { harness.uiStore.set({ owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'terminal-keybar-visibility' }, 'show', { tier: 'local' }) })
        const fakeTerm = tracker.terminals[0]!
        const [altBtn, shiftBtn, ctrlBtn] = ['alt', 'shift', 'ctrl'].map((m) => byTestId<HTMLButtonElement>(container, `terminal-keybar-${m}`)) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
        ws.sent.length = 0; await actClick(altBtn); assert.equal(altBtn.getAttribute('data-modifier-mode'), 'once')
        await act(async () => { fakeTerm.emitUserInput('x') })
        assert.deepEqual(readWsDataFrames(ws), ['\x1bx']); assert.equal(altBtn.getAttribute('data-modifier-mode'), 'off')
        ws.sent.length = 0; await act(async () => { fakeTerm.emitUserInput('y') })
        assert.deepEqual(readWsDataFrames(ws), ['y'])
        ws.sent.length = 0; await actClick(shiftBtn); assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'once')
        await act(async () => { fakeTerm.emitUserInput('\x1b[A') })
        assert.deepEqual(readWsDataFrames(ws), ['\x1b[1;2A']); assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')
        ws.sent.length = 0; await actClick(ctrlBtn); await actClick(ctrlBtn); assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'locked')
        await act(async () => { fakeTerm.emitUserInput('c'); fakeTerm.emitUserInput('a') })
        assert.deepEqual(readWsDataFrames(ws), ['\x03', '\x01']); assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'locked')
        await actClick(ctrlBtn); assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'off')
      },
      { hosted: true, multiDocHosted: true, active: true },
    )
  })

  test('XtermManager.applyReset keeps cursor at (1, 1) before snapshot, guards pre-fit dimensions, and preserves baseY === 0 with buildHydrationSnapshotPayload even when cursorY = 20', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const mgr = new xm.XtermManager({ leaseId: 'reset-order-test', fontSize: 13, active: false, ctors })
    const fakeTerm = tracker.terminals[0]!
    assert.deepEqual([fakeTerm.cols, fakeTerm.rows], [80, 24])
    mgr.applyReset(makeResetFrame({ seq: 7, cols: 120, rows: 32, cursorX: 12, cursorY: 20 }))
    assert.equal(fakeTerm.resetCount, 0)
    mgr.writeBinary(new TextEncoder().encode('snap-body'))
    assert.equal(fakeTerm.resetCount, 1)
    assert.deepEqual(fakeTerm.resizeCalls, [{ cols: 120, rows: 32 }])
    assert.equal(fakeTerm.written.at(-2), '\x1b[H\x1b[?25h')
    assert.equal(String(fakeTerm.written.at(-2)).includes('\x1b[21;'), false)
    mgr.applyReset(makeResetFrame({ seq: 8, cols: 120, rows: 32, alternateOn: true, cursorX: 5, cursorY: 10, cursorVisible: false }))
    mgr.completeHydration()
    assert.equal(fakeTerm.written.at(-1), '\x1b[?1049h\x1b[H\x1b[?25l')
    mgr.dispose()
    const xtermMod = (await import('@xterm/xterm')) as Record<string, unknown>
    const RealTerminalCtor = (xtermMod['Terminal'] ?? (xtermMod['default'] as Record<string, unknown> | undefined)?.['Terminal']) as typeof import('@xterm/xterm').Terminal
    const realMgr = new xm.XtermManager({ leaseId: 'real-xterm-hydration-test', fontSize: 13, active: false, ctors: { ...createFakeXtermCtors().ctors, TerminalCtor: RealTerminalCtor } })
    const realTerm = realMgr.instance
    const flushXtermWrite = async (payload: string) => {
      realMgr.writeBinary(new TextEncoder().encode(payload))
      realMgr.completeHydration()
      await new Promise<void>((res) => realTerm.write('', () => res()))
    }
    realMgr.applyReset(makeResetFrame({ seq: 1, rows: 32, cursorX: 6, cursorY: 20 }))
    await flushXtermWrite(buildHydrationSnapshotPayload({
      lines: [...Array.from({ length: 21 }, (_, i) => `line-${i}`), ...Array.from({ length: 11 }, () => '')],
      rows: 32, alternateOn: false, cursorX: 6, cursorY: 20, cursorVisible: true,
    }))
    assert.deepEqual([realTerm.rows, realTerm.buffer.active.baseY, realTerm.buffer.active.cursorY, realTerm.buffer.active.cursorX], [32, 0, 20, 6])
    assert.equal(realTerm.buffer.active.getLine(0)?.translateToString(true), 'line-0')
    assert.equal(realTerm.buffer.active.getLine(20)?.translateToString(true), 'line-20')
    realMgr.applyReset(makeResetFrame({ seq: 2, rows: 8, cursorX: 3, cursorY: 5 }))
    await flushXtermWrite(buildHydrationSnapshotPayload({
      lines: ['', '\x1b[0m   ', 'hist-A', 'hist-B', 'vis-0', 'vis-1', 'vis-2', 'vis-3', 'vis-4', 'vis-5', '', ''],
      rows: 8, alternateOn: false, cursorX: 3, cursorY: 5, cursorVisible: true,
    }))
    assert.deepEqual([realTerm.rows, realTerm.buffer.active.baseY, realTerm.buffer.active.cursorY, realTerm.buffer.active.cursorX], [8, 2, 5, 3])
    assert.deepEqual([0, 1, 2].map((i) => realTerm.buffer.active.getLine(i)?.translateToString(true)), ['hist-A', 'hist-B', 'vis-0'])
    realMgr.dispose()
  })

  test('TerminalWsClient sends fitted cols/rows in channel ticket scope while keeping WS first auth frame strictly ticket-only', async () => {
    const sockets: FakeWebSocket[] = [], ticketBodies: unknown[] = []
    const client = new wsMod.TerminalWsClient({
      terminalId: 'term-mobile-1', getAuthHeader: () => 'Bearer tok', getInitialSize: () => ({ cols: 48, rows: 22 }),
      fetchImpl: async (_i, init) => { ticketBodies.push(JSON.parse(String(init?.body ?? '{}'))); return new Response(JSON.stringify({ ticket: 'tkt-sized-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } }) },
      webSocketFactory: (url) => { const ws = new FakeWebSocket(url); sockets.push(ws); return ws },
      origin: 'http://localhost:3202',
    })
    client.sendResize(48, 22); client.connect()
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(ticketBodies, [{ terminalId: 'term-mobile-1', cols: 48, rows: 22 }])
    const ws = sockets[0]!
    ws.emitOpen()
    assert.deepEqual(JSON.parse(ws.sent[0] as string), { type: 'auth', ticket: 'tkt-sized-1' })
    ws.emitJson({ type: 'ok' })
    assert.equal(countWsType(ws, 'resize'), 0)
    client.dispose()
  })

  test('natural 1:1 touch scroll physics: normal buffer emits exact pixel deltas with sub-pixel accumulation, mouse-reporting TUI emits uncapped 20px steps batched in one synthetic dispatch', async () => {
    ensureHappyDom({ react: React })
    assert.deepEqual([
      mh.TUI_MOUSE_WHEEL_STEP_PX, mh.MIN_FLICK_VELOCITY_PX_MS, mh.STOP_FLICK_VELOCITY_PX_MS,
      mh.FLICK_HOLD_STALE_MS, mh.NORMAL_FLICK_FRICTION, mh.TUI_FLICK_FRICTION,
      mh.CONSECUTIVE_FLICK_WINDOW_MS, mh.CONSECUTIVE_FLICK_CARRY_FACTOR,
    ], [20, 0.28, 0.04, 50, 0.968, 0.95, 350, 0.75])
    const container = document.createElement('div')
    const xtermEl = Object.assign(document.createElement('div'), { className: 'terminal xterm' })
    const screen = Object.assign(document.createElement('div'), { className: 'xterm-screen' })
    xtermEl.appendChild(screen); container.appendChild(xtermEl); document.body.appendChild(container)
    const emitted: Array<{ deltaY: number; deltaMode: number }> = [], batchSizes: number[] = [], wheelDeltas: Array<number | undefined> = []
    let syntheticBatchCalls = 0, syntheticDepth = 0
    screen.addEventListener('wheel', (ev) => {
      const we = ev as WheelEvent & { wheelDeltaY?: number }
      assert.equal(syntheticDepth, 1)
      emitted.push({ deltaY: we.deltaY, deltaMode: we.deltaMode }); wheelDeltas.push(we.wheelDeltaY)
    })
    const detach = mh.attachTouchInertiaScroll({
      container, getWheelTarget: () => screen,
      onSyntheticDispatch: (run) => {
        syntheticBatchCalls += 1; const before = emitted.length; syntheticDepth += 1
        try { run() } finally { syntheticDepth -= 1; batchSizes.push(emitted.length - before) }
      },
    })
    const touch = (type: 'touchstart' | 'touchmove' | 'touchend', y: number) =>
      container.dispatchEvent(type === 'touchend' ? makeTouchEvent(type, [], [{ clientX: 50, clientY: y }]) : makeTouchEvent(type, [{ clientX: 50, clientY: y }]))
    try {
      const PX = WheelEvent.DOM_DELTA_PIXEL ?? 0, LINE = WheelEvent.DOM_DELTA_LINE ?? 1
      assert.equal(mh.isMouseReportingActive(container), false)
      touch('touchstart', 100); touch('touchmove', 125)
      assert.deepEqual(emitted.splice(0), [{ deltaY: -25, deltaMode: PX }])
      assert.equal(wheelDeltas[0], 60)
      touch('touchmove', 125.4); touch('touchmove', 125.8)
      assert.equal(emitted.length, 0)
      touch('touchmove', 126.2); assert.deepEqual(emitted.splice(0), [{ deltaY: -1, deltaMode: PX }])
      touch('touchmove', 127.0); assert.deepEqual(emitted.splice(0), [{ deltaY: -1, deltaMode: PX }])
      touch('touchend', 127.0)
      xtermEl.classList.add('enable-mouse-events')
      assert.equal(mh.isMouseReportingActive(container), true)
      batchSizes.length = 0; syntheticBatchCalls = 0
      touch('touchstart', 100); touch('touchmove', 110)
      assert.ok(emitted.length === 0 && syntheticBatchCalls === 0)
      touch('touchmove', 120)
      assert.deepEqual(emitted.splice(0), [{ deltaY: -1, deltaMode: LINE }])
      assert.ok(syntheticBatchCalls === 1 && batchSizes[0] === 1)
      batchSizes.length = 0; syntheticBatchCalls = 0
      touch('touchmove', 135); assert.equal(emitted.length, 0)
      touch('touchmove', 120); assert.equal(emitted.length, 0)
      touch('touchmove', 115); assert.deepEqual(emitted.splice(0), [{ deltaY: 1, deltaMode: LINE }])
      assert.equal(syntheticBatchCalls, 1)
      for (const [y, clicks] of [[315, 10], [715, 20]] as const) {
        batchSizes.length = 0; syntheticBatchCalls = 0
        touch('touchmove', y)
        assert.ok(emitted.length === clicks && emitted.every((e) => e.deltaY === -1 && e.deltaMode === LINE))
        assert.ok(syntheticBatchCalls === 1 && batchSizes[0] === clicks)
        emitted.length = 0
      }
      touch('touchend', 715)
    } finally { detach(); container.remove() }
  })

  test('computeFlickVelocity scans backwards for true release velocity, stays uncapped for fast flicks, and cancels hold-still ghost flings', () => {
    const exactCases: Array<[Array<{ y: number; t: number }>, number, number]> = [
      [[{ y: 100, t: 100 }, { y: 120, t: 140 }], 145, 0.5], [[{ y: 100, t: 100 }, { y: 120, t: 110 }], 115, 2.0],
      [[{ y: 100, t: 100 }, { y: 200, t: 120 }], 125, 5.0], [[{ y: 100, t: 100 }, { y: 350, t: 120 }], 125, 12.5],
      [[{ y: 0, t: 0 }, { y: 10, t: 60 }, { y: 210, t: 100 }], 105, 5.0], [[{ y: 210, t: 0 }, { y: 200, t: 60 }, { y: 0, t: 100 }], 105, -5.0],
      [[{ y: 0, t: 0 }, { y: 180, t: 60 }, { y: 200, t: 100 }], 105, 2.0], [[{ y: 0, t: 0 }, { y: 200, t: 60 }, { y: 150, t: 100 }], 105, 1.5],
      [[{ y: 100, t: 100 }, { y: 120, t: 110 }], 170, 0], [[{ y: 0, t: 100 }, { y: 150, t: 110 }], 112, 15.0],
      [[{ y: 500, t: 100 }, { y: 0, t: 110 }], 112, -50.0], [[{ y: 100, t: 100 }], 105, 0],
      [[{ y: 100, t: 100 }, { y: 120, t: 105 }], 106, 0], [[{ y: 100, t: 100 }, { y: 110, t: 150 }], 155, 0],
    ]
    for (const [samples, now, expected] of exactCases) assert.equal(mh.computeFlickVelocity(samples, now), expected)
    assert.ok(Math.abs(mh.computeFlickVelocity([{ y: 500, t: 0 }, { y: 460, t: 35 }, { y: 380, t: 50 }], 55) - -80 / 15) < 1e-9)
    assert.ok(Math.abs(mh.computeFlickVelocity([{ y: 500, t: 0 }, { y: 460, t: 35 }, { y: 400, t: 47 }, { y: 380, t: 50 }], 52) - -80 / 15) < 1e-9)
  })

  test('combineConsecutiveFlickVelocity stacks 0.75x residual momentum on same-direction flicks within 350ms and attachTouchInertiaScroll chains rapid flicks', () => {
    ensureHappyDom({ react: React })
    assert.deepEqual([mh.NORMAL_FLICK_FRICTION, mh.TUI_FLICK_FRICTION], [0.968, 0.95])
    for (const [v, prev, dt, expected] of [
      [4, 6, 120, 4 + 6 * 0.75], [-4, -6, 350, -4 + -6 * 0.75], [4, -6, 100, 4], [-4, 6, 100, -4],
      [4, 6, 351, 4], [0, 6, 50, 0], [4, 0, 50, 4], [4, 6, -1, 4],
    ] as const) assert.equal(mh.combineConsecutiveFlickVelocity(v, prev, dt), expected)
    let fakeNow = 1000, nextRafId = 1
    const rafQueue = new Map<number, (now: number) => void>()
    const [origNow, origRaf, origCancel] = [performance.now.bind(performance), globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame]
    performance.now = () => fakeNow
    globalThis.requestAnimationFrame = ((cb: (now: number) => void) => { const id = nextRafId++; rafQueue.set(id, cb); return id }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => { rafQueue.delete(id) }) as typeof cancelAnimationFrame
    const container = document.createElement('div')
    const screen = Object.assign(document.createElement('div'), { className: 'xterm-screen' })
    container.appendChild(screen); document.body.appendChild(container)
    const deltas: number[] = []
    screen.addEventListener('wheel', (ev) => deltas.push((ev as WheelEvent).deltaY))
    const runRaf = (ts: number) => { fakeNow = ts; const es = [...rafQueue.entries()]; rafQueue.clear(); for (const [, cb] of es) cb(ts) }
    const detach = mh.attachTouchInertiaScroll({ container, getWheelTarget: () => screen })
    try {
      const doFlick = () => {
        container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 300 }]))
        fakeNow += 20
        container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 200 }]))
        container.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 200 }]))
      }
      doFlick(); deltas.length = 0; runRaf(fakeNow + 16)
      assert.deepEqual(deltas, [80])
      const first = deltas[0]!
      fakeNow += 20; doFlick(); deltas.length = 0; runRaf(fakeNow + 16)
      assert.ok(deltas.length === 1 && deltas[0]! > first && deltas[0] === 138)
    } finally { detach(); container.remove(); performance.now = origNow; globalThis.requestAnimationFrame = origRaf; globalThis.cancelAnimationFrame = origCancel }
  })

  test('TerminalViewport coalesces multi-click mobile touch synthetic wheel batches into ONE WebSocket data frame', async () => {
    ensureHappyDom({ react: React })
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'tkt-coalesce' })
    await withMountedTerminal(
      React.createElement(TerminalViewport, { terminal: makeTerminalViewItem({ id: 'term_coalesce_sgr', title: 'TUI Coalesce', cwd: '/repo' }), active: true, wsOptionsOverride, xtermCtors: ctors }),
      createHarness({ locale: 'en', theme: 'dark' }),
      async ({ container }) => {
        await actFlush(10)
        const ws = sockets[0]!
        await openWs(ws, true)
        const xtermHost = byTestId(container, 'terminal-xterm-container')
        const screen = mustQuery<HTMLElement>(xtermHost, '.xterm-screen')
        xtermHost.classList.add('enable-mouse-events')
        screen.addEventListener('wheel', (ev) => tracker.terminals[0]!.emitUserInput(`\x1b[<${(ev as WheelEvent).deltaY < 0 ? 64 : 65};10;5M`))
        const before = readWsDataFrames(ws).length
        xtermHost.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 100 }]))
        xtermHost.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 300 }]))
        xtermHost.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 300 }]))
        assert.deepEqual(readWsDataFrames(ws).slice(before), ['\x1b[<64;10;5M'.repeat(10)])
      },
    )
  })

  test('browser bootstrap and persisted presets match the public backend projection through override, hiding, and reset', async () => {
    const { mergePresets, savePresetInDoc, deletePresetFromDoc } = await import('../src/terminal/presets.ts')
    const { resolvePublicPresets } = await import('../src/terminal/public-presets.ts')
    const summary = types.parseSummaryDoc({
      attentionCount: 2, attentionTone: 'warn', hasWorking: true,
      terminals: [{ id: 't1', title: 'Agy (proj)', processState: 'running', signalKind: 'needs_attention', unreadAttention: true, attachedClients: 1, statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }],
    })
    assert.equal(summary.attentionCount, 2)
    assert.deepEqual(summary.byId.get('t1'), { id: 't1', title: 'Agy (proj)', processState: 'running', signalKind: 'needs_attention', unreadAttention: true, attachedClients: 1 })
    const probe = types.parseProbeNodeResult('n1', {
      nodeId: 'n1', online: true,
      capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'missing', available: false, errorMessage: 'tmux missing', supportsControlMode: false, supportsExtendedKeys: false, supportsAllowPassthrough: false, supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: false, installedBinaries: {}, probedAt: 1 },
      presets: [{ id: 'shell', name: 'Shell', available: false, builtin: true }],
    })
    assert.deepEqual(probe, { nodeId: 'n1', online: true, capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'missing', available: false, errorMessage: 'tmux missing' }, presets: [{ id: 'shell', available: false }] })
    const initialDoc = { items: [] }
    const firstPaint = types.parsePresetsDoc(undefined)
    assert.deepEqual(firstPaint, resolvePublicPresets(initialDoc))
    assert.deepEqual(firstPaint, types.parsePresetsDoc(initialDoc))
    assert.deepEqual(firstPaint.map((preset) => preset.id), ['shell', 'agy', 'claude', 'codex'])
    assert.ok(firstPaint.find((preset) => preset.id === 'claude')?.models?.some((model) => model.id === 'sonnet'))
    assert.ok(firstPaint.find((preset) => preset.id === 'codex')?.models?.some((model) => model.id === 'gpt-5.3-codex'))

    const privateLaunch = { command: '/local/private-entry', args: ['--private-arg'], env: { PRIVATE_ENV: 'private-value' } }
    const override = savePresetInDoc(initialDoc, { id: 'codex', name: 'Codex (override)', models: [], ...privateLaunch })
    const doc = { ...override.nextDoc, hiddenBuiltinIds: ['agy'] }
    const presets = types.parsePresetsDoc(doc)
    assert.deepEqual(presets, resolvePublicPresets(doc))
    assert.deepEqual(presets.map((preset) => preset.id), ['shell', 'claude', 'codex'])
    assert.deepEqual(presets.at(-1), { id: 'codex', name: 'Codex (override)', builtin: true, models: [] })
    assert.deepEqual(mergePresets(doc, override.nextLaunch).at(-1), { ...presets.at(-1), ...privateLaunch })
    const contaminatedDoc = { ...doc, items: [{ ...doc.items[0]!, ...privateLaunch }] }
    assert.deepEqual(types.parsePresetsDoc(contaminatedDoc), presets)
    assert.deepEqual(resolvePublicPresets(contaminatedDoc), presets)
    assert.deepEqual(override.saved, presets.at(-1))
    assertTextMatches(JSON.stringify(doc), [], Object.values(privateLaunch).flatMap((value) => typeof value === 'string' || Array.isArray(value) ? value : Object.values(value)))

    const reset = deletePresetFromDoc(doc, 'codex', override.nextLaunch)
    assert.deepEqual(reset.nextLaunch, {})
    assert.deepEqual(types.parsePresetsDoc(reset.nextDoc), firstPaint.filter((preset) => preset.id !== 'agy'))
    const hiddenOverride = { ...doc, hiddenBuiltinIds: ['agy', 'codex'] }
    assert.deepEqual(types.parsePresetsDoc(hiddenOverride), firstPaint.slice(0, 3).filter((preset) => preset.id !== 'agy'))
    assert.deepEqual(resolvePublicPresets(hiddenOverride), types.parsePresetsDoc(hiddenOverride))
    assert.deepEqual(savePresetInDoc(hiddenOverride, { id: 'codex', name: 'Visible again' }, override.nextLaunch).nextDoc.hiddenBuiltinIds, ['agy'])
  })

  test('synthesizeTerminalList prefers live SSE summary discrete status over stale runtimeById snapshots', () => {
    const sessions = [{ id: 'term-a', nodeId: 'local', cwd: '/repo', title: 'Claude Work', presetId: 'claude', generation: 1, createdAt: 1000, desiredState: 'open' as const }]
    const stale = new Map([['term-a', {
      id: 'term-a', processState: 'running' as const, foregroundCommand: 'claude', cols: 120, rows: 40, attachedClients: 1, unreadAttention: false,
      agentSignal: { kind: 'working' as const, source: 'tmux_meta' as const, confidence: 'medium' as const, summary: 'Running tools', updatedAt: 2000 },
    }]])
    const l1 = types.synthesizeTerminalList(sessions, new Map([['term-a', { id: 'term-a', processState: 'running' as const, signalKind: 'working' as const, unreadAttention: false, attachedClients: 0 }]]), stale, undefined)
    assert.deepEqual([l1[0]!.agentSignal.kind, l1[0]!.agentSignal.summary, l1[0]!.attachedClients, l1[0]!.cols], ['working', 'Running tools', 0, 120])
    const l2 = types.synthesizeTerminalList(sessions, new Map([['term-a', { id: 'term-a', processState: 'running' as const, signalKind: 'idle_hint' as const, unreadAttention: true, attachedClients: 0 }]]), stale, undefined)
    assert.deepEqual([l2[0]!.agentSignal.kind, l2[0]!.agentSignal.summary, l2[0]!.unreadAttention, l2[0]!.foregroundCommand], ['idle_hint', undefined, true, 'claude'])
    const l3 = types.synthesizeTerminalList(sessions, new Map([['term-a', { id: 'term-a', processState: 'exited' as const, signalKind: 'unknown' as const, unreadAttention: true, attachedClients: 0 }]]), stale, undefined)
    assert.deepEqual([l3[0]!.processState, l3[0]!.unreadAttention], ['exited', true])
  })

  test('pane focus hands one terminal between workbench and screen while all sockets receive output', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture()
    const shared = makeTerminalViewItem({ id: 'term-shared' })
    const another = makeTerminalViewItem({ id: 'term-other' })
    const stage = (pane: string, terminal: typeof shared, opts: Partial<React.ComponentProps<typeof TerminalViewport>> = {}) => (
      <div data-pane-id={pane} data-helmx-panel-focused={pane === 'workbench' ? 'true' : undefined}>
        <TerminalViewport terminal={terminal} active wsOptionsOverride={wsOptionsOverride} xtermCtors={ctors} {...opts} />
      </div>
    )
    const original = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (this: Element) {
      return this.getAttribute('data-testid') === 'terminal-xterm-container' ? makeRect(800, 480) : original.call(this)
    }
    try {
      await withMountedTerminal(<>{stage('workbench', shared, { compact: true })}{stage('screen', shared, { autoFocusOnActivate: true })}{stage('floating', another, { autoFocusOnActivate: true })}</>, createHarness(), async ({ container }) => {
        assert.equal(sockets.length, 3)
        for (const socket of sockets) await openWs(socket, true)
        const [workbench, screen, floating] = tracker.terminals
        await act(async () => {
          for (const [i, socket] of sockets.entries()) socket.emitBinary(new TextEncoder().encode(`output ${i}`))
        })
        assert.ok(tracker.terminals.every((term) => term.written.length > 0))
        assert.deepEqual(tracker.terminals.map((term) => term.focusCount), [0, 0, 0])
        await act(async () => { for (const term of tracker.terminals) term.emitUserInput('first') })
        assert.deepEqual(sockets.map(readWsDataFrames), [['first'], [], []])
        assert.deepEqual(sockets.map((socket) => countWsType(socket, 'resize')), [1, 0, 0])

        await act(async () => {
          mustQuery(container, '[data-pane-id="workbench"]').removeAttribute('data-helmx-panel-focused')
          mustQuery(container, '[data-pane-id="screen"]').setAttribute('data-helmx-panel-focused', 'true')
          workbench!.emitUserInput('rejected during handoff')
        })
        await actFlush()
        await act(async () => {
          screen!.emitUserInput('second')
          floating!.emitUserInput('rejected in background')
        })
        assert.deepEqual(sockets.map(readWsDataFrames), [['first'], ['second'], []])
        assert.deepEqual(sockets.map((socket) => countWsType(socket, 'resize')), [1, 1, 0])
        assertTaLocked(workbench!.textarea!, true)
        assertTaLocked(screen!.textarea!, false)
        assertTaLocked(floating!.textarea!, true)
        assert.deepEqual(readWsFrames(sockets[0]!).filter((frame) => frame['type'] === 'focus').map((frame) => frame['focused']), [true, false])
      })
    } finally { Element.prototype.getBoundingClientRect = original }
  })

  test('TerminalViewport inside KeepAliveBoundary preserves live xterm/WS runtime across active true->false->true with zero reconnect, zero reset, zero SIGWINCH, zero redundant atlas clear, exact focus sync, and bottom-pinning on wake', async () => {
    let ticketRequests = 0
    const { ctors, tracker } = createFakeXtermCtors()
    const termA = makeTerminalViewItem({ id: 'term_keepalive_a', title: 'KeepAlive A', cwd: '/repo' })
    const origGetBcr = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      return this.getAttribute('data-testid') === 'terminal-xterm-container' ? makeRect(800, 480) : origGetBcr.call(this)
    }
    const { sockets, wsOptionsOverride } = makeWsOptions({ requestTicket: async () => `tkt-keepalive-${++ticketRequests}` })
    const renderTree = (active: boolean, term = termA) =>
      React.createElement(KeepAliveBoundary, { active }, React.createElement(TerminalViewport, { terminal: term, active, wsOptionsOverride, xtermCtors: ctors }))
    const mounted = await mountInHost(renderTree(true), createHarness({ locale: 'zh-CN', theme: 'dark' }))
    try {
      await actFlush(15)
      assert.deepEqual([ticketRequests, sockets.length, tracker.terminals.length], [1, 1, 1])
      const ws = sockets[0]!, fakeTerm = tracker.terminals[0]!
      await openWs(ws, true)
      assert.equal(mustQuery(mounted.container, '.term-canvas-host').getAttribute('data-activity-scroll'), 'manual')
      assert.deepEqual(readWsFrames(ws).filter((m) => m['type'] === 'focus'), [{ type: 'focus', focused: true }])
      const [resizesBefore, fitsBefore, atlasBefore, resetsBefore, scrollBefore, refreshBefore] = [
        countWsType(ws, 'resize'), tracker.fits, tracker.atlasClears, fakeTerm.resetCount, fakeTerm.scrollBottomCount, fakeTerm.refreshCount,
      ]
      const hostNodeBefore = byTestId(mounted.container, 'terminal-xterm-container')
      await mounted.rerender(renderTree(false)); await actFlush(20)
      assert.ok(ws.closedWith === null && !fakeTerm.disposed && ticketRequests === 1 && sockets.length === 1 && tracker.terminals.length === 1)
      assert.deepEqual(readWsFrames(ws).filter((m) => m['type'] === 'focus'), [{ type: 'focus', focused: true }, { type: 'focus', focused: false }])
      await act(async () => {
        ws.emitBinary(new TextEncoder().encode('background output line 1\r\n'))
        fakeTerm.buffer.active.baseY = 40; fakeTerm.buffer.active.viewportY = 40; fakeTerm.emitWriteParsed()
      })
      assert.ok(fakeTerm.written.length > 0)
      await mounted.rerender(renderTree(true)); await actFlush(40)
      assert.deepEqual([ticketRequests, sockets.length, tracker.terminals.length, ws.closedWith, fakeTerm.disposed, fakeTerm.resetCount, tracker.fits, countWsType(ws, 'resize'), tracker.atlasClears],
        [1, 1, 1, null, false, resetsBefore, fitsBefore, resizesBefore, atlasBefore])
      assert.ok(fakeTerm.scrollBottomCount > scrollBefore && fakeTerm.refreshCount > refreshBefore)
      assert.deepEqual(readWsFrames(ws).filter((m) => m['type'] === 'focus'), [{ type: 'focus', focused: true }, { type: 'focus', focused: false }, { type: 'focus', focused: true }])
      assert.ok(byTestId(mounted.container, 'terminal-xterm-container') === hostNodeBefore)
      await act(async () => { fakeTerm.buffer.active.baseY = 50; fakeTerm.buffer.active.viewportY = 10; fakeTerm.emitScroll() })
      const scrollMid = fakeTerm.scrollBottomCount
      await mounted.rerender(renderTree(false)); await mounted.rerender(renderTree(true)); await actFlush(20)
      assert.equal(fakeTerm.scrollBottomCount, scrollMid)
      const atlasTheme = tracker.atlasClears
      const lightHarness = createHarness({ locale: 'zh-CN', theme: 'light' })
      await mounted.rerender(renderTree(true), lightHarness)
      assert.ok(tracker.atlasClears > atlasTheme && byTestId(mounted.container, 'terminal-viewport').getAttribute('data-canvas-theme') === 'light')
      assert.equal(fakeTerm.options['minimumContrastRatio'], xm.LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
      const termB = makeTerminalViewItem({ id: 'term_keepalive_b', title: 'KeepAlive B', cwd: '/repo' })
      await mounted.rerender(renderTree(true, termB), lightHarness); await actFlush(15)
      assert.ok(ws.closedWith !== null && fakeTerm.disposed && ticketRequests === 2 && sockets.length === 2 && tracker.terminals.length === 2)
      const wsB = sockets[1]!, termInstB = tracker.terminals[1]!
      assert.equal(termInstB.disposed, false)
      await mounted.rerender(renderTree(false, termB), lightHarness)
      assert.ok(wsB.closedWith === null && !termInstB.disposed)
      await mounted.unmount()
      assert.ok(wsB.closedWith?.code === 1000 && termInstB.disposed && xm.getActiveWebglLeaseOwner() === null)
    } finally { Element.prototype.getBoundingClientRect = origGetBcr; await mounted.unmount().catch(() => {}) }
  })

  test('TerminalViewport rendered outside any KeepAliveBoundary disposes WS and XtermManager immediately on unmount', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'tkt-no-boundary' })
    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal: makeTerminalViewItem({ id: 'term_no_boundary', title: 'No Boundary', cwd: '/repo', agentSignal: { kind: 'idle_hint', confidence: 'medium', source: 'tmux_meta', updatedAt: 1000 } }),
        active: true, wsOptionsOverride, xtermCtors: ctors,
      }),
      createHarness({ locale: 'zh-CN', theme: 'dark' }),
    )
    try {
      await actFlush(15)
      const ws = sockets[0]!, fakeTerm = tracker.terminals[0]!
      assert.ok(sockets.length === 1 && tracker.terminals.length === 1 && ws.closedWith === null && !fakeTerm.disposed)
      await mounted.unmount()
      assert.ok(ws.closedWith?.code === 1000 && fakeTerm.disposed)
    } finally { await mounted.unmount().catch(() => {}) }
  })

  test('simultaneous non-compact TerminalViewport instances for the same terminalId isolate WebGL leases across handoff, hide, and unmount', async () => {
    xm.resetWebglLeaseRegistryForTest()
    let ticketSeq = 0
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ requestTicket: async () => `tkt-dual-${++ticketSeq}` })
    const sharedTerminal = makeTerminalViewItem({ id: 'term_dual_view', title: 'Dual Primary + Split', cwd: '/repo', attachedClients: 2 })
    const renderDual = (s: { activeA: boolean; showB: boolean; activeB: boolean }) =>
      React.createElement(
        React.Fragment, null,
        React.createElement(KeepAliveBoundary, { active: s.activeA }, React.createElement(TerminalViewport, { terminal: sharedTerminal, active: s.activeA, compact: false, wsOptionsOverride, xtermCtors: ctors })),
        s.showB ? React.createElement(KeepAliveBoundary, { active: s.activeB }, React.createElement(TerminalViewport, { terminal: sharedTerminal, active: s.activeB, compact: false, wsOptionsOverride, xtermCtors: ctors })) : null,
      )
    const mounted = await mountInHost(renderDual({ activeA: true, showB: false, activeB: false }), createHarness({ locale: 'zh-CN', theme: 'dark' }))
    try {
      await actFlush(15)
      const ownerA = xm.getActiveWebglLeaseOwner()
      assert.ok(sockets.length === 1 && tracker.terminals.length === 1 && ownerA !== null && ownerA.startsWith('term_dual_view:main:'))
      assert.deepEqual([tracker.webglCreations, tracker.webglDisposals], [1, 0])
      await mounted.rerender(renderDual({ activeA: true, showB: true, activeB: true })); await actFlush(15)
      const [wsA, wsB] = sockets as [FakeWebSocket, FakeWebSocket]
      const [termA, termB] = tracker.terminals as [FakeTerminal, FakeTerminal]
      const ownerB = xm.getActiveWebglLeaseOwner()
      assert.ok(ownerB !== null && ownerB.startsWith('term_dual_view:main:') && ownerB !== ownerA)
      assert.deepEqual([tracker.webglCreations, tracker.webglDisposals], [2, 0])
      await mounted.rerender(renderDual({ activeA: false, showB: true, activeB: true }))
      assert.ok(xm.getActiveWebglLeaseOwner() === ownerB && tracker.webglDisposals === 0 && wsA.closedWith === null && !termA.disposed && wsB.closedWith === null && !termB.disposed)
      await mounted.rerender(renderDual({ activeA: true, showB: true, activeB: true }))
      assert.ok(xm.getActiveWebglLeaseOwner() === ownerA && tracker.webglCreations === 2 && tracker.webglDisposals === 0)
      await mounted.rerender(renderDual({ activeA: true, showB: false, activeB: false }))
      assert.ok(wsB.closedWith !== null && termB.disposed && wsA.closedWith === null && !termA.disposed && xm.getActiveWebglLeaseOwner() === ownerA && tracker.webglCreations - tracker.webglDisposals === 1)
      await mounted.unmount()
      assert.ok(wsA.closedWith !== null && termA.disposed && xm.getActiveWebglLeaseOwner() === null && tracker.webglDisposals === tracker.webglCreations)
    } finally { await mounted.unmount().catch(() => {}); xm.resetWebglLeaseRegistryForTest() }
  })

  test('TerminalSidebar marks terminal switch and create triggers with data-sidebar-nav-close="true" (leaving group collapse open) and closes mobile sidebar after confirming terminal close', async () => {
    const { ctors } = createFakeXtermCtors()
    let mobileCloseCalls = 0
    const harness = createHarness({
      locale: 'en',
      docs: makeScreenDocs([
        { id: 'term-sb-1', cwd: '/workspace/a', title: 'Alpha', createdAt: 1000 },
        { id: 'term-sb-2', cwd: '/workspace/b', title: 'Beta', createdAt: 2000 },
      ]),
    })
    await withDetachedSlots(['sidebar-plugin-slot'], async ([sidebarSlot]) => {
      await withMountedTerminal(
        makeWorkspaceEl({ id: 'term-sb-1' }, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-sb' }).wsOptionsOverride, xtermCtors: ctors }),
        harness,
        async (mounted) => {
          for (const id of ['terminal-sidebar-all-btn', 'terminal-sidebar-new-btn']) {
            assert.equal(byTestId(sidebarSlot!, id).getAttribute('data-sidebar-nav-close'), 'true')
          }
          const rowButtons = [...sidebarSlot!.querySelectorAll<HTMLButtonElement>('.helmx-working-set-row-open')]
          assert.ok(rowButtons.length === 2 && rowButtons.every((b) => b.getAttribute('data-sidebar-nav-close') === 'true'))
          const sessionRows = [...sidebarSlot!.querySelectorAll<HTMLElement>('.helmx-working-set-row[role="listitem"]')]
          assert.equal(sessionRows.length, 2)
          for (const row of sessionRows) {
            assert.equal(row.getAttribute('data-sidebar-nav-close'), 'true')
            assert.equal(mustQuery(row, '.helmx-working-set-row-actions').getAttribute('data-sidebar-nav-close'), 'false')
          }
          const betaTrailing = mustQuery<HTMLElement>(sessionRows[1]!, '.helmx-working-set-row-head-meta')
          assert.equal(betaTrailing.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'), 'true')
          const openBefore = harness.openScreenCalls.length
          await actClick(betaTrailing)
          assert.ok(harness.openScreenCalls.length === openBefore + 1 && harness.openScreenCalls.at(-1)!.includes('id=term-sb-1'))
          const betaActions = mustQuery<HTMLElement>(sessionRows[1]!, '.helmx-working-set-row-actions')
          assert.equal(betaActions.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'), 'false')
          const openAfter = harness.openScreenCalls.length
          await actClick(betaActions)
          assert.equal(harness.openScreenCalls.length, openAfter)
          assert.equal(mustQuery(sidebarSlot!, '.helmx-working-set-section-toggle').getAttribute('data-sidebar-nav-close'), null)
          await openMenuByKey(sidebarSlot!, 'terminal-sidebar-group-by-btn')
          await clickTestId(document.body, 'terminal-sidebar-group-by-node', 20)
          assert.equal(mustQuery(sidebarSlot!, '.term-sidebar-section-new-btn').getAttribute('data-sidebar-nav-close'), 'true')
          const rowMenuTrigger = mustQuery<HTMLButtonElement>(sidebarSlot!, '[data-testid^="terminal-sidebar-actions-"]')
          assert.ok(rowMenuTrigger.getAttribute('data-sidebar-nav-close') === null && rowMenuTrigger.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close') === 'false')
          await actKey(rowMenuTrigger, 'Enter'); await actFlush(20)
          await actClick(mustQuery<HTMLElement>(document.body, '[data-testid^="terminal-sidebar-close-"]'))
          assert.equal(mobileCloseCalls, 0)
          const confirmBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').trim() === 'Close Terminal' && b.className.includes('btn-danger'))
          assert.ok(confirmBtn !== undefined)
          await actClick(confirmBtn)
          assert.ok(harness.actionCalls.some((c) => c.actionId === 'close') && mobileCloseCalls === 1)
          await mounted.rerender(
            makeWorkspaceEl({}, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-sb-empty' }).wsOptionsOverride, xtermCtors: ctors }),
            createHarness({ locale: 'en', docs: makeScreenDocs([]) }),
          )
          assert.equal(byTestId(sidebarSlot!, 'terminal-sidebar-new-btn').getAttribute('data-sidebar-nav-close'), 'true')
        },
        { hosted: true, multiDocHosted: true, sidebarSlot: sidebarSlot!, closeMobileSidebar: () => { mobileCloseCalls += 1 } },
      )
    })
  })

  test('Mobile SendBox auto-focuses only on explicit keybar toggle, never when switching terminals or waking a kept-alive tab', async () => {
    const { ctors } = createFakeXtermCtors()
    const harness = createHarness({
      locale: 'en',
      docs: makeScreenDocs([
        { id: 'term-sw-1', cwd: '/workspace/one', title: 'One', createdAt: 1000 },
        { id: 'term-sw-2', cwd: '/workspace/two', title: 'Two', createdAt: 2000 },
      ]),
    })
    ensureHappyDom({ react: React })
    const media = stubMatchMedia((q) => q.includes('max-width: 860px') || q.includes('pointer: coarse'), { innerWidth: 390 })
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-sw' })
    const renderScreen = (id: string) => makeWorkspaceEl({ id }, { wsOptionsOverride, xtermCtors: ctors })
    try {
      await withMountedTerminal(renderScreen('term-sw-1'), harness, async (mounted) => {
        await actFlush(15)
        await openWs(sockets.at(-1)!)
        assert.equal(byTestId(mounted.container, 'terminal-xterm-container').getAttribute('data-swipe-allow'), 'true')
        assert.ok(document.activeElement !== byTestId<HTMLTextAreaElement>(mounted.container, 'terminal-sendbox-input'))
        await clickTestId(mounted.container, 'terminal-keybar-shortcuts-toggle')
        assert.equal(hasTestId(mounted.container, 'terminal-sendbox-input'), false)
        await clickTestId(mounted.container, 'terminal-shortcut-deck-item-kb-shift-tab')
        assert.ok(document.activeElement !== byTestId<HTMLTextAreaElement>(mounted.container, 'terminal-sendbox-input'))
        const toggle1 = byTestId<HTMLButtonElement>(mounted.container, 'terminal-keybar-sendbox-toggle')
        await actClick(toggle1); assert.equal(hasTestId(mounted.container, 'terminal-sendbox-input'), false)
        await actClick(toggle1); assert.ok(document.activeElement === byTestId(mounted.container, 'terminal-sendbox-input'))
        await actClick(toggle1); assert.equal(hasTestId(mounted.container, 'terminal-sendbox-input'), false)
        await mounted.rerender(renderScreen('term-sw-2')); await actFlush(15); await openWs(sockets.at(-1)!)
        assert.ok(document.activeElement !== byTestId(mounted.container, 'terminal-sendbox-input'))
      })
      const keptTerminal = makeTerminalViewItem({ id: 'term-ka-1', cwd: '/workspace/ka', title: 'Kept', agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: 1000 } })
      const renderKept = (active: boolean) =>
        React.createElement(KeepAliveBoundary, { active }, React.createElement(TerminalViewport, { terminal: keptTerminal, active, compact: false, wsOptionsOverride, xtermCtors: ctors }))
      await withMountedTerminal(renderKept(true), createHarness({ locale: 'en' }), async (kaMounted) => {
        await actFlush(15); await openWs(sockets.at(-1)!)
        assert.ok(document.activeElement !== byTestId(kaMounted.container, 'terminal-sendbox-input'))
        await kaMounted.rerender(renderKept(false)); await kaMounted.rerender(renderKept(true))
        assert.ok(document.activeElement !== byTestId(kaMounted.container, 'terminal-sendbox-input'))
      })
    } finally { media.restore(); xm.resetWebglLeaseRegistryForTest() }
  })

  test('SendBox @ mentions render through the shared Radix Popover surface and keep textarea focus, keyboard and Escape ownership', async () => {
    let closeCalls = 0, resolveMention: () => void = () => {}
    let mentionReply: () => Promise<unknown> = async () => ({ items: [] })
    const sent: string[] = []
    const harness = createHarness({
      locale: 'en',
      onAction: async (actionId) => {
        if (actionId !== 'list_workspace_files') return { ok: true }
        await new Promise<void>((r) => { resolveMention = r })
        return mentionReply()
      },
    })
    const settle = async (ms = 20, start?: () => void) => { await act(async () => { start?.(); await new Promise((r) => setTimeout(r, ms)) }) }
    const mentionsLayer = () => document.body.querySelector<HTMLElement>('[data-testid="terminal-sendbox-mentions"]')
    await withMountedTerminal(
      React.createElement(SendBox, { terminalId: 'term-mention-1', mode: 'desktop', mentionDebounceMs: 5, getXterm: () => null, onSendSequence: (s) => sent.push(s), onClose: () => { closeCalls += 1 } }),
      harness,
      async (mounted) => {
        const getTa = () => byTestId<HTMLTextAreaElement>(mounted.container, 'terminal-sendbox-input')
        const typeIn = async (v: string) => { const ta = getTa(); await act(async () => { ta.focus(); setNativeControlValue(ta, v); ta.setSelectionRange(v.length, v.length) }) }
        const press = (k: string) => actKey(getTa(), k)
        await typeIn('@'); await settle()
        const layer = mentionsLayer()!
        assert.ok(layer !== null && layer.classList.contains('helmx-popover-content') && layer.classList.contains('helmx-completion-popover') && layer.classList.contains('term-sendbox-mentions'))
        assert.ok(layer.parentElement?.hasAttribute('data-radix-popper-content-wrapper') === true && !mounted.container.contains(layer))
        assert.ok(layer.querySelector('.popover-header .helmx-completion-header-title')?.textContent?.includes('Workspace Files'))
        assert.equal(layer.querySelector('.popover-header .helmx-completion-query')?.textContent, '@')
        assert.match(mustQuery(layer, '.loading-state[role="status"]').textContent ?? '', /Searching files/)
        assert.equal(harness.actionCalls.filter((c) => c.actionId === 'list_workspace_files').length, 1)
        const ta = getTa()
        assert.ok(document.activeElement === ta)
        mentionReply = async () => ({ items: [{ path: 'src/a.ts', dir: 'src' }, { path: 'docs/readme.md', dir: 'docs', icon: 'file-text' }] })
        await settle(20, resolveMention)
        const options = [...layer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        assert.ok(options.length === 2 && options.every((el) => el.classList.contains('popover-item') && el.dataset.active === undefined))
        assert.ok(options[0]?.querySelector('.popover-item-icon') !== null && options[1]?.querySelector('.popover-item-meta')?.textContent === 'docs' && layer.querySelector('.loading-state') === null)
        assert.ok(document.activeElement === ta)
        await press('ArrowDown'); assert.equal(options[0]?.dataset.active, 'true')
        await press('ArrowDown'); assert.ok(options[1]?.dataset.active === 'true' && options[0]?.dataset.active === undefined)
        await press('Enter')
        assert.ok(mentionsLayer() === null && ta.value === '@docs/readme.md ' && ta.selectionStart === '@docs/readme.md '.length && document.activeElement === ta)
        await typeIn('@src'); await settle(); assert.ok(mentionsLayer() !== null)
        await press('Escape'); assert.ok(mentionsLayer() === null && closeCalls === 0)
        mentionReply = async () => ({ items: [{ path: 'src/stale.ts', dir: 'src' }] })
        await settle(20, resolveMention); assert.ok(mentionsLayer() === null)
        await press('Escape'); assert.equal(closeCalls, 1)
        await typeIn('@zzz'); await settle(); mentionReply = async () => ({ items: [] }); await settle(20, resolveMention)
        assert.match(mustQuery(mentionsLayer()!, '.empty-state').textContent ?? '', /No matching files/)
        await typeIn('@err'); await settle(); mentionReply = async () => { throw new Error('node offline') }; await settle(20, resolveMention)
        assert.match(mustQuery(mentionsLayer()!, '[role="alert"]').textContent ?? '', /Workspace file list unavailable/)
        assert.equal(sent.length, 0)
      },
    )
  })

  test('SendBox / shortcuts render through the shared Radix Popover surface, group by preset, delegate execution, protect native CLI commands, and honor Escape/disabled/modifiers', async () => {
    let closeCalls = 0
    const sent: string[] = [], executedBindings: string[] = []
    const prefs = {
      keybindings: [
        makeKeybindingItem({ id: 'kb-shift-tab', label: 'Shift+Tab', icon: 'zap', steps: [{ kind: 'key', value: 'BTab' }] }),
        makeKeybindingItem({ id: 'kb-compact', label: '/compact', icon: 'sparkles', processes: ['claude'], steps: [{ kind: 'text', value: '/compact' }, { kind: 'delay', value: '40', delayMs: 40 }, { kind: 'key', value: 'Enter' }] }),
        makeKeybindingItem({ id: 'kb-review-tpl', label: 'review-tpl', icon: 'code', target: 'sendbox', processes: ['claude'], steps: [{ kind: 'text', value: '/review' }] }),
        makeKeybindingItem({ id: 'kb-codex-only', label: 'codex-help', icon: 'terminal', processes: ['codex'], steps: [{ kind: 'text', value: '/help' }] }),
        makeKeybindingItem({ id: 'kb-mobile-only', label: 'Enter', icon: 'corner-down-left', showInDesktop: false, steps: [{ kind: 'key', value: 'Enter' }] }),
      ],
      mobileToolbarIds: [], updatedAt: 1,
    }
    const harness = createHarness({ locale: 'en' })
    const slashLayer = () => document.body.querySelector<HTMLElement>('[data-testid="terminal-sendbox-slash"]')
    await withMountedTerminal(
      React.createElement(SendBox, {
        terminalId: 'term-slash-1', activePresetId: 'claude', preferencesOverride: prefs, mode: 'desktop',
        getXterm: () => ({ modes: { bracketedPasteMode: true } }),
        onSendSequence: (s) => sent.push(s), onRunKeybinding: (b) => executedBindings.push(b.id), onClose: () => { closeCalls += 1 },
      }),
      harness,
      async (mounted) => {
        const ta = byTestId<HTMLTextAreaElement>(mounted.container, 'terminal-sendbox-input')
        const typeIn = async (v: string) => { await act(async () => { ta.focus(); setNativeControlValue(ta, v); ta.setSelectionRange(v.length, v.length) }) }
        const press = (k: string) => actKey(ta, k)
        await typeIn('echo prev-history'); await press('Enter'); await actFlush(60); sent.length = 0
        await typeIn('/')
        const layer = slashLayer()!
        assert.ok(layer !== null && layer.classList.contains('helmx-popover-content') && !mounted.container.contains(layer) && document.activeElement === ta && layer.querySelector('.popover-header-trailing kbd') !== null)
        const options = [...layer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        assert.ok(options.length === 3 && options[0]?.dataset.active === 'true' && options[0]?.textContent?.includes('/compact'))
        await press('ArrowDown'); assert.ok(options[1]?.dataset.active === 'true' && ta.value === '/')
        await press('ArrowUp'); assert.equal(options[0]?.dataset.active, 'true')
        await press('Enter')
        assert.ok(slashLayer() === null && ta.value === '' && document.activeElement === ta)
        assert.deepEqual(executedBindings, ['kb-compact'])
        await press('ArrowUp'); assert.equal(ta.value, 'echo prev-history'); await typeIn('')
        await typeIn('/rev'); assert.ok(slashLayer() !== null); await press('Tab')
        assert.ok(ta.value === '/review' && slashLayer() === null && document.activeElement === ta)
        await typeIn('/clear'); assert.ok(slashLayer() === null); await press('Enter'); await actFlush(60)
        assert.ok(sent.some((c) => c.includes('/clear')) && executedBindings.length === 1); sent.length = 0
        for (const text of ['/usr/local', 'cd /tmp', 'echo /compact']) { await typeIn(text); assert.ok(slashLayer() === null) }
        await typeIn('/com'); assert.ok(slashLayer() !== null)
        await press('Escape'); assert.ok(slashLayer() === null && closeCalls === 0 && ta.value === '/com')
        await press('Escape'); assert.equal(closeCalls, 1)
      },
    )
    await withMountedTerminal(
      React.createElement(SendBox, { terminalId: 'term-slash-mobile', preferencesOverride: prefs, mode: 'mobile', activeModifiers: { ctrl: 'once', alt: 'off', shift: 'off' }, onSendSequence: () => {} }),
      harness,
      async ({ container }) => { await actType(byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input'), '/'); assert.ok(slashLayer() === null) },
    )
  })

  test('createTerminalKeyEventHandler preserves PTY Ctrl+F/K/- across macOS and Linux/Windows while firing workspace chords', () => {
    let searchCalls = 0, sendBoxCalls = 0, shortcutsCalls = 0, clearCalls = 0
    const zoomDirs: string[] = []
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never
    const makeHandler = (isMac: boolean) => clip.createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm, isMac, onOpenSearch: () => { searchCalls += 1 }, onZoom: (d) => { zoomDirs.push(d) },
      onToggleSendBox: () => { sendBoxCalls += 1 }, onOpenShortcuts: () => { shortcutsCalls += 1 }, onClearTerminal: () => { clearCalls += 1 },
    })
    const mac = makeHandler(true)
    for (const [init, expected] of [
      [{ key: 'f', ctrlKey: true }, true], [{ key: 'k', ctrlKey: true }, true], [{ key: '-', ctrlKey: true }, true],
      [{ key: 'f', metaKey: true }, false], [{ key: 'k', metaKey: true }, false], [{ key: '-', metaKey: true }, false],
      [{ key: 'e', metaKey: true, shiftKey: true }, false], [{ key: 'm', metaKey: true, shiftKey: true }, false], [{ key: 'l', metaKey: true, shiftKey: true }, false],
    ] as Array<[KeyboardEventInit, boolean]>) assert.equal(mac(new KeyboardEvent('keydown', init)), expected)
    assert.deepEqual([searchCalls, zoomDirs, sendBoxCalls, shortcutsCalls, clearCalls], [1, ['out'], 1, 1, 1])
    const linux = makeHandler(false)
    for (const [init, expected] of [
      [{ key: 'f', ctrlKey: true }, true], [{ key: 'k', ctrlKey: true }, true], [{ key: '-', ctrlKey: true }, true],
      [{ key: 'f', ctrlKey: true, shiftKey: true }, false], [{ key: '_', ctrlKey: true, shiftKey: true }, false], [{ key: 'e', ctrlKey: true, shiftKey: true }, false],
    ] as Array<[KeyboardEventInit, boolean]>) assert.equal(linux(new KeyboardEvent('keydown', init)), expected)
    assert.deepEqual([searchCalls, zoomDirs, sendBoxCalls], [2, ['out', 'out'], 2])
  })

  test('TerminalOverviewStage filters by status, restarts exited cards, and triggers prune_exited; sidebar exposes Overview entry and collapsed attention light', async () => {
    const actionCalls: Array<{ id: string; input: unknown }> = []
    const sessions = [
      makeTerminalSession({ id: 't_run', cwd: '/repo/a', title: 'Running Shell', createdAt: 1_700_000_001_000 }),
      makeTerminalSession({ id: 't_attn', nodeId: 'gpu-01', cwd: '/repo/b', title: 'Agy Review', presetId: 'agy', createdAt: 1_700_000_002_000 }),
      makeTerminalSession({ id: 't_exit0', cwd: '/repo/c', title: 'Clean Exited', createdAt: 1_700_000_003_000 }),
    ]
    const harness = createHarness({
      locale: 'en',
      nodes: [{ id: 'local', kind: 'local', hostname: 'local', online: true }, { id: 'gpu-01', kind: 'byom', hostname: 'gpu-01', online: true }],
      docs: makeScreenDocs(sessions, {
        attentionCount: 1, attentionTone: 'warn', hasWorking: true,
        items: [
          { id: 't_run', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
          { id: 't_attn', processState: 'running', signalKind: 'needs_attention', unreadAttention: true, attachedClients: 0 },
          { id: 't_exit0', processState: 'exited', signalKind: 'idle_hint', unreadAttention: false, attachedClients: 0 },
        ],
      }),
      onAction: async (actionId, input) => {
        actionCalls.push({ id: actionId, input })
        if (actionId === 'list') return { items: sessions.map((s) => makeTerminalViewItem({ ...s, processState: s.id === 't_exit0' ? 'exited' : 'running', exitCode: s.id === 't_exit0' ? 0 : null, agentSignal: { kind: s.id === 't_attn' ? 'needs_attention' : s.id === 't_run' ? 'working' : 'idle_hint', source: 'tmux_meta', confidence: 'high', updatedAt: s.createdAt }, unreadAttention: s.id === 't_attn', attachedClients: 0 })) }
        if (actionId === 'prune_exited') return { closedIds: ['t_exit0'], tombstonedIds: [], skippedCount: 2 }
        return { ok: true }
      },
    })
    await withMountedTerminal(makeWorkspaceEl(), harness, async ({ container }) => {
      await actFlush()
      const sidebarToggle = mustQuery<HTMLButtonElement>(container, 'button[aria-label="Terminals"]')
      await actClick(sidebarToggle)
      byTestId(document.body, 'terminal-sidebar-all-btn'); byTestId(document.body, 'terminal-sidebar-new-btn')
      assert.ok(document.body.querySelector('.helmx-working-set-row-open .helmx-status-light') === null)
      assert.equal(document.body.querySelectorAll('.helmx-working-set-row-head-meta .helmx-working-set-row-status-slot .helmx-status-light').length, 2)
      await actClick(mustButtonByText(document.body, 'Needs attention', { includes: true, selector: '.helmx-working-set-section-toggle' }))
      byTestId(document.body, 'terminal-group-collapsed-attention-status:attention')
      await openMenuByKey(document.body, 'terminal-sidebar-group-by-btn')
      await clickTestId(document.body, 'terminal-sidebar-group-by-node', 20)
      await actClick(mustButtonByText(document.body, 'gpu-01', { includes: true, selector: '.helmx-working-set-section-toggle' }))
      byTestId(document.body, 'terminal-node-collapsed-attention-gpu-01')
      await actClick(sidebarToggle)
      assert.equal(container.querySelectorAll('[data-testid="terminal-overview-card"] .helmx-triage-card-status-slot .helmx-status-light').length, 2)
      assert.equal(container.querySelectorAll('.term-overview-section').length, 3)
      await clickTestId(container, 'terminal-overview-filter-exited')
      assert.equal(container.querySelectorAll('.term-overview-section').length, 0)
      const exitedCards = container.querySelectorAll('[data-testid="terminal-overview-card"]')
      assert.ok(exitedCards.length === 1 && exitedCards[0]?.getAttribute('data-terminal-id') === 't_exit0')
      await openMenuByKey(container, 'terminal-overview-actions-t_exit0')
      await clickTestId(document.body, 'terminal-overview-restart-t_exit0')
      assert.ok(actionCalls.some((c) => c.id === 'restart'))
      await clickTestId(container, 'terminal-overview-prune-exited')
      const confirmPruneBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Clean Exited' && b.className.includes('danger'))
      assert.ok(confirmPruneBtn !== undefined)
      await actClick(confirmPruneBtn)
      assert.ok(actionCalls.some((c) => c.id === 'prune_exited'))
    }, { hosted: true, multiDocHosted: true })
  })

  test('XtermManager preserves bottom-pinning and mid-history position across Activity wake, ResizeObserver 0x0 unhide, and terminal.onScroll without synthetic scrollLines nudges', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const scrollbackEvents: Array<{ scrolledUp: boolean; newLines: number }> = [], scrollPosEvents: boolean[] = []
    const ro = stubResizeObserver()
    let size = { width: 390, height: 640 }
    const container = document.createElement('div')
    document.body.appendChild(container)
    Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => size.width })
    Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => size.height })
    container.getBoundingClientRect = () => makeRect(size.width, size.height)
    const manager = new xm.XtermManager({
      leaseId: 'term-wake-scroll-sync', fontSize: 13, active: true, isMobile: () => true, ctors,
      onScrollPositionChange: (a) => scrollPosEvents.push(a), onScrollbackStateChange: (s) => scrollbackEvents.push(s),
    })
    try {
      manager.mount(container)
      const term = tracker.terminals[0]!
      term.buffer.active.baseY = 80; term.buffer.active.viewportY = 80
      term.scrollLinesCalls.length = 0; scrollbackEvents.length = 0; scrollPosEvents.length = 0
      manager.setActive(false); manager.setActive(true)
      assert.deepEqual([term.scrollLinesCalls, term.buffer.active.viewportY, scrollbackEvents, scrollPosEvents], [[], 80, [], []])
      term.scrollToLine(30)
      assert.deepEqual(scrollbackEvents.splice(0), [{ scrolledUp: true, newLines: 0 }])
      const scrollBefore = term.scrollBottomCount
      manager.setActive(false); manager.setActive(true)
      assert.deepEqual([term.scrollBottomCount, term.buffer.active.viewportY, scrollbackEvents], [scrollBefore, 30, []])
      term.scrollToLine(80)
      assert.deepEqual(scrollbackEvents, [{ scrolledUp: false, newLines: 0 }])
      manager.setFitFrozen(true)
      const fitsBefore = tracker.fits
      size = { width: 0, height: 0 }; ro.trigger(0, 0)
      size = { width: 390, height: 640 }; ro.trigger(390, 640)
      assert.equal(tracker.fits, fitsBefore)
    } finally { manager.dispose(); container.remove(); ro.restore() }
  })

  test('PC terminal screen auto-focuses xterm on activate while mobile stays unfocused, workbench avoids passive focus theft, and ... menu stepper adjusts font size without closing', async () => {
    ensureHappyDom({ react: React })
    let mobileViewport = false
    const media = stubMatchMedia((q) => mobileViewport && (q.includes('max-width: 860px') || q.includes('pointer: coarse')))
    const wsOverride = { WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket }
    const baseHarness = () => createHarness({
      locale: 'zh-CN', theme: 'dark',
      docs: makeScreenDocs([
        { id: 'term_focus_a', cwd: '/repo/a', title: 'Shell A', conversationId: 7, createdAt: 1000 },
        { id: 'term_focus_b', cwd: '/repo/a', title: 'Shell B', conversationId: 7, createdAt: 2000 },
      ], {
        attentionCount: 0, attentionTone: 'neutral', hasWorking: false,
        items: ['term_focus_a', 'term_focus_b'].map((id) => ({ id, processState: 'running', signalKind: 'unknown', unreadAttention: false, attachedClients: 1 })),
      }),
    })
    try {
      const pcXterm = createFakeXtermCtors()
      await withMountedTerminal(makeWorkspaceEl({ id: 'term_focus_a' }, { xtermCtors: pcXterm.ctors, wsOptionsOverride: wsOverride }), baseHarness(), async ({ container }) => {
        await actFlush(30)
        const term = pcXterm.tracker.terminals[0]!
        assert.ok(term.focusCount >= 1 && term.options['fontSize'] === 14)
        const menuTrigger = byTestId<HTMLButtonElement>(container, 'terminal-more-menu-trigger')
        await act(async () => { menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); menuTrigger.click() })
        await actFlush(30)
        const incBtn = byTestId<HTMLButtonElement>(container, 'terminal-menu-font-increase')
        const decBtn = byTestId<HTMLButtonElement>(container, 'terminal-menu-font-decrease')
        const resetBtn = byTestId<HTMLButtonElement>(container, 'terminal-menu-reset-font')
        assert.ok(resetBtn.textContent === '14px' && resetBtn.disabled)
        await actClick(incBtn, 30); byTestId(container, 'terminal-menu-font-size-row')
        assert.ok(term.options['fontSize'] === 15 && resetBtn.textContent === '15px' && !resetBtn.disabled)
        await actClick(incBtn, 30); assert.equal(term.options['fontSize'], 16)
        await actClick(resetBtn, 30); assert.ok(term.options['fontSize'] === 14 && resetBtn.disabled)
        await actClick(decBtn, 30); assert.equal(term.options['fontSize'], 13)
        await actClick(decBtn, 30); assert.equal(term.options['fontSize'], 12)
      })
      const externalComposer = document.createElement('textarea')
      document.body.appendChild(externalComposer); externalComposer.focus()
      const guarded = createFakeXtermCtors()
      try {
        await withMountedTerminal(makeWorkspaceEl({ id: 'term_focus_a' }, { xtermCtors: guarded.ctors, wsOptionsOverride: wsOverride }), baseHarness(), async () => {
          await actFlush(30); assert.equal(guarded.tracker.terminals[0]!.focusCount, 0)
        })
      } finally { externalComposer.remove() }
      const drawerXterm = createFakeXtermCtors()
      await withMountedTerminal(makeWorkspaceEl({ id: 'term_focus_a', create: '1' }, { xtermCtors: drawerXterm.ctors, wsOptionsOverride: wsOverride }), baseHarness(), async () => {
        await actFlush(30); assert.equal(drawerXterm.tracker.terminals[0]!.focusCount, 0)
      })
      const wbXterm = createFakeXtermCtors()
      await withMountedTerminal(
        React.createElement(TerminalWorkbenchPanel, { inlineDialog: true, conversation: { id: 7, title: 'Conv 7', profileId: 'assistant', nodeId: 'local', cwd: '/repo/a', createdAt: 1000, updatedAt: 1000 } as never, xtermCtors: wbXterm.ctors, wsOptionsOverride: wsOverride }),
        baseHarness(),
        async () => { await actFlush(30); assert.equal(wbXterm.tracker.terminals[0]!.focusCount, 0) },
      )
      mobileViewport = true
      const mobXterm = createFakeXtermCtors()
      await withMountedTerminal(makeWorkspaceEl({ id: 'term_focus_a' }, { xtermCtors: mobXterm.ctors, wsOptionsOverride: wsOverride }), baseHarness(), async () => {
        await actFlush(30)
        assert.deepEqual([mobXterm.tracker.terminals[0]!.focusCount, mobXterm.tracker.terminals[0]!.options['fontSize']], [0, 13])
      })
    } finally { media.restore() }
  })

  test('attachment paste/drop helpers support arbitrary files, guard rich-text copies, skip directories, and format paths', async () => {
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'screenshot.png', { type: 'image/png' })
    const pdfFile = new File(['%PDF-1.7'], '需求.pdf', { type: 'application/pdf' })
    const svgFile = new File(['<svg/>'], 'icon.svg', { type: 'image/svg+xml' })
    for (const [files, text, expected] of [
      [[pngFile], '', 1], [[pdfFile, svgFile], '', 2], [[pngFile], 'screenshot.png', 1],
      [[pdfFile], `file:///Users/alice/${encodeURIComponent('需求.pdf')}`, 1], [[pngFile], 'col1\tcol2\n1\t2', 0],
    ] as const) assert.equal(clip.extractPastedFilesFromClipboardData(makeClipboardData([...files], text)).length, expected)
    const dropped = clip.extractDroppedFiles({
      items: [
        { kind: 'file', type: '', webkitGetAsEntry: () => ({ isDirectory: true, name: 'src-folder' }), getAsFile: () => new File([], 'src-folder') },
        { kind: 'file', type: 'application/pdf', webkitGetAsEntry: () => ({ isDirectory: false, name: '需求.pdf' }), getAsFile: () => pdfFile },
        { kind: 'file', type: 'image/svg+xml', getAsFile: () => svgFile },
      ],
      files: [pdfFile, svgFile],
    } as unknown as DataTransfer)
    assert.ok(dropped.files.length === 2)
    assert.deepEqual(dropped.skippedDirectories, ['src-folder'])
    for (const [raw, expected] of [
      ['/root/.helmx/plugins/builtin%3Aterminal/attachments/t1/20261208-120000-cafebabe-需求_文档.pdf', '/root/.helmx/plugins/builtin%3Aterminal/attachments/t1/20261208-120000-cafebabe-需求_文档.pdf'],
      ["/Users/alice/My Project/it's.pdf", "'/Users/alice/My Project/it'\\''s.pdf'"],
      ['C:\\Users\\Alice Smith\\report.pdf', '"C:\\Users\\Alice Smith\\report.pdf"'],
    ] as const) assert.equal(clip.formatAttachedPath(raw), expected)
    assert.equal(clip.formatAttachedPathsForTerminal(['/a/one.pdf', '/b/two doc.csv']), "/a/one.pdf '/b/two doc.csv' ")
    let capturedUrl = ''
    const uploaded = await clip.uploadTerminalAttachment(
      async (routePath) => { capturedUrl = routePath; return new Response(JSON.stringify({ path: '/cache/20261208-120000-cafebabe-需求.pdf', filename: '20261208-120000-cafebabe-需求.pdf', mime: 'application/pdf', size: pdfFile.size, restricted: false }), { status: 201, headers: { 'content-type': 'application/json' } }) },
      'term_1', pdfFile,
    )
    assert.equal(capturedUrl, `/terminals/term_1/attachments?name=${encodeURIComponent('需求.pdf')}`)
    assert.equal(uploaded.path, '/cache/20261208-120000-cafebabe-需求.pdf')
    await assert.rejects(
      () => clip.uploadTerminalAttachment(async () => new Response(JSON.stringify({ error: { code: 'terminal_attachment_too_large', message: 'too large' } }), { status: 413, headers: { 'content-type': 'application/json' } }), 'term_1', pdfFile),
      (err: unknown) => err instanceof Error && err.message === 'attachment_too_large',
    )
  })

  test('createTerminalKeyEventHandler routes agent Ctrl+V without breaking shell Ctrl+V and upgrades Shift+V for files', async () => {
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never
    const pastedFiles: File[][] = [], pastedTexts: string[] = []
    let insecureHints = 0
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'clip.png', { type: 'image/png' })
    const shellEv = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    assert.equal(clip.createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: false, isAgentTerminal: () => false, onPasteFiles: (f) => pastedFiles.push(f) })(shellEv), true)
    assert.equal(shellEv.defaultPrevented, false)
    const linuxEv = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    assert.equal(clip.createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: false, isAgentTerminal: () => true, onPasteFiles: (f) => pastedFiles.push(f) })(linuxEv), false)
    assert.equal(linuxEv.defaultPrevented, false)
    const macEv = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    assert.equal(clip.createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: true, isAgentTerminal: () => true, onPasteFiles: (f) => pastedFiles.push(f), onPaste: (t) => pastedTexts.push(t), readClipboardContentImpl: async () => ({ kind: 'files', files: [pngFile] }) })(macEv), false)
    assert.equal(macEv.defaultPrevented, true)
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(pastedFiles.length === 1 && pastedFiles[0]?.[0]?.name === 'clip.png')
    clip.createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: true, isAgentTerminal: () => true, onPasteFiles: (f) => pastedFiles.push(f), onAgentCtrlVInsecureHint: () => { insecureHints += 1 }, readClipboardContentImpl: async () => ({ kind: 'error', error: 'insecure' }) })(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(insecureHints, 1)
    clip.createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: false, onPasteFiles: (f) => pastedFiles.push(f), onPaste: (t) => pastedTexts.push(t), readClipboardContentImpl: async () => ({ kind: 'text', text: 'hello' }) })(new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(pastedTexts, ['hello'])
  })

  test('createTerminalKeyEventHandler routes agent Ctrl+Z and macOS Cmd+Z to undo without breaking shell Ctrl+Z, and TerminalViewport remaps agent \\x1a to \\x1f', async () => {
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never
    let undoCount = 0
    const mk = (isMac: boolean, isAgent: boolean) => clip.createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac, isAgentTerminal: () => isAgent, onAgentUndo: () => { undoCount += 1 } })
    for (const isMac of [false, true]) {
      const ev = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true })
      assert.ok(mk(isMac, false)(ev) === true && !ev.defaultPrevented)
    }
    assert.equal(undoCount, 0)
    const linuxAgent = mk(false, true)
    const lCtrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true })
    assert.ok(linuxAgent(lCtrlZ) === false && lCtrlZ.defaultPrevented && undoCount === 1)
    assert.equal(linuxAgent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, cancelable: true })), true)
    assert.equal(linuxAgent(new KeyboardEvent('keydown', { key: 'z', altKey: true, cancelable: true })), true)
    assert.equal(undoCount, 1)
    const macAgent = mk(true, true)
    for (const init of [{ key: 'z', metaKey: true, cancelable: true }, { key: 'z', ctrlKey: true, cancelable: true }] as const) {
      const ev = new KeyboardEvent('keydown', init)
      assert.ok(macAgent(ev) === false && ev.defaultPrevented)
    }
    assert.equal(undoCount, 3)
    for (const [presetId, expectedByte] of [['agy', '\x1f'], ['shell', '\x1a']] as const) {
      const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: `tkt-${presetId}` })
      const controllerRef = React.createRef<TerminalViewportController>()
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: makeTerminalViewItem({ id: `term_ctrlz_${presetId}`, title: presetId, presetId, agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'high', updatedAt: 1000 } }),
          active: true, controllerRef, wsOptionsOverride, xtermCtors: ctors,
        }),
        createHarness({ locale: 'zh-CN', theme: 'dark' }),
        async () => {
          await actFlush(10)
          const ws = sockets[0]!
          await openWs(ws, true); ws.sent.length = 0
          await act(async () => { controllerRef.current?.sendSequence('\x1a'); tracker.terminals[0]?.emitUserInput('\x1a') })
          assert.deepEqual(readWsDataFrames(ws), [expectedByte, expectedByte])
        },
      )
    }
  })

  test('XtermManager capture-phase paste intercepts arbitrary files before xterm bubble stopPropagation and SendBox inserts uploaded paths safely', async () => {
    const fake = createFakeXtermCtors()
    const capturedFiles: File[][] = []
    const mgr = new xm.XtermManager({ leaseId: 'paste-capture-test', theme: 'dark', ctors: fake.ctors, onPasteFiles: (f) => capturedFiles.push(f) })
    const host = document.createElement('div'); document.body.appendChild(host)
    try {
      mgr.mount(host)
      const textarea = fake.tracker.terminals[0]!.textarea!
      let bubbleReached = false
      textarea.addEventListener('paste', (ev) => { bubbleReached = true; ev.stopPropagation() })
      const pdfFile = new File(['%PDF-1.7'], 'spec.pdf', { type: 'application/pdf' })
      const ev = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: makeClipboardData([pdfFile]) })
      textarea.dispatchEvent(ev)
      assert.ok(capturedFiles.length === 1 && !bubbleReached)
    } finally { mgr.dispose(); host.remove() }
    const sent: string[] = [], uploadedBatches: File[][] = []
    let releaseUpload: ((paths: readonly string[]) => void) | null = null
    await withMountedTerminal(
      React.createElement(SendBox, {
        mode: 'desktop', terminalId: 'term_sb_file', onSendSequence: (s) => sent.push(s),
        onUploadAttachments: async (files) => { uploadedBatches.push([...files]); return new Promise((r) => { releaseUpload = r }) },
      }),
      createHarness({ locale: 'en' }),
      async ({ container }) => {
        const textarea = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input')
        assert.equal(byTestId<HTMLInputElement>(container, 'terminal-sendbox-file-input').getAttribute('accept'), null)
        byTestId(container, 'terminal-sendbox-add-menu')
        await act(async () => { setNativeControlValue(textarea, 'check this'); textarea.setSelectionRange(10, 10) })
        const csvFile = new File(['a,b\n1,2'], 'metrics.csv', { type: 'text/csv' })
        await act(async () => { textarea.dispatchEvent(Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: makeClipboardData([csvFile]) })) })
        assert.equal(uploadedBatches.length, 1)
        assert.equal(byTestId<HTMLButtonElement>(container, 'terminal-sendbox-send').disabled, true)
        await act(async () => { setNativeControlValue(textarea, 'check this file:'); textarea.setSelectionRange(16, 16) })
        await act(async () => { releaseUpload?.(['/home/u/.helmx/attachments/term_sb_file/20261208-120000-cafebabe-metrics.csv']); await new Promise((r) => setTimeout(r, 10)) })
        assert.ok(sent.length === 0 && textarea.value === 'check this file: /home/u/.helmx/attachments/term_sb_file/20261208-120000-cafebabe-metrics.csv ')
      },
    )
  })

  test('TerminalWsClient wakes from long mobile backoff on visibility/online/pageshow, guards burst in-flight connects, defers hidden KeepAlive wake, and fast-probes half-open sockets', async () => {
    const activeSockets: FakeWebSocket[] = [], hiddenSockets: FakeWebSocket[] = []
    let activeTicketCalls = 0, pendingTicketGate: Promise<void> | null = null, visibilityValue: DocumentVisibilityState = 'visible', hiddenActive = false
    const restoreVis = patchDescriptors([[document, 'visibilityState', { configurable: true, get: () => visibilityValue }]])
    const activeClient = new wsMod.TerminalWsClient({
      terminalId: 'term-wake-active', isActive: () => true,
      requestTicket: async () => { activeTicketCalls += 1; if (pendingTicketGate) await pendingTicketGate; return `tkt-active-${activeTicketCalls}` },
      webSocketFactory: (url) => { const ws = new FakeWebSocket(url); activeSockets.push(ws); return ws },
      reconnectDelaysMs: [15_000], heartbeatIntervalMs: 0, heartbeatTimeoutMs: 5_000, wakeHeartbeatTimeoutMs: 30, visibilityProbeIdleMs: 10,
    })
    const hiddenClient = new wsMod.TerminalWsClient({
      terminalId: 'term-wake-hidden', isActive: () => hiddenActive, backgroundWakeDelayMs: 120,
      requestTicket: async () => 'tkt-hidden',
      webSocketFactory: (url) => { const ws = new FakeWebSocket(url); hiddenSockets.push(ws); return ws },
      reconnectDelaysMs: [15_000], heartbeatIntervalMs: 0,
    })
    try {
      activeClient.connect(); hiddenClient.connect()
      await new Promise((r) => setTimeout(r, 10))
      for (const ws of [activeSockets[0]!, hiddenSockets[0]!]) { ws.emitOpen(); ws.emitJson({ type: 'ok' }) }
      visibilityValue = 'hidden'; document.dispatchEvent(new Event('visibilitychange'))
      activeSockets[0]!.emitClose(1006, 'os_suspend'); hiddenSockets[0]!.emitClose(1006, 'os_suspend')
      assert.deepEqual([activeClient.currentPhase, activeClient.reconnectFailures, hiddenClient.currentPhase], ['reconnecting', 1, 'reconnecting'])
      let releaseTicket!: () => void
      pendingTicketGate = new Promise<void>((r) => { releaseTicket = r })
      visibilityValue = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      window.dispatchEvent(new Event('online'))
      assert.equal(activeTicketCalls, 2)
      pendingTicketGate = null; releaseTicket()
      await new Promise((r) => setTimeout(r, 15))
      assert.deepEqual([activeSockets.length, activeClient.reconnectFailures, hiddenSockets.length], [2, 0, 1])
      hiddenActive = true; hiddenClient.notifyActive()
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(hiddenSockets.length, 2)
      activeSockets[1]!.emitOpen(); activeSockets[1]!.emitJson({ type: 'ok' })
      await new Promise((r) => setTimeout(r, 20))
      window.dispatchEvent(new Event('online'))
      assert.ok(activeSockets[1]!.sent.includes(JSON.stringify({ type: 'ping' })))
      await new Promise((r) => setTimeout(r, 55))
      assert.equal(activeSockets.length, 3)
    } finally { activeClient.dispose(); hiddenClient.dispose(); restoreVis() }
  })

  test('TerminalViewport hides transient reconnect pill within grace window, reveals immediately on blocked input, preserves SendBox textarea focus, escalates after 3 failures, and dismisses exited pill', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'tkt-pill', reconnectDelaysMs: [25, 25, 200] })
    let restartCount = 0
    const controllerRef = React.createRef<TerminalViewportController>()
    const renderVp = (overrides?: Partial<Parameters<typeof makeTerminalViewItem>[0]>) =>
      React.createElement(TerminalViewport, {
        terminal: makeTerminalViewItem({ id: 'term-pill-1', agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 1000 }, ...overrides }),
        active: true, reconnectGraceMs: 120, controllerRef, onRestart: () => { restartCount += 1 }, wsOptionsOverride, xtermCtors: ctors,
      })
    await withMountedTerminal(renderVp(), createHarness({ locale: 'zh-CN', theme: 'dark' }), async (mounted) => {
      await actFlush(10)
      await openWs(sockets[0]!)
      await act(async () => { controllerRef.current?.toggleSendBox() })
      const textarea = byTestId<HTMLTextAreaElement>(mounted.container, 'terminal-sendbox-input')
      const sendBtn = mustQuery<HTMLButtonElement>(mounted.container, '.term-sendbox-split-main')
      await act(async () => { textarea.focus(); setNativeControlValue(textarea, 'echo pasted-from-clipboard') })
      assert.ok(document.activeElement === textarea)
      await act(async () => { sockets[0]!.emitClose(1006, 'transient_drop') })
      assert.ok(!hasTestId(mounted.container, 'terminal-reconnecting-banner') && !textarea.disabled && document.activeElement === textarea && sendBtn.disabled)
      await actFlush(35); await openWs(sockets[1]!)
      assert.ok(!hasTestId(mounted.container, 'terminal-reconnecting-banner') && !sendBtn.disabled)
      await act(async () => { sockets[1]!.emitClose(1006, 'drop_with_typing') })
      assert.equal(hasTestId(mounted.container, 'terminal-reconnecting-banner'), false)
      await act(async () => { tracker.terminals[0]!.emitUserInput('a') })
      const earlyPill = byTestId(mounted.container, 'terminal-reconnecting-banner')
      assert.ok(!earlyPill.classList.contains('term-status-pill--warn') && (earlyPill.textContent ?? '').includes('正在重连'))
      await actFlush(35)
      await act(async () => { sockets[2]!.emitClose(1006, 'fail_2'); await new Promise((r) => setTimeout(r, 35)) })
      await act(async () => { sockets[3]!.emitClose(1006, 'fail_3'); controllerRef.current?.openSearch() })
      const stalledPill = byTestId(mounted.container, 'terminal-reconnecting-banner')
      assert.ok(stalledPill.classList.contains('term-status-pill--warn') && stalledPill.classList.contains('term-status-pill--below-search') && (stalledPill.textContent ?? '').includes('连接中断'))
      await act(async () => { controllerRef.current?.closeSearch(); await new Promise((r) => setTimeout(r, 210)) })
      await act(async () => { sockets.at(-1)!.emitClose(4009, 'plugin_stopped') })
      const errPill = byTestId(mounted.container, 'terminal-error-banner')
      assert.ok(errPill.classList.contains('term-status-pill--err') && byTestId(mounted.container, 'terminal-viewport').getAttribute('data-input-locked') === 'true')
      await actClick(mustQuery<HTMLButtonElement>(errPill, 'button'), 10)
      await openWs(sockets.at(-1)!)
      await mounted.rerender(renderVp({ processState: 'exited', exitCode: 0 }))
      const exitedPill = byTestId(mounted.container, 'terminal-exited-banner')
      assert.ok((exitedPill.textContent ?? '').includes('进程已退出 (exit 0)'))
      const btns = exitedPill.querySelectorAll<HTMLButtonElement>('button')
      assert.equal(btns.length, 2)
      await actClick(btns[0]!); assert.equal(restartCount, 1)
      await actClick(btns[1]!); assert.equal(hasTestId(mounted.container, 'terminal-exited-banner'), false)
    })
  })

  test('TerminalViewport performs atomic hydration on reset+snapshot+ready and repaints canvas on document visibilitychange hidden -> visible', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'tkt-vis-restore' })
    const origGetBcr = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = () => makeRect(800, 400)
    let visState: DocumentVisibilityState = 'visible'
    const restoreVis = patchDescriptors([[document, 'visibilityState', { configurable: true, get: () => visState }]])
    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: makeTerminalViewItem({ id: 'term_vis_restore', title: 'Visibility Restore', cwd: '/repo', agentSignal: { kind: 'idle_hint', confidence: 'medium', source: 'tmux_meta', updatedAt: 1000 } }),
          active: true, wsOptionsOverride, xtermCtors: ctors,
        }),
        createHarness({ locale: 'zh-CN', theme: 'dark' }),
        async () => {
          await actFlush(15)
          const ws = sockets[0]!, fakeTerm = tracker.terminals[0]!
          await act(async () => { ws.emitOpen(); ws.emitJson({ type: 'ok' }); ws.emitJson(makeResetFrame({ cursorY: 10 })) })
          assert.equal(fakeTerm.resetCount, 0)
          await act(async () => {
            ws.emitBinary(new TextEncoder().encode('snapshot body'))
            fakeTerm.buffer.active.baseY = 200; fakeTerm.buffer.active.viewportY = 200; fakeTerm.emitWriteParsed()
            ws.emitJson({ type: 'status', phase: 'ready' })
          })
          assert.deepEqual([fakeTerm.resetCount, fakeTerm.buffer.active.viewportY], [1, 200])
          const refreshBefore = fakeTerm.refreshCount
          await act(async () => { visState = 'hidden'; document.dispatchEvent(new Event('visibilitychange')) })
          await act(async () => { visState = 'visible'; document.dispatchEvent(new Event('visibilitychange')) })
          assert.ok(fakeTerm.refreshCount > refreshBefore)
        },
      )
    } finally { Element.prototype.getBoundingClientRect = origGetBcr; restoreVis() }
  })

  test('captureHydrationScrollAnchor & resolveHydrationScrollAnchorLine preserve exact scrolled-up reading line across appended output, top roll-off, repeated lines, and fallback', () => {
    const makeBuf = (lines: string[], baseY: number, viewportY: number, type: 'normal' | 'alternate' = 'normal') => ({
      type, baseY, viewportY, length: lines.length,
      getLine: (idx: number) => lines[idx] !== undefined ? { translateToString: () => lines[idx]! } : undefined,
    })
    assert.equal(xm.captureHydrationScrollAnchor({ rows: 20, buffer: { active: makeBuf(Array.from({ length: 120 }, (_, i) => `row-${i}`), 100, 100) } }, 0), null)
    assert.equal(xm.captureHydrationScrollAnchor({ rows: 20, buffer: { active: makeBuf(Array.from({ length: 20 }, (_, i) => `row-${i}`), 0, 0, 'alternate') } }, 0), null)
    const oldLines = Array.from({ length: 200 }, (_, i) => `output line #${i} hash_${i * 13}`)
    const anchor = xm.captureHydrationScrollAnchor({ rows: 20, buffer: { active: makeBuf(oldLines, 180, 40) } }, 3)!
    assert.ok(anchor !== null && anchor.viewportY === 40 && anchor.baseY === 180 && anchor.previousNewLines === 3)
    assert.equal(xm.resolveHydrationScrollAnchorLine(makeBuf(Array.from({ length: 260 }, (_, i) => `output line #${i} hash_${i * 13}`), 240, 240), anchor), 40)
    assert.equal(xm.resolveHydrationScrollAnchorLine(makeBuf(Array.from({ length: 230 }, (_, i) => `output line #${i + 30} hash_${(i + 30) * 13}`), 210, 210), anchor), 10)
    const repLines = Array.from({ length: 120 }, (_, i) => i % 20 === 0 ? '=== separator ===' : 'repeated log line')
    const repAnchor = xm.captureHydrationScrollAnchor({ rows: 20, buffer: { active: makeBuf(repLines, 100, 60) } }, 0)!
    assert.equal(xm.resolveHydrationScrollAnchorLine(makeBuf(repLines, 100, 100), repAnchor), 60)
    assert.equal(xm.resolveHydrationScrollAnchorLine(makeBuf(Array.from({ length: 200 }, (_, i) => `brand new output ${i}`), 180, 180), anchor), 40)
  })

  test('XtermManager preserves scrolled-up reading position across silent WS reconnect hydration (appended output, top roll-off, double reset, alternate/clear, and user cancel)', async () => {
    const scrollbackEvents: Array<{ scrolledUp: boolean; newLines: number }> = []
    const container = document.createElement('div'); document.body.appendChild(container)
    const realMgr = new xm.XtermManager({ leaseId: 'term-real-reconnect-anchor', fontSize: 14, active: true, onScrollbackStateChange: (s) => scrollbackEvents.push(s) })
    const makeLines = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => `entry #${a + i} checksum_${(a + i) * 17}\r\n`).join('')
    // xterm drains its write buffer on 0ms timers (12ms time slices), so a fixed sleep races the hydration anchor under event-loop starvation;
    // an empty `write('', cb)` resolves only after every earlier chunk — including completeHydration's own — has been parsed.
    const drainWrites = () => new Promise<void>((r) => realMgr.instance.write('', () => r()))
    const writeFlush = async (text: string) => { realMgr.writeBinary(new TextEncoder().encode(text)); await drainWrites() }
    const reset = (seq: number, extra: { alternateOn?: boolean; cursorY?: number } = {}) => realMgr.applyReset(makeResetFrame({ seq, cursorY: 23, ...extra }))
    try {
      realMgr.instance.resize(80, 24)
      await writeFlush(makeLines(1, 300))
      realMgr.instance.scrollToLine(80)
      const expectedTopLine = realMgr.instance.buffer.active.getLine(80)?.translateToString(true)
      assert.deepEqual([expectedTopLine, realMgr.instance.buffer.active.viewportY], ['entry #81 checksum_1377', 80])
      scrollbackEvents.length = 0
      reset(50); assert.deepEqual(scrollbackEvents, [])
      realMgr.writeBinary(new TextEncoder().encode(makeLines(1, 360) + '\x1b[0m\x1b[?25h\x1b[24;1H')); realMgr.completeHydration()
      await drainWrites()
      const buf1 = realMgr.instance.buffer.active
      assert.ok(buf1.getLine(buf1.viewportY)?.translateToString(true) === expectedTopLine && buf1.viewportY === 80 && buf1.baseY > 300)
      assert.ok(scrollbackEvents.some((e) => e.scrolledUp && e.newLines >= 60))
      scrollbackEvents.length = 0; reset(60); reset(61)
      realMgr.writeBinary(new TextEncoder().encode(makeLines(31, 410) + '\x1b[0m\x1b[?25h\x1b[24;1H')); realMgr.completeHydration()
      await drainWrites()
      const buf2 = realMgr.instance.buffer.active
      assert.ok(buf2.getLine(buf2.viewportY)?.translateToString(true) === expectedTopLine && buf2.viewportY === 50)
      scrollbackEvents.length = 0; reset(70, { cursorY: 0 })
      realMgr.writeBinary(new TextEncoder().encode('prompt$ \x1b[0m\x1b[?25h\x1b[1;9H')); realMgr.completeHydration()
      await drainWrites()
      assert.equal(realMgr.instance.buffer.active.baseY, 0)
      assert.deepEqual(scrollbackEvents.at(-1), { scrolledUp: false, newLines: 0 })
      await writeFlush(makeLines(1, 200)); realMgr.instance.scrollToLine(40); scrollbackEvents.length = 0
      reset(80, { alternateOn: true, cursorY: 0 }); realMgr.completeHydration()
      await drainWrites()
      assert.deepEqual(scrollbackEvents.at(-1), { scrolledUp: false, newLines: 0 })
      reset(85); await writeFlush(makeLines(1, 200)); realMgr.completeHydration(); await drainWrites()
      realMgr.instance.scrollToLine(40); reset(90); realMgr.scrollToBottom()
      realMgr.writeBinary(new TextEncoder().encode(makeLines(1, 240) + '\x1b[0m\x1b[?25h\x1b[24;1H')); realMgr.completeHydration()
      await drainWrites()
      assert.equal(realMgr.instance.buffer.active.viewportY, realMgr.instance.buffer.active.baseY)
    } finally { realMgr.dispose(); container.remove() }
  })

  test('CreateTerminalDialog skips stale-node probe on open, discards late stale probe responses on node switch, and sends refresh:true on reprobe', async () => {
    const presets = types.parsePresetsDoc({ items: [] })
    let resolveSlow!: (v: unknown) => void
    const probeCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
    const okProbe = (nodeId: string, extraPresets?: unknown[]) => ({
      nodeId, online: true,
      capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a' },
      presets: extraPresets ?? [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
    })
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) => {
        if (actionId !== 'probe_node') return { ok: true }
        const p = (input ?? {}) as { nodeId?: string; refresh?: boolean }
        probeCalls.push(p)
        if (p.nodeId === 'probe-slow-local') return await new Promise((r) => { resolveSlow = r })
        return okProbe('probe-code2', [
          { id: 'shell', name: 'Shell', available: true, builtin: true }, { id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true },
          { id: 'claude', name: 'Claude Code', probeBinary: 'claude', available: false, builtin: true }, { id: 'codex', name: 'Codex', probeBinary: 'codex', available: true, builtin: true },
        ])
      },
    })
    const nodes = [{ id: 'probe-slow-local', kind: 'local' as const, online: true, hostname: 'hub-local' }, { id: 'probe-code2', kind: 'byom' as const, online: true, hostname: 'code2' }]
    const drawerEl = (open: boolean, initialNodeId?: string) =>
      React.createElement(CreateTerminalDialog, { open, inline: true, nodes, presets, ...(initialNodeId ? { initialNodeId } : {}), onClose: () => {}, onCreated: () => {} })
    await withMountedTerminal(drawerEl(false), harness, async (mounted) => {
      await mounted.rerender(drawerEl(true, 'probe-code2')); await actFlush(10)
      assert.deepEqual(probeCalls.map((c) => c.nodeId), ['probe-code2'])
      assert.ok((mounted.container.textContent ?? '').includes('tmux 3.5a'))
      await mounted.rerender(drawerEl(false)); await mounted.rerender(drawerEl(true, 'probe-slow-local')); await actFlush(10)
      assert.ok(probeCalls.some((c) => c.nodeId === 'probe-slow-local'))
      await actClick(mustQuery<HTMLButtonElement>(mounted.container, '[role="combobox"]'))
      const code2Opt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes('code2'))
      assert.ok(code2Opt !== undefined)
      await actClick(code2Opt, 10)
      assert.ok((mounted.container.textContent ?? '').includes('tmux 3.5a'))
      await act(async () => {
        resolveSlow({ nodeId: 'probe-slow-local', online: true, capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'missing', available: false, errorMessage: 'tmux (>= 3.0) was not found on PATH.' }, presets: [{ id: 'shell', name: 'Shell', available: false, builtin: true }, { id: 'agy', name: 'Agy', probeBinary: 'agy', available: false, builtin: true }] })
        await new Promise((r) => setTimeout(r, 10))
      })
      assertTextMatches(mounted.container.textContent ?? '', ['tmux 3.5a'], ['tmux 不可用'])
      const retryCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
      await mountCreateDrawer(
        { nodes: [{ id: 'probe-retry-node', kind: 'byom', online: true, hostname: 'retry-box' }], presets, initialNodeId: 'probe-retry-node' },
        createHarness({ locale: 'zh-CN', onAction: async (id, input) => { if (id !== 'probe_node') return { ok: true }; retryCalls.push((input ?? {}) as { nodeId?: string; refresh?: boolean }); if (retryCalls.length === 1) throw new Error('Failed to probe node probe-retry-node (exitCode=null): timed out'); return okProbe('probe-retry-node') } }),
        async ({ container }) => {
          assertTextMatches(container.textContent ?? '', ['timed out'], ['tmux 不可用'])
          await actClick(mustButtonByText(container, '重新探测', { includes: true }), 10)
          assert.deepEqual(retryCalls[1], { nodeId: 'probe-retry-node', refresh: true })
          assert.ok((container.textContent ?? '').includes('tmux 3.5a'))
        },
      )
      const slotProbeCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
      await withMountedTerminal(
        React.createElement(NodeTerminalsSection, { nodeId: 'gpu-reprobe', isLocal: false, isOnline: true, isNew: false }),
        createHarness({ locale: 'zh-CN', onAction: async (id, input) => { if (id !== 'probe_node') return { ok: true }; slotProbeCalls.push((input ?? {}) as { nodeId?: string; refresh?: boolean }); return okProbe('gpu-reprobe') } }),
        async ({ container }) => {
          await actFlush(10); assert.deepEqual(slotProbeCalls, [{ nodeId: 'gpu-reprobe' }])
          await actClick(mustQuery<HTMLButtonElement>(container, 'button[aria-label="重新探测"]'), 10)
          assert.deepEqual(slotProbeCalls[1], { nodeId: 'gpu-reprobe', refresh: true })
        },
      )
    })
  })

  test('Switching continuously across terminals keeps adaptive warm WebGL leases (desktop 12 / mobile 6) with preserveDrawingBuffer=true and zero rebuilds/atlas clears', async () => {
    assert.deepEqual([xm.DEFAULT_DESKTOP_MAX_WEBGL_LEASES, xm.DEFAULT_MOBILE_MAX_WEBGL_LEASES, xm.getMaxWebglLeases(false), xm.getMaxWebglLeases(true)], [12, 6, 12, 6])
    const makeEl = () => { const el = document.createElement('div'); document.body.appendChild(el); el.getBoundingClientRect = () => makeRect(800, 480); return el }
    const verifyCap = (isMobile: boolean, cap: number, prefix: string, checkRapidSwitch: boolean) => {
      const { ctors, tracker } = createFakeXtermCtors()
      const els = Array.from({ length: cap + 1 }, makeEl)
      const mgrs = els.map((_, i) => new xm.XtermManager({ leaseId: `${prefix}-${i + 1}`, fontSize: 13, active: false, isMobile: () => isMobile, ctors }))
      try {
        const initCount = checkRapidSwitch ? 3 : cap
        for (let i = 0; i < initCount; i += 1) { mgrs[i]!.mount(els[i]!); mgrs[i]!.setActive(true); if (i < initCount - 1 || !checkRapidSwitch) mgrs[i]!.setActive(false) }
        if (checkRapidSwitch) {
          assert.deepEqual([tracker.webglCreations, tracker.webglDisposals, tracker.atlasClears, tracker.webglPreserveDrawingBufferArgs], [3, 0, 0, [true, true, true]])
          for (let r = 0; r < 3; r += 1) {
            mgrs[2]!.setActive(false); mgrs[0]!.setActive(true); mgrs[0]!.setActive(false)
            mgrs[1]!.setActive(true); mgrs[1]!.setActive(false); mgrs[2]!.setActive(true)
          }
          assert.ok(tracker.webglCreations === 3 && tracker.webglDisposals === 0 && mgrs[0]!.hasWebgl && mgrs[1]!.hasWebgl && mgrs[2]!.hasWebgl && xm.getActiveWebglLeaseOwner() === `${prefix}-3`)
          mgrs[2]!.setActive(false)
          for (let i = 3; i < cap; i += 1) { mgrs[i]!.mount(els[i]!); mgrs[i]!.setActive(true); mgrs[i]!.setActive(false) }
        }
        assert.deepEqual([tracker.webglCreations, tracker.webglDisposals], [cap, 0])
        mgrs[cap]!.mount(els[cap]!); mgrs[cap]!.setActive(true)
        assert.ok(tracker.webglDisposals === 1 && !mgrs[0]!.hasWebgl && mgrs.slice(1).every((m) => m.hasWebgl))
      } finally { for (const m of mgrs) m.dispose(); for (const e of els) e.remove(); xm.resetWebglLeaseRegistryForTest() }
    }
    verifyCap(false, 12, 'term', true)
    verifyCap(true, 6, 'mob', false)
  })

  test('TerminalViewport synchronously locks height and freezes fit across repeated Shortcuts, VirtualKeyboard, and SendBox toggles on desktop and mobile with zero tmux resizes', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'ticket-panel-lock', heartbeatIntervalMs: 0 })
    const ro = stubResizeObserver()
    const terminalItem = makeTerminalViewItem({ id: 'term-height-lock', title: 'HeightLock', agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: 1000 } })
    const harness = createHarness({ locale: 'zh-CN' })
    harness.uiStore.set({ owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'terminal-keybar-visibility' }, 'show', { tier: 'local' })
    const renderVp = (active: boolean) => React.createElement(KeepAliveBoundary, { active }, React.createElement(TerminalViewport, { terminal: terminalItem, active, compact: false, wsOptionsOverride, xtermCtors: ctors }))
    xm.setMobileHeightSettleMsForTest(25)
    try {
      await withMountedTerminal(renderVp(true), harness, async (mounted) => {
        await actFlush(15)
        const ws = sockets[0]!
        await openWs(ws)
        const canvasHost = mustQuery<HTMLElement>(mounted.container, '.term-canvas-host')
        const xtermContainer = byTestId(mounted.container, 'terminal-xterm-container')
        bindMobileHeightGeometry(canvasHost, xtermContainer, () =>
          hasTestId(mounted.container, 'terminal-mobile-shortcut-deck') ? 384 : hasTestId(mounted.container, 'terminal-sendbox-input') ? 584 : 640,
        )
        const triggerResize = (ms = 35) => act(async () => { ro.triggerEl(canvasHost, xtermContainer); await new Promise((r) => setTimeout(r, ms)) })
        await triggerResize(30)
        const [baseFits, baseResizes] = [tracker.fits, countWsType(ws, 'resize')]
        const shortcutsBtn = byTestId<HTMLButtonElement>(mounted.container, 'terminal-keybar-shortcuts-toggle')
        const sendBoxBtn = byTestId<HTMLButtonElement>(mounted.container, 'terminal-keybar-sendbox-toggle')
        for (const [btn, toVk] of [[shortcutsBtn, false], [shortcutsBtn, true], [sendBoxBtn, false], [shortcutsBtn, false], [sendBoxBtn, false]] as const) {
          await actClick(btn)
          if (toVk) await actClick(mustButtonByText(mounted.container, '裸键', { includes: true, selector: '[role="radio"], button' }))
          await triggerResize(35)
          assert.deepEqual([xtermContainer.style.height, tracker.fits, countWsType(ws, 'resize')], ['640px', baseFits, baseResizes])
          await actClick(btn); await triggerResize(35)
          assert.deepEqual([tracker.fits, countWsType(ws, 'resize')], [baseFits, baseResizes])
        }
        await actClick(shortcutsBtn)
        await mounted.rerender(renderVp(false)); await mounted.rerender(renderVp(true)); await triggerResize(35)
        assert.deepEqual([xtermContainer.style.height, tracker.fits, countWsType(ws, 'resize')], ['640px', baseFits, baseResizes])
      })
    } finally { xm.setMobileHeightSettleMsForTest(undefined); ro.restore(); xm.resetWebglLeaseRegistryForTest() }
  })

  test('XtermManager fitIfVisible resizes directly via proposeDimensions without FitAddon.fit destructive clear and skips no-op dimension proposals', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    let proposed = { cols: 100, rows: 30 }, rect = { width: 800, height: 600 }
    class ProposingFitAddon { activate() {} proposeDimensions() { return proposed } fit() { tracker.fits += 1 } dispose() {} }
    const el = document.createElement('div'); document.body.appendChild(el); el.getBoundingClientRect = () => makeRect(rect.width, rect.height)
    const mgr = new xm.XtermManager({ leaseId: 'term-direct-resize', fontSize: 13, active: true, ctors: { ...ctors, FitAddonCtor: ProposingFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'] } })
    try {
      mgr.mount(el)
      const term = tracker.terminals[0]!
      assert.ok(tracker.fits === 0); assert.deepEqual(term.resizeCalls, [{ cols: 100, rows: 30 }])
      rect = { width: 800, height: 596 }; mgr.fitIfVisible(false, true)
      assert.ok(term.resizeCalls.length === 1 && tracker.fits === 0)
      rect = { width: 800, height: 540 }; proposed = { cols: 100, rows: 27 }
      const refBefore = term.refreshCount; mgr.fitIfVisible(false, true)
      assert.deepEqual(term.resizeCalls[1], { cols: 100, rows: 27 })
      assert.ok(term.refreshCount > refBefore && tracker.fits === 0)
    } finally { mgr.dispose(); el.remove(); xm.resetWebglLeaseRegistryForTest() }
  })

  test('TerminalViewport preserves desktop SendBox draft across toggle button, Escape close, and consumes insertToSendBox without replay', async () => {
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-draft', reconnectDelaysMs: [50, 100] })
    const controllerRef = React.createRef<TerminalViewportController>()
    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, { terminal: makeTerminalViewItem({ id: 'term_draft_persist', agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 1000 } }), active: true, controllerRef, wsOptionsOverride, xtermCtors: createFakeXtermCtors().ctors }),
        createHarness({ locale: 'zh-CN' }),
        async ({ container }) => {
          await actFlush(10); await openWs(sockets[0]!)
          const toggle = () => act(async () => { controllerRef.current?.toggleSendBox() })
          const getTa = () => byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input')
          await toggle(); await actType(getTa(), 'git commit -m "keep my long draft"')
          assert.equal(getTa().value, 'git commit -m "keep my long draft"')
          await toggle(); assert.equal(hasTestId(container, 'terminal-sendbox-input'), false)
          await toggle(); assert.equal(getTa().value, 'git commit -m "keep my long draft"')
          await actKey(getTa(), 'Escape'); assert.equal(hasTestId(container, 'terminal-sendbox-input'), false)
          await toggle(); assert.equal(getTa().value, 'git commit -m "keep my long draft"')
          await act(async () => { controllerRef.current?.insertToSendBox(' --amend') })
          assert.equal(getTa().value, 'git commit -m "keep my long draft" --amend')
          await toggle(); assert.equal(hasTestId(container, 'terminal-sendbox-input'), false)
          await toggle(); assert.equal(getTa().value, 'git commit -m "keep my long draft" --amend')
          await actKey(getTa(), 'Enter'); await actFlush(60); assert.equal(getTa().value, '')
          await toggle(); await toggle(); assert.equal(getTa().value, '')
        },
      )
    } finally { xm.resetWebglLeaseRegistryForTest() }
  })
})

describe('SP-6a terminal client parse-helpers and bundle hygiene', () => {
  test('parse-helpers normalizes primitive fields defensively without throwing on malformed payloads', async () => {
    const p = await import('../src/terminal/client/parse-helpers.ts')
    assert.deepEqual([asRecord(null), asRecord([]), asRecord({ a: 1 })], [undefined, undefined, { a: 1 }])
    assert.deepEqual([readTrimmedString({ x: '  ok  ' }, 'x'), readTrimmedString({ x: '   ' }, 'x')], ['ok', undefined])
    assert.deepEqual([p.readFiniteNum({ n: Number.NaN }, 'n', 7), p.readSafeInt({ n: 3.5 }, 'n')], [7, undefined])
    const set = new Set(['working', 'idle'] as const)
    assert.deepEqual([p.readEnum({ s: 'working' }, 's', set, 'idle'), p.readEnum({ s: 'bogus' }, 's', set, 'idle')], ['working', 'idle'])
    assert.deepEqual(p.readUniqueStringList({ xs: [' a ', '', 42, 'b', 'a'] }, 'xs'), ['a', 'b'])
  })

  test('CreateTerminalDialog aggregates cross-node project chips, remembers last-used preset/model, and honors template pre-fill', async () => {
    const chips = types.buildProjectWorkspaceSuggestions({
      activeNodeId: 'local',
      serverItems: [
        { nodeId: 'local', cwd: '/work/app-a/web/', folder: 'web', sources: ['profile'], lastUsedAt: 300, activeTerminalCount: 0 },
        { nodeId: 'local', cwd: '/work/app-b/web', folder: 'web', sources: ['terminal'], lastUsedAt: 200, activeTerminalCount: 1 },
        { nodeId: 'gpu-1', cwd: '/srv/trainer', folder: 'trainer', sources: ['profile'], lastUsedAt: 400, activeTerminalCount: 0 },
      ],
      recentCwds: { local: ['/work/app-a/web'] },
      nodeNames: new Map([['local', '本机'], ['gpu-1', 'GPU Box']]),
    })
    assert.deepEqual(chips.map((c) => ({ nodeId: c.nodeId, cwd: c.cwd, label: c.label })), [
      { nodeId: 'local', cwd: '/work/app-a/web', label: 'app-a/web' },
      { nodeId: 'local', cwd: '/work/app-b/web', label: 'app-b/web' },
      { nodeId: 'gpu-1', cwd: '/srv/trainer', label: 'trainer @ GPU Box' },
    ])
    const baseItem = makeTerminalViewItem({ id: 't1', cwd: '/work/helm', title: 'Shell (helm)', createdAt: 1, agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 1 }, attachedClients: 0 })
    assert.equal(types.resolveTerminalContextMeta(baseItem, 'zh-CN'), undefined)
    assert.equal(types.resolveTerminalContextMeta({ ...baseItem, foregroundCommand: 'vitest' }, 'zh-CN'), 'vitest')
    assert.equal(types.resolveTerminalContextMeta({ ...baseItem, processState: 'exited', exitCode: 1 }, 'zh-CN'), 'exit 1')
    const createdPayloads: Array<Record<string, unknown>> = []
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) => {
        if (actionId === 'probe_node') return { nodeId: ((input ?? {}) as { nodeId?: string }).nodeId ?? 'local', online: true, capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a' }, presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }, { id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true }] }
        if (actionId === 'recent_workspaces') return { items: [{ nodeId: 'local', cwd: '/work/proj-a', folder: 'proj-a', sources: ['profile'], lastUsedAt: 200, activeTerminalCount: 0 }, { nodeId: 'gpu-1', cwd: '/srv/proj-gpu', folder: 'proj-gpu', sources: ['terminal'], lastUsedAt: 100, activeTerminalCount: 1 }] }
        if (actionId === 'preset_models') return { presetId: 'agy', supported: true, probed: false, items: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', source: 'static' }] }
        if (actionId === 'create') { createdPayloads.push((input ?? {}) as Record<string, unknown>); return { item: { id: `term_created_${createdPayloads.length}` } } }
        return { ok: true }
      },
    })
    const presets = [
      { id: 'shell', name: 'Shell', icon: 'terminal', builtin: true },
      { id: 'agy', name: 'Agy', icon: 'sparkles', modelFlag: '--model', models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }], builtin: true },
    ]
    const nodes = [{ id: 'local', kind: 'local' as const, online: true, hostname: '本机' }, { id: 'gpu-1', kind: 'byom' as const, online: true, hostname: 'GPU Box' }]
    await mountCreateDrawer({ nodes, presets, initialPresetId: 'agy', initialModel: 'gemini-4-neon-high', initialNodeId: 'local', initialCwd: '/work/proj-a' }, harness, async ({ container }) => {
      await actFlush(10)
      await actClick(mustButtonByText(container, 'proj-gpu @ gpu-1', { includes: true, selector: '[data-testid="terminal-recent-cwds"] button' }), 20)
      await actClick(mustButtonByText(container, '创建', { includes: true }), 20)
      assert.deepEqual(
        createdPayloads[0] && { nodeId: createdPayloads[0]['nodeId'], cwd: createdPayloads[0]['cwd'], presetId: createdPayloads[0]['presetId'], model: createdPayloads[0]['model'] },
        { nodeId: 'gpu-1', cwd: '/srv/proj-gpu', presetId: 'agy', model: 'gemini-4-neon-high' },
      )
    })
    await mountCreateDrawer({ nodes, presets, initialNodeId: 'local', initialCwd: '/work/proj-b' }, harness, async ({ container }) => {
      await actFlush(10)
      await actClick(mustButtonByText(container, '创建', { includes: true }), 20)
      assert.ok(createdPayloads.length === 2 && createdPayloads[1]?.['presetId'] === 'agy' && createdPayloads[1]?.['model'] === 'gemini-4-neon-high')
    })
  })

  test('TerminalWorkspaceScreen sidebar/overview new-from-terminal opens pre-filled drawer and MoreMenu duplicates terminal', async () => {
    const actionCalls: Array<{ id: string; input: unknown }> = []
    const harness = createHarness({
      locale: 'zh-CN', nodes: [{ id: 'local', kind: 'local', online: true, hostname: '本机' }],
      docs: makeScreenDocs([{ id: 'term-src', cwd: '/work/alpha', title: 'Agy (alpha)', presetId: 'agy', model: 'gemini-4-neon-high' }], {
        attentionCount: 0, attentionTone: 'neutral', hasWorking: false,
        terminals: [{ id: 'term-src', title: 'Agy (alpha)', processState: 'running', signalKind: 'idle_hint', unreadAttention: false, attachedClients: 0 }],
      }),
      onAction: async (actionId, input) => {
        actionCalls.push({ id: actionId, input })
        if (actionId === 'probe_node') return { nodeId: 'local', online: true, capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a' }, presets: [{ id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true }] }
        if (actionId === 'duplicate') return { item: { id: 'term-dup-2', title: 'Agy #2 (alpha)' }, deduplicated: false }
        if (actionId === 'create') return { item: { id: 'term-from-tpl' }, deduplicated: false }
        return { items: [] }
      },
    })
    await withMountedTerminal(makeWorkspaceEl({ id: 'term-src' }, { xtermCtors: createFakeXtermCtors().ctors }), harness, async ({ container }) => {
      await actFlush(20)
      const sidebarToggle = mustQuery<HTMLButtonElement>(container, 'button[aria-label="终端"]')
      await actClick(sidebarToggle, 20)
      await openMenuByKey(document.body, 'terminal-sidebar-actions-term-src')
      byTestId(document.body, 'terminal-sidebar-new-from-term-src')
      await clickTestId(document.body, 'terminal-sidebar-split-term-src', 20)
      assert.deepEqual(harness.openSplitCalls, ['screen:builtin:terminal/workspace?id=term-src'])
      await actClick(sidebarToggle, 20)
      await act(async () => { mustQuery(document.body, '.helmx-working-set-row-open').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })); await new Promise((r) => setTimeout(r, 20)) })
      assert.equal(harness.openSplitCalls.length, 2)
      await actClick(sidebarToggle, 20)
      await openMenuByKey(document.body, 'terminal-sidebar-actions-term-src')
      await clickTestId(document.body, 'terminal-sidebar-new-from-term-src', 20)
      await actClick(mustButtonByText(container, '创建', { includes: true }), 20)
      const ci = actionCalls.find((c) => c.id === 'create')?.input as Record<string, unknown>
      assert.deepEqual({ nodeId: ci['nodeId'], cwd: ci['cwd'], presetId: ci['presetId'], model: ci['model'] }, { nodeId: 'local', cwd: '/work/alpha', presetId: 'agy', model: 'gemini-4-neon-high' })
      await openMenuByKey(container, 'terminal-more-menu-trigger')
      await clickTestId(document.body, 'terminal-menu-duplicate', 20)
      assert.equal((actionCalls.find((c) => c.id === 'duplicate')?.input as Record<string, unknown>)['id'], 'term-src')
    })
  })

  test('TerminalWorkspaceScreen renders LoadingState before docs arrive and honest not-found EmptyState (never TerminalOverviewStage) for missing ?id= with Close Tab action', async () => {
    const closeTabCalls: Array<{ force?: boolean } | undefined> = []
    const hostOpts: Partial<ScreenHostState> = { hosted: true, multiDocHosted: true, active: true, onCloseTab: (o) => closeTabCalls.push(o) }
    await withMountedTerminal(makeWorkspaceEl({ id: 'term-ghost' }), createHarness({ locale: 'en', docs: {} }), ({ container }) => {
      assert.ok(container.querySelector('.term-overview-stage') === null)
      assert.ok(container.textContent?.includes('Loading terminals') || container.textContent?.includes('正在加载终端'))
    }, hostOpts)
    await withMountedTerminal(
      makeWorkspaceEl({ id: 'term-ghost' }),
      createHarness({
        locale: 'en',
        docs: makeScreenDocs([{ id: 'term-live', cwd: '/work', title: 'Live Shell' }], {
          attentionCount: 0, attentionTone: 'neutral', hasWorking: false,
          terminals: [{ id: 'term-live', title: 'Live Shell', processState: 'running', signalKind: 'idle_hint', unreadAttention: false, attachedClients: 0 }],
        }),
      }),
      async ({ container }) => {
        assert.ok(container.querySelector('.term-overview-stage') === null)
        assert.ok(container.textContent?.includes('Terminal not found or closed') || container.textContent?.includes('终端不存在或已关闭'))
        const closeBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Close Tab') || b.textContent?.includes('关闭标签'))
        assert.ok(closeBtn !== undefined)
        await actClick(closeBtn)
        assert.deepEqual(closeTabCalls, [{ force: true }])
      },
      hostOpts,
    )
  })

  test('TerminalViewport on mobile locks height with persisted SendBox, restores pan after lagged keyboard dismiss, and re-fits full rows when mounted while keyboard was open', async () => {
    ensureHappyDom({ react: React })
    const media = stubMatchMedia((q) => q.includes('max-width: 860px') || q.includes('pointer: coarse'), { innerWidth: 390 })
    const ro = stubResizeObserver()
    const restoreWin = patchDescriptors([
      [window, 'visualViewport', { value: makeMockVv(844), configurable: true }],
      [window, 'innerHeight', { value: 844, configurable: true }],
    ])
    const buildProposingCtors = () => {
      const { ctors, tracker } = createFakeXtermCtors()
      let boundEl: HTMLElement | null = null
      class HeightAwareTerminal extends (ctors.TerminalCtor as unknown as new (opts?: unknown) => Record<string, unknown>) {
        open(el: HTMLElement): void { boundEl = el; (super.open as (e: HTMLElement) => void)(el) }
      }
      class HeightProposingFitAddon {
        activate() {}
        proposeDimensions() { return { cols: 48, rows: Math.max(8, Math.floor((boundEl ? boundEl.getBoundingClientRect().height : 584) / 18)) } }
        fit() { tracker.fits += 1 }
        dispose() {}
      }
      return { tracker, ctors: { ...ctors, TerminalCtor: HeightAwareTerminal as unknown as XtermAddonConstructors['TerminalCtor'], FitAddonCtor: HeightProposingFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'] } }
    }
    const terminalItem = makeTerminalViewItem({ id: 'term-mobile-kb-restore', cwd: '/workspace/helm', title: 'Agy #4 (helm)', presetId: 'agy', agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: 1000 } })
    const sharedHarness = createHarness({ locale: 'zh-CN' })
    try {
      const mockVvA = makeMockVv(844)
      Object.defineProperty(window, 'visualViewport', { value: mockVvA, configurable: true })
      ro.clearObserved()
      const { sockets: socketsA, wsOptionsOverride: wsOptsA } = makeWsOptions({ ticket: 'ticket-a', heartbeatIntervalMs: 0 })
      const { ctors: ctorsA, tracker: trackerA } = buildProposingCtors()
      let hostHeightA = 584
      await withMountedTerminal(React.createElement(TerminalViewport, { terminal: terminalItem, active: true, wsOptionsOverride: wsOptsA, xtermCtors: ctorsA }), sharedHarness, async ({ container }) => {
        const canvasHostA = mustQuery<HTMLElement>(container, '.term-canvas-host')
        const xtermA = byTestId(container, 'terminal-xterm-container')
        byTestId(container, 'terminal-sendbox-input')
        bindMobileHeightGeometry(canvasHostA, xtermA, () => hostHeightA, 46)
        await act(async () => { socketsA[0]!.emitOpen(); socketsA[0]!.emitJson({ type: 'ok' }); ro.triggerEl(canvasHostA, xtermA); await new Promise((r) => setTimeout(r, 200)) })
        assert.equal(xtermA.style.height, '584px')
        const termA = trackerA.terminals[0]!
        termA.buffer.active.cursorY = Math.max(0, termA.rows - 2)
        const resizesBeforeKb = countWsType(socketsA[0]!, 'resize')
        mockVvA.height = 480; Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true }); hostHeightA = 220
        await act(async () => { mockVvA.emit('resize'); ro.triggerEl(canvasHostA, xtermA); await new Promise((r) => setTimeout(r, 40)) })
        assert.equal(xtermA.style.height, '584px')
        assert.match(xtermA.style.transform, /^translate3d\(0,\s*-\d+px,\s*0\)$/)
        assert.equal(countWsType(socketsA[0]!, 'resize'), resizesBeforeKb)
        mockVvA.height = 844; Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
        await act(async () => { mockVvA.emit('resize'); await new Promise((r) => setTimeout(r, 30)) })
        hostHeightA = 584; await actFlush(230)
        assert.equal(xtermA.style.transform, '')
      })
      ro.clearObserved()
      const mockVvB = makeMockVv(480)
      Object.defineProperty(window, 'visualViewport', { value: mockVvB, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true })
      const { sockets: socketsB, wsOptionsOverride: wsOptsB } = makeWsOptions({ ticket: 'ticket-b', heartbeatIntervalMs: 0 })
      const { ctors: ctorsB, tracker: trackerB } = buildProposingCtors()
      let hostHeightB = 220
      await withMountedTerminal(React.createElement(TerminalViewport, { terminal: { ...terminalItem, id: 'term-mobile-kb-cold' }, active: true, wsOptionsOverride: wsOptsB, xtermCtors: ctorsB }), sharedHarness, async ({ container }) => {
        const canvasHostB = mustQuery<HTMLElement>(container, '.term-canvas-host')
        const xtermB = byTestId(container, 'terminal-xterm-container')
        bindMobileHeightGeometry(canvasHostB, xtermB, () => hostHeightB, 46)
        await act(async () => { socketsB[0]!.emitOpen(); socketsB[0]!.emitJson({ type: 'ok' }); ro.triggerEl(canvasHostB, xtermB); await new Promise((r) => setTimeout(r, 220)) })
        mockVvB.height = 844; Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true }); hostHeightB = 584
        await act(async () => { mockVvB.emit('resize'); ro.triggerEl(canvasHostB, xtermB); await new Promise((r) => setTimeout(r, 260)) })
        assert.deepEqual([xtermB.style.height, trackerB.terminals[0]!.rows, xtermB.style.transform], ['584px', Math.floor(584 / 18), ''])
      })
    } finally { media.restore(); ro.restore(); restoreWin(); xm.resetWebglLeaseRegistryForTest() }
  })

  test('TerminalSidebar groups by project with disambiguated directory labels and pre-fills cwd/nodeId from project "+" action', async () => {
    const sessions = [
      makeTerminalSession({ id: 't-proj-a', nodeId: 'local', cwd: '/root/code/helm', title: 'Helm Dev', createdAt: 1_700_000_001_000 }),
      makeTerminalSession({ id: 't-proj-b', nodeId: 'gpu-01', cwd: '/srv/work/helm', title: 'Remote Helm', createdAt: 1_700_000_002_000 }),
      makeTerminalSession({ id: 't-proj-c', nodeId: 'local', cwd: '/root/code/docs', title: 'Docs Build', createdAt: 1_700_000_003_000 }),
    ]
    const harness = createHarness({
      locale: 'zh-CN', nodes: [{ id: 'local', kind: 'local', hostname: 'local', online: true }, { id: 'gpu-01', kind: 'byom', hostname: 'gpu-01', online: true }],
      docs: makeScreenDocs(sessions),
      onAction: async (id) => id === 'list' ? { items: sessions.map((s) => makeTerminalViewItem(s)) } : { ok: true },
    })
    await withDetachedSlots([''], async ([sidebarSlot]) => {
      await withMountedTerminal(
        makeWorkspaceEl({}, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-proj' }).wsOptionsOverride, xtermCtors: createFakeXtermCtors().ctors }),
        harness,
        async ({ container }) => {
          await actFlush(10)
          await openMenuByKey(sidebarSlot!, 'terminal-sidebar-group-by-btn')
          await clickTestId(document.body, 'terminal-sidebar-group-by-project')
          assert.deepEqual([...sidebarSlot!.querySelectorAll('.helmx-working-set-section-title')].map((el) => (el.textContent ?? '').trim()), ['docs', 'work/helm', 'code/helm'])
          assert.equal(sidebarSlot!.querySelectorAll('.helmx-working-set-section-head .helmx-working-set-section-toggle svg').length, 3)
          const remoteSection = mustQuery(sidebarSlot!, '.helmx-working-set-section[data-group-key="project:/srv/work/helm"]')
          await actClick(mustQuery<HTMLButtonElement>(remoteSection, '.term-sidebar-section-new-btn'), 10)
          assert.equal(mustQuery<HTMLInputElement>(container, 'input[placeholder="/path/to/workspace"]').value, '/srv/work/helm')
        },
        { hosted: true, multiDocHosted: true, sidebarSlot: sidebarSlot! },
      )
    })
  })

  test('Terminal sidebar and overview never reorder on click, align status buckets 1:1 with StatusLight, and never emit stray trailing dot separators', async () => {
    const makeItem = (overrides: Partial<ReturnType<typeof makeTerminalViewItem>>) =>
      makeTerminalViewItem({ id: 't-check', processState: 'running', agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 0 }, unreadAttention: false, exitCode: null, ...overrides })
    const bucketCases: Array<[Partial<ReturnType<typeof makeTerminalViewItem>>, string, string | null]> = [
      [{ processState: 'error', errorMessage: 'boom' }, 'attention', 'failed'],
      [{ processState: 'offline' }, 'attention', 'idle'],
      [{ processState: 'running', agentSignal: { kind: 'needs_attention', source: 'hook', confidence: 'high', updatedAt: 1 } }, 'attention', 'blocked'],
      [{ processState: 'exited', exitCode: 137, unreadAttention: true }, 'attention', 'failed'],
      [{ processState: 'starting' }, 'running', 'working'],
      [{ processState: 'running', agentSignal: { kind: 'working', source: 'tmux_meta', confidence: 'high', updatedAt: 1 } }, 'running', 'working'],
      [{ processState: 'running', unreadAttention: true }, 'unread', 'done'],
      [{ processState: 'exited', exitCode: 0, unreadAttention: true }, 'unread', 'done'],
      [{ processState: 'running', agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 0 } }, 'idle', null],
      [{ processState: 'running', agentSignal: { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', updatedAt: 0 } }, 'idle', null],
      [{ processState: 'exited', exitCode: 0, unreadAttention: false }, 'exited', null],
    ]
    for (const [override, bucket, tone] of bucketCases) {
      const item = makeItem(override)
      assert.equal(listModel.resolveTerminalStatusBucket(item), bucket)
      assert.equal(types.resolveTerminalStatusPresentation(item, 'zh-CN').tone, tone)
    }
    const counts = listModel.computeTerminalStatusCounts(bucketCases.map(([o], i) => makeItem({ id: `t-${i}`, ...o })))
    assert.deepEqual([counts.attention + counts.running + counts.unread + counts.idle + counts.exited, counts.running, counts.unread, counts.idle, counts.exited], [counts.all, 2, 2, 2, 1])
    const sessions = [
      makeTerminalSession({ id: 't-work-1', nodeId: 'code2', cwd: '/work/helm', title: 'Agy (helm)', presetId: 'agy', createdAt: 1000 }),
      makeTerminalSession({ id: 't-work-2', nodeId: 'code2', cwd: '/work/helm', title: 'Agy #2 (helm)', presetId: 'agy', createdAt: 2000 }),
      makeTerminalSession({ id: 't-work-3', nodeId: 'code2', cwd: '/work/helm', title: 'Agy #3 (helm)', presetId: 'agy', createdAt: 3000 }),
      makeTerminalSession({ id: 't-idle-1', nodeId: 'local', cwd: '/root/code/helm', title: 'Shell (helm)', presetId: 'shell', createdAt: 4000 }),
      makeTerminalSession({ id: 't-done-1', nodeId: 'local', cwd: '/root/code/helm', title: 'Codex (helm)', presetId: 'codex', createdAt: 5000 }),
    ]
    const runtimeItems = [
      makeTerminalViewItem({ ...sessions[0]!, lastActivityAt: 10_000, foregroundCommand: 'agy', agentSignal: { kind: 'working', source: 'output_heuristic', confidence: 'medium', updatedAt: 10_000 } }),
      makeTerminalViewItem({ ...sessions[1]!, lastActivityAt: 20_000, foregroundCommand: 'agy', agentSignal: { kind: 'working', source: 'output_heuristic', confidence: 'medium', updatedAt: 20_000 } }),
      makeTerminalViewItem({ ...sessions[2]!, lastActivityAt: 30_000, foregroundCommand: 'agy', agentSignal: { kind: 'working', source: 'output_heuristic', confidence: 'medium', updatedAt: 30_000 } }),
      makeTerminalViewItem({ ...sessions[3]!, lastActivityAt: 40_000, foregroundCommand: 'zsh', agentSignal: { kind: 'idle_hint', source: 'none', confidence: 'low', updatedAt: 0 } }),
      makeTerminalViewItem({ ...sessions[4]!, lastActivityAt: 50_000, unreadAttention: true, agentSignal: { kind: 'idle_hint', source: 'hook', confidence: 'high', updatedAt: 50_000 } }),
    ]
    const harness = createHarness({
      locale: 'zh-CN', nodes: [{ id: 'local', kind: 'local', hostname: 'local', online: true }, { id: 'code2', kind: 'byom', hostname: 'code2', online: true }],
      docs: makeScreenDocs(sessions, {
        attentionCount: 0, attentionTone: 'neutral', hasWorking: true,
        items: [
          { id: 't-work-1', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
          { id: 't-work-2', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
          { id: 't-work-3', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
          { id: 't-idle-1', processState: 'running', signalKind: 'idle_hint', unreadAttention: false, attachedClients: 0 },
          { id: 't-done-1', processState: 'running', signalKind: 'idle_hint', unreadAttention: true, attachedClients: 0 },
        ],
      }),
      onAction: async (id) => id === 'list' ? { items: runtimeItems } : { ok: true },
    })
    await withDetachedSlots(['', ''], async ([sidebarSlot, toolbarSlot]) => {
      await withMountedTerminal(
        makeWorkspaceEl({}, { wsOptionsOverride: makeWsOptions({ ticket: 'tkt-no-reorder' }).wsOptionsOverride, xtermCtors: createFakeXtermCtors().ctors }),
        harness,
        async ({ container }) => {
          await actFlush(10)
          assert.deepEqual([...sidebarSlot!.querySelectorAll('.helmx-working-set-section')].map((el) => el.getAttribute('data-group-key')), ['status:running', 'status:unread', 'status:idle'])
          assert.deepEqual([...container.querySelectorAll('.term-overview-section')].map((el) => el.getAttribute('data-group-key')), ['status:running', 'status:unread', 'status:idle'])
          const sbRun = () => [...sidebarSlot!.querySelectorAll('.helmx-working-set-section[data-group-key="status:running"] [data-terminal-row-id]')].map((el) => el.getAttribute('data-terminal-row-id'))
          const ovRun = () => [...container.querySelectorAll('.term-overview-section[data-group-key="status:running"] [data-testid="terminal-overview-card"]')].map((el) => el.getAttribute('data-terminal-id'))
          assert.deepEqual([sbRun(), ovRun()], [['t-work-3', 't-work-2', 't-work-1'], ['t-work-3', 't-work-2', 't-work-1']])
          const idleCard = mustQuery(container, '.term-overview-section[data-group-key="status:idle"] [data-terminal-id="t-idle-1"]')
          assert.ok(idleCard.classList.contains('helmx-triage-card-quiet') && idleCard.querySelector('.helmx-status-light') === null)
          await actClick(mustQuery<HTMLButtonElement>(sidebarSlot!, '[data-terminal-row-id="t-work-1"] .helmx-working-set-row-open'), 10)
          assert.deepEqual([sbRun(), ovRun()], [['t-work-3', 't-work-2', 't-work-1'], ['t-work-3', 't-work-2', 't-work-1']])
          assert.equal(harness.uiStore.get({ owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'recent-terminal-opened-at' }), undefined)
          await actClick(mustQuery<HTMLButtonElement>(container, '[data-terminal-id="t-work-1"] .helmx-triage-card-open'), 10)
          assert.deepEqual([ovRun(), sbRun()], [['t-work-3', 't-work-2', 't-work-1'], ['t-work-3', 't-work-2', 't-work-1']])
          assert.equal(sidebarSlot!.querySelectorAll('.term-sidebar-row-meta-sep').length, 0)
          const remoteRowMeta = mustQuery(sidebarSlot!, '[data-terminal-row-id="t-work-1"] .helmx-working-set-row-meta-text')
          const metaLen = remoteRowMeta.querySelectorAll('.term-sidebar-meta-item').length
          assert.ok(metaLen >= 1 && metaLen <= 2 && !(remoteRowMeta.textContent ?? '').trim().endsWith('·'))
          for (const [filterId, expectedIds] of [
            ['terminal-overview-filter-running', ['t-work-3', 't-work-2', 't-work-1']],
            ['terminal-overview-filter-unread', ['t-done-1']],
            ['terminal-overview-filter-idle', ['t-idle-1']],
          ] as const) {
            await clickTestId(toolbarSlot!, filterId)
            assert.deepEqual([...container.querySelectorAll('[data-testid="terminal-overview-card"]')].map((el) => el.getAttribute('data-terminal-id')), [...expectedIds])
          }
        },
        { hosted: true, multiDocHosted: true, sidebarSlot: sidebarSlot!, toolbarSlot: toolbarSlot! },
      )
    })
  })

  test('TerminalViewport claims host Mod+I focus-composer shortcut on matching active panel and gates inactive/blocked/split states', async () => {
    const { ctors, tracker, sockets, wsOptionsOverride } = makeViewportFixture({ ticket: 'tkt-mod-i' })
    const terminal = makeTerminalViewItem({ id: 'term-mod-i', title: 'shell @ mod-i' })
    const fire = (panel: 'primary' | 'split') => {
      const ev = new CustomEvent('helmx:shortcut', { detail: { action: 'focus-composer', panel }, cancelable: true })
      act(() => { window.dispatchEvent(ev) })
      return ev
    }
    const wrap = (panel: 'primary' | 'split', props: Partial<React.ComponentProps<typeof TerminalViewport>> = {}) =>
      React.createElement('div', { 'data-helmx-panel': panel }, React.createElement(TerminalViewport, { terminal, active: true, wsOptionsOverride, xtermCtors: ctors, ...props }))
    await withMountedTerminal(wrap('primary'), createHarness({ locale: 'zh-CN', theme: 'dark' }), async ({ rerender }) => {
      await actFlush(10); await openWs(sockets[0]!)
      const liveTerm = tracker.terminals.at(-1)!
      const initFocus = liveTerm.focusCount
      assert.ok(!fire('split').defaultPrevented && liveTerm.focusCount === initFocus)
      assert.ok(fire('primary').defaultPrevented && liveTerm.focusCount === initFocus + 1)
      await rerender(wrap('primary', { autoFocusBlocked: true }))
      assert.ok(!fire('primary').defaultPrevented && liveTerm.focusCount === initFocus + 1)
      await rerender(wrap('primary', { active: false }))
      assert.ok(!fire('primary').defaultPrevented && liveTerm.focusCount === initFocus + 1)
      await rerender(wrap('split', { compact: true })); await actFlush(10)
      const splitTerm = tracker.terminals.at(-1)!
      const splitBefore = splitTerm.focusCount
      assert.ok(fire('split').defaultPrevented && splitTerm.focusCount === splitBefore + 1)
    })
  })

  test('TerminalWorkspaceScreen hosted sidebar hydrates list on active terminal tabs, deduplicates KeepAlive tabs, and preserves monotonic WS lastActivityAt', async () => {
    const now = Date.now(), twelveHoursAgo = now - 12 * 3600_000, recentActivity = now - 5_000, fresherWsActivity = now - 1_000
    const sessions = [
      makeTerminalSession({ id: 't-active', nodeId: 'code2', cwd: '/work/action-dock', title: 'Agy (action-dock)', presetId: 'agy', createdAt: now - 30_000 }),
      makeTerminalSession({ id: 't-other', nodeId: 'code2', cwd: '/work/helm', title: 'Agy #3 (helm)', presetId: 'agy', createdAt: twelveHoursAgo }),
    ]
    let listCallCount = 0, listResponseLastActivity = recentActivity
    const harness = createHarness({
      locale: 'zh-CN', nodes: [{ id: 'local', hostname: 'local', online: true }, { id: 'code2', hostname: 'code2', online: true }],
      docs: makeScreenDocs(sessions, {
        attentionCount: 0, attentionTone: 'neutral', hasWorking: false,
        terminals: sessions.map((s) => ({ id: s.id, processState: 'running', signalKind: 'idle_hint', unreadAttention: false, attachedClients: s.id === 't-active' ? 1 : 0, statusTone: null })),
      }),
      onAction: async (actionId) => {
        if (actionId !== 'list') return { ok: true }
        listCallCount += 1
        return {
          items: [
            makeTerminalViewItem({ ...sessions[0]!, lastActivityAt: now - 10_000, nodeOnline: true }),
            makeTerminalViewItem({ ...sessions[1]!, lastActivityAt: listResponseLastActivity, foregroundCommand: 'agy', nodeOnline: true }),
          ],
        }
      },
    })
    const offlineWs = { fetchTicket: async () => { throw new Error('offline-test') }, reconnect: false }
    await withDetachedSlots([''], async ([sidebarSlot]) => {
      await withMountedTerminal(makeWorkspaceEl({ id: 't-active' }, { wsOptionsOverride: offlineWs, xtermCtors: createFakeXtermCtors().ctors }), harness, async () => {
        await actFlush(20)
        assert.equal(listCallCount, 1)
        const otherRow = mustQuery(sidebarSlot!, '[data-terminal-row-id="t-other"]')
        assertTextMatches(otherRow.textContent ?? '', ['刚刚'], ['12 小时前'])
        const rowIds = () => [...sidebarSlot!.querySelectorAll('[data-terminal-row-id]')].map((el) => el.getAttribute('data-terminal-row-id'))
        assert.deepEqual(rowIds(), ['t-active', 't-other'])
        const runtime = getTerminalScreenRuntime(harness.hostPort)
        await act(async () => { runtime.update({ id: 't-other', processState: 'running', lastActivityAt: fresherWsActivity }) })
        assert.deepEqual(rowIds(), ['t-active', 't-other'])
        listResponseLastActivity = twelveHoursAgo + 60_000
        await act(async () => { await runtime.hydrate({ callAction: harness.ctx.callAction }, { force: true }) })
        assert.equal(listCallCount, 2)
        assert.ok((mustQuery(sidebarSlot!, '[data-terminal-row-id="t-other"]').textContent ?? '').includes('刚刚'))
      }, { hosted: true, active: true, multiDocHosted: true, sidebarSlot: sidebarSlot! })
      const beforeHidden = listCallCount
      await withMountedTerminal(makeWorkspaceEl({ id: 't-other' }, { wsOptionsOverride: offlineWs, xtermCtors: createFakeXtermCtors().ctors }), harness, async () => {
        await actFlush(20); assert.equal(listCallCount, beforeHidden)
      }, { hosted: true, active: false, multiDocHosted: true, sidebarSlot: null })
    })
  })
})

// ---------------------------------------------------------------------------
// Native Windows (psmux) backend guidance & cross-OS path helpers (Wave 2C)
// ---------------------------------------------------------------------------

describe('builtin:terminal Windows psmux backend guidance, install prompt, and cross-OS path helpers', () => {
  const WIN_NODE = { id: 'win-dev', kind: 'byom' as const, online: true, hostname: 'lx', platform: 'win32' }
  const POSIX_NODE = { id: 'posix-dev', kind: 'byom' as const, online: true, hostname: 'dev', platform: 'linux' }
  const PRESETS = types.parsePresetsDoc({ items: [] })

  const makeProbe = (nodeId: string, capabilities: Record<string, unknown>, presets: unknown[] = [{ id: 'shell', name: 'Shell', available: true, builtin: true }]) => ({
    nodeId, online: true,
    capabilities: {
      supportsControlMode: false, supportsExtendedKeys: false, supportsAllowPassthrough: false,
      supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: false,
      installedBinaries: {}, probedAt: Date.now(), ...capabilities,
    },
    presets,
  })
  const psmuxReadyProbe = (nodeId: string) => makeProbe(nodeId, {
    platform: 'win32', supported: true, backend: 'psmux', status: 'ready', available: true,
    version: 'psmux 3.4.0 (bfa1503c 2026-12-14)', arch: 'arm64',
    buildCommit: 'bfa1503cda5f10b87d168af7f51c2f7564447c07', buildDate: '2026-12-14',
    defaultShell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', managedBinDir: 'C:\\Users\\dev\\.helmx-node\\terminal\\bin',
    supportsControlMode: true, supportsSendKeysHexUtf8: true, installedBinaries: { psmux: true, pwsh: true },
  }, [{ id: 'shell', name: 'Shell', available: true, builtin: true }, { id: 'claude', name: 'Claude Code', probeBinary: 'claude', available: false, builtin: true }])

  const psmuxBlockedProbe = (nodeId: string, status: 'missing' | 'incompatible', overrides: Record<string, unknown> = {}) => makeProbe(nodeId, {
    platform: 'win32', supported: true, backend: 'psmux', status, available: false, arch: 'x64',
    defaultShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', managedBinDir: 'C:\\ProgramData\\helmx-node\\terminal\\bin',
    ...(status === 'incompatible'
      ? {
          version: 'psmux 3.4.0 (20aa1d7 2026-11-01)', buildCommit: '20aa1d7c4c2b9e8f7a6d5c4b3a2918273645ef01',
          errorCode: 'terminal_psmux_incompatible',
          errorMessage: "Detected 'psmux 3.4.0 (20aa1d7 2026-11-01)' at 'C:\\tools\\psmux.exe', but builtin:terminal requires psmux >= 3.4.1 or 3.4.0 built from an approved commit (bfa1503).",
          installHint: 'Replace it with an approved build at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe (the file name must stay psmux.exe), then re-run the probe.',
        }
      : {
          errorCode: 'terminal_psmux_unavailable',
          errorMessage: 'psmux was not found on PATH or in the managed directory. builtin:terminal needs psmux >= 3.4.1 or 3.4.0 built from an approved commit.',
          installHint: 'Place an approved psmux.exe at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe (the file name must stay psmux.exe; version and arch go in the parent directory), then re-run the probe.',
        }),
    ...overrides,
  })

  const tmuxMissingProbe = (nodeId: string) => makeProbe(nodeId, {
    platform: 'linux', supported: true, backend: 'tmux', status: 'missing', available: false,
    errorCode: 'terminal_tmux_unavailable', errorMessage: 'tmux (>= 3.0) was not found on PATH. Install tmux (e.g. `apt install tmux` or `brew install tmux`) on the target node.',
  })

  const tmuxReadyProbe = (nodeId: string, presets: unknown[] = [{ id: 'shell', name: 'Shell', available: true, builtin: true }]) => makeProbe(nodeId, {
    platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a',
    supportsControlMode: true, supportsExtendedKeys: true, supportsAllowPassthrough: true, supportsSendKeysHexUtf8: true,
  }, presets)

  test('parseProbeNodeResult projects backend/status/arch/commit/shell/managedBinDir/installHint/error diagnostics for psmux and tmux', async () => {
    const bg = await import('../src/terminal/client/backend-guide.ts')
    const ready = types.parseProbeNodeResult('win-dev', psmuxReadyProbe('win-dev'))
    assert.deepEqual([ready.capabilities.backend, ready.capabilities.status, ready.capabilities.available, ready.capabilities.arch, ready.capabilities.buildCommit, ready.capabilities.buildDate, ready.capabilities.defaultShell, ready.capabilities.managedBinDir, ready.capabilities.installHint, ready.capabilities.errorCode], [
      'psmux', 'ready', true, 'arm64', 'bfa1503cda5f10b87d168af7f51c2f7564447c07', '2026-12-14',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Users\\dev\\.helmx-node\\terminal\\bin', undefined, undefined,
    ])
    const blocked = types.parseProbeNodeResult('win-dev', psmuxBlockedProbe('win-dev', 'incompatible'))
    assert.deepEqual([blocked.capabilities.backend, blocked.capabilities.status, blocked.capabilities.available, blocked.capabilities.errorCode, blocked.capabilities.buildCommit], [
      'psmux', 'incompatible', false, 'terminal_psmux_incompatible', '20aa1d7c4c2b9e8f7a6d5c4b3a2918273645ef01',
    ])
    assert.ok((blocked.capabilities.installHint ?? '').includes('psmux-bfa1503-x64\\psmux.exe') && (blocked.capabilities.errorMessage ?? '').includes('20aa1d7'))
    assert.deepEqual(types.parseProbeNodeResult('n1', null).capabilities, { platform: '', supported: false, backend: 'tmux', status: 'error', available: false })
    const probe = (capabilities: Record<string, unknown>) => types.parseProbeNodeResult('n2', { capabilities, presets: [] })
    const readyCapabilities = { backend: 'tmux', status: 'ready', available: true, supported: true }
    const psmuxCapabilities = { ...readyCapabilities, backend: 'psmux' }
    const bogus = probe({ ...psmuxCapabilities, status: 'weird', supported: undefined })
    assert.equal(bogus.capabilities.backend, 'psmux')
    assert.ok(bogus.capabilities.status === 'error' && !bogus.capabilities.available && bg.isProbeBlocked(bogus) && !bg.isProbeInstallable(bogus))
    for (const status of [undefined, null, 7, '', 'READY', 'ok']) {
      const result = probe({ ...readyCapabilities, status })
      assert.ok(result.capabilities.status === 'error' && !result.capabilities.available && bg.isProbeBlocked(result), `status=${String(status)}`)
    }
    for (const status of ['missing', 'incompatible', 'error'] as const) {
      const result = probe({ ...psmuxCapabilities, status })
      assert.ok(result.capabilities.status === status && !result.capabilities.available && bg.isProbeBlocked(result))
      assert.equal(bg.isProbeInstallable(result), status !== 'error')
    }
    for (const patch of [
      ...['ready', 'missing', 'incompatible', 'error'].map((status) => ({ status, supported: false, version: 'tmux 3.5a', platform: 'freebsd' })),
      { backend: 'psmux', supported: undefined, platform: 'win32' },
      ...['unknown', 'TMUX', 'Psmux', 'tmux.exe', '', null, 7, true, undefined].map((backend) => ({ backend, platform: 'linux', version: 'tmux 3.5a' })),
      { backend: 'weird', status: 'missing', available: false, installHint: 'x' },
    ]) {
      const result = probe({ ...readyCapabilities, ...patch })
      assert.ok(!result.capabilities.supported && result.capabilities.status === 'error' && !result.capabilities.available && bg.isProbeBlocked(result) && !bg.isProbeInstallable(result), JSON.stringify(patch))
      assert.deepEqual((['en', 'zh-CN'] as const).map((locale) => bg.resolveBackendBadgeLabel(result, locale)), ['Platform unsupported', '平台不支持'])
      if (patch.backend !== 'psmux') assert.ok(!bg.resolveIsWindowsNode(undefined, result))
    }
    for (const caps of [readyCapabilities, psmuxCapabilities]) {
      const result = probe(caps)
      assert.ok(result.capabilities.available && !bg.isProbeBlocked(result))
      assert.equal(result.capabilities.backend, caps.backend)
    }
    assert.equal(bg.resolveBackendBadgeLabel({ capabilities: { ...probe(readyCapabilities).capabilities, supported: false } }, 'en'), 'Platform unsupported')
  })

  test('normalizeWorkspaceCwd / terminalFolderName / terminalParentAndFolder keep POSIX backslashes literal and treat Windows drive & UNC roots as directories', async () => {
    const bg = await import('../src/terminal/terminal-paths.ts')
    for (const [input, expected] of [
      ['  /work/app/', '/work/app'], ['/work/app///', '/work/app'], ['/', '/'], ['proj\\', 'proj\\'], ['/work/proj\\', '/work/proj\\'],
      ['C:\\Users\\dev\\repo\\', 'C:\\Users\\dev\\repo'], ['C:/Users/dev/repo/', 'C:/Users/dev/repo'], ['C:\\', 'C:\\'],
      ['C:\\\\\\', 'C:\\'], ['C:/', 'C:\\'], ['C:/Users/dev/repo', 'C:/Users/dev/repo'],
      ['\\\\srv\\share\\sub\\', '\\\\srv\\share\\sub'], ['\\\\srv\\share\\', '\\\\srv\\share\\'], ['\\\\srv\\share\\\\', '\\\\srv\\share\\'],
      ['//server/share/', '//server/share'], ['\\\\srv/share/', '\\\\srv/share'], ['C:', 'C:'],
    ] as const) assert.equal(bg.normalizeWorkspaceCwd(input), expected)
    for (const [input, expected] of [
      ['/work/proj\\', 'proj\\'], ['/work/app/', 'app'], ['C:\\Users\\dev\\repo', 'repo'], ['C:\\', 'C:\\'],
      ['\\\\srv\\share\\sub', 'sub'], ['\\\\srv\\share\\', 'share'], ['//server/share/', 'share'], ['\\\\srv/share/', 'share'],
    ] as const) assert.equal(bg.terminalFolderName(input), expected)
    for (const [input, expected] of [
      ['/work/app-a/web/', 'app-a/web'], ['C:\\Users\\dev\\repo', 'dev\\repo'], ['C:\\Users', 'C:\\Users'],
      ['\\\\srv\\share\\sub', 'share\\sub'], ['\\\\srv\\share\\', 'srv\\share'], ['//server/share/sub', 'share/sub'],
    ] as const) assert.equal(bg.terminalParentAndFolder(input), expected)
  })

  test('buildProjectWorkspaceSuggestions labels Windows drive and UNC project chips with parent\\folder and dedupes trailing separators', () => {
    const chips = types.buildProjectWorkspaceSuggestions({
      activeNodeId: 'win-dev',
      serverItems: [
        { nodeId: 'win-dev', cwd: 'C:\\work\\app-a\\web', folder: 'web', sources: ['profile'], lastUsedAt: 300, activeTerminalCount: 0 },
        { nodeId: 'win-dev', cwd: 'C:\\work\\app-b\\web\\', folder: 'web', sources: ['terminal'], lastUsedAt: 200, activeTerminalCount: 1 },
        { nodeId: 'win-dev', cwd: 'C:\\src\\trainer', folder: 'trainer', sources: ['profile'], lastUsedAt: 100, activeTerminalCount: 0 },
        { nodeId: 'win-dev', cwd: '\\\\srv\\share\\svc\\', folder: 'svc', sources: ['terminal'], lastUsedAt: 50, activeTerminalCount: 0 },
      ],
      recentCwds: { 'win-dev': ['C:\\work\\app-a\\web\\'] },
      nodeNames: new Map([['win-dev', 'lx']]),
    })
    assert.deepEqual(chips.map((c) => ({ cwd: c.cwd, label: c.label })), [
      { cwd: 'C:\\work\\app-a\\web', label: 'app-a\\web' }, { cwd: 'C:\\work\\app-b\\web', label: 'app-b\\web' },
      { cwd: 'C:\\src\\trainer', label: 'trainer' }, { cwd: '\\\\srv\\share\\svc', label: 'svc' },
    ])
  })

  test('CLIENT_INTERACTIVE_SHELLS + normalizeProcessScope strip .exe/.cmd/.bat and both separators (pwsh.exe, claude.cmd, codex.CMD) so Windows foreground processes hit process-scoped shortcuts', async () => {
    const { CLIENT_INTERACTIVE_SHELLS, normalizeProcessScope, resolveTerminalProcessContext } = await import('../src/terminal/client/keybindings.ts')
    for (const s of ['pwsh', 'powershell', 'cmd', 'bash', 'zsh']) assert.ok(CLIENT_INTERACTIVE_SHELLS.has(s))
    for (const [raw, expected] of [
      ['C:\\Program Files\\PowerShell\\7\\pwsh.EXE', 'pwsh'], ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'powershell'],
      ['C:\\Windows\\system32\\cmd.exe', 'cmd'], ['C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd', 'claude'],
      ['/usr/local/bin/codex.CMD', 'codex'], ['%APPDATA%\\npm\\agy.BAT', 'agy'], ['-zsh', 'zsh'], ['/bin/zsh', 'zsh'],
      ['  ', ''], [undefined, ''], ['.exe', ''], ['weird name', ''],
    ] as const) assert.equal(normalizeProcessScope(raw), expected)
    for (const shellExe of ['pwsh.exe', 'powershell.exe', 'cmd.exe', 'C:\\Windows\\system32\\cmd.EXE']) {
      assert.deepEqual(resolveTerminalProcessContext({ activePresetId: 'shell', foregroundCommand: shellExe }), { mode: 'auto', detectedProcess: 'shell', effectiveProcess: 'shell', activeScopes: ['shell'] })
    }
    assert.deepEqual(resolveTerminalProcessContext({ activePresetId: 'claude', foregroundCommand: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd' }).activeScopes, ['claude'])
    assert.deepEqual(resolveTerminalProcessContext({ activePresetId: 'shell', foregroundCommand: 'C:\\tools\\codex.CMD' }).activeScopes, ['codex'])
    assert.equal(normalizeProcessScope('pwsh'), normalizeProcessScope('pwsh.exe'))
  })

  test('CreateTerminalDialog shows Windows psmux ready state (backend, version, commit bfa1503, default shell basename, arch, win32) and the Windows cwd placeholder', async () => {
    const readyNodes = [{ ...WIN_NODE, id: 'win-psmux-ready' }, POSIX_NODE]
    await mountCreateDrawer(
      { nodes: readyNodes, presets: PRESETS, initialNodeId: 'win-psmux-ready', initialCwd: 'C:\\workspace\\demo' },
      createHarness({ locale: 'zh-CN', nodes: readyNodes, onAction: async (id, inp) => id === 'probe_node' ? psmuxReadyProbe(((inp ?? {}) as { nodeId?: string }).nodeId ?? 'win-psmux-ready') : id === 'recent_workspaces' ? { items: [] } : { ok: true } }),
      ({ container }) => {
        const text = container.textContent ?? ''
        assertTextMatches(byTestId(container, 'terminal-backend-badges').textContent ?? '', ['psmux 3.4.0', 'Commit bfa1503', 'pwsh.exe', 'arm64', 'win32'], ['bfa1503cda5f10b87d168af7f51c2f7564447c07'])
        assertTextMatches(text, ['须为绝对盘符路径', 'psmux 不会解析相对路径'], ['终端后端不可用'])
        assert.ok(!hasTestId(container, 'terminal-backend-install-actions') && !EMOJI_RE.test(text) && !mustButtonByText(container, '创建').disabled)
        assert.equal(mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]').getAttribute('placeholder'), 'C:\\workspace\\project')
      },
    )
  })

  test('CreateTerminalDialog blocks Windows psmux missing/incompatible: Create disabled, Ask assistant opens node-bound standby with exact install guide, Copy writes the same guide', async () => {
    const { buildBackendInstallPrompt } = await import('../src/terminal/client/backend-guide.ts')
    const missingId = 'win-psmux-missing'
    const missingHarness = createHarness({ locale: 'zh-CN', onAction: async (id, inp) => id === 'probe_node' ? psmuxBlockedProbe(((inp ?? {}) as { nodeId?: string }).nodeId ?? missingId, 'missing') : { ok: true } })
    const copiedTexts: string[] = []
    const restoreClip = patchDescriptors([[navigator, 'clipboard', { value: { writeText: async (t: string) => { copiedTexts.push(t) } }, configurable: true }]])
    try {
      await mountCreateDrawer({ nodes: [{ ...WIN_NODE, id: missingId }], presets: PRESETS, initialNodeId: missingId, initialCwd: 'C:\\workspace\\demo' }, missingHarness, async ({ container }) => {
        const text = container.textContent ?? ''
        byTestId(container, 'terminal-backend-blocked')
        assertTextMatches(text, ['终端后端不可用', '需要在该 Windows 节点上安装白名单 psmux 构建', 'psmux was not found on PATH or in the managed directory', 'Place an approved psmux.exe at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe', '未安装', 'x64'])
        assert.ok(!EMOJI_RE.test(text) && mustButtonByText(container, '创建').disabled)
        const actions = byTestId(container, 'terminal-backend-install-actions')
        const askBtn = mustButtonByText(actions, '让助理安装'), copyBtn = mustButtonByText(actions, '复制安装指引')
        assert.ok(askBtn.tagName === 'BUTTON' && copyBtn.tagName === 'BUTTON' && askBtn.querySelector('svg') !== null)
        await actClick(askBtn)
        const expectedPrompt = buildBackendInstallPrompt(types.parseProbeNodeResult(missingId, psmuxBlockedProbe(missingId, 'missing')))
        assert.deepEqual(missingHarness.standbyCalls, [{ profileId: 'assistant', options: { split: true, nodeId: missingId, appendText: expectedPrompt, dedupeToken: `terminal-install:${missingId}:psmux:missing` } }])
        assertTextMatches(expectedPrompt, [
          `node "${missingId}"`, 'status: missing', 'C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe',
          'The file name MUST stay "psmux.exe"', 'bfa1503cda5f10b87d168af7f51c2f7564447c07',
          'cargo install --git https://github.com/psmux/psmux.git --rev bfa1503cda5f10b87d168af7f51c2f7564447c07',
          'psmux >= 3.4.1', `helmx terminal probe --node-id ${missingId} --refresh`, 'psmux was not found on PATH',
          'NO official download for this approved build and NO pinned SHA256 manifest',
          'Do NOT install the upstream v3.4.0 release assets, winget or scoop packages', '20aa1d7',
          'git checkout bfa1503cda5f10b87d168af7f51c2f7564447c07', 'git rev-parse HEAD',
          'Get-FileHash -Algorithm SHA256', 'informational only', 'verify the download against that published hash',
        ], ['releases/download'])
        assert.equal(/\b[0-9a-f]{64}\b/i.test(expectedPrompt), false)
        await actClick(copyBtn, 10)
        assert.deepEqual(copiedTexts, [expectedPrompt])
        assert.ok((actions.textContent ?? '').includes('已复制安装指引'))
      })
    } finally { restoreClip() }
    const incId = 'win-psmux-incompatible'
    const incHarness = createHarness({ locale: 'en', onAction: async (id, inp) => id === 'probe_node' ? psmuxBlockedProbe(((inp ?? {}) as { nodeId?: string }).nodeId ?? incId, 'incompatible') : { ok: true } })
    await mountCreateDrawer({ nodes: [{ ...WIN_NODE, id: incId }], presets: PRESETS, initialNodeId: incId, initialCwd: 'C:\\workspace\\demo' }, incHarness, async ({ container }) => {
      assertTextMatches(container.textContent ?? '', ['Terminal backend unavailable', 'version not approved', 'psmux 3.4.0', 'Commit 20aa1d7', 'requires psmux >= 3.4.1 or 3.4.0 built from an approved commit'])
      assert.equal(mustButtonByText(container, 'Create').disabled, true)
      await actClick(mustButtonByText(byTestId(container, 'terminal-backend-install-actions'), 'Ask assistant to install'))
      assert.ok(incHarness.standbyCalls.length === 1 && incHarness.standbyCalls[0]!.profileId === 'assistant')
      const opts = incHarness.standbyCalls[0]!.options as { split?: boolean; nodeId?: string; appendText: string; dedupeToken?: string }
      assert.deepEqual([opts.split, opts.nodeId, opts.dedupeToken], [true, incId, `terminal-install:${incId}:psmux:incompatible`])
      assertTextMatches(opts.appendText, [
        'status: incompatible (detected "psmux 3.4.0 (20aa1d7 2026-11-01)")',
        "Detected 'psmux 3.4.0 (20aa1d7 2026-11-01)' at 'C:\\tools\\psmux.exe'",
        'Replace it with an approved build at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe',
        `helmx terminal probe --node-id ${incId} --refresh`,
      ])
    })
  })

  test('CreateTerminalDialog blocks POSIX tmux missing with the tmux >= 3.0 guide and the POSIX cwd placeholder; unsupported platforms never offer install actions', async () => {
    const missingId = 'posix-tmux-missing'
    const harness = createHarness({ locale: 'zh-CN', onAction: async (id, inp) => id === 'probe_node' ? tmuxMissingProbe(((inp ?? {}) as { nodeId?: string }).nodeId ?? missingId) : { ok: true } })
    await mountCreateDrawer({ nodes: [{ ...POSIX_NODE, id: missingId }], presets: PRESETS, initialNodeId: missingId, initialCwd: '/workspace/demo' }, harness, async ({ container }) => {
      byTestId(container, 'terminal-backend-blocked')
      assertTextMatches(container.textContent ?? '', ['需要在该节点上安装 tmux >= 3.0', 'tmux (>= 3.0) was not found on PATH', '未安装', '节点上的绝对路径，目录必须已存在'], ['psmux'])
      assert.ok(mustButtonByText(container, '创建').disabled && mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]').getAttribute('placeholder') === '/path/to/workspace')
      await actClick(mustButtonByText(byTestId(container, 'terminal-backend-install-actions'), '让助理安装'))
      const opts = harness.standbyCalls[0]!.options as { split?: boolean; nodeId?: string; appendText: string; dedupeToken?: string }
      assert.deepEqual([opts.split, opts.nodeId, opts.dedupeToken], [true, missingId, `terminal-install:${missingId}:tmux:missing`])
      assertTextMatches(opts.appendText, [`Install tmux for Helmx builtin:terminal on node "${missingId}" (POSIX).`, 'tmux >= 3.0', 'sudo apt update && sudo apt install -y tmux', 'brew install tmux', 'sudo dnf install -y tmux', `helmx terminal probe --node-id ${missingId} --refresh`])
    })
    const nonInstallableCases = [
      {
        node: { ...POSIX_NODE, id: 'posix-unsupported', platform: 'freebsd' }, cwd: '/workspace/demo',
        probe: makeProbe('posix-unsupported', { platform: 'freebsd', supported: false, backend: 'tmux', status: 'error', available: false, errorCode: 'terminal_platform_unsupported', errorMessage: 'Platform freebsd is not supported.', installHint: 'STRAY-HINT: install something' }, []),
        present: ['Platform unsupported', 'Platform freebsd is not supported.'], absent: ['Install tmux >= 3.0 on this node', 'Install an approved psmux build', 'STRAY-HINT'],
      },
      {
        node: { ...POSIX_NODE, id: 'posix-unsupported-ready', platform: 'freebsd' }, cwd: '/workspace/demo',
        probe: makeProbe('posix-unsupported-ready', { platform: 'freebsd', supported: false, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a', arch: 'x64', buildCommit: 'deadbeefdeadbeef', defaultShell: '/bin/tcsh', errorCode: 'terminal_platform_unsupported', errorMessage: 'Platform freebsd is not supported.', supportsControlMode: true, supportsExtendedKeys: true, supportsAllowPassthrough: true, supportsSendKeysHexUtf8: true, installedBinaries: { tmux: true } }),
        present: ['Platform freebsd is not supported.'], absent: [],
        badgePresent: ['Platform unsupported'], badgeAbsent: ['tmux ready', 'tmux 3.5a', 'deadbeef', 'tcsh'],
      },
      {
        node: { ...WIN_NODE, id: 'win-unknown-backend' }, cwd: 'C:\\workspace\\demo',
        probe: makeProbe('win-unknown-backend', { platform: 'win32', supported: true, backend: 'psmux-v2', status: 'ready', available: true, version: 'psmux-v2 9.9.9', arch: 'x64', defaultShell: 'pwsh.exe', buildCommit: 'deadbeefdeadbeef', installHint: 'STRAY-HINT', supportsControlMode: true, supportsExtendedKeys: true, supportsAllowPassthrough: true, supportsSendKeysHexUtf8: true }),
        present: ['Platform unsupported'], absent: ['tmux ready', 'psmux ready', 'psmux-v2 9.9.9', 'STRAY-HINT'],
      },
      {
        node: { ...WIN_NODE, id: 'win-probe-failed' }, cwd: 'C:\\workspace\\demo',
        probe: makeProbe('win-probe-failed', { platform: 'win32', supported: true, backend: 'psmux', status: 'error', available: false, arch: 'x64', managedBinDir: 'C:\\ProgramData\\helmx-node\\terminal\\bin', errorCode: 'terminal_probe_failed', errorMessage: "Windows terminal probe found psmux at 'C:\\tools\\psmux.exe' but did not report dataDir, configPath and a default PowerShell.", installHint: 'STRAY-HINT' }, []),
        present: ['Terminal backend unavailable', 'probe failed', 'did not report dataDir, configPath and a default PowerShell'], absent: ['Install an approved psmux build on this Windows node', 'STRAY-HINT'],
      },
    ]
    for (const c of nonInstallableCases) {
      const h = createHarness({ locale: 'en', onAction: async (id) => id === 'probe_node' ? c.probe : { ok: true } })
      await mountCreateDrawer({ nodes: [c.node], presets: PRESETS, initialNodeId: c.node.id, initialCwd: c.cwd }, h, ({ container }) => {
        assertTextMatches(container.textContent ?? '', c.present, c.absent)
        if (c.badgePresent || c.badgeAbsent) assertTextMatches(byTestId(container, 'terminal-backend-badges').textContent ?? '', c.badgePresent ?? [], c.badgeAbsent ?? [])
        assert.ok(mustButtonByText(container, 'Create').disabled && !hasTestId(container, 'terminal-backend-install-actions') && h.standbyCalls.length === 0)
        mustButtonByText(container, 'Re-probe')
      })
    }
  })

  test('CreateTerminalDialog switches cwd placeholder and hint between Windows and POSIX nodes when the selection changes', async () => {
    let current = 'win-switch'
    const nodes = [{ ...WIN_NODE, id: 'win-switch' }, { ...POSIX_NODE, id: 'posix-switch' }]
    await mountCreateDrawer(
      { nodes, presets: PRESETS, initialNodeId: 'win-switch', initialCwd: '' },
      createHarness({ locale: 'en', onAction: async (id, inp) => id !== 'probe_node' ? { ok: true } : (((inp ?? {}) as { nodeId?: string }).nodeId ?? current).startsWith('win-') ? psmuxReadyProbe('win-switch') : tmuxReadyProbe('posix-switch') }),
      async ({ container }) => {
        const placeholder = () => mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]').getAttribute('placeholder')
        assert.ok(placeholder() === 'C:\\workspace\\project' && (container.textContent ?? '').includes('psmux 3.4.0'))
        await actClick(mustQuery<HTMLButtonElement>(container, '[role="combobox"]'))
        const posixOpt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes('posix-switch'))
        assert.ok(posixOpt !== undefined)
        await actClick(posixOpt, 10); current = 'posix-switch'; await actFlush(10)
        assert.equal(placeholder(), '/path/to/workspace')
        assertTextMatches(container.textContent ?? '', ['Absolute path on the node; the directory must already exist.', 'tmux 3.5a'], ['psmux'])
      },
    )
  })

  test('NodeTerminalsSection renders psmux ready / missing / incompatible states with install actions bound to the node', async () => {
    const cases: Array<{
      nodeId: string; locale: 'zh-CN' | 'en'; isLocal?: boolean; probe: ReturnType<typeof makeProbe>
      newBtnLabel?: string; newBtnDisabled?: boolean; hasInstallActions: boolean
      present?: string[]; absent?: string[]; badgePresent?: string[]; badgeAbsent?: string[]; checkAsk?: boolean
    }> = [
      {
        nodeId: 'win-slot-ready', locale: 'zh-CN', probe: psmuxReadyProbe('win-slot-ready'),
        newBtnLabel: '在此节点新建终端', newBtnDisabled: false, hasInstallActions: false,
        present: ['pwsh'], absent: ['claude'], badgePresent: ['psmux 3.4.0', 'Commit bfa1503', 'pwsh.exe'], badgeAbsent: ['win32'],
      },
      {
        nodeId: 'win-slot-missing', locale: 'zh-CN', probe: psmuxBlockedProbe('win-slot-missing', 'missing'),
        newBtnLabel: '在此节点新建终端', newBtnDisabled: true, hasInstallActions: true, checkAsk: true,
        present: ['未安装', 'psmux was not found on PATH', 'Place an approved psmux.exe at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe'],
      },
      {
        nodeId: 'win-slot-incompatible', locale: 'en', isLocal: true, probe: psmuxBlockedProbe('win-slot-incompatible', 'incompatible'),
        newBtnLabel: 'New Terminal Here', newBtnDisabled: true, hasInstallActions: true,
        present: ['version not approved', 'Commit 20aa1d7', 'requires psmux >= 3.4.1 or 3.4.0 built from an approved commit'],
      },
      {
        nodeId: 'posix-slot-ready', locale: 'zh-CN', probe: tmuxReadyProbe('posix-slot-ready', []),
        hasInstallActions: false, badgePresent: ['tmux 3.5a'],
      },
      {
        nodeId: 'win-x86-unsupported', locale: 'en', isLocal: true,
        probe: makeProbe('win-x86-unsupported', { platform: 'win32', supported: false, backend: 'psmux', status: 'error', available: false, arch: 'x86', errorCode: 'terminal_platform_unsupported', errorMessage: "Unsupported or unknown Windows architecture 'x86': builtin:terminal only supports AMD64 (x64) and ARM64 (arm64) nodes.", installHint: 'STRAY-HINT' }, []),
        newBtnLabel: 'New Terminal Here', newBtnDisabled: true, hasInstallActions: false,
        present: ['Platform unsupported', "Unsupported or unknown Windows architecture 'x86'"], absent: ['STRAY-HINT'],
      },
    ]
    for (const c of cases) {
      const h = createHarness({ locale: c.locale, onAction: async (id) => id === 'probe_node' ? c.probe : { ok: true } })
      await withMountedTerminal(
        React.createElement(NodeTerminalsSection, { nodeId: c.nodeId, isLocal: c.isLocal ?? false, isOnline: true, isNew: false }),
        h,
        async ({ container }) => {
          await actFlush(10)
          const text = container.textContent ?? ''
          assert.equal(EMOJI_RE.test(text), false)
          if (c.present || c.absent) assertTextMatches(text, c.present ?? [], c.absent ?? [])
          if (c.badgePresent || c.badgeAbsent) assertTextMatches(byTestId(container, 'terminal-backend-badges').textContent ?? '', c.badgePresent ?? [], c.badgeAbsent ?? [])
          if (c.newBtnLabel) assert.equal(mustButtonByText(container, c.newBtnLabel).disabled, c.newBtnDisabled)
          assert.equal(hasTestId(container, 'terminal-backend-install-actions'), c.hasInstallActions)
          if (c.checkAsk) {
            const actions = byTestId(container, 'terminal-backend-install-actions')
            mustButtonByText(actions, '复制安装指引')
            await actClick(mustButtonByText(actions, '让助理安装'))
            assert.equal(h.standbyCalls.length, 1)
            const opts = h.standbyCalls[0]!.options as { split?: boolean; nodeId?: string; appendText: string; dedupeToken?: string }
            assert.deepEqual([opts.split, opts.nodeId, opts.dedupeToken], [true, c.nodeId, `terminal-install:${c.nodeId}:psmux:missing`])
            assertTextMatches(opts.appendText, [`node "${c.nodeId}"`, 'psmux-bfa1503-x64\\psmux.exe', `helmx terminal probe --node-id ${c.nodeId} --refresh`])
          } else {
            assert.equal(h.standbyCalls.length, 0)
          }
        },
      )
    }
  })
})
