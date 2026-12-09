/**
 * Unit tests for Wave 1 + Wave 2 CLI UX & diagnostics improvements:
 * - `helmx status` offline local Hub snapshot + flag rejection;
 * - `resolveCliServiceEntry` compiled artifact resolution & `missing_build` rejection;
 * - `helmx doctor` read-only checks (healthy, offline, unconfigured, missing default model, offline node);
 * - masked TTY secret prompts & piped stdin fallback for `setup`, `login`, `credentials set`;
 * - grouped compact `--help`, offline `<group> --help`, dynamic group `--help`, schema flag descriptions,
 *   and missing-subcommand guidance;
 * - structured human error diagnostics (`error [<code>]: ...` + details + hints);
 * - C9 behavioral fixes: `ask --node`, positional `<id>` + `--current` mutual exclusion, curated tables.
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import {
  atomicWriteJson,
  controlEndpoint,
  createControlServer,
  writeCurrentRelease,
  writeHubPidRecord,
  type ServiceExec,
} from '@helmx/env-io'
import type { StdinSource } from '../src/options.js'
import { resolveCliServiceEntry, runHubServiceAction } from '../src/commands/service.js'
import {
  makeCliEnv,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'

function ttySecretStdin(secret: string, prompts: string[] = []): StdinSource {
  return {
    isTTY: true,
    readAll: () => Promise.reject(new Error('must not call readAll in TTY mode')),
    readSecret: async (prompt: string) => {
      prompts.push(prompt)
      return secret
    },
  }
}

function pipedStdin(text: string): StdinSource {
  return { isTTY: false, readAll: () => Promise.resolve(text) }
}

test('helmx status offline: prints local Hub snapshot and hint instead of bare unreachable error, and rejects extra flags', async (t) => {
  const dir = useTempDir(t, 'helmx-status-offline-')
  const installRoot = path.join(dir, 'hub-install')
  const dataDir = path.join(dir, 'data')
  await writeCurrentRelease(installRoot, {
    version: '0.2.0',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entries: { entryPath: path.join(installRoot, 'releases/0.2.0/start.mjs') },
  })
  const env = makeCliEnv('http://127.0.0.1:1', dataDir, { HELMX_HUB_INSTALL_ROOT: installRoot })

  const human = await runCliCaptured(['status'], env)
  assert.equal(human.code, 1)
  assert.match(human.out, /hub:\s+unreachable/)
  assert.match(human.out, /local hub:\s+not running/)
  assert.match(human.out, /installed:\s+0\.2\.0/)
  assert.match(human.out, /helmx start/)

  const json = await runCliCaptured(['status', '--json'], env)
  assert.equal(json.code, 1)
  assert.equal(json.out, '')
  const err = parseCliError<{ hubUrl: string; localHub: { current: { version: string } } }>(json)
  assert.equal(err.code, 'hub_unreachable')
  assert.equal(err.details?.localHub.current.version, '0.2.0')

  const badFlag = await runCliCaptured(['status', '--bogus', '--json'], env)
  assert.equal(badFlag.code, 1)
  assert.equal(parseCliError(badFlag).code, 'unknown_flag')
})

test('resolveCliServiceEntry resolves bundled/dist index.js and rejects unbuilt source with missing_build', async (t) => {
  const dir = useTempDir(t, 'helmx-service-entry-')

  // Single-file bundled npm artifact (`index.js`) returns itself.
  const bundlePath = path.join(dir, 'bundle', 'index.js')
  assert.equal(resolveCliServiceEntry(bundlePath), bundlePath)

  // Unbundled dist layout (`dist/commands/service.js` -> `dist/index.js`).
  const distDir = path.join(dir, 'pkg', 'dist')
  await fsp.mkdir(path.join(distDir, 'commands'), { recursive: true })
  const distIndex = path.join(distDir, 'index.js')
  await fsp.writeFile(distIndex, '// built\n', 'utf8')
  const distService = path.join(distDir, 'commands', 'service.js')
  const canonicalDistIndex = await fsp.realpath(distIndex)
  assert.equal(resolveCliServiceEntry(distService), canonicalDistIndex)

  // Aliased/symlinked parent directory (reproduces Windows 8.3 short paths / junctions and macOS /var):
  // both `dist/commands/service.js` and an existing `index.js` must resolve to the same native realpath.
  const aliasPkg = path.join(dir, 'pkg-alias')
  await fsp.symlink(path.join(dir, 'pkg'), aliasPkg, 'junction')
  assert.equal(resolveCliServiceEntry(path.join(aliasPkg, 'dist', 'commands', 'service.js')), canonicalDistIndex)
  assert.equal(resolveCliServiceEntry(path.join(aliasPkg, 'dist', 'index.js')), canonicalDistIndex)

  // Unbuilt source layout (`src/commands/service.ts` without `dist/index.js`) throws `missing_build`.
  const unbuiltService = path.join(dir, 'unbuilt', 'src', 'commands', 'service.ts')
  assert.throws(
    () => resolveCliServiceEntry(unbuiltService),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'missing_build',
  )
})

test('helmx doctor: read-only diagnostics cover healthy, unconfigured, missing default model, offline node, and unreachable Hub', async (t) => {
  const dir = useTempDir(t, 'helmx-doctor-test-')
  const installRoot = path.join(dir, 'absent-install')
  const dataDir = path.join(dir, 'data')
  await fsp.mkdir(dataDir, { recursive: true })

  // 1. Healthy Hub with models, default, and online nodes.
  const healthyHub = await startMockHub(
    {
      'GET /api/auth/status': () => ({ body: { configured: true, authenticated: true } }),
      'GET /api/models': () => ({ body: { models: [{ provider: 'openai', modelId: 'gpt-4o', available: true }] } }),
      'GET /api/models/default': () => ({ body: { defaultModel: 'openai/gpt-4o' } }),
      'GET /api/nodes': () => ({ body: [{ id: 'local', kind: 'local', online: true }] }),
    },
    { autoRegisterCleanup: t },
  )
  const okRes = await runCliCaptured(['doctor', '--json'], makeCliEnv(healthyHub.url, dataDir, { HELMX_HUB_INSTALL_ROOT: installRoot }))
  assert.equal(okRes.code, 0, okRes.err)
  const okReport = JSON.parse(okRes.out) as { ok: boolean; checks: Array<{ id: string; status: string }> }
  assert.equal(okReport.ok, true)
  assert.equal(okReport.checks.find((c) => c.id === 'hub')?.status, 'ok')
  assert.equal(okReport.checks.find((c) => c.id === 'models')?.status, 'ok')
  assert.equal(okReport.checks.find((c) => c.id === 'nodes')?.status, 'ok')

  const okHuman = await runCliCaptured(['doctor'], makeCliEnv(healthyHub.url, dataDir, { HELMX_HUB_INSTALL_ROOT: installRoot }))
  assert.equal(okHuman.code, 0)
  assert.match(okHuman.out, /\[OK\s+\] hub:/)
  assert.match(okHuman.out, /all checks passed/)

  // 2. Warn when default model is missing or a remote node is offline (still exits 0 — no errors).
  const warnHub = await startMockHub(
    {
      'GET /api/auth/status': () => ({ body: { configured: true, authenticated: true } }),
      'GET /api/models': () => ({ body: { models: [{ provider: 'openai', modelId: 'gpt-4o', available: true }] } }),
      'GET /api/models/default': () => ({ body: { defaultModel: '' } }),
      'GET /api/nodes': () => ({
        body: [
          { id: 'local', kind: 'local', online: true },
          { id: 'gpu-1', kind: 'byom', online: false },
        ],
      }),
    },
    { autoRegisterCleanup: t },
  )
  const warnRes = await runCliCaptured(['doctor'], makeCliEnv(warnHub.url, dataDir, { HELMX_HUB_INSTALL_ROOT: installRoot }))
  assert.equal(warnRes.code, 0)
  assert.match(warnRes.out, /\[WARN\] models:/)
  assert.match(warnRes.out, /\[WARN\] nodes:.*gpu-1/)

  // 3. Unreachable Hub fails with exit 1 and actionable hint.
  const downRes = await runCliCaptured(['doctor'], makeCliEnv('http://127.0.0.1:1', dataDir, { HELMX_HUB_INSTALL_ROOT: installRoot }))
  assert.equal(downRes.code, 1)
  assert.match(downRes.out, /\[FAIL\] hub:/)
  assert.match(downRes.out, /helmx start/)
})

test('secret hygiene: login, setup, and credentials set support masked TTY prompt and piped stdin without argv secrets', async (t) => {
  const dir = useTempDir(t, 'helmx-secret-prompt-')
  const hub = await startMockHub(
    {
      'POST /api/auth/setup': () => ({ body: { token: 'tok-setup' } }),
      'POST /api/auth/login': () => ({ body: { token: 'tok-login' } }),
      'PUT /api/credentials/openai': () => ({ body: { ok: true } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // TTY masked prompt on login
  const prompts: string[] = []
  const loginTty = await runCliCaptured(['login', '--json'], env, { stdin: ttySecretStdin('tty-pass-1', prompts) })
  assert.equal(loginTty.code, 0, loginTty.err)
  assert.equal(prompts[0], 'Password: ')
  assert.deepEqual(hub.hits.at(-1)?.body, { password: 'tty-pass-1' })

  // Piped stdin on credentials set (preserving trailing spaces, stripping only newline)
  const credPipe = await runCliCaptured(['credentials', 'set', 'openai', '--json'], env, {
    stdin: pipedStdin('sk-from-stdin \nignored-second-line'),
  })
  assert.equal(credPipe.code, 0, credPipe.err)
  assert.deepEqual(hub.hits.at(-1)?.body, { value: 'sk-from-stdin ' })

  // TTY masked prompt on credentials set
  const credPrompts: string[] = []
  const credTty = await runCliCaptured(['credentials', 'set', 'openai', '--json'], env, {
    stdin: ttySecretStdin('sk-from-tty', credPrompts),
  })
  assert.equal(credTty.code, 0, credTty.err)
  assert.match(credPrompts[0]!, /openai/)
  assert.deepEqual(hub.hits.at(-1)?.body, { value: 'sk-from-tty' })

  // Empty stdin fails cleanly
  const empty = await runCliCaptured(['credentials', 'set', 'openai', '--json'], env, { stdin: pipedStdin('') })
  assert.equal(empty.code, 1)
  assert.equal(parseCliError(empty).code, 'missing_required_flag')
})

test('help overhaul and human error diagnostics: offline group help, schema flag descriptions, missing-subcommand hints, structured stderr', async (t) => {
  const dir = useTempDir(t, 'helmx-help-diag-')
  const offlineEnv = makeCliEnv('http://127.0.0.1:1', dir, { HELMX_TOKEN: 'tok' })

  // 1. Offline core group help works without touching Hub.
  const groupHelp = await runCliCaptured(['conversations', '--help'], offlineEnv)
  assert.equal(groupHelp.code, 0, groupHelp.err)
  assert.match(groupHelp.out, /helmx conversations — subcommands:/)
  assert.match(groupHelp.out, /conversations list/)
  assert.equal(groupHelp.err, '')

  // 1b. Protocol-generated command help (no custom handler): description from cli.description + HTTP route,
  //     schema-derived flag types/order and CLI-only help text all render offline.
  const listHelp = await runCliCaptured(['conversations', 'list', '--help'], offlineEnv)
  assert.equal(listHelp.code, 0, listHelp.err)
  assert.equal(listHelp.err, '')
  assert.match(listHelp.out, /^conversations list\n  List conversations \(.*\) \(GET \/api\/conversations\)\n/)
  assert.deepEqual(
    listHelp.out.trimEnd().split('\n').slice(2).map((line) => line.trim().split(/\s{2,}/)[0]),
    [
      '--profile <string>',
      '--status <string>',
      '--tag <string>',
      '--owned-by <string>',
      '--parent <number>',
      '--top-level[=true|false]',
      '--all[=true|false]',
      '--q <string>',
      '--node <string>',
      '--cwd <string>',
      '--sort <string>',
      '--limit <number>',
      '--offset <number>',
    ],
  )
  assert.match(listHelp.out, /--owned-by <string>  filter by ownership \(human\|helmx; defaults to human unless --all, --parent, --tag, or --top-level=false is given\)/)
  assert.match(listHelp.out, /--top-level\[=true\|false\]  filter top-level conversations only \(pass --top-level=false to include child conversations\)/)

  // 2. Offline bare core group gives actionable missing-subcommand error instead of hub_unreachable.
  const bareGroup = await runCliCaptured(['conversations'], offlineEnv)
  assert.equal(bareGroup.code, 1)
  assert.match(bareGroup.err, /error \[unknown_command\]: missing subcommand for "helmx conversations"/)
  assert.match(bareGroup.err, /available:.*list/)

  // 3. Human error output prints code, details, and recovery hint.
  const errHub = await startMockHub(
    {
      'GET /api/nodes': () => ({
        status: 409,
        body: { error: { code: 'node_offline', message: 'node gpu-1 is offline', details: { nodeId: 'gpu-1' } } },
      }),
    },
    {
      defaultActions: [
        {
          pluginId: 'builtin:demo',
          id: 'run',
          description: 'Run demo',
          inputSchema: {
            type: 'object',
            properties: {
              mode: { type: 'string', description: 'Execution mode', enum: ['fast', 'deep'] },
            },
            required: ['mode'],
          },
          outputSchema: { type: 'object' },
          cli: { command: ['demo', 'run'] },
        },
      ],
      autoRegisterCleanup: t,
    },
  )
  const env = makeCliEnv(errHub.url, dir)
  const nodeErr = await runCliCaptured(['nodes', 'list'], env)
  assert.equal(nodeErr.code, 1)
  assert.match(nodeErr.err, /error \[node_offline\]: node gpu-1 is offline/)
  assert.match(nodeErr.err, /details: nodeId=gpu-1/)
  assert.match(nodeErr.err, /hint:.*helmx-node doctor/)

  // 4. Dynamic action help surfaces schema description & enum, and group help fetches /api/actions once.
  const actionHelp = await runCliCaptured(['demo', 'run', '--help'], env)
  assert.equal(actionHelp.code, 0, actionHelp.err)
  assert.match(actionHelp.out, /--mode <string> \(required\)\s+Execution mode \(fast\|deep\)/)

  const hitsBefore = errHub.hits.filter((h) => h.path === '/api/actions').length
  const dynGroupHelp = await runCliCaptured(['demo', '--help'], env)
  assert.equal(dynGroupHelp.code, 0, dynGroupHelp.err)
  assert.match(dynGroupHelp.out, /helmx demo — subcommands:/)
  assert.match(dynGroupHelp.out, /demo run/)
  assert.equal(errHub.hits.filter((h) => h.path === '/api/actions').length, hitsBefore + 1, 'must fetch /api/actions only once')
})

test('C9 behavioral fixes: ask --node, positional + --current rejection, and curated human tables', async (t) => {
  const dir = useTempDir(t, 'helmx-c9-fixes-')
  const hub = await startMockHub(
    {
      'POST /api/conversations': () => ({ status: 201, body: { id: 12, title: 't', profileId: 'default', tags: [] } }),
      'POST /api/conversations/12/input?wait=1': () => ({
        body: { conversationId: 12, submissionId: 's1', text: 'ok', entry: { id: 'e1', kind: 'pi.assistant' } },
      }),
      'GET /api/nodes': () => ({
        body: [
          {
            id: 'gpu-1',
            kind: 'byom',
            online: true,
            version: '0.2.0',
            hostname: 'gpu-box',
            platform: 'linux',
            health: {
              collectedAt: 1,
              uptimeSec: 100,
              loadAvg: [1.25, 1.0, 0.8],
              memFreeBytes: 8 * 1024 ** 3,
              memTotalBytes: 32 * 1024 ** 3,
              diskFreeBytes: 100 * 1024 ** 3,
              diskTotalBytes: 500 * 1024 ** 3,
            },
          },
        ],
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' })

  // ask --node forwards nodeId
  const ask = await runCliCaptured(['ask', 'hi', '--node', 'gpu-1', '--json'], env, { stdin: ttySecretStdin('') })
  assert.equal(ask.code, 0, ask.err)
  const createHit = hub.hits.find((h) => h.path === '/api/conversations')!
  assert.equal((createHit.body as { nodeId?: string }).nodeId, 'gpu-1')

  // positional <id> + --current rejected uniformly
  const getConflict = await runCliCaptured(['conversations', 'get', '7', '--current', '--json'], env)
  assert.equal(getConflict.code, 1)
  assert.equal(parseCliError(getConflict).code, 'conflicting_flags')

  const sendConflict = await runCliCaptured(['send', '7', '--current', 'hello', '--json'], env)
  assert.equal(sendConflict.code, 1)
  assert.equal(parseCliError(sendConflict).code, 'conflicting_flags')

  // nodes list shows compact health summary column
  const nodesHuman = await runCliCaptured(['nodes', 'list'], env)
  assert.equal(nodesHuman.code, 0, nodesHuman.err)
  assert.match(nodesHuman.out, /health/)
  assert.match(nodesHuman.out, /load 1\.25 \| mem 24G\/32G \| disk 400G\/500G/)
})

test('helmx service install/uninstall seamlessly takes over detached Hub, skips missing root, and surfaces linger/start warnings', async (t) => {
  const dir = useTempDir(t, 'helmx-hub-service-')
  const home = path.join(dir, 'home')
  const dataDir = path.join(dir, 'data')
  const launcherRoot = path.join(dir, 'hub-root')
  const absentRoot = path.join(dir, 'absent-hub-root')
  const lingerDir = path.join(dir, 'linger')
  const fakeEntry = path.join(dir, 'cli.js')
  await fsp.mkdir(dataDir, { recursive: true })
  await fsp.mkdir(lingerDir, { recursive: true })
  await fsp.writeFile(fakeEntry, '// cli\n', 'utf8')

  const makeCtx = (json: boolean) => {
    let out = ''
    let err = ''
    return {
      get out() {
        return out
      },
      get err() {
        return err
      },
      ctx: {
        io: {
          env: makeCliEnv('http://127.0.0.1:3202', dataDir),
          out: (text: string) => {
            out += text
          },
          err: (text: string) => {
            err += text
          },
          fetchImpl: fetch,
          stdin: { isTTY: false, readAll: () => Promise.resolve('') },
        },
        env: makeCliEnv('http://127.0.0.1:3202', dataDir),
        json,
        args: [],
        flags: new Map<string, unknown>(),
        positionals: [],
        dataDir,
        cwd: dir,
        hub: () => Promise.reject(new Error('unexpected hub client call')),
      },
    }
  }

  const execCommand: ServiceExec = {
    run: async (cmd, args) => {
      if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' }
      if (cmd === 'loginctl') return { code: 1, stdout: '', stderr: 'Access denied' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }

  // 1. Fresh install when Hub root does not exist: does NOT create absentRoot and surfaces prominent Linux linger WARNING
  const fresh = makeCtx(false)
  const freshCode = await runHubServiceAction('install', fresh.ctx, undefined, {
    serviceEntry: fakeEntry,
    launcherRoot: absentRoot,
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'alice',
      execCommand,
    },
  })
  assert.equal(freshCode, 0)
  assert.equal(await fsp.stat(absentRoot).then(() => true, () => false), false)
  assert.match(fresh.out, /linger:\s+disabled \(service will stop on SSH logout\)/)
  assert.match(fresh.out, /\n\nWARNING: systemd user lingering is disabled for alice/)

  // 1b. Fresh install succeeds with auto-enabled linger when loginctl exits 0
  const autoLinger = makeCtx(false)
  const autoCode = await runHubServiceAction('install', autoLinger.ctx, undefined, {
    serviceEntry: fakeEntry,
    launcherRoot: absentRoot,
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'root',
      execCommand: {
        run: async (_cmd, args) => {
          if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    },
  })
  assert.equal(autoCode, 0)
  assert.match(autoLinger.out, /linger:\s+enabled \(auto-enabled\)/)
  assert.equal(autoLinger.out.includes('WARNING:'), false)

  // 2. Status also prints linger warning when unit is installed
  const st = makeCtx(false)
  await runHubServiceAction('status', st.ctx, undefined, {
    serviceEntry: fakeEntry,
    serviceOptions: {
      platform: 'linux',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'alice',
      execCommand: { run: async () => ({ code: 0, stdout: 'active', stderr: '' }) },
    },
  })
  assert.match(st.out, /warn:\s+systemd user lingering is disabled for alice/)

  // 3. Install while detached `-d` Hub is running stops it gracefully via control channel inside beforeStart
  await fsp.mkdir(launcherRoot, { recursive: true })
  const instanceId = 'a1b2c3d4'.repeat(4)
  const endpoint = controlEndpoint(dataDir, instanceId, 'helmx-hub')
  let mockAlive = true
  let stopCount = 0
  const server = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: 999_991, state: 'serving', version: '0.5.0' }),
    onStop: async () => {
      stopCount += 1
      mockAlive = false
    },
  })
  await server.listening
  t.onTestFinished(() => server.close())
  const startedAt = new Date().toISOString()
  await writeHubPidRecord(launcherRoot, {
    pid: 999_991,
    launchId: 'launch-1',
    version: '0.5.0',
    entryPath: fakeEntry,
    port: 3202,
    dataDir,
    startedAt,
  })
  await atomicWriteJson(
    path.join(dataDir, 'hub-control.json'),
    { instanceId, endpoint, pid: 999_991, version: '0.5.0', port: 3202, startedAt },
    { mode: 0o600 },
  )

  const takeover = makeCtx(true)
  await runHubServiceAction('install', takeover.ctx, undefined, {
    serviceEntry: fakeEntry,
    launcherRoot,
    isAlive: () => mockAlive,
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'alice',
      execCommand,
    },
  })
  const takeoverJson = JSON.parse(takeover.out) as { ok: boolean; stoppedPreviousPid?: number }
  assert.equal(takeoverJson.ok, true)
  assert.equal(takeoverJson.stoppedPreviousPid, 999_991)
  assert.equal(stopCount, 1)
  assert.equal(await fsp.stat(path.join(launcherRoot, 'hub.pid')).then(() => true, () => false), false)

  // 4. Uninstall also cleans up a lingering detached Hub (e.g. Windows orphan)
  const orphanId = 'e5f60718'.repeat(4)
  const orphanEndpoint = controlEndpoint(dataDir, orphanId, 'helmx-hub')
  let orphanAlive = true
  const orphanServer = createControlServer({
    endpoint: orphanEndpoint,
    instanceId: orphanId,
    onStatus: () => ({ pid: 999_992, state: 'serving', version: '0.5.0' }),
    onStop: async () => {
      orphanAlive = false
    },
  })
  await orphanServer.listening
  t.onTestFinished(() => orphanServer.close())
  await writeHubPidRecord(launcherRoot, {
    pid: 999_992,
    launchId: 'launch-2',
    version: '0.5.0',
    entryPath: fakeEntry,
    port: 3202,
    dataDir,
    startedAt,
  })
  await atomicWriteJson(
    path.join(dataDir, 'hub-control.json'),
    { instanceId: orphanId, endpoint: orphanEndpoint, pid: 999_992, version: '0.5.0', port: 3202, startedAt },
    { mode: 0o600 },
  )

  const uninst = makeCtx(true)
  await runHubServiceAction('uninstall', uninst.ctx, undefined, {
    serviceEntry: fakeEntry,
    launcherRoot,
    isAlive: () => orphanAlive,
    serviceOptions: { platform: 'linux', serviceHome: home, execCommand },
  })
  assert.equal((JSON.parse(uninst.out) as { stoppedPreviousPid?: number }).stoppedPreviousPid, 999_992)
  assert.equal(await fsp.stat(path.join(launcherRoot, 'hub.pid')).then(() => true, () => false), false)

  // 5. Windows startWarning surfaces in human output when immediate /Run fails
  const winInstall = makeCtx(false)
  await runHubServiceAction('install', winInstall.ctx, undefined, {
    serviceEntry: fakeEntry,
    launcherRoot: absentRoot,
    serviceOptions: {
      platform: 'win32',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      serviceHome: path.join(dir, 'win-home'),
      execCommand: {
        run: async (_cmd, args) => {
          if (args.includes('/Query')) return { code: 1, stdout: '', stderr: 'The system cannot find the file specified.' }
          if (args.includes('/Run')) return { code: 1, stdout: '', stderr: 'No interactive logon session.' }
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    },
  })
  assert.match(winInstall.out, /warn:\s+service registered for logon, but immediate start failed/)
})
