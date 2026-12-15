/**
 * Integration tests for graceful Hub restart retention and tool replay recovery:
 * 1. `openHelmxDatabase` shared connection proxy & init-failure FD cleanup;
 * 2. `KernelRuntime.close()` during streaming preserves pending GenerationTask & runs prepare/start/reconcile;
 * 3. `replay: 'safe'` read-only tools (`read` / `read_artifact`) replay after `close()` or SIGKILL;
 * 4. `replay: 'unsafe'` mutating tool (`bash`) never replays after SIGKILL and settles as interrupted.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { withTimeout } from '@helmx/test-kit'
import { isForcedKillExit, sanitizedHostEnv } from '@helmx/test-kit/node'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { deferred, makeFauxModels, useTempDir, type CleanupRegistrar } from './helpers.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'
import { extractContentText } from './helpers/conv-fixture.js'

const require = createRequire(import.meta.url)
const KERNEL_DIR = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = join(KERNEL_DIR, '..', '..')
const SEEDER_USE_DIST =
  existsSync(join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  existsSync(join(KERNEL_DIR, 'dist/index.js'))
const PI_AI_DIR = join(KERNEL_DIR, 'node_modules/@earendil-works/pi-ai')
const urlOf = (p: string) => pathToFileURL(p).href
const seederPreamble = () => `
import { KernelRuntime } from ${JSON.stringify(urlOf(join(KERNEL_DIR, SEEDER_USE_DIST ? 'dist/index.js' : 'src/runtime/index.ts')))}
import { createEnvFabric } from ${JSON.stringify(urlOf(join(KERNEL_DIR, '..', 'envfabric', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')))}
import { createPlatform } from ${JSON.stringify(urlOf(join(KERNEL_DIR, '..', 'platform', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')))}
import { createModels } from ${JSON.stringify(urlOf(join(PI_AI_DIR, 'dist/models.js')))}
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(urlOf(join(PI_AI_DIR, 'dist/providers/faux.js')))}
const dataDir = process.env.HELMX_DATA_DIR
const faux = fauxProvider(), models = createModels()
models.setProvider(faux.provider)
const openSeeder = () => KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models, autoResume: true })
`

let cachedTsxArgs: readonly string[] | undefined
const tsxDirectArgs = () => (cachedTsxArgs ??= ['--require', require.resolve('tsx/preflight'), '--import', urlOf(require.resolve('tsx'))])

async function inspectHarnessTasks(dataDir: string) {
  const db = await openHelmxDatabase(dataDir)
  try {
    const probe = await Harness.open(db.storage, { models: createModels(), registry: createRegistry(), readOnly: true }, BACKGROUND_CONTEXT)
    try {
      return (await probe.inspect(BACKGROUND_CONTEXT)).tasks.map((task) => ({
        kind: task.record.kind,
        conversationId: Number(task.record.conversationId),
        status: String(task.record.state.status),
        abortRequested: task.record.abortRequested,
        restarts: task.record.restarts,
      }))
    } finally {
      await probe.close(BACKGROUND_CONTEXT).catch(() => {})
    }
  } finally {
    await db.close().catch(() => {})
  }
}

const collectToolResults = (ctx: TranscriptContext | undefined) =>
  (ctx?.messages ?? []).filter((m) => m.role === 'toolResult').map((m) => ({ text: extractContentText(m.content), isError: m.isError }))

async function reopenAndCaptureReplay(
  t: CleanupRegistrar,
  dir: string,
  replyText: string,
  autoResume: boolean,
): Promise<{ runtime: TestRuntime; results: Array<{ text: string; isError: boolean }> }> {
  let captured: TranscriptContext | undefined
  const reply = (ctx: TranscriptContext) => { captured = ctx; return fauxAssistantMessage(replyText) }
  let runtime: TestRuntime
  if (autoResume) {
    const { models, faux } = makeFauxModels()
    faux.setResponses([reply])
    runtime = await openTestRuntime(t, { dir, models, model: 'faux/faux-1', autoResume: true })
  } else {
    runtime = await openTestRuntime(t, { dir, autoResume: false })
    runtime.__faux.setResponses([reply])
    await runtime.start()
  }
  await runtime.conversations.waitForIdle(1)
  assert.equal(await runtime.conversations.getLastAssistantText(1), replyText)
  return { runtime, results: collectToolResults(captured) }
}

async function closeWhileGated(rt: TestRuntime, entered: Promise<void>, release: () => void): Promise<void> {
  await entered
  const closing = rt.close()
  await delay(80)
  release()
  await closing
}

async function runSeederUntilSigkill(seedDir: string, dataDir: string, body: string, readyToken: string): Promise<void> {
  const seederPath = join(seedDir, SEEDER_USE_DIST ? 'seeder.mjs' : 'seeder.mts')
  writeFileSync(seederPath, seederPreamble() + body, 'utf8')
  const child = spawn(process.execPath, SEEDER_USE_DIST ? [seederPath] : [...tsxDirectArgs(), seederPath], {
    cwd: KERNEL_DIR,
    env: sanitizedHostEnv({ HOME: seedDir, HELMX_DATA_DIR: dataDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    let stdout = ''
    let stderr = ''
    let killedByParent = false
    const exited = new Promise<void>((resolve, reject) => {
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
        if (!killedByParent && stdout.includes(readyToken)) { killedByParent = true; child.kill('SIGKILL') }
      })
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
      child.on('close', (code, signal) => {
        if (killedByParent && isForcedKillExit({ code, signal }, { killedByParent: true })) return resolve()
        reject(new Error(`seeder exited unexpectedly (code=${code}, signal=${signal}): ${stdout}${stderr}`.slice(0, 2000)))
      })
      child.on('error', reject)
    })
    await withTimeout(exited, 25_000, `seeder did not reach ${readyToken} within 25s: ${stdout}${stderr}`.slice(0, 2000))
  } finally {
    if (child.pid !== undefined) { try { child.kill('SIGKILL') } catch { /* exited */ } }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
}

