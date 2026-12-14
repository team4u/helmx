/**
 * Shared test harness for `builtin:terminal` backend (`terminal-core.test.ts`)
 * and frontend (`terminal-client.test.tsx`, `terminal-shortcuts-mobile.test.tsx`,
 * `terminal-title-popover.test.tsx`).
 *
 * NOTE: Does NOT register happy-dom at module top-level so Node-pool backend tests
 * stay free of DOM globals; DOM test files must keep `import './register-happy-dom.js'`
 * as their very first static import, and `mountTerminalTestUi()` calls `ensureHappyDom()`.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { registerHooks } from 'node:module'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { HelmxError } from '@helmx/protocol'
import type {
  NodeInfo,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  Profile,
} from '@helmx/protocol/browser'
import {
  ScreenHostContext,
  UiLocaleProvider,
  UiScope,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  resolveLocalizedText,
  type HelmxLocale,
  type ScreenHostState,
} from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import {
  TerminalManager,
  type TerminalChannelClient,
  type TerminalDocStore,
  type TerminalExecResult,
  type TerminalManagerOptions,
  type TerminalNodeDescriptor,
  type TerminalPipeHandle,
  type TerminalPipeOpenInput,
  type TerminalPipeProvider,
} from '../../src/terminal/actor.js'
import type {
  NodeTmuxCapabilities,
  TerminalIdentityDoc,
  TerminalKeybinding,
  TerminalLaunchDoc,
  TerminalPresetsDoc,
  TerminalServerControlMessage,
  TerminalSession,
  TerminalSessionsDoc,
  TerminalSummaryDoc,
} from '../../src/terminal/contracts.js'
import { TERMINAL_PLUGIN_ID } from '../../src/terminal/contracts.js'
import { tmuxSocketName } from '../../src/terminal/tmux-commands.js'
import { resetTerminalRuntimeStore } from '../../src/terminal/client/live-docs.ts'
import type { TerminalListItem } from '../../src/terminal/client/types.ts'
import type { TerminalWsClientOptions, WebSocketLike } from '../../src/terminal/client/ws-client.ts'
import type { XtermAddonConstructors } from '../../src/terminal/client/xterm-manager.ts'

const utf8Decoder = new TextDecoder('utf-8')
let cssStubRegistered = false

/** Idempotent Node module hook returning empty string for `.css` imports under tsx/Vitest. */
export function registerTerminalCssStub(): void {
  if (cssStubRegistered) return
  cssStubRegistered = true
  registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default ""' }
      }
      return nextLoad(url, context)
    },
  })
}

// ---------------------------------------------------------------------------
// Backend Test Fakes & Harness (`terminal-core.test.ts`)
// ---------------------------------------------------------------------------

export function createMemoryDoc<T>(
  initial: T,
): TerminalDocStore<T> & { flushCount: number; setCount: number } {
  let value = structuredClone(initial)
  return {
    flushCount: 0,
    setCount: 0,
    get() {
      return value
    },
    set(next: T) {
      value = structuredClone(next)
      this.setCount += 1
    },
    async flush() {
      this.flushCount += 1
    },
  }
}

export class FakeChannelClient implements TerminalChannelClient {
  readonly jsonMessages: TerminalServerControlMessage[] = []
  readonly binaryChunks: Uint8Array[] = []
  closedCode: number | undefined
  closedReason: string | undefined
  closed = false
  mockBufferedAmount = 0
  #onMsg: ((data: string | Uint8Array) => void) | undefined
  #onClose: ((code?: number, reason?: string) => void) | undefined

  send(data: string | Uint8Array): void {
    if (this.closed) return
    if (typeof data === 'string') {
      this.jsonMessages.push(JSON.parse(data) as TerminalServerControlMessage)
    } else {
      const copy = new Uint8Array(data.length)
      copy.set(data)
      this.binaryChunks.push(copy)
    }
  }

  onMessage(fn: (data: string | Uint8Array) => void): void {
    this.#onMsg = fn
  }

  onClose(fn: (code?: number, reason?: string) => void): void {
    this.#onClose = fn
  }

  emitClientMessage(msg: unknown): void {
    this.#onMsg?.(typeof msg === 'string' || msg instanceof Uint8Array ? msg : JSON.stringify(msg))
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return
    this.closed = true
    this.closedCode = code
    this.closedReason = reason
    this.#onClose?.(code, reason)
  }

  bufferedAmount(): number {
    return this.mockBufferedAmount
  }

  concatBinaryUtf8(): string {
    const total = this.binaryChunks.reduce((acc, c) => acc + c.length, 0)
    const merged = new Uint8Array(total)
    let off = 0
    for (const c of this.binaryChunks) {
      merged.set(c, off)
      off += c.length
    }
    return utf8Decoder.decode(merged)
  }
}

export class FakePipeHandle implements TerminalPipeHandle {
  readonly pipeId = `fake-pipe-${randomBytes(4).toString('hex')}`
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly exited: Promise<{ exitCode: number | null; signal: string | null }>
  readonly writtenCommands: string[] = []
  closed = false
  killedSignals: Array<NodeJS.Signals | undefined> = []
  #resolveExited!: (res: { exitCode: number | null; signal: string | null }) => void
  #rejectExited!: (err: Error) => void
  #settled = false
  #stdinBuf = ''

  constructor(onCommand?: (cmdLine: string, pipe: FakePipeHandle) => void) {
    this.exited = new Promise((resolve, reject) => {
      this.#resolveExited = resolve
      this.#rejectExited = reject
    })
    this.stdin.on('data', (chunk: Buffer) => {
      this.#stdinBuf += chunk.toString('utf8')
      let nl = this.#stdinBuf.indexOf('\n')
      while (nl !== -1) {
        const line = this.#stdinBuf.slice(0, nl)
        this.#stdinBuf = this.#stdinBuf.slice(nl + 1)
        this.writtenCommands.push(line)
        onCommand?.(line, this)
        nl = this.#stdinBuf.indexOf('\n')
      }
    })
  }

