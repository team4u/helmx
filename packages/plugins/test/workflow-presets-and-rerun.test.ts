/**
 * builtin:workflow 快捷预设（Presets）与全新重跑（rerunFromRunId）后端与插件契约测试：
 * - Preset CRUD、KV 跨重启持久化、重复 ID 冲突（409）、overwrite 更新、delete 404；
 * - 诚实校验：缺失工作流（404）、schema 参数不合法（400）、机密明文或 [REDACTED] 拦截（400）；
 * - 实时健康态（ok / missing_workflow / invalid_args / metadata_error）与 O(1) 按 presetId 隔离的 lastRun 聚合；
 * - `workflows.run({ preset })` 靶点/参数继承与浅合并覆盖、离线远端节点 409 node_offline、会话冲突 400；
 * - `workflows.run({ rerunFromRunId })` 全新重跑（空账本、可无限次重跑、重读最新保存脚本、继承 presetId）；
 * - SecretStash 脱敏防线：`inspect` 暴露已脱敏 `args` + `argsRedacted`，未覆盖脱敏参数时 rerun 与 fromRunId 存预设均 409；
 * - 插件边界契约：3 个新动作 public + exposeToPrompt:false + CLI 路径、侧栏 standaloneRunningCount 角标（显式 toneField，
 *   不落入宿主计数徽标缺省 warn）与 helmx.search 预设优先推荐。
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { PluginHostBackendFixtureBase } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { MemoryDocStore, MemoryKvStore, MemorySessionDocStore, makeConversationSummary } from './helpers/plugin-test-env.js'
import type { WorkflowPreset } from '../src/contracts.js'
import { createWorkflowPlugin, WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import { createWorkflowSearchProvider } from '../src/workflow/search.js'
import {
  createMemoryKvStore,
  WorkflowService,
  type RunHeader,
  type WorkflowServiceHost,
} from '../src/workflow/runs/index.js'

const DEPLOY_SCRIPT = [
  'export const meta = {',
  '  name: "deploy",',
  '  description: "部署服务脚本",',
  '  inputSchema: {',
  '    type: "object",',
  '    required: ["env"],',
  '    properties: {',
  '      env: { type: "string", enum: ["staging", "prod"] },',
  '      tag: { type: "string", default: "latest" },',
  '      note: { type: "string" },',
  '    },',
  '  },',
  '}',
  'return { env: args.env, tag: args.tag, note: args.note ?? null }',
].join('\n')

const DEPLOY_SCRIPT_V2 = [
  'export const meta = {',
  '  name: "deploy",',
  '  description: "部署服务脚本 v2",',
  '  inputSchema: {',
  '    type: "object",',
  '    required: ["env", "region"],',
  '    properties: {',
  '      env: { type: "string", enum: ["staging", "prod"] },',
  '      region: { type: "string" },',
  '      tag: { type: "string", default: "v2" },',
  '    },',
  '  },',
  '}',
  'return { v: 2, env: args.env, region: args.region, tag: args.tag }',
].join('\n')

const ECHO_SCRIPT = [
  'export const meta = { name: "echo-args", description: "回显参数" }',
  'return { received: args }',
].join('\n')

async function assertHelmxError(
  fn: () => Promise<unknown> | unknown,
  code: string,
  status?: number,
): Promise<HelmxError> {
  try {
    await fn()
  } catch (error) {
    assert.ok(error instanceof HelmxError, `expected HelmxError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (status !== undefined) assert.equal(error.status, status)
    return error
  }
  throw new Error(`expected HelmxError(${code}), but succeeded`)
}

function makeHost(opts?: {
  onlineNodes?: ReadonlySet<string>
  profiles?: ReadonlySet<string>
}): WorkflowServiceHost {
  return {
    async spawnAgent() {
      throw new Error('no spawn in preset unit tests')
    },
    async invokeAction() {
      throw new Error('no actions in preset unit tests')
    },
    listActions() {
      return []
    },
    getConversation(id) {
      return makeConversationSummary({ id })
    },
    async abortConversationGuarded() {},
    emitEvent() {},
    isNodeOnline: (nodeId) => nodeId === 'local' || (opts?.onlineNodes?.has(nodeId) ?? true),
    hasProfile: (profileId) => opts?.profiles?.has(profileId) ?? true,
    async runGate() {
      return { ok: true, output: '' }
    },
  }
}

let tmpRoot: string

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'helmx-wf-presets-'))
})

afterAll(async () => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

test('PresetStore CRUD、KV 持久化、健康度实时判定与按 presetId 严格隔离的 lastRun 聚合', async () => {
  const dataDir = mkdtempSync(join(tmpRoot, 'crud-'))
  const runsKv = createMemoryKvStore<RunHeader>()
  const presetsKv = createMemoryKvStore<WorkflowPreset>()
  const onlineNodes = new Set<string>(['node-staging', 'node-prod'])

  const svc = new WorkflowService({
    dataDir,
    kv: runsKv,
    presetsKv,
    host: makeHost({ onlineNodes, profiles: new Set(['ops']) }),
    redact: (s) => s.replaceAll('SUPER_SECRET_TOKEN', '[REDACTED]'),
  })
  await svc.init()

  try {
    await svc.save({ script: DEPLOY_SCRIPT })

    // 1. Auto-generated ID supports Chinese names cleanly
    const stagingRes = await svc.savePreset({
      name: '发布测试环境',
      description: '一键发布 staging',
      workflowName: 'deploy',
      nodeId: 'node-staging',
      cwd: '/srv/staging',
      profileId: 'ops',
      args: { env: 'staging', tag: 'rc-1' },
    })
    assert.equal(stagingRes.created, true)
    assert.match(stagingRes.preset.id, /^preset_[0-9a-f]{8}$/)
    assert.equal(stagingRes.preset.name, '发布测试环境')
    assert.equal(stagingRes.preset.health.status, 'ok')
    assert.equal(stagingRes.preset.lastRun, undefined)

    // 2. Explicit ID + confirmBeforeRun + duplicate rejection + overwrite update
    const prodRes = await svc.savePreset({
      id: 'deploy-prod',
      name: '发布生产环境',
      workflowName: 'deploy',
      nodeId: 'node-prod',
      cwd: '/srv/prod',
      args: { env: 'prod', tag: 'v1.0.0' },
      confirmBeforeRun: true,
    })
    assert.equal(prodRes.created, true)
    assert.equal(prodRes.preset.id, 'deploy-prod')
    assert.equal(prodRes.preset.confirmBeforeRun, true)

    await assertHelmxError(
      () =>
        svc.savePreset({
          id: 'deploy-prod',
          name: '重复 ID',
          workflowName: 'deploy',
          args: { env: 'prod' },
        }),
      'preset_already_exists',
      409,
    )

    const updated = await svc.savePreset({
      id: 'deploy-prod',
      name: '发布生产环境（已更新）',
      workflowName: 'deploy',
      nodeId: 'node-prod',
      cwd: '/srv/prod',
      args: { env: 'prod', tag: 'v1.1.0' },
      confirmBeforeRun: true,
      overwrite: true,
    })
    assert.equal(updated.created, false)
    assert.equal(updated.preset.name, '发布生产环境（已更新）')
    assert.equal(updated.preset.args?.['tag'], 'v1.1.0')

    // 3. Rejects missing workflow, invalid schema args, plaintext secrets, and [REDACTED] markers
    await assertHelmxError(
      () => svc.savePreset({ name: 'ghost', workflowName: 'does-not-exist' }),
      'not_found',
      404,
    )
    await assertHelmxError(
      () => svc.savePreset({ name: 'bad-args', workflowName: 'deploy', args: { env: 'invalid-env' } }),
      'validation_error',
      400,
    )
    await assertHelmxError(
      () =>
        svc.savePreset({
          name: 'leaks-secret',
          workflowName: 'deploy',
          args: { env: 'staging', note: 'token=SUPER_SECRET_TOKEN' },
        }),
      'validation_error',
      400,
    )
    await assertHelmxError(
      () =>
        svc.savePreset({
          name: 'has-redacted',
          workflowName: 'deploy',
          args: { env: 'staging', note: '[REDACTED]' },
        }),
      'validation_error',
      400,
    )

    // 4. Launch staging preset with shallow args override; prod preset stays isolated with no lastRun
    const run1 = await svc.run({ preset: stagingRes.preset.id, args: { note: 'hotfix' } })
    await svc.wait(run1.id)
    const inspected1 = svc.getRun(run1.id)
    assert.equal(inspected1.status, 'completed')
    assert.equal(inspected1.presetId, stagingRes.preset.id)
    assert.equal(inspected1.presetName, '发布测试环境')
    assert.equal(inspected1.nodeId, 'node-staging')
    assert.equal(inspected1.cwd, '/srv/staging')
    assert.deepEqual(inspected1.result, { env: 'staging', tag: 'rc-1', note: 'hotfix' })
    assert.deepEqual(inspected1.args, { env: 'staging', tag: 'rc-1', note: 'hotfix' })

    const listedAfterRun = svc.listPresets()
    const stagingView = listedAfterRun.find((p) => p.id === stagingRes.preset.id)!
    const prodView = listedAfterRun.find((p) => p.id === 'deploy-prod')!
    assert.equal(stagingView.lastRun?.id, run1.id)
    assert.equal(stagingView.lastRun?.status, 'completed')
    assert.equal(prodView.lastRun, undefined, '同一工作流的不同预设 lastRun 必须按 presetId 严格隔离')

    // 5. Offline target node fails fast with 409 node_offline
    onlineNodes.delete('node-prod')
    await assertHelmxError(() => svc.run({ preset: 'deploy-prod' }), 'node_offline', 409)
    onlineNodes.add('node-prod')

    // 6. Preset with standalone target refuses conversationId cleanly
    await assertHelmxError(
      () => svc.run({ preset: 'deploy-prod', conversationId: 1 }),
      'validation_error',
      400,
    )

    // 7. Schema tightening flips health to invalid_args; deleting workflow flips health to missing_workflow
    await svc.save({ script: DEPLOY_SCRIPT_V2, overwrite: true })
    const invalidHealth = svc.getPreset('deploy-prod').health
    assert.equal(invalidHealth.status, 'invalid_args')
    assert.ok((invalidHealth.message ?? '').length > 0)

    svc.delete('deploy')
    assert.equal(svc.getPreset('deploy-prod').health.status, 'missing_workflow')
    await assertHelmxError(() => svc.run({ preset: 'deploy-prod' }), 'not_found', 404)

    // 8. Delete preset
    const del = await svc.deletePreset('deploy-prod')
    assert.deepEqual(del, { deleted: true, id: 'deploy-prod' })
    await assertHelmxError(() => svc.deletePreset('deploy-prod'), 'not_found', 404)
  } finally {
    await svc.close()
  }

  // 9. Reload across restart preserves remaining preset in KV
  const svc2 = new WorkflowService({
    dataDir,
    kv: runsKv,
    presetsKv,
    host: makeHost({ onlineNodes }),
  })
  await svc2.init()
  try {
    const reloaded = svc2.listPresets()
    assert.equal(reloaded.length, 1)
    assert.equal(reloaded[0]!.name, '发布测试环境')
  } finally {
    await svc2.close()
  }
})

test('rerunFromRunId 全新重跑（可无限次重跑、重读最新脚本、继承 presetId）与 SecretStash 脱敏防线', async () => {
  const dataDir = mkdtempSync(join(tmpRoot, 'rerun-'))
  const runsKv = createMemoryKvStore<RunHeader>()
  const presetsKv = createMemoryKvStore<WorkflowPreset>()
  const svc = new WorkflowService({
    dataDir,
    kv: runsKv,
    presetsKv,
    host: makeHost(),
    redact: (s) => s.replaceAll('MY_LIVE_SECRET', '[REDACTED]'),
  })
  await svc.init()

  try {
    await svc.save({ script: ECHO_SCRIPT })
    const presetRes = await svc.savePreset({
      id: 'echo-preset',
      name: '回显预设',
      workflowName: 'echo-args',
      cwd: '/srv/work',
      args: { mode: 'fast' },
    })

    const r1 = await svc.run({ preset: presetRes.preset.id })
    await svc.wait(r1.id)

    // Update saved script body to verify fresh re-run picks up latest saved definition
    writeFileSync(
      join(dataDir, 'workflows', 'echo-args.js'),
      'export const meta = { name: "echo-args", description: "v2" }\nreturn { v: 2, received: args }\n',
      'utf8',
    )

    // Fresh re-run #1 and #2 from the SAME source runId (unlike resumeFromRunId which 409s on 2nd attempt)
    const r2 = await svc.run({ rerunFromRunId: r1.id })
    await svc.wait(r2.id)
    const r3 = await svc.run({ rerunFromRunId: r1.id })
    await svc.wait(r3.id)

    const s2 = svc.getRun(r2.id)
    const s3 = svc.getRun(r3.id)
    assert.equal(s2.status, 'completed')
    assert.equal(s3.status, 'completed')
    assert.equal(s2.replayedFrom, undefined, '全新重跑不得写入 replayedFrom 账本接管关系')
    assert.equal(s2.presetId, 'echo-preset')
    assert.equal(s2.cwd, '/srv/work')
    assert.deepEqual(s2.result, { v: 2, received: { mode: 'fast' } })
    assert.deepEqual(s3.result, { v: 2, received: { mode: 'fast' } })

    // Clone preset from historical run with unredacted args
    const cloned = await svc.savePreset({
      name: '从运行克隆',
      fromRunId: r2.id,
    })
    assert.equal(cloned.preset.workflowName, 'echo-args')
    assert.equal(cloned.preset.cwd, '/srv/work')
    assert.deepEqual(cloned.preset.args, { mode: 'fast' })

    // Secret redaction guard: run with secret in args sets argsRedacted: true on inspect
    const secretRun = await svc.run({
      name: 'echo-args',
      args: { apiKey: 'MY_LIVE_SECRET', env: 'prod' },
    })
    await svc.wait(secretRun.id)
    const inspectedSecret = svc.getRun(secretRun.id)
    assert.equal(inspectedSecret.argsRedacted, true)
    assert.deepEqual(inspectedSecret.args, { apiKey: '[REDACTED]', env: 'prod' })

    // Both rerunFromRunId and preset_save(fromRunId) MUST refuse redacted args with 409
    await assertHelmxError(
      () => svc.run({ rerunFromRunId: secretRun.id }),
      'redacted_args_cannot_replay',
      409,
    )
    await assertHelmxError(
      () => svc.savePreset({ name: 'bad-clone', fromRunId: secretRun.id }),
      'redacted_args_cannot_replay',
      409,
    )

    // Explicit non-secret args override succeeds cleanly
    const overrideRun = await svc.run({
      rerunFromRunId: secretRun.id,
      args: { apiKey: 'fresh-non-secret', env: 'prod' },
    })
    await svc.wait(overrideRun.id)
    assert.equal(svc.getRun(overrideRun.id).status, 'completed')
    assert.equal(svc.getRun(overrideRun.id).argsRedacted, undefined)
  } finally {
    await svc.close()
  }
})

test('插件边界契约：preset_* 动作五端元数据、侧栏 standaloneRunningCount 角标与 helmx.search 预设优先推荐', async () => {
  const dataDir = mkdtempSync(join(tmpRoot, 'plugin-'))
  class PresetTestBackend extends PluginHostBackendFixtureBase {
    override listConversations() {
      return []
    }
    override getConversation(): never {
      throw new HelmxError('not_found', 'no conv', 404)
    }
    override getConversationOwnership() {
      return 'human' as const
    }
    override redact(text: string): string {
      return text
    }
    override onEvent() {
      return () => {}
    }
    override emitEvent() {}
    override skills = {
      ensureSkill: async () => {},
      readFile: async () => {
        throw new HelmxError('not_found', 'no skill', 404)
      },
      list: async () => [],
    }
    nodeIpc = {
      isOnline: () => true,
      listNodes: () => [],
    }
  }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: new PresetTestBackend(),
    docs: new MemoryDocStore(),
    sessionDocs: new MemorySessionDocStore(),
    kv: new MemoryKvStore(),
  })
  await host.register(createWorkflowPlugin())

  try {
    const actions = host.listActions().filter((a) => a.pluginId === WORKFLOW_PLUGIN_ID)
    const byId = new Map(actions.map((a) => [a.id, a]))
    for (const [id, cliCmd] of [
      ['preset_list', ['workflows', 'presets']],
      ['preset_save', ['workflows', 'preset-save']],
      ['preset_delete', ['workflows', 'preset-delete']],
    ] as const) {
      const spec = byId.get(id)
      assert.ok(spec !== undefined, `missing action ${id}`)
      assert.equal(spec.visibility, 'public')
      assert.equal(spec.exposeToPrompt, false)
      assert.deepEqual(spec.cli?.command, [...cliCmd])
    }
    assert.equal(byId.get('preset_list')!.idempotent, true)

    // Sidebar item badge points to standaloneRunningCount (not chat subagents) and reads the plugin-owned
    // semantic tone: without toneField the host defaults a count badge to 'warn' (solid yellow "blocked")
    // for every in-flight standalone run.
    const sidebarItems = host.listUi().filter((u) => u.pluginId === WORKFLOW_PLUGIN_ID && u.surface === 'sidebar.item')
    const libItem = sidebarItems.find((u) => (u.spec as { id?: string }).id === 'workflow-library')
    assert.ok(libItem !== undefined)
    const libSpec = libItem.spec as { quickEntry?: unknown; order?: unknown; badge?: unknown }
    assert.equal(libSpec.quickEntry, true, 'workflow library is promoted to top-level Activity Rail quickEntry (excluded from Views list)')
    assert.equal(libSpec.order, 21, 'workflow library sits directly below Terminal (order 20) in Activity Rail')
    assert.deepEqual(libSpec.badge, {
      doc: 'runs-signal',
      countField: 'standaloneRunningCount',
      toneField: 'tone',
    })

    // Create a saved workflow & preset through real action pipeline
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: ECHO_SCRIPT })
    const savedPreset = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', {
      id: 'fast-echo',
      name: '高频回显脚本',
      workflowName: 'echo-args',
      args: { ok: true },
    })) as { created: boolean; preset: { id: string } }
    assert.equal(savedPreset.created, true)

    // Omnibox helmx.search indexes presets and ranks them before definitions in suggest()
    const providers = host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)
    assert.ok(providers.length > 0)
    const searchProvider = providers[0]!.impl
    const controller = new AbortController()
    const suggested = await searchProvider.suggest!(
      { limit: 10, surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' } },
      controller.signal,
    )
    assert.ok(suggested.length >= 2)
    assert.equal(suggested[0]!.id, 'preset:fast-echo')
    assert.equal(suggested[0]!.target, 'screen:builtin:workflow/library?preset=fast-echo')
    assert.equal(suggested[1]!.id, 'workflow:echo-args')

    const hits = await searchProvider.search({ query: '高频回显', limit: 10 }, controller.signal)
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.id, 'preset:fast-echo')

    // Run via preset & filter runs by presetId
    const started = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      preset: 'fast-echo',
      wait: true,
    })) as { run: { id: string; presetId?: string; status: string } }
    assert.equal(started.run.status, 'completed')
    assert.equal(started.run.presetId, 'fast-echo')

    const filteredRuns = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'runs', {
      presetId: 'fast-echo',
    })) as { runs: Array<{ id: string }> }
    assert.deepEqual(
      filteredRuns.runs.map((r) => r.id),
      [started.run.id],
    )
  } finally {
    await host.dispose()
  }
})

test('helmx.search 索引工作流运行明细/参数字段/secondaryAction，过滤子代理，折叠历史运行并支持 pinned 预设置顶排序', async () => {
  const dataDir = mkdtempSync(join(tmpRoot, 'wf-search-runs-'))
  class SearchTestBackend extends PluginHostBackendFixtureBase {
    override listConversations() {
      return []
    }
    override getConversation(): never {
      throw new HelmxError('not_found', 'no conv', 404)
    }
    override getConversationOwnership() {
      return 'human' as const
    }
    override redact(text: string): string {
      return text
    }
    override onEvent() {
      return () => {}
    }
    override emitEvent() {}
    override skills = {
      ensureSkill: async () => {},
      readFile: async () => {
        throw new HelmxError('not_found', 'no skill', 404)
      },
      list: async () => [],
    }
    nodeIpc = {
      isOnline: () => true,
      listNodes: () => [],
    }
  }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: new SearchTestBackend(),
    docs: new MemoryDocStore(),
    sessionDocs: new MemorySessionDocStore(),
    kv: new MemoryKvStore(),
  })
  await host.register(createWorkflowPlugin())
  try {
    const REQUIRED_ARG_SCRIPT = `export const meta = {
  name: "sync-billing",
  description: "Sync monthly billing rows",
  inputSchema: {
    type: "object",
    properties: {
      tenantCode: { type: "string", title: "Tenant Code", description: "Target billing tenant slug" },
      dryRun: { type: "boolean", default: true },
    },
    required: ["tenantCode"],
  },
}
if (args.tenantCode === "boom") throw new Error("billing_gateway_timeout_504")
return { synced: "invoice-batch-2026-q4", tenant: args.tenantCode }
`
    const ZERO_ARG_SCRIPT = `export const meta = {
  name: "quick-ping",
  description: "Health ping without required args",
  phases: [{ title: "Probe", detail: "Check cluster heartbeat latency" }],
}
return { pong: "cluster-green-ok" }
`
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: REQUIRED_ARG_SCRIPT })
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: ZERO_ARG_SCRIPT })

    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', {
      id: 'preset-regular',
      name: '普通账单同步',
      workflowName: 'sync-billing',
      args: { tenantCode: 'acme-prod', dryRun: true },
    })
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', {
      id: 'preset-pinned',
      name: '置顶健康检查',
      workflowName: 'quick-ping',
      pinned: true,
      confirmBeforeRun: true,
    })

    // Pinned preset always ranks first in preset_list
    const presetsRes = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_list', {})) as {
      presets: Array<{ id: string; pinned?: boolean }>
    }
    assert.equal(presetsRes.presets[0]!.id, 'preset-pinned')
    assert.equal(presetsRes.presets[0]!.pinned, true)

    // Launch multiple completed runs and one failed run
    const r1 = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      preset: 'preset-regular',
      wait: true,
    })) as { run: { id: string } }
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { preset: 'preset-regular', wait: true })
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { preset: 'preset-regular', wait: true })
    let failedRunId: string | undefined
    try {
      await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
        name: 'sync-billing',
        args: { tenantCode: 'boom' },
        wait: true,
      })
    } catch (err) {
      failedRunId = (err as { details?: { runId?: string } }).details?.runId
    }
    assert.ok(failedRunId !== undefined, 'failed run should record runId')

    const providers = host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)
    const searchProvider = providers[0]!.impl
    const signal = new AbortController().signal

    // 1) Search by runId hits the exact workflow run with ?tab=runs&run=<id>
    const byId = await searchProvider.search({ query: r1.run.id, limit: 8 }, signal)
    assert.equal(byId[0]?.id, `run:${r1.run.id}`)
    assert.equal(byId[0]?.target, `screen:builtin:workflow/library?tab=runs&run=${encodeURIComponent(r1.run.id)}`)

    // 2) Search by run error detail surfaces failed run
    const byError = await searchProvider.search({ query: 'billing_gateway_timeout_504', limit: 8 }, signal)
    assert.ok(byError.some((item) => item.id === `run:${failedRunId}`))

    // 3) Search by run resultPreview detail surfaces matching run
    const byResult = await searchProvider.search({ query: 'invoice-batch-2026-q4', limit: 8 }, signal)
    assert.ok(byResult.some((item) => item.id.startsWith('run:')))

    // 4) Search by inputSchema description & phase detail & preset args
    const bySchema = await searchProvider.search({ query: 'tenant slug', limit: 8 }, signal)
    assert.ok(bySchema.some((item) => item.id === 'workflow:sync-billing'))
    const byPhaseDetail = await searchProvider.search({ query: 'heartbeat latency', limit: 8 }, signal)
    assert.ok(byPhaseDetail.some((item) => item.id === 'workflow:quick-ping'))
    const byPresetArg = await searchProvider.search({ query: 'acme-prod', limit: 8 }, signal)
    assert.ok(byPresetArg.some((item) => item.id === 'preset:preset-regular'))

    // 5) Preset & definition rank ahead of collapsed completed runs; secondaryAction uses in-place actionId: 'run'
    const byName = await searchProvider.search({ query: 'sync-billing', limit: 8 }, signal)
    assert.equal(byName[0]?.id, 'workflow:sync-billing')
    assert.equal(byName[0]?.secondaryAction, undefined, 'required-arg workflow must omit quick-run secondaryAction')
    const presetHit = byName.find((item) => item.id === 'preset:preset-regular')
    assert.deepEqual(presetHit?.secondaryAction, {
      label: { en: 'Run', 'zh-CN': '运行' },
      icon: 'play',
      actionId: 'run',
      input: { preset: 'preset-regular' },
    })
    const quickPingResults = await searchProvider.search({ query: 'quick-ping', limit: 8 }, signal)
    const quickPingHit = quickPingResults.find((item) => item.id === 'workflow:quick-ping')
    assert.deepEqual(quickPingHit?.secondaryAction, {
      label: { en: 'Run', 'zh-CN': '运行' },
      icon: 'play',
      actionId: 'run',
      input: { name: 'quick-ping' },
    })
    const pinnedPresetHit = quickPingResults.find((item) => item.id === 'preset:preset-pinned')
    assert.deepEqual(pinnedPresetHit?.secondaryAction, {
      label: { en: 'Run', 'zh-CN': '运行' },
      icon: 'play',
      actionId: 'run',
      input: { preset: 'preset-pinned' },
      confirm: {
        title: { en: 'Confirm preset run', 'zh-CN': '确认运行预设' },
        description: {
          en: 'Launch preset "置顶健康检查" (quick-ping on local)?',
          'zh-CN': '确定运行快捷预设“置顶健康检查”（quick-ping，目标：local）吗？',
        },
        confirmText: { en: 'Run preset', 'zh-CN': '确认运行' },
      },
    })
    const completedRunHits = byName.filter((item) => item.id.startsWith('run:') && item.id !== `run:${failedRunId}`)
    assert.ok(completedRunHits.length <= 2, 'settled runs of the same group must be collapsed to <= 2')

    // 6) suggest() on tab=runs surfaces attention/recent runs first; default tab surfaces failed run + pinned preset first
    const runsTabSuggest = await searchProvider.suggest!(
      {
        limit: 8,
        surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library', params: { tab: 'runs' } },
      },
      signal,
    )
    assert.equal(runsTabSuggest[0]?.id, `run:${failedRunId}`)
    const defsTabSuggest = await searchProvider.suggest!(
      { limit: 8, surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' } },
      signal,
    )
    assert.equal(defsTabSuggest[0]?.id, `run:${failedRunId}`)
    assert.equal(defsTabSuggest[1]?.id, 'preset:preset-pinned')

    // 7) Direct provider guard: excludes kind='subagent' runs (already covered by kernel conversation FTS5)
    const isolatedProvider = createWorkflowSearchProvider({
      listPresets: () => [],
      listDefinitions: () => [],
      listRuns: () => [
        {
          id: 'wf_subagent_hidden',
          name: 'secret-subagent-marker',
          kind: 'subagent',
          conversationId: 9,
          status: 'completed',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'wf_node_visible',
          name: 'node-backup',
          kind: 'workflow',
          runtime: 'node',
          status: 'completed',
          resultPreview: 'backup-snapshot-99',
          createdAt: 900,
          updatedAt: 900,
        },
      ],
      redact: (s) => s,
    })
    assert.deepEqual(await isolatedProvider.search({ query: 'secret-subagent-marker', limit: 8 }, signal), [])
    const nodeHits = await isolatedProvider.search({ query: 'backup-snapshot-99', limit: 8 }, signal)
    assert.equal(nodeHits.length, 1)
    assert.equal(nodeHits[0]?.id, 'run:wf_node_visible')
    assert.equal(nodeHits[0]?.icon, 'terminal')
  } finally {
    await host.dispose()
  }
})
