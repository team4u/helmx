/**
 * `builtin:swarm` 黑板路由、正交唤醒、回合结算与自愈守卫组合层集成测试（Integration 档）：
 * 1) forkFrom 干净锚点热分叉、直接成员寻址、被动留言(wake: false)与合并唤醒、
 *    abort_worker 原地刹车、switch_worker_model 原地切模、inspect_worker 与 @ 幂等补全；
 * 2) 回合 failed 自动上板 [blocker]、防哑巴退场单次续催 -> 二次命中代发 [blocker]、
 *    6 条件 0-Token 根因 [stall] 守卫与 Hub 重启补发未送达信封；
 * 3) 多工具轮成员回合的精确结算（回归 handOver 误判）；
 * 4) done 非竞态补报、失败回合排队唤醒送达、活跃成员删锁与停用期对账；
 * 5) 主控分层唤醒（review 越过长跑成员、无唤醒 done 触发 stall、inflightReport 权威恢复、跨重启补报）；
 * 6) 唤醒投递游标推进与回合结算竞态：回合先结算时已结算的 inflight 唤醒先归并，静默退场续催与兜底 [blocker] 不被吞掉。
 */
import { afterAll, describe, test } from 'vitest'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'

import { createHubHandler } from '@helmx/hub-http'
import type { KernelRuntime } from '@helmx/kernel'
import { actionToolResult } from '@helmx/kernel/testing'
import { createMemoryDoc, createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, type PlanningOrchestrationToolsCapability } from '../src/contracts.js'
import { assertRejectsCode, cleanupWorktreeLikeUser, createGitTemplate, deferred, makeFauxProvider, useTempDir, waitFor, type FauxProviderHandle } from './helpers/plugin-test-env.js'
import {
  WORKFLOW_ID, captureRequestMeta, createSwarmSquad, fauxBash, fauxBoardPost, fauxToolMsg, openSwarmEnv,
  openSwarmRuntime, readBoardPosts, setSwarmRoleResponses, swarmInvoke, useSharedSwarmEnv, waitBoardPost, waitSwarmIdle,
} from './helpers/swarm-integration-env.js'
import { createCollabGroupRuntime } from '../src/swarm/group-store.js'
import type { CollabGroupRuntime } from '../src/swarm/contracts.js'
import { FORKED_CHILD_CONTEXT_GUIDANCE } from '../src/shared-helpers.js'
import { SWARM_PLUGIN_ID, SWARM_TOOL_NAMES, WORKER_TAG, resolveSwarmConfig, type BoardPost, type CollabGroupRecord } from '../src/swarm.js'

const CHAIN_WAIT_MS = 20_000

const groupFile = (dataDir: string, groupId: string, name: 'meta.json' | 'board.jsonl') =>
  join(dataDir, 'plugins', 'builtin%3Aswarm', 'groups', groupId, name)
const readGroupMeta = (dataDir: string, groupId: string) =>
  JSON.parse(readFileSync(groupFile(dataDir, groupId, 'meta.json'), 'utf8')) as CollabGroupRecord
