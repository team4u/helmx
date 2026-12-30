/** WorkflowService / RunRepository / DSL Journal / SpawnBridge 核心回归测试。 */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, rmdirSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { describe, test, type TestContext } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import type { WorkflowNodeState, WorkflowRunSummary } from '../src/contracts.js'
import { progressOf } from '../src/workflow/runs/run-repository.js'
import { RunCoordinatorCore } from '../src/workflow/runs/run-coordinator.js'
import { assertNoUnhandledRejection, assertRejectsCode, createTempDir, makeConversationSummary } from './helpers/plugin-test-env.js'
import { openTestService, runAndWait, makeWorkflowServiceEnv as makeEnv, makeWorkflowServiceHost, readRunDetail, runDetailPath, testDslSnapshot, testRunContext } from './helpers/workflow-plugin-host-harness.js'
import {
  JournalWriter, agentJournalKey, readJournal, redactJournalEntry, redactPlainValue, type JournalWriteInput,
} from '../src/workflow/dsl/index.js'
import {
  buildEngineHost, createMemoryKvStore, createWorkflowEngineHost, RunRepository, WorkflowService,
  type RunDetail, type RunHeader, type WorkflowKvStore, type WorkflowServiceHost,
} from '../src/workflow/runs/index.js'

import { MAX_DETAIL_BYTES, MAX_DETAIL_CACHE_BYTES, MAX_JOURNAL_BYTES, MAX_WORKER_MESSAGE_BYTES } from '../src/workflow/budgets.js'

const META = (n: string) => `export const meta = { name: "${n}", description: "d" }\n`
const makeParent = (id: number, cwd: string) => makeConversationSummary({ id, title: '测试父会话', cwd, createdAt: 0, updatedAt: 0 })
async function snapshotDirAndKv(fromDir: string, toDir: string, fromKv: WorkflowKvStore<RunHeader>) {
  cpSync(fromDir, toDir, { recursive: true })
  const nextKv = createMemoryKvStore<RunHeader>()
  for (const { key, value: val } of fromKv.list().items) {
    nextKv.set(key, val.kind === 'workflow' ? { ...val, journalPath: val.journalPath.replace(fromDir, toDir) } : val)
  }
  await nextKv.flush()
  return nextKv
}

function seedRun(
  dataDir: string,
  kv: WorkflowKvStore<RunHeader>,
  spec: {
    runId: string; conversationId: number; status: RunHeader['status']; phase?: RunHeader['phase']
    createdAt?: number; updatedAt?: number; script?: string; error?: string; kind?: 'workflow' | 'subagent'
    notifyParentOnSettle?: boolean; childConversationIds?: number[]; journal?: string[]
  },
) {
  const dir = join(dataDir, 'runs')
  mkdirSync(dir, { recursive: true })
  const journalPath = join(dir, `${spec.runId}.jsonl`)
  const createdAt = spec.createdAt ?? 1_000, updatedAt = spec.updatedAt ?? 2_000
  const phase = spec.phase ?? (spec.status === 'running' ? 'running' : 'settled')
  const common = {
    id: spec.runId, name: 'seeded', conversationId: spec.conversationId, status: spec.status, phase, createdAt, updatedAt,
    ...(spec.error !== undefined ? { error: spec.error } : {}),
    ...(spec.notifyParentOnSettle !== undefined ? { notifyParentOnSettle: spec.notifyParentOnSettle } : {}),
    ...(spec.childConversationIds !== undefined ? { childConversationIds: spec.childConversationIds } : {}),
  }
  kv.set(spec.runId, spec.kind === 'subagent' ? { ...common, kind: 'subagent' } : { ...common, kind: 'workflow', journalPath })
  writeFileSync(runDetailPath(dataDir, spec.runId), JSON.stringify({ id: spec.runId, ...testDslSnapshot, ...(spec.script !== undefined ? { script: spec.script } : {}) }), 'utf8')
  writeFileSync(journalPath, (spec.journal ?? []).length > 0 ? `${spec.journal!.join('\n')}\n` : '', 'utf8')
  return { journalPath }
}

function makeGatedSnapshotKv() {
  const inner = createMemoryKvStore<RunHeader>()
  const released = deferred<void>(), entered = deferred<void>()
  let firstFlush = true, runId = ''
  return {
    entered: entered.promise,
    capturedRunId: () => runId,
    release: () => released.resolve(),
    kv: {
      ...inner,
      set(k: string, v: RunHeader) { if (!runId) runId = k; inner.set(k, v) },
      async flush() {
        if (firstFlush) { firstFlush = false; entered.resolve(); await released.promise }
        await inner.flush()
      },
    } as WorkflowKvStore<RunHeader>,
  }
}

async function assertPending(p: Promise<unknown>, ms: number) {
  const out = await Promise.race([p.then(() => 'settled', () => 'settled'), new Promise((r) => setTimeout(() => r('pending'), ms))])
  assert.equal(out, 'pending', '窗口期内不得提前返回')
}

// --- journal: key v5 / execution+gate / truncation / serial & poisoned / corrupt / redact ---

test('agentJournalKey v5：cwd 与 nodeId 参与指纹，未提供时键值稳定', () => {
  const base = { prompt: 'p', label: 'l' }
  const k = agentJournalKey(base)
  assert.equal(agentJournalKey({ ...base }), k)
  assert.notEqual(agentJournalKey({ ...base, cwd: '/repo/a' }), k)
  assert.notEqual(agentJournalKey({ ...base, cwd: '/repo/b' }), agentJournalKey({ ...base, cwd: '/repo/a' }))
  assert.notEqual(agentJournalKey({ ...base, nodeId: 'gpu-1' }), k)
  assert.notEqual(agentJournalKey({ ...base, nodeId: 'local' }), k)
  assert.notEqual(agentJournalKey({ ...base, nodeId: 'gpu-1' }), agentJournalKey({ ...base, nodeId: 'gpu-2' }))
  assert.notEqual(agentJournalKey({ ...base, cwd: '/repo/a', nodeId: 'gpu-1' }), agentJournalKey({ ...base, cwd: '/repo/a', nodeId: 'gpu-2' }))
})

test('JournalWriter/readJournal：execution+gate 回读、截断 agent 行容错、并发 seq、poisoned 熔断与损坏/冲突校验', async (t) => {
  const dir = createTempDir(t, 'helmx-journal-v5-')
  const path = join(dir, 'workflow-wf_x.jsonl')
  const writer = new JournalWriter(path)
  await writer.append({
    type: 'agent', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: false,
    execution: { conversationId: 7, effectiveCwd: '/w', worktree: { path: '/w', branch: 'helmx/spawn-x' } },
    gate: { ok: false, output: 'gate output', exitCode: null, timedOut: true },
  })
  await writer.append({ type: 'agent', index: 1, key: 'k1', scopePath: 'root', scopeCallIndex: 1, ok: true, text: 'ok' })
  await writer.close()
  const j = readJournal(path)
  assert.deepEqual([j.actionUncertain, j.ioErrors, j.entries.length], [false, 0, 2])
  const first = j.entries[0] as Extract<(typeof j.entries)[number], { type: 'agent' }>
  assert.deepEqual([first.execution?.conversationId, first.execution?.worktree?.branch, first.gate?.timedOut, first.gate?.exitCode], [7, 'helmx/spawn-x', true, null])

  const rawLines = readFileSync(path, 'utf8').trim().split('\n')
  assert.ok(rawLines[0]!.startsWith('{"type":"agent",'))
  const truncPath = join(dir, 'trunc.jsonl')
  writeFileSync(truncPath, `${rawLines[0]}\n${rawLines[1]!.slice(0, 32)}`, 'utf8')
  const trunc = readJournal(truncPath)
  assert.deepEqual([trunc.actionUncertain, trunc.ioErrors, trunc.entries.length], [false, 1, 1])

  const badExecPath = join(dir, 'bad-exec.jsonl')
  writeFileSync(badExecPath, `${JSON.stringify({ v: 1, seq: 0, type: 'agent', index: 0, key: 'k', scopePath: 'root', scopeCallIndex: 0, ok: true, execution: { conversationId: 'x' } })}\n`)
  const badExec = readJournal(badExecPath)
  assert.deepEqual([badExec.ioErrors, badExec.actionUncertain], [1, false])

  // 并发写入严格递增 seq & poisoned 熔断
  const serialPath = join(dir, 'serial.jsonl')
  const sw = new JournalWriter(serialPath)
  await Promise.all([0, 1, 2].map((i) => sw.append({ type: 'agent', index: i, key: `k${i}`, scopePath: 'root', scopeCallIndex: i, ok: true, text: String(i) })))
  await sw.close()
  assert.deepEqual(readJournal(serialPath).entries.map((e) => e.seq), [0, 1, 2])

  const broken = new JournalWriter('/proc/definitely/not/writable.jsonl')
  await assert.rejects(() => broken.append({ type: 'action_started', binding: 'node-script', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0 }), /workflow journal/i)
  await assert.rejects(() => broken.append({ type: 'action', binding: 'node-script', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true }), /poisoned|workflow journal/i)

  // 版本/序号损坏、相同 seq 冲突、重复去重、跨 scope 悬挂意图
  const cPath = join(dir, 'corrupt.jsonl')
  const agentRow = { v: 1, seq: 0, type: 'agent', index: 0, key: 'agent', scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'done' }
  const actionRow = { v: 1, seq: 0, type: 'action', binding: 'node-script', index: 1, key: 'effect', scopePath: 'root', scopeCallIndex: 1, ok: true, result: 'sent' }
  for (const row of [
    { ...actionRow, seq: -1 }, { ...actionRow, v: 2 }, { ...actionRow, seq: null },
    { ...actionRow, scopePath: undefined }, { ...actionRow, scopeCallIndex: -1 },
    { ...actionRow, scopePath: 'outside/0' }, { ...actionRow, scopePath: 'root/../1' },
  ]) {
    writeFileSync(cPath, `${JSON.stringify(row)}\n`)
    assert.equal(readJournal(cPath).actionUncertain, true)
  }
  writeFileSync(cPath, `${JSON.stringify(agentRow)}\n${JSON.stringify(actionRow)}\n`)
  const conflict = readJournal(cPath)
  assert.deepEqual([conflict.actionUncertain, conflict.ioErrors], [true, 1])
  writeFileSync(cPath, `${JSON.stringify(agentRow)}\n${JSON.stringify(agentRow)}\n`)
  const dup = readJournal(cPath)
  assert.deepEqual([dup.actionUncertain, dup.entries.length], [false, 1])
  writeFileSync(cPath, `${JSON.stringify({ ...actionRow, type: 'action_started', scopePath: 'root/0', scopeCallIndex: 0 })}\n${JSON.stringify({ ...actionRow, seq: 1, scopePath: 'root/1', scopeCallIndex: 0 })}\n`)
  assert.equal(readJournal(cPath).actionUncertain, true)
})

