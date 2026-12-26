/**
 * `worktree_attach_current` / `worktree_detach_current`（当前会话原地取得受管 worktree，不派子代理）。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { Message } from '@earendil-works/pi-ai'
import type { KernelRuntime } from '@helmx/kernel'
import { HelmxError, type NodePathUsage, type Profile } from '@helmx/protocol'
import { assertSameDir, nativePathFromShellOutput } from '@helmx/test-kit/node'
import { createWorktreePlugin, WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import type { WorktreeLocation } from '../src/worktree/actions.js'
import type { ManagedWorktreeRecord } from '../src/worktree/worktree-store.js'
import type { AttachCurrentResult, DetachCurrentResult } from '../src/worktree/isolation-types.js'
import {
  MemoryKvStore,
  cleanupWorktreeLikeUser,
  createGitTemplate,
  hubProcessScanSupported,
  openMinimalRuntime,
  sameRealPath,
  useTempDir,
} from './helpers/plugin-test-env.js'
import { assertHelmxReject, createWorktreeHostBackendFixture, openWorkflowPluginHost } from './helpers/native-worktree-harness.js'

const gitTemplate = createGitTemplate()
let shared: Awaited<ReturnType<typeof openMinimalRuntime>> | undefined

beforeAll(async () => { shared = await openMinimalRuntime([createWorktreePlugin()], { prefix: 'helmx-wt-attach-rt-' }) })
afterAll(async () => { await shared?.close(); gitTemplate.cleanup() })

function envFor(root: string) {
  if (!shared) throw new Error('shared runtime missing')
  const repoDir = join(root, 'repo')
  gitTemplate.cloneTo(repoDir)
  return { root, repoDir, kernel: shared.kernel, faux: shared.faux }
}

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const worktreeDirs = (root: string) => { const base = join(root, '.helmx-worktrees'); return existsSync(base) ? readdirSync(base).sort() : [] }
const listRecords = async (kernel: KernelRuntime) => ((await kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }).worktrees
const activeFor = (records: ManagedWorktreeRecord[], convId: number) => records.filter((r) => r.status === 'active' && r.conversationId === convId)
const attach = (kernel: KernelRuntime, convId: number) => kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: convId }) as Promise<AttachCurrentResult>
const detach = (kernel: KernelRuntime, convId: number, input: Record<string, unknown> = {}) => kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', input, { conversationId: convId }) as Promise<DetachCurrentResult>

const resolveWorktree = (kernel: KernelRuntime, conversationId: number) =>
  kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'resolve_worktree', {}, { conversationId }) as Promise<WorktreeLocation>

type RequestMeta = { sections: Record<string, string>; toolNames: string[]; messages: readonly Message[] }

function captureRequest(messages: unknown): RequestMeta {
  const sections: Record<string, string> = {}
  const toolNames: string[] = []
  for (const m of messages as Array<Record<string, unknown>>) {
    if (m['role'] !== 'system') continue
    if (m['sections'] && typeof m['sections'] === 'object') {
      for (const [k, v] of Object.entries(m['sections'] as Record<string, unknown>)) if (typeof v === 'string') sections[k] = v
    }
    for (const tool of (m['toolsAdded'] as Array<{ name?: unknown }> | undefined) ?? []) if (typeof tool.name === 'string') toolNames.push(tool.name)
  }
  return { sections, toolNames, messages: messages as Message[] }
}

const toolResultsOf = (meta: RequestMeta, toolName: string) =>
  meta.messages
    .filter((m): m is Extract<Message, { role: 'toolResult' }> => m.role === 'toolResult' && m.toolName === toolName)
    .map((m) => ({ text: m.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('\n'), isError: m.isError }))

describe('worktree_attach_current / worktree_detach_current (real kernel + faux provider)', { sequential: true }, () => {
  test('只读识别使用会话实际坐标与 Git 登记，忽略目录名、旧绑定及其他节点同名目录', async t => {
    const { kernel, faux, repoDir, root } = envFor(useTempDir(t, 'helmx-wt-location-'))
    const { conversations } = kernel
    const { id } = await conversations.createConversation({ cwd: repoDir })
    const lookup = async (cwd: string) => {
      await conversations.updateConversation(id, { cwd })
      return (await resolveWorktree(kernel, id)).kind
    }
    assert.equal((await resolveWorktree(kernel, id)).kind, 'none')
    const tree = await attach(kernel, id)
    assert.deepEqual(await resolveWorktree(kernel, id), { conversationId: id, nodeId: 'local', cwd: tree.path, kind: 'managed' })
    const remote = await conversations.createConversation({ cwd: tree.path, nodeId: 'gpu-box' })
    await assertHelmxReject(() => resolveWorktree(kernel, remote.id), 'node_offline')
    assert.equal(await lookup(repoDir), 'none')
    const requests: RequestMeta[] = []
    faux.setResponses([ctx => { requests.push(captureRequest(ctx.messages as unknown[])); return fauxAssistantMessage('Checked.') }])
    await conversations.submitInput(id, 'Inspect current checkout')
    await conversations.waitForIdle(id)
    assert.ok(!('builtin:worktree.context' in requests[0]!.sections))
    const subdir = join(tree.path, 'nested')
    mkdirSync(subdir)
    assert.equal(await lookup(subdir), 'managed')
    const ordinary = join(root, '.helmx-worktrees', 'ordinary')
    mkdirSync(ordinary)
    assert.equal(await lookup(ordinary), 'unknown')
    const mimic = join(root, 'repo-worktrees', 'regular')
    mkdirSync(mimic, { recursive: true })
    git(mimic, ['init'])
    assert.equal(await lookup(mimic), 'none')
    for (const path of [join(root, 'repo-worktrees', 'manual'), join(root, 'arbitrary name')]) {
      git(repoDir, ['worktree', 'add', '--detach', path])
      assert.equal(await lookup(path), 'linked')
      mkdirSync(join(path, 'pkg'))
      assert.equal(await lookup(join(path, 'pkg')), 'linked')
    }
    copyFileSync(join(root, 'arbitrary name', '.git'), join(ordinary, '.git'))
    assert.equal(await lookup(ordinary), 'unknown')
    assert.deepEqual(activeFor(await listRecords(kernel), id).map(r => r.id), [tree.worktreeId])
  })

  test('运行中 attach 切 cwd 与重投影、下一回合仍落工作树、并发/重复幂等复用且无 child conversation', async (t) => {
    const { kernel, faux, repoDir, root } = envFor(useTempDir(t, 'helmx-wt-attach-'))
    const convsBefore = kernel.conversations.listConversations().map((c) => c.id)
    const conv = await kernel.conversations.createConversation({ title: 'attach e2e', profileId: 'assistant', cwd: repoDir })
    assert.ok(sameRealPath(conv.cwd, repoDir))

    const requests: RequestMeta[] = []
    let step = 0
    faux.setResponses(Array.from({ length: 6 }, () => (ctx: { messages: unknown[] }) => {
      requests.push(captureRequest(ctx.messages))
      step += 1
      if (step === 1) return fauxAssistantMessage([fauxToolCall('worktree_attach_current', {})], { stopReason: 'toolUse' })
      if (step === 2) return fauxAssistantMessage([fauxToolCall('bash', { command: 'pwd' }), fauxToolCall('write', { path: 'attached.txt', content: 'from-attached' })], { stopReason: 'toolUse' })
      if (step === 4) return fauxAssistantMessage([fauxToolCall('bash', { command: 'pwd && cat attached.txt' })], { stopReason: 'toolUse' })
      return fauxAssistantMessage('done')
    }))

    await kernel.conversations.submitInput(conv.id, '请在隔离 worktree 里干活')
    await kernel.conversations.waitForIdle(conv.id)
    await kernel.conversations.submitInput(conv.id, '继续')
    await kernel.conversations.waitForIdle(conv.id)

    assert.equal(requests.length, 5)
    const record = activeFor(await listRecords(kernel), conv.id)[0]!
    const wtPath = record.path
    assert.deepEqual({ cwd: record.attachOrigin?.cwd, node: record.attachOrigin?.nodeId, dirty: record.dirtySource }, { cwd: repoDir, node: 'local', dirty: false })
    assert.ok(requests[0]!.toolNames.includes('worktree_attach_current') && requests[0]!.toolNames.includes('worktree_detach_current'))
    assert.ok((requests[0]!.sections['profile.runtime-env'] ?? '').includes(`cwd="${repoDir}"`) && !('builtin:worktree.context' in requests[0]!.sections))
    assert.ok((requests[1]!.sections['profile.runtime-env'] ?? '').includes(`cwd="${wtPath}"`) && (requests[1]!.sections['builtin:worktree.context'] ?? '').includes(wtPath))

    const attachRes = toolResultsOf(requests[1]!, 'worktree_attach_current')[0]!
    assert.ok(!attachRes.isError && attachRes.text.includes(wtPath) && attachRes.text.includes('切换'))
    const pwdRes = toolResultsOf(requests[2]!, 'bash')[0]!
    assert.ok(!pwdRes.isError && !toolResultsOf(requests[2]!, 'write')[0]!.isError)
    assertSameDir(nativePathFromShellOutput(pwdRes.text), wtPath)
    assert.deepEqual([existsSync(join(wtPath, 'attached.txt')), existsSync(join(repoDir, 'attached.txt'))], [true, false])
    const nextTurn = toolResultsOf(requests[4]!, 'bash').at(-1)!
    assert.ok(!nextTurn.isError && nextTurn.text.includes('from-attached'))
    assertSameDir(nativePathFromShellOutput(nextTurn.text.split(/\r?\n/, 1)[0]!), wtPath)

    const summary = kernel.conversations.getConversation(conv.id)
    assert.deepEqual({ cwd: summary.cwd, node: summary.nodeId ?? 'local', parent: summary.parentConversationId }, { cwd: wtPath, node: 'local', parent: undefined })
    assert.deepEqual(kernel.conversations.listConversations().map((c) => c.id).filter((id) => !convsBefore.includes(id)), [conv.id])

    // 并发 attach & 重复 attach 幂等复用
    const conv2 = await kernel.conversations.createConversation({ title: 'idem', profileId: 'assistant', cwd: repoDir })
    const [a1, a2] = await Promise.all([attach(kernel, conv2.id), attach(kernel, conv2.id)])
    const alloc = [a1, a2].filter((r) => !r.reused)
    const reused = [a1, a2].filter((r) => r.reused)
    assert.deepEqual({ allocLen: alloc.length, reusedLen: reused.length, sameId: reused[0]!.worktreeId === alloc[0]!.worktreeId, rSw: reused[0]!.switched, aSw: alloc[0]!.switched },
      { allocLen: 1, reusedLen: 1, sameId: true, rSw: false, aSw: true })
    const a3 = await attach(kernel, conv2.id)
    assert.deepEqual({ reused: a3.reused, switched: a3.switched, id: a3.worktreeId, dirs: worktreeDirs(root).length }, { reused: true, switched: false, id: alloc[0]!.worktreeId, dirs: 2 })
  })

  test('保留的树不能把已切仓的会话带回旧仓，回到原仓后仍能复用', async t => {
    const { kernel, repoDir, root } = envFor(useTempDir(t, 'helmx-wt-attach-repo-'))
    const other = gitTemplate.cloneTo(join(root, 'other'))
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), git(other, ['rev-parse', 'HEAD']))
    const { conversations } = kernel
    const { id } = await conversations.createConversation({ cwd: repoDir })
    const tree = await attach(kernel, id)
    await detach(kernel, id)
    await conversations.updateConversation(id, { cwd: other })
    const before = conversations.getConversation(id)
    await assertHelmxReject(() => attach(kernel, id), 'worktree_mismatch', e => {
      assert.equal(e.status, 409)
      assert.ok(e.message.includes(tree.path) && e.message.includes(other))
    })
    const after = conversations.getConversation(id)
    assert.deepEqual([after.cwd, after.stateChangeSeq], [other, before.stateChangeSeq])
    assert.deepEqual(activeFor(await listRecords(kernel), id), [])
    assert.equal(worktreeDirs(root).length, 1)

    const subdir = join(repoDir, 'src')
    mkdirSync(subdir)
    await conversations.updateConversation(id, { cwd: subdir })
    const reused = await attach(kernel, id)
    assert.deepEqual([reused.worktreeId, reused.reused, reused.switched], [tree.worktreeId, true, true])
    const inside = join(tree.path, 'src')
    mkdirSync(inside)
    await conversations.updateConversation(id, { cwd: inside })
    assert.equal((await attach(kernel, id)).switched, false)
    assert.equal(conversations.getConversation(id).cwd, inside)

    const nested = gitTemplate.cloneTo(join(tree.path, 'nested'))
    await conversations.updateConversation(id, { cwd: nested })
    await assertHelmxReject(() => attach(kernel, id), 'worktree_mismatch')
    assert.equal(conversations.getConversation(id).cwd, nested)
  })

  test('原仓库仍登记旧路径时，拒绝复用被另一仓库替换的工作树目录', async t => {
    const { kernel, repoDir, root } = envFor(useTempDir(t, 'helmx-wt-attach-replaced-'))
    const { id } = await kernel.conversations.createConversation({ cwd: repoDir })
    const tree = await attach(kernel, id)
    await detach(kernel, id)
    renameSync(tree.path, join(root, 'moved'))
    gitTemplate.cloneTo(tree.path)
    const replacement = await kernel.conversations.createConversation({ cwd: tree.path })
    assert.equal((await resolveWorktree(kernel, replacement.id)).kind, 'none')
    assert.ok(git(repoDir, ['worktree', 'list', '--porcelain']).includes(tree.branch))
    await assertHelmxReject(() => attach(kernel, id), 'worktree_mismatch')
    assert.equal(kernel.conversations.getConversation(id).cwd, repoDir)
    assert.deepEqual(activeFor(await listRecords(kernel), id), [])
  })

  test('detach 恢复原目录、脏/未合入保护、重绑与外部清理后恢复、以及非法场景拒绝不留半成品', async (t) => {
    const { kernel, faux, repoDir, root } = envFor(useTempDir(t, 'helmx-wt-attach-'))
    const conv = await kernel.conversations.createConversation({ title: 'detach', profileId: 'assistant', cwd: repoDir })
    await assertHelmxReject(() => detach(kernel, conv.id), 'not_found', (e) => assert.equal(e.status, 404))

    const attached = await attach(kernel, conv.id)
    writeFileSync(join(attached.path, 'wip.txt'), 'uncommitted', 'utf8')
    const refDirty = await detach(kernel, conv.id, { cleanup: true, deleteBranch: true })
    assert.deepEqual({ restored: refDirty.cwdRestored, cwd: refDirty.restoredCwd, retained: refDirty.worktreeRetained, del: refDirty.branchDeleted, code: refDirty.cleanupRefused?.code, exists: existsSync(attached.path) },
      { restored: true, cwd: repoDir, retained: true, del: false, code: 'worktree_dirty', exists: true })
    assert.equal((await listRecords(kernel)).find((r) => r.id === attached.worktreeId)!.conversationId, undefined)

    // 解绑后不再注入 <worktree_context>
    const sections: Record<string, string> = {}
    faux.setResponses([(ctx: { messages: unknown[] }) => { Object.assign(sections, captureRequest(ctx.messages).sections); return fauxAssistantMessage('ok') }])
    await kernel.conversations.submitInput(conv.id, '继续')
    await kernel.conversations.waitForIdle(conv.id)
    assert.ok(!('builtin:worktree.context' in sections) && (sections['profile.runtime-env'] ?? '').includes(`cwd="${repoDir}"`))

    // 再次 attach 复用 -> 提交未合入 -> detach 仍拒删分支
    const again = await attach(kernel, conv.id)
    assert.deepEqual({ reused: again.reused, switched: again.switched, id: again.worktreeId }, { reused: true, switched: true, id: attached.worktreeId })
    git(attached.path, ['add', 'wip.txt'])
    git(attached.path, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'feat: wip'])
    const refUnmerged = await detach(kernel, conv.id, { cleanup: true, deleteBranch: true })
    assert.ok(refUnmerged.cwdRestored && refUnmerged.cleanupRefused?.code === 'worktree_dirty' && git(repoDir, ['branch', '--list', attached.branch]).includes(attached.branch))

    // 重绑 -> 合入 -> 外部清理 -> detach 仅恢复目录不报错 -> 再次 attach 分配新树
    await attach(kernel, conv.id)
    assert.ok(git(attached.path, ['log', '-1', '--format=%s']).includes('feat: wip'))
    git(repoDir, ['merge', '-q', '--no-edit', attached.branch])
    const cleaned = await cleanupWorktreeLikeUser(kernel, { worktreeId: attached.worktreeId, deleteBranch: true })
    assert.ok(cleaned.removed && cleaned.branchDeleted && !existsSync(attached.path))
    assert.equal((await resolveWorktree(kernel, conv.id)).kind, 'unknown')
    if (hubProcessScanSupported(kernel)) assert.equal(cleaned.processUsage, 'verified')

    const afterRem = await detach(kernel, conv.id, { cleanup: true })
    assert.deepEqual({ restored: afterRem.cwdRestored, cwd: afterRem.restoredCwd, removed: afterRem.cleanup?.removed, retained: afterRem.worktreeRetained, convCwd: kernel.conversations.getConversation(conv.id).cwd },
      { restored: true, cwd: repoDir, removed: false, retained: false, convCwd: repoDir })
    await assertHelmxReject(() => detach(kernel, conv.id), 'not_found')
    const fresh = await attach(kernel, conv.id)
    assert.ok(!fresh.reused && fresh.worktreeId !== attached.worktreeId)

    // 脏源仓 / restrictToCwd / 离线节点 / 非 Git 目录 / 无会话上下文均拒绝且不留目录
    const beforeDirs = worktreeDirs(root).length
    const dirtyRepo = join(root, 'dirty')
    gitTemplate.cloneTo(dirtyRepo)
    writeFileSync(join(dirtyRepo, 'uncommitted.txt'), 'x', 'utf8')
    const dirtyConv = await kernel.conversations.createConversation({ title: 'dirty', profileId: 'assistant', cwd: dirtyRepo })
    await assertHelmxReject(() => attach(kernel, dirtyConv.id), 'worktree_dirty_source', (e) => assert.ok(e.status === 409 && e.message.includes('git add / git commit 或 git stash')))

    await kernel.profiles.save({ id: 'pinned-role', name: 'Pinned', restrictToCwd: true, cwd: repoDir })
    const pinnedConv = await kernel.conversations.createConversation({ title: 'pinned', profileId: 'pinned-role', cwd: repoDir })
    await assertHelmxReject(() => attach(kernel, pinnedConv.id), 'path_outside_workspace', (e) => assert.ok(e.status === 403 && (e.details as { profileId?: string }).profileId === 'pinned-role'))

    const offlineConv = await kernel.conversations.createConversation({ title: 'offline', profileId: 'assistant', cwd: repoDir, nodeId: 'gpu-box' })
    await assertHelmxReject(() => attach(kernel, offlineConv.id), 'node_offline', (e) => assert.ok(e.status === 409 && (e.details as { nodeId?: string }).nodeId === 'gpu-box'))

    const plainDir = join(root, 'plain')
    mkdirSync(plainDir, { recursive: true })
    const plainConv = await kernel.conversations.createConversation({ title: 'plain', profileId: 'assistant', cwd: plainDir })
    await assertHelmxReject(() => attach(kernel, plainConv.id), 'not_a_git_repo', (e) => assert.equal(e.status, 400))

    await assertHelmxReject(() => kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}), 'validation_error', (e) => assert.ok(e.status === 400 && e.message.includes('--current')))
    await assertHelmxReject(() => kernel.plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {}), 'validation_error')
    assert.equal(worktreeDirs(root).length, beforeDirs)
  })
})

describe('worktree_attach_current 补偿与边界（真实 PluginHost）', () => {
  test('切换失败补偿回收 / 补偿被拒上报坐标 / 子代理工作树拒绝 detach', async (t) => {
    const root = useTempDir(t, 'helmx-wt-attach-comp-')
    const repoDir = join(root, 'repo')
    gitTemplate.cloneTo(repoDir)
    const docs = new MemoryKvStore()
    const portOverrides = {
      profiles: { ...createWorktreeHostBackendFixture().profiles, get: async (): Promise<Profile> => ({ id: 'assistant', name: 'assistant' }) },
      nodeIpc: { isOnline: () => true },
    }
    const openHost = (over: Parameters<typeof openWorkflowPluginHost>[0]['backendOverrides']) =>
      openWorkflowPluginHost({ repoDir, dataDir: join(root, 'data'), docs, plugins: 'worktree-only', backendOverrides: { ...portOverrides, ...over } })

    // 1. 切换失败补偿回收
    const injected = new HelmxError('internal_error', 'simulated configure failure', 500)
    const h1 = await openHost({ updateConversation: async () => { throw injected } })
    try {
      let caught: unknown
      try { await h1.host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: 7 }) } catch (e) { caught = e }
      const records = ((await h1.host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }).worktrees
      if (process.platform === 'win32') {
        assert.ok(caught instanceof HelmxError && caught.code === 'worktree_attach_failed' && (caught.details as { compensationError: string }).compensationError.includes('worktree_usage_unverifiable'))
        const orphan = records.find((r) => r.parentConversationId === 7)!
        assert.ok(orphan.status === 'active' && orphan.conversationId === undefined && existsSync(orphan.path))
        await h1.host.invokeAction(WORKTREE_PLUGIN_ID, 'cleanup_worktree', { worktreeId: orphan.id, force: true, allowUnverifiedUsage: true })
      } else {
        assert.equal(caught, injected)
        assert.ok(records.length === 1 && records[0]!.status === 'removed' && records[0]!.conversationId === undefined && worktreeDirs(root).length === 0)
        assert.equal(git(repoDir, ['worktree', 'list', '--porcelain']).includes('.helmx-worktrees'), false)
      }
    } finally { await h1.close() }

    // 2. 切换失败且补偿被拒 -> 502 worktree_attach_failed 带坐标；手动可清理
    const h2 = await openHost({
      updateConversation: async () => { throw new Error('configure boom') },
      inspectNodePathUsage: async (): Promise<NodePathUsage> => { throw new HelmxError('path_usage_not_supported', 'no /proc', 501, { platform: 'sunos' }) },
    })
    try {
      await assertHelmxReject(() => h2.host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: 8 }), 'worktree_attach_failed', (e) => {
        const d = e.details as { worktreeId: string; compensationError: string }
        assert.ok(e.status === 502 && d.worktreeId.startsWith('local:') && d.compensationError.includes('worktree_usage_unverifiable') && e.message.includes(d.worktreeId))
      })
      const orphan = ((await h2.host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }).worktrees.find((r) => r.status === 'active' && r.parentConversationId === 8)!
      assert.ok(orphan && orphan.conversationId === undefined && existsSync(orphan.path))
      assert.equal(((await h2.host.invokeAction(WORKTREE_PLUGIN_ID, 'cleanup_worktree', { worktreeId: orphan.id, force: true, allowUnverifiedUsage: true })) as { removed: boolean }).removed, true)
    } finally { await h2.close() }

    // 3. 子代理工作树无 attachOrigin -> worktree_not_attached
    const h3 = await openHost({})
    try {
      const acq = (await h3.host.invokeAction(WORKTREE_PLUGIN_ID, 'acquire_worktree', { conversationId: 42, parentConversationId: 42, hold: { holdId: 'swarm:w', label: 'w' } }, {}, { surface: 'plugin', callerPluginId: 'builtin:swarm' })) as { worktreeId: string }
      await assertHelmxReject(() => h3.host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {}, { conversationId: 42 }), 'worktree_not_attached', (e) => assert.ok(e.status === 409 && e.message.includes('cleanup_worktree')))
      const rec = ((await h3.host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {})) as { worktrees: ManagedWorktreeRecord[] }).worktrees.find((r) => r.id === acq.worktreeId)!
      assert.deepEqual({ conv: rec.conversationId, status: rec.status }, { conv: 42, status: 'active' })
    } finally { await h3.close() }
  })
})
