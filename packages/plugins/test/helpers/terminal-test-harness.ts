/**
 * Shared test harness for `builtin:terminal` backend & frontend tests.
 * Does NOT register happy-dom at module top-level so Node-pool backend tests stay DOM-free.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryDoc, createProxyMock, createReactivePort, deferred, waitFor } from '@helmx/test-kit'
import { cleanupTestTmuxServers } from '@helmx/test-kit/node'
import {
  createReactDomHarness, ensureHappyDom, mockMatchMedia as stubMatchMedia,
  mustQuery, setNativeControlValue as sharedSetNativeControlValue, stubResizeObserver,
} from '@helmx/test-kit/dom'
import { HelmxError, parseOrThrow, type Schema } from '@helmx/protocol'
import type { NodeInfo, PluginClientContext as PluginClientContextType, PluginSummary, Profile } from '@helmx/protocol/browser'
import { ScreenHostContext, UiLocaleProvider, UiScope, UiStateProvider, UiStateScope, UiStateStore, resolveLocalizedText, type HelmxLocale, type ScreenHostState } from '@helmx/ui'
import { createPluginClientContext, PluginClientContext, PluginClientHostContext, type PluginClientHostPort } from '@helmx/plugin-client'
import {
  TerminalActor, type TerminalActorOptions, TerminalManager, type TerminalChannelClient, type TerminalExecResult, type TerminalManagerOptions,
  type TerminalNodeDescriptor, type TerminalPipeHandle, type TerminalPipeOpenInput, type TerminalPipeProvider,
} from '../../src/terminal/actor.js'
import type {
  NodeTmuxCapabilities, TerminalIdentityDoc, TerminalKeybinding, TerminalLaunchDoc,
  TerminalPresetsDoc, TerminalServerControlMessage, TerminalSession, TerminalSessionsDoc, TerminalSummaryDoc,
} from '../../src/terminal/contracts.js'
import { projectTerminalSummary } from '../../src/terminal/state-machine.js'
import {
  CREATE_INPUT_SCHEMA, DUPLICATE_INPUT_SCHEMA, PROBE_NODE_INPUT_SCHEMA, PRESET_MODELS_INPUT_SCHEMA,
  PRESET_SAVE_INPUT_SCHEMA, PREFERENCES_SAVE_INPUT_SCHEMA, LIST_WORKSPACE_FILES_INPUT_SCHEMA,
  TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC, TERMINAL_SESSIONS_DOC, TERMINAL_SUMMARY_DOC, toPublicSession,
} from '../../src/terminal/contracts.js'
import { NodeProbe } from '../../src/terminal/node-probe-cache.js'
import { BUILTIN_TERMINAL_PRESETS } from '../../src/terminal/presets.js'
import type { NodeTerminalRuntimeContext } from '../../src/terminal/multiplexer-adapter.js'
import { tmuxSocketName } from '../../src/terminal/tmux-commands.js'
import type { TerminalListItem } from '../../src/terminal/client/types.ts'
import type { TerminalWsClientOptions, WebSocketLike } from '../../src/terminal/client/ws-client.ts'
import type { XtermAddonConstructors } from '../../src/terminal/client/xterm-manager.ts'

export { createMemoryDoc, mustQuery, stubMatchMedia, stubResizeObserver }

const utf8Decoder = new TextDecoder('utf-8')
const domHarness = createReactDomHarness<Root, React.ReactElement>({ react: React, act, loadCreateRoot: async () => createRoot })

export const EMOJI_RE =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u

export const byTestId = <T extends HTMLElement = HTMLElement>(root: ParentNode, id: string): T =>
  mustQuery<T>(root, `[data-testid="${id}"]`)
export const hasTestId = (root: ParentNode, id: string): boolean => root.querySelector(`[data-testid="${id}"]`) !== null
export const clickTestId = (root: ParentNode, id: string, flushMs = 0) => actClick(byTestId<HTMLButtonElement>(root, id), flushMs)

export function mustButtonByText(
  root: ParentNode,
  text: string,
  opts?: { includes?: boolean; selector?: string },
): HTMLButtonElement {
  const btn = [...root.querySelectorAll<HTMLButtonElement>(opts?.selector ?? 'button')].find((b) =>
    opts?.includes ? (b.textContent ?? '').includes(text) : (b.textContent ?? '').trim() === text,
  )
  assert.ok(btn !== undefined, `Expected button matching "${text}"`)
  return btn
}

export function assertTextMatches(text: string, present: readonly string[], absent: readonly string[] = []): void {
  for (const needle of present) assert.ok(text.includes(needle), `expected text to include "${needle}"`)
  for (const needle of absent) assert.equal(text.includes(needle), false, `expected text to omit "${needle}"`)
}

export function assertTaLocked(ta: HTMLTextAreaElement, locked: boolean, checkAttr = false): void {
  assert.equal(ta.readOnly, locked)
  assert.equal(ta.inputMode, locked ? 'none' : 'text')
  if (checkAttr) assert.equal(ta.getAttribute('inputmode'), locked ? 'none' : null)
}

export function patchDescriptors(patches: Array<[object, string, PropertyDescriptor]>): () => void {
  const saved = patches.map(([obj, key]) => [obj, key, Object.getOwnPropertyDescriptor(obj, key)] as const)
  for (const [obj, key, desc] of patches) Object.defineProperty(obj, key, desc)
  return () => {
    for (const [obj, key, prev] of saved.reverse()) {
      if (prev) Object.defineProperty(obj, key, prev)
      else Reflect.deleteProperty(obj, key)
    }
  }
}

// One scenario row feeds the public session and its optional SSE projection. Rows
// without a signal exercise the interval before the first summary arrives.
export function makeScreenDocs(rows: readonly (Partial<TerminalListItem> & {
  signalKind?: TerminalListItem['agentSignal']['kind']
})[], summaryState: 'ready' | 'pending' = 'ready'): Record<string, unknown> {
  const sessions = rows.map((row) => toPublicSession(makeTerminalSession(row)))
  const summary = projectTerminalSummary(summaryState === 'pending' ? [] : rows.flatMap((row, index) => {
    const signalKind = row.signalKind ?? row.agentSignal?.kind
    if (!signalKind) return []
    const { id, title } = sessions[index]!
    return [{ id, title, signalKind, processState: row.processState ?? 'running', exitCode: row.exitCode,
      unreadAttention: row.unreadAttention ?? false, attachedClients: row.attachedClients ?? 0 }]
  }))
  return {
    [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: { items: sessions },
    [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: summary,
    [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
  }
}

// ---------------------------------------------------------------------------
// Backend Test Fakes & Harness
// ---------------------------------------------------------------------------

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
    if (typeof data === 'string') this.jsonMessages.push(JSON.parse(data) as TerminalServerControlMessage)
    else this.binaryChunks.push(new Uint8Array(data))
  }
  onMessage(fn: (data: string | Uint8Array) => void): void { this.#onMsg = fn }
  onClose(fn: (code?: number, reason?: string) => void): void { this.#onClose = fn }
  emitClientMessage(msg: unknown): void { this.#onMsg?.(typeof msg === 'string' || msg instanceof Uint8Array ? msg : JSON.stringify(msg)) }
  close(code?: number, reason?: string): void {
    if (this.closed) return
    this.closed = true; this.closedCode = code; this.closedReason = reason
    this.#onClose?.(code, reason)
  }
  bufferedAmount(): number { return this.mockBufferedAmount }
  static async connect(attach: (client: FakeChannelClient) => void, timeoutMs?: number) {
    const client = new FakeChannelClient()
    attach(client)
    await waitForCondition(() => client.ready, timeoutMs)
    return client
  }
  get ready() { return this.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready') }
  desynced(reason: string) { return this.jsonMessages.some((m) => m.type === 'desynced' && m.reason === reason) }
  concatBinaryUtf8(): string {
    return utf8Decoder.decode(Buffer.concat(this.binaryChunks))
  }
}

export class FakePipeHandle implements TerminalPipeHandle {
  readonly pipeId = `fake-pipe-${randomBytes(4).toString('hex')}`
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly #exit = deferred<{ exitCode: number | null; signal: string | null }>()
  readonly exited = this.#exit.promise
  readonly writtenCommands: string[] = []
  closed = false
  killedSignals: Array<NodeJS.Signals | undefined> = []
  #settled = false
  #stdinBuf = ''

  constructor(onCommand?: (cmdLine: string, pipe: FakePipeHandle) => void) {
    this.stdin.on('data', (chunk: Buffer) => {
      this.#stdinBuf += chunk.toString('utf8')
      for (let nl = this.#stdinBuf.indexOf('\n'); nl !== -1; nl = this.#stdinBuf.indexOf('\n')) {
        const line = this.#stdinBuf.slice(0, nl)
        this.#stdinBuf = this.#stdinBuf.slice(nl + 1)
        this.writtenCommands.push(line)
        onCommand?.(line, this)
      }
    })
  }
  commands(prefix: string, since = 0): string[] {
    return this.writtenCommands.slice(since).filter((cmd) => cmd.startsWith(prefix))
  }
  pushStdout(textOrBytes: string | Uint8Array): void { this.stdout.write(typeof textOrBytes === 'string' ? Buffer.from(textOrBytes, 'utf8') : Buffer.from(textOrBytes)) }
  emitExited(exitCode: number | null = 0, signal: string | null = null): void {
    if (this.#settled) return
    this.#settled = true; this.stdout.end(); this.stderr.end(); this.#exit.resolve({ exitCode, signal })
  }
  emitTransportDrop(): void {
    if (this.#settled) return
    this.#settled = true; this.#exit.reject(new HelmxError('node_pipe_closed', 'Simulated pipe disconnect', 503))
  }
  kill(signal?: NodeJS.Signals): void { this.killedSignals.push(signal) }
  close(): void { this.closed = true; this.emitExited(0, 'SIGTERM') }
}

export async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, intervalMs = 20): Promise<void> {
  await waitFor(predicate, { timeoutMs, intervalMs, message: `Condition not satisfied within ${timeoutMs}ms` })
}

export function createLocalPosixProvider(nodeState: { online: boolean; platform?: string }): TerminalPipeProvider {
  const ensureOnline = (nodeId: string): void => {
    if (nodeId !== 'local' || !nodeState.online) throw new HelmxError('node_offline', `Node '${nodeId}' is offline`, 409)
  }
  return {
    getNodeInfo: (nodeId): TerminalNodeDescriptor | undefined =>
      nodeId === 'local' ? { id: 'local', online: nodeState.online, platform: nodeState.platform ?? process.platform } : undefined,
    async openPipeProcess(nodeId, input): Promise<TerminalPipeHandle> {
      ensureOnline(nodeId)
      const child = spawn(input.command, [...(input.args ?? [])], {
        cwd: input.cwd, env: { ...process.env, ...(input.env ?? {}) }, stdio: ['pipe', 'pipe', 'pipe'], detached: input.detached === true,
      })
      const exited = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
        child.once('error', reject); child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
      })
      return {
        pipeId: `local-${child.pid ?? randomBytes(4).toString('hex')}`,
        stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr!, exited,
        kill(signal) { try { child.kill(signal) } catch { /* ignore */ } },
        close() { try { child.stdin?.end(); child.kill('SIGTERM') } catch { /* ignore */ } },
      }
    },
    async exec(nodeId, command, args, options): Promise<TerminalExecResult> {
      ensureOnline(nodeId)
      return new Promise<TerminalExecResult>((resolve, reject) => {
        const child = spawn(command, [...args], { cwd: options?.cwd, env: { ...process.env, ...(options?.env ?? {}) }, stdio: ['ignore', 'pipe', 'pipe'] })
        const [out, err]: [Buffer[], Buffer[]] = [[], []]
        child.stdout.on('data', (c: Buffer) => out.push(c))
        child.stderr.on('data', (c: Buffer) => err.push(c))
        const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch { /* ignore */ } reject(new Error(`exec timeout: ${command}`)) }, options?.timeoutMs ?? 15_000)
        timer.unref?.()
        child.once('error', (e) => { clearTimeout(timer); reject(e) })
        child.once('close', (exitCode) => { clearTimeout(timer); resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), exitCode }) })
      })
    },
  }
}