test('redactJournalEntry 与 redactPlainValue：逐值脱敏且递归穿透 Object.create(null)', () => {
  const redact = (s: string) => s.replaceAll('sec', '***')
  const entry: JournalWriteInput = {
    type: 'agent', index: 0, key: 'k', scopePath: 'root', scopeCallIndex: 0, ok: false, text: 'contains sec-ret',
    execution: { conversationId: 1, effectiveCwd: '/sec-dir', worktree: { path: '/sec-dir/wt', branch: 'b' } },
    gate: { ok: false, output: 'failed with sec' },
  }
  const red = redactJournalEntry(entry, redact) as Extract<JournalWriteInput, { type: 'agent' }>
  assert.deepEqual([red.text, red.execution?.effectiveCwd, red.execution?.worktree?.path, red.gate?.output, entry.text], ['contains ***-ret', '/***-dir', '/***-dir/wt', 'failed with ***', 'contains sec-ret'])
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    token: 'my-sec-val', nested: Object.assign(Object.create(null) as Record<string, unknown>, { k: 'deep-sec' }),
  })
  const scrubbed = redactPlainValue(nullProto, redact) as Record<string, unknown>
  assert.deepEqual([scrubbed['token'], (scrubbed['nested'] as Record<string, unknown>)['k']], ['my-***-val', 'deep-***'])
})

// --- KV RunHeader + RunDetail + 跨重启 + replayedFrom 派生 + prompt 截断 ---

test('KV 轻量 RunHeader + 懒落盘 RunDetail + 跨重启读回 + prompt 截断（256/1024）', async (t) => {
  const env = makeEnv(t, async () => '结果')
  const script = `${META('slim')}return await agent("任务")`
  const started = await runAndWait(env.service, { conversationId: 1, script, args: { payload: 'x'.repeat(200) } })

  const header = env.kv.list().items[0]!.value as unknown as Record<string, unknown>
  assert.deepEqual([header['id'], header['status'], header['phase'], header['conversationId']], [started.id, 'completed', 'settled', 1])
  for (const heavy of ['result', 'script', 'args']) assert.equal(header[heavy], undefined)
  assert.ok(existsSync(runDetailPath(env.dataDir, started.id)))
  const detail = readRunDetail(env.dataDir, started.id)
  assert.deepEqual([detail.script, detail.result, detail.nodes?.[0]?.output], [script, '结果', '结果'])
  const headerNodes = header['nodes'] as Array<Record<string, unknown>>
  assert.deepEqual([headerNodes.length, headerNodes[0]?.['output'], headerNodes[0]?.['outputPreview']], [1, undefined, '结果'])

  const revived = openTestService(t, {
    dataDir: env.dataDir, kv: env.kv,
    host: makeWorkflowServiceHost({ spawnAgent: async () => 'unused', invokeAction: async () => ({}), getConversation: () => makeParent(1, env.dataDir) }),
  })
  const revSum = revived.getRun(started.id)
  assert.deepEqual([revSum.status, revSum.result, revSum.nodes?.length], ['completed', '结果', 1])

  const longRun = await runAndWait(env.service, { conversationId: 4, script: `${META('trunc')}return await agent(${JSON.stringify('x'.repeat(3000))})` })
  const dPrompt = env.service.getRun(longRun.id).nodes![0]!.prompt!
  const hPrompt = env.kv.get(longRun.id)!.nodes![0]!.prompt!
  assert.ok(dPrompt.length <= 1024 && dPrompt.endsWith('…'))
  assert.ok(hPrompt.length <= 256 && hPrompt.endsWith('…'))
})

test('启动收口保留 KV 已完成节点、详情输出及部分写入进度', async (t) => {
  const aborted: number[] = []
  const updates: WorkflowRunSummary[] = []
  const { service, kv, dataDir } = makeEnv(t, async () => 'unused', {
    abortConversationGuarded: async (id) => { aborted.push(id) },
    emitEvent: (type, data) => {
      if (type === 'workflow.updated') updates.push((data as { run: WorkflowRunSummary }).run)
    },
  })
  const runId = 'wf_partial_records'
  const first = { id: 'agent-0', kind: 'agent', conversationId: 2, attempt: 1, startedAt: 10, model: 'provider/new' }
  seedRun(dataDir, kv, { runId, conversationId: 1, status: 'running' })
  kv.set(runId, {
    ...kv.get(runId)!, snapshotSeq: 2, progressCount: 2,
    nodes: [
      { ...first, status: 'done', settledAt: 25, durationMs: 15, outputPreview: 'preview from KV' },
      { id: 'agent-1', kind: 'agent', status: 'running', conversationId: 3 },
    ],
    progress: [{ kind: 'log', message: 'old log', at: 1 }, { kind: 'log', message: 'latest log', at: 1 }],
  })
  writeFileSync(runDetailPath(dataDir, runId), JSON.stringify({
    id: runId, snapshotSeq: 1, progressCount: 1,
    nodes: [
      { ...first, status: 'running', schema: { type: 'object' } },
      { id: 'agent-2', kind: 'agent', status: 'done', output: { text: 'complete payload' } },
    ],
    progress: [{ kind: 'log', message: 'old log', at: 1 }],
  }))

  await service.init()
  assert.ok(aborted.includes(3))
  const { nodes, progress, status } = service.getRun(runId)
  assert.equal(status, 'failed')
  const detail = readRunDetail(dataDir, runId)
  assert.deepEqual(nodes, detail.nodes)
  assert.deepEqual(nodes?.map(({ id, status, output }) => [id, status, output]), [
    ['agent-0', 'done', undefined],
    ['agent-1', 'failed', undefined],
    ['agent-2', 'done', { text: 'complete payload' }],
  ])
  assert.deepEqual(nodes?.[0]?.schema, { type: 'object' })
  const summaryNodes = [kv.get(runId)?.nodes, service.listRuns()[0]?.nodes, updates[0]?.nodes]
  for (const summary of summaryNodes) {
    assert.deepEqual(summary?.map(({ status, outputPreview }) => [status, outputPreview]), [
      ['done', 'preview from KV'], ['failed', undefined], ['done', '{"text":"complete payload"}'],
    ])
  }
  for (const snapshot of [nodes, ...summaryNodes]) {
    assert.deepEqual([snapshot?.[0]?.startedAt, snapshot?.[0]?.settledAt, snapshot?.[0]?.durationMs], [10, 25, 15])
  }
  assert.deepEqual(progress?.map((entry) => entry.kind === 'log' && entry.message), ['old log', 'latest log'])
  assert.deepEqual(detail.progress, progress)
})

test('检查点以序号定先后，只为同一图和尝试补全详情字段', () => {
  const fullA: WorkflowNodeState = {
    id: 'agent-0', kind: 'agent', status: 'done', attempt: 1, conversationId: 2, startedAt: 30, settledAt: 35,
    model: 'provider/old', thinkingLevel: 'high', output: { text: 'full payload' }, gate: { ok: true, output: 'G'.repeat(800) },
  }
  const compactA: WorkflowNodeState = {
    id: fullA.id, kind: 'agent', status: 'done', attempt: 1, conversationId: 2, startedAt: 10, settledAt: 20,
    model: 'provider/new', outputPreview: 'preview', gate: { ok: true, output: `${'G'.repeat(511)}…` },
  }
  const fullB: WorkflowNodeState = { id: 'agent-1', kind: 'agent', status: 'running', startedAt: 15 }
  const compactB: WorkflowNodeState = { ...fullB, status: 'done', settledAt: 25, outputPreview: 'B preview' }
  const cases = [
    { name: 'header first', headerSeq: 2, detailSeq: 1, epoch: 0, headerA: compactA, headerB: compactB, expected: ['done', 20, 1, 'provider/new', undefined, fullA.output, 800, 'done'] },
    { name: 'detail first', headerSeq: 1, detailSeq: 2, epoch: 0, headerA: compactA, headerB: compactB, expected: ['done', 35, 1, 'provider/old', 'high', fullA.output, 800, 'running'] },
    { name: 'next attempt', headerSeq: 2, detailSeq: 1, epoch: 0, headerA: { ...compactA, attempt: 2, status: 'running' as const, settledAt: undefined, gate: undefined }, headerB: compactB,
      expected: ['running', undefined, 2, 'provider/new', undefined, undefined, undefined, 'done'] },
    { name: 'different execution', headerSeq: 2, detailSeq: 1, epoch: 0, headerA: { ...compactA, conversationId: 20 }, headerB: compactB,
      expected: ['done', 20, 1, 'provider/new', undefined, undefined, 512, 'done'] },
    { name: 'reconstructed graph', headerSeq: 2, detailSeq: 1, epoch: 1, headerA: compactA, headerB: undefined,
      expected: ['done', 20, 1, 'provider/new', undefined, undefined, 512, undefined] },
  ]
  for (const { name, headerSeq, detailSeq, epoch, headerA, headerB, expected } of cases) {
    const { nodes } = progressOf({
      id: 'wf_1', kind: 'workflow', journalPath: 'ledger', name, createdAt: 1, updatedAt: 1, status: 'running', phase: 'running',
      snapshotSeq: headerSeq, nodeEpoch: epoch, nodes: headerB === undefined ? [headerA] : [headerA, headerB],
    }, { id: 'wf_1', snapshotSeq: detailSeq, nodeEpoch: 0, nodes: [fullA, fullB] })
    const [a, b] = nodes ?? []
    assert.deepEqual([a?.status, a?.settledAt, a?.attempt, a?.model, a?.thinkingLevel, a?.output, a?.gate?.output.length, b?.status], expected, name)
  }
})

function checkpointRepo(t: TestContext) {
  const dataDir = createTempDir(t, 'helmx-wf-checkpoint-')
  const kv = createMemoryKvStore<RunHeader>()
  const open = () => new RunRepository({ dataDir, kv, redact: (text) => text })
  return { repo: open(), open, dataDir, kv }
}

test('详情先写的检查点不会覆盖较新的 KV 检查点或持有可变节点引用', async (t) => {
  const { repo, dataDir, kv } = checkpointRepo(t)
  const a: WorkflowNodeState = { id: 'agent-0', kind: 'agent', status: 'running' }
  const header: RunHeader = {
    id: 'wf_checkpoint', kind: 'workflow', name: 'checkpoint', status: 'running', phase: 'running',
    createdAt: 1, updatedAt: 1, journalPath: 'ledger', nodes: [a],
  }
  const first = repo.checkpointRun(header, { id: header.id, nodes: [a] })
  a.status = 'done'
  assert.equal((await first).nodes?.[0]?.status, 'running')

  const second = repo.checkpointRun(header, { id: header.id, nodes: [a] })
  const newest = repo.checkpointHeader({ ...header, nodes: [{ ...a, model: 'provider/new' }] })
  assert.equal((await second).snapshotSeq, newest.snapshotSeq)
  assert.equal(kv.get(header.id)?.nodes?.[0]?.model, 'provider/new')
  const detail = readRunDetail(dataDir, header.id)
  assert.ok((detail.snapshotSeq ?? 0) < (newest.snapshotSeq ?? 0))
  assert.equal(repo.fullSummaryOf(newest).nodes?.[0]?.model, 'provider/new')
})

