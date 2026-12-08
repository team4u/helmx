// runWorkflow 在内部启动真实 worker_threads / vm realm，分类器不跟随 ../src 导入，故由本文件显式声明后端信号。
/**
 * workflow-resume-replay.test.ts — resume 账本重放的副作用零重复回归（真实引擎）。
 *
 * 定位缺陷：runtime 曾因旧账本含任意一次 agent({ resume })（resumed 标记）就整体
 * 禁用前缀重放（prefixIntact=false），导致 resume run 把已确认成功的 action 与
 * agent 全部 live 重跑——外部副作用重复执行，违反设计"成功前缀复用、已完成动作
 * 不重复"。真实 Herdr smoke 验收因此被降级为"结果相似"，本套件把验收拉回
 * "不重复副作用"的硬断言：外部 handler 调用计数在重放时严格不增。
 *
 * 全部用真实 runWorkflow（真 worker_threads + node:vm）与可控外部 host：
 * ① action + agent（含 resume 调用）首次全部成功 → 保存真实 journal → 同脚本
 *   重放：所有外部 handler 计数零新增、结果严格等价（deepEqual，非相似）；
 * ② 缓存前缀之后新增需要 live resume 的步骤：显式失败（replayed 上下文不可
 *   续接），先前 action 计数不变，不伪造 live child；
 * ③ gate 参与 agent journal key：改 gate 命令后 key 失配，新 gate 确实执行；
 *   gate 未变时重放不重跑 gate；
 * ④ 正常 native/live 同 label resume（无账本）行为不变。
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import {
  actionJournalKey,
  agentJournalKey,
  runWorkflow,
  type JournalWriteInput,
  type WorkflowHost,
  type WorkflowJournalEntry,
} from '../src/workflow/dsl/index.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`

/**
 * 可控外部 host：每个外部接缝（spawn/resume/gate/action）都带调用计数与
 * 调用日志。计数是"副作用是否重复"的唯一事实来源，不作任何缓存。
 */
interface HostAudit {
  spawns: number
  resumes: number
  gateRuns: number
  actionCalls: number
  /** resume 调用是否携带 schema/gate options（能力下传面）。 */
  resumedWithOptions: number
  resumedWithGate: number
  /** spawn/resume 收到的 prompt 列表（区分调用来源）。 */
  prompts: string[]
  /** resume 调用是否发生（伪造 live child 检测）。 */
  resumedLabels: string[]
}

function makeAuditedHost(): WorkflowHost & { audit(): HostAudit } {
  const state: HostAudit = {
    spawns: 0,
    resumes: 0,
    gateRuns: 0,
    actionCalls: 0,
    resumedWithOptions: 0,
    resumedWithGate: 0,
    prompts: [],
    resumedLabels: [],
  }
  const host: WorkflowHost = {
    async spawnAgent(request) {
      state.spawns++
      state.prompts.push(request.prompt)
      return { ok: true, text: `ok:${request.prompt}` }
    },
    abortAgent() {},
    async resumeAgent(agentId, prompt, options) {
      state.resumes++
      state.prompts.push(prompt)
      state.resumedLabels.push(agentId)
      // 能力下传面如实记录：schema/gate 经 options 抵达续接端口。
      if (options?.schema !== undefined) state.resumedWithOptions += 1
      if (options?.gate !== undefined) state.resumedWithGate += 1
      options?.onResolved?.({ conversationId: 1 })
      if (options?.gate !== undefined) options.onGateResult?.({ ok: true, output: 'gate:remote' })
      return { ok: true, text: `resumed:${prompt}` }
    },
    async runGate(command) {
      state.gateRuns++
      return { ok: command !== 'false', output: `gate:${command}` }
    },
    async invokeAction(actionId, input) {
      state.actionCalls++
      return { pluginId: 'p', actionId, result: { echoed: input, n: state.actionCalls } }
    },
    loadWorkflow() {
      return { ok: false, message: 'no nested workflows in audited host' }
    },
  }
  return { ...host, audit: () => ({ ...state, prompts: [...state.prompts], resumedLabels: [...state.resumedLabels] }) }
}

/** 以数组为底的 journal append（真实 runWorkflow 的记账回调，非 mock 引擎）。 */
function makeJournalSink() {
  const appends: JournalWriteInput[] = []
  const toEntries = (): WorkflowJournalEntry[] =>
    appends.map((e, i) => ({ v: 1, seq: i, ...e }) as WorkflowJournalEntry)
  return {
    append: (e: JournalWriteInput) => {
      appends.push(e)
    },
    appends,
    toEntries,
  }
}

// ---------------------------------------------------------------------------
// ① 副作用零重复：action + agent + agent({ resume }) 成功前缀整段重放
// ---------------------------------------------------------------------------