/**
 * Stop the tmux servers a test started on its own owner sockets and remove their leftover socket files.
 * One failing owner never skips the others (see `cleanupTestTmuxServers`); tmux strands the socket file
 * on every server exit, so stopping the server alone is not a cleanup.
 */
export function killTestTmuxServer(...ownerIds: string[]): Promise<void> {
  return cleanupTestTmuxServers(ownerIds.map(tmuxSocketName))
}

export const isHelmxErr = (code: string, status?: number, msgIncludes?: string) => (err: unknown) =>
  err instanceof HelmxError && err.code === code && (status === undefined || err.status === status) && (msgIncludes === undefined || err.message.includes(msgIncludes))

export interface CreateTestTerminalManagerOptions
  extends Omit<Partial<TerminalManagerOptions>, 'provider' | 'identityDoc' | 'sessionsDoc' | 'presetsDoc' | 'launchDoc' | 'summaryDoc'> {
  ownerId?: string
  identityDoc?: ReturnType<typeof createMemoryDoc<TerminalIdentityDoc>>
  sessionsDoc?: ReturnType<typeof createMemoryDoc<TerminalSessionsDoc>>
  presetsDoc?: ReturnType<typeof createMemoryDoc<TerminalPresetsDoc>>
  launchDoc?: ReturnType<typeof createMemoryDoc<TerminalLaunchDoc>>
  summaryDoc?: ReturnType<typeof createMemoryDoc<TerminalSummaryDoc>>
}

