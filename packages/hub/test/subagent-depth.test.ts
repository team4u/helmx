/**
 * Subagent, workflow & swarm nesting depth contract (default ceiling 1, explicit maxSubagentDepth 2..5,
 * restart persistence, corrupt registry fail-closed, plugin config, and fork default leaf ceiling).
 */
import { fauxToolMsg } from '@helmx/kernel/testing'
import { fauxAssistantMessage, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { createEnvFabric } from '@helmx/envfabric'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { withWorkflowSpawnMeta, type WorkflowRunSummary } from '@helmx/plugins/contracts'
import { createMentionsPlugin } from '@helmx/plugins/mentions'
import { createSwarmPlugin } from '@helmx/plugins/swarm'
import { createWorkflowPlugin } from '@helmx/plugins/workflow'
import { HelmxError } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, test } from 'vitest'
import {
  cleanupDir,
  createHubTestApp,
  isHelmxErr,
  makeFauxProvider,
  makeTempDir,
  runTurn,
  type FauxProviderHandle,
  type HubTestApp,
} from './helpers/hub-test-env.js'

let rootDir: string
beforeAll(async () => { rootDir = await makeTempDir('helmx-subagent-depth-test-') })
afterAll(async () => { await cleanupDir(rootDir) })

function readRegistryRaw(dataDir: string): Record<string, Record<string, unknown>> {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare("SELECT conversation_id, value FROM helmx_plugin_session_docs WHERE plugin_id = 'builtin:workflow' AND name = 'depth'").all() as Array<{ conversation_id: number; value: string }>
    return Object.fromEntries(rows.map((r) => [String(r.conversation_id), JSON.parse(r.value) as Record<string, unknown>]))
  } finally { db.close() }
}

