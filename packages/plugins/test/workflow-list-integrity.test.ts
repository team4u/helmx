/**
 * 工作流历史列表完整性回归：Service KV/Detail 损坏检测、HTTP 500 可见性与真 CLI 非零退出。
 */
import { strict as assert } from 'node:assert'
import { afterAll, beforeAll, describe, it, test } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import { PluginHost, ProcessTokenAuthority } from '@helmx/kernel'
import { createHubHandler, type HttpEventHub, type KernelHttpTarget, startHub } from '@helmx/hub-http'
import { AccountService } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowKvStore } from '../src/workflow/runs/index.js'
import {
  assertRejectsCode, cleanupDir, deferred,
  MemoryDocStore, MemoryKvStore, MemorySessionDocStore, useTempDir,
} from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, runDetailPath, WorkflowPluginBackendStub, openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'
import { nodeInvocation, repoRoot } from './helpers/plugin-seeder.js'
import { runCli, workflowCliInvocation } from './helpers/workflow-recovery-harness.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`
const makeServiceHost = () => makeWorkflowServiceHost({ spawnAgent: async () => 'text', invokeAction: async () => { throw new Error('no actions') } })

async function runTwoSettledRuns(dataDir: string, kv: WorkflowKvStore<RunHeader>) {
  const service = new WorkflowService({ dataDir, host: makeServiceHost(), kv })
  const r1 = await service.run({ conversationId: 1, script: `${META('hist-int-1')}return 1` })
  await service.wait(r1.id)
  const r2 = await service.run({ conversationId: 1, script: `${META('hist-int-2')}return 2` })
  await service.wait(r2.id)
  return { service, ids: [r1.id, r2.id] }
}

const makeValidHeader = (over: Record<string, unknown> = {}): RunHeader => ({
  id: 'wf_aaaaaaaaaaaa', kind: 'workflow', name: 'valid', conversationId: 1,
  status: 'completed', phase: 'settled', createdAt: 1, updatedAt: 1, journalPath: '/tmp/wf_aaaaaaaaaaaa.jsonl', ...over,
}) as RunHeader

test('源码 CLI 使用工作区 tsconfig，强杀 seeder 保留调用方配置', () => {
  const customConfig = join(repoRoot, 'external-tsconfig.json')
  const env = { TSX_TSCONFIG_PATH: customConfig }
  assert.equal(workflowCliInvocation(['--help'], env, false).env.TSX_TSCONFIG_PATH, join(repoRoot, 'tsconfig.dev.json'))
  assert.equal(workflowCliInvocation(['--help'], env, true).env.TSX_TSCONFIG_PATH, customConfig)
  assert.equal(nodeInvocation('seeder.mts', [], false, env).env.TSX_TSCONFIG_PATH, customConfig)
})