export function createTestTerminalManager(provider: TerminalPipeProvider, opts?: CreateTestTerminalManagerOptions) {
  const {
    ownerId,
    identityDoc = createMemoryDoc<TerminalIdentityDoc>({ ownerId: ownerId ?? '112233445566', createdAt: ownerId === '' ? 0 : 1 }),
    sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] }),
    presetsDoc = createMemoryDoc<TerminalPresetsDoc>({ items: [] }),
    launchDoc = createMemoryDoc<TerminalLaunchDoc>({ sessions: {}, presets: {} }),
    summaryDoc = createMemoryDoc<TerminalSummaryDoc>({ attentionCount: 0, attentionTone: 'neutral', hasWorking: false, terminals: [] }),
    ...rest
  } = opts ?? {}
  const manager = new TerminalManager({ provider, identityDoc, sessionsDoc, presetsDoc, launchDoc, summaryDoc, ...rest })
  return { manager, identityDoc, sessionsDoc, presetsDoc, launchDoc, summaryDoc }
}

export function makeTerminalSession(overrides: Partial<TerminalSession> = {}): TerminalSession {
  const id = overrides.id ?? 'term-1'
  return {
    id, nodeId: 'local', cwd: '/repo', title: 'shell', presetId: 'shell',
    tmuxSessionName: `helmx_${id.replace(/[^a-zA-Z0-9_]/g, '_')}`,
    ownerId: 'owner_test', generation: 1, createdAt: 1000, desiredState: 'open', ...overrides,
  }
}

export function makeTestActor(provider: TerminalPipeProvider, opts: Partial<Omit<TerminalActorOptions, 'session' | 'probe' | 'provider'>> & {
  session?: Partial<TerminalSession>
  capabilities?: Partial<NodeTmuxCapabilities>
  runtimeContext?: NodeTerminalRuntimeContext
} = {}) {
  const { session, capabilities, runtimeContext = { platform: 'linux', backend: 'tmux', binaryPath: 'tmux' }, ...settings } = opts
  const id = session?.id ?? 'term_test_1'
  const item = makeTerminalSession({ id, tmuxSessionName: id, ownerId: 'aabbccddeeff', createdAt: Date.now(), ...session })
  const probe = new NodeProbe(item.nodeId, async () => { throw new Error('unexpected probe refresh') })
  const windows = runtimeContext.platform === 'win32'
  probe.accept({
    platform: runtimeContext.platform, backend: runtimeContext.backend, supported: true, status: 'ready', available: true, version: 'tmux 3.5a',
    supportsControlMode: true, supportsExtendedKeys: !windows, supportsAllowPassthrough: !windows,
    supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: true,
    installedBinaries: {}, probedAt: Date.now(), ...capabilities,
  }, runtimeContext)
  return new TerminalActor({
    session: item, preset: BUILTIN_TERMINAL_PRESETS[0], provider, probe,
    onStateChange: () => undefined, onClientCountChange: () => undefined, ...settings,
  })
}

export async function withManager<T>(
  provider: TerminalPipeProvider,
  opts: CreateTestTerminalManagerOptions | undefined,
  fn: (ctx: ReturnType<typeof createTestTerminalManager>) => Promise<T>,
): Promise<T> {
  const ctx = createTestTerminalManager(provider, opts)
  await ctx.manager.start()
  try { return await fn(ctx) } finally { await ctx.manager.stop() }
}

export function makeProbeStdout(opts?: {
  found?: boolean; version?: string; subscription?: boolean; pauseAfter?: boolean; sendKeysHex?: boolean; bins?: Record<string, boolean>
}): string {
  const lines = [`TMUX_FOUND=${opts?.found === false ? 0 : 1}`]
  if (opts?.found !== false) {
    lines.push(`TMUX_VERSION=${opts?.version ?? 'tmux 3.5a'}`)
    if (opts?.subscription !== undefined) lines.push(`CAP_SUBSCRIPTION=${opts.subscription ? 1 : 0}`)
    if (opts?.pauseAfter !== undefined) lines.push(`CAP_PAUSE_AFTER=${opts.pauseAfter ? 1 : 0}`)
    if (opts?.sendKeysHex !== undefined) lines.push(`CAP_SEND_KEYS_HEX=${opts.sendKeysHex ? 1 : 0}`)
  }
  for (const [bin, ok] of Object.entries(opts?.bins ?? {})) lines.push(`BIN:${bin}=${ok ? 1 : 0}`)
  return lines.join('\n') + '\n'
}