test.for([false, true])('详情写入失败时按检查点顺序保留执行句柄，移除失败缓存并允许重试（headerFirst=%s）', async (headerFirst, t) => {
  const { repo, dataDir, kv, open } = checkpointRepo(t)
  const header: RunHeader = {
    id: 'wf_write_retry', kind: 'subagent', name: 'retry', conversationId: 1,
    createdAt: 1, updatedAt: 1, status: 'running', phase: 'running',
  }
  const detail: RunDetail = { id: header.id, subagentMeta: { execution: { conversationId: 42 } } }
  const path = runDetailPath(dataDir, header.id)
  mkdirSync(path, { recursive: true })
  await assertRejectsCode(() => repo.checkpointRun(header, detail, headerFirst), 'io_error')
  await repo.flush()
  const saved = kv.get(header.id)
  if (headerFirst) assert.ok(saved?.kind === 'subagent' && saved.execution?.conversationId === 42)
  else assert.equal(saved, undefined)
  rmdirSync(path)
  assert.deepEqual(repo.loadDetail(saved ?? header), { id: header.id })
  const retry = await repo.checkpointRun(header, detail, headerFirst)
  assert.ok((retry.snapshotSeq ?? 0) > (saved?.snapshotSeq ?? 0))
  assert.equal(open().loadDetail(retry).subagentMeta?.execution?.conversationId, 42)
})

test('清理终态运行时等待已排队的详情写入，缓存、文件和账本一起移除', async (t) => {
  const { repo, dataDir, kv } = checkpointRepo(t)
  const id = 'wf_pending_purge'
  const { journalPath } = seedRun(dataDir, kv, { runId: id, conversationId: 1, status: 'completed' })
  const header = repo.getHeader(id)
  await repo.saveDetail({ id, result: 'persisted' })
  const first = repo.saveDetail({ id, result: 'first' })
  const last = repo.saveDetail({ id, result: 'last' })
  assert.equal(repo.loadDetail(header).result, 'last')
  const purge = repo.purgeConversationTerminalRuns(1, new Set())
  assert.deepEqual(repo.loadDetail(header), { id })
  await Promise.all([first, last])
  assert.deepEqual(await purge, [id])
  assert.equal(kv.get(id), undefined)
  assert.deepEqual(repo.loadDetail(header), { id })
  assert.equal(existsSync(runDetailPath(dataDir, id)), false)
  assert.equal(existsSync(journalPath), false)
})

test('检查点与通知确认的两种写入顺序都保留确认和最新节点', async (t) => {
  const { repo, dataDir, kv } = checkpointRepo(t)
  for (const confirmationFirst of [true, false]) {
    const header: RunHeader = {
      id: `wf_ack_${confirmationFirst}`, kind: 'subagent', name: 'ack', conversationId: 1,
      status: 'completed', phase: 'settled', createdAt: 1, updatedAt: 1, notifyParentOnSettle: true,
      nodes: [{ id: 'subagent-0', kind: 'agent', status: 'done', model: 'provider/old' }],
    }
    await repo.checkpointRun(header, { id: header.id, nodes: header.nodes })
    const updated = { ...header, nodes: [{ ...header.nodes![0]!, model: 'provider/new' }] }
    const saved = repo.checkpointRun(updated, { id: header.id, nodes: updated.nodes })
    if (!confirmationFirst) await saved
    repo.confirmSettlementNotification(header.id)
    assert.equal(typeof kv.get(header.id)?.notifiedAt, 'number')
    const confirmed = kv.get(header.id)?.notifiedAt
    await saved
    const current = kv.get(header.id)
    assert.ok(current)
    assert.deepEqual([current.notifiedAt, current.nodes?.[0]?.model, current.snapshotSeq],
      [confirmed, 'provider/new', readRunDetail(dataDir, header.id).snapshotSeq])
  }
})

test('日志跨 KV 保留窗口仍能合并早期详情，重复检查点保留原始位置', async (t) => {
  const { repo, open } = checkpointRepo(t)
  const header: RunHeader = {
    id: 'wf_progress_gap', kind: 'workflow', name: 'progress', journalPath: 'ledger',
    createdAt: 1, updatedAt: 1, status: 'running', phase: 'running',
  }
  const entries = Array.from({ length: 68 }, (_, index) => ({ at: 1, kind: 'log' as const, message: `log ${index + 1}` }))
  await repo.checkpointRun(header, { id: header.id, progress: entries.slice(0, 2), progressCount: 2 })
  const recent = repo.checkpointHeader({ ...header, progress: entries.slice(0, 67), progressCount: 67 })
  const merged = progressOf(recent, repo.loadDetail(recent))
  assert.deepEqual(merged.progress, [...entries.slice(0, 2), ...entries.slice(3, 67)])
  assert.deepEqual(merged.progressIndexes?.slice(0, 4), [0, 1, 3, 4])
  await repo.checkpointRun({ ...header, ...merged }, { id: header.id, ...merged })

  const reopened = open()
  const next = reopened.checkpointHeader({ ...reopened.getHeader(header.id), progress: entries.slice(4), progressCount: 68, progressIndexes: undefined })
  assert.deepEqual(reopened.fullSummaryOf(next).progress, [...entries.slice(0, 2), ...entries.slice(3)])
})

test('resumeFromRunId：replayedFrom 单键派生 resumedByRunId，重复 resume 409 且跨重启持久', async (t) => {
  const notifications: Array<{ id: string; resumedByRunId?: string }> = []
  const dataDir = createTempDir(t, 'helmx-wf-takeover-')
  const kv = createMemoryKvStore<RunHeader>()
  const host = makeWorkflowServiceHost({ spawnAgent: async () => '结果', invokeAction: async () => ({}), getConversation: (id) => makeParent(id, dataDir) })
  const svc = new WorkflowService({ dataDir, kv, host, onTakeoverUpdated: (p) => notifications.push({ id: p.id, resumedByRunId: p.resumedByRunId }) })
  t.onTestFinished(() => svc.close().catch(() => {}))

  const first = await runAndWait(svc, { conversationId: 3, script: `${META('takeover')}return await agent("任务")` }, { notifyParentOnSettle: true })
  const second = await runAndWait(svc, { resumeFromRunId: first.id })

  assert.equal((kv.get(first.id) as unknown as Record<string, unknown>)['resumedByRunId'], undefined)
  assert.deepEqual([kv.get(second.id)!.replayedFrom, kv.get(second.id)!.notifyParentOnSettle, svc.getRun(first.id).resumedByRunId], [first.id, true, second.id])
  assert.ok(notifications.some((n) => n.id === first.id && n.resumedByRunId === second.id))
  await assertRejectsCode(() => svc.run({ resumeFromRunId: first.id }), 'conflict')

  const restarted = openTestService(t, { dataDir, kv, host })
  assert.equal(restarted.getRun(first.id).resumedByRunId, second.id)
  await assertRejectsCode(() => restarted.run({ resumeFromRunId: first.id }), 'conflict')
})

test('续跑在读取替换脚本后重新检查接管，较晚返回的请求不注册运行', async (t) => {
  const entered = deferred(), source = deferred<string>()
  const { service } = makeEnv(t, undefined, {
    readSkillFile: async () => { entered.resolve(); return source.promise },
  })
  const first = await runAndWait(service, { script: `${META('original')}return 1` })
  const slow = service.run({ resumeFromRunId: first.id, skill: { skillId: 'sample', path: 'script.js' } })
  await entered.promise
  const winner = await runAndWait(service, { resumeFromRunId: first.id })
  source.resolve(`${META('replacement')}return 2`)
  await assertRejectsCode(() => slow, 'conflict', 409, winner.id)
  assert.deepEqual(service.listRuns().map(run => run.id).sort(), [first.id, winner.id].sort())
})

test.for(['workflow', 'subagent'] as const)('续跑注册失败会释放接管锁和活动条目，允许再次续跑（%s）', async (kind, t) => {
  const kv = createMemoryKvStore<RunHeader>()
  let rejectedId: string | undefined
  const { service, dataDir } = makeEnv(t, async () => 'ok', undefined, {
    kv: {
      ...kv,
      set(id, header) {
        if (header.replayedFrom && !rejectedId) {
          rejectedId = id
          throw new Error('registration failed')
        }
        kv.set(id, header)
      },
    },
  })
  const runId = 'wf_retry_takeover'
  seedRun(dataDir, kv, { runId, kind, conversationId: 1, status: 'failed', script: `${META('retry')}return 1` })
  if (kind === 'subagent') {
    kv.set(runId, { ...kv.get(runId)!, kind, conversationId: 1, execution: { conversationId: 2 } })
    writeFileSync(runDetailPath(dataDir, runId), JSON.stringify({ id: runId, subagentSpec: { agentId: 'a', requestId: 'r', prompt: 'p' } }))
  }
  await assert.rejects(service.run({ resumeFromRunId: runId }), /registration failed/)
  assert.ok(rejectedId)
  assert.equal(existsSync(join(dataDir, 'runs', `${rejectedId}.jsonl`)), false)
  assert.deepEqual(service.listActiveRuns(), [])
  assert.equal(service.getRun(runId).resumedByRunId, undefined)
  const next = await runAndWait(service, { resumeFromRunId: runId })
  assert.equal(service.getRun(runId).resumedByRunId, next.id)
})

// --- 失败保留 executionInfo/gate、timeoutMs 并发、非法 timeout + resumeAgent requestId ---

test('agent 失败保留 executionInfo/gate、gate.exitCode/timedOut 全链（含 startBackgroundAgent）', async (t) => {
  const custom = makeEnv(t, async (req) => {
    req.onResolved?.({ conversationId: 7, effectiveCwd: '/work/dir' })
    req.onGateResult?.({ ok: false, output: '门禁输出', exitCode: 3, timedOut: true })
    throw new HelmxError('gate_failed', '门禁失败', 502)
  }, { runGate: async () => ({ ok: true, output: '' }) })

  const r1 = await custom.service.run({
    conversationId: 5,
    script: `${META('fail-keep')}return await agent.withMeta("p", { label: "worker", gate: "test -n x", maxAttempts: 1 })`,
  })
  const out = (await custom.service.wait(r1.id)) as { ok: boolean; error?: string; execution?: { conversationId?: number; effectiveCwd?: string }; gate?: { ok: boolean; output: string; exitCode?: number; timedOut?: boolean } }
  assert.ok(!out.ok && out.error!.includes('[gate_failed]'))
  assert.deepEqual([out.execution?.conversationId, out.execution?.effectiveCwd, out.gate?.ok, out.gate?.output, out.gate?.exitCode, out.gate?.timedOut], [7, '/work/dir', false, '门禁输出', 3, true])
  const pNode = readRunDetail(custom.dataDir, r1.id).nodes![0]!
  assert.deepEqual([pNode.gate?.exitCode, pNode.gate?.timedOut], [3, true])

  const bgEnv = makeEnv(t, async (req) => {
    req.onResolved?.({ conversationId: 51 })
    req.onGateResult?.({ ok: false, output: 'bg gate 失败', exitCode: 2, timedOut: true })
    return 'bg-done'
  })
  const { run: bgRun } = await bgEnv.service.startBackgroundAgent({ parentConversationId: 14, prompt: '后台任务', gate: 'true' })
  await bgEnv.service.wait(bgRun.id)
  const bgNode = bgEnv.service.getRun(bgRun.id).nodes![0]!
  assert.deepEqual([bgNode.gate?.ok, bgNode.gate?.exitCode, bgNode.gate?.timedOut], [false, 2, true])
})

