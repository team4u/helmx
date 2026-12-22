/**
 * Chord Context propagation, HTTP ?wait=1 disconnect abort wiring, harness.closed / HelmxStore fatal
 * storage circuit breaker, and DiagnosticSink centralized redaction & reporting tests.
 */
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT, createContextKey, withAbortSignal, withContextValue, type Context } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import { withFileLock } from '@helmx/env-io'
import { startHub } from '@helmx/hub-http'
import { createPlatform } from '@helmx/platform'
import { HelmxError, type HelmxEventFrame, type ProviderConfig } from '@helmx/protocol'
import { assertRejectedWriteLeavesDirUnchanged, snapshotFiles } from '@helmx/test-kit/node'
import type { PlatformServices, PluginSecretStore } from '../src/platform-ports.js'
import { KernelRuntime, createDiagnosticEmitter, type KernelDiagnosticEvent } from '../src/runtime/index.js'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore } from '../src/runtime/store.js'
import { createBashTool, createEditTool, createReadTool, createWriteTool } from '../src/runtime/tools.js'
import { resolveToolTarget } from '../src/runtime/tools/tool-target.js'
import { SecretStash } from '../src/services/index.js'
import { assertRejectsCode, deferred, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { makeTestToolDeps, openTestRuntimeCtx, type FauxHandle } from './helpers/runtime-fixture.js'

const snapshotPlatformFiles = async (dir: string) =>
  Object.fromEntries(Object.entries(await snapshotFiles(dir)).filter(([f]) => /^(providers|credentials|templates)\.json$/.test(f) || f.startsWith('profiles/')))

function platformWriteEntries(k: KernelRuntime, secrets: PluginSecretStore): Array<[string, () => Promise<unknown>]> {
  const gw: ProviderConfig = { id: 'late-gw', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m'], enabled: true }
  return [
    ['providers.save', () => k.providers.save([gw])],
    ['providers.delete', () => k.providers.delete('missing-gw')],
    ['credentials.set', () => k.credentials.set('late-provider', 'sk-late')],
    ['credentials.delete', () => k.credentials.delete('missing-provider')],
    ['pluginSecrets.setPluginSecret', () => secrets.setPluginSecret('test:plugin', 'k', 'v')],
    ['pluginSecrets.deletePluginSecret', () => secrets.deletePluginSecret('test:plugin', 'k')],
    ['pluginSecrets.deletePluginSecrets', () => secrets.deletePluginSecrets('test:plugin')],
    ['profiles.ensureDefault', () => k.profiles.ensureDefault()],
    ['profiles.save', () => k.profiles.save({ id: 'late-role', name: 'Late' })],
    ['templates.save', () => k.templates.save('late', { label: 'Late', prompt: 'p' })],
    ['skills.saveCustomSkill', () => k.skills.saveCustomSkill('late-skill', { skillMd: '---\nname: late\n---\nbody\n' })],
    ['skills.deleteCustomSkill', () => k.skills.deleteCustomSkill('late-skill')],
    ['skills.ensureSkill', () => k.skills.ensureSkill({ id: 'late-managed', skillMd: '---\nname: late-managed\nmanagedByPlugin: test:plugin\n---\nbody\n', references: { 'guide.md': '# guide\n' } })],
    ['skills.reconcileManagedOwners', () => k.skills.reconcileManagedOwners(['test:plugin'])],
  ]
}

async function openWithPlatform(t: CleanupRegistrar, options: { onDiagnostic?: (e: KernelDiagnosticEvent) => void; autoResume?: boolean } = {}) {
  let platformServices!: PlatformServices
  const ctx = await openTestRuntimeCtx(t, {
    externalSkillRoots: [],
    platform: (host) => (platformServices = createPlatform(host)),
    ...options,
  })
  return { kernel: ctx.runtime, dir: ctx.dir, faux: ctx.faux, platformServices }
}

function gateNextResponse(t: CleanupRegistrar, faux: FauxHandle, replyText: string) {
  const started = deferred<void>()
  const gate = deferred<void>()
  t.onTestFinished(() => gate.resolve())
  faux.setResponses([async () => { started.resolve(); await gate.promise; return fauxAssistantMessage(replyText) }])
  return { started: started.promise, release: () => gate.resolve() }
}

function breakStorageCommit(kernel: KernelRuntime, message: string): void {
  const internals = kernel as unknown as { database: { storage: { commit: (...args: unknown[]) => Promise<unknown> } } }
  internals.database.storage.commit = async () => { throw new Error(message) }
}

async function assertGuardedWritesRejected(
  k: KernelRuntime,
  dir: string,
  secrets: PluginSecretStore,
  check: (err: unknown) => boolean,
  label: string,
  extraAsync: Array<() => Promise<unknown>>,
): Promise<void> {
  assert.throws(() => k.ownership.markOwnership(1, 'helmx'), check)
  assert.throws(() => k.asks.cancelAsk('missing'), check)
  const asyncOps: Array<() => Promise<unknown>> = [
    () => k.conversations.createConversation({}),
    () => k.asks.createAsk({ conversationId: 1, title: 't', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { f: { type: 'string', title: 'f' } } } }),
    () => k.asks.answerAsk('missing', { answers: {} }),
    () => k.triggers.dispatchTrigger({ id: 'e1', source: 's', text: 'hi', createdAt: Date.now() }),
    () => k.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'hi' }),
    () => k.nodes.issueNodeToken('node-a'),
    () => k.models.setDefaultModel('faux/m'),
    () => k.models.setDisabledModels('faux', ['m']),
    () => k.profiles.save({ id: `${label}-role`, name: label }),
    () => k.artifacts.ensureConversationDir(1),
    ...extraAsync,
  ]
  for (const fn of asyncOps) await assert.rejects(fn, check)
  for (const [entry, write] of platformWriteEntries(k, secrets)) {
    await assertRejectedWriteLeavesDirUnchanged(dir, write, check, `${label} ${entry}`)
  }
}