describe('workflow resume replay side-effect safety', () => {
  it('replays a successful prefix containing a resumed agent call without re-running any external handler', async () => {
    // 首次 run：action → agent(label a) → agent({ resume: 'a' })。
    // resume 调用在账本中落 resumed:true 行——这是缺陷Triggers。
    const script =
      META('replay-resumed') +
      `
      const v = await action("p.echo", { x: 1 })
      const a = await agent("first", { label: "a" })
      const b = await agent("again", { resume: "a" })
      return [v, a, b]
    `
    const host1 = makeAuditedHost()
    const sink1 = makeJournalSink()
    const first = await runWorkflow({ script, host: host1, journal: sink1 })
    assert.equal(first.status, 'completed', first.error)
    assert.deepEqual(first.value, [{ echoed: { x: 1 }, n: 1 }, 'ok:first', 'resumed:again'])
    const afterFirst = host1.audit()
    assert.equal(afterFirst.actionCalls, 1)
    assert.equal(afterFirst.spawns, 1)
    assert.equal(afterFirst.resumes, 1)

    // 真实账本必须含 resumed 标记行（Triggers确实存在，不是人为构造）。
    const entries = sink1.toEntries()
    const resumedLines = entries.filter((e) => e.type === 'agent' && e.resumed === true)
    assert.equal(resumedLines.length, 1, 'journal must record the resumed agent call')

    // 同脚本重放：新 host，所有外部计数必须保持为零。
    const host2 = makeAuditedHost()
    const sink2 = makeJournalSink()
    const replay = await runWorkflow({
      script,
      host: host2,
      journal: { entries, append: sink2.append },
    })
    assert.equal(replay.status, 'completed', replay.error)
    assert.deepEqual(replay.value, first.value, 'replay result must be strictly equal')
    const audit = host2.audit()
    assert.equal(audit.actionCalls, 0, 'replay must not re-execute the action side effect')
    assert.equal(audit.spawns, 0, 'replay must not re-spawn agents')
    assert.equal(audit.resumes, 0, 'replay must not re-resume agents')
    assert.equal(audit.gateRuns, 0)

    // 重放 run 的新账本保留 resumed 标记（缓存分支记账不丢字段）。
    const replayEntries = sink2.toEntries()
    const replayResumed = replayEntries.filter((e) => e.type === 'agent' && e.resumed === true)
    assert.equal(replayResumed.length, 1, 'replay bookkeeping must preserve the resumed mark')
    assert.equal(replay.replayedCount, 3, 'all three calls replay from the journal')
  })

  // -------------------------------------------------------------------------
  // ② 缓存前缀之后需要 live resume：显式失败，不伪造 live child
  // -------------------------------------------------------------------------

  it('a live resume required after a cached prefix fails explicitly without faking a live child', async () => {
    // 脚本带开关：第二次调用只在前缀之后新增（前缀调用完全一致）。
    const script = (withTail: boolean) =>
      META('replay-then-live-resume') +
      `
      const v = await action("p.echo", { x: 1 })
      const a = await agent("first", { label: "a" })
      ${withTail ? 'const b = await agent("tail", { resume: "a" })' : ''}
      return [v, a${withTail ? ', b' : ''}]
    `
    const host1 = makeAuditedHost()
    const sink1 = makeJournalSink()
    const first = await runWorkflow({ script: script(false), host: host1, journal: sink1 })
    assert.equal(first.status, 'completed', first.error)
    assert.equal(host1.audit().actionCalls, 1)
    const entries = sink1.toEntries()

    // 重放前缀 + 尾部新增 resume：'a' 只存在于缓存（replayed）上下文，
    // 无活会话可续接。必须显式失败，且先前 action 不重复执行。
    const host2 = makeAuditedHost()
    const replay = await runWorkflow({
      script: script(true),
      host: host2,
      journal: { entries, append: () => {} },
    })
    assert.equal(replay.status, 'failed', `live resume after cached prefix must fail: ${JSON.stringify(replay.value)}`)
    assert.ok(replay.error !== undefined)
    assert.match(replay.error, /replayed \(cached\) context .* cannot be resumed/, 'must clearly state a replayed context is not resumable')
    const audit = host2.audit()
    assert.equal(audit.actionCalls, 0, 'the replayed action prefix must not re-execute')
    assert.equal(audit.resumes, 0, 'must not fake a live resume against a replayed child')
    assert.equal(audit.spawns, 0, 'must not re-spawn earlier prefix agents to rebuild context')
  })

  // -------------------------------------------------------------------------
  // ③ gate 参与 journal key：改 gate → key 失配 → 新 gate 确实执行
  // -------------------------------------------------------------------------

  it('changing the gate command breaks the agent journal key so the new gate really runs', async () => {
    // key 结构断言：gate 进入 canonical 槽（不同 gate ⇒ 不同 key）。
    const base = { prompt: 'g', label: 'gl' }
    const keyNoGate = agentJournalKey(base)
    const keyGateTrue = agentJournalKey({ ...base, gate: 'true' })
    const keyGateFalse = agentJournalKey({ ...base, gate: 'false' })
    assert.notEqual(keyNoGate, keyGateTrue, 'gate presence must change the agent key')
    assert.notEqual(keyGateTrue, keyGateFalse, 'different gate commands must produce different keys')

    const script = (gate: string) =>
      META('replay-gate') + `const v = await agent("g", { label: "gl", gate: "${gate}" })\nreturn v`

    // 首次：gate "true" 真实执行。
    const host1 = makeAuditedHost()
    const sink1 = makeJournalSink()
    const first = await runWorkflow({ script: script('true'), host: host1, journal: sink1 })
    assert.equal(first.status, 'completed', first.error)
    assert.equal(first.value, 'ok:g')
    assert.equal(host1.audit().gateRuns, 1)
    assert.equal(host1.audit().spawns, 1)
    const entries = sink1.toEntries()

    // 同 gate 重放：gate 不重跑、agent 不重 spawn（参数未变不重跑）。
    const host2 = makeAuditedHost()
    const replaySame = await runWorkflow({
      script: script('true'),
      host: host2,
      journal: { entries, append: () => {} },
    })
    assert.equal(replaySame.status, 'completed', replaySame.error)
    assert.equal(replaySame.value, 'ok:g')
    assert.equal(host2.audit().gateRuns, 0, 'unchanged gate must not re-run on replay')
    assert.equal(host2.audit().spawns, 0)

    // 改 gate：key 失配 ⇒ agent 重跑 + 新 gate 真实执行（false 令其失败）。
    const host3 = makeAuditedHost()
    const replayChanged = await runWorkflow({
      script: script('false'),
      host: host3,
      journal: { entries, append: () => {} },
    })
    assert.equal(replayChanged.status, 'completed')
    const audit3 = host3.audit()
    assert.equal(audit3.spawns, 1, 'changed gate must re-run the agent live')
    assert.equal(audit3.gateRuns, 1, 'changed gate must actually execute the new command')
    assert.equal(replayChanged.value, null, 'failing gate collapses the agent to null')
  })

  // -------------------------------------------------------------------------
  // ④ 正常 native/live 同 label resume（无账本）行为不变
  // -------------------------------------------------------------------------

  it('native same-label resume without a journal still resumes the live child', async () => {
    const host = makeAuditedHost()
    const script =
      META('live-resume') +
      `
      const a = await agent("first", { label: "a" })
      const b = await agent("again", { resume: "a" })
      return [a, b]
    `
    const result = await runWorkflow({ script, host, journal: { append: () => {} } })
    assert.equal(result.status, 'completed', result.error)
    assert.deepEqual(result.value, ['ok:first', 'resumed:again'])
    const audit = host.audit()
    assert.equal(audit.spawns, 1, 'first call spawns')
    assert.equal(audit.resumes, 1, 'second call resumes the same live child')
  })

  // -------------------------------------------------------------------------
  // 伪造/不一致 resumed 行不被当合法缓存（拒绝而非放行）
  // ---------------------------------------------------------------------------

  it('an inconsistent journal line (plain agent key marked resumed:true) is not a legal cache and breaks the prefix', async () => {
    // 普通 agent 调用（payload 无 resume）却落了 resumed:true —— 两者不可能由
    // 引擎真实产生一致写出。该行按失配处理：live 重跑，绝不当作合法缓存复用。
    const key = agentJournalKey({ prompt: 'p' })
    const entries: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'agent', index: 0, key, scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'x', resumed: true },
    ]
    const host = makeAuditedHost()
    const result = await runWorkflow({
      script: META('inconsistent-resumed') + 'return await agent("p")',
      host,
      journal: { entries, append: () => {} },
    })
    assert.equal(result.status, 'completed', result.error)
    assert.equal(result.value, 'ok:p')
    assert.equal(host.audit().spawns, 1, 'inconsistent resumed line must not be replayed as cache')
    assert.equal(result.replayedCount, 0)
  })

  it('an inconsistent journal line (resume call missing the resumed mark) fails the resume explicitly (no forged cache)', async () => {
    // 反向不一致：resume 调用的账本行却缺失 resumed 标记——同样不可能由引擎
    // 真实写出，拒绝作合法缓存。断链后该 resume 只能续接缓存子上下文，引擎
    // 以「replayed context 不可续接」显式失败，不伪造缓存文本、不重建假续接。
    const script =
      META('inconsistent-resumed-2') +
      'const a = await agent("first", { label: "a" })\nconst b = await agent("again", { resume: "a" })\nreturn [a, b]'
    const firstKey = agentJournalKey({ prompt: 'first', label: 'a' })
    const resumeKey = agentJournalKey({ prompt: 'again', resume: 'a' })
    const entries: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'agent', index: 0, key: firstKey, scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'ok:first' },
      // 不一致 fixture：resume 调用的行却无 resumed 标记。
      { v: 1, seq: 1, type: 'agent', index: 1, key: resumeKey, scopePath: 'root', scopeCallIndex: 1, ok: true, text: 'forged' },
    ]
    const host = makeAuditedHost()
    const result = await runWorkflow({ script, host, journal: { entries, append: () => {} } })
    assert.equal(result.status, 'failed', 'inconsistent resume line must not be replayed as cache')
    assert.match(result.error ?? '', /replayed \(cached\) context .* cannot be resumed/)
    assert.equal(result.replayedCount, 1, 'the consistent first line still replays')
    const audit = host.audit()
    assert.equal(audit.spawns, 0, 'must not re-run the cached prefix agent')
    assert.equal(audit.resumes, 0, 'must not fake a live resume')
  })
})

