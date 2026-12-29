import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { fauxToolMsg, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

type MinimalEnv = Awaited<ReturnType<typeof openMinimalRuntime>>
type Kernel = MinimalEnv['kernel']

function toolResultText(detail: { entries: Array<{ kind: string; model?: unknown[] }> }, toolName: string): string {
  const entry = [...detail.entries].reverse().find(
    (e) => e.kind === 'pi.tool-result' && (e.model?.[0] as { toolName?: string } | undefined)?.toolName === toolName,
  )
  assert.ok(entry, `应存在 ${toolName} 的 pi.tool-result entry`)
  const content = (entry.model?.[0] as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? []
  return content.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text!).join('\n')
}

async function backgroundReports(kernel: Kernel, cid: number) {
  const detail = await kernel.conversations.getConversationDetail(cid, { limit: 500 })
  return detail.entries
    .filter((e) => e.kind === 'helmx.input')
    .map((e) => e.data as { id?: unknown; origin?: unknown; text?: string; meta?: { backgroundRunId?: unknown; kind?: unknown; renderer?: unknown; report?: Record<string, unknown> } } | undefined)
    .filter((d) => d?.meta?.backgroundRunId !== undefined)
    .map((d) => ({
      id: d!.id, origin: d!.origin, kind: d!.meta!.kind,
      backgroundRunId: String(d!.meta!.backgroundRunId), renderer: d!.meta!.renderer, text: d!.text, report: d!.meta!.report,
    }))
}

async function runsOf(kernel: Kernel, conversationId: number) {
  return ((await kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId })) as {
    runs: WorkflowRunSummary[]
  }).runs
}

const AGENT_SCRIPT = 'export const meta = { name: "bg-default-wf", description: "t" }\nconst a = await agent("工作流子任务"); return { done: a }'
const FAST_SCRIPT = 'export const meta = { name: "sync-default-wf", description: "t" }\nreturn 7'

let rootDir: string
let sharedEnv: MinimalEnv

beforeAll(async () => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-bg-defaults-'))
  sharedEnv = await openMinimalRuntime([createWorkflowPlugin()], { dataDir: join(rootDir, 'shared') })
})

afterAll(async () => {
  await sharedEnv?.close().catch(() => {})
  rmSync(rootDir, { recursive: true, force: true })
})

