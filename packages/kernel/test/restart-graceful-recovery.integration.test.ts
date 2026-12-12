/**
 * Integration tests for graceful Hub restart retention and tool replay recovery:
 * 1. `openHelmxDatabase` shared connection proxy & init-failure FD cleanup;
 * 2. `KernelRuntime.close()` during streaming returns GenerationTask to pending without restarts & auto-resumes;
 * 3. `replay: 'safe'` read-only tools (`read` / `read_artifact`) replay after `close()` or SIGKILL;
 * 4. `replay: 'unsafe'` mutating tool (`bash`) never replays after SIGKILL and settles as interrupted.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { isForcedKillExit, sanitizedHostEnv } from '@helmx/test-kit/node'
import { withTimeout } from '@helmx/test-kit'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { deferred, makeFauxModels, useTempDir } from './helpers.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const require = createRequire(import.meta.url)
const KERNEL_DIR = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = join(KERNEL_DIR, '..', '..')
const SEEDER_USE_DIST =
  existsSync(join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  existsSync(join(KERNEL_DIR, 'dist/index.js'))
const PI_AI_DIR = join(KERNEL_DIR, 'node_modules/@earendil-works/pi-ai')
const KERNEL_RUNTIME_SRC = pathToFileURL(
  join(KERNEL_DIR, SEEDER_USE_DIST ? 'dist/index.js' : 'src/runtime/index.ts'),
).href
const PLATFORM_SRC = pathToFileURL(
  join(KERNEL_DIR, '..', 'platform', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts'),
).href
const ENVFABRIC_SRC = pathToFileURL(
  join(KERNEL_DIR, '..', 'envfabric', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts'),
).href
const PI_AI_MODELS_URL = pathToFileURL(join(PI_AI_DIR, 'dist/models.js')).href
const PI_AI_FAUX_URL = pathToFileURL(join(PI_AI_DIR, 'dist/providers/faux.js')).href

const seederImports = () => `
import { KernelRuntime } from ${JSON.stringify(KERNEL_RUNTIME_SRC)}
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_SRC)}
import { createPlatform } from ${JSON.stringify(PLATFORM_SRC)}
import { createModels } from ${JSON.stringify(PI_AI_MODELS_URL)}
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(PI_AI_FAUX_URL)}
const dataDir = process.env.HELMX_DATA_DIR
const faux = fauxProvider()
const models = createModels()
models.setProvider(faux.provider)
`

let cachedTsxLoaderArgs: readonly string[] | undefined
function tsxDirectArgs(): readonly string[] {
  if (cachedTsxLoaderArgs === undefined) {
    cachedTsxLoaderArgs = ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href]
  }
  return cachedTsxLoaderArgs
}

async function inspectHarnessTasks(dataDir: string): Promise<
  Array<{ kind: string; conversationId: number; status: string; abortRequested: boolean; restarts: number | undefined }>
> {
  const db = await openHelmxDatabase(dataDir)
  try {
    const probe = await Harness.open(
      db.storage,
      { models: createModels(), registry: createRegistry(), readOnly: true },
      BACKGROUND_CONTEXT,
    )
    try {
      const inspection = await probe.inspect(BACKGROUND_CONTEXT)
      return inspection.tasks.map((task) => ({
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

function collectToolResultTexts(context: TranscriptContext | undefined): Array<{ text: string; isError: boolean }> {
  if (!context) return []
  const out: Array<{ text: string; isError: boolean }> = []
  for (const msg of context.messages) {
    if (msg.role !== 'toolResult') continue
    const text = msg.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
    out.push({ text, isError: msg.isError })
  }
  return out
}

async function runSeederUntilSigkill(
  seedDir: string,
  dataDir: string,
  body: string,
  waitForReady: (stdout: string) => boolean,
): Promise<void> {
  const seederPath = join(seedDir, SEEDER_USE_DIST ? 'seeder.mjs' : 'seeder.mts')
  writeFileSync(seederPath, seederImports() + body, 'utf8')
  const spawnArgs = SEEDER_USE_DIST ? [seederPath] : [...tsxDirectArgs(), seederPath]
  const child = spawn(process.execPath, spawnArgs, {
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
        if (!killedByParent && waitForReady(stdout)) {
          killedByParent = true
          child.kill('SIGKILL')
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
      child.on('close', (code, signal) => {
        if (killedByParent && isForcedKillExit({ code, signal }, { killedByParent: true })) return resolve()
        reject(
          new Error(`seeder exited unexpectedly (code=${code}, signal=${signal}): ${stdout}${stderr}`.slice(0, 2000)),
        )
      })
      child.on('error', reject)
    })
    await withTimeout(exited, 25_000, `seeder did not reach ready state within 25s: ${stdout}${stderr}`.slice(0, 2000))
  } finally {
    if (child.pid !== undefined) {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
}

test('openHelmxDatabase: storage.close() preserves shared db; init failure closes db in catch', async (t) => {
  const dir = useTempDir(t, 'helmx-sqlite-proxy-')
  const db = await openHelmxDatabase(dir)
  await db.storage.close(BACKGROUND_CONTEXT)
  const rows = await db.db.all<{ ok: number }>('SELECT 1 AS ok')
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.ok, 1)
  await db.close()

  const failDir = useTempDir(t, 'helmx-sqlite-fail-')
  const seeded = await openNodeSqliteDatabase(join(failDir, 'state.sqlite'))
  await seeded.exec('CREATE TABLE helmx_artifacts (id TEXT PRIMARY KEY);')
  await seeded.close()

  await assert.rejects(() => openHelmxDatabase(failDir))
  rmSync(join(failDir, 'state.sqlite'), { force: true })
  const recovered = await openHelmxDatabase(failDir)
  await recovered.close()
})

test('runtime.close() during streaming preserves continuity and runs prepare/start/reconcile in order', async (t) => {
  const dataDir = useTempDir(t, 'helmx-graceful-gen-')
  const runtime1 = await openTestRuntime(t, {
    dir: dataDir,
    fauxOptions: { tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } },
    autoResume: false,
  })

  const lifecycleOrder: string[] = []
  await runtime1.plugins.register({
    id: 'test:lifecycle-order',
    name: 'lifecycle order probe',
    definePlugin(ctx) {
      ctx.service({
        id: 'order-probe',
        prepare() { lifecycleOrder.push('plugin.prepare') },
        start() { lifecycleOrder.push('plugin.start') },
        reconcile() { lifecycleOrder.push('plugin.reconcile') },
        stop() {},
      })
    },
  })
  await runtime1.start()
  assert.deepEqual(lifecycleOrder, ['plugin.prepare', 'plugin.start', 'plugin.reconcile'])

  const liveTokenEmitted = deferred<void>()
  const unsubLive = runtime1.events.subscribeTransientLive((frame) => {
    if (frame.live.conversationId === 1 && frame.live.text.length > 0) liveTokenEmitted.resolve()
  })
  runtime1.__faux.setResponses([
    fauxAssistantMessage(
      'long slow streaming output text used to ensure turn stays mid-generation on graceful shutdown',
    ),
  ])
  void runtime1.conversations.submitInput(1, 'please generate a long reply').catch(() => {})
  try {
    await withTimeout(liveTokenEmitted.promise, 15_000, 'timed out waiting for transient live token')
  } finally {
    unsubLive()
  }
  assert.equal(runtime1.conversations.getConversation(1).status, 'working')
  await runtime1.close()

  const tasksAfterClose = await inspectHarnessTasks(dataDir)
  const genTask = tasksAfterClose.find((task) => task.kind === 'pi.generation' && task.conversationId === 1)
  assert.ok(genTask, `generation checkpoint missing: ${JSON.stringify(tasksAfterClose)}`)
  assert.equal(genTask.status, 'pending')
  assert.equal(genTask.abortRequested, false)
  assert.equal(genTask.restarts, undefined)

  const runtime2 = await openTestRuntime(t, { dir: dataDir, autoResume: false })
  runtime2.__faux.setResponses([fauxAssistantMessage('graceful restart continuation complete')])
  await runtime2.start()
  await runtime2.conversations.waitForIdle(1)
  assert.equal(runtime2.__faux.state.callCount, 1)
  assert.equal(runtime2.conversations.getConversation(1).status, 'done')
  assert.equal(await runtime2.conversations.getLastAssistantText(1), 'graceful restart continuation complete')
})

test('replay: safe read-only tools read and read_artifact replay automatically after runtime.close()', async (t) => {
  const dataDir = useTempDir(t, 'helmx-safe-replay-close-')
  writeFileSync(join(dataDir, 'note.txt'), 'READ_REPLAY_OK_CONTENT\n', 'utf8')

  // 1) read hits runtime.close() during phase: 'execute'
  const r1 = await openTestRuntime(t, { dir: dataDir, autoResume: true })
  const art = await r1.artifacts.writeUploaded(1, {
    name: 'report.txt',
    bytes: Buffer.from('ARTIFACT_REPLAY_OK_CONTENT\n', 'utf8'),
  })

  const origEnvForTarget = r1.envFabric.envForTarget.bind(r1.envFabric)
  const readEntered = deferred<void>()
  const gateRead = deferred<void>()
  r1.envFabric.envForTarget = ((target: Parameters<typeof origEnvForTarget>[0]) => {
    const baseEnv = origEnvForTarget(target)
    const origOpen = baseEnv.openBinaryReader.bind(baseEnv)
    return Object.assign(Object.create(baseEnv) as typeof baseEnv, {
      openBinaryReader: async (
        path: Parameters<typeof origOpen>[0],
        opts: Parameters<typeof origOpen>[1],
        ctx: Parameters<typeof origOpen>[2],
      ) => {
        if (path.endsWith('note.txt')) {
          readEntered.resolve()
          await gateRead.promise
        }
        return origOpen(path, opts, ctx)
      },
    })
  }) as typeof r1.envFabric.envForTarget

  r1.__faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall('read', { path: 'note.txt' }, { id: 'read-gate-1' })],
      { stopReason: 'toolUse' },
    ),
  ])
  void r1.conversations.submitInput(1, 'read note.txt').catch(() => {})
  await readEntered.promise
  const close1 = r1.close()
  await delay(80)
  gateRead.resolve()
  await close1

  let capturedReadContext: TranscriptContext | undefined
  const r2 = await openTestRuntime(t, { dir: dataDir, autoResume: false })
  r2.__faux.setResponses([
    (ctx) => {
      capturedReadContext = ctx
      return fauxAssistantMessage('read replay succeeded')
    },
  ])
  await r2.start()
  await r2.conversations.waitForIdle(1)
  assert.equal(await r2.conversations.getLastAssistantText(1), 'read replay succeeded')
  assert.ok(
    collectToolResultTexts(capturedReadContext).some(
      (tr) => !tr.isError && tr.text.includes('READ_REPLAY_OK_CONTENT'),
    ),
  )

  // 2) read_artifact hits r2.close() during phase: 'execute'
  const origReadSlice = r2.artifacts.readSlice.bind(r2.artifacts)
  const artEntered = deferred<void>()
  const gateReadSlice = deferred<void>()
  r2.artifacts.readSlice = (async (...args: Parameters<typeof origReadSlice>) => {
    artEntered.resolve()
    await gateReadSlice.promise
    return origReadSlice(...args)
  }) as typeof r2.artifacts.readSlice

  r2.__faux.setResponses([
    fauxAssistantMessage([fauxToolCall('read_artifact', { id: art.id })], { stopReason: 'toolUse' }),
  ])
  void r2.conversations.submitInput(1, 'read artifact').catch(() => {})
  await artEntered.promise
  const close2 = r2.close()
  await delay(80)
  gateReadSlice.resolve()
  await close2

  let capturedArtContext: TranscriptContext | undefined
  const r3 = await openTestRuntime(t, { dir: dataDir, autoResume: false })
  r3.__faux.setResponses([
    (ctx) => {
      capturedArtContext = ctx
      return fauxAssistantMessage('read_artifact replay succeeded')
    },
  ])
  await r3.start()
  await r3.conversations.waitForIdle(1)
  assert.equal(await r3.conversations.getLastAssistantText(1), 'read_artifact replay succeeded')
  assert.ok(
    collectToolResultTexts(capturedArtContext).some(
      (tr) => !tr.isError && tr.text.includes('ARTIFACT_REPLAY_OK_CONTENT'),
    ),
  )
})

test('real SIGKILL crash: read replays automatically; bash never replays and settles as interrupted', async (t) => {
  // A) read replays automatically after SIGKILL crash in child process
  const readDir = useTempDir(t, 'helmx-sigkill-read-')
  const readSeedDir = useTempDir(t, 'helmx-sigkill-read-seed-')
  writeFileSync(join(readDir, 'note.txt'), 'SIGKILL_READ_REPLAY_OK\n', 'utf8')
  await runSeederUntilSigkill(
    readSeedDir,
    readDir,
    `
faux.setResponses([fauxAssistantMessage([fauxToolCall('read', { path: 'note.txt' }, { id: 'read-sigkill-1' })], { stopReason: 'toolUse' })])
const runtime = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models, autoResume: true })
const origEnvForTarget = runtime.envFabric.envForTarget.bind(runtime.envFabric)
runtime.envFabric.envForTarget = (target) => {
  const baseEnv = origEnvForTarget(target)
  const origOpen = baseEnv.openBinaryReader.bind(baseEnv)
  return Object.assign(Object.create(baseEnv), {
    openBinaryReader: async (path, opts, ctx) => {
      if (typeof path === 'string' && path.endsWith('note.txt')) {
        process.stdout.write('READY_READ\\n')
        await new Promise(() => {})
      }
      return origOpen(path, opts, ctx)
    },
  })
}
void runtime.conversations.submitInput(1, 'read file').catch(() => {})
await new Promise(() => {})
`,
    (stdout) => stdout.includes('READY_READ'),
  )
  let readCtxAfterKill: TranscriptContext | undefined
  const { models: rm, faux: rf } = makeFauxModels()
  rf.setResponses([
    (ctx) => {
      readCtxAfterKill = ctx
      return fauxAssistantMessage('read-only replay succeeded after crash')
    },
  ])
  const readRecover = await openTestRuntime(t, { dir: readDir, models: rm, model: 'faux/faux-1', autoResume: true })
  await readRecover.conversations.waitForIdle(1)
  assert.equal(await readRecover.conversations.getLastAssistantText(1), 'read-only replay succeeded after crash')
  assert.ok(
    collectToolResultTexts(readCtxAfterKill).some((tr) => !tr.isError && tr.text.includes('SIGKILL_READ_REPLAY_OK')),
  )

  // B) bash never replays after SIGKILL crash and converges as interrupted
  const bashDir = useTempDir(t, 'helmx-sigkill-bash-')
  const bashSeedDir = useTempDir(t, 'helmx-sigkill-bash-seed-')
  const markerPath = join(bashDir, 'run_count.txt')
  await runSeederUntilSigkill(
    bashSeedDir,
    bashDir,
    `
faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'printf x >> run_count.txt; echo BASH_RUNNING; sleep 10' })], { stopReason: 'toolUse' })])
const runtime = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models, autoResume: true })
void runtime.conversations.submitInput(1, 'execute external command').catch(() => {})
const deadline = Date.now() + 15000
const { existsSync } = await import('node:fs')
const { join } = await import('node:path')
while (!existsSync(join(dataDir, 'run_count.txt')) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 40))
}
process.stdout.write('READY_BASH\\n')
await new Promise(() => {})
`,
    (stdout) => stdout.includes('READY_BASH'),
  )
  assert.equal(existsSync(markerPath), true)
  assert.equal(readFileSync(markerPath, 'utf8'), 'x')

  let bashCtxAfterKill: TranscriptContext | undefined
  const { models: bm, faux: bf } = makeFauxModels()
  bf.setResponses([
    (ctx) => {
      bashCtxAfterKill = ctx
      return fauxAssistantMessage('confirmed command interrupted without replay')
    },
  ])
  const bashRecover = await openTestRuntime(t, { dir: bashDir, models: bm, model: 'faux/faux-1', autoResume: true })
  await bashRecover.conversations.waitForIdle(1)
  assert.equal(readFileSync(markerPath, 'utf8'), 'x', 'unsafe tool bash must never replay after restart')
  assert.equal(await bashRecover.conversations.getLastAssistantText(1), 'confirmed command interrupted without replay')
  assert.ok(collectToolResultTexts(bashCtxAfterKill).some((tr) => tr.isError && /interrupted/i.test(tr.text)))
})
