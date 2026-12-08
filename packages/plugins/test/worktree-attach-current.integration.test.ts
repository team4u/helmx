/**
 * `worktree_attach_current` / `worktree_detach_current`（当前会话原地取得受管 worktree，不派子代理）：
 * 1) 真实内核 + faux provider 端到端：运行中的回合里 attach 之后，同一会话后续 bash / write 与下一轮模型请求
 *    真实使用新的 `(nodeId, cwd)`（`<runtime_environment>` / `<worktree_context>` 重投影），历史仍是同一会话，
 *    没有 child conversation，也没有自动派子代理；下一回合（新 run）仍落在工作树里；
 * 2) 重复 attach 幂等复用、并发 attach 只分配一棵工作树；
 * 3) detach 恢复原目录并解绑，未合入分支绝不自动删除；`cleanup: true` 复用 cleanup_worktree 门禁并如实报告拒绝；
 * 4) 脏源仓 / restrictToCwd / 离线节点 / 非 Git 目录 / 无会话上下文显式拒绝且不留半成品；
 * 5) 分配成功但会话切换失败时补偿回收（回收也被拒绝时如实上报坐标），子代理派生的工作树不可 detach。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { Message } from '@earendil-works/pi-ai'
import type { KernelRuntime } from '@helmx/kernel'
import { HelmxError, type NodePathUsage, type Profile } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { assertSameDir, nativePathFromShellOutput } from '@helmx/test-kit/node'
import { createWorktreePlugin, WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import type { ManagedWorktreeRecord } from '../src/worktree/worktree-store.js'
import type { AttachCurrentResult, DetachCurrentResult } from '../src/worktree/isolation-types.js'
import {
  MemoryKvStore,
  cleanupWorktreeLikeUser,
  createGitTemplate,
  hubProcessScanSupported,
  sameRealPath,
  useTempDir,
  type GitTemplate,
} from './helpers/plugin-test-env.js'
import { assertHelmxReject, createWorktreeHostBackendFixture, openWorkflowPluginHost } from './helpers/native-worktree-harness.js'
import { openMinimalRuntime } from './helpers/plugin-test-env.js'

interface AttachEnv {
  root: string
  repoDir: string
  kernel: KernelRuntime
  gitTemplate: GitTemplate
  faux: Awaited<ReturnType<typeof openMinimalRuntime>>['faux']
}

const gitTemplate = createGitTemplate()
afterAll(() => gitTemplate.cleanup())

/** 共享一个真实内核（faux 响应脚本是实例级全局状态，测试必须 sequential）。 */
let shared: Awaited<ReturnType<typeof openMinimalRuntime>> | undefined

beforeAll(async () => {
  shared = await openMinimalRuntime([createWorktreePlugin()], { prefix: 'helmx-wt-attach-rt-' })
})
afterAll(async () => {
  await shared?.close()
})

/** 在调用方已创建的临时根下克隆模板仓库并挂到共享内核。 */
function envFor(root: string): AttachEnv {
  if (shared === undefined) throw new Error('shared runtime missing')
  const repoDir = join(root, 'repo')
  gitTemplate.cloneTo(repoDir)
  return { root, repoDir, kernel: shared.kernel, gitTemplate, faux: shared.faux }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function worktreeDirs(root: string): string[] {
  const base = join(root, '.helmx-worktrees')
  return existsSync(base) ? readdirSync(base).sort() : []
}

async function listRecords(kernel: KernelRuntime): Promise<ManagedWorktreeRecord[]> {
  const result = (await kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as {
    worktrees: ManagedWorktreeRecord[]
  }
  return result.worktrees
}

function activeFor(records: ManagedWorktreeRecord[], conversationId: number): ManagedWorktreeRecord[] {
  return records.filter((r) => r.status === 'active' && r.conversationId === conversationId)
}

async function attach(kernel: KernelRuntime, conversationId: number): Promise<AttachCurrentResult> {
  return (await kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId })) as AttachCurrentResult
}