test('openHelmxDatabase: storage.close() preserves shared db; init failure closes db in catch', async (t) => {
  const db = await openHelmxDatabase(useTempDir(t, 'helmx-sqlite-proxy-'))
  await db.storage.close(BACKGROUND_CONTEXT)
  const rows = await db.db.all<{ ok: number }>('SELECT 1 AS ok')
  assert.deepEqual([rows.length, rows[0]?.ok], [1, 1])
  await db.close()

  const failDir = useTempDir(t, 'helmx-sqlite-fail-')
  const seeded = await openNodeSqliteDatabase(join(failDir, 'state.sqlite'))
  await seeded.exec('CREATE TABLE helmx_artifacts (id TEXT PRIMARY KEY);')
  await seeded.close()
  await assert.rejects(() => openHelmxDatabase(failDir))
  rmSync(join(failDir, 'state.sqlite'), { force: true })
  await (await openHelmxDatabase(failDir)).close()
})

test('runtime.close() during streaming preserves continuity and runs prepare/start/reconcile in order', async (t) => {
  const dataDir = useTempDir(t, 'helmx-graceful-gen-')
  const r1 = await openTestRuntime(t, { dir: dataDir, fauxOptions: { tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } }, autoResume: false })
  const lifecycle: string[] = []
  await r1.plugins.register({
    id: 'test:lifecycle-order',
    definePlugin(ctx) {
      ctx.service({ id: 'order-probe', prepare: () => { lifecycle.push('plugin.prepare') }, start: () => { lifecycle.push('plugin.start') }, reconcile: () => { lifecycle.push('plugin.reconcile') }, stop: () => {} })
    },
  })
  await r1.start()
  assert.deepEqual(lifecycle, ['plugin.prepare', 'plugin.start', 'plugin.reconcile'])

  const liveEmitted = deferred<void>()
  const unsub = r1.events.subscribeTransientLive((f) => { if (f.live.conversationId === 1 && f.live.text.length > 0) liveEmitted.resolve() })
  r1.__faux.setResponses([fauxAssistantMessage('long slow streaming output text used to ensure turn stays mid-generation on graceful shutdown')])
  void r1.conversations.submitInput(1, 'please generate a long reply').catch(() => {})
  try { await withTimeout(liveEmitted.promise, 15_000, 'timed out waiting for transient live token') } finally { unsub() }
  assert.equal(r1.conversations.getConversation(1).status, 'working')
  await r1.close()

  const gen = (await inspectHarnessTasks(dataDir)).find((task) => task.kind === 'pi.generation' && task.conversationId === 1)
  assert.ok(gen && gen.status === 'pending' && gen.abortRequested === false && gen.restarts === undefined)

  const r2 = await openTestRuntime(t, { dir: dataDir, autoResume: false })
  r2.__faux.setResponses([fauxAssistantMessage('graceful restart continuation complete')])
  await r2.start()
  await r2.conversations.waitForIdle(1)
  assert.deepEqual([r2.__faux.state.callCount, r2.conversations.getConversation(1).status, await r2.conversations.getLastAssistantText(1)], [1, 'done', 'graceful restart continuation complete'])
})