describe('agent timeoutMs 并发验证', { concurrent: true }, () => {
  test('超时守卫中止子会话并返回 [agent_timeout]（TimeoutError、executionInfo、guardedAborts）', async (t) => {
    let observedReason: unknown
    const custom = makeEnv(t, (req) => {
      req.onResolved?.({ conversationId: 9, effectiveCwd: '/hang/dir' })
      req.signal?.addEventListener('abort', () => { observedReason = req.signal?.reason })
      return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new HelmxError('aborted', '回合中止', 409)), { once: true }))
    })
    const run = await custom.service.run({ conversationId: 5, script: `${META('timeout-test')}return await agent.withMeta("p", { label: "hang", timeoutMs: 1000, maxAttempts: 1 })` })
    const res = (await custom.service.wait(run.id)) as { ok: boolean; error?: string; timedOut?: boolean; execution?: { conversationId?: number } }
    assert.ok(!res.ok && res.error!.includes('[agent_timeout]') && res.timedOut === true)
    assert.deepEqual([res.execution?.conversationId, custom.guardedAborts, (observedReason as { name?: string })?.name], [9, [9], 'TimeoutError'])
  })

  test('超时先拒绝 spawn，下一轮才报告的子会话只守卫中止一次，不发布执行信息', async (t) => {
    const reported = deferred()
    const env = makeEnv(t, (req) => new Promise((_, reject) => {
      req.signal?.addEventListener('abort', () => {
        reject(req.signal?.reason)
        setImmediate(() => {
          req.onResolved?.({ conversationId: 17, effectiveCwd: '/late' })
          req.onResolved?.({ conversationId: 17 })
          reported.resolve()
        })
      }, { once: true })
    }))
    const run = await env.service.run({ conversationId: 5, script: `${META('late-timeout')}return await agent.withMeta("p", { timeoutMs: 1000, maxAttempts: 2 })` })
    const result = await env.service.wait(run.id) as { timedOut?: boolean; attempts: number; execution?: unknown }
    await reported.promise
    assert.deepEqual([result.timedOut, result.attempts, result.execution], [true, 1, undefined])
    assert.deepEqual(env.guardedAborts, [17])
    assert.deepEqual(env.kv.get(run.id)?.childConversationIds ?? [], [])
    assert.equal(env.service.getRun(run.id).nodes?.[0]?.conversationId, undefined)
  })

  test('续跑已接管时，旧运行超时后首次报告的会话不能中止或写回', async (t) => {
    let lateResolution: (() => void) | undefined
    const env = makeEnv(t, (req) => {
      if (lateResolution) {
        req.onResolved?.({ conversationId: 18, effectiveCwd: '/current' })
        lateResolution()
        return Promise.resolve('resumed')
      }
      lateResolution = () => req.onResolved?.({ conversationId: 18, effectiveCwd: '/stale' })
      return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true }))
    })
    const first = await runAndWait(env.service, { conversationId: 5, script: `${META('late-takeover')}return await agent("p", { timeoutMs: 1000 })` })
    const second = await env.service.run({ resumeFromRunId: first.id })
    assert.equal(await env.service.wait(second.id), 'resumed')
    assert.deepEqual(env.guardedAborts, [])
    assert.deepEqual(env.kv.get(first.id)?.childConversationIds ?? [], [])
    assert.deepEqual(env.kv.get(second.id)?.childConversationIds, [18])
  })

  test('超时返回前等完自己触发的守卫中止（后续 resume 不撞在途 abort）', async (t) => {
    const abortEntered = deferred(), abortGate = deferred()
    const lateResolution = deferred<() => void>()
    let attempts = 0, abortDone = false, doneBeforeAttempt2 = false
    const custom = makeEnv(t, (req) => {
      if (++attempts === 1) {
        req.onResolved?.({ conversationId: 12 })
        lateResolution.resolve(() => req.onResolved?.({ conversationId: 12, effectiveCwd: '/stale' }))
        return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new HelmxError('aborted', '回合中止', 409)), { once: true }))
      }
      doneBeforeAttempt2 = abortDone
      req.onResolved?.({ conversationId: 12, effectiveCwd: '/retry' })
      return lateResolution.promise.then((report) => {
        report()
        return 'recovered-on-attempt-2'
      })
    }, {
      abortConversationGuarded: async (id) => { custom.guardedAborts.push(id); abortEntered.resolve(); await abortGate.promise; abortDone = true },
    })
    const run = await custom.service.run({ conversationId: 5, script: `${META('slow-abort')}return await agent("p", { label: "slow", timeoutMs: 1000, maxAttempts: 2 })` })
    await abortEntered.promise
    await nextTurn()
    assert.equal(attempts, 1)
    const report = await lateResolution.promise
    report()
    const duringAbort = custom.service.getRun(run.id).nodes?.[0]?.effectiveCwd
    abortGate.resolve()
    assert.equal(duringAbort, undefined)
    assert.deepEqual([await custom.service.wait(run.id), doneBeforeAttempt2, custom.guardedAborts], ['recovered-on-attempt-2', true, [12]])
    assert.equal(custom.service.getRun(run.id).nodes?.[0]?.effectiveCwd, '/retry')
  })

  test('按 executionId 重试刚启动时，旧尝试迟报的会话不能中止或绑定到重试', async (t) => {
    let reportOldChild: () => void
    const env = makeEnv(t, (req) => {
      if (req.resume) {
        reportOldChild()
        req.onResolved?.({ executionId: req.resume, conversationId: 19 })
        return Promise.resolve('retried')
      }
      req.onResolved?.({ executionId: 'external' })
      reportOldChild = () => req.onResolved?.({ executionId: 'external', conversationId: 19, effectiveCwd: '/stale' })
      return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true }))
    })
    const run = await env.service.run({ conversationId: 5, script: `${META('early-retry')}return await agent("p", { timeoutMs: 1000, maxAttempts: 2 })` })
    assert.equal(await env.service.wait(run.id), 'retried')
    assert.deepEqual(env.guardedAborts, [])
    assert.equal(env.service.getRun(run.id).nodes?.[0]?.effectiveCwd, undefined)
  })

  test('迟报触发的守卫中止还在进行时，仅同一代理的续接等待回收', async (t) => {
    const report = deferred<() => void>(), release = deferred()
    const started: string[] = []
    const host = makeWorkflowServiceHost({
      spawnAgent(req) {
        started.push(req.prompt)
        if (req.prompt !== 'first') return Promise.resolve('ok')
        req.onResolved?.({ executionId: 'external' })
        report.resolve(() => req.onResolved?.({ conversationId: 20 }))
        return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true }))
      },
      abortConversationGuarded: () => release.promise,
    })
    const dataDir = createTempDir(t, 'wf-late-abort-')
    const core = new RunCoordinatorCore({ host, dataDir })
    const run = core.createActiveRun({
      kind: 'workflow', id: 'wf_late', name: 'late', conversationId: 5, status: 'running', phase: 'running',
      journalPath: join(dataDir, 'wf_late.jsonl'), createdAt: 1, updatedAt: 1,
    }, { id: 'wf_late' })
    const bridge = buildEngineHost(core, run, undefined, async () => 5)
    const request = { agentId: 'a', prompt: 'first', index: 0, agentType: 'assistant', label: 'a' }
    assert.ok((await bridge.spawnAgent({ ...request, timeoutMs: 1 })).timedOut)
    const notify = await report.promise
    notify()
    const retry = bridge.resumeAgent!('a', 'retry', { resumeRef: 'external' })
    const sibling = bridge.spawnAgent({ ...request, agentId: 'b', prompt: 'sibling' })
    await nextTurn()
    started.push('release')
    release.resolve()
    await Promise.all([retry, sibling])
    assert.deepEqual(started, ['first', 'sibling', 'release', 'retry'])
  })

  test('外部回合超时保留执行方诊断，不宣称底层进程已停止', async (t) => {
    const custom = makeEnv(t, (req) => {
      req.onResolved?.({ nodeId: 'local', executionId: 'pane-timeout' })
      return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new HelmxError('agent_timeout', '底层 CLI 可能仍在执行\n终端最后 40 行（脱敏）：\nworking at task', 408)), { once: true }))
    })
    const run = await custom.service.run({ conversationId: 5, script: `${META('ext-timeout')}return await agent.withMeta("p", { label: "external", timeoutMs: 1000, maxAttempts: 1 })` })
    const res = (await custom.service.wait(run.id)) as { ok: boolean; timedOut?: boolean; error?: string; execution?: { executionId?: string } }
    assert.deepEqual([res.ok, res.timedOut, res.execution?.executionId, custom.guardedAborts], [false, true, 'pane-timeout', []])
    assert.match(res.error ?? '', /底层 CLI 可能仍在执行/)
    assert.match(res.error ?? '', /终端最后 40 行/)
    assert.doesNotMatch(res.error ?? '', /已中止子会话/)
  })
})

test('agent timeoutMs 边界拒绝、resumeAgent 透传 requestId、label 校验与 agent title 透传', async (t) => {
  const spawns: Array<Record<string, unknown>> = []
  let lateResolution: () => void
  const env = makeEnv(t, async (req) => {
    spawns.push(req as unknown as Record<string, unknown>)
    req.onResolved?.({ conversationId: 33 })
    if (req.resume) lateResolution()
    else lateResolution = () => req.onResolved?.({ conversationId: 44 })
    return 'ok'
  })
  const bad = await runAndWait(env.service, { conversationId: 5, script: `${META('bad-timeout')}return await agent("p", { timeoutMs: 100 })` })
  assert.equal(env.service.getRun(bad.id).status, 'failed')

  for (const label of ['   ', 123 as unknown as string]) {
    await assertRejectsCode(() => env.service.run({ conversationId: 1, script: `${META('m')}return 1`, label }), 'validation_error')
  }

  const r = await env.service.run({
    conversationId: 5, label: '  覆盖标题  ',
    script: `${META('meta-name')}await agent("first", { label: "worker-alpha" })\nreturn await agent("second", { resume: "worker-alpha" })`,
  })
  assert.equal(r.name, '覆盖标题')
  await env.service.wait(r.id)
  assert.deepEqual(env.kv.get(r.id)?.childConversationIds, [33])
  assert.equal(spawns.length, 2)
  assert.ok(String(spawns[0]!['requestId']).startsWith('helmx:spawn:') && String(spawns[1]!['requestId']).startsWith('helmx:spawn:') && spawns[0]!['requestId'] !== spawns[1]!['requestId'])
  assert.deepEqual([spawns[0]!['title'], spawns[1]!['title']], ['worker-alpha', undefined])

  const scriptFile = join(env.dataDir, 'custom-file-name.js')
  writeFileSync(scriptFile, 'return 99', 'utf8')
  const rPath = await env.service.run({ conversationId: 1, scriptPath: scriptFile })
  assert.equal(rPath.name, 'custom-file-name')
  await env.service.wait(rPath.id)
})

// --- abort 兄弟隔离 / suspend action 终态 / 跨重启 resumeRef / corrupt header / 并发 resume 409 ---

test('引用审批后复核 Profile、节点和目录，允许同一环境内换模型', async (t) => {
  const initial = { ...makeParent(1, '/repo'), nodeId: undefined, profileId: 'assistant' }
  let current: ReturnType<typeof makeParent> = initial
  let change: Partial<typeof current> = {}
  const service = openTestService(t, {
    host: makeWorkflowServiceHost({ getConversation: () => current }),
    confirmLaunch: async ({ args }) => { current = { ...initial, ...change }; return args },
  })
  await service.save({ script: `${META('review')}return true` })
  const request = { conversationId: 1, reference: 'review' }
  for (const patch of [{ profileId: 'other' }, { nodeId: 'remote' }, { cwd: '/other' }]) {
    change = patch
    current = initial
    await assertRejectsCode(() => service.run(request), 'workflow_target_changed', 409)
  }
  current = initial
  change = { nodeId: 'local', model: 'test/other' }
  const run = await runAndWait(service, request)
  assert.equal(service.getRun(run.id).status, 'completed')
})