export function tmuxCmdReply(seq: number, body = '', opts?: { ts?: number; flags?: number; error?: boolean }): string {
  const ts = opts?.ts ?? 1700000000
  const flags = opts?.flags ?? 1
  return `%begin ${ts} ${seq} ${flags}\n${body.length > 0 ? `${body}\n` : ''}${opts?.error ? '%error' : '%end'} ${ts} ${seq} ${flags}\n`
}

export function tmuxPaneMetaLine(opts?: {
  paneId?: string; alt?: number; cursorX?: number; cursorY?: number; cursorFlag?: number
  width?: number; height?: number; dead?: number; deadStatus?: string; fgCmd?: string
  title?: string; hook?: string; panePid?: number
}): string {
  const cols = [
    opts?.paneId ?? '%0', String(opts?.alt ?? 0), String(opts?.cursorX ?? 0), String(opts?.cursorY ?? 0),
    String(opts?.cursorFlag ?? 1), String(opts?.width ?? 100), String(opts?.height ?? 30),
    String(opts?.dead ?? 0), opts?.deadStatus ?? '', opts?.fgCmd ?? 'bash', opts?.title ?? 'shell', opts?.hook ?? '',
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
  onCommand?: (cmdLine: string, seq: number, pipe: FakePipeHandle, reply: (body?: string, opts?: { error?: boolean }) => void, sessionName: string) => boolean | void
  beforeOpen?: (nodeId: string, input: TerminalPipeOpenInput) => void | Promise<void>
  windows?: { binaries: ReadonlySet<string>; probe: (nodeId: string) => string | Promise<string> }
  onExec?: (nodeId: string, command: string, args: readonly string[], options?: Parameters<TerminalPipeProvider['exec']>[3]) => TerminalExecResult | undefined | Promise<TerminalExecResult | undefined>
  execEnv?: TerminalPipeProvider['execEnv']
  canonicalizePath?: TerminalPipeProvider['canonicalizePath'] | null
  readTextFileTail?: TerminalPipeProvider['readTextFileTail']
  redactText?: TerminalPipeProvider['redactText']
}

export function makeFakeTmuxProvider(opts: FakeTmuxProviderOptions = {}) {
  const pipes: FakePipeHandle[] = []
  const pipesBySession = new Map<string, FakePipeHandle>()
  const openCalls: Array<{ nodeId: string; input: TerminalPipeOpenInput }> = []
  const execCalls: Array<{ nodeId: string; command: string; args: readonly string[]; options?: Parameters<TerminalPipeProvider['exec']>[3] }> = []
  let cmdSeq = 1
  const nodes = opts.nodes ?? { local: { id: 'local', online: true, platform: 'linux' } }

  const provider: TerminalPipeProvider = {
    getNodeInfo: (nodeId) => (opts.getNodeInfo ? opts.getNodeInfo(nodeId) : nodes[nodeId]),
    async openPipeProcess(nodeId, input) {
      openCalls.push({ nodeId, input })
      const args = input.args ?? []
      const tIdx = args.indexOf('-t')
      const sessionName = (tIdx >= 0 ? (args[tIdx + 1] ?? '') : '').replace(/^=/, '')
      if (opts.beforeOpen) await opts.beforeOpen(nodeId, input)
      const pipe = new FakePipeHandle((cmdLine, p) => {
        const seq = cmdSeq++
        const reply = (body = '', replyOpts?: { error?: boolean }) => p.pushStdout(tmuxCmdReply(seq, body, replyOpts))
        if (opts.onCommand?.(cmdLine, seq, p, reply, sessionName) === true) return
        if (cmdLine.startsWith('display-message')) reply(typeof opts.paneMeta === 'function' ? opts.paneMeta(sessionName) : (opts.paneMeta ?? tmuxPaneMetaLine()))
        else if (cmdLine.startsWith('capture-pane')) reply(typeof opts.captureBody === 'function' ? opts.captureBody(cmdLine, sessionName) : (opts.captureBody ?? 'initial snapshot line'))
        else reply()
      })
      pipes.push(pipe)
      if (sessionName) pipesBySession.set(sessionName, pipe)
      return pipe
    },
    async exec(nodeId, command, args, execOpts) {
      execCalls.push({ nodeId, command, args, options: execOpts })
      if (opts.onExec) { const custom = await opts.onExec(nodeId, command, args, execOpts); if (custom !== undefined) return custom }
      if (opts.windows) {
        if (command === 'powershell.exe') return { stdout: await opts.windows.probe(nodeId), stderr: '', exitCode: 0 }
        if (opts.windows.binaries.has(command) && args.includes('new-session')) return { stdout: '%1\n', stderr: '', exitCode: 0 }
      } else if (command === '/bin/sh' || command === 'sh') {
        const stdout = typeof opts.probeStdout === 'function' ? opts.probeStdout(nodeId) : (opts.probeStdout ?? makeProbeStdout({ subscription: false, pauseAfter: false, sendKeysHex: true }))
        return { stdout, stderr: '', exitCode: 0 }
      } else if (command === 'tmux' && args.includes('new-session')) return { stdout: '%0\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    ...(opts.execEnv ? { execEnv: opts.execEnv } : {}),
    ...(opts.canonicalizePath === null ? {} : { canonicalizePath: opts.canonicalizePath ?? (async (_n: string, p: string) => p) }),
    ...(opts.readTextFileTail ? { readTextFileTail: opts.readTextFileTail } : {}),
    ...(opts.redactText ? { redactText: opts.redactText } : {}),
  }
  const lastPipe = () => pipes.at(-1)
  async function withActor<T>(options: Parameters<typeof makeTestActor>[1], run: (actor: TerminalActor, pipe: FakePipeHandle) => Promise<T>) {
    const actor = makeTestActor(provider, options)
    try {
      await actor.attach()
      return await run(actor, lastPipe()!)
    } finally { actor.dispose() }
  }
  const executions = (command: string, subcommand: string) => execCalls.filter((c) => c.command === command && c.args.includes(subcommand))
  return { provider, pipes, pipesBySession, lastPipe, openCalls, execCalls, executions, withActor }

}

// ---------------------------------------------------------------------------
// Frontend DOM Test Fakes & Harness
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
  constructor(url: string) { this.url = url }
  send(data: string | ArrayBuffer | Uint8Array): void { this.sent.push(data) }
  close(code?: number, reason?: string): void { this.readyState = 3; this.closedWith = { code, reason } }
  emitOpen(): void { this.readyState = 1; this.onopen?.({}) }
  authenticate(ready = false): void {
    this.emitOpen()
    this.emitJson({ type: 'ok' })
    if (ready) this.emitJson({ type: 'status', phase: 'ready' })
  }
  frames(type: string): Record<string, unknown>[] {
    return this.sent.filter((f): f is string => typeof f === 'string')
      .map((f) => JSON.parse(f) as Record<string, unknown>).filter((m) => m['type'] === type)
  }
  get dataFrames(): string[] {
    return this.frames('data').map((m) => m['data']).filter((data): data is string => typeof data === 'string')
  }
  emitJson(obj: unknown): void { this.onmessage?.({ data: JSON.stringify(obj) }) }
  emitBinary(bytes: Uint8Array): void { this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }) }
  emitClose(code = 1006, reason = ''): void { this.readyState = 3; this.onclose?.({ code, reason }) }
}

