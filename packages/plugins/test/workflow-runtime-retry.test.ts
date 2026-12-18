/**
 * workflow runtime 失败句柄登记、尝试级账本重放、gate exitCode/timedOut、
 * scopedResumeKey/agentRetryPrompt、动态 nodeId/agentType 校验与原生 reattach 回归。
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import {
  agentJournalKey, agentRetryPrompt, MAX_AGENT_ATTEMPTS, runWorkflow,
  scopedResumeKey, ScriptCallOptionError, validateAgentCallOptions, type WorkflowHost,
} from '../src/workflow/dsl/index.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`
const baseHost = (over: Partial<WorkflowHost> = {}): WorkflowHost => ({
  async spawnAgent() { return { ok: true, text: 'ok' } },
  abortAgent() {},
  async invokeAction(actionId) { return { pluginId: 'p', actionId, result: null } },
  loadWorkflow() { return { ok: false, message: 'no nested workflows' } },
  ...over,
})

describe('workflow runtime failure handle registration & attempt replay', () => {
  it('registers resume handle via onResolved or failure executionInfo; skips when metadata missing', async () => {
    const calls: string[] = []
    const r1 = await runWorkflow({
      script: `${META('fail-onres')}const a = await agent("build", { label: "u" })\nconst b = await agent("fix", { resume: "u" })\nreturn [a, b]`,
      host: baseHost({
        async spawnAgent(req) {
          calls.push(`spawn:${req.agentId}:${req.prompt}`)
          req.onResolved?.({ conversationId: 42, executionId: 'exec-9' })
          return { ok: false, error: '[agent_timeout] timed out' }
        },
        async resumeAgent(id, prompt) { calls.push(`resume:${id}:${prompt}`); return { ok: true, text: `fixed:${prompt}` } },
      }),
    })
    assert.deepEqual([r1.status, r1.value], ['completed', [null, 'fixed:fix']])
    assert.deepEqual(calls, ['spawn:wf-agent-0:build', 'resume:wf-agent-0:fix'])
    const errNode = r1.nodes.find((e) => e.kind === 'agent' && e.status === 'failed')
    assert.deepEqual([errNode?.conversationId, errNode?.executionId], [42, 'exec-9'])

    const r2 = await runWorkflow({
      script: `${META('fail-exec')}await agent("make", { label: "j" })\nreturn await agent("repair", { resume: "j" })`,
      host: baseHost({
        async spawnAgent() { return { ok: false, error: 'schema failed', executionInfo: { conversationId: 99 } } },
        async resumeAgent() { return { ok: true, text: 'recovered' } },
      }),
    })
    assert.deepEqual([r2.status, r2.value], ['completed', 'recovered'])

    const r3 = await runWorkflow({
      script: `${META('fail-no-meta')}await agent("x", { label: "solo" })\nawait agent("y", { resume: "solo" })`,
      host: baseHost({ async spawnAgent() { return { ok: false, error: 'boom' } }, async resumeAgent() { return { ok: true, text: 'never' } } }),
    })
    assert.equal(r3.status, 'failed')
    assert.ok(r3.error!.includes('no agent has completed under the label "solo"'))
  })

  it('keeps the subagent handle and stops same-model attempts after quota exhaustion', async () => {
    const error = '[model_quota_exhausted] upstream quota exhausted'
    let retried = 0
    const result = await runWorkflow({
      script: `${META('quota-stop')}return await agent.withMeta("work", { maxAttempts: 3 })`,
      host: baseHost({
        async spawnAgent() { return { ok: false, error, executionInfo: { conversationId: 42 } } },
        async resumeAgent() { retried++; return { ok: true, text: 'unexpected' } },
      }),
    })
    assert.equal(retried, 0)
    assert.deepEqual(result.value, { ok: false, output: null, attempts: 1, error, execution: { conversationId: 42 } })
  })

  it('journals each retry attempt and replays without re-spawning', async () => {
    const writes: Array<Record<string, unknown>> = []
    const calls: string[] = []
    const script = `${META('attempt-journal')}return await agent.withMeta("job", { label: "worker", maxAttempts: 2 })`
    const first = await runWorkflow({
      script,
      host: baseHost({
        async spawnAgent(req) { calls.push(`spawn:${req.index}`); req.onResolved?.({ conversationId: 77 }); return { ok: false, error: 'gate failed' } },
        async resumeAgent(id, prompt, opts) { calls.push(`resume:${id}:${opts?.resumeRef ?? 'mapped'}:${prompt.includes('[attempt 1 failed]')}`); return { ok: true, text: 'fixed' } },
      }),
      journal: { append(e) { writes.push({ ...e }) } },
    })
    assert.equal(first.status, 'completed', first.error)
    assert.deepEqual(first.value, { ok: true, output: 'fixed', attempts: 2, execution: { conversationId: 77 } })
    assert.deepEqual(calls, ['spawn:0', 'resume:wf-agent-0:77:true'])
    assert.deepEqual(writes.map((e) => [e.type, e.index, e.attempt, e.ok]), [['agent', 0, 1, false], ['agent', 1, 2, true]])

    const replayWrites: Array<Record<string, unknown>> = []
    const resumed = await runWorkflow({
      script,
      host: baseHost({
        async spawnAgent() { throw new Error('must not spawn') },
        async resumeAgent() { throw new Error('must not resume') },
      }),
      journal: { entries: writes as never, append(e) { replayWrites.push({ ...e }) } },
    })
    assert.equal(resumed.status, 'completed')
    assert.deepEqual(resumed.value, first.value)
    assert.deepEqual(replayWrites.map((e) => [e.index, e.attempt, e.ok]), [[0, 1, false], [1, 2, true]])
  })
})

describe('workflow gate result & helpers', () => {
  it('surfaces host-reported exitCode (without re-running fallback) and fallback timedOut', async () => {
    let gateRuns = 0
    const r1 = await runWorkflow({
      script: `${META('gate-exit')}return await agent("g", { gate: "exit 2" })`,
      host: baseHost({
        async spawnAgent() { return { ok: true, text: 't', gate: { ok: false, output: '', exitCode: 2, timedOut: false } } },
        async runGate() { gateRuns++; return { ok: true, output: '' } },
      }),
    })
    assert.deepEqual([r1.status, r1.value, gateRuns], ['completed', null, 0])
    const n1 = r1.nodes.find((e) => e.kind === 'agent' && e.status === 'failed')
    assert.ok(n1?.error?.includes('exit code 2'))
    assert.deepEqual([n1?.gate?.exitCode, n1?.gate?.timedOut], [2, false])

    const r2 = await runWorkflow({
      script: `${META('gate-timeout')}return await agent("g2", { gate: "sleep 999" })`,
      host: baseHost({ async runGate() { return { ok: false, output: '', exitCode: null, timedOut: true } } }),
    })
    assert.deepEqual([r2.status, r2.value], ['completed', null])
    assert.ok(r2.nodes.find((e) => e.kind === 'agent' && e.status === 'failed')?.error?.includes('timed out'))
  })

  it('scopedResumeKey namespaces labels and agentRetryPrompt formats failure block', () => {
    assert.equal(scopedResumeKey('root', 'a'), 'root:a')
    assert.equal(scopedResumeKey('root/w0', 'a'), 'root/w0:a')
    assert.notEqual(scopedResumeKey('root/w0', 'a'), scopedResumeKey('root/w1', 'a'))
    const prompt = agentRetryPrompt('do the task', 1, 'gate failed')
    assert.ok(prompt.startsWith('do the task\n\n[attempt 1 failed]\ngate failed\n') && prompt.endsWith('Fix the problem above and complete the original task.'))
    assert.equal(MAX_AGENT_ATTEMPTS, 10)
  })
})

describe('dynamic nodeId pass-through, replay key, validation & reattach', () => {
  it('forwards nodeId across agent/agent.withMeta/goal and keys replay by nodeId', async () => {
    const seen: Array<{ prompt: string; nodeId?: string; cwd?: string }> = []
    const writes: Array<Record<string, unknown>> = []
    const script =
      `${META('dyn-node-dsl')}` +
      'const a = await agent("step1", { label: "s1", nodeId: "gpu-1", cwd: "/srv/repo" })\n' +
      'const b = await agent.withMeta("step2", { label: "s2", nodeId: "local" })\n' +
      'const c = await goal({ objective: "step3", label: "s3", nodeId: "win-build", cwd: "C:\\\\repo", maxAttempts: 1 })\n' +
      'return { a, b, c }'

    const first = await runWorkflow({
      script,
      host: baseHost({
        async spawnAgent(req) {
          seen.push({ prompt: req.prompt, nodeId: req.nodeId, cwd: req.cwd })
          req.onResolved?.({ nodeId: req.nodeId ?? 'local', conversationId: seen.length + 10 })
          return { ok: true, text: `ran:${req.nodeId ?? 'default'}:${req.prompt}` }
        },
      }),
      journal: { append(e) { writes.push({ ...e }) } },
    })
    assert.equal(first.status, 'completed', first.error)
    assert.deepEqual(seen, [
      { prompt: 'step1', nodeId: 'gpu-1', cwd: '/srv/repo' },
      { prompt: 'step2', nodeId: 'local', cwd: undefined },
      { prompt: 'step3', nodeId: 'win-build', cwd: 'C:\\repo' },
    ])
    const val = first.value as { a: string; b: { execution?: { nodeId?: string } }; c: { execution?: { nodeId?: string } } }
    assert.deepEqual([val.a, val.b.execution?.nodeId, val.c.execution?.nodeId], ['ran:gpu-1:step1', 'local', 'win-build'])

    // 相同 nodeId 重放 0 次 spawn；修改 nodeId 失配重跑
    const same = await runWorkflow({ script, host: baseHost({ async spawnAgent() { throw new Error('must replay') } }), journal: { entries: writes as never } })
    assert.deepEqual([same.status, same.replayedCount], ['completed', 3])

    const diffSeen: Array<string | undefined> = []
    const diff = await runWorkflow({
      script: script.replace('nodeId: "gpu-1"', 'nodeId: "gpu-2"'),
      host: baseHost({ async spawnAgent(req) { diffSeen.push(req.nodeId); return { ok: true, text: `rerun:${req.nodeId}` } } }),
      journal: { entries: writes as never },
    })
    assert.deepEqual([diff.status, diff.replayedCount, diffSeen[0]], ['completed', 0, 'gpu-2'])
  })

  it('validates nodeId & agentType on host boundary and DSL runtime', async () => {
    assert.throws(() => validateAgentCallOptions('hi', { nodeId: '_bad/node' }), /opts\.nodeId/)
    assert.throws(() => validateAgentCallOptions('hi', { nodeId: 123 }), /opts\.nodeId/)
    assert.throws(() => validateAgentCallOptions('hi', { resume: 'prev', nodeId: 'gpu-1' }), /opts\.resume and opts\.nodeId are mutually exclusive/)
    assert.throws(() => validateAgentCallOptions('hi', { agentType: 'tier/reviewer' }), (e: unknown) => e instanceof ScriptCallOptionError && e.message.includes('tier/reviewer') && e.message.includes('model'))
    assert.throws(() => validateAgentCallOptions(undefined, { objective: 'hi', agentType: 'tier/reviewer' }, true), (e: unknown) => e instanceof ScriptCallOptionError && e.message.includes('tier/reviewer'))
    assert.throws(() => validateAgentCallOptions('hi', { agentType: '@lx' }), (e: unknown) => e instanceof ScriptCallOptionError && e.message.includes("'lx'"))
    assert.equal(validateAgentCallOptions('hi', { agentType: 'herdr:agy' }).agentType, 'herdr:agy')
    assert.equal(validateAgentCallOptions('hi', { agentType: 'assistant' }).agentType, 'assistant')

    let spawns = 0
    const host = baseHost({ async spawnAgent() { spawns++; return { ok: true, text: 'ok' } } })
    for (const body of ['return await agent("review", { agentType: "tier/reviewer" })', 'return await goal({ objective: "review", agentType: "tier/reviewer" })']) {
      const res = await runWorkflow({ script: `${META('bad-type')}${body}`, host })
      assert.equal(res.status, 'failed')
      assert.match(res.error ?? '', /opts\.agentType.*tier\/reviewer.*model/s)
    }
    assert.equal(spawns, 0)
  })

  it('in-place reattach omits nodeId for native conversationId', async () => {
    const seen: Array<{ prompt: string; nodeId?: string; reattach?: unknown }> = []
    const nativeKey = agentJournalKey({ prompt: 'native-step', label: 'nat', nodeId: 'gpu-2', cwd: '/srv/work' })
    const res = await runWorkflow({
      runId: 'wf_reattach_node',
      script: `${META('reattach-nodeid')}return [await agent("native-step", { label: "nat", nodeId: "gpu-2", cwd: "/srv/work" })]`,
      host: baseHost({
        async spawnAgent(req) {
          seen.push({ prompt: req.prompt, nodeId: req.nodeId, reattach: req.reattach })
          req.onResolved?.({ nodeId: req.nodeId ?? 'gpu-2', ...(req.reattach?.conversationId !== undefined ? { conversationId: req.reattach.conversationId } : {}) })
          return { ok: true, text: `reattached:${req.prompt}` }
        },
      }),
      journal: {
        inPlaceResume: true,
        entries: [{
          v: 1, seq: 0, type: 'agent_started', index: 0, key: nativeKey, attempt: 1, scopePath: 'root', scopeCallIndex: 0,
          requestId: 'helmx:spawn:wf_reattach_node:root:0:1', execution: { nodeId: 'gpu-2', conversationId: 42, effectiveCwd: '/srv/work' },
        }],
      },
    })
    assert.deepEqual([res.status, res.value], ['completed', ['reattached:native-step']])
    assert.deepEqual(seen, [{ prompt: 'native-step', nodeId: undefined, reattach: { conversationId: 42, effectiveCwd: '/srv/work' } }])
  })
})
