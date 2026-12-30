// runWorkflow 在内部启动真实 worker_threads / vm realm，分类器不跟随 ../src 导入，故由本文件显式声明后端信号。
/** docs/workflows/examples 三个示例脚本（cross-review / module-dev / arch-master）策略分支回归。 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'vitest'
import { prepareTestAction } from './helpers/workflow-dsl-harness.js'
import { precheckScriptSyntax, runWorkflow, type WorkflowHost, type WorkflowSpawnRequest, type WorkflowSpawnResult } from '../src/workflow/dsl/index.js'

const examplesDir = fileURLToPath(new URL('../../../docs/workflows/examples', import.meta.url))
const example = (name: string): string => readFileSync(`${examplesDir}/${name}.js`, 'utf8')

describe('workflow examples precheck', () => {
  it.each(['cross-review', 'module-dev', 'arch-master'])('%s passes syntax and metadata precheck', (name) => {
    const c = precheckScriptSyntax(example(name))
    assert.ok(c.meta.name === name && c.meta.description.length > 0 && c.body.length > 0)
  })
})

type AgentCall = Pick<WorkflowSpawnRequest, 'label' | 'agentId' | 'prompt' | 'model' | 'cwd' | 'isolation' | 'gate' | 'maxSubagentDepth' | 'timeoutMs' | 'gateTimeoutMs'> & { kind: 'spawn' | 'resume' }
type ActionCall = { actionId: string; input: Record<string, unknown> }

function makeHost(opts: {
  agents: Record<string, (req: WorkflowSpawnRequest) => WorkflowSpawnResult | Promise<WorkflowSpawnResult>>
  resume?: (agentId: string, prompt: string) => Promise<WorkflowSpawnResult>
  actions?: Record<string, (input: Record<string, unknown>) => unknown>
  workflows?: Record<string, string>
}) {
  const agentCalls: AgentCall[] = [], resumeCalls: AgentCall[] = [], actionCalls: ActionCall[] = []
  const host: WorkflowHost = {
    async spawnAgent(req) {
      agentCalls.push({ kind: 'spawn', ...req })
      const respond = opts.agents[req.label]
      if (!respond) throw new Error(`fake host：未注册的 agent label "${req.label}"`)
      return respond(req)
    },
    abortAgent() {},
    ...(opts.resume ? {
      resumeAgent: async (agentId, prompt) => {
        const call: AgentCall = { kind: 'resume', label: `resume:${agentId}`, agentId, prompt }
        agentCalls.push(call); resumeCalls.push(call)
        return opts.resume!(agentId, prompt)
      },
    } : {}),
    runGate: async () => { throw new Error('fake host：gate 应随 spawn/resume 结果回传，不得触发 runGate fallback') },
    prepareAction: prepareTestAction('test'),
    async invokeAction(actionId, input, ctx) {
      const rec: ActionCall = { actionId, input: (input ?? {}) as Record<string, unknown> }
      actionCalls.push(rec)
      const fn = opts.actions?.[actionId]
      if (!fn) throw new Error(`fake host：未注册的动作 "${actionId}"`)
      await ctx.onCommitted(fn(rec.input))
    },
    ...(opts.workflows ? {
      loadWorkflow: async (ref) => {
        const script = ref.name ? opts.workflows?.[ref.name] : undefined
        return script ? { ok: true, script } : { ok: false, message: `fake host：未保存的工作流 "${String(ref.name)}"` }
      },
    } : {}),
  }
  return { host, agentCalls, resumeCalls, actionCalls }
}

let nextConvId = 1000
const agentOk = (text: string): WorkflowSpawnResult => ({ ok: true, text, executionInfo: { conversationId: ++nextConvId } })
const okJson = (v: unknown): WorkflowSpawnResult => agentOk(JSON.stringify(v))
const agentFailed = (error: string): WorkflowSpawnResult => ({ ok: false, error })
const withWt = (r: WorkflowSpawnResult, wt: { id: string; path: string; branch: string }): WorkflowSpawnResult => ({
  ...r, executionInfo: { ...r.executionInfo, effectiveCwd: wt.path, meta: { 'builtin:worktree': { worktree: wt } } },
})
const gated = (r: WorkflowSpawnResult, ok = true): WorkflowSpawnResult => ({ ...r, gate: { ok, output: '' } })
const goalJson = (v: unknown, wt?: { id: string; path: string; branch: string }) => gated(wt ? withWt(okJson(v), wt) : okJson(v))
const envExec = (ok: boolean, output: string) => ({ ok, exitCode: ok ? 0 : 1, output, timedOut: false })
const makeActions = (onExec: (cmd: string) => ReturnType<typeof envExec>) => ({
  'env.exec': (input: Record<string, unknown>) => onExec(String(input.command)),
  'builtin:worktree.cleanup_worktree': (input: Record<string, unknown>) => ({
    removed: true, worktreeId: input.worktreeId, path: '/repo/wt/leaf', branch: 'helmx/task', nodeId: 'local', branchDeleted: true,
  }),
})
const execOk = makeActions((cmd) => {
  if (cmd.includes('merge-base --is-ancestor')) return envExec(true, 'merge done')
  if (cmd.includes('pnpm test')) return envExec(true, 'module gate pass')
  throw new Error(`fake host：未预期的 env.exec 命令 "${cmd}"`)
})

// --- cross-review ---
const finding = (id: string, claim: string) => ({ id, severity: 'major', location: `src/${id}.ts:10`, claim, evidence: `依据：${id}`, suggestion: `建议：${id}` })
const planJson = (mode: string) => ({
  mode, targetSummary: '实现登录模块方案', authorInstruction: '编写实现方案（load_skill: api-design）',
  verifierInstruction: '对照源码与 AGENTS.md 剔除误报',
  checkDimensions: [{ id: 'sec', title: '安全', instruction: '检查输入校验与机密处理' }, { id: 'perf', title: '性能', instruction: '检查热点路径的性能风险' }],
})
type ReviewValue = { passed: boolean; result: string; history: Array<{ round: number; confirmedCount: number; issues: Array<{ id: string; dimension: string; verdict: { rejected: boolean } | null; verdictMissing: boolean }> }> }

describe('cross-review example', () => {
  it('create_and_refine closes loop: first fix resumes author, false positives rejected, round 2 clean', async () => {
    const { host, agentCalls, resumeCalls } = makeHost({
      agents: {
        planner: () => okJson(planJson('create_and_refine')), author: () => agentOk('方案草稿 v1'),
        'check-sec-r1': () => okJson({ findings: [finding('f1', '缺少输入校验'), finding('f2', '脱离上下文的问题')] }),
        'check-perf-r1': () => okJson({ findings: [] }),
        'verify-sec-f1-r1': () => okJson({ rejected: false, reason: '成立' }),
        'verify-sec-f2-r1': () => okJson({ rejected: true, reason: '误报' }),
        'check-sec-r2': () => okJson({ findings: [] }), 'check-perf-r2': () => okJson({ findings: [] }),
      },
      resume: async () => agentOk('方案 v2'),
    })
    const res = await runWorkflow({ script: example('cross-review'), args: { modelB: 'provider/b', modelC: 'provider/c', cwd: '/repo/app' }, host })
    assert.equal(res.status, 'completed', res.error)
    const val = res.value as ReviewValue
    assert.deepEqual([val.passed, val.result, val.history.length, val.history[0]!.round, val.history[0]!.confirmedCount, val.history[1]!.confirmedCount], [true, '方案 v2', 2, 1, 1, 0])
    const kept = val.history[0]!.issues[0]!
    assert.deepEqual([kept.id, kept.dimension, kept.verdictMissing, kept.verdict!.rejected], ['f1', '安全', false, false])
    assert.ok(!val.history[0]!.issues.some((i) => i.id === 'f2'))
    assert.equal(agentCalls.filter((c) => c.label === 'author' && c.kind === 'spawn').length, 1)
    assert.equal(resumeCalls.length, 1)
    assert.ok(resumeCalls[0]!.prompt.includes('f1') && resumeCalls[0]!.prompt.includes('verdictMissing'))
  })

  it('fix_in_place keeps failed verifier as verdictMissing (fresh spawn); review_only fails on failed check', async () => {
    const h1 = makeHost({
      agents: {
        planner: () => okJson(planJson('fix_in_place')), author: () => agentOk('修复后内容'),
        'check-sec-r1': () => okJson({ findings: [finding('f9', '并发写入竞态')] }), 'check-perf-r1': () => okJson({ findings: [] }),
        'verify-sec-f9-r1': () => agentFailed('verifier offline'),
        'check-sec-r2': () => okJson({ findings: [] }), 'check-perf-r2': () => okJson({ findings: [] }),
      },
    })
    const r1 = await runWorkflow({ script: example('cross-review'), args: { modelB: 'provider/b', modelC: 'provider/c' }, host: h1.host })
    assert.equal(r1.status, 'completed', r1.error)
    const v1 = r1.value as ReviewValue
    assert.equal(v1.passed, true)
    assert.equal(v1.history[0]!.confirmedCount, 1)
    const issue = v1.history[0]!.issues[0]!
    assert.deepEqual([issue.id, issue.verdict, issue.verdictMissing], ['f9', null, true])
    const spawns = h1.agentCalls.filter((c) => c.label === 'author' && c.kind === 'spawn')
    assert.deepEqual([spawns.length, spawns[0]!.model, h1.resumeCalls.length], [1, 'provider/b', 0])

    const h2 = makeHost({
      agents: { planner: () => okJson(planJson('review_only')), 'check-sec-r1': () => agentFailed('agent exploded'), 'check-perf-r1': () => okJson({ findings: [] }) },
    })
    const r2 = await runWorkflow({ script: example('cross-review'), args: { modelB: 'provider/b', modelC: 'provider/c' }, host: h2.host })
    assert.equal(r2.status, 'failed')
    assert.ok(r2.error!.includes('存在执行失败的检查维度'), r2.error)
  })
})

// --- module-dev ---
const MOD_ARGS = { moduleName: 'auth', moduleScope: 'packages/auth', archSpec: '共享接口约定 v1', modelB: 'provider/b', modelC: 'provider/c', gateCmd: 'pnpm test --filter auth' }
const MOD_WT = { id: 'wt-mod', path: '/repo/wt/auth', branch: 'helmx/mod-auth' }
const TASK_T1 = { id: 't1', title: '数据模型', files: ['packages/auth/model.ts'], instruction: '实现数据模型', testCmd: 'pnpm test model' }
const TASK_T2 = { id: 't2', title: '路由', files: ['packages/auth/routes.ts'], instruction: '实现路由', testCmd: 'pnpm test routes', maxSubagentDepth: 3 }
const taskAgents = {
  'task-t1': () => gated(withWt(agentOk('task t1 done'), { id: 'wt-t1', path: '/repo/wt/auth-t1', branch: 'helmx/task-t1' })),
  'task-t2': () => gated(withWt(agentOk('task t2 done'), { id: 'wt-t2', path: '/repo/wt/auth-t2', branch: 'helmx/task-t2' })),
}

describe('module-dev example', () => {
  it('parallel_tasks: streaming merge, idempotent command, mergedInto cleanup, race-free phase attribution', async () => {
    const { host, agentCalls, actionCalls } = makeHost({
      agents: { plan: () => goalJson({ strategy: 'parallel_tasks', tasks: [TASK_T1, TASK_T2] }, MOD_WT), ...taskAgents },
      actions: execOk,
    })
    const res = await runWorkflow({ script: example('module-dev'), args: MOD_ARGS, host })
    assert.equal(res.status, 'completed', res.error)
    assert.deepEqual(res.value, { moduleName: 'auth', branch: 'helmx/mod-auth', worktreeId: 'wt-mod' })
    const t1 = agentCalls.find((c) => c.label === 'task-t1')!
    assert.deepEqual([t1.cwd, t1.isolation, t1.model, t1.maxSubagentDepth, t1.timeoutMs, t1.gateTimeoutMs], [MOD_WT.path, 'worktree', 'provider/c', 1, 300_000, 120_000])
    assert.ok(t1.gate!.includes('pnpm test model'))
    assert.equal(agentCalls.find((c) => c.label === 'task-t2')!.maxSubagentDepth, 3)

    const merges = actionCalls.filter((c) => c.actionId === 'env.exec' && String(c.input.command).includes('merge-base --is-ancestor'))
    assert.equal(merges.length, 2)
    for (const m of merges) assert.deepEqual([m.input.allowFailure, m.input.cwd], [true, MOD_WT.path])
    for (const br of ['"helmx/task-t1"', '"helmx/task-t2"']) assert.ok(merges.some((m) => String(m.input.command).includes(br)))
    assert.deepEqual(
      actionCalls.filter((c) => c.actionId === 'builtin:worktree.cleanup_worktree').map((c) => c.input),
      [{ worktreeId: 'wt-t1', mergedInto: 'helmx/mod-auth', deleteBranch: true }, { worktreeId: 'wt-t2', mergedInto: 'helmx/mod-auth', deleteBranch: true }],
    )
    assert.ok(res.nodes.filter((e) => e.kind === 'agent' && (e.label ?? '').startsWith('task-')).every((e) => e.phaseTitle === '执行开发'))
    const actions = res.nodes.filter((e) => e.kind === 'action')
    for (const label of ['merge-t1', 'merge-t2', 'cleanup-t1', 'cleanup-t2', 'module-gate']) {
      assert.equal(actions.find((e) => e.label === label)?.phaseTitle, '合入与清理')
    }
  })

  it('parallel_tasks repairs merge conflict & failed module gate; rejects overlapping files', async () => {
    const h1 = makeHost({
      agents: {
        plan: () => goalJson({ strategy: 'parallel_tasks', tasks: [TASK_T1] }, MOD_WT),
        'task-t1': taskAgents['task-t1']!, 'conflict-t1': () => gated(agentOk('冲突已解决')), modfix: () => gated(agentOk('模块修复完成')),
      },
      actions: makeActions((cmd) => {
        if (cmd.includes('merge-base --is-ancestor')) return envExec(false, 'CONFLICT (content): Merge conflict in packages/auth/model.ts')
        if (cmd === MOD_ARGS.gateCmd) return envExec(false, '2 tests failed')
        throw new Error(`unexpected: ${cmd}`)
      }),
    })
    const r1 = await runWorkflow({ script: example('module-dev'), args: MOD_ARGS, host: h1.host })
    assert.equal(r1.status, 'completed', r1.error)
    const conflict = h1.agentCalls.find((c) => c.label === 'conflict-t1')!
    assert.deepEqual([conflict.model, conflict.cwd], ['provider/b', MOD_WT.path])
    assert.ok(conflict.gate!.includes('MERGE_HEAD') && conflict.gate!.includes(MOD_ARGS.gateCmd))
    const modfix = h1.agentCalls.find((c) => c.label === 'modfix')!
    assert.deepEqual([modfix.model, modfix.cwd], ['provider/b', MOD_WT.path])
    assert.ok(modfix.prompt.includes('2 tests failed'))

    const h2 = makeHost({
      agents: {
        plan: () => goalJson({
          strategy: 'parallel_tasks',
          tasks: [{ ...TASK_T1, files: ['packages/auth/model.ts', 'packages/auth/shared.ts'] }, { ...TASK_T2, files: ['packages/auth/shared.ts'] }],
        }, MOD_WT),
      },
      actions: execOk,
    })
    const r2 = await runWorkflow({ script: example('module-dev'), args: MOD_ARGS, host: h2.host })
    assert.equal(r2.status, 'failed')
    assert.ok(r2.error!.includes('文件不得重叠') && r2.error!.includes('packages/auth/shared.ts'))
  })

  it('review_then_tasks: nested cross-review conclusions flow into task objective', async () => {
    const { host, agentCalls } = makeHost({
      agents: {
        plan: () => goalJson({ strategy: 'review_then_tasks', tasks: [TASK_T1] }, MOD_WT),
        planner: () => okJson(planJson('create_and_refine')), author: () => agentOk('方案：分两步完成'),
        'check-sec-r1': () => okJson({ findings: [] }), 'check-perf-r1': () => okJson({ findings: [] }), 'task-t1': taskAgents['task-t1']!,
      },
      actions: execOk, workflows: { 'cross-review': example('cross-review') },
    })
    const res = await runWorkflow({ script: example('module-dev'), args: MOD_ARGS, host })
    assert.equal(res.status, 'completed', res.error)
    const prompt = agentCalls.find((c) => c.label === 'task-t1')!.prompt
    assert.ok(prompt.includes('【模块实现方案】') && prompt.includes('方案：分两步完成'))
  })
})

// --- arch-master ---
const ARCH_ARGS = {
  archSpec: '总体架构方案', modelB: 'provider/b', modelC: 'provider/c', finalGateCmd: 'pnpm check',
  modules: [{ name: 'auth', scope: 'packages/auth', gateCmd: 'pnpm test auth' }],
}

describe('arch-master example', () => {
  it('runs real module-dev child, repairs failed full-repo gate via goal, and cleans up worktree', async () => {
    const { host, agentCalls, actionCalls } = makeHost({
      agents: {
        'contract-first': () => gated(agentOk('contract committed')),
        plan: () => goalJson({ strategy: 'direct', directInstruction: '实现登录' }, MOD_WT),
        'direct-impl': () => gated(agentOk('direct done')), 'root-final-fix': () => gated(agentOk('全仓修复完成')),
      },
      actions: makeActions((cmd) => {
        if (cmd.includes('merge-base --is-ancestor')) return envExec(true, 'merge done')
        if (cmd === 'pnpm test auth') return envExec(true, 'module gate pass')
        if (cmd === 'pnpm check') return envExec(false, 'typecheck failed')
        throw new Error(`unexpected: ${cmd}`)
      }),
      workflows: { 'module-dev': example('module-dev') },
    })
    const res = await runWorkflow({ script: example('arch-master'), args: { ...ARCH_ARGS, contractSpec: '更新共享接口定义' }, host })
    assert.equal(res.status, 'completed', res.error)
    assert.deepEqual(res.value, { status: 'completed', modules: ['auth'] })
    const contract = agentCalls.find((c) => c.label === 'contract-first')!
    assert.deepEqual([contract.model, contract.gate], ['provider/b', 'pnpm typecheck && test -z "$(git status --porcelain)"'])
    const direct = agentCalls.find((c) => c.label === 'direct-impl')!
    assert.deepEqual([direct.cwd, direct.model], [MOD_WT.path, 'provider/c'])
    const finalFix = agentCalls.find((c) => c.label === 'root-final-fix')!
    assert.ok(finalFix.model === 'provider/b' && finalFix.prompt.includes('typecheck failed') && finalFix.gate!.includes('pnpm check'))
    const merge = actionCalls.find((c) => c.actionId === 'env.exec' && String(c.input.command).includes('merge-base --is-ancestor'))!
    assert.ok(String(merge.input.command).includes('"helmx/mod-auth"'))
    assert.deepEqual(actionCalls.find((c) => c.actionId === 'builtin:worktree.cleanup_worktree')!.input, { worktreeId: 'wt-mod', mergedInto: 'HEAD', deleteBranch: true })
  })

  it('repairs root merge conflict via goal; fails explicitly when module child workflow fails', async () => {
    const h1 = makeHost({
      agents: {
        plan: () => goalJson({ strategy: 'direct', directInstruction: '实现登录' }, MOD_WT),
        'direct-impl': () => gated(agentOk('direct done')), 'root-conflict-auth': () => gated(agentOk('主干冲突已解决')),
      },
      actions: makeActions((cmd) => {
        if (cmd.includes('merge-base --is-ancestor')) return envExec(false, 'CONFLICT (content): Merge conflict in packages/auth/model.ts')
        if (cmd === 'pnpm test auth') return envExec(true, 'module gate pass')
        if (cmd === 'pnpm check') return envExec(true, 'all green')
        throw new Error(`unexpected: ${cmd}`)
      }),
      workflows: { 'module-dev': example('module-dev') },
    })
    const r1 = await runWorkflow({ script: example('arch-master'), args: ARCH_ARGS, host: h1.host })
    assert.equal(r1.status, 'completed', r1.error)
    assert.deepEqual(r1.value, { status: 'completed', modules: ['auth'] })
    const conflict = h1.agentCalls.find((c) => c.label === 'root-conflict-auth')!
    assert.ok(conflict.model === 'provider/b' && conflict.gate!.includes('MERGE_HEAD') && conflict.prompt.includes('CONFLICT'))

    const h2 = makeHost({ agents: { plan: () => goalJson({ strategy: 'bogus' }, MOD_WT) }, actions: execOk, workflows: { 'module-dev': example('module-dev') } })
    const r2 = await runWorkflow({ script: example('arch-master'), args: ARCH_ARGS, host: h2.host })
    assert.equal(r2.status, 'failed')
    assert.ok(r2.error!.includes('存在未完成的模块子工作流'), r2.error)
  })
})