test('abort(runId) 不污染父会话取消态，兄弟后台 run 正常向父会话汇报', async (t) => {
  const settledIds: string[] = []
  const victimEntered = deferred<void>(), siblingEntered = deferred<void>(), releaseSibling = deferred<void>()
  const env = makeEnv(t, (req) => {
    if (req.prompt === 'victim') {
      req.onResolved?.({ conversationId: 201 }); victimEntered.resolve()
      return new Promise<never>((_, rej) => req.signal?.addEventListener('abort', () => rej(new HelmxError('aborted', 'cancelled', 409)), { once: true }))
    }
    req.onResolved?.({ conversationId: 202 }); siblingEntered.resolve()
    return releaseSibling.promise.then(() => 'sibling-done')
  }, { onBackgroundAgentSettled: async (s) => { settledIds.push(s.id) } })

  const victim = await env.service.startBackgroundAgent({ parentConversationId: 1, prompt: 'victim' })
  const sibling = await env.service.startBackgroundAgent({ parentConversationId: 1, prompt: 'sibling' })
  await Promise.all([victimEntered.promise, siblingEntered.promise])

  await env.service.abort(victim.run.id)
  assert.deepEqual([env.service.isConversationCancelling(1), env.service.getRun(victim.run.id).status], [false, 'aborted'])
  releaseSibling.resolve()
  await env.service.wait(sibling.run.id)
  assert.ok(env.service.getRun(sibling.run.id).status === 'completed' && settledIds.includes(sibling.run.id))
})

test('suspend() 期间完成的 action 必写终态行，readJournal.actionUncertain=false', async (t) => {
  const entered = deferred<void>(), release = deferred<void>()
  const env = makeEnv(t, async () => 'unused', {
    listActions: () => [{ pluginId: 'test', id: 'slow', description: 'slow', inputSchema: {}, outputSchema: {} }],
    invokeAction: async () => { entered.resolve(); await release.promise; return { done: true } },
  })
  const run = await env.service.run({ conversationId: 1, script: `${META('suspend-action')}return await action("test.slow", { x: 1 })` })
  await entered.promise
  const suspending = env.service.suspend()
  release.resolve()
  await suspending
  const hdr = env.kv.get(run.id)!
  assert.equal(hdr.kind, 'workflow')
  const j = readJournal(hdr.journalPath)
  assert.deepEqual([j.actionUncertain, j.entries.filter((e) => e.type === 'action' && e.ok).length], [false, 1])
})

test('跨重启 resumeRef 直传 conversationId、损坏 KV header 拒绝且不动状态、并发 resume 409', async (t) => {
  // 1) 失败 attempt 行 execution.conversationId 直传 resume
  const dataDir = createTempDir(t, 'helmx-wf-restart-resume-')
  const prompt = '跨重启续接任务'
  const kv = createMemoryKvStore<RunHeader>()
  seedRun(dataDir, kv, {
    runId: 'wf_seedfail0001', conversationId: 9, status: 'failed', error: '[agent_failed] 尝试失败',
    script: `${META('restart-resume')}return await agent(${JSON.stringify(prompt)}, { maxAttempts: 2 })`,
    journal: [JSON.stringify({ v: 1, seq: 0, type: 'agent', index: 0, key: agentJournalKey({ prompt }), scopePath: 'root', scopeCallIndex: 0, ok: false, attempt: 1, error: '[agent_failed] 尝试失败', execution: { conversationId: 77 } })],
  })
  const spawns: Array<{ resume?: string; agentId?: string }> = []
  const revived = openTestService(t, {
    dataDir, kv,
    host: makeWorkflowServiceHost({ spawnAgent: async (r) => { spawns.push({ resume: r.resume, agentId: r.agentId }); return 'retry-ok' }, getConversation: (id) => makeParent(id, dataDir) }),
  })
  const s1 = await runAndWait(revived, { resumeFromRunId: 'wf_seedfail0001' })
  assert.deepEqual([revived.getRun(s1.id).status, spawns.length, spawns[0]!.resume], ['completed', 1, '77'])
  assert.ok(spawns[0]!.agentId!.includes(':'))

  // 2) 损坏 KV header -> workflow_record_corrupt，不改状态不中止
  const kvBad = createMemoryKvStore<RunHeader>()
  const envBad = makeEnv(t, async () => 'unused', undefined, { kv: kvBad })
  seedRun(envBad.dataDir, kvBad, { runId: 'wf_idxcrash001', conversationId: 21, status: 'running', kind: 'subagent', notifyParentOnSettle: true, childConversationIds: [88] })
  kvBad.set('wf_corrupt_row', { bad: true } as unknown as RunHeader)
  await assertRejectsCode(() => envBad.service.prepareRecovery(), 'workflow_record_corrupt')
  await assertRejectsCode(() => envBad.service.init(), 'workflow_record_corrupt')
  assert.deepEqual([kvBad.get('wf_idxcrash001')!.status, envBad.guardedAborts], ['running', []])

  // 3) 并发 resume flush 窗口内 409
  const gate = makeGatedSnapshotKv()
  const envConc = makeEnv(t, async () => 'conc-resume-result', undefined, { kv: gate.kv })
  seedRun(envConc.dataDir, gate.kv, { runId: 'wf_conc0000001', conversationId: 25, status: 'failed', error: '[agent_failed] 失败', script: `${META('conc')}return 7` })
  const first = envConc.service.run({ resumeFromRunId: 'wf_conc0000001' })
  try {
    await gate.entered
    await assertRejectsCode(() => envConc.service.run({ resumeFromRunId: 'wf_conc0000001' }), 'conflict')
  } finally {
    gate.release()
  }
  const concSum = await first
  await envConc.service.wait(concSum.id)
  assert.deepEqual([envConc.service.getRun(concSum.id).result, envConc.service.getRun('wf_conc0000001').resumedByRunId], [7, concSum.id])
})

// --- 注册时序 / 停机屏障 / emitEvent 收口 / settledAt / 结算排空 / stderr 脱敏 ---

test('run 注册时序（wait/abort 启动窗口）、停机屏障（service_closed）与 emitEvent 故障收口', async (t) => {
  for (const operation of ['wait', 'abort'] as const) {
    const gate = makeGatedSnapshotKv()
    const { service } = makeEnv(t, async () => 'ok', undefined, { kv: gate.kv })
    try {
      const run = service.run({ conversationId: 1, script: `${META(`${operation}-gate`)}return ${operation === 'wait' ? 42 : 7}` })
      await gate.entered
      const id = gate.capturedRunId()
      const pending = service[operation](id)
      await assertPending(pending, 80)
      gate.release()
      const started = await run
      const result = await pending
      if (operation === 'wait') assert.deepEqual([started.status, result, service.getRun(id).status], ['running', 42, 'completed'])
      else assert.equal(service.getRun(id).status, 'aborted')
    } finally { gate.release() }
  }

  const e3 = makeEnv(t, async () => 'ok')
  const rej = assertRejectsCode(() => e3.service.run({ conversationId: 1, script: `${META('closed-race')}return 1` }), 'service_closed')
  await e3.service.close()
  await rej

  const e4 = makeEnv(t, async () => 'ok', { emitEvent: async () => { throw new HelmxError('workflow_index_corrupt', '模拟', 500) } })
  await assertNoUnhandledRejection(async () => {
    const sum = await e4.service.run({ conversationId: 1, script: `${META('emit-safe')}return 5` })
    assert.deepEqual([await e4.service.wait(sum.id), e4.service.getRun(sum.id).status], [5, 'completed'])
  })
})

test('settledAt 防漂移、suspend 不写 settledAt、停机结算排空与 stderr 脱敏', async (t) => {
  // 1) settledAt 防漂移
  const notifyEntered = deferred(), notifyRelease = deferred()
  const e1 = makeEnv(t, async () => '结果', { onBackgroundAgentSettled: async () => { notifyEntered.resolve(); await notifyRelease.promise } })
  const first = await e1.service.run({ conversationId: 30, script: `${META('settled-anchor')}return await agent("任务")` }, { notifyParentOnSettle: true })
  const done1 = e1.service.wait(first.id)
  await notifyEntered.promise
  const initSettledAt = e1.kv.get(first.id)!.settledAt!
  assert.ok(typeof initSettledAt === 'number' && initSettledAt >= first.createdAt)
  await new Promise((r) => setTimeout(r, 15))
  notifyRelease.resolve()
  await done1
  assert.ok(typeof e1.kv.get(first.id)!.notifiedAt === 'number' && e1.kv.get(first.id)!.settledAt === initSettledAt)
  await new Promise((r) => setTimeout(r, 15))
  const second = await runAndWait(e1.service, { resumeFromRunId: first.id })
  assert.deepEqual([e1.service.getRun(first.id).resumedByRunId, e1.service.getRun(first.id).settledAt], [second.id, initSettledAt])

  // 2) suspend 不写 settledAt，非自动恢复标 failed 写 settledAt
  const started = deferred()
  const e2 = makeEnv(t, (req) => {
    started.resolve()
    return new Promise((_, rej) => req.signal?.addEventListener('abort', () => rej(new HelmxError('aborted', 'suspend', 409)), { once: true }))
  })
  const running = await e2.service.run({ conversationId: 31, script: `${META('suspend-no-settle')}return await agent("挂起")` })
  await started.promise
  await e2.service.suspend()
  const sh = e2.kv.get(running.id)!
  assert.deepEqual([sh.status, sh.phase, sh.settledAt], ['running', 'suspended', undefined])
  const revived = openTestService(t, {
    dataDir: e2.dataDir, kv: e2.kv, autoRecoverOnRestart: false,
    host: makeWorkflowServiceHost({ spawnAgent: async () => 'unused', invokeAction: async () => ({}), getConversation: (id) => makeParent(id, e2.dataDir) }),
  })
  await revived.init()
  const rec = revived.getRun(running.id)
  assert.ok(rec.status === 'failed' && typeof rec.settledAt === 'number' && rec.settledAt >= running.createdAt && e2.kv.get(running.id)!.settledAt === rec.settledAt)

  // 3) 停机结算排空
  const settledEntered = deferred(), settledRelease = deferred()
  let settledDone = false
  const e3 = makeEnv(t, async () => 'ok', {
    onRunSettled: async () => { assert.equal(e3.service.listActiveRuns().length, 0); settledEntered.resolve(); await settledRelease.promise; settledDone = true },
  })
  const s3 = await e3.service.run({ conversationId: 32, script: `${META('drain-settling')}return 99` })
  await settledEntered.promise
  const wp = e3.service.wait(s3.id), sp = e3.service.suspend()
  await assertPending(wp, 60); await assertPending(sp, 60)
  settledRelease.resolve()
  await Promise.all([wp, sp])
  assert.deepEqual([settledDone, await wp], [true, 99])

  // 4) stderr 脱敏
  const dir4 = createTempDir(t, 'helmx-wf-stderr-redact-')
  const stderrChunks: string[] = []
  const svc4 = openTestService(t, {
    dataDir: dir4, redact: (s) => s.replaceAll('SUPER_SECRET_TOKEN', '[REDACTED]'), writeStderr: (c) => stderrChunks.push(c),
    host: makeWorkflowServiceHost({ spawnAgent: async () => 'ok', invokeAction: async () => ({}), getConversation: (id) => makeParent(id, dir4), onRunSettled: async () => { throw new Error('sink failed with SUPER_SECRET_TOKEN') } }),
  })
  const s4 = await svc4.run({ conversationId: 77, script: `${META('stderr-redact')}return 1` })
  await assert.rejects(() => svc4.wait(s4.id), /SUPER_SECRET_TOKEN/)
  const combined = stderrChunks.join('')
  assert.ok(!combined.includes('SUPER_SECRET_TOKEN') && /\[REDACTED\]/.test(combined))
  const f4 = svc4.getRun(s4.id)
  assert.ok(!f4.error?.includes('SUPER_SECRET_TOKEN') && /\[REDACTED\]/.test(f4.error ?? ''))
})