describe('tool layer Chord Context passthrough and structuredOutputSchema coverage', () => {
  it('read / write / edit / bash and resolveToolTarget pass execution context through to api.agent', async (t) => {
    const dir = useTempDir(t, 'helmx-tools-ctx-')
    const deps = await makeTestToolDeps(dir)
    const samplePath = join(dir, 'sample.txt')
    writeFileSync(samplePath, 'hello world\n', 'utf8')

    const TRACE_KEY = createContextKey<string>('test.traceId')
    const customCtx = withAbortSignal(new AbortController().signal, withContextValue(TRACE_KEY, 'trace-123', BACKGROUND_CONTEXT))
    const seen: Context[] = []
    const api = { conversationId: 1 as never, callId: 'call-1', async agent(ctx: Context) { seen.push(ctx); return { cwd: dir } as never } } as unknown as ToolExecutionApi
    const [readTool, writeTool, editTool, bashTool] = [createReadTool(deps), createWriteTool(deps), createEditTool(deps), createBashTool(deps)]
    for (const tool of [readTool, writeTool, editTool, bashTool]) assert.ok(tool.structuredOutputSchema)

    assert.ok(!('error' in (await resolveToolTarget(deps, api, customCtx))))
    assert.strictEqual(seen.at(-1), customCtx)
    assert.equal(seen.at(-1)?.value(TRACE_KEY), 'trace-123')
    assert.ok(!('error' in (await resolveToolTarget(deps, api))))
    assert.strictEqual(seen.at(-1), BACKGROUND_CONTEXT)

    // 必须逐个 await：edit 依赖 write 落盘后的 out.txt。并发启动时文件变更队列只保证互斥、不保证先后，
    // edit 可能先于 write 拿到锁而读到 ENOENT（CI 慢机上约四成概率复现）。
    const calls: Array<[() => Promise<{ isError?: boolean }>, boolean | undefined]> = [
      [() => readTool.execute({ path: samplePath }, api, customCtx), undefined],
      [() => writeTool.execute({ path: join(dir, 'out.txt'), content: 'alpha\n' }, api, customCtx), undefined],
      [() => editTool.execute({ path: join(dir, 'out.txt'), oldText: 'alpha', newText: 'beta' }, api, customCtx), undefined],
      [() => bashTool.execute({ command: 'echo ok' }, api, customCtx), false],
    ]
    for (const [run, expectedIsError] of calls) {
      assert.equal((await run()).isError, expectedIsError)
      assert.strictEqual(seen.at(-1), customCtx)
    }
  })
})