function writeDepthSessionDocRaw(dataDir: string, conversationId: number, value: unknown): void {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'))
  try {
    db.prepare(`INSERT INTO helmx_plugin_session_docs (plugin_id, name, conversation_id, value, updated_at) VALUES ('builtin:workflow', 'depth', ?, ?, ?) ON CONFLICT(plugin_id, name, conversation_id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(conversationId, JSON.stringify(value), Date.now())
  } finally { db.close() }
}

function registryEntry(dataDir: string, conversationId: number): Record<string, unknown> {
  const raw = readRegistryRaw(dataDir)[String(conversationId)]
  assert.ok(raw && typeof raw === 'object', `conversation ${conversationId} missing from depth sessionDoc`)
  return raw
}

function captureModelRequest(messages: readonly unknown[]) {
  const sectionsById: Record<string, string> = {}
  const userTexts: string[] = []
  let lastNonSystemRole: string | undefined, lastToolName: string | undefined
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, unknown>
    if (m.role === 'system' && m.sections && typeof m.sections === 'object') {
      for (const [k, v] of Object.entries(m.sections as Record<string, unknown>)) if (typeof v === 'string') sectionsById[k] = v
      continue
    }
    if (typeof m.role === 'string') { lastNonSystemRole = m.role; lastToolName = typeof m.toolName === 'string' ? m.toolName : undefined }
    if (m.role === 'user') {
      if (typeof m.content === 'string') userTexts.push(m.content)
      else if (Array.isArray(m.content)) for (const b of m.content) if (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string') userTexts.push((b as { text: string }).text)
    }
  }
  return { toolNames: getCurrentTools(messages as never).map((t) => t.name), sectionsById, userTexts, lastNonSystemRole, lastToolName }
}

async function openDepthApp(dir: string, faux = makeFauxProvider()) {
  const { app } = await createHubTestApp({
    builtinFactories: [createMentionsPlugin, createWorkflowPlugin, createSwarmPlugin],
    dataDir: dir, cwd: dir, providers: [faux.provider],
  })
  return { app, faux }
}

async function openMinimalDepthRuntime(dataDir: string, provider: FauxProviderHandle['provider']) {
  const runtime = await KernelRuntime.open({
    execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(),
    dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [provider], autoResume: false,
  })
  try {
    await runtime.plugins.register(createWorkflowPlugin())
    await runtime.start()
    return runtime
  } catch (err) { await runtime.close().catch(() => {}); throw err }
}

async function spawnOne(app: HubTestApp, faux: FauxProviderHandle, parent: number, meta?: Record<string, Record<string, unknown>>): Promise<number> {
  let childId: number | undefined
  faux.setResponses([fauxAssistantMessage(`subagent ${parent} answer`)])
  await app.kernel.agentSpawn.spawnAgent({
    parentConversationId: parent, prompt: `from ${parent} derive`, ...(meta ? { meta: meta as never } : {}),
    onResolved: (i) => { if (i.conversationId !== undefined) childId = i.conversationId },
  })
  assert.ok(childId !== undefined)
  return childId
}

const isDepthExceeded = (depth?: number, max?: number) => (err: unknown) => {
  assert.ok(err instanceof HelmxError && err.code === 'subagent_depth_exceeded' && err.status === 403)
  const d = err.details as { depth?: number; maxSubagentDepth?: number } | undefined
  if (depth !== undefined) assert.equal(d?.depth, depth)
  if (max !== undefined) assert.equal(d?.maxSubagentDepth, max)
  return true
}

const runWf = (kernel: HubTestApp['kernel'], conversationId: number, script: string, wait = false) =>
  kernel.plugins.invokeAction('builtin:workflow', 'run', { script, conversationId, ...(wait ? { wait: true } : {}) }) as Promise<{ run: { status: string; result: unknown; nodes?: Array<{ conversationId?: number }> } }>

describe('workflow & swarm subagent depth contract (default ceiling 1)', () => {
  let sharedDir: string
  let sharedFaux: FauxProviderHandle
  let sharedApp: HubTestApp
  const observedTools = new Map<number, string[]>()
  const observedSections = new Map<number, Record<string, string>>()

  beforeAll(async () => {
    sharedDir = await makeTempDir('helmx-subagent-depth-shared-')
    ;({ app: sharedApp, faux: sharedFaux } = await openDepthApp(sharedDir))
    await sharedApp.kernel.services.profiles.save({ id: 'reviewer', name: '评审专家' })
    await sharedApp.kernel.plugins.register({
      id: 'test:depth-observer', name: 'deep observer',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((turn) => {
          const p = turn as unknown as { conversation: { id: number }; tools: Array<{ name: string }>; sections: Array<{ id: string; text: string }> }
          observedTools.set(p.conversation.id, p.tools.map((t) => t.name))
          observedSections.set(p.conversation.id, Object.fromEntries(p.sections.map((s) => [s.id, s.text])))
        }, { priority: -200 })
      },
    })
  })
  afterAll(async () => { await sharedApp?.close().catch(() => {}); if (sharedDir) await cleanupDir(sharedDir) })

  const createSharedRoot = async (title: string) =>
    (await sharedApp.kernel.conversations.createConversation({ title, profileId: 'assistant', cwd: sharedDir })).id

  test('top-level spawn depth=1 defaults to leaf (ceiling=1): strips dispatch tools & catalog, rejects spawnAgent/run with 403', async () => {
    const rootId = await createSharedRoot('depth1-default-leaf')
    await runTurn({ kernel: sharedApp.kernel, faux: sharedFaux }, rootId, 'derive default depth-1', [
      fauxToolMsg('subagent', { prompt: 'sub-task', background: false }),
      fauxAssistantMessage('subagent answer'),
      fauxAssistantMessage('main turn complete'),
    ])
    assert.ok(observedTools.get(rootId)?.includes('subagent') && observedTools.get(rootId)?.includes('SubagentWorkflow'))
    assert.equal(typeof observedSections.get(rootId)?.['mentions.catalog'], 'string')

    const child = sharedApp.kernel.conversations.listConversations().find((c) => c.parentConversationId === rootId)!
    await sharedApp.kernel.kvStore.flush()
    const entry = registryEntry(sharedDir, child.id)
    assert.deepEqual([entry.depth, entry.parentConversationId, entry.maxSubagentDepth], [1, rootId, 1])

    await runTurn({ kernel: sharedApp.kernel, faux: sharedFaux }, child.id, 'direct turn on depth-1 leaf', [fauxAssistantMessage('leaf answer')])
    const childTools = observedTools.get(child.id)!
    assert.deepEqual([childTools.includes('subagent'), childTools.includes('SubagentWorkflow'), childTools.includes('bash'), observedSections.get(child.id)?.['mentions.catalog']], [false, false, true, undefined])

    const beforeIds = new Set(((await sharedApp.kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: Array<{ id: string }> }).runs.map((r) => r.id))
    await assert.rejects(() => sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: child.id, prompt: 'depth2', isolation: 'worktree' }), isDepthExceeded(1, 1))
    await assert.rejects(() => runWf(sharedApp.kernel, child.id, 'export const meta = { name: "blocked", description: "d" }\nreturn 1'), isDepthExceeded())
    const runs = ((await sharedApp.kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: Array<{ id: string }> }).runs
    assert.equal(runs.filter((r) => !beforeIds.has(r.id)).length, 0)
  })

  test('workflow run from top-level spawns engine node at depth=1 (default ceiling=1) and rejects nested spawns/runs', async () => {
    const rootId = await createSharedRoot('depth1-workflow-node')
    sharedFaux.setResponses([fauxAssistantMessage('engine node answer')])
    const { run } = await runWf(sharedApp.kernel, rootId, 'export const meta = { name: "root-node", description: "d" }\nreturn await agent("node task")', true)
    assert.equal(run.status, 'completed')
    const nodeConv = run.nodes!.find((n) => n.conversationId !== undefined)!.conversationId!
    await sharedApp.kernel.kvStore.flush()
    const entry = registryEntry(sharedDir, nodeConv)
    assert.deepEqual([entry.depth, entry.parentConversationId, entry.maxSubagentDepth], [1, rootId, 1])
    await assert.rejects(() => sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: nodeConv, prompt: 'nested' }), isDepthExceeded())
    await assert.rejects(() => runWf(sharedApp.kernel, nodeConv, 'export const meta = { name: "nested-wf", description: "d" }\nreturn 1'), isDepthExceeded())
  })

  test('explicit maxSubagentDepth=2 permits depth-1 -> depth-2 via subagent tool and workflow run; depth-2 strips dispatch tools', async () => {
    const rootId = await createSharedRoot('depth2-explicit')
    await runTurn({ kernel: sharedApp.kernel, faux: sharedFaux }, rootId, 'derive depth 2', [
      fauxToolMsg('subagent', { prompt: 'layer 1', maxSubagentDepth: 2, background: false }),
      fauxToolMsg('subagent', { prompt: 'layer 2', background: false }),
      fauxAssistantMessage('layer 2 answer'),
      fauxAssistantMessage('layer 1 complete'),
      fauxAssistantMessage('main complete'),
    ])
    const child1 = sharedApp.kernel.conversations.listConversations().find((c) => c.parentConversationId === rootId)!
    await sharedApp.kernel.conversations.waitForIdle(child1.id)
    const child2 = sharedApp.kernel.conversations.listConversations().find((c) => c.parentConversationId === child1.id)!

    assert.ok(observedTools.get(child1.id)?.includes('subagent') && observedTools.get(child1.id)?.includes('SubagentWorkflow') && typeof observedSections.get(child1.id)?.['mentions.catalog'] === 'string')
    await sharedApp.kernel.kvStore.flush()
    assert.deepEqual([registryEntry(sharedDir, child1.id).depth, registryEntry(sharedDir, child1.id).maxSubagentDepth], [1, 2])
    assert.deepEqual([registryEntry(sharedDir, child2.id).depth, registryEntry(sharedDir, child2.id).parentConversationId, registryEntry(sharedDir, child2.id).maxSubagentDepth], [2, child1.id, 2])

    await runTurn({ kernel: sharedApp.kernel, faux: sharedFaux }, child2.id, 'leaf turn', [fauxAssistantMessage('leaf')])
    const leafTools = observedTools.get(child2.id)!
    assert.deepEqual([leafTools.includes('subagent'), leafTools.includes('SubagentWorkflow'), leafTools.includes('bash'), observedSections.get(child2.id)?.['mentions.catalog']], [false, false, true, undefined])
    await assert.rejects(() => sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: child2.id, prompt: 'depth3' }), isDepthExceeded(2, 2))

    sharedFaux.setResponses([fauxAssistantMessage('node depth-2')])
    const { run } = await runWf(sharedApp.kernel, child1.id, 'export const meta = { name: "depth2-wf", description: "d" }\nreturn await agent("node task")', true)
    assert.equal(run.status, 'completed')
    const nodeConv = run.nodes!.find((n) => n.conversationId !== undefined)!.conversationId!
    await sharedApp.kernel.kvStore.flush()
    assert.deepEqual([registryEntry(sharedDir, nodeConv).depth, registryEntry(sharedDir, nodeConv).maxSubagentDepth], [2, 2])
    await assert.rejects(() => sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: nodeConv, prompt: 'depth3' }), isDepthExceeded())
  })

  test('run_action retargeting an ancestor keeps the real caller depth and ceiling across restarts', async () => {
    const dir = join(rootDir, 'cross-depth')
    const { app, faux } = await openDepthApp(dir)
    const { plugins, conversations } = app.kernel
    const dispatch = (prompt: string) => fauxToolMsg('run_action', {
      actionId: 'builtin:workflow.subagent', input: { conversationId: 1, prompt, background: false },
    })
    let leaf: number
    try {
      await plugins.setConfig('builtin:workflow', { maxSubagentDepth: 2 })
      await runTurn({ kernel: app.kernel, faux }, 1, 'retarget', [
        fauxToolMsg('subagent', { prompt: 'first', background: false }), dispatch('second'), dispatch('third'),
        fauxAssistantMessage('leaf done'), fauxAssistantMessage('first done'), fauxAssistantMessage('root done'),
      ])
      const children = conversations.listConversations().filter(c => c.parentConversationId === 1).sort((a, b) => a.id - b.id)
      assert.equal(children.length, 2)
      leaf = children[1]!.id
      await app.kernel.sessionDocStore.flush()
      const entry = registryEntry(dir, leaf)
      assert.deepEqual([entry.depth, entry.maxSubagentDepth, entry.parentConversationId], [2, 2, 1])
      const { runs } = await plugins.invokeAction('builtin:workflow', 'runs', { conversationId: 1 }) as { runs: WorkflowRunSummary[] }
      assert.equal(runs.length, 2)
      const first = registryEntry(dir, children[0]!.id)
      assert.equal(runs.find(r => r.id === entry.runId)?.source?.upstreamExecutionId, first.runId)
      assert.match(JSON.stringify((await conversations.getConversationDetail(leaf, { limit: 30 })).entries), /subagent_depth_exceeded|已达上限/)
    } finally { await app.close() }
    const second = await openDepthApp(dir)
    try {
      await assert.rejects(() => second.app.kernel.plugins.invokeAction('builtin:workflow', 'subagent', {
        conversationId: 1, prompt: 'third after restart', maxSubagentDepth: 5,
      }, { conversationId: leaf }), isDepthExceeded(2, 2))
    } finally { await second.app.close() }
  })

  test('cross-conversation run, run_graph, standalone and resume inherit the stricter managed parent', async () => {
    const parent = await createSharedRoot('cross-graph-depth')
    const caller = await spawnOne(sharedApp, sharedFaux, parent, withWorkflowSpawnMeta(undefined, { maxSubagentDepth: 2 }))
    const { plugins, conversations, sessionDocStore } = sharedApp.kernel
    const invoke = (action: string, input: object) => plugins.invokeAction('builtin:workflow', action, input, { conversationId: caller })
    const script = 'export const meta = { name: "cross", description: "d" }\nreturn agent("level 2")'
    for (const standalone of [false, true]) {
      sharedFaux.setResponses([fauxAssistantMessage('ok')])
      const { run } = await invoke('run', { script, wait: true, ...(standalone ? { standalone } : { conversationId: parent }) }) as { run: WorkflowRunSummary }
      const id = run.nodes![0]!.conversationId!
      await sessionDocStore.flush()
      const entry = registryEntry(sharedDir, id)
      assert.deepEqual([entry.depth, entry.maxSubagentDepth, entry.parentConversationId], [2, 2, run.carrierConversationId ?? parent])
    }
    sharedFaux.setResponses([fauxAssistantMessage('graph')])
    const graph = await invoke('run_graph', { conversationId: parent, script, background: false }) as { summary: WorkflowRunSummary }
    await sessionDocStore.flush()
    assert.equal(registryEntry(sharedDir, graph.summary.nodes![0]!.conversationId!).depth, 2)
    const sibling = await spawnOne(sharedApp, sharedFaux, parent, withWorkflowSpawnMeta(undefined, { maxSubagentDepth: 4 }))
    await assert.rejects(() => invoke('subagent', { conversationId: parent, prompt: 'raise', maxSubagentDepth: 3, background: false }), isHelmxErr('validation_error'))
    sharedFaux.setResponses([fauxAssistantMessage('resumed')])
    await invoke('subagent', { conversationId: parent, prompt: 'resume sibling', resume: String(sibling), background: false })
    await sessionDocStore.flush()
    const resumed = registryEntry(sharedDir, sibling)
    assert.deepEqual([resumed.depth, resumed.maxSubagentDepth, conversations.getConversation(sibling).parentConversationId], [2, 2, parent])
  })

  test('DSL relay through a root conversation keeps the managed target ceiling and durable upstream', async () => {
    const dir = join(rootDir, 'nested-depth')
    const { app, faux } = await openDepthApp(dir)
    const { plugins } = app.kernel
    let outerId: string, innerId: string, childRunId: string
    try {
      const target = await spawnOne(app, faux, 1, withWorkflowSpawnMeta(undefined, { maxSubagentDepth: 2 }))
      const inner = `export const meta = { name: 'relay', description: 'd' }
        return (await action('builtin:workflow.subagent', { prompt: 'relay', conversationId: 1, background: false })).runId`
      const script = `export const meta = { name: 'outer', description: 'd' }
        return (await action('builtin:workflow.run', { script: ${JSON.stringify(inner)}, wait: true })).run`
      faux.setResponses([fauxAssistantMessage('relay done')])
      const { run } = await plugins.invokeAction('builtin:workflow', 'run', { script, wait: true, conversationId: target }, { conversationId: 1 }) as { run: WorkflowRunSummary }
      outerId = run.id
      const nested = run.result as WorkflowRunSummary
      innerId = nested.id
      childRunId = String(nested.result)
      assert.equal(nested.conversationId, 1)
    } finally { await app.close() }
    const next = await openDepthApp(dir)
    try {
      const { runs } = await next.app.kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: 1 }) as { runs: WorkflowRunSummary[] }
      const child = runs.find(r => r.id === childRunId)!
      assert.deepEqual(runs.find(r => r.id === innerId)?.source, { conversationId: 1, upstreamExecutionId: outerId })
      assert.deepEqual(child.source, { conversationId: 1, upstreamExecutionId: innerId })
      const facts = registryEntry(dir, child.nodes![0]!.conversationId!)
      assert.deepEqual([facts.depth, facts.maxSubagentDepth], [2, 2])
    } finally { await next.app.close() }
  })

  test('retargeting a swarm coordinator also preserves the managed caller ceiling', async () => {
    const { app, faux } = await openDepthApp(join(rootDir, 'cross-worker'))
    try {
      const { plugins } = app.kernel
      await plugins.setConfig('builtin:workflow', { maxSubagentDepth: 4 })
      const caller = await spawnOne(app, faux, 1, withWorkflowSpawnMeta(undefined, { maxSubagentDepth: 2 }))
      const { groupId } = await plugins.invokeAction('builtin:swarm', 'create_group', { title: 'Review' }, { conversationId: 1 }) as { groupId: string }
      const dispatch = (id: number, name: string) => plugins.invokeAction('builtin:swarm', 'dispatch_worker', {
        groupId, name, prompt: 'Review', wake: false,
      }, { conversationId: id }) as Promise<{ workerConversationId: number }>
      const { workerConversationId } = await dispatch(caller, 'second')
      await assert.rejects(() => dispatch(workerConversationId, 'third'), isDepthExceeded(2, 2))
      await assert.rejects(() => plugins.invokeAction('builtin:workflow', 'subagent', {
        conversationId: 1, prompt: 'third',
      }, { conversationId: workerConversationId }), isDepthExceeded(2, 2))
    } finally { await app.close() }
  })

  test('forked conversations and direct createConversation children remain depth 0: spawn and run actions succeed', async () => {
    const rootId = await createSharedRoot('depth-non-managed')
    await runTurn({ kernel: sharedApp.kernel, faux: sharedFaux }, rootId, 'hello', [fauxAssistantMessage('top answer')])
    const entryId = Number((await sharedApp.kernel.conversations.getConversationDetail(rootId, { limit: 10 })).entries.find((e) => Number.isInteger(Number(e.id)) && Number(e.id) > 0)!.id)

    const forked = await sharedApp.kernel.conversations.forkConversation(rootId, { entryId })
    assert.equal(forked.parentConversationId, undefined)
    sharedFaux.setResponses([fauxAssistantMessage('fork spawn')])
    assert.ok(await sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: forked.id, prompt: 'fork spawn' }))
    const { run } = await runWf(sharedApp.kernel, forked.id, 'export const meta = { name: "fork-ok", description: "d" }\nreturn 7', true)
    assert.deepEqual([run.status, run.result], ['completed', 7])

    const directChild = await sharedApp.kernel.conversations.createConversation({ title: 'direct child', profileId: 'assistant', parentConversationId: rootId })
    assert.equal(directChild.parentConversationId, rootId)
    sharedFaux.setResponses([fauxAssistantMessage('direct spawn')])
    assert.ok(await sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: directChild.id, prompt: 'direct spawn' }))
  })

  test('restart restoration: depth facts persist across restarts for default depth-1 leaf and explicit depth-2 subtree', async () => {
    const dir = join(rootDir, 'depth-restart')
    let defaultChildId = 0, granted1 = 0, granted2 = 0
    const first = await openDepthApp(dir)
    try {
      defaultChildId = await spawnOne(first.app, first.faux, 1)
      granted1 = await spawnOne(first.app, first.faux, 1, withWorkflowSpawnMeta(undefined, { maxSubagentDepth: 2 }))
      granted2 = await spawnOne(first.app, first.faux, granted1)
    } finally { await first.app.close() }

    const second = await openDepthApp(dir)
    try {
      await assert.rejects(() => second.app.kernel.agentSpawn.spawnAgent({ parentConversationId: defaultChildId, prompt: 'leaf' }), isDepthExceeded(1, 1))
      await assert.rejects(() => second.app.kernel.agentSpawn.spawnAgent({ parentConversationId: granted2, prompt: 'leaf2' }), isDepthExceeded())
      const newChild2 = await spawnOne(second.app, second.faux, granted1)
      await second.app.kernel.kvStore.flush()
      assert.deepEqual([registryEntry(dir, newChild2).depth, registryEntry(dir, newChild2).maxSubagentDepth], [2, 2])
    } finally { await second.app.close() }
  })

  test('corrupt registry entries missing depth facts or non-boolean forked fail explicitly (subagent_record_invalid)', async () => {
    const dir = join(rootDir, 'depth-corrupt')
    let childId = 0
    const faux = makeFauxProvider()
    const kernel = await openMinimalDepthRuntime(dir, faux.provider)
    try {
      faux.setResponses([fauxAssistantMessage('subagent answer')])
      await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'seed', onResolved: (i) => { if (i.conversationId) childId = i.conversationId } })
      assert.ok(childId > 0)
      await kernel.sessionDocStore.flush()
    } finally { await kernel.close() }

    const existing = registryEntry(dir, childId)
    writeDepthSessionDocRaw(dir, childId, { ...existing, forked: 'yes' })
    await assert.rejects(() => openMinimalDepthRuntime(dir, makeFauxProvider().provider), isHelmxErr('subagent_record_invalid'))
    writeDepthSessionDocRaw(dir, childId, { ...(typeof existing.agentType === 'string' ? { agentType: existing.agentType } : {}), createdAt: existing.createdAt ?? Date.now() })
    await assert.rejects(() => openMinimalDepthRuntime(dir, makeFauxProvider().provider), /深度登记无效/)
  })

  test('explicit depth grant: maxSubagentDepth=3 permits depth 3 as leaf; descendants inherit ceiling; invalid values reject', async () => {
    const rootId = await createSharedRoot('depth3-explicit')
    await sharedApp.kernel.kvStore.flush()
    const beforeKeys = new Set(Object.keys(readRegistryRaw(sharedDir)))

    const c1 = await spawnOne(sharedApp, sharedFaux, rootId, withWorkflowSpawnMeta(undefined, { maxSubagentDepth: 3 }))
    const c2 = await spawnOne(sharedApp, sharedFaux, c1)
    const c3 = await spawnOne(sharedApp, sharedFaux, c2)
    await sharedApp.kernel.kvStore.flush()
    assert.deepEqual([registryEntry(sharedDir, c1).depth, registryEntry(sharedDir, c1).maxSubagentDepth, registryEntry(sharedDir, c2).maxSubagentDepth, registryEntry(sharedDir, c3).depth], [1, 3, 3, 3])
    await assert.rejects(() => sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: c3, prompt: 'd4' }), isDepthExceeded(3, 3))

    for (const [parent, ceiling] of [[rootId, 0], [rootId, 6], [rootId, 2.5], [c1, 4], [c1, 1]] as const) {
      await assert.rejects(() => sharedApp.kernel.agentSpawn.spawnAgent({
        parentConversationId: parent, prompt: 'invalid', meta: withWorkflowSpawnMeta(undefined, { maxSubagentDepth: ceiling }),
      }), isHelmxErr('validation_error'))
    }
    await sharedApp.kernel.kvStore.flush()
    assert.equal(Object.keys(readRegistryRaw(sharedDir)).filter((k) => !beforeKeys.has(k)).length, 3)
  })

  test('plugin config builtin:workflow.maxSubagentDepth defaults to 1, persists across restarts, and rejects invalid values', async () => {
    const dir = join(rootDir, 'depth-wf-config')
    const first = await openDepthApp(dir)
    try {
      assert.equal(first.app.kernel.plugins.getConfig('builtin:workflow').maxSubagentDepth, 1)
      for (const invalid of [0, 99, 2.5, Number.NaN]) {
        await assert.rejects(() => first.app.kernel.plugins.setConfig('builtin:workflow', { maxSubagentDepth: invalid }), /maxSubagentDepth|field maxSubagentDepth/)
      }
      assert.equal(first.app.kernel.plugins.getConfig('builtin:workflow').maxSubagentDepth, 1)
      await first.app.kernel.plugins.setConfig('builtin:workflow', { maxSubagentDepth: 2 })
      const c2 = await spawnOne(first.app, first.faux, await spawnOne(first.app, first.faux, 1))
      await assert.rejects(() => first.app.kernel.agentSpawn.spawnAgent({ parentConversationId: c2, prompt: 'over' }), isDepthExceeded())
    } finally { await first.app.close() }

    const second = await openDepthApp(dir)
    try {
      assert.equal(second.app.kernel.plugins.getConfig('builtin:workflow').maxSubagentDepth, 2)
      const c2 = await spawnOne(second.app, second.faux, await spawnOne(second.app, second.faux, 1))
      await assert.rejects(() => second.app.kernel.agentSpawn.spawnAgent({ parentConversationId: c2, prompt: 'over' }), isDepthExceeded())
      await second.app.kernel.plugins.setConfig('builtin:workflow', { maxSubagentDepth: null })
      assert.equal(second.app.kernel.plugins.getConfig('builtin:workflow').maxSubagentDepth, 1)
      const c1 = await spawnOne(second.app, second.faux, 1)
      await assert.rejects(() => second.app.kernel.agentSpawn.spawnAgent({ parentConversationId: c1, prompt: 'reset' }), isDepthExceeded())
    } finally { await second.app.close() }
  })

  test('fork: true defaults to leaf (ceiling=1) even when global config is 2; persists across restart; explicit maxSubagentDepth=2 opts in', async () => {
    const dir = join(rootDir, 'fork-leaf-default')
    let childIdForResume: number | undefined
    const metas: Record<string, ReturnType<typeof captureModelRequest>> = {}

    const step: FauxResponseFactory = (ctx) => {
      const req = captureModelRequest(ctx.messages)
      const last = req.userTexts.at(-1) ?? ''
      if (req.lastNonSystemRole === 'user' && last.includes('FORK_FACT_42')) { metas.top = req; return fauxAssistantMessage('recorded') }
      if (req.lastNonSystemRole === 'user' && last.includes('delegate forked leaf')) return fauxToolMsg('subagent', { prompt: 'execute forked leaf work', fork: true, background: false }, { id: 'call-fork-leaf' })
      if (req.lastNonSystemRole === 'user' && last.includes('execute forked leaf work')) { metas.child = req; return fauxAssistantMessage('forked leaf finished') }
      if (req.lastNonSystemRole === 'toolResult' && req.lastToolName === 'subagent') return fauxAssistantMessage('parent received')
      if (req.lastNonSystemRole === 'user' && last.includes('resume forked leaf caller')) return fauxToolMsg('subagent', { resume: String(childIdForResume!), prompt: 'resume forked leaf work', background: false }, { id: 'call-fork-resume' })
      if (req.lastNonSystemRole === 'user' && last.includes('resume forked leaf work')) { metas.resumed = req; return fauxAssistantMessage('resumed finished') }
      if (req.lastNonSystemRole === 'user' && last.includes('post-restart forked check')) { metas.restart = req; return fauxAssistantMessage('post-restart ok') }
      throw new Error(`unexpected faux request: role=${req.lastNonSystemRole}, last=${last}`)
    }

    let persistedChildId = 0
    const firstFaux = makeFauxProvider()
    firstFaux.setResponses(Array.from({ length: 16 }, () => step))
    const first = await openDepthApp(dir, firstFaux)
    try {
      await first.app.kernel.plugins.setConfig('builtin:workflow', { maxSubagentDepth: 2 })
      await first.app.kernel.services.profiles.save({ id: 'coder', name: '编码专家' })
      await runTurn({ kernel: first.app.kernel, faux: firstFaux }, 1, 'remember FORK_FACT_42')
      assert.equal(typeof metas.top?.sectionsById['mentions.catalog'], 'string')

      await runTurn({ kernel: first.app.kernel, faux: firstFaux }, 1, 'delegate forked leaf')
      const child = first.app.kernel.conversations.listConversations().find((c) => c.parentConversationId === 1)!
      persistedChildId = childIdForResume = child.id

      await first.app.kernel.kvStore.flush()
      const e = registryEntry(dir, child.id)
      assert.deepEqual([e.depth, e.maxSubagentDepth, e.forked], [1, 1, true])
      assert.deepEqual([metas.child!.toolNames.includes('subagent'), metas.child!.toolNames.includes('SubagentWorkflow'), metas.child!.toolNames.includes('bash'), metas.child!.sectionsById['mentions.catalog']], [false, false, true, undefined])
      const fSec = metas.child!.sectionsById['workflow.forked_context'] ?? ''
      assert.ok(fSec.includes('<forked_subagent_context>') && fSec.includes('ALREADY been fulfilled'))

      await assert.rejects(() => first.app.kernel.agentSpawn.spawnAgent({ parentConversationId: child.id, prompt: 'forbidden' }), isDepthExceeded())
      await assert.rejects(() => runWf(first.app.kernel, child.id, 'export const meta = { name: "blocked", description: "d" }\nreturn 1'), isDepthExceeded())

      await runTurn({ kernel: first.app.kernel, faux: firstFaux }, 1, 'resume forked leaf caller')
      assert.deepEqual([metas.resumed!.toolNames.includes('subagent'), metas.resumed!.toolNames.includes('SubagentWorkflow'), metas.resumed!.sectionsById['mentions.catalog']], [false, false, undefined])
      assert.ok((metas.resumed!.sectionsById['workflow.forked_context'] ?? '').includes('<forked_subagent_context>'))
      await first.app.kernel.kvStore.flush()
      assert.deepEqual([registryEntry(dir, child.id).maxSubagentDepth, registryEntry(dir, child.id).forked], [1, true])
    } finally { await first.app.close() }

    const secFaux = makeFauxProvider()
    secFaux.setResponses(Array.from({ length: 8 }, () => step))
    const second = await openDepthApp(dir, secFaux)
    try {
      const e = registryEntry(dir, persistedChildId)
      assert.deepEqual([e.depth, e.maxSubagentDepth, e.forked], [1, 1, true])
      await assert.rejects(() => second.app.kernel.agentSpawn.spawnAgent({ parentConversationId: persistedChildId, prompt: 'post-restart' }), isDepthExceeded())
      await runTurn({ kernel: second.app.kernel, faux: secFaux }, persistedChildId, 'post-restart forked check')
      assert.deepEqual([metas.restart!.toolNames.includes('subagent'), metas.restart!.toolNames.includes('SubagentWorkflow'), metas.restart!.sectionsById['mentions.catalog']], [false, false, undefined])
      assert.ok((metas.restart!.sectionsById['workflow.forked_context'] ?? '').includes('<forked_subagent_context>'))
    } finally { await second.app.close() }

    // Explicit maxSubagentDepth=2 opt-in on fork: true
    const rootId = await createSharedRoot('fork-explicit-depth2')
    const optIn: FauxResponseFactory = (ctx) => {
      const req = captureModelRequest(ctx.messages)
      const last = req.userTexts.at(-1) ?? ''
      if (req.lastNonSystemRole === 'user' && last.includes('OPT_IN_DEPTH2')) return fauxAssistantMessage('recorded')
      if (req.lastNonSystemRole === 'user' && last.includes('delegate opt-in fork')) return fauxToolMsg('subagent', { prompt: 'depth1 forked task', fork: true, maxSubagentDepth: 2, background: false }, { id: 'call-optin-d1' })
      if (req.lastNonSystemRole === 'user' && last.includes('depth1 forked task')) { metas.d1 = req; return fauxToolMsg('subagent', { prompt: 'depth2 leaf task', background: false }, { id: 'call-optin-d2' }) }
      if (req.lastNonSystemRole === 'user' && last.includes('depth2 leaf task')) { metas.d2 = req; return fauxAssistantMessage('depth2 leaf finished') }
      if (req.lastNonSystemRole === 'toolResult' && req.lastToolName === 'subagent') return fauxAssistantMessage('done')
      throw new Error(`unexpected optIn request: role=${req.lastNonSystemRole}, last=${last}`)
    }
    sharedFaux.setResponses(Array.from({ length: 16 }, () => optIn))
    await runTurn({ kernel: sharedApp.kernel, faux: sharedFaux }, rootId, 'seed OPT_IN_DEPTH2')
    await runTurn({ kernel: sharedApp.kernel, faux: sharedFaux }, rootId, 'delegate opt-in fork')

    const c1 = sharedApp.kernel.conversations.listConversations().find((c) => c.parentConversationId === rootId)!
    await sharedApp.kernel.conversations.waitForIdle(c1.id)
    const c2 = sharedApp.kernel.conversations.listConversations().find((c) => c.parentConversationId === c1.id)!
    assert.ok(metas.d1!.toolNames.includes('subagent') && metas.d1!.toolNames.includes('SubagentWorkflow') && typeof metas.d1!.sectionsById['mentions.catalog'] === 'string' && (metas.d1!.sectionsById['workflow.forked_context'] ?? '').includes('<forked_subagent_context>'))
    assert.deepEqual([metas.d2!.toolNames.includes('subagent'), metas.d2!.toolNames.includes('SubagentWorkflow'), metas.d2!.sectionsById['mentions.catalog'], metas.d2!.sectionsById['workflow.forked_context']], [false, false, undefined, undefined])

    await sharedApp.kernel.kvStore.flush()
    assert.deepEqual([registryEntry(sharedDir, c1.id).depth, registryEntry(sharedDir, c1.id).maxSubagentDepth, registryEntry(sharedDir, c1.id).forked], [1, 2, true])
    assert.deepEqual([registryEntry(sharedDir, c2.id).depth, registryEntry(sharedDir, c2.id).maxSubagentDepth, registryEntry(sharedDir, c2.id).forked], [2, 2, undefined])
    await assert.rejects(() => sharedApp.kernel.agentSpawn.spawnAgent({ parentConversationId: c2.id, prompt: 'd3' }), isDepthExceeded())
  })
})
