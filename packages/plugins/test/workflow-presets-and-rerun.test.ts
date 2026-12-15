/** builtin:workflow 快捷预设（Presets）、全新重跑（rerunFromRunId）、SecretStash 防线与插件搜索契约测试。 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { HELMX_SEARCH_CAPABILITY_ID, HelmxError, type PluginSearchProvider } from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { MemoryDocStore, MemoryKvStore, MemorySessionDocStore, assertRejectsCode, createTempDir } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'
import type { WorkflowPreset } from '../src/contracts.js'
import { createWorkflowPlugin, WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import { createWorkflowSearchProvider } from '../src/workflow/search.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowServiceHost } from '../src/workflow/runs/index.js'

const DEPLOY_SCRIPT = `export const meta = { name: "deploy", description: "部署服务脚本", inputSchema: { type: "object", required: ["env"], properties: { env: { type: "string", enum: ["staging", "prod"] }, tag: { type: "string", default: "latest" }, note: { type: "string" } } } }
return { env: args.env, tag: args.tag, note: args.note ?? null }`
const DEPLOY_SCRIPT_V2 = `export const meta = { name: "deploy", description: "部署服务脚本 v2", inputSchema: { type: "object", required: ["env", "region"], properties: { env: { type: "string", enum: ["staging", "prod"] }, region: { type: "string" }, tag: { type: "string", default: "v2" } } } }
return { v: 2, env: args.env, region: args.region, tag: args.tag }`
const ECHO_SCRIPT = 'export const meta = { name: "echo-args", description: "回显参数" }\nreturn { received: args }'

const makeHost = (opts?: { onlineNodes?: ReadonlySet<string>; profiles?: ReadonlySet<string> }): WorkflowServiceHost =>
  makeWorkflowServiceHost({
    isNodeOnline: (nodeId) => nodeId === 'local' || (opts?.onlineNodes?.has(nodeId) ?? true),
    hasProfile: (profileId) => opts?.profiles?.has(profileId) ?? true,
  })

class PresetPluginBackend extends WorkflowPluginBackendStub {
  override skills = {
    ensureSkill: async () => {},
    readFile: async () => { throw new HelmxError('not_found', 'no skill', 404) },
    list: async () => [],
  }
  nodeIpc = { isOnline: () => true, listNodes: () => [] }
}

async function openPluginHost(t: TestContext, prefix: string) {
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir: createTempDir(t, prefix),
    host: new PresetPluginBackend({ initialConversations: [] }),
    docs: new MemoryDocStore(),
    sessionDocs: new MemorySessionDocStore(),
    kv: new MemoryKvStore(),
  })
  await host.register(createWorkflowPlugin())
  t.onTestFinished(() => host.dispose())
  return host
}

test('PresetStore CRUD、KV 持久化、健康度实时判定与按 presetId 严格隔离的 lastRun 聚合', async (t) => {
  const dataDir = createTempDir(t, 'helmx-wf-presets-crud-')
  const runsKv = createMemoryKvStore<RunHeader>()
  const presetsKv = createMemoryKvStore<WorkflowPreset>()
  const onlineNodes = new Set<string>(['node-staging', 'node-prod'])

  const svc = new WorkflowService({
    dataDir, kv: runsKv, presetsKv,
    host: makeHost({ onlineNodes, profiles: new Set(['ops']) }),
    redact: (s) => s.replaceAll('SUPER_SECRET_TOKEN', '[REDACTED]'),
  })
  t.onTestFinished(() => svc.close().catch(() => {}))
  await svc.init()
  await svc.save({ script: DEPLOY_SCRIPT })

  const stagingRes = await svc.savePreset({
    name: '发布测试环境', description: '一键发布 staging', workflowName: 'deploy',
    nodeId: 'node-staging', cwd: '/srv/staging', profileId: 'ops', args: { env: 'staging', tag: 'rc-1' },
  })
  assert.equal(stagingRes.created, true)
  assert.match(stagingRes.preset.id, /^preset_[0-9a-f]{8}$/)
  assert.deepEqual([stagingRes.preset.name, stagingRes.preset.health.status, stagingRes.preset.lastRun], ['发布测试环境', 'ok', undefined])

  const prodRes = await svc.savePreset({
    id: 'deploy-prod', name: '发布生产环境', workflowName: 'deploy',
    nodeId: 'node-prod', cwd: '/srv/prod', args: { env: 'prod', tag: 'v1.0.0' }, confirmBeforeRun: true,
  })
  assert.deepEqual([prodRes.created, prodRes.preset.id, prodRes.preset.confirmBeforeRun], [true, 'deploy-prod', true])
  await assertRejectsCode(() => svc.savePreset({ id: 'deploy-prod', name: '重复 ID', workflowName: 'deploy', args: { env: 'prod' } }), 'preset_already_exists', 409)

  const updated = await svc.savePreset({
    id: 'deploy-prod', name: '发布生产环境（已更新）', workflowName: 'deploy',
    nodeId: 'node-prod', cwd: '/srv/prod', args: { env: 'prod', tag: 'v1.1.0' }, confirmBeforeRun: true, overwrite: true,
  })
  assert.deepEqual([updated.created, updated.preset.name, updated.preset.args?.['tag']], [false, '发布生产环境（已更新）', 'v1.1.0'])

  for (const [input, code, status] of [
    [{ name: 'ghost', workflowName: 'does-not-exist' }, 'not_found', 404],
    [{ name: 'bad-args', workflowName: 'deploy', args: { env: 'invalid-env' } }, 'validation_error', 400],
    [{ name: 'leaks-secret', workflowName: 'deploy', args: { env: 'staging', note: 'token=SUPER_SECRET_TOKEN' } }, 'validation_error', 400],
    [{ name: 'has-redacted', workflowName: 'deploy', args: { env: 'staging', note: '[REDACTED]' } }, 'validation_error', 400],
  ] as const) {
    await assertRejectsCode(() => svc.savePreset(input), code, status)
  }

  const run1 = await svc.run({ preset: stagingRes.preset.id, args: { note: 'hotfix' } })
  await svc.wait(run1.id)
  const inspected1 = svc.getRun(run1.id)
  assert.deepEqual(
    [inspected1.status, inspected1.presetId, inspected1.presetName, inspected1.nodeId, inspected1.cwd],
    ['completed', stagingRes.preset.id, '发布测试环境', 'node-staging', '/srv/staging'],
  )
  assert.deepEqual(inspected1.result, { env: 'staging', tag: 'rc-1', note: 'hotfix' })
  assert.deepEqual(inspected1.args, { env: 'staging', tag: 'rc-1', note: 'hotfix' })

  const listed = svc.listPresets()
  assert.deepEqual([listed.find((p) => p.id === stagingRes.preset.id)!.lastRun?.id, listed.find((p) => p.id === stagingRes.preset.id)!.lastRun?.status], [run1.id, 'completed'])
  assert.equal(listed.find((p) => p.id === 'deploy-prod')!.lastRun, undefined)

  onlineNodes.delete('node-prod')
  await assertRejectsCode(() => svc.run({ preset: 'deploy-prod' }), 'node_offline', 409)
  onlineNodes.add('node-prod')
  await assertRejectsCode(() => svc.run({ preset: 'deploy-prod', conversationId: 1 }), 'validation_error', 400)

  await svc.save({ script: DEPLOY_SCRIPT_V2, overwrite: true })
  const invalidHealth = svc.getPreset('deploy-prod').health
  assert.ok(invalidHealth.status === 'invalid_args' && (invalidHealth.message ?? '').length > 0)

  svc.delete('deploy')
  assert.equal(svc.getPreset('deploy-prod').health.status, 'missing_workflow')
  await assertRejectsCode(() => svc.run({ preset: 'deploy-prod' }), 'not_found', 404)
  assert.deepEqual(await svc.deletePreset('deploy-prod'), { deleted: true, id: 'deploy-prod' })
  await assertRejectsCode(() => svc.deletePreset('deploy-prod'), 'not_found', 404)
  await svc.close()

  const svc2 = new WorkflowService({ dataDir, kv: runsKv, presetsKv, host: makeHost({ onlineNodes }) })
  t.onTestFinished(() => svc2.close().catch(() => {}))
  await svc2.init()
  const reloaded = svc2.listPresets()
  assert.deepEqual(reloaded.map((p) => p.name), ['发布测试环境'])
})

test('rerunFromRunId 全新重跑（可无限次重跑、重读最新脚本、继承 presetId）与 SecretStash 脱敏防线', async (t) => {
  const dataDir = createTempDir(t, 'helmx-wf-presets-rerun-')
  const svc = new WorkflowService({
    dataDir, kv: createMemoryKvStore<RunHeader>(), presetsKv: createMemoryKvStore<WorkflowPreset>(),
    host: makeHost(), redact: (s) => s.replaceAll('MY_LIVE_SECRET', '[REDACTED]'),
  })
  t.onTestFinished(() => svc.close())
  await svc.init()
  await svc.save({ script: ECHO_SCRIPT })
  const presetRes = await svc.savePreset({ id: 'echo-preset', name: '回显预设', workflowName: 'echo-args', cwd: '/srv/work', args: { mode: 'fast' } })

  const r1 = await svc.run({ preset: presetRes.preset.id })
  await svc.wait(r1.id)
  writeFileSync(join(dataDir, 'workflows', 'echo-args.js'), 'export const meta = { name: "echo-args", description: "v2" }\nreturn { v: 2, received: args }\n', 'utf8')

  const r2 = await svc.run({ rerunFromRunId: r1.id }); await svc.wait(r2.id)
  const r3 = await svc.run({ rerunFromRunId: r1.id }); await svc.wait(r3.id)
  const [s2, s3] = [svc.getRun(r2.id), svc.getRun(r3.id)]
  assert.deepEqual([s2.status, s3.status, s2.replayedFrom, s2.presetId, s2.cwd], ['completed', 'completed', undefined, 'echo-preset', '/srv/work'])
  assert.deepEqual(s2.result, { v: 2, received: { mode: 'fast' } })
  assert.deepEqual(s3.result, { v: 2, received: { mode: 'fast' } })

  const cloned = await svc.savePreset({ name: '从运行克隆', fromRunId: r2.id })
  assert.deepEqual([cloned.preset.workflowName, cloned.preset.cwd, cloned.preset.args], ['echo-args', '/srv/work', { mode: 'fast' }])

  const secretRun = await svc.run({ name: 'echo-args', args: { apiKey: 'MY_LIVE_SECRET', env: 'prod' } })
  await svc.wait(secretRun.id)
  const inspectedSecret = svc.getRun(secretRun.id)
  assert.equal(inspectedSecret.argsRedacted, true)
  assert.deepEqual(inspectedSecret.args, { apiKey: '[REDACTED]', env: 'prod' })

  await assertRejectsCode(() => svc.run({ rerunFromRunId: secretRun.id }), 'redacted_args_cannot_replay', 409)
  await assertRejectsCode(() => svc.savePreset({ name: 'bad-clone', fromRunId: secretRun.id }), 'redacted_args_cannot_replay', 409)

  const overrideRun = await svc.run({ rerunFromRunId: secretRun.id, args: { apiKey: 'fresh-non-secret', env: 'prod' } })
  await svc.wait(overrideRun.id)
  assert.deepEqual([svc.getRun(overrideRun.id).status, svc.getRun(overrideRun.id).argsRedacted], ['completed', undefined])
})

test('插件边界契约：preset_* 动作五端元数据、侧栏 standaloneRunningCount 角标与 helmx.search 预设优先推荐', async (t) => {
  const host = await openPluginHost(t, 'helmx-wf-presets-plugin-')
  const byId = new Map(host.listActions().filter((a) => a.pluginId === WORKFLOW_PLUGIN_ID).map((a) => [a.id, a]))
  for (const [id, cliCmd] of [
    ['preset_list', ['workflows', 'presets']],
    ['preset_save', ['workflows', 'preset-save']],
    ['preset_delete', ['workflows', 'preset-delete']],
  ] as const) {
    const spec = byId.get(id)
    assert.ok(spec && spec.visibility === 'public' && spec.exposeToPrompt === false)
    assert.deepEqual(spec.cli?.command, [...cliCmd])
  }
  assert.equal(byId.get('preset_list')!.idempotent, true)

  const libItem = host.listUi().find((u) => u.pluginId === WORKFLOW_PLUGIN_ID && u.surface === 'sidebar.item' && (u.spec as { id?: string }).id === 'workflow-library')
  const libSpec = libItem?.spec as { quickEntry?: unknown; order?: unknown; badge?: unknown } | undefined
  assert.deepEqual([libSpec?.quickEntry, libSpec?.order], [true, 21])
  assert.deepEqual(libSpec?.badge, { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' })

  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: ECHO_SCRIPT })
  const savedPreset = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', {
    id: 'fast-echo', name: '高频回显脚本', workflowName: 'echo-args', args: { ok: true },
  })) as { created: boolean }
  assert.equal(savedPreset.created, true)

  const searchProvider = host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)[0]!.impl
  const signal = new AbortController().signal
  const suggested = await searchProvider.suggest!({ limit: 10, surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' } }, signal)
  assert.ok(suggested.length >= 2)
  assert.deepEqual([suggested[0]!.id, suggested[0]!.target, suggested[1]!.id], ['preset:fast-echo', 'screen:builtin:workflow/library?preset=fast-echo', 'workflow:echo-args'])
  const hits = await searchProvider.search({ query: '高频回显', limit: 10 }, signal)
  assert.deepEqual(hits.map((h) => h.id), ['preset:fast-echo'])

  const started = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { preset: 'fast-echo', wait: true })) as { run: { id: string; presetId?: string; status: string } }
  assert.deepEqual([started.run.status, started.run.presetId], ['completed', 'fast-echo'])
  const filtered = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'runs', { presetId: 'fast-echo' })) as { runs: Array<{ id: string }> }
  assert.deepEqual(filtered.runs.map((r) => r.id), [started.run.id])
})

test('helmx.search 索引运行明细/参数字段/secondaryAction，过滤子代理，折叠历史运行并支持 pinned 预设置顶', async (t) => {
  const host = await openPluginHost(t, 'helmx-wf-search-runs-')
  const REQUIRED_ARG_SCRIPT = `export const meta = { name: "sync-billing", description: "Sync monthly billing rows", inputSchema: { type: "object", properties: { tenantCode: { type: "string", title: "Tenant Code", description: "Target billing tenant slug" }, dryRun: { type: "boolean", default: true } }, required: ["tenantCode"] } }
if (args.tenantCode === "boom") throw new Error("billing_gateway_timeout_504")
return { synced: "invoice-batch-2026-q4", tenant: args.tenantCode }`
  const ZERO_ARG_SCRIPT = `export const meta = { name: "quick-ping", description: "Health ping without required args", phases: [{ title: "Probe", detail: "Check cluster heartbeat latency" }] }
return { pong: "cluster-green-ok" }`
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: REQUIRED_ARG_SCRIPT })
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: ZERO_ARG_SCRIPT })
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', { id: 'preset-regular', name: '普通账单同步', workflowName: 'sync-billing', args: { tenantCode: 'acme-prod', dryRun: true } })
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', { id: 'preset-pinned', name: '置顶健康检查', workflowName: 'quick-ping', pinned: true, confirmBeforeRun: true })

  const presetsRes = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_list', {})) as { presets: Array<{ id: string; pinned?: boolean }> }
  assert.deepEqual([presetsRes.presets[0]!.id, presetsRes.presets[0]!.pinned], ['preset-pinned', true])

  const r1 = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { preset: 'preset-regular', wait: true })) as { run: { id: string } }
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { preset: 'preset-regular', wait: true })
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { preset: 'preset-regular', wait: true })
  let failedRunId: string | undefined
  try {
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { name: 'sync-billing', args: { tenantCode: 'boom' }, wait: true })
  } catch (err) {
    failedRunId = (err as { details?: { runId?: string } }).details?.runId
  }
  assert.ok(failedRunId !== undefined)

  const sp = host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)[0]!.impl
  const signal = new AbortController().signal

  const byId = await sp.search({ query: r1.run.id, limit: 8 }, signal)
  assert.deepEqual([byId[0]?.id, byId[0]?.target], [`run:${r1.run.id}`, `screen:builtin:workflow/library?tab=runs&run=${encodeURIComponent(r1.run.id)}`])
  for (const [query, pred] of [
    ['billing_gateway_timeout_504', (id: string) => id === `run:${failedRunId}`],
    ['invoice-batch-2026-q4', (id: string) => id.startsWith('run:')],
    ['tenant slug', (id: string) => id === 'workflow:sync-billing'],
    ['heartbeat latency', (id: string) => id === 'workflow:quick-ping'],
    ['acme-prod', (id: string) => id === 'preset:preset-regular'],
  ] as const) {
    assert.ok((await sp.search({ query, limit: 8 }, signal)).some((item) => pred(item.id)), `query=${query}`)
  }

  const byName = await sp.search({ query: 'sync-billing', limit: 8 }, signal)
  assert.deepEqual([byName[0]?.id, byName[0]?.secondaryAction], ['workflow:sync-billing', undefined])
  assert.deepEqual(byName.find((i) => i.id === 'preset:preset-regular')?.secondaryAction, {
    label: { en: 'Run', 'zh-CN': '运行' }, icon: 'play', actionId: 'run', input: { preset: 'preset-regular' },
  })
  const qp = await sp.search({ query: 'quick-ping', limit: 8 }, signal)
  assert.deepEqual(qp.find((i) => i.id === 'workflow:quick-ping')?.secondaryAction, {
    label: { en: 'Run', 'zh-CN': '运行' }, icon: 'play', actionId: 'run', input: { name: 'quick-ping' },
  })
  assert.deepEqual(qp.find((i) => i.id === 'preset:preset-pinned')?.secondaryAction, {
    label: { en: 'Run', 'zh-CN': '运行' }, icon: 'play', actionId: 'run', input: { preset: 'preset-pinned' },
    confirm: {
      title: { en: 'Confirm preset run', 'zh-CN': '确认运行预设' },
      description: { en: 'Launch preset "置顶健康检查" (quick-ping on local)?', 'zh-CN': '确定运行快捷预设“置顶健康检查”（quick-ping，目标：local）吗？' },
      confirmText: { en: 'Run preset', 'zh-CN': '确认运行' },
    },
  })
  assert.ok(byName.filter((i) => i.id.startsWith('run:') && i.id !== `run:${failedRunId}`).length <= 2)

  const runsTabSuggest = await sp.suggest!({ limit: 8, surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library', params: { tab: 'runs' } } }, signal)
  assert.equal(runsTabSuggest[0]?.id, `run:${failedRunId}`)
  const defsTabSuggest = await sp.suggest!({ limit: 8, surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' } }, signal)
  assert.deepEqual([defsTabSuggest[0]?.id, defsTabSuggest[1]?.id], [`run:${failedRunId}`, 'preset:preset-pinned'])

  const isolated = createWorkflowSearchProvider({
    listPresets: () => [], listDefinitions: () => [], redact: (s) => s,
    listRuns: () => [
      { id: 'wf_subagent_hidden', name: 'secret-subagent-marker', kind: 'subagent', conversationId: 9, status: 'completed', createdAt: 1000, updatedAt: 1000 },
      { id: 'wf_node_visible', name: 'node-backup', kind: 'workflow', runtime: 'node', status: 'completed', resultPreview: 'backup-snapshot-99', createdAt: 900, updatedAt: 900 },
    ],
  })
  assert.deepEqual(await isolated.search({ query: 'secret-subagent-marker', limit: 8 }, signal), [])
  const nodeHits = await isolated.search({ query: 'backup-snapshot-99', limit: 8 }, signal)
  assert.deepEqual([nodeHits.length, nodeHits[0]?.id, nodeHits[0]?.icon], [1, 'run:wf_node_visible', 'terminal'])
})
