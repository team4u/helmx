/** builtin:workflow 快捷预设（Presets）、全新重跑（rerunFromRunId）、SecretStash 防线与插件搜索契约测试。 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { HELMX_SEARCH_CAPABILITY_ID, HelmxError, type PluginSearchItem, type PluginSearchProvider } from '@helmx/protocol'
import { workflowPluginFixture } from './helpers/workflow-plugin-fixture.js'
import { assertRejectsCode, createTempDir } from './helpers/plugin-test-env.js'
import { openTestService, runAndWait, makeWorkflowServiceHost, WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'
import type { WorkflowPreset } from '../src/contracts.js'
import { WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import { createWorkflowSearchProvider } from '../src/workflow/search.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowServiceHost } from '../src/workflow/runs/index.js'

const DEPLOY_SCRIPT = `export const meta = { name: "deploy", description: "部署服务脚本", inputSchema: { type: "object", required: ["env"], properties: { env: { type: "string", enum: ["staging", "prod"] }, tag: { type: "string", default: "latest" }, note: { type: "string" } } } }
return { env: args.env, tag: args.tag, note: args.note ?? null }`
const DEPLOY_SCRIPT_V2 = `export const meta = { name: "deploy", description: "部署服务脚本 v2", inputSchema: { type: "object", required: ["env", "region"], properties: { env: { type: "string", enum: ["staging", "prod"] }, region: { type: "string" }, tag: { type: "string", default: "v2" } } } }
return { v: 2, env: args.env, region: args.region, tag: args.tag }`
const ECHO_SCRIPT = 'export const meta = { name: "echo-args", description: "回显参数" }\nreturn { received: args }'
const MERGE_SCRIPT = `export const meta = { name: "merge-args", description: "预设本次输入合并语义", inputSchema: { type: "object", required: ["env", "webhook"], properties: { env: { type: "string", enum: ["staging", "prod"] }, tag: { type: "string", default: "latest" }, webhook: { type: "object", required: ["url"], properties: { url: { type: "string" }, timeoutMs: { type: "integer", default: 5000 }, retries: { type: "integer", default: 3 } } }, extra: { type: "object" }, targets: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" }, enabled: { type: "boolean", default: true } } } }, note: { type: ["string", "null"] } } } }\nreturn args`
const MERGE_PRESET_ARGS = { env: 'staging', webhook: { url: 'https://a.example/hook', retries: 9 }, extra: { keep: 1, drop: 2 }, targets: [{ name: 'a' }], note: 'preset-note' }
const MERGE_PRESET_RESULT = { env: 'staging', tag: 'latest', webhook: { url: 'https://a.example/hook', retries: 9, timeoutMs: 5000 }, extra: { keep: 1, drop: 2 }, targets: [{ name: 'a', enabled: true }], note: 'preset-note' }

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

const openPluginHost = (t: TestContext, prefix: string) =>
  workflowPluginFixture(t, prefix, new PresetPluginBackend({ initialConversations: [] })).open()

test('同一消息下不同标签的相同工作流并行，续跑关联旧请求，全新重跑使用新请求', async t => {
  const svc = openTestService(t)
  const source = { conversationId: 1, requestId: 'first', inputId: 'first' }
  const start = (label: string) => svc.run({ conversationId: 1, label,
    script: 'export const meta = { name: "test", description: "test" }\nawait sleep(60000)',
  }, { source })
  const [first, second] = await Promise.all([start('left'), start('right')])
  await assertRejectsCode(() => start('left'), 'duplicate_workflow_call')
  await svc.abort(first.id)
  assert.equal(svc.getRun(second.id).status, 'running')
  const next = { conversationId: 1, requestId: 'next', inputId: 'next' }
  const resumed = await svc.run({ resumeFromRunId: first.id }, { source: next })
  assert.deepEqual(resumed.source, { ...source, inputId: 'next', upstreamExecutionId: first.id })
  const fresh = await svc.run({ rerunFromRunId: first.id }, { source: next })
  assert.deepEqual(fresh.source, next)
  assert.equal(fresh.replayedFrom, undefined)
  await Promise.all([second, resumed, fresh].map(run => svc.abort(run.id)))
})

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

  const run1 = await runAndWait(svc, { preset: stagingRes.preset.id, args: { note: 'hotfix' } })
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
  const svc = openTestService(t, {
    dataDir,
    host: makeHost(), redact: (s) => s.replaceAll('MY_LIVE_SECRET', '[REDACTED]'),
  })
  await svc.init()
  await svc.save({ script: ECHO_SCRIPT })
  const presetRes = await svc.savePreset({ id: 'echo-preset', name: '回显预设', workflowName: 'echo-args', cwd: '/srv/work', args: { mode: 'fast' } })

  const r1 = await runAndWait(svc, { preset: presetRes.preset.id })
  writeFileSync(join(dataDir, 'workflows', 'echo-args.js'), 'export const meta = { name: "echo-args", description: "v2" }\nreturn { v: 2, received: args }\n', 'utf8')

  const r2 = await svc.run({ rerunFromRunId: r1.id }); await svc.wait(r2.id)
  const r3 = await svc.run({ rerunFromRunId: r1.id }); await svc.wait(r3.id)
  const [s2, s3] = [svc.getRun(r2.id), svc.getRun(r3.id)]
  assert.deepEqual([s2.status, s3.status, s2.replayedFrom, s2.presetId, s2.cwd], ['completed', 'completed', undefined, 'echo-preset', '/srv/work'])
  assert.deepEqual(s2.result, { v: 2, received: { mode: 'fast' } })
  assert.deepEqual(s3.result, { v: 2, received: { mode: 'fast' } })

  const cloned = await svc.savePreset({ name: '从运行克隆', fromRunId: r2.id })
  assert.deepEqual([cloned.preset.workflowName, cloned.preset.cwd, cloned.preset.args], ['echo-args', '/srv/work', { mode: 'fast' }])

  await assertRejectsCode(() => svc.run({ preset: presetRes.preset.id, nodeId: 'remote' }), 'validation_error', 400)
  await assertRejectsCode(() => svc.run({ rerunFromRunId: r1.id, nodeId: 'remote' }), 'validation_error', 400)
  await assertRejectsCode(() => svc.savePreset({ fromRunId: r1.id, name: 'remote', nodeId: 'remote' }), 'validation_error', 400)
  const remote = await runAndWait(svc, { preset: presetRes.preset.id, nodeId: 'remote', cwd: '/remote/work' })
  assert.deepEqual([remote.nodeId, remote.cwd], ['remote', '/remote/work'])

  const secretRun = await runAndWait(svc, { name: 'echo-args', args: { apiKey: 'MY_LIVE_SECRET', env: 'prod' } })
  const inspectedSecret = svc.getRun(secretRun.id)
  assert.equal(inspectedSecret.argsRedacted, true)
  assert.deepEqual(inspectedSecret.args, { apiKey: '[REDACTED]', env: 'prod' })

  await assertRejectsCode(() => svc.run({ rerunFromRunId: secretRun.id }), 'redacted_args_cannot_replay', 409)
  await assertRejectsCode(() => svc.savePreset({ name: 'bad-clone', fromRunId: secretRun.id }), 'redacted_args_cannot_replay', 409)

  const overrideRun = await runAndWait(svc, { rerunFromRunId: secretRun.id, args: { apiKey: 'fresh-non-secret', env: 'prod' } })
  assert.deepEqual([svc.getRun(overrideRun.id).status, svc.getRun(overrideRun.id).argsRedacted], ['completed', undefined])
})

test('预设本次输入按 inputSchema 递归合并（数组/未声明对象/null 整体替换）、危险键拒绝、保存不固化默认与断点沿用参数快照', async (t) => {
  const dataDir = createTempDir(t, 'helmx-wf-preset-merge-')
  const svc = openTestService(t, {
    dataDir,
    host: makeHost(),
  })
  await svc.init()
  await svc.save({ script: MERGE_SCRIPT })
  await svc.savePreset({ id: 'merge-preset', name: '合并预设', workflowName: 'merge-args', args: MERGE_PRESET_ARGS })
  // 保存时按 schema（含 default 补全）校验，但持久化的是显式 args：不把 tag / timeoutMs / enabled 等 default 固化进预设
  assert.deepEqual(svc.getPreset('merge-preset').args, MERGE_PRESET_ARGS)
  assert.equal(svc.getPreset('merge-preset').health.status, 'ok')

  const mergedRun = await runAndWait(svc, {
    preset: 'merge-preset',
    args: { webhook: { url: 'https://b.example/hook' }, extra: { only: 3 }, targets: [{ name: 'b' }, { name: 'c', enabled: false }], note: null },
  })
  const merged = svc.getRun(mergedRun.id)
  assert.equal(merged.status, 'completed')
  // webhook 为声明 properties 的对象 → 递归合并（url 覆盖、retries 保留、timeoutMs 补 default）
  // extra 无 properties / targets 数组 / note=null → 整体替换；数组内对象元素按 items.properties 补 default
  assert.deepEqual(merged.result, {
    env: 'staging', tag: 'latest',
    webhook: { url: 'https://b.example/hook', retries: 9, timeoutMs: 5000 },
    extra: { only: 3 }, targets: [{ name: 'b', enabled: true }, { name: 'c', enabled: false }], note: null,
  })
  assert.deepEqual(merged.args, merged.result)

  const partialRun = await runAndWait(svc, { preset: 'merge-preset', args: { tag: 'v2', webhook: { retries: 1 } } })
  assert.deepEqual(svc.getRun(partialRun.id).result, {
    ...MERGE_PRESET_RESULT, tag: 'v2', webhook: { url: 'https://a.example/hook', retries: 1, timeoutMs: 5000 },
  })

  // 非对象本次输入整体替换（不合并），随后按 schema 校验失败显式拒绝
  await assertRejectsCode(() => svc.run({ preset: 'merge-preset', args: [1, 2] }), 'validation_error', 400, /do not match meta\.inputSchema/)
  // 无 inputSchema 的定义保持原顶层浅合并；非对象整体替换
  await svc.save({ script: ECHO_SCRIPT })
  await svc.savePreset({ id: 'echo-preset', name: '回显预设', workflowName: 'echo-args', args: { mode: 'fast' } })
  const shallowRun = await runAndWait(svc, { preset: 'echo-preset', args: { extra: 1, mode: 'slow' } })
  assert.deepEqual(svc.getRun(shallowRun.id).result, { received: { mode: 'slow', extra: 1 } })
  const rawRun = await runAndWait(svc, { preset: 'echo-preset', args: 'raw-text' })
  assert.deepEqual(svc.getRun(rawRun.id).result, { received: 'raw-text' })

  // 原型污染键与非 JSON 值在合并前拒绝，错误带字段路径，且不污染原型
  await assertRejectsCode(() => svc.run({ preset: 'merge-preset', args: JSON.parse('{"__proto__": {"polluted": true}}') }), 'validation_error', 400, /args\.__proto__/)
  await assertRejectsCode(() => svc.run({ preset: 'merge-preset', args: { webhook: { url: 'x', constructor: 1 } } }), 'validation_error', 400, /args\.webhook\.constructor/)
  await assertRejectsCode(() => svc.run({ preset: 'merge-preset', args: { webhook: { url: undefined } } }), 'validation_error', 400, /args\.webhook\.url/)
  assert.equal(({} as { polluted?: boolean }).polluted, undefined)

  // 预设保存后定义调整 default，启动时仍按最新 schema 补全（证明未固化）
  await svc.save({ script: MERGE_SCRIPT.replace('default: "latest"', 'default: "v3"'), overwrite: true })
  const defaultedRun = await runAndWait(svc, { preset: 'merge-preset' })
  const snapshot = svc.getRun(defaultedRun.id).result
  assert.deepEqual(snapshot, { ...MERGE_PRESET_RESULT, tag: 'v3' })

  // 断点续跑 / 全新重跑沿用原运行的参数快照，不重新读取已修改的预设参数
  await svc.savePreset({ id: 'merge-preset', name: '合并预设', workflowName: 'merge-args', args: { env: 'prod', webhook: { url: 'https://c.example/hook' } }, overwrite: true })
  const resumedRun = await runAndWait(svc, { resumeFromRunId: defaultedRun.id })
  assert.deepEqual([svc.getRun(resumedRun.id).status, svc.getRun(resumedRun.id).result, svc.getRun(resumedRun.id).args], ['completed', snapshot, snapshot])
  const rerunRun = await runAndWait(svc, { rerunFromRunId: defaultedRun.id })
  assert.deepEqual([svc.getRun(rerunRun.id).status, svc.getRun(rerunRun.id).result], ['completed', snapshot])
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

test('canRunWithoutArgs 服务端投影贯穿 list/get/save 并驱动 helmx.search 一键直跑，与无参启动同源（default 触发 dependentRequired / minProperties 判定为不可运行）', async (t) => {
  const host = await openPluginHost(t, 'helmx-wf-can-run-')
  const scripts = {
    // 旧启发式（required 均有 default 即可运行）判 true，但 {} 补全 default 后触发依赖必填 tag，实际无参启动失败
    'dep-required': `export const meta = { name: "dep-required", description: "Default triggers dependentRequired", inputSchema: { type: "object", dependentRequired: { mode: ["tag"] }, properties: { mode: { type: "string", default: "fast" }, tag: { type: "string" } } } }\nreturn args`,
    'min-props': `export const meta = { name: "min-props", description: "Schema level minProperties gate", inputSchema: { type: "object", minProperties: 1, properties: { mode: { type: "string" } } } }\nreturn args`,
    'defaulted-required': `export const meta = { name: "defaulted-required", description: "Required with default", inputSchema: { type: "object", required: ["mode"], properties: { mode: { type: "string", default: "fast" } } } }\nreturn args.mode`,
    'echo-args': ECHO_SCRIPT,
  }
  for (const script of Object.values(scripts)) await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script })
  const expected = [['defaulted-required', true], ['dep-required', false], ['echo-args', true], ['min-props', false]] as const
  const listed = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'list', {})) as { workflows: Array<{ name: string; canRunWithoutArgs?: boolean; metadataError?: string }> }
  assert.deepEqual(listed.workflows.map((w) => [w.name, w.canRunWithoutArgs, w.metadataError]), expected.map(([name, ok]) => [name, ok, undefined]))
  const detail = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'get', { name: 'dep-required' })) as { workflow: { canRunWithoutArgs?: boolean } }
  assert.equal(detail.workflow.canRunWithoutArgs, false)
  const saved = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: scripts['defaulted-required']!.replace('"defaulted-required"', '"saved-defaulted"') })) as { workflow: { name: string; canRunWithoutArgs?: boolean } }
  assert.deepEqual([saved.workflow.name, saved.workflow.canRunWithoutArgs], ['saved-defaulted', true])

  // 与实际无参启动一致：不可运行的被 400 拒绝，可运行的直接完成
  for (const name of ['dep-required', 'min-props']) {
    await assert.rejects(
      () => host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { name, wait: true }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )
  }
  const okRun = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { name: 'defaulted-required', wait: true })) as { run: { status: string; result: unknown } }
  assert.deepEqual([okRun.run.status, okRun.run.result], ['completed', 'fast'])

  const sp = host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)[0]!.impl
  const signal = new AbortController().signal
  const runInput = (item: PluginSearchItem): unknown => {
    const action = item.secondaryAction
    return action !== undefined && action.actionId !== undefined ? action.input : undefined
  }
  for (const [name, runnable] of expected) {
    const hit = (await sp.search({ query: name, limit: 10 }, signal)).find((i) => i.id === `workflow:${name}`)
    assert.ok(hit !== undefined, name)
    assert.deepEqual([hit.secondaryAction !== undefined, runInput(hit)], [runnable, runnable ? { name } : undefined], name)
  }
  const suggested = await sp.suggest!({ limit: 10, surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' } }, signal)
  assert.deepEqual(
    suggested.filter((i) => i.id.startsWith('workflow:')).map((i) => [i.id, i.secondaryAction !== undefined]),
    [...expected, ['workflow:saved-defaulted', true]].map(([id, runnable]) => [typeof id === 'string' && id.startsWith('workflow:') ? id : `workflow:${id}`, runnable]),
  )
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
    assertResourceAccess: (chain, tick, id) => host.assertResourceAccess(chain, tick, id),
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
