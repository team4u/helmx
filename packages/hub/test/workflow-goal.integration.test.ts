/**
 * Multi-level workflow & automatic goal retry integration tests (T2 / T3):
 * - T2: goal(worktree, maxAttempts=3, gateTimeoutMs=1000) reuses single conversation & worktree across
 *   gate timeout kill, exit 1, and success; records journal attempt/gate/execution; kills timed-out gate.
 * - T3: 3-level nested identical 'plan' labels + resumeFromRunId checkpoint resume (module A fully cached,
 *   zero duplicate side effects; module B reruns live along original conversation with scope isolation).
 */
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import { PROCESS_SCAN_SUPPORTED, assertSiblingWorktreeDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { createGitTemplate, createHubTestApp, waitFor, type GitTemplate } from './helpers/hub-test-env.js'

type ModelRoute = (ctx: { texts: string[]; afterToolResult: boolean }) => AssistantMessage | undefined

function userTextsOf(ctx: TranscriptContext): string[] {
  const out: string[] = []
  for (const m of ctx.messages) {
    if (m.role !== 'user') continue
    if (typeof m.content === 'string') out.push(m.content)
    else if (Array.isArray(m.content)) {
      for (const b of m.content) if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text') out.push(String((b as { text?: unknown }).text ?? ''))
    }
  }
  return out
}

function routedResponses(route: ModelRoute, count: number) {
  const step = (ctx: TranscriptContext): AssistantMessage => {
    const texts = userTextsOf(ctx)
    const msg = route({ texts, afterToolResult: JSON.stringify(ctx.messages.at(-1) ?? '').includes('"toolResult"') })
    if (!msg) throw new Error(`faux route missed: ${(texts.at(-1) ?? '(none)').slice(0, 200)}`)
    return msg
  }
  return Array.from({ length: count }, () => step)
}

let rootDir: string
let gitTemplate: GitTemplate
beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-workflow-goal-'))
  gitTemplate = createGitTemplate('helmx-workflow-goal-tpl-')
})
afterAll(() => { gitTemplate?.cleanup(); rmSync(rootDir, { recursive: true, force: true }) })

async function openRuntime(dataDir: string, repoDir: string) {
  const { app, kernel, faux } = await createHubTestApp({ dataDir, cwd: repoDir })
  const conversationId = kernel.conversations.listConversations()[0]!.id
  return {
    app, kernel, faux, conversationId,
    runWorkflowAction: (req: Record<string, unknown>) => kernel.plugins.invokeAction('builtin:workflow', 'run', req) as Promise<{ run: Record<string, any> }>,
    inspectRun: (runId: string) => kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<Record<string, any>>,
    saveWorkflow: async (script: string) => { await kernel.plugins.invokeAction('builtin:workflow', 'save', { script }) },
    close: () => app.close().catch(() => {}),
  }
}

