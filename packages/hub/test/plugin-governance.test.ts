/**
 * 插件治理与故障隔离专项测试（共享 createHelmx 实例覆盖外部故障恢复与 triggers 占用，配合内存 PluginHost 治理验证）：
 * 1. 外部插件故障隔离状态机：scan/load/define/enable 失败降级为 failed、loadFailed 409 与 reload 自愈、define/enable 修复后自愈且不覆盖磁盘开关；
 * 2. 持久资产占用（inUse）与停用预检：服务自报 + 宿主通用引用探针（profile_runtime / profile_model / conversation_model）+ liveTasks 硬阻断 + builtin:triggers 占用；
 * 3. turn_settled 单插件异常隔离 vs before_turn 严格 fail-closed vs handled 短路；
 * 4. 插件配置分层溯源（sources）、不固化 default、null 重置与 required 校验。
 */
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  HelmxError,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { JsonConfigFile } from '@helmx/env-io'
import { CredentialService } from '@helmx/platform'
import { HelmxPluginConfigStore, createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  createHubTestApp,
  managementOf,
  makeConversationSummary,
  MemoryDocStore,
  useTempDir,
} from './helpers/hub-test-env.js'

function makeConversation(id: number, model = ''): ConversationSummary {
  return makeConversationSummary({ id, model })
}

interface HostFixture {
  host: PluginHost
  payloads: Array<{ type: string; payload: unknown }>
  backend: PluginHostBackend & { profileStore: Map<string, Profile>; conversationStore: ConversationSummary[] }
  close(): Promise<void>
}

function makeHostFixture(dataDir: string): HostFixture {
  const payloads: Array<{ type: string; payload: unknown }> = []
  const backend = {
    ...createPluginHostBackendFixture(),
    profileStore: new Map<string, Profile>(),
    conversationStore: [makeConversation(1)] as ConversationSummary[],
    profiles: {
      list: async () => [...backend.profileStore.values()],
      get: async (id: string) => backend.profileStore.get(id),
    },
    listConversations: () => [...backend.conversationStore],
    emitEvent: (type: string, payload: unknown) => {
      payloads.push({ type, payload })
    },
  } as HostFixture['backend']
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend,
    docs: new MemoryDocStore(),
    providers: {
      register: async () => async () => {},
      assertIdle: () => {},
    },
  })
  return {
    host,
    payloads,
    backend,
    async close() {
      await host.dispose()
    },
  }
}

function writeExternalPlugin(pluginsDir: string, dir: string, entrySource: string): string {
  const dirPath = join(pluginsDir, dir)
  mkdirSync(dirPath, { recursive: true })
  writeFileSync(join(dirPath, 'plugin.json'), JSON.stringify({ id: dir, main: 'index.mjs' }))
  writeFileSync(join(dirPath, 'index.mjs'), entrySource)
  return dirPath
}

async function rejectsCode(promise: Promise<unknown>, code: string, status?: number): Promise<HelmxError> {
  let caught: HelmxError | undefined
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof HelmxError, `expected HelmxError, got: ${String(err)}`)
    assert.equal(err.code, code)
    if (status !== undefined) assert.equal(err.status, status)
    caught = err
    return true
  })
  return caught!
}

// ---------------------------------------------------------------------------
// 1. createHelmx 端到端故障隔离、自愈恢复与 builtin:triggers inUse（共享单次 createHelmx 启动）
// ---------------------------------------------------------------------------