export interface FakeXtermTracker {
  terminals: FakeTerminal[]; fits: number; webglCreations: number; webglDisposals: number
  webglPreserveDrawingBufferArgs: Array<boolean | undefined>; atlasClears: number
  searchCalls: Array<{ dir: 'next' | 'prev' | 'clear'; query?: string; opts?: unknown }>
  emitSearchResults?: (res: { resultIndex: number; resultCount: number }) => void
}

function makeListenerSet<Args extends unknown[]>() {
  const list = new Set<(...args: Args) => void>()
  return {
    add: (cb: (...args: Args) => void) => { list.add(cb); return { dispose: () => { list.delete(cb) } } },
    emit: (...args: Args) => { for (const cb of [...list]) cb(...args) },
  }
}

const NOOP_DISPOSABLE = { dispose: () => {} }

export class FakeTerminal {
  cols = 80; rows = 24
  options: Record<string, unknown>
  get theme() { return this.options['theme'] as import('@xterm/xterm').ITheme }
  textarea: HTMLTextAreaElement | null = null
  mountedInto: HTMLElement | null = null
  written: Array<string | Uint8Array> = []
  resizeCalls: Array<{ cols: number; rows: number }> = []
  resetCount = 0; refreshCount = 0; scrollBottomCount = 0; scrollLinesCalls: number[] = []
  clearAtlasCount = 0; focusCount = 0; blurCount = 0; selectionText = ''; disposed = false
  bufferLines: Array<{ text: string; isWrapped: boolean }> = [
    { text: 'line-1: hello from tmux', isWrapped: false },
    { text: 'line-2: ready for review', isWrapped: false },
  ]
  private dataBus = makeListenerSet<[string]>()
  private bellBus = makeListenerSet<[]>()
  private scrollBus = makeListenerSet<[]>()
  private writeParsedBus = makeListenerSet<[]>()
  linkProviders: Array<{ provideLinks: (lineNumber: number, cb: (links: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> | undefined) => void) => void }> = []
  private oscHandlers = new Map<number, (data: string) => boolean>()
  parser = { registerOscHandler: (id: number, cb: (data: string) => boolean) => { this.oscHandlers.set(id, cb); return { dispose: () => { this.oscHandlers.delete(id) } } } }
  buffer: {
    active: {
      type: 'normal' | 'alternate'; cursorY: number; baseY: number; viewportY: number; readonly length: number
      getLine: (idx: number) => { isWrapped: boolean; translateToString: (trim: boolean) => string } | undefined
    }
  }

