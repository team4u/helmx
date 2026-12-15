import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { fauxAssistantMessage, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import {
  createGitTemplate, fauxToolMsg, openMinimalRuntime, sameRealPath, waitFor, type GitTemplate,
} from './helpers/plugin-test-env.js'
import { toolResultDetails, toolResultText } from './helpers/workflow-plugin-host-harness.js'

let savedHelmxModel: string | undefined
let rootDir: string
let gitTemplate: GitTemplate
let sharedEnv: Awaited<ReturnType<typeof openMinimalRuntime>>

beforeAll(async () => {
  savedHelmxModel = process.env['HELMX_MODEL']
  delete process.env['HELMX_MODEL']
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-plugin-subagent-fork-'))
  gitTemplate = createGitTemplate('helmx-plugin-subagent-fork-git-')
  sharedEnv = await openMinimalRuntime([createWorkflowPlugin(), createWorktreePlugin()], {
    dataDir: join(rootDir, 'shared-data'), cwd: rootDir, model: 'faux/faux-1',
    fauxOptions: { models: [{ id: 'faux-1', reasoning: true }, { id: 'faux-2', reasoning: true }] },
  })
})

afterAll(async () => {
  await sharedEnv?.close().catch(() => {})
  if (savedHelmxModel === undefined) delete process.env['HELMX_MODEL']
  else process.env['HELMX_MODEL'] = savedHelmxModel
  gitTemplate.cleanup()
  rmSync(rootDir, { recursive: true, force: true })
})

function userMessageTexts(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string[] {
  const texts: string[] = []
  for (const m of messages) {
    if (m.role !== 'user') continue
    if (typeof m.content === 'string') texts.push(m.content)
    else if (Array.isArray(m.content)) {
      for (const b of m.content) if (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string') texts.push((b as { text: string }).text)
    }
  }
  return texts
}

function findToolResultByCallId(detail: { entries: Array<{ model?: unknown[] }> }, toolCallId: string) {
  for (const entry of detail.entries) {
    for (const msg of entry.model ?? []) {
      const m = msg as { role?: string; toolCallId?: string; isError?: boolean }
      if (m.role === 'toolResult' && m.toolCallId === toolCallId) {
        return { text: toolResultText(m), isError: m.isError === true, details: toolResultDetails(m) }
      }
    }
  }
  throw new Error(`未找到 toolCallId=${toolCallId} 的工具结果`)
}

const gitWorktreePaths = (cwd: string) =>
  execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' })
    .split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length))

describe('subagent fork 与 Git Worktree 集成（最小 3-plugin 内核端到端）', () => {
  it('fork + isolation: worktree + gate 继承非默认 Profile 上下文，可用 conversationId 续接；fork+resume 报错', async () => {
    const dir = join(rootDir, 'wt-fork-resume')
    const repo = gitTemplate.cloneTo(join(dir, 'repo'))
    const coderStaticCwd = gitTemplate.cloneTo(join(dir, 'coder-static-cwd'))
    const { kernel, faux } = sharedEnv

    let childIdForResume: number | undefined
    const step: FauxResponseFactory = (context) => {
      const msgs = context.messages as Array<{ role?: string; content?: unknown; toolName?: string }>
      const users = userMessageTexts(msgs)
      const lastUser = users.at(-1) ?? ''
      const lastMsg = [...msgs].reverse().find((m) => m.role !== 'system')
      if (lastMsg?.role === 'user') {
        if (lastUser.includes('记住线索 TOKEN_WT_77')) return fauxAssistantMessage('已记住 TOKEN_WT_77')
        if (lastUser.includes('分叉写入工作树标记')) {
          return fauxToolMsg('subagent', { prompt: '写入标记文件并汇报', fork: true, isolation: 'worktree', gate: 'test -f .forked-marker && grep -q from-fork .forked-marker', background: false }, { id: 'call-wt-fork-1' })
        }
        if (lastUser.includes('写入标记文件并汇报')) {
          assert.ok(users.some((t) => t.includes('TOKEN_WT_77')))
          return fauxToolMsg('write', { path: '.forked-marker', content: 'from-fork\n' }, { id: 'call-write-1' })
        }
        if (lastUser.includes('续接同一个分叉子代理')) {
          assert.ok(childIdForResume !== undefined)
          return fauxToolMsg('subagent', { resume: String(childIdForResume), prompt: '追加续接标记', background: false }, { id: 'call-wt-resume-1' })
        }
        if (lastUser.includes('追加续接标记')) return fauxToolMsg('write', { path: '.forked-marker', content: 'from-fork\nresumed-ok\n' }, { id: 'call-write-2' })
        if (lastUser.includes('触发 fork 与 resume 互斥报错')) {
          assert.ok(childIdForResume !== undefined)
          return fauxToolMsg('subagent', { fork: true, resume: String(childIdForResume), prompt: '不应执行', background: false }, { id: 'call-wt-conflict-1' })
        }
      }
      if (lastMsg?.role === 'toolResult' && lastMsg.toolName === 'write') {
        return fauxAssistantMessage(lastUser.includes('追加续接标记') ? '续接追加完成' : '已写入标记文件')
      }
      if (lastMsg?.role === 'toolResult' && lastMsg.toolName === 'subagent') return fauxAssistantMessage('父回合结束')
      throw new Error(`未预期的 faux 请求: lastRole=${lastMsg?.role}, lastUser=${lastUser}`)
    }
    faux.setResponses(Array.from({ length: 24 }, () => step))

    await kernel.services.profiles.save({ id: 'coder', name: '编码代理', model: 'faux/faux-2', thinkingLevel: 'low', cwd: coderStaticCwd })
    const parent = await kernel.conversations.createConversation({ profileId: 'coder', cwd: repo })
    const runTurn = async (text: string) => { await kernel.conversations.submitInput(parent.id, text); await kernel.conversations.waitForIdle(parent.id) }

    await runTurn('记住线索 TOKEN_WT_77')
    await runTurn('分叉写入工作树标记')

    const children = kernel.conversations.listConversations({ parentConversationId: parent.id })
    assert.equal(children.length, 1)
    const child = children[0]!
    assert.deepEqual({ profileId: child.profileId, model: child.model, thinkingLevel: child.thinkingLevel }, { profileId: 'coder', model: 'faux/faux-2', thinkingLevel: 'low' })
    assert.notEqual(child.cwd, repo)
    assert.notEqual(child.cwd, coderStaticCwd)
    assert.ok(gitWorktreePaths(repo).some((listed) => sameRealPath(listed, child.cwd)))
    assert.equal(gitWorktreePaths(coderStaticCwd).length, 1)
    assert.equal(existsSync(join(child.cwd, '.forked-marker')), true)
    assert.equal(existsSync(join(repo, '.forked-marker')), false)

    const forkRes = findToolResultByCallId(await kernel.conversations.getConversationDetail(parent.id, { limit: 50 }), 'call-wt-fork-1')
    assert.equal(forkRes.isError, false)
    assert.equal(forkRes.text.includes('[subagent '), false)
    assert.equal((forkRes.details?.['execution'] as Record<string, unknown> | undefined)?.['conversationId'], child.id)
    assert.ok(forkRes.text.includes('已写入标记文件'))

    const { worktrees } = (await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: Array<{ conversationId: number; path: string }> }
    assert.deepEqual(worktrees.map((w) => ({ id: w.conversationId, path: w.path })), [{ id: child.id, path: child.cwd }])

    childIdForResume = child.id
    await runTurn('续接同一个分叉子代理')
    const resumeRes = findToolResultByCallId(await kernel.conversations.getConversationDetail(parent.id, { limit: 50 }), 'call-wt-resume-1')
    assert.equal(resumeRes.isError, false)
    assert.ok(resumeRes.text.includes('续接追加完成'))
    assert.equal(readFileSync(join(child.cwd, '.forked-marker'), 'utf8'), 'from-fork\nresumed-ok\n')

    await runTurn('触发 fork 与 resume 互斥报错')
    const conflictRes = findToolResultByCallId(await kernel.conversations.getConversationDetail(parent.id, { limit: 50 }), 'call-wt-conflict-1')
    assert.equal(conflictRes.isError, true)
    assert.ok(conflictRes.text.includes('subagent_failed') && conflictRes.text.includes('fork') && conflictRes.text.includes('resume'))
    assert.equal(kernel.conversations.listConversations({ parentConversationId: parent.id }).length, 1)
  })

  it('人类会话默认后台（省略 background）subagent({ fork: true })：立即返回后台句柄，结算后 steer 汇报并可 resume', async () => {
    const { kernel, faux } = sharedEnv
    const cid = (await kernel.conversations.createConversation({ title: 'bg-default-fork', cwd: rootDir })).id
    let bgChildIdForResume: number | undefined
    const step: FauxResponseFactory = (context) => {
      const msgs = context.messages as Array<{ role?: string; content?: unknown; toolName?: string }>
      const users = userMessageTexts(msgs)
      const lastUser = users.at(-1) ?? ''
      const lastMsg = [...msgs].reverse().find((m) => m.role !== 'system')
      if (lastMsg?.role === 'user') {
        if (lastUser.includes('记住后台线索 BG_CLUE_99')) return fauxAssistantMessage('已记住 BG_CLUE_99')
        if (lastUser.includes('默认后台派发分叉子代理')) return fauxToolMsg('subagent', { prompt: '后台分叉子任务', fork: true }, { id: 'call-bg-fork-1' })
        if (lastUser.includes('后台分叉子任务')) { assert.ok(users.some((t) => t.includes('BG_CLUE_99'))); return fauxAssistantMessage('后台分叉子任务完成') }
        if (lastUser.includes('续接后台分叉')) { assert.ok(bgChildIdForResume !== undefined); return fauxToolMsg('subagent', { resume: String(bgChildIdForResume), prompt: '后台续接核验', background: false }, { id: 'call-bg-resume-1' }) }
        if (lastUser.includes('后台续接核验')) { assert.ok(users.some((t) => t.includes('后台分叉子任务'))); return fauxAssistantMessage('后台续接成功') }
      }
      if (lastMsg?.role === 'toolResult' && lastMsg.toolName === 'subagent') {
        return fauxAssistantMessage(lastUser.includes('续接后台分叉') ? '后台续接汇总完成' : '已交由后台执行')
      }
      return fauxAssistantMessage('收到后台分叉汇报')
    }
    faux.setResponses(Array.from({ length: 20 }, () => step))
    const runTurn = async (text: string) => { await kernel.conversations.submitInput(cid, text); await kernel.conversations.waitForIdle(cid) }

    await runTurn('记住后台线索 BG_CLUE_99')
    await runTurn('默认后台派发分叉子代理')

    const bgToolRes = findToolResultByCallId(await kernel.conversations.getConversationDetail(cid, { limit: 50 }), 'call-bg-fork-1')
    assert.equal(bgToolRes.isError, false)
    const bgPayload = JSON.parse(bgToolRes.text.split('\n')[0]!) as { ok?: boolean; background?: boolean; runId?: string; execution?: { conversationId?: number } }
    assert.equal(bgPayload.ok, true)
    assert.equal(bgPayload.background, true)
    const runId = bgPayload.runId!
    const bgChildId = bgPayload.execution!.conversationId!
    assert.ok(typeof runId === 'string' && typeof bgChildId === 'number')

    await waitFor(async () => {
      const { runs } = (await kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: cid })) as { runs: Array<{ id: string; status: string }> }
      const m = runs.find((r) => r.id === runId)
      return m !== undefined && m.status !== 'running'
    }, { timeoutMs: 20_000, intervalMs: 20 })

    let reportInput: { id?: unknown; origin?: unknown; meta?: { kind?: unknown; backgroundRunId?: unknown } } | undefined
    await waitFor(async () => {
      const d = await kernel.conversations.getConversationDetail(cid, { limit: 200 })
      reportInput = d.entries
        .filter((e) => e.kind === 'helmx.input')
        .map((e) => e.data as typeof reportInput)
        .find((data) => data?.meta?.backgroundRunId === runId)
      return reportInput !== undefined
    }, { timeoutMs: 20_000, intervalMs: 20 })
    assert.deepEqual({ id: reportInput?.id, origin: reportInput?.origin, kind: reportInput?.meta?.kind }, {
      id: `helmx:subagent-report:${runId}`, origin: 'agent', kind: 'subagent_report',
    })

    await kernel.conversations.waitForIdle(cid)
    bgChildIdForResume = bgChildId
    await runTurn('续接后台分叉')
    const resumeRes = findToolResultByCallId(await kernel.conversations.getConversationDetail(cid, { limit: 50 }), 'call-bg-resume-1')
    assert.equal(resumeRes.isError, false)
    assert.ok(resumeRes.text.includes('后台续接成功'))
  })
})
