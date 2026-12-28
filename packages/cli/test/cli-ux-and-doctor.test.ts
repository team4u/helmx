/**
 * CLI UX & diagnostics tests: offline status, resolveCliServiceEntry, doctor,
 * secret hygiene prompts, help overhaul & human error diagnostics, C9 fixes, hub service lifecycle.
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import {
  writeCurrentRelease,
  writeHubPidRecord,
  type ServiceExec,
  type ServiceOperationOptions,
} from '@helmx/env-io'
import { startFakeControlServer } from './launcher/fixtures.js'
import type { StdinSource } from '../src/options.js'
import { resolveCliServiceEntry, runHubServiceAction } from '../src/commands/service.js'
import {
  assertMatches,
  captureCommand,
  makeActionManifest,
  pipedStdin,
  makeCliEnv,
  openMockHubCli,
  openOfflineCli,
  runCliCaptured,
  useTempDir,
} from './helpers/cli-harness.js'

const ttySecretStdin = (secret: string, prompts: string[] = []): StdinSource => ({
  isTTY: true,
  readAll: () => Promise.reject(new Error('must not call readAll in TTY mode')),
  readSecret: async (prompt: string) => { prompts.push(prompt); return secret },
})

test('status offline, resolveCliServiceEntry, and doctor diagnostics', async (t) => {
  const dir = useTempDir(t, 'helmx-status-offline-')
  const installRoot = path.join(dir, 'hub-install')
  const dataDir = path.join(dir, 'data')
  await writeCurrentRelease(installRoot, { version: '0.2.0', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: path.join(installRoot, 'releases/0.2.0/start.mjs') } })
  const off = openOfflineCli(t, { env: { HELMX_DATA_DIR: dataDir, HELMX_HUB_INSTALL_ROOT: installRoot } })

  const human = await off.run(['status'])
  assert.equal(human.code, 1)
  assertMatches(human.out, [/hub:\s+unreachable/, /local hub:\s+not running/, /installed:\s+0\.2\.0/, /helmx start/])
  const { res: jsonRes, err } = await off.fail<{ hubUrl: string; localHub: { current: { version: string } } }>(['status'], 'hub_unreachable')
  assert.equal(jsonRes.out, '')
  assert.equal(err.details?.localHub.current.version, '0.2.0')
  await off.fail(['status', '--bogus'], 'unknown_flag')

  // resolveCliServiceEntry
  const bundlePath = path.join(dir, 'bundle', 'index.js')
  assert.equal(resolveCliServiceEntry(bundlePath), bundlePath)
  const distDir = path.join(dir, 'pkg', 'dist')
  await fsp.mkdir(path.join(distDir, 'commands'), { recursive: true })
  const distIndex = path.join(distDir, 'index.js')
  await fsp.writeFile(distIndex, '// built\n')
  const canonical = await fsp.realpath(distIndex)
  assert.equal(resolveCliServiceEntry(path.join(distDir, 'commands', 'service.js')), canonical)
  const aliasPkg = path.join(dir, 'pkg-alias')
  await fsp.symlink(path.join(dir, 'pkg'), aliasPkg, 'junction')
  assert.equal(resolveCliServiceEntry(path.join(aliasPkg, 'dist', 'commands', 'service.js')), canonical)
  assert.equal(resolveCliServiceEntry(path.join(aliasPkg, 'dist', 'index.js')), canonical)
  assert.throws(
    () => resolveCliServiceEntry(path.join(dir, 'unbuilt', 'src', 'commands', 'service.ts')),
    (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'missing_build',
  )

  // helmx doctor
  let warnMode = false
  const doc = await openMockHubCli(t, {
    'GET /api/auth/status': () => ({ body: { configured: true, authenticated: true } }),
    'GET /api/models': () => ({ body: { models: [{ provider: 'openai', modelId: 'gpt-4o', available: true }] } }),
    'GET /api/models/default': () => ({ body: { defaultModel: warnMode ? '' : 'openai/gpt-4o' } }),
    'GET /api/nodes': () => ({ body: warnMode ? [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: false }] : [{ id: 'local', kind: 'local', online: true }] }),
  }, { env: { HELMX_HUB_INSTALL_ROOT: path.join(dir, 'absent-install') } })

  const okReport = await doc.json<{ ok: boolean; checks: Array<{ id: string; status: string }> }>(['doctor'])
  assert.equal(okReport.ok, true)
  for (const id of ['hub', 'models', 'nodes']) assert.equal(okReport.checks.find((c) => c.id === id)?.status, 'ok')
  assertMatches((await doc.ok(['doctor'])).out, [/\[OK\s+\] hub:/, /all checks passed/])

  warnMode = true
  assertMatches((await doc.ok(['doctor'])).out, [/\[WARN\] models:/, /\[WARN\] nodes:.*gpu-1/])

  const down = await runCliCaptured(['doctor'], makeCliEnv('http://127.0.0.1:1', doc.dir, { HELMX_HUB_INSTALL_ROOT: path.join(dir, 'absent-install') }))
  assert.equal(down.code, 1)
  assertMatches(down.out, [/\[FAIL\] hub:/, /helmx start/])
})

test('secret hygiene, help overhaul, structured human diagnostics, and C9 behavioral fixes', async (t) => {
  // Secret prompts & piped stdin
  const sec = await openMockHubCli(t, {
    'POST /api/auth/setup': () => ({ body: { token: 'tok-setup' } }),
    'POST /api/auth/login': () => ({ body: { token: 'tok-login' } }),
    'PUT /api/credentials/openai': () => ({ body: { ok: true } }),
  })
  const prompts: string[] = []
  await sec.json(['login'], { stdin: ttySecretStdin('tty-pass-1', prompts) })
  assert.equal(prompts[0], 'Password: ')
  assert.deepEqual(sec.lastHit()?.body, { password: 'tty-pass-1' })

  await sec.json(['credentials', 'set', 'openai'], { stdin: pipedStdin('sk-from-stdin \nignored-second-line') })
  assert.deepEqual(sec.lastHit()?.body, { value: 'sk-from-stdin ' })

  const credPrompts: string[] = []
  await sec.json(['credentials', 'set', 'openai'], { stdin: ttySecretStdin('sk-from-tty', credPrompts) })
  assert.match(credPrompts[0]!, /openai/)
  assert.deepEqual(sec.lastHit()?.body, { value: 'sk-from-tty' })
  await sec.fail(['credentials', 'set', 'openai'], 'missing_required_flag', { stdin: pipedStdin('') })

  // Offline help & bare group guidance
  const off = openOfflineCli(t, { env: { HELMX_TOKEN: 'tok' } })
  const groupHelp = await off.ok(['conversations', '--help'])
  assertMatches(groupHelp.out, [/helmx conversations — subcommands:/, /conversations list/])
  assert.equal(groupHelp.err, '')

  const listHelp = await off.ok(['conversations', 'list', '--help'])
  assert.equal(listHelp.err, '')
  assert.match(listHelp.out, /^conversations list\n  List conversation summaries .* \(GET \/api\/conversations\)\n/)
  assert.deepEqual(
    listHelp.out.trimEnd().split('\n').slice(2).map((l) => l.trim().split(/\s{2,}/)[0]),
    ['--profile <string>', '--status <string>', '--tag <string>', '--owned-by <string>', '--parent <number>', '--level <string>', '--pinned[=true|false]', '--q <string>', '--fuzzy[=true|false]', '--node <string>', '--cwd <string>', '--conversation-ids <json>', '--sort <string>', '--limit <number>', '--cursor <string>', '--with-watermark[=true|false]', '--with-revision[=true|false]'],
  )
  assertMatches(listHelp.out, [
    /--owned-by <string>\s+filter by ownership \(human\|helmx\|all, default all\)/,
    /--level <string>\s+filter by hierarchy \(top\|all, default all\)/,
    /--fuzzy\[=true\|false\]\s+.*Pinyin or acronym matching.*Requires q of at most 512 characters/,
  ])

  const bareGroup = await off.run(['conversations'])
  assert.equal(bareGroup.code, 1)
  assertMatches(bareGroup.err, [/error \[unknown_command\]: missing subcommand for "helmx conversations"/, /available:.*list/])

  // Structured human error diagnostics + dynamic action help + group help single fetch
  const diag = await openMockHubCli(t, {
    'GET /api/nodes': () => ({ status: 409, body: { error: { code: 'node_offline', message: 'node gpu-1 is offline', details: { nodeId: 'gpu-1' } } } }),
  }, {
    hub: {
      defaultActions: [makeActionManifest({
        pluginId: 'builtin:demo', id: 'run', description: 'Run demo',
        inputSchema: { type: 'object', properties: { mode: { type: 'string', description: 'Execution mode', enum: ['fast', 'deep'] } }, required: ['mode'] },
        cli: { command: ['demo', 'run'] },
      })],
    },
  })
  const nodeErr = await diag.run(['nodes', 'list'])
  assert.equal(nodeErr.code, 1)
  assertMatches(nodeErr.err, [/error \[node_offline\]: node gpu-1 is offline/, /details: nodeId=gpu-1/, /hint:.*helmx-node doctor/])
  assert.match((await diag.ok(['demo', 'run', '--help'])).out, /--mode <string> \(required\)\s+Execution mode \(fast\|deep\)/)

  const hitsBefore = diag.hits.filter((h) => h.path === '/api/actions').length
  assertMatches((await diag.ok(['demo', '--help'])).out, [/helmx demo — subcommands:/, /demo run/])
  assert.equal(diag.hits.filter((h) => h.path === '/api/actions').length, hitsBefore + 1)

  // C9 behavioral fixes: ask --node, positional + --current conflict, nodes health summary column
  const c9 = await openMockHubCli(t, {
    'POST /api/conversations': () => ({ status: 201, body: { id: 12, title: 't', profileId: 'default', tags: [] } }),
    'POST /api/conversations/12/input?wait=1': () => ({ body: { status: 'completed', conversationId: 12, submissionId: 1, entryId: 2, text: 'ok' } }),
    'GET /api/nodes': () => ({
      body: [{
        id: 'gpu-1', kind: 'byom', online: true, version: '0.2.0', hostname: 'gpu-box', platform: 'linux',
        health: { collectedAt: 1, uptimeSec: 100, loadAvg: [1.25, 1.0, 0.8], memFreeBytes: 8 * 1024 ** 3, memTotalBytes: 32 * 1024 ** 3, diskFreeBytes: 100 * 1024 ** 3, diskTotalBytes: 500 * 1024 ** 3 },
      }],
    }),
  }, { env: { HELMX_CONVERSATION_ID: '7' } })

  await c9.json(['ask', 'hi', '--node', 'gpu-1'], { stdin: ttySecretStdin('') })
  assert.equal((c9.hits.find((h) => h.path === '/api/conversations')!.body as { nodeId?: string }).nodeId, 'gpu-1')
  await c9.fail(['conversations', 'get', '7', '--current'], 'conflicting_flags')
  await c9.fail(['send', '7', '--current', 'hello'], 'conflicting_flags')
  assertMatches((await c9.ok(['nodes', 'list'])).out, [/health/, /load 1\.25 \| mem 24G\/32G \| disk 400G\/500G/])
})

test('helmx service install/uninstall: detached Hub takeover, linger warnings, orphan cleanup, and Windows startWarning', async (t) => {
  const dir = useTempDir(t, 'helmx-hub-service-')
  const home = path.join(dir, 'home')
  const dataDir = path.join(dir, 'data')
  const launcherRoot = path.join(dir, 'hub-root')
  const absentRoot = path.join(dir, 'absent-hub-root')
  const lingerDir = path.join(dir, 'linger')
  const fakeEntry = path.join(dir, 'cli.js')
  await fsp.mkdir(dataDir, { recursive: true })
  await fsp.mkdir(lingerDir, { recursive: true })
  await fsp.writeFile(fakeEntry, '// cli\n')

  const env = makeCliEnv('http://127.0.0.1:3202', dataDir)
  async function service(action: Parameters<typeof runHubServiceAction>[0], serviceOptions: Partial<ServiceOperationOptions>, state?: { alive: boolean }) {
    const { ctx, read } = captureCommand({ env, json: !!state, dataDir, cwd: dir })
    const code = await runHubServiceAction(action, ctx, undefined, {
      serviceEntry: fakeEntry, serviceOptions,
      ...(state ? { launcherRoot, isAlive: () => state.alive } : action === 'status' ? {} : { launcherRoot: absentRoot }),
    })
    assert.equal(code, 0)
    return read()
  }
  const execDenyLinger: ServiceExec = {
    run: async (cmd, args) => args.includes('is-active') ? { code: 3, stdout: 'inactive', stderr: '' } : cmd === 'loginctl' ? { code: 1, stdout: '', stderr: 'Access denied' } : { code: 0, stdout: '', stderr: '' },
  }
  const linux = { platform: 'linux', serviceHome: home, execCommand: execDenyLinger } as const
  const install = { ...linux, nodePath: '/usr/bin/node', lingerDir, lingerUsername: 'alice' }

  // 1. Fresh install with disabled linger + absent launcherRoot
  const fresh = await service('install', install)
  assert.equal(await fsp.stat(absentRoot).then(() => true, () => false), false)
  assertMatches(fresh, [/linger:\s+disabled \(service will stop on SSH logout\)/, /\n\nWARNING: systemd user lingering is disabled for alice/])

  // 1b. Auto-enabled linger
  const auto = await service('install', {
    ...install, lingerUsername: 'root',
    execCommand: { run: async (_c, a) => a.includes('is-active') ? { code: 3, stdout: 'inactive', stderr: '' } : { code: 0, stdout: '', stderr: '' } },
  })
  assert.match(auto, /linger:\s+enabled \(auto-enabled\)/)
  assert.equal(auto.includes('WARNING:'), false)

  // 2. Status linger warning
  const status = await service('status', {
    ...linux, lingerDir, lingerUsername: 'alice', execCommand: { run: async () => ({ code: 0, stdout: 'active', stderr: '' }) },
  })
  assert.match(status, /warn:\s+systemd user lingering is disabled for alice/)

  // Install takes over a detached Hub and uninstall cleans up an orphan.
  for (const [action, instanceId, pid, launchId, opts] of [
    ['install', 'a1b2c3d4'.repeat(4), 999_991, 'launch-1', install],
    ['uninstall', 'e5f60718'.repeat(4), 999_992, 'launch-2', linux],
  ] as const) {
    await fsp.mkdir(launcherRoot, { recursive: true })
    const state = { alive: true, stops: 0 }
    const record = { pid, version: '0.5.0', port: 3202, startedAt: new Date().toISOString() }
    await startFakeControlServer(t, dataDir, {
      ...record, instanceId, onStop: async () => { state.stops += 1; state.alive = false },
    })
    await writeHubPidRecord(launcherRoot, { ...record, launchId, entryPath: fakeEntry, dataDir })
    const result = JSON.parse(await service(action, opts, state))
    assert.equal(result.ok, true)
    assert.equal(result.stoppedPreviousPid, pid)
    assert.equal(state.stops, 1)
    assert.equal(await fsp.stat(path.join(launcherRoot, 'hub.pid')).then(() => true, () => false), false)
  }

  // Windows startWarning
  const win = await service('install', {
    platform: 'win32', nodePath: 'C:\\Program Files\\nodejs\\node.exe', serviceHome: path.join(dir, 'win-home'),
    execCommand: { run: async (_c, a) => a.includes('/Query') ? { code: 1, stdout: '', stderr: 'not found' } : a.includes('/Run') ? { code: 1, stdout: '', stderr: 'No interactive logon session.' } : { code: 0, stdout: '', stderr: '' } },
  })
  assert.match(win, /warn:\s+service registered for logon, but immediate start failed/)
})