it('delegation depth reaches spawn/resume and changing it invalidates actual replay', async () => {
  const script = (depth: number) => META('depth-replay') + `
    await agent("first", { label: "lead", maxSubagentDepth: ${depth} })
    return agent("again", { resume: "lead", maxSubagentDepth: ${depth} })
  `
  const observed: number[] = []
  const host: WorkflowHost = {
    ...makeAuditedHost(),
    async spawnAgent(request) {
      observed.push(request.maxSubagentDepth!)
      return { ok: true, text: 'first' }
    },
    async resumeAgent(_id, _prompt, options) {
      observed.push(options?.maxSubagentDepth!)
      return { ok: true, text: 'again' }
    },
  }
  const sink = makeJournalSink()
  assert.equal((await runWorkflow({ script: script(3), host, journal: sink })).status, 'completed')
  assert.deepEqual(observed, [3, 3])
  observed.length = 0
  const replay = await runWorkflow({ script: script(3), host, journal: { entries: sink.toEntries(), append() {} } })
  assert.equal(replay.status, 'completed', replay.error)
  assert.deepEqual(observed, [], 'same depth reuses the successful prefix')
  const changed = await runWorkflow({ script: script(4), host, journal: { entries: sink.toEntries(), append() {} } })
  assert.equal(changed.status, 'completed', changed.error)
  assert.deepEqual(observed, [4, 4], 'changed depth must spawn and resume with the new authorization')
})