describe('WorkflowService listRuns integrity', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-list-int-'))
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

  it('normal path: active + settled order, dedupe, restart survival & getRun 404', async (t) => {
    const kv = createMemoryKvStore<RunHeader>()
    const ready = [deferred(), deferred()]
    const resume = [deferred(), deferred()]
    let slot = 0
    const host = makeServiceHost()
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => { const s = slot++; ready[s]!.resolve(); await resume[s]!.promise; return realSpawn(req) }
    const service = new WorkflowService({ dataDir, host, kv })
    t.onTestFinished(async () => { for (const g of resume) g.resolve(); await service.close() })

    const older = await service.run({ conversationId: 1, script: `${META('ord-a')}return await agent("hang-a")` })
    await ready[0]!.promise
    const settled = await service.run({ conversationId: 1, script: `${META('ord-mid')}return 1` })
    await service.wait(settled.id)
    const newer = await service.run({ conversationId: 1, script: `${META('ord-b')}return await agent("hang-b")` })
    await ready[1]!.promise

    assert.deepEqual(service.listRuns().map((r) => r.id), [newer.id, settled.id, older.id])
    for (const g of resume) g.resolve()
    await Promise.all([service.wait(older.id), service.wait(newer.id)])
    assert.deepEqual(service.listRuns().map((r) => r.id), [newer.id, settled.id, older.id])

    const revived = new WorkflowService({ dataDir, host: makeServiceHost(), kv })
    assert.equal(revived.listRuns().length, 3)
    assert.throws(() => revived.getRun('wf_nosuchrun0000'), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404)
    await revived.close()
  })

  it('KV header shape violations fail as workflow_record_corrupt and block init() recovery', async () => {
    const cases: Array<[string, string, unknown, string]> = [
      ['null', 'wf_null00000001', null, 'not an object'],
      ['array', 'wf_arr000000001', [], 'not an object'],
      ['id mismatch', 'wf_expected0001', makeValidHeader({ id: 'wf_other0000001' }), 'id mismatch'],
      ['missing name', 'wf_noname000001', makeValidHeader({ id: 'wf_noname000001', name: undefined }), 'name invalid'],
      ['bad convId', 'wf_badconv00001', makeValidHeader({ id: 'wf_badconv00001', conversationId: 0 }), 'conversationId invalid'],
      ['bad status', 'wf_badstat00001', makeValidHeader({ id: 'wf_badstat00001', status: 'weird' }), 'status invalid'],
      ['bad phase', 'wf_badphase0001', makeValidHeader({ id: 'wf_badphase0001', phase: 'bogus' }), 'phase invalid'],
      ['bad createdAt', 'wf_badcat000001', makeValidHeader({ id: 'wf_badcat000001', createdAt: 'soon' }), 'createdAt invalid'],
      ['bad updatedAt', 'wf_baduat000001', makeValidHeader({ id: 'wf_baduat000001', updatedAt: null }), 'updatedAt invalid'],
      ['bad settledAt', 'wf_badsat000001', makeValidHeader({ id: 'wf_badsat000001', settledAt: -5 }), 'settledAt invalid'],
      ['bad errorCode', 'wf_badec0000001', makeValidHeader({ id: 'wf_badec0000001', errorCode: 123 }), 'errorCode invalid'],
      ['bad resumable', 'wf_badres000001', makeValidHeader({ id: 'wf_badres000001', resumable: 'yes' }), 'resumable invalid'],
      ['bad nonResumableCode', 'wf_badnrc000001', makeValidHeader({ id: 'wf_badnrc000001', nonResumableCode: 'unknown_code' }), 'nonResumableCode invalid'],
    ]
    for (const [label, key, value, want] of cases) {
      const kv = createMemoryKvStore<RunHeader>()
      kv.set(key, value as RunHeader)
      const svc = new WorkflowService({ dataDir, host: makeServiceHost(), kv })
      assert.throws(() => svc.listRuns(), (e: unknown) => e instanceof HelmxError && e.code === 'workflow_record_corrupt' && e.status === 500 && e.message.includes(want), label)
      await svc.close()
    }

    const kvInit = createMemoryKvStore<RunHeader>()
    kvInit.set('wf_corrupt_init01', { id: 'wf_corrupt_init01', status: 'bogus' } as unknown as RunHeader)
    const revived = new WorkflowService({ dataDir, host: makeServiceHost(), kv: kvInit })
    await assertRejectsCode(() => revived.init(), 'workflow_record_corrupt')
    assert.equal(kvInit.list().items.length, 1)
    await revived.close()
  })

  it('detail file corruption fails getRun while listRuns stays zero-IO; KV list() throw surfaces workflow_index_corrupt', async () => {
    const kv = createMemoryKvStore<RunHeader>()
    const { service, ids } = await runTwoSettledRuns(dataDir, kv)
    const victim = ids[0]!
    await service.close()

    for (const payload of ['garbage', '[]', JSON.stringify({ id: 'wf_someother9999' })]) {
      writeFileSync(runDetailPath(dataDir, victim), payload, 'utf8')
      const svc = new WorkflowService({ dataDir, host: makeServiceHost(), kv })
      assert.equal(svc.listRuns().length, 2)
      assert.throws(() => svc.getRun(victim), (e: unknown) => e instanceof HelmxError && e.code === 'workflow_record_corrupt')
      await svc.close()
    }

    let listCalls = 0
    const cleanSvc = new WorkflowService({ dataDir, host: makeServiceHost(), kv: { ...kv, list(opts) { listCalls++; return kv.list(opts) } } })
    assert.deepEqual(cleanSvc.listActiveRuns(), [])
    assert.equal(listCalls, 0)
    assert.equal(cleanSvc.listRuns().length, 2)
    assert.equal(listCalls, 1)
    await cleanSvc.close()

    const failSvc = new WorkflowService({ dataDir, host: makeServiceHost(), kv: { ...kv, list() { throw new Error('simulated KV read failure') } } })
    assert.throws(() => failSvc.listRuns(), (e: unknown) => e instanceof HelmxError && e.code === 'workflow_index_corrupt' && e.status === 500 && e.message.includes('simulated KV read failure'))
    assert.throws(() => failSvc.getRun(victim), (e: unknown) => e instanceof HelmxError && e.code === 'workflow_index_corrupt')
    await failSvc.close()
  })
})

class NoopEventHub implements HttpEventHub {
  openStream(): never { throw new HelmxError('not_implemented', 'unused', 501) }
}