const mutateGroupMeta = (dataDir: string, groupId: string, mutate: (meta: CollabGroupRecord) => void): CollabGroupRecord => {
  const meta = readGroupMeta(dataDir, groupId); mutate(meta)
  writeFileSync(groupFile(dataDir, groupId, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  return meta
}
const appendDiskPost = (dataDir: string, groupId: string, post: BoardPost) => {
  const p = groupFile(dataDir, groupId, 'board.jsonl')
  const posts = readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as BoardPost)
  writeFileSync(p, `${[...posts, post].map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8')
}
const getInputEntries = async (kernel: KernelRuntime, convId: number, limit = 50) =>
  (await kernel.conversations.getConversationDetail(convId, { limit })).entries.filter((e) => e.kind === 'helmx.input')
const getBoardReportEntries = async (kernel: KernelRuntime, convId: number, limit = 50) =>
  (await getInputEntries(kernel, convId, limit)).filter((e) => JSON.stringify(e.data ?? '').includes('swarm_board_report'))
const findInputData = async (kernel: KernelRuntime, convId: number, pred: (d: { id?: string; meta?: Record<string, unknown> }) => boolean, limit = 30) =>
  (await getInputEntries(kernel, convId, limit)).find((e) => typeof e.data === 'object' && e.data !== null && pred(e.data as { id?: string; meta?: Record<string, unknown> }))?.data as { id?: string; meta: Record<string, unknown> } | undefined

async function execDerivedTool<TOut>(kernel: KernelRuntime, toolName: string, input: Record<string, unknown>, ctx: { conversationId: number; callId?: string }) {
  const spec = kernel.plugins.listTools().find((t) => t.name === toolName)
  assert.ok(spec && spec.sourceKind === 'action', `expected derived action tool ${toolName}`)
  const normalized = actionToolResult(await kernel.plugins.executeTool(toolName, input, ctx), input, (text) => text, {
    structuredOutputSchema: spec.structuredOutputSchema, presentationMetaSchema: spec.presentationMetaSchema,
    projectPresentationMeta: spec.projectPresentationMeta, formatOutput: spec.formatOutput, toolName: spec.name,
  })
  return { output: normalized.output.map((b) => b.text).join(''), structuredOutput: normalized.structuredOutput as TOut }
}

const extractUserText = (messages: readonly unknown[]): string =>
  (messages as Array<{ role?: string; content?: unknown }>).filter((m) => m.role === 'user')
    .map((m) => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text: unknown }).text) : '')).join('\n') : '')
    .join('\n')
const waitWorkerDoing = (kernel: KernelRuntime, convId: number, substr: string) =>
  waitFor(() => (kernel.conversations.getConversation(convId).doing ?? '').includes(substr), { timeoutMs: CHAIN_WAIT_MS })
const assertMatches = (text: string, patterns: readonly RegExp[]) => { for (const p of patterns) assert.match(text, p) }

describe('builtin:swarm board routing, settlement & self-healing', { concurrent: true }, () => {
  const gitTemplate = createGitTemplate()
  afterAll(() => gitTemplate.cleanup())

  describe('shared routing runtime', { sequential: true }, () => {
    const getEnv = useSharedSwarmEnv(gitTemplate, 'helmx-swarm-routing-shared-')

    test('swarm-int3: forkFrom clean anchor, direct targeting & passive wake=false coalescing, abort_worker brake, switch_worker_model, inspect_worker, and @ completions', async () => {
      const env = getEnv()
      const { kernel } = env.app
      try {
        const coord = await env.createCoord('Context Coordinator')
        env.faux.setResponses([fauxAssistantMessage('Architecture context: token format is v3-hmac.')])
        await kernel.conversations.submitInput(coord.id, 'Remember architecture token format v3-hmac')
        await env.waitIdle(coord.id)
        const { groupId } = await env.createGroup(coord.id, 'Fork & Routing Squad')

        let forkedSawHistory = false
        setSwarmRoleResponses(env.faux, {
          coder: [
            (ctx) => { forkedSawHistory = JSON.stringify(ctx.messages).includes('v3-hmac'); return fauxBoardPost(['coordinator'], 'comment', 'forked ready') },
            fauxAssistantMessage('Forked worker parked.'),
          ],
          coordinator: [fauxAssistantMessage('Coordinator noted forked worker stall.')],
        })
        const coder = await env.dispatchWorker({ prompt: 'Stand by with forked context.', name: 'coder', forkFrom: 'coordinator' }, coord.id)
        await waitSwarmIdle(kernel, coder.workerConversationId, coord.id)
        assert.equal(forkedSawHistory, true, 'forkFrom="coordinator" must inherit clean parent conversation history')
        assert.deepEqual(kernel.conversations.getConversation(coder.workerConversationId).tags, [WORKER_TAG])

        const inspected = await env.invoke<{ conversationId: number; name: string; groupId: string }>('inspect_worker', { groupId, name: 'coder' }, coord.id)
        assert.deepEqual({ conversationId: inspected.conversationId, name: inspected.name, groupId: inspected.groupId }, { conversationId: coder.workerConversationId, name: 'coder', groupId })

        type AtResult = { items: Array<{ id: string; insertText: string; reference: { provider: string; id: string; target: string } }> }
        for (const c of [
          { query: 'cod', convId: coord.id, id: 'coder', refId: 'member:coder', target: `conversation:${coder.workerConversationId}`, exactIds: ['coder'] },
          { query: '', convId: coord.id, id: 'all', refId: 'member:all', target: `plugin:${SWARM_PLUGIN_ID}/groups` },
          { query: '', convId: coder.workerConversationId, id: 'coordinator', refId: 'member:coordinator', target: `plugin:${SWARM_PLUGIN_ID}/groups` },
        ]) {
          const res = await env.invoke<AtResult>('complete_board_members', { query: c.query, conversationId: c.convId }, c.convId)
          if (c.exactIds) assert.deepEqual(res.items.map((i) => i.id), c.exactIds)
          const item = res.items.find((i) => i.id === c.id)!
          assert.deepEqual({ insertText: item.insertText, provider: item.reference.provider, id: item.reference.id, target: item.reference.target },
            { insertText: '', provider: SWARM_PLUGIN_ID, id: c.refId, target: c.target })
        }

        // Passive comment (wake: false) must not wake idle coder
        const beforeSeq = kernel.conversations.getConversation(coder.workerConversationId).completionSeq
        const coderBefore = (await env.boardStatus(groupId)).members.find((m) => m.name === 'coder')!
        const commentRes = await env.invoke<{ post: BoardPost }>('board_post', { groupId, to: ['coder'], kind: 'comment', body: 'Passive heads-up note #A' })
        assert.equal(commentRes.post.wake, false)
        await Promise.resolve()
        assert.equal(kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID), 0)
        const coderAfter = (await env.boardStatus(groupId)).members.find((m) => m.name === 'coder')!
        assert.deepEqual({ pendingWakeupSeq: coderAfter.pendingWakeupSeq, liveState: coderAfter.liveState }, { pendingWakeupSeq: coderBefore.pendingWakeupSeq, liveState: 'idle' })
        await env.waitIdle(coder.workerConversationId)
        assert.equal(kernel.conversations.getConversation(coder.workerConversationId).completionSeq, beforeSeq)

        // Subsequent wake=true handoff sweeps BOTH passive comment AND handoff into one wakeup
        let sweptPrompt = ''
        const slowGate = deferred<void>()
        setSwarmRoleResponses(env.faux, {
          coder: [async (ctx) => { sweptPrompt = JSON.stringify(ctx.messages.slice(-2)); await slowGate.promise; return fauxAssistantMessage('Should be aborted') }],
        })
        await env.invoke('board_post', { groupId, to: ['coder'], kind: 'handoff', body: 'Active QA handoff #B' })
        await waitFor(() => sweptPrompt !== '', { timeoutMs: CHAIN_WAIT_MS })
        assertMatches(sweptPrompt, [/Passive heads-up note #A/, /Active QA handoff #B/])

        // Live hot-switch while working -> abort_worker -> idle switch
        const assertSwitchModel = async (model: string, expectedMode: 'live' | 'idle') => {
          const res = await env.invoke<{ model: string; appliedMode: string }>('switch_worker_model', { groupId, name: 'coder', model }, coord.id)
          assert.deepEqual([res.model, res.appliedMode, kernel.conversations.getConversation(coder.workerConversationId).model], [model, expectedMode, model])
        }
        await assertSwitchModel('faux/faux-2', 'live')
        const abortPromise = env.invoke<{ aborted: boolean }>('abort_worker', { groupId, name: 'coder' }, coord.id)
        slowGate.resolve()
        assert.equal((await abortPromise).aborted, true)
        await env.waitIdle(coder.workerConversationId)
        await assertSwitchModel('faux/faux-1', 'idle')

        await env.waitSwarmSettled()
        await env.closeGroup({ groupId }, coord.id)
      } finally {
        env.faux.setResponses([])
      }
    })

    test('swarm-int6: multi-tool-round worker turn settles once — no mid-turn silent-exit nudge, no false system blocker, single post-done coordinator report', async () => {
      const env = getEnv()
      const { kernel } = env.app
      let groupId = '', coordId = 0
      try {
        ;({ coordId, groupId } = await createSwarmSquad(kernel, env.repoDir, 'Handover Coord', 'Handover Squad'))
        setSwarmRoleResponses(env.faux, {
          coder: [fauxBash('echo step one'), fauxBash('echo step two'), fauxBoardPost(['coordinator'], 'done', 'Shipped after two tool rounds.'), fauxAssistantMessage('Final summary.')],
          coordinator: [fauxAssistantMessage('Coordinator received the final done report.')],
        })
        const worker = await env.dispatchWorker({ prompt: 'Run two tool steps, then post done.', name: 'coder' }, coordId)
        await waitSwarmIdle(kernel, worker.workerConversationId, coordId)

        const posts = await readBoardPosts(kernel, groupId)
        assert.equal(posts.filter((p) => p.from === 'system').length, 0)
        assert.equal(posts.filter((p) => p.kind === 'done' && p.from === 'coder').length, 1)
        const workerDetail = await kernel.conversations.getConversationDetail(worker.workerConversationId, { limit: 50 })
        assert.equal(workerDetail.entries.some((e) => JSON.stringify(e.data ?? '').includes('swarm_silent_exit_nudge')), false)
        const reportInputs = await getBoardReportEntries(kernel, coordId)
        assert.equal(reportInputs.length, 1)
        assert.match(JSON.stringify(reportInputs[0]!.data ?? ''), /\[done\] @coder/)
      } finally {
        if (groupId && coordId) await env.closeGroup({ groupId }, coordId).catch(() => {})
        env.faux.setResponses([])
      }
    })

    test('swarm-int16: switch_worker_model effort+prompt one-shot resume, board_status model summary, and 0-token peer hop circuit breaker', async () => {
      const env = getEnv()
      const { kernel } = env.app
      try {
        await kernel.plugins.setConfig(SWARM_PLUGIN_ID, { maxPeerHopsWithoutCoordinator: 2 })
        const { coordId, groupId } = await createSwarmSquad(kernel, env.repoDir, 'Swarm Polish Coord', 'Polish Squad')

        // 1) switch_worker_model with effort + prompt (idempotent replay) + board_status model= summary
        let resumedOnNewModel = false
        setSwarmRoleResponses(env.faux, {
          alpha: [
            fauxBoardPost(['coordinator'], 'comment', 'alpha parked'),
            fauxAssistantMessage('alpha parked'),
            () => { resumedOnNewModel = true; return fauxBoardPost(['coordinator'], 'done', 'alpha resumed on faux-2') },
            fauxAssistantMessage('alpha resumed done'),
          ],
          coordinator: [fauxAssistantMessage('Coordinator noted stall.'), fauxAssistantMessage('Coordinator noted resumed alpha done.')],
        })
        const alpha = await env.dispatchWorker({ groupId, name: 'alpha', prompt: 'Initial turn on faux-1' }, coordId)
        await waitSwarmIdle(kernel, alpha.workerConversationId, coordId)

        const switchInput = { groupId, name: 'alpha', model: 'faux/faux-2', effort: 'high', prompt: 'Continue task on stronger model.' }
        const switchRes = await execDerivedTool<{ model: string; effort?: string; postSeq?: number }>(kernel, 'swarm_switch_worker_model', switchInput, { conversationId: coordId, callId: 'call-switch-resume-1' })
        assert.deepEqual([switchRes.structuredOutput.model, switchRes.structuredOutput.effort, kernel.conversations.getConversation(alpha.workerConversationId).thinkingLevel], ['faux/faux-2', 'high', 'high'])
        assert.ok(typeof switchRes.structuredOutput.postSeq === 'number')
        assertMatches(switchRes.output, [/effort=high/, /brief #/])

        const replayRes = await execDerivedTool<{ postSeq?: number }>(kernel, 'swarm_switch_worker_model', switchInput, { conversationId: coordId, callId: 'call-switch-resume-1' })
        assert.equal(replayRes.structuredOutput.postSeq, switchRes.structuredOutput.postSeq)

        await waitFor(() => resumedOnNewModel, { timeoutMs: CHAIN_WAIT_MS })
        await waitSwarmIdle(kernel, alpha.workerConversationId, coordId)
        assert.match((await execDerivedTool(kernel, 'swarm_board_status', { groupId }, { conversationId: coordId })).output, /model=faux\/faux-2/)

        // 2) 0-Token peer-to-peer hop circuit breaker (maxPeerHopsWithoutCoordinator = 2)
        let p1Turns = 0, p2Turns = 0
        setSwarmRoleResponses(env.faux, {
          p1: [
            () => { p1Turns += 1; return fauxBoardPost(['p2'], 'handoff', 'Ping #1 to p2') },
            fauxAssistantMessage('p1 sent ping 1'),
            () => { p1Turns += 1; return fauxBoardPost(['p2'], 'handoff', 'Ping #2 to p2 (should trip breaker)') },
            fauxAssistantMessage('p1 sent ping 2'),
          ],
          p2: [
            fauxBoardPost(['coordinator'], 'comment', 'p2 ready'),
            fauxAssistantMessage('p2 ready'),
            () => { p2Turns += 1; return fauxBoardPost(['p1'], 'review', 'Pong #1 back to p1') },
            fauxAssistantMessage('p2 sent pong 1'),
            () => { p2Turns += 1; return fauxAssistantMessage('p2 should NOT be woken on tripped hop 3') },
          ],
          coordinator: [fauxAssistantMessage('Coordinator noted p2 ready stall.'), fauxAssistantMessage('Coordinator received circuit breaker blocker.')],
        })
        const p2 = await env.dispatchWorker({ groupId, name: 'p2', prompt: 'Stand by as reviewer' }, coordId)
        await waitSwarmIdle(kernel, p2.workerConversationId, coordId)
        const p1 = await env.dispatchWorker({ groupId, name: 'p1', prompt: 'Start ping-pong loop with p2' }, coordId)

        await waitBoardPost(kernel, groupId, (posts) => posts.some((p) => p.from === 'system' && p.kind === 'blocker' && p.body.includes('circuit breaker tripped')), CHAIN_WAIT_MS)
        await waitSwarmIdle(kernel, p1.workerConversationId, p2.workerConversationId, coordId)
        assert.deepEqual({ p1Turns, p2Turns }, { p1Turns: 2, p2Turns: 1 })
        await env.closeGroup({ groupId }, coordId)
      } finally {
        await kernel.plugins.setConfig(SWARM_PLUGIN_ID, { maxPeerHopsWithoutCoordinator: 16 }).catch(() => {})
        env.faux.setResponses([])
      }
    })

    test('swarm-int18: forkFrom worker persists forked=true & context boundary, non-forked worker follows builtin:workflow.maxSubagentDepth (default 1, opt-in 2)', async () => {
      const env = getEnv()
      const { kernel } = env.app
      try {
        await kernel.services.profiles.save({ id: 'reviewer', name: 'Reviewer', skills: [] })
        const coord = await env.createCoord('Fork Guard Coord')
        env.faux.setResponses([fauxAssistantMessage('Stored parent context FK-88.')])
        await kernel.conversations.submitInput(coord.id, 'Remember context FK-88 and do not re-delegate it.')
        await env.waitIdle(coord.id)
        const { groupId } = await env.createGroup(coord.id, 'Fork Guard Squad')

        const captured: Record<string, ReturnType<typeof captureRequestMeta>> = {}
        let forkedRwSawHistory = false
        const captureRole = (name: string) => [
          (ctx: { messages: unknown[] }) => {
            captured[name] = captureRequestMeta(ctx.messages as Record<string, unknown>[])
            if (name === 'forked_rw') forkedRwSawHistory = JSON.stringify(ctx.messages).includes('FK-88')
            return fauxBoardPost(['coordinator'], 'done', `${name} done`)
          },
          fauxAssistantMessage(`${name} settled`),
        ]
        setSwarmRoleResponses(env.faux, {
          forked_rw: captureRole('forked_rw'),
          forked_ro: captureRole('forked_ro'),
          plain_rw: captureRole('plain_rw'),
          delegating_rw: captureRole('delegating_rw'),
          coordinator: ['forked_rw', 'forked_ro', 'plain_rw', 'delegating_rw'].map((n) => fauxAssistantMessage(`Coordinator noted ${n} done.`)),
        })

        const dispatchTools = ['subagent', 'SubagentWorkflow', 'swarm_create_group', 'swarm_dispatch_worker']
        const workTools = ['swarm_board_post', 'bash', 'read', 'write']
        const assertSurface = (
          name: string,
          opts: { stripped?: string[]; kept?: string[]; catalog: boolean; boundary?: 'rw' | 'ro' | 'none' },
        ) => {
          const meta = captured[name]!
          assert.ok(meta, `must capture ${name} request metadata`)
          const sec = meta.sectionsById['swarm.active_group'] ?? ''
          if (opts.boundary === 'rw') {
            assert.match(sec, /^<active_swarm_group[\s\S]*4\. Context boundary:/)
            assert.ok(sec.includes(FORKED_CHILD_CONTEXT_GUIDANCE))
          } else if (opts.boundary === 'ro') {
            assert.ok(sec.includes('4. Your access is readonly:') && sec.includes('5. Context boundary:'))
          } else if (opts.boundary === 'none') {
            assert.equal(sec.includes('Context boundary:') || sec.includes('ALREADY fulfilled'), false)
          }
          for (const t of opts.stripped ?? []) assert.equal(meta.toolNames.includes(t), false, `${name} must strip ${t}`)
          for (const t of opts.kept ?? []) assert.equal(meta.toolNames.includes(t), true, `${name} must retain ${t}`)
          if (opts.catalog) assert.ok(typeof meta.sectionsById['mentions.catalog'] === 'string' && meta.sectionsById['mentions.catalog'].includes('id="reviewer"'))
          else assert.equal(meta.sectionsById['mentions.catalog'], undefined)
        }

        const dispatchAndWait = async (input: Record<string, unknown>) => {
          const w = await env.dispatchWorker(input, coord.id)
          await waitSwarmIdle(kernel, w.workerConversationId, coord.id)
          return w
        }
        await dispatchAndWait({ groupId, name: 'forked_rw', prompt: 'Execute forked readwrite task directly.', forkFrom: 'coordinator' })
        await dispatchAndWait({ groupId, name: 'forked_ro', prompt: 'Verify readonly forked slice.', forkFrom: 'coordinator', access: 'readonly' })
        const plainRw = await dispatchAndWait({ groupId, name: 'plain_rw', prompt: 'Run standard non-forked worker.' })

        assert.equal(forkedRwSawHistory, true, 'forked_rw must inherit fork source history')
        assertSurface('forked_rw', { stripped: dispatchTools, kept: workTools, catalog: false, boundary: 'rw' })
        assertSurface('forked_ro', { stripped: ['subagent', 'SubagentWorkflow'], catalog: false, boundary: 'ro' })
        assertSurface('plain_rw', { stripped: dispatchTools, kept: workTools, catalog: false, boundary: 'none' })
        await assertRejectsCode(
          () => kernel.plugins.invokeAction(WORKFLOW_ID, 'run', { script: 'export const meta = { name: "blocked", description: "d" }\nreturn 1', conversationId: plainRw.workerConversationId }),
          'subagent_depth_exceeded', 403,
        )

        await kernel.plugins.setConfig(WORKFLOW_ID, { maxSubagentDepth: 2 })
        await env.dispatchWorker({ groupId, name: 'delegating_rw', prompt: 'Run non-forked worker under global depth-2 ceiling.' }, coord.id)
        await waitFor(() => captured['delegating_rw'] !== undefined && kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0, { timeoutMs: CHAIN_WAIT_MS })
        await env.waitIdle(coord.id)
        assertSurface('delegating_rw', { kept: ['subagent', 'SubagentWorkflow', 'swarm_board_post'], catalog: true, boundary: 'none' })

        const [status, persistedMeta] = [await env.boardStatus(groupId, coord.id), readGroupMeta(env.dataDir, groupId)]
        for (const [name, expected] of [['forked_rw', true], ['forked_ro', true], ['plain_rw', undefined], ['delegating_rw', undefined]] as const) {
          assert.deepEqual([status.members.find((m) => m.name === name)?.forked, persistedMeta.members.find((m) => m.name === name)?.forked], [expected, expected])
        }
        await env.closeGroup({ groupId }, coord.id)
      } finally {
        await kernel.plugins.setConfig(WORKFLOW_ID, { maxSubagentDepth: 1 }).catch(() => {})
        env.faux.setResponses([])
      }
    })

    test('swarm-int23: abort_worker disarms pending wakeup, settles before immediate archive, supports resume sweeping unread posts + silent-exit nudge, preserves idle catch-up, and avoids false stall', async () => {
      const env = getEnv()
      const { kernel } = env.app
      const cleanupGroups: Array<{ groupId: string; coordId: number }> = []
      const newSquad = async (cTitle: string, gTitle: string) => {
        const s = await createSwarmSquad(kernel, env.repoDir, cTitle, gTitle)
        cleanupGroups.push(s)
        return s
      }
      try {
        // ---- Part 1 & 2: abort_worker disarms mid-turn wakeup -> immediate archive; and resume sweeps unread handoff + silent-exit nudge ----
        const { coordId, groupId } = await newSquad('Abort Settle Coord', 'Abort Settle Squad')
        const [alphaStarted, alphaRelease, betaStarted, betaRelease] = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()]
        const betaResumedMsgs: string[] = []
        let betaPostResumeTurns = 0
        setSwarmRoleResponses(env.faux, {
          alpha: [async () => { alphaStarted.resolve(); await alphaRelease.promise; return fauxAssistantMessage('Should be aborted.') }],
          beta: [
            async () => { betaStarted.resolve(); await betaRelease.promise; return fauxAssistantMessage('Beta turn 1 should be aborted.') },
            (ctx) => { betaPostResumeTurns += 1; betaResumedMsgs.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('Forgot to call swarm_board_post after resume.') },
            () => { betaPostResumeTurns += 1; return fauxBoardPost(['coordinator'], 'done', 'Beta finished after nudge.') },
            fauxAssistantMessage('Beta settled.'),
          ],
          coordinator: [fauxAssistantMessage('Coordinator noted beta completion.')],
        })

        const abortMidTurn = async (name: string, kind: string, body: string, started: ReturnType<typeof deferred<void>>, release: ReturnType<typeof deferred<void>>) => {
          const w = await env.dispatchWorker({ groupId, name, prompt: `Work on ${name} slice.` }, coordId)
          await started.promise
          await env.invoke('board_post', { groupId, to: [name], kind, body }, coordId)
          const p = env.invoke<{ aborted: boolean; settled: boolean; workerConversationId: number; name: string; pausedWakeupCount?: number }>('abort_worker', { groupId, name }, coordId)
          release.resolve()
          const res = await p
          assert.deepEqual(res, { aborted: true, settled: true, workerConversationId: w.workerConversationId, name, pausedWakeupCount: 1 })
          return w
        }

        const alpha = await abortMidTurn('alpha', 'brief', 'Mid-turn brief for alpha', alphaStarted, alphaRelease)
        assert.equal(kernel.conversations.getConversation(alpha.workerConversationId).status, 'idle')
        assert.equal((await getInputEntries(kernel, alpha.workerConversationId, 20)).length, 1)
        assert.equal((await env.archiveWorker({ groupId, name: 'alpha' }, coordId)).archived, true)

        const beta = await abortMidTurn('beta', 'handoff', 'Unread peer handoff #U', betaStarted, betaRelease)
        assert.match((await execDerivedTool(kernel, 'swarm_board_status', { groupId }, { conversationId: coordId })).output, /@beta \([^)]*pausedWakeups=1/)

        await env.invoke('board_post', { groupId, to: ['beta'], kind: 'brief', body: 'Corrective brief #C' }, coordId)
        await waitFor(() => betaPostResumeTurns === 2 && kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0, { timeoutMs: CHAIN_WAIT_MS })
        await waitSwarmIdle(kernel, beta.workerConversationId, coordId)
        assert.equal(betaResumedMsgs.length, 1)
        assertMatches(betaResumedMsgs[0]!, [/Unread peer handoff #U/, /Corrective brief #C/])
        await env.closeGroup({ groupId }, coordId)
        cleanupGroups.pop()

        // ---- Part 3: Aborted worker with paused wakeup does NOT wedge idle catch-up ----
        const { coordId: coord2Id, groupId: groupId2 } = await newSquad('Catchup Unwedge Coord', 'Catchup Unwedge Squad')
        const fastRelease = deferred<void>()
        let coord2Calls = 0
        setSwarmRoleResponses(env.faux, {
          slow_aborted: [fauxBash('sleep 30'), fauxAssistantMessage('Should not reach second beat.')],
          fast_done: [async () => { await fastRelease.promise; return fauxBoardPost(['coordinator'], 'done', 'Fast sibling done.') }, fauxAssistantMessage('Fast sibling settled.')],
          coordinator: [
            () => { coord2Calls += 1; return fauxToolMsg('swarm_abort_worker', { name: 'slow_aborted' }) },
            () => { coord2Calls += 1; return fauxAssistantMessage('Stopped @slow_aborted, waiting for guidance.') },
            () => { coord2Calls += 1; return fauxAssistantMessage('Coordinator noted idle catch-up.') },
          ],
        })
        const slowAborted = await env.dispatchWorker({ groupId: groupId2, name: 'slow_aborted', prompt: 'Run long sleep.' }, coord2Id)
        await waitFor(() => kernel.conversations.getConversation(slowAborted.workerConversationId).status === 'working' && (kernel.conversations.getConversation(slowAborted.workerConversationId).doing ?? '').includes('bash'), { timeoutMs: CHAIN_WAIT_MS })
        await env.invoke('board_post', { groupId: groupId2, to: ['slow_aborted'], kind: 'brief', body: 'Paused mid-turn brief for slow_aborted' }, coord2Id)
        await env.dispatchWorker({ groupId: groupId2, name: 'fast_done', prompt: 'Finish fast sibling slice.' }, coord2Id)
        fastRelease.resolve()

        await waitFor(() => coord2Calls >= 3 && kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0, { timeoutMs: CHAIN_WAIT_MS })
        await waitSwarmIdle(kernel, coord2Id, slowAborted.workerConversationId)
        const idleCatchup = await findInputData(kernel, coord2Id, (d) => d.id?.startsWith('swarm-report-idle:') === true && d.meta?.['idleCatchup'] === true)
        assert.ok(idleCatchup !== undefined, 'disarmed paused wakeup must NOT wedge idle catch-up report')
        await env.closeGroup({ groupId: groupId2 }, coord2Id)
        cleanupGroups.pop()

        // ---- Part 4: Coordinator swarm_abort_worker + partial archive -> NO false [stall] ----
        const { coordId: coord3Id, groupId: groupId3 } = await newSquad('No Stall Coord', 'No Stall After Abort Squad')
        setSwarmRoleResponses(env.faux, {
          w_one: [fauxBash('sleep 30')],
          w_two: [fauxBash('sleep 30')],
          coordinator: [
            fauxAssistantMessage([
              fauxToolCall('swarm_abort_worker', { name: 'w_one' }),
              fauxToolCall('swarm_abort_worker', { name: 'w_two' }),
              fauxToolCall('swarm_archive_worker', { name: 'w_two' }),
            ], { stopReason: 'toolUse' }),
            fauxAssistantMessage('Stopped both workers and archived @w_two. Should we retry @w_one?'),
          ],
        })
        const wOne = await env.dispatchWorker({ groupId: groupId3, name: 'w_one', prompt: 'Sleep one.' }, coord3Id)
        const wTwo = await env.dispatchWorker({ groupId: groupId3, name: 'w_two', prompt: 'Sleep two.' }, coord3Id)
        await Promise.all([waitWorkerDoing(kernel, wOne.workerConversationId, 'bash'), waitWorkerDoing(kernel, wTwo.workerConversationId, 'bash')])

        await kernel.conversations.submitInput(coord3Id, 'Stop both workers and ask me how to proceed.')
        await waitSwarmIdle(kernel, coord3Id)
        assert.equal((await readBoardPosts(kernel, groupId3)).some((p) => p.kind === 'stall'), false)
        assert.equal(kernel.conversations.getConversation(coord3Id).completionSeq, 1)
        await env.closeGroup({ groupId: groupId3 }, coord3Id)
        cleanupGroups.pop()
      } finally {
        for (const { groupId, coordId } of cleanupGroups.reverse()) {
          await env.closeGroup({ groupId, abortRunning: true, force: true }, coordId).catch(() => {})
        }
        env.faux.setResponses([])
      }
    })

    test('swarm-int16: builtin:swarm exposes all SWARM_TOOL_NAMES via PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID', () => {
      const cap = getEnv().app.kernel.plugins
        .consumeCapability<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID)
        .find((entry) => entry.pluginId === SWARM_PLUGIN_ID)
      assert.ok(cap, 'builtin:swarm must provide PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID')
      for (const toolName of SWARM_TOOL_NAMES) assert.ok(cap.impl.toolNames.includes(toolName), `whitelist must include ${toolName}`)
    })

    test('Swarm member ContextReference: resolves live member/@all/@coordinator directives and enforces group scope & broadcast rules', async () => {
      const env = getEnv()
      const { kernel } = env.app
      try {
        const { coordId, groupId } = await createSwarmSquad(kernel, env.repoDir, 'Swarm Ref Coord', 'Ref Group')
        const outsider = await env.createCoord('Outsider Conv')
        const [coordCaptured, workerCaptured]: [string[], string[]] = [[], []]
        setSwarmRoleResponses(env.faux, {
          coordinator: [
            fauxAssistantMessage('Coordinator noted initial done'),
            (ctx) => { coordCaptured.push(JSON.stringify(ctx.messages.slice(-1))); return fauxAssistantMessage('Coordinator noted member ref') },
            (ctx) => { coordCaptured.push(JSON.stringify(ctx.messages.slice(-1))); return fauxAssistantMessage('Coordinator noted @all ref') },
          ],
          coder: [
            fauxBoardPost(['coordinator'], 'done', 'Initial work done', { groupId }),
            fauxAssistantMessage('Initial turn complete'),
            (ctx) => { workerCaptured.push(JSON.stringify(ctx.messages.slice(-1))); return fauxAssistantMessage('Worker noted @coordinator ref') },
          ],
        })

        const coder = await env.dispatchWorker({ groupId, name: 'coder', access: 'readwrite', isolation: 'inherit', prompt: 'Start' }, coordId)
        await waitSwarmIdle(kernel, coder.workerConversationId, coordId)
        coordCaptured.length = 0

        const submitRef = (convId: number, text: string, id: string, label: string, extra?: { icon: string; target: string }) =>
          kernel.conversations.submitInput(convId, text, { references: [{ provider: SWARM_PLUGIN_ID, id, label, ...extra }] })

        await submitRef(coordId, '请复查单元测试覆盖率', 'member:coder', '@coder', { icon: 'bot', target: `conversation:${coder.workerConversationId}` })
        await env.waitIdle(coordId)
        assert.equal(coordCaptured.length, 1)
        assert.ok(coordCaptured[0]!.includes(`provider=\\"${SWARM_PLUGIN_ID}\\" id=\\"member:coder\\"`) && coordCaptured[0]!.includes(`conversation:${coder.workerConversationId}`) && coordCaptured[0]!.includes('swarm_board_post'))

        await submitRef(coordId, '全员暂停提交', 'member:all', '@all', { icon: 'users', target: `plugin:${SWARM_PLUGIN_ID}/groups` })
        await env.waitIdle(coordId)
        assert.equal(coordCaptured.length, 2)
        assert.ok(coordCaptured[1]!.includes('Explicitly Mentioned Swarm Target: @all') && coordCaptured[1]!.includes('@coder'))

        await submitRef(coder.workerConversationId, '汇报最新阻塞点', 'member:coordinator', '@coordinator', { icon: 'shield', target: `plugin:${SWARM_PLUGIN_ID}/groups` })
        await env.waitIdle(coder.workerConversationId)
        assert.equal(workerCaptured.length, 1)
        assert.ok(workerCaptured[0]!.includes('Explicitly Mentioned Swarm Target: @coordinator') && workerCaptured[0]!.includes(`conversation:${coordId}`))

        for (const [convId, text, refId, label, code, status] of [
          [coder.workerConversationId, '越权广播', 'member:all', '@all', 'swarm_broadcast_forbidden', 403],
          [coordId, '未知成员', 'member:ghost', '@ghost', 'swarm_unknown_target', 404],
          [outsider.id, '非参与者引用', 'member:coder', '@coder', 'swarm_group_not_found', 404],
          [coordId, '非法语法', 'member:../bad', '@bad', 'validation_error', 400],
        ] as const) {
          await assertRejectsCode(() => submitRef(convId, text, refId, label), code, status)
        }
        await env.closeGroup({ groupId }, coordId)
      } finally {
        env.faux.setResponses([])
      }
    })
  })

  test('swarm-int4: failed turn auto [blocker], At-Most-Once Silent-Exit Nudge -> fallback [blocker], 0-Token [stall], and Hub restart recovery', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-selfheal-')
    const [dataDir, repoDir] = [join(root, 'data'), join(root, 'repo')]
    gitTemplate.cloneTo(repoDir)

    const openInst = async (configure?: (faux: FauxProviderHandle) => void) => {
      const faux = makeFauxProvider({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] })
      if (configure) configure(faux)
      else faux.setResponses([])
      return { faux, app: await openSwarmRuntime({ dataDir, cwd: repoDir, faux }) }
    }

    let inst = await openInst()
    try {
      const { coordId, groupId } = await createSwarmSquad(inst.app.kernel, repoDir, 'Resilience Coord', 'Self-Heal Squad')

      // 1) At-Most-Once Silent-Exit Nudge -> 2nd silent exit emits fallback [blocker]
      let silentTurns = 0
      setSwarmRoleResponses(inst.faux, {
        mute: [
          () => { silentTurns += 1; return fauxAssistantMessage('First turn: forgot board_post.') },
          () => { silentTurns += 1; return fauxAssistantMessage('Second turn after nudge: still forgot.') },
        ],
        coordinator: [fauxAssistantMessage('Coordinator noted silent-exit blocker.')],
      })
      const mute = await swarmInvoke<{ workerConversationId: number }>(inst.app.kernel, 'dispatch_worker', { prompt: 'Implement task and report.', name: 'mute' }, coordId)
      await waitBoardPost(inst.app.kernel, groupId, (p) => p.some((x) => x.from === 'system' && x.kind === 'blocker' && x.body.includes('@mute')))
      await waitSwarmIdle(inst.app.kernel, mute.workerConversationId, coordId)
      assert.equal(silentTurns, 2)

      // 2) Turn outcome === 'failed' -> auto-posts system [blocker] with model name & redacted error
      setSwarmRoleResponses(inst.faux, {
        flaky: [() => { throw new Error('upstream 429 quota_exhausted') }],
        coordinator: [fauxAssistantMessage('Coordinator received failure blocker.')],
      })
      const flaky = await swarmInvoke<{ workerConversationId: number }>(inst.app.kernel, 'dispatch_worker', { prompt: 'Run against flaky model.', name: 'flaky' }, coordId)
      await waitBoardPost(inst.app.kernel, groupId, (p) => p.some((x) => x.from === 'system' && x.kind === 'blocker' && x.body.includes('@flaky') && x.body.includes('faux/faux-1')))
      await waitSwarmIdle(inst.app.kernel, flaky.workerConversationId, coordId)

      // 3) 6-condition 0-Token Quiescence Guard: passive comment -> auto [stall]
      setSwarmRoleResponses(inst.faux, {
        mute: [fauxBoardPost(['flaky'], 'comment', 'Dangling passive output', { wake: false }), fauxAssistantMessage('Finished turn.')],
        coordinator: [fauxAssistantMessage('Coordinator received stall diagnosis.')],
      })
      await swarmInvoke(inst.app.kernel, 'board_post', { groupId, to: ['mute'], kind: 'handoff', wake: true, body: 'Produce passive note.' })
      await waitBoardPost(inst.app.kernel, groupId, (p) => p.some((x) => x.from === 'system' && x.kind === 'stall' && x.body.includes('wake=false')))
      await waitSwarmIdle(inst.app.kernel, mute.workerConversationId, coordId)

      // 4) Restart recovery of unsent wakeup envelope
      await inst.app.close()
      mutateGroupMeta(dataDir, groupId, (m) => {
        const rec = m.members.find((x) => x.name === 'mute')!
        rec.readCursorSeq = 0
        rec.pendingWakeupSeq = m.headSeq
      })

      let recoveredWakeupDelivered = false
      inst = await openInst((faux) => {
        setSwarmRoleResponses(faux, {
          mute: [() => { recoveredWakeupDelivered = true; return fauxBoardPost(['coordinator'], 'done', 'Recovered after restart!') }, fauxAssistantMessage('Recovered worker settled.')],
          coordinator: [fauxAssistantMessage('Coordinator received recovered done.')],
        })
      })
      await waitFor(() => recoveredWakeupDelivered, { timeoutMs: CHAIN_WAIT_MS })
      await waitSwarmIdle(inst.app.kernel, mute.workerConversationId, coordId)
    } finally {
      await inst.app.close()
    }
  })

  test('swarm-int21: worker turn settling before the wakeup cursor write still merges the settled wakeup, nudges silent exit once, and lands the fallback [blocker]', async (t) => {
    const dataDir = useTempDir(t, 'helmx-swarm-settle-race-')
    const groupId = 'grp_settle_race', workerConvId = 11, workerKey = `conv:${workerConvId}`
    const locks = new Map<string, Promise<unknown>>()
    const errors: Array<{ title: string; detail: unknown }> = []
    const submitted: Array<{ conversationId: number; requestId: string; text: string; opts?: Record<string, unknown> }> = []
    const submissions = new Map<string, { status: 'done' }>()
    const convs = new Map<number, { status: 'idle' | 'working' | 'error'; completionSeq: number }>([[10, { status: 'idle', completionSeq: 1 }], [workerConvId, { status: 'idle', completionSeq: 0 }]])
    const settlingWorkers = new Map<string, number>()
    const cursorGate = deferred<void>()
    let runtime: CollabGroupRuntime | undefined

    const fireWorkerTurnSettled = (completionSeq: number, lastReplySummary: string) => {
      settlingWorkers.set(workerKey, (settlingWorkers.get(workerKey) ?? 0) + 1)
      return runtime!.onMemberTurnSettled({ groupId, memberName: 'mute', memberKey: workerKey, conversationId: workerConvId, completionSeq, outcome: 'completed', lastReplySummary })
        .finally(() => { const n = (settlingWorkers.get(workerKey) ?? 1) - 1; if (n === 0) settlingWorkers.delete(workerKey); else settlingWorkers.set(workerKey, n) })
    }

    const sessionState = new Map<number, unknown>()
    const makeSessionDoc = (fallback: unknown = null) => createProxyMock({
      get: (cid: number) => sessionState.get(cid) ?? fallback, set: (cid: number, val: unknown) => { sessionState.set(cid, val) },
      delete: (cid: number) => { sessionState.delete(cid) }, listConversationIds: () => [...sessionState.keys()], flush: async () => {},
    })
    const docs = { boardBadges: createProxyMock(createMemoryDoc({ byConversation: {} }) as unknown as Record<string, unknown>), boardState: makeSessionDoc(null) }
    const fakeCtx = createProxyMock({
      pluginId: SWARM_PLUGIN_ID, dataDir,
      doc: <T>(_n: string, init: T) => { const m = createMemoryDoc(init); return { ...m, update: (fn: (c: T) => T) => m.set(fn(m.get())) } },
      sessionDoc: (_n: string, init: unknown) => makeSessionDoc(init),
      host: createProxyMock({
        isClosing: false, redact: (s: string) => s, manageConversation: () => () => {}, listConversations: () => [],
        withFileLock: async <T>(p: string, fn: () => Promise<T>) => {
          const run = (locks.get(p) ?? Promise.resolve()).then(fn, fn)
          locks.set(p, run.then(() => undefined, () => undefined)); return run
        },
        atomicWriteFile: async (p: string, c: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c, 'utf8') },
        deliverAgentReport: async (id: number, text: string, opts?: { requestId?: string }) => { submitted.push({ conversationId: id, requestId: opts?.requestId ?? '', text }) },
        submitInputGuarded: async (id: number, text: string, opts?: { requestId?: string; meta?: Record<string, unknown> }) => {
          const requestId = opts?.requestId ?? ''
          submitted.push({ conversationId: id, requestId, text, opts: opts as Record<string, unknown> })
          submissions.set(`${id}:${requestId}`, { status: 'done' })
          if (requestId.startsWith('swarm-wakeup:')) {
            convs.set(id, { status: 'idle', completionSeq: 1 })
            void fireWorkerTurnSettled(1, 'First turn: forgot to call board_post.')
            await cursorGate.promise
          }
        },
        getConversationSubmission: async (id: number, reqId: string) => submissions.get(`${id}:${reqId}`),
        getConversationDetail: async () => ({ entries: [] }),
      }),
    }) as never
    const fakeCoordinator = createProxyMock({
      isActive: () => true, isShutdown: () => false, getConfig: () => resolveSwarmConfig({}), getDocs: () => docs, settlingWorkers,
      reportError: (title: string, detail: unknown) => { errors.push({ title, detail }) },
      enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(), track: async <T>(_l: string, fn: () => Promise<T>) => fn(),
      readConversationOrUndefined: (id: number) => { const e = convs.get(id); return e && { ...makeConversationSummary({ id, cwd: dataDir, model: 'faux/faux-1', status: e.status, completionSeq: e.completionSeq }), nodeId: 'local', thinkingLevel: 'off' as const } },
      readMemberRuntime: ({ conversationId }: { conversationId: number }) => { const e = convs.get(conversationId); return e && { status: e.status, stateChangeSeq: 1, completionSeq: e.completionSeq, model: 'faux/faux-1' } },
    }) as never

    mkdirSync(join(dataDir, 'groups', groupId), { recursive: true })
    writeFileSync(join(dataDir, 'groups', groupId, 'meta.json'), `${JSON.stringify({
      id: groupId, title: 'Settle Race Squad', coordinatorConversationId: 10, status: 'active',
      members: [{ name: 'mute', conversationId: workerConvId, profileId: 'assistant', access: 'readwrite', isolation: 'inherit', nodeId: 'local', cwd: dataDir, lifecycle: 'active', readCursorSeq: 0, pendingWakeupSeq: 0, createdAt: 1 }],
      headSeq: 0, coordinatorNotifiedSeq: 0, coordinatorPendingSeq: 0, createdAt: 1, updatedAt: 1,
    } satisfies CollabGroupRecord, null, 2)}\n`, 'utf8')

    runtime = createCollabGroupRuntime(fakeCtx, () => fakeCoordinator)
    t.onTestFinished(async () => { cursorGate.resolve(); await runtime?.stopAndClear() })
    const memberNow = () => runtime!.getGroup(groupId)!.members.find((m) => m.name === 'mute')!
    const wakeupSubmits = () => submitted.filter((s) => s.requestId.startsWith('swarm-wakeup:'))

    await runtime.loadAllFromDisk()
    await runtime.appendPost(groupId, { from: 'coordinator', to: ['mute'], resolvedTargets: ['mute'], wake: true, kind: 'brief', refs: [], body: 'Implement task and report.' })

    // 1) 回合先结算、游标写入仍挂起 -> 已结算 inflight 唤醒必须先归并
    await waitFor(() => memberNow().readCursorSeq === 1 && memberNow().inflightWakeup === undefined)
    assert.equal(wakeupSubmits().length, 1)

    // 2) 放行晚到游标写入 -> 续催一次且不重发唤醒
    cursorGate.resolve()
    await waitFor(() => submitted.some((s) => s.requestId === `swarm-nudge:${groupId}:mute:1`) && memberNow().inflightNudge === undefined)
    assert.deepEqual(submitted.find((s) => s.requestId === `swarm-nudge:${groupId}:mute:1`)?.opts?.['meta'], { renderer: 'swarm:silent-exit-nudge', groupId, workerName: 'mute', taskSeq: 1 })
    const n = memberNow()
    assert.deepEqual([n.readCursorSeq, n.lastWakeTaskSeq, n.silentExitNudgeSeq, n.inflightWakeup, wakeupSubmits().length], [1, 1, 1, undefined, 1])

    // 3) 续催回合再次哑巴退场 -> 兜底 system [blocker]
    convs.set(workerConvId, { status: 'idle', completionSeq: 2 })
    await fireWorkerTurnSettled(2, 'Second turn after nudge: still forgot to call board_post.')
    const blocker = Array.from(runtime.scanPosts(groupId)).find((p) => p.from === 'system' && p.kind === 'blocker')
    assert.ok(blocker && blocker.body.includes('@mute') && blocker.body.includes('task #1'))
    assert.deepEqual([memberNow().silentExitNudgeSeq, memberNow().lastWakeTaskSeq, errors], [undefined, undefined, []])
  })

  test('swarm-int11: done non-race catch-up, failed-turn paused wakeup & switch_worker_model resume, active worker delete lock + disabled-period reconcile', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-int7-'), gitTemplate)
    t.onTestFinished(() => env.close())
    const { kernel } = env.app
    const { coordId, groupId } = await createSwarmSquad(kernel, env.repoDir, 'Catchup Coord', 'Catchup Squad')

    // 1) Eliminating 50ms done race deadlock
    const [betaRound2, betaRelease] = [deferred<void>(), deferred<void>()]
    setSwarmRoleResponses(env.faux, {
      beta: [fauxBoardPost(['coordinator'], 'done', 'Beta finished!'), async () => { betaRound2.resolve(); await betaRelease.promise; return fauxAssistantMessage('Beta trailing text.') }],
      coordinator: [fauxAssistantMessage('Coordinator processed report.')],
    })
    const beta = await env.dispatchWorker({ prompt: 'Handle beta task with done + slow trailing text.', name: 'beta' }, coordId)
    await betaRound2.promise
    await new Promise((r) => setTimeout(r, 60))
    assert.equal((await getBoardReportEntries(kernel, coordId, 20)).length, 0)

    betaRelease.resolve()
    await waitSwarmIdle(kernel, beta.workerConversationId, coordId)
    const reports = (await getBoardReportEntries(kernel, coordId)).map((e) => JSON.stringify(e.data ?? ''))
    assert.equal(reports.length, 1)
    assertMatches(reports[0]!, [/\[done\] @beta/, /activeWorkingMembers: \(none\)/])

    // 2) Active worker conversation lock blocks deletion while active, releases after archive
    await assertRejectsCode(() => kernel.conversations.deleteConversation(beta.workerConversationId), 'conversation_managed_by_plugin', 409)
    await env.archiveWorker({ groupId, name: 'beta' }, coordId)
    await kernel.conversations.deleteConversation(beta.workerConversationId)

    // 3) failed-turn pause + switch_worker_model(prompt) sweep resume
    let gammaFailDone = false, gammaRecovered = false, gammaResumedText = ''
    setSwarmRoleResponses(env.faux, {
      gamma: [fauxBoardPost(['coordinator'], 'done', 'Gamma ready.'), fauxAssistantMessage('Gamma ready.')],
      coordinator: [fauxAssistantMessage('Coordinator noted gamma ready.')],
    })
    const gamma = await env.dispatchWorker({ prompt: 'Fail initial turn cleanly.', name: 'gamma' }, coordId)
    await waitSwarmIdle(kernel, gamma.workerConversationId, coordId)

    setSwarmRoleResponses(env.faux, {
      gamma: [
        async () => { gammaFailDone = true; await env.invoke('board_post', { groupId, to: ['gamma'], kind: 'brief', body: 'Retry queued after fail' }, coordId); throw new Error('simulated worker crash') },
        (ctx) => { gammaRecovered = true; gammaResumedText = JSON.stringify(ctx.messages); return fauxBoardPost(['coordinator'], 'done', 'Gamma recovered queued wakeup') },
        fauxAssistantMessage('Gamma done'),
      ],
      coordinator: [fauxAssistantMessage('Coordinator noted failure blocker'), fauxAssistantMessage('Coordinator noted recovered done')],
    })
    const failingBrief = await env.invoke<{ post: BoardPost }>('board_post', { groupId, to: ['gamma'], kind: 'brief', body: 'Run failing turn' }, coordId)
    await waitFor(() => gammaFailDone, { timeoutMs: CHAIN_WAIT_MS })
    await waitSwarmIdle(kernel, gamma.workerConversationId, coordId)

    assert.equal(gammaRecovered, false)
    const statusAfterFail = await env.boardStatus(groupId)
    const gammaAfterFail = statusAfterFail.members.find((m) => m.name === 'gamma')!
    assert.ok(gammaAfterFail.pendingWakeupSeq <= gammaAfterFail.readCursorSeq)
    const gammaBlocker = statusAfterFail.posts.find((p) => p.from === 'system' && p.kind === 'blocker' && p.body.includes('@gamma'))!
    assert.ok(gammaBlocker !== undefined)
    assert.deepEqual(gammaBlocker.refs, [failingBrief.post.seq])
    assert.match(gammaBlocker.body, /1 pending wakeup post paused/)

    await env.invoke('switch_worker_model', { groupId, name: 'gamma', model: 'faux/faux-1', prompt: 'Resume after crash' }, coordId)
    await waitFor(() => gammaRecovered, { timeoutMs: CHAIN_WAIT_MS })
    await waitSwarmIdle(kernel, gamma.workerConversationId, coordId)
    assertMatches(gammaResumedText, [/Retry queued after fail/, /Resume after crash/])

    // 4) Worker with worktree deleted while plugin disabled -> startup reconciles hold, archives member, posts [blocker]
    setSwarmRoleResponses(env.faux, {
      delta: [fauxBoardPost(['coordinator'], 'done', 'Delta done before delete.'), fauxAssistantMessage('Temp ready')],
      coordinator: [fauxAssistantMessage('Coordinator ack'), fauxAssistantMessage('Coordinator noted deleted delta')],
    })
    const wtWorker = await env.dispatchWorker<{ workerConversationId: number; worktreeId: string }>({ prompt: 'Hold worktree then get deleted while disabled.', name: 'delta', isolation: 'worktree' }, coordId)
    await waitSwarmIdle(kernel, wtWorker.workerConversationId, coordId)
    await waitFor(() => !['working', 'blocked'].includes(kernel.conversations.getConversation(wtWorker.workerConversationId).status) && kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0)

    await kernel.plugins.disable(SWARM_PLUGIN_ID, { force: true })
    await kernel.conversations.deleteConversation(wtWorker.workerConversationId)
    await kernel.plugins.enable(SWARM_PLUGIN_ID)
    await waitSwarmIdle(kernel, coordId)

    const statusAfterReconcile = await env.boardStatus(groupId)
    assert.equal(statusAfterReconcile.members.find((m) => m.name === 'delta')!.lifecycle, 'archived')
    assert.ok(statusAfterReconcile.posts.some((p) => p.from === 'system' && p.kind === 'blocker' && p.body.includes('@delta')))
    await cleanupWorktreeLikeUser(kernel, { worktreeId: wtWorker.worktreeId, force: true })
  })

  test('swarm-int15: per-slice done wakes coordinator past slow worker, mid-flight review wakes while sender keeps working, unwoken done triggers stall, authoritative inflightReport recovery, and persisted idle catch-up across restart', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-int15-')
    const env1 = await openSwarmEnv(root, gitTemplate)
    let groupId = '', coordId = 0, slowId = 0, fastId = 0
    try {
      const { kernel } = env1.app
      ;({ coordId, groupId } = await createSwarmSquad(kernel, env1.repoDir, 'Tiered Wake Coord', 'Tiered Wake Squad'))

      const [slowEntered, slowRelease, revRound2, revRelease] = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()]
      const [fastDoneSeen, reviewSeen] = [deferred<string>(), deferred<string>()]
      const handleCoord = (ctx: { messages: unknown[] }) => {
        const text = extractUserText(ctx.messages)
        if (text.includes('Fast slice done.')) fastDoneSeen.resolve(text)
        if (text.includes('Need coordinator decision now.')) reviewSeen.resolve(text)
        return fauxAssistantMessage('Coordinator handled board report.')
      }
      try {
        setSwarmRoleResponses(env1.faux, {
          slow: [async () => { slowEntered.resolve(); await slowRelease.promise; return fauxBoardPost(['coordinator'], 'comment', 'Slow cleanup note.', { wake: false }) }, fauxAssistantMessage('Slow finished.')],
          fast: [fauxBoardPost(['coordinator'], 'done', 'Fast slice done.'), fauxAssistantMessage('Fast settled.')],
          reviewer: [fauxBoardPost(['coordinator'], 'review', 'Need coordinator decision now.'), async () => { revRound2.resolve(); await revRelease.promise; return fauxAssistantMessage('Reviewer settled.') }],
          coordinator: Array.from({ length: 8 }, () => handleCoord),
        })

        slowId = (await env1.dispatchWorker({ prompt: 'Run long background work.', name: 'slow' }, coordId)).workerConversationId
        await slowEntered.promise

        // 1) Fast posts done while slow works -> wakes coordinator immediately past slow
        fastId = (await env1.dispatchWorker({ prompt: 'Finish fast slice.', name: 'fast' }, coordId)).workerConversationId
        await env1.waitIdle(fastId)
        const fastCoordText = await fastDoneSeen.promise
        await env1.waitIdle(coordId)
        assertMatches(fastCoordText, [/Fast slice done\./, /activeWorkingMembers: @slow\n/])

        const fastReport = await findInputData(kernel, coordId, (d) =>
          d.meta?.['renderer'] === 'swarm:board-report' && Array.isArray(d.meta['posts']) &&
          (d.meta['posts'] as Array<{ body?: string }>).some((p) => p.body === 'Fast slice done.'),
        )
        assert.ok(fastReport !== undefined)
        assert.equal('headline' in fastReport.meta, false)
        assert.deepEqual([fastReport.meta['activeWorkingMembers'], fastReport.meta['idleCatchup']], [['slow'], undefined])
        assert.ok((fastReport.meta['posts'] as Array<{ from: string; kind: string; body: string }>).some((p) => p.from === 'fast' && p.kind === 'done' && p.body === 'Fast slice done.'))

        const fastWakeup = await findInputData(kernel, fastId, (d) => d.meta?.['renderer'] === 'swarm:board-wakeup', 20)
        assert.ok(fastWakeup !== undefined && Array.isArray(fastWakeup.meta['posts']) && (fastWakeup.meta['posts'] as unknown[]).length >= 1)
        assert.equal(readGroupMeta(env1.dataDir, groupId).lastReportHadActiveWorkers, true)

        // 2) Reviewer posts review and continues working -> wakes coordinator with both @slow & @reviewer active
        const reviewer = await env1.dispatchWorker({ prompt: 'Review and ask coordinator while continuing work.', name: 'reviewer' }, coordId)
        await revRound2.promise
        const reviewText = await reviewSeen.promise
        await env1.waitIdle(coordId)
        assertMatches(reviewText, [/Need coordinator decision now\./, /activeWorkingMembers:[^\n]*@slow/, /activeWorkingMembers:[^\n]*@reviewer/])
        assert.equal(readGroupMeta(env1.dataDir, groupId).lastReportHadActiveWorkers, true)

        revRelease.resolve()
        await env1.waitIdle(reviewer.workerConversationId)
        slowRelease.resolve()
        await waitSwarmIdle(kernel, slowId, coordId)
      } finally {
        revRelease.resolve()
        slowRelease.resolve()
      }

      // Un-woken done (wake: false) triggers 0-Token [stall] & final done without close_group emits 1 report / 0 idle catch-up
      const runSingleDoneGroup = async (label: string, workerName: string, body: string, wake?: boolean) => {
        const g = await createSwarmSquad(kernel, env1.repoDir, `${label} Coord`, `${label} Squad`)
        setSwarmRoleResponses(env1.faux, {
          [workerName]: [fauxBoardPost(['coordinator'], 'done', body, wake === false ? { wake: false } : {}), fauxAssistantMessage(`${workerName} settled.`)],
          coordinator: [fauxAssistantMessage(`Coordinator noted ${label}.`)],
        })
        const w = await env1.dispatchWorker({ groupId: g.groupId, prompt: `Deliver ${label}.`, name: workerName }, g.coordId)
        return { ...g, workerId: w.workerConversationId }
      }
      const g2 = await runSingleDoneGroup('Unwoken Done', 'solo', 'Passive done forgotten.', false)
      await waitBoardPost(kernel, g2.groupId, (p) => p.some((x) => x.from === 'system' && x.kind === 'stall' && x.body.includes('wake=false')))
      await waitSwarmIdle(kernel, g2.workerId, g2.coordId)

      const g3 = await runSingleDoneGroup('No-Close', 'finisher', 'All slices finished, awaiting human merge confirm.')
      await waitSwarmIdle(kernel, g3.workerId, g3.coordId)
      const coord3Reports = await getBoardReportEntries(kernel, g3.coordId, 30)
      assert.equal(coord3Reports.length, 1)
      assert.equal(coord3Reports.some((e) => (e.data as { id?: string } | undefined)?.id?.startsWith('swarm-report-idle:') === true), false)
      assert.equal(readGroupMeta(env1.dataDir, g3.groupId).lastReportHadActiveWorkers, undefined)

      // Advance coordId completionSeq past baseCompletionSeq before restart
      env1.faux.setResponses([fauxAssistantMessage('Unrelated human reply.')])
      await kernel.conversations.submitInput(coordId, 'Unrelated user question before restart', { origin: 'human' })
      await env1.waitIdle(coordId)
    } finally {
      await env1.close()
    }

    const reopenAndCheck = async (
      postSpec: Pick<BoardPost, 'from' | 'kind' | 'wake' | 'refs' | 'body'>,
      mutateMeta: (m: CollabGroupRecord, seq: number) => void,
      reply: string,
      verify: (app: Awaited<ReturnType<typeof openSwarmRuntime>>, text: string) => Promise<void>,
    ) => {
      const seq = readGroupMeta(env1.dataDir, groupId).headSeq + 1
      appendDiskPost(env1.dataDir, groupId, { seq, groupId, to: ['coordinator'], resolvedTargets: ['coordinator'], createdAt: Date.now(), ...postSpec })
      mutateGroupMeta(env1.dataDir, groupId, (m) => { m.headSeq = seq; mutateMeta(m, seq) })
      const seen = deferred<string>()
      const faux = makeFauxProvider({ models: [{ id: 'faux-1' }] })
      faux.setResponses([(ctx) => { seen.resolve(JSON.stringify(ctx.messages)); return fauxAssistantMessage(reply) }])
      const app = await openSwarmRuntime({ dataDir: env1.dataDir, cwd: env1.repoDir, faux })
      try { const text = await seen.promise; await waitSwarmIdle(app.kernel, coordId); await verify(app, text) } finally { await app.close() }
      return seq
    }

    // ---- Part 3: Authoritative inflightReport recovery ----
    const doneSeq = await reopenAndCheck(
      { from: 'fast', kind: 'done', wake: true, refs: [], body: 'Uncommitted report must survive unrelated completionSeq bump.' },
      (m, seq) => {
        m.coordinatorPendingSeq = seq; m.coordinatorNotifiedSeq = seq - 1
        m.inflightReport = { requestId: `swarm-report:${groupId}:${seq}-${seq}`, fromSeq: seq, toSeq: seq, baseCompletionSeq: 0, hadActiveWorkers: false }
        delete m.lastReportHadActiveWorkers
      },
      'Coordinator processed recovered uncommitted report.',
      async (_app, text) => { assert.match(text, /Uncommitted report must survive unrelated completionSeq bump\./) },
    )

    // ---- Part 4: Persisted lastReportHadActiveWorkers idle catch-up across restart ----
    await reopenAndCheck(
      { from: 'slow', kind: 'comment', wake: false, refs: [doneSeq], body: 'Trailing passive comment after done.' },
      (m, seq) => {
        m.coordinatorPendingSeq = doneSeq; m.coordinatorNotifiedSeq = doneSeq; m.lastReportHadActiveWorkers = true
        for (const mem of m.members) {
          if (mem.conversationId === slowId || mem.conversationId === fastId) {
            mem.readCursorSeq = seq; mem.pendingWakeupSeq = seq; mem.lastPostSeq = seq
            if (mem.conversationId === slowId) delete mem.lastWakeTaskSeq
          }
        }
      },
      'Coordinator received restarted idle catch-up.',
      async (app3, text) => {
        assertMatches(text, [/Uncommitted report must survive unrelated completionSeq bump\./, /Trailing passive comment after done\./, /activeWorkingMembers: \(none\)/])
        assert.equal(readGroupMeta(env1.dataDir, groupId).lastReportHadActiveWorkers, undefined)
        const entry = await findInputData(app3.kernel, coordId, (d) => d.id?.startsWith('swarm-report-idle:') === true && d.meta?.['renderer'] === 'swarm:board-report')
        assert.ok(entry !== undefined && !('headline' in entry.meta))
        assert.deepEqual([entry.meta['idleCatchup'], entry.meta['activeWorkingMembers']], [true, undefined])
        const posts = entry.meta['posts'] as Array<{ kind: string; body: string }>
        assert.ok(posts.some((p) => p.body.includes('Uncommitted report must survive unrelated completionSeq bump.')))
        assert.ok(posts.some((p) => p.kind === 'comment' && p.body === 'Trailing passive comment after done.'))
      },
    )
  })

  test('swarm-int17: standby worker (wake=false) stays zero-turn without stall, bundles brief with first peer handoff, shows peer roster, and survives reload', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-standby-it-'), gitTemplate)
    t.onTestFinished(() => env.close())
    const { kernel } = env.app
    const { coordId, groupId } = await createSwarmSquad(kernel, env.repoDir, 'Standby Loop Coord', 'Author + Standby Verifier', { objective: 'Verify zero-bounce standby handoff loop' })

    const [authorPrompts, verifierPrompts, coordReports]: [string[], string[], string[]] = [[], [], []]
    setSwarmRoleResponses(env.faux, {
      author: [(ctx) => { authorPrompts.push(JSON.stringify(ctx.messages)); return fauxBoardPost(['verifier'], 'handoff', 'Implemented patch; ready for @verifier review.') }, fauxAssistantMessage('Handed off to @verifier.')],
      verifier: [(ctx) => { verifierPrompts.push(JSON.stringify(ctx.messages)); return fauxBoardPost(['coordinator'], 'done', 'Verified @author patch from #3; LGTM.', { refs: [3] }) }, fauxAssistantMessage('Delivered final verification.')],
      coordinator: [(ctx) => { coordReports.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('Coordinator received final verification.') }],
    })

    // 1) Standby dispatch (wake: false) + idempotent replay + reload
    const standbyInput = { groupId, name: 'verifier', access: 'readonly', isolation: 'inherit', wake: false, prompt: 'STANDBY_CONTRACT: inspect @author handoff and post done to coordinator.' }
    const verifier = (await kernel.plugins.executeTool('swarm_dispatch_worker', standbyInput, { conversationId: coordId, callId: 'standby-call-1' })) as { workerConversationId: number; postSeq: number; wake: boolean }
    const replayed = (await kernel.plugins.executeTool('swarm_dispatch_worker', standbyInput, { conversationId: coordId, callId: 'standby-call-1' })) as typeof verifier
    assert.deepEqual([verifier.wake, verifier.postSeq, replayed.workerConversationId, replayed.postSeq, replayed.wake], [false, 1, verifier.workerConversationId, 1, false])

    await env.waitSwarmSettled()
    assert.deepEqual([verifierPrompts.length, kernel.conversations.getConversation(verifier.workerConversationId).completionSeq], [0, 0])

    await kernel.plugins.disable(SWARM_PLUGIN_ID, { force: true })
    await kernel.plugins.enable(SWARM_PLUGIN_ID)
    await env.waitSwarmSettled()
    assert.equal(verifierPrompts.length, 0)
    assert.equal((await readBoardPosts(kernel, groupId)).some((p) => p.kind === 'stall'), false)
    const statusWhileStandby = await env.boardStatus(groupId, coordId)
    assert.deepEqual([statusWhileStandby.headline.text, statusWhileStandby.members[0]?.briefPostSeq], ['1 standby member(s) ready', 1])

    // 2) Active author sees @verifier, hands off -> verifier wakes ONCE with standby brief + handoff bundled
    const author = await env.dispatchWorker<{ workerConversationId: number; postSeq: number; wake: boolean }>(
      { groupId, name: 'author', access: 'readwrite', isolation: 'inherit', prompt: 'Implement patch and handoff to @verifier.' }, coordId,
    )
    assert.equal(author.wake, true)

    await waitFor(() => coordReports.length >= 1 && kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0, { timeoutMs: CHAIN_WAIT_MS })
    await waitSwarmIdle(kernel, author.workerConversationId, verifier.workerConversationId, coordId)

    assert.equal(authorPrompts.length, 1)
    assert.match(authorPrompts[0]!, /Active peers: @verifier \(readonly, inherit\)/)
    assert.equal(verifierPrompts.length, 1)
    assertMatches(verifierPrompts[0]!, [/Active peers: @author \(readwrite, inherit\)/, /#1 \[brief\] @coordinator -> verifier \(wake=false\)/, /STANDBY_CONTRACT: inspect @author handoff/, /#3 \[handoff\] @author -> verifier/])
    assert.equal(coordReports.length, 1)
    assertMatches(coordReports[0]!, [/idleMembers: .*@verifier/, /idleMembers: .*@author/])
    assert.doesNotMatch(coordReports[0]!, /@verifier \(standby\)/)
    await env.closeGroup({ groupId }, coordId)
  })

  test('global SSE stays open through wakeup and report from 220 large board posts', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-sse-'), gitTemplate)
    t.onTestFinished(() => env.close())
    const { kernel } = env.app
    const { coordId, groupId } = await createSwarmSquad(kernel, env.repoDir, 'SSE coordinator', 'Large board')
    const worker = await env.dispatchWorker({ groupId, name: 'verifier', prompt: 'Preserve this initial brief.', wake: false }, coordId)
    await kernel.plugins.disable(SWARM_PLUGIN_ID, { force: true })
    const head = 220
    const body = '界<&!'.repeat(4096)
    for (let seq = 2; seq <= head; seq += 1) {
      const to = seq === head ? ['verifier', 'coordinator'] : ['verifier']
      const post: BoardPost = { seq, groupId, from: 'author', to, resolvedTargets: to, refs: [], body, createdAt: Date.now(),
        kind: seq === head ? 'handoff' : 'comment', wake: seq === head }
      appendFileSync(groupFile(env.dataDir, groupId, 'board.jsonl'), `${JSON.stringify(post)}\n`)
    }
    mutateGroupMeta(env.dataDir, groupId, (meta) => {
      meta.headSeq = head; meta.coordinatorPendingSeq = head
      const member = meta.members[0]!
      member.pendingWakeupSeq = head; member.lastWakeTaskSeq = head
    })
    setSwarmRoleResponses(env.faux, {
      verifier: [fauxBoardPost(['coordinator'], 'done', 'Large board verified.'), fauxAssistantMessage('Worker settled.')],
      coordinator: [fauxAssistantMessage('Coordinator settled.')],
    })
    const { token } = await kernel.auth.setup('swarm-sse-test-passphrase')
    const abort = new AbortController()
    const res = await createHubHandler(kernel)(new Request('http://127.0.0.1:3202/api/events', {
      headers: { authorization: `Bearer ${token}` }, signal: abort.signal,
    }))
    assert.equal(res.status, 200)
    const reader = res.body!.getReader(), decoder = new TextDecoder()
    try {
      assert.match(decoder.decode((await reader.read()).value), /event: snapshot/)
      await kernel.plugins.enable(SWARM_PLUGIN_ID)
      await waitSwarmIdle(kernel, coordId, worker.workerConversationId)
      await kernel.conversations.updateConversation(coordId, { title: 'Swarm SSE still connected' })
      let sawWakeup = false, sawReport = false
      for (;;) {
        const frame = await reader.read()
        assert.ok(!frame.done, 'global SSE closed before the post-delivery conversation update')
        const text = decoder.decode(frame.value)
        if (text.includes('conversation.entry') && text.includes(`swarm-wakeup:${groupId}:verifier:1-220`)) {
          assert.match(text, /Preserve this initial brief/)
          assert.ok(frame.value.byteLength < 256 * 1024)
          sawWakeup = true
        }
        if (text.includes('conversation.entry') && text.includes(`swarm-report:${groupId}:1-`)) {
          assert.ok(frame.value.byteLength < 256 * 1024)
          sawReport = true
        }
        if (text.includes('conversation.upsert') && text.includes('Swarm SSE still connected')) break
      }
      assert.deepEqual([sawWakeup, sawReport], [true, true])
    } finally { abort.abort(); await reader.cancel() }
  })

})