// ---------------------------------------------------------------------------
// actionJournalKey 稳定性（guard：key 计算不受对象字段顺序影响）
// ---------------------------------------------------------------------------

describe('journal key stability', () => {
  it('agentJournalKey is stable across key insertion order and distinguishes every option', () => {
    const a = agentJournalKey({ prompt: 'p', label: 'l', model: 'm', agentType: 't', effort: 'e', isolation: 'worktree', gate: 'g' })
    const b = agentJournalKey({ gate: 'g', isolation: 'worktree', effort: 'e', agentType: 't', model: 'm', label: 'l', prompt: 'p' })
    assert.equal(a, b, 'canonical key must not depend on input object key order')
    assert.notEqual(a, agentJournalKey({ prompt: 'p', label: 'l', model: 'm', agentType: 't', effort: 'e', isolation: 'worktree' }), 'gate must participate')
    assert.notEqual(agentJournalKey({ prompt: 'p' }), agentJournalKey({ prompt: 'p', schema: '{"type":"object"}' }), 'schema must participate')
    assert.notEqual(agentJournalKey({ prompt: 'p' }), agentJournalKey({ prompt: 'p', maxSubagentDepth: 3 }), 'delegation depth must participate')
    assert.notEqual(agentJournalKey({ prompt: 'p', maxSubagentDepth: 2 }), agentJournalKey({ prompt: 'p', maxSubagentDepth: 3 }), 'different delegation limits must invalidate replay')
  })

  it('actionJournalKey distinguishes actionId and serialized input', () => {
    assert.notEqual(actionJournalKey('a', '{}'), actionJournalKey('b', '{}'))
    assert.notEqual(actionJournalKey('a', '{"x":1}'), actionJournalKey('a', '{"x":2}'))
  })
})