describe('workflow listRuns failure visibility over HTTP', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-http-int-'))
  let auth: AccountService
  let token: string
  const postAction = (handler: ReturnType<typeof createHubHandler>, action: string, input: Record<string, unknown>) =>
    handler(new Request(`http://127.0.0.1/api/actions/builtin%3Aworkflow/${action}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ input }),
    }))

  beforeAll(async () => {
    auth = new AccountService(dataDir)
    const handler = createHubHandler({
      dataDir, auth, processTokens: new ProcessTokenAuthority(dataDir), events: new NoopEventHub(),
      plugins: new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: new WorkflowPluginBackendStub(), kv: new MemoryKvStore(), docs: new MemoryDocStore() }),
    } as unknown as KernelHttpTarget)
    const res = await handler(new Request('http://127.0.0.1/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'integration-test-password' }) }))
    assert.equal(res.status, 200)
    token = ((await res.json()) as { token: string }).token
  })
  afterAll(async () => { if (dataDir) await cleanupDir(dataDir) })

  it('returns 500 workflow_record_corrupt for corrupt KV row and corrupt detail file (404 kept for missing)', async (t) => {
    const kv1 = new MemoryKvStore()
    kv1.put('builtin:workflow', 'runs', 'wf_http_bad00001', JSON.stringify({ id: 'wf_http_bad00001', status: 'weird' }))
    const host1 = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir: join(dataDir, 'corrupt-kv'), host: new WorkflowPluginBackendStub(), kv: kv1, deferServices: true, docs: new MemoryDocStore(), sessionDocs: new MemorySessionDocStore() })
    t.onTestFinished(() => host1.dispose().catch(() => {}))
    await host1.register(createWorkflowPlugin())
    const h1 = createHubHandler({ dataDir, auth, events: new NoopEventHub(), plugins: host1 } as unknown as KernelHttpTarget)
    const r1 = await postAction(h1, 'runs', {})
    assert.equal(r1.status, 500)
    assert.equal(((await r1.json()) as { error: { code: string } }).error.code, 'workflow_record_corrupt')

    const pluginDir = join(dataDir, 'corrupt-detail')
    const engineDir = join(pluginDir, 'plugins', 'builtin%3Aworkflow')
    const kv2 = new MemoryKvStore()
    const victim = 'wf_http_detail01'
    kv2.put('builtin:workflow', 'runs', victim, JSON.stringify(makeValidHeader({ id: victim, journalPath: join(engineDir, 'runs', `${victim}.jsonl`) })))
    mkdirSync(join(engineDir, 'runs'), { recursive: true })
    writeFileSync(runDetailPath(engineDir, victim), '{bad-json', 'utf8')
    const host2 = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir: pluginDir, host: new WorkflowPluginBackendStub(), kv: kv2, docs: new MemoryDocStore(), sessionDocs: new MemorySessionDocStore() })
    t.onTestFinished(() => host2.dispose().catch(() => {}))
    await host2.register(createWorkflowPlugin())
    const h2 = createHubHandler({ dataDir, auth, events: new NoopEventHub(), plugins: host2 } as unknown as KernelHttpTarget)
    const r2 = await postAction(h2, 'inspect', { runId: victim })
    assert.equal(r2.status, 500)
    assert.equal(((await r2.json()) as { error: { code: string } }).error.code, 'workflow_record_corrupt')
    assert.equal((await postAction(h2, 'inspect', { runId: 'wf_nosuchrun0000' })).status, 404)
  })
})

test('CLI: helmx workflows inspect 在 detail 损坏时非零退出并显示错误码', async (t) => {
  const dataDir = useTempDir(t, 'helmx-wf-cli-int-')
  const h1 = await openWorkflowRuntime({ t, autoStart: true, dataDir })
  const conversationId = h1.kernel.conversations.listConversations()[0]!.id
  await h1.kernel.plugins.invokeAction('builtin:workflow', 'run', { script: `${META('cli-int-1')}return 1`, wait: true }, { conversationId })
  await h1.kernel.plugins.invokeAction('builtin:workflow', 'run', { script: `${META('cli-int-2')}return 2`, wait: true }, { conversationId })
  const runsList = (await h1.kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: Array<{ id: string }> }
  assert.equal(runsList.runs.length, 2)
  const victim = runsList.runs[0]!.id
  await h1.close()

  let detailFile = ''
  const locate = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === `${victim}.detail.json`) detailFile = join(dir, e.name)
      else if (e.isDirectory() && e.name !== 'cli-home') locate(join(dir, e.name))
    }
  }
  locate(dataDir)
  assert.ok(detailFile !== '')
  writeFileSync(detailFile, '{corrupt', 'utf8')

  const h2 = await openWorkflowRuntime({ t, autoStart: true, dataDir })
  const hub = await startHub({ kernel: h2.kernel as never, port: 0 })
  const procToken = h2.kernel.processTokens.createProcessToken()
  t.onTestFinished(async () => { procToken.dispose(); await hub.close().catch(() => {}) })
  const cliEnv = { ...process.env, HELMX_HUB_URL: hub.url, HELMX_DATA_DIR: join(dataDir, 'cli-home'), HELMX_TOKEN: procToken.token }

  const healthy = await runCli(['workflows', 'runs', '--json'], cliEnv)
  assert.equal(healthy.code, 0, healthy.err)
  assert.equal((JSON.parse(healthy.out) as { runs: unknown[] }).runs.length, 2)

  const broken = await runCli(['workflows', 'inspect', victim, '--json'], cliEnv)
  assert.notEqual(broken.code, 0)
  assert.ok(broken.err.includes('workflow_record_corrupt') && broken.err.includes(victim))
})