describe('subagent / SubagentWorkflow background 缺省（权威 ownership 判定）', () => {
  it.each([
    {
      tool: 'subagent', title: 'bg1', args: { prompt: '人类后台任务' }, prompt: '派一个后台子代理',
      idRe: /"runId":"(wf_[0-9a-zA-Z_-]+)"/, runKind: 'subagent', reportIdPrefix: 'helmx:subagent-report:',
      reportKind: 'subagent_report', reportName: '人类后台任务', checkRenderer: true,
    },
    {
      tool: 'SubagentWorkflow', title: 'wfbg1', args: { script: AGENT_SCRIPT }, prompt: '跑一个后台工作流',
      idRe: /"id":"(wf_[0-9a-zA-Z_-]+)"/, runKind: 'workflow', reportIdPrefix: 'helmx:workflow-report:',
      reportKind: 'workflow_report', reportName: 'bg-default-wf', checkRenderer: false,
    },
  ])('$tool 人类交互会话缺省后台：立即返回 running，完成后恰收一次 $reportKind', async (c) => {
    const cid = (await sharedEnv.kernel.conversations.createConversation({ title: c.title })).id
    sharedEnv.faux.setResponses([fauxToolMsg(c.tool, c.args), ...Array.from({ length: 5 }, () => fauxAssistantMessage('良性回答'))])
    await sharedEnv.kernel.conversations.submitInput(cid, c.prompt)
    await sharedEnv.kernel.conversations.waitForIdle(cid)

    const text = toolResultText(await sharedEnv.kernel.conversations.getConversationDetail(cid, { limit: 50 }), c.tool)
    const runId = c.idRe.exec(text)?.[1]
    assert.ok(runId && text.includes('"background":true') && text.includes('"status":"running"'), text.slice(0, 300))

    await waitFor(async () => (await runsOf(sharedEnv.kernel, cid)).find((r) => r.id === runId)?.status !== 'running', { timeoutMs: 20_000 })
    const final = (await runsOf(sharedEnv.kernel, cid)).find((r) => r.id === runId)!
    assert.deepEqual({ kind: final.kind, status: final.status }, { kind: c.runKind, status: 'completed' })

    await waitFor(async () => (await backgroundReports(sharedEnv.kernel, cid)).some((r) => r.backgroundRunId === runId), { timeoutMs: 20_000 })
    const reports = (await backgroundReports(sharedEnv.kernel, cid)).filter((r) => r.backgroundRunId === runId)
    assert.equal(reports.length, 1)
    assert.deepEqual(
      { id: reports[0]!.id, origin: reports[0]!.origin, kind: reports[0]!.kind, renderer: reports[0]!.renderer },
      { id: `${c.reportIdPrefix}${runId}`, origin: 'agent', kind: c.reportKind, renderer: 'workflow:background-report' },
    )
    const { report, text: message } = reports[0]!
    assert.ok(report && message)
    const { durationMs, model, thinkingLevel, nodeCount, ...payload } = report
    assert.equal(payload['name'], c.reportName)
    assert.deepEqual(JSON.parse(message.slice(message.indexOf('\n') + 1)), payload)
    assert.ok(typeof durationMs === 'number' && durationMs >= 0)
    if (c.runKind === 'subagent') {
      assert.ok(typeof model === 'string' && model.length > 0)
      assert.equal(nodeCount, undefined)
    } else assert.deepEqual([nodeCount, model, thinkingLevel], [1, undefined, undefined])
    if (c.checkRenderer) {
      const spec = sharedEnv.kernel.plugins.listUi().find((u) => u.pluginId === 'builtin:workflow' && u.surface === 'timeline.renderer')?.spec as
        | { kinds?: string[]; matchMeta?: { renderer?: string }; client?: { export: string } } | undefined
      assert.deepEqual({ kinds: spec?.kinds, renderer: spec?.matchMeta?.renderer, exp: spec?.client?.export }, {
        kinds: ['helmx.input'], renderer: 'workflow:background-report', exp: 'BackgroundReportCard',
      })
    }
    await sharedEnv.kernel.conversations.waitForIdle(cid).catch(() => {})
  })

  it('直接 Action 同步执行也有独立运行记录，不推断来源或追加后台报告', async () => {
    const cid = (await sharedEnv.kernel.conversations.createConversation({ title: 'Direct' })).id
    sharedEnv.faux.setResponses([fauxAssistantMessage('Checked')])
    const result = await sharedEnv.kernel.plugins.invokeAction('builtin:workflow', 'subagent', {
      conversationId: cid, prompt: 'Check', background: false,
    }) as { runId: string; result: string }
    assert.ok(result.runId)
    assert.equal(result.result, 'Checked')
    const runs = await runsOf(sharedEnv.kernel, cid)
    assert.deepEqual(runs.map(r => [r.id, r.status, r.source]), [[result.runId, 'completed', undefined]])
    assert.equal((await backgroundReports(sharedEnv.kernel, cid)).length, 0)
  })

  it('人类交互会话显式 background:false 同步返回结果，记录执行且不追加后台报告', async () => {
    const cid = (await sharedEnv.kernel.conversations.createConversation({ title: 'bg2' })).id
    sharedEnv.faux.setResponses([fauxToolMsg('subagent', { prompt: '同步任务', background: false }), fauxAssistantMessage('同步子代理回答'), fauxAssistantMessage('主回合完成')])
    await sharedEnv.kernel.conversations.submitInput(cid, '派一个同步子代理')
    await sharedEnv.kernel.conversations.waitForIdle(cid)

    const text = toolResultText(await sharedEnv.kernel.conversations.getConversationDetail(cid, { limit: 50 }), 'subagent')
    assert.ok(text.includes('同步子代理回答') && !text.includes('"background":true'))
    const runs = await runsOf(sharedEnv.kernel, cid)
    assert.equal(runs.length, 1)
    assert.equal(runs[0]!.status, 'completed')
    assert.ok(text.includes(runs[0]!.id))
    assert.equal((await backgroundReports(sharedEnv.kernel, cid)).length, 0)
    assert.ok(sharedEnv.kernel.conversations.listConversations().some((c) => c.parentConversationId === cid))
  })

  it.each([
    {
      tool: 'subagent', title: 'bg3', syncArgs: { prompt: '自动化同步任务' }, bgArgs: { prompt: '被拒的后台任务', background: true },
      syncResps: [fauxAssistantMessage('自动化子代理回答'), fauxAssistantMessage('自动化回合完成')],
      expectSync: ['自动化子代理回答'], expectedRuns: 1, expectChildCount: 1, errCode: 'subagent_failed',
    },
    {
      tool: 'SubagentWorkflow', title: 'wfbg2', syncArgs: { script: FAST_SCRIPT }, bgArgs: { script: FAST_SCRIPT, background: true },
      syncResps: [fauxAssistantMessage('自动化工作流回合完成')],
      expectSync: ['"status":"completed"', '"result":7'], expectedRuns: 1, expectChildCount: undefined, errCode: 'workflow_failed',
    },
  ])('$tool helmx-owned 会话缺省同步；显式 background:true 显式拒绝', async (c) => {
    const cid = (await sharedEnv.kernel.conversations.createConversation({ title: c.title })).id
    sharedEnv.kernel.ownership.markOwnership(cid, 'helmx')

    sharedEnv.faux.setResponses([fauxToolMsg(c.tool, c.syncArgs), ...c.syncResps])
    await sharedEnv.kernel.conversations.submitInput(cid, '同步调用')
    await sharedEnv.kernel.conversations.waitForIdle(cid)
    const syncText = toolResultText(await sharedEnv.kernel.conversations.getConversationDetail(cid, { limit: 50 }), c.tool)
    for (const needle of c.expectSync) assert.ok(syncText.includes(needle), syncText.slice(0, 300))
    assert.ok(!syncText.includes('"background":true'))
    assert.equal((await runsOf(sharedEnv.kernel, cid)).length, c.expectedRuns)
    if (c.expectChildCount !== undefined) {
      assert.equal(sharedEnv.kernel.conversations.listConversations().filter((x) => x.parentConversationId === cid).length, c.expectChildCount)
    }

    sharedEnv.faux.setResponses([fauxToolMsg(c.tool, c.bgArgs), fauxAssistantMessage('被拒续答')])
    await sharedEnv.kernel.conversations.submitInput(cid, '后台调用')
    await sharedEnv.kernel.conversations.waitForIdle(cid)
    const rejText = toolResultText(await sharedEnv.kernel.conversations.getConversationDetail(cid, { limit: 50 }), c.tool)
    assert.ok(rejText.includes(c.errCode) && rejText.includes('background') && rejText.includes('helmx'), rejText.slice(0, 300))
    assert.equal((await runsOf(sharedEnv.kernel, cid)).length, c.expectedRuns)
    if (c.expectChildCount !== undefined) {
      assert.equal(sharedEnv.kernel.conversations.listConversations().filter((x) => x.parentConversationId === cid).length, c.expectChildCount)
    }
    assert.equal((await backgroundReports(sharedEnv.kernel, cid)).length, 0)
  })
})
