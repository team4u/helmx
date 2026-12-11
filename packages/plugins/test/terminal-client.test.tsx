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
  createFakeXtermAddonConstructors as createFakeXtermCtors,
  createTerminalHostPort as createHarness,
  mountTerminalTestUi as mountInHost,
  registerTerminalCssStub,
  setNativeControlValue,
} from './helpers/terminal-test-harness.js'

registerTerminalCssStub()

const {
  TERMINAL_PLUGIN_ID,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  parsePresetsDoc,
  parseSessionsDoc,
  parseSummaryDoc,
  resolveTerminalStatusPresentation,
} = await import('../src/terminal/client/types.ts')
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
    let roCallback: ((entries: Array<{ contentRect: { width: number; height: number } }>) => void) | null = null

    class ControllableResizeObserver {
      constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
        roCallback = cb
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    ;(globalThis as Record<string, unknown>).ResizeObserver = ControllableResizeObserver

    const elA = document.createElement('div')
    const elB = document.createElement('div')
    document.body.appendChild(elA)
    document.body.appendChild(elB)

    let rectA = { width: 800, height: 480 }
    elA.getBoundingClientRect = () =>
      ({ ...rectA, top: 0, left: 0, right: rectA.width, bottom: rectA.height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    elB.getBoundingClientRect = () =>
      ({ width: 800, height: 480, top: 0, left: 0, right: 800, bottom: 480, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    const mgrA = new XtermManager({
      leaseId: 'term-a',
      fontSize: 13,
      active: true,
      resizeDebounceMs: 15,
      onResize: (cols, rows) => resizeEventsA.push({ cols, rows }),
      ctors,
    })
    mgrA.mount(elA)
    assert.equal(mgrA.hasWebgl, true)
    assert.equal(getActiveWebglLeaseOwner(), 'term-a')
    assert.equal(resizeEventsA.length, 1)

    // Mounting active B keeps A warm inside the bounded LRU WebGL pool (cap = 4) and promotes B to MRU
    const mgrB = new XtermManager({
      leaseId: 'term-b',
      fontSize: 14,
      active: true,
      resizeDebounceMs: 15,
      ctors,
    })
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
    roCallback?.([{ contentRect: { width: 0, height: 0 } }])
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
    const sockets: FakeWebSocket[] = []
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })

    const terminal = {
      id: 'term-1',
      nodeId: 'local',
      cwd: '/workspace/app',
      title: 'agy @ app',
      presetId: 'agy',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'needs_attention' as const,
        source: 'hook' as const,
        confidence: 'high' as const,
        summary: 'Approve tool call?',
        updatedAt: 2000,
      },
      unreadAttention: true,
      attachedClients: 1,
      nodeOnline: true,
    }

    const controllerRef = React.createRef<TerminalViewportController>()
    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal,
        active: true,
        controllerRef,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-vp',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
        },
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.equal(sockets.length, 1)
      const ws = sockets[0]!

      await act(async () => {
        ws.emitOpen()
        ws.emitJson({ type: 'ok' })
      })

      // Assert zero duplicate `.term-viewport-bar` header
      assert.ok(mounted.container.querySelector('.term-viewport-bar') === null)

      // Assert xterm mounted inside plugin container (zero direct document.body xterm nodes)
      const xtermHost = mounted.container.querySelector('[data-testid="terminal-xterm-container"]')
      assert.ok(xtermHost !== null)
      assert.ok(xtermHost.querySelector('.xterm-screen') !== null)
      assert.equal(document.querySelectorAll('body > .xterm, body > .xterm-screen').length, 0)

      // Zero Emoji anywhere in rendered text
      assert.equal(EMOJI_RE.test(mounted.container.textContent ?? ''), false)

      // Node restarting pill locks input immediately, mounts inside `.term-canvas-host` (zero `.term-banner-wrap`),
      // and clicking Retry sends `{ type: 'reconnect' }` on the healthy WS without tearing it down.
      await act(async () => {
        ws.emitJson({ type: 'status', phase: 'reconnecting', reason: 'node_restarting' })
      })
      assert.ok(mounted.container.querySelector('.term-banner-wrap') === null)
      const banner = mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]')
      assert.ok(banner !== null)
      assert.ok(banner.classList.contains('term-status-pill'))
      assert.ok(mounted.container.querySelector('.term-canvas-host')?.contains(banner) === true)
      assert.ok((banner.textContent ?? '').includes('节点重启中，进程保持运行'))
      const vp = mounted.container.querySelector('[data-testid="terminal-viewport"]')
      assert.equal(vp?.getAttribute('data-input-locked'), 'true')
      const retryBtn = banner.querySelector('button') as HTMLButtonElement | null
      assert.ok(retryBtn !== null)
      await act(async () => {
        retryBtn.click()
      })
      assert.equal(sockets.length, 1, 'Retry on live WS with server status=reconnecting must not tear down healthy WS')
      assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'reconnect' })))

      // Unlock back to ready
      await act(async () => {
        ws.emitJson({ type: 'status', phase: 'ready' })
      })
      assert.equal(vp?.getAttribute('data-input-locked'), 'false')

      // Controller redraw rebuilds WebGL + clears texture atlas and emits { type: 'redraw' }
      assert.ok(controllerRef.current !== null)
      const redrawDisposalsBefore = tracker.webglDisposals
      const redrawCreationsBefore = tracker.webglCreations
      const redrawAtlasClearsBefore = tracker.atlasClears
      await act(async () => {
        controllerRef.current?.redraw()
      })
      assert.equal(tracker.webglDisposals, redrawDisposalsBefore + 1)
      assert.equal(tracker.webglCreations, redrawCreationsBefore + 1)
      assert.ok(tracker.atlasClears > redrawAtlasClearsBefore)
      assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'redraw' })))

      // Floating Search Pill opens with text input (never <input type="search">) and 0px height when closed
      assert.ok(mounted.container.querySelector('[data-testid="terminal-search-bar"]') === null)
      await act(async () => {
        controllerRef.current?.openSearch()
      })
      const searchBar = mounted.container.querySelector('[data-testid="terminal-search-bar"]')
      assert.ok(searchBar !== null)
      assert.ok(searchBar.classList.contains('term-search-pill'))
      assert.ok(searchBar.querySelector('input[type="search"]') === null)
      const searchInput = searchBar.querySelector('input[type="text"]') as HTMLInputElement | null
      assert.ok(searchInput !== null)
      assert.ok(document.activeElement === searchInput)
      assert.ok(tracker.terminals.length >= 1)

      // Immediate Escape on the auto-focused search input closes floating search pill cleanly
      await act(async () => {
        ;(document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        )
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-search-bar"]') === null)

      // Open TextSelectionOverlay -> verify <pre> snapshot & Ask Helmx
      await act(async () => {
        controllerRef.current?.openSelectMode()
      })
      const overlay = mounted.container.querySelector('[data-testid="terminal-select-overlay"]')
      assert.ok(overlay !== null)
      const pre = overlay.querySelector('pre')
      assert.ok(pre !== null)
      assert.ok((pre.textContent ?? '').includes('line-1: hello from tmux'))

      const askBtn = [...overlay.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('问 Helmx'),
      )
      assert.ok(askBtn !== undefined)
      await act(async () => {
        askBtn.click()
      })
      assert.equal(harness.standbyCalls.length, 1)
      const standbyOpts = harness.standbyCalls[0]!.options as {
        references?: Array<{ provider: string; id: string }>
        appendText?: string
      }
      assert.equal(standbyOpts.references?.[0]?.provider, TERMINAL_PLUGIN_ID)
      assert.equal(standbyOpts.references?.[0]?.id, 'term-1')
      assert.ok((standbyOpts.appendText ?? '').includes('line-1: hello from tmux'))

      // MobileControls: desktop auto-hides bottom keybar; toggling keybar on shows it without locking xterm
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-controls"]') === null)
      await act(async () => {
        controllerRef.current?.toggleKeybar()
      })
      const mobileRoot = mounted.container.querySelector('[data-testid="terminal-mobile-controls"]')
      assert.ok(mobileRoot !== null)
      assert.equal(mobileRoot.getAttribute('data-active-panel'), 'none')
      const escBtn = [...mobileRoot.querySelectorAll('button')].find((b) => b.textContent === 'Esc')
      assert.ok(escBtn !== undefined)
      await act(async () => {
        escBtn.click()
      })
      assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'data', data: '\x1b' })))

      // Blurring xterm textarea while viewport is still active & visible MUST NOT send focus:false
      const focusSentBeforeBlur = ws.sent.filter((m) => m === JSON.stringify({ type: 'focus', focused: false })).length
      const helperTa = tracker.terminals[0]?.textarea
      assert.ok(helperTa !== null && helperTa !== undefined)
      await act(async () => {
        helperTa.dispatchEvent(new Event('focus'))
        helperTa.dispatchEvent(new Event('blur'))
      })
      const focusSentAfterBlur = ws.sent.filter((m) => m === JSON.stringify({ type: 'focus', focused: false })).length
      assert.equal(focusSentAfterBlur, focusSentBeforeBlur)

      const deckToggle = mobileRoot.querySelector(
        '[data-testid="terminal-keybar-shortcuts-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(deckToggle !== null)
      await act(async () => {
        deckToggle.click()
      })
      const rawKbTab = [...mounted.container.querySelectorAll('.term-deck-tabs button')].find(
        (b) => (b.textContent ?? '').trim() === '裸键',
      ) as HTMLButtonElement | undefined
      assert.ok(rawKbTab !== undefined)
      await act(async () => {
        rawKbTab.click()
      })
      const vk = mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]')
      assert.ok(vk !== null)

      const ctrlBtn = mobileRoot.querySelector(
        '[data-testid="terminal-keybar-ctrl"]',
      ) as HTMLButtonElement | null
      assert.ok(ctrlBtn !== null)
      const keyC = [...vk.querySelectorAll('button')].find((b) => b.textContent === 'c')
      assert.ok(keyC !== undefined)
      await act(async () => {
        ctrlBtn.click()
      })
      await act(async () => {
        keyC.click()
      })
      assert.ok(ws.sent.some((m) => m === JSON.stringify({ type: 'data', data: '\x03' })))
    } finally {
      await mounted.unmount()
    }
  })

  test('TerminalViewport enforces native keyboard mutual exclusion for mobile SendBox, VirtualKeyboard, selectMode, and inactive state', async () => {
    const sockets: FakeWebSocket[] = []
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })

    const terminal = {
      id: 'term-mobile-lock',
      nodeId: 'local',
      cwd: '/workspace/app',
      title: 'shell @ mobile',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'unknown' as const,
        source: 'none' as const,
        confidence: 'low' as const,
        updatedAt: 0,
      },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }

    const controllerRef = React.createRef<TerminalViewportController>()
    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal,
        active: true,
        controllerRef,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-mobile-lock',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
        },
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.equal(sockets.length, 1)
      await act(async () => {
        sockets[0]!.emitOpen()
        sockets[0]!.emitJson({ type: 'ok' })
      })

      const liveTerm = tracker.terminals[tracker.terminals.length - 1]!
      const helperTa = liveTerm.textarea!
      assert.ok(helperTa !== null)

      const xtermContainer = mounted.container.querySelector(
        '[data-testid="terminal-xterm-container"]',
      ) as HTMLElement | null
      assert.ok(xtermContainer !== null)
      const xtermScreen = xtermContainer.querySelector('.xterm-screen') as HTMLElement | null
      assert.ok(xtermScreen !== null)

      // 1. Active with no bottom panel open -> xterm textarea is unlocked & canvas click focuses xterm
      assert.equal(helperTa.readOnly, false)
      assert.equal(helperTa.inputMode, 'text')
      const focusBeforeTap = liveTerm.focusCount
      await act(async () => {
        xtermContainer.click()
      })
      assert.equal(liveTerm.focusCount, focusBeforeTap + 1)

      // 2. Desktop hides mobile controls by default (`visibility="auto"`); enable keybar explicitly
      //    (desktop keybar starts with SendBox closed so physical keyboard remains unlocked), then open
      //    SendBox -> hard-locks & blurs xterm textarea; SendBox textarea is auto-focused;
      //    tapping terminal canvas blurs SendBox textarea and NEVER calls xterm focus()
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-controls"]') === null)
      await act(async () => {
        controllerRef.current?.toggleKeybar()
      })
      assert.equal(helperTa.readOnly, false)
      const mobileRoot = mounted.container.querySelector('[data-testid="terminal-mobile-controls"]')
      assert.ok(mobileRoot !== null)
      const sendBoxToggle = mobileRoot.querySelector(
        '[data-testid="terminal-keybar-sendbox-toggle"]',
      ) as HTMLButtonElement | null
      const deckToggle = mobileRoot.querySelector(
        '[data-testid="terminal-keybar-shortcuts-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(sendBoxToggle !== null)
      assert.ok(deckToggle !== null)

      const blurBeforeSendBox = liveTerm.blurCount
      await act(async () => {
        sendBoxToggle.click()
      })
      assert.equal(helperTa.readOnly, true)
      assert.equal(helperTa.getAttribute('inputmode'), 'none')
      assert.equal(helperTa.inputMode, 'none')
      assert.ok(liveTerm.blurCount > blurBeforeSendBox)

      const sendBoxInput = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement | null
      assert.ok(sendBoxInput !== null)
      assert.ok(document.activeElement === sendBoxInput)

      const focusDuringSendBox = liveTerm.focusCount
      await act(async () => {
        xtermScreen.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
        xtermScreen.click()
      })
      assert.ok(document.activeElement !== sendBoxInput)
      assert.equal(liveTerm.focusCount, focusDuringSendBox)

      // scrollToBottom while SendBox is open MUST NOT re-focus xterm
      const scrollBefore = liveTerm.scrollBottomCount
      await act(async () => {
        controllerRef.current?.scrollToBottom()
      })
      assert.equal(liveTerm.scrollBottomCount, scrollBefore + 1)
      assert.equal(liveTerm.focusCount, focusDuringSendBox)

      // 3. Switch SendBox -> Unified Bottom Deck (`裸键` tab) -> mutual exclusion closes SendBox, keeps xterm locked
      await act(async () => {
        deckToggle.click()
      })
      const rawKbTab = [...mounted.container.querySelectorAll('.term-deck-tabs button')].find(
        (b) => (b.textContent ?? '').trim() === '裸键',
      ) as HTMLButtonElement | undefined
      assert.ok(rawKbTab !== undefined)
      await act(async () => {
        rawKbTab.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') !== null)
      assert.equal(helperTa.readOnly, true)
      assert.equal(helperTa.getAttribute('inputmode'), 'none')
      assert.equal(helperTa.inputMode, 'none')
      await act(async () => {
        xtermContainer.click()
      })
      assert.equal(liveTerm.focusCount, focusDuringSendBox)

      // 4. Close Bottom Deck -> restores previously open SendBox WITHOUT focusing it (xterm stays locked);
      //    explicitly toggling SendBox off returns activePanel to 'none' and unlocks xterm textarea
      await act(async () => {
        deckToggle.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') === null)
      const restoredSendBox = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(restoredSendBox !== null)
      assert.ok(document.activeElement !== restoredSendBox)
      assert.equal(helperTa.readOnly, true)
      assert.equal(helperTa.inputMode, 'none')

      await act(async () => {
        sendBoxToggle.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)
      assert.equal(helperTa.readOnly, false)
      assert.equal(helperTa.inputMode, 'text')
      await act(async () => {
        xtermContainer.click()
      })
      assert.equal(liveTerm.focusCount, focusDuringSendBox + 1)

      // 5. Select mode locks xterm textarea and blocks focus until exited
      await act(async () => {
        controllerRef.current?.openSelectMode()
      })
      assert.equal(helperTa.readOnly, true)
      assert.equal(helperTa.getAttribute('inputmode'), 'none')
      assert.equal(helperTa.inputMode, 'none')
      const focusDuringSelect = liveTerm.focusCount
      await act(async () => {
        xtermContainer.click()
        controllerRef.current?.scrollToBottom()
      })
      assert.equal(liveTerm.focusCount, focusDuringSelect)

      const exitSelectBtn = mounted.container.querySelector(
        '[data-testid="terminal-select-overlay"] button[aria-label="退出选区模式"]',
      ) as HTMLButtonElement | null
      assert.ok(exitSelectBtn !== null)
      await act(async () => {
        exitSelectBtn.click()
      })
      assert.equal(helperTa.readOnly, false)
      assert.equal(helperTa.inputMode, 'text')
    } finally {
      await mounted.unmount()
    }

    // 6. Inactive viewport (<Activity mode="hidden">) locks xterm textarea immediately
    const mountedInactive = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal: { ...terminal, id: 'term-mobile-lock-inactive' },
        active: false,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-mobile-lock-inactive',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
    )
    try {
      const inactiveTerm = tracker.terminals[tracker.terminals.length - 1]!
      const inactiveTa = inactiveTerm.textarea!
      assert.ok(inactiveTa !== null)
      assert.equal(inactiveTa.readOnly, true)
      assert.equal(inactiveTa.getAttribute('inputmode'), 'none')
      assert.equal(inactiveTa.inputMode, 'none')
    } finally {
      await mountedInactive.unmount()
    }
  })

  test('CreateTerminalDrawer & PresetManagerDrawer use Radix Select + DirectoryInput and run probe/create/preset CRUD', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const createdIds: string[] = []
    const presets = parsePresetsDoc({
      items: [
        { id: 'my-agent', name: 'My Agent', command: 'my-agent', probeBinary: 'my-agent' },
      ],
    })

    const mountedCreate = await mountInHost(
      React.createElement(CreateTerminalDrawer, {
        open: true,
        inline: true,
        nodes: harness.hostPort.getNodes?.(),
        presets,
        initialNodeId: 'local',
        initialCwd: '/workspace/demo',
        onClose: () => {},
        onCreated: (id) => createdIds.push(id),
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      // Strictly zero native <select> and zero Emoji
      assert.ok(mountedCreate.container.querySelector('select') === null)
      assert.equal(EMOJI_RE.test(mountedCreate.container.textContent ?? ''), false)
      // Probe fired automatically & displayed tmux version (without duplicating 'tmux ') + installed status
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'probe_node'))
      assert.ok((mountedCreate.container.textContent ?? '').includes('tmux 3.5a'))
      assert.equal((mountedCreate.container.textContent ?? '').includes('tmux tmux'), false)
      assert.ok((mountedCreate.container.textContent ?? '').includes('已安装'))
      assert.ok((mountedCreate.container.textContent ?? '').includes('未安装'))
      // DirectoryInput rendered with browse button
      assert.ok(mountedCreate.container.querySelector('.cwd-picker-row') !== null)

      // Typing custom cwd + title and then selecting a different preset MUST preserve nodeId, cwd, and title
      const cwdInput = mountedCreate.container.querySelector(
        '.cwd-picker-row input[type="text"]',
      ) as HTMLInputElement | null
      assert.ok(cwdInput !== null)
      const titleInput = mountedCreate.container.querySelector(
        'input[placeholder="留空则按预设与目录自动命名"]',
      ) as HTMLInputElement | null
      assert.ok(titleInput !== null)

      const nativeInputSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set
      await act(async () => {
        nativeInputSetter?.call(cwdInput, '/workspace/custom-dir')
        cwdInput.dispatchEvent(new Event('input', { bubbles: true }))
        nativeInputSetter?.call(titleInput, 'My Custom Session')
        titleInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      assert.equal(cwdInput.value, '/workspace/custom-dir')
      assert.equal(titleInput.value, 'My Custom Session')

      // Click the `agy` preset row and verify cwd + title were NOT wiped
      const agyPresetRow = [...mountedCreate.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Antigravity (agy)'),
      )
      assert.ok(agyPresetRow !== undefined)
      await act(async () => {
        agyPresetRow.click()
      })
      assert.equal(cwdInput.value, '/workspace/custom-dir')
      assert.equal(titleInput.value, 'My Custom Session')

      const createBtn = [...mountedCreate.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === '创建',
      )
      assert.ok(createBtn !== undefined)
      await act(async () => {
        createBtn.click()
        await Promise.resolve()
      })
      const createCall = harness.actionCalls.find((c) => c.actionId === 'create')
      assert.ok(createCall !== undefined)
      const createInput = createCall.input as { nodeId?: string; cwd?: string; title?: string; presetId?: string }
      assert.equal(createInput.nodeId, 'local')
      assert.equal(createInput.cwd, '/workspace/custom-dir')
      assert.equal(createInput.title, 'My Custom Session')
      assert.equal(createInput.presetId, 'agy')
      assert.deepEqual(createdIds, ['term-new-1'])
    } finally {
      await mountedCreate.unmount()
    }

    // PresetManagerDrawer: lists custom preset & opens editor
    const mountedPresets = await mountInHost(
      React.createElement(PresetManagerDrawer, {
        open: true,
        inline: true,
        presets,
        onClose: () => {},
      }),
      harness,
    )
    try {
      assert.ok(mountedPresets.container.querySelector('select') === null)
      assert.ok((mountedPresets.container.textContent ?? '').includes('My Agent'))
      const newPresetBtn = [...mountedPresets.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('新增预设'),
      )
      assert.ok(newPresetBtn !== undefined)
      await act(async () => {
        newPresetBtn.click()
      })
      assert.ok(mountedPresets.container.querySelector('select') === null)
      assert.ok((mountedPresets.container.textContent ?? '').includes('预设 ID'))
    } finally {
      await mountedPresets.unmount()
    }
  })

  test('TerminalWorkspaceScreen, TerminalWorkbenchPanel, NodeTerminalsSection, and TerminalSettingsPanel render cleanly and uphold all UI invariants', async () => {
    const { ctors } = createFakeXtermCtors()
    const sessionsDoc = {
      items: [
        {
          id: 'term-local-1',
          nodeId: 'local',
          cwd: '/workspace/proj',
          title: 'agy · proj',
          presetId: 'agy',
          generation: 1,
          conversationId: 42,
          createdAt: 1000,
          desiredState: 'open',
        },
        {
          id: 'term-gpu-1',
          nodeId: 'gpu-1',
          cwd: '/data/train',
          title: 'train-shell',
          presetId: 'shell',
          generation: 2,
          createdAt: 2000,
          desiredState: 'open',
        },
      ],
    }
    const summaryDoc = {
      attentionCount: 1,
      attentionTone: 'warn',
      hasWorking: true,
      terminals: [
        {
          id: 'term-local-1',
          title: 'agy · proj',
          processState: 'running',
          signalKind: 'needs_attention',
          unreadAttention: true,
          attachedClients: 1,
          statusTone: 'blocked',
          statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' },
        },
        {
          id: 'term-gpu-1',
          title: 'train-shell',
          processState: 'running',
          signalKind: 'working',
          unreadAttention: false,
          attachedClients: 0,
          statusTone: 'working',
          statusLabel: { en: 'Working', 'zh-CN': '工作中' },
        },
      ],
    }

    assert.equal(parseSessionsDoc(sessionsDoc).length, 2)
    assert.equal(parseSummaryDoc(summaryDoc).attentionCount, 1)

    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: sessionsDoc,
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: summaryDoc,
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })

    // 1. TerminalWorkspaceScreen with multiDocHosted=true (flattens into top-level WorkspaceTabBar)
    const mountedScreen = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-local-1' },
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-screen',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
      { multiDocHosted: true, active: true },
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.ok(mountedScreen.container.querySelector('select') === null)
      assert.ok(mountedScreen.container.querySelector('input[type="search"]') === null)
      assert.equal(EMOJI_RE.test(mountedScreen.container.textContent ?? ''), false)

      // Split to builtin:changes via topbar IconButton
      const splitBtn = mountedScreen.container.querySelector(
        '[data-testid="terminal-split-changes-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(splitBtn !== null)
      assert.equal(splitBtn.getAttribute('aria-label'), '分屏 Diff')
      await act(async () => {
        splitBtn.click()
      })
      assert.deepEqual(harness.openSplitCalls, ['screen:builtin:changes/inspector?conv=42'])

      // Close terminal via `...` menu opens ConfirmDialog(danger) and calls `close` action
      const moreTrigger = mountedScreen.container.querySelector(
        '[data-testid="terminal-more-menu-trigger"]',
      ) as HTMLButtonElement | null
      assert.ok(moreTrigger !== null)
      await act(async () => {
        moreTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      const moreMenu = mountedScreen.container.querySelector('[data-testid="terminal-more-menu"]')
      assert.ok(moreMenu !== null)
      const closeMenuItem = [...moreMenu.querySelectorAll('[role="menuitem"]')].find((el) =>
        (el.textContent ?? '').includes('关闭终端'),
      ) as HTMLElement | undefined
      assert.ok(closeMenuItem !== undefined)
      await act(async () => {
        closeMenuItem.click()
      })
      const confirmCloseBtn = [...mountedScreen.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === '关闭终端' && b.getAttribute('aria-label') === null,
      )
      assert.ok(confirmCloseBtn !== undefined)
      await act(async () => {
        confirmCloseBtn.click()
        await Promise.resolve()
      })
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'close'))
    } finally {
      await mountedScreen.unmount()
    }

    // 2. TerminalWorkbenchPanel bound to conversation (nodeId='local', cwd='/workspace/proj')
    const conv = {
      id: 42,
      profileId: 'assistant',
      nodeId: 'local',
      cwd: '/workspace/proj',
      title: 'Project',
    } as unknown as ConversationSummary
    const mountedWb = await mountInHost(
      React.createElement(TerminalWorkbenchPanel, {
        conversation: conv,
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-wb',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
    )
    try {
      assert.ok(mountedWb.container.querySelector('select') === null)
      assert.ok((mountedWb.container.textContent ?? '').includes('agy · proj'))
      assert.equal((mountedWb.container.textContent ?? '').includes('train-shell'), false)
    } finally {
      await mountedWb.unmount()
    }

    // 3. NodeTerminalsSection slot
    const mountedSlot = await mountInHost(
      React.createElement(NodeTerminalsSection, {
        nodeId: 'gpu-1',
        isLocal: false,
        isOnline: true,
        isNew: false,
      }),
      harness,
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.ok((mountedSlot.container.textContent ?? '').includes('train-shell'))
      assert.equal((mountedSlot.container.textContent ?? '').includes('agy · proj'), false)
      assert.ok((mountedSlot.container.textContent ?? '').includes('tmux 3.5a'))
      assert.equal((mountedSlot.container.textContent ?? '').includes('tmux tmux'), false)
      const slotRow = mountedSlot.container.querySelector('.helmx-list-row')
      assert.ok(slotRow !== null)
      assert.ok(slotRow.querySelector('.helmx-list-row-leading svg') !== null, 'NodeTerminalsSection keeps preset icon on the left')
      assert.ok(slotRow.querySelector('.helmx-list-row-leading .helmx-status-light') === null, 'NodeTerminalsSection never renders StatusLight on the left')
    } finally {
      await mountedSlot.unmount()
    }

    // 4. TerminalSettingsPanel
    const mountedSettings = await mountInHost(
      React.createElement(TerminalSettingsPanel),
      harness,
    )
    try {
      assert.ok((mountedSettings.container.textContent ?? '').includes('持久终端设置'))
      assert.ok((mountedSettings.container.textContent ?? '').includes('14px'))
      assert.ok((mountedSettings.container.textContent ?? '').includes('终端配色'))
      assert.ok((mountedSettings.container.textContent ?? '').includes('跟随界面'))
      assert.ok((mountedSettings.container.textContent ?? '').includes('浅色'))
      assert.ok((mountedSettings.container.textContent ?? '').includes('深色'))
      assert.equal(EMOJI_RE.test(mountedSettings.container.textContent ?? ''), false)
    } finally {
      await mountedSettings.unmount()
    }
  })

  test('resolveTerminalStatusPresentation aligns with ConversationStatusLight and TerminalViewport shows ZERO idle dot or running badge', async () => {
    const baseIdle = {
      processState: 'running' as const,
      agentSignal: { kind: 'unknown' as const, source: 'none' as const, confidence: 'low' as const, updatedAt: 0 },
      unreadAttention: false,
    }
    // Idle unknown & idle_hint -> calm (no dot, no badge)
    const idleUnknown = resolveTerminalStatusPresentation(baseIdle, 'zh-CN')
    assert.equal(idleUnknown.tone, null)
    assert.equal(idleUnknown.badgeLabel, undefined)

    const idleHint = resolveTerminalStatusPresentation(
      { ...baseIdle, agentSignal: { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', updatedAt: 1 } },
      'zh-CN',
    )
    assert.equal(idleHint.tone, null)
    assert.equal(idleHint.badgeLabel, undefined)

    // Read exited -> calm (no dot, no badge)
    const readExited = resolveTerminalStatusPresentation(
      { ...baseIdle, processState: 'exited', exitCode: 0, unreadAttention: false },
      'zh-CN',
    )
    assert.equal(readExited.tone, null)
    assert.equal(readExited.badgeLabel, undefined)

    // Unread exited (0 vs non-zero)
    const unreadExitedOk = resolveTerminalStatusPresentation(
      { ...baseIdle, processState: 'exited', exitCode: 0, unreadAttention: true },
      'zh-CN',
    )
    assert.equal(unreadExitedOk.tone, 'done')
    assert.equal(unreadExitedOk.badgeLabel, '已退出')

    const unreadExitedErr = resolveTerminalStatusPresentation(
      { ...baseIdle, processState: 'exited', exitCode: 137, unreadAttention: true },
      'zh-CN',
    )
    assert.equal(unreadExitedErr.tone, 'failed')
    assert.equal(unreadExitedErr.badgeLabel, '已退出')

    // Working, needs_attention, unread done, starting, offline, error
    const working = resolveTerminalStatusPresentation(
      { ...baseIdle, agentSignal: { kind: 'working', source: 'hook', confidence: 'high', updatedAt: 2 } },
      'zh-CN',
    )
    assert.equal(working.tone, 'working')
    assert.equal(working.badgeLabel, '工作中')

    const blocked = resolveTerminalStatusPresentation(
      { ...baseIdle, agentSignal: { kind: 'needs_attention', source: 'hook', confidence: 'high', summary: 'Approve?', updatedAt: 2 } },
      'zh-CN',
    )
    assert.equal(blocked.tone, 'blocked')
    assert.equal(blocked.badgeLabel, '待确认')
    assert.ok(blocked.tooltip.includes('Approve?'))

    const unreadDone = resolveTerminalStatusPresentation(
      { ...baseIdle, unreadAttention: true },
      'zh-CN',
    )
    assert.equal(unreadDone.tone, 'done')
    assert.equal(unreadDone.badgeLabel, '已完成')

    const offline = resolveTerminalStatusPresentation(
      { ...baseIdle, processState: 'offline' },
      'en',
    )
    assert.equal(offline.tone, 'idle')
    assert.equal(offline.badgeLabel, 'Offline')

    const errored = resolveTerminalStatusPresentation(
      { ...baseIdle, processState: 'error', errorMessage: 'tmux crash' },
      'en',
    )
    assert.equal(errored.tone, 'failed')
    assert.equal(errored.badgeLabel, 'Error')
    assert.ok(errored.tooltip.includes('tmux crash'))

    // Mount idle TerminalViewport -> ZERO StatusLight dot and ZERO green "运行中" badge
    const { ctors } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN' })
    const idleTerminal = {
      id: 'term-idle-1',
      nodeId: 'local',
      cwd: '/workspace/app',
      title: 'shell @ app',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: { kind: 'idle_hint' as const, source: 'output_heuristic' as const, confidence: 'low' as const, updatedAt: 0 },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }
    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal: idleTerminal,
        active: true,
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-idle',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
    )
    try {
      assert.ok(mounted.container.querySelector('.term-viewport-bar') === null)
      assert.ok(mounted.container.querySelector('.helmx-status-light') === null)
      const viewportText = mounted.container.textContent ?? ''
      assert.equal(viewportText.includes('运行中'), false)
      assert.equal(viewportText.includes('静默提示'), false)
    } finally {
      await mounted.unmount()
    }
  })

  test('CreateTerminalDrawer hides Model field for shell, loads preset_models & passes model for agy, and refreshes models on click', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = parsePresetsDoc({ items: [] })

    const mounted = await mountInHost(
      React.createElement(CreateTerminalDrawer, {
        open: true,
        inline: true,
        nodes: harness.hostPort.getNodes?.(),
        presets,
        initialNodeId: 'local',
        initialCwd: '/workspace/proj',
        onClose: () => {},
        onCreated: () => {},
      }),
      harness,
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      // Default preset is `shell` (no modelFlag) -> Model picker MUST be hidden
      assert.ok(mounted.container.querySelector('[data-testid="terminal-model-picker"]') === null)
      assert.equal(harness.actionCalls.some((c) => c.actionId === 'preset_models'), false)

      // Switch to `agy` -> Model picker appears and probes `preset_models`
      const agyRow = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Antigravity (agy)'),
      )
      assert.ok(agyRow !== undefined)
      await act(async () => {
        agyRow.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-model-picker"]') !== null)
      assert.ok(mounted.container.querySelector('select') === null)
      assert.ok(
        harness.actionCalls.some(
          (c) =>
            c.actionId === 'preset_models' &&
            (c.input as { presetId?: string; nodeId?: string }).presetId === 'agy',
        ),
      )

      // Click Refresh models button -> sends `refresh: true`
      const refreshBtn = mounted.container.querySelector(
        'button[aria-label="刷新模型列表"]',
      ) as HTMLButtonElement | null
      assert.ok(refreshBtn !== null)
      await act(async () => {
        refreshBtn.click()
        await new Promise((r) => setTimeout(r, 15))
      })
      assert.ok(
        harness.actionCalls.some(
          (c) =>
            c.actionId === 'preset_models' &&
            (c.input as { refresh?: boolean }).refresh === true,
        ),
      )

      // Submit passes selected `model`
      const createBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === '创建',
      )
      assert.ok(createBtn !== undefined)
      await act(async () => {
        createBtn.click()
        await Promise.resolve()
      })
      const createCall = harness.actionCalls.find((c) => c.actionId === 'create')
      assert.ok(createCall !== undefined)
      assert.equal((createCall.input as { model?: string }).model, 'gemini-3-pro')
    } finally {
      await mounted.unmount()
    }
  })

  test('CreateTerminalDrawer & PresetManagerDrawer parse KEY=VALUE env text into create/preset_save payloads, reject malformed lines without submitting, and keep private preset env blank', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = parsePresetsDoc({
      items: [
        {
          id: 'my-agent',
          name: 'My Agent',
          command: 'my-agent',
          env: { B_TAIL: '2', A_URL: 'https://x/?a=1' },
        },
      ],
    })
    const findEnvTextarea = (root: HTMLElement): HTMLTextAreaElement => {
      const el = root.querySelector(
        'textarea[placeholder="KEY=VALUE，每行一条"]',
      ) as HTMLTextAreaElement | null
      assert.ok(el !== null)
      return el
    }
    const setTextarea = async (el: HTMLTextAreaElement, value: string): Promise<void> => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      await act(async () => {
        setter?.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const clickButton = async (root: HTMLElement, label: string): Promise<void> => {
      const btn = [...root.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === label,
      )
      assert.ok(btn !== undefined)
      await act(async () => {
        btn.click()
        await Promise.resolve()
      })
    }
    const countAction = (actionId: string): number =>
      harness.actionCalls.filter((c) => c.actionId === actionId).length

    // 1. Create drawer: blank lines skipped, FIRST `=` splits (value may contain `=`), empty value
    //    kept, duplicate key -> last wins; hint copy warns against secrets.
    const mountedCreate = await mountInHost(
      React.createElement(CreateTerminalDrawer, {
        open: true,
        inline: true,
        nodes: harness.hostPort.getNodes?.(),
        presets,
        initialNodeId: 'local',
        initialCwd: '/workspace/proj',
        onClose: () => {},
        onCreated: () => {},
      }),
      harness,
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      assert.ok((mountedCreate.container.textContent ?? '').includes('仅填写非机密变量'))
      await setTextarea(
        findEnvTextarea(mountedCreate.container),
        '\n  NODE_ENV=production\n\nAPI_URL=https://example.com/a=b\nEMPTY=\nDUP=first\nDUP=second  \n',
      )
      await clickButton(mountedCreate.container, '创建')
      const createCall = harness.actionCalls.find((c) => c.actionId === 'create')
      assert.ok(createCall !== undefined)
      assert.deepEqual((createCall.input as { env?: unknown }).env, {
        NODE_ENV: 'production',
        API_URL: 'https://example.com/a=b',
        EMPTY: '',
        DUP: 'second',
      })
    } finally {
      await mountedCreate.unmount()
    }

    // 2. Create drawer: a line without `=` blocks submission with a line-numbered error; fixing it submits.
    const mountedBadCreate = await mountInHost(
      React.createElement(CreateTerminalDrawer, {
        open: true,
        inline: true,
        nodes: harness.hostPort.getNodes?.(),
        presets,
        initialNodeId: 'local',
        initialCwd: '/workspace/proj',
        onClose: () => {},
        onCreated: () => {},
      }),
      harness,
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      const createCallsBefore = countAction('create')
      await setTextarea(findEnvTextarea(mountedBadCreate.container), 'FOO=bar\nnot an assignment')
      await clickButton(mountedBadCreate.container, '创建')
      assert.equal(countAction('create'), createCallsBefore)
      const errText = mountedBadCreate.container.textContent ?? ''
      assert.ok(errText.includes('环境变量格式错误'))
      assert.ok(errText.includes('第 2 行'))
      assert.ok(errText.includes('not an assignment'))

      await setTextarea(findEnvTextarea(mountedBadCreate.container), 'FOO=bar\nBAZ=qux')
      await clickButton(mountedBadCreate.container, '创建')
      const fixedCreate = harness.actionCalls.filter((c) => c.actionId === 'create').at(-1)
      assert.ok(fixedCreate !== undefined)
      assert.deepEqual((fixedCreate.input as { env?: unknown }).env, { FOO: 'bar', BAZ: 'qux' })
      assert.equal((mountedBadCreate.container.textContent ?? '').includes('环境变量格式错误'), false)
    } finally {
      await mountedBadCreate.unmount()
    }

    // 3. Preset editor: existing preset env back-fills key-sorted text; saving sends parsed `env`.
    const mountedPresets = await mountInHost(
      React.createElement(PresetManagerDrawer, {
        open: true,
        inline: true,
        presets,
        onClose: () => {},
      }),
      harness,
    )
    try {
      const presetRow = [...mountedPresets.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('My Agent'),
      )
      assert.ok(presetRow !== undefined)
      await act(async () => {
        presetRow.click()
      })
      // Public preset DTOs never carry private launch environment values.
      assert.equal(findEnvTextarea(mountedPresets.container).value, '')

      await setTextarea(
        findEnvTextarea(mountedPresets.container),
        'A_URL=https://x/?a=1\nB_TAIL=2\nNEW=x=y',
      )
      await clickButton(mountedPresets.container, '保存')
      const editSave = harness.actionCalls.find((c) => c.actionId === 'preset_save')
      assert.ok(editSave !== undefined)
      assert.equal((editSave.input as { id?: string }).id, 'my-agent')
      assert.deepEqual((editSave.input as { env?: unknown }).env, {
        A_URL: 'https://x/?a=1',
        B_TAIL: '2',
        NEW: 'x=y',
      })

      // 4. New preset: empty key (`=value`) blocks save with a line-numbered error; fixing it saves `env`.
      const saveCallsBefore = countAction('preset_save')
      await clickButton(mountedPresets.container, '新增预设')
      const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
      const idInput = mountedPresets.container.querySelector(
        'input[placeholder="my-cli"]',
      ) as HTMLInputElement | null
      const nameInput = mountedPresets.container.querySelector(
        'input[placeholder="My CLI Agent"]',
      ) as HTMLInputElement | null
      assert.ok(idInput !== null && nameInput !== null)
      await act(async () => {
        inputSetter?.call(idInput, 'tool-x')
        idInput.dispatchEvent(new Event('input', { bubbles: true }))
        inputSetter?.call(nameInput, 'Tool X')
        nameInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await setTextarea(findEnvTextarea(mountedPresets.container), '=value\nOK=1')
      await clickButton(mountedPresets.container, '保存')
      assert.equal(countAction('preset_save'), saveCallsBefore)
      const presetErrText = mountedPresets.container.textContent ?? ''
      assert.ok(presetErrText.includes('环境变量格式错误'))
      assert.ok(presetErrText.includes('第 1 行'))

      await setTextarea(findEnvTextarea(mountedPresets.container), 'OK=1')
      await clickButton(mountedPresets.container, '保存')
      const newSave = harness.actionCalls.filter((c) => c.actionId === 'preset_save').at(-1)
      assert.ok(newSave !== undefined)
      assert.equal((newSave.input as { id?: string }).id, 'tool-x')
      assert.deepEqual((newSave.input as { env?: unknown }).env, { OK: '1' })
      assert.equal(EMOJI_RE.test(mountedPresets.container.textContent ?? ''), false)
    } finally {
      await mountedPresets.unmount()
    }
  })

  test('PresetManagerDrawer back-fills and submits workingPatterns alongside blockedPatterns', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = parsePresetsDoc({
      items: [
        {
          id: 'opencode',
          name: 'OpenCode',
          statusStrategy: 'agent-heuristic',
          blockedPatterns: ['Permission required'],
          workingPatterns: ['ctrl+c to interrupt'],
        },
      ],
    })
    const openCodePreset = presets.find((p) => p.id === 'opencode')
    assert.deepEqual(openCodePreset?.workingPatterns, ['ctrl+c to interrupt'])

    const mounted = await mountInHost(
      <PresetManagerDrawer open inline presets={presets} onClose={() => undefined} />,
      harness,
    )
    try {
      const row = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('OpenCode'),
      )
      assert.ok(row !== undefined)
      await act(async () => {
        row.click()
      })
      const workingTextarea = mounted.container.querySelector(
        'textarea[placeholder="esc to interrupt"]',
      ) as HTMLTextAreaElement | null
      assert.ok(workingTextarea !== null)
      assert.equal(workingTextarea.value, 'ctrl+c to interrupt')

      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set
      await act(async () => {
        setter?.call(workingTextarea, 'ctrl+c to interrupt\nagents active')
        workingTextarea.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const saveBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === '保存',
      )
      assert.ok(saveBtn !== undefined)
      await act(async () => {
        saveBtn.click()
      })

      const saveCall = harness.actionCalls.find((c) => c.actionId === 'preset_save')
      assert.ok(saveCall !== undefined)
      assert.deepEqual((saveCall.input as { workingPatterns?: unknown }).workingPatterns, [
        'ctrl+c to interrupt',
        'agents active',
      ])
    } finally {
      await mounted.unmount()
    }
  })

  test('PresetManagerDrawer back-fills static models as `id | label` lines after Default Model, submits parsed models in typed order, and blocks saving on an empty-id line with a line-numbered error', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const presets = parsePresetsDoc({
      items: [
        {
          id: 'p1',
          name: 'P1',
          modelFlag: '--model',
          models: [
            { id: 'm1', label: 'm1' },
            { id: 'm2', label: 'Model | Two' },
          ],
        },
      ],
    })
    const findModelsTextarea = (root: HTMLElement): HTMLTextAreaElement => {
      const el = root.querySelector('textarea[placeholder="model-id | 显示名"]') as HTMLTextAreaElement | null
      assert.ok(el !== null)
      return el
    }
    const setTextarea = async (el: HTMLTextAreaElement, value: string): Promise<void> => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      await act(async () => {
        setter?.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const clickButton = async (root: HTMLElement, label: string): Promise<void> => {
      const btn = [...root.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === label,
      )
      assert.ok(btn !== undefined)
      await act(async () => {
        btn.click()
        await Promise.resolve()
      })
    }
    const presetSaveCalls = () => harness.actionCalls.filter((c) => c.actionId === 'preset_save')

    const mounted = await mountInHost(
      React.createElement(PresetManagerDrawer, {
        open: true,
        inline: true,
        presets,
        onClose: () => {},
      }),
      harness,
    )
    // A successful save clears the draft, so the list row must be re-queried before each edit.
    const openPresetEditor = async (): Promise<void> => {
      const row = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('P1'),
      )
      assert.ok(row !== undefined)
      await act(async () => {
        row.click()
      })
    }
    try {
      await openPresetEditor()

      // 1. Back-fill: label === id collapses to the bare id; a label containing `|` survives; server order kept.
      const modelsTextarea = findModelsTextarea(mounted.container)
      assert.ok(modelsTextarea.value === 'm1\nm2 | Model | Two')
      assert.ok((mounted.container.textContent ?? '').includes('需填写「模型参数名」后才生效'))
      // The field sits right after the Default Model input.
      const defaultModelInput = mounted.container.querySelector('input[placeholder="gemini-3-pro"]')
      assert.ok(defaultModelInput !== null)
      assert.ok(
        (defaultModelInput.compareDocumentPosition(modelsTextarea) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      )

      // 2. Edits submit in typed order: renamed label, bare id (label falls back to id), blank line skipped.
      await setTextarea(modelsTextarea, 'm2 | Renamed\nm3\n\nm1 | m1')
      await clickButton(mounted.container, '保存')
      const editedSave = presetSaveCalls().at(-1)
      assert.ok(editedSave !== undefined)
      assert.equal((editedSave.input as { id?: string }).id, 'p1')
      assert.deepEqual((editedSave.input as { models?: unknown }).models, [
        { id: 'm2', label: 'Renamed' },
        { id: 'm3', label: 'm3' },
        { id: 'm1', label: 'm1' },
      ])

      // 3. An empty-id line (`| label`) blocks saving with a line-numbered error; fixing it submits.
      await openPresetEditor()
      const reopenedTextarea = findModelsTextarea(mounted.container)
      const savesBefore = presetSaveCalls().length
      await setTextarea(reopenedTextarea, 'm1\n| label')
      await clickButton(mounted.container, '保存')
      assert.equal(presetSaveCalls().length, savesBefore)
      const presetErrText = mounted.container.textContent ?? ''
      assert.ok(presetErrText.includes('模型列表格式错误'))
      assert.ok(presetErrText.includes('(第 2 行): | label'))

      await setTextarea(reopenedTextarea, 'm1 | One')
      await clickButton(mounted.container, '保存')
      const fixedSave = presetSaveCalls().at(-1)
      assert.ok(fixedSave !== undefined)
      assert.deepEqual((fixedSave.input as { models?: unknown }).models, [{ id: 'm1', label: 'One' }])
      assert.equal((mounted.container.textContent ?? '').includes('模型列表格式错误'), false)

      // 4. Clearing the list omits `models` entirely so a full-overwrite `preset_save` drops it.
      await openPresetEditor()
      await setTextarea(findModelsTextarea(mounted.container), '')
      await clickButton(mounted.container, '保存')
      const clearedSave = presetSaveCalls().at(-1)
      assert.ok(clearedSave !== undefined)
      assert.equal('models' in (clearedSave.input as object), false)
      assert.equal(EMOJI_RE.test(mounted.container.textContent ?? ''), false)
    } finally {
      await mounted.unmount()
    }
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

    const remoteTerminal = {
      id: 'term-remote-1',
      nodeId: 'gpu-1',
      cwd: '/srv/app',
      title: 'dev-server',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: { kind: 'unknown' as const, source: 'none' as const, confidence: 'low' as const, updatedAt: 0 },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }

    // 1. Remote node + builtin:port-forward active -> Port Forward button shown & calls cross-plugin create
    const harnessActive = createHarness({
      locale: 'zh-CN',
      plugins: [{ id: 'builtin:port-forward', enabled: true, status: 'active' } as PluginSummary],
    })
    const mountedActive = await mountInHost(
      React.createElement(UrlExtractorDrawer, {
        open: true,
        inline: true,
        terminal: remoteTerminal,
        urls: extracted,
        onClose: () => {},
      }),
      harnessActive,
    )
    try {
      assert.ok(mountedActive.container.querySelector('[data-testid="terminal-url-drawer"]') !== null)
      const pfBtns = [...mountedActive.container.querySelectorAll('button')].filter((b) =>
        (b.textContent ?? '').includes('一键端口转发'),
      )
      assert.equal(pfBtns.length, 2) // 8080 and 5173 (not example.com)
      await act(async () => {
        pfBtns[0]!.click()
        await Promise.resolve()
      })
      const pfCall = harnessActive.actionCalls.find(
        (c) => c.pluginId === 'builtin:port-forward' && c.actionId === 'create',
      )
      assert.ok(pfCall !== undefined)
      assert.equal((pfCall.input as { nodeId?: string; targetPort?: number }).nodeId, 'gpu-1')
      assert.equal((pfCall.input as { listenPort?: number }).listenPort, 8080)
    } finally {
      await mountedActive.unmount()
    }

    // 2. Remote node + builtin:port-forward disabled -> Port Forward button hidden cleanly
    const harnessDisabled = createHarness({
      locale: 'zh-CN',
      plugins: [{ id: 'builtin:port-forward', enabled: false, status: 'disabled' } as PluginSummary],
    })
    const mountedDisabled = await mountInHost(
      React.createElement(UrlExtractorDrawer, {
        open: true,
        inline: true,
        terminal: remoteTerminal,
        urls: extracted,
        onClose: () => {},
      }),
      harnessDisabled,
    )
    try {
      const pfBtns = [...mountedDisabled.container.querySelectorAll('button')].filter((b) =>
        (b.textContent ?? '').includes('一键端口转发'),
      )
      assert.equal(pfBtns.length, 0)
    } finally {
      await mountedDisabled.unmount()
    }

    // 3. Local node + builtin:port-forward active -> Port Forward button hidden cleanly
    const mountedLocal = await mountInHost(
      React.createElement(UrlExtractorDrawer, {
        open: true,
        inline: true,
        terminal: { ...remoteTerminal, nodeId: 'local' },
        urls: extracted,
        onClose: () => {},
      }),
      harnessActive,
    )
    try {
      const pfBtns = [...mountedLocal.container.querySelectorAll('button')].filter((b) =>
        (b.textContent ?? '').includes('一键端口转发'),
      )
      assert.equal(pfBtns.length, 0)
    } finally {
      await mountedLocal.unmount()
    }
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

    // 3. OSC 52 decoder: accepts write, rejects '?' query
    assert.equal(decodeOsc52Payload('c;aGVsbG8='), 'hello')
    assert.equal(decodeOsc52Payload('c;?'), null)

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
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [
            {
              id: 'term-local-1',
              nodeId: 'local',
              cwd: '/workspace/proj',
              title: 'shell · proj',
              presetId: 'shell',
              generation: 1,
              createdAt: 1000,
              desiredState: 'open',
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: { items: [] },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })
    const mounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-local-1' },
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-no-changes',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
      { multiDocHosted: true, active: true },
    )
    try {
      const splitBtn = mounted.container.querySelector('[data-testid="terminal-split-changes-btn"]')
      assert.ok(splitBtn === null)
    } finally {
      await mounted.unmount()
    }
  })

  test('TerminalWorkspaceScreen renders single unified 46px topbar (no .term-viewport-bar, no node·cwd in .pane-actions), floating desktop SendBox, ... menu actions, typed Screen tabStatusTone, and mobile-only New Terminal as the first ... menu item', async () => {
    const { ctors } = createFakeXtermCtors()
    const tabMetaUpdates: ScreenTabMetaUpdate[] = []
    const harness = createHarness({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [
            {
              id: 'term-wired-1',
              nodeId: 'local',
              cwd: '/workspace/helmx',
              title: 'agy · helmx',
              presetId: 'agy',
              generation: 1,
              createdAt: 1000,
              desiredState: 'open',
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          attentionCount: 1,
          attentionTone: 'warn',
          hasWorking: false,
          items: [
            {
              id: 'term-wired-1',
              processState: 'running',
              signalKind: 'needs_attention',
              unreadAttention: true,
              attachedClients: 1,
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })

    ensureHappyDom({ react: React })
    const hostActionsSlot = document.createElement('div')
    hostActionsSlot.className = 'pane-actions'
    document.body.appendChild(hostActionsSlot)

    const mounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-wired-1' },
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-wired',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
      {
        hosted: true,
        headerActionsSlot: hostActionsSlot,
        multiDocHosted: true,
        active: true,
        onTabMetaChange: (meta) => tabMetaUpdates.push(meta),
      },
    )

    try {
      // 1. Dynamic tabTitle / tabIcon / tabTooltip pushed to host tab (status lights are projected declaratively via workspaceTabs.itemStatus)
      assert.ok(tabMetaUpdates.some((m) => m.title === 'agy · helmx'))
      assert.ok(tabMetaUpdates.every((m) => m.statusTone === undefined))

      // 2. Single unified topbar: ZERO `.term-viewport-bar` and ZERO `node · cwd` inside `.pane-actions`
      assert.ok(mounted.container.querySelector('.term-viewport-bar') === null)
      assert.equal((hostActionsSlot.textContent ?? '').includes('/workspace/helmx'), false)
      assert.equal((hostActionsSlot.textContent ?? '').includes('local ·'), false)

      // 2b. Standalone primary "New Terminal" button carries .term-topbar-new-terminal-btn (the
      // <= 680px CSS decluttering hook that hides it on mobile in favour of the first `...` menu item).
      const topbarNewTerminal = hostActionsSlot.querySelector(
        '[data-testid="terminal-topbar-new-terminal"]',
      )
      assert.ok(topbarNewTerminal !== null)
      assert.ok(topbarNewTerminal.classList.contains('term-topbar-new-terminal-btn'))
      assert.ok((topbarNewTerminal.textContent ?? '').includes('New Terminal'))

      // 3. Desktop SendBox toggle opens zero-reflow floating Composer-grade SendBox inside canvas, and Escape closes it
      const sendBoxToggle = hostActionsSlot.querySelector(
        '[data-testid="terminal-desktop-sendbox-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(sendBoxToggle !== null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await act(async () => {
        sendBoxToggle.click()
      })
      const sendBoxEl = mounted.container.querySelector('[data-testid="terminal-sendbox"]')
      assert.ok(sendBoxEl !== null)
      assert.equal(sendBoxEl.getAttribute('data-mode'), 'desktop')
      assert.ok(sendBoxEl.classList.contains('term-sendbox-root--desktop'))
      assert.ok(sendBoxEl.querySelector('.term-sendbox-card') !== null)
      assert.ok(sendBoxEl.querySelector('.term-sendbox-row') !== null)
      assert.ok(sendBoxEl.querySelector('.term-sendbox-footer') === null)
      assert.ok(sendBoxEl.querySelector('[data-testid="terminal-sendbox-at-btn"]') === null)
      assert.ok(sendBoxEl.querySelector('[data-testid="terminal-sendbox-split-send"]') !== null)
      assert.ok(sendBoxEl.querySelector('[data-testid="terminal-sendbox-send"]') !== null)
      assert.ok(sendBoxEl.querySelector('[data-testid="terminal-sendbox-send-menu"]') !== null)

      const sendBoxInput = sendBoxEl.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement
      await act(async () => {
        sendBoxInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)

      // 4. Open `...` DropdownMenu -> verify metadata + all consolidated actions
      const openMoreMenu = async (): Promise<Element> => {
        const trigger = hostActionsSlot.querySelector(
          '[data-testid="terminal-more-menu-trigger"]',
        ) as HTMLButtonElement | null
        assert.ok(trigger !== null)
        await act(async () => {
          trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        })
        const menu = document.body.querySelector('[data-testid="terminal-more-menu"]')
        assert.ok(menu !== null)
        return menu
      }

      const menu = await openMoreMenu()
      const menuText = menu.textContent ?? ''
      // `...` menu holds actions only: `node · cwd` / status metadata lives in the clickable
      // topbar title detail popover (TerminalTitlePopover), never as a menu header.
      assert.ok(!menuText.includes('local · /workspace/helmx'))
      assert.ok(menu.querySelector('.helmx-dropdown-label') === null)
      assert.ok(menuText.includes('Find'))
      assert.ok(menuText.includes('Links'))
      assert.ok(menuText.includes('Select Text'))
      assert.ok(menuText.includes('Rename'))
      assert.ok(menuText.includes('Clear Screen'))
      assert.ok(!menuText.includes('Increase Font Size'))
      assert.ok(!menuText.includes('Decrease Font Size'))
      assert.ok(menuText.includes('Redraw'))
      assert.ok(menuText.includes('Manage Presets'))
      assert.ok(menuText.includes('Show Bottom Keybar'))
      assert.ok(menuText.includes('Restart'))
      assert.ok(menuText.includes('Close Terminal'))

      // Select "Links" -> opens UrlExtractorDrawer
      const linksItem = [...menu.querySelectorAll('[role="menuitem"]')].find((el) =>
        (el.textContent ?? '').includes('Links'),
      ) as HTMLElement | undefined
      assert.ok(linksItem !== undefined)
      await act(async () => {
        linksItem.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-url-drawer"]') !== null)

      // Open menu again & select "Show Bottom Keybar" -> toggles keybar visibility to `show`
      const menu2 = await openMoreMenu()
      const keybarItem = [...menu2.querySelectorAll('[role="menuitem"]')].find((el) =>
        (el.textContent ?? '').includes('Show Bottom Keybar'),
      ) as HTMLElement | undefined
      assert.ok(keybarItem !== undefined)
      await act(async () => {
        keybarItem.click()
      })
      const mobileRoot = mounted.container.querySelector('[data-testid="terminal-mobile-controls"]')
      assert.equal(mobileRoot?.getAttribute('data-visibility'), 'show')

      // 5. `...` menu lists "New Terminal" as its FIRST item (mobile-only counterpart of the topbar
      // button via CSS); selecting it opens the right-side CreateTerminalDrawer.
      assert.ok(mounted.container.querySelector('.cwd-picker-row') === null)
      const menu3 = await openMoreMenu()
      const firstMenuItem = menu3.querySelector('[role="menuitem"]')
      assert.ok(firstMenuItem?.getAttribute('data-testid') === 'terminal-menu-new-terminal')
      assert.ok((firstMenuItem.textContent ?? '').includes('New Terminal'))
      await act(async () => {
        firstMenuItem.click()
      })
      assert.ok(mounted.container.querySelector('.cwd-picker-row') !== null)
    } finally {
      await mounted.unmount()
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
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [
            {
              id: 'term-light-1',
              nodeId: 'local',
              cwd: '/workspace/helmx',
              title: 'agy · helmx',
              presetId: 'agy',
              generation: 1,
              createdAt: 1000,
              desiredState: 'open',
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: { items: [] },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })

    const mounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-light-1' },
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-light',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      screenHarness,
      { multiDocHosted: true, active: true },
    )

    try {
      const vp = mounted.container.querySelector('[data-testid="terminal-viewport"]')
      assert.ok(vp !== null)
      assert.equal(vp.getAttribute('data-canvas-theme'), 'light')
      const liveTerm = tracker.terminals[tracker.terminals.length - 1]!
      assert.equal(liveTerm.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
      assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) > 0.85)

      const clickThemeMenuItem = async (expectedLabelBeforeClick: string): Promise<void> => {
        const trigger = mounted.container.querySelector(
          '[data-testid="terminal-more-menu-trigger"]',
        ) as HTMLButtonElement | null
        assert.ok(trigger !== null)
        await act(async () => {
          trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        })
        const item = mounted.container.querySelector(
          '[data-testid="terminal-menu-theme-mode"]',
        ) as HTMLElement | null
        assert.ok(item !== null, 'terminal-menu-theme-mode item must be present in ... menu')
        assert.ok(
          (item.textContent ?? '').includes(expectedLabelBeforeClick),
          `expected menu item to include "${expectedLabelBeforeClick}", got "${item.textContent ?? ''}"`,
        )
        await act(async () => {
          item.click()
        })
        // Radix FocusScope hands focus back to the trigger from a deferred `setTimeout(0)` that
        // `act` never flushes. If that `focusin` lands inside the *next* act, the freshly re-opened
        // menu treats it as focus-outside and dismisses itself, so the next item lookup finds
        // nothing. Settle the focus hand-back (an a11y invariant of the dropdown) before re-opening.
        await waitFor(() => document.activeElement === trigger, {
          message: '... menu must return focus to its trigger after an item closes it',
        })
      }

      // follow -> light (effective stays light)
      await clickThemeMenuItem('跟随界面')
      assert.equal(vp.getAttribute('data-canvas-theme'), 'light')
      assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) > 0.85)

      // light -> dark (overrides light host shell to dark terminal canvas)
      await clickThemeMenuItem('浅色')
      assert.equal(vp.getAttribute('data-canvas-theme'), 'dark')
      assert.equal(liveTerm.options['minimumContrastRatio'], 1)
      assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) < 0.05)

      // dark -> follow (returns to light canvas matching light host shell)
      await clickThemeMenuItem('深色')
      assert.equal(vp.getAttribute('data-canvas-theme'), 'light')
      assert.equal(liveTerm.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)
      assert.ok(relativeLuminance((liveTerm.options['theme'] as { background?: string }).background) > 0.85)
    } finally {
      await mounted.unmount()
    }
  })

  test('XtermManager holds mobile same-width height-only ResizeObserver events for 180ms, debounces remote resizes, keeps single-lease WebGL warm across non-terminal switches until preempted, and sets rescaleOverlappingGlyphs', async () => {
    assert.equal(MOBILE_HEIGHT_SETTLE_MS, 180)
    assert.equal(REMOTE_REPORT_DEBOUNCE_MS, 150)

    ensureHappyDom({ react: React })
    const { ctors, tracker } = createFakeXtermCtors()
    const resizeEvents: Array<{ cols: number; rows: number }> = []
    let roCallback: ((entries: Array<{ contentRect: { width: number; height: number } }>) => void) | null = null

    class MobileTestResizeObserver {
      constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
        roCallback = cb
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    ;(globalThis as Record<string, unknown>).ResizeObserver = MobileTestResizeObserver

    // Custom FitAddon that adjusts rows proportionally to container height so resize changes are observable
    let rect = { width: 390, height: 700 }
    class DynamicFitAddon {
      private term: FakeTerminal | null = null
      activate(term: FakeTerminal): void {
        this.term = term
      }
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
    el.getBoundingClientRect = () =>
      ({ ...rect, top: 0, left: 0, right: rect.width, bottom: rect.height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    const mgr = new XtermManager({
      leaseId: 'term-mobile-guard',
      fontSize: 13,
      active: true,
      isMobile: () => true,
      mobileHeightSettleMs: 35,
      resizeDebounceMs: 15,
      onResize: (cols, rows) => resizeEvents.push({ cols, rows }),
      ctors: dynCtors,
    })

    try {
      mgr.mount(el)
      const fakeTerm = tracker.terminals[tracker.terminals.length - 1]!
      assert.equal(fakeTerm.options['rescaleOverlappingGlyphs'], true)
      assert.equal(resizeEvents.length, 1)
      assert.deepEqual(resizeEvents[0], { cols: 48, rows: 35 })

      // 1. Pixel-idempotent fitIfVisible skips redundant fit when container dimensions are unchanged
      const fitsAfterMount = tracker.fits
      assert.equal(mgr.fitIfVisible(false), false)
      assert.equal(tracker.fits, fitsAfterMount)

      // 2. Mobile same-width height-only ResizeObserver event (keyboard opening animation frame)
      //    is held for settle window; engaging setFitFrozen(true) during that window cancels it with ZERO onResize!
      rect = { width: 390, height: 420 }
      roCallback?.([{ contentRect: { width: 390, height: 420 } }])
      await new Promise((r) => setTimeout(r, 12))
      assert.equal(tracker.fits, fitsAfterMount)
      assert.equal(resizeEvents.length, 1)

      mgr.setFitFrozen(true)
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(tracker.fits, fitsAfterMount)
      assert.equal(resizeEvents.length, 1)

      // Keyboard closes back to original 390x700 -> unfreeze waits past settle window and repaints cleanly with ZERO tmux shrink
      rect = { width: 390, height: 700 }
      const refreshesBefore = fakeTerm.refreshCount
      mgr.setFitFrozen(false)
      assert.ok(fakeTerm.refreshCount > refreshesBefore)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(resizeEvents.length, 1)

      // 3. Same-width height-only change that stays unfrozen past settle window (e.g. address bar settled)
      //    commits a single clean fit + refresh!
      rect = { width: 390, height: 640 }
      roCallback?.([{ contentRect: { width: 390, height: 640 } }])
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

    const makeTouchEvent = (
      type: string,
      touches: Array<{ clientX: number; clientY: number }>,
      changedTouches = touches,
    ): TouchEvent => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
      Object.defineProperty(ev, 'touches', {
        value: touches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      Object.defineProperty(ev, 'changedTouches', {
        value: changedTouches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      return ev
    }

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

    const makeTouchEvent = (
      type: string,
      touches: Array<{ clientX: number; clientY: number }>,
      changedTouches = touches,
    ): TouchEvent => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
      Object.defineProperty(ev, 'touches', {
        value: touches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      Object.defineProperty(ev, 'changedTouches', {
        value: changedTouches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      return ev
    }

    // 1. resolveTouchSelectionModifiers matches @xterm/xterm platform & mouse-reporting predicates
    const modContainer = document.createElement('div')
    const xtermRoot = document.createElement('div')
    xtermRoot.className = 'terminal xterm'
    modContainer.appendChild(xtermRoot)
    document.body.appendChild(modContainer)

    try {
      // Normal shell (no .enable-mouse-events) -> neither modifier (avoids _handleIncrementalClick)
      assert.deepEqual(resolveTouchSelectionModifiers(modContainer, 'iPhone'), {
        shiftKey: false,
        altKey: false,
      })
      assert.deepEqual(resolveTouchSelectionModifiers(modContainer, 'MacIntel'), {
        shiftKey: false,
        altKey: false,
      })

      // Mouse-reporting TUI (.xterm.enable-mouse-events) -> shiftKey on non-Mac, altKey on Mac
      xtermRoot.classList.add('enable-mouse-events')
      assert.deepEqual(resolveTouchSelectionModifiers(modContainer, 'iPhone'), {
        shiftKey: true,
        altKey: false,
      })
      assert.deepEqual(resolveTouchSelectionModifiers(modContainer, 'Linux armv8l'), {
        shiftKey: true,
        altKey: false,
      })
      assert.deepEqual(resolveTouchSelectionModifiers(modContainer, 'Win32'), {
        shiftKey: true,
        altKey: false,
      })
      assert.deepEqual(resolveTouchSelectionModifiers(modContainer, 'MacIntel'), {
        shiftKey: false,
        altKey: true,
      })
      assert.deepEqual(resolveTouchSelectionModifiers(modContainer, 'Macintosh'), {
        shiftKey: false,
        altKey: true,
      })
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

    // 5. TerminalViewport integration: long-press synchronously locks textarea BEFORE mousedown,
    //    renders floating selection hint pill + .term-touch-selecting class, blocks click focus,
    //    and restores textarea lock on touchend.
    const vpSockets: FakeWebSocket[] = []
    const vpSetup = createFakeXtermCtors()
    const vpHarness = createHarness({ locale: 'zh-CN', theme: 'dark' })
    const vpTerminal = {
      id: 'term-touch-select-vp',
      nodeId: 'local',
      cwd: '/workspace/app',
      title: 'tui @ mobile',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'unknown' as const,
        source: 'none' as const,
        confidence: 'low' as const,
        updatedAt: 0,
      },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }
    setLongPressMsForTest(30)
    const mountedVp = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal: vpTerminal,
        active: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-touch-vp',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            vpSockets.push(ws)
            return ws
          },
        },
        xtermCtors: vpSetup.ctors,
      }),
      vpHarness,
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      const liveTerm = vpSetup.tracker.terminals[vpSetup.tracker.terminals.length - 1]!
      const helper = liveTerm.textarea!
      const xtermHost = mountedVp.container.querySelector(
        '[data-testid="terminal-xterm-container"]',
      ) as HTMLElement
      const screenEl = xtermHost.querySelector('.xterm-screen') as HTMLElement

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
      const hintPill = mountedVp.container.querySelector(
        '[data-testid="terminal-touch-selecting-indicator"]',
      )
      assert.ok(hintPill !== null)
      assert.ok((hintPill.textContent ?? '').includes('拖动划选，松手自动复制'))

      // Clicking container mid-selection MUST NOT call xterm focus()
      const focusBefore = liveTerm.focusCount
      await act(async () => {
        xtermHost.click()
      })
      assert.equal(liveTerm.focusCount, focusBefore)

      // Lifting finger ends touch-selection, hides hint pill, and restores textarea unlock
      await act(async () => {
        screenEl.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 120, clientY: 160 }]))
      })
      assert.equal(xtermHost.classList.contains('term-touch-selecting'), false)
      assert.ok(
        mountedVp.container.querySelector('[data-testid="terminal-touch-selecting-indicator"]') ===
          null,
      )
      assert.equal(helper.readOnly, false)
      assert.equal(helper.inputMode, 'text')
    } finally {
      setLongPressMsForTest(undefined)
      await mountedVp.unmount()
    }
  })

  test('TerminalViewport shows mobile link confirmation pill (Open/Copy/Port Forward/Dismiss), scroll-to-bottom unread line counter, and TextSelectionOverlay Extract Links button', async () => {
    ensureHappyDom({ react: React })
    const origInnerWidth = window.innerWidth
    const origMatchMedia = window.matchMedia
    const origOpen = window.open
    const openedUrls: Array<{ url: string; target?: string; features?: string }> = []

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    window.matchMedia = ((query: string) =>
      ({
        matches: query.includes('860px') || query.includes('coarse'),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      openedUrls.push({ url: String(url ?? ''), target, features })
      return null
    }) as typeof window.open

    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN' })
    const controllerRef = React.createRef<TerminalViewportController | null>()

    const remoteTerm = {
      id: 'term-remote-mobile',
      nodeId: 'gpu-1',
      cwd: '/workspace/app',
      title: 'dev-server',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: { kind: 'unknown' as const, source: 'none' as const, confidence: 'low' as const, updatedAt: 0 },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }

    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal: remoteTerm,
        active: true,
        inlineDrawer: true,
        controllerRef,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-mobile',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      const fakeTerm = tracker.terminals[tracker.terminals.length - 1]!
      fakeTerm.bufferLines.length = 0
      fakeTerm.bufferLines.push({
        text: 'Local server ready at http://localhost:5173/dashboard',
        isWrapped: false,
      })

      // 1. Mobile link tap activates confirmation pill WITHOUT immediately calling window.open
      assert.ok(fakeTerm.linkProviders.length > 0)
      let detectedLinks: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> = []
      fakeTerm.linkProviders[0]!.provideLinks(1, (links) => {
        detectedLinks = links ?? []
      })
      assert.equal(detectedLinks.length, 1)
      assert.equal(detectedLinks[0]!.text, 'http://localhost:5173/dashboard')

      await act(async () => {
        detectedLinks[0]!.activate(new MouseEvent('click'), detectedLinks[0]!.text)
      })
      assert.equal(openedUrls.length, 0)

      const linkPill = mounted.container.querySelector('[data-testid="terminal-mobile-link-pill"]')
      assert.ok(linkPill !== null)
      const pillText = linkPill.textContent ?? ''
      assert.ok(pillText.includes('http://localhost:5173/dashboard'))
      assert.ok(pillText.includes('复制'))
      assert.ok(pillText.includes('端口映射'))
      assert.ok(pillText.includes('打开'))

      // Clicking "端口映射" creates a port-forward rule on remote node gpu-1:5173
      const forwardBtn = [...linkPill.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('端口映射'),
      ) as HTMLButtonElement | undefined
      assert.ok(forwardBtn !== undefined)
      await act(async () => {
        forwardBtn.click()
        await Promise.resolve()
      })
      const pfCall = harness.actionCalls.find(
        (c) => c.pluginId === 'builtin:port-forward' && c.actionId === 'create',
      )
      assert.ok(pfCall !== undefined)
      assert.deepEqual(pfCall.input, {
        nodeId: 'gpu-1',
        listenPort: 5173,
        targetPort: 5173,
        name: 'dev-server :5173',
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-link-pill"]') === null)

      // Re-open pill and click "打开" -> calls window.open and dismisses pill
      await act(async () => {
        detectedLinks[0]!.activate(new MouseEvent('click'), detectedLinks[0]!.text)
      })
      const linkPill2 = mounted.container.querySelector('[data-testid="terminal-mobile-link-pill"]')
      assert.ok(linkPill2 !== null)
      const openBtn = [...linkPill2.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('打开'),
      ) as HTMLButtonElement | undefined
      assert.ok(openBtn !== undefined)
      await act(async () => {
        openBtn.click()
      })
      assert.equal(openedUrls.length, 1)
      assert.equal(openedUrls[0]!.url, 'http://localhost:5173/dashboard')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-link-pill"]') === null)

      // Re-open pill and press Escape -> dismisses pill
      await act(async () => {
        detectedLinks[0]!.activate(new MouseEvent('click'), detectedLinks[0]!.text)
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-link-pill"]') !== null)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-link-pill"]') === null)

      // 2. Scroll-to-bottom pill shows unread new-lines count while scrolled up and resets on click
      fakeTerm.buffer.active.baseY = 20
      fakeTerm.buffer.active.viewportY = 5
      await act(async () => {
        fakeTerm.emitScroll()
      })
      const scrollPill1 = mounted.container.querySelector(
        '[data-testid="terminal-scroll-bottom-pill"]',
      ) as HTMLButtonElement | null
      assert.ok(scrollPill1 !== null)
      assert.ok((scrollPill1.textContent ?? '').includes('回到底部'))
      assert.equal((scrollPill1.textContent ?? '').includes('新输出'), false)

      fakeTerm.buffer.active.baseY = 27
      await act(async () => {
        fakeTerm.emitWriteParsed()
      })
      assert.ok((scrollPill1.textContent ?? '').includes('回到底部 (7 条新输出)'))

      await act(async () => {
        scrollPill1.click()
      })
      assert.equal(fakeTerm.scrollBottomCount, 1)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-scroll-bottom-pill"]') === null)

      // 3. TextSelectionOverlay "提取链接" button exits select mode and opens UrlExtractorDrawer directly
      await act(async () => {
        controllerRef.current?.openSelectMode()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-select-overlay"]') !== null)
      const extractBtn = mounted.container.querySelector(
        '[data-testid="terminal-select-extract-links-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(extractBtn !== null)
      assert.ok((extractBtn.textContent ?? '').includes('提取链接'))
      await act(async () => {
        extractBtn.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-select-overlay"]') === null)
      const urlDrawer = mounted.container.querySelector('[data-testid="terminal-url-drawer"]')
      assert.ok(urlDrawer !== null)
      assert.ok((urlDrawer.textContent ?? '').includes('http://localhost:5173/dashboard'))
    } finally {
      await mounted.unmount()
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth })
      window.matchMedia = origMatchMedia
      window.open = origOpen
    }
  })

  test('TerminalOverviewStage hydrates via list action, sorts by max(recentOpenedAt, lastActivityAt, createdAt), prevents duplicate SearchBox when sidebarHosted, and supports SelectCard actions & click-to-open', async () => {
    const { ctors } = createFakeXtermCtors()
    const sessionsDoc = {
      items: [
        {
          id: 'term-old',
          nodeId: 'local',
          cwd: '/workspace/legacy',
          title: 'legacy-shell',
          presetId: 'shell',
          generation: 1,
          createdAt: 1000,
          desiredState: 'open',
        },
        {
          id: 'term-active',
          nodeId: 'gpu-1',
          cwd: '/workspace/helmx',
          title: 'agy · helmx',
          presetId: 'agy',
          model: 'gemini-4-neon-high',
          generation: 1,
          createdAt: 1500,
          desiredState: 'open',
        },
        {
          id: 'term-recent-open',
          nodeId: 'local',
          cwd: '/workspace/docs',
          title: 'docs-claude',
          presetId: 'claude',
          generation: 1,
          createdAt: 1200,
          desiredState: 'open',
        },
      ],
    }
    const summaryDoc = {
      attentionCount: 1,
      attentionTone: 'warn',
      hasWorking: true,
      items: [
        {
          id: 'term-old',
          processState: 'running',
          signalKind: 'needs_attention',
          unreadAttention: true,
          attachedClients: 0,
        },
        {
          id: 'term-active',
          processState: 'running',
          signalKind: 'working',
          unreadAttention: false,
          attachedClients: 2,
        },
        {
          id: 'term-recent-open',
          processState: 'running',
          signalKind: 'unknown',
          unreadAttention: false,
          attachedClients: 0,
        },
      ],
    }

    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: sessionsDoc,
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: summaryDoc,
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
      onAction: (actionId) => {
        if (actionId === 'list') {
          return {
            items: [
              {
                id: 'term-old',
                processState: 'running',
                agentSignal: {
                  kind: 'needs_attention',
                  source: 'hook',
                  confidence: 'high',
                  summary: 'Waiting for approval',
                  updatedAt: 2000,
                },
                unreadAttention: true,
                attachedClients: 0,
                lastActivityAt: 2000,
                nodeOnline: true,
              },
              {
                id: 'term-active',
                processState: 'running',
                agentSignal: {
                  kind: 'working',
                  source: 'tmux_meta',
                  confidence: 'medium',
                  updatedAt: 9000,
                },
                unreadAttention: false,
                attachedClients: 2,
                foregroundCommand: 'pnpm test',
                lastActivityAt: 9000,
                nodeOnline: true,
              },
              {
                id: 'term-recent-open',
                processState: 'running',
                agentSignal: {
                  kind: 'unknown',
                  source: 'none',
                  confidence: 'low',
                  updatedAt: 0,
                },
                unreadAttention: false,
                attachedClients: 0,
                lastActivityAt: 3000,
                nodeOnline: true,
              },
            ],
          }
        }
        return { ok: true }
      },
    })

    // Pre-seed recentOpenedAt so term-recent-open (12000) outranks term-active (lastActivityAt 9000) and term-old (2000)
    harness.uiStore.set(
      { owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'recent-terminal-opened-at' },
      { 'term-recent-open': 12000 },
      { tier: 'local' },
    )

    ensureHappyDom({ react: React })
    const hostSidebarSlot = document.createElement('div')
    const hostToolbarSlot = document.createElement('div')
    document.body.appendChild(hostSidebarSlot)
    document.body.appendChild(hostToolbarSlot)

    const mounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: {},
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-overview',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
      {
        hosted: true,
        multiDocHosted: true,
        active: true,
        sidebarSlot: hostSidebarSlot,
        toolbarSlot: hostToolbarSlot,
      },
    )

    try {
      await act(async () => {
        await Promise.resolve()
        await new Promise((r) => setTimeout(r, 10))
      })

      // 1. P0 list action hydration ran on Overview mount
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'list'))

      // 2. Dynamic Screen layout switched to 'contained' in overview mode
      const screenEl = mounted.container.querySelector('.screen-container')
      assert.equal(screenEl?.getAttribute('data-screen-layout'), 'contained')

      // 3. Zero duplicate SearchBox when sidebarHosted === true: toolbarSlot has node pills only, NO input
      assert.equal(hostToolbarSlot.querySelectorAll('input').length, 0)
      assert.equal(hostSidebarSlot.querySelectorAll('input').length, 1)
      assert.ok((hostToolbarSlot.textContent ?? '').includes('全部节点'))
      assert.ok((hostToolbarSlot.textContent ?? '').includes('dev-host'))
      assert.ok((hostToolbarSlot.textContent ?? '').includes('gpu-box'))

      // 4. Cards sorted by max(recentOpenedAt, lastActivityAt, createdAt) descending
      const cards = [...mounted.container.querySelectorAll('[data-testid="terminal-overview-card"]')]
      assert.deepEqual(
        cards.map((c) => c.getAttribute('data-terminal-id')),
        ['term-recent-open', 'term-active', 'term-old'],
      )

      // 5. Hydrated runtime fields + tone + sibling actions anatomy (zero nested <button>)
      const activeCard = cards[1]!
      assert.ok((activeCard.textContent ?? '').includes('pnpm test'))
      assert.ok((activeCard.textContent ?? '').includes('gemini-4-neon-high'))
      assert.ok((activeCard.textContent ?? '').includes('2 连接'))

      const attentionCard = cards[2]!
      assert.ok(attentionCard.classList.contains('helmx-select-card-warn'))
      assert.ok((attentionCard.textContent ?? '').includes('Waiting for approval'))

      // Sibling actions live in a single fixed `...` DropdownMenu outside .helmx-select-card-trigger
      const trigger = activeCard.querySelector('.helmx-select-card-trigger') as HTMLButtonElement | null
      assert.ok(trigger !== null)
      const actionsBtn = activeCard.querySelector('[data-testid="terminal-overview-actions-term-active"]') as HTMLButtonElement | null
      assert.ok(actionsBtn !== null)
      assert.equal(trigger.contains(actionsBtn), false)
      assert.equal(activeCard.querySelectorAll('.helmx-card-actions button').length, 1, 'SelectCard header keeps one fixed menu trigger for status-light alignment')

      // Opening menu and clicking Rename opens modal without opening the terminal screen
      await act(async () => {
        actionsBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 20))
      })
      const renameItem = document.body.querySelector<HTMLElement>('[data-testid="terminal-overview-rename-term-active"]')
      const closeItem = document.body.querySelector<HTMLElement>('[data-testid="terminal-overview-close-term-active"]')
      assert.ok(renameItem !== null && closeItem !== null)
      await act(async () => {
        renameItem.click()
      })
      assert.equal(harness.openScreenCalls.length, 0)
      const renameInput = mounted.container.querySelector('input[placeholder="输入终端标题"]')
      assert.ok(renameInput !== null)
      const cancelRenameBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === '取消',
      ) as HTMLButtonElement | undefined
      assert.ok(cancelRenameBtn !== undefined)
      await act(async () => {
        cancelRenameBtn.click()
      })

      // 6. Clicking a card opens that terminal via ctx.openScreen
      await act(async () => {
        trigger.click()
      })
      assert.deepEqual(harness.openScreenCalls, ['screen:builtin:terminal/workspace?id=term-active'])

      // 7. Zero Emoji and zero native <select> / <input type="search">
      assert.equal(EMOJI_RE.test(mounted.container.textContent ?? ''), false)
      assert.ok(mounted.container.querySelector('select') === null)
      assert.ok(mounted.container.querySelector('input[type="search"]') === null)
    } finally {
      await mounted.unmount()
      hostSidebarSlot.remove()
      hostToolbarSlot.remove()
    }
  })

  test('TerminalWorkspaceScreen integrates shortcuts popover, overview/active management menus, right-side drawers, and 3-modifier xterm onData passthrough', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const sockets: FakeWebSocket[] = []

    const sessionsDoc = {
      items: [
        {
          id: 'term-int-1',
          nodeId: 'local',
          cwd: '/repo/app',
          presetId: 'shell',
          title: 'Integration Shell',
          createdAt: 1000,
          desiredState: 'running',
          generation: 1,
        },
      ],
    }

    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: sessionsDoc,
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          items: [
            {
              id: 'term-int-1',
              processState: 'running',
              signalKind: 'idle',
              unreadAttention: false,
            },
          ],
        },
      },
    })

    // 1. Overview mode: `...` menu shows ONLY global management items (`管理预设`, `管理快捷键`, `自定义移动工具栏`)
    const overviewMount = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: {},
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-overview-menu',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
        },
        xtermCtors: ctors,
      }),
      harness,
      {
        hosted: true,
        multiDocHosted: true,
        active: true,
      },
    )

    try {
      // No DesktopShortcutPopover in overview mode (activeTerminal === undefined)
      assert.ok(
        overviewMount.container.querySelector('[data-testid="terminal-desktop-shortcuts-trigger"]') === null,
      )

      const overviewMoreTrigger = overviewMount.container.querySelector(
        '[data-testid="terminal-more-menu-trigger"]',
      ) as HTMLButtonElement | null
      assert.ok(overviewMoreTrigger !== null)
      await act(async () => {
        overviewMoreTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })

      const overviewMenu = overviewMount.container.querySelector('[data-testid="terminal-more-menu"]')
      assert.ok(overviewMenu !== null)
      const overviewMenuText = overviewMenu.textContent ?? ''
      assert.ok(overviewMenuText.includes('管理预设'))
      assert.ok(overviewMenuText.includes('快捷按键与宏'))
      assert.ok(
        overviewMenu.querySelector('[role="menuitem"]')?.getAttribute('data-testid') === 'terminal-menu-new-terminal',
      )
      // Terminal-instance-only items must be hidden in Overview mode
      assert.equal(overviewMenuText.includes('查找'), false)
      assert.equal(overviewMenuText.includes('提取链接'), false)
      assert.equal(overviewMenuText.includes('选择文本'), false)
      assert.equal(overviewMenuText.includes('字体放大'), false)
      assert.equal(overviewMenuText.includes('重绘终端'), false)
      assert.equal(overviewMenuText.includes('重启终端'), false)
      assert.equal(overviewMenuText.includes('关闭终端'), false)
    } finally {
      await overviewMount.unmount()
    }

    // 2. Active terminal mode: DesktopShortcutPopover + menu drawers + 3-modifier xterm onData
    sockets.length = 0
    tracker.terminals.length = 0

    const activeMount = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-int-1' },
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-active-int',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
        },
        xtermCtors: ctors,
      }),
      harness,
      {
        hosted: true,
        multiDocHosted: true,
        active: true,
      },
    )

    try {
      await act(async () => {
        await Promise.resolve()
        await new Promise((r) => setTimeout(r, 10))
      })

      const ws = sockets[0]
      assert.ok(ws !== undefined)
      await act(async () => {
        ws.emitOpen()
        ws.emitJson({ type: 'ok', terminalId: 'term-int-1' })
      })

      // DesktopShortcutPopover trigger is present in active topbar and dispatches macro sequences over WS
      const shortcutsTrigger = activeMount.container.querySelector(
        '[data-testid="terminal-desktop-shortcuts-trigger"]',
      ) as HTMLButtonElement | null
      assert.ok(shortcutsTrigger !== null)
      assert.ok(shortcutsTrigger.classList.contains('term-topbar-desktop-only'))

      await act(async () => {
        shortcutsTrigger.click()
      })
      const popover = document.body.querySelector('[data-testid="terminal-desktop-shortcut-popover"]')
      assert.ok(popover !== null)
      const shiftTabItem = [...popover.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Shift+Tab'),
      ) as HTMLButtonElement | undefined
      assert.ok(shiftTabItem !== undefined)
      ws.sent.length = 0
      await act(async () => {
        shiftTabItem.click()
        await new Promise((r) => setTimeout(r, 0))
      })
      assert.ok(
        ws.sent.some(
          (frame) =>
            typeof frame === 'string' &&
            JSON.parse(frame).type === 'data' &&
            JSON.parse(frame).data === '\x1b[Z',
        ),
      )

      // Open "管理快捷键" from `...` menu -> opens KeybindingManagerDrawer right-side <DetailDrawer>
      const moreTrigger = activeMount.container.querySelector(
        '[data-testid="terminal-more-menu-trigger"]',
      ) as HTMLButtonElement | null
      assert.ok(moreTrigger !== null)
      await act(async () => {
        moreTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      const manageShortcutsItem = activeMount.container.querySelector(
        '[data-testid="terminal-menu-manage-shortcuts"]',
      ) as HTMLElement | null
      assert.ok(manageShortcutsItem !== null)
      await act(async () => {
        manageShortcutsItem.click()
      })
      assert.ok(
        activeMount.container.querySelector('[data-testid="terminal-keybinding-manager-drawer"]') !== null,
      )

      // Switch seamlessly to Mobile Keybar tab inside the unified right-side <DetailDrawer>
      const keybarTab = activeMount.container.querySelector(
        '[data-testid="terminal-shortcuts-tab-keybar"]',
      ) as HTMLButtonElement | null
      assert.ok(keybarTab !== null)
      await act(async () => {
        keybarTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
        keybarTab.click()
      })
      assert.ok(
        activeMount.container.querySelector('[data-testid="terminal-toolbar-manager-drawer"]') !== null,
      )

      // 3-modifier (`Alt` / `Shift` / `Ctrl`) passthrough into xterm `onData` & one-shot consumption
      // Enable desktop bottom keybar explicitly (auto-hidden on desktop by default)
      await act(async () => {
        harness.uiStore.set(
          { owner: `plugin:${TERMINAL_PLUGIN_ID}`, key: 'terminal-keybar-visibility' },
          'show',
          { tier: 'local' },
        )
      })
      const fakeTerm = tracker.terminals[0]
      assert.ok(fakeTerm !== undefined)

      const altBtn = activeMount.container.querySelector(
        '[data-testid="terminal-keybar-alt"]',
      ) as HTMLButtonElement | null
      const shiftBtn = activeMount.container.querySelector(
        '[data-testid="terminal-keybar-shift"]',
      ) as HTMLButtonElement | null
      const ctrlBtn = activeMount.container.querySelector(
        '[data-testid="terminal-keybar-ctrl"]',
      ) as HTMLButtonElement | null
      assert.ok(altBtn !== null && shiftBtn !== null && ctrlBtn !== null)

      const readSentData = (): string[] =>
        ws.sent
          .filter((f): f is string => typeof f === 'string')
          .map((f) => JSON.parse(f) as { type: string; data?: string })
          .filter((m) => m.type === 'data' && typeof m.data === 'string')
          .map((m) => m.data!)

      // Alt one-shot: transforms 'x' -> '\x1bx' and consumes `once` -> 'off'
      ws.sent.length = 0
      await act(async () => {
        altBtn.click()
      })
      assert.equal(altBtn.getAttribute('data-modifier-mode'), 'once')
      await act(async () => {
        fakeTerm.emitUserInput('x')
      })
      assert.deepEqual(readSentData(), ['\x1bx'])
      assert.equal(altBtn.getAttribute('data-modifier-mode'), 'off')

      // Subsequent input without modifier sends raw 'y'
      ws.sent.length = 0
      await act(async () => {
        fakeTerm.emitUserInput('y')
      })
      assert.deepEqual(readSentData(), ['y'])

      // Shift one-shot: transforms ArrowUp '\x1b[A' -> '\x1b[1;2A' and consumes `once`
      ws.sent.length = 0
      await act(async () => {
        shiftBtn.click()
      })
      assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'once')
      await act(async () => {
        fakeTerm.emitUserInput('\x1b[A')
      })
      assert.deepEqual(readSentData(), ['\x1b[1;2A'])
      assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')

      // Ctrl double-tap locked: persists across multiple xterm onData inputs until tapped again
      ws.sent.length = 0
      await act(async () => {
        ctrlBtn.click()
      })
      await act(async () => {
        ctrlBtn.click()
      })
      assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'locked')
      await act(async () => {
        fakeTerm.emitUserInput('c')
        fakeTerm.emitUserInput('a')
      })
      assert.deepEqual(readSentData(), ['\x03', '\x01'])
      assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'locked')

      // Unlock Ctrl
      await act(async () => {
        ctrlBtn.click()
      })
      assert.equal(ctrlBtn.getAttribute('data-modifier-mode'), 'off')
    } finally {
      await activeMount.unmount()
    }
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

    const makeTouchEvent = (
      type: string,
      touches: Array<{ clientX: number; clientY: number }>,
      changedTouches = touches,
    ): TouchEvent => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
      Object.defineProperty(ev, 'touches', {
        value: touches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      Object.defineProperty(ev, 'changedTouches', {
        value: changedTouches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      return ev
    }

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
    // Distinguishes slow (0.5), medium (2.0), fast (5.0), and very fast (12.5) flicks linearly
    assert.equal(
      computeFlickVelocity(
        [
          { y: 100, t: 100 },
          { y: 120, t: 140 },
        ],
        145,
      ),
      0.5,
    )
    assert.equal(
      computeFlickVelocity(
        [
          { y: 100, t: 100 },
          { y: 120, t: 110 },
        ],
        115,
      ),
      2.0,
    )
    assert.equal(
      computeFlickVelocity(
        [
          { y: 100, t: 100 },
          { y: 200, t: 120 },
        ],
        125,
      ),
      5.0,
    )
    assert.equal(
      computeFlickVelocity(
        [
          { y: 100, t: 100 },
          { y: 350, t: 120 },
        ],
        125,
      ),
      12.5,
    )

    // Backwards-scanned release velocity beats slow touchstart wait:
    // vWindow = (380 - 500) / 50 = -2.4, vRelease = (380 - 460) / (50 - 35) = -80/15 ≈ -5.333 px/ms
    const fastRelease = computeFlickVelocity(
      [
        { y: 500, t: 0 },
        { y: 460, t: 35 },
        { y: 380, t: 50 },
      ],
      55,
    )
    assert.ok(Math.abs(fastRelease - -80 / 15) < 1e-9)

    // Skips sub-8ms micro-tail samples when scanning backwards so 120Hz jitter never dominates
    const jitterSafeRelease = computeFlickVelocity(
      [
        { y: 500, t: 0 },
        { y: 460, t: 35 },
        { y: 400, t: 47 },
        { y: 380, t: 50 },
      ],
      52,
    )
    assert.ok(Math.abs(jitterSafeRelease - -80 / 15) < 1e-9)

    // Slow swipe start + brisk tail: vWindow = 210/100 = 2.1, vRelease = (210-10)/(100-60) = 5.0 -> picks vRelease
    assert.equal(
      computeFlickVelocity(
        [
          { y: 0, t: 0 },
          { y: 10, t: 60 },
          { y: 210, t: 100 },
        ],
        105,
      ),
      5.0,
    )
    // Negative direction brisk tail: vWindow = -2.1, vRelease = -5.0 -> picks -5.0
    assert.equal(
      computeFlickVelocity(
        [
          { y: 210, t: 0 },
          { y: 200, t: 60 },
          { y: 0, t: 100 },
        ],
        105,
      ),
      -5.0,
    )
    // Decelerating tail (|vRelease| < |vWindow|): keeps vWindow instead of slowing down
    assert.equal(
      computeFlickVelocity(
        [
          { y: 0, t: 0 },
          { y: 180, t: 60 },
          { y: 200, t: 100 },
        ],
        105,
      ),
      2.0,
    )
    // Opposite-sign tail does not override vWindow
    assert.equal(
      computeFlickVelocity(
        [
          { y: 0, t: 0 },
          { y: 200, t: 60 },
          { y: 150, t: 100 },
        ],
        105,
      ),
      1.5,
    )

    // Hold-still before lift (now - last.t = 60 > 50ms) -> 0 (zero ghost fling)
    assert.equal(
      computeFlickVelocity(
        [
          { y: 100, t: 100 },
          { y: 120, t: 110 },
        ],
        170,
      ),
      0,
    )

    // Fast positive & negative release velocities flow through UNCAPPED (10+ px/ms)
    assert.equal(
      computeFlickVelocity(
        [
          { y: 0, t: 100 },
          { y: 150, t: 110 },
        ],
        112,
      ),
      15.0,
    )
    assert.equal(
      computeFlickVelocity(
        [
          { y: 500, t: 100 },
          { y: 0, t: 110 },
        ],
        112,
      ),
      -50.0,
    )

    // Guard cases: <2 samples, dt < 8ms, and slow drag below MIN_FLICK_VELOCITY_PX_MS
    assert.equal(computeFlickVelocity([{ y: 100, t: 100 }], 105), 0)
    assert.equal(
      computeFlickVelocity(
        [
          { y: 100, t: 100 },
          { y: 120, t: 105 },
        ],
        106,
      ),
      0,
    )
    assert.equal(
      computeFlickVelocity(
        [
          { y: 100, t: 100 },
          { y: 110, t: 150 },
        ],
        155,
      ),
      0,
    )
  })

  test('combineConsecutiveFlickVelocity stacks 0.75x residual momentum on same-direction flicks within 350ms and attachTouchInertiaScroll chains rapid flicks', () => {
    ensureHappyDom({ react: React })

    // Pure helper unit assertions
    assert.equal(NORMAL_FLICK_FRICTION, 0.968)
    assert.equal(TUI_FLICK_FRICTION, 0.95)
    assert.equal(combineConsecutiveFlickVelocity(4, 6, 120), 4 + 6 * 0.75)
    assert.equal(combineConsecutiveFlickVelocity(-4, -6, 350), -4 + -6 * 0.75)
    assert.equal(combineConsecutiveFlickVelocity(4, -6, 100), 4)
    assert.equal(combineConsecutiveFlickVelocity(-4, 6, 100), -4)
    assert.equal(combineConsecutiveFlickVelocity(4, 6, 351), 4)
    assert.equal(combineConsecutiveFlickVelocity(0, 6, 50), 0)
    assert.equal(combineConsecutiveFlickVelocity(4, 0, 50), 4)
    assert.equal(combineConsecutiveFlickVelocity(4, 6, -1), 4)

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

    const makeTouchEvent = (
      type: string,
      touches: Array<{ clientX: number; clientY: number }>,
      changedTouches = touches,
    ): TouchEvent => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
      Object.defineProperty(ev, 'touches', {
        value: touches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      Object.defineProperty(ev, 'changedTouches', {
        value: changedTouches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
      })
      return ev
    }

    const runSingleRaf = (ts: number): void => {
      fakeNow = ts
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of entries) cb(ts)
    }

    const detach = attachTouchInertiaScroll({
      container,
      getWheelTarget: () => screen,
    })

    try {
      // Flick 1: -100px over 20ms -> -5.0 px/ms
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 300 }]))
      fakeNow += 20
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 200 }]))
      container.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 200 }]))

      // Advance 1 momentum frame (16ms): emits ~+80px wheel delta (deltaY = -(-5 * 16) = +80)
      emittedDeltas.length = 0
      runSingleRaf(fakeNow + 16)
      assert.equal(emittedDeltas.length, 1)
      const firstFlickFrameDelta = emittedDeltas[0]!
      assert.equal(firstFlickFrameDelta, 80)

      // Interrupt in-flight momentum 20ms later with a 2nd identical same-direction flick (-5.0 px/ms):
      // Residual momentum after 1 frame is -5 * 0.968 = -4.84 px/ms -> stacked velocity = -5 + (-4.84 * 0.75) = -8.63 px/ms
      fakeNow += 20
      container.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 300 }]))
      fakeNow += 20
      container.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 200 }]))
      container.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 200 }]))

      emittedDeltas.length = 0
      runSingleRaf(fakeNow + 16)
      assert.equal(emittedDeltas.length, 1)
      const secondFlickFrameDelta = emittedDeltas[0]!
      // Stacked 16ms frame displacement: Math.trunc(8.63 * 16) = 138px (strictly greater than 80px!)
      assert.ok(secondFlickFrameDelta > firstFlickFrameDelta)
      assert.equal(secondFlickFrameDelta, 138)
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
    const sockets: FakeWebSocket[] = []

    const terminal = {
      id: 'term_coalesce_sgr',
      title: 'TUI Coalesce',
      nodeId: 'local',
      cwd: '/repo',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'working' as const,
        confidence: 'high' as const,
        source: 'hook' as const,
        updatedAt: 1000,
      },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }

    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal,
        active: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-coalesce',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
        },
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      const ws = sockets[0]!
      await act(async () => {
        ws.emitOpen()
        ws.emitJson({ type: 'ok' })
        ws.emitJson({ type: 'status', phase: 'ready' })
      })

      const xtermHost = mounted.container.querySelector(
        '[data-testid="terminal-xterm-container"]',
      ) as HTMLElement
      const screen = xtermHost.querySelector('.xterm-screen') as HTMLElement
      const fakeTerm = tracker.terminals[0]!
      xtermHost.classList.add('enable-mouse-events')

      // Wire native xterm-like wheel handling: each wheel event emits an SGR mouse wheel report
      screen.addEventListener('wheel', (ev) => {
        const we = ev as WheelEvent
        const code = we.deltaY < 0 ? 64 : 65
        fakeTerm.emitUserInput(`\x1b[<${code};10;5M`)
      })

      const readDataFrames = (): string[] =>
        ws.sent
          .filter((f): f is string => typeof f === 'string')
          .map((f) => JSON.parse(f) as { type: string; data?: string })
          .filter((m) => m.type === 'data' && typeof m.data === 'string')
          .map((m) => m.data!)

      // Mobile touch drag (200px down at 20px/step -> 10 uncapped scroll-up clicks):
      // MUST send ONE concatenated WS data frame!
      const makeTouchEvent = (
        type: string,
        touches: Array<{ clientX: number; clientY: number }>,
        changedTouches = touches,
      ): TouchEvent => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
        Object.defineProperty(ev, 'touches', {
          value: touches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
        })
        Object.defineProperty(ev, 'changedTouches', {
          value: changedTouches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
        })
        return ev
      }

      const beforeTouch = readDataFrames().length
      xtermHost.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 100 }]))
      xtermHost.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 50, clientY: 300 }]))
      xtermHost.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 50, clientY: 300 }]))
      const touchFrames = readDataFrames().slice(beforeTouch)
      assert.deepEqual(touchFrames, ['\x1b[<64;10;5M'.repeat(10)])
    } finally {
      await mounted.unmount()
    }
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
        tmuxAvailable: false,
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
      capabilities: { platform: 'linux', supported: true, tmuxAvailable: false, errorMessage: 'tmux missing' },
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
    const sockets: FakeWebSocket[] = []
    let ticketRequests = 0
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })

    const makeTerminal = (id: string, title: string) => ({
      id,
      title,
      nodeId: 'local',
      cwd: '/repo',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'working' as const,
        confidence: 'high' as const,
        source: 'hook' as const,
        updatedAt: 1000,
      },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    })

    const termA = makeTerminal('term_keepalive_a', 'KeepAlive A')

    // Give the xterm container stable non-zero geometry so initial fit emits once and wake is pixel-idempotent.
    // Patch Element.prototype (the true owner in happy-dom) so restoring never leaves a shadowing own property on HTMLElement.prototype.
    const origGetBcr = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      if (this.getAttribute('data-testid') === 'terminal-xterm-container') {
        return {
          width: 800,
          height: 480,
          top: 0,
          left: 0,
          right: 800,
          bottom: 480,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      return origGetBcr.call(this)
    }

    const wsOptionsOverride = {
      requestTicket: async () => {
        ticketRequests += 1
        return `tkt-keepalive-${ticketRequests}`
      },
      webSocketFactory: (url: string) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
    }

    const renderTree = (active: boolean, term = termA) =>
      React.createElement(
        KeepAliveBoundary,
        { active },
        React.createElement(TerminalViewport, {
          terminal: term,
          active,
          wsOptionsOverride,
          xtermCtors: ctors,
        }),
      )

    const mounted = await mountInHost(renderTree(true), harness)

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })

      assert.equal(ticketRequests, 1)
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      const ws = sockets[0]!
      const fakeTerm = tracker.terminals[0]!

      // Authenticate and finish initial hydration
      await act(async () => {
        ws.emitOpen()
        ws.emitJson({ type: 'ok' })
        ws.emitJson({ type: 'status', phase: 'ready' })
      })

      // Host scroll restoration opt-out attribute must be stamped on `.term-canvas-host`
      const canvasHost = mounted.container.querySelector('.term-canvas-host') as HTMLElement | null
      assert.ok(canvasHost !== null)
      assert.equal(canvasHost.getAttribute('data-activity-scroll'), 'manual')

      const readFrames = (sock: FakeWebSocket): Array<Record<string, unknown>> =>
        sock.sent
          .filter((f): f is string => typeof f === 'string')
          .map((f) => JSON.parse(f) as Record<string, unknown>)

      const focusFramesBeforeHide = readFrames(ws).filter((m) => m['type'] === 'focus')
      assert.deepEqual(focusFramesBeforeHide, [{ type: 'focus', focused: true }])

      const resizeCountBeforeHide = readFrames(ws).filter((m) => m['type'] === 'resize').length
      const fitsBeforeHide = tracker.fits
      const atlasClearsBeforeHide = tracker.atlasClears
      const resetCountBeforeHide = fakeTerm.resetCount
      const scrollBottomBeforeHide = fakeTerm.scrollBottomCount
      const refreshBeforeHide = fakeTerm.refreshCount
      const hostNodeBeforeHide = mounted.container.querySelector('[data-testid="terminal-xterm-container"]')

      // 1. Hide inside <KeepAliveBoundary active={false}>:
      //    - MUST NOT dispose wsClient or manager;
      //    - MUST emit `{ type: 'focus', focused: false }` immediately!
      await mounted.rerender(renderTree(false))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })

      assert.equal(ws.closedWith, null, 'WS must stay open across <Activity mode="hidden">')
      assert.equal(fakeTerm.disposed, false, 'XtermManager must stay alive across <Activity mode="hidden">')
      assert.equal(ticketRequests, 1)
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      assert.deepEqual(
        readFrames(ws).filter((m) => m['type'] === 'focus'),
        [
          { type: 'focus', focused: true },
          { type: 'focus', focused: false },
        ],
        'hiding inside <Activity mode="hidden"> must drop server focus to false immediately',
      )

      // Live background output arrives while hidden (user was at bottom -> lastScrolledUp === false)
      await act(async () => {
        ws.emitBinary(new TextEncoder().encode('background output line 1\r\n'))
        fakeTerm.buffer.active.baseY = 40
        fakeTerm.buffer.active.viewportY = 40
        fakeTerm.emitWriteParsed()
      })
      assert.ok(fakeTerm.written.length > 0, 'kept-alive WS keeps streaming output into xterm while hidden')

      // 2. Wake (`active: false -> true`) with unchanged theme and unchanged container geometry:
      //    - ZERO reconnect / second ticket / second terminal
      //    - ZERO terminal.reset()
      //    - ZERO resize / SIGWINCH / FitAddon.fit()
      //    - ZERO redundant clearTextureAtlas()
      //    - `sendFocus(true)` sent on wake
      //    - `scrollToBottom()` & `refreshCanvas()` invoked pre-paint so live output stays pinned to bottom!
      await mounted.rerender(renderTree(true))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40))
      })

      assert.equal(ticketRequests, 1, 'no second ticket on wake')
      assert.equal(sockets.length, 1, 'no second WebSocket on wake')
      assert.equal(tracker.terminals.length, 1, 'no recreated Terminal on wake')
      assert.equal(ws.closedWith, null, 'original WS never disposed on wake')
      assert.equal(fakeTerm.disposed, false)
      assert.equal(fakeTerm.resetCount, resetCountBeforeHide, '0 terminal.reset() on wake')
      assert.equal(tracker.fits, fitsBeforeHide, '0 redundant FitAddon.fit() on unchanged geometry')
      assert.equal(
        readFrames(ws).filter((m) => m['type'] === 'resize').length,
        resizeCountBeforeHide,
        '0 SIGWINCH resize frames on unchanged geometry',
      )
      assert.equal(
        tracker.atlasClears,
        atlasClearsBeforeHide,
        '0 redundant clearTextureAtlas() when host theme unchanged',
      )
      assert.ok(
        fakeTerm.scrollBottomCount > scrollBottomBeforeHide,
        'wake restores bottom-pinning when user was not scrolled up',
      )
      assert.ok(
        fakeTerm.refreshCount > refreshBeforeHide,
        'wake repaints canvas pre-paint via refreshCanvas()',
      )
      assert.deepEqual(
        readFrames(ws).filter((m) => m['type'] === 'focus'),
        [
          { type: 'focus', focused: true },
          { type: 'focus', focused: false },
          { type: 'focus', focused: true },
        ],
      )
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-xterm-container"]') === hostNodeBeforeHide,
        'same DOM container node preserved across hide/wake',
      )

      // 3. When user IS intentionally scrolled up reading scrollback (`lastScrolledUp === true`),
      //    hide -> wake must NOT yank them back to bottom!
      await act(async () => {
        fakeTerm.buffer.active.baseY = 50
        fakeTerm.buffer.active.viewportY = 10
        fakeTerm.emitScroll()
      })
      const scrollBottomBeforeScrolledUpCycle = fakeTerm.scrollBottomCount
      await mounted.rerender(renderTree(false))
      await mounted.rerender(renderTree(true))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
      assert.equal(
        fakeTerm.scrollBottomCount,
        scrollBottomBeforeScrolledUpCycle,
        'wake must NOT call scrollToBottom() when user is scrolled up in history',
      )

      // 4. Genuine theme change (`dark -> light`) DOES trigger setTheme('light') / clearTextureAtlas() and switches canvas to light
      const atlasBeforeThemeChange = tracker.atlasClears
      const lightHarness = createHarness({ locale: 'zh-CN', theme: 'light' })
      await mounted.rerender(renderTree(true), lightHarness)
      assert.ok(
        tracker.atlasClears > atlasBeforeThemeChange,
        'real host theme change must refresh theme and clear texture atlas',
      )
      assert.equal(
        mounted.container.querySelector('[data-testid="terminal-viewport"]')?.getAttribute('data-canvas-theme'),
        'light',
      )
      assert.equal(fakeTerm.options['minimumContrastRatio'], LIGHT_MODE_MINIMUM_CONTRAST_RATIO)

      // 5. Changing `terminal.id` while visible (`active={true}`) immediately disposes old runtime and mounts new one
      const termB = makeTerminal('term_keepalive_b', 'KeepAlive B')
      await mounted.rerender(renderTree(true, termB), lightHarness)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      assert.ok(ws.closedWith !== null, 'old WS disposed immediately on visible terminal.id change')
      assert.equal(fakeTerm.disposed, true, 'old XtermManager disposed immediately on visible terminal.id change')
      assert.equal(ticketRequests, 2, 'new terminal.id acquires a fresh ticket')
      assert.equal(sockets.length, 2, 'new terminal.id opens a fresh WS')
      assert.equal(tracker.terminals.length, 2, 'new terminal.id creates a fresh Terminal')
      const wsB = sockets[1]!
      const termInstB = tracker.terminals[1]!
      assert.equal(termInstB.disposed, false)

      // 6. Unmounting <KeepAliveBoundary> while hidden (`active={false}`) immediately disposes live runtime (zero zombie sockets)
      await mounted.rerender(renderTree(false, termB), lightHarness)
      assert.equal(wsB.closedWith, null, 'termB stays alive while hidden')
      assert.equal(termInstB.disposed, false)
      await mounted.unmount()
      assert.ok(wsB.closedWith !== null, 'unmounting hidden KeepAliveBoundary disposes WS immediately')
      assert.equal(wsB.closedWith?.code, 1000)
      assert.equal(termInstB.disposed, true, 'unmounting hidden KeepAliveBoundary disposes XtermManager immediately')
      assert.equal(getActiveWebglLeaseOwner(), null, 'WebGL lease released on hidden unmount')
    } finally {
      Element.prototype.getBoundingClientRect = origGetBcr
      await mounted.unmount().catch(() => {})
    }
  })

  test('TerminalViewport rendered outside any KeepAliveBoundary disposes WS and XtermManager immediately on unmount', async () => {
    const sockets: FakeWebSocket[] = []
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })

    const terminal = {
      id: 'term_no_boundary',
      title: 'No Boundary',
      nodeId: 'local',
      cwd: '/repo',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'idle_hint' as const,
        confidence: 'medium' as const,
        source: 'tmux_meta' as const,
        updatedAt: 1000,
      },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }

    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal,
        active: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-no-boundary',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
        },
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      const ws = sockets[0]!
      const fakeTerm = tracker.terminals[0]!
      assert.equal(ws.closedWith, null)
      assert.equal(fakeTerm.disposed, false)

      await mounted.unmount()
      assert.ok(ws.closedWith !== null, 'WS disposed immediately when unmounted without KeepAliveBoundary')
      assert.equal(ws.closedWith?.code, 1000)
      assert.equal(fakeTerm.disposed, true, 'XtermManager disposed immediately when unmounted without KeepAliveBoundary')
    } finally {
      await mounted.unmount().catch(() => {})
    }
  })

  test('simultaneous non-compact TerminalViewport instances for the same terminalId isolate WebGL leases across handoff, hide, and unmount', async () => {
    resetWebglLeaseRegistryForTest()
    const sockets: FakeWebSocket[] = []
    let ticketSeq = 0
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })

    const sharedTerminal = {
      id: 'term_dual_view',
      title: 'Dual Primary + Split',
      nodeId: 'local',
      cwd: '/repo',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'working' as const,
        confidence: 'high' as const,
        source: 'hook' as const,
        updatedAt: 1000,
      },
      unreadAttention: false,
      attachedClients: 2,
      nodeOnline: true,
    }

    const wsOptionsOverride = {
      requestTicket: async () => {
        ticketSeq += 1
        return `tkt-dual-${ticketSeq}`
      },
      webSocketFactory: (url: string) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
    }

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

    const mounted = await mountInHost(renderDual({ activeA: true, showB: false, activeB: false }), harness)

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })

      assert.equal(sockets.length, 1)
      assert.equal(tracker.terminals.length, 1)
      const ownerA = getActiveWebglLeaseOwner()
      assert.ok(ownerA !== null && ownerA.startsWith('term_dual_view:main:'), `expected unique main leaseId, got ${String(ownerA)}`)
      assert.equal(tracker.webglCreations, 1)
      assert.equal(tracker.webglDisposals, 0)

      // 1. Mount second non-compact viewport for the same terminalId (e.g. Right Split View alongside Primary Tab):
      //    must get a distinct leaseId and keep BOTH viewports warm inside the bounded LRU WebGL pool (cap = 4).
      await mounted.rerender(renderDual({ activeA: true, showB: true, activeB: true }))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })

      assert.equal(sockets.length, 2)
      assert.equal(tracker.terminals.length, 2)
      const [wsA, wsB] = sockets as [FakeWebSocket, FakeWebSocket]
      const [termA, termB] = tracker.terminals as [FakeTerminal, FakeTerminal]
      const ownerB = getActiveWebglLeaseOwner()
      assert.ok(ownerB !== null && ownerB.startsWith('term_dual_view:main:'), `expected unique main leaseId for B, got ${String(ownerB)}`)
      assert.notEqual(ownerB, ownerA, 'simultaneous non-compact viewports for same terminalId must not share a WebGL leaseId')
      assert.equal(tracker.webglCreations, 2)
      assert.equal(tracker.webglDisposals, 0, 'both split viewports must stay warm in WebGL pool')
      assert.equal(tracker.webglCreations - tracker.webglDisposals, 2)

      // 2. Hiding viewport A must NOT clobber viewport B's active WebGL lease or dispose either runtime.
      await mounted.rerender(renderDual({ activeA: false, showB: true, activeB: true }))
      assert.equal(getActiveWebglLeaseOwner(), ownerB, 'hiding A must preserve B active WebGL lease')
      assert.equal(tracker.webglDisposals, 0, 'hiding A must not release either warm WebGL addon')
      assert.equal(wsA.closedWith, null)
      assert.equal(termA.disposed, false)
      assert.equal(wsB.closedWith, null)
      assert.equal(termB.disposed, false)

      // 3. Waking viewport A promotes A back to MRU with ZERO WebGL disposals or recreations.
      await mounted.rerender(renderDual({ activeA: true, showB: true, activeB: true }))
      assert.equal(getActiveWebglLeaseOwner(), ownerA, 'waking A must promote its own leaseId to MRU')
      assert.equal(tracker.webglCreations, 2, 'waking warm A must not recreate WebGL')
      assert.equal(tracker.webglDisposals, 0, 'waking warm A must not evict warm B inside pool cap')
      assert.equal(tracker.webglCreations - tracker.webglDisposals, 2)

      // 4. Unmounting viewport B disposes only B and leaves A's active lease & runtime intact.
      await mounted.rerender(renderDual({ activeA: true, showB: false, activeB: false }))
      assert.ok(wsB.closedWith !== null, 'unmounting B disposes B WS')
      assert.equal(termB.disposed, true, 'unmounting B disposes B XtermManager')
      assert.equal(wsA.closedWith, null, 'unmounting B must not affect A WS')
      assert.equal(termA.disposed, false, 'unmounting B must not affect A XtermManager')
      assert.equal(getActiveWebglLeaseOwner(), ownerA, 'unmounting B must not clear A active WebGL lease')
      assert.equal(tracker.webglCreations - tracker.webglDisposals, 1)

      // 5. Unmounting viewport A releases the final WebGL lease with zero leaked contexts.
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
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [
            {
              id: 'term-sb-1',
              nodeId: 'local',
              cwd: '/workspace/a',
              title: 'Alpha',
              presetId: 'shell',
              generation: 1,
              createdAt: 1000,
              desiredState: 'open',
            },
            {
              id: 'term-sb-2',
              nodeId: 'local',
              cwd: '/workspace/b',
              title: 'Beta',
              presetId: 'shell',
              generation: 1,
              createdAt: 2000,
              desiredState: 'open',
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          attentionCount: 0,
          attentionTone: null,
          hasWorking: false,
          items: [],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })

    ensureHappyDom({ react: React })
    const sidebarSlot = document.createElement('div')
    sidebarSlot.className = 'sidebar-plugin-slot'
    document.body.appendChild(sidebarSlot)

    const mounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-sb-1' },
        inlineDrawer: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-sb',
          webSocketFactory: (url) => new FakeWebSocket(url),
        },
        xtermCtors: ctors,
      }),
      harness,
      {
        hosted: true,
        multiDocHosted: true,
        sidebarSlot,
        closeMobileSidebar: () => {
          mobileCloseCalls += 1
        },
      },
    )

    try {
      const allBtn = sidebarSlot.querySelector<HTMLButtonElement>('[data-testid="terminal-sidebar-all-btn"]')
      assert.ok(allBtn !== null, 'TerminalSidebar exposes All Terminals overview entry')
      assert.equal(allBtn.getAttribute('data-sidebar-nav-close'), 'true')

      const rowButtons = [...sidebarSlot.querySelectorAll<HTMLButtonElement>('.term-sidebar-row-main')]
      assert.equal(rowButtons.length, 3)
      for (const btn of rowButtons) {
        assert.equal(btn.getAttribute('data-sidebar-nav-close'), 'true')
      }

      // Entire terminal row (including padding / trailing slot outside .term-sidebar-row-main)
      // switches terminal and opts into mobile drawer close, while .term-sidebar-row-actions opts out.
      const sessionRows = [...sidebarSlot.querySelectorAll<HTMLElement>('.term-sidebar-row[role="listitem"]')]
      assert.equal(sessionRows.length, 2)
      for (const row of sessionRows) {
        assert.equal(row.getAttribute('data-sidebar-nav-close'), 'true')
        const actionsWrap = row.querySelector<HTMLElement>('.term-sidebar-row-actions')
        assert.ok(actionsWrap !== null)
        assert.equal(actionsWrap.getAttribute('data-sidebar-nav-close'), 'false')
      }
      const betaRow = sessionRows[1]!
      const betaTrailing = betaRow.querySelector<HTMLElement>('.term-sidebar-row-trailing')
      assert.ok(betaTrailing !== null)
      assert.equal(betaTrailing.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'), 'true')
      const openCallsBefore = harness.openScreenCalls.length
      await act(async () => {
        betaTrailing.click()
      })
      assert.equal(harness.openScreenCalls.length, openCallsBefore + 1)
      assert.ok(harness.openScreenCalls[harness.openScreenCalls.length - 1]!.includes('id=term-sb-2'))

      const betaActions = betaRow.querySelector<HTMLElement>('.term-sidebar-row-actions')!
      assert.equal(betaActions.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'), 'false')
      const openCallsAfterSelect = harness.openScreenCalls.length
      await act(async () => {
        betaActions.click()
      })
      assert.equal(harness.openScreenCalls.length, openCallsAfterSelect, 'clicking actions container must not select terminal')

      const groupToggle = sidebarSlot.querySelector<HTMLButtonElement>('.term-node-group-toggle')
      assert.ok(groupToggle !== null)
      assert.equal(groupToggle.getAttribute('data-sidebar-nav-close'), null)

      const nodeAddBtn = sidebarSlot.querySelector<HTMLButtonElement>('.term-node-group-head button:not(.term-node-group-toggle)')
      assert.ok(nodeAddBtn !== null)
      assert.equal(nodeAddBtn.getAttribute('data-sidebar-nav-close'), 'true')

      // Closing a terminal from the sidebar opens ConfirmDialog without closing the sidebar yet,
      // and confirming close calls closeMobileSidebar().
      const rowMenuTrigger = sidebarSlot.querySelector<HTMLButtonElement>('[data-testid^="terminal-sidebar-actions-"]')
      assert.ok(rowMenuTrigger !== null)
      assert.equal(rowMenuTrigger.getAttribute('data-sidebar-nav-close'), null)
      assert.equal(rowMenuTrigger.closest('[data-sidebar-nav-close]')?.getAttribute('data-sidebar-nav-close'), 'false')
      await act(async () => {
        rowMenuTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 20))
      })
      const closeRowItem = document.body.querySelector<HTMLElement>('[data-testid^="terminal-sidebar-close-"]')
      assert.ok(closeRowItem !== null)
      await act(async () => {
        closeRowItem.click()
      })
      assert.equal(mobileCloseCalls, 0)

      const confirmBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => (btn.textContent ?? '').trim() === 'Close Terminal' && btn.className.includes('btn-danger'),
      )
      assert.ok(confirmBtn !== undefined)
      await act(async () => {
        confirmBtn.click()
      })
      assert.ok(harness.actionCalls.some((call) => call.actionId === 'close'))
      assert.equal(mobileCloseCalls, 1)

      // Empty sidebar state also marks its "+ New Terminal" CTA with data-sidebar-nav-close="true".
      const emptyHarness = createHarness({
        locale: 'en',
        docs: {
          [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: { items: [] },
          [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
            attentionCount: 0,
            attentionTone: null,
            hasWorking: false,
            items: [],
          },
          [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
        },
      })
      await mounted.rerender(
        React.createElement(TerminalWorkspaceScreen, {
          params: {},
          inlineDrawer: true,
          wsOptionsOverride: {
            requestTicket: async () => 'tkt-sb-empty',
            webSocketFactory: (url) => new FakeWebSocket(url),
          },
          xtermCtors: ctors,
        }),
        emptyHarness,
      )
      const emptyCreateBtn = sidebarSlot.querySelector<HTMLButtonElement>('.term-sidebar-groups button')
      assert.ok(emptyCreateBtn !== null)
      assert.equal(emptyCreateBtn.getAttribute('data-sidebar-nav-close'), 'true')
    } finally {
      await mounted.unmount().catch(() => {})
      sidebarSlot.remove()
    }
  })

  test('Mobile SendBox auto-focuses only on explicit keybar toggle, never when switching terminals or waking a kept-alive tab', async () => {
    const { ctors } = createFakeXtermCtors()
    const harness = createHarness({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [
            {
              id: 'term-sw-1',
              nodeId: 'local',
              cwd: '/workspace/one',
              title: 'One',
              presetId: 'shell',
              generation: 1,
              createdAt: 1000,
              desiredState: 'open',
            },
            {
              id: 'term-sw-2',
              nodeId: 'local',
              cwd: '/workspace/two',
              title: 'Two',
              presetId: 'shell',
              generation: 1,
              createdAt: 2000,
              desiredState: 'open',
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          attentionCount: 0,
          attentionTone: null,
          hasWorking: false,
          items: [],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })

    ensureHappyDom({ react: React })
    const origMatchMedia = window.matchMedia
    const origInnerWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    window.matchMedia = ((query: string): MediaQueryList =>
      ({
        matches: query.includes('max-width: 860px') || query.includes('pointer: coarse'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })

    const sockets: FakeWebSocket[] = []
    const wsOptionsOverride = {
      requestTicket: async () => 'tkt-sw',
      webSocketFactory: (url: string) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
    }

    const renderScreen = (id: string) =>
      React.createElement(TerminalWorkspaceScreen, {
        params: { id },
        inlineDrawer: true,
        wsOptionsOverride,
        xtermCtors: ctors,
      })

    const mounted = await mountInHost(renderScreen('term-sw-1'), harness)

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      assert.ok(sockets.length >= 1)
      await act(async () => {
        sockets[sockets.length - 1]!.emitOpen()
        sockets[sockets.length - 1]!.emitJson({ type: 'ok' })
      })

      // Terminal canvas opts into host mobile drawer right-swipe via data-swipe-allow="true"
      const xtermContainer = mounted.container.querySelector<HTMLElement>(
        '[data-testid="terminal-xterm-container"]',
      )
      assert.ok(xtermContainer !== null)
      assert.equal(xtermContainer.getAttribute('data-swipe-allow'), 'true')

      // 1. Mobile terminal opens with SendBox active by default, but MUST NOT auto-focus (avoids popping soft keyboard).
      const initialSendBoxInput = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(initialSendBoxInput !== null)
      assert.ok(document.activeElement !== initialSendBoxInput)

      // 1b. Opening shortcut deck and clicking a shortcut restores SendBox WITHOUT focusing textarea.
      const deckToggle1 = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-keybar-shortcuts-toggle"]',
      )
      assert.ok(deckToggle1 !== null)
      await act(async () => {
        deckToggle1.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      const deckShiftTab = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]',
      )
      assert.ok(deckShiftTab !== null)
      await act(async () => {
        deckShiftTab.click()
      })
      const restoredInput1 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(restoredInput1 !== null)
      assert.ok(document.activeElement !== restoredInput1)

      // 1c. Explicitly toggling SendBox off then back on via keybar toggle focuses textarea.
      const toggle1 = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-keybar-sendbox-toggle"]',
      )
      assert.ok(toggle1 !== null)
      await act(async () => {
        toggle1.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await act(async () => {
        toggle1.click()
      })
      const sendBoxInput1 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(sendBoxInput1 !== null)
      assert.ok(document.activeElement === sendBoxInput1)

      // 2. Explicitly disabling SendBox on term-sw-1 does NOT affect a new terminal (term-sw-2):
      //    term-sw-2 opens with default SendBox visible and MUST NOT auto-focus.
      await act(async () => {
        toggle1.click()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await mounted.rerender(renderScreen('term-sw-2'))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      await act(async () => {
        sockets[sockets.length - 1]!.emitOpen()
        sockets[sockets.length - 1]!.emitJson({ type: 'ok' })
      })
      const sendBoxInput2 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(sendBoxInput2 !== null)
      assert.ok(document.activeElement !== sendBoxInput2)
    } finally {
      await mounted.unmount().catch(() => {})
    }

    // 3. Returning to a kept-alive tab (<Activity mode="hidden" -> "visible">) also MUST NOT re-focus SendBox.
    const keptTerminal = {
      id: 'term-ka-1',
      nodeId: 'local',
      cwd: '/workspace/ka',
      title: 'Kept',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: { kind: 'idle' as const },
      unreadAttention: false,
      attachedClients: 1,
    }
    const kaHarness = createHarness({ locale: 'en' })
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
    const kaMounted = await mountInHost(renderKept(true), kaHarness)

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      await act(async () => {
        sockets[sockets.length - 1]!.emitOpen()
        sockets[sockets.length - 1]!.emitJson({ type: 'ok' })
      })
      const kaInput = kaMounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(kaInput !== null)
      assert.ok(document.activeElement !== kaInput)

      await kaMounted.rerender(renderKept(false))
      await kaMounted.rerender(renderKept(true))
      const kaInputAfterWake = kaMounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(kaInputAfterWake !== null)
      assert.ok(document.activeElement !== kaInputAfterWake)
    } finally {
      window.matchMedia = origMatchMedia
      if (origInnerWidthDesc) Object.defineProperty(window, 'innerWidth', origInnerWidthDesc)
      await kaMounted.unmount().catch(() => {})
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
      onAction: async (actionId, input) => {
        if (actionId !== 'list_workspace_files') return { ok: true }
        await new Promise<void>((resolve) => {
          resolveMention = resolve
        })
        return mentionReply()
      },
    })
    const mounted = await mountInHost(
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
    )
    const settle = async (ms = 20, start?: () => void): Promise<void> => {
      await act(async () => {
        start?.()
        await new Promise((r) => setTimeout(r, ms))
      })
    }
    const typeIntoSendBox = async (value: string): Promise<void> => {
      const ta = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      await act(async () => {
        ta.focus()
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set
        if (setter !== undefined) setter.call(ta, value)
        else ta.value = value
        ta.setSelectionRange(value.length, value.length)
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const press = async (key: string): Promise<void> => {
      const ta = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      await act(async () => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      })
    }
    const mentionsLayer = (): HTMLElement | null =>
      document.body.querySelector<HTMLElement>('[data-testid="terminal-sendbox-mentions"]')

    try {
      // 1. Typing `@` opens the shared popover surface (ported outside the SendBox, never reflowing it)
      //    and shows the public LoadingState while the debounced lookup is in flight.
      await typeIntoSendBox('@')
      await settle()
      const layer = mentionsLayer()
      assert.ok(layer !== null, 'the mentions popover opens')
      assert.ok(layer.classList.contains('helmx-popover-content'), 'uses the shared popover surface class')
      assert.ok(layer.classList.contains('term-sendbox-mentions'))
      assert.ok(
        layer.parentElement?.hasAttribute('data-radix-popper-content-wrapper') === true,
        'positioned by the Radix Popper wrapper',
      )
      assert.ok(mounted.container.contains(layer) === false, 'portal keeps the overlay out of the SendBox layout')
      assert.ok(layer.querySelector('.popover-header .popover-header-title')?.textContent === 'Workspace Files')
      assert.ok(layer.querySelector('.popover-header-subtitle')?.textContent === '@')
      const loadingEl = layer.querySelector<HTMLElement>('.loading-state[role="status"]')
      assert.ok(loadingEl !== null, 'loading uses the public LoadingState primitive')
      assert.match(loadingEl.textContent ?? '', /Searching files/)
      assert.equal(
        harness.actionCalls.filter((c) => c.actionId === 'list_workspace_files').length,
        1,
      )
      const ta = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      assert.ok(document.activeElement === ta, 'opening the popover never steals textarea focus')

      // 2. Results render as public PopoverItem options. As before, nothing is pre-highlighted when
      //    results arrive asynchronously (useListKeyboardNav stays at -1 until the first arrow key);
      //    ArrowDown highlights in order and Enter selection applies the mention.
      mentionReply = async () => ({
        items: [
          { path: 'src/a.ts', dir: 'src' },
          { path: 'docs/readme.md', dir: 'docs', icon: 'file-text' },
        ],
      })
      await settle(20, resolveMention)
      const options = Array.from(layer.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      assert.equal(options.length, 2)
      assert.ok(options.every((el) => el.classList.contains('popover-item')), 'options are public PopoverItem')
      assert.ok(options.every((el) => el.dataset.active === undefined), 'no default highlight before keyboard navigation')
      assert.ok(options[0]?.querySelector('.popover-item-icon') !== null, 'PopoverItem renders its icon slot')
      assert.ok(options[1]?.querySelector('.popover-item-meta')?.textContent === 'docs')
      assert.ok(layer.querySelector('.loading-state') === null, 'loading state is gone once results arrive')
      assert.ok(document.activeElement === ta, 'listing results keeps textarea focus')

      await press('ArrowDown')
      assert.equal(options[0]?.dataset.active, 'true', 'ArrowDown highlights the first item')
      await press('ArrowDown')
      assert.equal(options[1]?.dataset.active, 'true', 'ArrowDown moves the highlight down')
      assert.equal(options[0]?.dataset.active, undefined)
      await press('Enter')
      assert.ok(mentionsLayer() === null, 'Enter selection closes the popover')
      assert.equal(ta.value, '@docs/readme.md ', 'selection replaces the @ token via applyAtMentionSelection')
      assert.equal(ta.selectionStart, '@docs/readme.md '.length)
      assert.ok(document.activeElement === ta, 'selection returns focus to the textarea')

      // 3. Escape closes only the mention layer (Radix dismiss is suppressed; the textarea handler owns it)
      //    and a second Escape reaches the SendBox's own onClose.
      await typeIntoSendBox('@src')
      await settle()
      assert.ok(mentionsLayer() !== null)
      await press('Escape')
      assert.ok(mentionsLayer() === null, 'Escape closes the mentions popover')
      assert.equal(closeCalls, 0, 'Escape with the mention layer open never closes the SendBox itself')
      // Release the in-flight lookup: its late reply must not resurrect the closed layer.
      mentionReply = async () => ({ items: [{ path: 'src/stale.ts', dir: 'src' }] })
      await settle(20, resolveMention)
      assert.ok(mentionsLayer() === null, 'a late lookup reply never reopens a dismissed popover')
      await press('Escape')
      assert.equal(closeCalls, 1, 'a second Escape closes the SendBox')

      // 4. Empty results use the public EmptyState primitive with the terminal copy.
      await typeIntoSendBox('@zzz')
      await settle()
      mentionReply = async () => ({ items: [] })
      await settle(20, resolveMention)
      const emptyEl = mentionsLayer()?.querySelector<HTMLElement>('.empty-state')
      assert.ok(emptyEl !== null, 'empty results use the public EmptyState primitive')
      assert.match(emptyEl.textContent ?? '', /No matching files/)

      // 5. Lookup failures surface an explicit alert (never a silent fallback).
      await typeIntoSendBox('@err')
      await settle()
      mentionReply = async () => {
        throw new Error('node offline')
      }
      await settle(20, resolveMention)
      const alertEl = mentionsLayer()?.querySelector<HTMLElement>('[role="alert"]')
      assert.ok(alertEl !== null, 'lookup failure renders role=alert')
      assert.match(alertEl.textContent ?? '', /Workspace file list unavailable/)
      assert.equal(sent.length, 0, 'mention interactions never dispatch terminal input')
    } finally {
      await mounted.unmount().catch(() => {})
    }
  })

  test('SendBox / shortcuts render through the shared Radix Popover surface, group by preset, delegate execution, protect native CLI commands, and honor Escape/disabled/modifiers', async () => {
    let closeCalls = 0
    const sent: string[] = []
    const executedBindings: string[] = []
    const prefs = {
      keybindings: [
        {
          id: 'kb-shift-tab',
          label: 'Shift+Tab',
          icon: 'zap',
          steps: [{ kind: 'key' as const, value: 'BTab' }],
          showInDesktop: true,
        },
        {
          id: 'kb-compact',
          label: '/compact',
          icon: 'sparkles',
          steps: [
            { kind: 'text' as const, value: '/compact' },
            { kind: 'delay' as const, value: '40', delayMs: 40 },
            { kind: 'key' as const, value: 'Enter' },
          ],
          showInDesktop: true,
          processes: ['claude'],
        },
        {
          id: 'kb-review-tpl',
          label: 'review-tpl',
          icon: 'code',
          target: 'sendbox' as const,
          steps: [{ kind: 'text' as const, value: '/review' }],
          showInDesktop: true,
          processes: ['claude'],
        },
        {
          id: 'kb-codex-only',
          label: 'codex-help',
          icon: 'terminal',
          steps: [{ kind: 'text' as const, value: '/help' }],
          showInDesktop: true,
          processes: ['codex'],
        },
        {
          id: 'kb-mobile-only',
          label: 'Enter',
          icon: 'corner-down-left',
          steps: [{ kind: 'key' as const, value: 'Enter' }],
          showInDesktop: false,
        },
      ],
      mobileToolbarIds: [],
      updatedAt: 1,
    }
    const harness = createHarness({ locale: 'en' })
    const mounted = await mountInHost(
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
    )
    const typeIntoSendBox = async (value: string): Promise<void> => {
      const ta = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      await act(async () => {
        ta.focus()
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set
        if (setter !== undefined) setter.call(ta, value)
        else ta.value = value
        ta.setSelectionRange(value.length, value.length)
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const press = async (key: string): Promise<void> => {
      const ta = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      await act(async () => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      })
    }
    const slashLayer = (): HTMLElement | null =>
      document.body.querySelector<HTMLElement>('[data-testid="terminal-sendbox-slash"]')

    try {
      const ta = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)

      // Seed one history item so ArrowUp/Down priority can be verified while slash popover is open.
      await typeIntoSendBox('echo prev-history')
      await press('Enter')
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60))
      })
      sent.length = 0

      // 1. Typing `/` opens the shared Radix Popover portal with desktop filtering & active-process scoping (hides unrelated processes on empty query).
      await typeIntoSendBox('/')
      const layer = slashLayer()
      assert.ok(layer !== null, 'slash popover opens on leading /')
      assert.ok(layer.classList.contains('helmx-popover-content'))
      assert.ok(mounted.container.contains(layer) === false, 'portal renders outside SendBox layout')
      assert.ok(document.activeElement === ta, 'opening slash popover preserves textarea focus')
      assert.ok(layer.querySelector('.popover-header-trailing kbd') !== null, 'header shows Kbd nav hint')
      const options = Array.from(layer.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      assert.equal(options.length, 3, 'empty / lists active-process + common shortcuts only (hides codex-only & showInDesktop=false)')
      assert.equal(options[0]?.dataset.active, 'true', 'first matching shortcut is highlighted immediately')

      // 2. ArrowDown navigates list instead of recalling history; Enter executes active-process macro without polluting history.
      assert.equal(options[0]?.textContent?.includes('/compact'), true, 'active-process shortcut ranks ahead of common')
      await press('ArrowDown')
      assert.equal(options[1]?.dataset.active, 'true')
      assert.equal(ta.value, '/', 'ArrowDown never recalls history while slash popover is open')
      await press('ArrowUp')
      assert.equal(options[0]?.dataset.active, 'true')
      await press('Enter')
      assert.ok(slashLayer() === null)
      assert.equal(ta.value, '', 'terminal macro clears /query')
      assert.deepEqual(executedBindings, ['kb-compact'])
      assert.ok(document.activeElement === ta, 'focus remains on textarea after macro run')

      // ArrowUp recalls only real sent text ('echo prev-history'), never the '/...' slash query.
      await press('ArrowUp')
      assert.equal(ta.value, 'echo prev-history')
      await typeIntoSendBox('')

      // 3. Selecting a sendbox-target macro via Tab fills text and suppresses immediate re-open when result starts with '/'.
      await typeIntoSendBox('/rev')
      assert.ok(slashLayer() !== null)
      await press('Tab')
      assert.equal(ta.value, '/review')
      assert.ok(slashLayer() === null, 'filling a /review sendbox macro does not immediately re-open popover')
      assert.ok(document.activeElement === ta)

      // 4. Native CLI command with no matching shortcut hides popover and passes Enter straight through.
      await typeIntoSendBox('/clear')
      assert.ok(slashLayer() === null, 'no matching shortcut hides popover cleanly')
      await press('Enter')
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.equal(sent.some((chunk) => chunk.includes('/clear')), true)
      assert.equal(executedBindings.length, 1, 'native /clear never runs any shortcut macro')
      sent.length = 0

      // 5. Paths & multi-word commands never open the slash popover.
      await typeIntoSendBox('/usr/local')
      assert.ok(slashLayer() === null)
      await typeIntoSendBox('cd /tmp')
      assert.ok(slashLayer() === null)
      await typeIntoSendBox('echo /compact')
      assert.ok(slashLayer() === null)

      // 6. Escape dismisses only the slash popover while preserving text; Enter sends raw text; second Escape closes SendBox.
      await typeIntoSendBox('/com')
      assert.ok(slashLayer() !== null)
      await press('Escape')
      assert.ok(slashLayer() === null, 'first Escape closes only the slash popover')
      assert.equal(closeCalls, 0, 'first Escape does not close SendBox')
      assert.equal(ta.value, '/com', 'Escape preserves typed text')
      await press('Escape')
      assert.equal(closeCalls, 1, 'second Escape reaches SendBox onClose')
    } finally {
      await mounted.unmount().catch(() => {})
    }

    // 7. Mobile mode shows all shortcuts (including showInDesktop=false) and suppresses popover when disabled or modifiers active.
    const mobileMounted = await mountInHost(
      React.createElement(SendBox, {
        terminalId: 'term-slash-mobile',
        preferencesOverride: prefs,
        mode: 'mobile',
        activeModifiers: { ctrl: 'once', alt: 'off', shift: 'off' },
        onSendSequence: () => {},
      }),
      harness,
    )
    try {
      const mobileTa = mobileMounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(mobileTa !== null)
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        if (setter !== undefined) setter.call(mobileTa, '/')
        else mobileTa.value = '/'
        mobileTa.dispatchEvent(new Event('input', { bubbles: true }))
      })
      assert.ok(slashLayer() === null, 'active mobile modifier suppresses slash popover')
    } finally {
      await mobileMounted.unmount().catch(() => {})
    }
  })

  test('createTerminalKeyEventHandler preserves PTY Ctrl+F/K/- across macOS and Linux/Windows while firing workspace chords', () => {
    let searchCalls = 0
    let zoomDirs: string[] = []
    let sendBoxCalls = 0
    let shortcutsCalls = 0
    let clearCalls = 0

    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never

    // 1. macOS: Ctrl+F / Ctrl+K / Ctrl+- ALWAYS go to PTY (return true); Cmd+* triggers UI
    const macHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: true,
      onOpenSearch: () => {
        searchCalls += 1
      },
      onZoom: (dir) => {
        zoomDirs.push(dir)
      },
      onToggleSendBox: () => {
        sendBoxCalls += 1
      },
      onOpenShortcuts: () => {
        shortcutsCalls += 1
      },
      onClearTerminal: () => {
        clearCalls += 1
      },
    })

    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })),
      true,
      'macOS Ctrl+F must pass through to PTY',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })),
      true,
      'macOS Ctrl+K must pass through to PTY',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: '-', ctrlKey: true })),
      true,
      'macOS Ctrl+- must pass through to PTY',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: 'f', metaKey: true })),
      false,
      'macOS Cmd+F opens search',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: 'k', metaKey: true })),
      false,
      'macOS Cmd+K passes through to Host Omnibox',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: '-', metaKey: true })),
      false,
      'macOS Cmd+- zooms out',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: 'e', metaKey: true, shiftKey: true })),
      false,
      'macOS Cmd+Shift+E toggles SendBox',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: 'm', metaKey: true, shiftKey: true })),
      false,
      'macOS Cmd+Shift+M opens shortcuts palette',
    )
    assert.equal(
      macHandler(new KeyboardEvent('keydown', { key: 'l', metaKey: true, shiftKey: true })),
      false,
      'macOS Cmd+Shift+L clears terminal',
    )
    assert.equal(searchCalls, 1)
    assert.deepEqual(zoomDirs, ['out'])
    assert.equal(sendBoxCalls, 1)
    assert.equal(shortcutsCalls, 1)
    assert.equal(clearCalls, 1)

    // 2. Linux/Windows: raw Ctrl+F / Ctrl+K / Ctrl+- go to PTY; Ctrl+Shift+* triggers UI
    const linuxHandler = createTerminalKeyEventHandler({
      getTerminal: () => fakeTerm,
      isMac: false,
      onOpenSearch: () => {
        searchCalls += 1
      },
      onZoom: (dir) => {
        zoomDirs.push(dir)
      },
      onToggleSendBox: () => {
        sendBoxCalls += 1
      },
      onOpenShortcuts: () => {
        shortcutsCalls += 1
      },
      onClearTerminal: () => {
        clearCalls += 1
      },
    })

    assert.equal(
      linuxHandler(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })),
      true,
      'Linux/Win Ctrl+F must pass through to PTY',
    )
    assert.equal(
      linuxHandler(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })),
      true,
      'Linux/Win Ctrl+K must pass through to PTY',
    )
    assert.equal(
      linuxHandler(new KeyboardEvent('keydown', { key: '-', ctrlKey: true })),
      true,
      'Linux/Win Ctrl+- must pass through to PTY',
    )
    assert.equal(
      linuxHandler(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true })),
      false,
      'Linux/Win Ctrl+Shift+F opens search',
    )
    assert.equal(
      linuxHandler(new KeyboardEvent('keydown', { key: '_', ctrlKey: true, shiftKey: true })),
      false,
      'Linux/Win Ctrl+Shift+- zooms out',
    )
    assert.equal(
      linuxHandler(new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, shiftKey: true })),
      false,
    )
    assert.equal(searchCalls, 2)
    assert.deepEqual(zoomDirs, ['out', 'out'])
    assert.equal(sendBoxCalls, 2)
  })

  test('TerminalOverviewStage filters by status, restarts exited cards, and triggers prune_exited; sidebar exposes Overview entry and collapsed attention light', async () => {
    const actionCalls: Array<{ id: string; input: unknown }> = []
    const sessions = [
      {
        id: 't_run',
        nodeId: 'local',
        cwd: '/repo/a',
        title: 'Running Shell',
        presetId: 'shell',
        generation: 1,
        createdAt: 1_700_000_001_000,
        desiredState: 'open' as const,
      },
      {
        id: 't_attn',
        nodeId: 'gpu-01',
        cwd: '/repo/b',
        title: 'Agy Review',
        presetId: 'agy',
        generation: 1,
        createdAt: 1_700_000_002_000,
        desiredState: 'open' as const,
      },
      {
        id: 't_exit0',
        nodeId: 'local',
        cwd: '/repo/c',
        title: 'Clean Exited',
        presetId: 'shell',
        generation: 1,
        createdAt: 1_700_000_003_000,
        desiredState: 'open' as const,
      },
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
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: { items: sessions },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: summary,
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
      onAction: async (actionId, input) => {
        actionCalls.push({ id: actionId, input })
        if (actionId === 'list') {
          return {
            items: sessions.map((s) => ({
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
              nodeOnline: true,
            })),
          }
        }
        if (actionId === 'prune_exited') {
          return { closedIds: ['t_exit0'], tombstonedIds: [], skippedCount: 2 }
        }
        return { ok: true }
      },
    })

    const mounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, { inlineDrawer: true }),
      harness,
      { hosted: true, multiDocHosted: true },
    )
    try {
      // Wait for overview hydration
      await act(async () => {
        await Promise.resolve()
      })

      // Open sidebar popover (unhosted test renders sidebar in list-tree popover)
      const sidebarToggle = mounted.container.querySelector(
        'button[aria-label="Terminals"]',
      ) as HTMLButtonElement | null
      assert.ok(sidebarToggle !== null)
      await act(async () => {
        sidebarToggle.click()
      })
      const overviewBtn = document.body.querySelector(
        '[data-testid="terminal-sidebar-all-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(overviewBtn !== null)

      // Sidebar rows keep preset icons on the left and place StatusLight in right trailing slot
      assert.ok(
        document.body.querySelector('.term-sidebar-row-main .helmx-status-light') === null,
        'TerminalSidebar never renders StatusLight inside .term-sidebar-row-main',
      )
      assert.equal(
        document.body.querySelectorAll('.term-sidebar-row-trailing .term-sidebar-status-slot .helmx-status-light').length,
        2,
        'TerminalSidebar renders active StatusLights (t_run, t_attn) in right .term-sidebar-status-slot',
      )

      // Collapsing gpu-01 node group surfaces collapsed attention StatusLight
      const gpuToggle = [
        ...document.body.querySelectorAll<HTMLButtonElement>('.term-node-group-toggle'),
      ].find((b) => b.textContent?.includes('gpu-01'))
      assert.ok(gpuToggle !== undefined)
      await act(async () => {
        gpuToggle.click()
      })
      assert.ok(
        document.body.querySelector('[data-testid="terminal-node-collapsed-attention-gpu-01"]') !==
          null,
      )
      // Close sidebar popover before interacting with overview stage
      await act(async () => {
        sidebarToggle.click()
      })

      // Overview cards place StatusLight in SelectCard's right-aligned status slot (never in badges)
      assert.equal(
        mounted.container.querySelectorAll('[data-testid="terminal-overview-card"] .helmx-select-card-status .helmx-status-light').length,
        2,
      )
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-overview-card"] .helmx-select-card-badges .helmx-status-light') === null,
      )

      // Status filter pills filter overview cards
      const exitedTab = mounted.container.querySelector(
        '[data-testid="terminal-overview-filter-exited"]',
      ) as HTMLButtonElement | null
      assert.ok(exitedTab !== null)
      await act(async () => {
        exitedTab.click()
      })
      const exitedCards = mounted.container.querySelectorAll('[data-testid="terminal-overview-card"]')
      assert.equal(exitedCards.length, 1)
      assert.equal(exitedCards[0]?.getAttribute('data-terminal-id'), 't_exit0')

      // Exited card exposes Restart inside its single fixed `...` actions menu
      const exitedMenuBtn = mounted.container.querySelector(
        '[data-testid="terminal-overview-actions-t_exit0"]',
      ) as HTMLButtonElement | null
      assert.ok(exitedMenuBtn !== null)
      await act(async () => {
        exitedMenuBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 20))
      })
      const restartItem = document.body.querySelector<HTMLElement>(
        '[data-testid="terminal-overview-restart-t_exit0"]',
      )
      assert.ok(restartItem !== null)
      await act(async () => {
        restartItem.click()
      })
      assert.ok(actionCalls.some((c) => c.id === 'restart'))

      // Clean Exited button opens ConfirmDialog and invokes prune_exited on confirm
      const pruneBtn = mounted.container.querySelector(
        '[data-testid="terminal-overview-prune-exited"]',
      ) as HTMLButtonElement | null
      assert.ok(pruneBtn !== null)
      await act(async () => {
        pruneBtn.click()
      })
      const confirmPruneBtn = [
        ...mounted.container.querySelectorAll<HTMLButtonElement>('button'),
      ].find((b) => b.textContent?.trim() === 'Clean Exited' && b.className.includes('danger'))
      assert.ok(confirmPruneBtn !== undefined)
      await act(async () => {
        confirmPruneBtn.click()
      })
      assert.ok(actionCalls.some((c) => c.id === 'prune_exited'))
    } finally {
      await mounted.unmount().catch(() => {})
    }
  })

  test('XtermManager preserves bottom-pinning and mid-history position across Activity wake, ResizeObserver 0x0 unhide, and terminal.onScroll without synthetic scrollLines nudges', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    const scrollbackEvents: Array<{ scrolledUp: boolean; newLines: number }> = []
    const scrollPosEvents: boolean[] = []
    const observedCallbacks: Array<(entries: ResizeObserverEntry[]) => void> = []

    const origResizeObserver = globalThis.ResizeObserver
    class ControlledResizeObserver {
      constructor(cb: (entries: ResizeObserverEntry[]) => void) {
        observedCallbacks.push(cb)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ControlledResizeObserver

    let containerSize = { width: 390, height: 640 }
    const container = document.createElement('div')
    document.body.appendChild(container)
    Object.defineProperty(container, 'clientWidth', {
      configurable: true,
      get: () => containerSize.width,
    })
    Object.defineProperty(container, 'clientHeight', {
      configurable: true,
      get: () => containerSize.height,
    })
    container.getBoundingClientRect = () =>
      ({
        width: containerSize.width,
        height: containerSize.height,
        top: 0,
        left: 0,
        right: containerSize.width,
        bottom: containerSize.height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect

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

      // 1. Pinned at bottom: hide -> wake stays pinned at bottom with zero synthetic scrollLines nudges or flicker.
      term.buffer.active.baseY = 80
      term.buffer.active.viewportY = 80
      term.scrollLinesCalls.length = 0
      scrollbackEvents.length = 0
      scrollPosEvents.length = 0

      manager.setActive(false)
      manager.setActive(true)

      assert.deepEqual(term.scrollLinesCalls, [], 'xterm 6.0 virtual viewport needs zero synthetic scrollLines nudges on wake')
      assert.equal(term.buffer.active.viewportY, 80, 'viewportY must remain pinned at baseY')
      assert.deepEqual(scrollbackEvents, [], 'wake while pinned must not emit scrolledUp flicker')
      assert.deepEqual(scrollPosEvents, [], 'wake while pinned must not emit atBottom flicker')

      // 2. User scrolls up via terminal.onScroll (fired natively by xterm 6.0 on wheel/scrollbar/touch):
      term.scrollToLine(30)
      assert.deepEqual(
        scrollbackEvents,
        [{ scrolledUp: true, newLines: 0 }],
        'terminal.onScroll up must immediately report scrolledUp=true',
      )

      // 3. Hide -> wake while scrolled up mid-history must NOT call scrollToBottom() and must preserve line 30.
      const scrollBottomBeforeMid = term.scrollBottomCount
      scrollbackEvents.length = 0

      manager.setActive(false)
      manager.setActive(true)

      assert.equal(term.scrollBottomCount, scrollBottomBeforeMid, 'wake while scrolled up must not jump to bottom')
      assert.equal(term.buffer.active.viewportY, 30, 'wake while mid-history must preserve exact viewportY')
      assert.deepEqual(scrollbackEvents, [], 'mid-history wake must not flicker scrollback state')

      // 4. User scrolls back to bottom via terminal.onScroll: clears scrolledUp immediately.
      term.scrollToLine(80)
      assert.deepEqual(
        scrollbackEvents,
        [{ scrolledUp: false, newLines: 0 }],
        'scrolling back to bottom must immediately clear scrolledUp',
      )

      // 5. ResizeObserver 0x0 -> 390x640 while fitFrozen=true must not trigger FitAddon.fit()
      manager.setFitFrozen(true)
      const fitsBeforeZeroCycle = tracker.fits
      containerSize = { width: 0, height: 0 }
      for (const cb of observedCallbacks) {
        cb([{ contentRect: { width: 0, height: 0 } } as ResizeObserverEntry])
      }
      containerSize = { width: 390, height: 640 }
      for (const cb of observedCallbacks) {
        cb([{ contentRect: { width: 390, height: 640 } } as ResizeObserverEntry])
      }
      assert.equal(tracker.fits, fitsBeforeZeroCycle, 'ResizeObserver while fitFrozen must not trigger FitAddon.fit()')
    } finally {
      manager.dispose()
      container.remove()
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origResizeObserver
    }
  })

  test('PC terminal screen auto-focuses xterm on activate while mobile stays unfocused, workbench avoids passive focus theft, and ... menu stepper adjusts font size without closing', async () => {
    ensureHappyDom({ react: React })
    const origMatchMedia = window.matchMedia
    let mobileViewport = false
    window.matchMedia = ((query: string): MediaQueryList => {
      const matches = mobileViewport && (query.includes('max-width: 860px') || query.includes('pointer: coarse'))
      return {
        matches,
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return false
        },
      } as unknown as MediaQueryList
    }) as typeof window.matchMedia

    const flushFrame = async (): Promise<void> => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30))
      })
    }

    const sessionA = {
      id: 'term_focus_a',
      nodeId: 'local',
      cwd: '/repo/a',
      title: 'Shell A',
      presetId: 'shell',
      generation: 1,
      conversationId: 7,
      createdAt: 1000,
      desiredState: 'open' as const,
    }
    const sessionB = {
      id: 'term_focus_b',
      nodeId: 'local',
      cwd: '/repo/a',
      title: 'Shell B',
      presetId: 'shell',
      generation: 1,
      conversationId: 7,
      createdAt: 2000,
      desiredState: 'open' as const,
    }

    const baseHarness = () =>
      createHarness({
        locale: 'zh-CN',
        theme: 'dark',
        docs: {
          [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: { items: [sessionA, sessionB] },
          [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
            attentionCount: 0,
            attentionTone: 'neutral',
            hasWorking: false,
            items: [
              { id: 'term_focus_a', processState: 'running', signalKind: 'unknown', unreadAttention: false, attachedClients: 1 },
              { id: 'term_focus_b', processState: 'running', signalKind: 'unknown', unreadAttention: false, attachedClients: 1 },
            ],
          },
          [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
        },
      })

    try {
      // 1. PC TerminalWorkspaceScreen auto-focuses xterm on mount & inline ... menu font stepper keeps menu open
      mobileViewport = false
      const pcHarness = baseHarness()
      const pcXterm = createFakeXtermCtors()
      const mountedPc = await mountInHost(
        React.createElement(TerminalWorkspaceScreen, {
          inlineDrawer: true,
          params: { id: 'term_focus_a' },
          xtermCtors: pcXterm.ctors,
          wsOptionsOverride: { WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket },
        }),
        pcHarness,
      )
      try {
        await flushFrame()
        assert.ok(pcXterm.tracker.terminals.length >= 1)
        const term = pcXterm.tracker.terminals[0]!
        assert.ok(term.focusCount >= 1, 'PC full-screen terminal must auto-focus xterm on mount')
        assert.equal(term.options['fontSize'], 14, 'PC terminal must default to 14px')

        // Open ... menu -> inline font stepper should stay open across +/- clicks and reset back to 14px
        const menuTrigger = mountedPc.container.querySelector(
          '[data-testid="terminal-more-menu-trigger"]',
        ) as HTMLButtonElement | null
        assert.ok(menuTrigger !== null)
        await act(async () => {
          menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
          menuTrigger.click()
        })
        await flushFrame()

        const incBtn = mountedPc.container.querySelector(
          '[data-testid="terminal-menu-font-increase"]',
        ) as HTMLButtonElement | null
        const decBtn = mountedPc.container.querySelector(
          '[data-testid="terminal-menu-font-decrease"]',
        ) as HTMLButtonElement | null
        const resetBtn = mountedPc.container.querySelector(
          '[data-testid="terminal-menu-reset-font"]',
        ) as HTMLButtonElement | null
        assert.ok(incBtn !== null && decBtn !== null && resetBtn !== null)
        assert.equal(resetBtn.textContent, '14px')
        assert.equal(resetBtn.disabled, true)

        await act(async () => {
          incBtn.click()
        })
        await flushFrame()
        // Menu stays mounted & live fontSize updates to 15px
        assert.ok(
          mountedPc.container.querySelector('[data-testid="terminal-menu-font-size-row"]') !== null,
          'clicking + inside ... menu font stepper must not close the menu',
        )
        assert.equal(term.options['fontSize'], 15)
        assert.equal(resetBtn.textContent, '15px')
        assert.equal(resetBtn.disabled, false)

        await act(async () => {
          incBtn.click()
        })
        await flushFrame()
        assert.equal(term.options['fontSize'], 16)

        await act(async () => {
          resetBtn.click()
        })
        await flushFrame()
        assert.equal(term.options['fontSize'], 14)
        assert.equal(resetBtn.disabled, true)

        await act(async () => {
          decBtn.click()
        })
        await flushFrame()
        assert.equal(term.options['fontSize'], 13)

        // Leave the PC size persisted at 12px so the mobile default (13px) below is provably independent.
        await act(async () => {
          decBtn.click()
        })
        await flushFrame()
        assert.equal(term.options['fontSize'], 12)
      } finally {
        await mountedPc.unmount()
      }

      // 2. PC TerminalWorkspaceScreen does NOT steal focus when an external editable input (e.g. Composer) holds focus
      const externalComposer = document.createElement('textarea')
      document.body.appendChild(externalComposer)
      externalComposer.focus()
      assert.ok(document.activeElement === externalComposer)
      const guardedXterm = createFakeXtermCtors()
      const mountedGuarded = await mountInHost(
        React.createElement(TerminalWorkspaceScreen, {
          inlineDrawer: true,
          params: { id: 'term_focus_a' },
          xtermCtors: guardedXterm.ctors,
          wsOptionsOverride: { WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket },
        }),
        baseHarness(),
      )
      try {
        await flushFrame()
        assert.equal(
          guardedXterm.tracker.terminals[0]!.focusCount,
          0,
          'must not steal focus when another textarea already owns focus',
        )
      } finally {
        await mountedGuarded.unmount()
        externalComposer.remove()
      }

      // 3. PC TerminalWorkspaceScreen does NOT auto-focus while create drawer is open (?create=1)
      const drawerXterm = createFakeXtermCtors()
      const mountedWithDrawer = await mountInHost(
        React.createElement(TerminalWorkspaceScreen, {
          inlineDrawer: true,
          params: { id: 'term_focus_a', create: '1' },
          xtermCtors: drawerXterm.ctors,
          wsOptionsOverride: { WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket },
        }),
        baseHarness(),
      )
      try {
        await flushFrame()
        assert.equal(
          drawerXterm.tracker.terminals[0]!.focusCount,
          0,
          'must not steal focus from open CreateTerminalDrawer',
        )
      } finally {
        await mountedWithDrawer.unmount()
      }

      // 4. PC TerminalWorkbenchPanel does NOT steal focus on passive mount (preserves Conversation Composer focus)
      const wbXterm = createFakeXtermCtors()
      const mountedWb = await mountInHost(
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
          wsOptionsOverride: { WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket },
        }),
        baseHarness(),
      )
      try {
        await flushFrame()
        assert.equal(
          wbXterm.tracker.terminals[0]!.focusCount,
          0,
          'right-stage Workbench terminal must not steal focus on passive conversation mount',
        )
      } finally {
        await mountedWb.unmount()
      }

      // 5. Mobile viewport stays completely unfocused and defaults independently to 13px (unaffected by PC persisted 12px)
      mobileViewport = true
      const mobXterm = createFakeXtermCtors()
      const mountedMob = await mountInHost(
        React.createElement(TerminalWorkspaceScreen, {
          inlineDrawer: true,
          params: { id: 'term_focus_a' },
          xtermCtors: mobXterm.ctors,
          wsOptionsOverride: { WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket },
        }),
        baseHarness(),
      )
      try {
        await flushFrame()
        assert.equal(
          mobXterm.tracker.terminals[0]!.focusCount,
          0,
          'mobile terminal must never auto-focus xterm on mount',
        )
        assert.equal(
          mobXterm.tracker.terminals[0]!.options['fontSize'],
          13,
          'mobile terminal must keep its independent 13px default even when PC persisted 12px',
        )
      } finally {
        await mountedMob.unmount()
      }
    } finally {
      window.matchMedia = origMatchMedia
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
    for (const [presetId, expectedByte] of [
      ['agy', '\x1f'],
      ['shell', '\x1a'],
    ] as const) {
      const { ctors, tracker } = createFakeXtermCtors()
      const sockets: FakeWebSocket[] = []
      const controllerRef = React.createRef<TerminalViewportController>()
      const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })
      const mounted = await mountInHost(
        React.createElement(TerminalViewport, {
          terminal: {
            id: `term_ctrlz_${presetId}`,
            nodeId: 'local',
            cwd: '/workspace/app',
            title: presetId,
            presetId,
            generation: 1,
            createdAt: 1000,
            desiredState: 'open' as const,
            processState: 'running' as const,
            agentSignal: { kind: 'idle_hint' as const, source: 'tmux_meta' as const, confidence: 'high' as const, updatedAt: 1000 },
            unreadAttention: false,
            attachedClients: 1,
            nodeOnline: true,
          },
          active: true,
          controllerRef,
          wsOptionsOverride: {
            requestTicket: async () => `tkt-${presetId}`,
            webSocketFactory: (url) => {
              const ws = new FakeWebSocket(url)
              sockets.push(ws)
              return ws
            },
          },
          xtermCtors: ctors,
        }),
        harness,
      )
      try {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.equal(sockets.length, 1)
        const ws = sockets[0]!
        await act(async () => {
          ws.emitOpen()
          ws.emitJson({ type: 'ok' })
          ws.emitJson({ type: 'status', phase: 'ready' })
        })
        ws.sent.length = 0

        await act(async () => {
          controllerRef.current?.sendSequence('\x1a')
          tracker.terminals[0]?.emitUserInput('\x1a')
        })
        const dataFrames = ws.sent
          .filter((m): m is string => typeof m === 'string')
          .map((m) => JSON.parse(m) as { type?: string; data?: string })
          .filter((m) => m.type === 'data')
        assert.deepEqual(
          dataFrames.map((m) => m.data),
          [expectedByte, expectedByte],
          `preset '${presetId}' must forward ${JSON.stringify(expectedByte)}`,
        )
      } finally {
        await mounted.unmount()
      }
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
      assert.ok(textarea !== null && textarea !== undefined, 'xterm mounts helper textarea')

      // Simulate xterm's bubble-phase listener calling stopPropagation()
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
      assert.equal(capturedFiles.length, 1, 'capture-phase handler receives file paste first')
      assert.equal(bubbleReachedTextarea, false, 'file paste stops before xterm bubble handler')
    } finally {
      mgr.dispose()
      host.remove()
    }

    // Verify SendBox accepts arbitrary files (no accept attribute), blocks dispatch mid-upload, and inserts at live caret
    const sent: string[] = []
    const uploadedBatches: File[][] = []
    let releaseUpload: ((paths: readonly string[]) => void) | null = null
    const mounted = await mountInHost(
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
    )
    try {
      const textarea = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(textarea !== null, 'SendBox textarea renders')
      const fileInput = mounted.container.querySelector<HTMLInputElement>(
        '[data-testid="terminal-sendbox-file-input"]',
      )
      assert.ok(fileInput !== null, 'SendBox hidden file input renders')
      assert.equal(fileInput.getAttribute('accept'), null, 'SendBox file input must allow arbitrary files')

      const addMenuBtn = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-sendbox-add-menu"]',
      )
      assert.ok(addMenuBtn !== null, 'SendBox renders unified [+] add menu when both terminalId and onUploadAttachments are wired')

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(textarea, 'check this')
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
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
      const sendBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="terminal-sendbox-send"]')
      assert.equal(sendBtn?.disabled, true, 'Send button must stay disabled while attachment upload is in flight')

      // User continues typing while attachment uploads -> insertion uses live caret instead of splitting stale offset
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(textarea, 'check this file:')
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
        textarea.setSelectionRange(16, 16)
      })

      await act(async () => {
        releaseUpload?.(['/home/u/.helmx/attachments/term_sb_file/20261208-120000-cafebabe-metrics.csv'])
        await new Promise((r) => setTimeout(r, 10))
      })

      assert.equal(sent.length, 0, 'SendBox file paste must NOT dispatch directly to PTY before user submits')
      assert.equal(
        textarea.value,
        'check this file: /home/u/.helmx/attachments/term_sb_file/20261208-120000-cafebabe-metrics.csv ',
      )
    } finally {
      await mounted.unmount()
    }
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
    const sockets: FakeWebSocket[] = []
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })

    const makeTerminal = (overrides: Record<string, unknown> = {}) => ({
      id: 'term-pill-1',
      nodeId: 'local',
      cwd: '/workspace/app',
      title: 'shell @ app',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'unknown' as const,
        source: 'none' as const,
        confidence: 'low' as const,
        updatedAt: 1000,
      },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
      ...overrides,
    })

    let restartCount = 0
    const controllerRef = React.createRef<TerminalViewportController>()
    const wsOptions = {
      requestTicket: async () => 'tkt-pill',
      webSocketFactory: (url: string) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
      reconnectDelaysMs: [25, 25, 200],
    }

    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal: makeTerminal(),
        active: true,
        reconnectGraceMs: 120,
        controllerRef,
        onRestart: () => {
          restartCount += 1
        },
        wsOptionsOverride: wsOptions,
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      const ws1 = sockets[0]!
      await act(async () => {
        ws1.emitOpen()
        ws1.emitJson({ type: 'ok' })
      })

      // Open desktop SendBox, focus textarea, and draft text before simulating a transient mobile-style disconnect
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      const textarea = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      const sendBtn = mounted.container.querySelector<HTMLButtonElement>(
        '.term-sendbox-split-main',
      )
      assert.ok(textarea !== null && sendBtn !== null)
      await act(async () => {
        textarea.focus()
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(textarea, 'echo pasted-from-clipboard')
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      })
      assert.ok(document.activeElement === textarea)

      // 1. Transient WS drop within 120ms grace window: ZERO pill shown, SendBox textarea stays enabled & focused!
      await act(async () => {
        ws1.emitClose(1006, 'transient_drop')
      })
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]') === null,
        'transient disconnect must stay silent during grace window',
      )
      assert.equal(textarea.disabled, false, 'SendBox draft textarea must remain editable across reconnect')
      assert.ok(document.activeElement === textarea, 'SendBox textarea must not lose focus on transient disconnect')
      assert.equal(sendBtn.disabled, true, 'SendBox submit button stays honestly locked until reconnected')

      // Recover within grace window (< 120ms) -> pill never flashed at all
      await act(async () => {
        await new Promise((r) => setTimeout(r, 35))
      })
      const ws2 = sockets[1]!
      await act(async () => {
        ws2.emitOpen()
        ws2.emitJson({ type: 'ok' })
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]') === null)
      assert.equal(sendBtn.disabled, false)

      // 2. Disconnect again, and press a key in xterm BEFORE grace expires -> pill reveals immediately (0ms)!
      await act(async () => {
        ws2.emitClose(1006, 'drop_with_typing')
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]') === null)
      await act(async () => {
        tracker.terminals[0]!.emitUserInput('a')
      })
      const earlyPill = mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]')
      assert.ok(earlyPill !== null, 'blocked user typing must reveal reconnecting pill immediately')
      assert.equal(earlyPill.classList.contains('term-status-pill--warn'), false, 'initial reconnecting pill uses calm neutral tone')
      assert.ok((earlyPill.textContent ?? '').includes('正在重连'))

      // 3. Let 2 more reconnect attempts fail (total failures >= 3) -> escalates to subtle `--warn` + search collision offset
      await act(async () => {
        await new Promise((r) => setTimeout(r, 35))
      })
      const ws3 = sockets[2]!
      await act(async () => {
        ws3.emitClose(1006, 'fail_2')
        await new Promise((r) => setTimeout(r, 35))
      })
      const ws4 = sockets[3]!
      await act(async () => {
        ws4.emitClose(1006, 'fail_3')
        controllerRef.current?.openSearch()
      })
      const stalledPill = mounted.container.querySelector('[data-testid="terminal-reconnecting-banner"]')
      assert.ok(stalledPill !== null)
      assert.equal(stalledPill.classList.contains('term-status-pill--warn'), true)
      assert.equal(stalledPill.classList.contains('term-status-pill--below-search'), true)
      assert.ok((stalledPill.textContent ?? '').includes('连接中断'))

      // 4. Non-retryable close (4009) renders honest error pill with input locked
      await act(async () => {
        controllerRef.current?.closeSearch()
        await new Promise((r) => setTimeout(r, 210))
      })
      const ws5 = sockets[sockets.length - 1]!
      await act(async () => {
        ws5.emitClose(4009, 'plugin_stopped')
      })
      const errPill = mounted.container.querySelector('[data-testid="terminal-error-banner"]')
      assert.ok(errPill !== null)
      assert.equal(errPill.classList.contains('term-status-pill--err'), true)
      assert.equal(
        mounted.container.querySelector('[data-testid="terminal-viewport"]')?.getAttribute('data-input-locked'),
        'true',
      )

      // 5. Reconnect back to healthy, then transition to `exited` -> floating pill supports Restart & `×` dismiss
      const retryBtn = errPill.querySelector('button') as HTMLButtonElement | null
      assert.ok(retryBtn !== null)
      await act(async () => {
        retryBtn.click()
        await new Promise((r) => setTimeout(r, 10))
      })
      const ws6 = sockets[sockets.length - 1]!
      await act(async () => {
        ws6.emitOpen()
        ws6.emitJson({ type: 'ok' })
      })
      await mounted.rerender(
        React.createElement(TerminalViewport, {
          terminal: makeTerminal({ processState: 'exited', exitCode: 0 }),
          active: true,
          reconnectGraceMs: 120,
          controllerRef,
          onRestart: () => {
            restartCount += 1
          },
          wsOptionsOverride: wsOptions,
          xtermCtors: ctors,
        }),
      )
      const exitedPill = mounted.container.querySelector('[data-testid="terminal-exited-banner"]')
      assert.ok(exitedPill !== null)
      assert.ok((exitedPill.textContent ?? '').includes('进程已退出 (exit 0)'))
      const pillButtons = exitedPill.querySelectorAll('button')
      assert.equal(pillButtons.length, 2)
      await act(async () => {
        ;(pillButtons[0] as HTMLButtonElement).click()
      })
      assert.equal(restartCount, 1)
      await act(async () => {
        ;(pillButtons[1] as HTMLButtonElement).click()
      })
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-exited-banner"]') === null,
        'clicking dismiss button hides exited pill so line 1 of output can be inspected unobstructed',
      )
    } finally {
      await mounted.unmount()
    }
  })

  test('TerminalViewport performs atomic hydration on reset+snapshot+ready and repaints canvas on document visibilitychange hidden -> visible', async () => {
    const sockets: FakeWebSocket[] = []
    const { ctors, tracker } = createFakeXtermCtors()
    const harness = createHarness({ locale: 'zh-CN', theme: 'dark' })

    const origGetBcr = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function () {
      return {
        width: 800,
        height: 400,
        top: 0,
        left: 0,
        right: 800,
        bottom: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    }

    let visState: DocumentVisibilityState = 'visible'
    const origVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visState,
    })

    const terminal = {
      id: 'term_vis_restore',
      title: 'Visibility Restore',
      nodeId: 'local',
      cwd: '/repo',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: {
        kind: 'idle_hint' as const,
        confidence: 'medium' as const,
        source: 'tmux_meta' as const,
        updatedAt: 1000,
      },
      unreadAttention: false,
      attachedClients: 1,
      nodeOnline: true,
    }

    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal,
        active: true,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-vis-restore',
          webSocketFactory: (url) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
        },
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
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
      assert.equal(fakeTerm.resetCount, 0, 'reset stays staged until snapshot bytes or ready arrive (no black flash)')

      await act(async () => {
        ws.emitBinary(new TextEncoder().encode('snapshot body'))
        fakeTerm.buffer.active.baseY = 200
        fakeTerm.buffer.active.viewportY = 200
        fakeTerm.emitWriteParsed()
        ws.emitJson({ type: 'status', phase: 'ready' })
      })
      assert.equal(fakeTerm.resetCount, 1, 'snapshot write flushes staged reset atomically')
      assert.equal(fakeTerm.buffer.active.viewportY, 200)

      // Returning from background (`hidden` -> `visible`) repaints canvas and restores bottom if pinned
      const refreshBeforeVis = fakeTerm.refreshCount
      await act(async () => {
        visState = 'hidden'
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await act(async () => {
        visState = 'visible'
        document.dispatchEvent(new Event('visibilitychange'))
      })
      assert.ok(fakeTerm.refreshCount > refreshBeforeVis, 'returning from background repaints canvas')
    } finally {
      Element.prototype.getBoundingClientRect = origGetBcr
      if (origVisDesc) {
        Object.defineProperty(document, 'visibilityState', origVisDesc)
      } else {
        delete (document as unknown as Record<string, unknown>)['visibilityState']
      }
      await mounted.unmount().catch(() => {})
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

    try {
      // Run headless real @xterm/xterm@6.0 buffer without DOM mount (Happy-DOM has 0px cell metrics;
      // real rendered DOM scroll behavior is verified in Chromium).
      realMgr.instance.resize(80, 24)
      await writeAndFlush(realMgr, makeLines(1, 300))

      // User scrolls up to read entry #81 (row 80)
      realMgr.instance.scrollToLine(80)
      const expectedTopLine = realMgr.instance.buffer.active.getLine(80)?.translateToString(true)
      assert.equal(expectedTopLine, 'entry #81 checksum_1377')
      assert.equal(realMgr.instance.buffer.active.viewportY, 80)
      scrollbackEvents.length = 0

      // 1. Phone locks & unlocks -> silent reconnect sends reset + snapshot with 60 new lines appended + status ready
      realMgr.applyReset({
        seq: 50,
        cols: 80,
        rows: 24,
        alternateOn: false,
        cursorX: 0,
        cursorY: 23,
        cursorVisible: true,
      })
      // Must NOT flicker scrolledUp: false during reset while restoring a saved history anchor!
      assert.deepEqual(
        scrollbackEvents,
        [],
        'applyReset must not flicker scrolledUp=false while preserving a scrolled-up history anchor',
      )
      realMgr.writeBinary(new TextEncoder().encode(makeLines(1, 360) + '\x1b[0m\x1b[?25h\x1b[24;1H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      const buf1 = realMgr.instance.buffer.active
      assert.equal(
        buf1.getLine(buf1.viewportY)?.translateToString(true),
        expectedTopLine,
        'silent reconnect with appended output must stay on exact entry #81 instead of jumping to bottom',
      )
      assert.equal(buf1.viewportY, 80)
      assert.ok(buf1.baseY > 300)
      assert.ok(
        scrollbackEvents.some((e) => e.scrolledUp === true && e.newLines >= 60),
        'restored scrolled-up state must report newly appended lines since before reconnect',
      )

      // 2. Second reconnect where oldest 30 lines rolled off the top AND double-reset happens before snapshot arrives!
      scrollbackEvents.length = 0
      realMgr.applyReset({
        seq: 60,
        cols: 80,
        rows: 24,
        alternateOn: false,
        cursorX: 0,
        cursorY: 23,
        cursorVisible: true,
      })
      // Second back-to-back reset before first snapshot arrives must NOT wipe the captured anchor
      realMgr.applyReset({
        seq: 61,
        cols: 80,
        rows: 24,
        alternateOn: false,
        cursorX: 0,
        cursorY: 23,
        cursorVisible: true,
      })
      realMgr.writeBinary(new TextEncoder().encode(makeLines(31, 410) + '\x1b[0m\x1b[?25h\x1b[24;1H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      const buf2 = realMgr.instance.buffer.active
      assert.equal(
        buf2.getLine(buf2.viewportY)?.translateToString(true),
        expectedTopLine,
        'double reset + top roll-off must still restore exact entry #81 via content anchor',
      )
      assert.equal(buf2.viewportY, 50)

      // 3. Reconnect after explicit `clear` (empty snapshot, baseY === 0) clears scrolledUp cleanly
      scrollbackEvents.length = 0
      realMgr.applyReset({
        seq: 70,
        cols: 80,
        rows: 24,
        alternateOn: false,
        cursorX: 0,
        cursorY: 0,
        cursorVisible: true,
      })
      realMgr.writeBinary(new TextEncoder().encode('prompt$ \x1b[0m\x1b[?25h\x1b[1;9H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      assert.equal(realMgr.instance.buffer.active.baseY, 0)
      assert.deepEqual(
        scrollbackEvents[scrollbackEvents.length - 1],
        { scrolledUp: false, newLines: 0 },
        'empty cleared snapshot must clear scrolledUp=false',
      )

      // 4. Reconnect into alternate screen (vim/htop) clears anchor & scrolledUp cleanly
      await writeAndFlush(realMgr, makeLines(1, 200))
      realMgr.instance.scrollToLine(40)
      scrollbackEvents.length = 0
      realMgr.applyReset({
        seq: 80,
        cols: 80,
        rows: 24,
        alternateOn: true,
        cursorX: 0,
        cursorY: 0,
        cursorVisible: true,
      })
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))
      assert.deepEqual(
        scrollbackEvents[scrollbackEvents.length - 1],
        { scrolledUp: false, newLines: 0 },
        'alternate screen reset must clear scrolledUp=false',
      )

      // 5. User clicking scrollToBottom() during in-flight hydration cancels anchor restore immediately
      realMgr.applyReset({
        seq: 85,
        cols: 80,
        rows: 24,
        alternateOn: false,
        cursorX: 0,
        cursorY: 23,
        cursorVisible: true,
      })
      await writeAndFlush(realMgr, makeLines(1, 200))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 20))
      realMgr.instance.scrollToLine(40)
      realMgr.applyReset({
        seq: 90,
        cols: 80,
        rows: 24,
        alternateOn: false,
        cursorX: 0,
        cursorY: 23,
        cursorVisible: true,
      })
      realMgr.scrollToBottom()
      realMgr.writeBinary(new TextEncoder().encode(makeLines(1, 240) + '\x1b[0m\x1b[?25h\x1b[24;1H'))
      realMgr.completeHydration()
      await new Promise((r) => setTimeout(r, 60))

      const buf5 = realMgr.instance.buffer.active
      assert.equal(
        buf5.viewportY,
        buf5.baseY,
        'explicit scrollToBottom during hydration must cancel saved anchor and stay at bottom',
      )
    } finally {
      realMgr.dispose()
      container.remove()
    }
  })

  test('CreateTerminalDrawer skips stale-node probe on open, discards late stale probe responses on node switch, and sends refresh:true on reprobe', async () => {
    const presets = parsePresetsDoc({ items: [] })
    let resolveSlowLocalProbe!: (value: unknown) => void
    const probeCalls: Array<{ nodeId?: string; refresh?: boolean }> = []

    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) => {
        if (actionId === 'probe_node') {
          const payload = (input ?? {}) as { nodeId?: string; refresh?: boolean }
          probeCalls.push(payload)
          if (payload.nodeId === 'probe-slow-local') {
            return await new Promise((resolve) => {
              resolveSlowLocalProbe = resolve
            })
          }
          if (payload.nodeId === 'probe-code2') {
            return {
              nodeId: 'probe-code2',
              online: true,
              capabilities: { platform: 'linux', supported: true, tmuxAvailable: true, tmuxVersion: 'tmux 3.5a' },
              presets: [
                { id: 'shell', name: 'Shell', available: true, builtin: true },
                { id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true },
                { id: 'claude', name: 'Claude Code', probeBinary: 'claude', available: false, builtin: true },
                { id: 'codex', name: 'Codex', probeBinary: 'codex', available: true, builtin: true },
              ],
            }
          }
        }
        return { ok: true }
      },
    })

    const nodes = [
      { id: 'probe-slow-local', kind: 'local' as const, online: true, hostname: 'hub-local' },
      { id: 'probe-code2', kind: 'byom' as const, online: true, hostname: 'code2' },
    ]

    // 1. Mount closed (nodeId initialized to first online node `probe-slow-local`), then open with `initialNodeId='probe-code2'`.
    //    Must NOT fire a spurious probe for `probe-slow-local`.
    const mounted = await mountInHost(
      React.createElement(CreateTerminalDrawer, {
        open: false,
        inline: true,
        nodes,
        presets,
        onClose: () => {},
        onCreated: () => {},
      }),
      harness,
    )

    try {
      await mounted.rerender(
        React.createElement(CreateTerminalDrawer, {
          open: true,
          inline: true,
          nodes,
          presets,
          initialNodeId: 'probe-code2',
          onClose: () => {},
          onCreated: () => {},
        }),
      )
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.deepEqual(
        probeCalls.map((c) => c.nodeId),
        ['probe-code2'],
        'opening directly onto probe-code2 must not probe the previous default node first',
      )
      assert.ok((mounted.container.textContent ?? '').includes('tmux 3.5a'))

      // 2. Re-open on `probe-slow-local` (in-flight slow probe), switch to `probe-code2` (resolves immediately from cache/fast),
      //    then resolve the late `probe-slow-local` response with tmuxAvailable=false -> MUST NOT overwrite `probe-code2`.
      await mounted.rerender(
        React.createElement(CreateTerminalDrawer, {
          open: false,
          inline: true,
          nodes,
          presets,
          onClose: () => {},
          onCreated: () => {},
        }),
      )
      await mounted.rerender(
        React.createElement(CreateTerminalDrawer, {
          open: true,
          inline: true,
          nodes,
          presets,
          initialNodeId: 'probe-slow-local',
          onClose: () => {},
          onCreated: () => {},
        }),
      )
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.ok(probeCalls.some((c) => c.nodeId === 'probe-slow-local'))

      // Switch node dropdown from `probe-slow-local` to `probe-code2` while `probe-slow-local` is still pending
      const selectTrigger = mounted.container.querySelector('[role="combobox"]') as HTMLButtonElement | null
      assert.ok(selectTrigger !== null)
      await act(async () => {
        selectTrigger.click()
      })
      const code2Option = [...document.querySelectorAll('[role="option"]')].find((el) =>
        (el.textContent ?? '').includes('code2'),
      ) as HTMLElement | undefined
      assert.ok(code2Option !== undefined)
      await act(async () => {
        code2Option.click()
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.ok((mounted.container.textContent ?? '').includes('tmux 3.5a'))

      // Now let the late slow `probe-slow-local` resolve with tmuxAvailable=false
      await act(async () => {
        resolveSlowLocalProbe({
          nodeId: 'probe-slow-local',
          online: true,
          capabilities: {
            platform: 'linux',
            supported: true,
            tmuxAvailable: false,
            errorMessage: 'tmux (>= 3.0) was not found on PATH.',
          },
          presets: [
            { id: 'shell', name: 'Shell', available: false, builtin: true },
            { id: 'agy', name: 'Agy', probeBinary: 'agy', available: false, builtin: true },
          ],
        })
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.ok(
        (mounted.container.textContent ?? '').includes('tmux 3.5a'),
        'late probe response from previous node must not overwrite active node probe',
      )
      assert.equal(
        (mounted.container.textContent ?? '').includes('tmux 不可用'),
        false,
        'late tmux-unavailable response must be discarded',
      )

      // 3. Transient probe error renders retry button that sends `refresh: true`
      const freshNodeId = 'probe-retry-node'
      const retryCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
      const retryHarness = createHarness({
        locale: 'zh-CN',
        onAction: async (actionId, input) => {
          if (actionId === 'probe_node') {
            const payload = (input ?? {}) as { nodeId?: string; refresh?: boolean }
            retryCalls.push(payload)
            if (retryCalls.length === 1) {
              throw new Error('Failed to probe node probe-retry-node (exitCode=null): timed out')
            }
            return {
              nodeId: freshNodeId,
              online: true,
              capabilities: { platform: 'linux', supported: true, tmuxAvailable: true, tmuxVersion: 'tmux 3.5a' },
              presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
            }
          }
          return { ok: true }
        },
      })
      const mountedRetry = await mountInHost(
        React.createElement(CreateTerminalDrawer, {
          open: true,
          inline: true,
          nodes: [{ id: freshNodeId, kind: 'byom' as const, online: true, hostname: 'retry-box' }],
          presets,
          initialNodeId: freshNodeId,
          onClose: () => {},
          onCreated: () => {},
        }),
        retryHarness,
      )
      try {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.ok((mountedRetry.container.textContent ?? '').includes('timed out'))
        assert.equal((mountedRetry.container.textContent ?? '').includes('tmux 不可用'), false)
        const reprobeBtn = [...mountedRetry.container.querySelectorAll('button')].find((b) =>
          (b.textContent ?? '').includes('重新探测'),
        )
        assert.ok(reprobeBtn !== undefined, 'probe error callout must expose a reprobe button')
        await act(async () => {
          reprobeBtn.click()
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.deepEqual(retryCalls[1], { nodeId: freshNodeId, refresh: true })
        assert.ok((mountedRetry.container.textContent ?? '').includes('tmux 3.5a'))
      } finally {
        await mountedRetry.unmount()
      }

      // 4. NodeTerminalsSection reprobe button passes `refresh: true`
      const slotProbeCalls: Array<{ nodeId?: string; refresh?: boolean }> = []
      const slotHarness = createHarness({
        locale: 'zh-CN',
        onAction: async (actionId, input) => {
          if (actionId === 'probe_node') {
            slotProbeCalls.push((input ?? {}) as { nodeId?: string; refresh?: boolean })
            return {
              nodeId: 'gpu-reprobe',
              online: true,
              capabilities: { platform: 'linux', supported: true, tmuxAvailable: true, tmuxVersion: 'tmux 3.5a' },
              presets: [{ id: 'shell', name: 'Shell', available: true, builtin: true }],
            }
          }
          return { ok: true }
        },
      })
      const mountedSlot = await mountInHost(
        React.createElement(NodeTerminalsSection, {
          nodeId: 'gpu-reprobe',
          isLocal: false,
          isOnline: true,
          isNew: false,
        }),
        slotHarness,
      )
      try {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.deepEqual(slotProbeCalls, [{ nodeId: 'gpu-reprobe' }])
        const refreshBtn = mountedSlot.container.querySelector('button[aria-label="重新探测"]') as HTMLButtonElement | null
        assert.ok(refreshBtn !== null)
        await act(async () => {
          refreshBtn.click()
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.deepEqual(slotProbeCalls[1], { nodeId: 'gpu-reprobe', refresh: true })
      } finally {
        await mountedSlot.unmount()
      }
    } finally {
      await mounted.unmount()
    }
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
    const sockets: FakeWebSocket[] = []
    const wsOptionsOverride: Partial<TerminalWsClientOptions> = {
      requestTicket: async () => 'ticket-panel-lock',
      webSocketFactory: () => {
        const ws = new FakeWebSocket()
        sockets.push(ws)
        return ws
      },
      heartbeatIntervalMs: 0,
    }

    // Track ResizeObserver observers per DOM element so tests can simulate browser layout shrink
    const observerMap = new Map<Element, Array<() => void>>()
    const origRO = (globalThis as Record<string, unknown>).ResizeObserver
    class TrackedResizeObserver {
      private cb: (entries: Array<{ target: Element; contentRect: { width: number; height: number } }>) => void
      private targets = new Set<Element>()
      constructor(
        cb: (entries: Array<{ target: Element; contentRect: { width: number; height: number } }>) => void,
      ) {
        this.cb = cb
      }
      observe(el: Element): void {
        this.targets.add(el)
        const list = observerMap.get(el) ?? []
        const trigger = () => {
          const rect = el.getBoundingClientRect()
          this.cb([{ target: el, contentRect: { width: rect.width, height: rect.height } }])
        }
        list.push(trigger)
        observerMap.set(el, list)
      }
      unobserve(el: Element): void {
        this.targets.delete(el)
      }
      disconnect(): void {
        this.targets.clear()
      }
    }
    ;(globalThis as Record<string, unknown>).ResizeObserver = TrackedResizeObserver

    const terminalItem = {
      id: 'term-height-lock',
      nodeId: 'local',
      cwd: '/workspace/app',
      title: 'HeightLock',
      presetId: 'shell',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: { kind: 'idle' as const },
      unreadAttention: false,
      attachedClients: 1,
    }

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
    const mounted = await mountInHost(renderViewport(true), harness)

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      const ws = sockets[0]!
      assert.ok(ws !== undefined)
      await act(async () => {
        ws.emitOpen()
        ws.emitJson({ type: 'ok' })
      })

      const canvasHost = mounted.container.querySelector<HTMLElement>('.term-canvas-host')!
      const xtermContainer = mounted.container.querySelector<HTMLElement>(
        '[data-testid="terminal-xterm-container"]',
      )!
      assert.ok(canvasHost !== null && xtermContainer !== null)

      // Simulate real flex layout: `.term-canvas-host` height reflects whichever bottom dock panel is mounted.
      const readHostHeight = (): number => {
        if (mounted.container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') !== null) {
          return 384
        }
        if (mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') !== null) {
          return 584
        }
        return 640
      }
      const measureHost = () => {
        const h = readHostHeight()
        return {
          width: 390,
          height: h,
          top: 0,
          left: 0,
          right: 390,
          bottom: h,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      canvasHost.getBoundingClientRect = measureHost
      Object.defineProperty(canvasHost, 'clientWidth', { configurable: true, get: () => 390 })
      Object.defineProperty(canvasHost, 'clientHeight', { configurable: true, get: () => readHostHeight() })

      // Container height follows inline locked height when present, otherwise matches canvasHost
      const readContainerHeight = (): number => {
        const inlineH = parseFloat(xtermContainer.style.height)
        return Number.isFinite(inlineH) && inlineH > 0 ? inlineH : readHostHeight()
      }
      xtermContainer.getBoundingClientRect = () => {
        const h = readContainerHeight()
        return {
          width: 390,
          height: h,
          top: 0,
          left: 0,
          right: 390,
          bottom: h,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      Object.defineProperty(xtermContainer, 'clientWidth', { configurable: true, get: () => 390 })
      Object.defineProperty(xtermContainer, 'clientHeight', {
        configurable: true,
        get: () => readContainerHeight(),
      })

      // Seed initial idle size (390x640)
      await act(async () => {
        for (const fn of observerMap.get(canvasHost) ?? []) fn()
        for (const fn of observerMap.get(xtermContainer) ?? []) fn()
        await new Promise((r) => setTimeout(r, 30))
      })

      const countWsResizes = () =>
        ws.sent
          .map((s) => {
            try {
              return JSON.parse(s) as { type?: string }
            } catch {
              return {}
            }
          })
          .filter((f) => f.type === 'resize').length

      const baselineFits = tracker.fits
      const baselineResizes = countWsResizes()

      // Repeatedly open/close Shortcuts (256px), VirtualKeyboard deck tab (256px), and SendBox (56px)
      const shortcutsBtn = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-keybar-shortcuts-toggle"]',
      )!
      const sendBoxBtn = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-keybar-sendbox-toggle"]',
      )!
      assert.ok(shortcutsBtn !== null && sendBoxBtn !== null)

      const cycles: Array<{ btn: HTMLButtonElement; switchToVkTab?: boolean }> = [
        { btn: shortcutsBtn },
        { btn: shortcutsBtn, switchToVkTab: true },
        { btn: sendBoxBtn },
        { btn: shortcutsBtn },
        { btn: sendBoxBtn },
      ]

      for (const cycle of cycles) {
        await act(async () => {
          cycle.btn.click()
        })
        if (cycle.switchToVkTab) {
          const vkTabBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find(
            (b) => (b.textContent ?? '').includes('裸键'),
          )
          assert.ok(vkTabBtn !== undefined, 'expected 裸键 tab inside unified bottom deck')
          await act(async () => {
            vkTabBtn.click()
          })
        }
        await act(async () => {
          for (const fn of observerMap.get(canvasHost) ?? []) fn()
          for (const fn of observerMap.get(xtermContainer) ?? []) fn()
          await new Promise((r) => setTimeout(r, 35))
        })
        assert.equal(
          xtermContainer.style.height,
          '640px',
          'xterm container height must stay locked at 640px while bottom panel is open',
        )
        assert.equal(tracker.fits, baselineFits, 'opening bottom panel must trigger ZERO fit()')
        assert.equal(countWsResizes(), baselineResizes, 'opening bottom panel must trigger ZERO tmux resizes')

        await act(async () => {
          cycle.btn.click()
        })
        await act(async () => {
          for (const fn of observerMap.get(canvasHost) ?? []) fn()
          for (const fn of observerMap.get(xtermContainer) ?? []) fn()
          await new Promise((r) => setTimeout(r, 35))
        })
        assert.equal(tracker.fits, baselineFits, 'closing bottom panel must trigger ZERO fit()')
        assert.equal(countWsResizes(), baselineResizes, 'closing bottom panel must trigger ZERO tmux resizes')
      }

      // Open Shortcuts, hide inside <KeepAliveBoundary>, then wake -> must stay locked with ZERO resizes
      await act(async () => {
        shortcutsBtn.click()
      })
      await mounted.rerender(renderViewport(false))
      await mounted.rerender(renderViewport(true))
      await act(async () => {
        for (const fn of observerMap.get(canvasHost) ?? []) fn()
        for (const fn of observerMap.get(xtermContainer) ?? []) fn()
        await new Promise((r) => setTimeout(r, 35))
      })
      assert.equal(
        xtermContainer.style.height,
        '640px',
        'waking kept-alive tab with open deck must preserve 640px height lock',
      )
      assert.equal(tracker.fits, baselineFits, 'waking kept-alive tab with open deck must trigger ZERO fit()')
      assert.equal(countWsResizes(), baselineResizes, 'waking kept-alive tab with open deck must trigger ZERO tmux resizes')
    } finally {
      setMobileHeightSettleMsForTest(undefined)
      ;(globalThis as Record<string, unknown>).ResizeObserver = origRO
      await mounted.unmount().catch(() => {})
      resetWebglLeaseRegistryForTest()
    }
  })

  test('XtermManager fitIfVisible resizes directly via proposeDimensions without FitAddon.fit destructive clear and skips no-op dimension proposals', async () => {
    const { ctors, tracker } = createFakeXtermCtors()
    let proposed = { cols: 100, rows: 30 }
    class ProposingFitAddon {
      activate(): void {}
      proposeDimensions() {
        return proposed
      }
      fit(): void {
        tracker.fits += 1
      }
      dispose(): void {}
    }

    const el = document.createElement('div')
    document.body.appendChild(el)
    let rect = { width: 800, height: 600 }
    el.getBoundingClientRect = () =>
      ({ ...rect, top: 0, left: 0, right: rect.width, bottom: rect.height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    const mgr = new XtermManager({
      leaseId: 'term-direct-resize',
      fontSize: 13,
      active: true,
      ctors: {
        ...ctors,
        FitAddonCtor: ProposingFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'],
      },
    })

    try {
      mgr.mount(el)
      const term = tracker.terminals[0]!
      assert.equal(tracker.fits, 0, 'must not call destructive FitAddon.fit() when proposeDimensions is available')
      assert.deepEqual(term.resizeCalls, [{ cols: 100, rows: 30 }])

      // Sub-cell container height change that proposes the same cols/rows -> ZERO resizeCalls!
      rect = { width: 800, height: 596 }
      mgr.fitIfVisible(false, true)
      assert.equal(term.resizeCalls.length, 1, 'identical proposed cols/rows must not call terminal.resize()')
      assert.equal(tracker.fits, 0)

      // Genuine row change -> calls terminal.resize directly + refresh without FitAddon.fit()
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
    const sockets: FakeWebSocket[] = []
    const harness = createHarness({ locale: 'zh-CN' })
    const controllerRef = React.createRef<TerminalViewportController>()
    const mounted = await mountInHost(
      React.createElement(TerminalViewport, {
        terminal: {
          id: 'term_draft_persist',
          nodeId: 'local',
          cwd: '/workspace/app',
          title: 'shell @ app',
          presetId: 'shell',
          generation: 1,
          createdAt: 1000,
          desiredState: 'open',
          processState: 'running',
          agentSignal: {
            kind: 'unknown',
            source: 'none',
            confidence: 'low',
            updatedAt: 1000,
          },
          unreadAttention: false,
          attachedClients: 1,
          nodeOnline: true,
        },
        active: true,
        controllerRef,
        wsOptionsOverride: {
          requestTicket: async () => 'tkt-draft',
          webSocketFactory: (url: string) => {
            const ws = new FakeWebSocket(url)
            sockets.push(ws)
            return ws
          },
          reconnectDelaysMs: [50, 100],
        },
        xtermCtors: ctors,
      }),
      harness,
    )

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      const ws = sockets[0]!
      await act(async () => {
        ws.emitOpen()
        ws.emitJson({ type: 'ok' })
      })

      // 1. Open desktop SendBox and type draft text
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      const ta1 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta1 !== null)
      await act(async () => {
        setNativeControlValue(ta1, 'git commit -m "keep my long draft"')
      })
      assert.equal(ta1.value, 'git commit -m "keep my long draft"')

      // 2. Close via toggleSendBox() and reopen -> draft is still preserved
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      const ta2 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta2 !== null)
      assert.equal(ta2.value, 'git commit -m "keep my long draft"')

      // 3. Close via Escape key and reopen -> draft is still preserved
      await act(async () => {
        ta2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      const ta3 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta3 !== null)
      assert.equal(ta3.value, 'git commit -m "keep my long draft"')

      // 4. insertToSendBox appends once and is consumed so closing/reopening does NOT replay it
      await act(async () => {
        controllerRef.current?.insertToSendBox(' --amend')
      })
      assert.equal(ta3.value, 'git commit -m "keep my long draft" --amend')
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      const ta4 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta4 !== null)
      assert.equal(ta4.value, 'git commit -m "keep my long draft" --amend')

      // 5. Sending clears the draft so closing/reopening afterward starts empty
      await act(async () => {
        ta4.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.equal(ta4.value, '')
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      await act(async () => {
        controllerRef.current?.toggleSendBox()
      })
      const ta5 = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta5 !== null)
      assert.equal(ta5.value, '')
    } finally {
      await mounted.unmount()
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
    const baseItem = {
      id: 't1',
      nodeId: 'local',
      cwd: '/work/helm',
      title: 'Shell (helm)',
      presetId: 'shell',
      generation: 1,
      createdAt: 1,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: { kind: 'unknown' as const, source: 'none' as const, confidence: 'low' as const, updatedAt: 1 },
      unreadAttention: false,
      attachedClients: 0,
      nodeOnline: true,
    }
    assert.equal(resolveTerminalContextMeta(baseItem, 'zh-CN'), undefined)
    assert.equal(
      resolveTerminalContextMeta({ ...baseItem, foregroundCommand: 'vitest' }, 'zh-CN'),
      'vitest',
    )
    assert.equal(
      resolveTerminalContextMeta(
        { ...baseItem, processState: 'exited', exitCode: 1 },
        'zh-CN',
      ),
      'exit 1',
    )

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
            capabilities: { platform: 'linux', supported: true, tmuxAvailable: true, tmuxVersion: 'tmux 3.5a' },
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
                nodeId: 'local',
                cwd: '/work/proj-a',
                folder: 'proj-a',
                sources: ['profile'],
                lastUsedAt: 200,
                activeTerminalCount: 0,
              },
              {
                nodeId: 'gpu-1',
                cwd: '/srv/proj-gpu',
                folder: 'proj-gpu',
                sources: ['terminal'],
                lastUsedAt: 100,
                activeTerminalCount: 1,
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

    const mounted = await mountInHost(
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
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
      const gpuChip = [...mounted.container.querySelectorAll('[data-testid="terminal-recent-cwds"] button')].find(
        (b) => (b.textContent ?? '').includes('proj-gpu @ GPU Box'),
      ) as HTMLButtonElement | undefined
      assert.ok(gpuChip !== undefined, 'cross-node project chip must be rendered')

      await act(async () => {
        gpuChip.click()
        await new Promise((r) => setTimeout(r, 20))
      })

      const createBtn = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('创建'),
      ) as HTMLButtonElement | undefined
      assert.ok(createBtn !== undefined)
      await act(async () => {
        createBtn.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      assert.equal(createdPayloads.length, 1)
      assert.equal(createdPayloads[0]?.['nodeId'], 'gpu-1')
      assert.equal(createdPayloads[0]?.['cwd'], '/srv/proj-gpu')
      assert.equal(createdPayloads[0]?.['presetId'], 'agy')
      assert.equal(createdPayloads[0]?.['model'], 'gemini-4-neon-high')
    } finally {
      await mounted.unmount()
    }

    // Re-open without explicit initialPresetId -> remembers last-used preset 'agy' and model 'gemini-4-neon-high'
    const mountedRemembered = await mountInHost(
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
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
      const createBtn = [...mountedRemembered.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('创建'),
      ) as HTMLButtonElement | undefined
      assert.ok(createBtn !== undefined)
      await act(async () => {
        createBtn.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      assert.equal(createdPayloads.length, 2)
      assert.equal(createdPayloads[1]?.['presetId'], 'agy')
      assert.equal(createdPayloads[1]?.['model'], 'gemini-4-neon-high')
    } finally {
      await mountedRemembered.unmount()
    }
  })

  test('TerminalWorkspaceScreen sidebar/overview new-from-terminal opens pre-filled drawer and MoreMenu duplicates terminal', async () => {
    const actionCalls: Array<{ id: string; input: unknown }> = []
    const harness = createHarness({
      locale: 'zh-CN',
      nodes: [{ id: 'local', kind: 'local', online: true, hostname: '本机' }],
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [
            {
              id: 'term-src',
              nodeId: 'local',
              cwd: '/work/alpha',
              title: 'Agy (alpha)',
              presetId: 'agy',
              model: 'gemini-4-neon-high',
              generation: 1,
              createdAt: 1000,
              desiredState: 'open',
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          attentionCount: 0,
          attentionTone: 'neutral',
          hasWorking: false,
          terminals: [
            {
              id: 'term-src',
              title: 'Agy (alpha)',
              processState: 'running',
              signalKind: 'idle_hint',
              unreadAttention: false,
              attachedClients: 0,
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
      onAction: async (actionId, input) => {
        actionCalls.push({ id: actionId, input })
        if (actionId === 'probe_node') {
          return {
            nodeId: 'local',
            online: true,
            capabilities: { platform: 'linux', supported: true, tmuxAvailable: true, tmuxVersion: 'tmux 3.5a' },
            presets: [{ id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true }],
          }
        }
        if (actionId === 'duplicate') {
          return { item: { id: 'term-dup-2', title: 'Agy #2 (alpha)' }, deduplicated: false }
        }
        if (actionId === 'create') {
          return { item: { id: 'term-from-tpl' }, deduplicated: false }
        }
        return { items: [] }
      },
    })

    const { ctors } = createFakeXtermCtors()
    const mounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        inlineDrawer: true,
        params: { id: 'term-src' },
        xtermCtors: ctors,
      }),
      harness,
    )
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })

      // 1. Open sidebar popover (non-hosted mode) and click single icon button (`new-from-terminal`)
      //    -> opens CreateTerminalDrawer pre-filled with source node, cwd, preset & model
      const sidebarToggle = mounted.container.querySelector<HTMLButtonElement>(
        'button[aria-label="终端"]',
      )
      assert.ok(sidebarToggle !== null, 'sidebar popover trigger must be rendered')
      await act(async () => {
        sidebarToggle.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      const rowActionsTrigger = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-sidebar-actions-term-src"]',
      )
      assert.ok(rowActionsTrigger !== null, 'sidebar row must expose single actions menu trigger')
      await act(async () => {
        rowActionsTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 20))
      })
      const newFromItem = document.body.querySelector<HTMLElement>(
        '[data-testid="terminal-sidebar-new-from-term-src"]',
      )
      assert.ok(newFromItem !== null, 'sidebar row actions menu must expose new-from-terminal action')
      const splitMenuItem = document.body.querySelector<HTMLElement>(
        '[data-testid="terminal-sidebar-split-term-src"]',
      )
      assert.ok(splitMenuItem !== null, 'sidebar row actions menu must expose open-in-right-split action')
      await act(async () => {
        splitMenuItem.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      assert.deepEqual(harness.openSplitCalls, ['screen:builtin:terminal/workspace?id=term-src'])

      // Re-open sidebar popover to exercise Shift+Click split & continue new-from-terminal check
      await act(async () => {
        sidebarToggle.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      const sidebarRowBtn = document.body.querySelector<HTMLButtonElement>('.term-sidebar-row-main:not([data-testid="terminal-sidebar-all-btn"])')
      assert.ok(sidebarRowBtn !== null)
      await act(async () => {
        sidebarRowBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))
        await new Promise((r) => setTimeout(r, 20))
      })
      assert.equal(harness.openSplitCalls.length, 2, 'Shift+Click on terminal sidebar row opens terminal in split')
      await act(async () => {
        sidebarToggle.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      const rowActionsTriggerAgain = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-sidebar-actions-term-src"]',
      )!
      await act(async () => {
        rowActionsTriggerAgain.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 20))
      })
      const newFromItemAgain = document.body.querySelector<HTMLElement>(
        '[data-testid="terminal-sidebar-new-from-term-src"]',
      )!
      await act(async () => {
        newFromItemAgain.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      const createBtn = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('创建'),
      ) as HTMLButtonElement | undefined
      assert.ok(createBtn !== undefined, 'CreateTerminalDrawer must open')
      await act(async () => {
        createBtn.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      const createCall = actionCalls.find((c) => c.id === 'create')
      assert.ok(createCall !== undefined)
      const createInput = createCall.input as Record<string, unknown>
      assert.equal(createInput['nodeId'], 'local')
      assert.equal(createInput['cwd'], '/work/alpha')
      assert.equal(createInput['presetId'], 'agy')
      assert.equal(createInput['model'], 'gemini-4-neon-high')

      // 2. Opening MoreMenu and clicking Duplicate invokes `duplicate` action with source terminal id
      const moreBtn = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-more-menu-trigger"]',
      )
      assert.ok(moreBtn !== null)
      await act(async () => {
        moreBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 20))
      })
      const dupItem = document.body.querySelector<HTMLElement>('[data-testid="terminal-menu-duplicate"]')
      assert.ok(dupItem !== null, 'MoreMenu must expose Duplicate Terminal action')
      await act(async () => {
        dupItem.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      const dupCall = actionCalls.find((c) => c.id === 'duplicate')
      assert.ok(dupCall !== undefined)
      assert.equal((dupCall.input as Record<string, unknown>)['id'], 'term-src')
    } finally {
      await mounted.unmount()
    }
  })

  test('TerminalWorkspaceScreen renders LoadingState before docs arrive and honest not-found EmptyState (never TerminalOverviewStage) for missing ?id= with Close Tab action', async () => {
    const closeTabCalls: Array<{ force?: boolean } | undefined> = []

    // 1. Before docs hydrate: missing paramId shows LoadingState instead of flashing not-found or overview.
    const loadingHarness = createHarness({
      locale: 'en',
      docs: {},
    })
    const loadingMounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-ghost' },
        inlineDrawer: true,
      }),
      loadingHarness,
      {
        hosted: true,
        multiDocHosted: true,
        active: true,
        onCloseTab: (opts) => closeTabCalls.push(opts),
      },
    )
    try {
      assert.ok(
        loadingMounted.container.querySelector('.term-overview-stage') === null,
        'missing ?id= must never masquerade as overview stage',
      )
      assert.ok(
        loadingMounted.container.textContent?.includes('Loading terminals') ||
          loadingMounted.container.textContent?.includes('正在加载终端'),
        'pre-doc missing ?id= renders LoadingState',
      )
    } finally {
      await loadingMounted.unmount()
    }

    // 2. Once docs have loaded and term-ghost is absent: renders honest not-found EmptyState with Close Tab button.
    const missingHarness = createHarness({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [
            {
              id: 'term-live',
              nodeId: 'local',
              cwd: '/work',
              title: 'Live Shell',
              presetId: 'shell',
              generation: 1,
              createdAt: 1000,
              desiredState: 'open',
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          attentionCount: 0,
          attentionTone: 'neutral',
          hasWorking: false,
          terminals: [
            {
              id: 'term-live',
              title: 'Live Shell',
              processState: 'running',
              signalKind: 'idle_hint',
              unreadAttention: false,
              attachedClients: 0,
            },
          ],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })
    const missingMounted = await mountInHost(
      React.createElement(TerminalWorkspaceScreen, {
        params: { id: 'term-ghost' },
        inlineDrawer: true,
      }),
      missingHarness,
      {
        hosted: true,
        multiDocHosted: true,
        active: true,
        onCloseTab: (opts) => closeTabCalls.push(opts),
      },
    )
    try {
      assert.ok(
        missingMounted.container.querySelector('.term-overview-stage') === null,
        'missing ?id= must NOT render TerminalOverviewStage even when other terminals exist',
      )
      assert.ok(
        missingMounted.container.textContent?.includes('Terminal not found or closed') ||
          missingMounted.container.textContent?.includes('终端不存在或已关闭'),
        'missing ?id= renders honest not-found EmptyState',
      )
      const closeBtn = [...missingMounted.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Close Tab') || b.textContent?.includes('关闭标签'),
      ) as HTMLButtonElement | undefined
      assert.equal(closeBtn !== undefined, true)
      await act(async () => {
        closeBtn.click()
      })
      assert.deepEqual(closeTabCalls, [{ force: true }])
    } finally {
      await missingMounted.unmount()
    }
  })

  test('TerminalViewport on mobile locks height with persisted SendBox, restores pan after lagged keyboard dismiss, and re-fits full rows when mounted while keyboard was open', async () => {
    ensureHappyDom({ react: React })
    const origMatchMedia = window.matchMedia
    const origRO = (globalThis as Record<string, unknown>).ResizeObserver
    const origVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    const origInnerHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const origInnerWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth')

    window.matchMedia = ((query: string): MediaQueryList => {
      const matches = query.includes('max-width: 860px') || query.includes('pointer: coarse')
      return {
        matches,
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return false
        },
      } as unknown as MediaQueryList
    }) as typeof window.matchMedia
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })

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
        removeEventListener: (type: string, fn: () => void) => {
          listeners.get(type)?.delete(fn)
        },
        emit(type: string) {
          for (const fn of [...(listeners.get(type) ?? [])]) fn()
        },
      }
    }

    const observerMap = new Map<Element, Array<() => void>>()
    class ControlledResizeObserver {
      private cb: (entries: Array<{ target: Element; contentRect: { width: number; height: number } }>) => void
      constructor(
        cb: (entries: Array<{ target: Element; contentRect: { width: number; height: number } }>) => void,
      ) {
        this.cb = cb
      }
      observe(el: Element): void {
        const list = observerMap.get(el) ?? []
        list.push(() => {
          const rect = el.getBoundingClientRect()
          this.cb([{ target: el, contentRect: { width: rect.width, height: rect.height } }])
        })
        observerMap.set(el, list)
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    ;(globalThis as Record<string, unknown>).ResizeObserver = ControlledResizeObserver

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
        fit(): void {
          tracker.fits += 1
        }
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

    const terminalItem = {
      id: 'term-mobile-kb-restore',
      nodeId: 'local',
      cwd: '/workspace/helm',
      title: 'Agy #4 (helm)',
      presetId: 'agy',
      generation: 1,
      createdAt: 1000,
      desiredState: 'open' as const,
      processState: 'running' as const,
      agentSignal: { kind: 'idle' as const },
      unreadAttention: false,
      attachedClients: 1,
    }

    try {
      // --- Scenario A: Default mobile SendBox open on mount -> locks height, pans on keyboard, restores after lagged layout ---
      const mockVvA = makeMockVv(844)
      Object.defineProperty(window, 'visualViewport', { value: mockVvA, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })

      const sharedHarness = createHarness({ locale: 'zh-CN' })

      // Mount a fresh TerminalViewport on mobile: SendBox opens by default without focusing
      observerMap.clear()
      const socketsA: FakeWebSocket[] = []
      const { ctors: ctorsA, tracker: trackerA } = buildProposingCtors()
      let hostHeightA = 584
      const mountedA = await mountInHost(
        React.createElement(TerminalViewport, {
          terminal: terminalItem,
          active: true,
          wsOptionsOverride: {
            requestTicket: async () => 'ticket-a',
            webSocketFactory: () => {
              const ws = new FakeWebSocket()
              socketsA.push(ws)
              return ws
            },
            heartbeatIntervalMs: 0,
          },
          xtermCtors: ctorsA,
        }),
        sharedHarness,
      )
      try {
        const canvasHostA = mountedA.container.querySelector<HTMLElement>('.term-canvas-host')!
        const xtermContainerA = mountedA.container.querySelector<HTMLElement>(
          '[data-testid="terminal-xterm-container"]',
        )!
        assert.ok(mountedA.container.querySelector('[data-testid="terminal-sendbox-input"]') !== null)

        const bindGeometry = (host: HTMLElement, xtermEl: HTMLElement, getHostH: () => number) => {
          host.getBoundingClientRect = () => {
            const h = getHostH()
            return { width: 390, height: h, top: 46, left: 0, right: 390, bottom: 46 + h, x: 0, y: 46, toJSON: () => ({}) } as DOMRect
          }
          Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => 390 })
          Object.defineProperty(host, 'clientHeight', { configurable: true, get: () => getHostH() })
          const readXtermH = () => {
            const inlineH = parseFloat(xtermEl.style.height)
            return Number.isFinite(inlineH) && inlineH > 0 ? inlineH : getHostH()
          }
          xtermEl.getBoundingClientRect = () => {
            const h = readXtermH()
            return { width: 390, height: h, top: 46, left: 0, right: 390, bottom: 46 + h, x: 0, y: 46, toJSON: () => ({}) } as DOMRect
          }
          Object.defineProperty(xtermEl, 'clientWidth', { configurable: true, get: () => 390 })
          Object.defineProperty(xtermEl, 'clientHeight', { configurable: true, get: () => readXtermH() })
          Object.defineProperty(xtermEl, 'offsetHeight', { configurable: true, get: () => readXtermH() })
        }

        bindGeometry(canvasHostA, xtermContainerA, () => hostHeightA)
        await act(async () => {
          socketsA[0]!.emitOpen()
          socketsA[0]!.emitJson({ type: 'ok' })
          for (const fn of observerMap.get(canvasHostA) ?? []) fn()
          for (const fn of observerMap.get(xtermContainerA) ?? []) fn()
          await new Promise((r) => setTimeout(r, 200))
        })

        assert.equal(
          xtermContainerA.style.height,
          '584px',
          'persisted SendBox on mobile must still lock xterm container height at idle stage height (584px)',
        )
        const termA = trackerA.terminals[0]!
        termA.buffer.active.cursorY = Math.max(0, termA.rows - 2)

        // Open OS keyboard (vv 844 -> 480, host 584 -> 220): locked height stays 584px and GPU pan shifts upward
        const resizesBeforeKb = socketsA[0]!.sent.filter((s) => s.includes('"type":"resize"')).length
        mockVvA.height = 480
        Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true })
        hostHeightA = 220
        await act(async () => {
          mockVvA.emit('resize')
          for (const fn of observerMap.get(canvasHostA) ?? []) fn()
          for (const fn of observerMap.get(xtermContainerA) ?? []) fn()
          await new Promise((r) => setTimeout(r, 40))
        })
        assert.equal(xtermContainerA.style.height, '584px')
        assert.match(
          xtermContainerA.style.transform,
          /^translate3d\(0,\s*-\d+px,\s*0\)$/,
          'opening OS keyboard with persisted SendBox must GPU-pan the locked canvas upward',
        )
        assert.equal(
          socketsA[0]!.sent.filter((s) => s.includes('"type":"resize"')).length,
          resizesBeforeKb,
          'opening OS keyboard must trigger ZERO tmux resizes',
        )

        // Dismiss OS keyboard with lagged 100dvh layout (vv returns to 844 BEFORE hostHeightA grows back to 584,
        // and no extra ResizeObserver fires afterwards): post-settle reconciliation must restore transform to ''!
        mockVvA.height = 844
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
        await act(async () => {
          mockVvA.emit('resize')
          await new Promise((r) => setTimeout(r, 30))
        })
        hostHeightA = 584
        await act(async () => {
          await new Promise((r) => setTimeout(r, 230))
        })
        assert.equal(
          xtermContainerA.style.transform,
          '',
          'post-settle keyboard dismiss reconciliation must restore transform to empty string even if layout lagged',
        )
      } finally {
        await mountedA.unmount().catch(() => {})
      }

      // --- Scenario B: Cold-mounted on mobile with SendBox persisted open WHILE keyboard is open (220px) ---
      // When keyboard retracts (220px -> 584px), container height AND xterm rows MUST grow back to 584px!
      observerMap.clear()
      const mockVvB = makeMockVv(480)
      Object.defineProperty(window, 'visualViewport', { value: mockVvB, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true })

      const socketsB: FakeWebSocket[] = []
      const { ctors: ctorsB, tracker: trackerB } = buildProposingCtors()
      let hostHeightB = 220
      const mountedB = await mountInHost(
        React.createElement(TerminalViewport, {
          terminal: { ...terminalItem, id: 'term-mobile-kb-cold' },
          active: true,
          wsOptionsOverride: {
            requestTicket: async () => 'ticket-b',
            webSocketFactory: () => {
              const ws = new FakeWebSocket()
              socketsB.push(ws)
              return ws
            },
            heartbeatIntervalMs: 0,
          },
          xtermCtors: ctorsB,
        }),
        sharedHarness,
      )
      try {
        const canvasHostB = mountedB.container.querySelector<HTMLElement>('.term-canvas-host')!
        const xtermContainerB = mountedB.container.querySelector<HTMLElement>(
          '[data-testid="terminal-xterm-container"]',
        )!
        canvasHostB.getBoundingClientRect = () =>
          ({ width: 390, height: hostHeightB, top: 46, left: 0, right: 390, bottom: 46 + hostHeightB, x: 0, y: 46, toJSON: () => ({}) }) as DOMRect
        Object.defineProperty(canvasHostB, 'clientWidth', { configurable: true, get: () => 390 })
        Object.defineProperty(canvasHostB, 'clientHeight', { configurable: true, get: () => hostHeightB })
        const readXtermHB = () => {
          const inlineH = parseFloat(xtermContainerB.style.height)
          return Number.isFinite(inlineH) && inlineH > 0 ? inlineH : hostHeightB
        }
        xtermContainerB.getBoundingClientRect = () => {
          const h = readXtermHB()
          return { width: 390, height: h, top: 46, left: 0, right: 390, bottom: 46 + h, x: 0, y: 46, toJSON: () => ({}) } as DOMRect
        }
        Object.defineProperty(xtermContainerB, 'clientWidth', { configurable: true, get: () => 390 })
        Object.defineProperty(xtermContainerB, 'clientHeight', { configurable: true, get: () => readXtermHB() })
        Object.defineProperty(xtermContainerB, 'offsetHeight', { configurable: true, get: () => readXtermHB() })

        await act(async () => {
          socketsB[0]!.emitOpen()
          socketsB[0]!.emitJson({ type: 'ok' })
          for (const fn of observerMap.get(canvasHostB) ?? []) fn()
          for (const fn of observerMap.get(xtermContainerB) ?? []) fn()
          await new Promise((r) => setTimeout(r, 220))
        })

        // Retract OS keyboard: viewport grows from 480 -> 844 and canvasHost grows from 220 -> 584
        mockVvB.height = 844
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
        hostHeightB = 584
        await act(async () => {
          mockVvB.emit('resize')
          for (const fn of observerMap.get(canvasHostB) ?? []) fn()
          for (const fn of observerMap.get(xtermContainerB) ?? []) fn()
          await new Promise((r) => setTimeout(r, 260))
        })

        assert.equal(
          xtermContainerB.style.height,
          '584px',
          'retracting OS keyboard with SendBox open must grow locked stage height from 220px back to 584px',
        )
        const termB = trackerB.terminals[0]!
        assert.equal(
          termB.rows,
          Math.floor(584 / 18),
          'xterm rows must restore from shrunk keyboard rows back to full 584px height even while SendBox stays open',
        )
        assert.equal(xtermContainerB.style.transform, '')
      } finally {
        await mountedB.unmount().catch(() => {})
      }
    } finally {
      window.matchMedia = origMatchMedia
      ;(globalThis as Record<string, unknown>).ResizeObserver = origRO
      if (origVvDesc) Object.defineProperty(window, 'visualViewport', origVvDesc)
      else Reflect.deleteProperty(window, 'visualViewport')
      if (origInnerHeightDesc) Object.defineProperty(window, 'innerHeight', origInnerHeightDesc)
      if (origInnerWidthDesc) Object.defineProperty(window, 'innerWidth', origInnerWidthDesc)
      resetWebglLeaseRegistryForTest()
    }
  })
})