// --- node model persistence / A4-1 / A4-2 / A6 / P1 / SP-6b / collectRecoveryNodeIds ---

test('DSL agent() 未显式指定 model 时由 onResolved 回填真实模型并在重放中持久保留', async (t) => {
  const dir = createTempDir(t, 'helmx-wf-node-model-')
  const kv = createMemoryKvStore<RunHeader>()
  const convModels = new Map([[5, 'openai/parent-default'], [101, 'anthropic/claude-sonnet-4-5']])
  let failStep2 = true, spawns = 0
  const svc = openTestService(t, {
    dataDir: dir, kv,
    host: makeWorkflowServiceHost({
      spawnAgent: async (req) => {
        spawns++
        if (req.prompt === 'step1') { req.onResolved?.({ conversationId: 101 }); return 'ok-step1' }
        if (failStep2) { failStep2 = false; throw new Error('step2 transient failure') }
        req.onResolved?.({ conversationId: 102 }); return 'ok-step2'
      },
      invokeAction: async () => ({}),
      getConversation: (id) => ({ ...makeParent(id, dir), model: convModels.get(id) ?? 'google/gemini-2.5-pro' }),
    }),
  })
  const script = `${META('persist-node-model')}const a = await agent("step1", { label: "s1" })\nconst b = await agent("step2", { label: "s2", model: "tier/pro" })\nif (b === null) throw new Error("step2 failed")\nreturn [a, b]`
  const r1 = await runAndWait(svc, { conversationId: 5, script })
  const s1 = svc.getRun(r1.id)
  assert.deepEqual([s1.status, s1.nodes?.[0]?.model, s1.nodes?.[1]?.model, spawns], ['failed', 'anthropic/claude-sonnet-4-5', 'tier/pro', 2])

  const r2 = await svc.run({ resumeFromRunId: r1.id })
  assert.deepEqual(await svc.wait(r2.id), ['ok-step1', 'ok-step2'])
  const s2 = svc.getRun(r2.id)
  assert.deepEqual([spawns, s2.nodes?.[0]?.cached, s2.nodes?.[0]?.model, s2.nodes?.[1]?.model, kv.get(r2.id)?.nodes?.[0]?.model], [3, true, 'anthropic/claude-sonnet-4-5', 'google/gemini-2.5-pro', 'anthropic/claude-sonnet-4-5'])
})

test('A4-1：零字节崩溃只读合并 replayedFrom 无重复坐标；显式脚本分叉不误命中分叉后旧条目', async (t) => {
  // 1) 零字节崩溃
  const dir = createTempDir(t, 'helmx-wf-a4-1-'), crashDir = createTempDir(t, 'helmx-wf-a4-1-crash-')
  const kv = createMemoryKvStore<RunHeader>()
  let crashKv = createMemoryKvStore<RunHeader>()
  let actionCalls = 0, failStep2 = true, zeroChecked = false, run2JPath = ''
  const spawned: string[] = []
  const onceAction = [{ pluginId: 'test', id: 'once', description: 'non-idempotent', inputSchema: {}, outputSchema: {} }]
  const host1 = makeWorkflowServiceHost({
    spawnAgent: async (req) => { spawned.push(req.prompt); if (req.prompt === 'step2' && failStep2) throw new Error('step2 transient fail'); return `${req.prompt}-ok` },
    invokeAction: async (_p, a) => { assert.equal(a, 'once'); return `action-${++actionCalls}` },
    listActions: () => onceAction, getConversation: (id) => makeParent(id, dir),
  })
  const script = `${META('a4-1-zero-crash')}const a = await action("once", { k: 1 })\nconst b = await agent("step1")\nconst c = await agent("step2")\nif (c === null) throw new Error("step2 transient fail")\nreturn [a, b, c]`
  let svc1 = new WorkflowService({ dataDir: dir, kv, host: host1, autoRecoverOnRestart: false })
  t.onTestFinished(() => svc1.close().catch(() => {}))
  const run1 = await runAndWait(svc1, { conversationId: 5, script })
  assert.deepEqual([svc1.getRun(run1.id).status, actionCalls, spawned], ['failed', 1, ['step1', 'step2']])
  await svc1.close()

  failStep2 = false
  const snapKv: WorkflowKvStore<RunHeader> = {
    ...kv,
    set(k, v) { if (v.kind === 'workflow' && v.replayedFrom === run1.id && v.status === 'running') { assert.equal(existsSync(v.journalPath), true); run2JPath = v.journalPath } kv.set(k, v) },
    async flush() { await kv.flush(); if (run2JPath && !zeroChecked) { zeroChecked = true; assert.equal(readFileSync(run2JPath, 'utf8'), ''); crashKv = await snapshotDirAndKv(dir, crashDir, kv) } },
  }
  svc1 = new WorkflowService({ dataDir: dir, kv: snapKv, host: host1, autoRecoverOnRestart: false })
  const run2 = await runAndWait(svc1, { resumeFromRunId: run1.id })
  assert.equal(zeroChecked, true)

  let recActions = 0
  const recSpawns: string[] = []
  const svc2 = openTestService(t, {
    dataDir: crashDir, kv: crashKv, autoRecoverOnRestart: true,
    host: makeWorkflowServiceHost({
      spawnAgent: async (r) => { recSpawns.push(r.prompt); return `${r.prompt}-recovered` },
      invokeAction: async () => { recActions++; return 'never' },
      listActions: () => onceAction, getConversation: (id) => makeParent(id, crashDir),
    }),
  })
  await svc2.init()
  assert.deepEqual(await svc2.wait(run2.id), ['action-1', 'step1-ok', 'step2-recovered'])
  assert.deepEqual([recActions, recSpawns], [0, ['step2']])
  const pj = readJournal((crashKv.get(run2.id) as Extract<RunHeader, { kind: 'workflow' }>).journalPath)
  assert.equal(pj.actionUncertain, false)
  assert.equal(pj.entries[0]?.seq, 0, '祖先账本不占用新账本的本地序号')
  const coords = new Set<string>()
  for (const e of pj.entries) {
    if (e.type !== 'action' && e.type !== 'agent') continue
    const coord = `${e.scopePath}#${e.scopeCallIndex}:${e.type}`
    assert.equal(coords.has(coord), false, `duplicate coord: ${coord}`)
    coords.add(coord)
  }

  // 2) 脚本分叉不误命中旧 tail
  const dDir = createTempDir(t, 'helmx-wf-a4-1-div-'), dCrashDir = createTempDir(t, 'helmx-wf-a4-1-div-c-')
  const dKv = createMemoryKvStore<RunHeader>()
  let dCrashKv = createMemoryKvStore<RunHeader>()
  let tailCalls = 0
  const dSpawned: string[] = []
  const pauseDiv = deferred<void>(), enteredDiv = deferred<void>()
  const makeDivHost = (root: string, mode: 'run1' | 'override' | 'recover'): WorkflowServiceHost => makeWorkflowServiceHost({
    spawnAgent: async (req) => {
      dSpawned.push(`${mode}:${req.prompt}`)
      if (mode === 'run1' && req.prompt === 'fail-end') throw new Error('end failure')
      if (mode === 'override' && req.prompt === 'step2-new') { enteredDiv.resolve(); await pauseDiv.promise; throw new Error('aborted during snapshot') }
      return `${req.prompt}-done`
    },
    invokeAction: async (_p, a) => (a === 'tail' ? `tail-${++tailCalls}` : 'ok'),
    prepareAction: (_p, a) => ({ idempotent: a === 'tail' }),
    listActions: () => [{ pluginId: 'test', id: 'tail', description: 'tail', idempotent: true, inputSchema: {}, outputSchema: {} }],
    getConversation: (id) => makeParent(id, root),
  })
  const d1 = new WorkflowService({ dataDir: dDir, kv: dKv, host: makeDivHost(dDir, 'run1'), autoRecoverOnRestart: false })
  const dr1 = await d1.run({ conversationId: 5, script: `${META('diverge')}const s1 = await agent("step1-same")\nconst s2 = await agent("step2-old")\nconst t = await action("tail", { v: 1 })\nconst s3 = await agent("fail-end")\nif (s3 === null) throw new Error("end failure")\nreturn [s1, s2, t, s3]` })
  await d1.wait(dr1.id); await d1.close()
  assert.equal(tailCalls, 1)

  const d2 = new WorkflowService({ dataDir: dDir, kv: dKv, host: makeDivHost(dDir, 'override'), autoRecoverOnRestart: false })
  t.onTestFinished(() => d2.close().catch(() => {}))
  const dr2 = await d2.run({ resumeFromRunId: dr1.id, script: `${META('diverge')}const s1 = await agent("step1-same")\nconst s2 = await agent("step2-new")\nif (s2 === null) throw new Error("aborted during snapshot")\nconst t = await action("tail", { v: 1 })\nreturn [s1, s2, t]` })
  await enteredDiv.promise
  dCrashKv = await snapshotDirAndKv(dDir, dCrashDir, dKv)
  pauseDiv.resolve()
  await d2.wait(dr2.id)

  const d3 = openTestService(t, { dataDir: dCrashDir, kv: dCrashKv, host: makeDivHost(dCrashDir, 'recover'), autoRecoverOnRestart: true })
  await d3.init()
  assert.deepEqual(await d3.wait(dr2.id), ['step1-same-done', 'step2-new-done', 'tail-2'])
  assert.deepEqual([tailCalls, dSpawned.filter((s) => s.startsWith('recover:'))], [2, ['recover:step2-new']])
})