test('createHelmx 外部插件混合故障隔离、reload/enable 自愈恢复与 builtin:triggers 占用预检', async (t) => {
  const dataDir = join(useTempDir(t, 'helmx-gov-app-'), 'hub')
  const pluginsDir = join(dataDir, 'installed-plugins')
  mkdirSync(pluginsDir, { recursive: true })

  const PING_PLUGIN = (id: string) =>
    `export default { id: '${id}', name: '${id}', async definePlugin(ctx) {
      ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } }, handler: () => ({ ok: true }) })
    } }\n`

  // 1. 混合健康与故障目录
  writeExternalPlugin(pluginsDir, 'good-plugin', PING_PLUGIN('good-plugin'))
  mkdirSync(join(pluginsDir, 'bad-json'), { recursive: true })
  writeFileSync(join(pluginsDir, 'bad-json', 'plugin.json'), '{ broken !!')
  mkdirSync(join(pluginsDir, 'missing-entry'), { recursive: true })
  writeFileSync(join(pluginsDir, 'missing-entry', 'plugin.json'), JSON.stringify({ main: 'ghost.mjs' }))
  writeExternalPlugin(pluginsDir, 'bad-define', "export default { id: 'bad-define', name: 'define crash', definePlugin() { throw new Error('define phase crash') } }\n")

  // 2. loadFailed 占位待 reload 修复
  const fixDir = join(pluginsDir, 'fix-me')
  mkdirSync(fixDir, { recursive: true })
  writeFileSync(join(fixDir, 'plugin.json'), '{ broken')

  // 3. define 阶段失败待 enable 自愈
  const healDir = writeExternalPlugin(
    pluginsDir,
    'self-heal',
    `import { existsSync } from 'node:fs'
export default { id: 'self-heal', name: 'self-heal', async definePlugin(ctx) {
  if (existsSync(new URL('./broken.flag', import.meta.url))) throw new Error('external dependency not ready')
  ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } }, handler: () => ({ ok: true }) })
} }\n`,
  )
  writeFileSync(join(healDir, 'broken.flag'), '1')

  // 4. 持久化 pluginEnabled=true 服务启动失败（不覆盖磁盘开关）待修复自愈
  const svcFailDir = writeExternalPlugin(
    pluginsDir,
    'svc-fail',
    `import { existsSync } from 'node:fs'
export default { id: 'svc-fail', name: 'svc-fail', async definePlugin(ctx) {
  ctx.service({ id: 'daemon', start() { if (existsSync(new URL('./fail.flag', import.meta.url))) throw new Error('external service not ready') }, stop() {} })
} }\n`,
  )
  writeFileSync(join(svcFailDir, 'fail.flag'), '1')
  const configPath = join(dataDir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ pluginEnabled: { 'svc-fail': true } }))

  const { app, kernel } = await createHubTestApp({ dataDir, cwd: dataDir })
  try {
    const list = kernel.plugins.list()
    assert.ok(list.some((p) => p.id === 'builtin:mentions' && p.enabled))

    await kernel.plugins.enable('good-plugin')
    assert.deepEqual(await kernel.plugins.invokeAction('good-plugin', 'ping', {}), { ok: true })

    assert.equal(list.find((p) => p.id === 'bad-json')?.error?.code, 'plugin_manifest_invalid')
    assert.equal(list.find((p) => p.id === 'missing-entry')?.error?.code, 'plugin_entry_missing')
    const badDef = list.find((p) => p.id === 'bad-define')!
    assert.equal(badDef.status, 'failed')
    assert.equal(badDef.error?.stage, 'define')
    assert.deepEqual([badDef.hooks, badDef.actions, badDef.tools], [[], [], []])

    // loadFailed 占位直接 enable 409，修复 manifest 与源码后 reload + enable 恢复
    await rejectsCode(kernel.plugins.enable('fix-me'), 'plugin_load_failed', 409)
    writeFileSync(join(fixDir, 'index.mjs'), PING_PLUGIN('fix-me'))
    writeFileSync(join(fixDir, 'plugin.json'), JSON.stringify({ id: 'fix-me', main: 'index.mjs' }))
    const reloaded = await managementOf(kernel).reload('fix-me')
    assert.equal(reloaded.summary.status, 'disabled')
    assert.equal(reloaded.summary.error, undefined)
    await kernel.plugins.enable('fix-me')
    assert.deepEqual(await kernel.plugins.invokeAction('fix-me', 'ping', {}), { ok: true })

    // define 阶段失败修复外部条件后直接 enable 自愈为 active
    assert.equal(list.find((p) => p.id === 'self-heal')?.error?.stage, 'define')
    rmSync(join(healDir, 'broken.flag'))
    await kernel.plugins.enable('self-heal')
    const healed = kernel.plugins.list().find((p) => p.id === 'self-heal')!
    assert.equal(healed.status, 'active')
    assert.equal(healed.error, undefined)
    assert.deepEqual(await kernel.plugins.invokeAction('self-heal', 'ping', {}), { ok: true })

    // 持久化启用恢复失败保持磁盘开关原值，修复后自愈
    const svcFailed = list.find((p) => p.id === 'svc-fail')!
    assert.equal(svcFailed.status, 'failed')
    assert.equal(svcFailed.error?.stage, 'enable')
    assert.equal(
      (JSON.parse(readFileSync(configPath, 'utf8')) as { pluginEnabled: Record<string, boolean> }).pluginEnabled['svc-fail'],
      true,
    )
    rmSync(join(svcFailDir, 'fail.flag'))
    await kernel.plugins.enable('svc-fail')
    assert.equal(kernel.plugins.list().find((p) => p.id === 'svc-fail')?.status, 'active')

    // builtin:triggers inUse：仅启用态 cron 与 webhook 阻断停用，--force 放行
    const TRIGGERS = 'builtin:triggers'
    await kernel.plugins.enable(TRIGGERS)
    await kernel.plugins.disable(TRIGGERS)
    await kernel.plugins.enable(TRIGGERS)
    await kernel.plugins.invokeAction(TRIGGERS, 'cron_create', { id: 'daily', schedule: '0 9 * * *', text: 'morning report' })
    await kernel.plugins.invokeAction(TRIGGERS, 'cron_create', { id: 'off', schedule: '0 9 * * *', text: 'x', enabled: false })
    await kernel.plugins.invokeAction(TRIGGERS, 'webhook_create', { id: 'hook1', secret: 'whsec_gov' })
    const inUseErr = await rejectsCode(kernel.plugins.disable(TRIGGERS), 'plugin_in_use', 409)
    const ids = ((inUseErr.details as { usages: Array<{ kind: string; id: string }> }).usages).map((u) => `${u.kind}:${u.id}`).sort()
    assert.deepEqual(ids, ['cron_job:daily', 'webhook_endpoint:hook1'])
    await kernel.plugins.disable(TRIGGERS, { force: true })
    assert.equal(kernel.plugins.list().find((p) => p.id === TRIGGERS)?.enabled, false)
  } finally {
    await app.close().catch(() => {})
  }
})

