// runWorkflow 在内部启动真实 worker_threads / vm realm，分类器不跟随 ../src 导入，故由本文件显式声明后端信号。
/** workflow-resume-replay.test.ts — resume 账本重放副作用零重复、尝试级重放与嵌套作用域安全回归。 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { deferred } from '@helmx/test-kit'
import {
  actionJournalKey,
  agentJournalKey,
  runWorkflow,
  type JournalWriteInput,
  type WorkflowHost,
  type WorkflowJournalEntry,
} from '../src/workflow/dsl/index.js'

const META = (n: string) => `export const meta = { name: ${JSON.stringify(n)}, description: "test" }\n`

function makeLedger() {
  const entries: WorkflowJournalEntry[] = []
  return {
    entries,
    append: (e: JournalWriteInput) => { entries.push({ ...e, v: 1, seq: entries.length } as WorkflowJournalEntry) },
  }
}

function makeAuditedHost() {
  const state = { spawns: 0, resumes: 0, gateRuns: 0, actionCalls: 0, resumedWithOptions: 0, resumedWithGate: 0, prompts: [] as string[], resumedLabels: [] as string[] }
  const host: WorkflowHost = {
    async spawnAgent(req) { state.spawns++; state.prompts.push(req.prompt); return { ok: true, text: `ok:${req.prompt}` } },
    abortAgent() {},
    async resumeAgent(agentId, prompt, opts) {
      state.resumes++; state.prompts.push(prompt); state.resumedLabels.push(agentId)
      if (opts?.schema !== undefined) state.resumedWithOptions++
      if (opts?.gate !== undefined) { state.resumedWithGate++; opts.onGateResult?.({ ok: true, output: 'gate:remote' }) }
      opts?.onResolved?.({ conversationId: 1 })
      return { ok: true, text: `resumed:${prompt}` }
    },
    async runGate(cmd) { state.gateRuns++; return { ok: cmd !== 'false', output: `gate:${cmd}` } },
    async invokeAction(actionId, input) { state.actionCalls++; return { pluginId: 'p', actionId, result: { echoed: input, n: state.actionCalls } } },
    loadWorkflow: () => ({ ok: false, message: 'no nested workflows in audited host' }),
  }
  return { ...host, audit: () => ({ ...state, prompts: [...state.prompts], resumedLabels: [...state.resumedLabels] }) }
}

const makeStrictHost = (overrides: Partial<WorkflowHost> = {}): WorkflowHost => ({
  spawnAgent: async () => { throw new Error('unexpected spawn') },
  resumeAgent: async () => { throw new Error('unexpected resume') },
  abortAgent() {},
  invokeAction: async () => { throw new Error('unexpected action') },
  ...overrides,
})

describe('workflow resume replay side-effect safety', () => {
  it('replays prefix containing resumed agent with zero external side effects & preserves resumed mark', async () => {
    const script = `${META('replay-resumed')}const v = await action("p.echo", { x: 1 })\nconst a = await agent("first", { label: "a" })\nconst b = await agent("again", { resume: "a" })\nreturn [v, a, b]`
    const h1 = makeAuditedHost(), l1 = makeLedger()
    const first = await runWorkflow({ script, host: h1, journal: l1 })
    assert.equal(first.status, 'completed', first.error)
    assert.deepEqual(first.value, [{ echoed: { x: 1 }, n: 1 }, 'ok:first', 'resumed:again'])
    assert.deepEqual([h1.audit().actionCalls, h1.audit().spawns, h1.audit().resumes], [1, 1, 1])
    assert.equal(l1.entries.filter((e) => e.type === 'agent' && e.resumed === true).length, 1)

    const h2 = makeAuditedHost(), l2 = makeLedger()
    const replay = await runWorkflow({ script, host: h2, journal: { entries: l1.entries, append: l2.append } })
    assert.equal(replay.status, 'completed', replay.error)
    assert.deepEqual(replay.value, first.value)
    assert.deepEqual([h2.audit().actionCalls, h2.audit().spawns, h2.audit().resumes, h2.audit().gateRuns], [0, 0, 0, 0])
    assert.equal(l2.entries.filter((e) => e.type === 'agent' && e.resumed === true).length, 1)
    assert.equal(replay.replayedCount, 3)
  })

  it('live resume after cached prefix fails explicitly without faking live child; native live resume works', async () => {
    const script = (withTail: boolean) =>
      `${META('replay-then-live-resume')}const v = await action("p.echo", { x: 1 })\nconst a = await agent("first", { label: "a" })\n${withTail ? 'const b = await agent("tail", { resume: "a" })\n' : ''}return [v, a${withTail ? ', b' : ''}]`
    const h1 = makeAuditedHost(), l1 = makeLedger()
    assert.equal((await runWorkflow({ script: script(false), host: h1, journal: l1 })).status, 'completed')
    assert.equal(h1.audit().actionCalls, 1)

    const h2 = makeAuditedHost()
    const replay = await runWorkflow({ script: script(true), host: h2, journal: { entries: l1.entries, append: () => {} } })
    assert.equal(replay.status, 'failed')
    assert.match(replay.error ?? '', /replayed \(cached\) context .* cannot be resumed/)
    assert.deepEqual([h2.audit().actionCalls, h2.audit().resumes, h2.audit().spawns], [0, 0, 0])

    const hLive = makeAuditedHost()
    const live = await runWorkflow({
      script: `${META('live-resume')}const a = await agent("first", { label: "a" })\nconst b = await agent("again", { resume: "a" })\nreturn [a, b]`,
      host: hLive, journal: { append: () => {} },
    })
    assert.equal(live.status, 'completed', live.error)
    assert.deepEqual(live.value, ['ok:first', 'resumed:again'])
    assert.deepEqual([hLive.audit().spawns, hLive.audit().resumes], [1, 1])
  })

  it('gate participates in agent journal key: same gate replays, changed gate re-runs live', async () => {
    const base = { prompt: 'g', label: 'gl' }
    assert.notEqual(agentJournalKey(base), agentJournalKey({ ...base, gate: 'true' }))
    assert.notEqual(agentJournalKey({ ...base, gate: 'true' }), agentJournalKey({ ...base, gate: 'false' }))
    const script = (gate: string) => `${META('replay-gate')}return await agent("g", { label: "gl", gate: "${gate}" })`

    const h1 = makeAuditedHost(), l1 = makeLedger()
    const first = await runWorkflow({ script: script('true'), host: h1, journal: l1 })
    assert.deepEqual([first.status, first.value, h1.audit().gateRuns, h1.audit().spawns], ['completed', 'ok:g', 1, 1])

    const h2 = makeAuditedHost()
    const same = await runWorkflow({ script: script('true'), host: h2, journal: { entries: l1.entries, append: () => {} } })
    assert.deepEqual([same.status, same.value, h2.audit().gateRuns, h2.audit().spawns], ['completed', 'ok:g', 0, 0])

    const h3 = makeAuditedHost()
    const changed = await runWorkflow({ script: script('false'), host: h3, journal: { entries: l1.entries, append: () => {} } })
    assert.deepEqual([changed.status, changed.value, h3.audit().spawns, h3.audit().gateRuns], ['completed', null, 1, 1])
  })

  it('inconsistent resumed journal lines are rejected as cache (plain+resumed runs live; resume-unmarked fails)', async () => {
    const h1 = makeAuditedHost()
    const r1 = await runWorkflow({
      script: `${META('inconsistent-resumed')}return await agent("p")`,
      host: h1,
      journal: {
        entries: [{ v: 1, seq: 0, type: 'agent', index: 0, key: agentJournalKey({ prompt: 'p' }), scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'x', resumed: true }],
        append: () => {},
      },
    })
    assert.deepEqual([r1.status, r1.value, h1.audit().spawns, r1.replayedCount], ['completed', 'ok:p', 1, 0])

    const h2 = makeAuditedHost()
    const r2 = await runWorkflow({
      script: `${META('inconsistent-resumed-2')}const a = await agent("first", { label: "a" })\nconst b = await agent("again", { resume: "a" })\nreturn [a, b]`,
      host: h2,
      journal: {
        entries: [
          { v: 1, seq: 0, type: 'agent', index: 0, key: agentJournalKey({ prompt: 'first', label: 'a' }), scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'ok:first' },
          { v: 1, seq: 1, type: 'agent', index: 1, key: agentJournalKey({ prompt: 'again', resume: 'a' }), scopePath: 'root', scopeCallIndex: 1, ok: true, text: 'forged' },
        ],
        append: () => {},
      },
    })
    assert.equal(r2.status, 'failed')
    assert.match(r2.error ?? '', /replayed \(cached\) context .* cannot be resumed/)
    assert.deepEqual([r2.replayedCount, h2.audit().spawns, h2.audit().resumes], [1, 0, 0])
  })

  it('delegation depth reaches spawn/resume and changing it invalidates replay; journal keys stay stable', async () => {
    const script = (d: number) => `${META('depth-replay')}await agent("first", { label: "lead", maxSubagentDepth: ${d} })\nreturn agent("again", { resume: "lead", maxSubagentDepth: ${d} })`
    const observed: number[] = []
    const host: WorkflowHost = {
      ...makeAuditedHost(),
      spawnAgent: async (req) => { observed.push(req.maxSubagentDepth!); return { ok: true, text: 'first' } },
      resumeAgent: async (_id, _p, opts) => { observed.push(opts?.maxSubagentDepth!); return { ok: true, text: 'again' } },
    }
    const log = makeLedger()
    assert.equal((await runWorkflow({ script: script(3), host, journal: log })).status, 'completed')
    assert.deepEqual(observed, [3, 3])
    observed.length = 0
    assert.equal((await runWorkflow({ script: script(3), host, journal: { entries: log.entries, append() {} } })).status, 'completed')
    assert.deepEqual(observed, [])
    assert.equal((await runWorkflow({ script: script(4), host, journal: { entries: log.entries, append() {} } })).status, 'completed')
    assert.deepEqual(observed, [4, 4])

    const a = agentJournalKey({ prompt: 'p', label: 'l', model: 'm', agentType: 't', effort: 'e', isolation: 'worktree', gate: 'g' })
    const b = agentJournalKey({ gate: 'g', isolation: 'worktree', effort: 'e', agentType: 't', model: 'm', label: 'l', prompt: 'p' })
    assert.equal(a, b)
    assert.notEqual(a, agentJournalKey({ prompt: 'p', label: 'l', model: 'm', agentType: 't', effort: 'e', isolation: 'worktree' }))
    assert.notEqual(agentJournalKey({ prompt: 'p' }), agentJournalKey({ prompt: 'p', schema: '{"type":"object"}' }))
    assert.notEqual(agentJournalKey({ prompt: 'p' }), agentJournalKey({ prompt: 'p', maxSubagentDepth: 3 }))
    assert.notEqual(agentJournalKey({ prompt: 'p', maxSubagentDepth: 2 }), agentJournalKey({ prompt: 'p', maxSubagentDepth: 3 }))
    assert.notEqual(actionJournalKey('a', '{}'), actionJournalKey('b', '{}'))
    assert.notEqual(actionJournalKey('a', '{"x":1}'), actionJournalKey('a', '{"x":2}'))
  })
})

describe('跨步原生子会话断点续接（replayed label + execution.conversationId）', () => {
  it('原生 conversationId 自动透传 resumeRef 续接；含外部 executionId 仍拒绝', async () => {
    const log = makeLedger()
    const ac = new AbortController()
    let sawResume = false
    const script1 = `${META('native-cross-step')}const a = await agent("first", { label: "worker" })\nconst b = await agent("next", { resume: "worker" })\nreturn [a, b]`
    const r1 = await runWorkflow({
      script: script1, signal: ac.signal, journal: log,
      host: makeStrictHost({
        spawnAgent: async (req) => { req.onResolved?.({ conversationId: 42 }); return { ok: true, text: 'pass1-ok' } },
        resumeAgent: async () => { sawResume = true; ac.abort(); throw new Error('simulated crash') },
      }),
    })
    assert.deepEqual([sawResume, r1.status], [true, 'killed'])
    const cached = log.entries.find((e) => e.type === 'agent' && e.ok && e.index === 0)
    assert.ok(cached?.type === 'agent' && cached.execution?.conversationId === 42 && cached.execution?.executionId === undefined)

    let pass2Spawns = 0, pass2Resumes = 0, capturedResumeRef: string | undefined
    const r2 = await runWorkflow({
      script: script1,
      journal: { entries: log.entries.filter((e) => e.index === 0), append: log.append },
      host: makeStrictHost({
        spawnAgent: async () => { pass2Spawns++; throw new Error('must not spawn') },
        resumeAgent: async (_id, prompt, opts) => { pass2Resumes++; capturedResumeRef = opts?.resumeRef; return { ok: true, text: `resumed:${prompt}` } },
      }),
    })
    assert.equal(r2.status, 'completed', r2.error)
    assert.deepEqual(r2.value, ['pass1-ok', 'resumed:next'])
    assert.deepEqual([r2.replayedCount, pass2Spawns, pass2Resumes, capturedResumeRef], [1, 0, 1, '42'])

    const hExt = makeAuditedHost()
    const extRes = await runWorkflow({
      script: `${META('ext-cross-step')}const a = await agent("first", { label: "ext" })\nconst b = await agent("next", { resume: "ext" })\nreturn [a, b]`,
      host: hExt,
      journal: {
        entries: [{ v: 1, seq: 0, type: 'agent', index: 0, key: agentJournalKey({ prompt: 'first', label: 'ext' }), scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'ok:ext', execution: { nodeId: 'local', conversationId: 42, executionId: 'herdr-pane-1' } }],
        append: () => {},
      },
    })
    assert.equal(extRes.status, 'failed')
    assert.match(extRes.error ?? '', /replayed \(cached\) context .* cannot be resumed/)
    assert.deepEqual([hExt.audit().spawns, hExt.audit().resumes], [0, 0])
  })
})

describe('attempt-level replay and retry budgets', () => {
  const objective = `${META('attempt-replay')}return await goal({ label: "worker", objective: "build", maxAttempts: 3 })`

  it('two failed attempts replay before resuming third with persisted handle and redacted reason', async () => {
    const orig = makeLedger()
    let resumes = 0
    const init = await runWorkflow({
      script: objective, journal: orig, redact: (s) => s.replaceAll('private-token', '[redacted]'),
      host: makeStrictHost({
        spawnAgent: async (req) => { req.onResolved?.({ conversationId: 77, effectiveCwd: '/project' }); return { ok: false, error: 'private-token first', timedOut: true } },
        resumeAgent: async () => (++resumes === 1 ? { ok: false, error: 'private-token second' } : { ok: true, text: 'done' }),
      }),
    })
    assert.equal(init.status, 'completed', init.error)
    assert.equal(JSON.stringify(orig.entries).includes('private-token'), false)
    assert.deepEqual(orig.entries.map((e) => [e.index, e.scopeCallIndex]), [[0, 0], [1, 0], [2, 0]])

    const partial = makeLedger(), calls: string[] = []
    const restored = await runWorkflow({
      script: objective, journal: { entries: orig.entries.slice(0, 2), append: partial.append },
      host: makeStrictHost({
        resumeAgent: async (id, prompt, opts) => {
          calls.push(`${id}:${opts?.resumeRef}`)
          assert.match(prompt, /attempt 2 failed/)
          assert.match(prompt, /\[redacted\] second/)
          return { ok: true, text: 'done' }
        },
      }),
    })
    assert.equal(restored.status, 'completed', restored.error)
    assert.deepEqual([calls, (restored.value as { attempts: number }).attempts], [['wf-agent-0:77'], 3])
    assert.deepEqual(partial.entries.map((e) => e.key), orig.entries.map((e) => e.key))
    const cached = await runWorkflow({ script: objective, host: makeStrictHost(), journal: { entries: orig.entries } })
    assert.equal(cached.status, 'completed', cached.error)
    assert.deepEqual(cached.value, init.value)
  })

  it('exhausted goal replays failed result + later action; failed source run grants fresh 2-attempt budget', async () => {
    const log1 = makeLedger()
    const src1 = `${META('attempt-replay')}const value = await goal({ objective: "fail", maxAttempts: 2 }); const actionResult = await action("effect", {}); return { value, actionResult }`
    const init1 = await runWorkflow({
      script: src1, journal: log1,
      host: makeStrictHost({
        spawnAgent: async (req) => { req.onResolved?.({ conversationId: 7 }); return { ok: false, error: 'first' } },
        resumeAgent: async () => ({ ok: false, error: 'last' }),
        invokeAction: async () => ({ pluginId: 'test', actionId: 'effect', result: 'sent' }),
      }),
    })
    assert.equal(init1.status, 'completed', init1.error)
    const rep1 = await runWorkflow({ script: src1, journal: { entries: log1.entries, retryFailedCalls: true }, host: makeStrictHost() })
    assert.equal(rep1.status, 'completed', rep1.error)
    assert.deepEqual(rep1.value, init1.value)
    assert.ok(rep1.nodes.some((n) => n.kind === 'agent' && n.status === 'failed' && n.error === 'last'))

    const log2 = makeLedger()
    const src2 = `${META('attempt-replay')}const r = await goal({ objective: "build", maxAttempts: 2 }); if (!r.ok) throw new Error("exhausted"); return r`
    assert.equal((await runWorkflow({
      script: src2, journal: log2,
      host: makeStrictHost({
        spawnAgent: async (req) => { req.onResolved?.({ conversationId: 77 }); return { ok: false, error: 'provider down' } },
        resumeAgent: async () => ({ ok: false, error: 'provider down' }),
      }),
    })).status, 'failed')
    const nextLog = makeLedger(), prompts: string[] = []
    const rec = await runWorkflow({
      script: src2, journal: { entries: log2.entries, append: nextLog.append, retryFailedCalls: true },
      host: makeStrictHost({
        resumeAgent: async (_id, prompt, opts) => { assert.equal(opts?.resumeRef, '77'); prompts.push(prompt); return { ok: false, error: 'still unavailable' } },
      }),
    })
    assert.deepEqual([rec.status, prompts.length], ['failed', 2])
    assert.match(prompts[0]!, /attempt 2 failed/)
    assert.match(prompts[1]!, /attempt 3 failed/)
    assert.deepEqual(nextLog.entries.map((e) => (e.type === 'agent' ? e.attempt : null)), [1, 2, 3, 4])
  })

  it('lowering maxAttempts blocks replay; parallel retries retain slots; fallback gate reports timeout in effectiveCwd', async () => {
    const log1 = makeLedger()
    const src = (m: number) => `${META('attempt-replay')}const r = await goal({ objective: "build", maxAttempts: ${m} }); return [r, await action("effect", {})]`
    let resCount = 0
    assert.equal((await runWorkflow({
      script: src(3), journal: log1,
      host: makeStrictHost({
        spawnAgent: async (req) => { req.onResolved?.({ conversationId: 7 }); return { ok: false, error: 'first' } },
        resumeAgent: async () => (++resCount === 1 ? { ok: false, error: 'second' } : { ok: true, text: 'done' }),
        invokeAction: async () => ({ pluginId: 'test', actionId: 'effect', result: 'sent' }),
      }),
    })).status, 'completed')
    const lowered = await runWorkflow({ script: src(2), host: makeStrictHost(), journal: { entries: log1.entries } })
    assert.ok(lowered.status === 'failed' && /workflow_action_uncertain/.test(lowered.error ?? ''))

    const log2 = makeLedger()
    const parSrc = `${META('attempt-replay')}const first = agent("first", { maxAttempts: 2 }); const second = agent("second"); return [await Promise.all([first, second]), await action("effect", {})]`
    const firstReady = deferred<void>()
    const parInit = await runWorkflow({
      script: parSrc, journal: log2,
      host: makeStrictHost({
        spawnAgent: async (req) => {
          if (req.prompt === 'first') { req.onResolved?.({ conversationId: 7 }); await firstReady.promise; return { ok: false, error: 'retry' } }
          firstReady.resolve(); return { ok: true, text: 'second-done' }
        },
        resumeAgent: async () => ({ ok: true, text: 'first-done' }),
        invokeAction: async () => ({ pluginId: 'test', actionId: 'effect', result: 'sent' }),
      }),
    })
    assert.equal(parInit.status, 'completed', parInit.error)
    assert.equal(log2.entries.find((e) => e.type === 'agent' && e.attempt === 2)?.index, 2)
    const parCached = await runWorkflow({ script: parSrc, host: makeStrictHost(), journal: { entries: log2.entries } })
    assert.equal(parCached.status, 'completed', parCached.error)
    assert.deepEqual(parCached.value, parInit.value)

    const gateRes = await runWorkflow({
      script: `${META('attempt-replay')}return await agent.withMeta("gate", { gate: "test", gateTimeoutMs: 1500 })`,
      host: makeStrictHost({
        spawnAgent: async (req) => { req.onResolved?.({ conversationId: 7, effectiveCwd: '/worktree' }); return { ok: true, text: 'unverified' } },
        runGate: async (_cmd, opts) => { assert.deepEqual([opts.cwd, opts.gateTimeoutMs], ['/worktree', 1500]); return { ok: false, output: '', exitCode: null, timedOut: true } },
      }),
    })
    assert.equal(gateRes.status, 'completed', gateRes.error)
    assert.equal((gateRes.value as { timedOut: boolean }).timedOut, true)
    assert.deepEqual((gateRes.value as { gate: unknown }).gate, { ok: false, output: '', exitCode: null, timedOut: true })
  })
})

describe('scope-path and nested-workflow replay safety', () => {
  const master = `${META('master')}const pair = await parallel([() => workflow('alpha'), () => workflow('beta')])\nif (pair.some(v => v === null)) throw new Error('module failed')\nreturn pair`

  it('failed concurrent module leaves sibling agents & actions cached across repeated resumes', async () => {
    const scripts: Record<string, string> = {
      alpha: `${META('alpha')}await agent('alpha', { label: 'plan' }); return await action('charge', {})`,
      beta: `${META('beta')}const p = await agent('beta', { label: 'plan' }); if (!p) throw new Error('beta failed'); return [p, await agent('verify', { resume: 'plan' })]`,
    }
    let charges = 0, firstRun = true, betaLiveId = ''
    const spawned: string[] = [], resumed: string[] = []
    const host = makeStrictHost({
      loadWorkflow: (ref) => ({ ok: true, script: scripts[ref.name!]! }),
      spawnAgent: async (req) => {
        spawned.push(req.prompt); req.onResolved?.({ conversationId: spawned.length + 10 })
        if (req.prompt === 'beta') { betaLiveId = req.agentId; return firstRun ? { ok: false, error: 'beta failed' } : { ok: true, text: 'beta fixed' } }
        return { ok: true, text: 'alpha done' }
      },
      resumeAgent: async (id) => { assert.equal(id, betaLiveId); resumed.push(id); return { ok: true, text: 'verified' } },
      invokeAction: async (actionId) => ({ pluginId: 'test', actionId, result: { sent: ++charges } }),
    })
    const initLog = makeLedger()
    assert.equal((await runWorkflow({ script: master, host, journal: initLog })).status, 'failed')
    assert.equal(charges, 1)
    firstRun = false; spawned.length = 0
    const recLog = makeLedger()
    const rec = await runWorkflow({ script: master, host, journal: { entries: initLog.entries, append: recLog.append } })
    assert.equal(rec.status, 'completed', rec.error)
    assert.deepEqual(rec.value, [{ sent: 1 }, ['beta fixed', 'verified']])
    assert.deepEqual([spawned, resumed.length, charges], [['beta'], 1, 1])
    assert.equal(new Set(recLog.entries.map((e) => e.index)).size, recLog.entries.length)
    const cached = await runWorkflow({ script: master, host, journal: { entries: recLog.entries } })
    assert.deepEqual([cached.status, cached.value, spawned, resumed.length, charges], ['completed', rec.value, ['beta'], 1, 1])
  })

  it('scope paths survive reversed nested load order & pipeline reversed stage completion order', async () => {
    const runScoped = async (blocked: string, entries?: WorkflowJournalEntry[]) => {
      const ready = deferred<void>()
      let spawns = 0
      const log = makeLedger()
      const res = await runWorkflow({
        script: master, journal: { entries, append: log.append },
        host: makeStrictHost({
          loadWorkflow: async (ref) => {
            if (ref.name === blocked) await ready.promise
            else ready.resolve()
            return { ok: true, script: `${META(ref.name!)}return await agent.withMeta(${JSON.stringify(ref.name)}, { label: 'plan' })` }
          },
          spawnAgent: async (req) => {
            spawns++; assert.equal(entries, undefined)
            req.onResolved?.({ conversationId: req.prompt === 'alpha' ? 21 : 22 })
            return { ok: true, text: req.prompt }
          },
        }),
      })
      return { res, log, spawns }
    }
    const orig = await runScoped('alpha')
    assert.equal(orig.res.status, 'completed', orig.res.error)
    const rec = await runScoped('beta', orig.log.entries)
    assert.deepEqual([rec.res.status, rec.res.value, rec.spawns], ['completed', orig.res.value, 0])

    const fastEffect = deferred<void>()
    const effects: string[] = []
    const pipeScript = `${META('pipeline-replay')}return await pipeline(['slow', 'fast'], item => agent(item), (answer, item) => action('charge', { item, answer }))`
    const pipeLog = makeLedger()
    const pipeFirst = await runWorkflow({
      script: pipeScript, journal: pipeLog,
      host: makeStrictHost({
        spawnAgent: async (req) => { if (req.prompt === 'slow') await fastEffect.promise; return { ok: true, text: req.prompt } },
        invokeAction: async (actionId, input) => {
          const item = (input as { item: string }).item; effects.push(item)
          if (item === 'fast') fastEffect.resolve()
          return { pluginId: 'test', actionId, result: item }
        },
      }),
    })
    assert.equal(pipeFirst.status, 'completed', pipeFirst.error)
    assert.deepEqual(effects, ['fast', 'slow'])
    const pipeRestored = await runWorkflow({ script: pipeScript, journal: { entries: pipeLog.entries }, host: makeStrictHost() })
    assert.deepEqual([pipeRestored.status, pipeRestored.value, effects], ['completed', pipeFirst.value, ['fast', 'slow']])
  })

  it('changing parent agent or shifting nested call past empty workflow blocks descendant non-idempotent action', async () => {
    let spawns = 0, effects = 0
    const host1 = makeStrictHost({
      loadWorkflow: () => ({ ok: true, script: `${META('child')}return await action('charge', {})` }),
      spawnAgent: async () => { spawns++; return { ok: true, text: 'plan' } },
      invokeAction: async (actionId) => { effects++; return { pluginId: 'test', actionId, result: 'sent' } },
    })
    const parentScript = (p: string) => `${META('parent')}await agent(${JSON.stringify(p)}); return await workflow('child')`
    const log1 = makeLedger()
    assert.equal((await runWorkflow({ script: parentScript('original'), host: host1, journal: log1 })).status, 'completed')
    const changed1 = await runWorkflow({ script: parentScript('changed'), host: host1, journal: { entries: log1.entries } })
    assert.ok(changed1.status === 'failed' && /workflow_action_uncertain/.test(changed1.error ?? ''))
    assert.deepEqual([spawns, effects], [1, 1])

    let effects2 = 0
    const host2 = makeStrictHost({
      loadWorkflow: (ref) => ({ ok: true, script: `${META(ref.name!)}${ref.name === 'empty' ? 'return null' : "return await action('charge', {})"}` }),
      invokeAction: async (actionId) => { effects2++; return { pluginId: 'test', actionId, result: 'sent' } },
    })
    const log2 = makeLedger()
    assert.equal((await runWorkflow({ script: `${META('move')}return await workflow('effect')`, host: host2, journal: log2 })).status, 'completed')
    const changed2 = await runWorkflow({ script: `${META('move')}await workflow('empty'); return await workflow('effect')`, host: host2, journal: { entries: log2.entries } })
    assert.ok(changed2.status === 'failed' && /workflow_action_uncertain/.test(changed2.error ?? ''))
    assert.equal(effects2, 1)
  })
})