async function detach(kernel: KernelRuntime, conversationId: number, input: Record<string, unknown> = {}): Promise<DetachCurrentResult> {
  return (await kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', input, { conversationId })) as DetachCurrentResult
}

interface RequestMeta {
  sections: Record<string, string>
  toolNames: string[]
  messages: readonly Message[]
}

function captureRequest(messages: unknown): RequestMeta {
  const sections: Record<string, string> = {}
  const toolNames: string[] = []
  for (const m of messages as Array<Record<string, unknown>>) {
    if (m['role'] === 'system') {
      const raw = m['sections']
      if (raw !== null && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof v === 'string') sections[k] = v
        }
      }
      for (const tool of (m['toolsAdded'] as Array<{ name?: unknown }> | undefined) ?? []) {
        if (typeof tool.name === 'string') toolNames.push(tool.name)
      }
    }
  }
  return { sections, toolNames, messages: messages as Message[] }
}

/** 某次模型请求可见的指定工具结果（历史累计；需要「本轮」结果时取最后一项）。 */
function toolResultsOf(meta: RequestMeta, toolName: string): Array<{ text: string; isError: boolean }> {
  return meta.messages
    .filter((m): m is Extract<Message, { role: 'toolResult' }> => m.role === 'toolResult' && m.toolName === toolName)
    .map((m) => ({ text: m.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('\n'), isError: m.isError }))
}

function lastToolResult(meta: RequestMeta, toolName: string): { text: string; isError: boolean } | undefined {
  return toolResultsOf(meta, toolName).at(-1)
}