  constructor(private readonly tracker: FakeXtermTracker, opts: Record<string, unknown> = {}) {
    this.options = { ...opts }
    const bufferLines = this.bufferLines
    this.buffer = {
      active: {
        type: 'normal', cursorY: 0, baseY: 0, viewportY: 0,
        get length() { return bufferLines.length },
        getLine: (idx) => { const e = bufferLines[idx]; return e ? { isWrapped: e.isWrapped, translateToString: () => e.text } : undefined },
      },
    }
    tracker.terminals.push(this)
  }
  loadAddon(addon: { activate?: (term: FakeTerminal) => void }): void { addon.activate?.(this) }
  open(container: HTMLElement): void {
    this.mountedInto = container
    const viewport = document.createElement('div'); viewport.className = 'xterm-viewport'
    const scrollArea = document.createElement('div'); scrollArea.className = 'xterm-scroll-area'
    viewport.appendChild(scrollArea)
    const screen = document.createElement('div'); screen.className = 'xterm-screen'
    const ta = document.createElement('textarea'); ta.className = 'xterm-helper-textarea'
    container.append(viewport, screen, ta); this.textarea = ta
  }
  write(data: string | Uint8Array): void { this.written.push(data) }
  reset(): void { this.resetCount += 1 }
  resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows; this.resizeCalls.push({ cols, rows }) }
  refresh(): void { this.refreshCount += 1 }
  clearTextureAtlas(): void { this.clearAtlasCount += 1; this.tracker.atlasClears += 1 }
  hasSelection(): boolean { return this.selectionText.length > 0 }
  getSelection(): string { return this.selectionText }
  clearSelection(): void { this.selectionText = '' }
  paste(text: string): void { this.emitUserInput(text) }
  attachCustomKeyEventHandler(): void {}
  registerLinkProvider(provider?: FakeTerminal['linkProviders'][number]): { dispose(): void } {
    if (provider) this.linkProviders.push(provider)
    return { dispose: () => { if (provider) this.linkProviders = this.linkProviders.filter((p) => p !== provider) } }
  }
  focus(): void { this.focusCount += 1 }
  blur(): void { this.blurCount += 1 }
  scrollToBottom(): void { this.scrollBottomCount += 1; this.buffer.active.viewportY = this.buffer.active.baseY }
  scrollToLine(line: number): void {
    const prev = this.buffer.active.viewportY
    const next = Math.max(0, Math.min(this.buffer.active.baseY, line))
    this.buffer.active.viewportY = next
    if (next !== prev) this.emitScroll()
  }
  scrollLines(amount: number): void { this.scrollLinesCalls.push(amount); if (amount !== 0) this.scrollToLine(this.buffer.active.viewportY + amount) }
  onData(cb: (data: string) => void) { return this.dataBus.add(cb) }
  onBell(cb: () => void) { return this.bellBus.add(cb) }
  onTitleChange() { return NOOP_DISPOSABLE }
  onSelectionChange() { return NOOP_DISPOSABLE }
  onScroll(cb: () => void) { return this.scrollBus.add(cb) }
  onWriteParsed(cb: () => void) { return this.writeParsedBus.add(cb) }
  emitUserInput(data: string): void { this.dataBus.emit(data) }
  emitScroll(): void { this.scrollBus.emit() }
  emitWriteParsed(): void { this.writeParsedBus.emit() }
  dispose(): void { this.disposed = true }
}

type FitDimensions = (term: FakeTerminal) => { cols: number; rows: number }

export function createFakeXtermAddonConstructors(options?: { propose?: FitDimensions; fit?: FitDimensions }): { ctors: XtermAddonConstructors; tracker: FakeXtermTracker } {
  const tracker: FakeXtermTracker = {
    terminals: [], fits: 0, webglCreations: 0, webglDisposals: 0,
    webglPreserveDrawingBufferArgs: [], atlasClears: 0, searchCalls: [],
  }
  class TerminalCtor extends FakeTerminal {
    constructor(opts?: Record<string, unknown>) { super(tracker, opts) }
  }
  class FakeFitAddon {
    private term: FakeTerminal | null = null
    activate(term: FakeTerminal) { this.term = term }
    proposeDimensions = options?.propose && (() => this.term && options.propose!(this.term))
    fit() {
      tracker.fits += 1
      if (this.term && !options?.propose) Object.assign(this.term, options?.fit?.(this.term) ?? { cols: 100, rows: 30 })
    }
    dispose() {}
  }
  class FakeSearchAddon {
    private bus = makeListenerSet<[{ resultIndex: number; resultCount: number }]>()
    activate() { tracker.emitSearchResults = (res) => this.bus.emit(res) }
    onDidChangeResults(cb: (res: { resultIndex: number; resultCount: number }) => void) { return this.bus.add(cb) }
    findNext(query: string, opts?: unknown) { tracker.searchCalls.push({ dir: 'next', query, opts }); return true }
    findPrevious(query: string, opts?: unknown) { tracker.searchCalls.push({ dir: 'prev', query, opts }); return true }
    clearDecorations() { tracker.searchCalls.push({ dir: 'clear' }) }
    dispose() {}
  }
  class FakeWebLinksAddon { activate() {} dispose() {} }
  class FakeWebglAddon {
    disposed = false
    constructor(options?: { preserveDrawingBuffer?: boolean; customGlyphs?: boolean }) {
      tracker.webglCreations += 1; tracker.webglPreserveDrawingBufferArgs.push(options?.preserveDrawingBuffer)
    }
    activate() {}
    onContextLoss() { return NOOP_DISPOSABLE }
    dispose() { if (!this.disposed) { this.disposed = true; tracker.webglDisposals += 1 } }
  }
  return {
    tracker,
    ctors: {
      TerminalCtor: TerminalCtor as unknown as XtermAddonConstructors['TerminalCtor'],
      FitAddonCtor: FakeFitAddon as unknown as XtermAddonConstructors['FitAddonCtor'],
      SearchAddonCtor: FakeSearchAddon as unknown as XtermAddonConstructors['SearchAddonCtor'],
      WebLinksAddonCtor: FakeWebLinksAddon as unknown as XtermAddonConstructors['WebLinksAddonCtor'],
      WebglAddonCtor: FakeWebglAddon as unknown as XtermAddonConstructors['WebglAddonCtor'],
    },
  }
}

const readInput = <T>(schema: Schema<T>) => (input: unknown): T => parseOrThrow(schema, input, 'Invalid terminal action input')
const actionInputs = {
  create: readInput(CREATE_INPUT_SCHEMA), duplicate: readInput(DUPLICATE_INPUT_SCHEMA),
  probe_node: readInput(PROBE_NODE_INPUT_SCHEMA), preset_models: readInput(PRESET_MODELS_INPUT_SCHEMA),
  preset_save: readInput(PRESET_SAVE_INPUT_SCHEMA), preferences_save: readInput(PREFERENCES_SAVE_INPUT_SCHEMA),
  list_workspace_files: readInput(LIST_WORKSPACE_FILES_INPUT_SCHEMA),
}
type ActionInputs = { [K in keyof typeof actionInputs]: ReturnType<typeof actionInputs[K]> }

