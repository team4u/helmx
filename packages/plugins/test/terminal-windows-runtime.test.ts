/**
 * Wave 2B Windows `psmux` runtime & dual-backend routing tests:
 * probe cache/invalidation, create/stamping/rollback/startup-log redaction, `createHostTerminalPipeProvider`
 * + `ScopedNodeFs.readTextTail`, CLI `clear-history`, control timeout circuit breaker, `list-sessions`
 * classification, Windows restart/reconcile/probeEpoch guards, and psmux named-key settle.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { PassThrough } from 'node:stream'
import { describe, it } from 'vitest'
import { createEnvFabric } from '@helmx/envfabric'
import { HelmxError } from '@helmx/protocol'
import { createHostTerminalPipeProvider } from '../src/terminal.js'
import { TerminalActor, type TerminalPipeOpenInput } from '../src/terminal/actor.js'
import type { TerminalSessionsDoc } from '../src/terminal/contracts.js'
import { PSMUX_DEFAULT_UNSET_ENV, PsmuxAdapter, type NodeTerminalRuntimeContext } from '../src/terminal/multiplexer-adapter.js'
import { BUILTIN_TERMINAL_PRESETS } from '../src/terminal/presets.js'
import { cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'
import {
  FakeChannelClient,
  FakePipeHandle,
  createMemoryDoc,
  createTestTerminalManager,
  makeFakeTmuxProvider,
  makeNodeTmuxCapabilities,
  makeTerminalSession,
  tmuxCmdReply,
  tmuxPaneMetaLine,
  waitForCondition,
  type CreateTestTerminalManagerOptions,
  type FakeTmuxProviderOptions,
} from './helpers/terminal-test-harness.js'

const isHelmxErr = (code: string, status: number) => (err: unknown) => err instanceof HelmxError && err.code === code && err.status === status

const WIN_BIN_DIR = 'C:\\Users\\dev\\.helmx\\terminal\\bin'
const WIN_DATA_DIR = 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data'
const WIN_CONFIG_PATH = 'C:\\Users\\dev\\.helmx\\terminal\\psmux.conf'
const WIN_PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const WIN_PSMUX_EXE = `${WIN_BIN_DIR}\\psmux-bfa1503-x64\\psmux.exe`
const WIN_CLAUDE_CMD = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd'
const WIN_AGY_PS1 = 'C:\\Users\\dev\\tools\\agy.ps1'

const makeWinProbeJson = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  arch: 'x64', osBuild: 26_300,
  binDir: WIN_BIN_DIR, dataDir: WIN_DATA_DIR, configPath: WIN_CONFIG_PATH, defaultShell: WIN_PWSH,
  envOverridePath: null, overrideRejected: false, overrideRejectedPath: null,
  candidates: [{ path: WIN_PSMUX_EXE, source: 'managed', exists: true, versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (bfa1503 2026-12-14)', exitCode: 0, error: null }],
  installedBinaries: { claude: true, codex: false, agy: true },
  resolvedBinaries: { claude: WIN_CLAUDE_CMD, agy: WIN_AGY_PS1 },
  configError: null,
  ...overrides,
})

const INCOMPATIBLE_PROBE = makeWinProbeJson({
  candidates: [{ path: 'C:\\Program Files\\psmux\\psmux.exe', source: 'path', exists: true, versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-01)', exitCode: 0, error: null }],
})

const makeUpgradedProbe = (exePath: string, ver = '3.4.1', commit = 'abc1234', date = '2026-12-20') => makeWinProbeJson({
  candidates: [{ path: exePath, source: 'managed', exists: true, versionOutput: `tmux ${ver}\npsmux ${ver} (${commit} ${date})`, exitCode: 0, error: null }],
})

const makeWinRuntimeCtx = (overrides: Partial<NodeTerminalRuntimeContext> = {}): NodeTerminalRuntimeContext => ({
  platform: 'win32', arch: 'x64', backend: 'psmux',
  binaryPath: WIN_PSMUX_EXE, binDir: WIN_BIN_DIR, configPath: WIN_CONFIG_PATH,
  dataDir: WIN_DATA_DIR, defaultShell: WIN_PWSH, osBuild: 26_300,
  resolvedBinaries: { claude: WIN_CLAUDE_CMD, agy: WIN_AGY_PS1 },
  ...overrides,
})

const makeReplyPipe = (opts?: { paneMeta?: string; captureBody?: string; onCmd?: (cmd: string, p: FakePipeHandle, seq: number) => boolean | void }) => {
  let seq = 1
  return new FakePipeHandle((cmdLine, p) => {
    const s = seq++
    if (opts?.onCmd?.(cmdLine, p, s) === true) return
    if (cmdLine.startsWith('display-message')) p.pushStdout(tmuxCmdReply(s, opts?.paneMeta ?? tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
    else if (cmdLine.startsWith('capture-pane')) p.pushStdout(tmuxCmdReply(s, opts?.captureBody ?? ''))
    else p.pushStdout(tmuxCmdReply(s, ''))
  })
}

function makeWinProvider(opts: FakeTmuxProviderOptions & { nodeId?: string; getProbe?: () => string; psmuxBins?: string[] } = {}) {
  const nodeId = opts.nodeId ?? 'win-1'
  const bins = new Set([WIN_PSMUX_EXE, ...(opts.psmuxBins ?? [])])
  const { nodeId: _n, getProbe, psmuxBins: _b, onExec: userExec, ...rest } = opts
  return makeFakeTmuxProvider({
    nodes: { [nodeId]: { id: nodeId, online: true, platform: 'win32' } },
    paneMeta: tmuxPaneMetaLine({ paneId: '%1', width: 120, height: 32, fgCmd: 'pwsh.exe', title: 'pwsh' }),
    ...rest,
    onExec: async (nid, command, args, execOpts) => {
      if (userExec) {
        const custom = await userExec(nid, command, args, execOpts)
        if (custom !== undefined) return custom
      }
      if (command === 'powershell.exe') return { stdout: getProbe ? getProbe() : makeWinProbeJson(), stderr: '', exitCode: 0 }
      if (bins.has(command) && args.includes('new-session')) return { stdout: '%1\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  })
}

async function withWinManager<T>(
  provider: ReturnType<typeof makeWinProvider>['provider'],
  opts: CreateTestTerminalManagerOptions,
  fn: (ctx: ReturnType<typeof createTestTerminalManager>) => Promise<T>,
): Promise<T> {
  const ctx = createTestTerminalManager(provider, opts)
  await ctx.manager.start()
  try {
    return await fn(ctx)
  } finally {
    await ctx.manager.stop()
  }
}

function makeWinActor(
  provider: ReturnType<typeof makeWinProvider>['provider'],
  overrides: {
    id?: string
    nodeId?: string
    ownerId?: string
    kind?: 'psmux' | 'tmux'
    controlCommandTimeoutMs?: number
    reconnectBackoffMs?: number[]
    psmuxNamedKeySettleMs?: number
  } = {},
) {
  const kind = overrides.kind ?? 'psmux'
  const id = overrides.id ?? 'term-win-1'
  const nodeId = overrides.nodeId ?? 'win-1'
  return new TerminalActor({
    session: makeTerminalSession({
      id, nodeId, cwd: kind === 'psmux' ? 'C:\\work' : '/work', title: id,
      tmuxSessionName: id.replace(/-/g, '_'), ownerId: overrides.ownerId ?? 'winactor01',
    }),
    preset: BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'shell'),
    capabilities: makeNodeTmuxCapabilities(
      kind === 'psmux'
        ? { platform: 'win32', backend: 'psmux', supportsExtendedKeys: false, supportsAllowPassthrough: false, supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: true }
        : { platform: 'linux', backend: 'tmux', supportsSubscription: true },
    ),
    ...(kind === 'psmux'
      ? { adapter: PsmuxAdapter, runtimeContext: makeWinRuntimeCtx() }
      : { runtimeContext: { platform: 'linux', backend: 'tmux', binaryPath: 'tmux' } }),
    ...(overrides.controlCommandTimeoutMs !== undefined ? { controlCommandTimeoutMs: overrides.controlCommandTimeoutMs } : {}),
    ...(overrides.reconnectBackoffMs !== undefined ? { reconnectBackoffMs: overrides.reconnectBackoffMs } : {}),
    ...(overrides.psmuxNamedKeySettleMs !== undefined ? { psmuxNamedKeySettleMs: overrides.psmuxNamedKeySettleMs } : {}),
    provider,
    onStateChange: () => undefined,
    onClientCountChange: () => undefined,
  })
}

describe('builtin:terminal Windows psmux runtime & dual-backend routing', () => {
  it('probes Windows nodes across missing, incompatible, HELMX_PSMUX_PATH fail-closed, ready cache, and reconnect invalidation', async () => {
    let probePayload = makeWinProbeJson({ candidates: [] })
    let probeCalls = 0
    const { provider, execCalls } = makeWinProvider({
      onOpenPipe: () => { throw new Error('probe must not open a control pipe') },
      onExec: (nid, cmd, args) => {
        if (nid === 'win-1' && cmd === 'powershell.exe') {
          probeCalls += 1
          assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand'])
          return { stdout: probePayload, stderr: '', exitCode: 0 }
        }
        return undefined
      },
    })

    await withWinManager(provider, { ownerId: 'winprobe01' }, async ({ manager }) => {
      // 1. Missing psmux -> not cached
      const missing = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(missing.capabilities.platform, 'win32')
      assert.equal(missing.capabilities.backend, 'psmux')
      assert.equal(missing.capabilities.supported, true)
      assert.equal(missing.capabilities.status, 'missing')
      assert.equal(missing.capabilities.available, false)
      assert.equal(missing.capabilities.errorCode, 'terminal_psmux_unavailable')
      assert.ok(missing.capabilities.installHint?.includes('psmux.exe'))
      assert.deepEqual(execCalls[0]?.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'C:\\work' }), isHelmxErr('terminal_psmux_unavailable', 409))
      assert.equal(probeCalls, 2)

      // 2. Incompatible build -> not cached
      probePayload = INCOMPATIBLE_PROBE
      const incomp = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(incomp.capabilities.status, 'incompatible')
      assert.equal(incomp.capabilities.buildCommit, '20aa1d7')
      assert.equal(incomp.capabilities.errorCode, 'terminal_psmux_incompatible')
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'C:\\work' }), isHelmxErr('terminal_psmux_incompatible', 409))

      // 3. HELMX_PSMUX_PATH fail-closed
      probePayload = makeWinProbeJson({ overrideRejected: true, overrideRejectedPath: 'C:\\tools\\psmux-renamed.exe' })
      const rejOv = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(rejOv.capabilities.status, 'incompatible')
      assert.equal(rejOv.capabilities.errorCode, 'terminal_psmux_incompatible')
      assert.ok(rejOv.capabilities.errorMessage?.includes('psmux.exe'))

      // 4. Ready -> cached, no runtimeContext leak
      probePayload = makeWinProbeJson()
      const ready = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(ready.capabilities.status, 'ready')
      assert.equal(ready.capabilities.available, true)
      assert.equal(ready.capabilities.version, 'psmux 3.4.0 (bfa1503 2026-12-14)')
      assert.equal(ready.capabilities.arch, 'x64')
      assert.equal(ready.capabilities.buildCommit, 'bfa1503')
      assert.equal(ready.capabilities.buildDate, '2026-12-14')
      assert.equal(ready.capabilities.defaultShell, WIN_PWSH)
      assert.equal(ready.capabilities.managedBinDir, WIN_BIN_DIR)
      assert.equal(ready.capabilities.supportsControlMode, true)
      assert.equal(ready.capabilities.supportsExtendedKeys, false)
      assert.equal(ready.capabilities.supportsAllowPassthrough, false)
      assert.equal(ready.capabilities.supportsSubscription, false)
      assert.equal(ready.capabilities.supportsPauseAfter, false)
      assert.equal(ready.capabilities.supportsSendKeysHexUtf8, true)
      assert.equal('runtimeContext' in ready || 'runtimeContext' in ready.capabilities, false)
      assert.equal(ready.presets.find((p) => p.id === 'claude')?.available, true)
      assert.equal(ready.presets.find((p) => p.id === 'codex')?.available, false)

      const countAfterReady = probeCalls
      assert.equal((await manager.probeNode({ nodeId: 'win-1' })).capabilities.available, true)
      assert.equal(probeCalls, countAfterReady)

      // 5. Reconnect clears cache
      await manager.onNodeChanged('win-1', false)
      probePayload = makeUpgradedProbe('C:\\Program Files\\psmux\\psmux.exe')
      const reprobed = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(probeCalls, countAfterReady + 1)
      assert.equal(reprobed.capabilities.version, 'psmux 3.4.1 (abc1234 2026-12-20)')
    })
  })

  it('creates Windows psmux sessions with detached+unsetEnv+sequential stamping, Ctrl+C routing, rollback & redacted startup-log diagnostics', async () => {
    let failMode: 'none' | 'stamp' | 'spawn' = 'none'
    const { provider, execCalls, openCalls, lastPipe } = makeWinProvider({
      readTextFileTail: async (nid, dir, file) => {
        assert.deepEqual([nid, dir, file], ['win-1', WIN_DATA_DIR, 'server-startup.log'])
        return 'ERROR ConPTY spawn failed with token=SUPER_SECRET_WIN_TOKEN'
      },
      redactText: (t) => t.replaceAll('SUPER_SECRET_WIN_TOKEN', '[REDACTED]'),
      onExec: (_nid, cmd, args) => {
        if (cmd === WIN_PSMUX_EXE && args.includes('new-session') && failMode === 'spawn') return { stdout: '', stderr: 'conpty init failed', exitCode: 1 }
        if (cmd === WIN_PSMUX_EXE && args.includes('set-option') && failMode === 'stamp' && args.includes('@helmx_term_id')) return { stdout: '', stderr: 'option rejected', exitCode: 1 }
        return undefined
      },
    })

    await withWinManager(provider, { ownerId: 'wincreate01' }, async ({ manager, sessionsDoc }) => {
      for (const badReq of [
        { nodeId: 'win-1', cwd: 'C:\\work\\app', env: { PSMUX_DATA_DIR: 'C:\\evil' } as Record<string, string> },
        { nodeId: 'win-1', cwd: 'C:\\work\\app', env: { psmux_no_warm: '0' } as Record<string, string> },
        { nodeId: 'win-1', cwd: 'C:relative\\path' },
        { nodeId: 'win-1', cwd: 'C:\\work\\NUL.txt' },
      ]) await assert.rejects(manager.create(badReq), isHelmxErr('validation_error', 400))

      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\app', presetId: 'shell', env: { FOO: 'bar' } })
      assert.equal(created.deduplicated, false)
      assert.equal(created.item.title, 'Shell (app)')

      const ns = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'))!
      assert.equal(ns.options?.detached, true)
      assert.equal(ns.options?.cwd, 'C:\\work\\app')
      assert.deepEqual(ns.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      assert.equal(ns.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.equal(ns.options?.env?.['PSMUX_NO_WARM'], '1')
      assert.equal(ns.options?.env?.['FOO'], 'bar')
      assert.equal(ns.args[ns.args.indexOf('-f') + 1], WIN_CONFIG_PATH)
      assert.equal(ns.args.includes(';'), false)

      const stamps = execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('set-option'))
      assert.equal(stamps.length, 3)
      for (const s of stamps) {
        assert.equal(s.args.includes(';'), false)
        assert.equal(s.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
        assert.equal(s.options?.env?.['PSMUX_NO_WARM'], '1')
        assert.deepEqual(s.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      }
      assert.ok(stamps[0]!.args.includes('@helmx_owner') && stamps[1]!.args.includes('@helmx_term_id') && stamps[2]!.args.includes('remain-on-exit'))

      assert.equal(openCalls.length, 1)
      assert.equal(openCalls[0]!.input.command, WIN_PSMUX_EXE)
      assert.equal(openCalls[0]!.input.cwd, WIN_DATA_DIR)
      assert.equal(openCalls[0]!.input.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.equal(openCalls[0]!.input.env?.['PSMUX_NO_WARM'], '1')
      assert.deepEqual(openCalls[0]!.input.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      assert.deepEqual(openCalls[0]!.input.args?.slice(0, 6), ['-L', 'helmx-wincreate01', '-f', 'NUL', '-C', 'attach-session'])

      const pipe = lastPipe()!
      pipe.writtenCommands.length = 0
      await manager.send({ id: created.item.id, text: '\x03' })
      await manager.send({ id: created.item.id, keys: ['C-c'] })
      assert.deepEqual(pipe.writtenCommands, ['send-keys -t %1 C-c', 'send-keys -t %1 C-c'])

      // Stamp failure -> rollback kill-session
      failMode = 'stamp'
      const countBefore = sessionsDoc.get().items.length
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\app' }), isHelmxErr('terminal_create_failed', 500))
      assert.equal(sessionsDoc.get().items.length, countBefore)
      const kill = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('kill-session'))!
      assert.equal(kill.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.deepEqual(kill.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)

      // Spawn failure -> redacted server-startup.log tail
      failMode = 'spawn'
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\app' }), (err: unknown) => {
        assert.ok(err instanceof HelmxError && err.code === 'terminal_create_failed')
        assert.ok(err.message.includes('server-startup.log:') && err.message.includes('[REDACTED]') && !err.message.includes('SUPER_SECRET_WIN_TOKEN'))
        return true
      })
    })
  })

  it('handles initial Windows attach failure diagnostics, binary 0x03 interrupt, transient retry vs permanent stop', async () => {
    let failAttach = true
    const { provider, lastPipe } = makeWinProvider({
      readTextFileTail: async () => 'FATAL pipe attach failed token=ATTACH_SECRET_123',
      redactText: (t) => t.replaceAll('ATTACH_SECRET_123', '[REDACTED]'),
      onOpenPipe: () => {
        if (failAttach) throw new HelmxError('node_pipe_open_failed', 'psmux control attach refused', 502)
        return makeReplyPipe()
      },
    })

    await withWinManager(provider, { ownerId: 'winatt01' }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(created.item.processState, 'error')
      assert.ok(created.item.errorMessage?.includes('server-startup.log:') && created.item.errorMessage?.includes('[REDACTED]') && !created.item.errorMessage?.includes('ATTACH_SECRET_123'))

      failAttach = false
      const second = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(second.item.processState, 'running')
      const prevPipe = lastPipe()!
      prevPipe.writtenCommands.length = 0
      const actor = makeWinActor(provider, { id: second.item.id })
      try {
        await actor.attach()
        const actorPipe = lastPipe()!
        actorPipe.writtenCommands.length = 0
        await actor.sendInput({ text: new Uint8Array([0x03]), humanInteraction: true })
        assert.deepEqual(actorPipe.writtenCommands, ['send-keys -t %1 C-c'])
      } finally {
        actor.dispose()
      }
      assert.equal(prevPipe.writtenCommands.length, 0)
    })

    // Transient initial attach failure auto-retries and hydrates WS client
    let openAttempts = 0
    const { provider: retryProv } = makeWinProvider({
      readTextFileTail: async () => 'transient startup race',
      onOpenPipe: () => {
        openAttempts += 1
        if (openAttempts === 1) throw new HelmxError('node_pipe_open_failed', 'psmux server still warming up', 502)
        return makeReplyPipe({ captureBody: 'PS C:\\work> ' })
      },
    })
    await withWinManager(retryProv, { ownerId: 'winretry01', reconnectBackoffMs: [20, 40] }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(openAttempts, 1)
      assert.equal(created.item.processState, 'error')
      await waitForCondition(() => {
        const item = manager.list({ nodeId: 'win-1' }).items.find((x) => x.id === created.item.id)
        return openAttempts >= 2 && item?.processState === 'running' && item.errorMessage === undefined
      }, 2_000)
      const client = new FakeChannelClient()
      manager.attachClient(created.item.id, client)
      await waitForCondition(() => client.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'), 2_000)
    })

    // Permanent version/capability error does NOT retry
    let permAttempts = 0
    const { provider: permProv } = makeWinProvider({
      nodeId: 'win-perm',
      onOpenPipe: () => { permAttempts += 1; throw new HelmxError('terminal_psmux_incompatible', 'rejected', 409) },
    })
    const permActor = makeWinActor(permProv, { id: 'term-perm-1', nodeId: 'win-perm', reconnectBackoffMs: [15, 15] })
    try {
      await assert.rejects(permActor.attach(), isHelmxErr('terminal_psmux_incompatible', 409))
      await new Promise<void>((r) => setTimeout(r, 80))
      assert.equal(permAttempts, 1)
    } finally {
      permActor.dispose()
    }
  })

  it('createHostTerminalPipeProvider enforces scopedFs.canonicalRoot, platform default cwd, explicit detached/unsetEnv, and bounded UTF-8 readTextTail', async () => {
    const openedInputs: Array<{ nodeId: string; input: TerminalPipeOpenInput }> = []
    const canonicalCalls: Array<{ nodeId: string; rootPath: string }> = []
    const readTailCalls: Array<{ nodeId: string; rootPath: string; relPath: string; maxBytes?: number }> = []

    const provider = createHostTerminalPipeProvider({
      host: {
        nodeIpc: {
          listNodes: () => [{ id: 'win-remote', online: true, platform: 'win32' }, { id: 'linux-remote', online: true, platform: 'linux' }],
          isOnline: () => true,
        },
        redact: (text: string) => text.replaceAll('TOP_SECRET', '[MASKED]'),
        scopedFs: (target: { nodeId: string; rootPath: string }) => ({
          async canonicalRoot() {
            canonicalCalls.push(target)
            return target.rootPath.toLowerCase().includes('escape-junction') ? '\\\\?\\D:\\secrets\\outside' : `\\\\?\\${target.rootPath}`
          },
          async readTextTail(relPath: string, opts?: { maxBytes?: number }) {
            readTailCalls.push({ ...target, relPath, ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}) })
            return { content: 'line1\nTOP_SECRET tail', size: 21, mtimeMs: 1, truncated: false }
          },
        }),
        async openPipeProcess(nodeId: string, input: TerminalPipeOpenInput) {
          openedInputs.push({ nodeId, input })
          const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()]
          stdout.end(Buffer.from('ok\n'))
          stderr.end()
          return { pipeId: 'pipe-1', stdin, stdout, stderr, exited: Promise.resolve({ exitCode: 0, signal: null }), kill: () => undefined, close: () => undefined }
        },
        execEnv: async () => ({ ok: true, exitCode: 0, output: '', timedOut: false }),
      },
    } as never)

    await provider.exec('win-remote', 'powershell.exe', ['-NoProfile'], { unsetEnv: PSMUX_DEFAULT_UNSET_ENV })
    assert.deepEqual([openedInputs[0]?.input.cwd, openedInputs[0]?.input.detached, openedInputs[0]?.input.unsetEnv], ['C:\\Windows', false, PSMUX_DEFAULT_UNSET_ENV])
    await provider.exec('linux-remote', 'tmux', ['new-session', '-d'])
    assert.deepEqual([openedInputs[1]?.input.cwd, openedInputs[1]?.input.detached], ['/', false])
    await provider.exec('linux-remote', 'tmux', ['new-session', '-d'], { detached: true })
    assert.equal(openedInputs[2]?.input.detached, true)

    const beforeCanon = openedInputs.length
    assert.equal(await provider.canonicalizePath!('win-remote', 'C:\\workspace\\sub'), '\\\\?\\C:\\workspace\\sub')
    assert.equal(openedInputs.length, beforeCanon)
    assert.equal(canonicalCalls.length, 1)

    await withWinManager(provider, { ownerId: 'winjunc01' }, async ({ manager }) => {
      await assert.rejects(
        manager.create({ nodeId: 'win-remote', cwd: 'C:\\workspace\\escape-junction' }, { restricted: true, conversationNodeId: 'win-remote', conversationCwd: 'C:\\workspace', platform: 'win32' }),
        isHelmxErr('path_outside_workspace', 403),
      )
      assert.equal(openedInputs.length, beforeCanon)
    })

    const tail = await provider.readTextFileTail!('win-remote', WIN_DATA_DIR, 'server-startup.log', 1024)
    assert.equal(tail, 'line1\nTOP_SECRET tail')
    assert.deepEqual([readTailCalls[0]?.relPath, readTailCalls[0]?.maxBytes], ['server-startup.log', 1024])
    assert.equal(provider.redactText!(tail!), 'line1\n[MASKED] tail')

    // Real ScopedNodeFs.readTextTail on >300KiB UTF-8 log + security escapes + create failure redaction
    const dir = await makeTempDir('helmx-term-oversized-log-')
    const outsideDir = await makeTempDir('helmx-term-oversized-outside-')
    const fabric = createEnvFabric({})
    try {
      const headPrefix = 'EARLY_NOISE_LINE_SHOULD_BE_SKIPPED\n'
      const tailMarker = 'FINAL_CONPTY_ERR token=OVERSIZED_LOG_SECRET_999 诊断尾部\n'
      const fullContent = `${headPrefix}${'日志填充行中文字符0123456789\n'.repeat(12_000)}${tailMarker}`
      const fullByteLen = Buffer.byteLength(fullContent, 'utf8')
      assert.ok(fullByteLen > 300 * 1024)
      const logPath = path.join(dir, 'server-startup.log')
      await writeFile(logPath, fullContent, 'utf8')
      await mkdir(path.join(dir, 'subdir'))
      await writeFile(path.join(outsideDir, 'server-startup.log'), 'OUTSIDE_MUST_NOT_LEAK\n', 'utf8')
      let fileSymlinkCreated = true
      try { await symlink(logPath, path.join(dir, 'link-log.txt')) } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw err
        fileSymlinkCreated = false
      }
      await symlink(outsideDir, path.join(dir, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')

      const realFs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })
      await assert.rejects(realFs.readText('server-startup.log', { maxBytes: 256 * 1024 }), isHelmxErr('payload_too_large', 413))
      const directTail = await realFs.readTextTail('server-startup.log', { maxBytes: 4096 })
      assert.equal(directTail.truncated, true)
      assert.equal(directTail.size, fullByteLen)
      assert.ok(Buffer.byteLength(directTail.content, 'utf8') <= 4096 && !directTail.content.includes('\ufffd') && !directTail.content.includes(headPrefix) && directTail.content.endsWith(tailMarker))

      await assert.rejects(realFs.readTextTail('../server-startup.log', { maxBytes: 4096 }), isHelmxErr('validation_error', 400))
      await assert.rejects(realFs.readTextTail('escape-dir/server-startup.log', { maxBytes: 4096 }), isHelmxErr('path_escape', 403))
      if (fileSymlinkCreated) await assert.rejects(realFs.readTextTail('link-log.txt', { maxBytes: 4096 }), isHelmxErr('path_escape', 403))
      await assert.rejects(realFs.readTextTail('subdir', { maxBytes: 4096 }), isHelmxErr('is_directory', 400))

      const hostProv = createHostTerminalPipeProvider({
        host: {
          nodeIpc: { listNodes: () => [{ id: 'win-biglog', online: true, platform: 'win32' }], isOnline: () => true },
          redact: (t: string) => t.replaceAll('OVERSIZED_LOG_SECRET_999', '[REDACTED]'),
          scopedFs: (target: { nodeId: string; rootPath: string }) => fabric.execution.scopedFs({ nodeId: 'local', rootPath: target.rootPath }),
          openPipeProcess: () => { throw new Error('not called') },
          execEnv: async () => ({ ok: true, exitCode: 0, output: '', timedOut: false }),
        },
      } as never)
      const tailViaProv = await hostProv.readTextFileTail!('win-biglog', dir, 'server-startup.log', 4096)
      assert.ok(tailViaProv?.includes('FINAL_CONPTY_ERR') && !tailViaProv.includes(headPrefix))

      const { provider: failProv } = makeWinProvider({
        nodeId: 'win-biglog',
        readTextFileTail: hostProv.readTextFileTail,
        redactText: hostProv.redactText,
        getProbe: () => makeWinProbeJson({ dataDir: dir }),
        onExec: (_nid, cmd, args) => (cmd === WIN_PSMUX_EXE && args.includes('new-session') ? { stdout: '', stderr: 'conpty startup failed', exitCode: 1 } : undefined),
      })
      await withWinManager(failProv, { ownerId: 'winbiglog01' }, async ({ manager }) => {
        await assert.rejects(manager.create({ nodeId: 'win-biglog', cwd: 'C:\\work' }), (err: unknown) => {
          assert.ok(err instanceof HelmxError && err.code === 'terminal_create_failed')
          assert.ok(err.message.includes('server-startup.log:') && err.message.includes('FINAL_CONPTY_ERR token=[REDACTED] 诊断尾部'))
          assert.ok(!err.message.includes('OVERSIZED_LOG_SECRET_999') && !err.message.includes(headPrefix))
          return true
        })
      })
    } finally {
      await fabric.dispose()
      await cleanupDir(dir)
      await cleanupDir(outsideDir)
    }
  })

  it('routes psmux clear() via CLI exec, enforces control timeout circuit breaker, and classifies list-sessions empty vs error', async () => {
    // 1. CLI clear-history
    const { provider: clearProv, execCalls: clearExecs, lastPipe } = makeWinProvider()
    await withWinManager(clearProv, { ownerId: 'winclear01' }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      const pipe = lastPipe()!
      pipe.writtenCommands.length = 0
      const res = await manager.clear({ id: created.item.id })
      assert.deepEqual([res.clearedHistory, res.alternateScreen], [true, false])
      assert.equal(pipe.writtenCommands.some((l) => l.includes('clear-history')), false)
      assert.equal(pipe.writtenCommands.includes('send-keys -t %1 C-l'), true)
      const ce = clearExecs.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('clear-history'))!
      assert.deepEqual(ce.args, ['-L', 'helmx-winclear01', '-f', 'NUL', 'clear-history', '-t', created.item.tmuxSessionName])
      assert.deepEqual([ce.options?.cwd, ce.options?.env?.['PSMUX_DATA_DIR'], ce.options?.env?.['PSMUX_NO_WARM'], ce.options?.unsetEnv], [WIN_DATA_DIR, WIN_DATA_DIR, '1', PSMUX_DEFAULT_UNSET_ENV])
    })

    // 2. Control command timeout circuit breaker
    let pipeAttempt = 0
    let hangSend = true
    const pipes: FakePipeHandle[] = []
    const { provider: toProv } = makeWinProvider({
      onOpenPipe: () => {
        const attempt = ++pipeAttempt
        const pipe = makeReplyPipe({ onCmd: (cmd) => attempt === 1 && hangSend && cmd.startsWith('send-keys') })
        pipes.push(pipe)
        return pipe
      },
    })
    const actor = makeWinActor(toProv, { id: 'term-timeout-1', controlCommandTimeoutMs: 40, reconnectBackoffMs: [20] })
    try {
      await actor.attach()
      assert.equal(pipes.length, 1)
      await assert.rejects(actor.sendInput({ text: 'hang-me' }), isHelmxErr('terminal_control_timeout', 504))
      assert.equal(pipes[0]!.closed, true)
      hangSend = false
      await waitForCondition(() => pipes.length >= 2 && actor.isPipeAttached, 2_000)
      await actor.sendInput({ text: 'recovered' })
      assert.ok(pipes[1]!.writtenCommands.some((l) => l.startsWith('send-keys -t %1 -H ')))
    } finally {
      actor.dispose()
    }

    // 3. list-sessions empty vs real error tombstone lifecycle
    let listMode: 'empty' | 'error' = 'empty'
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const { provider: listProv } = makeWinProvider({
      onExec: (_nid, cmd, args) => {
        if (cmd === WIN_PSMUX_EXE && args.includes('list-sessions')) {
          return listMode === 'empty'
            ? { stdout: '', stderr: `no server running on ${WIN_DATA_DIR} (-L helmx-winlist01)`, exitCode: 1 }
            : { stdout: '', stderr: 'access denied', exitCode: 1 }
        }
        return undefined
      },
    })
    await withWinManager(listProv, { ownerId: 'winlist01', sessionsDoc }, async ({ manager }) => {
      const first = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      listMode = 'empty'
      const closedEmpty = await manager.close({ id: first.item.id })
      assert.deepEqual([closedEmpty.closed, closedEmpty.tombstoned, sessionsDoc.get().items.length], [true, false, 0])

      const second = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      listMode = 'error'
      const closedErr = await manager.close({ id: second.item.id })
      assert.deepEqual([closedErr.tombstoned, sessionsDoc.get().items.length, sessionsDoc.get().items[0]!.desiredState], [true, 1, 'closing'])
      await manager.reconcile('win-1')
      assert.equal(sessionsDoc.get().items.length, 1)
      listMode = 'empty'
      await manager.reconcile('win-1')
      assert.equal(sessionsDoc.get().items.length, 0)
    })
  })

  it('restarts Windows .cmd/.ps1 presets via respawn-pane -k and reconciles live sessions after Hub restart', async () => {
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const remoteAlive = new Map<string, { sessionName: string; ownerId: string; terminalId: string }>()
    const { provider, execCalls, openCalls } = makeWinProvider({
      onExec: (_nid, cmd, args) => {
        if (cmd === WIN_PSMUX_EXE && args.includes('list-sessions')) {
          if (remoteAlive.size === 0) return { stdout: '', stderr: `no server running on ${WIN_DATA_DIR} (-L helmx-winrec01)`, exitCode: 1 }
          return { stdout: [...remoteAlive.values()].map((s) => `${s.sessionName}\t%1\t${s.ownerId}\t${s.terminalId}\t0\t\tclaude.exe\tclaude`).join('\n') + '\n', stderr: '', exitCode: 0 }
        }
        return undefined
      },
    })

    await withWinManager(provider, { ownerId: 'winrec01', sessionsDoc }, async ({ manager, identityDoc, presetsDoc, launchDoc, summaryDoc }) => {
      const claude = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work', presetId: 'claude' })
      const agy = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work', presetId: 'agy' })
      remoteAlive.set(claude.item.id, { sessionName: claude.item.tmuxSessionName, ownerId: claude.item.ownerId, terminalId: claude.item.id })

      assert.equal((await manager.restart({ id: claude.item.id })).item.generation, 2)
      assert.equal((await manager.restart({ id: agy.item.id })).item.generation, 2)
      const respawns = execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane'))
      assert.equal(respawns.length, 2)
      assert.deepEqual([respawns[0]!.options?.detached, respawns[0]!.options?.env?.['PSMUX_DATA_DIR'], respawns[0]!.options?.unsetEnv], [true, WIN_DATA_DIR, PSMUX_DEFAULT_UNSET_ENV])
      assert.deepEqual(respawns[0]!.args.slice(respawns[0]!.args.indexOf('--')), ['--', WIN_CLAUDE_CMD])
      assert.deepEqual(respawns[1]!.args.slice(respawns[1]!.args.indexOf('--')), ['--', WIN_PWSH, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WIN_AGY_PS1])
      await manager.stop()

      const openBefore = openCalls.length
      await withWinManager(provider, { identityDoc, sessionsDoc, presetsDoc, launchDoc, summaryDoc }, async ({ manager: m2 }) => {
        await m2.reconcile('win-1')
        const listed = m2.list({ nodeId: 'win-1' }).items
        assert.equal(listed.find((x) => x.id === claude.item.id)?.processState, 'running')
        assert.equal(listed.find((x) => x.id === agy.item.id)?.processState, 'exited')
        const added = openCalls.slice(openBefore)
        assert.equal(added.length, 1)
        assert.deepEqual([added[0]!.input.command, added[0]!.input.cwd], [WIN_PSMUX_EXE, WIN_DATA_DIR])
      })
    })
  })

  it('enforces Windows cwd canonicalization, junction-root consistency, and missing-canonicalizePath fail-closed (501)', async () => {
    // 1. Unrestricted invalid / missing / junction resolution
    const canonCalls: string[] = []
    const { provider, execCalls } = makeWinProvider({
      canonicalizePath: async (nid, p) => {
        canonCalls.push(p)
        if (p.toLowerCase().includes('missing-dir')) throw new HelmxError('not_found', `not found on ${nid}`, 404)
        if (p.toLowerCase().includes('junction-app')) return '\\\\?\\D:\\RealProjects\\AppTarget'
        return `\\\\?\\${p.replace(/\//g, '\\')}`
      },
    })
    await withWinManager(provider, { ownerId: 'wincwd01' }, async ({ manager, sessionsDoc }) => {
      for (const bad of ['work\\app', '\\rooted-without-drive', '/posix/only', 'C:drive-rel', '\\\\?\\C:\\work']) {
        await assert.rejects(manager.create({ nodeId: 'win-1', cwd: bad }), isHelmxErr('validation_error', 400))
      }
      assert.equal(canonCalls.length, 0)
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\missing-dir' }), isHelmxErr('not_found', 404))
      assert.equal(execCalls.some((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')), false)

      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\junction-app' })
      assert.deepEqual([created.item.cwd, created.item.title, sessionsDoc.get().items[0]?.cwd], ['D:\\RealProjects\\AppTarget', 'Shell (AppTarget)', 'D:\\RealProjects\\AppTarget'])
      const spawn = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'))!
      assert.deepEqual([spawn.options?.cwd, spawn.args[spawn.args.indexOf('-c') + 1]], ['D:\\RealProjects\\AppTarget', 'D:\\RealProjects\\AppTarget'])
    })

    // 2. Restricted cross-drive junction root: single canonicalization, lexical list/send/restart, escape blocked
    const jCalls: string[] = []
    const { provider: jProv, execCalls: jExecs } = makeWinProvider({
      canonicalizePath: async (_nid, p) => {
        jCalls.push(p)
        const low = p.toLowerCase()
        if (low === 'c:\\links\\proj') return '\\\\?\\D:\\Actual\\Proj'
        if (low === 'c:\\links\\proj\\sub') return '\\\\?\\D:\\Actual\\Proj\\sub'
        if (low === 'c:\\links\\proj\\escape') return '\\\\?\\D:\\Secrets'
        throw new HelmxError('not_found', p, 404)
      },
    })
    const rScope = { restricted: true, conversationNodeId: 'win-1', conversationCwd: 'C:\\links\\proj', platform: 'win32' as const }
    await withWinManager(jProv, { ownerId: 'winjunc02' }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'c:/links/proj//sub/' }, rScope)
      assert.deepEqual(jCalls, ['C:\\links\\proj', 'C:\\links\\proj\\sub'])
      const sp = jExecs.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'))!
      assert.deepEqual([sp.options?.cwd, sp.args[sp.args.indexOf('-c') + 1], created.item.cwd], ['D:\\Actual\\Proj\\sub', 'D:\\Actual\\Proj\\sub', 'C:\\links\\proj\\sub'])
      assert.equal(manager.list(undefined, rScope).items[0]!.id, created.item.id)
      assert.equal((await manager.send({ id: created.item.id, text: 'echo ok' }, rScope)).id, created.item.id)
      assert.equal((await manager.restart({ id: created.item.id }, rScope)).item.generation, 2)
      const rp = jExecs.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane'))!
      assert.deepEqual([rp.options?.cwd, rp.args[rp.args.indexOf('-c') + 1]], ['D:\\Actual\\Proj\\sub', 'D:\\Actual\\Proj\\sub'])

      const beforeEsc = jExecs.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'c:/links/proj//escape/' }, rScope), isHelmxErr('path_outside_workspace', 403))
      assert.equal(jExecs.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length, beforeEsc)

      // Trailing raw control chars fail closed before canonicalizePath
      const beforeCtrl = jCalls.length
      for (const bad of ['C:\\links\\proj\\sub\t', 'C:\\links\\proj\\sub\n', 'C:\\links\\proj\\sub\r']) {
        await assert.rejects(manager.create({ nodeId: 'win-1', cwd: bad }, rScope), isHelmxErr('path_outside_workspace', 403))
      }
      assert.equal(jCalls.length, beforeCtrl)
    })

    // 3. Missing canonicalizePath -> 501 not_supported
    const { provider: noCanonProv, execCalls: noCanonExecs } = makeWinProvider({ canonicalizePath: null })
    await withWinManager(noCanonProv, { ownerId: 'winnocanon' }, async ({ manager }) => {
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'C:\\work' }), isHelmxErr('not_supported', 501))
      await assert.rejects(manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\sub' }, { restricted: true, conversationNodeId: 'win-1', conversationCwd: 'C:\\work', platform: 'win32' }), isHelmxErr('not_supported', 501))
      assert.equal(noCanonExecs.some((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')), false)
    })
  })

  it('guards stale runtimeContext & probeEpoch across reconnect, concurrent probe/stop, mid-create stamp, mid-reconcile, and mid-restart', async () => {
    // 1. Offline/online incompatible refusal & binary upgrade switch
    const UPGRADED = `${WIN_BIN_DIR}\\psmux-3.4.1-x64\\psmux.exe`
    let nodeOnline = true
    let probePayload = makeWinProbeJson()
    let probeCalls = 0
    const { provider: staleProv, openCalls: staleOpens } = makeWinProvider({
      psmuxBins: [UPGRADED],
      getNodeInfo: (id) => (id === 'win-1' ? { id: 'win-1', online: nodeOnline, platform: 'win32' } : undefined),
      onExec: (_nid, cmd, args) => {
        if (cmd === 'powershell.exe') { probeCalls += 1; return { stdout: probePayload, stderr: '', exitCode: 0 } }
        if ((cmd === WIN_PSMUX_EXE || cmd === UPGRADED) && args.includes('list-sessions')) return { stdout: '', stderr: `no server running on ${WIN_DATA_DIR}`, exitCode: 1 }
        return undefined
      },
    })
    await withWinManager(staleProv, { ownerId: 'winstale01', reconnectBackoffMs: [15, 15] }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(staleOpens[0]!.input.command, WIN_PSMUX_EXE)
      nodeOnline = false
      await manager.onNodeChanged('win-1', false)
      probePayload = INCOMPATIBLE_PROBE
      nodeOnline = true
      await manager.onNodeChanged('win-1', true)
      assert.equal(staleOpens.length, 1)

      const beforeAttach = probeCalls
      manager.attachClient(created.item.id, new FakeChannelClient())
      await waitForCondition(() => probeCalls > beforeAttach, 1_000)
      await new Promise<void>((r) => setTimeout(r, 60))
      assert.equal(staleOpens.length, 1)
      await assert.rejects(manager.send({ id: created.item.id, text: 'hello' }), isHelmxErr('terminal_psmux_incompatible', 409))

      probePayload = makeUpgradedProbe(UPGRADED)
      await manager.send({ id: created.item.id, text: 'after-upgrade' })
      assert.equal(staleOpens.length, 2)
      assert.equal(staleOpens[1]!.input.command, UPGRADED)
    })

    // 2. Concurrent probe epoch guard & stop() abort
    let probeMode: 'ready' | 'defer-old' | 'incomp' | 'defer-stop' = 'ready'
    let resolveOld: ((v: { stdout: string; stderr: string; exitCode: number }) => void) | undefined
    let resolveStop: ((v: { stdout: string; stderr: string; exitCode: number }) => void) | undefined
    const { provider: epochProv, openCalls: epochOpens } = makeWinProvider({
      onExec: (_nid, cmd) => {
        if (cmd !== 'powershell.exe') return undefined
        if (probeMode === 'ready') return { stdout: makeWinProbeJson(), stderr: '', exitCode: 0 }
        if (probeMode === 'incomp') return { stdout: INCOMPATIBLE_PROBE, stderr: '', exitCode: 0 }
        return new Promise((r) => { if (probeMode === 'defer-old') resolveOld = r; else resolveStop = r })
      },
    })
    await withWinManager(epochProv, { ownerId: 'winepoch01' }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      await manager.onNodeChanged('win-1', false)
      probeMode = 'defer-old'
      const lateOld = manager.probeNode({ nodeId: 'win-1', refresh: true })
      await waitForCondition(() => resolveOld !== undefined, 1_000)
      probeMode = 'incomp'
      assert.equal((await manager.probeNode({ nodeId: 'win-1', refresh: true })).capabilities.status, 'incompatible')
      resolveOld!({ stdout: makeWinProbeJson(), stderr: '', exitCode: 0 })
      assert.equal((await lateOld).capabilities.status, 'incompatible')
      await assert.rejects(manager.send({ id: created.item.id, text: 'blocked' }), isHelmxErr('terminal_psmux_incompatible', 409))
      assert.equal(epochOpens.length, 1)

      probeMode = 'defer-stop'
      const atStop = manager.probeNode({ nodeId: 'win-1', refresh: true })
      await waitForCondition(() => resolveStop !== undefined, 1_000)
      await manager.stop()
      resolveStop!({ stdout: makeWinProbeJson(), stderr: '', exitCode: 0 })
      await assert.rejects(atStop, isHelmxErr('aborted', 499))
    })

    // 3. Mid-create stamp invalidation & mid-reconcile invalidation
    const UPGRADED2 = `${WIN_BIN_DIR}\\psmux-3.4.2-x64\\psmux.exe`
    let p3 = makeWinProbeJson()
    let holdStamp = true
    let resolveStamp: (() => void) | undefined
    let holdRecOpen = false
    let resolveRecOpen: (() => void) | undefined
    const sDoc3 = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const { provider: prov3, openCalls: opens3 } = makeWinProvider({
      psmuxBins: [UPGRADED2],
      getProbe: () => p3,
      onOpenPipe: async () => {
        if (holdRecOpen) { holdRecOpen = false; await new Promise<void>((r) => { resolveRecOpen = r }) }
        return makeReplyPipe()
      },
      onExec: async (_nid, cmd, args) => {
        if (cmd === WIN_PSMUX_EXE && args.includes('set-option') && holdStamp) {
          holdStamp = false
          await new Promise<void>((r) => { resolveStamp = r })
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        if ((cmd === WIN_PSMUX_EXE || cmd === UPGRADED2) && args.includes('list-sessions')) {
          return { stdout: sDoc3.get().items.map((s) => `${s.tmuxSessionName}\t%1\t${s.ownerId}\t${s.id}\t0\t\tpwsh.exe\tpwsh`).join('\n') + '\n', stderr: '', exitCode: 0 }
        }
        return undefined
      },
    })
    await withWinManager(prov3, { ownerId: 'winstamp01', sessionsDoc: sDoc3 }, async ({ manager, identityDoc, presetsDoc, launchDoc, summaryDoc }) => {
      const cp = manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      await waitForCondition(() => resolveStamp !== undefined, 1_000)
      p3 = INCOMPATIBLE_PROBE
      assert.equal((await manager.probeNode({ nodeId: 'win-1', refresh: true })).capabilities.status, 'incompatible')
      resolveStamp!()
      const created = await cp
      assert.equal(opens3.length, 0)
      await assert.rejects(manager.send({ id: created.item.id, text: 'blocked' }), isHelmxErr('terminal_psmux_incompatible', 409))

      p3 = makeUpgradedProbe(UPGRADED2, '3.4.2', 'def5678', '2026-12-22')
      await manager.send({ id: created.item.id, text: 'go' })
      assert.equal(opens3[0]!.input.command, UPGRADED2)
      await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      await manager.stop()

      await withWinManager(prov3, { identityDoc, sessionsDoc: sDoc3, presetsDoc, launchDoc, summaryDoc }, async ({ manager: mRec }) => {
        const before = opens3.length
        holdRecOpen = true
        const recP = mRec.reconcile('win-1')
        await waitForCondition(() => resolveRecOpen !== undefined, 1_000)
        p3 = INCOMPATIBLE_PROBE
        assert.equal((await mRec.probeNode({ nodeId: 'win-1', refresh: true })).capabilities.status, 'incompatible')
        resolveRecOpen!()
        await recP
        assert.equal(opens3.length - before, 1)
      })
    })

    // 4. Mid-restart canonicalize & respawn invalidation
    let p4 = makeWinProbeJson()
    let deferCanon = false
    let resolveCanon: ((v: string) => void) | undefined
    let deferRespawn = false
    let resolveRespawn: ((v: { stdout: string; stderr: string; exitCode: number }) => void) | undefined
    const { provider: prov4, execCalls: execs4 } = makeWinProvider({
      getProbe: () => p4,
      canonicalizePath: async (_nid, target) => {
        if (deferCanon) { deferCanon = false; return new Promise((r) => { resolveCanon = r }) }
        return `\\\\?\\${target}`
      },
      onExec: async (_nid, cmd, args) => {
        if (cmd === WIN_PSMUX_EXE && args.includes('respawn-pane') && deferRespawn) {
          deferRespawn = false
          return new Promise((r) => { resolveRespawn = r })
        }
        return undefined
      },
    })
    await withWinManager(prov4, { ownerId: 'winrst01' }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      deferCanon = true
      const rp1 = manager.restart({ id: created.item.id })
      await waitForCondition(() => resolveCanon !== undefined, 1_000)
      p4 = INCOMPATIBLE_PROBE
      await manager.probeNode({ nodeId: 'win-1', refresh: true })
      const respBefore = execs4.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane')).length
      resolveCanon!('\\\\?\\C:\\work')
      await assert.rejects(rp1, isHelmxErr('terminal_psmux_incompatible', 409))
      assert.equal(execs4.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane')).length, respBefore)

      p4 = makeWinProbeJson()
      await manager.probeNode({ nodeId: 'win-1', refresh: true })
      deferRespawn = true
      const rp2 = manager.restart({ id: created.item.id })
      await waitForCondition(() => resolveRespawn !== undefined, 1_000)
      p4 = INCOMPATIBLE_PROBE
      await manager.probeNode({ nodeId: 'win-1', refresh: true })
      const nsBefore = execs4.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length
      resolveRespawn!({ stdout: '', stderr: "can't find session", exitCode: 1 })
      await assert.rejects(rp2, isHelmxErr('terminal_psmux_incompatible', 409))
      assert.equal(execs4.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length, nsBefore)
    })
  })

  it('advances/resets backoff on pre-reply pipe exits, marks error without startup log, and protects recovery from slow tail reads', async () => {
    // 1. Pre-reply exit backoff progression & reset after healthy reply
    const ts: number[] = []
    let attempts = 0
    const pipes: FakePipeHandle[] = []
    const { provider: bootProv } = makeWinProvider({
      readTextFileTail: async () => 'fatal: psmux control client exited token=ghp_earlyexit123456',
      redactText: (t) => t.replace(/ghp_[a-zA-Z0-9]+/g, '[REDACTED]'),
      onOpenPipe: () => {
        const a = ++attempts
        ts.push(Date.now())
        const pipe = makeReplyPipe({ onCmd: (_cmd, p) => { if (a <= 2) { p.emitExited(1); return true } return false } })
        pipes.push(pipe)
        return pipe
      },
    })
    await withWinManager(bootProv, { ownerId: 'winboot01', reconnectBackoffMs: [40, 160, 320] }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(created.item.processState, 'error')
      assert.ok(created.item.errorMessage?.includes('server-startup.log:') && created.item.errorMessage?.includes('[REDACTED]') && !created.item.errorMessage?.includes('ghp_earlyexit123456'))
      await waitForCondition(() => manager.list({ nodeId: 'win-1' }).items[0]?.processState === 'running', 2_500)
      assert.equal(attempts, 3)
      const [g1, g2] = [ts[1]! - ts[0]!, ts[2]! - ts[1]!]
      assert.ok(g2 >= 120 && g2 > g1, `gap1=${g1} gap2=${g2}`)
      const dropAt = Date.now()
      pipes[2]!.emitExited(0)
      await waitForCondition(() => attempts >= 4, 1_500)
      assert.ok(ts[3]! - dropAt < 130, `gap3=${ts[3]! - dropAt}`)
    })

    // 2. Permanent attach error without startup log marks redacted error & does not retry
    let permCalls = 0
    const { provider: noLogProv } = makeWinProvider({
      readTextFileTail: async () => undefined,
      redactText: (t) => t.replace(/ghp_[a-zA-Z0-9]+/g, '[REDACTED]'),
      onOpenPipe: () => { permCalls += 1; throw new HelmxError('terminal_psmux_incompatible', 'psmux rejected token=ghp_nolog999', 409) },
    })
    await withWinManager(noLogProv, { ownerId: 'winnolog01', reconnectBackoffMs: [15, 30] }, async ({ manager }) => {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(created.item.processState, 'error')
      assert.ok(created.item.errorMessage?.includes('Failed to attach psmux control pipe:') && created.item.errorMessage?.includes('[REDACTED]') && !created.item.errorMessage?.includes('ghp_nolog999') && !created.item.errorMessage?.includes('server-startup.log:'))
      await new Promise<void>((r) => setTimeout(r, 60))
      assert.equal(permCalls, 1)
    })

    // 3. Slow tail read resolving after recovery never clobbers running back to error
    let slowAttempts = 0
    let resolveSlow: ((v: string | undefined) => void) | undefined
    const { provider: slowProv } = makeWinProvider({
      readTextFileTail: () => new Promise((r) => { resolveSlow = r }),
      onOpenPipe: () => (++slowAttempts === 1 ? new FakePipeHandle((_c, p) => p.emitExited(1)) : makeReplyPipe()),
    })
    await withWinManager(slowProv, { ownerId: 'winslowtail', reconnectBackoffMs: [20, 40] }, async ({ manager }) => {
      const cp = manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      await waitForCondition(() => resolveSlow !== undefined, 1_000)
      await waitForCondition(() => slowAttempts >= 2 && manager.list({ nodeId: 'win-1' }).items[0]?.processState === 'running', 1_500)
      resolveSlow!('stale startup crash line')
      const created = await cp
      assert.deepEqual([created.item.processState, created.item.errorMessage], ['running', undefined])
      const cur = manager.list({ nodeId: 'win-1' }).items[0]
      assert.deepEqual([cur?.processState, cur?.errorMessage], ['running', undefined])
    })
  })

  it('gaps psmux input queued behind a named-key / interrupt by psmuxNamedKeySettleMs and releases settle on detach/dispose/abort', async () => {
    const SETTLE_MS = 40
    const GRACE = 1
    type Stamped = { cmd: string; at: number }
    const sendKeys = (s: Stamped[]) => s.filter((x) => x.cmd.startsWith('send-keys'))
    const drainQueue = () => new Promise<void>((r) => setImmediate(r))
    const withActor = async (kind: 'psmux' | 'tmux', settleMs: number, fn: (actor: TerminalActor, stamped: Stamped[]) => Promise<void>) => {
      const stamped: Stamped[] = []
      const nodeId = kind === 'psmux' ? 'win-settle' : 'linux-settle'
      const { provider } = makeFakeTmuxProvider({
        nodes: { [nodeId]: { id: nodeId, online: true, platform: kind === 'psmux' ? 'win32' : 'linux' } },
        onOpenPipe: () => makeReplyPipe({ onCmd: (cmd) => { stamped.push({ cmd, at: performance.now() }); return false } }),
      })
      const actor = makeWinActor(provider, { id: `term_${kind}_settle`, nodeId, ownerId: `owner-${kind}-settle`, kind, psmuxNamedKeySettleMs: settleMs })
      try {
        await actor.attach()
        await fn(actor, stamped)
      } finally {
        actor.dispose()
      }
    }

    // 1. psmux C-c -> text waited; text + enter did not wait
    await withActor('psmux', SETTLE_MS, async (actor, stamped) => {
      const t0 = performance.now()
      await actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      await actor.sendInput({ text: 'Write-Output "AFTER_CTRLC_OK"\r', humanInteraction: true })
      const sends = sendKeys(stamped)
      assert.deepEqual(sends.map((s) => s.cmd), ['send-keys -t %1 C-c', 'send-keys -t %1 -H 57 72 69 74 65 2d 4f 75 74 70 75 74 20 22 41 46 54 45 52 5f 43 54 52 4c 43 5f 4f 4b 22 0d'])
      const gap = sends[1]!.at - sends[0]!.at
      assert.ok(gap >= SETTLE_MS - GRACE && gap < 2_000 && performance.now() - t0 < 2_000)

      stamped.length = 0
      await actor.sendInput({ text: 'echo A', enter: true, humanInteraction: true })
      const pair = sendKeys(stamped)
      assert.deepEqual(pair.map((s) => s.cmd), ['send-keys -t %1 -H 65 63 68 6f 20 41', 'send-keys -t %1 Enter'])
      assert.ok(pair[1]!.at - pair[0]!.at < SETTLE_MS * 10)
    })

    // 2. raw \x03 and mixed steps arm settle
    await withActor('psmux', SETTLE_MS, async (actor, stamped) => {
      await actor.sendInput({ text: new Uint8Array([0x03]), humanInteraction: true })
      await actor.sendInput({ text: 'echo B\r', humanInteraction: true })
      const sends = sendKeys(stamped)
      assert.deepEqual(sends.map((s) => s.cmd), ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 42 0d'])
      assert.ok(sends[1]!.at - sends[0]!.at >= SETTLE_MS - GRACE)
    })
    await withActor('psmux', SETTLE_MS, async (actor, stamped) => {
      await actor.sendInput({ steps: [{ key: 'Enter' }, { text: 'echo C\r' }], humanInteraction: true })
      const sends = sendKeys(stamped)
      assert.equal(sends[0]!.cmd, 'send-keys -t %1 Enter')
      assert.ok(sends[1]!.at - sends[0]!.at >= SETTLE_MS - GRACE)
    })

    // 3. tmux ignores settle; settleMs: 0 disables it
    await withActor('tmux', 10_000, async (actor, stamped) => {
      const t0 = performance.now()
      await actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      await actor.sendInput({ text: 'echo D\r', humanInteraction: true })
      const sends = sendKeys(stamped)
      assert.deepEqual(sends.map((s) => s.cmd), ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 44 0d'])
      assert.ok(performance.now() - t0 < 5_000 && sends[1]!.at - sends[0]!.at < 10_000)
    })
    await withActor('psmux', 0, async (actor, stamped) => {
      await actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      await actor.sendInput({ text: 'echo E\r', humanInteraction: true })
      const sends = sendKeys(stamped)
      assert.ok(sends[1]!.at - sends[0]!.at < SETTLE_MS * 10)
    })

    // 4. detach / dispose / AbortSignal release active settle, while aborted waiter preserves latch for next waiter
    await withActor('psmux', 5_000, async (actor, stamped) => {
      await actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const t0 = performance.now()
      actor.detach()
      await actor.sendInput({ text: 'echo F\r', humanInteraction: true })
      assert.ok(performance.now() - t0 < 2_000)
      assert.deepEqual(sendKeys(stamped).map((s) => s.cmd), ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 46 0d'])
    })
    await withActor('psmux', 5_000, async (actor) => {
      await actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const pending = actor.sendInput({ text: 'echo G\r', humanInteraction: true })
      await drainQueue()
      actor.dispose()
      const t0 = performance.now()
      await assert.rejects(pending, isHelmxErr('aborted', 499))
      assert.ok(performance.now() - t0 < 2_000)
    })
    await withActor('psmux', 5_000, async (actor, stamped) => {
      await actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const ac = new AbortController()
      const pending = actor.sendInput({ text: 'echo H\r', signal: ac.signal })
      await drainQueue()
      ac.abort()
      const t0 = performance.now()
      await assert.rejects(pending, isHelmxErr('aborted', 499))
      assert.ok(performance.now() - t0 < 2_000 && sendKeys(stamped).length === 1)
    })
    await withActor('psmux', 300, async (actor, stamped) => {
      await actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const ctrlAt = sendKeys(stamped)[0]!.at
      const ac = new AbortController()
      const first = actor.sendInput({ text: 'echo I\r', signal: ac.signal })
      const second = actor.sendInput({ text: 'echo J\r' })
      await drainQueue()
      ac.abort()
      await assert.rejects(first, isHelmxErr('aborted', 499))
      await second
      const sends = sendKeys(stamped)
      assert.deepEqual(sends.map((s) => s.cmd), ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 4a 0d'])
      const gap = sends[1]!.at - ctrlAt
      assert.ok(gap >= 300 - GRACE && gap < 2_000)
    })
  })
})