test('replay: safe read-only tools read and read_artifact replay automatically after runtime.close()', async (t) => {
  const dataDir = useTempDir(t, 'helmx-safe-replay-close-')
  writeFileSync(join(dataDir, 'note.txt'), 'READ_REPLAY_OK_CONTENT\n', 'utf8')

  const r1 = await openTestRuntime(t, { dir: dataDir, autoResume: true })
  const art = await r1.artifacts.writeUploaded(1, { name: 'report.txt', bytes: Buffer.from('ARTIFACT_REPLAY_OK_CONTENT\n', 'utf8') })
  const origEnv = r1.envFabric.envForTarget.bind(r1.envFabric)
  const readEntered = deferred<void>()
  const gateRead = deferred<void>()
  r1.envFabric.envForTarget = ((target: Parameters<typeof origEnv>[0]) => {
    const base = origEnv(target)
    const origOpen = base.openBinaryReader.bind(base)
    return Object.assign(Object.create(base) as typeof base, {
      openBinaryReader: async (p: Parameters<typeof origOpen>[0], o: Parameters<typeof origOpen>[1], c: Parameters<typeof origOpen>[2]) => {
        if (p.endsWith('note.txt')) { readEntered.resolve(); await gateRead.promise }
        return origOpen(p, o, c)
      },
    })
  }) as typeof r1.envFabric.envForTarget
  r1.__faux.setResponses([fauxAssistantMessage([fauxToolCall('read', { path: 'note.txt' }, { id: 'read-gate-1' })], { stopReason: 'toolUse' })])
  void r1.conversations.submitInput(1, 'read note.txt').catch(() => {})
  await closeWhileGated(r1, readEntered.promise, () => gateRead.resolve())

  const { runtime: r2, results: readRes } = await reopenAndCaptureReplay(t, dataDir, 'read replay succeeded', false)
  assert.ok(readRes.some((tr) => !tr.isError && tr.text.includes('READ_REPLAY_OK_CONTENT')))

  const origSlice = r2.artifacts.readSlice.bind(r2.artifacts)
  const artEntered = deferred<void>()
  const gateSlice = deferred<void>()
  r2.artifacts.readSlice = (async (...args: Parameters<typeof origSlice>) => { artEntered.resolve(); await gateSlice.promise; return origSlice(...args) }) as typeof r2.artifacts.readSlice
  r2.__faux.setResponses([fauxAssistantMessage([fauxToolCall('read_artifact', { id: art.id })], { stopReason: 'toolUse' })])
  void r2.conversations.submitInput(1, 'read artifact').catch(() => {})
  await closeWhileGated(r2, artEntered.promise, () => gateSlice.resolve())

  const { results: artRes } = await reopenAndCaptureReplay(t, dataDir, 'read_artifact replay succeeded', false)
  assert.ok(artRes.some((tr) => !tr.isError && tr.text.includes('ARTIFACT_REPLAY_OK_CONTENT')))
})

test('real SIGKILL crash: read replays automatically; bash never replays and settles as interrupted', async (t) => {
  const readDir = useTempDir(t, 'helmx-sigkill-read-')
  writeFileSync(join(readDir, 'note.txt'), 'SIGKILL_READ_REPLAY_OK\n', 'utf8')
  await runSeederUntilSigkill(useTempDir(t, 'helmx-sigkill-read-seed-'), readDir, `
faux.setResponses([fauxAssistantMessage([fauxToolCall('read', { path: 'note.txt' }, { id: 'read-sigkill-1' })], { stopReason: 'toolUse' })])
const runtime = await openSeeder()
const origEnv = runtime.envFabric.envForTarget.bind(runtime.envFabric)
runtime.envFabric.envForTarget = (target) => {
  const base = origEnv(target), origOpen = base.openBinaryReader.bind(base)
  return Object.assign(Object.create(base), {
    openBinaryReader: async (p, o, c) => { if (typeof p === 'string' && p.endsWith('note.txt')) { process.stdout.write('READY_READ\\n'); await new Promise(() => {}) } return origOpen(p, o, c) },
  })
}
void runtime.conversations.submitInput(1, 'read file').catch(() => {})
await new Promise(() => {})
`, 'READY_READ')
  const { results: readResults } = await reopenAndCaptureReplay(t, readDir, 'read-only replay succeeded after crash', true)
  assert.ok(readResults.some((tr) => !tr.isError && tr.text.includes('SIGKILL_READ_REPLAY_OK')))

  const bashDir = useTempDir(t, 'helmx-sigkill-bash-')
  const markerPath = join(bashDir, 'run_count.txt')
  await runSeederUntilSigkill(useTempDir(t, 'helmx-sigkill-bash-seed-'), bashDir, `
faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'printf x >> run_count.txt; echo BASH_RUNNING; sleep 10' })], { stopReason: 'toolUse' })])
const runtime = await openSeeder()
void runtime.conversations.submitInput(1, 'execute external command').catch(() => {})
const { existsSync } = await import('node:fs'), { join } = await import('node:path')
for (const end = Date.now() + 15000; !existsSync(join(dataDir, 'run_count.txt')) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 40))
process.stdout.write('READY_BASH\\n')
await new Promise(() => {})
`, 'READY_BASH')
  assert.ok(existsSync(markerPath) && readFileSync(markerPath, 'utf8') === 'x')

  const { results: bashResults } = await reopenAndCaptureReplay(t, bashDir, 'confirmed command interrupted without replay', true)
  assert.equal(readFileSync(markerPath, 'utf8'), 'x')
  assert.ok(bashResults.some((tr) => tr.isError && /interrupted/i.test(tr.text)))
})