describe('waitForInput and HTTP ?wait=1 AbortSignal passthrough', () => {
  it('waitForInput unblocks immediately on abort without cancelling background durable turn', async (t) => {
    const { kernel, faux } = await openWithPlatform(t)
    const turn = gateNextResponse(t, faux, 'background turn completed')
    const admission = await kernel.conversations.submitInput(1, 'slow turn')
    assert.equal(admission.status, 'accepted')
    const submissionId = admission.submissionId
    await turn.started

    const ac = new AbortController()
    const waitP = kernel.conversations.waitForInput(1, submissionId, ac.signal)
    const t0 = Date.now()
    ac.abort()
    await assertRejectsCode(() => waitP, 'aborted', 499)
    assert.ok(Date.now() - t0 < 2_000)
    await assertRejectsCode(() => kernel.conversations.waitForInput(1, submissionId, ac.signal), 'aborted', 499)

    turn.release()
    assert.equal((await kernel.conversations.waitForInput(1, submissionId)).text, 'background turn completed')
  })

  it('POST /api/conversations/:id/input?wait=1 client disconnect unblocks server wait while background turn completes', async (t) => {
    const { kernel, faux } = await openWithPlatform(t)
    const hub = await startHub({ kernel, port: 0 })
    t.onTestFinished(() => hub.close())

    const { token } = await kernel.auth.setup('secret-passphrase-123')
    const turn = gateNextResponse(t, faux, 'background turn completed after HTTP disconnect')
    const waitEntered = deferred<void>()
    let waitSettledAt: number | undefined
    let waitError: unknown
    const origWait = kernel.conversations.waitForInput.bind(kernel.conversations)
    kernel.conversations.waitForInput = async (id, sid, signal) => {
      waitEntered.resolve()
      try { return await origWait(id, sid, signal) } catch (err) { waitError = err; throw err } finally { waitSettledAt = Date.now() }
    }

    const url = new URL(`${hub.url}/api/conversations/1/input?wait=1`)
    const body = JSON.stringify({ text: 'trigger wait then disconnect' })
    const req = http.request(
      { hostname: url.hostname, port: Number(url.port), path: url.pathname + url.search, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } },
      (res) => { assert.fail(`must not receive HTTP response before disconnect (status=${res.statusCode})`) },
    )
    req.on('error', () => {})
    req.end(body)

    await Promise.all([turn.started, waitEntered.promise])
    assert.equal(waitSettledAt, undefined)
    req.destroy()
    await waitFor(() => waitSettledAt !== undefined, 3_000)
    assert.ok(waitError instanceof HelmxError && waitError.code === 'aborted' && waitError.status === 499)

    turn.release()
    await kernel.conversations.waitForIdle(1)
    assert.ok((await kernel.conversations.getConversationDetail(1)).entries.some((e) => e.kind === 'pi.assistant'))
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'background turn completed after HTTP disconnect')
  })
})