// ---------------------------------------------------------------------------
// 2. PluginHost 治理契约：内置严格失败、手动启用失败、inUse/liveTasks 门禁与状态语义
// ---------------------------------------------------------------------------

test('PluginHost 治理：内置注册严格抛错、手动启用失败透传、inUse/引用探针/liveTasks 门禁与三态语义', async (t) => {
  const fixture = makeHostFixture(useTempDir(t, 'helmx-gov-host-'))
  t.onTestFinished(() => fixture.close())

  // 1. 内置插件注册失败严格阻断（不降级 failed）
  await rejectsCode(
    fixture.host.register({ id: 'builtin:broken', definePlugin() { throw new Error('defect') } }),
    'plugin_registration_failed',
  )
  assert.equal(fixture.host.list().some((p) => p.id === 'builtin:broken'), false)

  // 2. 手动启用外部插件失败如实上抛且列表反映 failed，修复后恢复 active
  let shouldFail = true
  await fixture.host.register(
    { id: 'ext:manual', definePlugin: (ctx) => { ctx.service({ id: 'svc', start() { if (shouldFail) throw new Error('failed to start') }, stop() {} }) } },
    { enabled: false, isolateFailure: true },
  )
  await rejectsCode(fixture.host.enable('ext:manual'), 'plugin_service_start_failed', 500)
  assert.equal(fixture.host.list().find((p) => p.id === 'ext:manual')?.status, 'failed')
  shouldFail = false
  await fixture.host.enable('ext:manual')
  assert.equal(fixture.host.list().find((p) => p.id === 'ext:manual')?.status, 'active')

  // 3. 服务自报 inUse 与异常形状防护
  let jobs = [{ id: 'j1', schedule: '0 * * * *' }]
  await fixture.host.register({
    id: 'ext:scheduler',
    definePlugin: (ctx) => {
      ctx.service({
        id: 'sched',
        start() {},
        stop() {},
        inUse: () => jobs.map((j) => ({ kind: 'cron_job', id: j.id, label: `cron job "${j.id}" (${j.schedule})` })),
      })
    },
  })
  const schedErr = await rejectsCode(fixture.host.disable('ext:scheduler'), 'plugin_in_use', 409)
  assert.deepEqual((schedErr.details as { usages: unknown }).usages, [{ kind: 'cron_job', id: 'j1', label: 'cron job "j1" (0 * * * *)' }])
  await fixture.host.disable('ext:scheduler', { force: true })
  await fixture.host.enable('ext:scheduler')
  jobs = []
  await fixture.host.disable('ext:scheduler')

  for (const [idx, bad] of (['throw', 'not-array', 'missing-label'] as const).entries()) {
    const id = `ext:bad-inuse-${idx}`
    await fixture.host.register({
      id,
      definePlugin: (ctx) => {
        ctx.service({
          id: 'svc',
          start() {},
          stop() {},
          inUse: () => {
            if (bad === 'throw') throw new Error('crash')
            if (bad === 'not-array') return 'nope' as never
            return [{ kind: 'x', id: 'y' }] as never
          },
        })
      },
    })
    const err = await rejectsCode(fixture.host.disable(id), 'plugin_in_use_check_failed', 500)
    assert.equal((err.details as { serviceId: string }).serviceId, 'svc')
  }

  // 4. 宿主通用引用探针（profile_model / conversation_model）与 liveTasks 硬阻断
  const livePanes = new Set<string>(['win-1'])
  await fixture.host.register({
    id: 'ext:runtime',
    definePlugin: (ctx) => {
      ctx.provider({
        id: 'prov-a',
        name: 'Prov A',
        auth: { apiKey: { name: 'k', resolve: async () => undefined } },
        getModels: () => [],
        stream: () => { throw new Error('no') },
        streamSimple: () => { throw new Error('no') },
      } as never)
      ctx.service({
        id: 'svc',
        start() {},
        stop() {},
        liveTasks: () => [...livePanes].map((p) => `pane:${p}`),
      })
    },
  })
  // liveTasks 硬阻断：force 也不得跳过
  await rejectsCode(fixture.host.disable('ext:runtime', { force: true }), 'plugin_has_live_tasks', 409)
  livePanes.clear()

  fixture.backend.profileStore.set('writer', { id: 'writer', name: 'write act role', model: 'prov-a/some-model' })
  fixture.backend.conversationStore.push(makeConversation(9, 'prov-a/another'))

  const refErr = await rejectsCode(fixture.host.disable('ext:runtime'), 'plugin_in_use', 409)
  const usages = (refErr.details as { usages: Array<{ kind: string; id: string; label: string }> }).usages
  assert.deepEqual(usages.map((u) => `${u.kind}:${u.id}`).sort(), ['conversation_model:9', 'profile_model:writer'])
  await fixture.host.disable('ext:runtime', { force: true })

  // 5. PluginSummary active / disabled / failed 与重注册清空错误
  await fixture.host.register({ id: 'ext:dead', definePlugin() { throw new Error('hang') } }, { isolateFailure: true })
  assert.equal(fixture.host.list().find((p) => p.id === 'ext:dead')?.status, 'failed')
  await fixture.host.unregister('ext:dead')
  await fixture.host.register({ id: 'ext:dead', definePlugin: () => {} }, { enabled: false, isolateFailure: true })
  const revived = fixture.host.list().find((p) => p.id === 'ext:dead')!
  assert.equal(revived.status, 'disabled')
  assert.equal(revived.error, undefined)
})