describe('worktree_attach_current / worktree_detach_current (real kernel + faux provider)', { sequential: true }, () => {
  test('运行中的回合 attach 后，同会话后续 bash/write 与下一轮模型请求真实落在工作树；下一回合仍在工作树；无 child conversation', async (t) => {
    const env = envFor(useTempDir(t, 'helmx-wt-attach-'))
    const { kernel, faux, repoDir } = env
    const conversationsBefore = kernel.conversations.listConversations().map((c) => c.id)
    const conv = await kernel.conversations.createConversation({ title: 'attach e2e', profileId: 'assistant', cwd: repoDir })
    assert.ok(sameRealPath(conv.cwd, repoDir))

    const requests: RequestMeta[] = []
    let step = 0
    faux.setResponses(
      Array.from({ length: 6 }, () => (ctx: { messages: unknown[] }) => {
        const meta = captureRequest(ctx.messages)
        requests.push(meta)
        step += 1
        if (step === 1) {
          return fauxAssistantMessage([fauxToolCall('worktree_attach_current', {})], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          // 同一回合的下一轮工具调用：必须已经在新 cwd 执行。
          return fauxAssistantMessage(
            [
              fauxToolCall('bash', { command: 'pwd' }),
              fauxToolCall('write', { path: 'attached.txt', content: 'from-attached' }),
            ],
            { stopReason: 'toolUse' },
          )
        }
        if (step === 4) {
          // 下一回合（新 run）：目录切换必须已持久生效。
          return fauxAssistantMessage([fauxToolCall('bash', { command: 'pwd && cat attached.txt' })], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage('done')
      }),
    )

    await kernel.conversations.submitInput(conv.id, '请在隔离 worktree 里干活')
    await kernel.conversations.waitForIdle(conv.id)
    await kernel.conversations.submitInput(conv.id, '继续')
    await kernel.conversations.waitForIdle(conv.id)

    assert.equal(requests.length, 5, '两回合共 5 次模型请求（3 + 2）')
    const records = await listRecords(kernel)
    const record = activeFor(records, conv.id)[0]
    assert.ok(record, 'attach 后必须有一条绑定本会话的活跃登记')
    const worktreePath = record.path
    assert.equal(record.attachOrigin?.cwd, repoDir)
    assert.equal(record.attachOrigin?.nodeId, 'local')
    assert.equal(record.dirtySource, false)
    assert.ok(requests[0]!.toolNames.includes('worktree_attach_current'), '直投模型工具 worktree_attach_current 必须在工具声明里')
    assert.ok(requests[0]!.toolNames.includes('worktree_detach_current'))

    // 请求 1（attach 前）：runtime-env 指向源仓库，无 worktree 上下文段。
    assert.ok((requests[0]!.sections['profile.runtime-env'] ?? '').includes(`cwd="${repoDir}"`), 'runtime-env cwd 必须指向源仓库')
    assert.equal('builtin:worktree.context' in requests[0]!.sections, false)
    // 请求 2（同回合 attach 之后的下一轮模型请求）：runtime_env 与 <worktree_context> 都已切到工作树。
    assert.ok((requests[1]!.sections['profile.runtime-env'] ?? '').includes(`cwd="${worktreePath}"`), 'attach 后 runtime-env cwd 必须指向工作树')
    assert.match(requests[1]!.sections['builtin:worktree.context'] ?? '', /<worktree_context>/)
    assert.ok((requests[1]!.sections['builtin:worktree.context'] ?? '').includes(worktreePath))
    // 同回合后续工具调用真实落在工作树：pwd 输出 = 工作树路径，write 写进了工作树而不是源仓库。
    const attachResult = toolResultsOf(requests[1]!, 'worktree_attach_current')[0]
    assert.ok(attachResult && !attachResult.isError, 'worktree_attach_current 工具结果必须成功')
    assert.ok(attachResult.text.includes(worktreePath))
    assert.ok(attachResult.text.includes('切换'))
    const [pwdResult, writeResult] = [
      toolResultsOf(requests[2]!, 'bash')[0],
      toolResultsOf(requests[2]!, 'write')[0],
    ]
    assert.ok(pwdResult && !pwdResult.isError, 'bash pwd 必须成功')
    assertSameDir(nativePathFromShellOutput(pwdResult.text), worktreePath, `bash pwd 必须在工作树里执行：${pwdResult.text}`)
    assert.ok(writeResult && !writeResult.isError, 'write 必须成功')
    assert.equal(existsSync(join(worktreePath, 'attached.txt')), true, 'attached.txt 必须写进工作树')
    assert.equal(existsSync(join(repoDir, 'attached.txt')), false, 'attached.txt 不得写进源仓库')
    // 下一回合（新 run）仍在工作树里执行。
    const nextTurn = lastToolResult(requests[4]!, 'bash')
    assert.ok(nextTurn && !nextTurn.isError && nextTurn.text.includes('from-attached'), `下一回合 bash 必须在工作树里读到 attached.txt：${nextTurn?.text}`)
    assertSameDir(nativePathFromShellOutput(nextTurn.text.split(/\r?\n/, 1)[0]!), worktreePath, '下一回合 bash pwd 必须仍在工作树里执行')

    // 历史仍是同一会话：没有 child conversation、没有自动派子代理；持久化 cwd 已切换。
    const summary = kernel.conversations.getConversation(conv.id)
    assert.equal(summary.cwd, worktreePath)
    assert.equal(summary.nodeId ?? 'local', 'local')
    assert.equal(summary.parentConversationId, undefined)
    const conversations = kernel.conversations.listConversations()
    assert.deepEqual(
      conversations.map((c) => c.id).filter((id) => !conversationsBefore.includes(id)),
      [conv.id],
      '除本会话外没有新会话（无 child conversation、无自动子代理）',
    )
    assert.equal(conversations.some((c) => c.parentConversationId === conv.id), false)
    assert.equal(records.filter((r) => r.status === 'active').length, 1)
  })

  test('重复 attach 幂等复用；并发 attach 只分配一棵工作树', async (t) => {
    const env = envFor(useTempDir(t, 'helmx-wt-attach-'))
    const { kernel, repoDir, root } = env
    const conv = await kernel.conversations.createConversation({ title: 'idempotent', profileId: 'assistant', cwd: repoDir })

    const [first, second] = (await Promise.all([attach(kernel, conv.id), attach(kernel, conv.id)])) as [AttachCurrentResult, AttachCurrentResult]
    const allocated = [first, second].filter((r) => !r.reused)
    const reused = [first, second].filter((r) => r.reused)
    assert.equal(allocated.length, 1, '并发 attach 必须恰好分配一次')
    assert.equal(reused.length, 1, '并发 attach 的后到者必须复用')
    assert.equal(reused[0]!.worktreeId, allocated[0]!.worktreeId)
    assert.equal(reused[0]!.switched, false, '后到者看到会话已在工作树上，不再改目录')
    assert.equal(allocated[0]!.switched, true)
    assert.equal(worktreeDirs(root).length, 1)
    assert.equal(activeFor(await listRecords(kernel), conv.id).length, 1)
    assert.equal(kernel.conversations.getConversation(conv.id).cwd, allocated[0]!.path)

    const third = await attach(kernel, conv.id)
    assert.equal(third.reused, true)
    assert.equal(third.switched, false)
    assert.equal(third.worktreeId, allocated[0]!.worktreeId)
    assert.equal(worktreeDirs(root).length, 1, '重复 attach 不新建目录')
  })

  test('detach 恢复原目录并解绑、撤除上下文段；未合入分支保留；cleanup 复用门禁如实报告拒绝；未 attach 时 404', async (t) => {
    const env = envFor(useTempDir(t, 'helmx-wt-attach-'))
    const { kernel, faux, repoDir, root } = env
    const conv = await kernel.conversations.createConversation({ title: 'detach', profileId: 'assistant', cwd: repoDir })

    await assertHelmxReject(() => detach(kernel, conv.id), 'not_found', (e) => assert.equal(e.status, 404))

    const attached = await attach(kernel, conv.id)
    const worktreePath = attached.path
    const branch = attached.branch
    writeFileSync(join(worktreePath, 'wip.txt'), 'uncommitted', 'utf8')

    // 脏工作树：cleanup 被门禁拒绝，但解绑与目录恢复已完成，工作树与分支保留。
    const refusedDirty = await detach(kernel, conv.id, { cleanup: true, deleteBranch: true })
    assert.equal(refusedDirty.cwdRestored, true)
    assert.equal(refusedDirty.restoredCwd, repoDir)
    assert.equal(refusedDirty.worktreeRetained, true)
    assert.equal(refusedDirty.branchDeleted, false)
    assert.equal(refusedDirty.cleanupRefused?.code, 'worktree_dirty')
    assert.equal(existsSync(worktreePath), true, '脏工作树不得被删除')
    let record = (await listRecords(kernel)).find((r) => r.id === attached.worktreeId)!
    assert.equal(record.status, 'active')
    assert.equal(record.conversationId, undefined, 'detach 必须解除会话绑定')
    assert.equal(record.attachOrigin?.cwd, repoDir, 'attachOrigin 保留供再次 attach / 诊断')
    assert.equal(kernel.conversations.getConversation(conv.id).cwd, repoDir)

    // 解绑后下一回合不再注入 <worktree_context>。
    const sections: Record<string, string> = {}
    faux.setResponses([
      (ctx: { messages: unknown[] }) => {
        Object.assign(sections, captureRequest(ctx.messages).sections)
        return fauxAssistantMessage('ok')
      },
    ])
    await kernel.conversations.submitInput(conv.id, '继续')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal('builtin:worktree.context' in sections, false)
    assert.ok((sections['profile.runtime-env'] ?? '').includes(`cwd="${repoDir}"`), 'detach 后 runtime-env cwd 必须恢复源仓库')

    // 再次 attach：复用同一棵树并把目录对齐回去（reused + switched）。
    const again = await attach(kernel, conv.id)
    assert.equal(again.reused, true)
    assert.equal(again.switched, true)
    assert.equal(again.worktreeId, attached.worktreeId)
    assert.equal(kernel.conversations.getConversation(conv.id).cwd, worktreePath)
    git(worktreePath, ['add', 'wip.txt'])
    git(worktreePath, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'feat: wip'])

    // 已提交但未合入：仍拒绝清理（未合入提交绝不自动删除），分支保留。
    const refusedUnmerged = await detach(kernel, conv.id, { cleanup: true, deleteBranch: true })
    assert.equal(refusedUnmerged.cwdRestored, true)
    assert.equal(refusedUnmerged.cleanupRefused?.code, 'worktree_dirty')
    assert.equal(refusedUnmerged.worktreeRetained, true)
    assert.equal(refusedUnmerged.branchDeleted, false)
    assert.ok(git(repoDir, ['branch', '--list', branch]).includes(branch), '未合入分支必须保留')
    assert.equal(existsSync(worktreePath), true)

    // 再次 attach 回到同一棵树（复用保留的提交），合入后用户在会话仍绑定时显式清理
    // （Linux 真实 /proc 扫描；非 Linux 显式承担 allowUnverifiedUsage）。
    const rebound = await attach(kernel, conv.id)
    assert.equal(rebound.reused, true)
    assert.equal(rebound.switched, true)
    assert.equal(rebound.worktreeId, attached.worktreeId)
    assert.equal(git(worktreePath, ['log', '-1', '--format=%s']).includes('feat: wip'), true, '保留的提交不丢')
    git(repoDir, ['merge', '-q', '--no-edit', branch])
    const cleaned = await cleanupWorktreeLikeUser(kernel, { worktreeId: attached.worktreeId, deleteBranch: true })
    assert.equal(cleaned.removed, true)
    assert.equal(cleaned.branchDeleted, true)
    assert.equal(existsSync(worktreePath), false)
    record = (await listRecords(kernel)).find((r) => r.id === attached.worktreeId)!
    assert.equal(record.status, 'removed')
    assert.equal(record.conversationId, conv.id, '会话仍绑定的登记被外部清理后保留绑定，供 detach 恢复目录')
    assert.equal(worktreeDirs(root).length, 0)
    if (hubProcessScanSupported(kernel)) assert.equal(cleaned.processUsage, 'verified')

    // 会话仍指向已被清理的工作树：detach 仍恢复原目录（不重复清理，如实报告已移除）。
    assert.equal(kernel.conversations.getConversation(conv.id).cwd, worktreePath)
    const afterRemoval = await detach(kernel, conv.id, { cleanup: true })
    assert.equal(afterRemoval.cwdRestored, true)
    assert.equal(afterRemoval.restoredCwd, repoDir)
    assert.equal(afterRemoval.cleanup?.removed, false)
    assert.equal(afterRemoval.cleanupRefused, undefined)
    assert.equal(afterRemoval.worktreeRetained, false)
    assert.equal(kernel.conversations.getConversation(conv.id).cwd, repoDir)
    await assertHelmxReject(() => detach(kernel, conv.id), 'not_found')
    // 登记已移除：再次 attach 分配新树，而不是复用已清理的记录。
    const fresh = await attach(kernel, conv.id)
    assert.equal(fresh.reused, false)
    assert.notEqual(fresh.worktreeId, attached.worktreeId)
  })

  test('脏源仓 / restrictToCwd / 离线节点 / 非 Git 目录 / 无会话上下文均显式拒绝且不留半成品', async (t) => {
    const env = envFor(useTempDir(t, 'helmx-wt-attach-'))
    const { kernel, root, gitTemplate: template } = env
    const before = worktreeDirs(root).length

    // 1) 脏源仓：未提交改动不会被带进新树，拒绝而不是像 dirtySource 警告那样继续。
    const dirtyRepo = join(root, 'dirty')
    template.cloneTo(dirtyRepo)
    writeFileSync(join(dirtyRepo, 'uncommitted.txt'), 'x', 'utf8')
    const dirtyConv = await kernel.conversations.createConversation({ title: 'dirty', profileId: 'assistant', cwd: dirtyRepo })
    const dirtyErr = await assertHelmxReject(() => attach(kernel, dirtyConv.id), 'worktree_dirty_source', (e) => assert.equal(e.status, 409))
    assert.ok(dirtyErr.message.includes('git add / git commit 或 git stash'), '错误信息必须给出下一步')
    assert.equal(kernel.conversations.getConversation(dirtyConv.id).cwd, dirtyRepo, '拒绝时会话目录不得被改动')

    // 2) restrictToCwd：工作目录边界被 Profile 钉死，拒绝切换。
    await kernel.profiles.save({ id: 'pinned-role', name: 'Pinned', restrictToCwd: true, cwd: env.repoDir })
    const pinnedConv = await kernel.conversations.createConversation({ title: 'pinned', profileId: 'pinned-role', cwd: env.repoDir })
    await assertHelmxReject(() => attach(kernel, pinnedConv.id), 'path_outside_workspace', (e) => {
      assert.equal(e.status, 403)
      assert.equal((e.details as { profileId?: string }).profileId, 'pinned-role')
    })
    assert.equal(kernel.conversations.getConversation(pinnedConv.id).cwd, env.repoDir)

    // 3) 离线节点：绝不回退本机。
    const offlineConv = await kernel.conversations.createConversation({ title: 'offline', profileId: 'assistant', cwd: env.repoDir, nodeId: 'gpu-box' })
    await assertHelmxReject(() => attach(kernel, offlineConv.id), 'node_offline', (e) => {
      assert.equal(e.status, 409)
      assert.equal((e.details as { nodeId?: string }).nodeId, 'gpu-box')
    })

    // 4) 非 Git 目录。
    const plainDir = join(root, 'plain')
    mkdirSync(plainDir, { recursive: true })
    const plainConv = await kernel.conversations.createConversation({ title: 'plain', profileId: 'assistant', cwd: plainDir })
    await assertHelmxReject(() => attach(kernel, plainConv.id), 'not_a_git_repo', (e) => assert.equal(e.status, 400))

    // 5) 无会话上下文（CLI 未传 --current / 人工 HTTP）。
    await assertHelmxReject(() => kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}), 'validation_error', (e) => {
      assert.equal(e.status, 400)
      assert.ok(e.message.includes('--current'))
    })
    await assertHelmxReject(() => kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {}), 'validation_error')

    assert.equal(worktreeDirs(root).length, before, '所有拒绝路径都不得创建工作树目录')
    assert.equal(activeFor(await listRecords(kernel), dirtyConv.id).length, 0)
    assert.equal(activeFor(await listRecords(kernel), pinnedConv.id).length, 0)
    assert.equal(activeFor(await listRecords(kernel), offlineConv.id).length, 0)
  })
})