test('repeated resume reuses large results without rewriting the ancestor ledger', async (t) => {
  const dir = createTempDir(t, 'helmx-wf-replay-budget-')
  const kv = createMemoryKvStore<RunHeader>()
  let loads = 0
  let attempts = 0
  const service = openTestService(t, {
    dataDir: dir, kv,
    host: makeWorkflowServiceHost({
      getConversation: (id) => makeParent(id, dir),
      listActions: () => ['load', 'finish'].map((id) => ({ pluginId: 'test', id, description: id, idempotent: true, inputSchema: {}, outputSchema: {} })),
      prepareAction: () => ({ idempotent: true }),
      invokeAction: async (_pluginId, id) => {
        if (id === 'load') { loads++; return 'x'.repeat(1_600_000) }
        if (++attempts < 3) throw new Error('temporary failure')
        return 'done'
      },
    }),
  })
  const script = `${META('replay-budget')}
    for (let i = 0; i < 4; i++) await action('load', { i })
    return await action('finish', {})
  `
  const first = await runAndWait(service, { script, conversationId: 1 })
  assert.equal(service.getRun(first.id).status, 'failed')
  const second = await runAndWait(service, { resumeFromRunId: first.id })
  assert.equal(service.getRun(second.id).status, 'failed')
  const journal = kv.get(second.id)
  assert.ok(journal?.kind === 'workflow' && statSync(journal.journalPath).size < 4096)
  const third = await service.run({ resumeFromRunId: second.id })
  assert.equal(await service.wait(third.id), 'done')
  assert.deepEqual([loads, attempts], [4, 3])
})

test('A4-2：缺失 journal 拒绝盲重跑；幂等 action 双次重启恢复不抛重复坐标', async (t) => {
  // 1) ENOENT 缺失账本拒绝 resumeFromRunId 与 startup_in_place
  const dir = createTempDir(t, 'helmx-wf-a4-2-'), kv = createMemoryKvStore<RunHeader>()
  const mHost = makeWorkflowServiceHost({ spawnAgent: async (r) => { if (r.prompt === 'boom') throw new Error('fail-with-journal'); return 'ok' }, invokeAction: async () => 'ok', getConversation: (id) => makeParent(id, dir) })
  let svc = new WorkflowService({ dataDir: dir, kv, host: mHost, autoRecoverOnRestart: false })
  t.onTestFinished(() => svc.close().catch(() => {}))
  const r = await runAndWait(svc, { conversationId: 5, script: `${META('missing-j')}await agent("ok")\nconst b = await agent("boom")\nif (b === null) throw new Error("fail-with-journal")` })
  const hdr = kv.get(r.id) as Extract<RunHeader, { kind: 'workflow' }>
  unlinkSync(hdr.journalPath)
  await assert.rejects(() => svc.run({ resumeFromRunId: r.id }), (e: unknown) => e instanceof HelmxError && /journal_read_failed|账本/.test(e.message))
  kv.set(r.id, { ...hdr, status: 'running', phase: 'running', settledAt: undefined, error: undefined, errorCode: undefined })
  await kv.flush(); await svc.close()
  svc = new WorkflowService({ dataDir: dir, kv, host: mHost, autoRecoverOnRestart: true })
  await svc.init()
  assert.deepEqual([svc.getRun(r.id).status, svc.getRun(r.id).errorCode], ['failed', 'journal_read_failed'])

  // 2) 双次重启恢复（ok:false -> ok:true 同坐标覆盖）
  const [d1, d2, d3] = ['dbl1-', 'dbl2-', 'dbl3-'].map((p) => createTempDir(t, `helmx-wf-a4-2-${p}`)) as [string, string, string]
  const dblKv = createMemoryKvStore<RunHeader>()
  let idemCalls = 0, callsAfterR2 = 0
  const dblScript = `${META('double-restart')}let res = null\ntry { res = await action("idem", { p: 1 }) } catch { res = "caught" }\nconst a = await agent("wait-crash")\nreturn { res, a }`
  const makeDblHost = (root: string, spawnAgent: WorkflowServiceHost['spawnAgent'], invokeAction: WorkflowServiceHost['invokeAction']) => makeWorkflowServiceHost({
    spawnAgent, invokeAction, prepareAction: () => ({ idempotent: true }),
    listActions: () => [{ pluginId: 'test', id: 'idem', description: 'idem', idempotent: true, inputSchema: {}, outputSchema: {} }],
    getConversation: (id) => makeParent(id, root),
  })
  const dblInvoke = async () => (++idemCalls === 1 ? Promise.reject(new Error('transient idem error')) : 'idem-v2')

  const p1 = deferred<void>(), e1 = deferred<void>()
  const s1 = new WorkflowService({ dataDir: d1, kv: dblKv, host: makeDblHost(d1, async () => { e1.resolve(); await p1.promise; return 'agent-ok' }, dblInvoke), autoRecoverOnRestart: false })
  const dRun = await s1.run({ conversationId: 9, script: dblScript })
  await e1.promise
  const snap1 = await snapshotDirAndKv(d1, d2, dblKv)
  p1.resolve(); await s1.wait(dRun.id); await s1.close()

  const p2 = deferred<void>(), e2 = deferred<void>()
  const s2 = new WorkflowService({ dataDir: d2, kv: snap1, host: makeDblHost(d2, async () => { e2.resolve(); await p2.promise; return 'unused' }, dblInvoke), autoRecoverOnRestart: true })
  await s2.init(); await e2.promise
  const snap2 = await snapshotDirAndKv(d2, d3, snap1)
  p2.resolve(); await s2.wait(dRun.id); await s2.close()

  const s3 = openTestService(t, { dataDir: d3, kv: snap2, host: makeDblHost(d3, async () => 'final-agent-ok', async () => { callsAfterR2++; return 'unexpected' }), autoRecoverOnRestart: true })
  await s3.init()
  assert.deepEqual(await s3.wait(dRun.id), { res: 'idem-v2', a: 'final-agent-ok' })
  assert.equal(callsAfterR2, 0)
})

test('A6 saveDetail 脱敏、P1 state_seq_conflict 单次重试与 SP-6b 桶导出契约', async (t) => {
  // A6
  const dir = createTempDir(t, 'helmx-wf-a6-')
  let sawLive = false
  const svc = openTestService(t, {
    dataDir: dir, redact: (s) => s.replaceAll('TOP_SECRET_A6', '[REDACTED]'),
    host: makeWorkflowServiceHost({
      spawnAgent: async () => 'ok',
      invokeAction: async (_p, _a, inp) => { sawLive = (inp as { exactMatch?: boolean }).exactMatch === true; return 'action-ok' },
      listActions: () => [{ pluginId: 'test', id: 'verify', description: 'v', inputSchema: {}, outputSchema: {} }],
      getConversation: (id) => makeParent(id, dir),
    }),
  })
  const run = await svc.run({
    conversationId: 7,
    script: `${META('a6-redact')}const tok = "TOP_SECRET_A6"\nphase("阶段 TOP_SECRET_A6")\nconsole.log("日志 TOP_SECRET_A6")\nreturn await action("verify", { exactMatch: tok === ("TOP_" + "SECRET_A6") })`,
  })
  assert.deepEqual([await svc.wait(run.id), sawLive], ['action-ok', true])
  const raw = readFileSync(runDetailPath(dir, run.id), 'utf8')
  assert.equal(raw.includes('TOP_SECRET_A6'), false)
  const parsed = JSON.parse(raw) as RunDetail
  assert.ok(parsed.script?.includes('[REDACTED]') && parsed.progress?.some((p) => (p.kind === 'log' ? p.message : p.title).includes('[REDACTED]')))

  // P1
  const noopProj = {
    sync: () => {}, upsertRun: () => {}, beginStopping: () => {}, isStopping: () => false, refreshRunsSignal: () => {},
    markStandaloneRunRead: () => 0, markAllStandaloneRunsRead: () => 0, upsertConversation: () => {}, reprojectOnConversationDeleted: () => {},
  }
  const makeEngineHost = (getSeq: () => number, abortFn: (id: number, g?: { expectedOwnership?: 'helmx'; expectedStateSeq?: number }) => Promise<void>) =>
    createWorkflowEngineHost({
      host: {
        ...testRunContext,
        spawnAgent: async () => ({}), invokeAction: async () => ({}), prepareAction: () => ({ idempotent: false, readOnly: false }),
        execEnv: async () => ({ ok: true, exitCode: 0, output: '', timedOut: false }), listActions: () => [],
        getConversation: (id) => ({ ...makeParent(id, '/tmp'), parentConversationId: 5, stateChangeSeq: getSeq() }),
        getConversationOwnership: () => 'helmx', abortConversationGuarded: abortFn, emitEvent: () => {}, runGate: async () => ({ ok: true, output: '' }), isClosing: false,
      },
      projection: noopProj, deliverBackgroundReport: async () => {},
    })

  let seq = 1, failOnce = true
  const abortCalls: Array<{ id: number; guard?: unknown }> = []
  await makeEngineHost(() => seq, async (id, guard) => {
    abortCalls.push({ id, guard })
    if (failOnce) { failOnce = false; seq = 2; throw new HelmxError('state_seq_conflict', 'stale', 409) }
  }).abortConversationGuarded(99)
  assert.deepEqual(abortCalls, [
    { id: 99, guard: { expectedOwnership: 'helmx', expectedStateSeq: 1 } },
    { id: 99, guard: { expectedOwnership: 'helmx', expectedStateSeq: 2 } },
  ])

  let alwaysCalls = 0
  await assertRejectsCode(() => makeEngineHost(() => alwaysCalls + 1, async () => { alwaysCalls++; throw new HelmxError('state_seq_conflict', 'stale', 409) }).abortConversationGuarded(100), 'state_seq_conflict')
  assert.equal(alwaysCalls, 2)

  const lateGuards: unknown[] = []
  const late = makeEngineHost(() => 3, async (_, guard) => {
    lateGuards.push(guard)
    throw new HelmxError('state_seq_conflict', 'stale', 409)
  })
  await late.abortConversationGuarded(101, { parentConversationId: 6 })
  await assertRejectsCode(() => late.abortConversationGuarded(101, { parentConversationId: 5 }), 'state_seq_conflict')
  assert.deepEqual(lateGuards, [{ expectedOwnership: 'helmx', expectedStateSeq: 3 }])

  // SP-6b
  const [dsl, runs, { DIRECT_WORK_GUIDELINE, BACKGROUND_DELEGATION_GUIDELINE }] = await Promise.all([
    import('../src/workflow/dsl/index.js'), import('../src/workflow/runs/index.js'), import('../src/dispatch-guidelines.js'),
  ])
  for (const sym of ['runWorkflow', 'Semaphore', 'settleInflightNodes', 'JournalWriter', 'JournalReplay', 'readJournal', 'extractMeta', 'buildWorkerSource', 'assertBoundarySafe'] as const) {
    assert.ok(sym in dsl, `dsl missing ${sym}`)
  }
  for (const sym of ['WorkflowService', 'RunRepository', 'createWorkflowEngineHost', 'resolveWorkflowScriptSource', 'abortChildConversation'] as const) {
    assert.ok(sym in runs, `runs missing ${sym}`)
  }
  assert.ok(DIRECT_WORK_GUIDELINE.includes('Work directly in the current turn by default.') && BACKGROUND_DELEGATION_GUIDELINE.includes('ownedBy="human"'))
})