function readJournal(dataDir: string, runId: string): Array<Record<string, any>> {
  return readFileSync(join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${runId}.jsonl`), 'utf8')
    .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, any>)
}

function gateHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    if (process.platform !== 'linux') return false
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat[stat.lastIndexOf(')') + 2] === 'Z'
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ESRCH' || code === 'ENOENT') return true
    throw e
  }
}

describe('T2 goal gate automatic retry (real kernel / faux / WorkflowService / worktree)', () => {
  it('reuses same conversation and worktree across 3 attempts: gate timeout kill / exit 1 / success, attempts=3', async () => {
    const dir = join(rootDir, 't2')
    const dataDir = join(dir, 'data')
    const env = await openRuntime(dataDir, gitTemplate.cloneTo(join(dir, 'repo')))
    const gateCommand = `node -e "const fs=require('fs');if(fs.existsSync('attempt-3.txt'))process.exit(0);if(fs.existsSync('attempt-2.txt'))process.exit(1);fs.writeFileSync('gate-1.pid',String(process.pid));setTimeout(function(){fs.writeFileSync('gate-1-escaped.txt','alive')},10000)"`
    const script = `export const meta = { name: "t2-goal-retry", description: "goal gate three state retry" }
return await goal({ label: "worker-c", objective: "T2-GOAL-OBJECTIVE: complete and pass gate", isolation: "worktree", gate: ${JSON.stringify(gateCommand)}, gateTimeoutMs: 1000, maxAttempts: 3 })`

    const t2Route: ModelRoute = ({ texts, afterToolResult }) => {
      if (!texts.some((t) => t.includes('T2-GOAL-OBJECTIVE'))) return undefined
      const attempt = texts.some((t) => t.includes('[attempt 2 failed]')) ? 3 : texts.some((t) => t.includes('[attempt 1 failed]')) ? 2 : 1
      return afterToolResult
        ? fauxAssistantMessage(`T2-A${attempt}-DONE`)
        : fauxAssistantMessage([fauxToolCall('bash', { command: `node -e "require('fs').writeFileSync('attempt-${attempt}.txt','1')"` })], { stopReason: 'toolUse' })
    }

    try {
      env.faux.setResponses(routedResponses(t2Route, 10))
      const { run } = await env.runWorkflowAction({ script, conversationId: env.conversationId, wait: true })
      assert.deepEqual([run.status, run.result.ok, run.result.attempts, run.result.output, run.result.gate.ok], ['completed', true, 3, 'T2-A3-DONE', true])
      const wt = run.result.execution.worktree
      assert.ok(run.result.execution.conversationId > env.conversationId && wt.branch.startsWith('helmx/spawn-') && wt.id.length > 0)
      assertSiblingWorktreeDir(dir, wt.path)

      const children = env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === env.conversationId)
      assert.ok(children.length === 1 && children[0]!.id === run.result.execution.conversationId && children[0]!.cwd === wt.path)

      const entries = readJournal(dataDir, run.id).filter((e) => e.type === 'agent')
      assert.deepEqual(entries.map((e) => [e.index, e.attempt, e.ok]), [[0, 1, false], [1, 2, false], [2, 3, true]])
      assert.deepEqual([entries[0]!.timedOut, entries[0]!.gate.ok, entries[0]!.gate.timedOut, entries[0]!.gate.exitCode], [true, false, true, null])
      assert.deepEqual([entries[1]!.gate.ok, entries[1]!.gate.exitCode, entries[1]!.gate.timedOut, entries[1]!.resumed], [false, 1, false, true])
      assert.deepEqual([entries[2]!.ok, entries[2]!.attempt, entries[2]!.resumed], [true, 3, true])

      for (const e of entries) assert.deepEqual([e.execution.conversationId, e.execution.worktree.path, e.execution.worktree.branch, e.execution.worktree.id], [run.result.execution.conversationId, wt.path, wt.branch, wt.id])
      for (const n of [1, 2, 3]) assert.ok(existsSync(join(wt.path, `attempt-${n}.txt`)))

      const goalNode = (run.nodes ?? []).find((n: Record<string, any>) => n.label === 'worker-c')
      assert.ok(goalNode && goalNode.status === 'done' && goalNode.conversationId === run.result.execution.conversationId && typeof run.updatedAt === 'number' && typeof run.createdAt === 'number')

      const gatePid = Number(readFileSync(join(wt.path, 'gate-1.pid'), 'utf8'))
      assert.ok(Number.isSafeInteger(gatePid) && gatePid > 0)
      await waitFor(() => gateHasExited(gatePid), { timeoutMs: 5_000, message: `gate ${gatePid} still live` })
      assert.equal(existsSync(join(wt.path, 'gate-1-escaped.txt')), false)
    } finally { await env.close() }
  })
})

describe('T3 3-level nested identical plan labels and resumeFromRunId checkpoint resume', () => {
  it('module A hits cache completely while only module B failed node reruns live, restoring full metadata', async () => {
    const dir = join(rootDir, 't3')
    const repo = gitTemplate.cloneTo(join(dir, 'repo'))
    const dataDir = join(dir, 'data')
    const env = await openRuntime(dataDir, repo)
    const signalPath = join(repo, 'b-open-gate.txt')
    const state = { modB: 'fail' as 'fail' | 'ok' }

    const route: ModelRoute = ({ texts, afterToolResult }) => {
      const has = (m: string) => texts.some((t) => t.includes(m))
      if (has('MODB-FIX-OBJECTIVE')) {
        if (!has('MODB-PLAN-OBJECTIVE') || has('MODA-GOAL-OBJECTIVE') || has('SUBA-PLAN-OBJECTIVE')) {
          throw new Error(`scope isolation broken: ${JSON.stringify(texts.map((t) => t.slice(0, 60)))}`)
        }
        return fauxAssistantMessage('B-FIX-OK')
      }
      if (has('MODB-PLAN-OBJECTIVE')) return fauxAssistantMessage(state.modB === 'fail' ? 'not legal JSON' : '{"answer":"b-plan-ok"}')
      if (has('MODA-GOAL-OBJECTIVE')) {
        return afterToolResult
          ? fauxAssistantMessage('A-GOAL-DONE')
          : fauxAssistantMessage([fauxToolCall('bash', { command: `node -e "require('fs').writeFileSync('mod-a-done.txt','1')" && git add -A && git commit -m "mod-a work"` })], { stopReason: 'toolUse' })
      }
      if (has('SUBA-PLAN-OBJECTIVE')) return fauxAssistantMessage('SUBA-OK')
      return undefined
    }

    const goalGate = `node -e "process.exit(require('fs').existsSync('mod-a-done.txt')?0:1)"`
    const signalCmd = ['node', '-e', "require('fs').appendFileSync(process.argv[1],'x\\n')", signalPath]
    const planSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }

    const subAScript = `export const meta = { name: "t3-sub-a", description: "leaf" }
const r = await agent.withMeta("SUBA-PLAN-OBJECTIVE: summary", { label: "plan" })
if (!r.ok) throw new Error("t3-sub-a failed: " + r.error)
return r`
    const modAScript = `export const meta = { name: "t3-mod-a", description: "modA" }
const [sub, g] = await parallel([
  () => workflow("t3-sub-a", {}),
  () => goal({ label: "plan", objective: "MODA-GOAL-OBJECTIVE: commit", isolation: "worktree", gate: ${JSON.stringify(goalGate)}, gateTimeoutMs: 5000, maxAttempts: 2 }),
])
if (!sub || sub.ok !== true) throw new Error("mod-a sub failed")
if (!g || g.ok !== true || !g.execution || !g.execution.worktree) throw new Error("mod-a goal failed")
const branch = g.execution.worktree.branch
const merge = await action("env.exec", { cwd: args.repoDir, command: "git merge-base --is-ancestor " + branch + " HEAD || git merge --no-ff -m \\"feat: mod-a\\" " + branch, allowFailure: true }, { idempotent: true, label: "merge-a" })
if (!merge.ok) throw new Error("mod-a merge failed: " + merge.output)
let cleaned = null
if (args.linux) { const c = await action("builtin:worktree.cleanup_worktree", { worktreeId: g.execution.worktree.id, deleteBranch: true }, { idempotent: true, label: "cleanup-a" }); cleaned = c.removed === true }
const signal = await action("env.exec", { command: ${JSON.stringify(signalCmd)}, cwd: args.repoDir }, { idempotent: true, label: "signal-b" })
if (!signal.ok) throw new Error("mod-a signal failed")
return { sub, goal: g, mergeOk: merge.ok, cleaned, branch }`
    const modBScript = `export const meta = { name: "t3-mod-b", description: "modB" }
const result = await goal({ objective: "MODB-PLAN-OBJECTIVE: schema", label: "plan", maxAttempts: 2, schema: ${JSON.stringify(planSchema)} })
if (!result.ok) throw new Error("mod-b plan goal failed (schema)")
const fix = await agent("MODB-FIX-OBJECTIVE: resume plan", { resume: "plan" })
return { plan: result.output, fix, attempts: result.attempts }`
    const masterScript = `export const meta = { name: "t3-master", description: "master" }
const [a, b] = await parallel([() => workflow("t3-mod-a", args), () => workflow("t3-mod-b", args)])
if (!a) throw new Error("module A workflow failed")
if (!b) throw new Error("module B workflow failed")
return { a, b }`

    try {
      for (const s of [subAScript, modAScript, modBScript]) await env.saveWorkflow(s)
      env.faux.setResponses(routedResponses(route, 24))

      let failedRunId = ''
      await assert.rejects(() => env.runWorkflowAction({ script: masterScript, args: { repoDir: repo, linux: PROCESS_SCAN_SUPPORTED }, conversationId: env.conversationId, wait: true }), (err: unknown) => {
        assert.ok(err instanceof HelmxError && err.code === 'workflow_failed')
        failedRunId = String((err.details as { runId?: string })?.runId ?? '')
        return failedRunId.length > 0
      })
      const failed = (await env.inspectRun(failedRunId)).run
      assert.equal(failed.status, 'failed')
      assert.match(String(failed.error), /module B workflow failed/)
      assert.doesNotMatch(String(failed.error), /module A workflow failed/)

      const j1 = readJournal(dataDir, failedRunId)
      const agentEntries = j1.filter((e) => e.type === 'agent')
      const goalEntry = agentEntries.find((e) => e.ok === true && e.execution?.worktree?.branch?.startsWith('helmx/spawn-'))!
      const failedPlan = agentEntries.find((e) => e.ok === false)!
      assert.ok(goalEntry && failedPlan.attempt === 1 && typeof failedPlan.execution?.conversationId === 'number')

      const actionEntries = j1.filter((e) => e.type === 'action')
      assert.equal(actionEntries.length, PROCESS_SCAN_SUPPORTED ? 3 : 2)
      assert.ok(actionEntries.every((e) => e.ok === true && e.idempotent === true))
      assert.equal(readFileSync(signalPath, 'utf8'), 'x\n')
      assert.match(execFileSync('git', ['log', '--oneline', 'main'], { cwd: repo, encoding: 'utf8' }), /feat: mod-a/)
      if (PROCESS_SCAN_SUPPORTED) {
        assert.equal(execFileSync('git', ['branch', '--list', goalEntry.execution.worktree.branch], { cwd: repo, encoding: 'utf8' }).trim(), '')
      }
      assert.equal(agentEntries.filter((e) => e.ok === false).length, 2)
      const planConvIds = agentEntries.filter((e) => (e.attempt ?? 1) === 1).map((e) => e.execution?.conversationId).filter((id) => typeof id === 'number')
      assert.equal(new Set(planConvIds).size, planConvIds.length)

      // Resume from checkpoint
      state.modB = 'ok'
      env.faux.setResponses(routedResponses(route, 24))
      const { run: resumed } = await env.runWorkflowAction({ resumeFromRunId: failedRunId, conversationId: env.conversationId, wait: true })
      assert.deepEqual([resumed.status, resumed.replayedFrom], ['completed', failedRunId])

      const { a, b } = resumed.result
      assert.deepEqual([a.sub.ok, a.sub.output, a.goal.ok, a.goal.attempts, a.goal.output, a.mergeOk, a.cleaned], [true, 'SUBA-OK', true, 1, 'A-GOAL-DONE', true, PROCESS_SCAN_SUPPORTED ? true : null])
      assert.deepEqual([a.goal.execution.worktree.branch, a.goal.execution.worktree.id, a.goal.execution.worktree.path], [goalEntry.execution.worktree.branch, goalEntry.execution.worktree.id, goalEntry.execution.worktree.path])
      assert.deepEqual([b.plan, b.fix, b.attempts], [{ answer: 'b-plan-ok' }, 'B-FIX-OK', 3])

      assert.equal(readFileSync(signalPath, 'utf8'), 'x\n')
      assert.equal((execFileSync('git', ['log', '--oneline', 'main'], { cwd: repo, encoding: 'utf8' }).match(/feat: mod-a/g) ?? []).length, 1)

      const nodes = (resumed.nodes ?? []) as Array<Record<string, any>>
      const agentNodes = nodes.filter((n) => n.kind === 'agent' || String(n.id).startsWith('agent-'))
      const liveAgentNodes = agentNodes.filter((n) => n.cached !== true)
      assert.equal(liveAgentNodes.length, 2)
      assert.equal(liveAgentNodes.find((n) => n.label === 'plan')?.conversationId, failedPlan.execution.conversationId)
      assert.equal(agentNodes.filter((n) => n.cached === true).length, 2)
      const actionNodes = nodes.filter((n) => String(n.id).startsWith('action-'))
      assert.ok(actionNodes.length >= (PROCESS_SCAN_SUPPORTED ? 3 : 2) && actionNodes.every((n) => n.cached === true))
    } finally { await env.close() }
  })
})