  pushStdout(textOrBytes: string | Uint8Array): void {
    this.stdout.write(
      typeof textOrBytes === 'string' ? Buffer.from(textOrBytes, 'utf8') : Buffer.from(textOrBytes),
    )
  }

  emitExited(exitCode: number | null = 0, signal: string | null = null): void {
    if (this.#settled) return
    this.#settled = true
    this.stdout.end()
    this.stderr.end()
    this.#resolveExited({ exitCode, signal })
  }

  emitTransportDrop(): void {
    if (this.#settled) return
    this.#settled = true
    this.#rejectExited(new HelmxError('node_pipe_closed', 'Simulated pipe disconnect', 503))
  }

  kill(signal?: NodeJS.Signals): void {
    this.killedSignals.push(signal)
  }

  close(): void {
    this.closed = true
    this.emitExited(0, 'SIGTERM')
  }
}

export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`)
}

export function createLocalPosixProvider(nodeState: {
  online: boolean
  platform?: string
}): TerminalPipeProvider {
  return {
    getNodeInfo(nodeId: string): TerminalNodeDescriptor | undefined {
      if (nodeId !== 'local') return undefined
      return { id: 'local', online: nodeState.online, platform: nodeState.platform ?? process.platform }
    },
    async openPipeProcess(nodeId: string, input: TerminalPipeOpenInput): Promise<TerminalPipeHandle> {
      if (nodeId !== 'local' || !nodeState.online) {
        throw new HelmxError('node_offline', `Node '${nodeId}' is offline`, 409)
      }
      const child = spawn(input.command, [...(input.args ?? [])], {
        cwd: input.cwd,
        env: { ...process.env, ...(input.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: input.detached === true,
      })
      const exited = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
        child.once('error', (err) => reject(err))
        child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
      })
      return {
        pipeId: `local-${child.pid ?? randomBytes(4).toString('hex')}`,
        stdin: child.stdin!,
        stdout: child.stdout!,
        stderr: child.stderr!,
        exited,
        kill(signal?: NodeJS.Signals) {
          try {
            child.kill(signal)
          } catch {
            /* ignore */
          }
        },
        close() {
          try {
            child.stdin?.end()
            child.kill('SIGTERM')
          } catch {
            /* ignore */
          }
        },
      }
    },
    async exec(
      nodeId: string,
      command: string,
      args: readonly string[],
      options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
    ): Promise<TerminalExecResult> {
      if (nodeId !== 'local' || !nodeState.online) {
        throw new HelmxError('node_offline', `Node '${nodeId}' is offline`, 409)
      }
      return new Promise<TerminalExecResult>((resolve, reject) => {
        const child = spawn(command, [...args], {
          cwd: options?.cwd,
          env: { ...process.env, ...(options?.env ?? {}) },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const outChunks: Buffer[] = []
        const errChunks: Buffer[] = []
        child.stdout.on('data', (c: Buffer) => outChunks.push(c))
        child.stderr.on('data', (c: Buffer) => errChunks.push(c))
        const timer = setTimeout(() => {
          try {
            child.kill('SIGTERM')
          } catch {
            /* ignore */
          }
          reject(new Error(`exec timeout: ${command}`))
        }, options?.timeoutMs ?? 15_000)
        timer.unref?.()
        child.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        child.once('close', (exitCode) => {
          clearTimeout(timer)
          resolve({
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
            exitCode,
          })
        })
      })
    },
  }
}

export function killTestTmuxServer(ownerId: string): void {
  spawnSync('tmux', ['-L', tmuxSocketName(ownerId), 'kill-server'], { stdio: 'ignore' })
}

export function createFakeTerminalPipeProvider(opts?: {
  nodes?: Record<string, TerminalNodeDescriptor>
  onOpenPipe?: (nodeId: string, input: TerminalPipeOpenInput) => TerminalPipeHandle | Promise<TerminalPipeHandle>
  onExec?: (
    nodeId: string,
    command: string,
    args: readonly string[],
    options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ) => TerminalExecResult | Promise<TerminalExecResult>
}): TerminalPipeProvider {
  const nodes = opts?.nodes ?? { local: { id: 'local', online: true, platform: 'linux' } }
  return {
    getNodeInfo(nodeId: string): TerminalNodeDescriptor | undefined {
      return nodes[nodeId]
    },
    async openPipeProcess(nodeId: string, input: TerminalPipeOpenInput): Promise<TerminalPipeHandle> {
      if (opts?.onOpenPipe) return await opts.onOpenPipe(nodeId, input)
      return new FakePipeHandle()
    },
    async exec(
      nodeId: string,
      command: string,
      args: readonly string[],
      options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
    ): Promise<TerminalExecResult> {
      if (opts?.onExec) return await opts.onExec(nodeId, command, args, options)
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  }
}

export interface CreateTestTerminalManagerOptions
  extends Omit<
    Partial<TerminalManagerOptions>,
    'provider' | 'identityDoc' | 'sessionsDoc' | 'presetsDoc' | 'launchDoc' | 'summaryDoc'
  > {
  ownerId?: string
  identityDoc?: ReturnType<typeof createMemoryDoc<TerminalIdentityDoc>>
  sessionsDoc?: ReturnType<typeof createMemoryDoc<TerminalSessionsDoc>>
  presetsDoc?: ReturnType<typeof createMemoryDoc<TerminalPresetsDoc>>
  launchDoc?: ReturnType<typeof createMemoryDoc<TerminalLaunchDoc>>
  summaryDoc?: ReturnType<typeof createMemoryDoc<TerminalSummaryDoc>>
}

export function createTestTerminalManager(
  provider: TerminalPipeProvider,
  opts?: CreateTestTerminalManagerOptions,
) {
  const {
    ownerId,
    identityDoc: customIdentity,
    sessionsDoc: customSessions,
    presetsDoc: customPresets,
    launchDoc: customLaunch,
    summaryDoc: customSummary,
    ...rest
  } = opts ?? {}

  const identityDoc =
    customIdentity ??
    createMemoryDoc<TerminalIdentityDoc>({
      ownerId: ownerId ?? '112233445566',
      createdAt: ownerId === '' ? 0 : 1,
    })
  const sessionsDoc = customSessions ?? createMemoryDoc<TerminalSessionsDoc>({ items: [] })
  const presetsDoc = customPresets ?? createMemoryDoc<TerminalPresetsDoc>({ items: [] })
  const launchDoc = customLaunch ?? createMemoryDoc<TerminalLaunchDoc>({ sessions: {}, presets: {} })
  const summaryDoc =
    customSummary ??
    createMemoryDoc<TerminalSummaryDoc>({
      attentionCount: 0,
      attentionTone: 'neutral',
      hasWorking: false,
      terminals: [],
    })

  const manager = new TerminalManager({
    provider,
    identityDoc,
    sessionsDoc,
    presetsDoc,
    launchDoc,
    summaryDoc,
    ...rest,
  })

  return { manager, identityDoc, sessionsDoc, presetsDoc, launchDoc, summaryDoc }
}

export function makeTerminalSession(overrides: Partial<TerminalSession> = {}): TerminalSession {
  const id = overrides.id ?? 'term-1'
  return {
    id,
    nodeId: 'local',
    cwd: '/repo',
    title: 'shell',
    presetId: 'shell',
    tmuxSessionName: `helmx_${id.replace(/[^a-zA-Z0-9_]/g, '_')}`,
    ownerId: 'owner_test',
    generation: 1,
    createdAt: 1000,
    desiredState: 'open',
    ...overrides,
  }
}

export function makeNodeTmuxCapabilities(
  overrides: Partial<NodeTmuxCapabilities> = {},
): NodeTmuxCapabilities {
  return {
    platform: 'linux',
    supported: true,
    backend: 'tmux',
    status: 'ready',
    available: true,
    version: 'tmux 3.5a',
    supportsControlMode: true,
    supportsExtendedKeys: true,
    supportsAllowPassthrough: true,
    supportsSubscription: false,
    supportsPauseAfter: false,
    supportsSendKeysHexUtf8: true,
    installedBinaries: {},
    probedAt: Date.now(),
    ...overrides,
  }
}

export function makeProbeStdout(opts?: {
  found?: boolean
  version?: string
  subscription?: boolean
  pauseAfter?: boolean
  sendKeysHex?: boolean
  bins?: Record<string, boolean>
}): string {
  const lines = [`TMUX_FOUND=${opts?.found === false ? 0 : 1}`]
  if (opts?.found !== false) {
    lines.push(`TMUX_VERSION=${opts?.version ?? 'tmux 3.5a'}`)
    if (opts?.subscription !== undefined) lines.push(`CAP_SUBSCRIPTION=${opts.subscription ? 1 : 0}`)
    if (opts?.pauseAfter !== undefined) lines.push(`CAP_PAUSE_AFTER=${opts.pauseAfter ? 1 : 0}`)
    if (opts?.sendKeysHex !== undefined) lines.push(`CAP_SEND_KEYS_HEX=${opts.sendKeysHex ? 1 : 0}`)
  }
  for (const [bin, ok] of Object.entries(opts?.bins ?? {})) {
    lines.push(`BIN:${bin}=${ok ? 1 : 0}`)
  }
  return lines.join('\n') + '\n'
}

export function tmuxCmdReply(
  seq: number,
  body = '',
  opts?: { ts?: number; flags?: number; error?: boolean },
): string {
  const ts = opts?.ts ?? 1700000000
  const flags = opts?.flags ?? 1
  const endTag = opts?.error ? '%error' : '%end'
  const payload = body.length > 0 ? `${body}\n` : ''
  return `%begin ${ts} ${seq} ${flags}\n${payload}${endTag} ${ts} ${seq} ${flags}\n`
}

export function tmuxPaneMetaLine(opts?: {
  paneId?: string
  alt?: number
  cursorX?: number
  cursorY?: number
  cursorFlag?: number
  width?: number
  height?: number
  dead?: number
  deadStatus?: string
  fgCmd?: string
  title?: string
  hook?: string
  panePid?: number
}): string {
  const cols = [
    opts?.paneId ?? '%0',
    String(opts?.alt ?? 0),
    String(opts?.cursorX ?? 0),
    String(opts?.cursorY ?? 0),
    String(opts?.cursorFlag ?? 1),
    String(opts?.width ?? 100),
    String(opts?.height ?? 30),
    String(opts?.dead ?? 0),
    opts?.deadStatus ?? '',
    opts?.fgCmd ?? 'bash',
    opts?.title ?? 'shell',
    opts?.hook ?? '',
  ]
  if (opts?.panePid !== undefined) cols.push(String(opts.panePid))
  return cols.join('\t')
}

export interface FakeTmuxProviderOptions {
  nodes?: Record<string, TerminalNodeDescriptor>
  getNodeInfo?: (nodeId: string) => TerminalNodeDescriptor | undefined
  probeStdout?: string | ((nodeId: string) => string)
  paneMeta?: string | ((sessionName: string) => string)
  captureBody?: string | ((cmdLine: string, sessionName: string) => string)
  onCommand?: (
    cmdLine: string,
    seq: number,
    pipe: FakePipeHandle,
    reply: (body?: string, opts?: { error?: boolean }) => void,
    sessionName: string,
  ) => boolean | void
  onOpenPipe?: (nodeId: string, input: TerminalPipeOpenInput) => TerminalPipeHandle | Promise<TerminalPipeHandle>
  onExec?: (
    nodeId: string,
    command: string,
    args: readonly string[],
    options?: Parameters<TerminalPipeProvider['exec']>[3],
  ) => TerminalExecResult | undefined | Promise<TerminalExecResult | undefined>
  execEnv?: TerminalPipeProvider['execEnv']
  canonicalizePath?: TerminalPipeProvider['canonicalizePath'] | null
  readTextFileTail?: TerminalPipeProvider['readTextFileTail']
  redactText?: TerminalPipeProvider['redactText']
}

export function makeFakeTmuxProvider(opts: FakeTmuxProviderOptions = {}): {
  provider: TerminalPipeProvider
  pipes: FakePipeHandle[]
  pipesBySession: Map<string, FakePipeHandle>
  lastPipe: () => FakePipeHandle | undefined
  openCalls: Array<{ nodeId: string; input: TerminalPipeOpenInput }>
  execCalls: Array<{
    nodeId: string
    command: string
    args: readonly string[]
    options?: Parameters<TerminalPipeProvider['exec']>[3]
  }>
} {
  const pipes: FakePipeHandle[] = []
  const pipesBySession = new Map<string, FakePipeHandle>()
  const openCalls: Array<{ nodeId: string; input: TerminalPipeOpenInput }> = []
  const execCalls: Array<{
    nodeId: string
    command: string
    args: readonly string[]
    options?: Parameters<TerminalPipeProvider['exec']>[3]
  }> = []
  let cmdSeq = 1
  const nodes = opts.nodes ?? { local: { id: 'local', online: true, platform: 'linux' } }

  const provider: TerminalPipeProvider = {
    getNodeInfo(nodeId: string): TerminalNodeDescriptor | undefined {
      return opts.getNodeInfo ? opts.getNodeInfo(nodeId) : nodes[nodeId]
    },
    async openPipeProcess(nodeId, input) {
      openCalls.push({ nodeId, input })
      const args = input.args ?? []
      const tIdx = args.indexOf('-t')
      const sessionName = (tIdx >= 0 ? (args[tIdx + 1] ?? '') : '').replace(/^=/, '')
      if (opts.onOpenPipe) {
        const custom = await opts.onOpenPipe(nodeId, input)
        if (custom instanceof FakePipeHandle) {
          pipes.push(custom)
          if (sessionName) pipesBySession.set(sessionName, custom)
        }
        return custom
      }
      const pipe = new FakePipeHandle((cmdLine, p) => {
        const seq = cmdSeq++
        const reply = (body = '', replyOpts?: { error?: boolean }) =>
          p.pushStdout(tmuxCmdReply(seq, body, replyOpts))
        if (opts.onCommand?.(cmdLine, seq, p, reply, sessionName) === true) return
        if (cmdLine.startsWith('display-message')) {
          const meta =
            typeof opts.paneMeta === 'function'
              ? opts.paneMeta(sessionName)
              : (opts.paneMeta ?? tmuxPaneMetaLine())
          reply(meta)
        } else if (cmdLine.startsWith('capture-pane')) {
          const body =
            typeof opts.captureBody === 'function'
              ? opts.captureBody(cmdLine, sessionName)
              : (opts.captureBody ?? 'initial snapshot line')
          reply(body)
        } else {
          reply()
        }
      })
      pipes.push(pipe)
      if (sessionName) pipesBySession.set(sessionName, pipe)
      return pipe
    },
    async exec(nodeId, command, args, execOpts) {
      execCalls.push({ nodeId, command, args, options: execOpts })
      if (opts.onExec) {
        const custom = await opts.onExec(nodeId, command, args, execOpts)
        if (custom !== undefined) return custom
      }
      if (command === '/bin/sh' || command === 'sh') {
        const stdout =
          typeof opts.probeStdout === 'function'
            ? opts.probeStdout(nodeId)
            : (opts.probeStdout ??
              makeProbeStdout({ subscription: false, pauseAfter: false, sendKeysHex: true }))
        return { stdout, stderr: '', exitCode: 0 }
      }
      if (command === 'tmux' && args.includes('new-session')) {
        return { stdout: '%0\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    ...(opts.execEnv ? { execEnv: opts.execEnv } : {}),
    ...(opts.canonicalizePath === null
      ? {}
      : {
          canonicalizePath:
            opts.canonicalizePath ?? (async (_nodeId: string, targetPath: string) => targetPath),
        }),
    ...(opts.readTextFileTail ? { readTextFileTail: opts.readTextFileTail } : {}),
    ...(opts.redactText ? { redactText: opts.redactText } : {}),
  }

  return {
    provider,
    pipes,
    pipesBySession,
    lastPipe: () => pipes[pipes.length - 1],
    openCalls,
    execCalls,
  }
}

// ---------------------------------------------------------------------------
// Frontend DOM Test Fakes & Harness (`terminal-*.test.tsx`)
// ---------------------------------------------------------------------------

export class FakeTerminalWs implements WebSocketLike {
  readonly url: string
  binaryType = 'blob'
  readyState = 0
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  readonly sent: Array<string | ArrayBuffer | Uint8Array> = []
  closedWith: { code?: number; reason?: string } | null = null

  constructor(url: string) {
    this.url = url
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = { code, reason }
  }

  emitOpen(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  emitJson(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) })
  }

  emitBinary(bytes: Uint8Array): void {
    this.onmessage?.({
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    })
  }

  emitClose(code = 1006, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

export function createFakeTerminalWsClass(): typeof FakeTerminalWs {
  return FakeTerminalWs
}

export interface FakeXtermTracker {
  terminals: FakeTerminal[]
  fits: number
  webglCreations: number
  webglDisposals: number
  webglPreserveDrawingBufferArgs: Array<boolean | undefined>
  atlasClears: number
  searchCalls: Array<{ dir: 'next' | 'prev' | 'clear'; query?: string; opts?: unknown }>
  emitSearchResults?: (res: { resultIndex: number; resultCount: number }) => void
}

export class FakeTerminal {
  static tracker: FakeXtermTracker | null = null
  cols = 80
  rows = 24
  options: Record<string, unknown>
  textarea: HTMLTextAreaElement | null = null
  mountedInto: HTMLElement | null = null
  written: Array<string | Uint8Array> = []
  resizeCalls: Array<{ cols: number; rows: number }> = []
  resetCount = 0
  refreshCount = 0
  scrollBottomCount = 0
  scrollLinesCalls: number[] = []
  clearAtlasCount = 0
  focusCount = 0
  blurCount = 0
  selectionText = ''
  disposed = false
  bufferLines: Array<{ text: string; isWrapped: boolean }> = [
    { text: 'line-1: hello from tmux', isWrapped: false },
    { text: 'line-2: ready for review', isWrapped: false },
  ]
  private dataListeners: Array<(data: string) => void> = []
  private bellListeners: Array<() => void> = []
  private scrollListeners: Array<() => void> = []
  private writeParsedListeners: Array<() => void> = []
  linkProviders: Array<{
    provideLinks: (
      lineNumber: number,
      cb: (
        links: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> | undefined,
      ) => void,
    ) => void
  }> = []
  private oscHandlers = new Map<number, (data: string) => boolean>()

  parser = {
    registerOscHandler: (id: number, cb: (data: string) => boolean): { dispose(): void } => {
      this.oscHandlers.set(id, cb)
      return { dispose: () => { this.oscHandlers.delete(id) } }
    },
  }

  buffer: {
    active: {
      type: 'normal' | 'alternate'
      cursorY: number
      baseY: number
      viewportY: number
      readonly length: number
      getLine: (idx: number) => { isWrapped: boolean; translateToString: (trim: boolean) => string } | undefined
    }
  }

  constructor(opts: Record<string, unknown> = {}) {
    this.options = { ...opts }
    const bufferLines = this.bufferLines
    this.buffer = {
      active: {
        type: 'normal',
        cursorY: 0,
        baseY: 0,
        viewportY: 0,
        get length() {
          return bufferLines.length
        },
        getLine(idx: number) {
          const entry = bufferLines[idx]
          if (!entry) return undefined
          return { isWrapped: entry.isWrapped, translateToString: () => entry.text }
        },
      },
    }
    FakeTerminal.tracker?.terminals.push(this)
  }

  loadAddon(addon: { activate?: (term: FakeTerminal) => void }): void {
    addon.activate?.(this)
  }

  open(container: HTMLElement): void {
    this.mountedInto = container
    const viewport = document.createElement('div')
    viewport.className = 'xterm-viewport'
    const scrollArea = document.createElement('div')
    scrollArea.className = 'xterm-scroll-area'
    viewport.appendChild(scrollArea)
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    const ta = document.createElement('textarea')
    ta.className = 'xterm-helper-textarea'
    container.appendChild(viewport)
    container.appendChild(screen)
    container.appendChild(ta)
    this.textarea = ta
  }

  write(data: string | Uint8Array): void {
    this.written.push(data)
  }

  reset(): void {
    this.resetCount += 1
  }

  resize(cols: number, rows: number): void {
    this.cols = cols
    this.rows = rows
    this.resizeCalls.push({ cols, rows })
  }

  refresh(): void {
    this.refreshCount += 1
  }

  clearTextureAtlas(): void {
    this.clearAtlasCount += 1
    if (FakeTerminal.tracker) FakeTerminal.tracker.atlasClears += 1
  }

  hasSelection(): boolean {
    return this.selectionText.length > 0
  }

  getSelection(): string {
    return this.selectionText
  }

  clearSelection(): void {
    this.selectionText = ''
  }

  paste(text: string): void {
    this.emitUserInput(text)
  }

  attachCustomKeyEventHandler(): void {}

  registerLinkProvider(provider?: {
    provideLinks: (
      lineNumber: number,
      cb: (
        links: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> | undefined,
      ) => void,
    ) => void
  }): { dispose(): void } {
    if (provider) this.linkProviders.push(provider)
    return {
      dispose: () => {
        if (provider) this.linkProviders = this.linkProviders.filter((p) => p !== provider)
      },
    }
  }

  focus(): void {
    this.focusCount += 1
  }

  blur(): void {
    this.blurCount += 1
  }

  scrollToBottom(): void {
    this.scrollBottomCount += 1
    this.buffer.active.viewportY = this.buffer.active.baseY
  }

  scrollToLine(line: number): void {
    const prev = this.buffer.active.viewportY
    const next = Math.max(0, Math.min(this.buffer.active.baseY, line))
    this.buffer.active.viewportY = next
    if (next !== prev) this.emitScroll()
  }

  scrollLines(amount: number): void {
    this.scrollLinesCalls.push(amount)
    if (amount === 0) return
    const prev = this.buffer.active.viewportY
    const next = Math.max(0, Math.min(this.buffer.active.baseY, prev + amount))
    this.buffer.active.viewportY = next
    if (next !== prev) this.emitScroll()
  }

  onData(cb: (data: string) => void): { dispose(): void } {
    this.dataListeners.push(cb)
    return { dispose: () => { this.dataListeners = this.dataListeners.filter((l) => l !== cb) } }
  }

  onBell(cb: () => void): { dispose(): void } {
    this.bellListeners.push(cb)
    return { dispose: () => { this.bellListeners = this.bellListeners.filter((l) => l !== cb) } }
  }

  onTitleChange(): { dispose(): void } {
    return { dispose: () => {} }
  }

  onSelectionChange(): { dispose(): void } {
    return { dispose: () => {} }
  }

  onScroll(cb: () => void): { dispose(): void } {
    this.scrollListeners.push(cb)
    return { dispose: () => { this.scrollListeners = this.scrollListeners.filter((l) => l !== cb) } }
  }

  onWriteParsed(cb: () => void): { dispose(): void } {
    this.writeParsedListeners.push(cb)
    return {
      dispose: () => {
        this.writeParsedListeners = this.writeParsedListeners.filter((l) => l !== cb)
      },
    }
  }

  emitUserInput(data: string): void {
    for (const cb of [...this.dataListeners]) cb(data)
  }

  emitScroll(): void {
    for (const cb of [...this.scrollListeners]) cb()
  }

  emitWriteParsed(): void {
    for (const cb of [...this.writeParsedListeners]) cb()
  }

  dispose(): void {
    this.disposed = true
  }
}

export function createFakeXtermAddonConstructors(): {
  ctors: XtermAddonConstructors
  tracker: FakeXtermTracker
} {
  const tracker: FakeXtermTracker = {
    terminals: [],
    fits: 0,
    webglCreations: 0,
    webglDisposals: 0,
    webglPreserveDrawingBufferArgs: [],
    atlasClears: 0,
    searchCalls: [],
  }
  FakeTerminal.tracker = tracker

  class FakeFitAddon {
    private term: FakeTerminal | null = null
    activate(term: FakeTerminal): void {
      this.term = term
    }
    fit(): void {
      tracker.fits += 1
      if (this.term) {
        this.term.cols = 100
        this.term.rows = 30
      }
    }
    dispose(): void {}
  }

  class FakeSearchAddon {
    private listeners: Array<(res: { resultIndex: number; resultCount: number }) => void> = []
    activate(): void {
      tracker.emitSearchResults = (res) => {
        for (const cb of this.listeners) cb(res)
      }
    }
    onDidChangeResults(
      cb: (res: { resultIndex: number; resultCount: number }) => void,
    ): { dispose(): void } {
      this.listeners.push(cb)
      return { dispose: () => { this.listeners = this.listeners.filter((l) => l !== cb) } }
    }
    findNext(query: string, opts?: unknown): boolean {
      tracker.searchCalls.push({ dir: 'next', query, opts })
      return true
    }
    findPrevious(query: string, opts?: unknown): boolean {
      tracker.searchCalls.push({ dir: 'prev', query, opts })
      return true
    }
    clearDecorations(): void {
      tracker.searchCalls.push({ dir: 'clear' })
    }
    dispose(): void {}
  }

  class FakeWebLinksAddon {
    activate(): void {}
    dispose(): void {}
  }

  class FakeWebglAddon {
    disposed = false
    constructor(options?: { preserveDrawingBuffer?: boolean; customGlyphs?: boolean }) {
      tracker.webglCreations += 1
      tracker.webglPreserveDrawingBufferArgs.push(options?.preserveDrawingBuffer)
    }
    activate(): void {}
    onContextLoss(): { dispose(): void } {
      return { dispose: () => {} }
    }
    dispose(): void {
      if (!this.disposed) {
        this.disposed = true
        tracker.webglDisposals += 1
      }
    }
  }

  return {
    tracker,
    ctors: {
      TerminalCtor: FakeTerminal as unknown as XtermAddonConstructors['TerminalCtor'],
      FitAddonCtor: FakeFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'],
      SearchAddonCtor: FakeSearchAddon as unknown as XtermAddonConstructors['SearchAddonCtor'],
      WebLinksAddonCtor: FakeWebLinksAddon as unknown as XtermAddonConstructors['WebLinksAddonCtor'],
      WebglAddonCtor: FakeWebglAddon as unknown as XtermAddonConstructors['WebglAddonCtor'],
    },
  }
}

export interface TerminalHostHarness {
  ctx: PluginClientContextType
  hostPort: PluginClientHostPort
  uiStore: UiStateStore
  locale: HelmxLocale
  actionCalls: Array<{ actionId: string; input: unknown; pluginId?: string }>
  openScreenCalls: string[]
  openSplitCalls: string[]
  standbyCalls: Array<{ profileId: string; options: unknown }>
  closeScreenCalls: string[]
  notifications: Array<{ message: string; tone: string }>
}

export interface TerminalHostHarnessOptions {
  locale?: HelmxLocale
  theme?: 'light' | 'dark'
  docs?: Record<string, unknown>
  nodes?: NodeInfo[]
  profiles?: Profile[]
  plugins?: PluginSummary[]
  defaultActionMocks?: boolean
  onAction?: (actionId: string, input: unknown, pluginId?: string) => unknown | Promise<unknown>
}

export function createTerminalHostPort(options?: TerminalHostHarnessOptions): TerminalHostHarness {
  const locale = options?.locale ?? 'zh-CN'
  const theme = options?.theme ?? 'dark'
  const docs = new Map<string, unknown>(Object.entries(options?.docs ?? {}))
  const nodes: NodeInfo[] = options?.nodes ?? [
    { id: 'local', kind: 'local', online: true, hostname: 'dev-host', platform: 'linux' },
    { id: 'gpu-1', kind: 'byom', online: true, hostname: 'gpu-box', platform: 'linux' },
  ]
  const profiles: Profile[] = options?.profiles ?? [{ id: 'assistant', name: 'Assistant' } as Profile]
  const pluginsSnapshot = {
    plugins: options?.plugins ?? [
      { id: 'builtin:changes', enabled: true, status: 'active' } as PluginSummary,
      { id: 'builtin:port-forward', enabled: true, status: 'active' } as PluginSummary,
    ],
    screens: [],
  }

  const actionCalls: TerminalHostHarness['actionCalls'] = []
  const openScreenCalls: string[] = []
  const openSplitCalls: string[] = []
  const standbyCalls: TerminalHostHarness['standbyCalls'] = []
  const closeScreenCalls: string[] = []
  const notifications: TerminalHostHarness['notifications'] = []

  const invokeAction = async (
    actionId: string,
    input: unknown,
    pluginId?: string,
  ): Promise<unknown> => {
    actionCalls.push({ actionId, input, ...(pluginId ? { pluginId } : {}) })
    if (options?.onAction) return await options.onAction(actionId, input, pluginId)
    if (options?.defaultActionMocks === false) return { ok: true }
    if (actionId === 'probe_node') {
      return {
        nodeId: (input as { nodeId?: string })?.nodeId ?? 'local',
        online: true,
        capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a' },
        presets: [
          { id: 'shell', name: 'Shell', available: true, builtin: true },
          { id: 'agy', name: 'Agy', probeBinary: 'agy', available: true, builtin: true },
          { id: 'claude', name: 'Claude Code', probeBinary: 'claude', available: false, builtin: true },
          { id: 'codex', name: 'Codex', probeBinary: 'codex', available: false, builtin: true },
        ],
      }
    }
    if (actionId === 'preset_models') {
      const pid = (input as { presetId?: string })?.presetId ?? 'agy'
      return {
        presetId: pid,
        supported: pid !== 'shell',
        modelFlag: '--model',
        defaultModel: 'gemini-3-pro',
        probed: true,
        items: [
          { id: 'gemini-3-pro', label: 'Gemini 3 Pro (Live)', source: 'cli' },
          { id: 'claude-opus-4-6', label: 'Claude Opus 4.6 (Live)', source: 'cli' },
        ],
      }
    }
    if (actionId === 'create') return { item: { id: 'term-new-1' }, deduplicated: false }
    if (actionId === 'list') return { items: [] }
    return { ok: true }
  }

  const ctx: PluginClientContextType = {
    pluginId: TERMINAL_PLUGIN_ID,
    callAction: (actionId, input, callOpts) => invokeAction(actionId, input, callOpts?.pluginId),
    fetchRoute: async () => new Response('{}', { status: 200 }),
    submitInput: async () => {},
    openScreen: (target) => openScreenCalls.push(target),
    closeScreen: (target) => closeScreenCalls.push(target),
    openSplitScreen: (target) => openSplitCalls.push(target),
    openAgentStandby: (profileId, opts) => standbyCalls.push({ profileId, options: opts }),
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone = 'info') => notifications.push({ message, tone }),
    getPluginDoc: async (docName) => docs.get(`${TERMINAL_PLUGIN_ID}/${docName}`),
    getPluginSessionDoc: async () => undefined,
    theme,
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => () => {},
    getTheme: () => theme,
    getLocale: () => locale,
    getTranslate: () => ctx.translate,
    subscribePrefs: () => () => {},
    getLoadError: () => undefined,
    subscribeLoadError: () => () => {},
    getConversations: () => [],
    subscribeConversations: () => () => {},
    getConversationSummary: () => undefined,
    subscribeConversationSummary: () => () => {},
    getConversationDetail: () => undefined,
    subscribeConversationDetail: () => () => {},
    getConversationLive: () => undefined,
    subscribeConversationLive: () => () => {},
    getConversationPendingAsks: () => [],
    subscribeConversationPendingAsks: () => () => {},
    loadConversationDetail: () => undefined,
    getPluginsSnapshot: () => pluginsSnapshot,
    subscribePlugins: () => () => {},
    getNodes: () => nodes,
    subscribeNodes: () => () => {},
    listNodeDirs: async () => ({ path: '/workspace', entries: [] }),
    getProfiles: () => profiles,
    subscribeProfiles: () => () => {},
    getPluginDocValue: (docKey: string) => docs.get(docKey),
    hasPluginDoc: (docKey: string) => docs.has(docKey),
    subscribePluginDoc: () => () => {},
    ensurePluginDoc: async (pid: string, name: string) => docs.get(`${pid}/${name}`),
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: () => () => {},
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: true }),
    invokePluginAction: (_pid: string, actionId: string, input: unknown) => invokeAction(actionId, input),
    submitConversationInput: async () => {},
    openTarget: (target: string, opts?: { split?: boolean }) => {
      if (opts?.split) openSplitCalls.push(target)
      else openScreenCalls.push(target)
    },
    closeTarget: (target: string) => closeScreenCalls.push(target),
    openAgentStandby: (profileId: string, opts?: unknown) =>
      standbyCalls.push({ profileId, options: opts }),
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: (message: string, tone: 'info' | 'warning' | 'error') =>
      notifications.push({ message, tone }),
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { view: () => null, codeBlock: () => null, render: () => null },
    artifacts: { getUrl: () => '' },
  } as unknown as PluginClientHostPort

  const uiStore = new UiStateStore({ localStorage: null, sessionStorage: null })

  return {
    ctx,
    hostPort,
    uiStore,
    locale,
    actionCalls,
    openScreenCalls,
    openSplitCalls,
    standbyCalls,
    closeScreenCalls,
    notifications,
  }
}

export async function mountTerminalTestUi(
  element: React.ReactElement,
  harness: TerminalHostHarness,
  screenHost?: Partial<ScreenHostState>,
): Promise<{
  container: HTMLDivElement
  rerender: (nextElement: React.ReactElement, nextHarness?: TerminalHostHarness) => Promise<void>
  unmount: () => Promise<void>
}> {
  ensureHappyDom({ react: React })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  const hostValue: ScreenHostState | null = screenHost
    ? {
        hosted: false,
        multiDocHosted: screenHost.multiDocHosted ?? false,
        active: screenHost.active ?? true,
        ...screenHost,
      }
    : null

  const wrapElement = (
    el: React.ReactElement,
    activeHarness: TerminalHostHarness,
  ): React.ReactElement => {
    const body = hostValue
      ? React.createElement(ScreenHostContext.Provider, { value: hostValue }, el)
      : el
    return React.createElement(
      UiLocaleProvider,
      { locale: activeHarness.ctx.locale },
      React.createElement(
        UiStateProvider,
        { store: activeHarness.uiStore },
        React.createElement(
          UiStateScope,
          { owner: `plugin:${TERMINAL_PLUGIN_ID}`, lockOwner: true },
          React.createElement(
            UiScope,
            { scopeId: TERMINAL_PLUGIN_ID },
            React.createElement(
              PluginClientHostContext.Provider,
              { value: activeHarness.hostPort },
              React.createElement(PluginClientContext.Provider, { value: activeHarness.ctx }, body),
            ),
          ),
        ),
      ),
    )
  }

  let currentHarness = harness
  await act(async () => {
    root.render(wrapElement(element, currentHarness))
    await Promise.resolve()
  })

  return {
    container,
    rerender: async (nextElement, nextHarness) => {
      if (nextHarness) currentHarness = nextHarness
      await act(async () => {
        root.render(wrapElement(nextElement, currentHarness))
        await Promise.resolve()
      })
    },
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
}

export function setNativeControlValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(el, value)
  else el.value = value
  if (typeof el.setSelectionRange === 'function') {
    try {
      el.setSelectionRange(value.length, value.length)
    } catch {
      /* ignore */
    }
  }
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

export function makeTerminalViewItem(
  overrides: Partial<TerminalListItem> = {},
): TerminalListItem {
  const id = overrides.id ?? 'term-1'
  return {
    id,
    nodeId: 'local',
    cwd: '/workspace/app',
    title: 'shell @ app',
    presetId: 'shell',
    tmuxSessionName: `helmx_${id.replace(/[^a-zA-Z0-9_]/g, '_')}`,
    ownerId: 'owner_test',
    generation: 1,
    createdAt: 1000,
    desiredState: 'open',
    processState: 'running',
    agentSignal: {
      kind: 'unknown',
      source: 'none',
      confidence: 'low',
      updatedAt: 0,
    },
    unreadAttention: false,
    attachedClients: 1,
    nodeOnline: true,
    ...overrides,
  }
}

export function makeKeybindingItem(
  overrides: Partial<TerminalKeybinding> = {},
): TerminalKeybinding {
  return {
    id: 'kb-custom-1',
    label: 'Custom',
    icon: 'terminal',
    steps: [{ kind: 'text', value: 'echo hi' }],
    showInDesktop: true,
    ...overrides,
  }
}

export function makeWsOptions(
  opts?: {
    ticket?: string
    sockets?: FakeTerminalWs[]
  } & Partial<TerminalWsClientOptions>,
): {
  sockets: FakeTerminalWs[]
  wsOptionsOverride: Partial<TerminalWsClientOptions>
} {
  const { ticket = 'tkt-test', sockets = [], ...extra } = opts ?? {}
  return {
    sockets,
    wsOptionsOverride: {
      requestTicket: async () => ticket,
      webSocketFactory: (url) => {
        const ws = new FakeTerminalWs(url)
        sockets.push(ws)
        return ws
      },
      ...extra,
    },
  }
}

export function makeTouchEvent(
  type: string,
  touches: Array<{ clientX: number; clientY: number }>,
  changedTouches = touches,
): TouchEvent {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
  Object.defineProperty(ev, 'touches', {
    value: touches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
  })
  Object.defineProperty(ev, 'changedTouches', {
    value: changedTouches.map((p) => ({ ...p, screenX: p.clientX, screenY: p.clientY })),
  })
  return ev
}

export function mustQuery<T extends Element = HTMLElement>(
  root: ParentNode,
  selector: string,
  message?: string,
): T {
  const el = root.querySelector<T>(selector)
  assert.ok(el !== null, message ?? `Expected element matching ${selector}`)
  return el
}

export async function actFlush(ms = 0): Promise<void> {
  await act(async () => {
    if (ms > 0) await new Promise((r) => setTimeout(r, ms))
    else await Promise.resolve()
  })
}

export async function actClick(el: HTMLElement, flushMs = 0): Promise<void> {
  await act(async () => {
    el.click()
    if (flushMs > 0) await new Promise((r) => setTimeout(r, flushMs))
  })
}

export async function actType(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
  flushMs = 0,
): Promise<void> {
  await act(async () => {
    setNativeControlValue(el, value)
    if (flushMs > 0) await new Promise((r) => setTimeout(r, flushMs))
  })
}

export async function actKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
  type: 'keydown' | 'keyup' = 'keydown',
): Promise<KeyboardEvent> {
  const ev = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init })
  await act(async () => {
    target.dispatchEvent(ev)
  })
  return ev
}

export async function withMountedTerminal<T>(
  element: React.ReactElement,
  harness: TerminalHostHarness,
  fn: (mounted: Awaited<ReturnType<typeof mountTerminalTestUi>>) => Promise<T> | T,
  screenHost?: Partial<ScreenHostState>,
): Promise<T> {
  resetTerminalRuntimeStore()
  const mounted = await mountTerminalTestUi(element, harness, screenHost)
  try {
    return await fn(mounted)
  } finally {
    await mounted.unmount()
    resetTerminalRuntimeStore()
  }
}

export function stubResizeObserver(): {
  callbacks: Array<
    (entries: Array<{ target?: Element; contentRect: { width: number; height: number } }>) => void
  >
  observed: Element[]
  trigger: (width: number, height: number, index?: number) => void
  triggerEl: (...els: Element[]) => void
  clearObserved: () => void
  restore: () => void
} {
  const orig = (globalThis as Record<string, unknown>).ResizeObserver
  const callbacks: Array<
    (entries: Array<{ target?: Element; contentRect: { width: number; height: number } }>) => void
  > = []
  const observed: Element[] = []
  const byEl = new Map<Element, Array<() => void>>()
  class StubResizeObserver {
    private cb: (
      entries: Array<{ target?: Element; contentRect: { width: number; height: number } }>,
    ) => void
    constructor(
      cb: (
        entries: Array<{ target?: Element; contentRect: { width: number; height: number } }>,
      ) => void,
    ) {
      this.cb = cb
      callbacks.push(cb)
    }
    observe(el: Element): void {
      observed.push(el)
      const list = byEl.get(el) ?? []
      list.push(() => {
        const r = el.getBoundingClientRect()
        this.cb([{ target: el, contentRect: { width: r.width, height: r.height } }])
      })
      byEl.set(el, list)
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  ;(globalThis as Record<string, unknown>).ResizeObserver = StubResizeObserver
  return {
    callbacks,
    observed,
    trigger: (width, height, index) => {
      const targets =
        index !== undefined
          ? callbacks[index]
            ? [callbacks[index]!]
            : []
          : callbacks
      for (const cb of targets) cb([{ contentRect: { width, height } }])
    },
    triggerEl: (...els) => {
      for (const el of els) for (const fn of byEl.get(el) ?? []) fn()
    },
    clearObserved: () => {
      observed.length = 0
      byEl.clear()
    },
    restore: () => {
      ;(globalThis as Record<string, unknown>).ResizeObserver = orig
    },
  }
}

export function stubMatchMedia(
  matcher: boolean | ((query: string) => boolean),
  opts?: { innerWidth?: number },
): { restore: () => void } {
  const origMatchMedia = window.matchMedia
  const origInnerWidth = window.innerWidth
  const matchFn = typeof matcher === 'function' ? matcher : () => matcher
  if (opts?.innerWidth !== undefined) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: opts.innerWidth })
  }
  window.matchMedia = ((query: string) =>
    ({
      matches: matchFn(query),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList) as typeof window.matchMedia
  return {
    restore: () => {
      window.matchMedia = origMatchMedia
      if (opts?.innerWidth !== undefined) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth })
      }
    },
  }
}
