/**
 * Wave 2B Windows `psmux` runtime & dual-backend routing tests:
 * 1. Windows `probeNode` (`ready` / `missing` / `incompatible` / `HELMX_PSMUX_PATH` fail-closed / reconnect cache invalidation);
 * 2. Windows `create` (`psmux.exe`, `detached: true`, `unsetEnv`, `PSMUX_DATA_DIR`, `PSMUX_NO_WARM=1`, sequential stamping without `;`,
 *    rollback `kill-session` on stamp failure, `server-startup.log` tail redacted diagnostics, Ctrl+C `\x03`/`C-c` routing);
 * 3. `createHostTerminalPipeProvider` (`scopedFs.canonicalRoot()` replacing `sh -c`, Windows Junction escape -> `403 path_outside_workspace`,
 *    platform default `cwd`, explicit `detached`/`unsetEnv`, `readTextFileTail`);
 * 4. `psmux` `clear()` executing CLI `clear-history -t <session>` via `provider.exec` instead of control channel;
 * 5. `TerminalActor.#sendControlCommand` timeout circuit breaker (reject + `detach()` + reconnect + unblocked queue);
 * 6. `list-sessions` empty vs error classification on `close` and `reconcile` (no permanent `closing` tombstone on last session);
 * 7. Windows `restart` (`respawn-pane -k` with `.cmd`/`.ps1` preset resolution) and `reconcile` recovery of live Windows sessions;
 * 8. psmux named-key settle (#90 B1): input queued right behind a named-key / interrupt waits `psmuxNamedKeySettleMs`
 *    before touching stdin (`tmux` never waits, `0` disables), and `detach()` / `dispose()` / caller abort release a pending settle.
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
import {
  PSMUX_DEFAULT_UNSET_ENV,
  PsmuxAdapter,
  type NodeTerminalRuntimeContext,
} from '../src/terminal/multiplexer-adapter.js'
import { BUILTIN_TERMINAL_PRESETS } from '../src/terminal/presets.js'
import { cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'
import {
  FakeChannelClient,
  FakePipeHandle,
  createMemoryDoc,
  createTestTerminalManager,
  makeFakeTmuxProvider,
  makeNodeTmuxCapabilities,
  tmuxCmdReply,
  tmuxPaneMetaLine,
  waitForCondition,
} from './helpers/terminal-test-harness.js'

function isHelmxError(code: string, status: number): (err: unknown) => boolean {
  return (err: unknown) => err instanceof HelmxError && err.code === code && err.status === status
}

const WIN_BIN_DIR = 'C:\\Users\\dev\\.helmx\\terminal\\bin'
const WIN_DATA_DIR = 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data'
const WIN_CONFIG_PATH = 'C:\\Users\\dev\\.helmx\\terminal\\psmux.conf'
const WIN_PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const WIN_PSMUX_EXE = `${WIN_BIN_DIR}\\psmux-bfa1503-x64\\psmux.exe`
const WIN_CLAUDE_CMD = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd'
const WIN_AGY_PS1 = 'C:\\Users\\dev\\tools\\agy.ps1'

function makeWindowsProbeJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    arch: 'x64',
    osBuild: 26_300,
    binDir: WIN_BIN_DIR,
    dataDir: WIN_DATA_DIR,
    configPath: WIN_CONFIG_PATH,
    defaultShell: WIN_PWSH,
    envOverridePath: null,
    overrideRejected: false,
    overrideRejectedPath: null,
    candidates: [
      {
        path: WIN_PSMUX_EXE,
        source: 'managed',
        exists: true,
        versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (bfa1503 2026-12-14)',
        exitCode: 0,
        error: null,
      },
    ],
    installedBinaries: { claude: true, codex: false, agy: true },
    resolvedBinaries: {
      claude: WIN_CLAUDE_CMD,
      agy: WIN_AGY_PS1,
    },
    configError: null,
    ...overrides,
  })
}

function makeWindowsRuntimeContext(
  overrides: Partial<NodeTerminalRuntimeContext> = {},
): NodeTerminalRuntimeContext {
  return {
    platform: 'win32',
    arch: 'x64',
    backend: 'psmux',
    binaryPath: WIN_PSMUX_EXE,
    binDir: WIN_BIN_DIR,
    configPath: WIN_CONFIG_PATH,
    dataDir: WIN_DATA_DIR,
    defaultShell: WIN_PWSH,
    osBuild: 26_300,
    resolvedBinaries: {
      claude: WIN_CLAUDE_CMD,
      agy: WIN_AGY_PS1,
    },
    ...overrides,
  }
}

describe('builtin:terminal Windows psmux runtime & dual-backend routing', () => {
  it('probes Windows nodes across ready, missing, incompatible, HELMX_PSMUX_PATH fail-closed, and reconnect cache invalidation', async () => {
    let probePayload = makeWindowsProbeJson({ candidates: [] })
    let probeCalls = 0
    const { provider, execCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      onOpenPipe: () => {
        throw new Error('probe must not open a control pipe')
      },
      onExec: (nodeId, command, args) => {
        if (nodeId === 'win-1' && command === 'powershell.exe') {
          probeCalls += 1
          assert.equal(args[0], '-NoProfile')
          assert.equal(args[1], '-NonInteractive')
          assert.equal(args[2], '-EncodedCommand')
          return { stdout: probePayload, stderr: '', exitCode: 0 }
        }
        return undefined
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winprobe01' })
    await manager.start()

    try {
      // 1. Missing psmux -> not cached, create fails with 409 terminal_psmux_unavailable
      const missing = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(missing.capabilities.platform, 'win32')
      assert.equal(missing.capabilities.backend, 'psmux')
      assert.equal(missing.capabilities.supported, true)
      assert.equal(missing.capabilities.status, 'missing')
      assert.equal(missing.capabilities.available, false)
      assert.equal(missing.capabilities.errorCode, 'terminal_psmux_unavailable')
      assert.ok(missing.capabilities.installHint?.includes('psmux.exe'))
      assert.deepEqual(execCalls[0]?.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)

      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work' }),
        isHelmxError('terminal_psmux_unavailable', 409),
      )
      assert.equal(probeCalls, 2) // missing is never pinned in cache

      // 2. Incompatible official v3.4.0 (20aa1d7) -> not cached, create fails with 409 terminal_psmux_incompatible
      probePayload = makeWindowsProbeJson({
        candidates: [
          {
            path: 'C:\\Program Files\\psmux\\psmux.exe',
            source: 'path',
            exists: true,
            versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-01)',
            exitCode: 0,
            error: null,
          },
        ],
      })
      const incompatible = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(incompatible.capabilities.status, 'incompatible')
      assert.equal(incompatible.capabilities.available, false)
      assert.equal(incompatible.capabilities.buildCommit, '20aa1d7')
      assert.equal(incompatible.capabilities.errorCode, 'terminal_psmux_incompatible')

      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work' }),
        isHelmxError('terminal_psmux_incompatible', 409),
      )

      // 3. HELMX_PSMUX_PATH fail-closed (renamed binary rejected even if a valid managed binary exists)
      probePayload = makeWindowsProbeJson({
        envOverridePath: null,
        overrideRejected: true,
        overrideRejectedPath: 'C:\\tools\\psmux-renamed.exe',
      })
      const rejectedOverride = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(rejectedOverride.capabilities.status, 'incompatible')
      assert.equal(rejectedOverride.capabilities.available, false)
      assert.equal(rejectedOverride.capabilities.errorCode, 'terminal_psmux_incompatible')
      assert.ok(rejectedOverride.capabilities.errorMessage?.includes('psmux.exe'))

      // 4. Ready approved build -> cached, exposes cross-backend metadata without leaking runtimeContext
      probePayload = makeWindowsProbeJson()
      const ready = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(ready.capabilities.backend, 'psmux')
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
      assert.equal('runtimeContext' in ready, false)
      assert.equal('runtimeContext' in ready.capabilities, false)
      assert.equal(ready.presets.find((p) => p.id === 'claude')?.available, true)
      assert.equal(ready.presets.find((p) => p.id === 'codex')?.available, false)

      const countAfterReady = probeCalls
      const cached = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(cached.capabilities.available, true)
      assert.equal(probeCalls, countAfterReady)

      // 5. Node reconnect clears both probeCache and runtimeContextCache
      await manager.onNodeChanged('win-1', false)
      probePayload = makeWindowsProbeJson({
        candidates: [
          {
            path: 'C:\\Program Files\\psmux\\psmux.exe',
            source: 'path',
            exists: true,
            versionOutput: 'tmux 3.4.1\npsmux 3.4.1 (abc1234 2026-12-20)',
            exitCode: 0,
            error: null,
          },
        ],
      })
      const reprobed = await manager.probeNode({ nodeId: 'win-1' })
      assert.equal(probeCalls, countAfterReady + 1)
      assert.equal(reprobed.capabilities.version, 'psmux 3.4.1 (abc1234 2026-12-20)')
    } finally {
      await manager.stop()
    }
  })

  it('creates Windows psmux sessions with detached+unsetEnv+PSMUX_DATA_DIR, sequential stamping, Ctrl+C interrupt routing, and rollback/startup-log diagnostics', async () => {
    let failMode: 'none' | 'stamp' | 'spawn' = 'none'
    const startupLogRaw = 'ERROR ConPTY spawn failed with token=SUPER_SECRET_WIN_TOKEN'
    const { provider, execCalls, openCalls, lastPipe } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', width: 120, height: 32, fgCmd: 'pwsh.exe', title: 'pwsh' }),
      readTextFileTail: async (nodeId, dirPath, fileName) => {
        assert.equal(nodeId, 'win-1')
        assert.equal(dirPath, WIN_DATA_DIR)
        assert.equal(fileName, 'server-startup.log')
        return startupLogRaw
      },
      redactText: (text) => text.replaceAll('SUPER_SECRET_WIN_TOKEN', '[REDACTED]'),
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          if (failMode === 'spawn') return { stdout: '', stderr: 'conpty init failed', exitCode: 1 }
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('set-option')) {
          if (failMode === 'stamp' && args.includes('@helmx_term_id')) {
            return { stdout: '', stderr: 'option rejected', exitCode: 1 }
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('kill-session')) {
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        return undefined
      },
    })

    const { manager, sessionsDoc } = createTestTerminalManager(provider, { ownerId: 'wincreate01' })
    await manager.start()

    try {
      // Reserved psmux env vars (including case-variants) and unsafe Windows paths fail fast with 400
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\app', env: { PSMUX_DATA_DIR: 'C:\\evil' } }),
        isHelmxError('validation_error', 400),
      )
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\app', env: { psmux_no_warm: '0' } }),
        isHelmxError('validation_error', 400),
      )
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:relative\\path' }),
        isHelmxError('validation_error', 400),
      )
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\NUL.txt' }),
        isHelmxError('validation_error', 400),
      )

      // 1. Happy path create on Windows
      const created = await manager.create({
        nodeId: 'win-1',
        cwd: 'C:\\work\\app',
        presetId: 'shell',
        env: { FOO: 'bar' },
      })
      assert.equal(created.deduplicated, false)
      assert.equal(created.item.title, 'Shell (app)')

      const newSessionCall = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'))
      assert.ok(newSessionCall !== undefined)
      assert.equal(newSessionCall.options?.detached, true)
      assert.equal(newSessionCall.options?.cwd, 'C:\\work\\app')
      assert.deepEqual(newSessionCall.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      assert.equal(newSessionCall.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.equal(newSessionCall.options?.env?.['PSMUX_NO_WARM'], '1')
      assert.equal(newSessionCall.options?.env?.['FOO'], 'bar')
      assert.equal(newSessionCall.args[newSessionCall.args.indexOf('-f') + 1], WIN_CONFIG_PATH)
      assert.equal(newSessionCall.args.includes(';'), false)

      // Sequential stamping: @helmx_owner, @helmx_term_id, remain-on-exit — each in its own exec call, never ';' chained
      const stampCalls = execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('set-option'))
      assert.equal(stampCalls.length, 3)
      for (const call of stampCalls) {
        assert.equal(call.args.includes(';'), false)
        assert.equal(call.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
        assert.equal(call.options?.env?.['PSMUX_NO_WARM'], '1')
        assert.deepEqual(call.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      }
      assert.ok(stampCalls[0]!.args.includes('@helmx_owner'))
      assert.ok(stampCalls[1]!.args.includes('@helmx_term_id'))
      assert.ok(stampCalls[2]!.args.includes('remain-on-exit'))

      // Control pipe uses psmux.exe, cwd = dataDir (not '/'), env/unsetEnv, and -C attach-session
      assert.equal(openCalls.length, 1)
      const attachCall = openCalls[0]!
      assert.equal(attachCall.input.command, WIN_PSMUX_EXE)
      assert.equal(attachCall.input.cwd, WIN_DATA_DIR)
      assert.equal(attachCall.input.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.equal(attachCall.input.env?.['PSMUX_NO_WARM'], '1')
      assert.deepEqual(attachCall.input.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      assert.deepEqual(attachCall.input.args?.slice(0, 6), [
        '-L',
        'helmx-wincreate01',
        '-f',
        'NUL',
        '-C',
        'attach-session',
      ])

      // Single-byte \x03 (string or binary) and named key C-c all route through PsmuxAdapter.buildControlInterruptCommand (send-keys -t %1 C-c)
      const pipe = lastPipe()!
      pipe.writtenCommands.length = 0
      await manager.send({ id: created.item.id, text: '\x03' })
      await manager.send({ id: created.item.id, keys: ['C-c'] })
      assert.deepEqual(pipe.writtenCommands, ['send-keys -t %1 C-c', 'send-keys -t %1 C-c'])

      // 2. Stamp failure rolls back with kill-session and leaves no orphan session in sessionsDoc
      failMode = 'stamp'
      const sessionsBeforeFail = sessionsDoc.get().items.length
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\app' }),
        isHelmxError('terminal_create_failed', 500),
      )
      assert.equal(sessionsDoc.get().items.length, sessionsBeforeFail)
      const rollbackKill = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('kill-session'))
      assert.ok(rollbackKill !== undefined)
      assert.equal(rollbackKill.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.deepEqual(rollbackKill.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)

      // 3. new-session failure attaches redacted server-startup.log tail to error diagnostics
      failMode = 'spawn'
      let spawnErr: unknown
      try {
        await manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\app' })
      } catch (err) {
        spawnErr = err
      }
      assert.ok(spawnErr instanceof HelmxError)
      assert.equal(spawnErr.code, 'terminal_create_failed')
      assert.ok(spawnErr.message.includes('server-startup.log:'))
      assert.ok(spawnErr.message.includes('[REDACTED]'))
      assert.equal(spawnErr.message.includes('SUPER_SECRET_WIN_TOKEN'), false)
    } finally {
      await manager.stop()
    }
  })

  it('attaches redacted server-startup.log diagnostics when initial Windows control attach fails, and routes binary 0x03 to C-c', async () => {
    const startupLogRaw = 'FATAL pipe attach failed token=ATTACH_SECRET_123'
    let failAttach = true
    const { provider, lastPipe } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      readTextFileTail: async () => startupLogRaw,
      redactText: (text) => text.replaceAll('ATTACH_SECRET_123', '[REDACTED]'),
      onOpenPipe: () => {
        if (failAttach) {
          throw new HelmxError('node_pipe_open_failed', 'psmux control attach refused', 502)
        }
        let seq = 1
        return new FakePipeHandle((cmdLine, p) => {
          const s = seq++
          if (cmdLine.startsWith('display-message')) {
            p.pushStdout(tmuxCmdReply(s, tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
            return
          }
          p.pushStdout(tmuxCmdReply(s, ''))
        })
      },
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winatt01' })
    await manager.start()
    try {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(created.item.processState, 'error')
      assert.ok(created.item.errorMessage?.includes('server-startup.log:'))
      assert.ok(created.item.errorMessage?.includes('[REDACTED]'))
      assert.equal(created.item.errorMessage?.includes('ATTACH_SECRET_123'), false)

      // Binary 0x03 input on an attached PsmuxAdapter actor also emits send-keys -t %1 C-c
      failAttach = false
      const second = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(second.item.processState, 'running')
      const pipe = lastPipe()!
      pipe.writtenCommands.length = 0
      const actor = new TerminalActor({
        session: { ...second.item },
        preset: BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'shell'),
        capabilities: makeNodeTmuxCapabilities({ platform: 'win32', backend: 'psmux', supportsSendKeysHexUtf8: true }),
        adapter: PsmuxAdapter,
        runtimeContext: makeWindowsRuntimeContext(),
        provider,
        onStateChange: () => undefined,
        onClientCountChange: () => undefined,
      })
      try {
        await actor.attach()
        const actorPipe = lastPipe()!
        actorPipe.writtenCommands.length = 0
        await actor.sendInput({ text: new Uint8Array([0x03]), humanInteraction: true })
        assert.deepEqual(actorPipe.writtenCommands, ['send-keys -t %1 C-c'])
      } finally {
        actor.dispose()
      }
      assert.equal(pipe.writtenCommands.length, 0)
    } finally {
      await manager.stop()
    }
  })

  it('auto-retries transient initial openPipeProcess failures with backoff until attach succeeds, while stopping on permanent config/version errors', async () => {
    let openAttempts = 0
    let seq = 1
    const { provider } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      readTextFileTail: async () => 'transient startup race',
      onOpenPipe: () => {
        openAttempts += 1
        if (openAttempts === 1) {
          throw new HelmxError('node_pipe_open_failed', 'psmux server still warming up', 502)
        }
        return new FakePipeHandle((cmdLine, p) => {
          const s = seq++
          if (cmdLine.startsWith('display-message')) {
            p.pushStdout(tmuxCmdReply(s, tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
            return
          }
          if (cmdLine.startsWith('capture-pane')) {
            p.pushStdout(tmuxCmdReply(s, 'PS C:\\work> '))
            return
          }
          p.pushStdout(tmuxCmdReply(s, ''))
        })
      },
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'winretry01',
      reconnectBackoffMs: [20, 40],
    })
    await manager.start()
    try {
      // 1. Initial attach fails transiently during create -> marked error, then auto-recovers on backoff retry without node.changed/restart
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(openAttempts, 1)
      assert.equal(created.item.processState, 'error')

      await waitForCondition(() => {
        const item = manager.list({ nodeId: 'win-1' }).items.find((x) => x.id === created.item.id)
        return openAttempts >= 2 && item?.processState === 'running' && item.errorMessage === undefined
      }, 2_000)

      // Attached WS client hydrates cleanly on the auto-recovered pipe
      const client = new FakeChannelClient()
      manager.attachClient(created.item.id, client)
      await waitForCondition(
        () => client.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'),
        2_000,
      )
    } finally {
      await manager.stop()
    }

    // 2. Permanent version/capability errors must NOT enter an infinite retry loop
    let permanentAttempts = 0
    const { provider: permProvider } = makeFakeTmuxProvider({
      nodes: { 'win-perm': { id: 'win-perm', online: true, platform: 'win32' } },
      onOpenPipe: () => {
        permanentAttempts += 1
        throw new HelmxError('terminal_psmux_incompatible', 'psmux build rejected by whitelist', 409)
      },
    })
    const permActor = new TerminalActor({
      session: {
        id: 'term-perm-1',
        nodeId: 'win-perm',
        cwd: 'C:\\work',
        title: 'Permanent Fail',
        presetId: 'shell',
        tmuxSessionName: 'term_perm1',
        ownerId: 'winperm01',
        generation: 1,
        createdAt: 1_000,
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'shell'),
      capabilities: makeNodeTmuxCapabilities({ platform: 'win32', backend: 'psmux' }),
      adapter: PsmuxAdapter,
      runtimeContext: makeWindowsRuntimeContext(),
      provider: permProvider,
      reconnectBackoffMs: [15, 15],
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })
    try {
      await assert.rejects(permActor.attach(), isHelmxError('terminal_psmux_incompatible', 409))
      // Wait well past 2 backoff windows (15ms + 15ms) and verify no extra retry was scheduled
      await new Promise<void>((r) => setTimeout(r, 80))
      assert.equal(permanentAttempts, 1)
    } finally {
      permActor.dispose()
    }
  })

  it('createHostTerminalPipeProvider uses scopedFs.canonicalRoot (blocks Windows Junction escape), platform default cwd, explicit detached/unsetEnv, and readTextFileTail', async () => {
    const openedInputs: Array<{ nodeId: string; input: TerminalPipeOpenInput }> = []
    const canonicalCalls: Array<{ nodeId: string; rootPath: string }> = []
    const readTailCalls: Array<{ nodeId: string; rootPath: string; relPath: string; maxBytes?: number }> = []

    const fakeCtx = {
      host: {
        nodeIpc: {
          listNodes: () => [
            { id: 'win-remote', online: true, platform: 'win32' },
            { id: 'linux-remote', online: true, platform: 'linux' },
          ],
          isOnline: () => true,
        },
        redact: (text: string) => text.replaceAll('TOP_SECRET', '[MASKED]'),
        scopedFs: (target: { nodeId: string; rootPath: string }) => ({
          async canonicalRoot() {
            canonicalCalls.push(target)
            // Simulate a Windows Directory Junction escaping outside C:\workspace
            if (target.rootPath.toLowerCase().includes('escape-junction')) {
              return '\\\\?\\D:\\secrets\\outside'
            }
            return `\\\\?\\${target.rootPath}`
          },
          async readTextTail(relPath: string, opts?: { maxBytes?: number }) {
            readTailCalls.push({
              nodeId: target.nodeId,
              rootPath: target.rootPath,
              relPath,
              ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
            })
            return { content: 'line1\nTOP_SECRET tail', size: 21, mtimeMs: 1, truncated: false }
          },
        }),
        async openPipeProcess(nodeId: string, input: TerminalPipeOpenInput) {
          openedInputs.push({ nodeId, input })
          const stdin = new PassThrough()
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          stdout.end(Buffer.from('ok\n'))
          stderr.end()
          return {
            pipeId: 'pipe-1',
            stdin,
            stdout,
            stderr,
            exited: Promise.resolve({ exitCode: 0, signal: null }),
            kill: () => undefined,
            close: () => undefined,
          }
        },
        execEnv: async () => ({ ok: true, exitCode: 0, output: '', timedOut: false }),
      },
    }

    const provider = createHostTerminalPipeProvider(fakeCtx as never)

    // 1. Default cwd is platform-aware; detached is explicit (not sniffed from tmux new-session)
    await provider.exec('win-remote', 'powershell.exe', ['-NoProfile'], {
      unsetEnv: PSMUX_DEFAULT_UNSET_ENV,
    })
    assert.equal(openedInputs[0]?.input.cwd, 'C:\\Windows')
    assert.equal(openedInputs[0]?.input.detached, false)
    assert.deepEqual(openedInputs[0]?.input.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)

    await provider.exec('linux-remote', 'tmux', ['new-session', '-d'])
    assert.equal(openedInputs[1]?.input.cwd, '/')
    assert.equal(openedInputs[1]?.input.detached, false) // no hardcoded command sniffing

    await provider.exec('linux-remote', 'tmux', ['new-session', '-d'], { detached: true })
    assert.equal(openedInputs[2]?.input.detached, true)

    // 2. canonicalizePath delegates to scopedFs.canonicalRoot with zero sh -c execs
    const execCountBeforeCanon = openedInputs.length
    const canon = await provider.canonicalizePath!('win-remote', 'C:\\workspace\\sub')
    assert.equal(canon, '\\\\?\\C:\\workspace\\sub')
    assert.equal(openedInputs.length, execCountBeforeCanon)
    assert.equal(canonicalCalls.length, 1)

    // 3. Windows Junction escape under Profile.restrictToCwd is rejected with 403 path_outside_workspace
    const { manager } = createTestTerminalManager(provider, { ownerId: 'winjunc01' })
    await manager.start()
    try {
      await assert.rejects(
        manager.create(
          { nodeId: 'win-remote', cwd: 'C:\\workspace\\escape-junction' },
          {
            restricted: true,
            conversationNodeId: 'win-remote',
            conversationCwd: 'C:\\workspace',
            platform: 'win32',
          },
        ),
        isHelmxError('path_outside_workspace', 403),
      )
      assert.equal(openedInputs.length, execCountBeforeCanon)
    } finally {
      await manager.stop()
    }

    // 4. readTextFileTail uses scopedFs.readTextTail with bounded maxBytes and redactText hooks ctx.host.redact
    const tail = await provider.readTextFileTail!('win-remote', WIN_DATA_DIR, 'server-startup.log', 1024)
    assert.equal(tail, 'line1\nTOP_SECRET tail')
    assert.equal(readTailCalls[0]?.relPath, 'server-startup.log')
    assert.equal(readTailCalls[0]?.maxBytes, 1024)
    assert.equal(provider.redactText!(tail!), 'line1\n[MASKED] tail')
  })

  it('reads bounded UTF-8 tail from >256KiB server-startup.log via real ScopedNodeFs.readTextTail and surfaces redacted diagnostics on create failure', async () => {
    const dir = await makeTempDir('helmx-term-oversized-log-')
    const outsideDir = await makeTempDir('helmx-term-oversized-outside-')
    const fabric = createEnvFabric({})
    try {
      // Build a >300 KiB log whose seek boundary (size - 4096) falls inside a 3-byte Chinese UTF-8 sequence.
      const headPrefix = 'EARLY_NOISE_LINE_SHOULD_BE_SKIPPED\n'
      const filler = '日志填充行中文字符0123456789\n'.repeat(12_000)
      const tailMarker = 'FINAL_CONPTY_ERR token=OVERSIZED_LOG_SECRET_999 诊断尾部\n'
      const fullContent = `${headPrefix}${filler}${tailMarker}`
      const fullByteLen = Buffer.byteLength(fullContent, 'utf8')
      assert.ok(fullByteLen > 300 * 1024, `expected >300 KiB log, got ${fullByteLen} bytes`)

      const logPath = path.join(dir, 'server-startup.log')
      await writeFile(logPath, fullContent, 'utf8')
      await mkdir(path.join(dir, 'subdir'))
      await writeFile(path.join(outsideDir, 'server-startup.log'), 'OUTSIDE_MUST_NOT_LEAK\n', 'utf8')
      // Creating a FILE symbolic link needs SeCreateSymbolicLinkPrivilege on Windows (EPERM/EACCES for a
      // non-admin without Developer Mode); a DIRECTORY junction/symlink does not, so the escape
      // invariant below stays covered on every machine and only the file-symlink leaf check is gated.
      let fileSymlinkCreated = true
      try {
        await symlink(logPath, path.join(dir, 'link-log.txt'))
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw err
        fileSymlinkCreated = false
      }
      await symlink(
        outsideDir,
        path.join(dir, 'escape-dir'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )

      const realFs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })

      // Confirm readText with a 256 KiB cap indeed rejects this oversized file with 413.
      await assert.rejects(
        realFs.readText('server-startup.log', { maxBytes: 256 * 1024 }),
        isHelmxError('payload_too_large', 413),
      )

      // Confirm readTextTail seeks directly to the tail without 413 and preserves valid UTF-8 boundaries.
      const directTail = await realFs.readTextTail('server-startup.log', { maxBytes: 4096 })
      assert.equal(directTail.truncated, true)
      assert.equal(directTail.size, fullByteLen)
      assert.ok(Buffer.byteLength(directTail.content, 'utf8') <= 4096)
      assert.equal(directTail.content.includes('\ufffd'), false)
      assert.equal(directTail.content.includes('EARLY_NOISE_LINE_SHOULD_BE_SKIPPED'), false)
      assert.ok(directTail.content.endsWith(tailMarker))

      // Security invariants preserved: `..` segments, directory junction/symlink escapes, symlink leaves
      // and directories are all rejected before any byte is read.
      await assert.rejects(
        realFs.readTextTail('../server-startup.log', { maxBytes: 4096 }),
        isHelmxError('validation_error', 400),
      )
      await assert.rejects(
        realFs.readTextTail('escape-dir/server-startup.log', { maxBytes: 4096 }),
        isHelmxError('path_escape', 403),
      )
      if (fileSymlinkCreated) {
        await assert.rejects(realFs.readTextTail('link-log.txt', { maxBytes: 4096 }), isHelmxError('path_escape', 403))
      }
      await assert.rejects(realFs.readTextTail('subdir', { maxBytes: 4096 }), isHelmxError('is_directory', 400))

      // Wire real ScopedNodeFs into createHostTerminalPipeProvider + TerminalManager Windows create failure path.
      const hostProvider = createHostTerminalPipeProvider({
        host: {
          nodeIpc: {
            listNodes: () => [{ id: 'win-biglog', online: true, platform: 'win32' }],
            isOnline: () => true,
          },
          redact: (text: string) => text.replaceAll('OVERSIZED_LOG_SECRET_999', '[REDACTED]'),
          scopedFs: (target: { nodeId: string; rootPath: string }) =>
            fabric.execution.scopedFs({ nodeId: 'local', rootPath: target.rootPath }),
          openPipeProcess: () => {
            throw new Error('not called in this test')
          },
          execEnv: async () => ({ ok: true, exitCode: 0, output: '', timedOut: false }),
        },
      } as never)

      const tailViaProvider = await hostProvider.readTextFileTail!('win-biglog', dir, 'server-startup.log', 4096)
      assert.ok(tailViaProvider !== undefined)
      assert.ok(tailViaProvider.includes('FINAL_CONPTY_ERR'))
      assert.equal(tailViaProvider.includes('EARLY_NOISE_LINE_SHOULD_BE_SKIPPED'), false)

      const { provider: fakeExecProvider } = makeFakeTmuxProvider({
        nodes: { 'win-biglog': { id: 'win-biglog', online: true, platform: 'win32' } },
        readTextFileTail: hostProvider.readTextFileTail,
        redactText: hostProvider.redactText,
        onExec: (_nodeId, command, args) => {
          if (command === 'powershell.exe') {
            return { stdout: makeWindowsProbeJson({ dataDir: dir }), stderr: '', exitCode: 0 }
          }
          if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
            return { stdout: '', stderr: 'conpty startup failed', exitCode: 1 }
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        },
      })

      const { manager } = createTestTerminalManager(fakeExecProvider, { ownerId: 'winbiglog01' })
      await manager.start()
      try {
        let createErr: unknown
        try {
          await manager.create({ nodeId: 'win-biglog', cwd: 'C:\\work' })
        } catch (err) {
          createErr = err
        }
        assert.ok(createErr instanceof HelmxError)
        assert.equal(createErr.code, 'terminal_create_failed')
        assert.ok(createErr.message.includes('server-startup.log:'))
        assert.ok(createErr.message.includes('FINAL_CONPTY_ERR token=[REDACTED] 诊断尾部'))
        assert.equal(createErr.message.includes('OVERSIZED_LOG_SECRET_999'), false)
        assert.equal(createErr.message.includes('EARLY_NOISE_LINE_SHOULD_BE_SKIPPED'), false)
      } finally {
        await manager.stop()
      }
    } finally {
      await fabric.dispose()
      await cleanupDir(dir)
      await cleanupDir(outsideDir)
    }
  })

  it('routes psmux clear() through CLI exec clear-history instead of control pipe stdin', async () => {
    const { provider, execCalls, lastPipe } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', width: 120, height: 32, fgCmd: 'pwsh.exe', title: 'pwsh' }),
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winclear01' })
    await manager.start()

    try {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      const pipe = lastPipe()!
      pipe.writtenCommands.length = 0

      const res = await manager.clear({ id: created.item.id })
      assert.equal(res.clearedHistory, true)
      assert.equal(res.alternateScreen, false)

      // Control channel MUST NOT receive clear-history (Spike #3)
      assert.equal(pipe.writtenCommands.some((line) => line.includes('clear-history')), false)
      assert.equal(pipe.writtenCommands.includes('send-keys -t %1 C-l'), true)

      // CLI exec runs psmux.exe -L helmx-winclear01 -f NUL clear-history -t <session> with dataDir + env + unsetEnv
      const clearExec = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('clear-history'))
      assert.ok(clearExec !== undefined)
      assert.deepEqual(clearExec.args, [
        '-L',
        'helmx-winclear01',
        '-f',
        'NUL',
        'clear-history',
        '-t',
        created.item.tmuxSessionName,
      ])
      assert.equal(clearExec.options?.cwd, WIN_DATA_DIR)
      assert.equal(clearExec.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.equal(clearExec.options?.env?.['PSMUX_NO_WARM'], '1')
      assert.deepEqual(clearExec.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
    } finally {
      await manager.stop()
    }
  })

  it('enforces control command timeout circuit breaker: rejects, detaches, reconnects, and unblocks queued input', async () => {
    let pipeAttempt = 0
    let cmdSeq = 1
    let hangSendKeys = true
    const pipes: FakePipeHandle[] = []

    const { provider } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      onOpenPipe: () => {
        pipeAttempt += 1
        const attempt = pipeAttempt
        const pipe = new FakePipeHandle((cmdLine, p) => {
          const seq = cmdSeq++
          if (attempt === 1 && hangSendKeys && cmdLine.startsWith('send-keys')) {
            // Simulate a hung psmux server that never replies to this control command
            return
          }
          if (cmdLine.startsWith('display-message')) {
            p.pushStdout(tmuxCmdReply(seq, tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
            return
          }
          p.pushStdout(tmuxCmdReply(seq, ''))
        })
        pipes.push(pipe)
        return pipe
      },
    })

    const shellPreset = BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'shell')
    const actor = new TerminalActor({
      session: {
        id: 'term-timeout-1',
        nodeId: 'win-1',
        cwd: 'C:\\work',
        title: 'Timeout Test',
        presetId: 'shell',
        tmuxSessionName: 'term_timeout1',
        ownerId: 'wintimeout01',
        generation: 1,
        createdAt: 1_000,
        desiredState: 'open',
      },
      preset: shellPreset,
      capabilities: makeNodeTmuxCapabilities({
        platform: 'win32',
        backend: 'psmux',
        status: 'ready',
        available: true,
        supportsExtendedKeys: false,
        supportsAllowPassthrough: false,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
      }),
      adapter: PsmuxAdapter,
      runtimeContext: makeWindowsRuntimeContext(),
      provider,
      controlCommandTimeoutMs: 40,
      reconnectBackoffMs: [20],
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    try {
      await actor.attach()
      assert.equal(pipes.length, 1)
      assert.equal(actor.isPipeAttached, true)

      // Enqueue a command that hangs AND a second command behind it in #inputTail
      const firstSend = actor.sendInput({ text: 'hang-me' })
      await assert.rejects(firstSend, isHelmxError('terminal_control_timeout', 504))

      // First pipe was detached & closed immediately on timeout
      assert.equal(pipes[0]!.closed, true)

      // Reconnect fires automatically and attaches a fresh second pipe
      hangSendKeys = false
      await waitForCondition(() => pipes.length >= 2 && actor.isPipeAttached, 2_000)

      // Subsequent input succeeds cleanly on the reconnected pipe (no permanent #inputTail deadlock)
      await actor.sendInput({ text: 'recovered' })
      assert.ok(pipes[1]!.writtenCommands.some((line) => line.startsWith('send-keys -t %1 -H ')))
    } finally {
      actor.dispose()
    }
  })

  it('classifies psmux list-sessions empty ("no server running on ...") vs real error so closing last session leaves no permanent tombstone', async () => {
    let listMode: 'present' | 'empty' | 'error' = 'empty'
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })

    const { provider } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('list-sessions')) {
          if (listMode === 'empty') {
            return {
              stdout: '',
              stderr: `no server running on ${WIN_DATA_DIR} (-L helmx-winlist01)`,
              exitCode: 1,
            }
          }
          if (listMode === 'error') {
            return { stdout: '', stderr: 'access denied', exitCode: 1 }
          }
          const lines = sessionsDoc
            .get()
            .items.map((s) => `${s.tmuxSessionName}\t%1\t${s.ownerId}\t${s.id}\t0\t\tpwsh.exe\tpwsh`)
          return { stdout: lines.join('\n') + '\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winlist01', sessionsDoc })
    await manager.start()

    try {
      // 1. Server already exited ("no server running on ...") -> close removes record immediately (tombstoned: false)
      const first = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      listMode = 'empty'
      const closedEmpty = await manager.close({ id: first.item.id })
      assert.equal(closedEmpty.closed, true)
      assert.equal(closedEmpty.tombstoned, false)
      assert.equal(sessionsDoc.get().items.length, 0)

      // 2. Real list-sessions error -> close retains closing tombstone, and reconcile keeps it while error persists,
      //    then clears it once list-sessions reports "no server running on ..."
      const second = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      listMode = 'error'
      const closedErr = await manager.close({ id: second.item.id })
      assert.equal(closedErr.tombstoned, true)
      assert.equal(sessionsDoc.get().items.length, 1)
      assert.equal(sessionsDoc.get().items[0]!.desiredState, 'closing')

      await manager.reconcile('win-1')
      assert.equal(sessionsDoc.get().items.length, 1) // still retained on real error

      listMode = 'empty'
      await manager.reconcile('win-1')
      assert.equal(sessionsDoc.get().items.length, 0) // tombstone cleanly pruned on empty
    } finally {
      await manager.stop()
    }
  })

  it('restarts Windows .cmd/.ps1 presets via respawn-pane -k and recovers live Windows sessions in reconcile', async () => {
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const remoteAlive = new Map<string, { sessionName: string; ownerId: string; terminalId: string }>()

    const { provider, execCalls, openCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('respawn-pane')) {
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('list-sessions')) {
          if (remoteAlive.size === 0) {
            return { stdout: '', stderr: `no server running on ${WIN_DATA_DIR} (-L helmx-winrec01)`, exitCode: 1 }
          }
          const lines = [...remoteAlive.values()].map(
            (s) => `${s.sessionName}\t%1\t${s.ownerId}\t${s.terminalId}\t0\t\tclaude.exe\tclaude`,
          )
          return { stdout: lines.join('\n') + '\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager, identityDoc, presetsDoc, launchDoc, summaryDoc } = createTestTerminalManager(provider, {
      ownerId: 'winrec01',
      sessionsDoc,
    })
    await manager.start()

    try {
      // 1. Create claude (.cmd) and agy (.ps1) sessions, then restart both via respawn-pane -k
      const claude = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work', presetId: 'claude' })
      const agy = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work', presetId: 'agy' })

      remoteAlive.set(claude.item.id, {
        sessionName: claude.item.tmuxSessionName,
        ownerId: claude.item.ownerId,
        terminalId: claude.item.id,
      })

      const restartedClaude = await manager.restart({ id: claude.item.id })
      assert.equal(restartedClaude.item.generation, 2)
      const restartedAgy = await manager.restart({ id: agy.item.id })
      assert.equal(restartedAgy.item.generation, 2)

      const respawnCalls = execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane'))
      assert.equal(respawnCalls.length, 2)
      // claude -> absolute .cmd path
      assert.equal(respawnCalls[0]!.options?.detached, true)
      assert.equal(respawnCalls[0]!.options?.env?.['PSMUX_DATA_DIR'], WIN_DATA_DIR)
      assert.deepEqual(respawnCalls[0]!.options?.unsetEnv, PSMUX_DEFAULT_UNSET_ENV)
      assert.deepEqual(respawnCalls[0]!.args.slice(respawnCalls[0]!.args.indexOf('--')), [
        '--',
        WIN_CLAUDE_CMD,
      ])
      // agy -> pwsh.exe -NoProfile -ExecutionPolicy Bypass -File <abs>.ps1
      assert.deepEqual(respawnCalls[1]!.args.slice(respawnCalls[1]!.args.indexOf('--')), [
        '--',
        WIN_PWSH,
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        WIN_AGY_PS1,
      ])

      await manager.stop()

      // 2. Simulate Hub restart: fresh TerminalManager reconciles persisted Windows sessions
      const openCallsBeforeReconcile = openCalls.length
      const { manager: restartedManager } = createTestTerminalManager(provider, {
        identityDoc,
        sessionsDoc,
        presetsDoc,
        launchDoc,
        summaryDoc,
      })
      await restartedManager.start()
      try {
        await restartedManager.reconcile('win-1')
        const listed = restartedManager.list({ nodeId: 'win-1' }).items
        const recoveredClaude = listed.find((item) => item.id === claude.item.id)
        const missingAgy = listed.find((item) => item.id === agy.item.id)

        assert.equal(recoveredClaude?.processState, 'running')
        assert.equal(missingAgy?.processState, 'exited')

        // Reconcile re-attached control pipe for the surviving Windows session using psmux.exe + dataDir
        const newOpenCalls = openCalls.slice(openCallsBeforeReconcile)
        assert.equal(newOpenCalls.length, 1)
        assert.equal(newOpenCalls[0]!.input.command, WIN_PSMUX_EXE)
        assert.equal(newOpenCalls[0]!.input.cwd, WIN_DATA_DIR)
      } finally {
        await restartedManager.stop()
      }
    } finally {
      await manager.stop()
    }
  })

  it('refuses to launch stale psmux binary on attachClient/send after node offline/online when refreshed probe is not ready, and switches to upgraded binary once ready', async () => {
    const UPGRADED_PSMUX_EXE = `${WIN_BIN_DIR}\\psmux-3.4.1-x64\\psmux.exe`
    let nodeOnline = true
    let probePayload = makeWindowsProbeJson()
    let probeCalls = 0
    const { provider, openCalls } = makeFakeTmuxProvider({
      getNodeInfo: (id) => (id === 'win-1' ? { id: 'win-1', online: nodeOnline, platform: 'win32' } : undefined),
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          probeCalls += 1
          return { stdout: probePayload, stderr: '', exitCode: 0 }
        }
        if ((command === WIN_PSMUX_EXE || command === UPGRADED_PSMUX_EXE) && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if ((command === WIN_PSMUX_EXE || command === UPGRADED_PSMUX_EXE) && args.includes('list-sessions')) {
          return { stdout: '', stderr: `no server running on ${WIN_DATA_DIR} (-L helmx-winstale01)`, exitCode: 1 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'winstale01',
      reconnectBackoffMs: [15, 15],
    })
    await manager.start()

    try {
      // 1. Initial create succeeds using WIN_PSMUX_EXE
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(openCalls.length, 1)
      assert.equal(openCalls[0]!.input.command, WIN_PSMUX_EXE)

      // 2. Node goes offline, then returns online with an INCOMPATIBLE psmux build
      nodeOnline = false
      await manager.onNodeChanged('win-1', false)

      probePayload = makeWindowsProbeJson({
        candidates: [
          {
            path: 'C:\\Program Files\\psmux\\psmux.exe',
            source: 'path',
            exists: true,
            versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-01)',
            exitCode: 0,
            error: null,
          },
        ],
      })
      nodeOnline = true
      await manager.onNodeChanged('win-1', true)
      assert.equal(openCalls.length, 1) // reconcile skipped non-ready node

      // 3. Subsequent WS attachClient and send MUST re-probe and refuse to launch the stale WIN_PSMUX_EXE
      const probeCallsBeforeAttach = probeCalls
      const client = new FakeChannelClient()
      manager.attachClient(created.item.id, client)
      await waitForCondition(() => probeCalls > probeCallsBeforeAttach, 1_000)
      await new Promise<void>((r) => setTimeout(r, 60))
      assert.equal(openCalls.length, 1, 'must NOT open pipe with stale psmux binary after probe became incompatible')

      await assert.rejects(
        manager.send({ id: created.item.id, text: 'hello' }),
        isHelmxError('terminal_psmux_incompatible', 409),
      )
      assert.equal(openCalls.length, 1)

      // 4. Once an upgraded approved psmux.exe is installed, attaching refreshes context and launches the NEW binary
      probePayload = makeWindowsProbeJson({
        candidates: [
          {
            path: UPGRADED_PSMUX_EXE,
            source: 'managed',
            exists: true,
            versionOutput: 'tmux 3.4.1\npsmux 3.4.1 (abc1234 2026-12-20)',
            exitCode: 0,
            error: null,
          },
        ],
      })
      await manager.send({ id: created.item.id, text: 'after-upgrade' })
      assert.equal(openCalls.length, 2)
      assert.equal(openCalls[1]!.input.command, UPGRADED_PSMUX_EXE)
    } finally {
      await manager.stop()
    }
  })

  it('rejects unrestricted Windows relative, drive-less rooted, and non-existent cwd paths, and passes canonical stripped path to psmux and session record', async () => {
    const canonCalls: Array<{ nodeId: string; targetPath: string }> = []
    const { provider, execCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      canonicalizePath: async (nodeId, targetPath) => {
        canonCalls.push({ nodeId, targetPath })
        if (targetPath.toLowerCase().includes('missing-dir')) {
          throw new HelmxError('not_found', `directory not found on node ${nodeId}: ${targetPath}`, 404)
        }
        if (targetPath.toLowerCase().includes('junction-app')) {
          // Win32 GetFinalPathNameByHandleW extended prefix + resolved junction target
          return '\\\\?\\D:\\RealProjects\\AppTarget'
        }
        return `\\\\?\\${targetPath.replace(/\//g, '\\')}`
      },
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager, sessionsDoc } = createTestTerminalManager(provider, { ownerId: 'wincwd01' })
    await manager.start()

    try {
      // 1. Unrestricted relative & drive-less rooted paths rejected before spawning or canonicalizing
      for (const badCwd of ['work\\app', '\\rooted-without-drive', '/posix/only', 'C:drive-rel', '\\\\?\\C:\\work']) {
        await assert.rejects(
          manager.create({ nodeId: 'win-1', cwd: badCwd }),
          isHelmxError('validation_error', 400),
        )
      }
      assert.equal(canonCalls.length, 0)

      // 2. Unrestricted non-existent directory rejected by canonicalizePath (scopedFs.canonicalRoot) before new-session
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\missing-dir' }),
        isHelmxError('not_found', 404),
      )
      assert.equal(canonCalls.length, 1)
      assert.equal(
        execCalls.some((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')),
        false,
      )

      // 3. Unrestricted junction path is resolved & stripped of \\?\ before passing to psmux -c and persisting in sessionsDoc
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work\\junction-app' })
      assert.equal(created.item.cwd, 'D:\\RealProjects\\AppTarget')
      assert.equal(created.item.title, 'Shell (AppTarget)')
      assert.equal(sessionsDoc.get().items[0]?.cwd, 'D:\\RealProjects\\AppTarget')

      const spawnCall = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'))
      assert.ok(spawnCall !== undefined)
      assert.equal(spawnCall.options?.cwd, 'D:\\RealProjects\\AppTarget')
      assert.equal(spawnCall.args[spawnCall.args.indexOf('-c') + 1], 'D:\\RealProjects\\AppTarget')
    } finally {
      await manager.stop()
    }
  })

  it('guards concurrent probeNode against stale late ready results after refresh incompatible, node.changed, or stop()', async () => {
    const incompatiblePayload = makeWindowsProbeJson({
      candidates: [
        {
          path: 'C:\\Program Files\\psmux\\psmux.exe',
          source: 'path',
          exists: true,
          versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-01)',
          exitCode: 0,
          error: null,
        },
      ],
    })

    let probeSeq = 0
    let resolveDeferredOldProbe: ((val: { stdout: string; stderr: string; exitCode: number }) => void) | undefined
    let resolveDeferredStopProbe: ((val: { stdout: string; stderr: string; exitCode: number }) => void) | undefined
    let probeMode: 'initial-ready' | 'defer-old' | 'incompatible-now' | 'defer-for-stop' = 'initial-ready'

    const { provider, openCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          probeSeq += 1
          if (probeMode === 'initial-ready') {
            return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
          }
          if (probeMode === 'defer-old') {
            return new Promise((resolve) => {
              resolveDeferredOldProbe = resolve
            })
          }
          if (probeMode === 'incompatible-now') {
            return { stdout: incompatiblePayload, stderr: '', exitCode: 0 }
          }
          return new Promise((resolve) => {
            resolveDeferredStopProbe = resolve
          })
        }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winepoch01' })
    await manager.start()

    try {
      // 1. Create a Windows terminal while healthy so an actor exists holding WIN_PSMUX_EXE
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(openCalls.length, 1)
      assert.equal(openCalls[0]!.input.command, WIN_PSMUX_EXE)

      // Detach actor via node offline -> online transition so it is detached and stale
      await manager.onNodeChanged('win-1', false)

      // 2. Start an old probe that will resolve LATE with `ready` (old WIN_PSMUX_EXE)
      probeMode = 'defer-old'
      const lateOldReadyProbe = manager.probeNode({ nodeId: 'win-1', refresh: true })
      await waitForCondition(() => resolveDeferredOldProbe !== undefined, 1_000)

      // 3. While old probe is still in flight, a newer refresh=true probe runs and finishes FIRST with `incompatible`
      probeMode = 'incompatible-now'
      const newerIncompatible = await manager.probeNode({ nodeId: 'win-1', refresh: true })
      assert.equal(newerIncompatible.capabilities.status, 'incompatible')
      assert.equal(newerIncompatible.capabilities.available, false)

      // 4. Now resolve the stale earlier probe with `ready` -> epoch guard MUST reject it
      resolveDeferredOldProbe!({ stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 })
      const settledOld = await lateOldReadyProbe
      assert.equal(settledOld.capabilities.status, 'incompatible')
      assert.equal(settledOld.capabilities.available, false)

      // 5. Subsequent attach/send/create MUST still enforce the current incompatible gate and NEVER launch old WIN_PSMUX_EXE
      const probesBeforeSend = probeSeq
      await assert.rejects(
        manager.send({ id: created.item.id, text: 'must-not-run' }),
        isHelmxError('terminal_psmux_incompatible', 409),
      )
      assert.ok(probeSeq > probesBeforeSend)
      assert.equal(openCalls.length, 1, 'late ready probe must never clear actor stale or revive old binary')

      // 6. Probe in flight when stop() runs must abort cleanly without repopulating cache
      probeMode = 'defer-for-stop'
      const inFlightAtStop = manager.probeNode({ nodeId: 'win-1', refresh: true })
      await waitForCondition(() => resolveDeferredStopProbe !== undefined, 1_000)
      await manager.stop()
      resolveDeferredStopProbe!({ stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 })
      await assert.rejects(inFlightAtStop, isHelmxError('aborted', 499))
    } finally {
      await manager.stop()
    }
  })

  it('reuses single canonical resolution for restricted Windows junction-root create, keeps list/send/restart consistent, and blocks external junction escapes', async () => {
    const canonCalls: Array<{ nodeId: string; targetPath: string }> = []
    const { provider, execCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      canonicalizePath: async (nodeId, targetPath) => {
        canonCalls.push({ nodeId, targetPath })
        const lower = targetPath.toLowerCase()
        if (lower === 'c:\\links\\proj') return '\\\\?\\D:\\Actual\\Proj'
        if (lower === 'c:\\links\\proj\\sub') return '\\\\?\\D:\\Actual\\Proj\\sub'
        if (lower === 'c:\\links\\proj\\escape') return '\\\\?\\D:\\Secrets'
        throw new HelmxError('not_found', `Unexpected path: ${targetPath}`, 404)
      },
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winjunc01' })
    await manager.start()

    const restrictedScope = {
      restricted: true,
      conversationNodeId: 'win-1',
      conversationCwd: 'C:\\links\\proj',
      platform: 'win32' as const,
    }

    try {
      // 1. Create with mixed separators / lowercase drive / redundant slashes under a cross-drive junction root
      const created = await manager.create(
        { nodeId: 'win-1', cwd: 'c:/links/proj//sub/' },
        restrictedScope,
      )

      // Only 2 canonicalizePath calls total: 1 for normalizedRoot, 1 for normalizedTarget — zero duplicate resolution!
      assert.deepEqual(
        canonCalls.map((c) => c.targetPath),
        ['C:\\links\\proj', 'C:\\links\\proj\\sub'],
      )

      // psmux receives the verified canonical target stripped of \\?\
      const spawnCall = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'))
      assert.ok(spawnCall !== undefined)
      assert.equal(spawnCall.options?.cwd, 'D:\\Actual\\Proj\\sub')
      assert.equal(spawnCall.args[spawnCall.args.indexOf('-c') + 1], 'D:\\Actual\\Proj\\sub')

      // Persisted session cwd stays aligned with lexical scope so list/send/restart work for the creator
      assert.equal(created.item.cwd, 'C:\\links\\proj\\sub')
      const listed = manager.list(undefined, restrictedScope)
      assert.equal(listed.items.length, 1)
      assert.equal(listed.items[0]!.id, created.item.id)

      const sent = await manager.send({ id: created.item.id, text: 'echo ok' }, restrictedScope)
      assert.equal(sent.id, created.item.id)

      const restarted = await manager.restart({ id: created.item.id }, restrictedScope)
      assert.equal(restarted.item.generation, 2)
      const respawnCall = execCalls.find((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane'))
      assert.ok(respawnCall !== undefined)
      assert.equal(respawnCall.options?.cwd, 'D:\\Actual\\Proj\\sub')
      assert.equal(respawnCall.args[respawnCall.args.indexOf('-c') + 1], 'D:\\Actual\\Proj\\sub')

      // 2. Junction pointing outside canonical root still fails closed with 403 path_outside_workspace
      const spawnCountBeforeEscape = execCalls.filter(
        (c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'),
      ).length
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'c:/links/proj//escape/' }, restrictedScope),
        isHelmxError('path_outside_workspace', 403),
      )
      const spawnCountAfterEscape = execCalls.filter(
        (c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session'),
      ).length
      assert.equal(spawnCountAfterEscape, spawnCountBeforeEscape)
    } finally {
      await manager.stop()
    }
  })

  it('fails closed with 501 not_supported on Windows create when canonicalizePath capability is unavailable', async () => {
    const { provider, execCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      canonicalizePath: null,
      onExec: (_nodeId, command) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winnocanon' })
    await manager.start()

    try {
      await assert.rejects(
        manager.create({ nodeId: 'win-1', cwd: 'C:\\work' }),
        isHelmxError('not_supported', 501),
      )
      await assert.rejects(
        manager.create(
          { nodeId: 'win-1', cwd: 'C:\\work\\sub' },
          {
            restricted: true,
            conversationNodeId: 'win-1',
            conversationCwd: 'C:\\work',
            platform: 'win32',
          },
        ),
        isHelmxError('not_supported', 501),
      )
      assert.equal(
        execCalls.some((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')),
        false,
      )
    } finally {
      await manager.stop()
    }
  })

  it('surfaces create() startup-log diagnostics and advances backoff when control pipe exits before first metadata response, then resets backoff after a healthy control reply', async () => {
    const openTimestamps: number[] = []
    let openAttempt = 0
    let cmdSeq = 1
    const createdPipes: FakePipeHandle[] = []

    const { provider } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      readTextFileTail: async () => 'fatal: psmux control client exited token=ghp_earlyexit123456',
      redactText: (text) => text.replace(/ghp_[a-zA-Z0-9]+/g, '[REDACTED]'),
      onOpenPipe: () => {
        openAttempt += 1
        openTimestamps.push(Date.now())
        const attempt = openAttempt
        const pipe = new FakePipeHandle((cmdLine, p) => {
          if (attempt <= 2) {
            // Simulate short-lived control process dying before sending any %begin..%end response
            p.emitExited(1)
            return
          }
          const seq = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            p.pushStdout(tmuxCmdReply(seq, tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
          } else {
            p.pushStdout(tmuxCmdReply(seq, ''))
          }
        })
        createdPipes.push(pipe)
        return pipe
      },
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'winboot01',
      reconnectBackoffMs: [40, 160, 320],
    })
    await manager.start()

    try {
      // 1. First pipe opens then exits before first metadata reply -> create() runs startup-log diagnostic branch
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(openAttempt, 1)
      assert.equal(created.item.processState, 'error')
      assert.ok(created.item.errorMessage?.includes('server-startup.log:'))
      assert.ok(created.item.errorMessage?.includes('[REDACTED]'))
      assert.equal(created.item.errorMessage?.includes('ghp_earlyexit123456'), false)

      // 2. Single reconnect timer retries: attempt 2 dies pre-reply (after ~40ms), attempt 3 succeeds (after ~160ms)
      await waitForCondition(
        () => manager.list({ nodeId: 'win-1' }).items[0]?.processState === 'running',
        2_500,
      )
      assert.equal(openAttempt, 3)

      const gapAfterFirstExit = openTimestamps[1]! - openTimestamps[0]!
      const gapAfterSecondExit = openTimestamps[2]! - openTimestamps[1]!
      assert.ok(
        gapAfterSecondExit >= 120 && gapAfterSecondExit > gapAfterFirstExit,
        `expected backoff to advance across consecutive pre-reply exits (gap1=${gapAfterFirstExit}ms, gap2=${gapAfterSecondExit}ms)`,
      )

      // 3. Once attempt 3 received a valid control response, #reconnectAttempt reset to 0:
      //    a subsequent healthy pipe disconnect reconnects at the shortest interval (~40ms, not 320ms).
      const dropAt = Date.now()
      createdPipes[2]!.emitExited(0)
      await waitForCondition(() => openAttempt >= 4, 1_500)
      const gapAfterHealthyDrop = openTimestamps[3]! - dropAt
      assert.ok(
        gapAfterHealthyDrop < 130,
        `expected backoff reset after valid control reply (gap3=${gapAfterHealthyDrop}ms)`,
      )
    } finally {
      await manager.stop()
    }
  })

  it('never injects stale runtimeContext into newly constructed actors when probe invalidates during create() stamp/flush or reconcile() multi-session window', async () => {
    const UPGRADED_PSMUX_EXE = `${WIN_BIN_DIR}\\psmux-3.4.2-x64\\psmux.exe`
    const incompatiblePayload = makeWindowsProbeJson({
      candidates: [
        {
          path: 'C:\\Program Files\\psmux\\psmux.exe',
          source: 'path',
          exists: true,
          versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-01)',
          exitCode: 0,
          error: null,
        },
      ],
    })
    const upgradedPayload = makeWindowsProbeJson({
      candidates: [
        {
          path: UPGRADED_PSMUX_EXE,
          source: 'managed',
          exists: true,
          versionOutput: 'tmux 3.4.2\npsmux 3.4.2 (def5678 2026-12-22)',
          exitCode: 0,
          error: null,
        },
      ],
    })

    let probePayload = makeWindowsProbeJson()
    let holdFirstStamp = true
    let resolveDeferredStamp: (() => void) | undefined
    let holdFirstReconcileOpen = false
    let resolveDeferredReconcileOpen: (() => void) | undefined

    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const { provider, openCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      onOpenPipe: async (_nodeId, _input) => {
        if (holdFirstReconcileOpen) {
          holdFirstReconcileOpen = false
          await new Promise<void>((resolve) => {
            resolveDeferredReconcileOpen = resolve
          })
        }
        return new FakePipeHandle((cmdLine, p) => {
          if (cmdLine.startsWith('display-message')) {
            p.pushStdout(tmuxCmdReply(1, tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
          } else {
            p.pushStdout(tmuxCmdReply(1, ''))
          }
        })
      },
      onExec: async (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          return { stdout: probePayload, stderr: '', exitCode: 0 }
        }
        if ((command === WIN_PSMUX_EXE || command === UPGRADED_PSMUX_EXE) && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('set-option') && holdFirstStamp) {
          holdFirstStamp = false
          await new Promise<void>((resolve) => {
            resolveDeferredStamp = resolve
          })
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        if ((command === WIN_PSMUX_EXE || command === UPGRADED_PSMUX_EXE) && args.includes('list-sessions')) {
          const lines = sessionsDoc
            .get()
            .items.map((s) => `${s.tmuxSessionName}\t%1\t${s.ownerId}\t${s.id}\t0\t\tpwsh.exe\tpwsh`)
          return { stdout: lines.join('\n') + '\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager, identityDoc, presetsDoc, launchDoc, summaryDoc } = createTestTerminalManager(provider, {
      ownerId: 'winstamp01',
      sessionsDoc,
    })
    await manager.start()

    try {
      // 1. Start create() while healthy; pause inside set-option stamping BEFORE actor exists
      const createPromise = manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      await waitForCondition(() => resolveDeferredStamp !== undefined, 1_000)

      // 2. While create() is awaiting stamp, a refresh probe reports INCOMPATIBLE (clears cache)
      probePayload = incompatiblePayload
      const refreshed = await manager.probeNode({ nodeId: 'win-1', refresh: true })
      assert.equal(refreshed.capabilities.status, 'incompatible')

      // 3. Resume stamping & doc flush: newly constructed actor MUST stay stale and refuse old WIN_PSMUX_EXE
      resolveDeferredStamp!()
      const created = await createPromise
      assert.equal(
        openCalls.length,
        0,
        'actor created after mid-create invalidation must NOT inherit stale WIN_PSMUX_EXE or open pipe',
      )

      await assert.rejects(
        manager.send({ id: created.item.id, text: 'must-stay-blocked' }),
        isHelmxError('terminal_psmux_incompatible', 409),
      )
      assert.equal(openCalls.length, 0)

      // 4. Once an upgraded approved binary is present, send() ensures fresh context and opens UPGRADED_PSMUX_EXE
      probePayload = upgradedPayload
      await manager.send({ id: created.item.id, text: 'after-upgrade' })
      assert.equal(openCalls.length, 1)
      assert.equal(openCalls[0]!.input.command, UPGRADED_PSMUX_EXE)

      // 5. Add a second persisted session and verify reconcile() does not attach session #2 with stale context
      //    if probe invalidates while session #1's attach is in flight
      const second = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(second.deduplicated, false)
      await manager.stop()

      const { manager: reconcileManager } = createTestTerminalManager(provider, {
        identityDoc,
        sessionsDoc,
        presetsDoc,
        launchDoc,
        summaryDoc,
      })
      await reconcileManager.start()
      try {
        const opensBeforeReconcile = openCalls.length
        holdFirstReconcileOpen = true
        const reconcilePromise = reconcileManager.reconcile('win-1')
        await waitForCondition(() => resolveDeferredReconcileOpen !== undefined, 1_000)

        probePayload = incompatiblePayload
        const midReconcileRefresh = await reconcileManager.probeNode({ nodeId: 'win-1', refresh: true })
        assert.equal(midReconcileRefresh.capabilities.status, 'incompatible')

        resolveDeferredReconcileOpen!()
        await reconcilePromise

        // Session #1 had already started openPipeProcess before invalidation; session #2 MUST NOT open with stale context
        assert.equal(openCalls.length - opensBeforeReconcile, 1)
      } finally {
        await reconcileManager.stop()
      }
    } finally {
      await manager.stop()
    }
  })

  it('rejects raw trailing control characters on restricted Windows create before canonicalizePath, and marks error without startup log while never clobbering recovery during slow tail reads', async () => {
    // 1. Restricted Windows create with trailing TAB/LF/CR must fail closed BEFORE any remote canonicalizePath call
    const canonCalls: string[] = []
    const { provider: ctrlProvider, execCalls: ctrlExecCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      canonicalizePath: async (_nodeId, targetPath) => {
        canonCalls.push(targetPath)
        return `\\\\?\\${targetPath}`
      },
      onExec: (_nodeId, command) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    const { manager: ctrlManager } = createTestTerminalManager(ctrlProvider, { ownerId: 'winctrl01' })
    await ctrlManager.start()
    const restrictedScope = {
      restricted: true,
      conversationNodeId: 'win-1',
      conversationCwd: 'C:\\workspace',
      platform: 'win32' as const,
    }
    try {
      for (const badRawCwd of ['C:\\workspace\\sub\t', 'C:\\workspace\\sub\n', 'C:\\workspace\\sub\r']) {
        await assert.rejects(
          ctrlManager.create({ nodeId: 'win-1', cwd: badRawCwd }, restrictedScope),
          isHelmxError('path_outside_workspace', 403),
        )
      }
      assert.equal(canonCalls.length, 0, 'raw control chars must be rejected before canonicalizePath')
      assert.equal(
        ctrlExecCalls.some((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')),
        false,
      )
    } finally {
      await ctrlManager.stop()
    }

    // 2. Permanent first-attach failure WITHOUT server-startup.log marks processState='error' with redacted primary error (never stuck in 'starting')
    let permOpenCalls = 0
    const { provider: noLogProvider } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      readTextFileTail: async () => undefined,
      redactText: (text) => text.replace(/ghp_[a-zA-Z0-9]+/g, '[REDACTED]'),
      onOpenPipe: () => {
        permOpenCalls += 1
        throw new HelmxError('terminal_psmux_incompatible', 'psmux rejected token=ghp_nolog999', 409)
      },
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    const { manager: noLogManager } = createTestTerminalManager(noLogProvider, {
      ownerId: 'winnolog01',
      reconnectBackoffMs: [15, 30],
    })
    await noLogManager.start()
    try {
      const created = await noLogManager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      assert.equal(permOpenCalls, 1)
      assert.equal(created.item.processState, 'error')
      assert.ok(created.item.errorMessage?.includes('Failed to attach psmux control pipe:'))
      assert.ok(created.item.errorMessage?.includes('[REDACTED]'))
      assert.equal(created.item.errorMessage?.includes('ghp_nolog999'), false)
      assert.equal(created.item.errorMessage?.includes('server-startup.log:'), false)
      await new Promise<void>((r) => setTimeout(r, 60))
      assert.equal(permOpenCalls, 1, 'permanent attach error must not enter retry loop')
    } finally {
      await noLogManager.stop()
    }

    // 3. Slow readTextFileTail resolves AFTER reconnect already recovered to 'running' -> must NOT overwrite running back to error
    let slowAttempts = 0
    let resolveSlowTail: ((val: string | undefined) => void) | undefined
    const { provider: slowTailProvider } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      readTextFileTail: () =>
        new Promise<string | undefined>((resolve) => {
          resolveSlowTail = resolve
        }),
      onOpenPipe: () => {
        slowAttempts += 1
        if (slowAttempts === 1) {
          return new FakePipeHandle((_cmd, p) => {
            p.emitExited(1)
          })
        }
        return new FakePipeHandle((cmdLine, p) => {
          if (cmdLine.startsWith('display-message')) {
            p.pushStdout(tmuxCmdReply(1, tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
          } else {
            p.pushStdout(tmuxCmdReply(1, ''))
          }
        })
      },
      onExec: (_nodeId, command, args) => {
        if (command === 'powershell.exe') return { stdout: makeWindowsProbeJson(), stderr: '', exitCode: 0 }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    const { manager: slowTailManager } = createTestTerminalManager(slowTailProvider, {
      ownerId: 'winslowtail',
      reconnectBackoffMs: [20, 40],
    })
    await slowTailManager.start()
    try {
      const createPromise = slowTailManager.create({ nodeId: 'win-1', cwd: 'C:\\work' })
      await waitForCondition(() => resolveSlowTail !== undefined, 1_000)

      // Wait for reconnect retry #2 to confirm metadata and recover to 'running' while tail read is still pending
      await waitForCondition(
        () => slowAttempts >= 2 && slowTailManager.list({ nodeId: 'win-1' }).items[0]?.processState === 'running',
        1_500,
      )

      // Now resolve the slow tail read with a stale crash log -> must NOT clobber 'running' back to 'error'
      resolveSlowTail!('stale startup crash line')
      const created = await createPromise
      assert.equal(created.item.processState, 'running')
      assert.equal(created.item.errorMessage, undefined)
      const current = slowTailManager.list({ nodeId: 'win-1' }).items[0]
      assert.equal(current?.processState, 'running')
      assert.equal(current?.errorMessage, undefined)
    } finally {
      await slowTailManager.stop()
    }
  })

  it('aborts Windows restart before respawn-pane and fallback new-session when probeEpoch invalidates to incompatible mid-canonicalize or mid-respawn', async () => {
    const incompatiblePayload = makeWindowsProbeJson({
      candidates: [
        {
          path: 'C:\\Program Files\\psmux\\psmux.exe',
          source: 'path',
          exists: true,
          versionOutput: 'tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-01)',
          exitCode: 0,
          error: null,
        },
      ],
    })

    let probePayload = makeWindowsProbeJson()
    let deferNextCanonicalize = false
    let resolveDeferredCanon: ((val: string) => void) | undefined
    let deferNextRespawn = false
    let resolveDeferredRespawn: ((val: { stdout: string; stderr: string; exitCode: number }) => void) | undefined

    const { provider, execCalls } = makeFakeTmuxProvider({
      nodes: { 'win-1': { id: 'win-1', online: true, platform: 'win32' } },
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' }),
      canonicalizePath: async (_nodeId, targetPath) => {
        if (deferNextCanonicalize) {
          deferNextCanonicalize = false
          return new Promise<string>((resolve) => {
            resolveDeferredCanon = resolve
          })
        }
        return `\\\\?\\${targetPath}`
      },
      onExec: async (_nodeId, command, args) => {
        if (command === 'powershell.exe') {
          return { stdout: probePayload, stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('new-session')) {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if (command === WIN_PSMUX_EXE && args.includes('respawn-pane') && deferNextRespawn) {
          deferNextRespawn = false
          return new Promise((resolve) => {
            resolveDeferredRespawn = resolve
          })
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const { manager } = createTestTerminalManager(provider, { ownerId: 'winrst01' })
    await manager.start()

    try {
      const created = await manager.create({ nodeId: 'win-1', cwd: 'C:\\work' })

      // 1. Probe turns incompatible while restart() is awaiting canonicalizePath -> must abort BEFORE respawn-pane
      deferNextCanonicalize = true
      const restartPromise1 = manager.restart({ id: created.item.id })
      await waitForCondition(() => resolveDeferredCanon !== undefined, 1_000)

      probePayload = incompatiblePayload
      const refreshed1 = await manager.probeNode({ nodeId: 'win-1', refresh: true })
      assert.equal(refreshed1.capabilities.status, 'incompatible')

      const respawnBefore1 = execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane')).length
      const spawnBefore1 = execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length
      resolveDeferredCanon!('\\\\?\\C:\\work')

      await assert.rejects(restartPromise1, isHelmxError('terminal_psmux_incompatible', 409))
      assert.equal(
        execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('respawn-pane')).length,
        respawnBefore1,
        'must NOT execute respawn-pane with stale binary after mid-canonicalize invalidation',
      )
      assert.equal(
        execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length,
        spawnBefore1,
      )

      // 2. Restore ready probe, then invalidate to incompatible while respawn-pane is in flight and exits non-zero ->
      //    must abort BEFORE fallback new-session!
      probePayload = makeWindowsProbeJson()
      const recovered = await manager.probeNode({ nodeId: 'win-1', refresh: true })
      assert.equal(recovered.capabilities.status, 'ready')

      deferNextRespawn = true
      const restartPromise2 = manager.restart({ id: created.item.id })
      await waitForCondition(() => resolveDeferredRespawn !== undefined, 1_000)

      probePayload = incompatiblePayload
      const refreshed2 = await manager.probeNode({ nodeId: 'win-1', refresh: true })
      assert.equal(refreshed2.capabilities.status, 'incompatible')

      const spawnBefore2 = execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length
      resolveDeferredRespawn!({ stdout: '', stderr: 'can\'t find session', exitCode: 1 })

      await assert.rejects(restartPromise2, isHelmxError('terminal_psmux_incompatible', 409))
      assert.equal(
        execCalls.filter((c) => c.command === WIN_PSMUX_EXE && c.args.includes('new-session')).length,
        spawnBefore2,
        'must NOT execute fallback new-session with stale binary after mid-respawn invalidation',
      )
    } finally {
      await manager.stop()
    }
  })

  it('gaps psmux input queued behind a named-key / interrupt by psmuxNamedKeySettleMs (tmux waits nothing) and releases a pending settle on detach()/dispose()/abort', async () => {
    const SETTLE_MS = 40
    // libuv may fire a `setTimeout(ms)` up to ~1ms early, so a lower bound on a real timer keeps a 1ms grace.
    const TIMER_GRACE_MS = 1
    const assertGapAtLeastSettle = (gap: number, settleMs: number, what: string): void => {
      assert.ok(
        gap >= settleMs - TIMER_GRACE_MS,
        `${what} must wait >= ${settleMs}ms, got ${gap.toFixed(2)}ms`,
      )
    }
    interface StampedCommand {
      cmd: string
      at: number
    }
    /** One attached actor on a fresh fake control pipe that stamps every written control line. */
    const makeAttachedActor = async (
      kind: 'psmux' | 'tmux',
      settleMs: number,
    ): Promise<{ actor: TerminalActor; stamped: StampedCommand[] }> => {
      const stamped: StampedCommand[] = []
      const nodeId = kind === 'psmux' ? 'win-settle' : 'linux-settle'
      const { provider } = makeFakeTmuxProvider({
        nodes: {
          [nodeId]: { id: nodeId, online: true, platform: kind === 'psmux' ? 'win32' : 'linux' },
        },
        onOpenPipe: () => {
          let seq = 1
          return new FakePipeHandle((cmdLine, p) => {
            const s = seq++
            stamped.push({ cmd: cmdLine, at: performance.now() })
            if (cmdLine.startsWith('display-message')) {
              p.pushStdout(tmuxCmdReply(s, tmuxPaneMetaLine({ paneId: '%1', fgCmd: 'pwsh.exe' })))
              return
            }
            p.pushStdout(tmuxCmdReply(s, ''))
          })
        },
      })
      const sessionName = `term_${kind}_settle`
      const actor = new TerminalActor({
        session: {
          id: sessionName,
          nodeId,
          cwd: kind === 'psmux' ? 'C:\\work' : '/work',
          title: 'Settle',
          presetId: 'shell',
          tmuxSessionName: sessionName,
          ownerId: `owner-${kind}-settle`,
          generation: 1,
          createdAt: Date.now(),
          desiredState: 'open',
        },
        preset: BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'shell'),
        capabilities: makeNodeTmuxCapabilities(
          kind === 'psmux'
            ? { platform: 'win32', backend: 'psmux', supportsSendKeysHexUtf8: true }
            : { platform: 'linux', backend: 'tmux', supportsSubscription: true },
        ),
        ...(kind === 'psmux'
          ? { adapter: PsmuxAdapter, runtimeContext: makeWindowsRuntimeContext() }
          : { runtimeContext: { platform: 'linux', backend: 'tmux', binaryPath: 'tmux' } }),
        psmuxNamedKeySettleMs: settleMs,
        provider,
        onStateChange: () => undefined,
        onClientCountChange: () => undefined,
      })
      await actor.attach()
      return { actor, stamped }
    }
    const sendKeysOnly = (stamped: StampedCommand[]): StampedCommand[] =>
      stamped.filter((s) => s.cmd.startsWith('send-keys'))
    /**
     * `sendInput()` queues its work onto the `#inputTail` promise chain, so a send only starts waiting
     * on the settle after a microtask turn. One `setImmediate` (macrotask, no timer) lets that chain
     * drain, guaranteeing the waiter is parked inside the settle before the test aborts / disposes.
     */
    const letQueuedSendStartWaiting = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

    // --- 1. psmux: `C-c` named key then text queued back-to-back (the #90 reproduction: two WS frames, 0ms apart)
    const psmux = await makeAttachedActor('psmux', SETTLE_MS)
    try {
      const t0 = performance.now()
      await psmux.actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      await psmux.actor.sendInput({ text: 'Write-Output "AFTER_CTRLC_OK"\r', humanInteraction: true })
      const sends = sendKeysOnly(psmux.stamped)
      assert.deepEqual(
        sends.map((s) => s.cmd),
        ['send-keys -t %1 C-c', 'send-keys -t %1 -H 57 72 69 74 65 2d 4f 75 74 70 75 74 20 22 41 46 54 45 52 5f 43 54 52 4c 43 5f 4f 4b 22 0d'],
      )
      const gap = sends[1]!.at - sends[0]!.at
      assertGapAtLeastSettle(gap, SETTLE_MS, 'psmux input queued right after C-c')
      assert.ok(gap < 2_000, `psmux settle must be the short configured gap, not a stall, got ${gap.toFixed(2)}ms`)
      assert.ok(performance.now() - t0 < 2_000, 'a lone named-key send must not block on the settle itself')
      // Plain `text` + `enter: true` inside ONE send: neither is a named-key/interrupt before the Enter,
      // so the Enter follows the literal without waiting out a settle.
      psmux.stamped.length = 0
      await psmux.actor.sendInput({ text: 'echo A', enter: true, humanInteraction: true })
      const pair = sendKeysOnly(psmux.stamped)
      assert.deepEqual(
        pair.map((s) => s.cmd),
        ['send-keys -t %1 -H 65 63 68 6f 20 41', 'send-keys -t %1 Enter'],
      )
      assert.ok(pair[1]!.at - pair[0]!.at < SETTLE_MS * 10, 'literal -> Enter must not be delayed by a settle')
    } finally {
      psmux.actor.dispose()
    }

    // --- 2. psmux: raw single-byte `\x03` is the interrupt command and arms the settle as well
    const psmuxRaw = await makeAttachedActor('psmux', SETTLE_MS)
    try {
      await psmuxRaw.actor.sendInput({ text: new Uint8Array([0x03]), humanInteraction: true })
      await psmuxRaw.actor.sendInput({ text: 'echo B\r', humanInteraction: true })
      const sends = sendKeysOnly(psmuxRaw.stamped)
      assert.deepEqual(
        sends.map((s) => s.cmd),
        ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 42 0d'],
      )
      assertGapAtLeastSettle(sends[1]!.at - sends[0]!.at, SETTLE_MS, 'psmux input queued right after raw \\x03')
    } finally {
      psmuxRaw.actor.dispose()
    }

    // --- 3. psmux: `steps` mixing a named key and text inside ONE send also honours the settle
    const psmuxSteps = await makeAttachedActor('psmux', SETTLE_MS)
    try {
      await psmuxSteps.actor.sendInput({
        steps: [{ key: 'Enter' }, { text: 'echo C\r' }],
        humanInteraction: true,
      })
      const sends = sendKeysOnly(psmuxSteps.stamped)
      assert.equal(sends[0]!.cmd, 'send-keys -t %1 Enter')
      assertGapAtLeastSettle(sends[1]!.at - sends[0]!.at, SETTLE_MS, 'step named-key -> step text')
    } finally {
      psmuxSteps.actor.dispose()
    }

    // --- 4. tmux: the very same option is ignored; back-to-back input is written with no gap
    const TMUX_SETTLE_MS = 10_000
    const tmux = await makeAttachedActor('tmux', TMUX_SETTLE_MS)
    try {
      const t0 = performance.now()
      await tmux.actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      await tmux.actor.sendInput({ text: 'echo D\r', humanInteraction: true })
      assert.ok(performance.now() - t0 < 5_000, 'tmux must never wait for the psmux settle')
      const sends = sendKeysOnly(tmux.stamped)
      assert.deepEqual(sends.map((s) => s.cmd), ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 44 0d'])
      assert.ok(sends[1]!.at - sends[0]!.at < TMUX_SETTLE_MS, 'tmux named-key -> literal must be gapless')
    } finally {
      tmux.actor.dispose()
    }

    // --- 5. `psmuxNamedKeySettleMs: 0` disables the settle on psmux
    const psmuxOff = await makeAttachedActor('psmux', 0)
    try {
      await psmuxOff.actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      await psmuxOff.actor.sendInput({ text: 'echo E\r', humanInteraction: true })
      const sends = sendKeysOnly(psmuxOff.stamped)
      assert.ok(sends[1]!.at - sends[0]!.at < SETTLE_MS * 10, 'settle disabled must write the next input without a settle gap')
    } finally {
      psmuxOff.actor.dispose()
    }

    // --- 6. detach() releases a pending settle: the next queued input re-attaches and writes without
    //         sleeping out the (5s) settle that the previous pipe armed
    const LONG_SETTLE_MS = 5_000
    const psmuxDetach = await makeAttachedActor('psmux', LONG_SETTLE_MS)
    try {
      await psmuxDetach.actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const t0 = performance.now()
      psmuxDetach.actor.detach()
      await psmuxDetach.actor.sendInput({ text: 'echo F\r', humanInteraction: true })
      assert.ok(performance.now() - t0 < 2_000, 'detach() must cancel the pending settle timer')
      const sends = sendKeysOnly(psmuxDetach.stamped)
      assert.deepEqual(
        sends.map((s) => s.cmd),
        ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 46 0d'],
      )
      assert.ok(sends[1]!.at - sends[0]!.at < LONG_SETTLE_MS, 're-attached input must not wait out the released settle')
    } finally {
      psmuxDetach.actor.dispose()
    }

    // --- 7. dispose() releases a settle that is ACTIVELY being awaited: the queued send resolves as
    //         `aborted` without sleeping out the (5s) settle
    const psmuxDispose = await makeAttachedActor('psmux', LONG_SETTLE_MS)
    try {
      await psmuxDispose.actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const pending = psmuxDispose.actor.sendInput({ text: 'echo G\r', humanInteraction: true })
      await letQueuedSendStartWaiting()
      psmuxDispose.actor.dispose()
      const t0 = performance.now()
      await assert.rejects(pending, isHelmxError('aborted', 499))
      assert.ok(performance.now() - t0 < 2_000, 'dispose() must cancel the awaited settle timer')
    } finally {
      psmuxDispose.actor.dispose()
    }

    // --- 8. caller AbortSignal cancels a settle that is ACTIVELY being awaited
    const psmuxAbort = await makeAttachedActor('psmux', LONG_SETTLE_MS)
    try {
      await psmuxAbort.actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const controller = new AbortController()
      const pending = psmuxAbort.actor.sendInput({ text: 'echo H\r', signal: controller.signal })
      await letQueuedSendStartWaiting()
      controller.abort()
      const t0 = performance.now()
      await assert.rejects(pending, isHelmxError('aborted', 499))
      assert.ok(performance.now() - t0 < 2_000, 'caller abort must cancel the awaited settle')
      assert.equal(sendKeysOnly(psmuxAbort.stamped).length, 1, 'aborted input must never reach the pipe')
    } finally {
      psmuxAbort.actor.dispose()
    }

    // --- 9. A waiter aborted mid-settle must NOT un-gate the input queued behind it: the next send has to
    //         wait out the REMAINING settle measured from the original named-key, not write immediately.
    const LATCH_SETTLE_MS = 300
    const psmuxLatch = await makeAttachedActor('psmux', LATCH_SETTLE_MS)
    try {
      await psmuxLatch.actor.sendInput({ keys: ['C-c'], humanInteraction: true })
      const ctrlCmdAt = sendKeysOnly(psmuxLatch.stamped)[0]!.at
      const controller = new AbortController()
      const first = psmuxLatch.actor.sendInput({ text: 'echo I\r', signal: controller.signal })
      const second = psmuxLatch.actor.sendInput({ text: 'echo J\r' })
      await letQueuedSendStartWaiting()
      controller.abort()
      await assert.rejects(first, isHelmxError('aborted', 499))
      await second
      const sends = sendKeysOnly(psmuxLatch.stamped)
      assert.deepEqual(
        sends.map((s) => s.cmd),
        ['send-keys -t %1 C-c', 'send-keys -t %1 -H 65 63 68 6f 20 4a 0d'],
        'the aborted send must never write; the second send must still be written afterwards',
      )
      const gap = sends[1]!.at - ctrlCmdAt
      assert.ok(
        gap >= LATCH_SETTLE_MS - TIMER_GRACE_MS,
        `second send must wait out the remaining settle (${LATCH_SETTLE_MS}ms from C-c), got ${gap.toFixed(2)}ms`,
      )
      assert.ok(gap < 2_000, `second send must not stall beyond the settle, got ${gap.toFixed(2)}ms`)
    } finally {
      psmuxLatch.actor.dispose()
    }
  })
})