describe('跨步原生子会话断点续接（replayed label + execution.conversationId）', () => {
  it('replayed label 含原生 conversationId（无 executionId）时，后续新增 agent({ resume: label }) 自动透传 resumeRef 续接原子会话', async () => {
    const journal: WorkflowJournalEntry[] = []
    let capturedResumeRef: string | undefined
    const pass1Host: WorkflowHost = {
      async spawnAgent(req) {
        req.onResolved?.({ conversationId: 42 })
        return { ok: true, text: 'pass1-ok' }
      },
      abortAgent() {},
      async resumeAgent() {
        throw new Error('pass1 不应调用 resumeAgent')
      },
      async runGate() {
        return { ok: true, output: '' }
      },
      async invokeAction() {
        return { pluginId: 'test', actionId: 'noop', result: undefined }
      },
    }
    const script1 =
      META('native-cross-step') +
      `
      const a = await agent("first", { label: "worker" })
      const b = await agent("next", { resume: "worker" })
      return [a, b]
    `
    // pass1 在 second step 中断前，first step 已落账本且带原生 execution.conversationId=42
    const ac = new AbortController()
    let firstSawResume = false
    const crashingHost: WorkflowHost = {
      ...pass1Host,
      async resumeAgent() {
        firstSawResume = true
        ac.abort()
        throw new Error('simulated crash before second step')
      },
    }
    const r1 = await runWorkflow({
      script: script1,
      host: crashingHost,
      signal: ac.signal,
      journal: {
        entries: [],
        append: (e) => {
          journal.push({ v: 1, seq: journal.length, ...e } as WorkflowJournalEntry)
        },
      },
    })
    assert.equal(firstSawResume, true)
    assert.equal(r1.status, 'killed')
    const cachedFirst = journal.find((e) => e.type === 'agent' && e.ok && e.index === 0)
    assert.ok(cachedFirst && cachedFirst.type === 'agent')
    assert.equal(cachedFirst.execution?.conversationId, 42)
    assert.equal(cachedFirst.execution?.executionId, undefined)

    // pass2：全新的 host，没有任何内存态；重放 first step 后继续执行第二步 resume("worker")
    let pass2Spawns = 0
    let pass2Resumes = 0
    const pass2Host: WorkflowHost = {
      async spawnAgent() {
        pass2Spawns++
        throw new Error('已重放步骤不得再次 spawnAgent')
      },
      abortAgent() {},
      async resumeAgent(_agentId, prompt, options) {
        pass2Resumes++
        capturedResumeRef = options?.resumeRef
        return { ok: true, text: `resumed:${prompt}` }
      },
      async runGate() {
        return { ok: true, output: '' }
      },
      async invokeAction() {
        return { pluginId: 'test', actionId: 'noop', result: undefined }
      },
    }
    const replayEntries = journal.filter((e) => e.index === 0)
    const r2 = await runWorkflow({
      script: script1,
      host: pass2Host,
      journal: {
        entries: replayEntries,
        append: (e) => {
          journal.push({ v: 1, seq: journal.length, ...e } as WorkflowJournalEntry)
        },
      },
    })
    assert.equal(r2.status, 'completed', r2.error)
    assert.deepEqual(r2.value, ['pass1-ok', 'resumed:next'])
    assert.equal(r2.replayedCount, 1)
    assert.equal(pass2Spawns, 0, '重放的 label step 不得重新 spawn')
    assert.equal(pass2Resumes, 1, '第二步 resume 必须实时经 resumeAgent 续接')
    assert.equal(capturedResumeRef, '42', '必须将账本中的原生 conversationId 作为 resumeRef 透传')
  })

  it('replayed label 含外部 executionId 时，仍维持 replayed context 不可续接拒绝（绝不伪造续接）', async () => {
    const key = agentJournalKey({ prompt: 'first', label: 'ext' })
    const entries: WorkflowJournalEntry[] = [
      {
        v: 1,
        seq: 0,
        type: 'agent',
        index: 0,
        key,
        scopePath: 'root',
        scopeCallIndex: 0,
        ok: true,
        text: 'ok:ext',
        execution: { nodeId: 'local', conversationId: 42, executionId: 'herdr-pane-1' },
      },
    ]
    const host = makeAuditedHost()
    const script =
      META('ext-cross-step') +
      `
      const a = await agent("first", { label: "ext" })
      const b = await agent("next", { resume: "ext" })
      return [a, b]
    `
    const res = await runWorkflow({
      script,
      host,
      journal: { entries, append: () => {} },
    })
    assert.equal(res.status, 'failed')
    assert.match(res.error ?? '', /replayed \(cached\) context .* cannot be resumed/)
    assert.equal(host.audit().spawns, 0)
    assert.equal(host.audit().resumes, 0)
  })
})

function makeStrictReplayHost(overrides: Partial<WorkflowHost> = {}): WorkflowHost {
  return {
    async spawnAgent() { throw new Error('unexpected spawn') },
    async resumeAgent() { throw new Error('unexpected resume') },
    abortAgent() {},
    async invokeAction() { throw new Error('unexpected action') },
    ...overrides,
  }
}

function makeLedger() {
  const entries: WorkflowJournalEntry[] = []
  return {
    entries,
    append(entry: JournalWriteInput) {
      entries.push({ ...entry, v: 1, seq: entries.length } as WorkflowJournalEntry)
    },
  }
}