describe('harness.closed, HelmxStore fatal storage circuit breaker, and DiagnosticSink', () => {
  it('normal close() leaves fatalError undefined, emits zero diagnostics/notifications, and rejects all writes', async (t) => {
    const diagnostics: KernelDiagnosticEvent[] = []
    const notifications: HelmxEventFrame[] = []
    const { kernel, dir, platformServices } = await openWithPlatform(t, { onDiagnostic: (e) => diagnostics.push(e) })
    kernel.events.subscribe((f) => { if (f.event.type === 'notification') notifications.push(f) })

    await kernel.close()
    assert.deepEqual([kernel.fatalError, diagnostics.length, notifications.length], [undefined, 0, 0])
    const isClosed = (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed'
    await assertGuardedWritesRejected(kernel, dir, platformServices.pluginSecrets, isClosed, 'closed', [
      () => kernel.nodes.removeNode('node-a'),
      () => kernel.models.setModelThinkingDefault('faux/m', 'low'),
      () => kernel.models.reloadModels(),
      () => kernel.profiles.delete('closed-role'),
      () => kernel.artifacts.deleteConversation(1),
    ])
  })

  it('harness.closed failure records redacted fatalError, emits diagnostic & notification, and rejects all writes', async (t) => {
    const diagnostics: KernelDiagnosticEvent[] = []
    const notifications: HelmxEventFrame[] = []
    const { kernel, dir, platformServices } = await openWithPlatform(t, { onDiagnostic: (e) => diagnostics.push(e) })
    kernel.events.subscribe((f) => { if (f.event.type === 'notification') notifications.push(f) })

    const secret = 'sk-harness-secret-leak-999'
    kernel.stash.addRedaction(secret)
    breakStorageCommit(kernel, `sqlite write failed: ${secret}`)
    await assert.rejects(() => kernel.conversations.createConversation({}))
    await waitFor(() => kernel.fatalError !== undefined, 3_000)

    assert.ok(kernel.fatalError instanceof HelmxError && !kernel.fatalError.message.includes(secret) && kernel.fatalError.message.includes('[REDACTED]'))
    const diag = diagnostics.find((d) => d.source === 'harness')
    assert.ok(diag && diag.level === 'error' && !diag.message.includes(secret) && !(diag.error ?? '').includes(secret))
    const note = notifications.at(-1)?.event as { level: string; body?: string } | undefined
    assert.ok(note && note.level === 'error' && !(note.body ?? '').includes(secret))

    await assertGuardedWritesRejected(kernel, dir, platformServices.pluginSecrets, (e) => e === kernel.fatalError, 'fatal', [
      () => kernel.conversations.submitInput(1, 'write request should reject'),
      () => kernel.conversations.updateConversation(1, { title: 'must fail' }),
      () => kernel.conversations.resetConversation(1),
    ])
  })

  it('fatal race: queued platform write re-checks fatal guard under file lock and never lands on disk', async (t) => {
    const { kernel, dir } = await openWithPlatform(t)
    const lockHeld = deferred<void>()
    const release = deferred<void>()
    t.onTestFinished(() => release.resolve())
    const holding = withFileLock(join(dir, 'credentials.json'), async () => { lockHeld.resolve(); await release.promise })
    await lockHeld.promise

    const pending = kernel.credentials.set('raced-provider', 'sk-raced')
    breakStorageCommit(kernel, 'sqlite write failed (fatal race)')
    await assert.rejects(() => kernel.conversations.createConversation({}))
    await waitFor(() => kernel.fatalError !== undefined, 3_000)

    const before = await snapshotPlatformFiles(dir)
    release.resolve()
    await holding
    await assert.rejects(pending, (err: unknown) => err === kernel.fatalError)
    assert.deepEqual(await snapshotPlatformFiles(dir), before)
    assert.equal(existsSync(join(dir, 'credentials.json')), false)
  })

  it('HelmxStore instance-scoped onError isolates runtimes and routes diagnostics & internal notifications', async (t) => {
    const diagA: KernelDiagnosticEvent[] = []
    const diagB: KernelDiagnosticEvent[] = []
    const { kernel: kernelA } = await openWithPlatform(t, { onDiagnostic: (e) => diagA.push(e) })
    const { kernel: kernelB } = await openWithPlatform(t, { onDiagnostic: (e) => diagB.push(e) })

    const secretA = 'sk-store-secret-aaa'
    kernelA.stash.addRedaction(secretA)
    const hostNotesA: unknown[] = []
    const hostNotesB: unknown[] = []
    kernelA.onEvent('notification', (p) => { hostNotesA.push(p) })
    kernelB.onEvent('notification', (p) => { hostNotesB.push(p) })

    const dbA = (kernelA as unknown as { database: { db: { run: (sql: string, ...p: unknown[]) => Promise<unknown> } } }).database.db
    const origRun = dbA.run.bind(dbA)
    dbA.run = (sql, ...p) => (sql.includes('INSERT INTO helmx_plugin_docs') ? Promise.reject(new Error(`injected store write failure: ${secretA}`)) : origRun(sql, ...p))

    kernelA.documentStore.set('pluginA:k', { ok: true })
    await assertRejectsCode(() => kernelA.documentStore.flush(), 'store_flush_failed')
    assert.ok(kernelA.fatalError instanceof HelmxError && !kernelA.fatalError.message.includes(secretA))
    assert.equal(kernelB.fatalError, undefined)
    assert.ok(diagA.some((d) => d.source === 'store' && !(d.error ?? '').includes(secretA)))
    assert.equal(diagB.length, 0)
    await waitFor(() => hostNotesA.length >= 1, 2_000)
    assert.equal(hostNotesB.length, 0)

    await assert.rejects(() => kernelA.conversations.submitInput(1, 'should fail'), (err: unknown) => err === kernelA.fatalError)
    assert.equal((await kernelB.conversations.createConversation({ title: 'B healthy' })).title, 'B healthy')
    await assertRejectsCode(() => kernelA.close(), 'store_flush_failed')
  })

  it('DiagnosticSink redacts, isolates throwing sinks, handles null-proto errors, and funnels standalone/runtime faults', async (t) => {
    const captured: KernelDiagnosticEvent[] = []
    const stash = new SecretStash()
    stash.addRedaction('super-secret-value')
    const emit = createDiagnosticEmitter({ sink: (e) => captured.push(e), redact: (s) => stash.redact(s) })

    emit({ level: 'warn', source: 'unit.test', message: 'alert with super-secret-value', error: new Error('boom super-secret-value'), conversationId: 42 })
    emit({ source: 'unit.nullproto', message: 'null-prototype error', error: Object.assign(Object.create(null) as Record<string, unknown>, { x: 1 }) })
    assert.equal(captured.length, 2)
    assert.deepEqual([captured[0]!.level, captured[0]!.conversationId, captured[1]!.error], ['warn', 42, '[unprintable error]'])
    assert.ok(!captured[0]!.message.includes('super-secret-value') && !(captured[0]!.error ?? '').includes('super-secret-value'))
    assert.doesNotThrow(() => createDiagnosticEmitter({ sink: () => { throw new Error('sink crashed') } })({ source: 'unit.throw', message: 'ok' }))

    const db = await openHelmxDatabase(useTempDir(t, 'helmx-standalone-store-'))
    const storeEvents: KernelDiagnosticEvent[] = []
    const store = new HelmxStore(db, { onDiagnostic: (e) => storeEvents.push(e), redact: (s) => stash.redact(s) })
    t.onTestFinished(async () => { await store.close().catch(() => {}); await db.close().catch(() => {}) })
    await store.load()
    const rawDb = (store as unknown as { db: { run: (sql: string, ...p: unknown[]) => Promise<void> } }).db
    const orig = rawDb.run.bind(rawDb)
    rawDb.run = (sql, ...p) => (sql.includes('helmx_plugin_docs') ? Promise.reject(new Error('standalone super-secret-value')) : orig(sql, ...p))
    store.putPluginDoc('p', 'k', '{"a":1}')
    await assert.rejects(() => store.flushPublic(), HelmxError)
    assert.ok(storeEvents.length === 1 && storeEvents[0]!.source === 'store' && !(storeEvents[0]!.error ?? '').includes('super-secret-value'))

    const runtimeDiags: KernelDiagnosticEvent[] = []
    const { kernel } = await openWithPlatform(t, { onDiagnostic: (e) => runtimeDiags.push(e) })
    const secret = 'sk-internal-listener-secret'
    kernel.stash.addRedaction(secret)
    kernel.onEvent('custom.fail', () => { throw new Error(`listener boom: ${secret}`) })
    await kernel.emitHostEvent('custom.fail', { ok: true }, { broadcast: false })
    await waitFor(() => runtimeDiags.some((d) => d.source === 'runtime.events'), 2_000)
    assert.ok(!(runtimeDiags.find((d) => d.source === 'runtime.events')!.error ?? '').includes(secret))
  })
})