test('WorkflowService.collectRecoveryNodeIds returns only remote nodes for reattach_subagent and reattach_workflow', async (t) => {
  const dir = createTempDir(t, 'helmx-wf-recovery-nodes-')
  const kv = createMemoryKvStore<RunHeader>()
  const convNodes = new Map([[10, 'node-parent-wf'], [11, 'node-carrier-wf'], [12, 'node-child-wf'], [20, 'node-parent-sub'], [21, 'node-child-sub'], [30, 'local'], [40, 'node-settled-ignored'], [50, 'node-cleanup-ignored'], [60, 'node-fail-ignored']])
  const runsDir = join(dir, 'runs')
  mkdirSync(runsDir, { recursive: true })
  const now = Date.now()
  const seedRec = (id: string, header: Partial<RunHeader> & { kind: 'workflow' | 'subagent' }, detail?: Record<string, unknown>, jLines: Array<Record<string, unknown>> = []) => {
    const jPath = join(runsDir, `${id}.journal.jsonl`)
    if (header.kind === 'workflow') writeFileSync(jPath, jLines.length ? `${jLines.map((l) => JSON.stringify(l)).join('\n')}\n` : '', 'utf8')
    kv.set(id, { id, name: id, status: 'running', phase: 'suspended', createdAt: now - 100, updatedAt: now - 50, ...(header.kind === 'workflow' ? { journalPath: jPath } : {}), ...header } as RunHeader)
    if (detail) writeFileSync(join(runsDir, `${id}.detail.json`), JSON.stringify({ id, ...testDslSnapshot, ...detail }), 'utf8')
  }

  seedRec('wf_settled_1', { kind: 'workflow', conversationId: 40, nodeId: 'node-settled-explicit', status: 'completed', phase: 'settled', settledAt: now - 50 })
  seedRec('wf_cleanup_1', { kind: 'workflow', conversationId: 50, nodeId: 'node-cleanup-explicit', childConversationIds: [50], status: 'aborted', phase: 'cleanup_pending' })
  seedRec('wf_fail_1', { kind: 'workflow', conversationId: 60, nodeId: 'node-fail-explicit', status: 'running', phase: 'running' }, {})
  seedRec('wf_reattach_1', {
    kind: 'workflow', conversationId: 10, carrierConversationId: 11, nodeId: 'node-header-wf', childConversationIds: [12, 999],
    nodes: [{ id: 'agent-1', kind: 'agent', status: 'running', nodeId: 'node-header-step' }],
  }, { script: `${META('reattach-wf')}return "ok"`, nodes: [{ id: 'agent-2', kind: 'agent', status: 'running', nodeId: 'node-detail-step' }] },
  [{ v: 1, seq: 1, scopePath: 'root', scopeCallIndex: 0, type: 'agent_started', index: 0, key: 'k1', requestId: 'req-j1', execution: { nodeId: 'node-journal-step', conversationId: 998 } }])
  seedRec('sub_reattach_1', {
    kind: 'subagent', conversationId: 20, childConversationIds: [21, 997], execution: { nodeId: 'node-sub-exec', conversationId: 21 },
  }, { subagentSpec: { agentId: 'a1', requestId: 'req-sub-1', prompt: 'do remote work', nodeId: 'node-sub-spec' }, subagentMeta: { execution: { nodeId: 'node-sub-meta-exec', conversationId: 21 } } })
  seedRec('wf_reattach_local', { kind: 'workflow', conversationId: 30, nodeId: 'local' }, { script: `${META('reattach-local')}return "local-ok"` })

  const makeSvc = (autoRecoverOnRestart: boolean) => {
    const s = openTestService(t, {
      dataDir: dir, kv, autoRecoverOnRestart, deferReconcile: true,
      host: makeWorkflowServiceHost({
        spawnAgent: async () => 'ok', invokeAction: async () => ({}),
        getConversation: (id) => { const n = convNodes.get(id); if (!n) throw new HelmxError('not_found', `conv ${id}`, 404); return { ...makeParent(id, dir), nodeId: n } },
      }),
    })
    return s
  }

  const off = makeSvc(false), on = makeSvc(true)
  await off.prepareRecovery()
  assert.deepEqual([...off.collectRecoveryNodeIds()], [])
  await on.prepareRecovery()
  assert.deepEqual([...on.collectRecoveryNodeIds()].sort(), [
    'node-carrier-wf', 'node-child-sub', 'node-child-wf', 'node-detail-step', 'node-header-step', 'node-header-wf',
    'node-journal-step', 'node-parent-sub', 'node-parent-wf', 'node-sub-exec', 'node-sub-meta-exec', 'node-sub-spec',
  ])
  await on.init()
  assert.deepEqual([...on.collectRecoveryNodeIds()], [])
})

test('多个会话的后台子代理与独立工作流可同时启动并分别结算', async (t) => {
  const hold = deferred<string>()
  const env = makeEnv(t, async request => {
    request.onResolved?.({ conversationId: request.parentConversationId + 100 })
    return hold.promise
  })
  try {
    const runs = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      env.service.startBackgroundAgent({ parentConversationId: index + 1, prompt: `task ${index}` })))
    assert.equal(env.service.listActiveRuns().length, runs.length)
    const workflow = await env.service.run({ script: `${META('independent')}return 42` })
    assert.equal(await env.service.wait(workflow.id), 42)
    assert.equal(env.service.listActiveRuns().length, runs.length)
    hold.resolve('done')
    await Promise.all(runs.map(({ run }) => env.service.wait(run.id)))
    assert.deepEqual(env.service.listActiveRuns(), [])
  } finally { hold.resolve('done') }
})

test('超限 action 保留未决意图，拒绝重新执行已产生副作用的调用', async (t) => {
  let calls = 0
  const env = makeEnv(t, async () => 'unused', {
    listActions: () => [{ pluginId: 'test:effects', id: 'write', description: 'Write', inputSchema: {}, outputSchema: {} }],
    invokeAction: async () => { calls++; return '中'.repeat(MAX_WORKER_MESSAGE_BYTES / 2) },
  })
  const started = await runAndWait(env.service, { conversationId: 1, script: `${META('huge-action')}try { await action("test:effects.write", {}) } catch {}\nreturn 1` })
  const run = env.service.getRun(started.id)
  assert.equal(run.status, 'failed')
  assert.equal(run.errorCode, 'workflow_action_uncertain')
  const header = env.service.findRunHeader(run.id)
  assert.ok(header?.kind === 'workflow')
  const journal = readJournal(header.journalPath)
  assert.deepEqual(journal.entries.map((row) => row.type), ['action_started'])
  assert.equal(journal.actionUncertain, true)
  await assertRejectsCode(() => env.service.run({ resumeFromRunId: run.id }), 'workflow_action_uncertain', 409)
  assert.equal(calls, 1)
})

test('准备恢复后账本丢失时，先中止子会话再持久化失败，待对账后通知父会话', async (t) => {
  const order: string[] = []
  const { service, dataDir, kv } = makeEnv(t, async () => { order.push('spawn') }, {
    async abortConversationGuarded(id) { order.push(`abort:${id}`) },
    emitEvent(type) { order.push(type) },
    onBackgroundAgentSettled(summary) { order.push(`notify:${summary.errorCode}`) },
  }, { deferReconcile: true })
  const runId = 'wf_missing_after_prepare'
  const { journalPath } = seedRun(dataDir, kv, {
    runId, conversationId: 1, status: 'running', childConversationIds: [42], notifyParentOnSettle: true,
    script: `${META('missing-after-prepare')}return await agent("task")`,
  })
  await service.prepareRecovery()
  assert.deepEqual(order, [])
  unlinkSync(journalPath)
  await service.init()
  assert.deepEqual(order, ['abort:42', 'workflow.updated'])
  const saved = kv.get(runId)
  assert.deepEqual([saved?.phase, saved?.status, saved?.errorCode, saved?.notifiedAt], ['settled', 'failed', 'journal_read_failed', undefined])
  await service.reconcile()
  assert.deepEqual(order, ['abort:42', 'workflow.updated', 'abort:42', 'notify:journal_read_failed'])
  assert.equal(typeof kv.get(runId)?.notifiedAt, 'number')
})

test('恢复所有可续接运行，超大历史显式收口并保留原始文件', async (t) => {
  const dir = createTempDir(t, 'helmx-workflow-recovery-budget-')
  const kv = createMemoryKvStore<RunHeader>()
  const script = `${META('recover-budget')}await sleep(3600000)`
  const ids = Array.from({ length: 10 }, (_, i) => `wf_seed_${i}`)
  for (let i = ids.length - 1; i >= 0; i--) {
    seedRun(dir, kv, { runId: ids[i]!, conversationId: 1, phase: 'suspended', status: 'running', createdAt: i + 1, script })
  }
  const { journalPath } = seedRun(dir, kv, { runId: 'wf_old_journal', conversationId: 1, status: 'running', createdAt: 0, script })
  truncateSync(journalPath, MAX_JOURNAL_BYTES + 1)
  seedRun(dir, kv, { runId: 'wf_old_detail', conversationId: 1, status: 'running', createdAt: 0, script })
  const detailPath = runDetailPath(dir, 'wf_old_detail')
  truncateSync(detailPath, MAX_DETAIL_BYTES + 1)
  const host = makeWorkflowServiceHost({ getConversation: (id) => makeParent(id, dir) })
  const service = openTestService(t, { dataDir: dir, host, kv })
  await service.prepareRecovery()
  await service.init()
  assert.deepEqual(service.listActiveRuns().map(({ id }) => id).sort(), ids)
  assert.equal(service.getRun('wf_old_journal').nonResumableCode, 'journal_read_failed')
  assert.match(service.getRun('wf_old_journal').error ?? '', /journal.*bytes/)
  assert.throws(() => service.getRun('wf_old_detail'), (error) => error instanceof HelmxError && error.code === 'workflow_detail_too_large')
  assert.equal(service.listRuns().find(({ id }) => id === 'wf_old_detail')?.status, 'failed')
  assert.equal(statSync(detailPath).size, MAX_DETAIL_BYTES + 1)
  assert.equal(statSync(journalPath).size, MAX_JOURNAL_BYTES + 1)
})

test('journal 累计预算拒绝追加，之前的完整行仍可重放', async (t) => {
  const path = join(createTempDir(t, 'helmx-workflow-journal-budget-'), 'bounded.jsonl')
  const writer = new JournalWriter(path, true, 0, { maxBytes: 512 })
  const row = { type: 'action', binding: 'node-script', index: 0, key: 'effect', scopePath: 'root', scopeCallIndex: 0, ok: true } as const
  await writer.append({ ...row, result: 'a'.repeat(128) })
  await assert.rejects(writer.append({ ...row, index: 1, result: 'b'.repeat(256) }), /workflow_budget_exceeded.*cumulative budget/)
  await writer.close()
  const journal = readJournal(path)
  assert.deepEqual(journal.entries.map(({ index, seq }) => [index, seq]), [[0, 0]])
  assert.equal(journal.actionUncertain, false)
})

test('detail LRU 按字节逐出旧记录，重新读取时完整载荷仍可用', (t) => {
  const { repo, dataDir: dir, kv } = checkpointRepo(t)
  const ids = ['wf_large_a', 'wf_large_b', 'wf_large_c']
  const bytes = Math.ceil(MAX_DETAIL_CACHE_BYTES / ids.length) + 1
  const result = 'x'.repeat(bytes)
  for (const id of ids) {
    seedRun(dir, kv, { runId: id, conversationId: 1, status: 'completed' })
    writeFileSync(runDetailPath(dir, id), JSON.stringify({ id, result }))
  }
  for (const id of ids) assert.equal((repo.loadDetail(repo.getHeader(id)).result as string).length, bytes)
  writeFileSync(runDetailPath(dir, ids[0]!), JSON.stringify({ id: ids[0], result: 'reloaded' }))
  assert.equal(repo.loadDetail(repo.getHeader(ids[0]!)).result, 'reloaded')
})