export interface TerminalHostHarness {
  ctx: PluginClientContextType; hostPort: PluginClientHostPort; uiStore: UiStateStore; locale: HelmxLocale
  inputs: <K extends keyof ActionInputs>(actionId: K) => ActionInputs[K][]
  actionCalls: Array<{ actionId: string; input: unknown; pluginId?: string }>
  openScreenCalls: string[]; openSplitCalls: string[]
  standbyCalls: Array<{ profileId: string; options: unknown }>; closeScreenCalls: string[]
  notifications: Array<{ message: string; tone: string }>
  setDoc: (key: string, value: unknown) => void
}

export interface TerminalHostHarnessOptions {
  locale?: HelmxLocale; theme?: 'light' | 'dark'; docs?: Record<string, unknown>
  nodes?: NodeInfo[]; profiles?: Profile[]; plugins?: PluginSummary[]; defaultActionMocks?: boolean
  onProbe?: (input: ActionInputs['probe_node']) => unknown
  onAction?: (actionId: string, input: unknown, pluginId?: string) => unknown | Promise<unknown>
}

const NOOP_UNSUB = () => () => {}
const NOOP = () => undefined
const ASYNC_NOOP = async () => undefined
const TERMINAL_OPTIONAL_HOST_CAPS = new Set([
  'getServerNow', 'getModels', 'subscribeModels', 'refreshModels', 'retryPluginDoc', 'retainSessionDoc',
  'retrySessionDoc', 'requestPluginChannelTicket', 'openWorkspaceFile', 'openWorkbench',
])

export function readyTmuxProbe(nodeId: string, ids: Array<'shell' | 'agy' | 'claude' | 'codex'> = ['shell'], codexAvailable = false) {
  const names = { shell: 'Shell', agy: 'Agy', claude: 'Claude Code', codex: 'Codex' }
  return {
    nodeId, online: true,
    capabilities: { platform: 'linux', supported: true, backend: 'tmux', status: 'ready', available: true, version: 'tmux 3.5a' },
    presets: ids.map((id) => ({
      id, name: names[id], builtin: true, ...(id === 'shell' ? {} : { probeBinary: id }),
      available: id === 'codex' ? codexAvailable : id !== 'claude',
    })),
  }
}

export function createTerminalHostPort(options?: TerminalHostHarnessOptions): TerminalHostHarness {
  const locale = options?.locale ?? 'zh-CN'
  const theme = options?.theme ?? 'dark'
  const docs = createReactivePort(new Map<string, unknown>(Object.entries(options?.docs ?? {})))
  const setDoc = (key: string, value: unknown): void => { docs.set((current) => new Map(current).set(key, value)) }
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
  const readers: { [K in keyof ActionInputs]: (value: unknown) => ActionInputs[K] } = actionInputs
  const inputs = <K extends keyof ActionInputs>(id: K) => actionCalls
    .filter((call) => call.actionId === id && call.pluginId === undefined)
    .map(({ input }) => readers[id](input))
  const openScreenCalls: string[] = []; const openSplitCalls: string[] = []
  const standbyCalls: TerminalHostHarness['standbyCalls'] = []
  const closeScreenCalls: string[] = []; const notifications: TerminalHostHarness['notifications'] = []

  const invokeAction = async (actionId: string, input: unknown, pluginId?: string): Promise<unknown> => {
    actionCalls.push({ actionId, input, ...(pluginId ? { pluginId } : {}) })
    if (actionId === 'probe_node' && options?.onProbe) {
      return options.onProbe(readers.probe_node(input))
    }
    if (options?.onAction) return await options.onAction(actionId, input, pluginId)
    if (options?.defaultActionMocks === false) return { ok: true }
    if (actionId === 'probe_node') {
      return readyTmuxProbe((input as { nodeId?: string })?.nodeId ?? 'local', ['shell', 'agy', 'claude', 'codex'])
    }
    if (actionId === 'preset_models') {
      const pid = (input as { presetId?: string })?.presetId ?? 'agy'
      return {
        presetId: pid, supported: pid !== 'shell', modelFlag: '--model', defaultModel: 'gemini-3-pro', probed: true,
        items: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro (Live)', source: 'cli' }, { id: 'claude-opus-4-6', label: 'Claude Opus 4.6 (Live)', source: 'cli' }],
      }
    }
    if (actionId === 'create') return { item: { id: 'term-new-1' }, deduplicated: false }
    if (actionId === 'list') return { items: [] }
    return { ok: true }
  }

  const translate = (text: Parameters<typeof resolveLocalizedText>[0]) => resolveLocalizedText(text, locale)
  const hostPort = createProxyMock({
    getAuthenticated: () => true, getTheme: () => theme, getLocale: () => locale, getTranslate: () => translate,
    getConversations: () => [], getConversationPendingAsks: () => [], getPluginsSnapshot: () => pluginsSnapshot,
    getNodes: () => nodes, listNodeDirs: async () => ({ path: '/workspace', entries: [] }), getProfiles: () => profiles,
    getPluginDocValue: (k: string) => docs.get().get(k), hasPluginDoc: (k: string) => docs.get().has(k),
    subscribePluginDoc: (_key: string, listener: () => void) => docs.subscribe(listener),
    ensurePluginDoc: async (pid: string, name: string) => docs.get().get(`${pid}/${name}`),
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: true }),
    invokePluginAction: (pid: string, actionId: string, input: unknown) => invokeAction(actionId, input, pid === TERMINAL_PLUGIN_ID ? undefined : pid),
    fetchPluginRoute: async () => new Response('{}', { status: 200 }),
    openTarget: (t: string, opts?: { split?: boolean }) => { (opts?.split ? openSplitCalls : openScreenCalls).push(t) },
    closeTarget: (t: string) => closeScreenCalls.push(t),
    openAgentStandby: (profileId: string, o?: unknown) => standbyCalls.push({ profileId, options: o }),
    notify: (message: string, tone: 'info' | 'warning' | 'error') => notifications.push({ message, tone }),
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { view: () => null, codeBlock: () => null, render: () => null },
    artifacts: { getUrl: () => '' },
  }, (prop) => {
    if (TERMINAL_OPTIONAL_HOST_CAPS.has(prop)) return undefined
    if (prop.startsWith('subscribe')) return NOOP_UNSUB
    if (prop === 'getPluginSessionDoc' || prop === 'submitConversationInput') return ASYNC_NOOP
    return NOOP
  }) as unknown as PluginClientHostPort

  const ctx = createPluginClientContext(hostPort, TERMINAL_PLUGIN_ID, undefined)
  const uiStore = new UiStateStore({ localStorage: null, sessionStorage: null })
  return { ctx, hostPort, uiStore, locale, actionCalls, inputs, openScreenCalls, openSplitCalls, standbyCalls, closeScreenCalls, notifications, setDoc }
}