describe('attempt-level replay and retry budgets', () => {
  const attemptScript = (body: string) => `export const meta = { name: 'attempt-replay', description: 'test' }\n${body}`
  const objective = attemptScript('return await goal({ label: "worker", objective: "build", maxAttempts: 3 })')

  it('two failed attempts replay before resuming the third with the persisted handle and redacted reason', async () => {
    const original = makeLedger()
    let resumes = 0
    const initial = await runWorkflow({
      script: objective,
      journal: original,
      redact: (text) => text.replaceAll('private-token', '[redacted]'),
      host: makeStrictReplayHost({
        async spawnAgent(request) {
          request.onResolved?.({ conversationId: 77, effectiveCwd: '/project' })
          return { ok: false, error: 'private-token first', timedOut: true }
        },
        async resumeAgent() {
          resumes++
          return resumes === 1 ? { ok: false, error: 'private-token second' } : { ok: true, text: 'done' }
        },
      }),
    })
    assert.equal(initial.status, 'completed', initial.error)
    assert.equal(JSON.stringify(original.entries).includes('private-token'), false)
    assert.deepEqual(original.entries.map((entry) => entry.index), [0, 1, 2])
    assert.deepEqual(original.entries.map((entry) => entry.scopeCallIndex), [0, 0, 0])
    const partial = makeLedger()
    const calls: string[] = []
    const restored = await runWorkflow({
      script: objective,
      journal: { entries: original.entries.slice(0, 2), append: partial.append },
      host: makeStrictReplayHost({
        async resumeAgent(agentId, prompt, options) {
          calls.push(`${agentId}:${options?.resumeRef}`)
          assert.match(prompt, /attempt 2 failed/)
          assert.match(prompt, /\[redacted\] second/)
          return { ok: true, text: 'done' }
        },
      }),
    })
    assert.equal(restored.status, 'completed', restored.error)
    assert.deepEqual(calls, ['wf-agent-0:77'])
    assert.equal((restored.value as { attempts: number }).attempts, 3)
    assert.deepEqual(partial.entries.map((entry) => entry.key), original.entries.map((entry) => entry.key))
    const cached = await runWorkflow({ script: objective, host: makeStrictReplayHost(), journal: { entries: original.entries } })
    assert.equal(cached.status, 'completed', cached.error)
    assert.deepEqual(cached.value, initial.value)
  })

  it('exhausted goal replays its failed result and later action without spawning or repeating the action', async () => {
    const log = makeLedger()
    const source = attemptScript('const value = await goal({ objective: "fail", maxAttempts: 2 }); const actionResult = await action("effect", {}); return { value, actionResult }')
    const initial = await runWorkflow({
      script: source,
      journal: log,
      host: makeStrictReplayHost({
        async spawnAgent(request) { request.onResolved?.({ conversationId: 7 }); return { ok: false, error: 'first' } },
        async resumeAgent() { return { ok: false, error: 'last' } },
        async invokeAction() { return { pluginId: 'test', actionId: 'effect', result: 'sent' } },
      }),
    })
    assert.equal(initial.status, 'completed', initial.error)
    const replay = await runWorkflow({
      script: source,
      journal: { entries: log.entries, retryFailedCalls: true },
      host: makeStrictReplayHost({ async resumeAgent() { throw new Error('unexpected resume') } }),
    })
    assert.equal(replay.status, 'completed', replay.error)
    assert.deepEqual(replay.value, initial.value)
    assert.equal(replay.nodes.some((node) => node.kind === 'agent' && node.status === 'failed' && node.error === 'last'), true)
  })

  it('a failed source run grants its terminal goal a fresh bounded budget using the persisted conversation', async () => {
    const log = makeLedger()
    const source = attemptScript('const r = await goal({ objective: "build", maxAttempts: 2 }); if (!r.ok) throw new Error("exhausted"); return r')
    const failed = await runWorkflow({
      script: source,
      journal: log,
      host: makeStrictReplayHost({
        async spawnAgent(request) { request.onResolved?.({ conversationId: 77 }); return { ok: false, error: 'provider down' } },
        async resumeAgent() { return { ok: false, error: 'provider down' } },
      }),
    })
    assert.equal(failed.status, 'failed')
    const nextLog = makeLedger()
    const prompts: string[] = []
    const recovered = await runWorkflow({
      script: source,
      journal: { entries: log.entries, append: nextLog.append, retryFailedCalls: true },
      host: makeStrictReplayHost({
        async resumeAgent(_agentId, prompt, options) {
          assert.equal(options?.resumeRef, '77')
          prompts.push(prompt)
          return { ok: false, error: 'still unavailable' }
        },
      }),
    })
    assert.equal(recovered.status, 'failed')
    assert.equal(prompts.length, 2, 'only the new recovery round consumes the new two-attempt budget')
    assert.match(prompts[0]!, /attempt 2 failed/)
    assert.match(prompts[1]!, /attempt 3 failed/)
    assert.deepEqual(nextLog.entries.map((entry) => (entry.type === 'agent' ? entry.attempt : null)), [1, 2, 3, 4])
  })

  it('lowering maxAttempts cannot skip a historical attempt and replay a later non-idempotent action', async () => {
    const log = makeLedger()
    const source = (maxAttempts: number) =>
      attemptScript(`const result = await goal({ objective: "build", maxAttempts: ${maxAttempts} }); return [result, await action("effect", {})]`)
    let resumes = 0
    const original = await runWorkflow({
      script: source(3),
      journal: log,
      host: makeStrictReplayHost({
        async spawnAgent(request) { request.onResolved?.({ conversationId: 7 }); return { ok: false, error: 'first' } },
        async resumeAgent() { return ++resumes === 1 ? { ok: false, error: 'second' } : { ok: true, text: 'done' } },
        async invokeAction() { return { pluginId: 'test', actionId: 'effect', result: 'sent' } },
      }),
    })
    assert.equal(original.status, 'completed', original.error)
    const replay = await runWorkflow({ script: source(2), host: makeStrictReplayHost(), journal: { entries: log.entries } })
    assert.equal(replay.status, 'failed')
    assert.match(replay.error ?? '', /workflow_action_uncertain/)
  })

  it('parallel agent retries retain their journal slots while the following non-idempotent action replays', async () => {
    const log = makeLedger()
    const source = attemptScript('const first = agent("first", { maxAttempts: 2 }); const second = agent("second"); const values = await Promise.all([first, second]); return [values, await action("effect", {})]')
    let releaseFirst!: () => void
    const firstReady = new Promise<void>((resolve) => { releaseFirst = resolve })
    const initial = await runWorkflow({
      script: source,
      journal: log,
      host: makeStrictReplayHost({
        async spawnAgent(request) {
          if (request.prompt === 'first') {
            request.onResolved?.({ conversationId: 7 })
            await firstReady
            return { ok: false, error: 'retry' }
          }
          releaseFirst()
          return { ok: true, text: 'second-done' }
        },
        async resumeAgent() { return { ok: true, text: 'first-done' } },
        async invokeAction() { return { pluginId: 'test', actionId: 'effect', result: 'sent' } },
      }),
    })
    assert.equal(initial.status, 'completed', initial.error)
    const retry = log.entries.find((entry) => entry.type === 'agent' && entry.attempt === 2)
    assert.equal(retry?.index, 2)
    const cached = await runWorkflow({
      script: source,
      host: makeStrictReplayHost({ async resumeAgent() { throw new Error('unexpected resume') } }),
      journal: { entries: log.entries },
    })
    assert.equal(cached.status, 'completed', cached.error)
    assert.deepEqual(cached.value, initial.value)
  })

  it('fallback gate returns timeout details in the actual execution cwd', async () => {
    const result = await runWorkflow({
      script: attemptScript('return await agent.withMeta("gate", { gate: "test", gateTimeoutMs: 1500 })'),
      host: makeStrictReplayHost({
        async spawnAgent(request) { request.onResolved?.({ conversationId: 7, effectiveCwd: '/worktree' }); return { ok: true, text: 'unverified' } },
        async runGate(_command, options) {
          assert.equal(options.cwd, '/worktree')
          assert.equal(options.gateTimeoutMs, 1500)
          return { ok: false, output: '', exitCode: null, timedOut: true }
        },
      }),
    })
    assert.equal(result.status, 'completed', result.error)
    assert.equal((result.value as { timedOut: boolean }).timedOut, true)
    assert.deepEqual((result.value as { gate: unknown }).gate, { ok: false, output: '', exitCode: null, timedOut: true })
  })
})

