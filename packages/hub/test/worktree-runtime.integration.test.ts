/**
 * worktree runtime real integration test (builtin:worktree plugin).
 * Covers: disable matrix, real isolation:worktree spawn + gate + cleanup, failure/abort preservation,
 * in-use protection, HTTP cleanup schema/auth/404, external runtime rejection, concurrent resume mutex,
 * background subagent + gate + idempotent report, sync abort metadata preservation, and fork repoRoot remap.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import { extractWorktreeExecutionMeta } from '@helmx/plugins/contracts'
import type { AgentExecutionInfo, AgentSpawnRequest } from '@helmx/protocol'
import {
  PROCESS_SCAN_SUPPORTED,
  assertSameDir,
  assertSiblingWorktreeDir,
  cleanupAllowingUnverifiedUsage,
  cleanupFailClosedThenProceed,
  nativePathFromShellOutput,
  shellQuotedFilePath,
} from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import {
  createFastTestUserToken,
  createGitTemplate,
  createHubTestApp,
  heldResponse,
  isHelmxErr,
  runTurn,
  waitFor,
  type FauxProviderHandle,
  type GitTemplate,
  type HubTestApp,
} from './helpers/hub-test-env.js'

const worktreeOf = (info: AgentExecutionInfo | undefined) => (info ? extractWorktreeExecutionMeta(info).worktree : undefined)

interface RuntimeEnv {
  app: HubTestApp
  kernel: HubTestApp['kernel']
  faux: FauxProviderHandle
  handler: (req: Request) => Promise<Response>
  token: string
  invoke: {
    cleanupWorktree(input: Record<string, unknown>): Promise<{ removed: boolean; worktreeId: string; path: string; branch: string; nodeId: string; branchDeleted: boolean; processUsage?: string }>
    inspect(runId: string): Promise<{ run: { id: string; status: string; error?: string } }>
  }
  close(): Promise<void>
}

let rootDir: string
let gitTemplate: GitTemplate
const cached: Record<string, { env: RuntimeEnv; dir: string; repo: string } | undefined> = {}

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-worktree-runtime-'))
  gitTemplate = createGitTemplate('helmx-worktree-runtime-tpl-')
})
afterAll(async () => {
  await Promise.allSettled(Object.values(cached).map((c) => c?.env.close()))
  gitTemplate?.cleanup()
  rmSync(rootDir, { recursive: true, force: true })
})

async function openRuntime(dataDir: string, cwd?: string): Promise<RuntimeEnv> {
  const { app, kernel, faux } = await createHubTestApp({ dataDir, cwd: cwd ?? dataDir })
  const handler = createHubHandler(kernel)
  const { token } = kernel.processTokens.createProcessToken()
  return {
    app, kernel, faux, handler, token,
    invoke: {
      cleanupWorktree: (input) => kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', input) as never,
      inspect: (runId) => kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as never,
    },
    async close() { await app.close().catch(() => {}) },
  }
}

async function getNamedRuntime(key: 'shared' | 'bg-shared') {
  if (!cached[key]) {
    const dir = join(rootDir, key)
    const repo = gitTemplate.cloneTo(join(dir, 'repo'))
    const env = await openRuntime(join(dir, 'data'), repo)
    cached[key] = { env, dir, repo }
  }
  return cached[key]!
}

const createParent = async (env: RuntimeEnv, repo: string, title: string) =>
  (await env.kernel.conversations.createConversation({ title, profileId: 'assistant', cwd: repo })).id

async function postCleanup(env: RuntimeEnv, input: unknown, auth = true): Promise<{ status: number; json: any }> {
  const res = await env.handler(new Request('http://127.0.0.1:3202/api/actions/builtin%3Aworktree/cleanup_worktree', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${env.token}` } : {}) },
    body: JSON.stringify({ input }),
  }))
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

async function agentReports(kernel: RuntimeEnv['kernel'], conversationId: number) {
  const detail = await kernel.conversations.getConversationDetail(conversationId, { limit: 500 })
  return detail.entries
    .filter((e) => e.kind === 'helmx.input')
    .map((e) => {
      const data = e.data as { origin?: unknown; meta?: { backgroundRunId?: unknown } } | undefined
      return {
        origin: String(data?.origin ?? ''),
        backgroundRunId: typeof data?.meta?.backgroundRunId === 'string' ? data.meta.backgroundRunId : undefined,
      }
    })
}

async function findLastToolResult(kernel: RuntimeEnv['kernel'], convId: number, needle: string) {
  const detail = await kernel.conversations.getConversationDetail(convId, { limit: 100 })
  return [...detail.entries].reverse().find((e) => e.kind === 'pi.tool-result' && JSON.stringify(e.model ?? '').includes(needle))
}

describe('worktree-runtime integration', { concurrent: true }, () => {
describe('builtin:worktree disable matrix', { sequential: true }, () => {
  it('停用 builtin:worktree：cleanup_worktree 工具即时消失、非隔离 subagent 正常、isolation:worktree 显式 unsupported_runtime 不静默降级', async () => {
    const dir = join(rootDir, 't-disable-matrix')
    const env = await openRuntime(join(dir, 'data'), gitTemplate.cloneTo(join(dir, 'repo')))
    try {
      await env.kernel.plugins.disable('builtin:worktree')
      assert.ok(!env.kernel.plugins.listTools().some((t) => t.name === 'cleanup_worktree'))
      env.faux.setResponses([fauxAssistantMessage('plain subagent done')])
      assert.equal(await env.kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'plain task' } as AgentSpawnRequest), 'plain subagent done')
      await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'iso', isolation: 'worktree' } as AgentSpawnRequest), isHelmxErr('unsupported_runtime'))
      await env.kernel.plugins.enable('builtin:worktree')
      assert.ok(env.kernel.plugins.listTools().some((t) => t.name === 'cleanup_worktree'))
    } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('shared-worktree-core', { sequential: true }, () => {
  it('spawnAgent isolation:worktree: 真实隔离树 + 托管 worktreeId + gate 在树内执行 + cleanup 默认保留分支', async () => {
    const { env, dir, repo } = await getNamedRuntime('shared')
    const parentId = await createParent(env, repo, 't1')
    let resolved: AgentExecutionInfo | undefined
    env.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'pwd > .helmx-child-pwd.txt && git branch --show-current > .helmx-child-branch.txt' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('task complete:worktree inside execute done'),
    ])
    const res = await env.kernel.agentSpawn.spawnAgent({
      parentConversationId: parentId, prompt: 'isolated task', isolation: 'worktree',
      gate: 'pwd > .helmx-gate-pwd.txt && test -f README.md', onResolved: (i) => { resolved = i },
    } as AgentSpawnRequest)
    assert.equal(res, 'task complete:worktree inside execute done')

    assert.ok(resolved && resolved.nodeId === 'local' && resolved.conversationId! > parentId)
    const wt = worktreeOf(resolved)!
    assert.ok(wt && wt.branch.startsWith('helmx/spawn-') && typeof wt.id === 'string' && wt.id.length > 0)
    assertSiblingWorktreeDir(dir, wt.path)
    assert.ok(existsSync(join(wt.path, 'README.md')) && existsSync(join(wt.path, '.helmx-child-pwd.txt')) && existsSync(join(wt.path, '.helmx-gate-pwd.txt')) && !existsSync(join(repo, '.helmx-gate-pwd.txt')))
    assertSameDir(nativePathFromShellOutput(readFileSync(join(wt.path, '.helmx-child-pwd.txt'), 'utf8')), wt.path)
    assert.equal(readFileSync(join(wt.path, '.helmx-child-branch.txt'), 'utf8').trim(), wt.branch)
    assertSameDir(nativePathFromShellOutput(readFileSync(join(wt.path, '.helmx-gate-pwd.txt'), 'utf8')), wt.path)
    assert.equal(env.kernel.conversations.getConversation(resolved.conversationId!).cwd, wt.path)

    const cleanupInput = await cleanupFailClosedThenProceed((i) => env.invoke.cleanupWorktree(i), { conversationId: resolved.conversationId, force: true })
    const cleaned = await env.invoke.cleanupWorktree(cleanupInput)
    assert.deepEqual([cleaned.removed, cleaned.worktreeId, cleaned.branchDeleted], [true, wt.id, false])
    assert.ok(!existsSync(wt.path) && execFileSync('git', ['branch', '--list', wt.branch], { cwd: repo, encoding: 'utf8' }).includes(wt.branch))
  })

  it('subagent 工具链：isolation:worktree 创建真实隔离树，tool 输出与 details 同步包含 worktree 元数据', async () => {
    const { env, dir, repo } = await getNamedRuntime('shared')
    const parentId = await createParent(env, repo, 't1b')
    assert.ok((await runTurn(env, parentId, 'derive isolated subagent', [
      fauxAssistantMessage([fauxToolCall('subagent', { prompt: 'isolated task', isolation: 'worktree', background: false })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('subagent complete'),
      fauxAssistantMessage('main turn complete'),
    ])).includes('main turn complete'))

    const toolEntry = await findLastToolResult(env.kernel, parentId, '"subagent"')
    const msg = (toolEntry?.model as Array<{ content?: Array<{ text?: string }>; details?: { execution?: { worktree?: { id?: string } } } }> | undefined)?.[0]
    const payload = JSON.parse(msg?.content?.[0]?.text ?? '{}') as { execution?: { worktree?: { id?: string; path?: string; branch?: string } } }
    assert.ok(payload.execution?.worktree?.path && payload.execution.worktree.branch && payload.execution.worktree.id)
    assert.equal(msg?.details?.execution?.worktree?.id, payload.execution.worktree.id)

    const child = env.kernel.conversations.listConversations().find((c) => c.parentConversationId === parentId)!
    assertSiblingWorktreeDir(dir, child.cwd)
    assert.ok(existsSync(child.cwd))
  })

  it('gate failed / model schema failed：保留 worktree 与未提交产物，gate 失败后 lease 释放可显式 force 清理', async () => {
    const { env, repo } = await getNamedRuntime('shared')
    // 1. gate failed
    const p1 = await createParent(env, repo, 't2a')
    let res1: AgentExecutionInfo | undefined
    env.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo wip > wip-artifact.txt' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('task complete (gate failed)'),
    ])
    await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({
      parentConversationId: p1, prompt: 'gate fail', isolation: 'worktree', gate: 'test -f never-exists.txt', onResolved: (i) => { res1 = i },
    } as AgentSpawnRequest), isHelmxErr('gate_failed'))
    const wt1 = worktreeOf(res1)!.path
    assert.ok(existsSync(wt1) && existsSync(join(wt1, 'wip-artifact.txt')))
    const cleaned = await env.invoke.cleanupWorktree(await cleanupFailClosedThenProceed((i) => env.invoke.cleanupWorktree(i), { conversationId: res1!.conversationId, force: true }))
    assert.deepEqual([cleaned.removed, cleaned.branchDeleted, existsSync(wt1)], [true, false, false])

    // 2. schema_validation_failed
    const p2 = await createParent(env, repo, 't2b')
    let res2: AgentExecutionInfo | undefined
    env.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'printf "child prior work\\n" > partial.txt' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('not JSON'),
      fauxAssistantMessage('still not JSON'),
    ])
    await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({
      parentConversationId: p2, prompt: 'schema fail', isolation: 'worktree',
      schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false },
      onResolved: (i) => { res2 = i },
    } as AgentSpawnRequest), isHelmxErr('schema_validation_failed'))
    assert.ok(existsSync(worktreeOf(res2)!.path) && existsSync(join(worktreeOf(res2)!.path, 'partial.txt')))
  })

  it('运行中占用（worktree_in_use）与运行中取消（abort）：取消前 force 清理被拒、取消后产物保留且 lease 释放可清理', async () => {
    const { env, repo } = await getNamedRuntime('shared')
    const parentId = await createParent(env, repo, 't2c-t3')
    let entered = false
    const held = heldResponse(() => { entered = true })
    env.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo ok > in-use-marker.txt' })], { stopReason: 'toolUse' }),
      held.step as never,
    ])
    const ac = new AbortController()
    let resolved: AgentExecutionInfo | undefined
    const pending = env.kernel.agentSpawn.spawnAgent({
      parentConversationId: parentId, prompt: 'long task', isolation: 'worktree', signal: ac.signal, onResolved: (i) => { resolved = i },
    } as AgentSpawnRequest)
    await waitFor(() => Boolean(worktreeOf(resolved) && existsSync(join(worktreeOf(resolved)!.path, 'in-use-marker.txt')) && entered), { timeoutMs: 10_000 })
    const childId = resolved!.conversationId!
    const wtPath = worktreeOf(resolved)!.path
    assert.equal(env.kernel.conversations.getConversation(childId).status, 'working')

    await assert.rejects(() => env.invoke.cleanupWorktree({ conversationId: childId, force: true }), isHelmxErr('worktree_in_use'))
    assert.ok(existsSync(wtPath) && existsSync(join(wtPath, 'in-use-marker.txt')))

    ac.abort()
    held.release(fauxAssistantMessage('must not as result'))
    await assert.rejects(() => pending, isHelmxErr('aborted'))
    await env.kernel.conversations.waitForIdle(childId)
    assert.ok(existsSync(wtPath) && existsSync(join(wtPath, 'in-use-marker.txt')))

    const cleaned = await env.invoke.cleanupWorktree(await cleanupFailClosedThenProceed((i) => env.invoke.cleanupWorktree(i), { conversationId: childId, force: true }))
    assert.deepEqual([cleaned.removed, cleaned.branchDeleted, existsSync(wtPath)], [true, false, false])
  })

  it('cleanup_worktree HTTP 边界校验（400/401/404）与正常清理全链路', async () => {
    const { env, repo } = await getNamedRuntime('shared')
    for (const bad of [
      { conversationId: 5, oops: true },
      { conversationId: 5, path: '/tmp/x' },
      {},
      { conversationId: 0 },
      { conversationId: 'five' },
      { conversationId: 5, force: 'yes' },
      { conversationId: 5, deleteBranch: 1 },
    ]) {
      const r = await postCleanup(env, bad)
      assert.deepEqual([r.status, r.json.error.code], [400, 'validation_error'])
    }
    const unreg = await postCleanup(env, { worktreeId: 'local:/tmp/no-such-wt' })
    assert.deepEqual([unreg.status, unreg.json.error.code], [404, 'not_found'])

    const noAuth = await postCleanup(env, { conversationId: 5 }, false)
    assert.deepEqual([noAuth.status, noAuth.json.error.code], [401, 'unauthorized'])

    const parentId = await createParent(env, repo, 't4b')
    let resolved: AgentExecutionInfo | undefined
    env.faux.setResponses([fauxAssistantMessage('complete')])
    await env.kernel.agentSpawn.spawnAgent({ parentConversationId: parentId, prompt: 'http cleanup', isolation: 'worktree', onResolved: (i) => { resolved = i } } as AgentSpawnRequest)
    const wt = worktreeOf(resolved)!
    if (!PROCESS_SCAN_SUPPORTED) {
      const rej = await postCleanup(env, { worktreeId: wt.id })
      assert.deepEqual([rej.status, rej.json.error.code, rej.json.error.details?.platform, existsSync(wt.path)], [501, 'worktree_usage_unverifiable', process.platform, true])
    }
    const ok = await postCleanup(env, cleanupAllowingUnverifiedUsage({ worktreeId: wt.id }))
    assert.deepEqual([ok.status, ok.json.removed, ok.json.branchDeleted, ok.json.path, ok.json.processUsage, existsSync(wt.path)], [
      200, true, false, wt.path, PROCESS_SCAN_SUPPORTED ? 'verified' : 'unverified', false,
    ])
    const missing = await postCleanup(env, { conversationId: 999_999 })
    assert.ok(missing.status === 404 && missing.json.error.code === 'not_found' && String(missing.json.error.message).includes('未找到'))
  })

  it('未接管外部 agentType 显式 unsupported_runtime；isolation:worktree + agentType:tier/coder 分配前 validation_error 零孤儿树', async () => {
    const { env, repo } = await getNamedRuntime('shared')
    const p1 = await createParent(env, repo, 't5d')
    await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: p1, prompt: 'ext', agentType: 'test:unclaimed' } as AgentSpawnRequest), isHelmxErr('unsupported_runtime', undefined, /test:unclaimed/))

    const p2 = await createParent(env, repo, 't5e')
    const countBefore = ((await env.kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: unknown[] }).worktrees.length
    const gitBefore = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
    await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: p2, prompt: 'tier', isolation: 'worktree', agentType: 'tier/coder' } as AgentSpawnRequest), (err: unknown) => {
      assert.ok(isHelmxErr('validation_error', 400, /tier\/coder/)(err))
      assert.ok((err as Error).message.includes('model') && !(err as Error).message.toLowerCase().includes('illegal profile id'))
      return true
    })
    assert.equal(((await env.kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: unknown[] }).worktrees.length, countBefore)
    assert.equal(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }), gitBefore)
  })

  it('同子会话并发 resume 互斥（subagent_in_use），首个 gate 与结构化输出正常完成且不派生多余子会话', async () => {
    const { env, repo } = await getNamedRuntime('shared')
    const parentId = await createParent(env, repo, 't6')
    let childId = 0, firstWtPath = ''
    env.faux.setResponses([fauxAssistantMessage('one round complete')])
    await env.kernel.agentSpawn.spawnAgent({
      parentConversationId: parentId, prompt: 'one round', isolation: 'worktree',
      onResolved: (i) => { childId = i.conversationId ?? 0; firstWtPath = worktreeOf(i)?.path ?? '' },
    } as AgentSpawnRequest)
    assert.ok(childId > 0 && firstWtPath !== '')

    let markEntered!: () => void
    const entered = new Promise<void>((r) => { markEntered = r })
    const held = heldResponse(markEntered)
    env.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo first > first-resume.txt' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { answer: 'a resume answer proposal' } })], { stopReason: 'toolUse' }),
      held.step as never,
    ])
    const first = env.kernel.agentSpawn.spawnAgent({
      parentConversationId: parentId, prompt: 'a resume', resume: String(childId),
      schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false },
      gate: 'test -f first-resume.txt', onResolved: () => {},
    } as AgentSpawnRequest)
    await Promise.race([entered, first.then(() => { throw new Error('first resume ended before held') })])
    assert.ok(existsSync(join(firstWtPath, 'first-resume.txt')))

    env.faux.setResponses([fauxAssistantMessage('second must not run')])
    await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: parentId, prompt: 'second', resume: String(childId), gate: 'true' } as AgentSpawnRequest), isHelmxErr('subagent_in_use'))

    held.release(fauxAssistantMessage('tail'))
    assert.deepEqual(await first, { answer: 'a resume answer proposal' })
    assert.equal(env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === parentId).length, 1)
  })
})

describe('createHelmx background subagent + abort + fork', { sequential: true }, () => {
  it('background subagent(isolation:worktree, gate)：运行中清理被拒、释放 gate 后终态并向父会话幂等回报 runId/worktreeId', async () => {
    const { env, repo } = await getNamedRuntime('bg-shared')
    const parentId = await createParent(env, repo, 't9')
    const releaseFile = join(repo, '.helmx-test-release.txt')
    const gateCommand = `timeout 10 sh -c 'while ! test -f ${shellQuotedFilePath(releaseFile)}; do sleep 0.01; done'`
    rmSync(releaseFile, { force: true })
    try {
      await runTurn(env, parentId, 'dispatch bg isolated subagent', [
        fauxAssistantMessage([fauxToolCall('subagent', { prompt: 'bg iso task', background: true, isolation: 'worktree', gate: gateCommand })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('bg dispatched'),
        fauxAssistantMessage('subagent bg done'),
        fauxAssistantMessage('report round done'),
        fauxAssistantMessage('report fallback'),
      ])
      const toolEntry = await findLastToolResult(env.kernel, parentId, '"subagent"')
      const toolText = JSON.stringify(toolEntry?.model ?? '')
      const runId = /runId\\?":\\?"(wf_[0-9a-f]+)/.exec(toolText)![1]!
      assert.equal((await env.invoke.inspect(runId)).run.status, 'running')

      const child = env.kernel.conversations.listConversations().find((c) => c.parentConversationId === parentId)!
      assert.ok(existsSync(child.cwd))
      await assert.rejects(() => env.invoke.cleanupWorktree({ conversationId: child.id, force: true }), (err: unknown) =>
        isHelmxErr(undefined)(err) && ['worktree_in_use', 'worktree_execution_unknown'].includes((err as { code?: string }).code ?? ''),
      )
      assert.ok(existsSync(child.cwd))

      writeFileSync(releaseFile, 'release\n')
      await waitFor(async () => (await env.invoke.inspect(runId)).run.status !== 'running', { timeoutMs: 15_000 })
      await waitFor(async () => (await agentReports(env.kernel, parentId)).some((r) => r.backgroundRunId === runId), { timeoutMs: 15_000 })
      await env.kernel.conversations.waitForIdle(parentId)
      assert.equal((await env.invoke.inspect(runId)).run.status, 'completed')

      const reports = (await agentReports(env.kernel, parentId)).filter((r) => r.backgroundRunId === runId)
      assert.deepEqual(reports, [{ origin: 'agent', backgroundRunId: runId }])

      const toolMsg = (toolEntry!.model as Array<{ content?: Array<{ text?: string }> }>)[0]
      const wtId = (JSON.parse(toolMsg?.content?.[0]?.text ?? '{}') as { execution?: { worktree?: { id?: string } } }).execution?.worktree?.id!
      assert.ok(wtId.length > 0)
      const reportTexts = (await env.kernel.conversations.getConversationDetail(parentId, { limit: 200 })).entries
        .filter((e) => e.kind === 'helmx.input')
        .map((e) => String((e.data as { text?: unknown } | undefined)?.text ?? ''))
        .filter((t) => t.includes(runId))
      assert.ok(reportTexts.some((t) => {
        const s = t.indexOf('{'), e = t.lastIndexOf('}')
        return s >= 0 && e > s && (JSON.parse(t.slice(s, e + 1)) as { execution?: { worktree?: { id?: string } } }).execution?.worktree?.id === wtId
      }))
    } finally {
      try {
        writeFileSync(releaseFile, 'release\n')
        await env.kernel.conversations.waitForIdle(parentId).catch(() => {})
        for (const c of env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === parentId)) {
          await env.kernel.conversations.waitForIdle(c.id).catch(() => {})
        }
        rmSync(releaseFile, { force: true })
      } catch { /* best-effort */ }
    }
  })

  it('sync subagent(isolation:worktree) 被父会话 abort 时在 tool result 与 details 中保留 worktree 元数据且可按 worktreeId 清理', async () => {
    const { env, repo } = await getNamedRuntime('bg-shared')
    const parentId = await createParent(env, repo, 't-sync-wt-abort')
    let childEntered = false
    let releaseChildHang: (() => void) | undefined
    const abortableHang = (_ctx: unknown, opts?: { signal?: AbortSignal }) => new Promise<AssistantMessage>((resolve, reject) => {
      childEntered = true
      const onAbort = () => reject(new Error('child stream aborted by signal'))
      if (opts?.signal?.aborted) { onAbort(); return }
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
      releaseChildHang = () => { opts?.signal?.removeEventListener('abort', onAbort); resolve(fauxAssistantMessage('released')) }
    })
    env.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('subagent', { prompt: 'sync abort', isolation: 'worktree', background: false }, { id: 'call-sync-wt-abort' })], { stopReason: 'toolUse' }),
      abortableHang as never,
      fauxAssistantMessage('aborted child should not answer'),
    ])
    try {
      await env.kernel.conversations.submitInput(parentId, 'run sync worktree subagent and abort it')
      await waitFor(() => childEntered && env.kernel.conversations.listConversations().some((c) => c.parentConversationId === parentId), { timeoutMs: 10_000 })
      const child = env.kernel.conversations.listConversations().find((c) => c.parentConversationId === parentId)!
      assert.ok(existsSync(child.cwd))

      await env.kernel.conversations.abortConversation(parentId)
      await env.kernel.conversations.waitForIdle(parentId)
      await env.kernel.conversations.waitForIdle(child.id)

      const toolEntry = await findLastToolResult(env.kernel, parentId, '"call-sync-wt-abort"')
      const msg = (toolEntry?.model as Array<{
        isError?: boolean
        content?: Array<{ text?: string }>
        details?: { ok?: boolean; status?: string; execution?: { conversationId?: number; worktree?: { id?: string; path?: string; branch?: string } } }
      }> | undefined)?.[0]
      assert.ok(msg?.isError === true && msg.details?.ok === false && msg.details?.status === 'aborted' && msg.details?.execution?.conversationId === child.id)
      const fullText = (msg.content ?? []).map((b) => b.text ?? '').join('\n')
      assert.match(fullText, /Tool subagent was aborted/)
      const wt = msg.details.execution.worktree!
      assert.ok(wt.id && wt.path && wt.branch && existsSync(wt.path))
      const visible = JSON.parse(fullText.slice(fullText.indexOf('{'), fullText.lastIndexOf('}') + 1)) as { execution?: { worktree?: { id?: string; path?: string; branch?: string } } }
      assert.deepEqual([visible.execution?.worktree?.id, visible.execution?.worktree?.path, visible.execution?.worktree?.branch], [wt.id, wt.path, wt.branch])

      const cleaned = await env.invoke.cleanupWorktree(await cleanupFailClosedThenProceed((i) => env.invoke.cleanupWorktree(i), { worktreeId: wt.id, deleteBranch: true }))
      assert.deepEqual([cleaned.removed, cleaned.branchDeleted, existsSync(wt.path)], [true, true, false])
    } finally { releaseChildHang?.() }
  })

  it('HTTP user fork worktree 子会话在清理前后均映射为 repoRoot 的顶层 human 会话并可继续运行', async () => {
    const { env, dir, repo } = await getNamedRuntime('bg-shared')
    const userToken = await createFastTestUserToken(join(dir, 'data'))
    const parentId = await createParent(env, repo, 't-wt-fork-cwd')
    await runTurn(env, parentId, 'spawn worktree child for fork', [
      fauxAssistantMessage([fauxToolCall('subagent', { prompt: 'fork task', isolation: 'worktree', background: false }, { id: 'call-wt-fork-src' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('worktree child finished'),
      fauxAssistantMessage('parent settled after child'),
      fauxAssistantMessage('forked after cleanup turn reply'),
    ])
    const child = env.kernel.conversations.listConversations().find((c) => c.parentConversationId === parentId)!
    assert.equal(child.ownedBy, 'helmx')
    assertSiblingWorktreeDir(dir, child.cwd)

    const forkChild = async (title: string) => {
      const res = await env.handler(new Request(`http://127.0.0.1:3202/api/conversations/${child.id}/fork`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${userToken}` }, body: JSON.stringify({ title }),
      }))
      assert.equal(res.status, 201)
      const body = JSON.parse(await res.text()) as { id: number; parentConversationId?: number; ownedBy?: string; tags: string[]; cwd: string }
      assert.deepEqual([body.parentConversationId, body.ownedBy, body.tags], [undefined, 'human', []])
      assertSameDir(body.cwd, repo)
      return body
    }

    const before = await forkChild('fork before wt cleanup')
    const sdkConv = await (env.kernel as unknown as { harness: { conversation(id: never, ctx: unknown): Promise<{ agent(ctx: unknown): Promise<{ cwd: string }> } | undefined> } }).harness.conversation(before.id as never, BACKGROUND_CONTEXT)
    assertSameDir((await sdkConv!.agent(BACKGROUND_CONTEXT)).cwd, repo)

    const cleaned = await env.invoke.cleanupWorktree(await cleanupFailClosedThenProceed((i) => env.invoke.cleanupWorktree(i), { conversationId: child.id, deleteBranch: true }))
    assert.deepEqual([cleaned.removed, existsSync(child.cwd)], [true, false])

    const after = await forkChild('fork after wt cleanup')
    assert.equal(await runTurn(env, after.id, 'continue in durable repoRoot'), 'forked after cleanup turn reply')
  })
})
})
