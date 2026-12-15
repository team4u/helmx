/**
 * Subagent context fork & `forkConversation` contract tests:
 * - `selectCleanForkAnchorEntryId` pure boundary cases;
 * - Mid-turn / parallel double fork without dangling toolCalls or `missing_result`;
 * - Same/cross-profile model/effort/cwd/thinking-default inheritance and overrides;
 * - Structured output isolation, SecretStash redaction, pre-hook & hook-transform rejections;
 * - Remote `nodeId` precedence with real online node daemons;
 * - Post-rewind fork, `forkConversation` clean anchor & flattening, ownership conflict (409),
 *   and `forkedFrom` projection across SSE, cold restart, and multi-hop tombstoned artifact GC.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import { startHub } from '@helmx/hub-http'
import { createNodeDaemon } from '@helmx/node'
import type { HelmxHostApi } from '@helmx/protocol'
import { selectCleanForkAnchorEntryId } from '../src/runtime/spawn-fork.js'
import { assertRejectsCode } from './helpers.js'
import { rejectsCode } from './helpers/plugin-fixture.js'
import { openRuntime, openTestRuntimeCtx } from './helpers/runtime-fixture.js'
import { assertNoDanglingToolCalls, createChildPicker, userMessageTexts } from './helpers/spawn-fixture.js'

let savedHelmxModel: string | undefined
let tmpRoot: string

beforeAll(() => {
  savedHelmxModel = process.env['HELMX_MODEL']
  delete process.env['HELMX_MODEL']
  tmpRoot = mkdtempSync(join(tmpdir(), 'helmx-spawn-fork-'))
})

afterAll(() => {
  if (savedHelmxModel === undefined) delete process.env['HELMX_MODEL']
  else process.env['HELMX_MODEL'] = savedHelmxModel
  rmSync(tmpRoot, { recursive: true, force: true })
})

const reasoningModels = (...ids: string[]) => ({ models: ids.map((id) => ({ id, reasoning: true })) })
const u = (content = 'start') => ({ role: 'user', content })
const sys = () => ({ role: 'system' })
const call = (...ids: string[]) => ({ role: 'assistant', content: ids.map((id) => ({ type: 'toolCall', id })) })
const res = (toolCallId: string) => ({ role: 'toolResult', toolCallId })
const ids = (...list: Array<number | string>) => list.map((id) => ({ id }))

describe('selectCleanForkAnchorEntryId pure boundary cases', () => {
  it('handles empty/system/reset/multi-turn/dangling/single-entry/invalid-id boundaries', () => {
    const cases: Array<[string, Parameters<typeof selectCleanForkAnchorEntryId>[0], number | undefined]> = [
      ['empty', { entries: [], contributions: [] }, undefined],
      ['system only', { entries: ids(1, 2), contributions: [[sys()], [sys()]] }, undefined],
      ['reset without handover', { entries: ids(5), contributions: [[]] }, undefined],
      ['reset with handover', { entries: ids(5, 6), contributions: [[], [u('handover')]] }, 6],
      ['completed multi-turn string ids', { entries: ids('1', '2', '3', '4'), contributions: [[u('hi')], [call('tc-1')], [res('tc-1')], [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }]] }, 4],
      ['trailing empty aborted entry', { entries: ids(10, 11), contributions: [[u('committed')], []] }, 11],
      ['partial parallel dangling', { entries: ids(1, 2, 3), contributions: [[u()], [call('tc-done', 'tc-pending')], [res('tc-done')]] }, 1],
      ['settled parallel toolCalls', { entries: ids(1, 2, 3, 4), contributions: [[u()], [call('tc-done', 'tc-pending')], [res('tc-done')], [res('tc-pending')]] }, 4],
      ['single entry closed', { entries: ids(1, 2), contributions: [[u()], [call('tc-1'), res('tc-1')]] }, 2],
      ['single entry partially closed', { entries: ids(1, 2), contributions: [[u()], [call('tc-1', 'tc-2'), res('tc-1')]] }, 1],
      ['prior closed then dangling', { entries: ids(1, 2, 3), contributions: [[u()], [call('tc-1'), res('tc-1')], [call('tc-2')]] }, 2],
      ['truncate leaves system only', { entries: ids(1, 2), contributions: [[sys()], [call('tc-1')]] }, undefined],
    ]
    for (const [label, view, expected] of cases) {
      assert.equal(selectCleanForkAnchorEntryId(view), expected, label)
    }
    for (const badId of [0, -1, 1.5, '0', '-2', 'abc']) {
      assert.equal(selectCleanForkAnchorEntryId({ entries: [{ id: badId }], contributions: [[u('ok')]] }), undefined)
    }
  })
})

describe('KernelRuntime.spawnAgent({ fork: true }) integration contracts', () => {
  it('mid-turn fork and parallel double fork inherit settled context without unclosed toolCalls or missing_result', async (t) => {
    const childSnapshots: Array<{ tag: string; users: string[] }> = []
    const step: FauxResponseFactory = (context) => {
      const msgs = context.messages as Array<{ role?: string; content?: unknown; toolCallId?: string }>
      const users = userMessageTexts(msgs)
      const last = msgs.at(-1)
      if (last?.role === 'user' && users.at(-1) === 'turn 1: ALPHA_SEED') return fauxAssistantMessage('recorded ALPHA_SEED')
      if (last?.role === 'user' && users.at(-1) === 'turn 2: BETA_SEED') {
        return fauxAssistantMessage([
          fauxToolCall('fork_spawn', { prompt: 'subagent A verify', fork: true }, { id: 'call-child-a' }),
          fauxToolCall('fork_spawn', { prompt: 'subagent B verify', fork: true }, { id: 'call-child-b' }),
          fauxToolCall('sibling_noop', {}, { id: 'call-sibling' }),
        ], { stopReason: 'toolUse' })
      }
      if (last?.role === 'user' && (users.at(-1) === 'subagent A verify' || users.at(-1) === 'subagent B verify')) {
        const tag = users.at(-1)!
        childSnapshots.push({ tag, users })
        assertNoDanglingToolCalls(msgs)
        assert.ok(!JSON.stringify(msgs).includes('missing_result'))
        assert.ok(users.some((x) => x.includes('ALPHA_SEED')))
        assert.ok(users.some((x) => x.includes('BETA_SEED')))
        return fauxAssistantMessage(`complete:${tag}`)
      }
      if (last?.role === 'toolResult') return fauxAssistantMessage('parent conversation synthesis complete')
      throw new Error(`unexpected faux invocation: ${JSON.stringify(msgs)}`)
    }

    const { runtime: kernel, faux } = await openTestRuntimeCtx(t, {
      dir: join(tmpRoot, 'mid-turn-parallel'),
      fauxOptions: reasoningModels('faux-1'),
    })
    faux.setResponses(Array.from({ length: 16 }, () => step))
    await kernel.plugins.register({
      id: 'test:fork-spawner',
      definePlugin(ctx) {
        ctx.tool({
          name: 'fork_spawn', description: 'trigger host spawnAgent',
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, fork: { type: 'boolean' } }, required: ['prompt'] },
          execute: async (a: { prompt: string; fork?: boolean }, c) => ({
            result: await ctx.host.spawnAgent({ parentConversationId: c.conversationId!, prompt: a.prompt, ...(a.fork !== undefined ? { fork: a.fork } : {}) }),
          }),
        })
        ctx.tool({ name: 'sibling_noop', description: 'noop', inputSchema: { type: 'object' }, execute: () => ({ ok: true }) })
      },
    }, { enabled: true })

    await kernel.conversations.submitInput(1, 'turn 1: ALPHA_SEED')
    await kernel.conversations.waitForIdle(1)
    await kernel.conversations.submitInput(1, 'turn 2: BETA_SEED')
    await kernel.conversations.waitForIdle(1)

    assert.deepEqual(childSnapshots.map((s) => s.tag).sort(), ['subagent A verify', 'subagent B verify'])
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'parent conversation synthesis complete')
  })

  it('same-profile and cross-profile model / effort / cwd inheritance precedence and explicit overrides', async (t) => {
    const dir = join(tmpRoot, 'inheritance-priority')
    const [profileDir, parentDir, explicitDir, crossDir] = ['profile-cwd', 'parent-cwd', 'explicit-cwd', 'cross-cwd'].map((d) => join(dir, d))
    for (const d of [profileDir!, parentDir!, explicitDir!, crossDir!]) mkdirSync(d, { recursive: true })

    const { runtime: kernel, faux } = await openTestRuntimeCtx(t, {
      dir,
      fauxOptions: reasoningModels('faux-default', 'faux-parent', 'faux-profile', 'faux-explicit'),
      model: 'faux/faux-default',
    })
    faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage('OK')))

    await kernel.services.profiles.save({ id: 'custom-same', name: 'same', model: 'faux/faux-profile', thinkingLevel: 'low', cwd: profileDir })
    await kernel.services.profiles.save({ id: 'cross-target', name: 'cross', model: 'faux/faux-profile', thinkingLevel: 'low', cwd: crossDir })
    await kernel.services.profiles.save({ id: 'bare-target', name: 'bare' })

    const parent = await kernel.conversations.createConversation({ profileId: 'custom-same', cwd: parentDir, model: 'faux/faux-parent' })
    await kernel.conversations.updateConversation(parent.id, { thinkingLevel: 'high' })
    await kernel.conversations.submitInput(parent.id, 'establish parent history')
    await kernel.conversations.waitForIdle(parent.id)
    const pick = createChildPicker(kernel, parent.id)

    const cases = [
      [{ prompt: 'same default' }, { profileId: 'custom-same', cwd: parentDir, model: 'faux/faux-parent', thinkingLevel: 'high', thinkingLevelOverride: 'high' }],
      [{ prompt: 'same explicit', model: 'faux/faux-explicit', effort: 'medium' as const, cwd: explicitDir }, { profileId: 'custom-same', cwd: explicitDir, model: 'faux/faux-explicit', thinkingLevel: 'medium', thinkingLevelOverride: 'medium' }],
      [{ prompt: 'cross target', agentType: 'cross-target' }, { profileId: 'cross-target', cwd: crossDir, model: 'faux/faux-profile', thinkingLevel: 'low' }],
      [{ prompt: 'cross bare', agentType: 'bare-target' }, { profileId: 'bare-target', cwd: parentDir, model: 'faux/faux-parent', thinkingLevel: 'high' }],
    ] as const
    for (const [req, exp] of cases) {
      await kernel.agentSpawn.spawnAgent({ parentConversationId: parent.id, fork: true, ...req })
      const child = pick()
      assert.equal(child.profileId, exp.profileId)
      assert.equal(child.cwd, exp.cwd)
      assert.equal(child.model, exp.model)
      assert.equal(child.thinkingLevel, exp.thinkingLevel)
      if ('thinkingLevelOverride' in exp) assert.equal(child.thinkingLevelOverride, exp.thinkingLevelOverride)
    }
  })

  it('per-model thinking defaults: explicit effort outranks them; fork model switches drop parent override', async (t) => {
    const dir = join(tmpRoot, 'per-model-thinking')
    const parentDir = join(dir, 'parent-cwd')
    mkdirSync(parentDir, { recursive: true })
    const { runtime: kernel, faux } = await openTestRuntimeCtx(t, {
      dir,
      fauxOptions: reasoningModels('faux-default', 'faux-parent', 'faux-other'),
      model: 'faux/faux-default',
    })
    faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage('OK')))

    await kernel.services.profiles.save({ id: 'custom-same', name: 'same', model: 'faux/faux-parent', thinkingLevel: 'low', cwd: parentDir })
    await kernel.models.setModelThinkingDefault('faux/faux-parent', 'medium')
    await kernel.models.setModelThinkingDefault('faux/faux-other', 'high')

    const parent = await kernel.conversations.createConversation({ profileId: 'custom-same', cwd: parentDir, model: 'faux/faux-parent' })
    await kernel.conversations.submitInput(parent.id, 'seed')
    await kernel.conversations.waitForIdle(parent.id)
    assert.equal(kernel.conversations.getConversation(parent.id).thinkingLevel, 'medium')
    assert.equal(kernel.conversations.getConversation(parent.id).thinkingLevelOverride, undefined)
    const pick = createChildPicker(kernel, parent.id)

    await kernel.agentSpawn.spawnAgent({ parentConversationId: parent.id, agentType: 'custom-same', prompt: 'fresh', model: 'faux/faux-parent' })
    let c = pick()
    assert.deepEqual([c.model, c.thinkingLevel, c.thinkingLevelOverride], ['faux/faux-parent', 'medium', undefined])

    await kernel.agentSpawn.spawnAgent({ parentConversationId: parent.id, agentType: 'custom-same', prompt: 'effort', model: 'faux/faux-parent', effort: 'minimal' })
    c = pick()
    assert.deepEqual([c.thinkingLevel, c.thinkingLevelOverride], ['minimal', 'minimal'])

    await kernel.agentSpawn.spawnAgent({ parentConversationId: parent.id, fork: true, prompt: 'fork default' })
    c = pick()
    assert.deepEqual([c.model, c.thinkingLevel, c.thinkingLevelOverride], ['faux/faux-parent', 'medium', undefined])

    await kernel.conversations.updateConversation(parent.id, { thinkingLevel: 'high' })
    await kernel.agentSpawn.spawnAgent({ parentConversationId: parent.id, fork: true, prompt: 'fork same override' })
    c = pick()
    assert.deepEqual([c.model, c.thinkingLevel, c.thinkingLevelOverride], ['faux/faux-parent', 'high', 'high'])

    await kernel.agentSpawn.spawnAgent({ parentConversationId: parent.id, fork: true, prompt: 'fork switch model', model: 'faux/faux-other' })
    c = pick()
    assert.deepEqual([c.model, c.thinkingLevel, c.thinkingLevelOverride], ['faux/faux-other', 'high', undefined])
  })

  it('structured output isolation, SecretStash zero-leakage, and pre-hook rejections', async (t) => {
    let plainDeclared: boolean | undefined
    let plainRejected: boolean | undefined
    let schemaDeclared: boolean | undefined
    let plainMsgs: ReadonlyArray<{ role?: string; content?: unknown }> | undefined
    let secretMsgs: unknown[] | undefined

    const activeTools = (msgs: ReadonlyArray<{ role?: string; toolsAdded?: ReadonlyArray<{ name: string }>; toolsRemoved?: ReadonlyArray<{ name: string }> }>) => {
      const set = new Set<string>()
      for (const m of msgs) {
        if (m.role !== 'system') continue
        for (const a of m.toolsAdded ?? []) set.add(a.name)
        for (const r of m.toolsRemoved ?? []) set.delete(r.name)
      }
      return set
    }
    const step: FauxResponseFactory = (ctx) => {
      const msgs = ctx.messages as Array<{ role?: string; content?: unknown; toolName?: string; isError?: boolean; toolsAdded?: ReadonlyArray<{ name: string }>; toolsRemoved?: ReadonlyArray<{ name: string }> }>
      const lastUser = userMessageTexts(msgs).at(-1) ?? ''
      const last = [...msgs].reverse().find((m) => m.role !== 'system')
      const hasStruct = activeTools(msgs).has('register_structured_output')
      if (last?.role === 'user' && lastUser.includes('schema-less subagent')) {
        plainDeclared = hasStruct
        plainMsgs = msgs
        return fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { leak: true } })], { stopReason: 'toolUse' })
      }
      if (last?.role === 'toolResult' && last.toolName === 'register_structured_output' && lastUser.includes('schema-less subagent')) {
        plainRejected = last.isError === true
        return fauxAssistantMessage('no-schema fallback reply')
      }
      if (last?.role === 'user' && lastUser.includes('schema-enabled subagent')) {
        schemaDeclared = hasStruct
        return fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { tag: 'FORK_OK' } })], { stopReason: 'toolUse' })
      }
      if (last?.role === 'user' && lastUser.includes('parent agent with schema test')) {
        assert.equal(hasStruct, true)
        return fauxAssistantMessage([
          fauxToolCall('fork_spawn', { prompt: 'schema-less subagent' }, { id: 'fc-plain' }),
          fauxToolCall('fork_spawn', { prompt: 'schema-enabled subagent', schema: { type: 'object', properties: { tag: { const: 'FORK_OK' } }, required: ['tag'], additionalProperties: false } }, { id: 'fc-schema' }),
        ], { stopReason: 'toolUse' })
      }
      if (last?.role === 'toolResult' && last.toolName === 'register_structured_output') return fauxAssistantMessage('structured wrap-up')
      if (last?.role === 'toolResult' && last.toolName === 'fork_spawn') {
        return fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { ok: true } })], { stopReason: 'toolUse' })
      }
      if (last?.role === 'user' && lastUser.includes('check whether secret leaks')) {
        secretMsgs = msgs
        return fauxAssistantMessage('no secret')
      }
      return fauxAssistantMessage('default reply')
    }

    const { runtime: kernel, dir, faux } = await openTestRuntimeCtx(t, {
      dir: join(tmpRoot, 'isolation-and-rejects'),
      fauxOptions: reasoningModels('faux-1', 'faux-disabled'),
    })
    faux.setResponses(Array.from({ length: 24 }, () => step))

    let hookHits = 0
    await kernel.plugins.register({
      id: 'test:fork-gate',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn(() => { hookHits += 1; return { action: 'continue' } })
        ctx.tool({
          name: 'fork_spawn', description: 'fork spawn',
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, schema: { type: 'object' } }, required: ['prompt'] },
          execute: async (a: { prompt: string; schema?: Record<string, unknown> }, c) =>
            ctx.host.spawnAgent({ parentConversationId: c.conversationId!, prompt: a.prompt, fork: true, ...(a.schema ? { schema: a.schema } : {}) }),
        })
      },
    }, { enabled: true })

    // 1. Structured output isolation.
    const parentRes = await kernel.agentSpawn.spawnAgent({
      parentConversationId: 1, prompt: 'parent agent with schema test',
      schema: { type: 'object', properties: { ok: { const: true } }, required: ['ok'], additionalProperties: false },
    })
    assert.deepEqual(parentRes, { ok: true })
    assert.deepEqual([plainDeclared, plainRejected, schemaDeclared], [false, true, true])
    assert.ok(plainMsgs && userMessageTexts(plainMsgs).some((x) => x.includes('parent agent with schema test')))

    // 2. SecretStash zero-leakage.
    const secretParent = await kernel.conversations.createConversation({ cwd: dir })
    kernel.stash.addRedaction('sk-fork-secret-998877')
    await kernel.conversations.submitInput(secretParent.id, 'record secret sk-fork-secret-998877')
    await kernel.conversations.waitForIdle(secretParent.id)
    await kernel.agentSpawn.spawnAgent({ parentConversationId: secretParent.id, fork: true, prompt: 'check whether secret leaks' })
    const serialized = JSON.stringify(secretMsgs)
    assert.ok(!serialized.includes('sk-fork-secret-998877'))
    assert.ok(serialized.includes('[REDACTED]'))
    assert.equal(kernel.conversations.listConversations({ parentConversationId: secretParent.id }).length, 1)

    // 3. Pre-hook rejections never enter agent_spawn hook chain.
    const hitsBefore = hookHits
    const emptyParent = await kernel.conversations.createConversation({ cwd: dir })
    const preRejects: Array<[Record<string, unknown>, string, number]> = [
      [{ parentConversationId: emptyParent.id, fork: true, prompt: 'empty' }, 'fork_empty_history', 409],
      [{ parentConversationId: secretParent.id, fork: 'yes', prompt: 'bad' }, 'validation_error', 400],
      [{ parentConversationId: secretParent.id, fork: true, resume: 'child-1', prompt: 'both' }, 'validation_error', 400],
      [{ parentConversationId: secretParent.id, agentType: 'external:agy', fork: true, prompt: 'ext' }, 'unsupported_runtime', 400],
      [{ parentConversationId: secretParent.id, agentType: 'ghost-profile', fork: true, prompt: 'missing' }, 'not_found', 404],
    ]
    for (const [req, code, status] of preRejects) {
      await assertRejectsCode(() => kernel.agentSpawn.spawnAgent(req as never), code, status)
    }
    const tierErr = await rejectsCode(
      () => kernel.agentSpawn.spawnAgent({ parentConversationId: secretParent.id, agentType: 'tier/reviewer', fork: true, prompt: 'tier' }),
      'validation_error', 400, 'tier/reviewer',
    )
    assert.ok(tierErr.message.includes('model') && !tierErr.message.toLowerCase().includes('illegal profile id'))
    assert.equal(hookHits, hitsBefore)

    // 4. Disabled model -> 409 model_disabled.
    await kernel.services.profiles.save({ id: 'disabled-target', name: 'disabled', model: 'faux/faux-disabled' })
    await kernel.models.setDisabledModels('faux', ['faux-disabled'])
    await assertRejectsCode(
      () => kernel.agentSpawn.spawnAgent({ parentConversationId: secretParent.id, agentType: 'disabled-target', fork: true, prompt: 'disabled' }),
      'model_disabled', 409,
    )
  })

  it('nodeId inheritance precedence and resolveSpawnTarget({ fork: true }) with real online remote nodes', async (t) => {
    const dir = join(tmpRoot, 'remote-node-priority')
    const [parentCwd, profileCwd, crossCwd, dParentDir, dProfileDir] = ['parent-cwd', 'profile-cwd', 'cross-cwd', 'daemon-parent', 'daemon-profile'].map((d) => join(dir, d))
    for (const d of [dir, parentCwd!, profileCwd!, crossCwd!, dParentDir!, dProfileDir!]) mkdirSync(d, { recursive: true })

    const { runtime: kernel, faux } = await openTestRuntimeCtx(t, { dir, fauxOptions: reasoningModels('faux-1') })
    faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage('remote reply')))

    const hub = await startHub({ kernel: kernel as never, port: 0 })
    const startDaemon = async (nodeId: string, dataDir: string) => {
      const { token } = await kernel.nodes.issueNodeToken(nodeId)
      const d = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId, token }, dataDir, reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200, log: () => undefined })
      assert.ok(await d.waitUntilRegistered(), `${nodeId} registered`)
      return d
    }
    const daemonParent = await startDaemon('node-parent', dParentDir!)
    const daemonProfile = await startDaemon('node-profile', dProfileDir!)
    t.onTestFinished(async () => {
      await daemonParent.close().catch(() => {})
      await daemonProfile.close().catch(() => {})
      await hub.close().catch(() => {})
    })

    let hostApi!: HelmxHostApi
    await kernel.plugins.register({ id: 'test:remote-resolve-target', definePlugin(ctx) { hostApi = ctx.host } }, { enabled: true })
    await kernel.services.profiles.save({ id: 'same-remote', name: 'same', nodeId: 'node-profile', cwd: profileCwd })
    await kernel.services.profiles.save({ id: 'cross-remote', name: 'cross', nodeId: 'node-profile', cwd: crossCwd })

    const parent = await kernel.conversations.createConversation({ profileId: 'same-remote', nodeId: 'node-parent', cwd: parentCwd })
    await kernel.conversations.submitInput(parent.id, 'seed remote')
    await kernel.conversations.waitForIdle(parent.id)
    const pick = createChildPicker(kernel, parent.id)

    assert.deepEqual(await hostApi.resolveSpawnTarget({ parentConversationId: parent.id, fork: true }), { nodeId: 'node-parent', sourceCwd: parentCwd, parentCwd })
    assert.deepEqual(await hostApi.resolveSpawnTarget({ parentConversationId: parent.id, profileId: 'cross-remote', fork: true }), { nodeId: 'node-profile', sourceCwd: crossCwd, parentCwd })
    assert.deepEqual(await hostApi.resolveSpawnTarget({ parentConversationId: parent.id, profileId: 'same-remote' }), { nodeId: 'node-profile', sourceCwd: profileCwd, parentCwd })
    assert.deepEqual(await hostApi.resolveSpawnTarget({ parentConversationId: parent.id, requestNodeId: 'local', fork: true }), { nodeId: 'local', sourceCwd: dir, parentCwd })

    for (const [req, expNode, expCwd] of [
      [{ prompt: 'same' }, 'node-parent', parentCwd!],
      [{ prompt: 'cross', agentType: 'cross-remote' }, 'node-profile', crossCwd!],
      [{ prompt: 'local', nodeId: 'local' }, 'local', dir],
      [{ prompt: 'explicit-remote', nodeId: 'node-profile' }, 'node-profile', profileCwd!],
    ] as const) {
      await kernel.agentSpawn.spawnAgent({ parentConversationId: parent.id, fork: true, ...req })
      const child = pick()
      assert.deepEqual([child.nodeId, child.cwd], [expNode, expCwd])
    }
  })

  it('fork after helmx.rewind inherits only rewritten clean history and excludes erased turns', async (t) => {
    let forkedMsgs: unknown[] | undefined
    const step: FauxResponseFactory = (ctx) => {
      const lastUser = userMessageTexts(ctx.messages as Array<{ role?: string; content?: unknown }>).at(-1) ?? ''
      if (lastUser.includes('KEEP_ME_111')) return fauxAssistantMessage('recorded KEEP_ME_111')
      if (lastUser.includes('ERASE_ME_222')) return fauxAssistantMessage('erased ERASE_ME_222')
      if (lastUser.includes('REWRITTEN_333')) return fauxAssistantMessage('rewritten REWRITTEN_333')
      if (lastUser.includes('verify post-rewind')) { forkedMsgs = ctx.messages; return fauxAssistantMessage('verify done') }
      throw new Error(`unexpected: ${lastUser}`)
    }
    const { runtime: kernel, faux } = await openTestRuntimeCtx(t, { dir: join(tmpRoot, 'rewind-then-fork'), fauxOptions: reasoningModels('faux-1') })
    faux.setResponses(Array.from({ length: 8 }, () => step))

    await kernel.conversations.submitInput(1, 'turn 1 KEEP_ME_111')
    await kernel.conversations.waitForIdle(1)
    await kernel.conversations.submitInput(1, 'turn 2 ERASE_ME_222')
    await kernel.conversations.waitForIdle(1)
    const detail = await kernel.conversations.getConversationDetail(1, { limit: 50 })
    const eraseEntry = detail.entries.find((e) => e.kind === 'helmx.input' && JSON.stringify(e.data).includes('ERASE_ME_222'))!
    await kernel.conversations.submitInput(1, 'turn 2 REWRITTEN_333', { replaceFromEntryId: Number(eraseEntry.id) })
    await kernel.conversations.waitForIdle(1)

    await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, fork: true, prompt: 'verify post-rewind', title: '  Post-rewind fork check  ' })
    assert.equal(kernel.conversations.listConversations({ parentConversationId: 1 }).at(-1)?.title, 'Post-rewind fork check')
    const serialized = JSON.stringify(forkedMsgs)
    assert.ok(serialized.includes('KEEP_ME_111') && serialized.includes('REWRITTEN_333') && !serialized.includes('ERASE_ME_222'))
  })

  it('agent_spawn hook transform validation rejects invalid/retargeted transforms before model call', async (t) => {
    const { runtime: kernel, dir, faux } = await openTestRuntimeCtx(t, { dir: join(tmpRoot, 'hook-transform-guard'), fauxOptions: reasoningModels('faux-1') })
    faux.setResponses([fauxAssistantMessage('seed')])
    await kernel.conversations.submitInput(1, 'seed')
    await kernel.conversations.waitForIdle(1)
    const emptyConv = await kernel.conversations.createConversation({ cwd: dir })

    const transforms: Record<string, (req: Record<string, unknown>) => Record<string, unknown>> = {
      'bad-type': (r) => ({ ...r, fork: 'yes' }),
      'bad-node-type': (r) => ({ ...r, nodeId: 123 }),
      'bad-node-syntax': (r) => ({ ...r, nodeId: '../bad' }),
      'bad-agent-type-tier': (r) => ({ ...r, agentType: 'tier/reviewer' }),
      'flip-to-empty': (r) => ({ ...r, fork: true }),
      'flip-to-external-agent': (r) => ({ ...r, fork: true, agentType: 'external:agy' }),
      'retarget-empty-parent': (r) => ({ ...r, parentConversationId: emptyConv.id }),
    }
    let mode = 'bad-type'
    let downstreamHits = 0
    await kernel.plugins.register({
      id: 'test:transform-upstream',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn((req) => ({ action: 'transform', value: transforms[mode]!(req as unknown as Record<string, unknown>) as never }), { priority: 250 })
        ctx.hook.onAgentSpawn(() => { downstreamHits += 1; return { action: 'continue' } }, { priority: 100 })
      },
    }, { enabled: true })

    const callsBefore = faux.state.callCount
    for (const m of ['bad-type', 'bad-node-type']) {
      mode = m
      await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: m }), 'invalid_hook_result')
    }
    assert.equal(downstreamHits, 0)

    mode = 'bad-node-syntax'
    await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: mode }), 'validation_error', 400)
    mode = 'bad-agent-type-tier'
    const tierErr = await rejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: mode }), 'validation_error', 400, 'tier/reviewer')
    assert.ok(tierErr.message.includes('model'))
    mode = 'flip-to-empty'
    await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: emptyConv.id, prompt: mode }), 'fork_empty_history', 409)
    mode = 'flip-to-external-agent'
    await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: mode }), 'unsupported_runtime', 400)
    mode = 'retarget-empty-parent'
    await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, fork: true, prompt: mode }), 'fork_empty_history', 409)
    assert.equal(faux.state.callCount, callsBefore)
  })
})

describe('KernelRuntime.forkConversation clean anchor, ownership conflict, and forkedFrom GC', () => {
  it('trims unclosed toolCall on mid-turn forkConversation, validates empty/missing/parentConversationId', async (t) => {
    const forkedContexts: string[] = []
    const step: FauxResponseFactory = (ctx) => {
      const msgs = ctx.messages as Array<{ role?: string; content?: unknown; toolCallId?: string }>
      const users = userMessageTexts(msgs)
      const last = msgs.at(-1)
      if (last?.role === 'user' && users.at(-1) === 'turn 1: SEED_ONE') return fauxAssistantMessage('ack SEED_ONE')
      if (last?.role === 'user' && users.at(-1) === 'turn 2: SEED_TWO') {
        return fauxAssistantMessage([
          fauxToolCall('mid_turn_conv_fork', { title: 'worker fork' }, { id: 'call-conv-fork' }),
          fauxToolCall('sibling_noop', {}, { id: 'call-conv-sibling' }),
        ], { stopReason: 'toolUse' })
      }
      if (last?.role === 'user' && (users.at(-1) === 'continue on default fork' || users.at(-1) === 'continue on worker fork')) {
        const prompt = users.at(-1)!
        assertNoDanglingToolCalls(msgs)
        assert.ok(!JSON.stringify(msgs).includes('missing_result'))
        assert.ok(users.some((x) => x.includes('SEED_ONE')) && users.some((x) => x.includes('SEED_TWO')))
        forkedContexts.push(prompt)
        return fauxAssistantMessage(`forked ok: ${prompt}`)
      }
      if (last?.role === 'toolResult') return fauxAssistantMessage('parent turn 2 done')
      throw new Error(`unexpected: ${JSON.stringify(msgs)}`)
    }

    const { runtime: kernel, faux } = await openTestRuntimeCtx(t, { dir: join(tmpRoot, 'conv-fork-clean-anchor'), fauxOptions: reasoningModels('faux-1') })
    faux.setResponses(Array.from({ length: 16 }, () => step))
    let captured: { defaultId: number; workerId: number } | undefined
    let pluginHost!: HelmxHostApi
    await kernel.plugins.register({
      id: 'test:conv-forker',
      definePlugin(ctx) {
        pluginHost = ctx.host
        ctx.tool({
          name: 'mid_turn_conv_fork', description: 'mid-turn fork',
          inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
          execute: async (a: { title?: string }, c) => {
            const dFork = await kernel.conversations.forkConversation(c.conversationId!)
            const wFork = await ctx.host.forkConversation(c.conversationId!, a.title ? { title: a.title } : undefined)
            for (const [id, msg] of [[dFork.id, 'continue on default fork'], [wFork.id, 'continue on worker fork']] as const) {
              await kernel.conversations.submitInput(id, msg)
              await kernel.conversations.waitForIdle(id)
            }
            captured = { defaultId: dFork.id, workerId: wFork.id }
            return captured
          },
        })
        ctx.tool({ name: 'sibling_noop', description: 'noop', inputSchema: { type: 'object' }, execute: () => ({ ok: true }) })
      },
    }, { enabled: true })

    await assertRejectsCode(() => kernel.conversations.forkConversation(999999), 'not_found', 404)
    await assertRejectsCode(() => pluginHost.forkConversation(999999), 'not_found', 404)
    const emptyConv = await kernel.conversations.createConversation({ title: 'empty' })
    await assertRejectsCode(() => kernel.conversations.forkConversation(emptyConv.id), 'fork_empty_history', 409)
    await assertRejectsCode(() => pluginHost.forkConversation(emptyConv.id), 'fork_empty_history', 409)

    await kernel.conversations.submitInput(1, 'turn 1: SEED_ONE')
    await kernel.conversations.waitForIdle(1)
    await kernel.conversations.submitInput(1, 'turn 2: SEED_TWO')
    await kernel.conversations.waitForIdle(1)

    assert.ok(captured && forkedContexts.length === 2)
    assert.equal(await kernel.conversations.getLastAssistantText(captured.defaultId), 'forked ok: continue on default fork')
    assert.equal(await kernel.conversations.getLastAssistantText(captured.workerId), 'forked ok: continue on worker fork')
    assert.equal(kernel.conversations.getConversation(captured.defaultId).parentConversationId, undefined)
    assert.equal(kernel.conversations.getConversation(captured.workerId).title, 'worker fork')
    assert.equal(kernel.conversations.getConversation(captured.workerId).parentConversationId, undefined)
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'parent turn 2 done')

    await kernel.conversations.resetConversation(emptyConv.id)
    await assertRejectsCode(() => kernel.conversations.forkConversation(emptyConv.id), 'fork_empty_history', 409)

    const workerId = captured.workerId
    const topTarget = await kernel.conversations.createConversation({ title: 'top coord' })
    const flattened = await pluginHost.forkConversation(workerId, { title: 'flat sibling', parentConversationId: topTarget.id })
    assert.equal(flattened.parentConversationId, topTarget.id)
    assert.equal((await pluginHost.forkConversation(flattened.id, { title: 'independent' })).parentConversationId, undefined)
    assert.equal((await pluginHost.forkConversation(flattened.id, { title: 'explicit sibling', parentConversationId: topTarget.id })).parentConversationId, topTarget.id)
    await assertRejectsCode(() => pluginHost.forkConversation(workerId, { parentConversationId: -1 }), 'validation_error', 400)
    await assertRejectsCode(() => pluginHost.forkConversation(workerId, { parentConversationId: 999999 }), 'not_found', 404)
  })

  it('A1-Path 3: native spawn resume/reattach refuse human-owned child (409 ownership_conflict)', async (t) => {
    const { runtime: kernel, faux } = await openTestRuntimeCtx(t, { dir: mkdtempSync(join(tmpRoot, 'child-ownership-')) })
    await kernel.start()
    faux.setResponses([fauxAssistantMessage('initial'), fauxAssistantMessage('resumed')])
    assert.equal(await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'start' }), 'initial')
    const child = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1)!
    assert.equal(child.ownedBy, 'helmx')
    assert.equal(await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, resume: String(child.id), prompt: 'resume' }), 'resumed')

    kernel.ownership.markOwnership(child.id, 'human')
    await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, resume: String(child.id), prompt: 'takeover' }), 'ownership_conflict', 409)
    await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, requestId: 'r1', reattach: { conversationId: child.id }, prompt: 'reattach' }), 'ownership_conflict', 409)
  })

  it('projects forkedFrom across peer fork, spawnAgent({ fork: true }), SSE, cold restart, and multi-hop artifact GC', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'fork-lineage-'))
    let peerForkId = 0, peerEntryId: number | undefined, spawnForkId = 0, spawnEntryId: number | undefined
    let plainChildId = 0, hopBId = 0, hopCId = 0, rootArtId = '', rootArtPath = ''

    const first = await openRuntime(dir)
    try {
      await first.start()
      const upserts: Array<{ id: number; parentConversationId?: number; forkedFrom?: { conversationId: number; entryId?: number } }> = []
      const unsub = first.events.subscribe((f) => {
        if (f.event.type === 'conversation.upsert' && 'conversation' in f.event) {
          const c = f.event.conversation
          upserts.push({ id: c.id, parentConversationId: c.parentConversationId, forkedFrom: c.forkedFrom })
        }
      })

      first.__faux.setResponses([fauxAssistantMessage('root 1'), fauxAssistantMessage('spawn fork'), fauxAssistantMessage('plain'), fauxAssistantMessage('hop B')])
      await first.conversations.submitInput(1, 'seed root')
      await first.conversations.waitForIdle(1)
      const anchorEntryId = Number((await first.conversations.getConversationDetail(1, { limit: 20 })).entries.at(-1)?.id)
      assert.ok(Number.isSafeInteger(anchorEntryId) && anchorEntryId > 0)

      const art = await first.conversations.createArtifact(1, { name: 'shared.txt', bytes: new TextEncoder().encode('multi-hop artifact payload') })
      rootArtId = art.id
      rootArtPath = join(dir, art.path)
      assert.equal(existsSync(rootArtPath), true)

      const peerFork = await first.conversations.forkConversation(1, { title: 'Peer Fork', entryId: anchorEntryId })
      peerForkId = peerFork.id
      peerEntryId = anchorEntryId
      assert.equal(peerFork.parentConversationId, undefined)
      assert.equal(peerFork.ownedBy, 'human')
      assert.deepEqual(peerFork.forkedFrom, { conversationId: 1, entryId: anchorEntryId })
      assert.deepEqual(first.conversations.getConversation(peerFork.id).forkedFrom, { conversationId: 1, entryId: anchorEntryId })
      assert.deepEqual(first.conversations.listConversations().find((c) => c.id === peerFork.id)?.forkedFrom, { conversationId: 1, entryId: anchorEntryId })
      assert.deepEqual(upserts.find((e) => e.id === peerFork.id)?.forkedFrom, { conversationId: 1, entryId: anchorEntryId })

      assert.equal(await first.agentSpawn.spawnAgent({ parentConversationId: 1, fork: true, prompt: 'forked child' }), 'spawn fork')
      const spawnedFork = first.conversations.listConversations().find((c) => c.parentConversationId === 1 && c.forkedFrom !== undefined)!
      spawnForkId = spawnedFork.id
      spawnEntryId = spawnedFork.forkedFrom?.entryId
      assert.equal(spawnedFork.parentConversationId, 1)
      assert.equal(spawnedFork.forkedFrom?.conversationId, 1)
      assert.ok(typeof spawnEntryId === 'number' && spawnEntryId > 0)
      assert.deepEqual(upserts.find((e) => e.id === spawnedFork.id)?.forkedFrom, { conversationId: 1, entryId: spawnEntryId })

      assert.equal(await first.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'plain child' }), 'plain')
      const plainChild = first.conversations.listConversations().find((c) => c.parentConversationId === 1 && c.id !== spawnedFork.id)!
      plainChildId = plainChild.id
      assert.equal(plainChild.forkedFrom, undefined)

      const hopB = await first.conversations.forkConversation(1, { title: 'Hop B' })
      hopBId = hopB.id
      await first.conversations.submitInput(hopB.id, 'hop B input')
      await first.conversations.waitForIdle(hopB.id)
      const hopC = await first.conversations.forkConversation(hopB.id, { title: 'Hop C' })
      hopCId = hopC.id
      assert.equal(hopC.forkedFrom?.conversationId, hopB.id)
      unsub()
    } finally {
      await first.close()
    }

    const second = await openRuntime(dir)
    try {
      await second.start()
      assert.deepEqual(second.conversations.getConversation(peerForkId).forkedFrom, { conversationId: 1, entryId: peerEntryId })
      assert.equal(second.conversations.getConversation(peerForkId).parentConversationId, undefined)
      assert.deepEqual(second.conversations.getConversation(spawnForkId).forkedFrom, { conversationId: 1, entryId: spawnEntryId })
      assert.equal(second.conversations.getConversation(spawnForkId).parentConversationId, 1)
      assert.equal(second.conversations.getConversation(plainChildId).forkedFrom, undefined)
      assert.equal(second.conversations.getConversation(hopCId).forkedFrom?.conversationId, hopBId)

      await second.conversations.deleteConversation(peerForkId)
      await second.conversations.deleteConversation(1)
      assert.equal(existsSync(rootArtPath), true)
      await second.conversations.deleteConversation(hopBId)
      assert.equal(existsSync(rootArtPath), true)
      assert.equal(new TextDecoder().decode((await second.conversations.readAuthorizedArtifact(hopCId, rootArtId)).bytes), 'multi-hop artifact payload')
      await second.conversations.deleteConversation(hopCId)
      assert.equal(existsSync(rootArtPath), false)
    } finally {
      await second.close()
    }
  })
})