describe('scope-path and nested-workflow replay safety', () => {
  const scopedSource = (name: string, body: string) =>
    `export const meta = { name: ${JSON.stringify(name)}, description: 'test' }\n${body}`
  const master = scopedSource('master', `
const pair = await parallel([() => workflow('alpha'), () => workflow('beta')])
if (pair.some(value => value === null)) throw new Error('module failed')
return pair
`)

  it('a failed concurrent module leaves sibling agents and non-idempotent actions cached across repeated resumes', async () => {
    const scripts: Record<string, string> = {
      alpha: scopedSource('alpha', `await agent('alpha', { label: 'plan' }); return await action('charge', {})`),
      beta: scopedSource('beta', `
const plan = await agent('beta', { label: 'plan' })
if (!plan) throw new Error('beta failed')
return [plan, await agent('verify', { resume: 'plan' })]
`),
    }
    let charges = 0
    let firstRun = true
    let betaLiveId = ''
    const spawned: string[] = []
    const resumed: string[] = []
    const host = makeStrictReplayHost({
      loadWorkflow: (ref) => ({ ok: true, script: scripts[ref.name!]! }),
      async spawnAgent(request) {
        spawned.push(request.prompt)
        request.onResolved?.({ conversationId: spawned.length + 10 })
        if (request.prompt === 'beta') {
          betaLiveId = request.agentId
          return firstRun ? { ok: false, error: 'beta failed' } : { ok: true, text: 'beta fixed' }
        }
        return { ok: true, text: 'alpha done' }
      },
      async resumeAgent(agentId) {
        assert.equal(agentId, betaLiveId, 'same-label resume must use the beta conversation')
        resumed.push(agentId)
        return { ok: true, text: 'verified' }
      },
      async invokeAction(actionId) {
        charges++
        return { pluginId: 'test', actionId, result: { sent: charges } }
      },
    })
    const initialLog = makeLedger()
    const initial = await runWorkflow({ script: master, host, journal: initialLog })
    assert.equal(initial.status, 'failed')
    assert.equal(charges, 1)
    firstRun = false
    spawned.length = 0
    const recoveryLog = makeLedger()
    const recovery = await runWorkflow({ script: master, host, journal: { entries: initialLog.entries, append: recoveryLog.append } })
    assert.equal(recovery.status, 'completed', recovery.error)
    assert.deepEqual(recovery.value, [{ sent: 1 }, ['beta fixed', 'verified']])
    assert.deepEqual(spawned, ['beta'])
    assert.equal(resumed.length, 1)
    assert.equal(charges, 1, 'the successful sibling charge must not execute again')
    assert.equal(new Set(recoveryLog.entries.map((entry) => entry.index)).size, recoveryLog.entries.length)
    const cached = await runWorkflow({ script: master, host, journal: { entries: recoveryLog.entries } })
    assert.equal(cached.status, 'completed', cached.error)
    assert.deepEqual(cached.value, recovery.value)
    assert.deepEqual(spawned, ['beta'])
    assert.equal(resumed.length, 1)
    assert.equal(charges, 1)
  })

  it('scope paths survive reversed nested-workflow load completion order', async () => {
    const run = async (blocked: string, entries?: WorkflowJournalEntry[]) => {
      let release!: () => void
      const ready = new Promise<void>((resolve) => { release = resolve })
      let spawns = 0
      const log = makeLedger()
      const host = makeStrictReplayHost({
        async loadWorkflow(ref) {
          if (ref.name === blocked) await ready
          else release()
          return { ok: true, script: scopedSource(ref.name!, `return await agent.withMeta(${JSON.stringify(ref.name)}, { label: 'plan' })`) }
        },
        async spawnAgent(request) {
          spawns++
          assert.equal(entries, undefined, 'restoring must not spawn despite reversed scope creation order')
          request.onResolved?.({ conversationId: request.prompt === 'alpha' ? 21 : 22 })
          return { ok: true, text: request.prompt }
        },
      })
      const result = await runWorkflow({ script: master, host, journal: { entries, append: log.append } })
      return { result, log, spawns }
    }
    const original = await run('alpha')
    assert.equal(original.result.status, 'completed', original.result.error)
    const recovered = await run('beta', original.log.entries)
    assert.equal(recovered.result.status, 'completed', recovered.result.error)
    assert.deepEqual(recovered.result.value, original.result.value)
    assert.equal(recovered.spawns, 0)
  })

  it('changing a parent agent cannot replay descendant non-idempotent actions under changed upstream state', async () => {
    let spawns = 0
    let effects = 0
    const host = makeStrictReplayHost({
      loadWorkflow: () => ({ ok: true, script: scopedSource('child', `return await action('charge', {})`) }),
      async spawnAgent() { spawns++; return { ok: true, text: 'plan' } },
      async invokeAction(actionId) { effects++; return { pluginId: 'test', actionId, result: 'sent' } },
    })
    const script = (prompt: string) => scopedSource('parent', `await agent(${JSON.stringify(prompt)}); return await workflow('child')`)
    const log = makeLedger()
    assert.equal((await runWorkflow({ script: script('original'), host, journal: log })).status, 'completed')
    const changed = await runWorkflow({ script: script('changed'), host, journal: { entries: log.entries } })
    assert.equal(changed.status, 'failed')
    assert.match(changed.error ?? '', /workflow_action_uncertain/)
    assert.equal(spawns, 1)
    assert.equal(effects, 1)
  })

  it('pipeline item histories remain replayable when cache hits reverse stage completion order', async () => {
    let releaseSlow!: () => void
    const fastEffect = new Promise<void>((resolve) => { releaseSlow = resolve })
    const effects: string[] = []
    const script = scopedSource('pipeline-replay', `return await pipeline(['slow', 'fast'],
      item => agent(item),
      (answer, item) => action('charge', { item, answer }))`)
    const log = makeLedger()
    const first = await runWorkflow({
      script,
      journal: log,
      host: makeStrictReplayHost({
        async spawnAgent(request) {
          if (request.prompt === 'slow') await fastEffect
          return { ok: true, text: request.prompt }
        },
        async invokeAction(actionId, input) {
          const item = (input as { item: string }).item
          effects.push(item)
          if (item === 'fast') releaseSlow()
          return { pluginId: 'test', actionId, result: item }
        },
      }),
    })
    assert.equal(first.status, 'completed', first.error)
    assert.deepEqual(effects, ['fast', 'slow'])
    const restored = await runWorkflow({ script, journal: { entries: log.entries }, host: makeStrictReplayHost() })
    assert.equal(restored.status, 'completed', restored.error)
    assert.deepEqual(restored.value, first.value)
    assert.deepEqual(effects, ['fast', 'slow'])
  })

  it('moving a nested call past an empty workflow cannot repeat an old non-idempotent action', async () => {
    let effects = 0
    const host = makeStrictReplayHost({
      loadWorkflow: (ref) => ({ ok: true, script: scopedSource(ref.name!, ref.name === 'empty' ? 'return null' : `return await action('charge', {})`) }),
      async invokeAction(actionId) { effects++; return { pluginId: 'test', actionId, result: 'sent' } },
    })
    const log = makeLedger()
    const initial = await runWorkflow({ script: scopedSource('move', `return await workflow('effect')`), host, journal: log })
    assert.equal(initial.status, 'completed', initial.error)
    const changed = await runWorkflow({
      script: scopedSource('move', `await workflow('empty'); return await workflow('effect')`),
      host,
      journal: { entries: log.entries },
    })
    assert.equal(changed.status, 'failed')
    assert.match(changed.error ?? '', /workflow_action_uncertain/)
    assert.equal(effects, 1)
  })
})
