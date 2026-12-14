/**
 * Happy-DOM & plugin-build verification tests for `builtin:terminal` frontend:
 * 1. `@helmx/plugin-build` containment + CSS policy + `:where([data-plugin-id="builtin:terminal"])` bundle test;
 * 2. `TerminalWsClient` ticket exchange, auth first-frame, reset/binary/status/runtime, input lock,
 *    seq-gap resync trigger, exponential reconnect backoff, and `4009` stop handling;
 * 3. `XtermManager` single-lease WebGL handoff, `<Activity mode="hidden">` 0x0 ResizeObserver guard,
 *    80ms debounced resize, Light/Dark canvas theme sync, buffer text extraction, and clean dispose;
 * 4. `TerminalViewport`, `TextSelectionOverlay` (Select All / Copy / Ask Helmx), `MobileControls`,
 *    and `MobileVirtualKeyboard` interactions;
 * 5. `CreateTerminalDrawer` & `PresetManagerDrawer` (probe_node, `<DirectoryInput>`, Radix `<Select>`, CRUD);
 * 6. `TerminalWorkspaceScreen`, `TerminalWorkbenchPanel`, `NodeTerminalsSection`, and `TerminalSettingsPanel`.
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
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { waitFor } from '@helmx/test-kit'
import { buildPluginClientBundleDir } from '@helmx/plugin-build'
import type { ConversationSummary, NodeInfo, PluginSummary } from '@helmx/protocol/browser'
import { KeepAliveBoundary, type ScreenTabMetaUpdate } from '@helmx/ui'
import {
  FakeTerminal,
  FakeTerminalWs as FakeWebSocket,
  actClick,
  actFlush,
  actKey,
  actType,
  createFakeXtermAddonConstructors as createFakeXtermCtors,
  createTerminalHostPort as createHarness,
  makeKeybindingItem,
  makeTerminalSession,
  makeTerminalViewItem,
  makeTouchEvent,
  makeWsOptions,
  mountTerminalTestUi as mountInHost,
  mustQuery,
  registerTerminalCssStub,
  setNativeControlValue,
  stubMatchMedia,
  stubResizeObserver,
  withMountedTerminal,
} from './helpers/terminal-test-harness.js'

registerTerminalCssStub()

const {
  TERMINAL_PLUGIN_ID,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  parsePresetsDoc,
  parseProbeNodeResult,
  parseSessionsDoc,
  parseSummaryDoc,
  resolveTerminalStatusPresentation,
} = await import('../src/terminal/client/types.ts')
const {
  computeTerminalStatusCounts,
  resolveTerminalStatusBucket,
} = await import('../src/terminal/client/list-model.ts')
const {
  TERMINAL_TICKET_ENDPOINT,
  TERMINAL_WS_PATH,
  TerminalWsClient,
} = await import('../src/terminal/client/ws-client.ts')
const {
  DEFAULT_DESKTOP_MAX_WEBGL_LEASES,
  DEFAULT_MOBILE_MAX_WEBGL_LEASES,
  LIGHT_MODE_MINIMUM_CONTRAST_RATIO,
  MOBILE_HEIGHT_SETTLE_MS,
  REMOTE_REPORT_DEBOUNCE_MS,
  TERMINAL_DARK_THEME,
  TERMINAL_LIGHT_THEME,
  XtermManager,
  buildXtermTheme,
  captureHydrationScrollAnchor,
  getActiveWebglLeaseOwner,
  getMaxWebglLeases,
  getWebglLeaseOwners,
  proposeExactDimensions,
  resetAtlasBucketRegistryForTest,
  resetWebglLeaseRegistryForTest,
  resolveHydrationScrollAnchorLine,
  setMaxWebglLeasesForTest,
  setMobileHeightSettleMsForTest,
  stripTerminalQueryResponses,
} = await import('../src/terminal/client/xterm-manager.ts')
const {
  attachCopyOnSelect,
  copyTextPreservingFocus,
  createTerminalKeyEventHandler,
  decodeOsc52Payload,
  extractDroppedFiles,
  extractPastedFilesFromClipboardData,
  extractTerminalUrls,
  formatAttachedPath,
  formatAttachedPathsForTerminal,
  uploadTerminalAttachment,
} = await import('../src/terminal/client/clipboard-links.ts')
const {
  CONSECUTIVE_FLICK_CARRY_FACTOR,
  CONSECUTIVE_FLICK_WINDOW_MS,
  FLICK_HOLD_STALE_MS,
  LONG_PRESS_MS,
  MIN_FLICK_VELOCITY_PX_MS,
  MOVE_SLOP_PX,
  NORMAL_FLICK_FRICTION,
  STOP_FLICK_VELOCITY_PX_MS,
  TUI_FLICK_FRICTION,
  TUI_MOUSE_WHEEL_STEP_PX,
  attachMobileViewportPan,
  attachTouchInertiaScroll,
  setLongPressMsForTest,
  combineConsecutiveFlickVelocity,
  computeFlickVelocity,
  isMouseReportingActive,
  resolveTouchSelectionModifiers,
} = await import('../src/terminal/client/mobile-helpers.ts')
const { UrlExtractorDrawer } = await import('../src/terminal/client/UrlExtractorDrawer.tsx')
const { SendBox } = await import('../src/terminal/client/SendBox.tsx')
const { TerminalViewport } = await import('../src/terminal/client/TerminalViewport.tsx')
type TerminalViewportController = import('../src/terminal/client/TerminalViewport.tsx').TerminalViewportController
const { CreateTerminalDrawer, PresetManagerDrawer } = await import(
  '../src/terminal/client/TerminalDrawers.tsx'
)
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')
const { TerminalWorkbenchPanel } = await import('../src/terminal/client/workbench.tsx')
const {
  hydrateTerminalRuntimeList,
  updateTerminalRuntimeDetail,
} = await import('../src/terminal/client/live-docs.ts')
const { NodeTerminalsSection, TerminalSettingsPanel } = await import(
  '../src/terminal/client/slots.tsx'
)

import type { WebSocketLike } from '../src/terminal/client/ws-client.ts'
import type { XtermAddonConstructors } from '../src/terminal/client/xterm-manager.ts'
import { buildHydrationSnapshotPayload } from '../src/terminal/actor.js'

const PLUGINS_PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const TERMINAL_CLIENT_ROOT = join(PLUGINS_PKG_ROOT, 'src', 'terminal', 'client')
const EMOJI_RE =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u

function mustButtonByText(
  root: ParentNode,
  text: string,
  opts?: { includes?: boolean; selector?: string },
): HTMLButtonElement {
  const btns = [...root.querySelectorAll<HTMLButtonElement>(opts?.selector ?? 'button')]
  const btn = btns.find((b) =>
    opts?.includes ? (b.textContent ?? '').includes(text) : (b.textContent ?? '').trim() === text,
  )
  assert.ok(btn !== undefined, `Expected button matching "${text}"`)
  return btn
}

function makeRect(width: number, height: number, extra?: Partial<DOMRect>): DOMRect {
  return {
    width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0,
    toJSON: () => ({}),
    ...extra,
  } as DOMRect
}

function makeScreenDocs(
  sessions: Array<Partial<Parameters<typeof makeTerminalSession>[0]>>,
  summary?: Record<string, unknown>,
  presets: unknown[] = [],
): Record<string, unknown> {
  return {
    [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
      items: sessions.map((s) => makeTerminalSession(s)),
    },
    [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: summary ?? {
      attentionCount: 0,
      attentionTone: 'neutral',
      hasWorking: false,
      terminals: [],
    },
    [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: presets },
  }
}

function readWsFrames(ws: FakeWebSocket): Array<Record<string, unknown>> {
  return ws.sent
    .filter((f): f is string => typeof f === 'string')
    .map((f) => JSON.parse(f) as Record<string, unknown>)
}

async function openWs(ws: FakeWebSocket, ready = false): Promise<void> {
  await act(async () => {
    ws.emitOpen()
    ws.emitJson({ type: 'ok' })
    if (ready) ws.emitJson({ type: 'status', phase: 'ready' })
  })
}

function bindMobileHeightGeometry(
  host: HTMLElement,
  xtermEl: HTMLElement,
  getHostH: () => number,
  top = 0,
): void {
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('builtin:terminal client frontend', () => {
  afterEach(async () => {
    resetWebglLeaseRegistryForTest()
    resetHappyDom({ react: React })
  })

  test('plugin-build bundles screen, workbench, and slots with @xterm/* devDeps and scoped local CSS', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'helmx-term-build-'))
    try {
      const built = await buildPluginClientBundleDir({
        pluginId: TERMINAL_PLUGIN_ID,
        clientRoot: TERMINAL_CLIENT_ROOT,
        outDir,
        modules: ['screen.tsx', 'workbench.tsx', 'slots.tsx'],
        npmRoots: [
          {
            packageRoot: PLUGINS_PKG_ROOT,
            specifiers: [
              '@xterm/xterm',
              '@xterm/addon-fit',
              '@xterm/addon-search',
              '@xterm/addon-web-links',
              '@xterm/addon-webgl',
            ],
          },
        ],
      })
      assert.ok(built.manifest.modules['screen.tsx']?.exports.includes('TerminalWorkspaceScreen'))
      assert.ok(built.manifest.modules['workbench.tsx']?.exports.includes('TerminalWorkbenchPanel'))
      assert.ok(built.manifest.modules['slots.tsx']?.exports.includes('NodeTerminalsSection'))
      assert.ok(built.manifest.modules['slots.tsx']?.exports.includes('TerminalSettingsPanel'))
      const screenEntryFile = built.manifest.modules['screen.tsx']!.entryFile
      const screenBundleText = await readFile(join(outDir, screenEntryFile), 'utf8')
      assert.ok(screenBundleText.includes(':where([data-plugin-id=\\"builtin:terminal\\"])') || screenBundleText.includes(':where([data-plugin-id="builtin:terminal"])'))
      assert.ok(screenBundleText.includes('.term-viewport-root'))
      assert.ok(screenBundleText.includes('.term-sendbox-card'))
      assert.ok(screenBundleText.includes('.term-search-pill'))
      assert.ok(screenBundleText.includes('.term-mobile-keybar-keys--grid'))
      assert.ok(screenBundleText.includes('.term-shortcut-popover'))
      assert.equal(screenBundleText.includes('.term-viewport-bar'), false)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  test('TerminalWsClient exchanges Bearer ticket, authenticates first frame, locks input while reconnecting, triggers resync on seq gap, and backs off reconnects', async () => {
    const sockets: FakeWebSocket[] = []
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
    const phases: string[] = []
    const resets: number[] = []
    const receivedBytes: Uint8Array[] = []
    const runtimeDetails: string[] = []
    const resyncEvents: Array<{ expected: number; received: number }> = []

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      fetchCalls.push({ url, init })
      return new Response(JSON.stringify({ ticket: 'tkt-secret-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const client = new TerminalWsClient({
      terminalId: 'term-1',
      getAuthHeader: () => 'Bearer user-token-xyz',
      fetchImpl: fakeFetch,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
      origin: 'http://localhost:3202',
      reconnectDelaysMs: [15, 30],
      resyncDebounceMs: 10,
      onPhaseChange: (phase) => phases.push(phase),
      onReset: (frame) => resets.push(frame.seq),
      onBinaryData: (bytes) => receivedBytes.push(bytes),
      onRuntime: (detail) => runtimeDetails.push(detail.id),
      onResyncRequested: (expected, received) => resyncEvents.push({ expected, received }),
    })

    client.connect()
    await new Promise((r) => setTimeout(r, 10))

    // 1. Ticket POST uses exact endpoint + Bearer header + { terminalId } body
    assert.equal(fetchCalls.length, 1)
    assert.ok(fetchCalls[0]!.url.endsWith(TERMINAL_TICKET_ENDPOINT))
    assert.equal((fetchCalls[0]!.init?.headers as Record<string, string>)['Authorization'], 'Bearer user-token-xyz')
    assert.equal(fetchCalls[0]!.init?.body, JSON.stringify({ terminalId: 'term-1' }))

      // 2. WS URL uses encoded segments and has zero token/ticket query params
      assert.equal(sockets.length, 1)
      const ws1 = sockets[0]!
      assert.equal(ws1.url, `ws://localhost:3202${TERMINAL_WS_PATH}`)
      assert.ok(ws1.url.endsWith('/ws/plugins/builtin%3Aterminal/attach'))
      assert.ok(!ws1.url.includes('tkt-secret-1'))
      assert.ok(!ws1.url.includes('user-token-xyz'))

    // 3. Open sends auth first frame with ticket ONLY (never terminalId)
    ws1.emitOpen()
    assert.equal(ws1.sent.length, 1)
    assert.deepEqual(JSON.parse(ws1.sent[0] as string), { type: 'auth', ticket: 'tkt-secret-1' })

    // 4. Server ok unlocks input
    assert.equal(client.isInputLocked, true)
    ws1.emitJson({ type: 'ok' })
    assert.equal(client.isInputLocked, false)
    assert.equal(client.sendData('ls\r'), true)

    // 5. Reset + Binary + Runtime + seq gap resync
    ws1.emitJson({
      type: 'reset',
      seq: 10,
      cols: 80,
      rows: 24,
      alternateOn: false,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
    })
    assert.deepEqual(resets, [10])
    ws1.emitBinary(new Uint8Array([0x68, 0x69]))
    assert.equal(receivedBytes.length, 1)
    assert.equal(receivedBytes[0]![0], 0x68)

    ws1.emitJson({ type: 'runtime', detail: { id: 'term-1', processState: 'running' } })
    assert.deepEqual(runtimeDetails, ['term-1'])

    // Trigger seq gap (10 -> 15)
    ws1.emitJson({ type: 'seq', seq: 15 })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(resyncEvents.length, 1)
    assert.deepEqual(resyncEvents[0], { expected: 11, received: 15 })
    assert.ok(ws1.sent.some((m) => m === JSON.stringify({ type: 'resync' })))

    // 6. status.reconnecting locks input until status.ready
    ws1.emitJson({ type: 'status', phase: 'reconnecting', reason: 'node_restarting' })
    assert.equal(client.isInputLocked, true)
    assert.equal(client.sendData('blocked'), false)
    ws1.emitJson({ type: 'status', phase: 'ready' })
    assert.equal(client.isInputLocked, false)

    // 7. Abnormal close triggers backoff reconnect
    ws1.emitClose(1006, 'network_drop')
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(sockets.length, 2)

    // 8. 4009 plugin_stopped halts reconnects
    const ws2 = sockets[1]!
    ws2.emitClose(4009, 'plugin_stopped')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(sockets.length, 2)
    assert.equal(client.currentPhase, 'closed')
    assert.ok(phases.includes('connected'))

    client.dispose()
  })

  test('TerminalWsClient sends periodic ping/pong heartbeats, reconnects on heartbeat timeout, and never triggers false resync on hydration seq sync', async () => {
    const sockets: FakeWebSocket[] = []
    const resyncEvents: Array<{ expected: number; received: number }> = []

    const client = new TerminalWsClient({
      terminalId: 'term-hb',
      requestTicket: async () => 'tkt-hb',
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
      reconnectDelaysMs: [15],
      resyncDebounceMs: 10,
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 45,
      onResyncRequested: (expected, received) => resyncEvents.push({ expected, received }),
    })

    try {
      client.connect()
      await new Promise((r) => setTimeout(r, 10))
      const ws1 = sockets[0]!
      ws1.emitOpen()
      ws1.emitJson({ type: 'ok' })

      // 1. Hydration with multiple binary delta chunks followed by `{ type: 'seq', seq: 25, sync: true }`
      //    MUST sync lastSequence without triggering false resync/reset!
      ws1.emitJson({ type: 'status', phase: 'hydrating' })
      ws1.emitJson({
        type: 'reset',
        seq: 10,
        cols: 120,
        rows: 32,
        alternateOn: false,
        cursorX: 0,
        cursorY: 0,
        cursorVisible: true,
      })
      ws1.emitBinary(new Uint8Array([0x61]))
      ws1.emitBinary(new Uint8Array([0x62]))
      ws1.emitBinary(new Uint8Array([0x63]))
      ws1.emitJson({ type: 'seq', seq: 25, sync: true })
      ws1.emitJson({ type: 'status', phase: 'ready' })
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(client.lastSequence, 25)
      assert.equal(resyncEvents.length, 0)
      assert.equal(ws1.sent.some((m) => m === JSON.stringify({ type: 'resync' })), false)

      // 2. Heartbeat sends `{ type: 'ping' }`; answering `{ type: 'pong' }` keeps connection open across intervals
      await new Promise((r) => setTimeout(r, 25))
      assert.ok(ws1.sent.some((m) => m === JSON.stringify({ type: 'ping' })))
      ws1.emitJson({ type: 'pong' })
      await new Promise((r) => setTimeout(r, 25))
      ws1.emitJson({ type: 'pong' })
      assert.equal(client.currentPhase, 'connected')
      assert.equal(sockets.length, 1)

      // 3. Unanswered ping triggers heartbeat timeout close(4000) and reconnects cleanly
      await new Promise((r) => setTimeout(r, 95))
      assert.ok(sockets.length >= 2 || client.currentPhase === 'reconnecting')
    } finally {
      client.dispose()
    }
  })

  test('XtermManager enforces single WebGL lease, guards 0x0 ResizeObserver on hidden Activity, and syncs Quiet Surface theme', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const resizeEventsA: Array<{ cols: number; rows: number }> = []
    const ro = stubResizeObserver()
    const elA = document.createElement('div')
    const elB = document.createElement('div')
    document.body.appendChild(elA)
    document.body.appendChild(elB)

    let rectA = { width: 800, height: 480 }
    elA.getBoundingClientRect = () => makeRect(rectA.width, rectA.height)
    elB.getBoundingClientRect = () => makeRect(800, 480)

    const mgrA = new XtermManager({
      leaseId: 'term-a', fontSize: 13, active: true, resizeDebounceMs: 15,
      onResize: (cols, rows) => resizeEventsA.push({ cols, rows }), ctors,
    })
    mgrA.mount(elA)
    assert.equal(mgrA.hasWebgl, true)
    assert.equal(getActiveWebglLeaseOwner(), 'term-a')
    assert.equal(resizeEventsA.length, 1)

    const mgrB = new XtermManager({ leaseId: 'term-b', fontSize: 14, active: true, resizeDebounceMs: 15, ctors })
    mgrB.mount(elB)
    assert.equal(mgrA.hasWebgl, true)
    assert.equal(mgrB.hasWebgl, true)
    assert.equal(getActiveWebglLeaseOwner(), 'term-b')
    assert.deepEqual(getWebglLeaseOwners(), ['term-a', 'term-b'])
    assert.equal(tracker.webglDisposals, 0)

    // Simulate <Activity mode="hidden">: active=false AND 0x0 rect must NEVER call fit or emit resize
    const fitsBeforeHidden = tracker.fits
    mgrA.setActive(false)
    rectA = { width: 0, height: 0 }
    ro.trigger(0, 0)
    assert.equal(mgrA.fitIfVisible(true), false)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(tracker.fits, fitsBeforeHidden)
    assert.equal(resizeEventsA.length, 1)

    // Curated Light (`#f4f4f6` Quiet Paper) & Dark (`#1e1e1e`) themes keep exact background/foreground and
    // isolate WebGL texture atlases across buckets via ANSI blue-channel micro-offsets.
    const defaultDarkTheme = buildXtermTheme('dark')
    const bucketDarkThemeA = buildXtermTheme('dark', 'bucket-a')
    const bucketDarkThemeB = buildXtermTheme('dark', 'bucket-b')
    const defaultLightTheme = buildXtermTheme('light')
    const bucketLightTheme = buildXtermTheme('light', 'bucket-a')
    assert.equal(defaultDarkTheme.background, '#1e1e1e')
    assert.equal(defaultDarkTheme.foreground, '#f8f8f2')
    assert.equal(bucketDarkThemeA.background, '#1e1e1e')
    assert.equal(bucketDarkThemeA.foreground, '#f8f8f2')
    assert.equal(defaultLightTheme.background, '#f4f4f6')
    assert.equal(defaultLightTheme.foreground, '#2e313d')
    assert.equal(bucketLightTheme.background, '#f4f4f6')
    assert.equal(bucketLightTheme.foreground, '#2e313d')
    assert.notEqual(bucketDarkThemeA.blue, defaultDarkTheme.blue)
    assert.notEqual(bucketDarkThemeA.black, defaultDarkTheme.black)
    assert.notEqual(bucketDarkThemeA.brightBlack, defaultDarkTheme.brightBlack)
    assert.notEqual(
      `${bucketDarkThemeA.black}:${bucketDarkThemeA.brightBlack}:${bucketDarkThemeA.blue}`,
      `${bucketDarkThemeB.black}:${bucketDarkThemeB.brightBlack}:${bucketDarkThemeB.blue}`,
    )

    // Sequential atlas bucket allocation stays strictly collision-free across >512 distinct buckets
    // (crossing into green-channel micro-offsets) while staying deterministic per bucket key.
    resetAtlasBucketRegistryForTest()
    const seenAtlasKeys = new Set<string>()
    for (let i = 0; i < 600; i += 1) {
      const th = buildXtermTheme('dark', `seq-bucket-${i}`)
      assert.equal(th.background, TERMINAL_DARK_THEME.background)
      assert.equal(th.foreground, TERMINAL_DARK_THEME.foreground)
      assert.notEqual(th.black, TERMINAL_DARK_THEME.black)
      assert.notEqual(th.brightBlack, TERMINAL_DARK_THEME.brightBlack)
      assert.notEqual(th.blue, TERMINAL_DARK_THEME.blue)
      seenAtlasKeys.add(`${th.black}:${th.brightBlack}:${th.blue}`)
    }
    assert.equal(seenAtlasKeys.size, 600, 'sequential atlas buckets must be strictly collision-free')
    assert.deepEqual(
      buildXtermTheme('light', 'seq-bucket-42'),
      buildXtermTheme('light', 'seq-bucket-42'),
      'repeated buildXtermTheme calls for the same bucket must stay deterministic',
    )

    // resetRenderer() tears down WebGL, clears the texture atlas, re-attaches WebGL when active, and repaints.
    const webglCreationsBeforeReset = tracker.webglCreations
    const webglDisposalsBeforeReset = tracker.webglDisposals
    const atlasClearsBeforeReset = tracker.atlasClears
    const refreshBeforeReset = tracker.terminals[1]!.refreshCount
    mgrB.resetRenderer()
    assert.equal(tracker.webglDisposals, webglDisposalsBeforeReset + 1)
    assert.equal(tracker.webglCreations, webglCreationsBeforeReset + 1)
    assert.equal(tracker.atlasClears, atlasClearsBeforeReset + 1)
    assert.equal(tracker.terminals[1]!.refreshCount, refreshBeforeReset + 1)
    assert.equal(mgrB.hasWebgl, true)

    // Inactive resetRenderer() detaches WebGL without re-attaching while hidden.
    const webglCreationsBeforeHiddenReset = tracker.webglCreations
    const webglDisposalsBeforeHiddenReset = tracker.webglDisposals
    mgrA.resetRenderer()
    assert.equal(tracker.webglDisposals, webglDisposalsBeforeHiddenReset + 1)
    assert.equal(tracker.webglCreations, webglCreationsBeforeHiddenReset)
    assert.equal(mgrA.hasWebgl, false)

    // Restore bucketDarkThemeA / bucketLightTheme after registry reset for the setTheme assertions below.
    const bucketLightThemeAfterReset = buildXtermTheme('light', 'bucket-a')
    const bucketDarkThemeAfterReset = buildXtermTheme('dark', 'bucket-a')
    assert.equal(tracker.terminals[0]!.options['fontWeight'], '400')
    assert.equal(tracker.terminals[0]!.options['fontWeightBold'], '600')
    mgrA.setTheme('light', 'bucket-a')
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string }).background, '#f4f4f6')
    assert.equal((tracker.terminals[0]!.options['theme'] as { blue?: string }).blue, bucketLightThemeAfterReset.blue)
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
    mgrA.setTheme('dark', 'bucket-a')
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string }).background, '#1e1e1e')
    assert.equal((tracker.terminals[0]!.options['theme'] as { blue?: string }).blue, bucketDarkThemeAfterReset.blue)
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], 1)

    // Extract buffer text & applyReset
    assert.ok(mgrA.extractBufferText().includes('line-1: hello from tmux'))
    mgrA.applyReset({
      type: 'reset',
      seq: 5,
      cols: 100,
      rows: 30,
      alternateOn: true,
      cursorX: 4,
      cursorY: 2,
      cursorVisible: false,
    })
    mgrA.completeHydration()
    assert.equal(tracker.terminals[0]!.resetCount, 1)
    assert.ok(String(tracker.terminals[0]!.written.at(-1)).includes('\x1b[?1049h'))

    mgrA.dispose()
    mgrB.dispose()
    assert.equal(getActiveWebglLeaseOwner(), null)
    elA.remove()
    elB.remove()

    // stripTerminalQueryResponses drops DECRPM, DA1/DA2, and OSC 10/11/12 replies while preserving user keys
    assert.equal(
      stripTerminalQueryResponses('\x1b[?2026;0$y\x1b[?2027;0$y\x1b]11;rgb:1818/1818/1c1c\x1b\\'),
      '',
    )
    assert.equal(
      stripTerminalQueryResponses('\x1b[?62;4c\x1b[>0;276;0c\x1b]10;rgb:ffff/ffff/ffff\x07'),
      '',
    )
    assert.equal(stripTerminalQueryResponses('\x1b[A'), '\x1b[A')
    assert.equal(stripTerminalQueryResponses('\x1b[Z'), '\x1b[Z')
    assert.equal(stripTerminalQueryResponses('hi\x1b[?2026;0$y!'), 'hi!')

    // XtermManager drops pure synthetic query replies on onData while forwarding real input
    const emittedData: string[] = []
    const elC = document.createElement('div')
    document.body.appendChild(elC)
    const mgrC = new XtermManager({
      leaseId: 'term-query-filter',
      fontSize: 13,
      active: true,
      ctors,
      onData: (d) => emittedData.push(d),
    })
    mgrC.mount(elC)
    const fakeC = tracker.terminals[tracker.terminals.length - 1]!
    fakeC.emitUserInput('\x1b[?2026;0$y\x1b]11;rgb:1818/1818/1c1c\x1b\\')
    fakeC.emitUserInput('\x1b[?62;4c')
    fakeC.emitUserInput('ls\r')
    assert.deepEqual(emittedData, ['ls\r'])
    mgrC.dispose()
    elC.remove()
  })

  test('TerminalViewport renders node-restarting banner, search bar, TextSelectionOverlay with Ask Helmx, and MobileControls + VirtualKeyboard', async () => {
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-vp' })
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const terminal = makeTerminalViewItem({
      title: 'agy @ app',
      presetId: 'agy',
      agentSignal: {
        kind: 'needs_attention', source: 'hook', confidence: 'high',
        summary: 'Approve tool call?', updatedAt: 2000,
      },
      unreadAttention: true,
    })
    const controllerRef = React.createRef<TerminalViewportController>()

    await withMountedTerminal(
      React.createElement(TerminalViewport, {
        terminal, active: true, controllerRef, wsOptionsOverride, xtermCtors: ctors,
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.equal(sockets.length, 1)
        const ws = sockets[0]!
        await act(async () => { ws.emitOpen(); ws.emitJson({ type: 'ok' }) })

        assert.ok(container.querySelector('.term-viewport-bar') === null)
        const xtermHost = mustQuery(container, '[data-testid="terminal-xterm-container"]')
        mustQuery(xtermHost, '.xterm-screen')
        assert.equal(document.querySelectorAll('body > .xterm, body > .xterm-screen').length, 0)
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)

        // Node restarting pill locks input immediately inside `.term-canvas-host`, Retry sends `{ type: 'reconnect' }`
        await act(async () => { ws.emitJson({ type: 'status', phase: 'reconnecting', reason: 'node_restarting' }) })
        assert.ok(container.querySelector('.term-banner-wrap') === null)
        const banner = mustQuery(container, '[data-testid="terminal-reconnecting-banner"]')
        assert.ok(banner.classList.contains('term-status-pill'))
        assert.ok(container.querySelector('.term-canvas-host')?.contains(banner) === true)
        assert.ok((banner.textContent ?? '').includes('节点重启中，进程保持运行'))
        const vp = mustQuery(container, '[data-testid="terminal-viewport"]')
        assert.equal(vp.getAttribute('data-input-locked'), 'true')
        await actClick(mustQuery<HTMLButtonElement>(banner, 'button'))
        assert.equal(sockets.length, 1, 'Retry on live WS with server status=reconnecting keeps WS')
        assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'reconnect' })))

        await act(async () => { ws.emitJson({ type: 'status', phase: 'ready' }) })
        assert.equal(vp.getAttribute('data-input-locked'), 'false')

        // Controller redraw rebuilds WebGL + clears texture atlas and emits { type: 'redraw' }
        assert.ok(controllerRef.current !== null)
        const redrawDisposalsBefore = tracker.webglDisposals
        const redrawCreationsBefore = tracker.webglCreations
        const redrawAtlasClearsBefore = tracker.atlasClears
        await act(async () => { controllerRef.current?.redraw() })
        assert.equal(tracker.webglDisposals, redrawDisposalsBefore + 1)
        assert.equal(tracker.webglCreations, redrawCreationsBefore + 1)
        assert.ok(tracker.atlasClears > redrawAtlasClearsBefore)
        assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'redraw' })))

        // Floating Search Pill opens with text input and Escape closes it
        assert.ok(container.querySelector('[data-testid="terminal-search-bar"]') === null)
        await act(async () => { controllerRef.current?.openSearch() })
        const searchBar = mustQuery(container, '[data-testid="terminal-search-bar"]')
        assert.ok(searchBar.classList.contains('term-search-pill'))
        assert.ok(searchBar.querySelector('input[type="search"]') === null)
        const searchInput = mustQuery<HTMLInputElement>(searchBar, 'input[type="text"]')
        assert.ok(document.activeElement === searchInput)
        assert.ok(tracker.terminals.length >= 1)

        await actKey(document.activeElement as HTMLElement, 'Escape')
        assert.ok(container.querySelector('[data-testid="terminal-search-bar"]') === null)

        // Open TextSelectionOverlay -> verify <pre> snapshot & Ask Helmx
        await act(async () => { controllerRef.current?.openSelectMode() })
        const overlay = mustQuery(container, '[data-testid="terminal-select-overlay"]')
        assert.ok((mustQuery(overlay, 'pre').textContent ?? '').includes('line-1: hello from tmux'))
        await actClick(mustButtonByText(overlay, '问 Helmx', { includes: true }))
        assert.equal(harness.standbyCalls.length, 1)
        const standbyOpts = harness.standbyCalls[0]!.options as {
          references?: Array<{ provider: string; id: string }>
          appendText?: string
        }
        assert.equal(standbyOpts.references?.[0]?.provider, TERMINAL_PLUGIN_ID)
        assert.equal(standbyOpts.references?.[0]?.id, 'term-1')
        assert.ok((standbyOpts.appendText ?? '').includes('line-1: hello from tmux'))

        // MobileControls: desktop auto-hides bottom keybar; toggling keybar on shows it without locking xterm
        assert.ok(container.querySelector('[data-testid="terminal-mobile-controls"]') === null)
        await act(async () => { controllerRef.current?.toggleKeybar() })
        const mobileRoot = mustQuery(container, '[data-testid="terminal-mobile-controls"]')
        assert.equal(mobileRoot.getAttribute('data-active-panel'), 'none')
        await actClick(mustButtonByText(mobileRoot, 'Esc'))
        assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'data', data: '\x1b' })))

        // Blurring xterm textarea while viewport is still active & visible MUST NOT send focus:false
        const focusSentBeforeBlur = ws.sent.filter(
          (m) => m === JSON.stringify({ type: 'focus', focused: false }),
        ).length
        const helperTa = tracker.terminals[0]?.textarea
        assert.ok(helperTa !== null && helperTa !== undefined)
        await act(async () => {
          helperTa.dispatchEvent(new Event('focus'))
          helperTa.dispatchEvent(new Event('blur'))
        })
        assert.equal(
          ws.sent.filter((m) => m === JSON.stringify({ type: 'focus', focused: false })).length,
          focusSentBeforeBlur,
        )

        await actClick(mustQuery<HTMLButtonElement>(mobileRoot, '[data-testid="terminal-keybar-shortcuts-toggle"]'))
        await actClick(mustButtonByText(container, '裸键', { selector: '.term-deck-tabs button' }))
        const vk = mustQuery(container, '[data-testid="terminal-virtual-keyboard"]')
        await actClick(mustQuery<HTMLButtonElement>(mobileRoot, '[data-testid="terminal-keybar-ctrl"]'))
        await actClick(mustButtonByText(vk, 'c'))
        assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'data', data: '\x03' })))
      },
    )
  })

  test('TerminalViewport enforces native keyboard mutual exclusion for mobile SendBox, VirtualKeyboard, selectMode, and inactive state', async () => {
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-mobile-lock' })
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const terminal = makeTerminalViewItem({ id: 'term-mobile-lock', title: 'shell @ mobile' })
    const controllerRef = React.createRef<TerminalViewportController>()

    await withMountedTerminal(
      React.createElement(TerminalViewport, {
        terminal, active: true, controllerRef, wsOptionsOverride, xtermCtors: ctors,
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.equal(sockets.length, 1)
        await act(async () => { sockets[0]!.emitOpen(); sockets[0]!.emitJson({ type: 'ok' }) })

        const liveTerm = tracker.terminals[tracker.terminals.length - 1]!
        const helperTa = liveTerm.textarea!
        assert.ok(helperTa !== null)
        const xtermContainer = mustQuery(container, '[data-testid="terminal-xterm-container"]')
        const xtermScreen = mustQuery(xtermContainer, '.xterm-screen')

        // 1. Active with no bottom panel open -> xterm textarea is unlocked & canvas click focuses xterm
        assert.equal(helperTa.readOnly, false)
        assert.equal(helperTa.inputMode, 'text')
        const focusBeforeTap = liveTerm.focusCount
        await actClick(xtermContainer)
        assert.equal(liveTerm.focusCount, focusBeforeTap + 1)

        // 2. Desktop hides mobile controls; enabling keybar then opening SendBox hard-locks xterm
        assert.ok(container.querySelector('[data-testid="terminal-mobile-controls"]') === null)
        await act(async () => { controllerRef.current?.toggleKeybar() })
        assert.equal(helperTa.readOnly, false)
        const mobileRoot = mustQuery(container, '[data-testid="terminal-mobile-controls"]')
        const sendBoxToggle = mustQuery<HTMLButtonElement>(mobileRoot, '[data-testid="terminal-keybar-sendbox-toggle"]')
        const deckToggle = mustQuery<HTMLButtonElement>(mobileRoot, '[data-testid="terminal-keybar-shortcuts-toggle"]')

        const blurBeforeSendBox = liveTerm.blurCount
        await actClick(sendBoxToggle)
        assert.equal(helperTa.readOnly, true)
        assert.equal(helperTa.getAttribute('inputmode'), 'none')
        assert.equal(helperTa.inputMode, 'none')
        assert.ok(liveTerm.blurCount > blurBeforeSendBox)

        const sendBoxInput = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
        assert.ok(document.activeElement === sendBoxInput)

        const focusDuringSendBox = liveTerm.focusCount
        await act(async () => {
          xtermScreen.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
          xtermScreen.click()
        })
        assert.ok(document.activeElement !== sendBoxInput)
        assert.equal(liveTerm.focusCount, focusDuringSendBox)

        const scrollBefore = liveTerm.scrollBottomCount
        await act(async () => { controllerRef.current?.scrollToBottom() })
        assert.equal(liveTerm.scrollBottomCount, scrollBefore + 1)
        assert.equal(liveTerm.focusCount, focusDuringSendBox)

        // 3. Switch SendBox -> Unified Bottom Deck (`裸键` tab)
        await actClick(deckToggle)
        await actClick(mustButtonByText(container, '裸键', { selector: '.term-deck-tabs button' }))
        assert.ok(container.querySelector('[data-testid="terminal-sendbox"]') === null)
        mustQuery(container, '[data-testid="terminal-virtual-keyboard"]')
        assert.equal(helperTa.readOnly, true)
        assert.equal(helperTa.getAttribute('inputmode'), 'none')
        assert.equal(helperTa.inputMode, 'none')
        await actClick(xtermContainer)
        assert.equal(liveTerm.focusCount, focusDuringSendBox)

        // 4. Close Bottom Deck -> restores SendBox unfocused; toggle SendBox off -> unlocks xterm
        await actClick(deckToggle)
        assert.ok(container.querySelector('[data-testid="terminal-virtual-keyboard"]') === null)
        const restoredSendBox = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
        assert.ok(document.activeElement !== restoredSendBox)
        assert.equal(helperTa.readOnly, true)
        assert.equal(helperTa.inputMode, 'none')

        await actClick(sendBoxToggle)
        assert.ok(container.querySelector('[data-testid="terminal-sendbox"]') === null)
        assert.equal(helperTa.readOnly, false)
        assert.equal(helperTa.inputMode, 'text')
        await actClick(xtermContainer)
        assert.equal(liveTerm.focusCount, focusDuringSendBox + 1)

        // 5. Select mode locks xterm textarea and blocks focus until exited
        await act(async () => { controllerRef.current?.openSelectMode() })
        assert.equal(helperTa.readOnly, true)
        assert.equal(helperTa.getAttribute('inputmode'), 'none')
        assert.equal(helperTa.inputMode, 'none')
        const focusDuringSelect = liveTerm.focusCount
        await act(async () => {
          xtermContainer.click()
          controllerRef.current?.scrollToBottom()
        })
        assert.equal(liveTerm.focusCount, focusDuringSelect)

        await actClick(
          mustQuery<HTMLButtonElement>(
            container, '[data-testid="terminal-select-overlay"] button[aria-label="退出选区模式"]',
          ),
        )
        assert.equal(helperTa.readOnly, false)
        assert.equal(helperTa.inputMode, 'text')
      },
    )

    // 6. Inactive viewport (<Activity mode="hidden">) locks xterm textarea immediately
    await withMountedTerminal(
      React.createElement(TerminalViewport, {
        terminal: { ...terminal, id: 'term-mobile-lock-inactive' },
        active: false,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-mobile-lock-inactive' }).wsOptionsOverride,
        xtermCtors: ctors,
      }),
      harness,
      () => {
        const inactiveTa = tracker.terminals[tracker.terminals.length - 1]!.textarea!
        assert.ok(inactiveTa !== null)
        assert.equal(inactiveTa.readOnly, true)
        assert.equal(inactiveTa.getAttribute('inputmode'), 'none')
        assert.equal(inactiveTa.inputMode, 'none')
      },
    )
  })

  test('CreateTerminalDrawer & PresetManagerDrawer use Radix Select + DirectoryInput and run probe/create/preset CRUD', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const createdIds: string[] = []
    const presets = parsePresetsDoc({
      items: [{ id: 'my-agent', name: 'My Agent', command: 'my-agent', probeBinary: 'my-agent' }],
    })

    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: harness.hostPort.getNodes?.(), presets,
        initialNodeId: 'local', initialCwd: '/workspace/demo',
        onClose: () => {}, onCreated: (id) => createdIds.push(id),
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.ok(container.querySelector('select') === null)
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
        assert.ok(harness.actionCalls.some((c) => c.actionId === 'probe_node'))
        assert.ok((container.textContent ?? '').includes('tmux 3.5a'))
        assert.equal((container.textContent ?? '').includes('tmux tmux'), false)
        assert.ok((container.textContent ?? '').includes('已安装'))
        assert.ok((container.textContent ?? '').includes('未安装'))
        mustQuery(container, '.cwd-picker-row')

        const cwdInput = mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]')
        const titleInput = mustQuery<HTMLInputElement>(container, 'input[placeholder="留空则按预设与目录自动命名"]')
        await actType(cwdInput, '/workspace/custom-dir')
        await actType(titleInput, 'My Custom Session')
        assert.equal(cwdInput.value, '/workspace/custom-dir')
        assert.equal(titleInput.value, 'My Custom Session')

        await actClick(mustButtonByText(container, 'Antigravity (agy)', { includes: true }))
        assert.equal(cwdInput.value, '/workspace/custom-dir')
        assert.equal(titleInput.value, 'My Custom Session')

        await actClick(mustButtonByText(container, '创建'))
        const createInput = harness.actionCalls.find((c) => c.actionId === 'create')?.input as
          { nodeId?: string; cwd?: string; title?: string; presetId?: string } | undefined
        assert.deepEqual(
          createInput && {
            nodeId: createInput.nodeId,
            cwd: createInput.cwd,
            title: createInput.title,
            presetId: createInput.presetId,
          },
          {
          nodeId: 'local', cwd: '/workspace/custom-dir', title: 'My Custom Session', presetId: 'agy',
        })
        assert.deepEqual(createdIds, ['term-new-1'])
      },
    )

    await withMountedTerminal(
      React.createElement(PresetManagerDrawer, { open: true, inline: true, presets, onClose: () => {} }),
      harness,
      async ({ container }) => {
        assert.ok(container.querySelector('select') === null)
        assert.ok((container.textContent ?? '').includes('My Agent'))
        await actClick(mustButtonByText(container, '新增预设', { includes: true }))
        assert.ok(container.querySelector('select') === null)
        assert.ok((container.textContent ?? '').includes('预设 ID'))
      },
    )
  })

  test('TerminalWorkspaceScreen, TerminalWorkbenchPanel, NodeTerminalsSection, and TerminalSettingsPanel render cleanly and uphold all UI invariants', async () => {
    const { ctors } = createFakeXtermCtors()
    const summaryDoc = {
      attentionCount: 1,
      attentionTone: 'warn',
      hasWorking: true,
      terminals: [
        {
          id: 'term-local-1', title: 'agy · proj', processState: 'running', signalKind: 'needs_attention',
          unreadAttention: true, attachedClients: 1, statusTone: 'blocked',
          statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' },
        },
        {
          id: 'term-gpu-1', title: 'train-shell', processState: 'running', signalKind: 'working',
          unreadAttention: false, attachedClients: 0, statusTone: 'working',
          statusLabel: { en: 'Working', 'zh-CN': '工作中' },
        },
      ],
    }
    const docs = makeScreenDocs(
      [
        { id: 'term-local-1', cwd: '/workspace/proj', title: 'agy · proj', presetId: 'agy', conversationId: 42 },
        { id: 'term-gpu-1', nodeId: 'gpu-1', cwd: '/data/train', title: 'train-shell', generation: 2, createdAt: 2000 },
      ],
      summaryDoc,
    )
    assert.equal(parseSessionsDoc(docs[`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]).length, 2)
    assert.equal(parseSummaryDoc(summaryDoc).attentionCount, 1)

    const harness = createHarness({ locale: 'zh-CN', docs })

    // 1. TerminalWorkspaceScreen with multiDocHosted=true
    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-local-1' }, inlineDrawer: true,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-screen' }).wsOptionsOverride,
        xtermCtors: ctors,
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.ok(container.querySelector('select') === null)
        assert.ok(container.querySelector('input[type="search"]') === null)
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)

        const splitBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-split-changes-btn"]')
        assert.equal(splitBtn.getAttribute('aria-label'), '分屏 Diff')
        await actClick(splitBtn)
        assert.deepEqual(harness.openSplitCalls, ['screen:builtin:changes/inspector?conv=42'])

        await actKey(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-more-menu-trigger"]'), 'Enter')
        const moreMenu = mustQuery(container, '[data-testid="terminal-more-menu"]')
        await actClick(mustButtonByText(moreMenu, '关闭终端', { includes: true, selector: '[role="menuitem"]' }))
        const confirmCloseBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
          (b) => (b.textContent ?? '').trim() === '关闭终端' && b.getAttribute('aria-label') === null,
        )
        assert.ok(confirmCloseBtn !== undefined)
        await actClick(confirmCloseBtn)
        assert.ok(harness.actionCalls.some((c) => c.actionId === 'close'))
      },
      { multiDocHosted: true, active: true },
    )

    // 2. TerminalWorkbenchPanel bound to conversation
    const conv = {
      id: 42, profileId: 'assistant', nodeId: 'local', cwd: '/workspace/proj', title: 'Project',
    } as unknown as ConversationSummary
    await withMountedTerminal(
      React.createElement(TerminalWorkbenchPanel, {
        conversation: conv, inlineDrawer: true,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-wb' }).wsOptionsOverride,
        xtermCtors: ctors,
      }),
      harness,
      ({ container }) => {
        assert.ok(container.querySelector('select') === null)
        assert.ok((container.textContent ?? '').includes('agy · proj'))
        assert.equal((container.textContent ?? '').includes('train-shell'), false)
      },
    )

    // 3. NodeTerminalsSection slot
    await withMountedTerminal(
      React.createElement(NodeTerminalsSection, { nodeId: 'gpu-1', isLocal: false, isOnline: true, isNew: false }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        assert.ok((container.textContent ?? '').includes('train-shell'))
        assert.equal((container.textContent ?? '').includes('agy · proj'), false)
        assert.ok((container.textContent ?? '').includes('tmux 3.5a'))
        assert.equal((container.textContent ?? '').includes('tmux tmux'), false)
        const slotRow = mustQuery(container, '.helmx-list-row')
        mustQuery(slotRow, '.helmx-list-row-leading svg', 'NodeTerminalsSection keeps preset icon on the left')
        assert.ok(slotRow.querySelector('.helmx-list-row-leading .helmx-status-light') === null)
      },
    )

    // 4. TerminalSettingsPanel
    await withMountedTerminal(React.createElement(TerminalSettingsPanel), harness, ({ container }) => {
      const txt = container.textContent ?? ''
      for (const s of ['持久终端设置', '14px', '终端配色', '跟随界面', '浅色', '深色']) assert.ok(txt.includes(s))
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
      [
        { agentSignal: { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', updatedAt: 1 } },
        'zh-CN', null, undefined,
      ],
      [{ processState: 'exited', exitCode: 0, unreadAttention: false }, 'zh-CN', null, undefined],
      [{ processState: 'exited', exitCode: 0, unreadAttention: true }, 'zh-CN', 'done', '已退出'],
      [{ processState: 'exited', exitCode: 137, unreadAttention: true }, 'zh-CN', 'failed', '已退出'],
      [
        { agentSignal: { kind: 'working', source: 'hook', confidence: 'high', updatedAt: 2 } },
        'zh-CN', 'working', '工作中',
      ],
      [
        {
          agentSignal: {
            kind: 'needs_attention', source: 'hook', confidence: 'high',
            summary: 'Approve?', updatedAt: 2,
          },
        },
        'zh-CN', 'blocked', '待确认', 'Approve?',
      ],
      [{ unreadAttention: true }, 'zh-CN', 'done', '已完成'],
      [{ processState: 'offline' }, 'en', 'idle', 'Offline'],
      [{ processState: 'error', errorMessage: 'tmux crash' }, 'en', 'failed', 'Error', 'tmux crash'],
    ]
    for (const [override, loc, tone, badgeLabel, tip] of statusCases) {
      const res = resolveTerminalStatusPresentation(
        { ...baseIdle, ...override } as Parameters<typeof resolveTerminalStatusPresentation>[0],
        loc,
      )
      assert.equal(res.tone, tone)
      assert.equal(res.badgeLabel, badgeLabel)
      if (tip) assert.ok(res.tooltip.includes(tip))
    }

    const { ctors } = createFakeXtermCtors()
    await withMountedTerminal(
      React.createElement(TerminalViewport, {
        terminal: makeTerminalViewItem({
          id: 'term-idle-1',
          agentSignal: { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', updatedAt: 0 },
        }),
        active: true,
        inlineDrawer: true,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-idle' }).wsOptionsOverride,
        xtermCtors: ctors,
      }),
      createHarness({ locale: 'zh-CN' }),
      ({ container }) => {
        assert.ok(container.querySelector('.term-viewport-bar') === null)
        assert.ok(container.querySelector('.helmx-status-light') === null)
        const viewportText = container.textContent ?? ''
        assert.equal(viewportText.includes('运行中'), false)
        assert.equal(viewportText.includes('静默提示'), false)
      },
    )
  })

  test('CreateTerminalDrawer hides Model field for shell, loads preset_models & passes model for agy, and refreshes models on click', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: harness.hostPort.getNodes?.(), presets: parsePresetsDoc({ items: [] }),
        initialNodeId: 'local', initialCwd: '/workspace/proj', onClose: () => {}, onCreated: () => {},
      }),
      harness,
      async ({ container }) => {
        await actFlush(15)
        assert.ok(container.querySelector('[data-testid="terminal-model-picker"]') === null)
        assert.equal(harness.actionCalls.some((c) => c.actionId === 'preset_models'), false)

        await actClick(mustButtonByText(container, 'Antigravity (agy)', { includes: true }), 20)
        mustQuery(container, '[data-testid="terminal-model-picker"]')
        assert.ok(container.querySelector('select') === null)
        assert.ok(
          harness.actionCalls.some(
            (c) => c.actionId === 'preset_models' && (c.input as { presetId?: string }).presetId === 'agy',
          ),
        )

        await actClick(mustQuery<HTMLButtonElement>(container, 'button[aria-label="刷新模型列表"]'), 15)
        assert.ok(
          harness.actionCalls.some(
            (c) => c.actionId === 'preset_models' && (c.input as { refresh?: boolean }).refresh === true,
          ),
        )

        await actClick(mustButtonByText(container, '创建'))
        const createCall = harness.actionCalls.find((c) => c.actionId === 'create')
        assert.equal((createCall?.input as { model?: string } | undefined)?.model, 'gemini-3-pro')
      },
    )
  })

  test('CreateTerminalDrawer & PresetManagerDrawer parse KEY=VALUE env text into create/preset_save payloads, reject malformed lines without submitting, and keep private preset env blank', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = parsePresetsDoc({
      items: [{ id: 'my-agent', name: 'My Agent', command: 'my-agent', env: { B_TAIL: '2', A_URL: 'https://x/?a=1' } }],
    })
    const findEnvTextarea = (root: HTMLElement) =>
      mustQuery<HTMLTextAreaElement>(root, 'textarea[placeholder="KEY=VALUE，每行一条"]')
    const countAction = (actionId: string) => harness.actionCalls.filter((c) => c.actionId === actionId).length
    const drawerProps = {
      open: true, inline: true, nodes: harness.hostPort.getNodes?.(), presets,
      initialNodeId: 'local', initialCwd: '/workspace/proj', onClose: () => {}, onCreated: () => {},
    }

    // 1. Create drawer: valid KEY=VALUE parsing
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, drawerProps),
      harness,
      async ({ container }) => {
      await actFlush(15)
      assert.ok((container.textContent ?? '').includes('仅填写非机密变量'))
      await actType(
        findEnvTextarea(container),
        '\n  NODE_ENV=production\n\nAPI_URL=https://example.com/a=b\nEMPTY=\nDUP=first\nDUP=second  \n',
      )
      await actClick(mustButtonByText(container, '创建'))
      assert.deepEqual((harness.actionCalls.find((c) => c.actionId === 'create')?.input as { env?: unknown })?.env, {
        NODE_ENV: 'production', API_URL: 'https://example.com/a=b', EMPTY: '', DUP: 'second',
      })
    })

    // 2. Create drawer: malformed line blocks submission with line-numbered error
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, drawerProps),
      harness,
      async ({ container }) => {
      await actFlush(15)
      const createCallsBefore = countAction('create')
      await actType(findEnvTextarea(container), 'FOO=bar\nnot an assignment')
      await actClick(mustButtonByText(container, '创建'))
      assert.equal(countAction('create'), createCallsBefore)
      const errText = container.textContent ?? ''
      assert.ok(errText.includes('环境变量格式错误') && errText.includes('第 2 行') && errText.includes('not an assignment'))

      await actType(findEnvTextarea(container), 'FOO=bar\nBAZ=qux')
      await actClick(mustButtonByText(container, '创建'))
      const lastCreate = harness.actionCalls.filter((c) => c.actionId === 'create').at(-1)?.input as {
        env?: unknown
      }
      assert.deepEqual(lastCreate?.env, { FOO: 'bar', BAZ: 'qux' })
      assert.equal((container.textContent ?? '').includes('环境变量格式错误'), false)
    })

    // 3 & 4. Preset editor: private env stays blank; saving submits parsed env; empty key blocks save
    await withMountedTerminal(
      React.createElement(PresetManagerDrawer, { open: true, inline: true, presets, onClose: () => {} }),
      harness,
      async ({ container }) => {
        await actClick(mustButtonByText(container, 'My Agent', { includes: true }))
        assert.equal(findEnvTextarea(container).value, '')
        await actType(findEnvTextarea(container), 'A_URL=https://x/?a=1\nB_TAIL=2\nNEW=x=y')
        await actClick(mustButtonByText(container, '保存'))
        const editSave = harness.actionCalls.find((c) => c.actionId === 'preset_save')?.input as {
          id?: string
          env?: unknown
        }
        assert.equal(editSave.id, 'my-agent')
        assert.deepEqual(editSave.env, { A_URL: 'https://x/?a=1', B_TAIL: '2', NEW: 'x=y' })

        const saveCallsBefore = countAction('preset_save')
        await actClick(mustButtonByText(container, '新增预设'))
        await actType(mustQuery<HTMLInputElement>(container, 'input[placeholder="my-cli"]'), 'tool-x')
        await actType(mustQuery<HTMLInputElement>(container, 'input[placeholder="My CLI Agent"]'), 'Tool X')
        await actType(findEnvTextarea(container), '=value\nOK=1')
        await actClick(mustButtonByText(container, '保存'))
        assert.equal(countAction('preset_save'), saveCallsBefore)
        const presetErrText = container.textContent ?? ''
        assert.ok(presetErrText.includes('环境变量格式错误') && presetErrText.includes('第 1 行'))

        await actType(findEnvTextarea(container), 'OK=1')
        await actClick(mustButtonByText(container, '保存'))
        const newSave = harness.actionCalls.filter((c) => c.actionId === 'preset_save').at(-1)?.input as {
          id?: string
          env?: unknown
        }
        assert.equal(newSave.id, 'tool-x')
        assert.deepEqual(newSave.env, { OK: '1' })
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
      },
    )
  })

  test('PresetManagerDrawer back-fills and submits workingPatterns alongside blockedPatterns', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = parsePresetsDoc({
      items: [{
        id: 'opencode', name: 'OpenCode', statusStrategy: 'agent-heuristic',
        blockedPatterns: ['Permission required'], workingPatterns: ['ctrl+c to interrupt'],
      }],
    })
    assert.deepEqual(presets.find((p) => p.id === 'opencode')?.workingPatterns, ['ctrl+c to interrupt'])

    await withMountedTerminal(
      <PresetManagerDrawer open inline presets={presets} onClose={() => undefined} />,
      harness,
      async ({ container }) => {
        await actClick(mustButtonByText(container, 'OpenCode', { includes: true }))
        const workingTextarea = mustQuery<HTMLTextAreaElement>(container, 'textarea[placeholder="esc to interrupt"]')
        assert.equal(workingTextarea.value, 'ctrl+c to interrupt')
        await actType(workingTextarea, 'ctrl+c to interrupt\nagents active')
        await actClick(mustButtonByText(container, '保存'))
        assert.deepEqual(
          (harness.actionCalls.find((c) => c.actionId === 'preset_save')?.input as {
            workingPatterns?: unknown
          })?.workingPatterns,
          ['ctrl+c to interrupt', 'agents active'],
        )
      },
    )
  })

  test('PresetManagerDrawer back-fills static models as `id | label` lines after Default Model, submits parsed models in typed order, and blocks saving on an empty-id line with a line-numbered error', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = parsePresetsDoc({
      items: [{
        id: 'p1', name: 'P1', modelFlag: '--model',
        models: [{ id: 'm1', label: 'm1' }, { id: 'm2', label: 'Model | Two' }],
      }],
    })
    const findModelsTextarea = (root: HTMLElement) =>
      mustQuery<HTMLTextAreaElement>(root, 'textarea[placeholder="model-id | 显示名"]')
    const presetSaveCalls = () => harness.actionCalls.filter((c) => c.actionId === 'preset_save')

    await withMountedTerminal(
      React.createElement(PresetManagerDrawer, { open: true, inline: true, presets, onClose: () => {} }),
      harness,
      async ({ container }) => {
        const openPresetEditor = () => actClick(mustButtonByText(container, 'P1', { includes: true }))
        await openPresetEditor()

        const modelsTextarea = findModelsTextarea(container)
        assert.ok(modelsTextarea.value === 'm1\nm2 | Model | Two')
        assert.ok((container.textContent ?? '').includes('需填写「模型参数名」后才生效'))
        const defaultModelInput = mustQuery(container, 'input[placeholder="gemini-3-pro"]')
        assert.ok((defaultModelInput.compareDocumentPosition(modelsTextarea) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)

        await actType(modelsTextarea, 'm2 | Renamed\nm3\n\nm1 | m1')
        await actClick(mustButtonByText(container, '保存'))
        const editedSave = presetSaveCalls().at(-1)?.input as { id?: string; models?: unknown }
        assert.equal(editedSave.id, 'p1')
        assert.deepEqual(editedSave.models, [
          { id: 'm2', label: 'Renamed' }, { id: 'm3', label: 'm3' }, { id: 'm1', label: 'm1' },
        ])

        await openPresetEditor()
        const savesBefore = presetSaveCalls().length
        await actType(findModelsTextarea(container), 'm1\n| label')
        await actClick(mustButtonByText(container, '保存'))
        assert.equal(presetSaveCalls().length, savesBefore)
        const presetErrText = container.textContent ?? ''
        assert.ok(presetErrText.includes('模型列表格式错误') && presetErrText.includes('(第 2 行): | label'))

        await actType(findModelsTextarea(container), 'm1 | One')
        await actClick(mustButtonByText(container, '保存'))
        assert.deepEqual(
          (presetSaveCalls().at(-1)?.input as { models?: unknown })?.models,
          [{ id: 'm1', label: 'One' }],
        )
        assert.equal((container.textContent ?? '').includes('模型列表格式错误'), false)

        await openPresetEditor()
        await actType(findModelsTextarea(container), '')
        await actClick(mustButtonByText(container, '保存'))
        assert.equal('models' in (presetSaveCalls().at(-1)!.input as object), false)
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
      },
    )
  })

  test('extractTerminalUrls stitches soft-wrapped multi-line URLs and UrlExtractorDrawer gates Port Forward on active plugin and remote node', async () => {
    const fakeBufferTerm = {
      buffer: {
        active: {
          length: 5,
          getLine(idx: number) {
            const lines = [
              { text: 'Visit https://example.com/oauth?client=abc', isWrapped: false },
              { text: '&redirect=https%3A%2F%2Fapp.test/cb).', isWrapped: true },
              { text: 'Local dev server: http://localhost:5173/dashboard,', isWrapped: false },
              { text: 'WebSocket ready at ws://127.0.0.1:8080/live', isWrapped: false },
              { text: 'Duplicate older: https://example.com/oauth?client=abc&redirect=https%3A%2F%2Fapp.test/cb', isWrapped: false },
            ]
            const entry = lines[idx]
            if (!entry) return undefined
            return {
              isWrapped: entry.isWrapped,
              translateToString: () => entry.text,
            }
          },
        },
      },
    }

    const extracted = extractTerminalUrls(fakeBufferTerm as never)
    assert.equal(extracted.length, 3)
    // Deduplicated newest-first: example.com appeared last so it is first!
    assert.equal(extracted[0]!.url, 'https://example.com/oauth?client=abc&redirect=https%3A%2F%2Fapp.test/cb')
    assert.equal(extracted[1]!.url, 'ws://127.0.0.1:8080/live')
    assert.equal(extracted[1]!.isLocalhost, true)
    assert.equal(extracted[1]!.port, 8080)
    assert.equal(extracted[2]!.url, 'http://localhost:5173/dashboard')
    assert.equal(extracted[2]!.isLocalhost, true)
    assert.equal(extracted[2]!.port, 5173)

    const remoteTerminal = makeTerminalViewItem({
      id: 'term-remote-1', nodeId: 'gpu-1', cwd: '/srv/app', title: 'dev-server',
    })

    // 1. Remote node + builtin:port-forward active -> Port Forward button shown & calls cross-plugin create
    const harnessActive = createHarness({
      locale: 'zh-CN',
      plugins: [{ id: 'builtin:port-forward', enabled: true, status: 'active' } as PluginSummary],
    })
    await withMountedTerminal(
      React.createElement(UrlExtractorDrawer, {
        open: true, inline: true, terminal: remoteTerminal, urls: extracted, onClose: () => {},
      }),
      harnessActive,
      async ({ container }) => {
        mustQuery(container, '[data-testid="terminal-url-drawer"]')
        const pfBtns = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
          (b) => (b.textContent ?? '').includes('一键端口转发'),
        )
        assert.equal(pfBtns.length, 2)
        await actClick(pfBtns[0]!)
        const pfCall = harnessActive.actionCalls.find(
          (c) => c.pluginId === 'builtin:port-forward' && c.actionId === 'create',
        )
        assert.ok(pfCall !== undefined)
        assert.equal((pfCall.input as { nodeId?: string }).nodeId, 'gpu-1')
        assert.equal((pfCall.input as { listenPort?: number }).listenPort, 8080)
      },
    )

    // 2. Remote node + builtin:port-forward disabled -> Port Forward button hidden cleanly
    const harnessDisabled = createHarness({
      locale: 'zh-CN',
      plugins: [{ id: 'builtin:port-forward', enabled: false, status: 'disabled' } as PluginSummary],
    })
    await withMountedTerminal(
      React.createElement(UrlExtractorDrawer, {
        open: true, inline: true, terminal: remoteTerminal, urls: extracted, onClose: () => {},
      }),
      harnessDisabled,
      ({ container }) => {
        assert.equal(
          [...container.querySelectorAll('button')].filter((b) => (b.textContent ?? '').includes('一键端口转发')).length,
          0,
        )
      },
    )

    // 3. Local node + builtin:port-forward active -> Port Forward button hidden cleanly
    await withMountedTerminal(
      React.createElement(UrlExtractorDrawer, {
        open: true, inline: true, terminal: { ...remoteTerminal, nodeId: 'local' }, urls: extracted, onClose: () => {},
      }),
      harnessActive,
      ({ container }) => {
        assert.equal(
          [...container.querySelectorAll('button')].filter((b) => (b.textContent ?? '').includes('一键端口转发')).length,
          0,
        )
      },
    )
  })

  test('XtermManager.setFitFrozen freezes resize emissions and flushes on unfreeze; setTheme calls public clearTextureAtlas and refreshCanvas', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const resizeEvents: Array<{ cols: number; rows: number }> = []

    const el = document.createElement('div')
    document.body.appendChild(el)
    el.getBoundingClientRect = () =>
      ({ width: 800, height: 480, top: 0, left: 0, right: 800, bottom: 480, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    const mgr = new XtermManager({
      leaseId: 'term-freeze',
      fontSize: 13,
      active: true,
      resizeDebounceMs: 15,
      onResize: (cols, rows) => resizeEvents.push({ cols, rows }),
      ctors,
    })
    mgr.mount(el)
    const initialFits = tracker.fits
    const initialAtlasClears = tracker.atlasClears
    assert.equal(resizeEvents.length, 1)

    // Freeze fit -> fitIfVisible & scheduleFit MUST be skipped
    mgr.setFitFrozen(true)
    assert.equal(mgr.isFitFrozen, true)
    assert.equal(mgr.fitIfVisible(true), false)
    mgr.scheduleFit(true)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(tracker.fits, initialFits)

    // Unfreeze -> flushes one debounced fit
    mgr.setFitFrozen(false)
    assert.equal(mgr.isFitFrozen, false)
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(tracker.fits, initialFits + 1)

    // getTerminal() returns live xterm instance until disposed
    assert.ok(mgr.getTerminal() === mgr.instance)

    // Theme switch calls public clearTextureAtlas() and refreshCanvas()
    const initialRefreshes = tracker.terminals[0]!.refreshCount
    mgr.setTheme('light')
    assert.ok(tracker.atlasClears > initialAtlasClears)
    assert.ok(tracker.terminals[0]!.refreshCount > initialRefreshes)
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)

    mgr.dispose()
    assert.equal(mgr.getTerminal(), null)
    el.remove()
  })

  test('copy-on-select respects >4px drag threshold, copyTextPreservingFocus restores activeElement, OSC 52 rejects read queries, and mobile viewport pan translates GPU canvas', async () => {
    ensureHappyDom({ react: React })

    // 1. copyTextPreservingFocus fallback restores document.activeElement
    const prevClipboard = navigator.clipboard
    const prevExecCommand = document.execCommand
    let execCalled = false
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    document.execCommand = ((cmd: string) => {
      if (cmd === 'copy') {
        execCalled = true
        return true
      }
      return false
    }) as typeof document.execCommand

    const focusTarget = document.createElement('textarea')
    document.body.appendChild(focusTarget)
    focusTarget.focus()
    assert.ok(document.activeElement === focusTarget)

    try {
      const copied = await copyTextPreservingFocus('hello-lan-clipboard')
      assert.equal(copied, true)
      assert.equal(execCalled, true)
      assert.ok(document.activeElement === focusTarget)
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: prevClipboard, configurable: true })
      document.execCommand = prevExecCommand
      focusTarget.remove()
    }

    // 2. Copy-on-select drag threshold (>4px)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const copiedTexts: string[] = []
    let currentSel = 'selected-command'
    const fakeTerm = {
      hasSelection: () => currentSel.length > 0,
      getSelection: () => currentSel,
      clearSelection: () => {
        currentSel = ''
      },
    }
    const detach = attachCopyOnSelect({
      container,
      getTerminal: () => fakeTerm as never,
      isEnabled: () => true,
      copyImpl: async (txt) => {
        copiedTexts.push(txt)
        return true
      },
    })

    const downEvt = typeof PointerEvent !== 'undefined' ? 'pointerdown' : 'mousedown'
    const upEvt = typeof PointerEvent !== 'undefined' ? 'pointerup' : 'mouseup'
    const EventCtor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent

    // Small click (<=4px) -> MUST NOT copy
    container.dispatchEvent(new EventCtor(downEvt, { clientX: 10, clientY: 10, button: 0 }))
    container.dispatchEvent(new EventCtor(upEvt, { clientX: 13, clientY: 12, button: 0 }))
    await Promise.resolve()
    assert.equal(copiedTexts.length, 0)

    // Drag >4px -> MUST copy
    container.dispatchEvent(new EventCtor(downEvt, { clientX: 10, clientY: 10, button: 0 }))
    container.dispatchEvent(new EventCtor(upEvt, { clientX: 40, clientY: 10, button: 0 }))
    await Promise.resolve()
    assert.deepEqual(copiedTexts, ['selected-command'])

    detach()
    container.remove()

    // 3. OSC 52 decoder + real @xterm/xterm parser: accepts raw & tmux DCS passthrough (BEL/ST, chunk-split >2048B), rejects '?' query
    assert.equal(decodeOsc52Payload('c;aGVsbG8='), 'hello')
    assert.equal(decodeOsc52Payload('c;?'), null)
    const xtermPkg = await import('@xterm/xterm')
    const XtermTerminalCtor = xtermPkg.Terminal ?? (xtermPkg.default as { Terminal: typeof xtermPkg.Terminal }).Terminal
    const realTerm = new XtermTerminalCtor({ allowProposedApi: true })
    const decodedClipboards: string[] = []
    realTerm.parser.registerOscHandler(52, (payload) => {
      const text = decodeOsc52Payload(payload)
      if (text !== null) decodedClipboards.push(text)
      return true
    })
    const writeChunk = (chunk: string) => new Promise<void>((res) => realTerm.write(chunk, res))
    const longReply = 'Copied response: ' + 'x'.repeat(4_000)
    const longB64 = Buffer.from(longReply, 'utf8').toString('base64')
    await writeChunk(`\x1b]52;c;${longB64}\x07`)
    // tmux DCS passthrough split right between doubled ESC bytes and across Base64 payload
    await writeChunk('\x1bPtmux;\x1b')
    await writeChunk(`\x1b]52;c;${longB64.slice(0, 2_500)}`)
    await writeChunk(`${longB64.slice(2_500)}\x07\x1b\\`)
    await writeChunk('\x1bPtmux;\x1b\x1b]52;c;aGVsbG8=\x1b\x1b\\\x1b\\')
    await writeChunk('CLEAN')
    assert.deepEqual(decodedClipboards, [longReply, longReply, 'hello'])
    assert.equal(realTerm.buffer.active.getLine(0)?.translateToString(true), 'CLEAN')
    realTerm.dispose()

    // 4. Mobile viewport pan applies GPU translate3d without resizing tmux rows
    const panEl = document.createElement('div')
    document.body.appendChild(panEl)
    const pan = attachMobileViewportPan(panEl, () => 0.9, {
      getLockedHeight: () => 600,
      getVisibleHeight: () => 300,
    })
    pan.setActive(true)
    assert.ok(pan.getOffsetPx() > 0)
    assert.ok(panEl.style.transform.includes('translate3d(0, -'))
    pan.setActive(false)
    assert.equal(pan.getOffsetPx(), 0)
    assert.equal(panEl.style.transform, '')
    pan.dispose()
    panEl.remove()
  })

  test('TerminalWorkspaceScreen hides builtin:changes split button cleanly when builtin:changes is disabled', async () => {
    const { ctors } = createFakeXtermCtors()
    const harness = createHarness({
      locale: 'zh-CN',
      plugins: [{ id: 'builtin:changes', enabled: false, status: 'disabled' } as PluginSummary],
      docs: makeScreenDocs([{ id: 'term-local-1', cwd: '/workspace/proj', title: 'shell · proj' }], { items: [] }),
    })
    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-local-1' }, inlineDrawer: true,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-no-changes' }).wsOptionsOverride,
        xtermCtors: ctors,
      }),
      harness,
      ({ container }) => {
        assert.ok(container.querySelector('[data-testid="terminal-split-changes-btn"]') === null)
      },
      { multiDocHosted: true, active: true },
    )
  })

  test('TerminalWorkspaceScreen renders single unified 46px topbar (no .term-viewport-bar, no node·cwd in .pane-actions), floating desktop SendBox, ... menu actions, typed Screen tabStatusTone, and mobile-only New Terminal as the first ... menu item', async () => {
    const { ctors } = createFakeXtermCtors()
    const tabMetaUpdates: ScreenTabMetaUpdate[] = []
    const harness = createHarness({
      locale: 'en',
      docs: makeScreenDocs(
        [{ id: 'term-wired-1', cwd: '/workspace/helmx', title: 'agy · helmx', presetId: 'agy' }],
        {
          attentionCount: 1, attentionTone: 'warn', hasWorking: false,
          items: [{
            id: 'term-wired-1', processState: 'running', signalKind: 'needs_attention',
            unreadAttention: true, attachedClients: 1,
          }],
        },
      ),
    })

    ensureHappyDom({ react: React })
    const hostActionsSlot = document.createElement('div')
    hostActionsSlot.className = 'pane-actions'
    document.body.appendChild(hostActionsSlot)

    try {
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          params: { id: 'term-wired-1' }, inlineDrawer: true,
          wsOptionsOverride: makeWsOptions({ ticket: 'tkt-wired' }).wsOptionsOverride,
          xtermCtors: ctors,
        }),
        harness,
        async ({ container }) => {
          assert.ok(tabMetaUpdates.some((m) => m.title === 'agy · helmx'))
          assert.ok(tabMetaUpdates.every((m) => m.statusTone === undefined))
          assert.ok(container.querySelector('.term-viewport-bar') === null)
          assert.equal((hostActionsSlot.textContent ?? '').includes('/workspace/helmx'), false)
          assert.equal((hostActionsSlot.textContent ?? '').includes('local ·'), false)

          const topbarNewTerminal = mustQuery(hostActionsSlot, '[data-testid="terminal-topbar-new-terminal"]')
          assert.ok(topbarNewTerminal.classList.contains('term-topbar-new-terminal-btn'))
          assert.ok((topbarNewTerminal.textContent ?? '').includes('New Terminal'))

          const sendBoxToggle = mustQuery<HTMLButtonElement>(
            hostActionsSlot, '[data-testid="terminal-desktop-sendbox-toggle"]',
          )
          assert.ok(container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
          await actClick(sendBoxToggle)
          const sendBoxEl = mustQuery(container, '[data-testid="terminal-sendbox"]')
          assert.equal(sendBoxEl.getAttribute('data-mode'), 'desktop')
          assert.ok(sendBoxEl.classList.contains('term-sendbox-root--desktop'))
          mustQuery(sendBoxEl, '.term-sendbox-card')
          mustQuery(sendBoxEl, '.term-sendbox-row')
          assert.ok(sendBoxEl.querySelector('.term-sendbox-footer') === null)
          assert.ok(sendBoxEl.querySelector('[data-testid="terminal-sendbox-at-btn"]') === null)
          mustQuery(sendBoxEl, '[data-testid="terminal-sendbox-split-send"]')
          mustQuery(sendBoxEl, '[data-testid="terminal-sendbox-send"]')
          mustQuery(sendBoxEl, '[data-testid="terminal-sendbox-send-menu"]')

          await actKey(mustQuery<HTMLTextAreaElement>(sendBoxEl, '[data-testid="terminal-sendbox-input"]'), 'Escape')
          assert.ok(container.querySelector('[data-testid="terminal-sendbox"]') === null)

          const openMoreMenu = async (): Promise<Element> => {
            await actFlush(20)
            await actKey(
              mustQuery<HTMLButtonElement>(hostActionsSlot, '[data-testid="terminal-more-menu-trigger"]'),
              'Enter',
            )
            return mustQuery(document.body, '[data-testid="terminal-more-menu"]')
          }

          const menu = await openMoreMenu()
          const menuText = menu.textContent ?? ''
          assert.ok(!menuText.includes('local · /workspace/helmx'))
          assert.ok(menu.querySelector('.helmx-dropdown-label') === null)
          const expectedMenuItems = [
            'Find', 'Links', 'Select Text', 'Rename', 'Clear Screen',
            'Redraw', 'Manage Presets', 'Show Bottom Keybar', 'Restart', 'Close Terminal',
          ]
          for (const item of expectedMenuItems) {
            assert.ok(menuText.includes(item), `expected menu to include ${item}`)
          }
          assert.ok(!menuText.includes('Increase Font Size'))
          assert.ok(!menuText.includes('Decrease Font Size'))

          await actClick(mustButtonByText(menu, 'Links', { includes: true, selector: '[role="menuitem"]' }))
          mustQuery(container, '[data-testid="terminal-url-drawer"]')

          const menu2 = await openMoreMenu()
          await actClick(
            mustButtonByText(menu2, 'Show Bottom Keybar', { includes: true, selector: '[role="menuitem"]' }),
          )
          assert.equal(
            container.querySelector('[data-testid="terminal-mobile-controls"]')?.getAttribute('data-visibility'),
            'show',
          )

          assert.ok(container.querySelector('.cwd-picker-row') === null)
          const menu3 = await openMoreMenu()
          const firstMenuItem = mustQuery<HTMLElement>(menu3, '[role="menuitem"]')
          assert.equal(firstMenuItem.getAttribute('data-testid'), 'terminal-menu-new-terminal')
          assert.ok((firstMenuItem.textContent ?? '').includes('New Terminal'))
          await actClick(firstMenuItem)
          mustQuery(container, '.cwd-picker-row')
        },
        {
          hosted: true, headerActionsSlot: hostActionsSlot, multiDocHosted: true, active: true,
          onTabMetaChange: (meta) => tabMetaUpdates.push(meta),
        },
      )
    } finally {
      hostActionsSlot.remove()
    }
  })

  test('buildXtermTheme supports Quiet Paper Light Mode (#f4f4f6) and Dracula Dark Mode (#1e1e1e), follows host theme by default, and allows Light/Dark override via ... menu & settings', async () => {
    const parseHexRgb = (hex: string | undefined): [number, number, number] => {
      assert.ok(typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex), `expected 6-digit hex, got ${String(hex)}`)
      return [
        parseInt(hex.slice(1, 3), 16),
        parseInt(hex.slice(3, 5), 16),
        parseInt(hex.slice(5, 7), 16),
      ]
    }
    const relativeLuminance = (hex: string | undefined): number => {
      const [r, g, b] = parseHexRgb(hex).map((v) => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      }) as [number, number, number]
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const contrastRatio = (a: string, b: string): number => {
      const la = relativeLuminance(a)
      const lb = relativeLuminance(b)
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
    }

    // 1. Canonical Dark & Quiet Paper Light palette invariants (low-glare Soft Ink + gentle 2.5 contrast floor)
    assert.equal(LIGHT_MODE_MINIMUM_CONTRAST_RATIO, 2.5)
    assert.equal(TERMINAL_DARK_THEME.background, '#1e1e1e')
    assert.equal(TERMINAL_DARK_THEME.foreground, '#f8f8f2')
    assert.equal(TERMINAL_DARK_THEME.cursor, '#a78bfa')
    assert.equal(TERMINAL_DARK_THEME.green, '#50fa7b')

    assert.equal(TERMINAL_LIGHT_THEME.background, '#f4f4f6')
    assert.equal(TERMINAL_LIGHT_THEME.foreground, '#2e313d')
    assert.equal(TERMINAL_LIGHT_THEME.cursor, '#5258cc')
    const primaryLightInkKeys = [
      'foreground',
      'cursor',
      'black',
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'brightYellow',
      'brightWhite',
    ] as const
    for (const key of primaryLightInkKeys) {
      const ratio = contrastRatio(TERMINAL_LIGHT_THEME[key], TERMINAL_LIGHT_THEME.background)
      assert.ok(
        ratio >= 4.5,
        `TERMINAL_LIGHT_THEME.${key} (${TERMINAL_LIGHT_THEME[key]}) contrast ${ratio.toFixed(2)} must be >= 4.5 on ${TERMINAL_LIGHT_THEME.background}`,
      )
    }
    const softSecondaryLightInkKeys = [
      'white',
      'brightBlack',
      'brightRed',
      'brightGreen',
      'brightBlue',
      'brightMagenta',
      'brightCyan',
    ] as const
    for (const key of softSecondaryLightInkKeys) {
      const ratio = contrastRatio(TERMINAL_LIGHT_THEME[key], TERMINAL_LIGHT_THEME.background)
      assert.ok(
        ratio >= 3.8,
        `TERMINAL_LIGHT_THEME.${key} (${TERMINAL_LIGHT_THEME[key]}) contrast ${ratio.toFixed(2)} must be >= 3.8 on ${TERMINAL_LIGHT_THEME.background}`,
      )
    }
    // ANSI white luminance must exceed colored backgrounds so inverted status pills lift light rather than darken.
    const whiteLum = relativeLuminance(TERMINAL_LIGHT_THEME.white)
    for (const bgKey of ['red', 'green', 'blue', 'magenta', 'cyan'] as const) {
      assert.ok(
        whiteLum > relativeLuminance(TERMINAL_LIGHT_THEME[bgKey]),
        `TERMINAL_LIGHT_THEME.white luminance must exceed ${bgKey}`,
      )
    }

    // 2. buildXtermTheme keeps exact canonical background/foreground/cursorAccent and isolates buckets on ANSI channels
    const lightBuilt = buildXtermTheme('light')
    assert.equal(lightBuilt.background, '#f4f4f6')
    assert.equal(lightBuilt.foreground, '#2e313d')
    assert.equal(lightBuilt.cursorAccent, '#f4f4f6')
    assert.equal(lightBuilt.cursor, '#5258cc')
    assert.ok(relativeLuminance(lightBuilt.background) > 0.85)
    assert.ok(relativeLuminance(lightBuilt.foreground) < 0.05)

    const darkBuilt = buildXtermTheme('dark')
    assert.equal(darkBuilt.background, '#1e1e1e')
    assert.equal(darkBuilt.foreground, '#f8f8f2')
    assert.equal(darkBuilt.cursorAccent, '#1e1e1e')
    assert.equal(darkBuilt.cursor, '#a78bfa')
    assert.ok(relativeLuminance(darkBuilt.background) < 0.05)
    assert.ok(relativeLuminance(darkBuilt.foreground) > 0.7)

    const darkIsolated = buildXtermTheme('dark', 'term-theme-dual')
    assert.equal(darkIsolated.background, '#1e1e1e')
    assert.equal(darkIsolated.foreground, '#f8f8f2')
    assert.equal(darkIsolated.cursorAccent, '#1e1e1e')
    assert.notEqual(darkIsolated.blue, TERMINAL_DARK_THEME.blue)

    // 3. XtermManager applies minimumContrastRatio 2.5 in Light Mode, 1 in Dark Mode, and tern-aligned 400/600 font weights
    ensureHappyDom({ react: React })
    const { ctors, tracker } = createFakeXtermCtors()
    const mgr = new XtermManager({
      leaseId: 'term-theme-dual',
      theme: 'light',
      fontSize: 14,
      active: false,
      ctors,
    })
    assert.equal(tracker.terminals[0]!.options['fontWeight'], '400')
    assert.equal(tracker.terminals[0]!.options['fontWeightBold'], '600')
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string }).background, '#f4f4f6')
    assert.equal((tracker.terminals[0]!.options['theme'] as { foreground?: string }).foreground, '#2e313d')
    mgr.setTheme('dark')
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], 1)
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string }).background, '#1e1e1e')
    assert.equal((tracker.terminals[0]!.options['theme'] as { foreground?: string }).foreground, '#f8f8f2')
    assert.equal((tracker.terminals[0]!.options['theme'] as { blue?: string }).blue, darkIsolated.blue)
    mgr.setTheme('light')
    assert.equal(tracker.terminals[0]!.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
    assert.equal((tracker.terminals[0]!.options['theme'] as { background?: string }).background, '#f4f4f6')
    mgr.dispose()

    // 4. TerminalWorkspaceScreen in Light Mode defaults to Light canvas ('follow') and lets user cycle follow -> light -> dark -> follow in ... menu
    const screenHarness = createHarness({
      locale: 'zh-CN',
      theme: 'light',
      docs: makeScreenDocs(
        [{ id: 'term-light-1', cwd: '/workspace/helmx', title: 'agy · helmx', presetId: 'agy' }],
        { items: [] },
      ),
    })

    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-light-1' }, inlineDrawer: true,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-light' }).wsOptionsOverride,
        xtermCtors: ctors,
      }),
      screenHarness,
      async ({ container }) => {
        const vp = mustQuery(container, '[data-testid="terminal-viewport"]')
        assert.equal(vp.getAttribute('data-canvas-theme'), 'light')
        const liveTerm = tracker.terminals[tracker.terminals.length - 1]!
        assert.equal(liveTerm.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
        assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) > 0.85)

        const clickThemeMenuItem = async (expectedLabelBeforeClick: string): Promise<void> => {
          const trigger = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-more-menu-trigger"]')
          await actKey(trigger, 'Enter')
          const item = mustQuery(container, '[data-testid="terminal-menu-theme-mode"]')
          assert.ok((item.textContent ?? '').includes(expectedLabelBeforeClick))
          await actClick(item)
          await waitFor(() => document.activeElement === trigger, {
            message: '... menu must return focus to its trigger after an item closes it',
          })
        }

        await clickThemeMenuItem('跟随界面')
        assert.equal(vp.getAttribute('data-canvas-theme'), 'light')
        assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) > 0.85)

        await clickThemeMenuItem('浅色')
        assert.equal(vp.getAttribute('data-canvas-theme'), 'dark')
        assert.equal(liveTerm.options['minimumContrastRatio'], 1)
        assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) < 0.05)

        await clickThemeMenuItem('深色')
        assert.equal(vp.getAttribute('data-canvas-theme'), 'light')
        assert.equal(liveTerm.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
        assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) > 0.85)
      },
      { multiDocHosted: true, active: true },
    )
  })

  test('XtermManager holds mobile same-width height-only ResizeObserver events for 180ms, debounces remote resizes, keeps single-lease WebGL warm across non-terminal switches until preempted, and sets rescaleOverlappingGlyphs', async () => {
    assert.equal(MOBILE_HEIGHT_SETTLE_MS, 180)
    assert.equal(REMOTE_REPORT_DEBOUNCE_MS, 150)

    ensureHappyDom({ react: React })
    const { ctors, tracker } = createFakeXtermCtors()
    const resizeEvents: Array<{ cols: number; rows: number }> = []
    const ro = stubResizeObserver()

    let rect = { width: 390, height: 700 }
    class DynamicFitAddon {
      private term: FakeTerminal | null = null
      activate(term: FakeTerminal): void { this.term = term }
      fit(): void {
        tracker.fits += 1
        if (this.term) {
          this.term.cols = Math.max(20, Math.floor(rect.width / 8))
          this.term.rows = Math.max(5, Math.floor(rect.height / 20))
        }
      }
      dispose(): void {}
    }
    const dynCtors: XtermAddonConstructors = {
      ...ctors,
      FitAddonCtor: DynamicFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'],
    }

    const el = document.createElement('div')
    document.body.appendChild(el)
    el.getBoundingClientRect = () => makeRect(rect.width, rect.height)

    const mgr = new XtermManager({
      leaseId: 'term-mobile-guard', fontSize: 13, active: true, isMobile: () => true,
      mobileHeightSettleMs: 35, resizeDebounceMs: 15,
      onResize: (cols, rows) => resizeEvents.push({ cols, rows }), ctors: dynCtors,
    })

    try {
      mgr.mount(el)
      const fakeTerm = tracker.terminals[tracker.terminals.length - 1]!
      assert.equal(fakeTerm.options['rescaleOverlappingGlyphs'], true)
      assert.equal(resizeEvents.length, 1)
      assert.deepEqual(resizeEvents[0], { cols: 48, rows: 35 })

      const fitsAfterMount = tracker.fits
      assert.equal(mgr.fitIfVisible(false), false)
      assert.equal(tracker.fits, fitsAfterMount)

      rect = { width: 390, height: 420 }
      ro.trigger(390, 420)
      await new Promise((r) => setTimeout(r, 12))
      assert.equal(tracker.fits, fitsAfterMount)
      assert.equal(resizeEvents.length, 1)

      mgr.setFitFrozen(true)
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(tracker.fits, fitsAfterMount)
      assert.equal(resizeEvents.length, 1)

      rect = { width: 390, height: 700 }
      const refreshesBefore = fakeTerm.refreshCount
      mgr.setFitFrozen(false)
      assert.ok(fakeTerm.refreshCount > refreshesBefore)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(resizeEvents.length, 1)

      rect = { width: 390, height: 640 }
      ro.trigger(390, 640)
      await new Promise((r) => setTimeout(r, 12))
      assert.equal(resizeEvents.length, 1)
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(resizeEvents.length, 2)
      assert.deepEqual(resizeEvents[1], { cols: 48, rows: 32 })

      // 4. Single-lease WebGL stays warm while inactive (e.g. switching to a conversation tab)
      //    with zero idle self-destruction, and yields immediately when preempted by another terminal.
      const webglDisposalsBefore = tracker.webglDisposals
      const webglCreationsBefore = tracker.webglCreations
      mgr.setActive(false)
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(mgr.hasWebgl, true)
      assert.equal(tracker.webglDisposals, webglDisposalsBefore)
      mgr.setActive(true)
      assert.equal(mgr.hasWebgl, true)
      assert.equal(tracker.webglDisposals, webglDisposalsBefore)
      assert.equal(tracker.webglCreations, webglCreationsBefore)

      // LRU WebGL eviction triggers only when the lease cap is exceeded (e.g. cap = 1)
      mgr.setActive(false)
      setMaxWebglLeasesForTest(1)
      const peerEl = document.createElement('div')
      document.body.appendChild(peerEl)
      const peerMgr = new XtermManager({
        leaseId: 'term-mobile-peer',
        fontSize: 13,
        active: true,
        ctors: dynCtors,
      })
      try {
        peerMgr.mount(peerEl)
        assert.equal(mgr.hasWebgl, false)
        assert.equal(peerMgr.hasWebgl, true)
        assert.equal(tracker.webglDisposals, webglDisposalsBefore + 1)
      } finally {
        peerMgr.dispose()
        peerEl.remove()
        setMaxWebglLeasesForTest(null)
      }

      // 5. Public getMobilePanMetrics() detects attached dropdown rows with ZERO `_core` access
      fakeTerm.bufferLines.length = 0
      for (let i = 0; i < 12; i += 1) {
        fakeTerm.bufferLines.push({
          text: i === 2 ? '> /model' : i >= 4 && i <= 7 ? `  option-${i}` : '',
          isWrapped: false,
        })
      }
      fakeTerm.buffer.active.cursorY = 2
      fakeTerm.buffer.active.baseY = 0
      const metrics = mgr.getMobilePanMetrics()
      assert.ok(metrics !== null)
      assert.equal(metrics.cursorY, 2)
      assert.equal(metrics.contentBottomRow, 7)
    } finally {
      mgr.dispose()
      el.remove()
    }
  })

  test('proposeExactDimensions computes full-bleed cols/rows using public DOM metrics with mobile 0px vs desktop 4px scrollbar width and headless fallback', async () => {
    ensureHappyDom({ react: React })
    const container = document.createElement('div')
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    container.appendChild(screen)
    document.body.appendChild(container)

    try {
      // Container is 800x480 with 0 padding; rendered screen is 640x384 at 80x24 -> cell = 8x16px
      Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => 800 })
      Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => 480 })
      container.style.padding = '0px'
      screen.getBoundingClientRect = () =>
        ({
          width: 640,
          height: 384,
          top: 0,
          left: 0,
          right: 640,
          bottom: 384,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect

      const term = { cols: 80, rows: 24, element: container }

      // 1. Mobile (scrollbarWidth = 0, zero padding): floor(800 / 8) = 100 cols, floor(480 / 16) = 30 rows
      const mobileDims = proposeExactDimensions(term, container, () => ({ cols: 50, rows: 10 }), true)
      assert.deepEqual(mobileDims, { cols: 100, rows: 30 })

      // 2. Desktop (scrollbarWidth = 4, zero padding): floor((800 - 4) / 8) = 99 cols (never subtracts stock 14px -> 98)
      const desktopDims = proposeExactDimensions(term, container, () => ({ cols: 50, rows: 10 }), false)
      assert.deepEqual(desktopDims, { cols: 99, rows: 30 })

      // 3. Non-zero container padding is subtracted cleanly
      container.style.padding = '16px 8px'
      const paddedMobile = proposeExactDimensions(term, container, () => ({ cols: 50, rows: 10 }), true)
      assert.deepEqual(paddedMobile, { cols: 98, rows: 28 })

      // 4. Before first render (0x0 screen rect in headless DOM) -> cleanly falls back to fallbackPropose()
      screen.getBoundingClientRect = () =>
        ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
      const fallback = proposeExactDimensions(term, container, () => ({ cols: 77, rows: 22 }), false)
      assert.deepEqual(fallback, { cols: 77, rows: 22 })

      // 5. Cold open before first layout paint: screenRect is 0x0, but xterm/WebGL already wrote
      //    inline `.xterm-screen` CSS dimensions -> computes exact cols/rows on frame 0 (zero col jump)
      container.style.padding = '0px'
      screen.style.width = '640px'
      screen.style.height = '384px'
      assert.deepEqual(proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), false), {
        cols: 99,
        rows: 30,
      })
      assert.deepEqual(proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), true), {
        cols: 100,
        rows: 30,
      })

      // 6. Cold open before inline screen dimensions: `.xterm-char-measure-element` computes exact cols
      screen.style.width = ''
      screen.style.height = ''
      const charMeasure = document.createElement('span')
      charMeasure.className = 'xterm-char-measure-element'
      charMeasure.textContent = 'W'.repeat(32)
      charMeasure.getBoundingClientRect = () =>
        ({ width: 256, height: 16, top: 0, left: 0, right: 256, bottom: 16, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
      container.appendChild(charMeasure)
      assert.deepEqual(proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), false), {
        cols: 99,
        rows: 30,
      })
      assert.deepEqual(proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), true), {
        cols: 100,
        rows: 30,
      })
      charMeasure.remove()

      // 7. Cold open with OffscreenCanvas measurer (no char-measure-element, only `.xterm-viewport` present):
      //    compensates FitAddon's 15px scrollbar subtraction against desktop 4px scrollbar
      const viewport = document.createElement('div')
      viewport.className = 'xterm-viewport'
      Object.defineProperty(viewport, 'offsetWidth', { configurable: true, get: () => 800 })
      container.appendChild(viewport)
      // FitAddon subtracted 15px: floor((800 - 15) / 8) = 98 cols -> compensated desktop (4px) = 99 cols
      assert.deepEqual(proposeExactDimensions(term, container, () => ({ cols: 98, rows: 30 }), false), {
        cols: 99,
        rows: 30,
      })
      viewport.remove()
    } finally {
      container.remove()
    }
  })

  test('attachTouchInertiaScroll triggers 320ms long-press drag-selection (mousedown/mousemove/mouseup), vibrates 40ms, auto-copies selection without clearing it, suppresses ghost-click touchend, and cancels when moved >8px', async () => {
    ensureHappyDom({ react: React })
    const container = document.createElement('div')
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    container.appendChild(screen)
    document.body.appendChild(container)

    const mouseEvents: Array<{
      type: string
      clientX: number
      clientY: number
      button: number
      buttons: number
      shiftKey: boolean
      altKey: boolean
    }> = []
    for (const type of ['mousedown', 'mousemove', 'mouseup'] as const) {
      screen.addEventListener(type, (ev) => {
        const me = ev as MouseEvent
        mouseEvents.push({
          type,
          clientX: me.clientX,
          clientY: me.clientY,
          button: me.button,
          buttons: me.buttons,
          shiftKey: me.shiftKey,
          altKey: me.altKey,
        })
      })
    }

    const vibrated: number[] = []
    const origVibrate = navigator.vibrate
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: (pattern: number) => {
        vibrated.push(pattern)
        return true
      },
    })

    const copiedTexts: string[] = []
    const notifiedCopied: string[] = []
    let currentSelection = ''
    let clearSelectionCalls = 0

    const detach = attachTouchInertiaScroll({
      container,
      getWheelTarget: () => screen,
      longPressMs: 30,
      getTerm: () => ({
        hasSelection: () => currentSelection.length > 0,
        getSelection: () => currentSelection,
        clearSelection: () => {
          clearSelectionCalls += 1
          currentSelection = ''
        },
      } as unknown as import('../src/terminal/client/mobile-helpers.ts').XtermTouchSelectionTarget),
      copyImpl: async (text) => {
        copiedTexts.push(text)
        return true
      },
      onCopied: (text) => notifiedCopied.push(text),
    })

    try {
      assert.equal(LONG_PRESS_MS, 320)
      assert.equal(MOVE_SLOP_PX, 8)

      // 1. Moving > 8px before long-press cancels long-press selection (zero mousedown) & normal touchend is NOT prevented
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]))
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 60, clientY: 50 }]))
      await new Promise((r) => setTimeout(r, 45))
      const cancelTapEnd = makeTouchEvent('touchend', [], [{ clientX: 60, clientY: 50 }])
      container.dispatchEvent(cancelTapEnd)
      assert.equal(mouseEvents.length, 0)
      assert.equal(cancelTapEnd.defaultPrevented, false)

      // 2. Normal quick tap does NOT call preventDefault() on touchend
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 40, clientY: 40 }]))
      const normalTapEnd = makeTouchEvent('touchend', [], [{ clientX: 40, clientY: 40 }])
      container.dispatchEvent(normalTapEnd)
      assert.equal(normalTapEnd.defaultPrevented, false)

      // 3. Stationary hold >= longPressMs -> mousedown (button 0, buttons 1) + vibrate(40) -> drag mousemove -> touchend preventDefault + mouseup + auto-copy (selection kept!)
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 120 }]))
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(vibrated[0], 40)
      assert.equal(mouseEvents.length, 1)
      assert.deepEqual(mouseEvents[0], {
        type: 'mousedown',
        clientX: 100,
        clientY: 120,
        button: 0,
        buttons: 1,
        shiftKey: false,
        altKey: false,
      })

      const moveEv = makeTouchEvent('touchmove', [{ clientX: 180, clientY: 125 }])
      container.dispatchEvent(moveEv)
      assert.equal(moveEv.defaultPrevented, true)
      assert.equal(mouseEvents.length, 2)
      assert.deepEqual(mouseEvents[1], {
        type: 'mousemove',
        clientX: 180,
        clientY: 125,
        button: 0,
        buttons: 1,
        shiftKey: false,
        altKey: false,
      })

      currentSelection = 'selected-command-output'
      const selectEndEv = makeTouchEvent('touchend', [], [{ clientX: 180, clientY: 125 }])
      container.dispatchEvent(selectEndEv)
      await Promise.resolve()
      assert.equal(selectEndEv.defaultPrevented, true)
      assert.equal(mouseEvents.length, 3)
      assert.deepEqual(mouseEvents[2], {
        type: 'mouseup',
        clientX: 180,
        clientY: 125,
        button: 0,
        buttons: 0,
        shiftKey: false,
        altKey: false,
      })
      assert.deepEqual(copiedTexts, ['selected-command-output'])
      assert.deepEqual(notifiedCopied, ['selected-command-output'])
      // Selection highlight MUST remain visible after touchend (never clearSelection)
      assert.equal(clearSelectionCalls, 0)
      assert.equal(currentSelection, 'selected-command-output')
    } finally {
      detach()
      Object.defineProperty(navigator, 'vibrate', { configurable: true, value: origVibrate })
      container.remove()
    }
  })

  test('mobile TUI touch-selection captures touchmove before .xterm-screen, enforces force-selection modifiers, locks textarea before mousedown, dispatches deterministically on .xterm-screen, and deduplicates touch copy', async () => {
    ensureHappyDom({ react: React })

    // 1. resolveTouchSelectionModifiers matches @xterm/xterm platform & mouse-reporting predicates
    const modContainer = document.createElement('div')
    const xtermRoot = document.createElement('div')
    xtermRoot.className = 'terminal xterm'
    modContainer.appendChild(xtermRoot)
    document.body.appendChild(modContainer)

    try {
      for (const p of ['iPhone', 'MacIntel']) {
        assert.deepEqual(resolveTouchSelectionModifiers(modContainer, p), { shiftKey: false, altKey: false })
      }
      xtermRoot.classList.add('enable-mouse-events')
      for (const [p, expected] of [
        ['iPhone', { shiftKey: true, altKey: false }],
        ['Linux armv8l', { shiftKey: true, altKey: false }],
        ['Win32', { shiftKey: true, altKey: false }],
        ['MacIntel', { shiftKey: false, altKey: true }],
        ['Macintosh', { shiftKey: false, altKey: true }],
      ] as const) {
        assert.deepEqual(resolveTouchSelectionModifiers(modContainer, p), expected)
      }
    } finally {
      modContainer.remove()
    }

    // 2. XtermManager enables macOptionClickForcesSelection: true for iPadOS / MacIntel TUI selection
    const { ctors, tracker } = createFakeXtermCtors()
    const optMgr = new XtermManager({
      leaseId: 'term-mac-opt-force',
      fontSize: 13,
      active: false,
      ctors,
    })
    assert.equal(tracker.terminals[0]!.options['macOptionClickForcesSelection'], true)
    optMgr.dispose()

    // 3. Capture-phase touchmove stops child .xterm-screen touchmove scroll & wheel emission,
    //    fires onSelectionActiveChange(true) BEFORE mousedown & (false) AFTER mouseup,
    //    always dispatches directly on .xterm-screen even when pointer is outside container bounds,
    //    and carries exact force-selection modifier across mousedown/mousemove/mouseup.
    const container = document.createElement('div')
    const xtermEl = document.createElement('div')
    xtermEl.className = 'terminal xterm enable-mouse-events'
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    const helperTa = document.createElement('textarea')
    helperTa.className = 'xterm-helper-textarea'
    const keybarOutside = document.createElement('div')
    keybarOutside.className = 'term-mobile-keybar'
    xtermEl.appendChild(screen)
    container.appendChild(xtermEl)
    container.appendChild(helperTa)
    document.body.appendChild(container)
    document.body.appendChild(keybarOutside)

    const origPlatformDesc = Object.getOwnPropertyDescriptor(navigator, 'platform')
    const origElementFromPoint = document.elementFromPoint
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'iPhone' })
    document.elementFromPoint = () => keybarOutside

    let childScreenTouchMoves = 0
    let wheelEvents = 0
    let panStartCalls = 0
    let panEndCalls = 0
    let panDeltaCalls = 0
    let syntheticWrappedCount = 0
    const timeline: string[] = []
    const capturedMouseEvents: Array<{
      type: string
      targetIsScreen: boolean
      clientX: number
      clientY: number
      shiftKey: boolean
      altKey: boolean
      textareaLockedAtEvent: boolean
    }> = []

    // Child listener simulates @xterm/xterm's built-in `.xterm-screen` `touchmove -> viewport.handleTouchMove`
    screen.addEventListener('touchmove', () => {
      childScreenTouchMoves += 1
    })
    screen.addEventListener('wheel', () => {
      wheelEvents += 1
    })
    for (const type of ['mousedown', 'mousemove', 'mouseup'] as const) {
      screen.addEventListener(type, (ev) => {
        const me = ev as MouseEvent
        timeline.push(type)
        capturedMouseEvents.push({
          type,
          targetIsScreen: ev.target === screen,
          clientX: me.clientX,
          clientY: me.clientY,
          shiftKey: me.shiftKey,
          altKey: me.altKey,
          textareaLockedAtEvent: helperTa.readOnly && helperTa.inputMode === 'none',
        })
      })
    }

    const detach = attachTouchInertiaScroll({
      container,
      getWheelTarget: () => screen,
      longPressMs: 30,
      getTerm: () => ({
        hasSelection: () => true,
        getSelection: () => 'tui-line-selected',
        textarea: helperTa,
      }),
      onSelectionActiveChange: (active) => {
        timeline.push(`selection:${active}`)
        if (active) {
          helperTa.readOnly = true
          helperTa.setAttribute('inputmode', 'none')
          helperTa.inputMode = 'none'
        } else {
          helperTa.readOnly = false
          helperTa.removeAttribute('inputmode')
          helperTa.inputMode = 'text'
        }
      },
      onSyntheticDispatch: (run) => {
        syntheticWrappedCount += 1
        run()
      },
      onPanStart: () => {
        panStartCalls += 1
      },
      onPanEnd: () => {
        panEndCalls += 1
      },
      onVerticalPanDelta: (dy) => {
        panDeltaCalls += 1
        return dy
      },
      copyImpl: async () => true,
    })

    try {
      // 3a. touchstart alone MUST NOT eagerly call onPanStart; tiny jitter (<= 6px) leaves default
      //     untouched so taps still emit click, while horizontal drag locks horizontal with
      //     preventDefault() (preventing mobile Chromium phantom fling tap-suppression after
      //     swiping open the sidebar) WITHOUT stopPropagation() so host drawer swipe still bubbles.
      let bubbledHostMoves = 0
      const onHostTouchMove = () => {
        bubbledHostMoves += 1
      }
      document.body.addEventListener('touchmove', onHostTouchMove)
      try {
        screen.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]))
        assert.equal(panStartCalls, 0)
        const jitterEv = makeTouchEvent('touchmove', [{ clientX: 54, clientY: 50 }])
        screen.dispatchEvent(jitterEv)
        assert.equal(jitterEv.defaultPrevented, false)
        const horizEv = makeTouchEvent('touchmove', [{ clientX: 80, clientY: 52 }])
        screen.dispatchEvent(horizEv)
        assert.equal(horizEv.defaultPrevented, true)
        assert.equal(bubbledHostMoves, 2)
        assert.equal(panStartCalls, 0)
        assert.equal(wheelEvents, 0)
        screen.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 80, clientY: 52 }]))
      } finally {
        document.body.removeEventListener('touchmove', onHostTouchMove)
      }

      // 3b. Long-press -> drag down past container bounds (y = 9999 onto keybarOutside):
      //     capture-phase touchmove MUST block child .xterm-screen touchmove AND emit zero wheel/pan!
      childScreenTouchMoves = 0
      wheelEvents = 0
      panDeltaCalls = 0
      screen.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 120 }]))
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(container.classList.contains('term-touch-selecting'), true)

      const dragDownEv = makeTouchEvent('touchmove', [{ clientX: 120, clientY: 9999 }])
      screen.dispatchEvent(dragDownEv)
      assert.equal(dragDownEv.defaultPrevented, true)
      assert.equal(childScreenTouchMoves, 0)
      assert.equal(wheelEvents, 0)
      assert.equal(panDeltaCalls, 0)
      assert.equal(panStartCalls, 0)

      const endEv = makeTouchEvent('touchend', [], [{ clientX: 120, clientY: 9999 }])
      screen.dispatchEvent(endEv)
      assert.equal(endEv.defaultPrevented, true)
      assert.equal(container.classList.contains('term-touch-selecting'), false)
      assert.equal(helperTa.readOnly, false)

      // Exact ordering: selection:true BEFORE mousedown, selection:false AFTER mouseup
      assert.deepEqual(timeline, [
        'selection:true',
        'mousedown',
        'mousemove',
        'mouseup',
        'selection:false',
      ])
      assert.equal(capturedMouseEvents.length, 3)
      for (const me of capturedMouseEvents) {
        assert.equal(me.targetIsScreen, true)
        assert.equal(me.shiftKey, true)
        assert.equal(me.altKey, false)
        assert.equal(me.textareaLockedAtEvent, true)
      }
      assert.equal(capturedMouseEvents[1]!.clientY, 9999)
      assert.equal(syntheticWrappedCount, 3)

      // 3c. Normal vertical scroll drag locks vertical, captures before child .xterm-screen, lazily starts pan, and emits wheel
      childScreenTouchMoves = 0
      wheelEvents = 0
      screen.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 200 }]))
      assert.equal(panStartCalls, 0)
      screen.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 100, clientY: 150 }]))
      assert.equal(panStartCalls, 1)
      assert.equal(childScreenTouchMoves, 0)
      assert.ok(wheelEvents >= 1)
      screen.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 100, clientY: 150 }]))
      assert.equal(panEndCalls, 1)
    } finally {
      detach()
      if (origPlatformDesc) {
        Object.defineProperty(navigator, 'platform', origPlatformDesc)
      } else {
        Object.defineProperty(navigator, 'platform', { configurable: true, value: '' })
      }
      document.elementFromPoint = origElementFromPoint
      container.remove()
      keybarOutside.remove()
    }

    // 4. attachCopyOnSelect ignores PointerEvent with pointerType === 'touch' while still auto-copying mouse drag
    if (typeof PointerEvent !== 'undefined') {
      const copyContainer = document.createElement('div')
      document.body.appendChild(copyContainer)
      const copied: string[] = []
      const fakeTerm = {
        hasSelection: () => true,
        getSelection: () => 'copied-once-only',
      }
      const detachCopy = attachCopyOnSelect({
        container: copyContainer,
        getTerminal: () => fakeTerm as never,
        isEnabled: () => true,
        copyImpl: async (txt) => {
          copied.push(txt)
          return true
        },
      })
      try {
        // Touch pointer drag -> MUST be ignored (mobile-helpers owns touch copy)
        copyContainer.dispatchEvent(
          new PointerEvent('pointerdown', {
            pointerType: 'touch',
            clientX: 10,
            clientY: 10,
            button: 0,
          }),
        )
        copyContainer.dispatchEvent(
          new PointerEvent('pointerup', {
            pointerType: 'touch',
            clientX: 80,
            clientY: 40,
            button: 0,
          }),
        )
        await Promise.resolve()
        assert.equal(copied.length, 0)

        // Mouse pointer drag -> MUST auto-copy
        copyContainer.dispatchEvent(
          new PointerEvent('pointerdown', {
            pointerType: 'mouse',
            clientX: 10,
            clientY: 10,
            button: 0,
          }),
        )
        copyContainer.dispatchEvent(
          new PointerEvent('pointerup', {
            pointerType: 'mouse',
            clientX: 80,
            clientY: 40,
            button: 0,
          }),
        )
        await Promise.resolve()
        assert.deepEqual(copied, ['copied-once-only'])
      } finally {
        detachCopy()
        copyContainer.remove()
      }
    }

    // 5. TerminalViewport integration: long-press synchronously locks textarea BEFORE mousedown
    const vpSetup = createFakeXtermCtors()
    const vpHarness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const vpTerminal = makeTerminalViewItem({ id: 'term-touch-select-vp', title: 'tui @ mobile' })
    setLongPressMsForTest(30)
    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: vpTerminal, active: true,
          wsOptionsOverride: makeWsOptions({ ticket: 'tkt-touch-vp' }).wsOptionsOverride,
          xtermCtors: vpSetup.ctors,
        }),
        vpHarness,
        async ({ container }) => {
          await actFlush(10)
          const liveTerm = vpSetup.tracker.terminals[vpSetup.tracker.terminals.length - 1]!
          const helper = liveTerm.textarea!
          const xtermHost = mustQuery(container, '[data-testid="terminal-xterm-container"]')
          const screenEl = mustQuery(xtermHost, '.xterm-screen')

          let lockedWhenMousedownFired = false
          screenEl.addEventListener('mousedown', () => {
            lockedWhenMousedownFired = helper.readOnly && helper.inputMode === 'none'
          })

          await act(async () => {
            screenEl.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 60, clientY: 60 }]))
            await new Promise((r) => setTimeout(r, 45))
          })

          assert.equal(lockedWhenMousedownFired, true)
          assert.equal(xtermHost.classList.contains('term-touch-selecting'), true)
          assert.ok(
            (mustQuery(container, '[data-testid="terminal-touch-selecting-indicator"]').textContent ?? '')
              .includes('拖动划选，松手自动复制'),
          )

          const focusBefore = liveTerm.focusCount
          await actClick(xtermHost)
          assert.equal(liveTerm.focusCount, focusBefore)

          await act(async () => {
            screenEl.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 120, clientY: 160 }]))
          })
          assert.equal(xtermHost.classList.contains('term-touch-selecting'), false)
          assert.ok(container.querySelector('[data-testid="terminal-touch-selecting-indicator"]') === null)
          assert.equal(helper.readOnly, false)
          assert.equal(helper.inputMode, 'text')
        },
      )
    } finally {
      setLongPressMsForTest(undefined)
    }
  })

  test('TerminalViewport shows mobile link confirmation pill (Open/Copy/Port Forward/Dismiss), scroll-to-bottom unread line counter, and TextSelectionOverlay Extract Links button', async () => {
    ensureHappyDom({ react: React })
    const origOpen = window.open
    const openedUrls: Array<{ url: string; target?: string; features?: string }> = []
    const mm = stubMatchMedia((q) => q.includes('860px') || q.includes('coarse'), { innerWidth: 390 })
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      openedUrls.push({ url: String(url ?? ''), target, features })
      return null
    }) as typeof window.open

    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN' })
    const controllerRef = React.createRef<TerminalViewportController | null>()
    const remoteTerm = makeTerminalViewItem({ id: 'term-remote-mobile', nodeId: 'gpu-1', title: 'dev-server' })

    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: remoteTerm, active: true, inlineDrawer: true, controllerRef,
          wsOptionsOverride: makeWsOptions({ ticket: 'tkt-mobile' }).wsOptionsOverride,
          xtermCtors: ctors,
        }),
        harness,
        async ({ container }) => {
          const fakeTerm = tracker.terminals[tracker.terminals.length - 1]!
          fakeTerm.bufferLines.length = 0
          fakeTerm.bufferLines.push({ text: 'Local server ready at http://localhost:5173/dashboard', isWrapped: false })

          assert.ok(fakeTerm.linkProviders.length > 0)
          let detectedLinks: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> = []
          fakeTerm.linkProviders[0]!.provideLinks(1, (links) => { detectedLinks = links ?? [] })
          assert.equal(detectedLinks.length, 1)
          assert.equal(detectedLinks[0]!.text, 'http://localhost:5173/dashboard')

          await act(async () => { detectedLinks[0]!.activate(new MouseEvent('click'), detectedLinks[0]!.text) })
          assert.equal(openedUrls.length, 0)

          const linkPill = mustQuery(container, '[data-testid="terminal-mobile-link-pill"]')
          const pillText = linkPill.textContent ?? ''
          for (const s of ['http://localhost:5173/dashboard', '复制', '端口映射', '打开']) assert.ok(pillText.includes(s))

          await actClick(mustButtonByText(linkPill, '端口映射', { includes: true }))
          const pfCall = harness.actionCalls.find(
            (c) => c.pluginId === 'builtin:port-forward' && c.actionId === 'create',
          )
          assert.deepEqual(pfCall?.input, {
            nodeId: 'gpu-1', listenPort: 5173, targetPort: 5173, name: 'dev-server :5173',
          })
          assert.ok(container.querySelector('[data-testid="terminal-mobile-link-pill"]') === null)

          await act(async () => { detectedLinks[0]!.activate(new MouseEvent('click'), detectedLinks[0]!.text) })
          await actClick(
            mustButtonByText(
              mustQuery(container, '[data-testid="terminal-mobile-link-pill"]'), '打开', { includes: true },
            ),
          )
          assert.equal(openedUrls.length, 1)
          assert.equal(openedUrls[0]!.url, 'http://localhost:5173/dashboard')
          assert.ok(container.querySelector('[data-testid="terminal-mobile-link-pill"]') === null)

          await act(async () => { detectedLinks[0]!.activate(new MouseEvent('click'), detectedLinks[0]!.text) })
          mustQuery(container, '[data-testid="terminal-mobile-link-pill"]')
          await actKey(window, 'Escape')
          assert.ok(container.querySelector('[data-testid="terminal-mobile-link-pill"]') === null)

          // 2. Scroll-to-bottom pill
          fakeTerm.buffer.active.baseY = 20
          fakeTerm.buffer.active.viewportY = 5
          await act(async () => { fakeTerm.emitScroll() })
          const scrollPill1 = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-scroll-bottom-pill"]')
          assert.ok((scrollPill1.textContent ?? '').includes('回到底部'))
          assert.equal((scrollPill1.textContent ?? '').includes('新输出'), false)

          fakeTerm.buffer.active.baseY = 27
          await act(async () => { fakeTerm.emitWriteParsed() })
          assert.ok((scrollPill1.textContent ?? '').includes('回到底部 (7 条新输出)'))

          await actClick(scrollPill1)
          assert.equal(fakeTerm.scrollBottomCount, 1)
          assert.ok(container.querySelector('[data-testid="terminal-scroll-bottom-pill"]') === null)

          // 3. TextSelectionOverlay "提取链接" button
          await act(async () => { controllerRef.current?.openSelectMode() })
          mustQuery(container, '[data-testid="terminal-select-overlay"]')
          const extractBtn = mustQuery<HTMLButtonElement>(
            container, '[data-testid="terminal-select-extract-links-btn"]',
          )
          assert.ok((extractBtn.textContent ?? '').includes('提取链接'))
          await actClick(extractBtn)
          assert.ok(container.querySelector('[data-testid="terminal-select-overlay"]') === null)
          assert.ok(
            (mustQuery(container, '[data-testid="terminal-url-drawer"]').textContent ?? '')
              .includes('http://localhost:5173/dashboard'),
          )
        },
      )
    } finally {
      mm.restore()
      window.open = origOpen
    }
  })

  test('TerminalOverviewStage hydrates via list action, aligns status buckets 1:1 with StatusLight, never reorders on click, and uses shared TriageCard & WorkingSet primitives', async () => {
    const { ctors } = createFakeXtermCtors()
    const docs = makeScreenDocs(
      [
        { id: 'term-old', cwd: '/workspace/legacy', title: 'legacy-shell', createdAt: 1000 },
        {
          id: 'term-active', nodeId: 'gpu-1', cwd: '/workspace/helmx', title: 'agy · helmx',
          presetId: 'agy', model: 'gemini-4-neon-high', createdAt: 1500,
        },
        { id: 'term-idle-shell', cwd: '/workspace/docs', title: 'docs-claude', presetId: 'claude', createdAt: 1200 },
      ],
      {
        attentionCount: 1, attentionTone: 'warn', hasWorking: true,
        items: [
          {
            id: 'term-old', processState: 'running', signalKind: 'needs_attention',
            unreadAttention: true, attachedClients: 0,
          },
          {
            id: 'term-active', processState: 'running', signalKind: 'working',
            unreadAttention: false, attachedClients: 2,
          },
          {
            id: 'term-idle-shell', processState: 'running', signalKind: 'unknown',
            unreadAttention: false, attachedClients: 0,
          },
        ],
      },
    )

    const harness = createHarness({
      locale: 'zh-CN',
      docs,
      onAction: (actionId) =>
        actionId === 'list'
          ? {
              items: [
                {
                  id: 'term-old', processState: 'running', unreadAttention: true,
                  attachedClients: 0, lastActivityAt: 2000, nodeOnline: true,
                  agentSignal: {
                    kind: 'needs_attention', source: 'hook', confidence: 'high',
                    summary: 'Waiting for approval', updatedAt: 2000,
                  },
                },
                {
                  id: 'term-active', processState: 'running', unreadAttention: false, attachedClients: 2,
                  foregroundCommand: 'pnpm test', lastActivityAt: 9000, nodeOnline: true,
                  agentSignal: { kind: 'working', source: 'tmux_meta', confidence: 'medium', updatedAt: 9000 },
                },
                {
                  id: 'term-idle-shell', processState: 'running', unreadAttention: false,
                  attachedClients: 0, lastActivityAt: 3000, nodeOnline: true,
                  agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 0 },
                },
              ],
            }
          : { ok: true },
    })

    ensureHappyDom({ react: React })
    const hostSidebarSlot = document.createElement('div')
    const hostToolbarSlot = document.createElement('div')
    document.body.appendChild(hostSidebarSlot)
    document.body.appendChild(hostToolbarSlot)

    try {
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          params: {}, inlineDrawer: true,
          wsOptionsOverride: makeWsOptions({ ticket: 'tkt-overview' }).wsOptionsOverride,
          xtermCtors: ctors,
        }),
        harness,
        async ({ container }) => {
          await actFlush(10)
          assert.ok(harness.actionCalls.some((c) => c.actionId === 'list'))
          assert.equal(container.querySelector('.screen-container')?.getAttribute('data-screen-layout'), 'contained')
          // Overview toolbar keeps its own SearchBox while sidebar search is collapsed by default
          assert.equal(hostToolbarSlot.querySelectorAll('input').length, 1)
          assert.equal(hostSidebarSlot.querySelectorAll('input').length, 0)
          for (const s of ['全部', '需处理', '进行中', '空闲', '已退出', '按状态']) {
            assert.ok((hostToolbarSlot.textContent ?? '').includes(s))
          }

          // Default grouping is by status (`attention` -> `running` -> `idle`) matching StatusLight 1:1
          const sections = [...container.querySelectorAll('.term-overview-section')]
          assert.deepEqual(
            sections.map((el) => el.getAttribute('data-group-key')),
            ['status:attention', 'status:running', 'status:idle'],
          )

          const cards = [...container.querySelectorAll('[data-testid="terminal-overview-card"]')]
          assert.deepEqual(
            cards.map((c) => c.getAttribute('data-terminal-id')),
            ['term-old', 'term-active', 'term-idle-shell'],
          )

          const attentionCard = cards[0]!
          assert.ok(attentionCard.classList.contains('helmx-triage-card-attention'))
          assert.ok((attentionCard.textContent ?? '').includes('Waiting for approval'))
          assert.ok(attentionCard.querySelector('.helmx-select-card-icon') === null)

          const activeCard = cards[1]!
          assert.ok(activeCard.classList.contains('helmx-triage-card-running'))
          for (const s of ['pnpm test', 'gemini-4-neon-high', '2 连接']) {
            assert.ok((activeCard.textContent ?? '').includes(s))
          }

          const quietIdleCard = cards[2]!
          assert.ok(quietIdleCard.classList.contains('helmx-triage-card-quiet'))
          assert.ok(quietIdleCard.querySelector('.helmx-status-light') === null)

          const trigger = mustQuery<HTMLButtonElement>(activeCard, '.helmx-triage-card-open')
          const actionsBtn = mustQuery<HTMLButtonElement>(
            activeCard, '[data-testid="terminal-overview-actions-term-active"]',
          )
          assert.equal(trigger.contains(actionsBtn), false)
          assert.equal(activeCard.querySelectorAll('.helmx-triage-card-actions button').length, 1)

          // Sidebar list rows omit leading icons and use quiet weight for non-emphasized terminals
          assert.equal(hostSidebarSlot.querySelectorAll('.helmx-working-set-row-open svg').length, 0)
          assert.equal(hostSidebarSlot.querySelectorAll('.helmx-working-set-row-quiet').length, 1)
          assert.equal(hostSidebarSlot.querySelectorAll('.helmx-working-set-row:not(.helmx-working-set-row-quiet)').length, 2)

          // Expanding sidebar filter toggle reveals its independent SearchBox
          await actClick(mustQuery<HTMLButtonElement>(hostSidebarSlot, '[data-testid="terminal-sidebar-filter-toggle"]'))
          assert.equal(hostSidebarSlot.querySelectorAll('input').length, 1)

          await actKey(actionsBtn, 'Enter')
          await actFlush(20)
          const renameItem = mustQuery(document.body, '[data-testid="terminal-overview-rename-term-active"]')
          mustQuery(document.body, '[data-testid="terminal-overview-close-term-active"]')
          await actClick(renameItem)
          assert.equal(harness.openScreenCalls.length, 0)
          mustQuery(container, 'input[placeholder="输入终端标题"]')
          await actClick(mustButtonByText(container, '取消'))

          await actClick(trigger)
          assert.deepEqual(harness.openScreenCalls, ['screen:builtin:terminal/workspace?id=term-active'])
          assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
          assert.ok(container.querySelector('select') === null)
          assert.ok(container.querySelector('input[type="search"]') === null)
        },
        {
          hosted: true, multiDocHosted: true, active: true,
          sidebarSlot: hostSidebarSlot, toolbarSlot: hostToolbarSlot,
        },
      )
    } finally {
      hostSidebarSlot.remove()
      hostToolbarSlot.remove()
    }
  })

  test('TerminalWorkspaceScreen integrates shortcuts popover, overview/active management menus, right-side drawers, and 3-modifier xterm onData passthrough', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({
      locale: 'zh-CN',
      docs: makeScreenDocs(
        [{ id: 'term-int-1', cwd: '/repo/app', title: 'Integration Shell', desiredState: 'running' as 'open' }],
        { items: [{ id: 'term-int-1', processState: 'running', signalKind: 'idle', unreadAttention: false }] },
      ),
    })

    // 1. Overview mode
    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, {
        params: {}, inlineDrawer: true,
        wsOptionsOverride: makeWsOptions({ ticket: 'tkt-overview-menu' }).wsOptionsOverride,
        xtermCtors: ctors,
      }),
      harness,
      async ({ container }) => {
        assert.ok(container.querySelector('[data-testid="terminal-desktop-shortcuts-trigger"]') === null)
        await actKey(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-more-menu-trigger"]'), 'Enter')
        const overviewMenu = mustQuery(container, '[data-testid="terminal-more-menu"]')
        const overviewMenuText = overviewMenu.textContent ?? ''
        assert.ok(overviewMenuText.includes('管理预设'))
        assert.ok(overviewMenuText.includes('快捷按键与宏'))
        assert.equal(
          overviewMenu.querySelector('[role="menuitem"]')?.getAttribute('data-testid'),
          'terminal-menu-new-terminal',
        )
        for (const hidden of ['查找', '提取链接', '选择文本', '字体放大', '重绘终端', '重启终端', '关闭终端']) {
          assert.equal(overviewMenuText.includes(hidden), false)
        }
      },
      { hosted: true, multiDocHosted: true, active: true },
    )

    // 2. Active terminal mode
    tracker.terminals.length = 0
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-active-int' })
    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-int-1' }, inlineDrawer: true, wsOptionsOverride, xtermCtors: ctors,
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        const ws = sockets[0]!
        assert.ok(ws !== undefined)
        await act(async () => { ws.emitOpen(); ws.emitJson({ type: 'ok', terminalId: 'term-int-1' }) })

        const shortcutsTrigger = mustQuery<HTMLButtonElement>(
          container, '[data-testid="terminal-desktop-shortcuts-trigger"]',
        )
        assert.ok(shortcutsTrigger.classList.contains('term-topbar-desktop-only'))
        await actClick(shortcutsTrigger)
        const popover = mustQuery(document.body, '[data-testid="terminal-desktop-shortcut-popover"]')
        ws.sent.length = 0
        await actClick(mustButtonByText(popover, 'Shift+Tab', { includes: true }), 20)
        assert.ok(
          readWsFrames(ws).some((m) => m['type'] === 'data' && m['data'] === '\x1b[Z'),
        )

        await actFlush(20)
        await actKey(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-more-menu-trigger"]'), 'Enter')
        await actClick(mustQuery(container, '[data-testid="terminal-menu-manage-shortcuts"]'))
        mustQuery(container, '[data-testid="terminal-keybinding-manager-drawer"]')

        const keybarTab = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-shortcuts-tab-keybar"]')
        await act(async () => {
          keybarTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
          keybarTab.click()
        })
        mustQuery(container, '[data-testid="terminal-toolbar-manager-drawer"]')

        await act(async () => {
          harness.uiStore.set(
            { owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'terminal-keybar-visibility' }, 'show', { tier: 'local' },
          )
        })
        const fakeTerm = tracker.terminals[0]!
        const altBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-keybar-alt"]')
        const shiftBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-keybar-shift"]')
        const ctrlBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-keybar-ctrl"]')

        const readSentData = (): string[] =>
          ws.sent
            .filter((f): f is string => typeof f === 'string')
            .map((f) => JSON.parse(f) as { type: string; data?: string })
            .filter((m) => m.type === 'data' && typeof m.data === 'string')
            .map((m) => m.data!)

        ws.sent.length = 0
        await actClick(altBtn)
        assert.equal(altBtn.getAttribute('data-modifier-mode'), 'once')
        await act(async () => { fakeTerm.emitUserInput('x') })
        assert.deepEqual(readSentData(), ['\x1bx'])
        assert.equal(altBtn.getAttribute('data-modifier-mode'), 'off')

        ws.sent.length = 0
        await act(async () => { fakeTerm.emitUserInput('y') })
        assert.deepEqual(readSentData(), ['y'])

        ws.sent.length = 0
        await actClick(shiftBtn)
        assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'once')
        await act(async () => { fakeTerm.emitUserInput('\x1b[A') })
        assert.deepEqual(readSentData(), ['\x1b[1;2A'])
        assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')

        ws.sent.length = 0
        await actClick(ctrlBtn)
        await actClick(ctrlBtn)
        assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'locked')
        await act(async () => { fakeTerm.emitUserInput('c'); fakeTerm.emitUserInput('a') })
        assert.deepEqual(readSentData(), ['\x03', '\x01'])
        assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'locked')

        await actClick(ctrlBtn)
        assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'off')
      },
      { hosted: true, multiDocHosted: true, active: true },
    )
  })

  test('XtermManager.applyReset keeps cursor at (1, 1) before snapshot, guards pre-fit dimensions, and preserves baseY === 0 with buildHydrationSnapshotPayload even when cursorY = 20', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const mgr = new XtermManager({
      leaseId: 'reset-order-test',
      fontSize: 13,
      active: false, // un-fitted container (lastEmittedSize === null)
      ctors,
    })

    const fakeTerm = tracker.terminals[0]!
    assert.equal(fakeTerm.cols, 80)
    assert.equal(fakeTerm.rows, 24)

    // 1. applyReset stages reset atomically (zero blank-screen wipe before snapshot bytes arrive),
    //    then flushes reset + pre-fit resize + (1, 1) home cursor right before snapshot write
    mgr.applyReset({
      type: 'reset',
      seq: 7,
      cols: 120,
      rows: 32,
      alternateOn: false,
      cursorX: 12,
      cursorY: 20,
      cursorVisible: true,
    })
    assert.equal(fakeTerm.resetCount, 0, 'applyReset must stage reset until snapshot or ready arrives')
    mgr.writeBinary(new TextEncoder().encode('snap-body'))
    assert.equal(fakeTerm.resetCount, 1)
    assert.deepEqual(fakeTerm.resizeCalls, [{ cols: 120, rows: 32 }])
    assert.equal(fakeTerm.written.at(-2), '\x1b[H\x1b[?25h')
    assert.equal(String(fakeTerm.written.at(-2)).includes('\x1b[21;'), false)

    // Alternate screen reset with empty snapshot flushes cleanly on completeHydration()
    mgr.applyReset({
      type: 'reset',
      seq: 8,
      cols: 120,
      rows: 32,
      alternateOn: true,
      cursorX: 5,
      cursorY: 10,
      cursorVisible: false,
    })
    mgr.completeHydration()
    assert.equal(fakeTerm.written.at(-1), '\x1b[?1049h\x1b[H\x1b[?25l')
    mgr.dispose()

    // 2. Real @xterm/xterm buffer verification: applyReset + buildHydrationSnapshotPayload with cursorY = 20 -> baseY === 0!
    const xtermMod = (await import('@xterm/xterm')) as Record<string, unknown>
    const RealTerminalCtor = (xtermMod['Terminal'] ??
      (xtermMod['default'] as Record<string, unknown> | undefined)?.['Terminal']) as typeof import('@xterm/xterm').Terminal
    const realAddons = createFakeXtermCtors().ctors

    const realMgr = new XtermManager({
      leaseId: 'real-xterm-hydration-test',
      fontSize: 13,
      active: false,
      ctors: {
        ...realAddons,
        TerminalCtor: RealTerminalCtor,
      },
    })
    const realTerm = realMgr.instance
    const flushXtermWrite = async (payload: string): Promise<void> => {
      realMgr.writeBinary(new TextEncoder().encode(payload))
      realMgr.completeHydration()
      await new Promise<void>((resolveWrite) => {
        realTerm.write('', () => resolveWrite())
      })
    }

    // 2a. First screen (32 rows), content on rows 0..20, cursorY = 20 -> ZERO blank lines in scrollback (baseY === 0)!
    realMgr.applyReset({
      type: 'reset',
      seq: 1,
      cols: 80,
      rows: 32,
      alternateOn: false,
      cursorX: 6,
      cursorY: 20,
      cursorVisible: true,
    })
    const firstScreenLines = [
      ...Array.from({ length: 21 }, (_, idx) => `line-${idx}`),
      ...Array.from({ length: 11 }, () => ''),
    ]
    const firstScreenPayload = buildHydrationSnapshotPayload({
      lines: firstScreenLines,
      rows: 32,
      alternateOn: false,
      cursorX: 6,
      cursorY: 20,
      cursorVisible: true,
    })
    await flushXtermWrite(firstScreenPayload)
    assert.equal(realTerm.rows, 32)
    assert.equal(realTerm.buffer.active.baseY, 0, 'first screen hydration with cursorY=20 must leave baseY === 0')
    assert.equal(realTerm.buffer.active.cursorY, 20)
    assert.equal(realTerm.buffer.active.cursorX, 6)
    assert.equal(realTerm.buffer.active.getLine(0)?.translateToString(true), 'line-0')
    assert.equal(realTerm.buffer.active.getLine(20)?.translateToString(true), 'line-20')

    // 2b. History + leading blank lines: leading blanks trimmed, real history scrolls into scrollback,
    //     cursorY = 5 lands on visible row 6 without overwriting scrollback history!
    realMgr.applyReset({
      type: 'reset',
      seq: 2,
      cols: 80,
      rows: 8,
      alternateOn: false,
      cursorX: 3,
      cursorY: 5,
      cursorVisible: true,
    })
    const historyAndVisible = [
      '',
      '\x1b[0m   ',
      'hist-A',
      'hist-B',
      'vis-0',
      'vis-1',
      'vis-2',
      'vis-3',
      'vis-4',
      'vis-5',
      '',
      '',
    ]
    const historyPayload = buildHydrationSnapshotPayload({
      lines: historyAndVisible,
      rows: 8,
      alternateOn: false,
      cursorX: 3,
      cursorY: 5,
      cursorVisible: true,
    })
    await flushXtermWrite(historyPayload)
    assert.equal(realTerm.rows, 8)
    assert.equal(realTerm.buffer.active.baseY, 2, 'only the 2 non-blank history lines should occupy scrollback')
    assert.equal(realTerm.buffer.active.getLine(0)?.translateToString(true), 'hist-A')
    assert.equal(realTerm.buffer.active.getLine(1)?.translateToString(true), 'hist-B')
    assert.equal(realTerm.buffer.active.getLine(2)?.translateToString(true), 'vis-0')
    assert.equal(realTerm.buffer.active.cursorY, 5)
    assert.equal(realTerm.buffer.active.cursorX, 3)

    realMgr.dispose()
  })

  test('TerminalWsClient sends fitted cols/rows in channel ticket scope while keeping WS first auth frame strictly ticket-only', async () => {
    const sockets: FakeWebSocket[] = []
    const ticketBodies: unknown[] = []
    const fakeFetch: typeof fetch = async (_input, init) => {
      ticketBodies.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({ ticket: 'tkt-sized-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const client = new TerminalWsClient({
      terminalId: 'term-mobile-1',
      getAuthHeader: () => 'Bearer tok',
      getInitialSize: () => ({ cols: 48, rows: 22 }),
      fetchImpl: fakeFetch,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
      origin: 'http://localhost:3202',
    })

    // Simulate manager.mount() initial fit calling sendResize before connect()
    client.sendResize(48, 22)
    client.connect()
    await new Promise((r) => setTimeout(r, 10))

    assert.deepEqual(ticketBodies, [{ terminalId: 'term-mobile-1', cols: 48, rows: 22 }])
    assert.equal(sockets.length, 1)
    const ws = sockets[0]!
    ws.emitOpen()
    // First WS frame stays strictly `{ type: 'auth', ticket }` per @helmx/hub-http security gate!
    assert.deepEqual(JSON.parse(ws.sent[0] as string), { type: 'auth', ticket: 'tkt-sized-1' })

    // Server `ok` must NOT emit a redundant duplicate `{ type: 'resize', cols: 48, rows: 22 }`
    ws.emitJson({ type: 'ok' })
    const resizeFramesAfterOk = ws.sent
      .filter((f): f is string => typeof f === 'string')
      .map((f) => JSON.parse(f) as { type: string })
      .filter((m) => m.type === 'resize')
    assert.equal(resizeFramesAfterOk.length, 0)

    client.dispose()
  })

  test('natural 1:1 touch scroll physics: normal buffer emits exact pixel deltas with sub-pixel accumulation, mouse-reporting TUI emits uncapped 20px steps batched in one synthetic dispatch', async () => {
    ensureHappyDom({ react: React })

    assert.equal(TUI_MOUSE_WHEEL_STEP_PX, 20)
    assert.equal(MIN_FLICK_VELOCITY_PX_MS, 0.28)
    assert.equal(STOP_FLICK_VELOCITY_PX_MS, 0.04)
    assert.equal(FLICK_HOLD_STALE_MS, 50)
    assert.equal(NORMAL_FLICK_FRICTION, 0.968)
    assert.equal(TUI_FLICK_FRICTION, 0.95)
    assert.equal(CONSECUTIVE_FLICK_WINDOW_MS, 350)
    assert.equal(CONSECUTIVE_FLICK_CARRY_FACTOR, 0.75)

    const container = document.createElement('div')
    const xtermEl = document.createElement('div')
    xtermEl.className = 'terminal xterm'
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    xtermEl.appendChild(screen)
    container.appendChild(xtermEl)
    document.body.appendChild(container)

    const emitted: Array<{ deltaY: number; deltaMode: number }> = []
    let syntheticBatchCalls = 0
    let syntheticDepth = 0
    const batchSizes: number[] = []
    const wheelDeltas: Array<number | undefined> = []
    screen.addEventListener('wheel', (ev) => {
      const we = ev as WheelEvent & { wheelDeltaY?: number }
      assert.equal(syntheticDepth, 1)
      emitted.push({ deltaY: we.deltaY, deltaMode: we.deltaMode })
      wheelDeltas.push(we.wheelDeltaY)
    })

    const detach = attachTouchInertiaScroll({
      container,
      getWheelTarget: () => screen,
      onSyntheticDispatch: (run) => {
        syntheticBatchCalls += 1
        const before = emitted.length
        syntheticDepth += 1
        try {
          run()
        } finally {
          syntheticDepth -= 1
          batchSizes.push(emitted.length - before)
        }
      },
    })

    try {
      const DOM_DELTA_PIXEL = WheelEvent.DOM_DELTA_PIXEL ?? 0
      const DOM_DELTA_LINE = WheelEvent.DOM_DELTA_LINE ?? 1

      // 1. Normal buffer (and non-mouse alternate screen like `less`): 25px drag -> exact -25px (1:1)
      assert.equal(isMouseReportingActive(container), false)
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 100 }]))
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 125 }]))
      assert.equal(emitted.length, 1)
      assert.equal(emitted[0]!.deltaMode, DOM_DELTA_PIXEL)
      assert.equal(emitted[0]!.deltaY, -25)
      assert.equal(wheelDeltas[0], 60, 'xterm 6.0 StandardWheelEvent 1:1 ratio: 25px * 2.4 = 60 wheelDeltaY')

      // Sub-pixel drags: 0.4 + 0.4 + 0.4 = 1.2px -> emits -1px with 0.2px preserved!
      emitted.length = 0
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 125.4 }]))
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 125.8 }]))
      assert.equal(emitted.length, 0)
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 126.2 }]))
      assert.deepEqual(emitted, [{ deltaY: -1, deltaMode: DOM_DELTA_PIXEL }])
      // Preserved 0.2px + 0.8px = 1.0px -> emits another -1px
      emitted.length = 0
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 127.0 }]))
      assert.deepEqual(emitted, [{ deltaY: -1, deltaMode: DOM_DELTA_PIXEL }])
      container.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 127.0 }]))

      // 2. Mouse-reporting TUI (.xterm.enable-mouse-events):
      //    Strictly 1:1 displacement at 20px steps; direction reversal resets accumulator cleanly.
      xtermEl.classList.add('enable-mouse-events')
      assert.equal(isMouseReportingActive(container), true)
      emitted.length = 0
      batchSizes.length = 0
      syntheticBatchCalls = 0

      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 100 }]))
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 110 }]))
      assert.equal(emitted.length, 0)
      assert.equal(syntheticBatchCalls, 0)

      // Additional 10px (total 20px down -> 1 scroll-up click with deltaY: -1)
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 120 }]))
      assert.deepEqual(emitted, [{ deltaY: -1, deltaMode: DOM_DELTA_LINE }])
      assert.equal(syntheticBatchCalls, 1)
      assert.deepEqual(batchSizes, [1])

      // Accumulate +15px down (< 20px -> 0), reverse -15px up (resets to 0 then -15 -> 0),
      // then -5px more up -> reaches -20px -> emits 1 DOM_DELTA_LINE (deltaY: +1)!
      emitted.length = 0
      batchSizes.length = 0
      syntheticBatchCalls = 0
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 135 }]))
      assert.equal(emitted.length, 0)
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 120 }]))
      assert.equal(emitted.length, 0)
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 115 }]))
      assert.deepEqual(emitted, [{ deltaY: 1, deltaMode: DOM_DELTA_LINE }])
      assert.equal(syntheticBatchCalls, 1)

      // 3. Large single-frame drags are uncapped and batched inside ONE onSyntheticDispatch call:
      //    200px -> 10 clicks; 400px -> 20 clicks.
      emitted.length = 0
      batchSizes.length = 0
      syntheticBatchCalls = 0
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 315 }]))
      assert.equal(emitted.length, 10)
      assert.ok(emitted.every((e) => e.deltaY === -1 && e.deltaMode === DOM_DELTA_LINE))
      assert.equal(syntheticBatchCalls, 1)
      assert.deepEqual(batchSizes, [10])

      emitted.length = 0
      batchSizes.length = 0
      syntheticBatchCalls = 0
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 715 }]))
      assert.equal(emitted.length, 20)
      assert.ok(emitted.every((e) => e.deltaY === -1 && e.deltaMode === DOM_DELTA_LINE))
      assert.equal(syntheticBatchCalls, 1)
      assert.deepEqual(batchSizes, [20])

      container.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 715 }]))
    } finally {
      detach()
      container.remove()
    }
  })

  test('computeFlickVelocity scans backwards for true release velocity, stays uncapped for fast flicks, and cancels hold-still ghost flings', () => {
    const exactCases: Array<[Array<{ y: number; t: number }>, number, number]> = [
      [[{ y: 100, t: 100 }, { y: 120, t: 140 }], 145, 0.5],
      [[{ y: 100, t: 100 }, { y: 120, t: 110 }], 115, 2.0],
      [[{ y: 100, t: 100 }, { y: 200, t: 120 }], 125, 5.0],
      [[{ y: 100, t: 100 }, { y: 350, t: 120 }], 125, 12.5],
      [[{ y: 0, t: 0 }, { y: 10, t: 60 }, { y: 210, t: 100 }], 105, 5.0],
      [[{ y: 210, t: 0 }, { y: 200, t: 60 }, { y: 0, t: 100 }], 105, -5.0],
      [[{ y: 0, t: 0 }, { y: 180, t: 60 }, { y: 200, t: 100 }], 105, 2.0],
      [[{ y: 0, t: 0 }, { y: 200, t: 60 }, { y: 150, t: 100 }], 105, 1.5],
      [[{ y: 100, t: 100 }, { y: 120, t: 110 }], 170, 0], // hold-still > 50ms
      [[{ y: 0, t: 100 }, { y: 150, t: 110 }], 112, 15.0], // uncapped +
      [[{ y: 500, t: 100 }, { y: 0, t: 110 }], 112, -50.0], // uncapped -
      [[{ y: 100, t: 100 }], 105, 0], // <2 samples
      [[{ y: 100, t: 100 }, { y: 120, t: 105 }], 106, 0], // dt < 8ms
      [[{ y: 100, t: 100 }, { y: 110, t: 150 }], 155, 0], // below min velocity
    ]
    for (const [samples, now, expected] of exactCases) {
      assert.equal(computeFlickVelocity(samples, now), expected)
    }

    // Backwards-scanned release velocity beats slow touchstart wait & skips sub-8ms micro-tail jitter
    const fastRelease = computeFlickVelocity(
      [{ y: 500, t: 0 }, { y: 460, t: 35 }, { y: 380, t: 50 }],
      55,
    )
    assert.ok(Math.abs(fastRelease - -80 / 15) < 1e-9)
    const jitterSafeRelease = computeFlickVelocity(
      [{ y: 500, t: 0 }, { y: 460, t: 35 }, { y: 400, t: 47 }, { y: 380, t: 50 }],
      52,
    )
    assert.ok(Math.abs(jitterSafeRelease - -80 / 15) < 1e-9)
  })

  test('combineConsecutiveFlickVelocity stacks 0.75x residual momentum on same-direction flicks within 350ms and attachTouchInertiaScroll chains rapid flicks', () => {
    ensureHappyDom({ react: React })

    assert.equal(NORMAL_FLICK_FRICTION, 0.968)
    assert.equal(TUI_FLICK_FRICTION, 0.95)
    for (const [v, prev, dt, expected] of [
      [4, 6, 120, 4 + 6 * 0.75],
      [-4, -6, 350, -4 + -6 * 0.75],
      [4, -6, 100, 4],
      [-4, 6, 100, -4],
      [4, 6, 351, 4],
      [0, 6, 50, 0],
      [4, 0, 50, 4],
      [4, 6, -1, 4],
    ] as const) {
      assert.equal(combineConsecutiveFlickVelocity(v, prev, dt), expected)
    }

    // Integration check in attachTouchInertiaScroll with deterministic clock & rAF
    let fakeNow = 1000
    let nextRafId = 1
    const rafQueue = new Map<number, (now: number) => void>()
    const origPerfNow = performance.now.bind(performance)
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame

    performance.now = () => fakeNow
    globalThis.requestAnimationFrame = ((cb: (now: number) => void) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      rafQueue.delete(id)
    }) as typeof cancelAnimationFrame

    const container = document.createElement('div')
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    container.appendChild(screen)
    document.body.appendChild(container)

    const emittedDeltas: number[] = []
    screen.addEventListener('wheel', (ev) => {
      emittedDeltas.push((ev as WheelEvent).deltaY)
    })

    const runSingleRaf = (ts: number): void => {
      fakeNow = ts
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of entries) cb(ts)
    }

    const detach = attachTouchInertiaScroll({ container, getWheelTarget: () => screen })

    try {
      // Flick 1: -100px over 20ms -> -5.0 px/ms
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 300 }]))
      fakeNow += 20
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 200 }]))
      container.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 200 }]))

      emittedDeltas.length = 0
      runSingleRaf(fakeNow + 16)
      assert.deepEqual(emittedDeltas, [80])
      const firstFlickFrameDelta = emittedDeltas[0]!

      // Interrupt in-flight momentum 20ms later with a 2nd identical same-direction flick (-5.0 px/ms):
      // Residual -4.84 px/ms -> stacked velocity -8.63 px/ms -> Math.trunc(8.63 * 16) = 138px
      fakeNow += 20
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 300 }]))
      fakeNow += 20
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 200 }]))
      container.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 200 }]))

      emittedDeltas.length = 0
      runSingleRaf(fakeNow + 16)
      assert.equal(emittedDeltas.length, 1)
      assert.ok(emittedDeltas[0]! > firstFlickFrameDelta)
      assert.equal(emittedDeltas[0], 138)
    } finally {
      detach()
      container.remove()
      performance.now = origPerfNow
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  })

  test('TerminalViewport coalesces multi-click mobile touch synthetic wheel batches into ONE WebSocket data frame', async () => {
    ensureHappyDom({ react: React })
    const harness = createHarness({ locale: 'en', theme: 'dark' })
    const { ctors, tracker } = createFakeXtermCtors()
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-coalesce' })
    const terminal = makeTerminalViewItem({ id: 'term_coalesce_sgr', title: 'TUI Coalesce', cwd: '/repo' })

    await withMountedTerminal(
      React.createElement(TerminalViewport, { terminal, active: true, wsOptionsOverride, xtermCtors: ctors }),
      harness,
      async (mounted) => {
        await actFlush(10)
        const ws = sockets[0]!
        await openWs(ws, true)

        const xtermHost = mustQuery<HTMLElement>(mounted.container, '[data-testid="terminal-xterm-container"]')
        const screen = mustQuery<HTMLElement>(xtermHost, '.xterm-screen')
        const fakeTerm = tracker.terminals[0]!
        xtermHost.classList.add('enable-mouse-events')

        screen.addEventListener('wheel', (ev) => {
          const code = (ev as WheelEvent).deltaY < 0 ? 64 : 65
          fakeTerm.emitUserInput(`\x1b[<${code};10;5M`)
        })

        const readDataFrames = (): string[] =>
          readWsFrames(ws)
            .filter((m) => m['type'] === 'data' && typeof m['data'] === 'string')
            .map((m) => m['data'] as string)

        const beforeTouch = readDataFrames().length
        xtermHost.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 100 }]))
        xtermHost.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 300 }]))
        xtermHost.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 300 }]))
        assert.deepEqual(readDataFrames().slice(beforeTouch), ['\x1b[<64;10;5M'.repeat(10)])
      },
    )
  })

  test('browser data flow consumes only the production contract shapes and the builtin preset projection stays in lockstep with the backend table', async () => {
    const {
      BUILTIN_DEFAULT_PRESETS,
      parsePresetsDoc,
      parseProbeNodeResult,
      parseSummaryDoc,
    } = await import('../src/terminal/client/types.ts')
    const { BUILTIN_TERMINAL_PRESETS } = await import('../src/terminal/presets.ts')

    // `summary`: the backend projector only emits `terminals` (+ host tab tone/label the browser ignores).
    const summary = parseSummaryDoc({
      attentionCount: 2,
      attentionTone: 'warn',
      hasWorking: true,
      terminals: [
        {
          id: 't1',
          title: 'Agy (proj)',
          processState: 'running',
          signalKind: 'needs_attention',
          unreadAttention: true,
          attachedClients: 1,
          statusTone: 'blocked',
          statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' },
        },
      ],
    })
    assert.equal(summary.attentionCount, 2)
    assert.deepEqual(summary.byId.get('t1'), {
      id: 't1',
      title: 'Agy (proj)',
      processState: 'running',
      signalKind: 'needs_attention',
      unreadAttention: true,
      attachedClients: 1,
    })

    // `probe_node`: nested `capabilities` only; the browser keeps the fields it renders.
    const probe = parseProbeNodeResult('n1', {
      nodeId: 'n1',
      online: true,
      capabilities: {
        platform: 'linux',
        supported: true,
        backend: 'tmux',
        status: 'missing',
        available: false,
        errorMessage: 'tmux missing',
        supportsControlMode: false,
        supportsExtendedKeys: false,
        supportsAllowPassthrough: false,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: false,
        installedBinaries: {},
        probedAt: 1,
      },
      presets: [{ id: 'shell', name: 'Shell', available: false, builtin: true }],
    })
    assert.deepEqual(probe, {
      nodeId: 'n1',
      online: true,
      capabilities: {
        platform: 'linux',
        supported: true,
        backend: 'tmux',
        status: 'missing',
        available: false,
        errorMessage: 'tmux missing',
      },
      presets: [{ id: 'shell', available: false }],
    })

    // `presets` doc: builtins minus hidden ids, custom overrides shallow-merged on top.
    const presets = parsePresetsDoc({
      items: [{ id: 'codex', name: 'Codex (override)', builtin: true }],
      hiddenBuiltinIds: ['agy'],
    })
    assert.deepEqual(presets.map((p) => p.id), ['shell', 'claude', 'codex'])
    const codex = presets.find((p) => p.id === 'codex')!
    assert.equal(codex.name, 'Codex (override)')
    assert.equal(codex.defaultModel, 'gpt-5.4')
    assert.deepEqual(codex.models?.map((m) => m.id), ['gpt-5.4', 'gpt-5.3-codex', 'o3'])

    // Browser builtin table = display projection of the backend table; the only allowed deltas are the
    // documented display names and model lists. Launch config never ships in the browser bundle.
    assert.deepEqual(BUILTIN_DEFAULT_PRESETS.map((p) => p.id), BUILTIN_TERMINAL_PRESETS.map((p) => p.id))
    const browserOnlyModels: Record<string, readonly string[]> = { codex: ['gpt-5.3-codex'] }
    for (const client of BUILTIN_DEFAULT_PRESETS) {
      const backend = BUILTIN_TERMINAL_PRESETS.find((p) => p.id === client.id)!
      assert.equal('command' in client || 'args' in client || 'env' in client, false)
      for (const key of [
        'icon',
        'probeBinary',
        'statusStrategy',
        'blockedPatterns',
        'workingPatterns',
        'modelFlag',
        'defaultModel',
      ] as const) {
        assert.deepEqual(client[key], backend[key], `${client.id}.${key}`)
      }
      if (client.id !== 'agy' && client.id !== 'codex') assert.equal(client.name, backend.name)
      const backendIds = new Set((backend.models ?? []).map((m) => m.id))
      for (const m of client.models ?? []) {
        assert.ok(backendIds.has(m.id) || (browserOnlyModels[client.id] ?? []).includes(m.id), `${client.id} model ${m.id}`)
      }
    }

    // Server-synced preferences: the browser defaults (unhydrated fallback AND the payload written by
    // "reset macros") mirror the backend initial doc, except the documented `kb-enter` icon delta
    // (client `corner-down-left`, backend initial `corner-down-right`); delay steps are normalized client-side.
    const { DEFAULT_AGENT_KEYBINDINGS, DEFAULT_MOBILE_TOOLBAR_IDS } = await import('../src/terminal/client/keybindings.ts')
    const { DEFAULT_TERMINAL_KEYBINDINGS, DEFAULT_MOBILE_TOOLBAR_IDS: backendToolbarIds } = await import('../src/terminal/contracts.ts')
    const normalizeSteps = (kbs: ReadonlyArray<{ steps: ReadonlyArray<{ kind: string; value: string; delayMs?: number }> }>) =>
      kbs.map((kb) => ({ ...kb, steps: kb.steps.map((s) => ({ kind: s.kind, value: s.kind === 'delay' ? String(s.delayMs) : s.value, delayMs: s.delayMs })) }))
    const browserDefaults = normalizeSteps(DEFAULT_AGENT_KEYBINDINGS).map((kb) =>
      kb.id === 'kb-enter' ? { ...kb, icon: 'corner-down-right' } : kb,
    )
    assert.deepEqual(browserDefaults, normalizeSteps(DEFAULT_TERMINAL_KEYBINDINGS))
    assert.equal(DEFAULT_AGENT_KEYBINDINGS.find((kb) => kb.id === 'kb-enter')!.icon, 'corner-down-left')
    assert.equal(DEFAULT_TERMINAL_KEYBINDINGS.find((kb) => kb.id === 'kb-enter')!.icon, 'corner-down-right')
    assert.deepEqual([...DEFAULT_MOBILE_TOOLBAR_IDS], [...backendToolbarIds])
  })

  test('synthesizeTerminalList prefers live SSE summary discrete status over stale runtimeById snapshots', async () => {
    const { synthesizeTerminalList } = await import('../src/terminal/client/types.ts')
    const sessions = [
      {
        id: 'term-a',
        nodeId: 'local',
        cwd: '/repo',
        title: 'Claude Work',
        presetId: 'claude',
        generation: 1,
        createdAt: 1000,
        desiredState: 'open' as const,
      },
    ]
    const staleRuntimeById = new Map([
      [
        'term-a',
        {
          id: 'term-a',
          processState: 'running' as const,
          foregroundCommand: 'claude',
          cols: 120,
          rows: 40,
          attachedClients: 1,
          unreadAttention: false,
          agentSignal: {
            kind: 'working' as const,
            source: 'tmux_meta' as const,
            confidence: 'medium' as const,
            summary: 'Running tools',
            updatedAt: 2000,
          },
        },
      ],
    ])

    // 1. Live summary still matches runtime kind ('working'): keeps rich runtime summary & cols/rows
    const liveWorking = new Map([
      [
        'term-a',
        {
          id: 'term-a',
          processState: 'running' as const,
          signalKind: 'working' as const,
          unreadAttention: false,
          attachedClients: 0,
        },
      ],
    ])
    const list1 = synthesizeTerminalList(sessions, liveWorking, staleRuntimeById, undefined)
    assert.equal(list1[0]!.agentSignal.kind, 'working')
    assert.equal(list1[0]!.agentSignal.summary, 'Running tools')
    assert.equal(list1[0]!.attachedClients, 0, 'summary attachedClients wins over stale runtime')
    assert.equal(list1[0]!.cols, 120)

    // 2. Background transition in live summary ('working' -> 'idle_hint' + unreadAttention: true):
    // MUST override stale runtimeById immediately so sidebar/overview status lights stay live!
    const liveDone = new Map([
      [
        'term-a',
        {
          id: 'term-a',
          processState: 'running' as const,
          signalKind: 'idle_hint' as const,
          unreadAttention: true,
          attachedClients: 0,
        },
      ],
    ])
    const list2 = synthesizeTerminalList(sessions, liveDone, staleRuntimeById, undefined)
    assert.equal(list2[0]!.agentSignal.kind, 'idle_hint')
    assert.equal(list2[0]!.agentSignal.summary, undefined, 'stale working summary cleared on kind change')
    assert.equal(list2[0]!.unreadAttention, true)
    assert.equal(list2[0]!.foregroundCommand, 'claude', 'non-discrete runtime metadata preserved')

    // 3. Process exits in background summary while runtimeById still says 'running'
    const liveExited = new Map([
      [
        'term-a',
        {
          id: 'term-a',
          processState: 'exited' as const,
          signalKind: 'unknown' as const,
          unreadAttention: true,
          attachedClients: 0,
        },
      ],
    ])
    const list3 = synthesizeTerminalList(sessions, liveExited, staleRuntimeById, undefined)
    assert.equal(list3[0]!.processState, 'exited')
    assert.equal(list3[0]!.unreadAttention, true)
  })

  test('TerminalViewport inside KeepAliveBoundary preserves live xterm/WS runtime across active true->false->true with zero reconnect, zero reset, zero SIGWINCH, zero redundant atlas clear, exact focus sync, and bottom-pinning on wake', async () => {
    let ticketRequests = 0
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const termA = makeTerminalViewItem({ id: 'term_keepalive_a', title: 'KeepAlive A', cwd: '/repo' })

    const origGetBcr = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      return this.getAttribute('data-testid') === 'terminal-xterm-container'
        ? makeRect(800, 480)
        : origGetBcr.call(this)
    }

    const { sockets, wsOptionsOverride } = makeWsOptions({
      requestTicket: async () => `tkt-keepalive-${++ticketRequests}`,
    })

    const renderTree = (active: boolean, term = termA) =>
      React.createElement(
        KeepAliveBoundary,
        { active },
        React.createElement(TerminalViewport, { terminal: term, active, wsOptionsOverride, xtermCtors: ctors }),
      )

    const mounted = await mountInHost(renderTree(true), harness)
    try {
      await actFlush(15)
      assert.equal(ticketRequests, 1)
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      const ws = sockets[0]!
      const fakeTerm = tracker.terminals[0]!
      await openWs(ws, true)

      const canvasHost = mustQuery<HTMLElement>(mounted.container, '.term-canvas-host')
      assert.equal(canvasHost.getAttribute('data-activity-scroll'), 'manual')
      assert.deepEqual(
        readWsFrames(ws).filter((m) => m['type'] === 'focus'),
        [{ type: 'focus', focused: true }],
      )

      const resizeCountBeforeHide = readWsFrames(ws).filter((m) => m['type'] === 'resize').length
      const fitsBeforeHide = tracker.fits
      const atlasClearsBeforeHide = tracker.atlasClears
      const resetCountBeforeHide = fakeTerm.resetCount
      const scrollBottomBeforeHide = fakeTerm.scrollBottomCount
      const refreshBeforeHide = fakeTerm.refreshCount
      const hostNodeBeforeHide = mustQuery(mounted.container, '[data-testid="terminal-xterm-container"]')

      // 1. Hide inside <KeepAliveBoundary active={false}>: keeps runtime alive & drops focus
      await mounted.rerender(renderTree(false))
      await actFlush(20)
      assert.equal(ws.closedWith, null)
      assert.equal(fakeTerm.disposed, false)
      assert.equal(ticketRequests, 1)
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      assert.deepEqual(
        readWsFrames(ws).filter((m) => m['type'] === 'focus'),
        [{ type: 'focus', focused: true }, { type: 'focus', focused: false }],
      )

      // Background output streams into xterm while hidden
      await act(async () => {
        ws.emitBinary(new TextEncoder().encode('background output line 1\r\n'))
        fakeTerm.buffer.active.baseY = 40
        fakeTerm.buffer.active.viewportY = 40
        fakeTerm.emitWriteParsed()
      })
      assert.ok(fakeTerm.written.length > 0)

      // 2. Wake (`active: false -> true`): zero reconnect/reset/resize/atlas-clear, focus=true, bottom-pinned
      await mounted.rerender(renderTree(true))
      await actFlush(40)
      assert.equal(ticketRequests, 1)
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      assert.equal(ws.closedWith, null)
      assert.equal(fakeTerm.disposed, false)
      assert.equal(fakeTerm.resetCount, resetCountBeforeHide)
      assert.equal(tracker.fits, fitsBeforeHide)
      assert.equal(readWsFrames(ws).filter((m) => m['type'] === 'resize').length, resizeCountBeforeHide)
      assert.equal(tracker.atlasClears, atlasClearsBeforeHide)
      assert.ok(fakeTerm.scrollBottomCount > scrollBottomBeforeHide)
      assert.ok(fakeTerm.refreshCount > refreshBeforeHide)
      assert.deepEqual(
        readWsFrames(ws).filter((m) => m['type'] === 'focus'),
        [
          { type: 'focus', focused: true },
          { type: 'focus', focused: false },
          { type: 'focus', focused: true },
        ],
      )
      assert.ok(mustQuery(mounted.container, '[data-testid="terminal-xterm-container"]') === hostNodeBeforeHide)

      // 3. Scrolled up mid-history: hide -> wake must NOT yank back to bottom
      await act(async () => {
        fakeTerm.buffer.active.baseY = 50
        fakeTerm.buffer.active.viewportY = 10
        fakeTerm.emitScroll()
      })
      const scrollBottomBeforeScrolledUpCycle = fakeTerm.scrollBottomCount
      await mounted.rerender(renderTree(false))
      await mounted.rerender(renderTree(true))
      await actFlush(20)
      assert.equal(fakeTerm.scrollBottomCount, scrollBottomBeforeScrolledUpCycle)

      // 4. Genuine theme change (`dark -> light`) clears atlas and switches canvas to light
      const atlasBeforeThemeChange = tracker.atlasClears
      const lightHarness = createHarness({ locale: 'zh-CN', theme: 'light' })
      await mounted.rerender(renderTree(true), lightHarness)
      assert.ok(tracker.atlasClears > atlasBeforeThemeChange)
      assert.equal(
        mustQuery(mounted.container, '[data-testid="terminal-viewport"]').getAttribute('data-canvas-theme'),
        'light',
      )
      assert.equal(fakeTerm.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)

      // 5. Changing `terminal.id` while visible disposes old runtime and mounts new one
      const termB = makeTerminalViewItem({ id: 'term_keepalive_b', title: 'KeepAlive B', cwd: '/repo' })
      await mounted.rerender(renderTree(true, termB), lightHarness)
      await actFlush(15)
      assert.ok(ws.closedWith !== null)
      assert.equal(fakeTerm.disposed, true)
      assert.equal(ticketRequests, 2)
      assert.equal(sockets.length, 2)
      assert.equal(tracker.terminals.length, 2)
      const wsB = sockets[1]!
      const termInstB = tracker.terminals[1]!
      assert.equal(termInstB.disposed, false)

      // 6. Unmounting <KeepAliveBoundary> while hidden disposes live runtime immediately
      await mounted.rerender(renderTree(false, termB), lightHarness)
      assert.equal(wsB.closedWith, null)
      assert.equal(termInstB.disposed, false)
      await mounted.unmount()
      assert.ok(wsB.closedWith !== null)
      assert.equal(wsB.closedWith?.code, 1000)
      assert.equal(termInstB.disposed, true)
      assert.equal(getActiveWebglLeaseOwner(), null)
    } finally {
      Element.prototype.getBoundingClientRect = origGetBcr
      await mounted.unmount().catch(() => {})
    }
  })

  test('TerminalViewport rendered outside any KeepAliveBoundary disposes WS and XtermManager immediately on unmount', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-no-boundary' })
    const terminal = makeTerminalViewItem({
      id: 'term_no_boundary',
      title: 'No Boundary',
      cwd: '/repo',
      agentSignal: { kind: 'idle_hint', confidence: 'medium', source: 'tmux_meta', updatedAt: 1000 },
    })

    const mounted = await mountInHost(
      React.createElement(TerminalViewport, { terminal, active: true, wsOptionsOverride, xtermCtors: ctors }),
      createHarness({ locale: 'zh-CN', theme: 'dark' }),
    )
    try {
      await actFlush(15)
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      const ws = sockets[0]!
      const fakeTerm = tracker.terminals[0]!
      assert.equal(ws.closedWith, null)
      assert.equal(fakeTerm.disposed, false)

      await mounted.unmount()
      assert.ok(ws.closedWith !== null)
      assert.equal(ws.closedWith?.code, 1000)
      assert.equal(fakeTerm.disposed, true)
    } finally {
      await mounted.unmount().catch(() => {})
    }
  })

  test('simultaneous non-compact TerminalViewport instances for the same terminalId isolate WebGL leases across handoff, hide, and unmount', async () => {
    resetWebglLeaseRegistryForTest()
    let ticketSeq = 0
    const { ctors, tracker } = createFakeXtermCtors()
    const { sockets, wsOptionsOverride } = makeWsOptions({
      requestTicket: async () => `tkt-dual-${++ticketSeq}`,
    })
    const sharedTerminal = makeTerminalViewItem({
      id: 'term_dual_view',
      title: 'Dual Primary + Split',
      cwd: '/repo',
      attachedClients: 2,
    })

    const renderDual = (state: { activeA: boolean; showB: boolean; activeB: boolean }) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          KeepAliveBoundary,
          { active: state.activeA },
          React.createElement(TerminalViewport, {
            terminal: sharedTerminal,
            active: state.activeA,
            compact: false,
            wsOptionsOverride,
            xtermCtors: ctors,
          }),
        ),
        state.showB
          ? React.createElement(
              KeepAliveBoundary,
              { active: state.activeB },
              React.createElement(TerminalViewport, {
                terminal: sharedTerminal,
                active: state.activeB,
                compact: false,
                wsOptionsOverride,
                xtermCtors: ctors,
              }),
            )
          : null,
      )

    const mounted = await mountInHost(
      renderDual({ activeA: true, showB: false, activeB: false }),
      createHarness({ locale: 'zh-CN', theme: 'dark' }),
    )
    try {
      await actFlush(15)
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      const ownerA = getActiveWebglLeaseOwner()
      assert.ok(ownerA !== null && ownerA.startsWith('term_dual_view:main:'))
      assert.equal(tracker.webglCreations, 1)
      assert.equal(tracker.webglDisposals, 0)

      // 1. Mount second non-compact viewport for same terminalId -> distinct leaseId, both warm
      await mounted.rerender(renderDual({ activeA: true, showB: true, activeB: true }))
      await actFlush(15)
      assert.equal(sockets.length, 2)
      assert.equal(tracker.terminals.length, 2)
      const [wsA, wsB] = sockets as [FakeWebSocket, FakeWebSocket]
      const [termA, termB] = tracker.terminals as [FakeTerminal, FakeTerminal]
      const ownerB = getActiveWebglLeaseOwner()
      assert.ok(ownerB !== null && ownerB.startsWith('term_dual_view:main:'))
      assert.notEqual(ownerB, ownerA)
      assert.equal(tracker.webglCreations, 2)
      assert.equal(tracker.webglDisposals, 0)

      // 2. Hide A -> preserves B's active lease & both runtimes
      await mounted.rerender(renderDual({ activeA: false, showB: true, activeB: true }))
      assert.equal(getActiveWebglLeaseOwner(), ownerB)
      assert.equal(tracker.webglDisposals, 0)
      assert.equal(wsA.closedWith, null)
      assert.equal(termA.disposed, false)
      assert.equal(wsB.closedWith, null)
      assert.equal(termB.disposed, false)

      // 3. Wake A -> promotes A to MRU with zero disposals/recreations
      await mounted.rerender(renderDual({ activeA: true, showB: true, activeB: true }))
      assert.equal(getActiveWebglLeaseOwner(), ownerA)
      assert.equal(tracker.webglCreations, 2)
      assert.equal(tracker.webglDisposals, 0)

      // 4. Unmount B -> disposes only B, leaves A intact
      await mounted.rerender(renderDual({ activeA: true, showB: false, activeB: false }))
      assert.ok(wsB.closedWith !== null)
      assert.equal(termB.disposed, true)
      assert.equal(wsA.closedWith, null)
      assert.equal(termA.disposed, false)
      assert.equal(getActiveWebglLeaseOwner(), ownerA)
      assert.equal(tracker.webglCreations - tracker.webglDisposals, 1)

      // 5. Unmount A -> zero leaked contexts
      await mounted.unmount()
      assert.ok(wsA.closedWith !== null)
      assert.equal(termA.disposed, true)
      assert.equal(getActiveWebglLeaseOwner(), null)
      assert.equal(tracker.webglDisposals, tracker.webglCreations)
    } finally {
      await mounted.unmount().catch(() => {})
      resetWebglLeaseRegistryForTest()
    }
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

    ensureHappyDom({ react: React })
    const sidebarSlot = document.createElement('div')
    sidebarSlot.className = 'sidebar-plugin-slot'
    document.body.appendChild(sidebarSlot)
    const { wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-sb' })

    try {
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          params: { id: 'term-sb-1' },
          inlineDrawer: true,
          wsOptionsOverride,
          xtermCtors: ctors,
        }),
        harness,
        async (mounted) => {
          const allBtn = mustQuery<HTMLButtonElement>(sidebarSlot, '[data-testid="terminal-sidebar-all-btn"]')
          assert.equal(allBtn.getAttribute('data-sidebar-nav-close'), 'true')
          const newBtn = mustQuery<HTMLButtonElement>(sidebarSlot, '[data-testid="terminal-sidebar-new-btn"]')
          assert.equal(newBtn.getAttribute('data-sidebar-nav-close'), 'true')

          const rowButtons = [...sidebarSlot.querySelectorAll<HTMLButtonElement>('.helmx-working-set-row-open')]
          assert.equal(rowButtons.length, 2)
          for (const btn of rowButtons) assert.equal(btn.getAttribute('data-sidebar-nav-close'), 'true')

          const sessionRows = [...sidebarSlot.querySelectorAll<HTMLElement>('.helmx-working-set-row[role="listitem"]')]
          assert.equal(sessionRows.length, 2)
          for (const row of sessionRows) {
            assert.equal(row.getAttribute('data-sidebar-nav-close'), 'true')
            const actionsWrap = mustQuery<HTMLElement>(row, '.helmx-working-set-row-actions')
            assert.equal(actionsWrap.getAttribute('data-sidebar-nav-close'), 'false')
          }

          const betaRow = sessionRows[1]!
          const betaTrailing = mustQuery<HTMLElement>(betaRow, '.helmx-working-set-row-head-meta')
          assert.equal(betaTrailing.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'), 'true')
          const openCallsBefore = harness.openScreenCalls.length
          await actClick(betaTrailing)
          assert.equal(harness.openScreenCalls.length, openCallsBefore + 1)
          assert.ok(harness.openScreenCalls[harness.openScreenCalls.length - 1]!.includes('id=term-sb-1'))

          const betaActions = mustQuery<HTMLElement>(betaRow, '.helmx-working-set-row-actions')
          assert.equal(betaActions.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'), 'false')
          const openCallsAfterSelect = harness.openScreenCalls.length
          await actClick(betaActions)
          assert.equal(harness.openScreenCalls.length, openCallsAfterSelect)

          const groupToggle = mustQuery<HTMLButtonElement>(sidebarSlot, '.helmx-working-set-section-toggle')
          assert.equal(groupToggle.getAttribute('data-sidebar-nav-close'), null)

          // Switch sidebar grouping to "By node" to verify per-group "+" create trigger marks nav-close
          await actKey(mustQuery<HTMLButtonElement>(sidebarSlot, '[data-testid="terminal-sidebar-group-by-btn"]'), 'Enter')
          await actFlush(20)
          await actClick(mustQuery<HTMLElement>(document.body, '[data-testid="terminal-sidebar-group-by-node"]'))
          await actFlush(20)
          const nodeAddBtn = mustQuery<HTMLButtonElement>(sidebarSlot, '.term-sidebar-section-new-btn')
          assert.equal(nodeAddBtn.getAttribute('data-sidebar-nav-close'), 'true')

          // Closing a terminal opens ConfirmDialog without closing sidebar, then confirming calls closeMobileSidebar()
          const rowMenuTrigger = mustQuery<HTMLButtonElement>(sidebarSlot, '[data-testid^="terminal-sidebar-actions-"]')
          assert.equal(rowMenuTrigger.getAttribute('data-sidebar-nav-close'), null)
          assert.equal(
            rowMenuTrigger.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'),
            'false',
          )
          await actKey(rowMenuTrigger, 'Enter')
          await actFlush(20)
          await actClick(mustQuery<HTMLElement>(document.body, '[data-testid^="terminal-sidebar-close-"]'))
          assert.equal(mobileCloseCalls, 0)

          const confirmBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
            (btn) => (btn.textContent ?? '').trim() === 'Close Terminal' && btn.className.includes('btn-danger'),
          )
          assert.ok(confirmBtn !== undefined)
          await actClick(confirmBtn)
          assert.ok(harness.actionCalls.some((call) => call.actionId === 'close'))
          assert.equal(mobileCloseCalls, 1)

          // Empty sidebar state keeps the top "+ New Terminal" button marked with data-sidebar-nav-close="true"
          await mounted.rerender(
            React.createElement(TerminalWorkspaceScreen, {
              params: {},
              inlineDrawer: true,
              wsOptionsOverride: makeWsOptions({ ticket: 'tkt-sb-empty' }).wsOptionsOverride,
              xtermCtors: ctors,
            }),
            createHarness({ locale: 'en', docs: makeScreenDocs([]) }),
          )
          const emptyCreateBtn = mustQuery<HTMLButtonElement>(sidebarSlot, '[data-testid="terminal-sidebar-new-btn"]')
          assert.equal(emptyCreateBtn.getAttribute('data-sidebar-nav-close'), 'true')
        },
        {
          hosted: true,
          multiDocHosted: true,
          sidebarSlot,
          closeMobileSidebar: () => {
            mobileCloseCalls += 1
          },
        },
      )
    } finally {
      sidebarSlot.remove()
    }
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
    const media = stubMatchMedia(
      (q) => q.includes('max-width: 860px') || q.includes('pointer: coarse'),
      { innerWidth: 390 },
    )
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-sw' })
    const renderScreen = (id: string) =>
      React.createElement(TerminalWorkspaceScreen, {
        params: { id },
        inlineDrawer: true,
        wsOptionsOverride,
        xtermCtors: ctors,
      })

    try {
      await withMountedTerminal(renderScreen('term-sw-1'), harness, async (mounted) => {
        await actFlush(15)
        assert.ok(sockets.length >= 1)
        await openWs(sockets[sockets.length - 1]!)

        const xtermContainer = mustQuery<HTMLElement>(mounted.container, '[data-testid="terminal-xterm-container"]')
        assert.equal(xtermContainer.getAttribute('data-swipe-allow'), 'true')

        // 1. Mobile terminal opens with SendBox active by default, but MUST NOT auto-focus
        const initialSendBoxInput = mustQuery<HTMLTextAreaElement>(
          mounted.container,
          '[data-testid="terminal-sendbox-input"]',
        )
        assert.ok(document.activeElement !== initialSendBoxInput)

        // 1b. Opening shortcut deck and clicking a shortcut restores SendBox WITHOUT focusing textarea
        await actClick(
          mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-keybar-shortcuts-toggle"]'),
        )
        assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
        await actClick(
          mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]'),
        )
        const restoredInput1 = mustQuery<HTMLTextAreaElement>(
          mounted.container, '[data-testid="terminal-sendbox-input"]',
        )
        assert.ok(document.activeElement !== restoredInput1)

        // 1c. Explicitly toggling SendBox off then back on via keybar toggle focuses textarea
        const toggle1 = mustQuery<HTMLButtonElement>(
          mounted.container, '[data-testid="terminal-keybar-sendbox-toggle"]',
        )
        await actClick(toggle1)
        assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
        await actClick(toggle1)
        const sendBoxInput1 = mustQuery<HTMLTextAreaElement>(
          mounted.container, '[data-testid="terminal-sendbox-input"]',
        )
        assert.ok(document.activeElement === sendBoxInput1)

        // 2. Disabling SendBox on term-sw-1 does NOT affect term-sw-2
        await actClick(toggle1)
        assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
        await mounted.rerender(renderScreen('term-sw-2'))
        await actFlush(15)
        await openWs(sockets[sockets.length - 1]!)
        const sendBoxInput2 = mustQuery<HTMLTextAreaElement>(
          mounted.container, '[data-testid="terminal-sendbox-input"]',
        )
        assert.ok(document.activeElement !== sendBoxInput2)
      })

      // 3. Returning to a kept-alive tab also MUST NOT re-focus SendBox
      const keptTerminal = makeTerminalViewItem({
        id: 'term-ka-1',
        cwd: '/workspace/ka',
        title: 'Kept',
        agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: 1000 },
      })
      const renderKept = (active: boolean) =>
        React.createElement(
          KeepAliveBoundary,
          { active },
          React.createElement(TerminalViewport, {
            terminal: keptTerminal,
            active,
            compact: false,
            wsOptionsOverride,
            xtermCtors: ctors,
          }),
        )
      await withMountedTerminal(renderKept(true), createHarness({ locale: 'en' }), async (kaMounted) => {
        await actFlush(15)
        await openWs(sockets[sockets.length - 1]!)
        const kaInput = mustQuery<HTMLTextAreaElement>(kaMounted.container, '[data-testid="terminal-sendbox-input"]')
        assert.ok(document.activeElement !== kaInput)

        await kaMounted.rerender(renderKept(false))
        await kaMounted.rerender(renderKept(true))
        const kaInputAfterWake = mustQuery<HTMLTextAreaElement>(
          kaMounted.container,
          '[data-testid="terminal-sendbox-input"]',
        )
        assert.ok(document.activeElement !== kaInputAfterWake)
      })
    } finally {
      media.restore()
      resetWebglLeaseRegistryForTest()
    }
  })

  test('SendBox @ mentions render through the shared Radix Popover surface and keep textarea focus, keyboard and Escape ownership', async () => {
    let closeCalls = 0
    const sent: string[] = []
    let resolveMention: () => void = () => {}
    let mentionReply: () => Promise<unknown> = async () => ({ items: [] })
    const harness = createHarness({
      locale: 'en',
      onAction: async (actionId) => {
        if (actionId !== 'list_workspace_files') return { ok: true }
        await new Promise<void>((resolve) => {
          resolveMention = resolve
        })
        return mentionReply()
      },
    })
    const settle = async (ms = 20, start?: () => void): Promise<void> => {
      await act(async () => {
        start?.()
        await new Promise((r) => setTimeout(r, ms))
      })
    }
    const mentionsLayer = (): HTMLElement | null =>
      document.body.querySelector<HTMLElement>('[data-testid="terminal-sendbox-mentions"]')

    await withMountedTerminal(
      React.createElement(SendBox, {
        terminalId: 'term-mention-1',
        mode: 'desktop',
        mentionDebounceMs: 5,
        getXterm: () => null,
        onSendSequence: (sequence) => sent.push(sequence),
        onClose: () => {
          closeCalls += 1
        },
      }),
      harness,
      async (mounted) => {
        const getTa = () => mustQuery<HTMLTextAreaElement>(mounted.container, '[data-testid="terminal-sendbox-input"]')
        const typeIntoSendBox = async (value: string) => {
          const ta = getTa()
          await act(async () => {
            ta.focus()
            setNativeControlValue(ta, value)
            ta.setSelectionRange(value.length, value.length)
          })
        }
        const press = (key: string) => actKey(getTa(), key)

        // 1. Typing `@` opens shared Radix Popover portal with LoadingState while lookup is in flight
        await typeIntoSendBox('@')
        await settle()
        const layer = mentionsLayer()
        assert.ok(layer !== null)
        assert.ok(layer.classList.contains('helmx-popover-content'))
        assert.ok(layer.classList.contains('helmx-completion-popover'))
        assert.ok(layer.classList.contains('term-sendbox-mentions'))
        assert.ok(layer.parentElement?.hasAttribute('data-radix-popper-content-wrapper') === true)
        assert.ok(mounted.container.contains(layer) === false)
        assert.ok(layer.querySelector('.popover-header .helmx-completion-header-title')?.textContent?.includes('Workspace Files'))
        assert.ok(layer.querySelector('.popover-header .helmx-completion-query')?.textContent === '@')
        const loadingEl = mustQuery<HTMLElement>(layer, '.loading-state[role="status"]')
        assert.match(loadingEl.textContent ?? '', /Searching files/)
        assert.equal(harness.actionCalls.filter((c) => c.actionId === 'list_workspace_files').length, 1)
        const ta = getTa()
        assert.ok(document.activeElement === ta)

        // 2. Results render as PopoverItem; ArrowDown highlights; Enter applies mention
        mentionReply = async () => ({
          items: [
            { path: 'src/a.ts', dir: 'src' },
            { path: 'docs/readme.md', dir: 'docs', icon: 'file-text' },
          ],
        })
        await settle(20, resolveMention)
        const options = Array.from(layer.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        assert.equal(options.length, 2)
        assert.ok(options.every((el) => el.classList.contains('popover-item')))
        assert.ok(options.every((el) => el.dataset.active === undefined))
        assert.ok(options[0]?.querySelector('.popover-item-icon') !== null)
        assert.ok(options[1]?.querySelector('.popover-item-meta')?.textContent === 'docs')
        assert.ok(layer.querySelector('.loading-state') === null)
        assert.ok(document.activeElement === ta)

        await press('ArrowDown')
        assert.equal(options[0]?.dataset.active, 'true')
        await press('ArrowDown')
        assert.equal(options[1]?.dataset.active, 'true')
        assert.equal(options[0]?.dataset.active, undefined)
        await press('Enter')
        assert.ok(mentionsLayer() === null)
        assert.equal(ta.value, '@docs/readme.md ')
        assert.equal(ta.selectionStart, '@docs/readme.md '.length)
        assert.ok(document.activeElement === ta)

        // 3. Escape closes only the mention layer; late reply does not resurrect; second Escape closes SendBox
        await typeIntoSendBox('@src')
        await settle()
        assert.ok(mentionsLayer() !== null)
        await press('Escape')
        assert.ok(mentionsLayer() === null)
        assert.equal(closeCalls, 0)
        mentionReply = async () => ({ items: [{ path: 'src/stale.ts', dir: 'src' }] })
        await settle(20, resolveMention)
        assert.ok(mentionsLayer() === null)
        await press('Escape')
        assert.equal(closeCalls, 1)

        // 4. Empty results use EmptyState
        await typeIntoSendBox('@zzz')
        await settle()
        mentionReply = async () => ({ items: [] })
        await settle(20, resolveMention)
        assert.match(mustQuery<HTMLElement>(mentionsLayer()!, '.empty-state').textContent ?? '', /No matching files/)

        // 5. Lookup failure renders explicit role=alert
        await typeIntoSendBox('@err')
        await settle()
        mentionReply = async () => {
          throw new Error('node offline')
        }
        await settle(20, resolveMention)
        assert.match(
          mustQuery<HTMLElement>(mentionsLayer()!, '[role="alert"]').textContent ?? '',
          /Workspace file list unavailable/,
        )
        assert.equal(sent.length, 0)
      },
    )
  })

  test('SendBox / shortcuts render through the shared Radix Popover surface, group by preset, delegate execution, protect native CLI commands, and honor Escape/disabled/modifiers', async () => {
    let closeCalls = 0
    const sent: string[] = []
    const executedBindings: string[] = []
    const prefs = {
      keybindings: [
        makeKeybindingItem({
          id: 'kb-shift-tab', label: 'Shift+Tab', icon: 'zap', steps: [{ kind: 'key', value: 'BTab' }],
        }),
        makeKeybindingItem({
          id: 'kb-compact',
          label: '/compact',
          icon: 'sparkles',
          steps: [
            { kind: 'text', value: '/compact' },
            { kind: 'delay', value: '40', delayMs: 40 },
            { kind: 'key', value: 'Enter' },
          ],
          processes: ['claude'],
        }),
        makeKeybindingItem({
          id: 'kb-review-tpl',
          label: 'review-tpl',
          icon: 'code',
          target: 'sendbox',
          steps: [{ kind: 'text', value: '/review' }],
          processes: ['claude'],
        }),
        makeKeybindingItem({
          id: 'kb-codex-only',
          label: 'codex-help',
          icon: 'terminal',
          steps: [{ kind: 'text', value: '/help' }],
          processes: ['codex'],
        }),
        makeKeybindingItem({
          id: 'kb-mobile-only',
          label: 'Enter',
          icon: 'corner-down-left',
          steps: [{ kind: 'key', value: 'Enter' }],
          showInDesktop: false,
        }),
      ],
      mobileToolbarIds: [],
      updatedAt: 1,
    }
    const harness = createHarness({ locale: 'en' })
    const slashLayer = (): HTMLElement | null =>
      document.body.querySelector<HTMLElement>('[data-testid="terminal-sendbox-slash"]')

    await withMountedTerminal(
      React.createElement(SendBox, {
        terminalId: 'term-slash-1',
        activePresetId: 'claude',
        preferencesOverride: prefs,
        mode: 'desktop',
        getXterm: () => ({ modes: { bracketedPasteMode: true } }),
        onSendSequence: (sequence) => sent.push(sequence),
        onRunKeybinding: (binding) => executedBindings.push(binding.id),
        onClose: () => {
          closeCalls += 1
        },
      }),
      harness,
      async (mounted) => {
        const ta = mustQuery<HTMLTextAreaElement>(mounted.container, '[data-testid="terminal-sendbox-input"]')
        const typeIntoSendBox = async (value: string) => {
          await act(async () => {
            ta.focus()
            setNativeControlValue(ta, value)
            ta.setSelectionRange(value.length, value.length)
          })
        }
        const press = (key: string) => actKey(ta, key)

        // Seed history item
        await typeIntoSendBox('echo prev-history')
        await press('Enter')
        await actFlush(60)
        sent.length = 0

        // 1. Typing `/` opens shared Radix Popover portal scoped to active preset + common desktop bindings
        await typeIntoSendBox('/')
        const layer = slashLayer()
        assert.ok(layer !== null)
        assert.ok(layer.classList.contains('helmx-popover-content'))
        assert.ok(mounted.container.contains(layer) === false)
        assert.ok(document.activeElement === ta)
        assert.ok(layer.querySelector('.popover-header-trailing kbd') !== null)
        const options = Array.from(layer.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        assert.equal(options.length, 3)
        assert.equal(options[0]?.dataset.active, 'true')

        // 2. ArrowDown navigates list instead of recalling history; Enter runs macro without polluting history
        assert.equal(options[0]?.textContent?.includes('/compact'), true)
        await press('ArrowDown')
        assert.equal(options[1]?.dataset.active, 'true')
        assert.equal(ta.value, '/')
        await press('ArrowUp')
        assert.equal(options[0]?.dataset.active, 'true')
        await press('Enter')
        assert.ok(slashLayer() === null)
        assert.equal(ta.value, '')
        assert.deepEqual(executedBindings, ['kb-compact'])
        assert.ok(document.activeElement === ta)

        await press('ArrowUp')
        assert.equal(ta.value, 'echo prev-history')
        await typeIntoSendBox('')

        // 3. Selecting sendbox-target macro via Tab fills text without reopening popover
        await typeIntoSendBox('/rev')
        assert.ok(slashLayer() !== null)
        await press('Tab')
        assert.equal(ta.value, '/review')
        assert.ok(slashLayer() === null)
        assert.ok(document.activeElement === ta)

        // 4. Native CLI command passes Enter straight through
        await typeIntoSendBox('/clear')
        assert.ok(slashLayer() === null)
        await press('Enter')
        await actFlush(60)
        assert.equal(sent.some((chunk) => chunk.includes('/clear')), true)
        assert.equal(executedBindings.length, 1)
        sent.length = 0

        // 5. Paths & multi-word commands never open slash popover
        for (const text of ['/usr/local', 'cd /tmp', 'echo /compact']) {
          await typeIntoSendBox(text)
          assert.ok(slashLayer() === null)
        }

        // 6. Escape dismisses only slash popover while preserving text; second Escape closes SendBox
        await typeIntoSendBox('/com')
        assert.ok(slashLayer() !== null)
        await press('Escape')
        assert.ok(slashLayer() === null)
        assert.equal(closeCalls, 0)
        assert.equal(ta.value, '/com')
        await press('Escape')
        assert.equal(closeCalls, 1)
      },
    )

    // 7. Mobile mode suppresses popover when modifiers are active
    await withMountedTerminal(
      React.createElement(SendBox, {
        terminalId: 'term-slash-mobile',
        preferencesOverride: prefs,
        mode: 'mobile',
        activeModifiers: { ctrl: 'once', alt: 'off', shift: 'off' },
        onSendSequence: () => {},
      }),
      harness,
      async (mobileMounted) => {
        const mobileTa = mustQuery<HTMLTextAreaElement>(
          mobileMounted.container, '[data-testid="terminal-sendbox-input"]',
        )
        await actType(mobileTa, '/')
        assert.ok(slashLayer() === null)
      },
    )
  })

  test('createTerminalKeyEventHandler preserves PTY Ctrl+F/K/- across macOS and Linux/Windows while firing workspace chords', () => {
    let searchCalls = 0
    const zoomDirs: string[] = []
    let sendBoxCalls = 0
    let shortcutsCalls = 0
    let clearCalls = 0
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never
    const makeHandler = (isMac: boolean) =>
      createTerminalKeyEventHandler({
        getTerminal: () => fakeTerm,
        isMac,
        onOpenSearch: () => { searchCalls += 1 },
        onZoom: (dir) => { zoomDirs.push(dir) },
        onToggleSendBox: () => { sendBoxCalls += 1 },
        onOpenShortcuts: () => { shortcutsCalls += 1 },
        onClearTerminal: () => { clearCalls += 1 },
      })

    const macHandler = makeHandler(true)
    const macCases: Array<[KeyboardEventInit, boolean]> = [
      [{ key: 'f', ctrlKey: true }, true],
      [{ key: 'k', ctrlKey: true }, true],
      [{ key: '-', ctrlKey: true }, true],
      [{ key: 'f', metaKey: true }, false],
      [{ key: 'k', metaKey: true }, false],
      [{ key: '-', metaKey: true }, false],
      [{ key: 'e', metaKey: true, shiftKey: true }, false],
      [{ key: 'm', metaKey: true, shiftKey: true }, false],
      [{ key: 'l', metaKey: true, shiftKey: true }, false],
    ]
    for (const [init, expected] of macCases) {
      assert.equal(macHandler(new KeyboardEvent('keydown', init)), expected)
    }
    assert.equal(searchCalls, 1)
    assert.deepEqual(zoomDirs, ['out'])
    assert.equal(sendBoxCalls, 1)
    assert.equal(shortcutsCalls, 1)
    assert.equal(clearCalls, 1)

    const linuxHandler = makeHandler(false)
    const linuxCases: Array<[KeyboardEventInit, boolean]> = [
      [{ key: 'f', ctrlKey: true }, true],
      [{ key: 'k', ctrlKey: true }, true],
      [{ key: '-', ctrlKey: true }, true],
      [{ key: 'f', ctrlKey: true, shiftKey: true }, false],
      [{ key: '_', ctrlKey: true, shiftKey: true }, false],
      [{ key: 'e', ctrlKey: true, shiftKey: true }, false],
    ]
    for (const [init, expected] of linuxCases) {
      assert.equal(linuxHandler(new KeyboardEvent('keydown', init)), expected)
    }
    assert.equal(searchCalls, 2)
    assert.deepEqual(zoomDirs, ['out', 'out'])
    assert.equal(sendBoxCalls, 2)
  })

  test('TerminalOverviewStage filters by status, restarts exited cards, and triggers prune_exited; sidebar exposes Overview entry and collapsed attention light', async () => {
    const actionCalls: Array<{ id: string; input: unknown }> = []
    const sessions = [
      makeTerminalSession({ id: 't_run', cwd: '/repo/a', title: 'Running Shell', createdAt: 1_700_000_001_000 }),
      makeTerminalSession({
        id: 't_attn', nodeId: 'gpu-01', cwd: '/repo/b',
        title: 'Agy Review', presetId: 'agy', createdAt: 1_700_000_002_000,
      }),
      makeTerminalSession({ id: 't_exit0', cwd: '/repo/c', title: 'Clean Exited', createdAt: 1_700_000_003_000 }),
    ]
    const summary = {
      attentionCount: 1,
      attentionTone: 'warn' as const,
      hasWorking: true,
      items: [
        { id: 't_run', processState: 'running' as const, signalKind: 'working' as const, unreadAttention: false, attachedClients: 0 },
        { id: 't_attn', processState: 'running' as const, signalKind: 'needs_attention' as const, unreadAttention: true, attachedClients: 0 },
        { id: 't_exit0', processState: 'exited' as const, signalKind: 'idle_hint' as const, unreadAttention: false, attachedClients: 0 },
      ],
    }
    const harness = createHarness({
      locale: 'en',
      nodes: [
        { id: 'local', kind: 'local', hostname: 'local', online: true },
        { id: 'gpu-01', kind: 'byom', hostname: 'gpu-01', online: true },
      ],
      docs: makeScreenDocs(sessions, summary),
      onAction: async (actionId, input) => {
        actionCalls.push({ id: actionId, input })
        if (actionId === 'list') {
          return {
            items: sessions.map((s) =>
              makeTerminalViewItem({
                ...s,
                processState: s.id === 't_exit0' ? 'exited' : 'running',
                exitCode: s.id === 't_exit0' ? 0 : null,
                agentSignal: {
                  kind: s.id === 't_attn' ? 'needs_attention' : s.id === 't_run' ? 'working' : 'idle_hint',
                  source: 'tmux_meta',
                  confidence: 'high',
                  updatedAt: s.createdAt,
                },
                unreadAttention: s.id === 't_attn',
                attachedClients: 0,
              }),
            ),
          }
        }
        if (actionId === 'prune_exited') return { closedIds: ['t_exit0'], tombstonedIds: [], skippedCount: 2 }
        return { ok: true }
      },
    })

    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, { inlineDrawer: true }),
      harness,
      async (mounted) => {
        await actFlush()

        const sidebarToggle = mustQuery<HTMLButtonElement>(mounted.container, 'button[aria-label="Terminals"]')
        await actClick(sidebarToggle)
        mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-sidebar-all-btn"]')
        mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-sidebar-new-btn"]')

        assert.ok(document.body.querySelector('.helmx-working-set-row-open .helmx-status-light') === null)
        assert.equal(
          document.body.querySelectorAll('.helmx-working-set-row-head-meta .helmx-working-set-row-status-slot .helmx-status-light')
            .length,
          2,
        )

        // Default sidebar grouping is by status; collapsing Needs attention shows collapsed attention light
        const attnToggle = mustButtonByText(document.body, 'Needs attention', {
          includes: true, selector: '.helmx-working-set-section-toggle',
        })
        await actClick(attnToggle)
        mustQuery(document.body, '[data-testid="terminal-group-collapsed-attention-status:attention"]')

        // Switch sidebar grouping to By node and verify node collapse attention light
        await actKey(mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-sidebar-group-by-btn"]'), 'Enter')
        await actFlush(20)
        await actClick(mustQuery<HTMLElement>(document.body, '[data-testid="terminal-sidebar-group-by-node"]'))
        await actFlush(20)
        const gpuToggle = mustButtonByText(document.body, 'gpu-01', {
          includes: true, selector: '.helmx-working-set-section-toggle',
        })
        await actClick(gpuToggle)
        mustQuery(document.body, '[data-testid="terminal-node-collapsed-attention-gpu-01"]')
        await actClick(sidebarToggle)

        assert.equal(
          mounted.container.querySelectorAll(
            '[data-testid="terminal-overview-card"] .helmx-triage-card-status-slot .helmx-status-light',
          ).length,
          2,
        )
        assert.equal(mounted.container.querySelectorAll('.term-overview-section').length, 3)

        await actClick(
          mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-overview-filter-exited"]'),
        )
        // Single-status filter hides redundant status section headers
        assert.equal(mounted.container.querySelectorAll('.term-overview-section').length, 0)
        const exitedCards = mounted.container.querySelectorAll('[data-testid="terminal-overview-card"]')
        assert.equal(exitedCards.length, 1)
        assert.equal(exitedCards[0]?.getAttribute('data-terminal-id'), 't_exit0')

        await actKey(
          mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-overview-actions-t_exit0"]'),
          'Enter',
        )
        await actFlush(20)
        await actClick(mustQuery<HTMLElement>(document.body, '[data-testid="terminal-overview-restart-t_exit0"]'))
        assert.ok(actionCalls.some((c) => c.id === 'restart'))

        await actClick(
          mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-overview-prune-exited"]'),
        )
        const confirmPruneBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
          (b) => b.textContent?.trim() === 'Clean Exited' && b.className.includes('danger'),
        )
        assert.ok(confirmPruneBtn !== undefined)
        await actClick(confirmPruneBtn)
        assert.ok(actionCalls.some((c) => c.id === 'prune_exited'))
      },
      { hosted: true, multiDocHosted: true },
    )
  })

  test('XtermManager preserves bottom-pinning and mid-history position across Activity wake, ResizeObserver 0x0 unhide, and terminal.onScroll without synthetic scrollLines nudges', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const scrollbackEvents: Array<{ scrolledUp: boolean; newLines: number }> = []
    const scrollPosEvents: boolean[] = []
    const ro = stubResizeObserver()

    let containerSize = { width: 390, height: 640 }
    const container = document.createElement('div')
    document.body.appendChild(container)
    Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => containerSize.width })
    Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => containerSize.height })
    container.getBoundingClientRect = () => makeRect(containerSize.width, containerSize.height)

    const manager = new XtermManager({
      leaseId: 'term-wake-scroll-sync',
      fontSize: 13,
      active: true,
      isMobile: () => true,
      ctors,
      onScrollPositionChange: (atBottom) => scrollPosEvents.push(atBottom),
      onScrollbackStateChange: (state) => scrollbackEvents.push(state),
    })

    try {
      manager.mount(container)
      const term = tracker.terminals[0]!

      // 1. Pinned at bottom: hide -> wake stays pinned with zero synthetic scrollLines nudges or flicker
      term.buffer.active.baseY = 80
      term.buffer.active.viewportY = 80
      term.scrollLinesCalls.length = 0
      scrollbackEvents.length = 0
      scrollPosEvents.length = 0

      manager.setActive(false)
      manager.setActive(true)
      assert.deepEqual(term.scrollLinesCalls, [])
      assert.equal(term.buffer.active.viewportY, 80)
      assert.deepEqual(scrollbackEvents, [])
      assert.deepEqual(scrollPosEvents, [])

      // 2. Scroll up via terminal.onScroll -> reports scrolledUp=true
      term.scrollToLine(30)
      assert.deepEqual(scrollbackEvents, [{ scrolledUp: true, newLines: 0 }])

      // 3. Hide -> wake while scrolled up mid-history preserves line 30
      const scrollBottomBeforeMid = term.scrollBottomCount
      scrollbackEvents.length = 0
      manager.setActive(false)
      manager.setActive(true)
      assert.equal(term.scrollBottomCount, scrollBottomBeforeMid)
      assert.equal(term.buffer.active.viewportY, 30)
      assert.deepEqual(scrollbackEvents, [])

      // 4. Scroll back to bottom clears scrolledUp immediately
      term.scrollToLine(80)
      assert.deepEqual(scrollbackEvents, [{ scrolledUp: false, newLines: 0 }])

      // 5. ResizeObserver 0x0 -> 390x640 while fitFrozen=true must not trigger FitAddon.fit()
      manager.setFitFrozen(true)
      const fitsBeforeZeroCycle = tracker.fits
      containerSize = { width: 0, height: 0 }
      ro.trigger(0, 0)
      containerSize = { width: 390, height: 640 }
      ro.trigger(390, 640)
      assert.equal(tracker.fits, fitsBeforeZeroCycle)
    } finally {
      manager.dispose()
      container.remove()
      ro.restore()
    }
  })

  test('PC terminal screen auto-focuses xterm on activate while mobile stays unfocused, workbench avoids passive focus theft, and ... menu stepper adjusts font size without closing', async () => {
    ensureHappyDom({ react: React })
    let mobileViewport = false
    const media = stubMatchMedia(
      (q) => mobileViewport && (q.includes('max-width: 860px') || q.includes('pointer: coarse')),
    )
    const wsOverride = { WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket }
    const baseHarness = () =>
      createHarness({
        locale: 'zh-CN',
        theme: 'dark',
        docs: makeScreenDocs(
          [
            { id: 'term_focus_a', cwd: '/repo/a', title: 'Shell A', conversationId: 7, createdAt: 1000 },
            { id: 'term_focus_b', cwd: '/repo/a', title: 'Shell B', conversationId: 7, createdAt: 2000 },
          ],
          {
            attentionCount: 0,
            attentionTone: 'neutral',
            hasWorking: false,
            items: [
              { id: 'term_focus_a', processState: 'running', signalKind: 'unknown', unreadAttention: false, attachedClients: 1 },
              { id: 'term_focus_b', processState: 'running', signalKind: 'unknown', unreadAttention: false, attachedClients: 1 },
            ],
          },
        ),
      })

    try {
      // 1. PC TerminalWorkspaceScreen auto-focuses xterm on mount & inline ... menu font stepper keeps menu open
      mobileViewport = false
      const pcXterm = createFakeXtermCtors()
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          inlineDrawer: true,
          params: { id: 'term_focus_a' },
          xtermCtors: pcXterm.ctors,
          wsOptionsOverride: wsOverride,
        }),
        baseHarness(),
        async (mountedPc) => {
          await actFlush(30)
          assert.ok(pcXterm.tracker.terminals.length >= 1)
          const term = pcXterm.tracker.terminals[0]!
          assert.ok(term.focusCount >= 1)
          assert.equal(term.options['fontSize'], 14)

          const menuTrigger = mustQuery<HTMLButtonElement>(
            mountedPc.container,
            '[data-testid="terminal-more-menu-trigger"]',
          )
          await act(async () => {
            menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
            menuTrigger.click()
          })
          await actFlush(30)

          const incBtn = mustQuery<HTMLButtonElement>(
            mountedPc.container, '[data-testid="terminal-menu-font-increase"]',
          )
          const decBtn = mustQuery<HTMLButtonElement>(
            mountedPc.container, '[data-testid="terminal-menu-font-decrease"]',
          )
          const resetBtn = mustQuery<HTMLButtonElement>(mountedPc.container, '[data-testid="terminal-menu-reset-font"]')
          assert.equal(resetBtn.textContent, '14px')
          assert.equal(resetBtn.disabled, true)

          await actClick(incBtn, 30)
          mustQuery(mountedPc.container, '[data-testid="terminal-menu-font-size-row"]')
          assert.equal(term.options['fontSize'], 15)
          assert.equal(resetBtn.textContent, '15px')
          assert.equal(resetBtn.disabled, false)

          await actClick(incBtn, 30)
          assert.equal(term.options['fontSize'], 16)
          await actClick(resetBtn, 30)
          assert.equal(term.options['fontSize'], 14)
          assert.equal(resetBtn.disabled, true)
          await actClick(decBtn, 30)
          assert.equal(term.options['fontSize'], 13)
          // Persist PC at 12px so mobile 13px default below is provably independent
          await actClick(decBtn, 30)
          assert.equal(term.options['fontSize'], 12)
        },
      )

      // 2. PC does NOT steal focus when an external editable input holds focus
      const externalComposer = document.createElement('textarea')
      document.body.appendChild(externalComposer)
      externalComposer.focus()
      assert.ok(document.activeElement === externalComposer)
      const guardedXterm = createFakeXtermCtors()
      try {
        await withMountedTerminal(
          React.createElement(TerminalWorkspaceScreen, {
            inlineDrawer: true,
            params: { id: 'term_focus_a' },
            xtermCtors: guardedXterm.ctors,
            wsOptionsOverride: wsOverride,
          }),
          baseHarness(),
          async () => {
            await actFlush(30)
            assert.equal(guardedXterm.tracker.terminals[0]!.focusCount, 0)
          },
        )
      } finally {
        externalComposer.remove()
      }

      // 3. PC does NOT auto-focus while create drawer is open (?create=1)
      const drawerXterm = createFakeXtermCtors()
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          inlineDrawer: true,
          params: { id: 'term_focus_a', create: '1' },
          xtermCtors: drawerXterm.ctors,
          wsOptionsOverride: wsOverride,
        }),
        baseHarness(),
        async () => {
          await actFlush(30)
          assert.equal(drawerXterm.tracker.terminals[0]!.focusCount, 0)
        },
      )

      // 4. PC TerminalWorkbenchPanel does NOT steal focus on passive mount
      const wbXterm = createFakeXtermCtors()
      await withMountedTerminal(
        React.createElement(TerminalWorkbenchPanel, {
          inlineDrawer: true,
          conversation: {
            id: 7,
            title: 'Conv 7',
            profileId: 'assistant',
            nodeId: 'local',
            cwd: '/repo/a',
            createdAt: 1000,
            updatedAt: 1000,
          } as never,
          xtermCtors: wbXterm.ctors,
          wsOptionsOverride: wsOverride,
        }),
        baseHarness(),
        async () => {
          await actFlush(30)
          assert.equal(wbXterm.tracker.terminals[0]!.focusCount, 0)
        },
      )

      // 5. Mobile viewport stays unfocused and defaults independently to 13px
      mobileViewport = true
      const mobXterm = createFakeXtermCtors()
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          inlineDrawer: true,
          params: { id: 'term_focus_a' },
          xtermCtors: mobXterm.ctors,
          wsOptionsOverride: wsOverride,
        }),
        baseHarness(),
        async () => {
          await actFlush(30)
          assert.equal(mobXterm.tracker.terminals[0]!.focusCount, 0)
          assert.equal(mobXterm.tracker.terminals[0]!.options['fontSize'], 13)
        },
      )
    } finally {
      media.restore()
    }
  })

  test('attachment paste/drop helpers support arbitrary files, guard rich-text copies, skip directories, and format paths', async () => {
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'screenshot.png', {
      type: 'image/png',
    })
    const pdfFile = new File(['%PDF-1.7'], '需求.pdf', { type: 'application/pdf' })
    const svgFile = new File(['<svg/>'], 'icon.svg', { type: 'image/svg+xml' })
    const makeClipboardData = (files: File[], plainText: string): DataTransfer =>
      ({
        items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
        files,
        getData: (mime: string) => (mime === 'text/plain' ? plainText : ''),
      }) as unknown as DataTransfer

    // 1. Pure screenshot or arbitrary file paste (empty text/plain) -> extracted
    assert.equal(extractPastedFilesFromClipboardData(makeClipboardData([pngFile], '')).length, 1)
    assert.equal(extractPastedFilesFromClipboardData(makeClipboardData([pdfFile, svgFile], '')).length, 2)

    // 2. Finder/Explorer file copy (including percent-encoded file:// URI for Chinese filename) -> extracted
    assert.equal(extractPastedFilesFromClipboardData(makeClipboardData([pngFile], 'screenshot.png')).length, 1)
    assert.equal(
      extractPastedFilesFromClipboardData(
        makeClipboardData([pdfFile], `file:///Users/alice/${encodeURIComponent('需求.pdf')}`),
      ).length,
      1,
    )

    // 3. Rich-text / Excel table copy (substantive text/plain + companion image/png) -> text wins!
    assert.equal(
      extractPastedFilesFromClipboardData(makeClipboardData([pngFile], 'col1\tcol2\n1\t2')).length,
      0,
    )

    // 4. Dropped files include arbitrary formats and synchronously separate directories via webkitGetAsEntry
    const dropWithDir = {
      items: [
        { kind: 'file', type: '', webkitGetAsEntry: () => ({ isDirectory: true, name: 'src-folder' }), getAsFile: () => new File([], 'src-folder') },
        { kind: 'file', type: 'application/pdf', webkitGetAsEntry: () => ({ isDirectory: false, name: '需求.pdf' }), getAsFile: () => pdfFile },
        { kind: 'file', type: 'image/svg+xml', getAsFile: () => svgFile },
      ],
      files: [pdfFile, svgFile],
    } as unknown as DataTransfer
    const dropped = extractDroppedFiles(dropWithDir)
    assert.equal(dropped.files.length, 2)
    assert.deepEqual(dropped.skippedDirectories, ['src-folder'])

    // 5. Path quoting & multi-file spacing (Unicode filenames stay unquoted; spaces/quotes are shell-quoted)
    assert.equal(
      formatAttachedPath('/root/.helmx/plugins/builtin%3Aterminal/attachments/t1/20261208-120000-cafebabe-需求_文档.pdf'),
      '/root/.helmx/plugins/builtin%3Aterminal/attachments/t1/20261208-120000-cafebabe-需求_文档.pdf',
    )
    assert.equal(
      formatAttachedPath("/Users/alice/My Project/it's.pdf"),
      "'/Users/alice/My Project/it'\\''s.pdf'",
    )
    assert.equal(
      formatAttachedPath('C:\\Users\\Alice Smith\\report.pdf'),
      '"C:\\Users\\Alice Smith\\report.pdf"',
    )
    assert.equal(
      formatAttachedPathsForTerminal(['/a/one.pdf', '/b/two doc.csv']),
      "/a/one.pdf '/b/two doc.csv' ",
    )

    // 6. uploadTerminalAttachment sends `?name=` to `/terminals/:id/attachments` and maps 413 cleanly
    let capturedUrl = ''
    const uploaded = await uploadTerminalAttachment(
      async (routePath) => {
        capturedUrl = routePath
        return new Response(
          JSON.stringify({
            path: '/cache/20261208-120000-cafebabe-需求.pdf',
            filename: '20261208-120000-cafebabe-需求.pdf',
            mime: 'application/pdf',
            size: pdfFile.size,
            restricted: false,
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        )
      },
      'term_1',
      pdfFile,
    )
    assert.equal(capturedUrl, `/terminals/term_1/attachments?name=${encodeURIComponent('需求.pdf')}`)
    assert.equal(uploaded.path, '/cache/20261208-120000-cafebabe-需求.pdf')

    await assert.rejects(
      () =>
        uploadTerminalAttachment(
          async () =>
            new Response(
              JSON.stringify({ error: { code: 'terminal_attachment_too_large', message: 'too large' } }),
              { status: 413, headers: { 'content-type': 'application/json' } },
            ),
          'term_1',
          pdfFile,
        ),
      (err: unknown) => err instanceof Error && err.message === 'attachment_too_large',
    )
  })

  test('createTerminalKeyEventHandler routes agent Ctrl+V without breaking shell Ctrl+V and upgrades Shift+V for files', async () => {
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never
    const pastedFiles: File[][] = []
    const pastedTexts: string[] = []
    let insecureHints = 0
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'clip.png', { type: 'image/png' })

    // 1. Shell terminal preserves raw Ctrl+V (\x16) for vim/readline on all OSes
    const shellHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: false,
      isAgentTerminal: () => false,
      onPasteFiles: (files) => pastedFiles.push(files),
    })
    const shellEv = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    assert.equal(shellHandler(shellEv), true, 'shell Ctrl+V must pass straight through to PTY')
    assert.equal(shellEv.defaultPrevented, false)

    // 2. Agent terminal on Linux/Windows: returns false WITHOUT preventDefault so browser fires native paste
    const linuxAgentHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: false,
      isAgentTerminal: () => true,
      onPasteFiles: (files) => pastedFiles.push(files),
    })
    const linuxEv = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    assert.equal(linuxAgentHandler(linuxEv), false, 'agent Linux/Win Ctrl+V must stop xterm \\x16')
    assert.equal(linuxEv.defaultPrevented, false, 'must NOT preventDefault so browser emits native paste')

    // 3. Agent terminal on macOS: Ctrl+V prevents default and reads clipboard content via Clipboard API
    const macAgentHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: true,
      isAgentTerminal: () => true,
      onPasteFiles: (files) => pastedFiles.push(files),
      onPaste: (text) => pastedTexts.push(text),
      readClipboardContentImpl: async () => ({ kind: 'files', files: [pngFile] }),
    })
    const macEv = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    assert.equal(macAgentHandler(macEv), false)
    assert.equal(macEv.defaultPrevented, true)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(pastedFiles.length, 1)
    assert.equal(pastedFiles[0]?.[0]?.name, 'clip.png')

    // 4. macOS Ctrl+V on insecure HTTP LAN surfaces dedicated Cmd+V / drag-drop hint
    const macInsecureHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: true,
      isAgentTerminal: () => true,
      onPasteFiles: (files) => pastedFiles.push(files),
      onAgentCtrlVInsecureHint: () => {
        insecureHints += 1
      },
      readClipboardContentImpl: async () => ({ kind: 'error', error: 'insecure' }),
    })
    macInsecureHandler(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(insecureHints, 1)

    // 5. Ctrl/Cmd+Shift+V reads files when clipboard holds a file/image, and text otherwise
    const shiftVTextHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: false,
      onPasteFiles: (files) => pastedFiles.push(files),
      onPaste: (text) => pastedTexts.push(text),
      readClipboardContentImpl: async () => ({ kind: 'text', text: 'hello' }),
    })
    shiftVTextHandler(new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(pastedTexts, ['hello'])
  })

  test('createTerminalKeyEventHandler routes agent Ctrl+Z and macOS Cmd+Z to undo without breaking shell Ctrl+Z, and TerminalViewport remaps agent \\x1a to \\x1f', async () => {
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never
    let undoCount = 0

    // 1. Shell terminal preserves raw Ctrl+Z (\x1a) on all OSes for POSIX job control (fg/bg)
    for (const isMac of [false, true]) {
      const shellHandler = createTerminalKeyEventHandler({
        getTerminal: () => fakeTerm,
        isMac,
        isAgentTerminal: () => false,
        onAgentUndo: () => { undoCount += 1 },
      })
      const shellCtrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true })
      assert.equal(shellHandler(shellCtrlZ), true, 'shell Ctrl+Z must pass straight through to PTY')
      assert.equal(shellCtrlZ.defaultPrevented, false)
    }
    assert.equal(undoCount, 0)

    // 2. Agent terminal on Linux/Windows: Ctrl+Z triggers undo and never lets xterm emit \x1a
    const linuxAgentHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: false,
      isAgentTerminal: () => true,
      onAgentUndo: () => { undoCount += 1 },
    })
    const linuxCtrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true })
    assert.equal(linuxAgentHandler(linuxCtrlZ), false)
    assert.equal(linuxCtrlZ.defaultPrevented, true)
    assert.equal(undoCount, 1)

    // Ctrl+Shift+Z and Alt+Z are not hijacked as plain undo
    const linuxShiftZ = new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, cancelable: true })
    assert.equal(linuxAgentHandler(linuxShiftZ), true)
    const linuxAltZ = new KeyboardEvent('keydown', { key: 'z', altKey: true, cancelable: true })
    assert.equal(linuxAgentHandler(linuxAltZ), true)
    assert.equal(undoCount, 1)

    // 3. Agent terminal on macOS: BOTH Cmd+Z (native undo) and Ctrl+Z (would deadlock orphaned pgrp) route to undo
    const macAgentHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: true,
      isAgentTerminal: () => true,
      onAgentUndo: () => { undoCount += 1 },
    })
    const macCmdZ = new KeyboardEvent('keydown', { key: 'z', metaKey: true, cancelable: true })
    assert.equal(macAgentHandler(macCmdZ), false)
    assert.equal(macCmdZ.defaultPrevented, true)
    const macCtrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true })
    assert.equal(macAgentHandler(macCtrlZ), false)
    assert.equal(macCtrlZ.defaultPrevented, true)
    assert.equal(undoCount, 3)

    // 4. End-to-end TerminalViewport: agent preset remaps mobile/sequence \x1a -> \x1f, shell preset preserves \x1a
    for (const [presetId, expectedByte] of [['agy', '\x1f'], ['shell', '\x1a']] as const) {
      const { ctors, tracker } = createFakeXtermCtors()
      const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: `tkt-${presetId}` })
      const controllerRef = React.createRef<TerminalViewportController>()
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: makeTerminalViewItem({
            id: `term_ctrlz_${presetId}`,
            cwd: '/workspace/app',
            title: presetId,
            presetId,
            agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'high', updatedAt: 1000 },
          }),
          active: true,
          controllerRef,
          wsOptionsOverride,
          xtermCtors: ctors,
        }),
        createHarness({ locale: 'zh-CN', theme: 'dark' }),
        async () => {
          await actFlush(10)
          assert.equal(sockets.length, 1)
          const ws = sockets[0]!
          await openWs(ws, true)
          ws.sent.length = 0

          await act(async () => {
            controllerRef.current?.sendSequence('\x1a')
            tracker.terminals[0]?.emitUserInput('\x1a')
          })
          const dataFrames = readWsFrames(ws).filter((m) => m['type'] === 'data')
          assert.deepEqual(dataFrames.map((m) => m['data']), [expectedByte, expectedByte])
        },
      )
    }
  })

  test('XtermManager capture-phase paste intercepts arbitrary files before xterm bubble stopPropagation and SendBox inserts uploaded paths safely', async () => {
    const fake = createFakeXtermCtors()
    const capturedFiles: File[][] = []
    const mgr = new XtermManager({
      leaseId: 'paste-capture-test',
      theme: 'dark',
      ctors: fake.ctors,
      onPasteFiles: (files) => capturedFiles.push(files),
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      mgr.mount(host)
      const textarea = fake.tracker.terminals[0]?.textarea
      assert.ok(textarea !== null && textarea !== undefined)

      let bubbleReachedTextarea = false
      textarea.addEventListener('paste', (ev) => {
        bubbleReachedTextarea = true
        ev.stopPropagation()
      })

      const pdfFile = new File(['%PDF-1.7'], 'spec.pdf', { type: 'application/pdf' })
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData?: DataTransfer
      }
      pasteEvent.clipboardData = {
        items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => pdfFile }],
        files: [pdfFile],
        getData: () => '',
      } as unknown as DataTransfer

      textarea.dispatchEvent(pasteEvent)
      assert.equal(capturedFiles.length, 1)
      assert.equal(bubbleReachedTextarea, false)
    } finally {
      mgr.dispose()
      host.remove()
    }

    // Verify SendBox accepts arbitrary files, blocks dispatch mid-upload, and inserts at live caret
    const sent: string[] = []
    const uploadedBatches: File[][] = []
    let releaseUpload: ((paths: readonly string[]) => void) | null = null
    await withMountedTerminal(
      React.createElement(SendBox, {
        mode: 'desktop',
        terminalId: 'term_sb_file',
        onSendSequence: (seq) => sent.push(seq),
        onUploadAttachments: async (files) => {
          uploadedBatches.push([...files])
          return new Promise<readonly string[]>((resolve) => {
            releaseUpload = resolve
          })
        },
      }),
      createHarness({ locale: 'en' }),
      async (mounted) => {
        const textarea = mustQuery<HTMLTextAreaElement>(mounted.container, '[data-testid="terminal-sendbox-input"]')
        const fileInput = mustQuery<HTMLInputElement>(mounted.container, '[data-testid="terminal-sendbox-file-input"]')
        assert.equal(fileInput.getAttribute('accept'), null)
        mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-sendbox-add-menu"]')

        await act(async () => {
          setNativeControlValue(textarea, 'check this')
          textarea.setSelectionRange(10, 10)
        })

        const csvFile = new File(['a,b\n1,2'], 'metrics.csv', { type: 'text/csv' })
        await act(async () => {
          const ev = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
            clipboardData?: DataTransfer
          }
          ev.clipboardData = {
            items: [{ kind: 'file', type: 'text/csv', getAsFile: () => csvFile }],
            files: [csvFile],
            getData: () => '',
          } as unknown as DataTransfer
          textarea.dispatchEvent(ev)
        })

        assert.equal(uploadedBatches.length, 1)
        const sendBtn = mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-sendbox-send"]')
        assert.equal(sendBtn.disabled, true)

        // User continues typing while attachment uploads -> insertion uses live caret
        await act(async () => {
          setNativeControlValue(textarea, 'check this file:')
          textarea.setSelectionRange(16, 16)
        })
        await act(async () => {
          releaseUpload?.(['/home/u/.helmx/attachments/term_sb_file/20261208-120000-cafebabe-metrics.csv'])
          await new Promise((r) => setTimeout(r, 10))
        })

        assert.equal(sent.length, 0)
        assert.equal(
          textarea.value,
          'check this file: /home/u/.helmx/attachments/term_sb_file/20261208-120000-cafebabe-metrics.csv ',
        )
      },
    )
  })

  test('TerminalWsClient wakes from long mobile backoff on visibility/online/pageshow, guards burst in-flight connects, defers hidden KeepAlive wake, and fast-probes half-open sockets', async () => {
    const activeSockets: FakeWebSocket[] = []
    let activeTicketCalls = 0
    let pendingTicketGate: Promise<void> | null = null

    const origVisibilityDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibilityValue: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityValue,
    })

    const activeClient = new TerminalWsClient({
      terminalId: 'term-wake-active',
      isActive: () => true,
      requestTicket: async () => {
        activeTicketCalls += 1
        if (pendingTicketGate !== null) {
          await pendingTicketGate
        }
        return `tkt-active-${activeTicketCalls}`
      },
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url)
        activeSockets.push(ws)
        return ws
      },
      reconnectDelaysMs: [15_000],
      heartbeatIntervalMs: 0,
      heartbeatTimeoutMs: 5_000,
      wakeHeartbeatTimeoutMs: 30,
      visibilityProbeIdleMs: 10,
    })

    let hiddenActive = false
    const hiddenSockets: FakeWebSocket[] = []
    const hiddenClient = new TerminalWsClient({
      terminalId: 'term-wake-hidden',
      isActive: () => hiddenActive,
      backgroundWakeDelayMs: 120,
      requestTicket: async () => 'tkt-hidden',
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url)
        hiddenSockets.push(ws)
        return ws
      },
      reconnectDelaysMs: [15_000],
      heartbeatIntervalMs: 0,
    })

    try {
      activeClient.connect()
      hiddenClient.connect()
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(activeSockets.length, 1)
      assert.equal(hiddenSockets.length, 1)
      activeSockets[0]!.emitOpen()
      activeSockets[0]!.emitJson({ type: 'ok' })
      hiddenSockets[0]!.emitOpen()
      hiddenSockets[0]!.emitJson({ type: 'ok' })

      // Simulate mobile browser backgrounding -> OS drops both WS sockets into 15s backoff
      visibilityValue = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      activeSockets[0]!.emitClose(1006, 'os_suspend')
      hiddenSockets[0]!.emitClose(1006, 'os_suspend')
      assert.equal(activeClient.currentPhase, 'reconnecting')
      assert.equal(activeClient.reconnectFailures, 1)
      assert.equal(hiddenClient.currentPhase, 'reconnecting')

      // Hold the wake ticket POST mid-flight while visibilitychange + pageshow + online fire in a burst
      let releaseTicket!: () => void
      pendingTicketGate = new Promise<void>((resolve) => {
        releaseTicket = resolve
      })

      visibilityValue = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      window.dispatchEvent(new Event('online'))

      assert.equal(activeTicketCalls, 2, 'burst wake events must reuse the in-flight connect without self-aborting')
      pendingTicketGate = null
      releaseTicket()

      await new Promise((r) => setTimeout(r, 15))
      // Active client connected immediately at 0ms without waiting 15s!
      assert.equal(activeSockets.length, 2)
      assert.equal(activeClient.reconnectFailures, 0)

      // Hidden KeepAlive client deferred its wake (still 1 socket at 15ms), then flushes immediately on notifyActive()
      assert.equal(hiddenSockets.length, 1, 'hidden KeepAlive terminal must defer wake to avoid thundering herd')
      hiddenActive = true
      hiddenClient.notifyActive()
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(hiddenSockets.length, 2, 'switching to hidden tab flushes deferred wake immediately')

      // Authenticate activeSockets[1], wait past 10ms idle threshold, and trigger wake probe on half-open dead socket:
      // wakeHeartbeatTimeoutMs (30ms) detaches and reconnects without waiting 5000ms heartbeatTimeoutMs!
      activeSockets[1]!.emitOpen()
      activeSockets[1]!.emitJson({ type: 'ok' })
      await new Promise((r) => setTimeout(r, 20))
      window.dispatchEvent(new Event('online'))
      assert.ok(activeSockets[1]!.sent.some((m) => m === JSON.stringify({ type: 'ping' })))
      await new Promise((r) => setTimeout(r, 55))
      assert.equal(activeSockets.length, 3, 'unanswered wake probe must detach half-open socket within wakeHeartbeatTimeoutMs')
    } finally {
      activeClient.dispose()
      hiddenClient.dispose()
      if (origVisibilityDesc) {
        Object.defineProperty(document, 'visibilityState', origVisibilityDesc)
      } else {
        delete (document as unknown as Record<string, unknown>)['visibilityState']
      }
    }
  })

  test('TerminalViewport hides transient reconnect pill within grace window, reveals immediately on blocked input, preserves SendBox textarea focus, escalates after 3 failures, and dismisses exited pill', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const { sockets, wsOptionsOverride } = makeWsOptions({
      ticket: 'tkt-pill',
      reconnectDelaysMs: [25, 25, 200],
    })
    const makeTerm = (overrides?: Partial<Parameters<typeof makeTerminalViewItem>[0]>) =>
      makeTerminalViewItem({
        id: 'term-pill-1',
        cwd: '/workspace/app',
        title: 'shell @ app',
        agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 1000 },
        ...overrides,
      })

    let restartCount = 0
    const controllerRef = React.createRef<TerminalViewportController>()
    const renderVp = (overrides?: Partial<Parameters<typeof makeTerminalViewItem>[0]>) =>
      React.createElement(TerminalViewport, {
        terminal: makeTerm(overrides),
        active: true,
        reconnectGraceMs: 120,
        controllerRef,
        onRestart: () => { restartCount += 1 },
        wsOptionsOverride,
        xtermCtors: ctors,
      })

    await withMountedTerminal(renderVp(), createHarness({ locale: 'zh-CN', theme: 'dark' }), async (mounted) => {
      await actFlush(10)
      const ws1 = sockets[0]!
      await openWs(ws1)

      await act(async () => { controllerRef.current?.toggleSendBox() })
      const textarea = mustQuery<HTMLTextAreaElement>(mounted.container, '[data-testid="terminal-sendbox-input"]')
      const sendBtn = mustQuery<HTMLButtonElement>(mounted.container, '.term-sendbox-split-main')
      await act(async () => {
        textarea.focus()
        setNativeControlValue(textarea, 'echo pasted-from-clipboard')
      })
      assert.ok(document.activeElement === textarea)

      // 1. Transient WS drop within 120ms grace window: no pill, SendBox stays editable & focused
      await act(async () => { ws1.emitClose(1006, 'transient_drop') })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]') === null)
      assert.equal(textarea.disabled, false)
      assert.ok(document.activeElement === textarea)
      assert.equal(sendBtn.disabled, true)

      await actFlush(35)
      const ws2 = sockets[1]!
      await openWs(ws2)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]') === null)
      assert.equal(sendBtn.disabled, false)

      // 2. Blocked typing before grace expires reveals reconnecting pill immediately
      await act(async () => { ws2.emitClose(1006, 'drop_with_typing') })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]') === null)
      await act(async () => { tracker.terminals[0]!.emitUserInput('a') })
      const earlyPill = mustQuery(mounted.container, '[data-testid="terminal-reconnecting-banner"]')
      assert.equal(earlyPill.classList.contains('term-status-pill--warn'), false)
      assert.ok((earlyPill.textContent ?? '').includes('正在重连'))

      // 3. >= 3 failures escalates to `--warn` + search collision offset
      await actFlush(35)
      await act(async () => {
        sockets[2]!.emitClose(1006, 'fail_2')
        await new Promise((r) => setTimeout(r, 35))
      })
      await act(async () => {
        sockets[3]!.emitClose(1006, 'fail_3')
        controllerRef.current?.openSearch()
      })
      const stalledPill = mustQuery(mounted.container, '[data-testid="terminal-reconnecting-banner"]')
      assert.equal(stalledPill.classList.contains('term-status-pill--warn'), true)
      assert.equal(stalledPill.classList.contains('term-status-pill--below-search'), true)
      assert.ok((stalledPill.textContent ?? '').includes('连接中断'))

      // 4. Non-retryable close (4009) renders honest error pill with input locked
      await act(async () => {
        controllerRef.current?.closeSearch()
        await new Promise((r) => setTimeout(r, 210))
      })
      await act(async () => { sockets[sockets.length - 1]!.emitClose(4009, 'plugin_stopped') })
      const errPill = mustQuery(mounted.container, '[data-testid="terminal-error-banner"]')
      assert.equal(errPill.classList.contains('term-status-pill--err'), true)
      assert.equal(
        mustQuery(mounted.container, '[data-testid="terminal-viewport"]').getAttribute('data-input-locked'),
        'true',
      )

      // 5. Retry reconnects, then `exited` pill supports Restart & `×` dismiss
      await actClick(mustQuery<HTMLButtonElement>(errPill, 'button'), 10)
      await openWs(sockets[sockets.length - 1]!)
      await mounted.rerender(renderVp({ processState: 'exited', exitCode: 0 }))
      const exitedPill = mustQuery(mounted.container, '[data-testid="terminal-exited-banner"]')
      assert.ok((exitedPill.textContent ?? '').includes('进程已退出 (exit 0)'))
      const pillButtons = exitedPill.querySelectorAll<HTMLButtonElement>('button')
      assert.equal(pillButtons.length, 2)
      await actClick(pillButtons[0]!)
      assert.equal(restartCount, 1)
      await actClick(pillButtons[1]!)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-exited-banner"]') === null)
    })
  })

  test('TerminalViewport performs atomic hydration on reset+snapshot+ready and repaints canvas on document visibilitychange hidden -> visible', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-vis-restore' })
    const origGetBcr = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = () => makeRect(800, 400)

    let visState: DocumentVisibilityState = 'visible'
    const origVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visState })

    const terminal = makeTerminalViewItem({
      id: 'term_vis_restore',
      title: 'Visibility Restore',
      cwd: '/repo',
      agentSignal: { kind: 'idle_hint', confidence: 'medium', source: 'tmux_meta', updatedAt: 1000 },
    })

    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, { terminal, active: true, wsOptionsOverride, xtermCtors: ctors }),
        createHarness({ locale: 'zh-CN', theme: 'dark' }),
        async () => {
          await actFlush(15)
          const ws = sockets[0]!
          const fakeTerm = tracker.terminals[0]!

          await act(async () => {
            ws.emitOpen()
            ws.emitJson({ type: 'ok' })
            ws.emitJson({
              type: 'reset',
              seq: 1,
              cols: 80,
              rows: 24,
              alternateOn: false,
              cursorX: 0,
              cursorY: 10,
              cursorVisible: true,
            })
          })
          assert.equal(fakeTerm.resetCount, 0)

          await act(async () => {
            ws.emitBinary(new TextEncoder().encode('snapshot body'))
            fakeTerm.buffer.active.baseY = 200
            fakeTerm.buffer.active.viewportY = 200
            fakeTerm.emitWriteParsed()
            ws.emitJson({ type: 'status', phase: 'ready' })
          })
          assert.equal(fakeTerm.resetCount, 1)
          assert.equal(fakeTerm.buffer.active.viewportY, 200)

          const refreshBeforeVis = fakeTerm.refreshCount
          await act(async () => {
            visState = 'hidden'
            document.dispatchEvent(new Event('visibilitychange'))
          })
          await act(async () => {
            visState = 'visible'
            document.dispatchEvent(new Event('visibilitychange'))
          })
          assert.ok(fakeTerm.refreshCount > refreshBeforeVis)
        },
      )
    } finally {
      Element.prototype.getBoundingClientRect = origGetBcr
      if (origVisDesc) Object.defineProperty(document, 'visibilityState', origVisDesc)
      else delete (document as unknown as Record<string, unknown>)['visibilityState']
    }
  })

  test('captureHydrationScrollAnchor & resolveHydrationScrollAnchorLine preserve exact scrolled-up reading line across appended output, top roll-off, repeated lines, and fallback', () => {
    const makeBuf = (lines: string[], baseY: number, viewportY: number, type: 'normal' | 'alternate' = 'normal') => ({
      type,
      baseY,
      viewportY,
      length: lines.length,
      getLine: (idx: number) =>
        lines[idx] !== undefined
          ? { translateToString: () => lines[idx]! }
          : undefined,
    })

    // At bottom -> null anchor
    const atBottom = captureHydrationScrollAnchor(
      { rows: 20, buffer: { active: makeBuf(Array.from({ length: 120 }, (_, i) => `row-${i}`), 100, 100) } },
      0,
    )
    assert.equal(atBottom, null, 'pinned-to-bottom buffer must not capture a history anchor')

    // Alternate buffer -> null anchor
    const alt = captureHydrationScrollAnchor(
      { rows: 20, buffer: { active: makeBuf(Array.from({ length: 20 }, (_, i) => `row-${i}`), 0, 0, 'alternate') } },
      0,
    )
    assert.equal(alt, null, 'alternate screen buffer must not capture a history anchor')

    // Mid-history capture at viewportY = 40 with 200 total lines (baseY = 180)
    const oldLines = Array.from({ length: 200 }, (_, i) => `output line #${i} hash_${i * 13}`)
    const anchor = captureHydrationScrollAnchor(
      { rows: 20, buffer: { active: makeBuf(oldLines, 180, 40) } },
      3,
    )
    assert.ok(anchor !== null)
    assert.equal(anchor.viewportY, 40)
    assert.equal(anchor.baseY, 180)
    assert.equal(anchor.previousNewLines, 3)

    // 1. 60 new lines appended at bottom -> exact match still at row 40
    const appendedLines = Array.from({ length: 260 }, (_, i) => `output line #${i} hash_${i * 13}`)
    assert.equal(
      resolveHydrationScrollAnchorLine(makeBuf(appendedLines, 240, 240), anchor),
      40,
      'appended lines at bottom must preserve exact original line index',
    )

    // 2. Oldest 30 lines rolled off the top of tmux capture window -> content anchor finds exact shifted row 10!
    const rolledLines = Array.from({ length: 230 }, (_, i) => `output line #${i + 30} hash_${(i + 30) * 13}`)
    assert.equal(
      resolveHydrationScrollAnchorLine(makeBuf(rolledLines, 210, 210), anchor),
      10,
      'rolled-off top lines must resolve exact shifted row via content anchor',
    )

    // 3. Repeated identical lines tie-break closest to original viewportY
    const repLines = Array.from({ length: 120 }, (_, i) =>
      i % 20 === 0 ? '=== separator ===' : 'repeated log line',
    )
    const repAnchor = captureHydrationScrollAnchor(
      { rows: 20, buffer: { active: makeBuf(repLines, 100, 60) } },
      0,
    )
    assert.ok(repAnchor !== null)
    assert.equal(
      resolveHydrationScrollAnchorLine(makeBuf(repLines, 100, 100), repAnchor),
      60,
      'repeated identical blocks must tie-break to closest original viewportY',
    )

    // 4. Completely evicted content falls back to distanceFromBottom clamped to [0, baseY]
    const unrelated = Array.from({ length: 200 }, (_, i) => `brand new output ${i}`)
    assert.equal(
      resolveHydrationScrollAnchorLine(makeBuf(unrelated, 180, 180), anchor),
      40,
      'evicted content must fall back to baseY - distanceFromBottom',
    )
  })

  test('XtermManager preserves scrolled-up reading position across silent WS reconnect hydration (appended output, top roll-off, double reset, alternate/clear, and user cancel)', async () => {
    const scrollbackEvents: Array<{ scrolledUp: boolean; newLines: number }> = []
    const container = document.createElement('div')
    document.body.appendChild(container)
    const realMgr = new XtermManager({
      leaseId: 'term-real-reconnect-anchor',
      fontSize: 14,
      active: true,
      onScrollbackStateChange: (state) => scrollbackEvents.push(state),
    })

    const makeLines = (start: number, end: number): string => {
      let out = ''
      for (let i = start; i <= end; i += 1) {
        out += `entry #${i} checksum_${i * 17}\r\n`
      }
      return out
    }
    const writeAndFlush = (mgr: InstanceType<typeof XtermManager>, text: string): Promise<void> => {
      mgr.writeBinary(new TextEncoder().encode(text))
      return new Promise((resolve) => {
        mgr.instance.write('', () => resolve())
      })
    }

    const reset = (seq: number, extra: { alternateOn?: boolean; cursorY?: number } = {}) =>
      realMgr.applyReset({
        seq,
        cols: 80,
        rows: 24,
        alternateOn: false,
        cursorX: 0,
        cursorY: 23,
        cursorVisible: true,
        ...extra,
      })

    try {
      realMgr.instance.resize(80, 24)
      await writeAndFlush(realMgr, makeLines(1, 300))

      realMgr.instance.scrollToLine(80)
      const expectedTopLine = realMgr.instance.buffer.active.getLine(80)?.translateToString(true)
      assert.equal(expectedTopLine, 'entry #81 checksum_1377')
      assert.equal(realMgr.instance.buffer.active.viewportY, 80)
      scrollbackEvents.length = 0

      // 1. Silent reconnect with 60 new lines appended stays on entry #81 without flickering scrolledUp
      reset(50)
      assert.deepEqual(scrollbackEvents, [])
      realMgr.writeBinary(new TextEncoder().encode(makeLines(1, 360) + '\x1b[0m\x1b[?25h\x1b[24;1H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      const buf1 = realMgr.instance.buffer.active
      assert.equal(buf1.getLine(buf1.viewportY)?.translateToString(true), expectedTopLine)
      assert.equal(buf1.viewportY, 80)
      assert.ok(buf1.baseY > 300)
      assert.ok(scrollbackEvents.some((e) => e.scrolledUp === true && e.newLines >= 60))

      // 2. Double reset + oldest 30 lines rolled off top still restores exact entry #81 via content anchor
      scrollbackEvents.length = 0
      reset(60)
      reset(61)
      realMgr.writeBinary(new TextEncoder().encode(makeLines(31, 410) + '\x1b[0m\x1b[?25h\x1b[24;1H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      const buf2 = realMgr.instance.buffer.active
      assert.equal(buf2.getLine(buf2.viewportY)?.translateToString(true), expectedTopLine)
      assert.equal(buf2.viewportY, 50)

      // 3. Reconnect after explicit `clear` clears scrolledUp cleanly
      scrollbackEvents.length = 0
      reset(70, { cursorY: 0 })
      realMgr.writeBinary(new TextEncoder().encode('prompt$ \x1b[0m\x1b[?25h\x1b[1;9H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      assert.equal(realMgr.instance.buffer.active.baseY, 0)
      assert.deepEqual(scrollbackEvents[scrollbackEvents.length - 1], { scrolledUp: false, newLines: 0 })

      // 4. Reconnect into alternate screen clears anchor & scrolledUp cleanly
      await writeAndFlush(realMgr, makeLines(1, 200))
      realMgr.instance.scrollToLine(40)
      scrollbackEvents.length = 0
      reset(80, { alternateOn: true, cursorY: 0 })
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))
      assert.deepEqual(scrollbackEvents[scrollbackEvents.length - 1], { scrolledUp: false, newLines: 0 })

      // 5. User clicking scrollToBottom() during in-flight hydration cancels anchor restore immediately
      reset(85)
      await writeAndFlush(realMgr, makeLines(1, 200))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 20))
      realMgr.instance.scrollToLine(40)
      reset(90)
      realMgr.scrollToBottom()
      realMgr.writeBinary(new TextEncoder().encode(makeLines(1, 240) + '\x1b[0m\x1b[?25h\x1b[24;1H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      const buf5 = realMgr.instance.buffer.active
      assert.equal(buf5.viewportY, buf5.baseY)
    } finally {
      realMgr.dispose()
      container.remove()
    }
  })

  test('CreateTerminalDrawer skips stale-node probe on open, discards late stale probe responses on node switch, and sends refresh:true on reprobe', async () => {
    const presets = parsePresetsDoc({ items: [] })
    let resolveSlowLocalProbe!: (value: unknown) => void
    const probeCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
    const okProbe = (nodeId: string, extraPresets?: unknown[]) => ({
      nodeId,
      online: true,
      capabilities: {
        platform: 'linux',
        supported: true,
        backend: 'tmux',
        status: 'ready',
        available: true,
        version: 'tmux 3.5a',
      },
      presets: extraPresets ?? [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
    })

    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) => {
        if (actionId !== 'probe_node') return { ok: true }
        const payload = (input ?? {}) as { nodeId?: string; refresh?: boolean }
        probeCalls.push(payload)
        if (payload.nodeId === 'probe-slow-local') {
          return await new Promise((resolve) => { resolveSlowLocalProbe = resolve })
        }
        return okProbe('probe-code2', [
          { id: 'shell', name: 'Shell', available: true, builtin: true },
          { id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true },
          { id: 'claude', name: 'Claude Code', probeBinary: 'claude', available: false, builtin: true },
          { id: 'codex', name: 'Codex', probeBinary: 'codex', available: true, builtin: true },
        ])
      },
    })

    const nodes = [
      { id: 'probe-slow-local', kind: 'local' as const, online: true, hostname: 'hub-local' },
      { id: 'probe-code2', kind: 'byom' as const, online: true, hostname: 'code2' },
    ]
    const drawerEl = (open: boolean, initialNodeId?: string) =>
      React.createElement(CreateTerminalDrawer, {
        open,
        inline: true,
        nodes,
        presets,
        ...(initialNodeId ? { initialNodeId } : {}),
        onClose: () => {},
        onCreated: () => {},
      })

    // 1. Mount closed, then open directly onto `probe-code2`: must NOT probe default `probe-slow-local`
    await withMountedTerminal(drawerEl(false), harness, async (mounted) => {
      await mounted.rerender(drawerEl(true, 'probe-code2'))
      await actFlush(10)
      assert.deepEqual(probeCalls.map((c) => c.nodeId), ['probe-code2'])
      assert.ok((mounted.container.textContent ?? '').includes('tmux 3.5a'))

      // 2. Re-open on slow node, switch to `probe-code2`, then resolve late slow response -> discarded
      await mounted.rerender(drawerEl(false))
      await mounted.rerender(drawerEl(true, 'probe-slow-local'))
      await actFlush(10)
      assert.ok(probeCalls.some((c) => c.nodeId === 'probe-slow-local'))

      await actClick(mustQuery<HTMLButtonElement>(mounted.container, '[role="combobox"]'))
      const code2Option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        (el.textContent ?? '').includes('code2'),
      )
      assert.ok(code2Option !== undefined)
      await actClick(code2Option, 10)
      assert.ok((mounted.container.textContent ?? '').includes('tmux 3.5a'))

      await act(async () => {
        resolveSlowLocalProbe({
          nodeId: 'probe-slow-local',
          online: true,
          capabilities: {
            platform: 'linux',
            supported: true,
            backend: 'tmux',
            status: 'missing',
            available: false,
            errorMessage: 'tmux (>= 3.0) was not found on PATH.',
          },
          presets: [
            { id: 'shell', name: 'Shell', available: false, builtin: true },
            { id: 'agy', name: 'Agy', probeBinary: 'agy', available: false, builtin: true },
          ],
        })
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.ok((mounted.container.textContent ?? '').includes('tmux 3.5a'))
      assert.equal((mounted.container.textContent ?? '').includes('tmux 不可用'), false)

      // 3. Transient probe error renders retry button that sends `refresh: true`
      const freshNodeId = 'probe-retry-node'
      const retryCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
      await withMountedTerminal(
        React.createElement(CreateTerminalDrawer, {
          open: true,
          inline: true,
          nodes: [{ id: freshNodeId, kind: 'byom' as const, online: true, hostname: 'retry-box' }],
          presets,
          initialNodeId: freshNodeId,
          onClose: () => {},
          onCreated: () => {},
        }),
        createHarness({
          locale: 'zh-CN',
          onAction: async (actionId, input) => {
            if (actionId !== 'probe_node') return { ok: true }
            retryCalls.push((input ?? {}) as { nodeId?: string; refresh?: boolean })
            if (retryCalls.length === 1) {
              throw new Error('Failed to probe node probe-retry-node (exitCode=null): timed out')
            }
            return okProbe(freshNodeId)
          },
        }),
        async (mountedRetry) => {
          await actFlush(10)
          assert.ok((mountedRetry.container.textContent ?? '').includes('timed out'))
          assert.equal((mountedRetry.container.textContent ?? '').includes('tmux 不可用'), false)
          await actClick(mustButtonByText(mountedRetry.container, '重新探测', { includes: true }), 10)
          assert.deepEqual(retryCalls[1], { nodeId: freshNodeId, refresh: true })
          assert.ok((mountedRetry.container.textContent ?? '').includes('tmux 3.5a'))
        },
      )

      // 4. NodeTerminalsSection reprobe button passes `refresh: true`
      const slotProbeCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
      await withMountedTerminal(
        React.createElement(NodeTerminalsSection, {
          nodeId: 'gpu-reprobe',
          isLocal: false,
          isOnline: true,
          isNew: false,
        }),
        createHarness({
          locale: 'zh-CN',
          onAction: async (actionId, input) => {
            if (actionId !== 'probe_node') return { ok: true }
            slotProbeCalls.push((input ?? {}) as { nodeId?: string; refresh?: boolean })
            return okProbe('gpu-reprobe')
          },
        }),
        async (mountedSlot) => {
          await actFlush(10)
          assert.deepEqual(slotProbeCalls, [{ nodeId: 'gpu-reprobe' }])
          await actClick(mustQuery<HTMLButtonElement>(mountedSlot.container, 'button[aria-label="重新探测"]'), 10)
          assert.deepEqual(slotProbeCalls[1], { nodeId: 'gpu-reprobe', refresh: true })
        },
      )
    })
  })

  test('Switching continuously across terminals keeps adaptive warm WebGL leases (desktop 12 / mobile 6) with preserveDrawingBuffer=true and zero rebuilds/atlas clears', async () => {
    assert.equal(DEFAULT_DESKTOP_MAX_WEBGL_LEASES, 12)
    assert.equal(DEFAULT_MOBILE_MAX_WEBGL_LEASES, 6)
    assert.equal(getMaxWebglLeases(false), 12)
    assert.equal(getMaxWebglLeases(true), 6)

    const { ctors, tracker } = createFakeXtermCtors()
    const makeEl = (): HTMLDivElement => {
      const el = document.createElement('div')
      document.body.appendChild(el)
      el.getBoundingClientRect = () =>
        ({ width: 800, height: 480, top: 0, left: 0, right: 800, bottom: 480, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
      return el
    }

    // 1. Desktop cap = 12: all 12 terminals stay warm across rapid switching; 13th evicts oldest inactive (term-1)
    const desktopEls = Array.from({ length: 13 }, () => makeEl())
    const desktopMgrs = desktopEls.map(
      (_, idx) =>
        new XtermManager({
          leaseId: `term-${idx + 1}`,
          fontSize: 13,
          active: false,
          isMobile: () => false,
          ctors,
        }),
    )

    try {
      for (let i = 0; i < 3; i += 1) {
        desktopMgrs[i]!.mount(desktopEls[i]!)
        desktopMgrs[i]!.setActive(true)
        if (i < 2) desktopMgrs[i]!.setActive(false)
      }

      assert.equal(tracker.webglCreations, 3)
      assert.equal(tracker.webglDisposals, 0, '3 terminals must all stay warm without preemption')
      assert.deepEqual(
        tracker.webglPreserveDrawingBufferArgs,
        [true, true, true],
        'WebglAddon must enable preserveDrawingBuffer so hidden/reshown canvases paint on Frame 0',
      )
      assert.equal(
        tracker.atlasClears,
        0,
        'fresh WebglAddon attach must not trigger redundant clearTextureAtlas rebuilds',
      )

      // Rapidly cycle across the 3 terminals multiple times -> ZERO disposals, ZERO recreations
      for (let round = 0; round < 3; round += 1) {
        desktopMgrs[2]!.setActive(false)
        desktopMgrs[0]!.setActive(true)
        desktopMgrs[0]!.setActive(false)
        desktopMgrs[1]!.setActive(true)
        desktopMgrs[1]!.setActive(false)
        desktopMgrs[2]!.setActive(true)
      }
      assert.equal(tracker.webglCreations, 3, 'rapid 3-terminal switching must never recreate WebGL')
      assert.equal(tracker.webglDisposals, 0, 'rapid 3-terminal switching must never dispose WebGL')
      assert.equal(desktopMgrs[0]!.hasWebgl, true)
      assert.equal(desktopMgrs[1]!.hasWebgl, true)
      assert.equal(desktopMgrs[2]!.hasWebgl, true)
      assert.equal(getActiveWebglLeaseOwner(), 'term-3')

      // Mount up to 12 desktop terminals -> ZERO evictions
      desktopMgrs[2]!.setActive(false)
      for (let i = 3; i < 12; i += 1) {
        desktopMgrs[i]!.mount(desktopEls[i]!)
        desktopMgrs[i]!.setActive(true)
        desktopMgrs[i]!.setActive(false)
      }
      assert.equal(tracker.webglCreations, 12)
      assert.equal(tracker.webglDisposals, 0, '12 desktop terminals must all fit inside desktop WebGL cap')

      // 13th desktop terminal evicts oldest inactive (term-1)
      desktopMgrs[12]!.mount(desktopEls[12]!)
      desktopMgrs[12]!.setActive(true)
      assert.equal(tracker.webglDisposals, 1, '13th desktop terminal must evict oldest inactive WebGL lease')
      assert.equal(desktopMgrs[0]!.hasWebgl, false, 'oldest inactive term-1 evicted first')
      for (let i = 1; i < 13; i += 1) {
        assert.equal(desktopMgrs[i]!.hasWebgl, true)
      }
    } finally {
      for (const m of desktopMgrs) m.dispose()
      for (const e of desktopEls) e.remove()
      resetWebglLeaseRegistryForTest()
    }

    // 2. Mobile cap = 6: all 6 terminals stay warm; 7th evicts oldest inactive (mob-1)
    const { ctors: mobileCtors, tracker: mobileTracker } = createFakeXtermCtors()
    const mobileEls = Array.from({ length: 7 }, () => makeEl())
    const mobileMgrs = mobileEls.map(
      (_, idx) =>
        new XtermManager({
          leaseId: `mob-${idx + 1}`,
          fontSize: 13,
          active: false,
          isMobile: () => true,
          ctors: mobileCtors,
        }),
    )

    try {
      for (let i = 0; i < 6; i += 1) {
        mobileMgrs[i]!.mount(mobileEls[i]!)
        mobileMgrs[i]!.setActive(true)
        mobileMgrs[i]!.setActive(false)
      }
      assert.equal(mobileTracker.webglCreations, 6)
      assert.equal(mobileTracker.webglDisposals, 0, '6 mobile terminals must all stay warm without eviction')

      mobileMgrs[6]!.mount(mobileEls[6]!)
      mobileMgrs[6]!.setActive(true)
      assert.equal(mobileTracker.webglDisposals, 1, '7th mobile terminal must evict oldest inactive WebGL lease')
      assert.equal(mobileMgrs[0]!.hasWebgl, false, 'oldest inactive mob-1 evicted first')
      for (let i = 1; i < 7; i += 1) {
        assert.equal(mobileMgrs[i]!.hasWebgl, true)
      }
    } finally {
      for (const m of mobileMgrs) m.dispose()
      for (const e of mobileEls) e.remove()
      resetWebglLeaseRegistryForTest()
    }
  })

  test('TerminalViewport synchronously locks height and freezes fit across repeated Shortcuts, VirtualKeyboard, and SendBox toggles on desktop and mobile with zero tmux resizes', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'ticket-panel-lock', heartbeatIntervalMs: 0 })
    const ro = stubResizeObserver()
    const terminalItem = makeTerminalViewItem({
      id: 'term-height-lock',
      cwd: '/workspace/app',
      title: 'HeightLock',
      agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: 1000 },
    })

    const harness = createHarness({ locale: 'zh-CN' })
    harness.uiStore.set(
      { owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'terminal-keybar-visibility' },
      'show',
      { tier: 'local' },
    )
    const renderViewport = (active: boolean) =>
      React.createElement(
        KeepAliveBoundary,
        { active },
        React.createElement(TerminalViewport, {
          terminal: terminalItem,
          active,
          compact: false,
          wsOptionsOverride,
          xtermCtors: ctors,
        }),
      )

    setMobileHeightSettleMsForTest(25)
    try {
      await withMountedTerminal(renderViewport(true), harness, async (mounted) => {
        await actFlush(15)
        const ws = sockets[0]!
        assert.ok(ws !== undefined)
        await openWs(ws)

        const canvasHost = mustQuery<HTMLElement>(mounted.container, '.term-canvas-host')
        const xtermContainer = mustQuery<HTMLElement>(mounted.container, '[data-testid="terminal-xterm-container"]')
        const readHostHeight = (): number => {
          if (mounted.container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') !== null) return 384
          if (mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') !== null) return 584
          return 640
        }
        bindMobileHeightGeometry(canvasHost, xtermContainer, readHostHeight)

        const triggerResize = async (ms = 35) => {
          await act(async () => {
            ro.triggerEl(canvasHost, xtermContainer)
            await new Promise((r) => setTimeout(r, ms))
          })
        }
        await triggerResize(30)

        const countWsResizes = () => readWsFrames(ws).filter((f) => f['type'] === 'resize').length
        const baselineFits = tracker.fits
        const baselineResizes = countWsResizes()

        const shortcutsBtn = mustQuery<HTMLButtonElement>(
          mounted.container,
          '[data-testid="terminal-keybar-shortcuts-toggle"]',
        )
        const sendBoxBtn = mustQuery<HTMLButtonElement>(
          mounted.container,
          '[data-testid="terminal-keybar-sendbox-toggle"]',
        )
        const cycles: Array<{ btn: HTMLButtonElement; switchToVkTab?: boolean }> = [
          { btn: shortcutsBtn },
          { btn: shortcutsBtn, switchToVkTab: true },
          { btn: sendBoxBtn },
          { btn: shortcutsBtn },
          { btn: sendBoxBtn },
        ]

        for (const cycle of cycles) {
          await actClick(cycle.btn)
          if (cycle.switchToVkTab) {
            await actClick(
              mustButtonByText(mounted.container, '裸键', { includes: true, selector: '[role="radio"], button' }),
            )
          }
          await triggerResize(35)
          assert.equal(xtermContainer.style.height, '640px')
          assert.equal(tracker.fits, baselineFits)
          assert.equal(countWsResizes(), baselineResizes)

          await actClick(cycle.btn)
          await triggerResize(35)
          assert.equal(tracker.fits, baselineFits)
          assert.equal(countWsResizes(), baselineResizes)
        }

        // Hide -> wake inside <KeepAliveBoundary> with open deck preserves 640px lock & zero resizes
        await actClick(shortcutsBtn)
        await mounted.rerender(renderViewport(false))
        await mounted.rerender(renderViewport(true))
        await triggerResize(35)
        assert.equal(xtermContainer.style.height, '640px')
        assert.equal(tracker.fits, baselineFits)
        assert.equal(countWsResizes(), baselineResizes)
      })
    } finally {
      setMobileHeightSettleMsForTest(undefined)
      ro.restore()
      resetWebglLeaseRegistryForTest()
    }
  })

  test('XtermManager fitIfVisible resizes directly via proposeDimensions without FitAddon.fit destructive clear and skips no-op dimension proposals', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    let proposed = { cols: 100, rows: 30 }
    class ProposingFitAddon {
      activate(): void {}
      proposeDimensions() { return proposed }
      fit(): void { tracker.fits += 1 }
      dispose(): void {}
    }

    const el = document.createElement('div')
    document.body.appendChild(el)
    let rect = { width: 800, height: 600 }
    el.getBoundingClientRect = () => makeRect(rect.width, rect.height)

    const mgr = new XtermManager({
      leaseId: 'term-direct-resize',
      fontSize: 13,
      active: true,
      ctors: { ...ctors, FitAddonCtor: ProposingFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'] },
    })

    try {
      mgr.mount(el)
      const term = tracker.terminals[0]!
      assert.equal(tracker.fits, 0)
      assert.deepEqual(term.resizeCalls, [{ cols: 100, rows: 30 }])

      rect = { width: 800, height: 596 }
      mgr.fitIfVisible(false, true)
      assert.equal(term.resizeCalls.length, 1)
      assert.equal(tracker.fits, 0)

      rect = { width: 800, height: 540 }
      proposed = { cols: 100, rows: 27 }
      const refreshBefore = term.refreshCount
      mgr.fitIfVisible(false, true)
      assert.equal(term.resizeCalls.length, 2)
      assert.deepEqual(term.resizeCalls[1], { cols: 100, rows: 27 })
      assert.ok(term.refreshCount > refreshBefore)
      assert.equal(tracker.fits, 0)
    } finally {
      mgr.dispose()
      el.remove()
      resetWebglLeaseRegistryForTest()
    }
  })

  test('TerminalViewport preserves desktop SendBox draft across toggle button, Escape close, and consumes insertToSendBox without replay', async () => {
    const { ctors } = createFakeXtermCtors()
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-draft', reconnectDelaysMs: [50, 100] })
    const controllerRef = React.createRef<TerminalViewportController>()
    const terminal = makeTerminalViewItem({
      id: 'term_draft_persist',
      cwd: '/workspace/app',
      title: 'shell @ app',
      agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 1000 },
    })

    try {
      await withMountedTerminal(
        React.createElement(TerminalViewport, {
        terminal, active: true, controllerRef, wsOptionsOverride, xtermCtors: ctors,
      }),
        createHarness({ locale: 'zh-CN' }),
        async (mounted) => {
          await actFlush(10)
          await openWs(sockets[0]!)
          const toggle = () => act(async () => { controllerRef.current?.toggleSendBox() })
          const getTa = () =>
            mustQuery<HTMLTextAreaElement>(mounted.container, '[data-testid="terminal-sendbox-input"]')

          await toggle()
          await actType(getTa(), 'git commit -m "keep my long draft"')
          assert.equal(getTa().value, 'git commit -m "keep my long draft"')

          // Close via toggle & reopen -> draft preserved
          await toggle()
          assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
          await toggle()
          assert.equal(getTa().value, 'git commit -m "keep my long draft"')

          // Close via Escape & reopen -> draft preserved
          await actKey(getTa(), 'Escape')
          assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
          await toggle()
          assert.equal(getTa().value, 'git commit -m "keep my long draft"')

          // insertToSendBox appends once and is consumed without replay
          await act(async () => { controllerRef.current?.insertToSendBox(' --amend') })
          assert.equal(getTa().value, 'git commit -m "keep my long draft" --amend')
          await toggle()
          assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
          await toggle()
          assert.equal(getTa().value, 'git commit -m "keep my long draft" --amend')

          // Sending clears draft
          await actKey(getTa(), 'Enter')
          await actFlush(60)
          assert.equal(getTa().value, '')
          await toggle()
          await toggle()
          assert.equal(getTa().value, '')
        },
      )
    } finally {
      resetWebglLeaseRegistryForTest()
    }
  })
})

describe('SP-6a terminal client parse-helpers and bundle hygiene', () => {
  test('parse-helpers normalizes primitive fields defensively without throwing on malformed payloads', async () => {
    const p = await import('../src/terminal/client/parse-helpers.ts')
    assert.equal(p.asRecord(null), undefined)
    assert.equal(p.asRecord([]), undefined)
    assert.deepEqual(p.asRecord({ a: 1 }), { a: 1 })
    assert.equal(p.readTrimmed({ x: '  ok  ' }, 'x'), 'ok')
    assert.equal(p.readTrimmed({ x: '   ' }, 'x'), undefined)
    assert.equal(p.readFiniteNum({ n: Number.NaN }, 'n', 7), 7)
    assert.equal(p.readSafeInt({ n: 3.5 }, 'n'), undefined)
    assert.equal(p.readEnum({ s: 'working' }, 's', new Set(['working', 'idle'] as const), 'idle'), 'working')
    assert.equal(p.readEnum({ s: 'bogus' }, 's', new Set(['working', 'idle'] as const), 'idle'), 'idle')
    assert.deepEqual(p.readUniqueStringList({ xs: [' a ', '', 42, 'b', 'a'] }, 'xs'), ['a', 'b'])
  })

  test('CreateTerminalDrawer aggregates cross-node project chips, remembers last-used preset/model, and honors template pre-fill', async () => {
    const { buildProjectWorkspaceSuggestions, resolveTerminalContextMeta } = await import(
      '../src/terminal/client/types.ts'
    )

    // 1. Pure suggestion builder: deduplicates trailing slashes, disambiguates duplicate basenames, labels remote nodes
    const chips = buildProjectWorkspaceSuggestions({
      activeNodeId: 'local',
      serverItems: [
        {
          nodeId: 'local',
          cwd: '/work/app-a/web/',
          folder: 'web',
          sources: ['profile'],
          lastUsedAt: 300,
          activeTerminalCount: 0,
        },
        {
          nodeId: 'local',
          cwd: '/work/app-b/web',
          folder: 'web',
          sources: ['terminal'],
          lastUsedAt: 200,
          activeTerminalCount: 1,
        },
        {
          nodeId: 'gpu-1',
          cwd: '/srv/trainer',
          folder: 'trainer',
          sources: ['profile'],
          lastUsedAt: 400,
          activeTerminalCount: 0,
        },
      ],
      recentCwds: { local: ['/work/app-a/web'] },
      nodeNames: new Map([
        ['local', '本机'],
        ['gpu-1', 'GPU Box'],
      ]),
    })
    assert.deepEqual(
      chips.map((c) => ({ nodeId: c.nodeId, cwd: c.cwd, label: c.label })),
      [
        { nodeId: 'local', cwd: '/work/app-a/web', label: 'app-a/web' },
        { nodeId: 'local', cwd: '/work/app-b/web', label: 'app-b/web' },
        { nodeId: 'gpu-1', cwd: '/srv/trainer', label: 'trainer @ GPU Box' },
      ],
    )

    // 2. Workbench context meta helper replaces redundant presetId with runtime signal/command/exit state
    const baseItem = makeTerminalViewItem({
      id: 't1',
      cwd: '/work/helm',
      title: 'Shell (helm)',
      createdAt: 1,
      agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 1 },
      attachedClients: 0,
    })
    assert.equal(resolveTerminalContextMeta(baseItem, 'zh-CN'), undefined)
    assert.equal(resolveTerminalContextMeta({ ...baseItem, foregroundCommand: 'vitest' }, 'zh-CN'), 'vitest')
    assert.equal(resolveTerminalContextMeta({ ...baseItem, processState: 'exited', exitCode: 1 }, 'zh-CN'), 'exit 1')

    // 3. CreateTerminalDrawer fetches recent_workspaces, switches node+cwd on cross-node chip click, and remembers preset+model
    const createdPayloads: Array<Record<string, unknown>> = []
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) => {
        if (actionId === 'probe_node') {
          const nodeId = ((input ?? {}) as { nodeId?: string }).nodeId ?? 'local'
          return {
            nodeId,
            online: true,
            capabilities: {
        platform: 'linux',
        supported: true,
        backend: 'tmux',
        status: 'ready',
        available: true,
        version: 'tmux 3.5a',
      },
            presets: [
              { id: 'shell', name: 'Shell', available: true, builtin: true },
              { id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true },
            ],
          }
        }
        if (actionId === 'recent_workspaces') {
          return {
            items: [
              {
                nodeId: 'local', cwd: '/work/proj-a', folder: 'proj-a',
                sources: ['profile'], lastUsedAt: 200, activeTerminalCount: 0,
              },
              {
                nodeId: 'gpu-1', cwd: '/srv/proj-gpu', folder: 'proj-gpu',
                sources: ['terminal'], lastUsedAt: 100, activeTerminalCount: 1,
              },
            ],
          }
        }
        if (actionId === 'preset_models') {
          return {
            presetId: 'agy',
            supported: true,
            probed: false,
            items: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', source: 'static' }],
          }
        }
        if (actionId === 'create') {
          createdPayloads.push((input ?? {}) as Record<string, unknown>)
          return { item: { id: `term_created_${createdPayloads.length}` } }
        }
        return { ok: true }
      },
    })
    const presets = [
      { id: 'shell', name: 'Shell', icon: 'terminal', builtin: true },
      {
        id: 'agy',
        name: 'Agy',
        icon: 'sparkles',
        modelFlag: '--model',
        models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
        builtin: true,
      },
    ]
    const nodes = [
      { id: 'local', kind: 'local' as const, online: true, hostname: '本机' },
      { id: 'gpu-1', kind: 'byom' as const, online: true, hostname: 'GPU Box' },
    ]

    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true,
        inline: true,
        nodes,
        presets,
        initialPresetId: 'agy',
        initialModel: 'gemini-4-neon-high',
        initialNodeId: 'local',
        initialCwd: '/work/proj-a',
        onClose: () => {},
        onCreated: () => {},
      }),
      harness,
      async (mounted) => {
        await actFlush(20)
        const gpuChip = mustButtonByText(mounted.container, 'proj-gpu @ gpu-1', {
          includes: true,
          selector: '[data-testid="terminal-recent-cwds"] button',
        })
        await actClick(gpuChip, 20)
        await actClick(mustButtonByText(mounted.container, '创建', { includes: true }), 20)
        assert.equal(createdPayloads.length, 1)
        assert.equal(createdPayloads[0]?.['nodeId'], 'gpu-1')
        assert.equal(createdPayloads[0]?.['cwd'], '/srv/proj-gpu')
        assert.equal(createdPayloads[0]?.['presetId'], 'agy')
        assert.equal(createdPayloads[0]?.['model'], 'gemini-4-neon-high')
      },
    )

    // Re-open without explicit initialPresetId -> remembers last-used preset & model
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true,
        inline: true,
        nodes,
        presets,
        initialNodeId: 'local',
        initialCwd: '/work/proj-b',
        onClose: () => {},
        onCreated: () => {},
      }),
      harness,
      async (mountedRemembered) => {
        await actFlush(20)
        await actClick(mustButtonByText(mountedRemembered.container, '创建', { includes: true }), 20)
        assert.equal(createdPayloads.length, 2)
        assert.equal(createdPayloads[1]?.['presetId'], 'agy')
        assert.equal(createdPayloads[1]?.['model'], 'gemini-4-neon-high')
      },
    )
  })

  test('TerminalWorkspaceScreen sidebar/overview new-from-terminal opens pre-filled drawer and MoreMenu duplicates terminal', async () => {
    const actionCalls: Array<{ id: string; input: unknown }> = []
    const harness = createHarness({
      locale: 'zh-CN',
      nodes: [{ id: 'local', kind: 'local', online: true, hostname: '本机' }],
      docs: makeScreenDocs(
        [{ id: 'term-src', cwd: '/work/alpha', title: 'Agy (alpha)', presetId: 'agy', model: 'gemini-4-neon-high' }],
        {
          attentionCount: 0,
          attentionTone: 'neutral',
          hasWorking: false,
          terminals: [
            {
              id: 'term-src', title: 'Agy (alpha)', processState: 'running',
              signalKind: 'idle_hint', unreadAttention: false, attachedClients: 0,
            },
          ],
        },
      ),
      onAction: async (actionId, input) => {
        actionCalls.push({ id: actionId, input })
        if (actionId === 'probe_node') {
          return {
            nodeId: 'local',
            online: true,
            capabilities: {
        platform: 'linux',
        supported: true,
        backend: 'tmux',
        status: 'ready',
        available: true,
        version: 'tmux 3.5a',
      },
            presets: [{ id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true }],
          }
        }
        if (actionId === 'duplicate') {
          return { item: { id: 'term-dup-2', title: 'Agy #2 (alpha)' }, deduplicated: false }
        }
        if (actionId === 'create') return { item: { id: 'term-from-tpl' }, deduplicated: false }
        return { items: [] }
      },
    })

    const { ctors } = createFakeXtermCtors()
    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, {
        inlineDrawer: true, params: { id: 'term-src' }, xtermCtors: ctors,
      }),
      harness,
      async (mounted) => {
        await actFlush(20)
        const sidebarToggle = mustQuery<HTMLButtonElement>(mounted.container, 'button[aria-label="终端"]')
        await actClick(sidebarToggle, 20)
        const rowActionsTrigger = mustQuery<HTMLButtonElement>(
          document.body,
          '[data-testid="terminal-sidebar-actions-term-src"]',
        )
        await actKey(rowActionsTrigger, 'Enter')
        await actFlush(20)
        mustQuery<HTMLElement>(document.body, '[data-testid="terminal-sidebar-new-from-term-src"]')
        await actClick(mustQuery<HTMLElement>(document.body, '[data-testid="terminal-sidebar-split-term-src"]'), 20)
        assert.deepEqual(harness.openSplitCalls, ['screen:builtin:terminal/workspace?id=term-src'])

        await actClick(sidebarToggle, 20)
        const sidebarRowBtn = mustQuery<HTMLButtonElement>(
          document.body,
          '.helmx-working-set-row-open',
        )
        await act(async () => {
          sidebarRowBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))
          await new Promise((r) => setTimeout(r, 20))
        })
        assert.equal(harness.openSplitCalls.length, 2)

        await actClick(sidebarToggle, 20)
        await actKey(
          mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-sidebar-actions-term-src"]'),
          'Enter',
        )
        await actFlush(20)
        await actClick(mustQuery<HTMLElement>(document.body, '[data-testid="terminal-sidebar-new-from-term-src"]'), 20)
        await actClick(mustButtonByText(mounted.container, '创建', { includes: true }), 20)

        const createCall = actionCalls.find((c) => c.id === 'create')
        assert.ok(createCall !== undefined)
        const createInput = createCall.input as Record<string, unknown>
        assert.equal(createInput['nodeId'], 'local')
        assert.equal(createInput['cwd'], '/work/alpha')
        assert.equal(createInput['presetId'], 'agy')
        assert.equal(createInput['model'], 'gemini-4-neon-high')

        // 2. MoreMenu Duplicate invokes `duplicate` action with source terminal id
        await actKey(
          mustQuery<HTMLButtonElement>(mounted.container, '[data-testid="terminal-more-menu-trigger"]'),
          'Enter',
        )
        await actFlush(20)
        await actClick(mustQuery<HTMLElement>(document.body, '[data-testid="terminal-menu-duplicate"]'), 20)
        const dupCall = actionCalls.find((c) => c.id === 'duplicate')
        assert.ok(dupCall !== undefined)
        assert.equal((dupCall.input as Record<string, unknown>)['id'], 'term-src')
      },
    )
  })

  test('TerminalWorkspaceScreen renders LoadingState before docs arrive and honest not-found EmptyState (never TerminalOverviewStage) for missing ?id= with Close Tab action', async () => {
    const closeTabCalls: Array<{ force?: boolean } | undefined> = []
    const hostOpts = {
      hosted: true,
      multiDocHosted: true,
      active: true,
      onCloseTab: (opts?: { force?: boolean }) => closeTabCalls.push(opts),
    }

    // 1. Pre-doc hydration shows LoadingState
    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, { params: { id: 'term-ghost' }, inlineDrawer: true }),
      createHarness({ locale: 'en', docs: {} }),
      async (loadingMounted) => {
        assert.ok(loadingMounted.container.querySelector('.term-overview-stage') === null)
        assert.ok(
          loadingMounted.container.textContent?.includes('Loading terminals') ||
            loadingMounted.container.textContent?.includes('正在加载终端'),
        )
      },
      hostOpts,
    )

    // 2. Loaded docs with absent term-ghost renders not-found EmptyState + Close Tab
    await withMountedTerminal(
      React.createElement(TerminalWorkspaceScreen, { params: { id: 'term-ghost' }, inlineDrawer: true }),
      createHarness({
        locale: 'en',
        docs: makeScreenDocs([{ id: 'term-live', cwd: '/work', title: 'Live Shell' }], {
          attentionCount: 0,
          attentionTone: 'neutral',
          hasWorking: false,
          terminals: [
            {
              id: 'term-live', title: 'Live Shell', processState: 'running',
              signalKind: 'idle_hint', unreadAttention: false, attachedClients: 0,
            },
          ],
        }),
      }),
      async (missingMounted) => {
        assert.ok(missingMounted.container.querySelector('.term-overview-stage') === null)
        assert.ok(
          missingMounted.container.textContent?.includes('Terminal not found or closed') ||
            missingMounted.container.textContent?.includes('终端不存在或已关闭'),
        )
        const closeBtn = [...missingMounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
          (b) => b.textContent?.includes('Close Tab') || b.textContent?.includes('关闭标签'),
        )
        assert.ok(closeBtn !== undefined)
        await actClick(closeBtn)
        assert.deepEqual(closeTabCalls, [{ force: true }])
      },
      hostOpts,
    )
  })

  test('TerminalViewport on mobile locks height with persisted SendBox, restores pan after lagged keyboard dismiss, and re-fits full rows when mounted while keyboard was open', async () => {
    ensureHappyDom({ react: React })
    const media = stubMatchMedia(
      (q) => q.includes('max-width: 860px') || q.includes('pointer: coarse'),
      { innerWidth: 390 },
    )
    const ro = stubResizeObserver()
    const origVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    const origInnerHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight')

    const makeMockVv = (height: number) => {
      const listeners = new Map<string, Set<() => void>>()
      return {
        width: 390,
        height,
        offsetTop: 0,
        addEventListener: (type: string, fn: () => void) => {
          const set = listeners.get(type) ?? new Set()
          set.add(fn)
          listeners.set(type, set)
        },
        removeEventListener: (type: string, fn: () => void) => { listeners.get(type)?.delete(fn) },
        emit(type: string) { for (const fn of [...(listeners.get(type) ?? [])]) fn() },
      }
    }

    const buildProposingCtors = () => {
      const { ctors, tracker } = createFakeXtermCtors()
      let boundEl: HTMLElement | null = null
      class HeightAwareTerminal extends (ctors.TerminalCtor as unknown as new (opts?: unknown) => Record<string, unknown>) {
        open(el: HTMLElement): void {
          boundEl = el
          ;(super.open as (e: HTMLElement) => void)(el)
        }
      }
      class HeightProposingFitAddon {
        activate(): void {}
        proposeDimensions() {
          const h = boundEl ? boundEl.getBoundingClientRect().height : 584
          return { cols: 48, rows: Math.max(8, Math.floor(h / 18)) }
        }
        fit(): void { tracker.fits += 1 }
        dispose(): void {}
      }
      return {
        tracker,
        ctors: {
          ...ctors,
          TerminalCtor: HeightAwareTerminal as unknown as XtermAddonConstructors['TerminalCtor'],
          FitAddonCtor: HeightProposingFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'],
        },
      }
    }

    const terminalItem = makeTerminalViewItem({
      id: 'term-mobile-kb-restore',
      cwd: '/workspace/helm',
      title: 'Agy #4 (helm)',
      presetId: 'agy',
      agentSignal: { kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: 1000 },
    })

    try {
      // --- Scenario A: Default mobile SendBox open on mount -> locks height, pans on keyboard, restores after lagged layout ---
      const mockVvA = makeMockVv(844)
      Object.defineProperty(window, 'visualViewport', { value: mockVvA, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })

      const sharedHarness = createHarness({ locale: 'zh-CN' })
      ro.clearObserved()
      const { sockets: socketsA, wsOptionsOverride: wsOptsA } = makeWsOptions({
        ticket: 'ticket-a', heartbeatIntervalMs: 0,
      })
      const { ctors: ctorsA, tracker: trackerA } = buildProposingCtors()
      let hostHeightA = 584

      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: terminalItem, active: true, wsOptionsOverride: wsOptsA, xtermCtors: ctorsA,
        }),
        sharedHarness,
        async (mountedA) => {
          const canvasHostA = mustQuery<HTMLElement>(mountedA.container, '.term-canvas-host')
          const xtermContainerA = mustQuery<HTMLElement>(mountedA.container, '[data-testid="terminal-xterm-container"]')
          mustQuery(mountedA.container, '[data-testid="terminal-sendbox-input"]')
          bindMobileHeightGeometry(canvasHostA, xtermContainerA, () => hostHeightA, 46)

          await act(async () => {
            socketsA[0]!.emitOpen()
            socketsA[0]!.emitJson({ type: 'ok' })
            ro.triggerEl(canvasHostA, xtermContainerA)
            await new Promise((r) => setTimeout(r, 200))
          })
          assert.equal(xtermContainerA.style.height, '584px')
          const termA = trackerA.terminals[0]!
          termA.buffer.active.cursorY = Math.max(0, termA.rows - 2)

          const resizesBeforeKb = socketsA[0]!.sent.filter((s) => s.includes('"type":"resize"')).length
          mockVvA.height = 480
          Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true })
          hostHeightA = 220
          await act(async () => {
            mockVvA.emit('resize')
            ro.triggerEl(canvasHostA, xtermContainerA)
            await new Promise((r) => setTimeout(r, 40))
          })
          assert.equal(xtermContainerA.style.height, '584px')
          assert.match(xtermContainerA.style.transform, /^translate3d\(0,\s*-\d+px,\s*0\)$/)
          assert.equal(socketsA[0]!.sent.filter((s) => s.includes('"type":"resize"')).length, resizesBeforeKb)

          // Dismiss OS keyboard with lagged 100dvh layout
          mockVvA.height = 844
          Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
          await act(async () => {
            mockVvA.emit('resize')
            await new Promise((r) => setTimeout(r, 30))
          })
          hostHeightA = 584
          await actFlush(230)
          assert.equal(xtermContainerA.style.transform, '')
        },
      )

      // Scenario B: Cold-mounted while keyboard open (220px) -> retract grows height & rows back to 584px
      ro.clearObserved()
      const mockVvB = makeMockVv(480)
      Object.defineProperty(window, 'visualViewport', { value: mockVvB, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true })

      const { sockets: socketsB, wsOptionsOverride: wsOptsB } = makeWsOptions({
        ticket: 'ticket-b', heartbeatIntervalMs: 0,
      })
      const { ctors: ctorsB, tracker: trackerB } = buildProposingCtors()
      let hostHeightB = 220

      await withMountedTerminal(
        React.createElement(TerminalViewport, {
          terminal: { ...terminalItem, id: 'term-mobile-kb-cold' },
          active: true,
          wsOptionsOverride: wsOptsB,
          xtermCtors: ctorsB,
        }),
        sharedHarness,
        async (mountedB) => {
          const canvasHostB = mustQuery<HTMLElement>(mountedB.container, '.term-canvas-host')
          const xtermContainerB = mustQuery<HTMLElement>(mountedB.container, '[data-testid="terminal-xterm-container"]')
          bindMobileHeightGeometry(canvasHostB, xtermContainerB, () => hostHeightB, 46)

          await act(async () => {
            socketsB[0]!.emitOpen()
            socketsB[0]!.emitJson({ type: 'ok' })
            ro.triggerEl(canvasHostB, xtermContainerB)
            await new Promise((r) => setTimeout(r, 220))
          })

          mockVvB.height = 844
          Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
          hostHeightB = 584
          await act(async () => {
            mockVvB.emit('resize')
            ro.triggerEl(canvasHostB, xtermContainerB)
            await new Promise((r) => setTimeout(r, 260))
          })

          assert.equal(xtermContainerB.style.height, '584px')
          assert.equal(trackerB.terminals[0]!.rows, Math.floor(584 / 18))
          assert.equal(xtermContainerB.style.transform, '')
        },
      )
    } finally {
      media.restore()
      ro.restore()
      if (origVvDesc) Object.defineProperty(window, 'visualViewport', origVvDesc)
      else Reflect.deleteProperty(window, 'visualViewport')
      if (origInnerHeightDesc) Object.defineProperty(window, 'innerHeight', origInnerHeightDesc)
      resetWebglLeaseRegistryForTest()
    }
  })

  test('TerminalSidebar groups by project with disambiguated directory labels and pre-fills cwd/nodeId from project "+" action', async () => {
    const { ctors } = createFakeXtermCtors()
    const sessions = [
      makeTerminalSession({
        id: 't-proj-a',
        nodeId: 'local',
        cwd: '/root/code/helm',
        title: 'Helm Dev',
        createdAt: 1_700_000_001_000,
      }),
      makeTerminalSession({
        id: 't-proj-b',
        nodeId: 'gpu-01',
        cwd: '/srv/work/helm',
        title: 'Remote Helm',
        createdAt: 1_700_000_002_000,
      }),
      makeTerminalSession({
        id: 't-proj-c',
        nodeId: 'local',
        cwd: '/root/code/docs',
        title: 'Docs Build',
        createdAt: 1_700_000_003_000,
      }),
    ]
    const harness = createHarness({
      locale: 'zh-CN',
      nodes: [
        { id: 'local', kind: 'local', hostname: 'local', online: true },
        { id: 'gpu-01', kind: 'byom', hostname: 'gpu-01', online: true },
      ],
      docs: makeScreenDocs(sessions),
      onAction: async (actionId) =>
        actionId === 'list' ? { items: sessions.map((s) => makeTerminalViewItem(s)) } : { ok: true },
    })

    ensureHappyDom({ react: React })
    const sidebarSlot = document.createElement('div')
    document.body.appendChild(sidebarSlot)
    try {
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          params: {},
          inlineDrawer: true,
          wsOptionsOverride: makeWsOptions({ ticket: 'tkt-proj' }).wsOptionsOverride,
          xtermCtors: ctors,
        }),
        harness,
        async ({ container }) => {
          await actFlush(10)
          await actKey(
            mustQuery<HTMLButtonElement>(sidebarSlot, '[data-testid="terminal-sidebar-group-by-btn"]'),
            'Enter',
          )
          await actFlush(20)
          await actClick(mustQuery<HTMLElement>(document.body, '[data-testid="terminal-sidebar-group-by-project"]'))

          const sectionTitles = [...sidebarSlot.querySelectorAll('.helmx-working-set-section-title')].map((el) =>
            (el.textContent ?? '').trim(),
          )
          assert.deepEqual(sectionTitles, ['docs', 'work/helm', 'code/helm'])
          assert.equal(sidebarSlot.querySelectorAll('.helmx-working-set-section-head .helmx-working-set-section-toggle svg').length, 3)

          const remoteSection = mustQuery<HTMLElement>(
            sidebarSlot,
            '.helmx-working-set-section[data-group-key="project:/srv/work/helm"]',
          )
          const createInProjectBtn = mustQuery<HTMLButtonElement>(remoteSection, '.term-sidebar-section-new-btn')
          await actClick(createInProjectBtn)
          await actFlush(10)
          const cwdInput = mustQuery<HTMLInputElement>(container, 'input[placeholder="/path/to/workspace"]')
          assert.equal(cwdInput.value, '/srv/work/helm')
        },
        { hosted: true, multiDocHosted: true, sidebarSlot },
      )
    } finally {
      sidebarSlot.remove()
    }
  })

  test('Terminal sidebar and overview never reorder on click, align status buckets 1:1 with StatusLight, and never emit stray trailing dot separators', async () => {
    // 1. Exhaustive 1:1 contract between resolveTerminalStatusBucket and resolveTerminalStatusPresentation
    const makeItem = (overrides: Partial<ReturnType<typeof makeTerminalViewItem>>) =>
      makeTerminalViewItem({
        id: 't-check',
        processState: 'running',
        agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 0 },
        unreadAttention: false,
        exitCode: null,
        ...overrides,
      })

    const bucketCases: Array<[Partial<ReturnType<typeof makeTerminalViewItem>>, string, string | null]> = [
      [{ processState: 'error', errorMessage: 'boom' }, 'attention', 'failed'],
      [{ processState: 'offline' }, 'attention', 'idle'],
      [
        { processState: 'running', agentSignal: { kind: 'needs_attention', source: 'hook', confidence: 'high', updatedAt: 1 } },
        'attention',
        'blocked',
      ],
      [{ processState: 'exited', exitCode: 137, unreadAttention: true }, 'attention', 'failed'],
      [{ processState: 'starting' }, 'running', 'working'],
      [
        { processState: 'running', agentSignal: { kind: 'working', source: 'tmux_meta', confidence: 'high', updatedAt: 1 } },
        'running',
        'working',
      ],
      [{ processState: 'running', unreadAttention: true }, 'unread', 'done'],
      [{ processState: 'exited', exitCode: 0, unreadAttention: true }, 'unread', 'done'],
      [{ processState: 'running', agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 0 } }, 'idle', null],
      [{ processState: 'running', agentSignal: { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', updatedAt: 0 } }, 'idle', null],
      [{ processState: 'exited', exitCode: 0, unreadAttention: false }, 'exited', null],
    ]

    for (const [override, expectedBucket, expectedTone] of bucketCases) {
      const item = makeItem(override)
      assert.equal(resolveTerminalStatusBucket(item), expectedBucket)
      assert.equal(resolveTerminalStatusPresentation(item, 'zh-CN').tone, expectedTone)
    }

    const counts = computeTerminalStatusCounts(bucketCases.map(([override], i) => makeItem({ id: `t-${i}`, ...override })))
    assert.equal(counts.attention + counts.running + counts.unread + counts.idle + counts.exited, counts.all)
    assert.equal(counts.running, 2)
    assert.equal(counts.unread, 2)
    assert.equal(counts.idle, 2)
    assert.equal(counts.exited, 1)

    // 2. Rendered DOM: clicking a lower-ranked terminal in sidebar or overview must NEVER reorder it;
    // idle shell sits in `status:idle` (not `status:running`); narrow sidebar meta has zero stray `·`.
    const { ctors } = createFakeXtermCtors()
    const sessions = [
      makeTerminalSession({ id: 't-work-1', nodeId: 'code2', cwd: '/work/helm', title: 'Agy (helm)', presetId: 'agy', createdAt: 1000 }),
      makeTerminalSession({ id: 't-work-2', nodeId: 'code2', cwd: '/work/helm', title: 'Agy #2 (helm)', presetId: 'agy', createdAt: 2000 }),
      makeTerminalSession({ id: 't-work-3', nodeId: 'code2', cwd: '/work/helm', title: 'Agy #3 (helm)', presetId: 'agy', createdAt: 3000 }),
      makeTerminalSession({ id: 't-idle-1', nodeId: 'local', cwd: '/root/code/helm', title: 'Shell (helm)', presetId: 'shell', createdAt: 4000 }),
      makeTerminalSession({ id: 't-done-1', nodeId: 'local', cwd: '/root/code/helm', title: 'Codex (helm)', presetId: 'codex', createdAt: 5000 }),
    ]
    const summary = {
      attentionCount: 0,
      attentionTone: 'neutral' as const,
      hasWorking: true,
      items: [
        { id: 't-work-1', processState: 'running' as const, signalKind: 'working' as const, unreadAttention: false, attachedClients: 0 },
        { id: 't-work-2', processState: 'running' as const, signalKind: 'working' as const, unreadAttention: false, attachedClients: 0 },
        { id: 't-work-3', processState: 'running' as const, signalKind: 'working' as const, unreadAttention: false, attachedClients: 0 },
        { id: 't-idle-1', processState: 'running' as const, signalKind: 'idle_hint' as const, unreadAttention: false, attachedClients: 0 },
        { id: 't-done-1', processState: 'running' as const, signalKind: 'idle_hint' as const, unreadAttention: true, attachedClients: 0 },
      ],
    }
    const runtimeItems = [
      makeTerminalViewItem({ ...sessions[0]!, processState: 'running', lastActivityAt: 10_000, foregroundCommand: 'agy', agentSignal: { kind: 'working', source: 'output_heuristic', confidence: 'medium', updatedAt: 10_000 } }),
      makeTerminalViewItem({ ...sessions[1]!, processState: 'running', lastActivityAt: 20_000, foregroundCommand: 'agy', agentSignal: { kind: 'working', source: 'output_heuristic', confidence: 'medium', updatedAt: 20_000 } }),
      makeTerminalViewItem({ ...sessions[2]!, processState: 'running', lastActivityAt: 30_000, foregroundCommand: 'agy', agentSignal: { kind: 'working', source: 'output_heuristic', confidence: 'medium', updatedAt: 30_000 } }),
      makeTerminalViewItem({ ...sessions[3]!, processState: 'running', lastActivityAt: 40_000, foregroundCommand: 'zsh', agentSignal: { kind: 'idle_hint', source: 'none', confidence: 'low', updatedAt: 0 } }),
      makeTerminalViewItem({ ...sessions[4]!, processState: 'running', lastActivityAt: 50_000, unreadAttention: true, agentSignal: { kind: 'idle_hint', source: 'hook', confidence: 'high', updatedAt: 50_000 } }),
    ]

    const harness = createHarness({
      locale: 'zh-CN',
      nodes: [
        { id: 'local', kind: 'local', hostname: 'local', online: true },
        { id: 'code2', kind: 'byom', hostname: 'code2', online: true },
      ],
      docs: makeScreenDocs(sessions, summary),
      onAction: async (actionId) => (actionId === 'list' ? { items: runtimeItems } : { ok: true }),
    })

    ensureHappyDom({ react: React })
    const sidebarSlot = document.createElement('div')
    const toolbarSlot = document.createElement('div')
    document.body.appendChild(sidebarSlot)
    document.body.appendChild(toolbarSlot)

    try {
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          params: {},
          inlineDrawer: true,
          wsOptionsOverride: makeWsOptions({ ticket: 'tkt-no-reorder' }).wsOptionsOverride,
          xtermCtors: ctors,
        }),
        harness,
        async ({ container }) => {
          await actFlush(10)

          // Verify honest 1:1 status sections in both sidebar and overview
          const sidebarSections = [...sidebarSlot.querySelectorAll('.helmx-working-set-section')]
          assert.deepEqual(
            sidebarSections.map((el) => el.getAttribute('data-group-key')),
            ['status:running', 'status:unread', 'status:idle'],
          )
          const overviewSections = [...container.querySelectorAll('.term-overview-section')]
          assert.deepEqual(
            overviewSections.map((el) => el.getAttribute('data-group-key')),
            ['status:running', 'status:unread', 'status:idle'],
          )

          // Running section contains ONLY the 3 blue-dot working terminals (sorted strictly by createdAt desc)
          const getSidebarRunningIds = () =>
            [...sidebarSlot.querySelectorAll('.helmx-working-set-section[data-group-key="status:running"] [data-terminal-row-id]')]
              .map((el) => el.getAttribute('data-terminal-row-id'))
          const getOverviewRunningIds = () =>
            [...container.querySelectorAll('.term-overview-section[data-group-key="status:running"] [data-testid="terminal-overview-card"]')]
              .map((el) => el.getAttribute('data-terminal-id'))

          assert.deepEqual(getSidebarRunningIds(), ['t-work-3', 't-work-2', 't-work-1'])
          assert.deepEqual(getOverviewRunningIds(), ['t-work-3', 't-work-2', 't-work-1'])

          // Idle Shell sits calmly in `status:idle` with quiet weight and ZERO status light
          const idleCard = mustQuery<HTMLElement>(
            container,
            '.term-overview-section[data-group-key="status:idle"] [data-terminal-id="t-idle-1"]',
          )
          assert.ok(idleCard.classList.contains('helmx-triage-card-quiet'))
          assert.ok(idleCard.querySelector('.helmx-status-light') === null)

          // Clicking the oldest working terminal (`t-work-1`) in sidebar MUST NOT jump it to the top
          const oldestSidebarBtn = mustQuery<HTMLButtonElement>(
            sidebarSlot,
            '[data-terminal-row-id="t-work-1"] .helmx-working-set-row-open',
          )
          await actClick(oldestSidebarBtn)
          await actFlush(10)
          assert.deepEqual(getSidebarRunningIds(), ['t-work-3', 't-work-2', 't-work-1'])
          assert.deepEqual(getOverviewRunningIds(), ['t-work-3', 't-work-2', 't-work-1'])
          assert.equal(
            harness.uiStore.get({ owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'recent-terminal-opened-at' }),
            undefined,
          )

          // Clicking `t-work-1` in overview MUST NOT jump it to the top either
          const oldestOverviewBtn = mustQuery<HTMLButtonElement>(
            container,
            '[data-terminal-id="t-work-1"] .helmx-triage-card-open',
          )
          await actClick(oldestOverviewBtn)
          await actFlush(10)
          assert.deepEqual(getOverviewRunningIds(), ['t-work-3', 't-work-2', 't-work-1'])
          assert.deepEqual(getSidebarRunningIds(), ['t-work-3', 't-work-2', 't-work-1'])

          // Narrow sidebar metadata: zero standalone separator spans, max 2 items, never trailing `·`
          assert.equal(sidebarSlot.querySelectorAll('.term-sidebar-row-meta-sep').length, 0)
          const remoteRowMeta = mustQuery<HTMLElement>(
            sidebarSlot,
            '[data-terminal-row-id="t-work-1"] .helmx-working-set-row-meta-text',
          )
          const metaItems = remoteRowMeta.querySelectorAll('.term-sidebar-meta-item')
          assert.ok(metaItems.length >= 1 && metaItems.length <= 2)
          assert.equal((remoteRowMeta.textContent ?? '').trim().endsWith('·'), false)

          // Filtering by `进行中` shows ONLY the 3 working terminals (never the idle Shell)
          await actClick(mustQuery<HTMLButtonElement>(toolbarSlot, '[data-testid="terminal-overview-filter-running"]'))
          assert.deepEqual(
            [...container.querySelectorAll('[data-testid="terminal-overview-card"]')].map((el) => el.getAttribute('data-terminal-id')),
            ['t-work-3', 't-work-2', 't-work-1'],
          )

          // Filtering by `最近完成` shows ONLY the green-dot unread terminal
          await actClick(mustQuery<HTMLButtonElement>(toolbarSlot, '[data-testid="terminal-overview-filter-unread"]'))
          assert.deepEqual(
            [...container.querySelectorAll('[data-testid="terminal-overview-card"]')].map((el) => el.getAttribute('data-terminal-id')),
            ['t-done-1'],
          )

          // Filtering by `空闲` shows ONLY the idle Shell
          await actClick(mustQuery<HTMLButtonElement>(toolbarSlot, '[data-testid="terminal-overview-filter-idle"]'))
          assert.deepEqual(
            [...container.querySelectorAll('[data-testid="terminal-overview-card"]')].map((el) => el.getAttribute('data-terminal-id')),
            ['t-idle-1'],
          )
        },
        { hosted: true, multiDocHosted: true, sidebarSlot, toolbarSlot },
      )
    } finally {
      sidebarSlot.remove()
      toolbarSlot.remove()
    }
  })

  test('TerminalViewport claims host Mod+I focus-composer shortcut on matching active panel and gates inactive/blocked/split states', async () => {
    const { sockets, wsOptionsOverride } = makeWsOptions({ ticket: 'tkt-mod-i' })
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const terminal = makeTerminalViewItem({ id: 'term-mod-i', title: 'shell @ mod-i' })

    const fireFocusComposer = (panel: 'primary' | 'split'): CustomEvent => {
      const ev = new CustomEvent('helmx:shortcut', {
        detail: { action: 'focus-composer', panel },
        cancelable: true,
      })
      act(() => {
        window.dispatchEvent(ev)
      })
      return ev
    }

    await withMountedTerminal(
      React.createElement(
        'div',
        { 'data-helmx-panel': 'primary' },
        React.createElement(TerminalViewport, {
          terminal,
          active: true,
          wsOptionsOverride,
          xtermCtors: ctors,
        }),
      ),
      harness,
      async ({ rerender }) => {
        await actFlush(10)
        assert.equal(sockets.length, 1)
        await act(async () => { sockets[0]!.emitOpen(); sockets[0]!.emitJson({ type: 'ok' }) })

        const liveTerm = tracker.terminals[tracker.terminals.length - 1]!
        const initialFocus = liveTerm.focusCount

        // Wrong panel does not focus or claim
        const splitEv = fireFocusComposer('split')
        assert.equal(splitEv.defaultPrevented, false)
        assert.equal(liveTerm.focusCount, initialFocus)

        // Matching primary panel focuses terminal and claims the shortcut
        const primaryEv = fireFocusComposer('primary')
        assert.equal(primaryEv.defaultPrevented, true)
        assert.equal(liveTerm.focusCount, initialFocus + 1)

        // autoFocusBlocked (e.g. open drawer/popover) gates Mod+I focus
        await rerender(
          React.createElement(
            'div',
            { 'data-helmx-panel': 'primary' },
            React.createElement(TerminalViewport, {
              terminal,
              active: true,
              autoFocusBlocked: true,
              wsOptionsOverride,
              xtermCtors: ctors,
            }),
          ),
        )
        const blockedEv = fireFocusComposer('primary')
        assert.equal(blockedEv.defaultPrevented, false)
        assert.equal(liveTerm.focusCount, initialFocus + 1)

        // Inactive viewport (e.g. hidden tab) gates Mod+I focus
        await rerender(
          React.createElement(
            'div',
            { 'data-helmx-panel': 'primary' },
            React.createElement(TerminalViewport, {
              terminal,
              active: false,
              wsOptionsOverride,
              xtermCtors: ctors,
            }),
          ),
        )
        const inactiveEv = fireFocusComposer('primary')
        assert.equal(inactiveEv.defaultPrevented, false)
        assert.equal(liveTerm.focusCount, initialFocus + 1)

        // Split/workbench panel resolves `[data-helmx-panel="split"]` cleanly
        await rerender(
          React.createElement(
            'div',
            { 'data-helmx-panel': 'split' },
            React.createElement(TerminalViewport, {
              terminal,
              active: true,
              compact: true,
              wsOptionsOverride,
              xtermCtors: ctors,
            }),
          ),
        )
        await actFlush(10)
        const splitTerm = tracker.terminals[tracker.terminals.length - 1]!
        const splitFocusBefore = splitTerm.focusCount
        const splitClaimEv = fireFocusComposer('split')
        assert.equal(splitClaimEv.defaultPrevented, true)
        assert.equal(splitTerm.focusCount, splitFocusBefore + 1)
      },
    )
  })

  test('TerminalWorkspaceScreen hosted sidebar hydrates list on active terminal tabs, deduplicates KeepAlive tabs, and preserves monotonic WS lastActivityAt', async () => {
    const now = Date.now()
    const twelveHoursAgo = now - 12 * 60 * 60 * 1000
    const recentActivity = now - 5_000
    const fresherWsActivity = now - 1_000

    const sessions = [
      makeTerminalSession({
        id: 't-active',
        nodeId: 'code2',
        cwd: '/work/action-dock',
        title: 'Agy (action-dock)',
        presetId: 'agy',
        createdAt: now - 30_000,
      }),
      makeTerminalSession({
        id: 't-other',
        nodeId: 'code2',
        cwd: '/work/helm',
        title: 'Agy #3 (helm)',
        presetId: 'agy',
        createdAt: twelveHoursAgo,
      }),
    ]

    let listCallCount = 0
    let listResponseLastActivity = recentActivity
    const harness = createHarness({
      locale: 'zh-CN',
      nodes: [
        { id: 'local', hostname: 'local', online: true },
        { id: 'code2', hostname: 'code2', online: true },
      ],
      docs: makeScreenDocs(sessions, {
        attentionCount: 0,
        attentionTone: 'neutral',
        hasWorking: false,
        terminals: sessions.map((s) => ({
          id: s.id,
          processState: 'running',
          signalKind: 'idle_hint',
          unreadAttention: false,
          attachedClients: s.id === 't-active' ? 1 : 0,
          statusTone: null,
        })),
      }),
      onAction: async (actionId) => {
        if (actionId === 'list') {
          listCallCount += 1
          return {
            items: [
              makeTerminalViewItem({
                ...sessions[0]!,
                processState: 'running',
                lastActivityAt: now - 10_000,
                nodeOnline: true,
              }),
              makeTerminalViewItem({
                ...sessions[1]!,
                processState: 'running',
                lastActivityAt: listResponseLastActivity,
                foregroundCommand: 'agy',
                nodeOnline: true,
              }),
            ],
          }
        }
        return { ok: true }
      },
    })

    const sidebarSlot = document.createElement('div')
    document.body.appendChild(sidebarSlot)
    try {
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          params: { id: 't-active' },
          inlineDrawer: true,
          wsOptionsOverride: {
            fetchTicket: async () => { throw new Error('offline-test') },
            reconnect: false,
          },
          xtermCtors: createFakeXtermCtors().ctors,
        }),
        harness,
        async () => {
          await actFlush(20)
          assert.equal(listCallCount, 1, 'hosted sidebar on active terminal tab must hydrate list once')

          const otherRow = mustQuery(sidebarSlot, '[data-terminal-row-id="t-other"]')
          assert.ok(
            (otherRow.textContent ?? '').includes('刚刚'),
            `expected non-active terminal created 12h ago to show hydrated recent activity ('刚刚'), got: ${otherRow.textContent}`,
          )
          assert.ok(
            !(otherRow.textContent ?? '').includes('12 小时前'),
            'must not fall back to 12h-old createdAt when hydrated lastActivityAt is recent',
          )

          // Even though `t-other` has a newer `lastActivityAt` than `t-active`, sidebar order stays
          // pinned to `createdAt` desc so rows never jump around during activity.
          const rowIdsBefore = [...sidebarSlot.querySelectorAll('[data-terminal-row-id]')].map((el) =>
            el.getAttribute('data-terminal-row-id'),
          )
          assert.deepEqual(rowIdsBefore, ['t-active', 't-other'])

          // A fresher WS runtime update shared across tabs must not be regressed by a slower stale list response,
          // and must NOT reorder rows in the sidebar.
          await act(async () => {
            updateTerminalRuntimeDetail({
              id: 't-other',
              processState: 'running',
              lastActivityAt: fresherWsActivity,
            })
          })
          const rowIdsAfterWs = [...sidebarSlot.querySelectorAll('[data-terminal-row-id]')].map((el) =>
            el.getAttribute('data-terminal-row-id'),
          )
          assert.deepEqual(rowIdsAfterWs, ['t-active', 't-other'])
          listResponseLastActivity = twelveHoursAgo + 60_000
          await act(async () => {
            await hydrateTerminalRuntimeList(
              (actionId, input) => harness.ctx.callAction(actionId, input),
              { force: true },
            )
          })
          assert.equal(listCallCount, 2)
          const otherRowAfter = mustQuery(sidebarSlot, '[data-terminal-row-id="t-other"]')
          assert.ok(
            (otherRowAfter.textContent ?? '').includes('刚刚'),
            'stale list response must not regress fresher WS lastActivityAt',
          )
        },
        { hosted: true, active: true, multiDocHosted: true, sidebarSlot },
      )

      // Hidden KeepAlive tab (active: false) must NOT trigger a list call on mount.
      const beforeHiddenCalls = listCallCount
      await withMountedTerminal(
        React.createElement(TerminalWorkspaceScreen, {
          params: { id: 't-other' },
          inlineDrawer: true,
          wsOptionsOverride: {
            fetchTicket: async () => { throw new Error('offline-test') },
            reconnect: false,
          },
          xtermCtors: createFakeXtermCtors().ctors,
        }),
        harness,
        async () => {
          await actFlush(20)
          assert.equal(listCallCount, beforeHiddenCalls, 'hidden KeepAlive terminal tab must not fire list requests')
        },
        { hosted: true, active: false, multiDocHosted: true, sidebarSlot: null },
      )
    } finally {
      sidebarSlot.remove()
    }
  })
})

// ---------------------------------------------------------------------------
// Native Windows (psmux) backend guidance & cross-OS path helpers (Wave 2C)
// ---------------------------------------------------------------------------

describe('builtin:terminal Windows psmux backend guidance, install prompt, and cross-OS path helpers', () => {
  const WIN_NODE = { id: 'win-dev', kind: 'byom' as const, online: true, hostname: 'lx', platform: 'win32' }
  const POSIX_NODE = { id: 'posix-dev', kind: 'byom' as const, online: true, hostname: 'dev', platform: 'linux' }
  const PRESETS = parsePresetsDoc({ items: [] })

  function psmuxReadyProbe(nodeId: string) {
    return {
      nodeId,
      online: true,
      capabilities: {
        platform: 'win32',
        supported: true,
        backend: 'psmux',
        status: 'ready',
        available: true,
        version: 'psmux 3.4.0 (bfa1503c 2026-12-14)',
        arch: 'arm64',
        buildCommit: 'bfa1503cda5f10b87d168af7f51c2f7564447c07',
        buildDate: '2026-12-14',
        defaultShell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        managedBinDir: 'C:\\Users\\dev\\.helmx-node\\terminal\\bin',
        supportsControlMode: true,
        supportsExtendedKeys: false,
        supportsAllowPassthrough: false,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: { psmux: true, pwsh: true },
        probedAt: Date.now(),
      },
      presets: [
        { id: 'shell', name: 'Shell', available: true, builtin: true },
        { id: 'claude', name: 'Claude Code', probeBinary: 'claude', available: false, builtin: true },
      ],
    }
  }

  function psmuxBlockedProbe(
    nodeId: string,
    status: 'missing' | 'incompatible',
    overrides: Record<string, unknown> = {},
  ) {
    const incompatible = status === 'incompatible'
    return {
      nodeId,
      online: true,
      capabilities: {
        platform: 'win32',
        supported: true,
        backend: 'psmux',
        status,
        available: false,
        ...(incompatible ? { version: 'psmux 3.4.0 (20aa1d7 2026-11-01)', buildCommit: '20aa1d7c4c2b9e8f7a6d5c4b3a2918273645ef01' } : {}),
        arch: 'x64',
        defaultShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        managedBinDir: 'C:\\ProgramData\\helmx-node\\terminal\\bin',
        ...(incompatible
          ? {
              errorCode: 'terminal_psmux_incompatible',
              errorMessage: "Detected 'psmux 3.4.0 (20aa1d7 2026-11-01)' at 'C:\\tools\\psmux.exe', but builtin:terminal requires psmux >= 3.4.1 or 3.4.0 built from an approved commit (bfa1503).",
              installHint: 'Replace it with an approved build at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe (the file name must stay psmux.exe), then re-run the probe.',
            }
          : {
              errorCode: 'terminal_psmux_unavailable',
              errorMessage: 'psmux was not found on PATH or in the managed directory. builtin:terminal needs psmux >= 3.4.1 or 3.4.0 built from an approved commit.',
              installHint: 'Place an approved psmux.exe at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe (the file name must stay psmux.exe; version and arch go in the parent directory), then re-run the probe.',
            }),
        supportsControlMode: false,
        supportsExtendedKeys: false,
        supportsAllowPassthrough: false,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: false,
        installedBinaries: {},
        probedAt: Date.now(),
        ...overrides,
      },
      presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
    }
  }

  function tmuxMissingProbe(nodeId: string) {
    return {
      nodeId,
      online: true,
      capabilities: {
        platform: 'linux',
        supported: true,
        backend: 'tmux',
        status: 'missing',
        available: false,
        errorCode: 'terminal_tmux_unavailable',
        errorMessage: 'tmux (>= 3.0) was not found on PATH. Install tmux (e.g. `apt install tmux` or `brew install tmux`) on the target node.',
        supportsControlMode: false,
        supportsExtendedKeys: false,
        supportsAllowPassthrough: false,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: false,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
    }
  }

  test('parseProbeNodeResult projects backend/status/arch/commit/shell/managedBinDir/installHint/error diagnostics for psmux and tmux', async () => {
    const ready = parseProbeNodeResult('win-dev', psmuxReadyProbe('win-dev'))
    assert.ok(ready.capabilities.backend === 'psmux')
    assert.ok(ready.capabilities.status === 'ready')
    assert.ok(ready.capabilities.available === true)
    assert.ok(ready.capabilities.arch === 'arm64')
    assert.ok(ready.capabilities.buildCommit === 'bfa1503cda5f10b87d168af7f51c2f7564447c07')
    assert.ok(ready.capabilities.buildDate === '2026-12-14')
    assert.ok(ready.capabilities.defaultShell === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
    assert.ok(ready.capabilities.managedBinDir === 'C:\\Users\\dev\\.helmx-node\\terminal\\bin')
    assert.ok(ready.capabilities.installHint === undefined)
    assert.ok(ready.capabilities.errorCode === undefined)

    const blocked = parseProbeNodeResult('win-dev', psmuxBlockedProbe('win-dev', 'incompatible'))
    assert.ok(blocked.capabilities.backend === 'psmux')
    assert.ok(blocked.capabilities.status === 'incompatible')
    assert.ok(blocked.capabilities.available === false)
    assert.ok(blocked.capabilities.errorCode === 'terminal_psmux_incompatible')
    assert.ok((blocked.capabilities.installHint ?? '').includes('psmux-bfa1503-x64\\psmux.exe'))
    assert.ok((blocked.capabilities.errorMessage ?? '').includes('20aa1d7'))
    assert.ok(blocked.capabilities.buildCommit === '20aa1d7c4c2b9e8f7a6d5c4b3a2918273645ef01')

    // Malformed payloads fail closed to a tmux `error` projection; unknown status strings never pass.
    const garbage = parseProbeNodeResult('n1', null)
    assert.deepEqual(garbage.capabilities, { platform: '', supported: false, backend: 'tmux', status: 'error', available: false })
    const bogusStatus = parseProbeNodeResult('n2', { capabilities: { backend: 'psmux', status: 'weird', available: true }, presets: [] })
    assert.ok(bogusStatus.capabilities.backend === 'psmux')

    // Fail closed: an unknown status is a probe error even when `available: true` is claimed, and
    // `available` is derived from the status so a self-contradicting payload can never unblock creation.
    const { isProbeBlocked, isProbeInstallable, resolveBackendBadgeLabel, resolveIsWindowsNode } = await import(
      '../src/terminal/client/backend-guide.ts'
    )
    assert.ok(bogusStatus.capabilities.status === 'error')
    assert.ok(bogusStatus.capabilities.available === false)
    assert.ok(isProbeBlocked(bogusStatus) === true)
    assert.ok(isProbeInstallable(bogusStatus) === false)
    for (const raw of [undefined, null, 7, '', 'READY', 'ok']) {
      const p = parseProbeNodeResult('n3', { capabilities: { backend: 'tmux', status: raw, available: true }, presets: [] })
      assert.ok(p.capabilities.status === 'error', `status ${JSON.stringify(raw)} must project to error`)
      assert.ok(p.capabilities.available === false)
      assert.ok(isProbeBlocked(p) === true)
    }
    // Known non-ready statuses stay blocked even if a stale `available: true` rides along.
    for (const status of ['missing', 'incompatible', 'error'] as const) {
      const p = parseProbeNodeResult('n4', { capabilities: { backend: 'psmux', status, available: true, supported: true }, presets: [] })
      assert.ok(p.capabilities.status === status)
      assert.ok(p.capabilities.available === false, `${status} must never project available: true`)
      assert.ok(isProbeBlocked(p) === true)
      assert.ok(isProbeInstallable(p) === (status !== 'error'))
    }
    // Only an explicit `ready` + `available: true` + `supported: true` unblocks.
    const readyP = parseProbeNodeResult('n5', { capabilities: { backend: 'tmux', status: 'ready', available: true, supported: true }, presets: [] })
    assert.ok(readyP.capabilities.available === true)
    assert.ok(isProbeBlocked(readyP) === false)
    // An unsupported platform is never available, even when the payload claims `ready` + `available`:
    // the projection normalises it to a blocked error and the badge says so (never "tmux ready <version>").
    for (const status of ['ready', 'missing', 'incompatible', 'error'] as const) {
      const unsupportedReady = parseProbeNodeResult('n6', {
        capabilities: { backend: 'tmux', status, available: true, supported: false, version: 'tmux 3.5a', platform: 'freebsd' },
        presets: [],
      })
      assert.ok(unsupportedReady.capabilities.supported === false)
      assert.ok(unsupportedReady.capabilities.status === 'error', `unsupported + ${status} must normalise to error`)
      assert.ok(unsupportedReady.capabilities.available === false, `unsupported + ${status} must never be available`)
      assert.ok(isProbeBlocked(unsupportedReady) === true)
      assert.ok(isProbeInstallable(unsupportedReady) === false)
      assert.ok(resolveBackendBadgeLabel(unsupportedReady, 'en') === 'Platform unsupported')
      assert.ok(resolveBackendBadgeLabel(unsupportedReady, 'zh-CN') === '平台不支持')
    }
    // Missing `supported` key is treated as unsupported (never defaults to supported).
    const noSupportedKey = parseProbeNodeResult('n7', { capabilities: { backend: 'psmux', status: 'ready', available: true, platform: 'win32' }, presets: [] })
    assert.ok(noSupportedKey.capabilities.supported === false)
    assert.ok(noSupportedKey.capabilities.status === 'error')
    assert.ok(noSupportedKey.capabilities.available === false)
    assert.ok(isProbeBlocked(noSupportedKey) === true)
    // The resolver itself is fail-closed even if handed a projection that was not normalised.
    assert.ok(
      resolveBackendBadgeLabel(
        { capabilities: { ...readyP.capabilities, supported: false, status: 'ready', available: true } },
        'en',
      ) === 'Platform unsupported',
    )

    // Same fail-closed rule for the backend identity: the contract enum is exactly `tmux | psmux`. An
    // unknown / missing backend is never relabelled as `tmux` (no fabricated "tmux ready" badge), even when
    // the payload claims `status: 'ready'` + `available: true` + `supported: true`.
    for (const raw of ['unknown', 'TMUX', 'Psmux', 'tmux.exe', '', null, 7, true]) {
      const p = parseProbeNodeResult('nb', {
        capabilities: { backend: raw, status: 'ready', available: true, supported: true, platform: 'linux', version: 'tmux 3.5a' },
        presets: [],
      })
      assert.ok(p.capabilities.supported === false, `backend ${JSON.stringify(raw)} must not be supported`)
      assert.ok(p.capabilities.status === 'error', `backend ${JSON.stringify(raw)} must project status error`)
      assert.ok(p.capabilities.available === false)
      assert.ok(isProbeBlocked(p) === true)
      assert.ok(isProbeInstallable(p) === false, 'an unidentified backend is never installable')
      assert.ok(resolveBackendBadgeLabel(p, 'en') === 'Platform unsupported')
      // POSIX cwd placeholder is the neutral fallback (creation is blocked regardless).
      assert.ok(resolveIsWindowsNode(undefined, p) === false)
    }
    // A missing backend key is treated exactly like an unknown one.
    const noBackend = parseProbeNodeResult('nb2', { capabilities: { status: 'ready', available: true, supported: true }, presets: [] })
    assert.ok(noBackend.capabilities.supported === false)
    assert.ok(noBackend.capabilities.status === 'error')
    assert.ok(isProbeBlocked(noBackend) === true)
    // An unknown backend also voids a non-ready status: the badge says the probe failed, not "not installed".
    const unknownBackendMissing = parseProbeNodeResult('nb3', {
      capabilities: { backend: 'weird', status: 'missing', available: false, supported: true, installHint: 'x' },
      presets: [],
    })
    assert.ok(unknownBackendMissing.capabilities.status === 'error')
    assert.ok(resolveBackendBadgeLabel(unknownBackendMissing, 'en') === 'Platform unsupported')
    // Exact values are still accepted, case-sensitively.
    assert.ok(parseProbeNodeResult('nb4', { capabilities: { backend: 'tmux', status: 'ready', available: true, supported: true }, presets: [] }).capabilities.available === true)
    assert.ok(parseProbeNodeResult('nb5', { capabilities: { backend: 'psmux', status: 'ready', available: true, supported: true }, presets: [] }).capabilities.backend === 'psmux')
  })

  test('normalizeClientWorkspaceCwd / extractClientFolderName / extractClientParentAndFolder keep POSIX backslashes literal and treat Windows drive & UNC roots as directories', async () => {
    const { normalizeClientWorkspaceCwd, extractClientFolderName, extractClientParentAndFolder } = await import(
      '../src/terminal/client/backend-guide.ts'
    )
    // POSIX: only `/` is a separator; a literal trailing backslash belongs to the directory name.
    assert.ok(normalizeClientWorkspaceCwd('  /work/app/') === '/work/app')
    assert.ok(normalizeClientWorkspaceCwd('/work/app///') === '/work/app')
    assert.ok(normalizeClientWorkspaceCwd('/') === '/')
    assert.ok(normalizeClientWorkspaceCwd('proj\\') === 'proj\\')
    assert.ok(normalizeClientWorkspaceCwd('/work/proj\\') === '/work/proj\\')
    assert.ok(extractClientFolderName('/work/proj\\') === 'proj\\')
    assert.ok(extractClientFolderName('/work/app/') === 'app')
    assert.ok(extractClientParentAndFolder('/work/app-a/web/') === 'app-a/web')

    // Windows drive paths: `/` and `\` interchangeable, drive root preserved.
    assert.ok(normalizeClientWorkspaceCwd('C:\\Users\\dev\\repo\\') === 'C:\\Users\\dev\\repo')
    assert.ok(normalizeClientWorkspaceCwd('C:/Users/dev/repo/') === 'C:/Users/dev/repo')
    assert.ok(normalizeClientWorkspaceCwd('C:\\') === 'C:\\')
    assert.ok(normalizeClientWorkspaceCwd('C:\\\\\\') === 'C:\\')
    // Stripping the separator leaves a bare drive; both spellings of the root normalize to `C:\\`
    // (same as the server's `normalizeWorkspaceCwd`, so chips and records dedupe across `/` and `\\`).
    assert.ok(normalizeClientWorkspaceCwd('C:/') === 'C:\\')
    // Separator spelling is otherwise preserved (never rewritten), matching the server.
    assert.ok(normalizeClientWorkspaceCwd('C:/Users/dev/repo') === 'C:/Users/dev/repo')
    assert.ok(extractClientFolderName('C:\\Users\\dev\\repo') === 'repo')
    assert.ok(extractClientParentAndFolder('C:\\Users\\dev\\repo') === 'dev\\repo')
    assert.ok(extractClientFolderName('C:\\') === 'C:\\')
    assert.ok(extractClientParentAndFolder('C:\\Users') === 'C:\\Users')

    // UNC paths: share root preserved, server dropped from the disambiguated label.
    assert.ok(normalizeClientWorkspaceCwd('\\\\srv\\share\\sub\\') === '\\\\srv\\share\\sub')
    assert.ok(normalizeClientWorkspaceCwd('\\\\srv\\share\\') === '\\\\srv\\share\\')
    assert.ok(normalizeClientWorkspaceCwd('\\\\srv\\share\\\\') === '\\\\srv\\share\\')
    assert.ok(extractClientFolderName('\\\\srv\\share\\sub') === 'sub')
    assert.ok(extractClientParentAndFolder('\\\\srv\\share\\sub') === 'share\\sub')
    // Share root (`\\srv\share\`) keeps its separator when normalized; the folder label is the share name
    // (same as the server's `extractTerminalFolderName`).
    assert.ok(extractClientFolderName('\\\\srv\\share\\') === 'share')
    assert.ok(extractClientParentAndFolder('\\\\srv\\share\\') === 'srv\\share')
    // Forward-slash `//server/share/` and mixed `\\\\srv/share/` are NOT backslash UNC roots: the server
    // (`normalizeWorkspaceCwd`) treats the former as POSIX and never restores a `\\` on the latter, and its
    // `assertAbsoluteWindowsPathInput` rejects `//server/share/...` outright — so the client must agree
    // instead of turning them into Windows roots.
    assert.ok(normalizeClientWorkspaceCwd('//server/share/') === '//server/share')
    assert.ok(extractClientFolderName('//server/share/') === 'share')
    assert.ok(extractClientParentAndFolder('//server/share/sub') === 'share/sub')
    assert.ok(normalizeClientWorkspaceCwd('\\\\srv/share/') === '\\\\srv/share')
    assert.ok(extractClientFolderName('\\\\srv/share/') === 'share')
    // A bare drive letter stays drive-relative (never a root).
    assert.ok(normalizeClientWorkspaceCwd('C:') === 'C:')
  })

  test('buildProjectWorkspaceSuggestions labels Windows drive and UNC project chips with parent\\folder and dedupes trailing separators', async () => {
    const { buildProjectWorkspaceSuggestions } = await import('../src/terminal/client/types.ts')
    const chips = buildProjectWorkspaceSuggestions({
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
    assert.deepEqual(
      chips.map((c) => ({ cwd: c.cwd, label: c.label })),
      [
        { cwd: 'C:\\work\\app-a\\web', label: 'app-a\\web' },
        { cwd: 'C:\\work\\app-b\\web', label: 'app-b\\web' },
        { cwd: 'C:\\src\\trainer', label: 'trainer' },
        // Unique basename: no parent prefix needed (same rule as POSIX chips).
        { cwd: '\\\\srv\\share\\svc', label: 'svc' },
      ],
    )
  })

  test('CLIENT_INTERACTIVE_SHELLS + normalizeProcessScope strip .exe/.cmd/.bat and both separators (pwsh.exe, claude.cmd, codex.CMD) so Windows foreground processes hit process-scoped shortcuts', async () => {
    const { CLIENT_INTERACTIVE_SHELLS, normalizeProcessScope, resolveTerminalProcessContext } = await import(
      '../src/terminal/client/keybindings.ts'
    )
    for (const shell of ['pwsh', 'powershell', 'cmd', 'bash', 'zsh']) assert.ok(CLIENT_INTERACTIVE_SHELLS.has(shell))
    assert.ok(normalizeProcessScope('C:\\Program Files\\PowerShell\\7\\pwsh.EXE') === 'pwsh')
    assert.ok(normalizeProcessScope('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe') === 'powershell')
    assert.ok(normalizeProcessScope('C:\\Windows\\system32\\cmd.exe') === 'cmd')
    assert.ok(normalizeProcessScope('C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd') === 'claude')
    assert.ok(normalizeProcessScope('/usr/local/bin/codex.CMD') === 'codex')
    assert.ok(normalizeProcessScope('%APPDATA%\\npm\\agy.BAT') === 'agy')
    assert.ok(normalizeProcessScope('-zsh') === 'zsh')
    assert.ok(normalizeProcessScope('/bin/zsh') === 'zsh')
    assert.ok(normalizeProcessScope('  ') === '')
    assert.ok(normalizeProcessScope(undefined) === '')
    // Nothing valid remains after stripping -> not a scope (never a bare dot / empty match).
    assert.ok(normalizeProcessScope('.exe') === '')
    assert.ok(normalizeProcessScope('weird name') === '')

    // Windows shells collapse onto the `shell` scope exactly like POSIX shells (so `processes: ['shell']`
    // shortcuts fire in pwsh / powershell / cmd); agent shims keep their identity.
    for (const shellExe of ['pwsh.exe', 'powershell.exe', 'cmd.exe', 'C:\\Windows\\system32\\cmd.EXE']) {
      assert.deepEqual(
        resolveTerminalProcessContext({ activePresetId: 'shell', foregroundCommand: shellExe }),
        { mode: 'auto', detectedProcess: 'shell', effectiveProcess: 'shell', activeScopes: ['shell'] },
        shellExe,
      )
    }
    assert.deepEqual(
      resolveTerminalProcessContext({ activePresetId: 'claude', foregroundCommand: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd' }).activeScopes,
      ['claude'],
    )
    assert.deepEqual(
      resolveTerminalProcessContext({ activePresetId: 'shell', foregroundCommand: 'C:\\tools\\codex.CMD' }).activeScopes,
      ['codex'],
    )
    // A persisted scope `pwsh` and a live `pwsh.exe` foreground both normalize to the same key.
    assert.ok(normalizeProcessScope('pwsh') === normalizeProcessScope('pwsh.exe'))
  })

  test('CreateTerminalDrawer shows Windows psmux ready state (backend, version, commit bfa1503, default shell basename, arch, win32) and the Windows cwd placeholder', async () => {
    const readyNodes = [{ ...WIN_NODE, id: 'win-psmux-ready' }, POSIX_NODE]
    const harness = createHarness({
      locale: 'zh-CN',
      nodes: readyNodes,
      onAction: async (actionId, input) => {
        if (actionId === 'probe_node') return psmuxReadyProbe(((input ?? {}) as { nodeId?: string }).nodeId ?? 'win-psmux-ready')
        if (actionId === 'recent_workspaces') return { items: [] }
        return { ok: true }
      },
    })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: readyNodes, presets: PRESETS,
        initialNodeId: 'win-psmux-ready', initialCwd: 'C:\\workspace\\demo',
        onClose: () => {}, onCreated: () => {},
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        const badges = mustQuery(container, '[data-testid="terminal-backend-badges"]')
        const badgeText = badges.textContent ?? ''
        assert.ok(badgeText.includes('psmux 3.4.0'))
        assert.ok(badgeText.includes('Commit bfa1503'), `commit badge missing in: ${badgeText}`)
        assert.ok(badgeText.includes('pwsh.exe'))
        assert.ok(badgeText.includes('arm64'))
        assert.ok(badgeText.includes('win32'))
        // The version string is the raw `-V` output (carries the 8-char commit); the commit badge itself
        // is shortened to 7 chars and never shows the 40-char hash.
        assert.ok(badgeText.includes('bfa1503cda5f10b87d168af7f51c2f7564447c07') === false, 'full 40-char commit must be shortened')
        assert.ok(text.includes('终端后端不可用') === false)
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
        assert.equal(EMOJI_RE.test(text), false)

        const cwdInput = mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]')
        assert.ok(cwdInput.getAttribute('placeholder') === 'C:\\workspace\\project')
        assert.ok(text.includes('须为绝对盘符路径'))
        assert.ok(text.includes('psmux 不会解析相对路径'))
        const createBtn = mustButtonByText(container, '创建')
        assert.ok(createBtn.disabled === false)
      },
    )
  })

  test('CreateTerminalDrawer blocks Windows psmux missing/incompatible: Create disabled, Ask assistant opens node-bound standby with exact install guide, Copy writes the same guide', async () => {
    const { buildBackendInstallPrompt } = await import('../src/terminal/client/backend-guide.ts')

    // 1. missing
    const missingNodeId = 'win-psmux-missing'
    const missingHarness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) =>
        actionId === 'probe_node' ? psmuxBlockedProbe(((input ?? {}) as { nodeId?: string }).nodeId ?? missingNodeId, 'missing') : { ok: true },
    })
    const prevClipboard = navigator.clipboard
    const copiedTexts: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => { copiedTexts.push(text) } },
      configurable: true,
    })
    try {
      await withMountedTerminal(
        React.createElement(CreateTerminalDrawer, {
          open: true, inline: true, nodes: [{ ...WIN_NODE, id: missingNodeId }], presets: PRESETS,
          initialNodeId: missingNodeId, initialCwd: 'C:\\workspace\\demo',
          onClose: () => {}, onCreated: () => {},
        }),
        missingHarness,
        async ({ container }) => {
          await actFlush(10)
          const text = container.textContent ?? ''
          mustQuery(container, '[data-testid="terminal-backend-blocked"]')
          assert.ok(text.includes('终端后端不可用'))
          assert.ok(text.includes('需要在该 Windows 节点上安装白名单 psmux 构建'))
          assert.ok(text.includes('psmux was not found on PATH or in the managed directory'))
          assert.ok(text.includes('Place an approved psmux.exe at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe'))
          assert.ok(text.includes('未安装'))
          assert.ok(text.includes('x64'))
          assert.equal(EMOJI_RE.test(text), false)
          const createBtn = mustButtonByText(container, '创建')
          assert.ok(createBtn.disabled === true, 'Create must stay disabled while psmux is missing')

          const actions = mustQuery(container, '[data-testid="terminal-backend-install-actions"]')
          const askBtn = mustButtonByText(actions, '让助理安装')
          const copyBtn = mustButtonByText(actions, '复制安装指引')
          assert.ok(askBtn.tagName === 'BUTTON' && copyBtn.tagName === 'BUTTON')
          assert.ok(askBtn.querySelector('svg') !== null, 'ask button carries a lucide icon, zero emoji')

          await actClick(askBtn)
          assert.deepEqual(missingHarness.standbyCalls, [
            {
              profileId: 'assistant',
              options: {
                split: true,
                nodeId: missingNodeId,
                appendText: buildBackendInstallPrompt(parseProbeNodeResult(missingNodeId, psmuxBlockedProbe(missingNodeId, 'missing'))),
                dedupeToken: `terminal-install:${missingNodeId}:psmux:missing`,
              },
            },
          ])
          const prompt = (missingHarness.standbyCalls[0]!.options as { appendText: string }).appendText
          assert.ok(prompt.includes(`node "${missingNodeId}"`))
          assert.ok(prompt.includes('status: missing'))
          assert.ok(prompt.includes('C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe'))
          assert.ok(prompt.includes('The file name MUST stay "psmux.exe"'))
          assert.ok(prompt.includes('bfa1503cda5f10b87d168af7f51c2f7564447c07'))
          assert.ok(prompt.includes('cargo install --git https://github.com/psmux/psmux.git --rev bfa1503cda5f10b87d168af7f51c2f7564447c07'))
          assert.ok(prompt.includes('psmux >= 3.4.1'))
          assert.ok(prompt.includes(`helmx terminal probe --node-id ${missingNodeId} --refresh`))
          assert.ok(prompt.includes('psmux was not found on PATH'))

          // Honest provenance: no hosted download / pinned SHA256 exists for the approved build, so the
          // guide must name the locked-commit build + HEAD check as the only verifiable source, forbid
          // the rejected upstream v3.4.0 (winget/scoop), and still ask for a recorded SHA256.
          assert.ok(prompt.includes('NO official download for this approved build and NO pinned SHA256 manifest'))
          assert.ok(prompt.includes('Do NOT install the upstream v3.4.0 release assets, winget or scoop packages'))
          assert.ok(prompt.includes('20aa1d7'))
          assert.ok(prompt.includes('git checkout bfa1503cda5f10b87d168af7f51c2f7564447c07'))
          assert.ok(prompt.includes('git rev-parse HEAD'))
          assert.ok(prompt.includes('Get-FileHash -Algorithm SHA256'))
          assert.ok(prompt.includes('informational only'))
          assert.ok(prompt.includes('verify the download against that published hash'))
          // The guide never claims a checksum that does not exist, and never invents a download URL.
          assert.ok(prompt.includes('releases/download') === false)
          assert.ok(/\b[0-9a-f]{64}\b/i.test(prompt) === false, 'must not embed a fabricated 64-hex digest')

          await actClick(copyBtn)
          await actFlush(10)
          assert.deepEqual(copiedTexts, [prompt])
          assert.ok((actions.textContent ?? '').includes('已复制安装指引'))
        },
      )
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: prevClipboard, configurable: true })
    }

    // 2. incompatible (unknown commit 20aa1d7): existing version + error are surfaced inside the guide.
    const incompatibleNodeId = 'win-psmux-incompatible'
    const incompatibleHarness = createHarness({
      locale: 'en',
      onAction: async (actionId, input) =>
        actionId === 'probe_node' ? psmuxBlockedProbe(((input ?? {}) as { nodeId?: string }).nodeId ?? incompatibleNodeId, 'incompatible') : { ok: true },
    })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: [{ ...WIN_NODE, id: incompatibleNodeId }], presets: PRESETS,
        initialNodeId: incompatibleNodeId, initialCwd: 'C:\\workspace\\demo',
        onClose: () => {}, onCreated: () => {},
      }),
      incompatibleHarness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(text.includes('Terminal backend unavailable'))
        assert.ok(text.includes('version not approved'))
        assert.ok(text.includes('psmux 3.4.0'))
        assert.ok(text.includes('Commit 20aa1d7'))
        assert.ok(text.includes('requires psmux >= 3.4.1 or 3.4.0 built from an approved commit'))
        assert.ok(mustButtonByText(container, 'Create').disabled === true)
        await actClick(mustButtonByText(mustQuery(container, '[data-testid="terminal-backend-install-actions"]'), 'Ask assistant to install'))
        assert.equal(incompatibleHarness.standbyCalls.length, 1)
        assert.equal(incompatibleHarness.standbyCalls[0]!.profileId, 'assistant')
        const opts = incompatibleHarness.standbyCalls[0]!.options as { split?: boolean; nodeId?: string; appendText: string; dedupeToken?: string }
        assert.ok(opts.split === true)
        assert.ok(opts.nodeId === incompatibleNodeId)
        assert.ok(opts.dedupeToken === `terminal-install:${incompatibleNodeId}:psmux:incompatible`)
        assert.ok(opts.appendText.includes('status: incompatible (detected "psmux 3.4.0 (20aa1d7 2026-11-01)")'))
        assert.ok(opts.appendText.includes("Detected 'psmux 3.4.0 (20aa1d7 2026-11-01)' at 'C:\\tools\\psmux.exe'"))
        assert.ok(opts.appendText.includes('Replace it with an approved build at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe'))
        assert.ok(opts.appendText.includes(`helmx terminal probe --node-id ${incompatibleNodeId} --refresh`))
      },
    )
  })

  test('CreateTerminalDrawer blocks POSIX tmux missing with the tmux >= 3.0 guide and the POSIX cwd placeholder; unsupported platforms never offer install actions', async () => {
    const missingNodeId = 'posix-tmux-missing'
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) =>
        actionId === 'probe_node' ? tmuxMissingProbe(((input ?? {}) as { nodeId?: string }).nodeId ?? missingNodeId) : { ok: true },
    })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: [{ ...POSIX_NODE, id: missingNodeId }], presets: PRESETS,
        initialNodeId: missingNodeId, initialCwd: '/workspace/demo',
        onClose: () => {}, onCreated: () => {},
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        mustQuery(container, '[data-testid="terminal-backend-blocked"]')
        assert.ok(text.includes('需要在该节点上安装 tmux >= 3.0'))
        assert.ok(text.includes('tmux (>= 3.0) was not found on PATH'))
        assert.ok(text.includes('未安装'))
        assert.ok(text.includes('psmux') === false, 'POSIX node must never advertise psmux')
        assert.ok(mustButtonByText(container, '创建').disabled === true)
        const cwdInput = mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]')
        assert.ok(cwdInput.getAttribute('placeholder') === '/path/to/workspace')
        assert.ok(text.includes('节点上的绝对路径，目录必须已存在'))

        await actClick(mustButtonByText(mustQuery(container, '[data-testid="terminal-backend-install-actions"]'), '让助理安装'))
        const opts = harness.standbyCalls[0]!.options as { split?: boolean; nodeId?: string; appendText: string; dedupeToken?: string }
        assert.ok(opts.split === true)
        assert.ok(opts.nodeId === missingNodeId)
        assert.ok(opts.dedupeToken === `terminal-install:${missingNodeId}:tmux:missing`)
        assert.ok(opts.appendText.includes(`Install tmux for Helmx builtin:terminal on node "${missingNodeId}" (POSIX).`))
        assert.ok(opts.appendText.includes('tmux >= 3.0'))
        assert.ok(opts.appendText.includes('sudo apt update && sudo apt install -y tmux'))
        assert.ok(opts.appendText.includes('brew install tmux'))
        assert.ok(opts.appendText.includes('sudo dnf install -y tmux'))
        assert.ok(opts.appendText.includes(`helmx terminal probe --node-id ${missingNodeId} --refresh`))
      },
    )

    // Unsupported platform (probe `supported: false`) -> blocked, but no install prompt is offered.
    const unsupportedNodeId = 'posix-unsupported'
    const unsupported = createHarness({
      locale: 'en',
      onAction: async (actionId) =>
        actionId === 'probe_node'
          ? {
              nodeId: unsupportedNodeId, online: true,
              capabilities: {
                platform: 'freebsd', supported: false, backend: 'tmux', status: 'error', available: false,
                errorCode: 'terminal_platform_unsupported', errorMessage: 'Platform freebsd is not supported.',
                installHint: 'STRAY-HINT: install something',
                supportsControlMode: false, supportsExtendedKeys: false, supportsAllowPassthrough: false,
                supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: false,
                installedBinaries: {}, probedAt: Date.now(),
              },
              presets: [],
            }
          : { ok: true },
    })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: [{ ...POSIX_NODE, id: unsupportedNodeId, platform: 'freebsd' }], presets: PRESETS,
        initialNodeId: unsupportedNodeId, initialCwd: '/workspace/demo',
        onClose: () => {}, onCreated: () => {},
      }),
      unsupported,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(text.includes('Platform unsupported'))
        assert.ok(text.includes('Platform freebsd is not supported.'))
        assert.ok(mustButtonByText(container, 'Create').disabled === true)
        // Unsupported platform: no install actions are rendered at all (not even disabled ones), no
        // backend-specific install copy, and a stray `installHint` is not surfaced as actionable.
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
        assert.ok(text.includes('Install tmux >= 3.0 on this node') === false)
        assert.ok(text.includes('Install an approved psmux build') === false)
        assert.ok(text.includes('STRAY-HINT') === false)
        // Re-probe stays available as the only action.
        assert.ok(mustButtonByText(container, 'Re-probe') !== undefined)
      },
    )

    // Malformed payload: unsupported platform claiming `status: 'ready'` + `available: true` + a tmux version.
    // The badge must say the platform is unsupported — never "tmux 3.5a" as a ready badge.
    const unsupportedReadyId = 'posix-unsupported-ready'
    const unsupportedReadyHarness = createHarness({
      locale: 'en',
      onAction: async (actionId) =>
        actionId === 'probe_node'
          ? {
              nodeId: unsupportedReadyId, online: true,
              capabilities: {
                platform: 'freebsd', supported: false, backend: 'tmux', status: 'ready', available: true,
                version: 'tmux 3.5a', arch: 'x64', buildCommit: 'deadbeefdeadbeef', defaultShell: '/bin/tcsh',
                errorCode: 'terminal_platform_unsupported', errorMessage: 'Platform freebsd is not supported.',
                supportsControlMode: true, supportsExtendedKeys: true, supportsAllowPassthrough: true,
                supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: true,
                installedBinaries: { tmux: true }, probedAt: Date.now(),
              },
              presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
            }
          : { ok: true },
    })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: [{ ...POSIX_NODE, id: unsupportedReadyId, platform: 'freebsd' }], presets: PRESETS,
        initialNodeId: unsupportedReadyId, initialCwd: '/workspace/demo',
        onClose: () => {}, onCreated: () => {},
      }),
      unsupportedReadyHarness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(mustButtonByText(container, 'Create').disabled === true)
        const badgeText = mustQuery(container, '[data-testid="terminal-backend-badges"]').textContent ?? ''
        assert.ok(badgeText.includes('Platform unsupported'), `badge must report unsupported: ${badgeText}`)
        assert.ok(badgeText.includes('tmux ready') === false, `must not show tmux ready: ${badgeText}`)
        assert.ok(badgeText.includes('tmux 3.5a') === false, `must not show tmux version as ready: ${badgeText}`)
        assert.ok(badgeText.includes('deadbeef') === false, 'commit badge must not be shown for an unsupported node')
        assert.ok(badgeText.includes('tcsh') === false, 'default shell must not be shown for an unsupported node')
        assert.ok(text.includes('Platform freebsd is not supported.'))
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
        assert.ok(mustButtonByText(container, 'Re-probe') !== undefined)
      },
    )

    // Future / malformed payload: unknown backend claiming ready + available + supported. Must stay blocked
    // in the UI (Create disabled, no "tmux ready" badge, no install actions) instead of being relabelled tmux.
    const unknownBackendId = 'win-unknown-backend'
    const unknownBackendHarness = createHarness({
      locale: 'en',
      onAction: async (actionId) =>
        actionId === 'probe_node'
          ? {
              nodeId: unknownBackendId, online: true,
              capabilities: {
                platform: 'win32', supported: true, backend: 'psmux-v2', status: 'ready', available: true,
                version: 'psmux-v2 9.9.9', arch: 'x64', defaultShell: 'pwsh.exe', buildCommit: 'deadbeefdeadbeef',
                installHint: 'STRAY-HINT',
                supportsControlMode: true, supportsExtendedKeys: true, supportsAllowPassthrough: true,
                supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: true,
                installedBinaries: {}, probedAt: Date.now(),
              },
              presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
            }
          : { ok: true },
    })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: [{ ...WIN_NODE, id: unknownBackendId }], presets: PRESETS,
        initialNodeId: unknownBackendId, initialCwd: 'C:\\workspace\\demo',
        onClose: () => {}, onCreated: () => {},
      }),
      unknownBackendHarness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(mustButtonByText(container, 'Create').disabled === true, 'unknown backend must never unblock Create')
        assert.ok(text.includes('Platform unsupported'), 'badge must not claim a known backend')
        assert.ok(text.includes('tmux ready') === false && text.includes('psmux ready') === false)
        assert.ok(text.includes('psmux-v2 9.9.9') === false, 'unknown backend version must not be shown as ready')
        assert.ok(text.includes('STRAY-HINT') === false)
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
        assert.ok(unknownBackendHarness.standbyCalls.length === 0)
        // Still recoverable: the probe can be re-run.
        assert.ok(mustButtonByText(container, 'Re-probe') !== undefined)
      },
    )

    // Supported platform but the probe itself failed (`terminal_probe_failed`, e.g. timed out): blocked and
    // NOT installable, so no install actions or hint are offered — only the diagnostic and re-probe.
    const probeFailedId = 'win-probe-failed'
    const probeFailedHarness = createHarness({
      locale: 'en',
      onAction: async (actionId) =>
        actionId === 'probe_node'
          ? {
              nodeId: probeFailedId, online: true,
              capabilities: {
                platform: 'win32', supported: true, backend: 'psmux', status: 'error', available: false,
                arch: 'x64', managedBinDir: 'C:\\ProgramData\\helmx-node\\terminal\\bin',
                errorCode: 'terminal_probe_failed',
                errorMessage: "Windows terminal probe found psmux at 'C:\\tools\\psmux.exe' but did not report dataDir, configPath and a default PowerShell.",
                installHint: 'STRAY-HINT',
                supportsControlMode: false, supportsExtendedKeys: false, supportsAllowPassthrough: false,
                supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: false,
                installedBinaries: {}, probedAt: Date.now(),
              },
              presets: [],
            }
          : { ok: true },
    })
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes: [{ ...WIN_NODE, id: probeFailedId }], presets: PRESETS,
        initialNodeId: probeFailedId, initialCwd: 'C:\\workspace\\demo',
        onClose: () => {}, onCreated: () => {},
      }),
      probeFailedHarness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(text.includes('Terminal backend unavailable'))
        assert.ok(text.includes('probe failed'))
        assert.ok(text.includes("did not report dataDir, configPath and a default PowerShell"))
        assert.ok(mustButtonByText(container, 'Create').disabled === true)
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
        assert.ok(text.includes('Install an approved psmux build on this Windows node') === false)
        assert.ok(text.includes('STRAY-HINT') === false)
        assert.ok(probeFailedHarness.standbyCalls.length === 0)
        assert.ok(mustButtonByText(container, 'Re-probe') !== undefined)
      },
    )
  })

  test('CreateTerminalDrawer switches cwd placeholder and hint between Windows and POSIX nodes when the selection changes', async () => {
    let current = 'win-switch'
    const harness = createHarness({
      locale: 'en',
      onAction: async (actionId, input) => {
        if (actionId !== 'probe_node') return { ok: true }
        const nodeId = ((input ?? {}) as { nodeId?: string }).nodeId ?? current
        return nodeId.startsWith('win-') ? psmuxReadyProbe(nodeId) : {
          nodeId, online: true,
          capabilities: {
            platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a',
            supportsControlMode: true, supportsExtendedKeys: true, supportsAllowPassthrough: true,
            supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: true,
            installedBinaries: {}, probedAt: Date.now(),
          },
          presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
        }
      },
    })
    const nodes = [{ ...WIN_NODE, id: 'win-switch' }, { ...POSIX_NODE, id: 'posix-switch' }]
    await withMountedTerminal(
      React.createElement(CreateTerminalDrawer, {
        open: true, inline: true, nodes, presets: PRESETS,
        initialNodeId: 'win-switch', initialCwd: '',
        onClose: () => {}, onCreated: () => {},
      }),
      harness,
      async ({ container }) => {
        await actFlush(10)
        const readPlaceholder = () => mustQuery<HTMLInputElement>(container, '.cwd-picker-row input[type="text"]').getAttribute('placeholder')
        assert.ok(readPlaceholder() === 'C:\\workspace\\project')
        assert.ok((container.textContent ?? '').includes('psmux 3.4.0'))

        await actClick(mustQuery<HTMLButtonElement>(container, '[role="combobox"]'))
        const posixOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes('posix-switch'))
        assert.ok(posixOption !== undefined)
        await actClick(posixOption, 10)
        current = 'posix-switch'
        await actFlush(10)
        assert.ok(readPlaceholder() === '/path/to/workspace')
        assert.ok((container.textContent ?? '').includes('Absolute path on the node; the directory must already exist.'))
        assert.ok((container.textContent ?? '').includes('tmux 3.5a'))
        assert.ok((container.textContent ?? '').includes('psmux') === false)
      },
    )
  })

  test('NodeTerminalsSection renders psmux ready / missing / incompatible states with install actions bound to the node', async () => {
    // 1. ready
    const readyId = 'win-slot-ready'
    await withMountedTerminal(
      React.createElement(NodeTerminalsSection, { nodeId: readyId, isLocal: false, isOnline: true, isNew: false }),
      createHarness({
        locale: 'zh-CN',
        onAction: async (actionId) => (actionId === 'probe_node' ? psmuxReadyProbe(readyId) : { ok: true }),
      }),
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        const badgeText = mustQuery(container, '[data-testid="terminal-backend-badges"]').textContent ?? ''
        assert.ok(badgeText.includes('psmux 3.4.0'))
        assert.ok(badgeText.includes('Commit bfa1503'))
        assert.ok(badgeText.includes('pwsh.exe'))
        assert.ok(badgeText.includes('win32') === false, 'node page already shows the platform; badge stays compact')
        assert.ok(text.includes('pwsh') === true && text.includes('claude') === false, 'only available presets are listed')
        assert.ok(mustButtonByText(container, '在此节点新建终端').disabled === false)
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
        assert.equal(EMOJI_RE.test(text), false)
      },
    )

    // 2. missing -> New disabled, install actions, Ask opens node-bound standby
    const missingId = 'win-slot-missing'
    const missingHarness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId) => (actionId === 'probe_node' ? psmuxBlockedProbe(missingId, 'missing') : { ok: true }),
    })
    await withMountedTerminal(
      React.createElement(NodeTerminalsSection, { nodeId: missingId, isLocal: false, isOnline: true, isNew: false }),
      missingHarness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(text.includes('未安装'))
        assert.ok(text.includes('psmux was not found on PATH'))
        assert.ok(text.includes('Place an approved psmux.exe at C:\\ProgramData\\helmx-node\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe'))
        assert.ok(mustButtonByText(container, '在此节点新建终端').disabled === true)
        const actions = mustQuery(container, '[data-testid="terminal-backend-install-actions"]')
        assert.ok(mustButtonByText(actions, '让助理安装') !== undefined)
        assert.ok(mustButtonByText(actions, '复制安装指引') !== undefined)
        await actClick(mustButtonByText(actions, '让助理安装'))
        assert.equal(missingHarness.standbyCalls.length, 1)
        const opts = missingHarness.standbyCalls[0]!.options as { split?: boolean; nodeId?: string; appendText: string; dedupeToken?: string }
        assert.ok(opts.split === true)
        assert.ok(opts.nodeId === missingId)
        assert.ok(opts.dedupeToken === `terminal-install:${missingId}:psmux:missing`)
        assert.ok(opts.appendText.includes(`node "${missingId}"`))
        assert.ok(opts.appendText.includes('psmux-bfa1503-x64\\psmux.exe'))
        assert.ok(opts.appendText.includes(`helmx terminal probe --node-id ${missingId} --refresh`))
      },
    )

    // 3. incompatible
    const incompatibleId = 'win-slot-incompatible'
    await withMountedTerminal(
      React.createElement(NodeTerminalsSection, { nodeId: incompatibleId, isLocal: true, isOnline: true, isNew: false }),
      createHarness({
        locale: 'en',
        onAction: async (actionId) => (actionId === 'probe_node' ? psmuxBlockedProbe(incompatibleId, 'incompatible') : { ok: true }),
      }),
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(text.includes('version not approved'))
        assert.ok(text.includes('Commit 20aa1d7'))
        assert.ok(text.includes("requires psmux >= 3.4.1 or 3.4.0 built from an approved commit"))
        assert.ok(mustButtonByText(container, 'New Terminal Here').disabled === true)
        assert.ok(mustQuery(container, '[data-testid="terminal-backend-install-actions"]') !== null)
      },
    )

    // 4. POSIX tmux ready keeps its tmux badge and no install actions.
    const posixId = 'posix-slot-ready'
    await withMountedTerminal(
      React.createElement(NodeTerminalsSection, { nodeId: posixId, isLocal: false, isOnline: true, isNew: false }),
      createHarness({
        locale: 'zh-CN',
        onAction: async (actionId) =>
          actionId === 'probe_node'
            ? {
                nodeId: posixId, online: true,
                capabilities: {
                  platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a',
                  supportsControlMode: true, supportsExtendedKeys: true, supportsAllowPassthrough: true,
                  supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: true,
                  installedBinaries: {}, probedAt: Date.now(),
                },
                presets: [],
              }
            : { ok: true },
      }),
      async ({ container }) => {
        await actFlush(10)
        assert.ok((mustQuery(container, '[data-testid="terminal-backend-badges"]').textContent ?? '').includes('tmux 3.5a'))
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
      },
    )

    // 5. Unsupported platform (x86 Windows): diagnostic only, New disabled, no install actions, no hint.
    const unsupportedId = 'win-x86-unsupported'
    const unsupportedSlotHarness = createHarness({
      locale: 'en',
      onAction: async (actionId) =>
        actionId === 'probe_node'
          ? {
              nodeId: unsupportedId, online: true,
              capabilities: {
                platform: 'win32', supported: false, backend: 'psmux', status: 'error', available: false,
                arch: 'x86',
                errorCode: 'terminal_platform_unsupported',
                errorMessage: "Unsupported or unknown Windows architecture 'x86': builtin:terminal only supports AMD64 (x64) and ARM64 (arm64) nodes.",
                installHint: 'STRAY-HINT',
                supportsControlMode: false, supportsExtendedKeys: false, supportsAllowPassthrough: false,
                supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: false,
                installedBinaries: {}, probedAt: Date.now(),
              },
              presets: [],
            }
          : { ok: true },
    })
    await withMountedTerminal(
      React.createElement(NodeTerminalsSection, { nodeId: unsupportedId, isLocal: true, isOnline: true, isNew: false }),
      unsupportedSlotHarness,
      async ({ container }) => {
        await actFlush(10)
        const text = container.textContent ?? ''
        assert.ok(text.includes('Platform unsupported'))
        assert.ok(text.includes("Unsupported or unknown Windows architecture 'x86'"))
        assert.ok(mustButtonByText(container, 'New Terminal Here').disabled === true)
        assert.ok(container.querySelector('[data-testid="terminal-backend-install-actions"]') === null)
        assert.ok(text.includes('STRAY-HINT') === false)
        assert.ok(unsupportedSlotHarness.standbyCalls.length === 0)
      },
    )
  })
})