export async function mountTerminalTestUi(
  element: React.ReactElement, harness: TerminalHostHarness, screenHost?: Partial<ScreenHostState>,
): Promise<{ container: HTMLDivElement; rerender: (nextElement: React.ReactElement, nextHarness?: TerminalHostHarness) => Promise<void>; unmount: () => Promise<void> }> {
  ensureHappyDom({ react: React })
  const hostValue: ScreenHostState | null = screenHost ? { hosted: false, multiDocHosted: screenHost.multiDocHosted ?? false, active: screenHost.active ?? true, ...screenHost } : null
  const wrap = (el: React.ReactElement, h: TerminalHostHarness): React.ReactElement => {
    const body = hostValue ? React.createElement(ScreenHostContext.Provider, { value: hostValue }, el) : el
    return React.createElement(
      UiLocaleProvider, { locale: h.ctx.locale },
      React.createElement(UiStateProvider, { store: h.uiStore },
        React.createElement(UiStateScope, { owner: `plugin:${TERMINAL_PLUGIN_ID}`, lockOwner: true },
          React.createElement(UiScope, { scopeId: TERMINAL_PLUGIN_ID },
            React.createElement(PluginClientHostContext.Provider, { value: h.hostPort },
              React.createElement(PluginClientContext.Provider, { value: h.ctx }, body))))),
    )
  }
  let cur = harness
  const mounted = await domHarness.mountDomRoot(wrap(element, cur))
  await domHarness.flushAct(1)
  return {
    container: mounted.container,
    rerender: async (nextEl, nextH) => { if (nextH) cur = nextH; await mounted.rerender(wrap(nextEl, cur)); await domHarness.flushAct(1) },
    unmount: mounted.unmount,
  }
}

export function setNativeControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  sharedSetNativeControlValue(el, value, { setSelectionRange: true })
}

export function makeTerminalViewItem(overrides: Partial<TerminalListItem> = {}): TerminalListItem {
  return {
    ...makeTerminalSession({ id: overrides.id ?? 'term-1', cwd: '/workspace/app', title: 'shell @ app' }),
    processState: 'running',
    agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: 0 },
    unreadAttention: false, attachedClients: 1, nodeOnline: true, ...overrides,
  }
}

export function makeKeybindingItem(overrides: Partial<TerminalKeybinding> = {}): TerminalKeybinding {
  return { id: 'kb-custom-1', label: 'Custom', icon: 'terminal', steps: [{ kind: 'text', value: 'echo hi' }], showInDesktop: true, ...overrides }
}

export const offlineWs = {
  // A ticket conflict stops retries while the UI exercises offline state.
  requestTicket: async () => { throw Object.assign(new Error('offline-test'), { status: 409 }) },
} satisfies Partial<TerminalWsClientOptions>

export function socketFactory(sockets: FakeTerminalWs[]) {
  return (url: string) => {
    const ws = new FakeTerminalWs(url)
    sockets.push(ws)
    return ws
  }
}

export function makeWsOptions(opts?: { ticket?: string; sockets?: FakeTerminalWs[] } & Partial<TerminalWsClientOptions>): { sockets: FakeTerminalWs[]; wsOptionsOverride: Partial<TerminalWsClientOptions> } {
  const { ticket = 'tkt-test', sockets = [], ...extra } = opts ?? {}
  return {
    sockets,
    wsOptionsOverride: { requestTicket: async () => ticket, webSocketFactory: socketFactory(sockets), ...extra },
  }
}

export function makeViewportFixture(options?: Parameters<typeof makeWsOptions>[0]) {
  return { ...createFakeXtermAddonConstructors(), ...makeWsOptions(options) }
}

export function dispatchTouch(target: EventTarget, type: 'touchstart' | 'touchmove' | 'touchend', clientX: number, clientY: number) {
  const points = [{ clientX, clientY, screenX: clientX, screenY: clientY }]
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : points })
  Object.defineProperty(event, 'changedTouches', { value: points.map((point) => ({ ...point })) })
  target.dispatchEvent(event)
  return event
}

export async function actFlush(ms = 0): Promise<void> { if (ms > 0) await domHarness.flushMacrotask(ms); else await domHarness.flushAct(1) }
export async function actClick(el: HTMLElement, flushMs = 0): Promise<void> { await domHarness.actClick(el); if (flushMs > 0) await domHarness.flushMacrotask(flushMs) }
export async function actType(el: HTMLInputElement | HTMLTextAreaElement, value: string, flushMs = 0): Promise<void> { await domHarness.actType(el, value, { setSelectionRange: true }); if (flushMs > 0) await domHarness.flushMacrotask(flushMs) }
export function actKey(target: EventTarget, key: string, init: KeyboardEventInit = {}, type: 'keydown' | 'keyup' = 'keydown'): Promise<KeyboardEvent> { return domHarness.actKey(target, key, init, type) }

export async function withMountedTerminal<T>(
  element: React.ReactElement, harness: TerminalHostHarness,
  fn: (mounted: Awaited<ReturnType<typeof mountTerminalTestUi>>) => Promise<T> | T,
  screenHost?: Partial<ScreenHostState>,
): Promise<T> {
  const mounted = await mountTerminalTestUi(element, harness, screenHost)
  try { return await fn(mounted) } finally { await mounted.unmount() }
}