// ---------------------------------------------------------------------------
// 3. turn_settled 单插件异常隔离 vs before_turn 严格 fail-closed
// ---------------------------------------------------------------------------

test('Hook 隔离契约：turn_settled 隔离单插件抛错/坏返回并保留最新合法载荷，before_turn 严格 fail-closed，handled 正常短路', async (t) => {
  const f1 = makeHostFixture(useTempDir(t, 'helmx-gov-hook1-'))
  t.onTestFinished(() => f1.close())

  const seen: Array<{ outcome: string; error?: string }> = []
  await f1.host.register({ id: 'broken-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => { throw new Error('boom in settler') }, { priority: 10 }) } })
  await f1.host.register({ id: 'bad-action-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => ({ action: 'block', reason: 'nope' }) as never, { priority: 5 }) } })
  await f1.host.register({ id: 'transform-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled((p) => ({ action: 'transform', value: { ...p, error: 'transformed-note' } }), { priority: 3 }) } })
  await f1.host.register({ id: 'break-transform', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => ({ action: 'transform', value: { broken: true } as never }), { priority: 2 }) } })
  await f1.host.register({ id: 'good-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled((p) => { seen.push({ outcome: p.outcome, error: p.error }); return { action: 'continue' } }) } })
  await f1.host.register({ id: 'strict:before', definePlugin: (ctx) => { ctx.hook.onBeforeTurn(() => { throw new Error('before_turn crash') }) } })

  await rejectsCode(
    f1.host.runHook('before_turn', { conversation: makeConversation(1), inputs: [], tools: [], sections: [], messages: [] }),
    'hook_execution_failed',
    500,
  )

  const settled = await f1.host.runHook('turn_settled', { conversation: makeConversation(1), inputs: [], outcome: 'failed', settledAt: 100 })
  assert.equal(settled.action, 'transform')
  assert.deepEqual(seen, [{ outcome: 'failed', error: 'transformed-note' }])
  const warnings = f1.payloads.filter((e) => e.type === 'notification').map((e) => e.payload as { level: string; title: string })
  assert.equal(warnings.length, 3)

  // handled 短路与非法初始载荷直接报错
  const f2 = makeHostFixture(useTempDir(t, 'helmx-gov-hook2-'))
  t.onTestFinished(() => f2.close())
  let downstreamRan = false
  await f2.host.register({ id: 'handled:settle', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => ({ action: 'handled', result: { settled: true } }), { priority: 10 }) } })
  await f2.host.register({ id: 'after:settle', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => { downstreamRan = true; return { action: 'continue' } }) } })
  assert.deepEqual(
    await f2.host.runHook('turn_settled', { conversation: makeConversation(1), inputs: [], outcome: 'completed', settledAt: 1 }),
    { action: 'handled', result: { settled: true } },
  )
  assert.equal(downstreamRan, false)
  await rejectsCode(
    f2.host.runHook('turn_settled', { conversation: makeConversation(1), inputs: [], outcome: 'weird' as never, settledAt: 1 }),
    'invalid_hook_result',
  )
})

// ---------------------------------------------------------------------------
// 4. 插件配置分层溯源、不固化 default、null 重置与 required 校验
// ---------------------------------------------------------------------------

test('插件配置分层：磁盘不固化 default、sources 三态溯源、null 重置删除磁盘与机密桶、required 与未知字段校验', async (t) => {
  const dataDir = useTempDir(t, 'helmx-gov-cfg-')
  const credentialsDir = join(dataDir, 'cred')
  mkdirSync(credentialsDir, { recursive: true })
  const store = new HelmxPluginConfigStore({
    config: new JsonConfigFile(join(dataDir, 'config.json')),
    secrets: new CredentialService(credentialsDir),
  })
  await store.load()
  const base = makeHostFixture(dataDir)
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: base.backend,
    docs: new MemoryDocStore(),
    config: store,
  })
  t.onTestFinished(async () => {
    await host.dispose()
    await base.close()
  })

  await host.register({
    id: 'ext:cfg',
    definePlugin: (ctx) => {
      ctx.configSchema({
        endpoint: { type: 'string', label: 'end point', default: 'http://127.0.0.1:3425' },
        timeout: { type: 'number', label: 'timeout', default: 5000 },
        apiKey: { type: 'string', label: 'secret key', secret: true },
      })
    },
  })

  assert.deepEqual(host.getConfig('ext:cfg'), { endpoint: 'http://127.0.0.1:3425', timeout: 5000 })
  assert.deepEqual(host.getConfigSources('ext:cfg'), { endpoint: 'default', timeout: 'default', apiKey: 'unset' })

  await host.setConfig('ext:cfg', { timeout: 8000, apiKey: 'sk-123' })
  assert.deepEqual(
    (JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as { plugins?: Record<string, unknown> }).plugins?.['ext:cfg'],
    { timeout: 8000 },
  )
  assert.deepEqual(host.getConfig('ext:cfg'), { endpoint: 'http://127.0.0.1:3425', timeout: 8000, apiKey: 'sk-123' })
  assert.deepEqual(host.getConfigSources('ext:cfg'), { endpoint: 'default', timeout: 'configured', apiKey: 'configured' })

  // null 重置两个字段：磁盘配置桶与机密桶均被清理
  await host.setConfig('ext:cfg', { timeout: null, apiKey: null })
  assert.equal((JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as { plugins?: Record<string, unknown> }).plugins?.['ext:cfg'], undefined)
  assert.equal(
    (JSON.parse(readFileSync(join(credentialsDir, 'credentials.json'), 'utf8')) as { pluginSecrets?: Record<string, unknown> }).pluginSecrets?.['ext:cfg'],
    undefined,
  )
  assert.equal(host.getConfig('ext:cfg').timeout, 5000)
  assert.deepEqual(host.getConfigSources('ext:cfg'), { endpoint: 'default', timeout: 'default', apiKey: 'unset' })

  await rejectsCode(host.setConfig('ext:cfg', { unknown: null }), 'validation_error', 400)
  assert.deepEqual(host.getConfig('ext:unknown'), {})

  // required 字段缺失/清空/类型与未知字段校验
  const reqSchema = { token: { type: 'string' as const, required: true }, optional: { type: 'string' as const } }
  await rejectsCode(store.set('ext:req', {}, reqSchema), 'validation_error', 400)
  await store.set('ext:req', { token: 't1' }, reqSchema)
  assert.equal(store.get('ext:req').token, 't1')
  await rejectsCode(store.set('ext:req', { token: null }, reqSchema), 'validation_error', 400)
  await rejectsCode(store.set('ext:req', { nope: 'x' }, reqSchema), 'validation_error', 400)
  await rejectsCode(store.set('ext:req', { token: 42 }, reqSchema), 'validation_error', 400)
})