describe('worktree_attach_current 补偿与边界（真实 PluginHost + 本机真实 Git 端口）', () => {
  test('分配成功但会话切换失败：解绑并按 cleanup 规则回收，不留孤儿工作树；回收被拒时如实上报坐标', async (t) => {
    const root = useTempDir(t, 'helmx-wt-attach-comp-')
    const repoDir = join(root, 'repo')
    gitTemplate.cloneTo(repoDir)
    const dataDir = join(root, 'data')
    const docs = new MemoryKvStore()
    const sessionDocs = {
      get: () => undefined,
      put: () => {},
      delete: () => {},
      deletePlugin: () => {},
      listConversationIds: () => [],
      flush: async () => {},
    }
    const openHost = (backendOverrides: Parameters<typeof openWorkflowPluginHost>[0]['backendOverrides']) =>
      openWorkflowPluginHost({ repoDir, dataDir, docs, plugins: 'worktree-only', backendOverrides })
    const portOverrides = {
      profiles: {
        ...createWorktreeHostBackendFixture().profiles,
        get: async () => makeProfileForTest(),
      },
      nodeIpc: { isOnline: () => true },
    }

    // 1) 切换失败且补偿回收成功：工作树目录移除、登记 removed、无活跃记录、git 侧无残留登记。
    const injected = new HelmxError('internal_error', 'simulated conversation configure failure', 500)
    const { host, close } = await openHost({
      ...portOverrides,
      updateConversation: async () => {
        throw injected
      },
    })
    try {
      let caught: unknown
      try {
        await host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: 7 })
      } catch (error) {
        caught = error
      }
      if (process.platform === 'win32') {
        // win32 没有进程占用扫描（仅 Linux /proc），补偿回收按 cleanup 规则必被 worktree_usage_unverifiable 拒绝：
        // 与下方「回收被拒」同一语义（登记 active 但已解绑、目录保留），这是非 Linux 节点的既定保守行为。
        assert.ok(caught instanceof HelmxError && caught.code === 'worktree_attach_failed', `win32 补偿被拒应抛 worktree_attach_failed，实际：${String(caught)}`)
        const details = caught.details as { compensationError: string }
        assert.ok(details.compensationError.includes('worktree_usage_unverifiable'), `应携带占用不可核验原因：${details.compensationError}`)
        const records = (await host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }
        const orphan = records.worktrees.find((r) => r.parentConversationId === 7)
        assert.ok(orphan !== undefined && orphan.status === 'active', '补偿被拒时登记保留')
        assert.equal(orphan.conversationId, undefined, '补偿先解绑，工作树不再阻塞会话')
        assert.equal(existsSync(orphan.path), true, '回收被拒时目录如实保留')
        // 与下方「回收被拒」一致：用户显式承担风险后按常规清理规则回收；同时让 root 恢复干净，
        // 本用例第 2 部分在同一 root 下再分配时目录计数仍为 1。
        const reclaimed = (await host.invokeAction(WORKTREE_PLUGIN_ID, 'cleanup_worktree', {
          worktreeId: orphan.id,
          force: true,
          allowUnverifiedUsage: true,
        })) as { removed: boolean }
        assert.equal(reclaimed.removed, true)
        assert.equal(existsSync(orphan.path), false)
      } else {
        assert.equal(caught, injected, '补偿成功后原样抛出原始切换失败')
        const records = (await host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }
        assert.equal(records.worktrees.length, 1, '登记保留为审计记录')
        assert.equal(records.worktrees[0]!.status, 'removed')
        assert.equal(records.worktrees[0]!.conversationId, undefined, '补偿解绑后不再绑定会话')
        assert.equal(records.worktrees[0]!.attachOrigin?.cwd, repoDir)
        assert.equal(worktreeDirs(root).length, 0, '补偿必须移除工作树目录')
        assert.equal(git(repoDir, ['worktree', 'list', '--porcelain']).includes('.helmx-worktrees'), false)
      }
    } finally {
      await close()
    }

    // 2) 切换失败且补偿回收也被拒绝：抛 worktree_attach_failed 并带坐标；登记 active 但已解绑。
    const { host: host2, close: close2 } = await openHost({
      ...portOverrides,
      updateConversation: async () => {
        throw new Error('configure boom')
      },
      inspectNodePathUsage: async (): Promise<NodePathUsage> => {
        throw new HelmxError('path_usage_not_supported', 'no /proc here', 501, { platform: 'sunos' })
      },
    })
    try {
      await assertHelmxReject(
        () => host2.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: 8 }),
        'worktree_attach_failed',
        (e) => {
          assert.equal(e.status, 502)
          const details = e.details as { worktreeId: string; compensationError: string }
          assert.ok(details.worktreeId.startsWith('local:'))
          assert.ok(details.compensationError.includes('worktree_usage_unverifiable'))
          assert.ok(e.message.includes(details.worktreeId))
        },
      )
      const records = (await host2.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }
      const orphan = records.worktrees.find((r) => r.status === 'active' && r.parentConversationId === 8)!
      assert.ok(orphan, '补偿被拒时登记保留')
      assert.equal(orphan.conversationId, undefined, '补偿先解绑，工作树不再阻塞会话')
      assert.equal(existsSync(orphan.path), true, '回收被拒时目录如实保留')
      assert.equal(worktreeDirs(root).length, 1)
      // 用户显式承担风险后可按常规清理规则回收。
      const cleaned = (await host2.invokeAction(WORKTREE_PLUGIN_ID, 'cleanup_worktree', {
        worktreeId: orphan.id,
        force: true,
        allowUnverifiedUsage: true,
      })) as { removed: boolean }
      assert.equal(cleaned.removed, true)
      assert.equal(existsSync(orphan.path), false)
    } finally {
      await close2()
    }
  })

  test('子代理派生绑定的工作树没有 attachOrigin：detach 显式拒绝，不解除绑定也不改目录', async (t) => {
    const root = useTempDir(t, 'helmx-wt-attach-origin-')
    const repoDir = join(root, 'repo')
    gitTemplate.cloneTo(repoDir)
    const docs = new MemoryKvStore()
    const { host, close } = await openWorkflowPluginHost({
      repoDir,
      dataDir: join(root, 'data'),
      docs,
      plugins: 'worktree-only',
      backendOverrides: {
        profiles: {
          ...createWorktreeHostBackendFixture().profiles,
          get: async () => makeProfileForTest(),
        },
        nodeIpc: { isOnline: () => true },
      },
    })
    try {
      const acquired = (await host.invokeAction(
        WORKTREE_PLUGIN_ID,
        'acquire_worktree',
        { conversationId: 42, parentConversationId: 42, hold: { holdId: 'swarm:worker', label: 'swarm worker' } },
        {},
        { surface: 'plugin', callerPluginId: 'builtin:swarm' },
      )) as { worktreeId: string; path: string }
      await assertHelmxReject(
        () => host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {}, { conversationId: 42 }),
        'worktree_not_attached',
        (e) => {
          assert.equal(e.status, 409)
          assert.ok(e.message.includes('cleanup_worktree'))
        },
      )
      const records = (await host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }
      const record = records.worktrees.find((r) => r.id === acquired.worktreeId)!
      assert.equal(record.conversationId, 42, '子代理绑定不得被 detach 解除')
      assert.equal(record.status, 'active')
    } finally {
      await close()
    }
  })
})

/** 最小 Profile 形状（仅 restrictToCwd 判定需要）。 */
function makeProfileForTest(): Profile {
  return { id: 'assistant', name: 'assistant' }
}
