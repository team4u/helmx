/**
 * `builtin:swarm` 生命周期、激活与索引治理组合层集成测试（Integration 档）：
 * 1) 默认启用、零常驻会话、空闲态可停用 workflow/worktree、受管技能显隐、同回合工具解锁、恒定提示词与 inUse 保护；
 * 2) /skill:swarm 激活闭环（自动建组、幂等复用、成员/子会话拦截、非匹配直通）；
 * 3) 动态 nodeId/forkFrom/restrictToCwd、skills 白名单、有界索引懒加载与工具 presentationMeta 信封。
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { readGroupMeta, swarmDir, writeGroupFixture } from './helpers/swarm-storage.js'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'vitest'

import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { testRegistryOf } from '@helmx/envfabric/testing'
import { compilePluginClientModule } from '@helmx/plugin-build'
import { HelmxError, validateOrThrow, type ToolViewSpec } from '@helmx/protocol'
import { sleep, waitFor } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import { assertRejectsCode } from './helpers/plugin-test-env.js'
import {
  WORKFLOW_ID, WORKTREE_ID, captureRequestMeta, closeGroupSettlingWorktrees,
  fauxBash, fauxBoardPost, fauxToolMsg, openSwarmEnv, swarmGitTemplate, setSwarmRoleResponses,
  execDerivedTool, useSharedSwarmEnv, waitSwarmIdle, type SwarmTestEnv,
} from './helpers/swarm-integration-env.js'
import {
  BOARD_STATE_DOC_NAME, COORDINATOR_TAG, SWARM_PLUGIN_ID, SWARM_SKILL_ID, SWARM_TOOL_NAMES, WORKER_TAG,
  type BoardPost, type BoardStateDoc, type BoardViewDoc, type CollabGroupRecord, type SwarmIndexDoc,
} from '../src/swarm.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, WORK_BINDING_CAPABILITY_ID, type ConversationActivityCapability, type WorkBindingCapability } from '../src/contracts.js'
import { swarmToolPresentationMetaSchema } from '../src/swarm/action-schemas.js'

type Kernel = SwarmTestEnv['kernel']
type Fabric = SwarmTestEnv['fabric']

const doneSteps = (body: string, reply = 'Worker settled.') => [fauxBoardPost(['coordinator'], 'done', body), fauxAssistantMessage(reply)]
const commentSteps = (body: string, reply = 'Standing by.') => [fauxBoardPost(['coordinator'], 'comment', body), fauxAssistantMessage(reply)]

const activeGroupOf = (kernel: Kernel, coordId: number) =>
  (kernel.plugins.getPublicDoc(SWARM_PLUGIN_ID, 'index').value as SwarmIndexDoc).groups.find(
    (g) => g.coordinatorConversationId === coordId && g.status === 'active',
  )

const firstInputText = async (kernel: Kernel, convId: number, limit = 20) =>
  ((await kernel.conversations.getConversationDetail(convId, { limit })).entries.find((e) => e.kind === 'helmx.input')?.data as
    | { text?: string } | undefined)?.text

function assertToolSet(toolNames: readonly string[], present: readonly string[], absent: readonly string[]): void {
  for (const name of present) assert.ok(toolNames.includes(name), `expected tool ${name} exposed`)
  for (const name of absent) assert.equal(toolNames.includes(name), false, `expected tool ${name} hidden`)
}

async function submitAndCapture(env: SwarmTestEnv, convId: number, input: string, reply = 'OK.') {
  let meta: ReturnType<typeof captureRequestMeta> | undefined
  let raw = ''
  env.faux.setResponses([
    (ctx) => {
      meta = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[])
      raw = JSON.stringify(ctx.messages)
      return fauxAssistantMessage(reply)
    },
  ])
  await env.kernel.conversations.submitInput(convId, input)
  await env.waitIdle(convId)
  return { meta: meta!, raw }
}

async function registerFakeRemoteNode(kernel: Kernel, fabric: Fabric, nodeId: string, dirs: { workDir: string; homeDir: string; tmpDir: string }) {
  let closed = false
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const fakeSocket = {
    OPEN: 1, CLOSED: 3, get readyState() { return closed ? 3 : 1 },
    once(event: string, fn: (...args: unknown[]) => void) { listeners.set(event, [...(listeners.get(event) ?? []), fn]); return this },
    close() { if (closed) return; closed = true; for (const fn of listeners.get('close') ?? []) fn(); listeners.clear() },
  }
  const { token } = await kernel.nodes.issueNodeToken(nodeId)
  const notFound = async () => ({ ok: false as const, error: { code: 'not_found' as const, message: 'ENOENT' } })
  const reg = await testRegistryOf(fabric).register(fakeSocket as never, { nodeId, token, hostname: `${nodeId}.test`, platform: 'linux' }, () => ({
    nodeHostEnv: async () => ({ ok: true, value: { platform: 'linux', homeDir: dirs.homeDir, tempDir: dirs.tmpDir, env: {} } }),
    envCanonicalPath: async (r: { path: string }) => (r.path === dirs.workDir ? ({ ok: true, value: dirs.workDir } as const) : notFound()),
    envFileInfo: async (r: { path: string }) => r.path === dirs.workDir
      ? ({ ok: true, value: { name: 'remote-workspace', path: dirs.workDir, kind: 'directory', size: 0, mtimeMs: 0 } } as const)
      : notFound(),
    envListDir: notFound, envOpenDirReader: notFound, envOpenBinaryReader: notFound, envOpenTextLineReader: notFound,
    envExists: async (r: { path: string }) => ({ ok: true, value: r.path === dirs.workDir }),
    $close: () => {},
  }) as never)
  return { accepted: reg.accepted, close: () => fakeSocket.close() }
}

describe('builtin:swarm lifecycle, activation & index governance', { concurrent: true }, () => {
  const gitTemplate = swarmGitTemplate()

  test('Work-scoped swarm closure retains verifiable coordinator and archived worker ownership', async t => {
    const env = await openSwarmEnv(useTempDir(t, 'swarm-work-'), gitTemplate)
    t.onTestFinished(() => env.close())
    const { plugins } = env.kernel
    const workId = 'd'.repeat(32)
    const { id } = await env.createCoord()
    await assertRejectsCode(() => env.createGroup(id, 'unbound', { workId }), 'work_binding_unavailable')
    await plugins.register({ id: 'test:binding', name: 'binding', definePlugin(ctx) {
      ctx.provide<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID, {
      settlement: () => 'direct',
        resolve: (conversationId, requested) => conversationId === id && requested === workId ? { workId, revision: 4 } : undefined,
      })
    } })
    const activity = plugins.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
      .find(p => p.pluginId === SWARM_PLUGIN_ID)!.impl
    const create = () => execDerivedTool<{ groupId: string }>(env.kernel, 'swarm_create_group', { title: 'Review', workId }, { conversationId: id, callId: 'same' })
    const { groupId } = (await create()).structuredOutput
    assert.equal((await create()).structuredOutput.groupId, groupId)
    const revision = () => plugins.getPublicDoc(SWARM_PLUGIN_ID, activity.activityDoc!).value
    const initial = revision()
    const { workerConversationId } = await env.dispatchWorker({ name: 'reader', prompt: 'review', wake: false }, id)
    const recruited = revision()
    assert.notEqual(recruited, initial)
    const active = () => activity.active(new Set([id])).map(({ execution: r }) => [r.workId, r.revision, r.id, r.childConversationIds])
    await activity.abortWork!(workId, 3)
    assert.deepEqual(active(), [[workId, 4, groupId, [workerConversationId]]])
    await activity.abortWork!(workId, 4)
    assert.notEqual(revision(), recruited)
    assert.deepEqual(active(), [])
    await assertRejectsCode(create, 'swarm_group_closed')
    const { group } = await env.boardStatus(groupId)
    assert.deepEqual([group.workId, group.revision, group.status], [workId, 4, 'closed'])
    assert.equal(activity.ownsRun!(workId, 4, groupId), true)
    assert.equal(activity.ownsRun!(workId, 3, groupId), false)
    assert.equal(activity.ownsRun!(workId, 4, groupId, workerConversationId), true)
    assert.equal(activity.ownsRun!(workId, 4, groupId, workerConversationId + 1), false)
  })

  test('显式跨会话建组、派工与结单，保留真实发帖人、受限主体和自操作保护', async t => {
    const env = await openSwarmEnv(useTempDir(t, 'swarm-cross-conversation-'), gitTemplate)
    t.onTestFinished(() => env.close())
    const [owner, caller] = await Promise.all([env.createCoord('Owner'), env.createCoord('Operator')])
    const invoke = <T = unknown>(id: string, input: Record<string, unknown>) => env.invoke<T>(id, input, caller.id, { surface: 'run_action' })
    const scoped = { surface: 'http', authKind: 'process', callerPrincipal: 'plugin:test:restricted' }
    const create = { conversationId: owner.id, title: 'Remote board' }
    await assertRejectsCode(() => env.invoke('create_group', create, caller.id, scoped), 'conversation_scope_violation', 403)
    const { groupId } = await invoke<{ groupId: string }>('create_group', create)
    assert.equal((await env.boardStatus(groupId, caller.id)).group.coordinatorConversationId, owner.id)
    await assertRejectsCode(() => env.invoke('board_status', { groupId }, caller.id, scoped), 'conversation_scope_violation', 403)
    await env.kernel.services.profiles.save({ id: 'restricted', name: 'Restricted', restrictToCwd: true })
    const restricted = await env.createCoord('Restricted operator', { profileId: 'restricted' })
    const dispatch = { groupId, name: 'reader', prompt: 'Inspect', wake: false }
    await assertRejectsCode(() => env.invoke('dispatch_worker', dispatch, restricted.id), 'path_outside_workspace', 403)
    const worker = await invoke<{ workerConversationId: number }>('dispatch_worker', dispatch)
    const { workerConversationId } = worker
    const members = await invoke<{ items: { id: string }[] }>('complete_board_members', { conversationId: owner.id })
    assert.ok(members.items.some(m => m.id === 'reader'))
    assert.equal((await invoke<{ groupId: string }>('inspect_worker', { workerConversationId })).groupId, groupId)
    const post = { groupId, kind: 'comment', to: ['reader'], body: 'Review later' }
    await assertRejectsCode(() => env.invoke('board_post', post, caller.id, scoped), 'conversation_scope_violation', 403)
    await invoke('board_post', post)
    const { posts } = await invoke<{ posts: BoardPost[] }>('board_read', { groupId })
    assert.deepEqual(posts.map(p => p.from), [`conversation:${caller.id}`, `conversation:${caller.id}`])
    for (const [id, input] of [
      ['abort_worker', { workerConversationId }], ['archive_worker', { groupId, name: 'reader' }],
      ['close_group', { groupId, abortRunning: true }], ['switch_worker_model', { workerConversationId, model: 'faux/faux-2', restart: true }],
    ] as const) {
      await assertRejectsCode(() => env.invoke(id, input, workerConversationId, { surface: 'run_action' }), 'self_mutation_forbidden', 409)
    }
    await invoke('switch_worker_model', { workerConversationId, model: 'faux/faux-2' })
    await invoke('abort_worker', { workerConversationId })
    await invoke('archive_worker', { groupId, name: 'reader' })
    await invoke('close_group', { groupId })
    assert.equal((await env.boardStatus(groupId, caller.id)).group.status, 'closed')
    const completion = env.kernel.plugins.listActions().find(a => a.pluginId === SWARM_PLUGIN_ID && a.id === 'complete_board_members')
    assert.deepEqual([completion?.visibility, completion?.scope, completion?.readOnly], ['public', undefined, true])
  })

  describe('shared lifecycle runtime', { sequential: true }, () => {
    const getEnv = useSharedSwarmEnv(gitTemplate, 'helmx-swarm-lifecycle-shared-')

    test('swarm-int10: list_groups manifest (idempotent, hidden from tools/prompt, unscoped) and cross-conversation run_action listing & filtering', async () => {
      const env = getEnv()
      const { kernel } = env
      const m = kernel.plugins.listActions().find((a) => a.pluginId === SWARM_PLUGIN_ID && a.id === 'list_groups')
      assert.ok(m, 'builtin:swarm must register list_groups action')
      assert.deepEqual(
        { idempotent: m.idempotent, exposeToPrompt: m.exposeToPrompt, exposeAsTool: m.exposeAsTool, visibility: m.visibility, scope: m.scope, cli: m.cli?.command },
        { idempotent: true, exposeToPrompt: false, exposeAsTool: false, visibility: 'public', scope: undefined, cli: ['swarm', 'list-groups'] },
      )
      assert.equal(kernel.plugins.listTools().some((t) => t.name === 'swarm_list_groups' || t.name === 'list_groups'), false)

      const [coord1, coord2, observer] = await Promise.all([env.createCoord('Coord 1'), env.createCoord('Coord 2'), env.createCoord('Observer Chat')])
      const g1 = await env.createGroup(coord1.id, 'Closed Alpha Squad', { objective: 'Finish alpha milestone' })
      await env.closeGroup({ groupId: g1.groupId }, coord1.id)
      await sleep(10)
      const g2 = await env.createGroup(coord2.id, 'Active Beta Squad', { objective: 'Build beta feature' })

      setSwarmRoleResponses(env.faux, { worker1: commentSteps('ready'), coordinator: [fauxAssistantMessage('Noted.')] })
      const worker = await env.dispatchWorker({ name: 'worker1', prompt: 'Stand by.' }, coord2.id)
      await waitSwarmIdle(kernel, worker.workerConversationId, coord2.id)

      type ListGroupsResp = {
        groups: Array<{
          groupId: string; status: 'active' | 'closed'; coordinatorConversationId: number; headSeq: number
          memberCount: number; activeMemberCount: number; activeWorkingMembers: string[]; retainedWorktreeCount: number; closedAt?: number
        }>
      }
      const listAsObserver = (input: Record<string, unknown> = {}) => env.invoke<ListGroupsResp>('list_groups', input, observer.id, { surface: 'run_action' })

      const all = await listAsObserver()
      assert.deepEqual(all.groups.map((g) => g.groupId), [g2.groupId, g1.groupId], 'newest-first ordering across conversations')
      const [top, prev] = all.groups
      assert.deepEqual(
        { status: top!.status, coord: top!.coordinatorConversationId, members: top!.memberCount, active: top!.activeMemberCount, working: top!.activeWorkingMembers, retained: top!.retainedWorktreeCount },
        { status: 'active', coord: coord2.id, members: 1, active: 1, working: [], retained: 0 },
      )
      assert.ok(top!.headSeq >= 2)
      assert.equal(prev!.status, 'closed')
      assert.equal(prev!.coordinatorConversationId, coord1.id)
      assert.equal(typeof prev!.closedAt, 'number')

      for (const [filter, expectedIds] of [[{ status: 'active' }, [g2.groupId]], [{ status: 'closed' }, [g1.groupId]], [{ coordinatorConversationId: coord1.id }, [g1.groupId]]] as const) {
        assert.deepEqual((await listAsObserver(filter)).groups.map((g) => g.groupId), expectedIds)
      }

      let observerMeta: ReturnType<typeof captureRequestMeta> | undefined
      env.faux.setResponses([
        (ctx) => { observerMeta = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]); return fauxToolMsg('run_action', { actionId: 'builtin:swarm.list_groups', input: { status: 'active' } }) },
        fauxAssistantMessage('Listed active swarm groups via run_action.'),
      ])
      await kernel.conversations.submitInput(observer.id, 'List active swarm groups')
      await env.waitIdle(observer.id)
      assert.equal(observerMeta!.toolNames.includes('swarm_list_groups'), false)
      assert.equal((observerMeta!.sectionsById['prompt.actions'] ?? '').includes('builtin:swarm.list_groups'), false)
      const runActionText = JSON.stringify((await kernel.conversations.getConversationDetail(observer.id, { limit: 20 })).entries)
      assert.ok(runActionText.includes(g2.groupId) && !runActionText.includes(g1.groupId))

      const loadedSkill = await kernel.scopedSkills.loadSkillForConversation(observer.id, { skillId: SWARM_SKILL_ID })
      assert.ok(loadedSkill.text.includes('helmx swarm list-groups') && loadedSkill.text.includes('builtin:swarm.list_groups'))

      await env.waitSwarmSettled()
      await env.closeGroup({ groupId: g2.groupId }, coord2.id)
    })

    test('swarm-int5: /skill:swarm activation loop (task auto-create + same-turn tools, empty/idempotent reuse, worker/child block, non-matching passthrough)', async (t) => {
      const env = getEnv()
      const { kernel } = env
      const createdGroups: Array<{ groupId: string; coordId: number }> = []
      t.onTestFinished(async () => {
        for (const { groupId, coordId } of createdGroups) {
          await closeGroupSettlingWorktrees(kernel, { groupId, conversationId: coordId, force: true }).catch(() => {})
        }
      })

      // 1) Unknown /skill:<id> rejects 404; non-leading /skill:swarm & legacy /swarm pass through untouched
      const plainConv = await env.createCoord('Normal Chat')
      await assertRejectsCode(() => kernel.conversations.submitInput(plainConv.id, '/skill:swarming check'), 'not_found', 404)
      assert.equal(kernel.conversations.getConversation(plainConv.id).tags.includes(COORDINATOR_TAG), false)

      for (const [text, pattern] of [
        ['please explain /skill:swarm syntax', /please explain \/skill:swarm syntax/],
        ['/swarm legacy prefix should not trigger', /\/swarm legacy prefix should not trigger/],
      ] as const) {
        const { raw } = await submitAndCapture(env, plainConv.id, text, 'Normal reply.')
        assert.match(raw, pattern)
        assert.equal(kernel.conversations.getConversation(plainConv.id).tags.includes(COORDINATOR_TAG), false)
      }

      // 2) `/skill:swarm <task>` auto-creates group, tags coordinator, keeps clean input/title, unlocks tools on turn 1
      const coord = await env.createCoord('')
      let turnMeta: (ReturnType<typeof captureRequestMeta> & { userText: string }) | undefined
      let workerDispatched = false
      setSwarmRoleResponses(env.faux, {
        coordinator: [
          (ctx) => {
            turnMeta = { ...captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]), userText: JSON.stringify(ctx.messages) }
            return fauxToolMsg('swarm_dispatch_worker', { prompt: 'Implement token helper and report done.', name: 'author', access: 'readwrite', isolation: 'worktree' })
          },
          fauxAssistantMessage('Coordinator dispatched @author.'),
          fauxAssistantMessage('Coordinator received @author done.'),
        ],
        author: [() => { workerDispatched = true; return fauxBoardPost(['coordinator'], 'done', 'Implemented cleanly.') }, fauxAssistantMessage('Author finished.')],
      })

      await kernel.conversations.submitInput(coord.id, '/skill:swarm 重构鉴权模块并交叉验收')
      await waitSwarmIdle(kernel, coord.id)
      assert.equal(workerDispatched, true)

      const coordSummary = kernel.conversations.getConversation(coord.id)
      assert.equal(coordSummary.tags.includes(COORDINATOR_TAG), true)
      assert.equal(coordSummary.title, '/skill:swarm 重构鉴权模块并交叉验收')
      assert.equal(await firstInputText(kernel, coord.id), '/skill:swarm 重构鉴权模块并交叉验收')
      assertToolSet(
        turnMeta!.toolNames,
        ['run_action', 'swarm_dispatch_worker', 'swarm_board_post', 'swarm_board_read', 'swarm_close_group', 'bash', 'edit', 'write'],
        ['swarm_create_group', 'swarm_update_group', 'subagent', 'SubagentWorkflow'],
      )
      const coordSec = turnMeta!.sectionsById['swarm.active_group'] ?? ''
      for (const re of [/^<active_swarm_group id="[^"]+" role="coordinator" maxWorkers="12">/, /load_skill\(\{ skillId: "swarm" \}\)/, /your own managed worktree/, /swarm_dispatch_worker/]) {
        assert.match(coordSec, re)
      }
      assert.match(turnMeta!.userText, /<skill id=\\"swarm\\">/)
      assert.match(turnMeta!.userText, /重构鉴权模块并交叉验收/)

      const coordGroup = activeGroupOf(kernel, coord.id)
      assert.ok(coordGroup !== undefined)
      createdGroups.push({ groupId: coordGroup.id, coordId: coord.id })
      assert.equal(coordGroup.title, '重构鉴权模块并交叉验收')

      // 3) Re-sending `/skill:swarm <followup>` reuses active group idempotently
      let secondPromptText = ''
      setSwarmRoleResponses(env.faux, {
        coordinator: [(ctx) => { secondPromptText = JSON.stringify(ctx.messages.slice(-2)); return fauxAssistantMessage('Reused.') }],
      })
      await kernel.conversations.submitInput(coord.id, '/skill:swarm 补充单测覆盖')
      await env.waitIdle(coord.id)
      assert.match(secondPromptText, /<skill id=\\"swarm\\">/)
      assert.match(secondPromptText, /补充单测覆盖/)
      const idxAfterSecond = kernel.plugins.getPublicDoc(SWARM_PLUGIN_ID, 'index').value as SwarmIndexDoc
      assert.equal(idxAfterSecond.groups.filter((g) => g.coordinatorConversationId === coord.id && g.status === 'active').length, 1)

      // 4) Worker & child sub-conversation blocked by onInput
      const workerId = idxAfterSecond.workers.find((w) => w.groupId === coordGroup.id)!.conversationId
      const childConv = await env.createCoord('Child Chat', { parentConversationId: plainConv.id })
      for (const blockedId of [workerId, childConv.id]) {
        await assertRejectsCode(() => kernel.conversations.submitInput(blockedId, '/skill:swarm nested attempt'), 'input_blocked', '不能在子成员或后台会话中使用 /skill:swarm 发起协同')
      }

      // 5) Plain `/skill:swarm` & 6) sibling `/skill:worktree /skill:swarm <task>`
      for (const cfg of [
        { initTitle: 'Standby Swarm Topic', input: '/skill:swarm', groupTitle: 'Standby Swarm Topic', msgs: [/<skill id=\\"swarm\\">/, /Follow the instructions in the <skill> block above\./], secs: [/load_skill\(\{ skillId: "swarm" \}\)/, /briefly ask what task to coordinate/] },
        { initTitle: '', input: '/skill:worktree /skill:swarm 补充集成测试覆盖', groupTitle: '补充集成测试覆盖', msgs: [/<skill id=\\"worktree\\">/, /<skill id=\\"swarm\\">/, /补充集成测试覆盖/], secs: [] },
      ]) {
        const c = await env.createCoord(cfg.initTitle)
        const { meta, raw } = await submitAndCapture(env, c.id, cfg.input, '请告诉我本次协同目标任务。')
        assert.equal(kernel.conversations.getConversation(c.id).tags.includes(COORDINATOR_TAG), true)
        for (const re of cfg.secs) assert.match(meta.sectionsById['swarm.active_group'] ?? '', re)
        for (const re of cfg.msgs) assert.match(raw, re)
        assert.equal(await firstInputText(kernel, c.id, 10), cfg.input)
        const grp = activeGroupOf(kernel, c.id)
        assert.ok(grp !== undefined)
        createdGroups.push({ groupId: grp.id, coordId: c.id })
        assert.equal(grp.title, cfg.groupTitle)
      }
    })

    test('swarm-int13: concurrent dispatch_worker in one group enforces name uniqueness & maxWorkersPerGroup without global serialization', async (t) => {
      const env = getEnv()
      const { kernel } = env
      t.onTestFinished(() => kernel.plugins.setConfig(SWARM_PLUGIN_ID, { maxWorkersPerGroup: 12 }).catch(() => {}))
      await kernel.plugins.setConfig(SWARM_PLUGIN_ID, { maxWorkersPerGroup: 2 })
      const coord = await env.createCoord('Parallel Dispatch Coord')
      const { groupId } = await env.createGroup(coord.id, 'Concurrent Squad')
      setSwarmRoleResponses(env.faux, {
        alpha: doneSteps('alpha done', 'alpha settled'),
        beta: doneSteps('beta done', 'beta settled'),
        coordinator: [fauxAssistantMessage('Coordinator noted both done.')],
      })

      const settled = await Promise.allSettled([
        env.dispatchWorker({ groupId, name: 'alpha', prompt: 'Slice A' }, coord.id),
        env.dispatchWorker({ groupId, name: 'alpha', prompt: 'Dup Slice A' }, coord.id),
        env.dispatchWorker({ groupId, name: 'beta', prompt: 'Slice B' }, coord.id),
        env.dispatchWorker({ groupId, name: 'gamma', prompt: 'Over-limit C' }, coord.id),
      ])
      const fulfilled = settled.filter((r): r is PromiseFulfilledResult<{ workerConversationId: number }> => r.status === 'fulfilled')
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      assert.equal(fulfilled.length, 2)
      assert.equal(rejected.length, 2)
      assert.deepEqual(rejected.map((r) => (r.reason instanceof HelmxError ? r.reason.code : 'other')).sort(), ['swarm_group_member_limit', 'swarm_member_conflict'])
      for (const w of fulfilled) await waitSwarmIdle(kernel, w.value.workerConversationId, coord.id)
      await env.closeGroup({ groupId }, coord.id)
    })

    test('swarm-int22: active coordinator single-track guard rejects same-turn concurrent subagent & direct workflow.run without orphan worktrees, then restores tools on close_group', async (t) => {
      const env = getEnv()
      const { kernel } = env
      const coord = await env.createCoord('Single Track Guard')
      let groupId: string | undefined
      t.onTestFinished(async () => {
        if (groupId !== undefined) await closeGroupSettlingWorktrees(kernel, { groupId, conversationId: coord.id, abortRunning: true, force: true }).catch(() => {})
      })

      const nextBeatTools: string[] = []
      env.faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall('swarm_create_group', { title: 'Single Track Squad' }, { id: 'call_cg' }),
          fauxToolCall('subagent', { prompt: 'Sneaky worktree probe', isolation: 'worktree', label: 'sneaky-probe' }, { id: 'call_sa' }),
        ], { stopReason: 'toolUse' }),
        (ctx) => { nextBeatTools.push(...captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]).toolNames); return fauxAssistantMessage('Staying on Swarm track.') },
      ])
      await kernel.conversations.submitInput(coord.id, 'Start single track squad')
      await env.waitIdle(coord.id)

      const groupsRes = await env.invoke<{ groups: Array<{ groupId: string }> }>('list_groups', { status: 'active', coordinatorConversationId: coord.id })
      assert.equal(groupsRes.groups.length, 1)
      groupId = groupsRes.groups[0]!.groupId

      assert.ok(JSON.stringify((await kernel.conversations.getConversationDetail(coord.id, { limit: 30 })).entries).includes('已有活跃 Swarm 协作组'))
      assert.equal(kernel.conversations.listConversations({ parentConversationId: coord.id }).length, 0)
      assert.deepEqual((await env.worktreeInvoke<{ worktrees: Array<{ status: string }> }>('list_worktrees')).worktrees.filter((w) => w.status === 'active'), [])
      assertToolSet(nextBeatTools, ['swarm_dispatch_worker'], ['subagent', 'SubagentWorkflow'])

      const wfErr = await assertRejectsCode(
        () => kernel.plugins.invokeAction(WORKFLOW_ID, 'run', { script: 'export const meta = { name: "blocked", description: "d" }\nreturn 1' }, { conversationId: coord.id }),
        'swarm_coordinator_active', 409,
      )
      assert.equal((wfErr.details as Record<string, unknown> | undefined)?.['groupId'], groupId)

      await env.closeGroup({ groupId }, coord.id)
      groupId = undefined

      let restoredTools: string[] = []
      env.faux.setResponses([
        (ctx) => { restoredTools = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]).toolNames; return fauxToolMsg('subagent', { prompt: 'Quick read-only check', label: 'post-close-check', background: false }) },
        fauxAssistantMessage('Post-close subagent check completed.'),
        fauxAssistantMessage('All done after close.'),
      ])
      await kernel.conversations.submitInput(coord.id, 'Run a quick post-close check')
      await env.waitIdle(coord.id)
      assertToolSet(restoredTools, ['subagent', 'SubagentWorkflow', 'swarm_create_group'], [])
      assert.ok(JSON.stringify((await kernel.conversations.getConversationDetail(coord.id, { limit: 30 })).entries).includes('Post-close subagent check completed.'))
    })

    test('swarm-int16: all 10 swarm_* tools preserve model results and emit bounded details from the execution', async (t) => {
      const env = getEnv()
      const { kernel } = env
      const coord = await env.createCoord('Meta Coord')
      const views = kernel.plugins.listUi().flatMap(u => u.pluginId === SWARM_PLUGIN_ID && u.surface === 'tool.view' ? [u.spec as ToolViewSpec] : [])
      assert.deepEqual(views.flatMap(view => view.toolNames).sort(), [...SWARM_TOOL_NAMES].sort())
      assert.deepEqual(views.filter(view => view.line?.some(row => row.model)).flatMap(view => view.toolNames).sort(), ['swarm_dispatch_worker', 'swarm_switch_worker_model'])
      for (const view of views) {
        assert.ok(!view.placement && view.title && !view.client && !view.replaceRow)
        assert.deepEqual(view.toolNames, [`swarm_${view.actionId}`])
        assert.deepEqual(view.detailClient, { module: 'conversation.tsx', export: 'SwarmToolDetail' })
      }
      const checkTool = async <TOut>(toolName: string, input: Record<string, unknown>, expectedMeta: (out: TOut) => Record<string, unknown>): Promise<TOut> => {
        const res = await execDerivedTool<TOut>(kernel, toolName, input, { conversationId: coord.id })
        validateOrThrow(swarmToolPresentationMetaSchema, res.presentationMeta, `${toolName} meta`)
        for (const [key, value] of Object.entries(expectedMeta(res.structuredOutput))) {
          assert.deepEqual(res.presentationMeta[key], value, `${toolName}.${key}`)
        }
        return res.structuredOutput
      }

      const created = await checkTool<{ groupId: string; group: { title: string } }>(
        'swarm_create_group', { title: 'Presentation Squad', objective: 'Separate structuredOutput from UI meta' },
        (o) => ({ groupId: o.groupId, groupTitle: 'Presentation Squad', summary: 'Presentation Squad', activeWorkerCount: 0 }),
      )
      const groupId = created.groupId
      assert.equal(created.group.title, 'Presentation Squad')
      const update = kernel.plugins.listActions().find((a) => a.pluginId === SWARM_PLUGIN_ID && a.id === 'update_group')
      assert.ok(update)
      assert.deepEqual(
        [update.visibility, update.scope, update.cli?.command, update.exposeAsTool, update.toolName, update.exposeToPrompt],
        ['public', undefined, ['swarm', 'update-group'], false, undefined, false],
      )
      env.faux.setResponses([
        fauxToolMsg('run_action', { actionId: 'builtin:swarm.update_group', input: { title: 'Presentation Squad v2' } }),
        fauxAssistantMessage('Updated the group title.'),
      ])
      await kernel.conversations.submitInput(coord.id, 'Rename the group')
      await env.waitIdle(coord.id)
      assert.equal((await env.boardStatus(groupId, coord.id)).group.title, 'Presentation Squad v2')

      setSwarmRoleResponses(env.faux, { alpha: doneSteps('Alpha completed task', 'Worker alpha settled'), coordinator: [fauxAssistantMessage('Coordinator noted')] })
      const dispatched = await checkTool<{ workerConversationId: number; name: string; postSeq: number }>(
        'swarm_dispatch_worker', { groupId, name: 'alpha', prompt: 'Inspect meta separation', isolation: 'inherit' },
        (o) => ({ groupId, memberName: 'alpha', summary: '@alpha', workerConversationId: o.workerConversationId, seq: o.postSeq, wake: true, activeWorkerCount: 1, model: kernel.conversations.getConversation(o.workerConversationId).model }),
      )
      const workerId = dispatched.workerConversationId
      assert.equal(dispatched.name, 'alpha')
      await waitSwarmIdle(kernel, workerId, coord.id)

      await env.invoke('update_group', { groupId, title: 'Worker rename' }, workerId, { surface: 'run_action' })
      assert.equal((await env.boardStatus(groupId, coord.id)).group.title, 'Worker rename')
      await env.invoke('update_group', { title: 'Presentation Squad v2' }, coord.id)
      const longBody = `Detailed handoff payload\n${'界'.repeat(2048)}`
      const posted = await checkTool<{ post: BoardPost }>('swarm_board_post', { groupId, to: ['alpha'], kind: 'handoff', wake: false, body: longBody }, (o) => ({ groupId, postKind: 'handoff', seq: o.post.seq, postFrom: 'coordinator', postAudience: ['alpha'], wake: false, summary: { en: `Handoff → @alpha · #${o.post.seq}`, 'zh-CN': `交接 → @alpha · #${o.post.seq}` } }))
      assert.equal(posted.post.body, longBody)
      const read = await execDerivedTool<{ posts: BoardPost[]; headSeq: number }>(kernel, 'swarm_board_read', { groupId, limit: 20 }, { conversationId: coord.id })
      validateOrThrow(swarmToolPresentationMetaSchema, read.presentationMeta, 'swarm_board_read meta')
      assert.ok(read.structuredOutput.posts.length >= 2)
      assert.equal(read.presentationMeta.postCount, read.structuredOutput.posts.length)
      const snapshots = read.presentationMeta.boardPosts as Array<{ seq: number; body: string; bodyTruncated: boolean }>
      assert.deepEqual(snapshots.map((post) => post.seq), read.structuredOutput.posts.map((post) => post.seq))
      const excerpt = snapshots.find((post) => post.seq === posted.post.seq)!
      assert.equal(excerpt.bodyTruncated, true)
      assert.ok(excerpt.body.startsWith('Detailed handoff payload\n界'))
      assert.ok(read.output.includes(longBody), 'model output keeps full body')
      const empty = await execDerivedTool(kernel, 'swarm_board_read', { groupId, q: 'no-such-board-message' }, { conversationId: coord.id })
      assert.deepEqual(empty.presentationMeta.boardPosts, [])
      assert.deepEqual(empty.presentationMeta.summary, { en: '0 posts', 'zh-CN': '0 条消息' })
      const chunk = await execDerivedTool(kernel, 'swarm_board_read', { groupId, seqs: [posted.post.seq], postOffset: 0 }, { conversationId: coord.id })
      assert.equal(chunk.presentationMeta.chunkSeq, posted.post.seq)
      assert.equal(chunk.presentationMeta.summary, `#${posted.post.seq}`)
      assert.equal(chunk.presentationMeta.boardPosts, undefined)
      const statusRes = await checkTool<BoardViewDoc>('swarm_board_status', { groupId }, (o) => ({ groupId, groupTitle: 'Presentation Squad v2', seq: o.group.headSeq, postCount: undefined, groupStatus: 'active', headline: o.headline.text }))
      assert.ok(statusRes.members.length === 1 && !('posts' in statusRes))

      await env.waitIdle(workerId)
      const aborted = await checkTool<{ aborted: boolean; settled: boolean }>('swarm_abort_worker', { workerConversationId: workerId }, () => ({ workerConversationId: workerId, memberName: 'alpha', aborted: false, settled: true, summary: { en: '@alpha · not running', 'zh-CN': '@alpha · 未在运行' } }))
      assert.deepEqual({ aborted: aborted.aborted, settled: aborted.settled }, { aborted: false, settled: true })
      assert.equal((await checkTool<{ model: string }>('swarm_switch_worker_model', { workerConversationId: workerId, model: 'faux/faux-2' }, () => ({ workerConversationId: workerId, memberName: 'alpha', model: 'faux/faux-2', appliedMode: 'idle' }))).model, 'faux/faux-2')
      assert.ok(Array.isArray((await checkTool<{ recentEntries: unknown[]; status: string; title: string }>('swarm_inspect_worker', { workerConversationId: workerId }, (o) => ({ groupId, workerConversationId: workerId, memberName: 'alpha', memberStatus: o.status, memberTitle: o.title }))).recentEntries))
      assert.equal((await checkTool<{ archived: boolean }>('swarm_archive_worker', { workerConversationId: workerId }, () => ({ workerConversationId: workerId, memberName: 'alpha', archived: true, activeWorkerCount: 0 }))).archived, true)
      assert.equal((await checkTool<{ closed: boolean }>('swarm_close_group', { groupId }, () => ({ groupId, closed: true, retainedCount: 0, uncleanedCount: 0 }))).closed, true)

      const actionStatus = await env.boardStatus(groupId, coord.id)
      assert.deepEqual({ id: actionStatus.group.id, status: actionStatus.group.status }, { id: groupId, status: 'closed' })

      const bundle = await compilePluginClientModule(SWARM_PLUGIN_ID, resolve(dirname(fileURLToPath(import.meta.url)), '../src/swarm/client'), 'conversation.tsx', useTempDir(t, 'helmx-swarm-client-render-'))
      assert.doesNotMatch(bundle.code, /SwarmWorkbenchPanel/, 'conversation entrypoint must not bundle SwarmWorkbenchPanel')
    })

    test('swarm-int17: dynamic nodeId dispatch on online remote node (inherit), peer forkFrom, explicit local override, offline 409, missing cwd 400, and restrictToCwd 403', async (t) => {
      const root = useTempDir(t, 'helmx-swarm-dyn-node-')
      const env = getEnv()
      const { kernel, fabric } = env
      const dirs = { workDir: join(root, 'remote-workspace'), homeDir: join(root, 'remote-home'), tmpDir: join(root, 'remote-tmp') }
      for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
      const remoteNode = await registerFakeRemoteNode(kernel, fabric, 'remote-box', dirs)
      t.onTestFinished(() => remoteNode.close())
      assert.equal(remoteNode.accepted, true)
      assert.equal(kernel.envFabric.isOnline('remote-box'), true)

      const coord = await env.createCoord('Multi-Node Coord')
      const { groupId } = await env.createGroup(coord.id, 'Multi-Node Squad')
      const convCountBefore = kernel.conversations.listConversations().length
      for (const [input, code, status, expectedDetails] of [
        [{ name: 'nocwd', prompt: 'Missing remote cwd', nodeId: 'remote-box', isolation: 'inherit' }, 'validation_error', 400, undefined],
        [{ name: 'offlinew', prompt: 'Offline node', nodeId: 'offline-box', cwd: '/srv/offline', isolation: 'inherit' }, 'node_offline', 409, undefined],
        [{ name: 'missingremotecwd', prompt: 'Missing remote dir', nodeId: 'remote-box', cwd: '/srv/remote-missing', isolation: 'inherit' }, 'cwd_not_found', 400, { nodeId: 'remote-box', cwd: '/srv/remote-missing' }],
      ] as const) {
        const err = await assertRejectsCode(() => env.dispatchWorker({ groupId, ...input }, coord.id), code, status)
        if (expectedDetails) assert.deepEqual({ nodeId: (err.details as { nodeId?: string })?.nodeId, cwd: (err.details as { cwd?: string })?.cwd }, expectedDetails)
        assert.equal(kernel.conversations.listConversations().length, convCountBefore, `${code} must leave zero orphan conversations`)
      }

      setSwarmRoleResponses(env.faux, {
        remoter: doneSteps('Remote task complete'),
        remote_fork: doneSteps('Remote fork complete'),
        local_switch: doneSteps('Switched back to local'),
        coordinator: Array.from({ length: 3 }, () => fauxAssistantMessage('Coordinator noted completion.')),
      })
      const placements = [
        { input: { name: 'remoter', prompt: 'Run remote', nodeId: 'remote-box', cwd: dirs.workDir, isolation: 'inherit' }, nodeId: 'remote-box', cwd: dirs.workDir },
        { input: { name: 'remote_fork', prompt: 'Fork remote', forkFrom: 'remoter', isolation: 'inherit' }, nodeId: 'remote-box', cwd: dirs.workDir },
        { input: { name: 'local_switch', prompt: 'Switch local', forkFrom: 'remoter', nodeId: 'local', isolation: 'inherit' }, nodeId: 'local', cwd: env.repoDir },
      ]
      for (const p of placements) {
        const w = await env.dispatchWorker({ groupId, ...p.input }, coord.id)
        await waitSwarmIdle(kernel, w.workerConversationId, coord.id)
        const c = kernel.conversations.getConversation(w.workerConversationId)
        assert.deepEqual({ nodeId: c.nodeId, cwd: c.cwd, parent: c.parentConversationId }, { nodeId: p.nodeId, cwd: p.cwd, parent: coord.id })
      }
      const status = await env.boardStatus(groupId, coord.id)
      for (const p of placements) assert.equal(status.members.find((m) => m.name === p.input.name)?.nodeId, p.nodeId)
      await env.closeGroup({ groupId }, coord.id)

      // Profile.restrictToCwd blocks direct cross-node dispatch AND escape via unrestricted peer forkFrom
      await kernel.services.profiles.save({ id: 'restricted-coord', name: 'Restricted Coordinator', restrictToCwd: true })
      const restrictedCoord = await env.createCoord('Restricted Coord', { profileId: 'restricted-coord' })
      const { groupId: rGroupId } = await env.createGroup(restrictedCoord.id, 'Restricted Squad')
      const beforeDirect = kernel.conversations.listConversations().length
      await assertRejectsCode(
        () => env.dispatchWorker({ groupId: rGroupId, name: 'escape_direct', prompt: 'Direct', nodeId: 'remote-box', cwd: dirs.workDir, isolation: 'inherit' }, restrictedCoord.id),
        'path_outside_workspace', 403,
      )
      assert.equal(kernel.conversations.listConversations().length, beforeDirect)

      setSwarmRoleResponses(env.faux, { local_peer: doneSteps('Local peer done'), coordinator: [fauxAssistantMessage('Restricted coord noted peer.')] })
      const localPeer = await env.dispatchWorker({ groupId: rGroupId, name: 'local_peer', prompt: 'Work locally', profileId: 'assistant', isolation: 'inherit' }, restrictedCoord.id)
      await waitSwarmIdle(kernel, localPeer.workerConversationId, restrictedCoord.id)

      const beforePeerEscape = kernel.conversations.listConversations().length
      for (const escapeInput of [
        { name: 'escape_peer_node', prompt: 'Escape node', forkFrom: 'local_peer', nodeId: 'remote-box', cwd: dirs.workDir, isolation: 'inherit' },
        { name: 'escape_peer_cwd', prompt: 'Escape cwd', forkFrom: 'local_peer', cwd: dirs.workDir, isolation: 'inherit' },
      ]) {
        await assertRejectsCode(() => env.dispatchWorker({ groupId: rGroupId, ...escapeInput }, restrictedCoord.id), 'path_outside_workspace', 403)
      }
      assert.equal(kernel.conversations.listConversations().length, beforePeerEscape)
      await env.closeGroup({ groupId: rGroupId }, restrictedCoord.id)
    })

    test('swarm-int6: archive_worker and close_group persist archived member timing and preserve history after conversation deletion', async () => {
      const env = getEnv()
      const { kernel } = env
      const coord = await env.createCoord('Timing Coord')
      const { groupId } = await env.createGroup(coord.id, 'Timing Squad', { objective: 'Verify timing solidification' })
      setSwarmRoleResponses(env.faux, {
        coordinator: [fauxAssistantMessage('Coordinator noted both deliveries.')],
        alpha: doneSteps('alpha finished work', 'alpha done'),
        beta: doneSteps('beta finished work', 'beta done'),
      })

      const dispatchAlpha = () => execDerivedTool<{ workerConversationId: number }>(kernel, 'swarm_dispatch_worker',
        { groupId, name: 'alpha', prompt: 'Do alpha work', model: 'faux/faux-1', effort: 'low' },
        { conversationId: coord.id, callId: 'dispatch-alpha' })
      const dispAlpha = (await dispatchAlpha()).structuredOutput
      const dispBeta = await env.dispatchWorker({ groupId, name: 'beta', prompt: 'Do beta work' }, coord.id)
      await waitSwarmIdle(kernel, dispAlpha.workerConversationId, dispBeta.workerConversationId, coord.id)

      await env.invoke('switch_worker_model', { groupId, name: 'alpha', model: 'faux/faux-2', effort: 'high' }, coord.id)
      const liveStatus = await env.boardStatus(groupId, coord.id)
      const liveAlpha = liveStatus.members.find((m) => m.name === 'alpha')!
      const liveBeta = liveStatus.members.find((m) => m.name === 'beta')!
      assert.ok(!('dispatchKey' in liveAlpha) && !('dispatchSnapshot' in liveAlpha))
      assert.deepEqual([liveAlpha.model, liveAlpha.thinkingLevel], ['faux/faux-2', 'high'])
      assert.ok(typeof liveAlpha.runDurationMs === 'number' && liveAlpha.runDurationMs >= 0 && (liveAlpha.turnCount ?? 0) >= 1)
      assert.ok(typeof liveBeta.runDurationMs === 'number' && (liveBeta.turnCount ?? 0) >= 1)

      const readMeta = () => readGroupMeta(env.dataDir, groupId)

      await env.archiveWorker({ groupId, name: 'alpha' }, coord.id)
      const afterArchive = readMeta()
      assert.deepEqual([afterArchive.archivedMemberCount, afterArchive.members.map((m) => m.name)], [1, ['beta']])
      const { presentationMeta } = await dispatchAlpha()
      assert.deepEqual([presentationMeta.workerConversationId, presentationMeta.model, presentationMeta.effort], [dispAlpha.workerConversationId, 'faux/faux-1', 'low'])
      const metaAlpha = (await env.boardStatus(groupId)).members.find((m) => m.name === 'alpha')!
      assert.deepEqual({ lifecycle: metaAlpha.lifecycle, runDurationMs: metaAlpha.runDurationMs, turnCount: metaAlpha.turnCount }, { lifecycle: 'archived', runDurationMs: liveAlpha.runDurationMs, turnCount: liveAlpha.turnCount })

      await env.closeGroup({ groupId, summary: 'all timing solidified' }, coord.id)
      const metaAfterClose = readMeta()
      assert.equal(metaAfterClose.status, 'closed')
      assert.equal(typeof metaAfterClose.closedAt, 'number')
      assert.deepEqual([metaAfterClose.archivedMemberCount, metaAfterClose.members], [2, []])
      const metaBeta = (await env.boardStatus(groupId)).members.find((m) => m.name === 'beta')!
      assert.deepEqual({ lifecycle: metaBeta.lifecycle, runDurationMs: metaBeta.runDurationMs, turnCount: metaBeta.turnCount }, { lifecycle: 'archived', runDurationMs: liveBeta.runDurationMs, turnCount: liveBeta.turnCount })

      await kernel.conversations.deleteConversation(dispAlpha.workerConversationId)
      await kernel.conversations.deleteConversation(dispBeta.workerConversationId)
      const hist = await env.boardStatus(groupId, coord.id)
      assert.equal(hist.group.status, 'closed')
      assert.equal(typeof hist.group.closedAt, 'number')
      for (const [name, live] of [['alpha', liveAlpha], ['beta', liveBeta]] as const) {
        const m = hist.members.find((x) => x.name === name)!
        assert.deepEqual([m.model, m.thinkingLevel], [live.model, live.thinkingLevel])
        assert.deepEqual({ liveState: m.liveState, runDurationMs: m.runDurationMs, turnCount: m.turnCount }, { liveState: 'missing', runDurationMs: live.runDurationMs, turnCount: live.turnCount })
      }
    })

    test('swarm-int12: external runtime & nodeId rejection, flat forkFrom, skill whitelist gating, bounded index lazy load & prompt metadata', async () => {
      const env = getEnv()
      const { kernel } = env
      // 1) Restricted profile without swarm skill
      await kernel.services.profiles.save({ id: 'no-swarm-skill', name: 'No Swarm Skill', skills: [] })
      const noSkillCoord = await env.createCoord('Restricted Coord', { profileId: 'no-swarm-skill' })
      await assertRejectsCode(() => kernel.conversations.submitInput(noSkillCoord.id, '/skill:swarm try orchestrating'), 'input_blocked')

      const { groupId: noSkillGroupId } = await env.createGroup(noSkillCoord.id, 'Direct Group No Skill')
      const { meta: noSkillMeta } = await submitAndCapture(env, noSkillCoord.id, 'Check sections', 'Noted without skill.')
      assert.equal((noSkillMeta.sectionsById['swarm.active_group'] ?? '').includes('load_skill('), false)
      const actionsSec = noSkillMeta.sectionsById['prompt.actions'] ?? ''
      for (const hidden of ['complete_board_members', 'list_mentionable', 'builtin:swarm.update_group']) assert.equal(actionsSec.includes(hidden), false)
      assertToolSet(noSkillMeta.toolNames, ['run_action', 'swarm_dispatch_worker'], ['swarm_update_group'])
      await env.closeGroup({ groupId: noSkillGroupId }, noSkillCoord.id)

      // 2) Dispatch validation, flat forkFrom & derived action tool envelope
      const coord = await env.createCoord('Flat Coord')
      const { groupId } = await env.createGroup(coord.id, 'Flat Squad')
      for (const [input, code, status] of [
        [{ name: 'badnode', prompt: 'Fail', nodeId: '../bad-node' }, 'validation_error', 400],
        [{ name: 'nocwdnode', prompt: 'Fail', nodeId: 'nonexistent-node' }, 'validation_error', 400],
        [{ name: 'offlinenode', prompt: 'Fail', nodeId: 'nonexistent-node', cwd: '/remote/work' }, 'node_offline', 409],
      ] as const) {
        await assertRejectsCode(() => env.dispatchWorker({ groupId, ...input }, coord.id), code, status)
      }

      setSwarmRoleResponses(env.faux, {
        alpha: [fauxAssistantMessage('Alpha settled reply')],
        beta: [fauxAssistantMessage('Beta forked settled reply')],
        coordinator: [fauxAssistantMessage('Coord noted'), fauxAssistantMessage('Coord noted')],
      })
      const alpha = await env.dispatchWorker({ groupId, name: 'alpha', prompt: 'Seed alpha' }, coord.id)
      await env.waitIdle(alpha.workerConversationId)
      const beta = await env.dispatchWorker({ groupId, name: 'beta', prompt: 'Fork peer alpha', forkFrom: 'alpha' }, coord.id)
      await env.waitIdle(beta.workerConversationId)
      assert.equal(kernel.conversations.getConversation(beta.workerConversationId).parentConversationId, coord.id)

      const toolRes = await execDerivedTool<BoardViewDoc>(kernel, 'swarm_board_status', { groupId }, { conversationId: coord.id })
      assert.ok(toolRes.output.includes('Flat Squad'))
      assert.equal(toolRes.structuredOutput.group.id, groupId)
      await env.waitSwarmSettled()
      await env.closeGroup({ groupId }, coord.id)

      // 3) Bounded index (MAX_INDEX_CLOSED_GROUPS = 50) + lazy closed group loading
      const evictedCoord = await env.createCoord('Evicted Hist Coord')
      const evictedGroup = await env.createGroup(evictedCoord.id, 'Evicted Historic Group')
      setSwarmRoleResponses(env.faux, { evictedw: doneSteps('Evicted worker done', 'Evicted worker settled'), coordinator: [fauxAssistantMessage('Coord ack')] })
      const evictedWorker = await env.dispatchWorker({ groupId: evictedGroup.groupId, name: 'evictedw', prompt: 'Worker in evicted group' }, evictedCoord.id)
      await waitSwarmIdle(kernel, evictedWorker.workerConversationId, evictedCoord.id)
      await env.closeGroup({ groupId: evictedGroup.groupId }, evictedCoord.id)

      // Fill the closed index on reload, then cross the limit through the live action path.
      await kernel.plugins.disable(SWARM_PLUGIN_ID, { force: true })
      const historyCoord = await env.createCoord('Historical coordinator')
      const closedAt = Date.now() + 1
      const history = Array.from({ length: 50 }, (_, i) => `history-${i}`)
      for (const [i, id] of history.entries()) {
        const record: CollabGroupRecord = {
          id, title: `Hist Group ${i}`, coordinatorConversationId: historyCoord.id,
          status: 'closed', headSeq: 0, members: [], coordinatorNotifiedSeq: 0, coordinatorPendingSeq: 0,
          createdAt: closedAt - i, updatedAt: closedAt, closedAt,
        }
        writeGroupFixture(swarmDir(env.dataDir), record)
      }
      await kernel.plugins.enable(SWARM_PLUGIN_ID)
      const indexedGroups = () => (kernel.plugins.getPublicDoc(SWARM_PLUGIN_ID, 'index').value as SwarmIndexDoc).groups
      const indexedIds = () => indexedGroups().map((g) => g.id)
      assert.deepEqual(indexedIds(), history)

      const liveCoord = await env.createCoord('Index boundary coordinator')
      const boardState = () => kernel.plugins.getPublicSessionDoc(SWARM_PLUGIN_ID, BOARD_STATE_DOC_NAME, liveCoord.id).value as BoardStateDoc | null
      await waitFor(() => Date.now() > closedAt)
      const live = await env.createGroup(liveCoord.id, 'Index boundary group')
      assert.equal(activeGroupOf(kernel, liveCoord.id)?.id, live.groupId)
      assert.deepEqual(indexedIds(), [live.groupId, ...history])
      assert.equal(boardState()?.group.id, live.groupId)
      assert.equal(boardState()?.group.status, 'active')

      await env.closeGroup({ groupId: live.groupId }, liveCoord.id)
      assert.equal(activeGroupOf(kernel, liveCoord.id), undefined)
      assert.equal(boardState(), null)
      assert.deepEqual(indexedIds(), [live.groupId, ...history.slice(0, -1)])
      assert.ok(indexedGroups().every((g) => g.status === 'closed'))
      assert.equal((await env.boardStatus(live.groupId)).group.status, 'closed')
      assert.equal((await env.boardStatus(history.at(-1)!)).group.title, 'Hist Group 49')
      assert.equal(boardState(), null, 'reading history must not restore the live projection')

      const byArchivedCoord = await env.invoke<BoardViewDoc>('board_status', {}, evictedCoord.id)
      assert.equal(byArchivedCoord.group.id, evictedGroup.groupId)
      assert.ok((await env.invoke<{ posts: BoardPost[] }>('board_read', { groupId: byArchivedCoord.group.id }, evictedCoord.id)).posts.length >= 1)
      assert.equal((await env.invoke<BoardViewDoc>('board_status', {}, evictedWorker.workerConversationId)).group.id, evictedGroup.groupId)
    })
  })

  test('swarm-int1: default-enabled zero-resident boot, idle workflow-disable freedom, swarm skill lifecycle, same-turn tool unlock, byte-constant <active_swarm_group>, and inUse guard', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-int-'), gitTemplate, { fullHub: true })
    t.onTestFinished(() => env.close())
    const { kernel } = env

    // 1) Default-enabled in createHelmx, zero background resident conversations on boot
    assert.equal(kernel.plugins.list().find((p) => p.id === SWARM_PLUGIN_ID)?.enabled, true)
    assert.equal(kernel.conversations.listConversations().some((c) => c.ownedBy === 'helmx' || c.tags.includes(COORDINATOR_TAG) || c.tags.includes(WORKER_TAG)), false)

    // 2) Idle workflow/worktree disable freedom
    for (const depId of [WORKFLOW_ID, WORKTREE_ID]) {
      await kernel.plugins.disable(depId)
      assert.equal(kernel.plugins.list().find((p) => p.id === depId)?.enabled, false)
      await kernel.plugins.enable(depId)
      assert.equal(kernel.plugins.list().find((p) => p.id === depId)?.enabled, true)
    }

    const coord = await env.createCoord('Feature Chat')

    // 3) Managed skill available while enabled, zero duplicate commandPalette UI
    assert.equal(SWARM_SKILL_ID, 'swarm')
    assert.equal(kernel.plugins.listUi().filter((u) => u.pluginId === SWARM_PLUGIN_ID && u.surface === 'commandPalette').length, 0)
    const loadedSkill = await kernel.scopedSkills.loadSkillForConversation(coord.id, { skillId: SWARM_SKILL_ID })
    assert.match(loadedSkill.text, /your own managed worktree/)
    assert.match(loadedSkill.text, /helmx swarm update-group/)
    assert.ok(loadedSkill.text.includes('run_action({ actionId: "builtin:swarm.update_group"'))
    assert.ok(!loadedSkill.text.includes('swarm_update_group'))
    for (const toolName of SWARM_TOOL_NAMES) assert.ok(loadedSkill.text.includes(toolName), `swarm SKILL.md should document ${toolName}`)

    // 4) Same-turn tool unlock after swarm_create_group
    const preCapture: Array<ReturnType<typeof captureRequestMeta>> = []
    env.faux.setResponses([
      (ctx) => { preCapture.push(captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[])); return fauxToolMsg('swarm_create_group', { title: 'API Squad', objective: 'Ship v2 API' }) },
      (ctx) => { preCapture.push(captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[])); return fauxAssistantMessage('Group created and squad tools unlocked.') },
    ])
    await kernel.conversations.submitInput(coord.id, 'Start a squad')
    await env.waitIdle(coord.id)
    assert.equal(preCapture.length, 2)
    assertToolSet(preCapture[0]!.toolNames, ['swarm_create_group', 'subagent', 'bash'], ['swarm_dispatch_worker', 'swarm_board_post'])
    assert.equal(preCapture[0]!.sectionsById['swarm.active_group'], undefined)
    assertToolSet(
      preCapture[1]!.toolNames,
      ['run_action', 'swarm_dispatch_worker', 'swarm_board_post', 'swarm_board_read', 'swarm_board_status', 'swarm_abort_worker', 'swarm_switch_worker_model', 'swarm_inspect_worker', 'swarm_archive_worker', 'swarm_close_group', 'bash', 'edit', 'write'],
      ['swarm_create_group', 'swarm_update_group', 'subagent', 'SubagentWorkflow'],
    )
    const sectionInitial = preCapture[1]!.sectionsById['swarm.active_group']
    assert.ok(typeof sectionInitial === 'string' && sectionInitial.includes('<active_swarm_group'))

    await assertRejectsCode(() => env.createGroup(coord.id, 'Second'), 'swarm_group_already_active', 409)
    await env.waitSwarmSettled()
    await assertRejectsCode(() => kernel.plugins.disable(SWARM_PLUGIN_ID), 'plugin_in_use', 409)

    // 5) Byte-constant <active_swarm_group> across member scaling & metadata edits
    setSwarmRoleResponses(env.faux, {
      alpha: commentSteps('w1 booted', 'w1 idle'),
      beta: commentSteps('w2 booted', 'w2 idle'),
      coordinator: [fauxAssistantMessage('Coordinator noted idle boot comments.')],
    })
    const w1 = await env.dispatchWorker<{ workerConversationId: number; groupId: string }>({ prompt: 'Role 1', name: 'alpha' }, coord.id)
    const w2 = await env.dispatchWorker({ prompt: 'Role 2', name: 'beta' }, coord.id)
    await waitSwarmIdle(kernel, w1.workerConversationId, w2.workerConversationId, coord.id)

    const indexDoc = kernel.plugins.getPublicDoc(SWARM_PLUGIN_ID, 'index').value as SwarmIndexDoc
    assert.equal(indexDoc.workers.length, 2)
    assert.equal(indexDoc.workers[0]!.coordinatorConversationId, coord.id)

    await env.invoke('update_group', { groupId: w1.groupId, title: 'Renamed API Squad', objective: 'Updated objective text' }, coord.id)
    await env.archiveWorker({ groupId: w1.groupId, name: 'beta' }, coord.id)

    let sectionAfterScaling: string | undefined
    setSwarmRoleResponses(env.faux, {
      coordinator: [
        (ctx) => { sectionAfterScaling = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]).sectionsById['swarm.active_group']; return fauxBash('echo quick-lookup-ok') },
        fauxAssistantMessage('Quick lookup finished.'),
      ],
    })
    await kernel.conversations.submitInput(coord.id, 'Check prompt cache stability')
    await env.waitIdle(coord.id)
    assert.equal(sectionAfterScaling, sectionInitial, 'active_swarm_group must stay 100% byte-constant')
    assert.match(JSON.stringify((await kernel.conversations.getConversationDetail(coord.id, { limit: 10 })).entries), /quick-lookup-ok/)

    await env.waitSwarmSettled()
    await env.closeGroup({ groupId: w1.groupId }, coord.id)
    await env.waitSwarmSettled()
    await kernel.plugins.disable(SWARM_PLUGIN_ID)
    await assertRejectsCode(() => kernel.scopedSkills.loadSkillForConversation(coord.id, { skillId: SWARM_SKILL_ID }), 'skill_not_available')
  })
})