test('createHelmx 全部 22 个内置插件的只读契约投影完整暴露 presentationMetaSchema', async (t) => {
  const dataDir = useTempDir(t, 'helmx-hub-manifests-')
  const { app, kernel } = await createHubTestApp({ dataDir, cwd: dataDir })
  try {
    const initial = kernel.plugins.listManifests()
    assert.equal(initial.length, 22)
    assert.ok(initial.every((m) => m.id.startsWith('builtin:') && m.status === 'active'))

    const wfManifest = kernel.plugins.getManifest('builtin:workflow')
    assert.ok(wfManifest.tools.some((tool) => tool.name === 'subagent' && tool.presentationMetaSchema !== undefined))
    assert.ok(wfManifest.tools.some((tool) => tool.name === 'SubagentWorkflow' && tool.presentationMetaSchema !== undefined))

    const swarmManifest = kernel.plugins.getManifest('builtin:swarm')
    assert.equal(swarmManifest.tools.length, 11)
    assert.ok(swarmManifest.tools.every((tool) => tool.sourceKind === 'action' && tool.presentationMetaSchema !== undefined))
    assert.equal(swarmManifest.actions.find((a) => a.id === 'complete_board_members')?.visibility, 'ui')

    const wtManifest = kernel.plugins.getManifest('builtin:worktree')
    assert.ok(
      wtManifest.tools.some(
        (tool) =>
          tool.name === 'cleanup_worktree' &&
          tool.sourceKind === 'action' &&
          tool.qualifiedId === 'builtin:worktree.cleanup_worktree' &&
          tool.presentationMetaSchema !== undefined,
      ),
    )
    assert.equal(wtManifest.actions.find((a) => a.id === 'cleanup_worktree')?.toolName, 'cleanup_worktree')
    assert.equal(wtManifest.actions.find((a) => a.id === 'acquire_worktree')?.visibility, 'internal')
    assert.equal(wtManifest.actions.find((a) => a.id === 'release_worktree_hold')?.visibility, 'internal')

    const tiersManifest = kernel.plugins.getManifest('builtin:tiers')
    assert.equal(tiersManifest.actions.find((a) => a.id === 'replace')?.visibility, 'ui')
    assert.equal(tiersManifest.tools.length, 0)

    const titleManifest = kernel.plugins.getManifest('builtin:title')
    assert.equal(titleManifest.actions.find((a) => a.id === 'generate')?.exposeToPrompt, false)
    assert.equal(titleManifest.ui.find((u) => u.surface === 'commandPalette')?.spec.slash, 'title')

    const planManifest = kernel.plugins.getManifest('builtin:plan')
    assert.ok(planManifest.tools.some((tool) => tool.name === 'plan_save' && tool.presentationMetaSchema !== undefined))
    assert.ok(planManifest.tools.some((tool) => tool.name === 'plan_propose' && tool.presentationMetaSchema !== undefined))
    assert.equal(planManifest.actions.find((a) => a.id === 'toggle')?.exposeToPrompt, false)
    assert.equal(planManifest.actions.find((a) => a.id === 'set_mode')?.exposeToPrompt, false)
    assert.equal(planManifest.actions.find((a) => a.id === 'get')?.exposeToPrompt, false)
    const planHandoffAction = planManifest.actions.find((a) => a.id === 'handoff')
    assert.equal(planHandoffAction?.visibility, 'public')
    assert.equal(planHandoffAction?.exposeToPrompt, false)
    assert.equal(planHandoffAction?.idempotent, false)
    assert.deepEqual(planHandoffAction?.cli?.command, ['plan', 'handoff'])
    const planToggleCommand = planManifest.ui.find(
      (u) => u.surface === 'commandPalette' && u.spec.id === 'toggle-plan',
    )?.spec
    assert.equal(planToggleCommand?.slash, 'plan')
    const planHandoffCommand = planManifest.ui.find(
      (u) => u.surface === 'commandPalette' && u.spec.id === 'handoff',
    )?.spec
    assert.equal(planHandoffCommand?.slash, 'handoff')
    assert.equal(planHandoffCommand?.acceptsArgs, true)
    assert.equal(planHandoffCommand?.argField, 'args')
    assert.equal(planHandoffCommand?.actionId, 'handoff')
    assert.equal(planManifest.ui.find((u) => u.surface === 'workbench.panel')?.spec.id, 'plan')

    const stepsManifest = kernel.plugins.getManifest('builtin:steps')
    assert.ok(stepsManifest.tools.some((tool) => tool.name === 'update_steps' && tool.presentationMetaSchema !== undefined))
    assert.equal(stepsManifest.actions.find((a) => a.id === 'get')?.exposeToPrompt, false)
    assert.equal(stepsManifest.actions.find((a) => a.id === 'clear')?.exposeToPrompt, false)
    assert.equal(stepsManifest.actions.find((a) => a.id === 'dismiss')?.visibility, 'ui')
    assert.equal(stepsManifest.ui.find((u) => u.surface === 'plugin.slot')?.spec.target, 'builtin:composer/dock')
    assert.equal(stepsManifest.ui.find((u) => u.surface === 'tool.view')?.spec.id, 'steps-tool-row')
    assert.equal(stepsManifest.ui.find((u) => u.surface === 'tool.view')?.spec.foldable, true)

    const pfManifest = kernel.plugins.getManifest('builtin:port-forward')
    assert.equal(pfManifest.docs.find((d) => d.name === 'rules')?.durable, true)
    assert.equal(pfManifest.docs.find((d) => d.name === 'rules')?.public, true)
    assert.equal(pfManifest.docs.find((d) => d.name === 'runtime')?.durable, false)
    assert.equal(pfManifest.docs.find((d) => d.name === 'runtime')?.public, true)
    assert.ok(pfManifest.actions.every((a) => a.exposeToPrompt === false))
    assert.equal(pfManifest.ui.find((u) => u.surface === 'screen')?.spec.id, 'main')
    assert.equal(pfManifest.ui.find((u) => u.surface === 'sidebar.item')?.spec.id, 'port-forward-manager')
    assert.equal(pfManifest.ui.find((u) => u.surface === 'settings.panel')?.spec.id, 'port-forward-settings')
    assert.equal(
      pfManifest.ui.find((u) => u.surface === 'plugin.slot')?.spec.target,
      'builtin:node/detail-section',
    )

    const changesManifest = kernel.plugins.getManifest('builtin:changes')
    assert.equal(changesManifest.ui.find((u) => u.surface === 'sidebar.item'), undefined)
    assert.equal(changesManifest.ui.find((u) => u.surface === 'screen')?.spec.id, 'inspector')
    assert.equal(changesManifest.ui.find((u) => u.surface === 'workbench.panel')?.spec.id, 'changes')
    assert.equal(changesManifest.ui.filter((u) => u.surface === 'plugin.slot').length, 4)
    assert.equal(changesManifest.actions.find((a) => a.id === 'inspect_workspace')?.idempotent, true)
    assert.equal(changesManifest.actions.find((a) => a.id === 'inspect_workspace_file')?.idempotent, true)

    const notesManifest = kernel.plugins.getManifest('builtin:notes')
    assert.equal(notesManifest.docs.find((d) => d.name === 'meta')?.durable, false)
    assert.equal(notesManifest.docs.find((d) => d.name === 'meta')?.public, true)
    assert.equal(notesManifest.docs.find((d) => d.name === 'sources')?.durable, true)
    assert.equal(notesManifest.docs.find((d) => d.name === 'sources')?.public, true)
    assert.equal(notesManifest.tools.length, 0)
    assert.deepEqual(
      notesManifest.actions.map((a) => a.id).sort(),
      [
        'add_vault',
        'capture_conversation',
        'complete_notes',
        'create',
        'create_folder',
        'delete',
        'delete_asset',
        'delete_folder',
        'edit',
        'grep',
        'history',
        'import',
        'import_asset',
        'index',
        'init_git',
        'list_assets',
        'read',
        'remove_vault',
        'rename',
        'rename_folder',
        'revision',
        'rewrite_selection',
        'save',
        'search',
        'update_vault',
        'vaults',
      ],
    )
    assert.ok(
      notesManifest.actions.every(
        (a) => a.visibility === 'public' && a.exposeToPrompt === false && a.cli?.command?.[0] === 'notes',
      ),
    )
    assert.equal(notesManifest.actions.find((a) => a.id === 'vaults')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'complete_notes')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'add_vault')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'update_vault')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'remove_vault')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'index')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'search')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'read')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'history')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'revision')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'rewrite_selection')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'list_assets')?.idempotent, true)
    assert.equal(notesManifest.actions.find((a) => a.id === 'create')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'save')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'delete')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'capture_conversation')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'init_git')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'import')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'import_asset')?.idempotent, false)
    assert.equal(notesManifest.actions.find((a) => a.id === 'delete_asset')?.idempotent, false)
    assert.equal(notesManifest.ui.find((u) => u.surface === 'screen')?.spec.id, 'library')
    assert.equal(notesManifest.ui.find((u) => u.surface === 'composer.completer')?.spec.id, 'note-references')
    assert.deepEqual(
      notesManifest.ui
        .filter((u) => u.surface === 'plugin.slot')
        .map((u) => [u.spec.id, u.spec.target]),
      [
        ['notes-capture-menu-item', 'builtin:composer/menu'],
        ['notes-preview-save-button', 'builtin:preview/toolbar'],
      ],
    )
    assert.equal(notesManifest.ui.filter((u) => u.surface === 'sidebar.item').length, 2)
    assert.deepEqual(
      notesManifest.ui
        .filter((u) => u.surface === 'commandPalette')
        .map((u) => u.spec.id),
      [
        'ask-ai-note',
        'capture-conversation',
        'create-note',
        'edit-note',
        'new-note',
        'note-history',
        'open-assistant',
        'open-library',
        'view-all-notes',
        'view-inbox',
      ],
    )
    const captureCommand = notesManifest.ui.find(
      (u) => u.surface === 'commandPalette' && u.spec.id === 'capture-conversation',
    )?.spec
    assert.equal(captureCommand?.slash, 'capture')
    assert.equal(captureCommand?.acceptsArgs, true)
    assert.equal(captureCommand?.argField, 'hint')
    assert.equal(captureCommand?.actionId, 'capture_conversation')
    assert.deepEqual(
      notesManifest.configFields?.map((f) => f.key),
      ['vaultDir'],
    )
    assert.equal('autoCommit' in kernel.plugins.getConfig('builtin:notes'), false)

    const receiptManifest = kernel.plugins.getManifest('builtin:context-receipt')
    assert.equal(receiptManifest.tools.length, 0)
    assert.equal(receiptManifest.docs.find((d) => d.name === 'receipt')?.durable, false)
    assert.equal(receiptManifest.docs.find((d) => d.name === 'receipt')?.public, true)
    assert.deepEqual(
      receiptManifest.actions.map((a) => a.id).sort(),
      ['get', 'history'],
    )
    assert.ok(
      receiptManifest.actions.every(
        (a) => a.visibility === 'public' && a.exposeToPrompt === false && a.idempotent === true,
      ),
    )
    assert.equal(
      receiptManifest.ui.find((u) => u.surface === 'plugin.slot')?.spec.target,
      'builtin:composer/status',
    )

    const btwManifest = kernel.plugins.getManifest('builtin:btw')
    assert.equal(btwManifest.tools.length, 0)
    assert.equal(btwManifest.docs.find((d) => d.name === 'btw')?.durable, false)
    assert.equal(btwManifest.docs.find((d) => d.name === 'btw')?.public, true)
    assert.deepEqual(
      btwManifest.actions.map((a) => a.id).sort(),
      ['ask', 'dismiss', 'join', 'keep', 'stop'],
    )
    assert.ok(
      btwManifest.actions.every(
        (a) => a.visibility === 'public' && a.exposeToPrompt === false && a.cli?.command?.[0] === 'btw',
      ),
    )
    const btwCommand = btwManifest.ui.find((u) => u.surface === 'commandPalette')?.spec
    assert.equal(btwCommand?.slash, 'btw')
    assert.equal(btwCommand?.acceptsArgs, true)
    assert.equal(btwCommand?.argField, 'question')
    assert.equal(btwCommand?.actionId, 'ask')
    assert.equal(
      btwManifest.ui.find((u) => u.surface === 'plugin.slot')?.spec.target,
      'builtin:composer/dock',
    )
    assert.equal(
      btwManifest.ui.find((u) => u.surface === 'timeline.renderer')?.spec.id,
      'btw-join-report',
    )

    const terminalManifest = kernel.plugins.getManifest('builtin:terminal')
    assert.equal(terminalManifest.tools.length, 0)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'identity'), undefined)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'sessions')?.durable, true)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'sessions')?.public, true)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'presets')?.durable, true)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'presets')?.public, true)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'preferences')?.durable, true)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'preferences')?.public, true)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'summary')?.durable, false)
    assert.equal(terminalManifest.docs.find((d) => d.name === 'summary')?.public, true)
    assert.deepEqual(
      terminalManifest.actions.map((a) => a.id).sort(),
      [
        'clear',
        'close',
        'complete_terminals',
        'create',
        'duplicate',
        'list',
        'list_workspace_files',
        'mark_read',
        'preferences_get',
        'preferences_save',
        'preset_delete',
        'preset_models',
        'preset_save',
        'presets_list',
        'probe_node',
        'prune_exited',
        'read',
        'recent_workspaces',
        'rename',
        'restart',
        'send',
        'wait',
      ],
    )
    assert.ok(
      terminalManifest.actions.every(
        (a) => a.visibility === 'public' && a.exposeToPrompt === false && a.cli?.command?.[0] === 'terminal',
      ),
    )
    assert.equal(terminalManifest.actions.find((a) => a.id === 'list')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'probe_node')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'read')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'wait')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'presets_list')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'preset_models')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'list_workspace_files')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'mark_read')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'complete_terminals')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'preferences_get')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'recent_workspaces')?.idempotent, true)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'create')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'duplicate')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'send')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'restart')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'rename')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'close')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'preset_save')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'preset_delete')?.idempotent, false)
    assert.equal(terminalManifest.actions.find((a) => a.id === 'preferences_save')?.idempotent, false)
    assert.equal(terminalManifest.ui.find((u) => u.surface === 'sidebar.item')?.spec.id, 'terminal')
    assert.equal(terminalManifest.ui.find((u) => u.surface === 'screen')?.spec.id, 'workspace')
    assert.equal(terminalManifest.ui.find((u) => u.surface === 'workbench.panel')?.spec.id, 'terminal')
    assert.equal(
      terminalManifest.ui.find((u) => u.surface === 'plugin.slot')?.spec.target,
      'builtin:node/detail-section',
    )
    assert.equal(terminalManifest.ui.find((u) => u.surface === 'settings.panel')?.spec.id, 'terminal-settings')
    assert.equal(terminalManifest.ui.find((u) => u.surface === 'composer.completer')?.spec.id, 'terminal-references')
    assert.deepEqual(
      terminalManifest.ui
        .filter((u) => u.surface === 'commandPalette')
        .map((u) => u.spec.id),
      [
        'clear-terminal',
        'new-terminal',
        'next-attention-terminal',
        'open-macros',
        'search-terminal',
        'toggle-sendbox',
      ],
    )
  } finally {
    await app.close()
  }
})
