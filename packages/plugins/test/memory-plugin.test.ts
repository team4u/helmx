/**
 * builtin:memory 插件行为测试（真 PluginHost + 真 ProfileService + 真文件系统）。
 *
 * 覆盖：
 * - get / set / configure 三个 ctx.action 的校验与语义（含 CLI/HTTP 同源契约）；
 * - 单 Profile 开关隔离（configure 关闭 A 不影响 B）与执行期守卫（403）；
 * - before_turn 关闭时不读文件、不注入、剥离工具；
 * - 私有 ctx.doc 持久化：disabledProfiles / initializedProfiles 跨重启保持；
 * - 全局停用后 update_memory 卸载（tool_not_found）、SYSTEM 注入不受影响；
 * - 显式失效目标（不存在的 Profile）显式 404，不静默改投。
 */
import { afterAll, beforeAll, describe, test } from 'vitest'
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  createExternalMcpActionToolResolver,
  type ConversationSummary,
  type ExternalAgentContextCapability,
  type McpProjectableAction,
  type PluginDefinition,
} from '@helmx/protocol'
import { PluginHost, type PluginDocStore, type PluginHostBackend } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import {
  MAX_MEMORY_CHARS,
  MAX_TOPIC_CHARS,
  MAX_TOPIC_DESCRIPTION_CHARS,
  MAX_TOPICS_PER_PROFILE,
  MEMORY_PLUGIN_ID,
  MEMORY_SKILL_ID,
  createMemoryPlugin,
  isMemorySessionEligible,
  isProfileMemoryEnabled,
  isValidTopicId,
  parseTopicMarkdown,
  serializeTopicMarkdown,
  type MemoryPluginDoc,
} from '../src/memory.js'
import {
  MAX_MEMORY_CHARS as CLIENT_MAX_MEMORY_CHARS,
  MAX_TOPIC_CHARS as CLIENT_MAX_TOPIC_CHARS,
  MAX_TOPIC_DESCRIPTION_CHARS as CLIENT_MAX_TOPIC_DESCRIPTION_CHARS,
  MAX_TOPICS_PER_PROFILE as CLIENT_MAX_TOPICS_PER_PROFILE,
} from '../src/memory/client/models.js'
import { MemoryStore } from '../src/memory/store.js'
import { createMentionsPlugin } from '../src/mentions.js'
import { createProfileFileHost } from '@helmx/platform/testing'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  assertRejectsCode as expectErr,
  MemoryDocStore,
  makeConversationSummary,
  useTempDir,
} from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

// ---------------------------------------------------------------------------
// 基建
// ---------------------------------------------------------------------------

const makeConversation = (id: number, profileId = 'assistant'): ConversationSummary =>
  makeConversationSummary({ id, profileId, model: 'faux/model' })

function makeBackend(): PluginHostBackend & {
  conversations: Map<number, ConversationSummary>
  notifications: Array<{ title: string; body: string; level: string }>
  dispatchEvent(type: string, payload: unknown): Promise<void>
} {
  const conversations = new Map<number, ConversationSummary>([
    [1, makeConversation(1)],
    [2, makeConversation(2, 'coder')],
  ])
  const notifications: Array<{ title: string; body: string; level: string }> = []
  const listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  return {
    ...createPluginHostBackendFixture(),
    conversations,
    notifications,
    async dispatchEvent(type: string, payload: unknown) {
      for (const listener of listeners.get(type) ?? []) await listener(payload)
    },
    async createConversation(init: { profileId?: string }) {
      const id = Math.max(...conversations.keys()) + 1
      const summary = makeConversation(id, init.profileId ?? 'assistant')
      conversations.set(id, summary)
      return summary
    },
    listConversations: () => [...conversations.values()],
    getConversation(id: number) {
      const found = conversations.get(id)
      if (!found) throw new HelmxError('not_found', `会话不存在: ${id}`, 404, { conversationId: id })
      return found
    },
    async updateConversation(id: number, patch: Partial<ConversationSummary>) {
      const found = conversations.get(id)
      if (!found) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
      const next = { ...found, ...patch }
      conversations.set(id, next)
      return next
    },
    onEvent(type: string, listener: (payload: unknown) => unknown) {
      const set = listeners.get(type) ?? new Set()
      listeners.set(type, set)
      set.add(listener)
      return () => { set.delete(listener) }
    },
    emitEvent(type: string, payload: unknown) {
      if (type === 'notification') notifications.push(payload as { title: string; body: string; level: string })
    },
  }
}

const makeTurn = (profileId: string, withMemoryTool = true, conv?: ConversationSummary) => {
  const base = { name: 'load_skill', description: 'probe', inputSchema: { type: 'object' as const }, execute: async () => ({}) }
  return {
    conversation: conv ?? makeConversation(1, profileId),
    sections: [],
    tools: [...(withMemoryTool ? [{ ...base, name: 'update_memory' }] : []), base],
    inputs: [],
    messages: [],
  }
}

const invokeMem = <T = unknown>(host: PluginHost, action: string, input: Record<string, unknown>, ctx?: { conversationId?: number }) =>
  host.invokeAction('builtin:memory', action, input, ctx) as Promise<T>

const runBeforeTurnSections = async (host: PluginHost, profileId: string, conv?: ConversationSummary) => {
  const res = await host.runHook('before_turn', makeTurn(profileId, true, conv) as never)
  assert.equal(res.action, 'transform')
  return res.value as { sections: Array<{ id: string; text: string }>; tools: Array<{ name: string }> }
}

async function setup(dataDir: string, extraPlugins: PluginDefinition[] = [], docs: PluginDocStore = new MemoryDocStore()) {
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  await profiles.save({ id: 'coder', name: 'coder', tags: [] })
  const backend = Object.assign(makeBackend(), createProfileFileHost(dataDir, profiles))
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs })
  await host.register(createMemoryPlugin(), { enabled: true })
  for (const plugin of extraPlugins) await host.register(plugin, { enabled: true })
  return { host, profiles, store: new MemoryStore(createProfileFileHost(dataDir, profiles)), backend }
}

let scratchRoot: string
describe('memory 插件行为', () => {
  beforeAll(() => { scratchRoot = mkdtempSync(join(tmpdir(), 'helmx-memory-plugin-')) })
  afterAll(() => { rmSync(scratchRoot, { recursive: true, force: true }) })

  test('get 动作：未初始化 Profile 返回空内容与开关状态', async () => {
    const { host } = await setup(join(scratchRoot, 't1'))
    const result = await invokeMem<{ enabled: boolean; content: string; initialized: boolean }>(host, 'get', { profileId: 'coder' })
    assert.deepEqual({ enabled: result.enabled, content: result.content, initialized: result.initialized }, { enabled: true, content: '', initialized: false })
    await expectErr(() => invokeMem(host, 'get', { profileId: 'no-such' }), 'profile_not_found', 404)
    await assert.rejects(() => invokeMem(host, 'get', { profileId: '../etc' }), (err: unknown) => err instanceof Error && /only allows a-z 0-9 and hyphen/.test(err.message))
  })

  test('动作目标：显式 profileId 优先；省略时取 conversationId Profile；无目标显式 400', async () => {
    const { host, store } = await setup(join(scratchRoot, 'action-target'))
    assert.equal((await invokeMem<{ profileId: string }>(host, 'get', {}, { conversationId: 2 })).profileId, 'coder')
    assert.equal((await invokeMem<{ profileId: string }>(host, 'set', { text: '# 当前会话' }, { conversationId: 2 })).profileId, 'coder')
    assert.equal(await store.getMemory('coder'), '# 当前会话')

    await invokeMem(host, 'set', { profileId: 'assistant', text: '# 显式优先' }, { conversationId: 2 })
    assert.equal(await store.getMemory('assistant'), '# 显式优先')
    await invokeMem(host, 'configure', { enabled: false }, { conversationId: 2 })
    assert.deepEqual(await invokeMem(host, 'get', {}, { conversationId: 2 }), {
      profileId: 'coder',
      enabled: false,
      content: '# 当前会话',
      initialized: true,
      topics: [],
    })

    for (const [actionId, input] of [['get', {}], ['set', { text: 'no target' }], ['configure', { enabled: true }]] as const) {
      await expectErr(() => invokeMem(host, actionId, input), 'validation_error', 400)
    }
    await expectErr(() => invokeMem(host, 'get', { profileId: 'missing' }, { conversationId: 2 }), 'profile_not_found', 404)
    await expectErr(() => invokeMem(host, 'get', {}, { conversationId: 999 }), 'not_found', 404)
    await host.dispose()
  })

  test('set / configure 动作：写全文、单 Profile 开关隔离、携带 text 与关闭后拒绝写入', async () => {
    const { host, store } = await setup(join(scratchRoot, 't2'))
    const r = await invokeMem<{ updated: boolean }>(host, 'set', { profileId: 'coder', text: '# 记忆\n用户喜欢简洁。' })
    assert.equal(r.updated, true)
    assert.equal(await store.getMemory('coder'), '# 记忆\n用户喜欢简洁。')
    assert.equal((await invokeMem<{ initialized: boolean }>(host, 'get', { profileId: 'coder' })).initialized, true)

    await invokeMem(host, 'set', { profileId: 'assistant', text: '# 助理记忆' })
    await invokeMem(host, 'configure', { profileId: 'coder', enabled: false })
    await expectErr(() => invokeMem(host, 'set', { profileId: 'coder', text: 'x' }), 'memory_disabled_for_profile', 403)
    assert.equal((await invokeMem<{ enabled: boolean }>(host, 'get', { profileId: 'coder' })).enabled, false)
    const assistant = await invokeMem<{ enabled: boolean; content: string }>(host, 'get', { profileId: 'assistant' })
    assert.deepEqual({ enabled: assistant.enabled, content: assistant.content }, { enabled: true, content: '# 助理记忆' })

    await invokeMem(host, 'configure', { profileId: 'coder', enabled: true, text: '# 重启后的记忆' })
    assert.equal(await store.getMemory('coder'), '# 重启后的记忆')
    assert.equal((await invokeMem<{ enabled: boolean }>(host, 'get', { profileId: 'coder' })).enabled, true)
  })

  test('before_turn：单 Profile 关闭时不读文件、不注入段落并剥离工具', async () => {
    const dir = join(scratchRoot, 't5')
    const { host, store } = await setup(dir)
    await store.updateMemory('coder', '# C', 'replace')
    await invokeMem(host, 'configure', { profileId: 'coder', enabled: false })
    rmSync(join(dir, 'profiles', 'coder', 'MEMORY.md'))
    const val = await runBeforeTurnSections(host, 'coder')
    assert.equal(val.tools.some((t) => t.name === 'update_memory'), false)
    assert.equal(val.sections.some((s) => s.id.startsWith('memory.')), false)
  })

  test('before_turn 与 update_memory：子会话（subagent/workflow/swarm/worker）不注入记忆且禁用工具，顶层会话保留', async () => {
    const dir = join(scratchRoot, 't-scope')
    const { host, store, backend } = await setup(dir)
    await store.updateMemory('assistant', '# 仅顶层会话可见', 'replace')
    const childConv = makeConversationSummary({ id: 30, profileId: 'assistant', parentConversationId: 1, ownedBy: 'helmx', model: 'faux/model' })
    const humanChildConv = makeConversationSummary({ id: 31, profileId: 'assistant', parentConversationId: 1, ownedBy: 'human', model: 'faux/model' })
    const topLevelHelmx = makeConversationSummary({ id: 33, profileId: 'assistant', ownedBy: 'helmx', model: 'faux/model' })
    for (const c of [childConv, humanChildConv, topLevelHelmx]) backend.conversations.set(c.id, c)

    assert.equal(isMemorySessionEligible(makeConversation(1)), true)
    assert.equal(isMemorySessionEligible(topLevelHelmx), true)
    assert.equal(isMemorySessionEligible(childConv), false)
    assert.equal(isMemorySessionEligible(humanChildConv), false)

    for (const conv of [childConv, humanChildConv]) {
      const val = await runBeforeTurnSections(host, 'assistant', conv)
      assert.equal(val.tools.some((tool) => tool.name === 'update_memory'), false)
      assert.equal(val.sections.some((s) => s.id.startsWith('memory.')), false)
      await expectErr(() => host.executeTool('update_memory', { text: 'leak', mode: 'append' }, { conversationId: conv.id }), 'memory_session_not_eligible', 403)
    }

    const topVal = await runBeforeTurnSections(host, 'assistant', topLevelHelmx)
    assert.ok(topVal.sections.some((s) => s.id === 'memory.content'))

    const coderChild = makeConversationSummary({ id: 32, profileId: 'coder', parentConversationId: 2, ownedBy: 'helmx', model: 'faux/model' })
    await host.runHook('before_turn', makeTurn('coder', false, coderChild) as never)
    assert.equal(existsSync(join(dir, 'profiles', 'coder', 'MEMORY.md')), false)
  })

  test('update_memory 执行期守卫与开关判定：关闭 Profile 403、开启正常写入', async () => {
    const dir = join(scratchRoot, 't6')
    const { host, store } = await setup(dir)
    const doc: MemoryPluginDoc = { disabledProfiles: ['coder'], initializedProfiles: ['coder', 'assistant'] }
    assert.equal(isProfileMemoryEnabled(doc, 'coder'), false)
    assert.equal(isProfileMemoryEnabled(doc, 'assistant'), true)
    assert.equal(isProfileMemoryEnabled(undefined, 'assistant'), true)

    await invokeMem(host, 'configure', { profileId: 'coder', enabled: false })
    await expectErr(() => host.executeTool('update_memory', { text: 'x', mode: 'append' }, { conversationId: 2 }), 'memory_disabled_for_profile', 403)
    assert.equal(existsSync(join(dir, 'profiles', 'coder', 'MEMORY.md')), false)
    assert.equal(((await host.executeTool('update_memory', { text: '偏好深色主题', mode: 'append' }, { conversationId: 1 })) as { updated: boolean }).updated, true)
    assert.ok((await store.getMemory('assistant')).includes('偏好深色主题'))
  })

  test('全局停用：update_memory 与动作卸载；SYSTEM 注入与 mentions 正交不受影响', async () => {
    const { host } = await setup(join(scratchRoot, 't8'), [
      createMentionsPlugin(),
      {
        id: 'test:sys',
        name: '系统注入探针',
        definePlugin(ctx) {
          ctx.hook.onBeforeTurn(async (turn) => ({
            action: 'transform' as const,
            value: { ...turn, sections: [...turn.sections, { id: 'probe.system', text: 'SYS' }] },
          }))
        },
      },
    ])
    await host.disable('builtin:memory')
    assert.equal(host.list().find((p) => p.id === 'builtin:memory')?.enabled, false)
    assert.equal(host.list().find((p) => p.id === 'builtin:mentions')?.enabled, true)
    await expectErr(() => host.executeTool('update_memory', { text: 'x', mode: 'append' }, { conversationId: 1 }), 'unknown_tool')
    await assert.rejects(() => invokeMem(host, 'get', { profileId: 'assistant' }), (err: unknown) => err instanceof HelmxError)
    assert.ok((await runBeforeTurnSections(host, 'assistant')).sections.some((s) => s.id === 'probe.system'))
    await host.enable('builtin:memory')
    assert.equal((await invokeMem<{ enabled: boolean }>(host, 'get', { profileId: 'assistant' })).enabled, true)
  })

  test('上限常量镜像、4k 上限双路径拒绝与存量超限截断说明', async () => {
    assert.deepEqual(
      [MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPIC_DESCRIPTION_CHARS, MAX_TOPICS_PER_PROFILE],
      [4_000, 8_000, 120, 32],
    )
    assert.deepEqual(
      [CLIENT_MAX_MEMORY_CHARS, CLIENT_MAX_TOPIC_CHARS, CLIENT_MAX_TOPIC_DESCRIPTION_CHARS, CLIENT_MAX_TOPICS_PER_PROFILE],
      [MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPIC_DESCRIPTION_CHARS, MAX_TOPICS_PER_PROFILE],
    )

    const { host, store } = await setup(join(scratchRoot, 't9'))
    await store.updateMemory('assistant', 'x'.repeat(MAX_MEMORY_CHARS - 100), 'replace')
    await expectErr(() => invokeMem(host, 'set', { profileId: 'assistant', text: 'y'.repeat(200), mode: 'append' }), 'memory_limit_exceeded', 400)
    assert.equal((await store.getMemory('assistant')).length, MAX_MEMORY_CHARS - 100)

    const runUpdate = (input: { text: string; mode: string }) => host.executeTool('update_memory', input, { conversationId: 1 })
    await store.updateMemory('assistant', 'x'.repeat(MAX_MEMORY_CHARS - 10), 'replace')
    await assert.rejects(
      () => runUpdate({ text: 'y'.repeat(20), mode: 'append' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'memory_limit_exceeded' && err.status === 400 && /replace/.test(err.message),
    )
    assert.equal((await store.getMemory('assistant')).length, MAX_MEMORY_CHARS - 10)
    await expectErr(() => runUpdate({ text: 'z'.repeat(MAX_MEMORY_CHARS + 1), mode: 'replace' }), 'memory_limit_exceeded')
    await runUpdate({ text: 'a'.repeat(MAX_MEMORY_CHARS), mode: 'replace' })
    assert.equal((await store.getMemory('assistant')).length, MAX_MEMORY_CHARS)

    const truncDir = join(scratchRoot, 't-truncation')
    mkdirSync(join(truncDir, 'profiles', 'assistant'), { recursive: true })
    writeFileSync(join(truncDir, 'profiles', 'assistant', 'MEMORY.md'), 'M'.repeat(MAX_MEMORY_CHARS + 5_000))
    const { host: truncHost } = await setup(truncDir)
    const memory = (await runBeforeTurnSections(truncHost, 'assistant')).sections.find((s) => s.id === 'memory.content')
    assert.ok(memory !== undefined && memory.text.includes('helmx note: MEMORY.md exceeds') && memory.text.length <= MAX_MEMORY_CHARS + 500)
  })

  test('已初始化文件跨重启被删后告警不重建；写入或外部恢复自愈后再次删除可再告警；空白文件注入 memory.guide', async () => {
    const dir = join(scratchRoot, 'missing-after-restart')
    const docs = new MemoryDocStore()
    const memoryPath = join(dir, 'profiles', 'assistant', 'MEMORY.md')
    const first = await setup(dir, [], docs)
    await first.host.runHook('before_turn', makeTurn('assistant') as never)
    assert.equal(existsSync(memoryPath), true)
    await first.host.dispose()
    rmSync(memoryPath)

    const restarted = await setup(dir, [], docs)
    const missing = await runBeforeTurnSections(restarted.host, 'assistant')
    assert.ok(missing.sections.some((s) => s.id === 'memory.assets-missing'))
    assert.equal(existsSync(memoryPath), false)
    assert.equal(restarted.backend.notifications.length, 1)
    await restarted.host.runHook('before_turn', makeTurn('assistant') as never)
    assert.equal(restarted.backend.notifications.length, 1)

    await restarted.host.executeTool('update_memory', { text: '经工具恢复', mode: 'replace' }, { conversationId: 1 })
    assert.equal(existsSync(memoryPath), true)
    assert.equal((await runBeforeTurnSections(restarted.host, 'assistant')).sections.some((s) => s.id === 'memory.assets-missing'), false)

    rmSync(memoryPath)
    assert.ok((await runBeforeTurnSections(restarted.host, 'assistant')).sections.some((s) => s.id === 'memory.assets-missing'))
    assert.equal(restarted.backend.notifications.length, 2)
    assert.equal(existsSync(memoryPath), false)

    writeFileSync(memoryPath, '')
    const extRestored = await runBeforeTurnSections(restarted.host, 'assistant')
    assert.ok(extRestored.sections.some((s) => s.id === 'memory.guide'))
    assert.equal(extRestored.sections.some((s) => s.id === 'memory.assets-missing'), false)
    rmSync(memoryPath)
    await restarted.host.runHook('before_turn', makeTurn('assistant') as never)
    assert.equal(restarted.backend.notifications.length, 3)
    await restarted.host.dispose()
  })
})

test('memory 单 Profile 开关跨重启持久（真实 createHelmx）', async (t) => {
  const dir = useTempDir(t, 'helmx-memory-persist-')
  const first = await openHelmxApp({ t, dataDir: dir })
  await invokeMem(first.kernel.plugins, 'set', { profileId: 'assistant', text: '# 助理记忆\n偏好中文回复。' })
  await invokeMem(first.kernel.plugins, 'configure', { profileId: 'assistant', enabled: false })
  await first.close()

  const second = await openHelmxApp({ t, dataDir: dir })
  const got = await invokeMem<{ enabled: boolean; content: string }>(second.kernel.plugins, 'get',
    { profileId: 'assistant' })
  assert.deepEqual({ enabled: got.enabled, content: got.content }, { enabled: false, content: '# 助理记忆\n偏好中文回复。' })
  await invokeMem(second.kernel.plugins, 'configure', { profileId: 'assistant', enabled: true })
  await second.close()

  const third = await openHelmxApp({ t, dataDir: dir })
  assert.equal((await invokeMem<{ enabled: boolean }>(third.kernel.plugins, 'get', { profileId: 'assistant' })).enabled,
    true)
})

test('memory 动作清单：get/set/configure/dream/dream_status/dream_configure 注册且默认 CLI 命令路径为 memory <action>', async (t) => {
  const { host } = await setup(useTempDir(t, 'helmx-memory-manifest-'))
  t.onTestFinished(() => host.dispose().catch(() => {}))
  const manifests = host.listActions().filter((a) => a.pluginId === 'builtin:memory')
  assert.deepEqual(manifests.map((a) => a.id).sort(),
    ['configure', 'delete', 'dream', 'dream_configure', 'dream_status', 'get', 'search', 'set'])
  for (const m of manifests) {
    assert.deepEqual(m.cli, m.id === 'dream' ? { timeoutMs: 0 } : undefined)
    assert.equal(m.exposeToPrompt, false)
    assert.ok(m.inputSchema.type === 'object' && m.outputSchema.type === 'object')
    assert.ok(!(m.inputSchema as { required?: string[] }).required?.includes('profileId'))
  }
  const setManifest = manifests.find((m) => m.id === 'set')!
  assert.deepEqual((setManifest.inputSchema as { properties: { mode?: { enum?: string[] } } }).properties.mode?.enum,
    ['replace', 'append'])
  const dreamStatusManifest = manifests.find((m) => m.id === 'dream_status')!
  assert.equal(dreamStatusManifest.idempotent, true)
  const profileItemsSchema = (
    dreamStatusManifest.outputSchema as { properties: { profiles: { items: { properties: Record<string,
      { type?: unknown }>; required: string[] } } } }
  ).properties.profiles.items
  assert.equal(profileItemsSchema.properties['enabled']?.type, 'boolean')
  assert.ok(profileItemsSchema.required.includes('enabled'))
})

test('memory 受管技能：启动自举、停用即时消失（零幻影提示词）与重新启用恢复', async (t) => {
  const { kernel } = await openHelmxApp({ t, prefix: 'helmx-memory-skill-' })
  const memSkill = (await kernel.skills.list()).find((s) => s.id === MEMORY_SKILL_ID)
  assert.equal(memSkill?.managedByPlugin, 'builtin:memory')
  const skillMd = await kernel.skills.readFile(MEMORY_SKILL_ID)
  assert.ok(skillMd.includes('managedByPlugin: builtin:memory'))
  for (const actionId of ['get', 'set', 'delete', 'search', 'configure', 'dream', 'dream_status', 'dream_configure']) {
    assert.ok(skillMd.includes(`builtin:memory.${actionId}`))
  }
  const listAvailableIds = async () =>
    (await kernel.scopedSkills.listAvailableForConversation('assistant',
      kernel.conversations.getConversation(1))).available.map((s) => s.id)
  assert.ok((await listAvailableIds()).includes(MEMORY_SKILL_ID))
  assert.ok((await kernel.scopedSkills.loadSkillForConversation(1,
    { skillId: MEMORY_SKILL_ID })).text.includes('# Long-Term Memory'))

  await kernel.plugins.disable('builtin:memory')
  assert.equal((await listAvailableIds()).includes(MEMORY_SKILL_ID), false)
  await expectErr(() => kernel.scopedSkills.loadSkillForConversation(1, { skillId: MEMORY_SKILL_ID }),
    'skill_not_available', 403)

  await kernel.plugins.enable('builtin:memory')
  assert.ok((await listAvailableIds()).includes(MEMORY_SKILL_ID))
})

test('memory 删除 Profile 时清理 disabledProfiles 与 initializedProfiles（运行时事件与启动对账）', async (t) => {
  const dir = useTempDir(t, 'helmx-memory-prune-')
  const docs = new MemoryDocStore()
  const stateKey = `${MEMORY_PLUGIN_ID}:state`
  const emptyDoc: MemoryPluginDoc = { disabledProfiles: [], initializedProfiles: [] }
  docs.set(stateKey, { disabledProfiles: ['stale-gone', 'coder'], initializedProfiles: ['stale-gone', 'assistant'] })
  const { host, profiles, backend } = await setup(dir, [], docs)
  try {
    const afterStart = docs.get<MemoryPluginDoc>(stateKey, emptyDoc)
    assert.deepEqual(afterStart, { disabledProfiles: ['coder'], initializedProfiles: ['assistant'] })

    await profiles.save({ id: 'temp-role', name: 'Temp', tags: [] })
    await invokeMem(host, 'set', { profileId: 'temp-role', text: '# Temp' })
    await invokeMem(host, 'configure', { profileId: 'temp-role', enabled: false })
    assert.ok(docs.get<MemoryPluginDoc>(stateKey, emptyDoc).initializedProfiles.includes('temp-role'))
    assert.ok(docs.get<MemoryPluginDoc>(stateKey, emptyDoc).disabledProfiles.includes('temp-role'))

    await profiles.delete('temp-role')
    await backend.dispatchEvent('profile.changed', { type: 'profile.changed', profile: { id: 'temp-role', name: 'Temp', tags: [] }, removed: true })
    assert.equal(docs.get<MemoryPluginDoc>(stateKey, emptyDoc).initializedProfiles.includes('temp-role'), false)
    assert.equal(docs.get<MemoryPluginDoc>(stateKey, emptyDoc).disabledProfiles.includes('temp-role'), false)

    await profiles.save({ id: 'temp-role', name: 'Temp Reborn', tags: [] })
    const status = await invokeMem<{ enabled: boolean; initialized: boolean }>(host, 'get', { profileId: 'temp-role' })
    assert.deepEqual({ enabled: status.enabled, initialized: status.initialized }, { enabled: true, initialized: false })
  } finally {
    await host.dispose().catch(() => {})
  }
})

test('A6 脱敏：MemoryStore.updateMemory 在 replace/append 写入前经 host.redact 脱敏并复核 MAX_MEMORY_CHARS', async (t) => {
  const dir = useTempDir(t, 'helmx-memory-redact-')
  const profiles = new ProfileService(dir)
  await profiles.ensureDefault()
  const store = new MemoryStore({
    ...createProfileFileHost(dir, profiles),
    redact: (text) => text.replace(/sk-mem-secret/g, '[REDACTED]').replace(/!expand!/g, 'E'.repeat(100)),
  })
  assert.equal(await store.updateMemory('assistant', '# Prefs\ntoken=sk-mem-secret', 'replace'), '# Prefs\ntoken=[REDACTED]')
  assert.equal(await store.getMemory('assistant'), '# Prefs\ntoken=[REDACTED]')
  assert.equal(await store.updateMemory('assistant', 'second=sk-mem-secret', 'append'), '# Prefs\ntoken=[REDACTED]\nsecond=[REDACTED]')
  const beforeOverflow = await store.getMemory('assistant')
  await expectErr(() => store.updateMemory('assistant', `${'a'.repeat(MAX_MEMORY_CHARS - 20)}!expand!`, 'replace'), 'memory_limit_exceeded', 400)
  assert.equal(await store.getMemory('assistant'), beforeOverflow)
})

test('L1 主题记忆：parseTopicMarkdown / CRUD / search / 8k+32篇上限 / 符号链接防护 / before_turn <memory_topics>', async (t) => {
  assert.equal(isValidTopicId('deploy-topology'), true)
  assert.equal(isValidTopicId('../escape'), false)
  assert.equal(isValidTopicId('UpperCase'), false)

  const parsed = parseTopicMarkdown(serializeTopicMarkdown('line1\n  line2', '# Topic\nBody'))
  assert.deepEqual({ hasFrontmatter: parsed.hasFrontmatter, description: parsed.description, body: parsed.body }, { hasFrontmatter: true, description: 'line1 line2', body: '# Topic\nBody' })
  const plainParsed = parseTopicMarkdown('# Fallback Heading\nSome details')
  assert.deepEqual({ hasFrontmatter: plainParsed.hasFrontmatter, description: plainParsed.description }, { hasFrontmatter: false, description: 'Fallback Heading' })

  const dir = useTempDir(t, 'helmx-memory-topics-')
  const { host, backend } = await setup(dir)
  try {
    const saved = await invokeMem<{ updated: boolean; topic: string; description: string; length: number }>(host, 'set', {
      profileId: 'assistant',
      topic: 'deploy-topology',
      description: 'Hub 3202\n与 GPU 节点',
      text: '# Deploy\n- Hub port 3202',
    })
    assert.deepEqual(
      { updated: saved.updated, topic: saved.topic, description: saved.description, length: saved.length },
      { updated: true, topic: 'deploy-topology', description: 'Hub 3202 与 GPU 节点', length: '# Deploy\n- Hub port 3202'.length },
    )

    await invokeMem(host, 'set', { profileId: 'assistant', topic: 'exact-max', description: 'Full body cap', text: 'b'.repeat(MAX_TOPIC_CHARS) })
    const gotMax = await invokeMem<{ content: string; description: string; topics: Array<{ topic: string }> }>(host, 'get', { profileId: 'assistant', topic: 'exact-max' })
    assert.equal(gotMax.content.length, MAX_TOPIC_CHARS)
    assert.equal(gotMax.description, 'Full body cap')
    assert.equal(gotMax.topics.length, 2)

    await expectErr(() => invokeMem(host, 'set', { profileId: 'assistant', topic: 'exact-max', text: 'b'.repeat(MAX_TOPIC_CHARS + 1) }), 'memory_limit_exceeded', 400)
    await expectErr(() => invokeMem(host, 'set', { profileId: 'assistant', topic: 'deploy-topology', description: 'd'.repeat(MAX_TOPIC_DESCRIPTION_CHARS + 1), text: 'ok' }), 'validation_error', 400)
    await expectErr(() => invokeMem(host, 'get', { profileId: 'assistant', topic: 'missing-topic' }), 'not_found', 404)
    await expectErr(() => invokeMem(host, 'get', { profileId: 'assistant', topic: '../etc' }), 'validation_error', 400)

    assert.deepEqual(host.list().find((p) => p.id === MEMORY_PLUGIN_ID)?.tools, ['update_memory'])
    assert.deepEqual(
      await host.executeTool('update_memory', { target: 'ci-notes', description: 'CI conventions', text: '- Run pnpm verify', mode: 'replace' }, { conversationId: 1 }).then((r) => ({ updated: (r as { updated: boolean }).updated, target: (r as { target: string }).target })),
      { updated: true, target: 'ci-notes' },
    )
    await host.executeTool('update_memory', { target: 'ci-notes', text: '- Windows needs CRLF clean', mode: 'append' }, { conversationId: 1 })
    const ciTopic = await invokeMem<{ content: string; description: string }>(host, 'get', { profileId: 'assistant', topic: 'ci-notes' })
    assert.equal(ciTopic.description, 'CI conventions')
    assert.ok(ciTopic.content.includes('- Run pnpm verify\n- Windows needs CRLF clean'))

    await invokeMem(host, 'set', { profileId: 'assistant', text: '# Memory\nPort 3202 in core too.' })
    const searchRes = await invokeMem<{ results: Array<{ target: string }>; hasMore: boolean }>(host, 'search', { profileId: 'assistant', query: '3202' })
    assert.deepEqual(searchRes.results.map((r) => r.target), ['MEMORY.md', 'deploy-topology'])
    assert.equal(searchRes.hasMore, false)

    // Multi-term AND across description + body, limit + hasMore, and cross-profile allProfiles search.
    const multiAndRes = await invokeMem<{ results: Array<{ target: string }>; hasMore: boolean }>(host, 'search', {
      profileId: 'assistant',
      query: 'GPU 3202',
    })
    assert.deepEqual(multiAndRes.results.map((r) => r.target), ['deploy-topology'])
    const limitedRes = await invokeMem<{ results: Array<{ target: string }>; hasMore: boolean }>(host, 'search', {
      profileId: 'assistant',
      query: '3202',
      limit: 1,
    })
    assert.equal(limitedRes.results.length, 1)
    assert.equal(limitedRes.hasMore, true)

    await invokeMem(host, 'set', { profileId: 'coder', text: '# Coder Memory\nPort 3202 coder endpoint.' })
    const crossProfileRes = await invokeMem<{
      profileId?: string
      results: Array<{ profileId?: string; target: string }>
      hasMore: boolean
    }>(host, 'search', { allProfiles: true, query: '3202' })
    assert.equal(crossProfileRes.profileId, undefined)
    assert.equal(crossProfileRes.hasMore, false)
    assert.deepEqual(
      crossProfileRes.results.map((r) => `${r.profileId}:${r.target}`),
      ['assistant:MEMORY.md', 'assistant:deploy-topology', 'coder:MEMORY.md'],
    )
    const crossLimited = await invokeMem<{
      results: Array<{ profileId?: string; target: string }>
      hasMore: boolean
    }>(host, 'search', { allProfiles: true, query: '3202', limit: 2 })
    assert.equal(crossLimited.results.length, 2)
    assert.equal(crossLimited.hasMore, true)
    await expectErr(
      () => invokeMem(host, 'search', { profileId: 'assistant', allProfiles: true, query: '3202' }),
      'validation_error',
      400,
    )

    const topicsSec = (await runBeforeTurnSections(host, 'assistant')).sections.find((s) => s.id === 'memory.topics')
    assert.ok(topicsSec && topicsSec.text.includes('- `deploy-topology`: Hub 3202 与 GPU 节点') && !topicsSec.text.includes('chars'))

    await invokeMem(host, 'set', { profileId: 'assistant', text: '' })
    const blankSec = (await runBeforeTurnSections(host, 'assistant')).sections
    assert.ok(blankSec.some((s) => s.id === 'memory.guide') && blankSec.some((s) => s.id === 'memory.topics'))

    rmSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'))
    const missingSec = (await runBeforeTurnSections(host, 'assistant')).sections
    assert.ok(missingSec.some((s) => s.id === 'memory.assets-missing') && missingSec.some((s) => s.id === 'memory.topics'))
    assert.ok(backend.notifications.some((n) => n.title.includes('MEMORY.md')))

    await host.executeTool('update_memory', { target: 'exact-max', mode: 'delete' }, { conversationId: 1 })
    await invokeMem(host, 'delete', { profileId: 'assistant', topic: 'ci-notes' })
    await expectErr(() => invokeMem(host, 'delete', { profileId: 'assistant', topic: 'ci-notes' }), 'not_found', 404)

    for (let i = 1; i <= MAX_TOPICS_PER_PROFILE - 1; i += 1) {
      await invokeMem(host, 'set', { profileId: 'assistant', topic: `topic-${String(i).padStart(2, '0')}`, text: `Body ${i}` })
    }
    await expectErr(() => invokeMem(host, 'set', { profileId: 'assistant', topic: 'overflow-topic', text: 'overflow' }), 'memory_topic_limit_exceeded', 400)

    const outsideFile = join(dir, 'outside.md')
    writeFileSync(outsideFile, 'secret')
    symlinkSync(outsideFile, join(dir, 'profiles', 'assistant', 'memory', 'evil-link.md'))
    await expectErr(() => invokeMem(host, 'get', { profileId: 'assistant', topic: 'evil-link' }), 'memory_path_escape', 403)
  } finally {
    await host.dispose().catch(() => {})
  }
})

test('HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID: memory 按直出/元工具投影、断连静默、冷启动与子会话边界提供无泄露上下文', async (t) => {
  const dir = useTempDir(t, 'helmx-memory-ext-ctx-')
  const docs = new MemoryDocStore()
  const { host, store } = await setup(dir, [], docs)
  const forbiddenNativeNames = ['update_memory', 'run_action', 'load_skill', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']
  const assertNoNativeLeak = (blocks: ReadonlyArray<{ text: string }>) => {
    const joined = blocks.map((b) => b.text).join('\n')
    for (const token of forbiddenNativeNames) {
      assert.equal(joined.includes(token), false, `external memory context must not leak native token '${token}':\n${joined}`)
    }
  }

  try {
    const providers = host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)
    assert.equal(providers.length, 1)
    assert.equal(providers[0]!.pluginId, MEMORY_PLUGIN_ID)
    const cap = providers[0]!.impl

    const memoryActions: McpProjectableAction[] = ['get', 'search', 'set', 'delete'].map((id) => ({
      pluginId: MEMORY_PLUGIN_ID,
      id,
      exposeAsTool: false,
    }))
    const directMcp = createExternalMcpActionToolResolver(memoryActions, true)
    const metaMcp = createExternalMcpActionToolResolver(
      [
        ...memoryActions,
        ...Array.from({ length: 12 }, (_, i) => ({ pluginId: 'builtin:extra', id: `act_${i}`, exposeAsTool: false })),
      ],
      true,
    )
    const disconnectedMcp = createExternalMcpActionToolResolver(memoryActions, false)
    const conv = makeConversation(1, 'assistant')

    // 1) Uninitialized cold start initializes MEMORY.md; blank MEMORY.md: disconnected -> [] (zero noise), connected -> short <memory_guide>
    const initColdStart = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: disconnectedMcp,
    })
    assert.equal(initColdStart.length, 1)
    assert.equal(initColdStart[0]!.id, 'memory.content')
    assert.ok(initColdStart[0]!.text.startsWith('<memory>\n# Memory'))
    assertNoNativeLeak(initColdStart)

    await invokeMem(host, 'set', { profileId: 'assistant', text: '' })
    const blankDisconnected = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: disconnectedMcp,
    })
    assert.deepEqual(blankDisconnected, [])

    const blankConnected = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: directMcp,
    })
    assert.equal(blankConnected.length, 1)
    assert.equal(blankConnected[0]!.scope, 'session_open')
    assert.equal(blankConnected[0]!.priority, 100)
    assert.ok(blankConnected[0]!.text.includes('<memory_guide>'))
    assert.ok(blankConnected[0]!.text.includes('memory_get'))
    assert.ok(blankConnected[0]!.text.includes('memory_set'))
    assertNoNativeLeak(blankConnected)

    // 2) Populated L0 + L1 topics: direct vs meta vs disconnected
    await invokeMem(host, 'set', { profileId: 'assistant', text: '- Prefer concise Chinese replies.' })
    await invokeMem(host, 'set', {
      profileId: 'assistant',
      topic: 'deploy-notes',
      description: 'Hub 3202 deployment facts',
      text: 'Port 3202 is reserved for Hub.',
    })

    const directBlocks = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: directMcp,
    })
    assert.equal(directBlocks.length, 2)
    assert.ok(directBlocks.every((b) => b.scope === 'session_open' && b.priority === 100))
    const directMem = directBlocks.find((b) => b.id === 'memory.content')!
    const directTopics = directBlocks.find((b) => b.id === 'memory.topics')!
    assert.ok(directMem.text.includes('<memory>\n- Prefer concise Chinese replies.\n</memory>'))
    assert.ok(directMem.text.includes('`memory_get`'))
    assert.ok(directMem.text.includes('`memory_search`'))
    assert.ok(directMem.text.includes('`memory_set`'))
    assert.ok(directMem.text.includes('`memory_delete`'))
    assert.ok(directMem.text.includes('never store task progress/completion status'))
    assert.ok(directTopics.text.includes('<memory_topics>'))
    assert.ok(directTopics.text.includes('Read an L1 topic body on demand only when the task actually touches that domain:'))
    assert.ok(directTopics.text.includes('- `deploy-notes`: Hub 3202 deployment facts'))
    assertNoNativeLeak(directBlocks)

    const metaBlocks = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: metaMcp,
    })
    const metaMem = metaBlocks.find((b) => b.id === 'memory.content')!
    assert.ok(metaMem.text.includes('helmx_action({ actionId: "builtin:memory.get", ... })'))
    assert.ok(metaMem.text.includes('helmx_action({ actionId: "builtin:memory.search", ... })'))
    assert.ok(metaMem.text.includes('helmx_action({ actionId: "builtin:memory.set", ... })'))
    assert.ok(metaMem.text.includes('helmx_action({ actionId: "builtin:memory.delete", ... })'))
    assertNoNativeLeak(metaBlocks)

    const readOnlySubsetMcp = createExternalMcpActionToolResolver(
      [{ pluginId: MEMORY_PLUGIN_ID, id: 'get', exposeAsTool: false }],
      true,
    )
    const subsetBlocks = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: true,
      mcp: readOnlySubsetMcp,
    })
    const subsetMem = subsetBlocks.find((b) => b.id === 'memory.content')!
    assert.ok(subsetMem.text.includes('`memory_get`'))
    assert.equal(subsetMem.text.includes('memory_set'), false)
    assert.equal(subsetMem.text.includes('memory_delete'), false)
    assert.equal(subsetMem.text.includes('memory_search'), false)
    assertNoNativeLeak(subsetBlocks)

    const disconnectedBlocks = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: disconnectedMcp,
    })
    assert.equal(disconnectedBlocks.length, 2)
    assert.equal(
      disconnectedBlocks.find((b) => b.id === 'memory.content')!.text,
      '<memory>\n- Prefer concise Chinese replies.\n</memory>',
    )
    assert.equal(disconnectedBlocks.some((b) => b.text.includes('helmx_action') || b.text.includes('memory_get')), false)
    assertNoNativeLeak(disconnectedBlocks)

    // 3) Truncated L0 and deleted-after-init honesty without update_memory leakage
    writeFileSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'), 'A'.repeat(MAX_MEMORY_CHARS + 500))
    const truncatedBlocks = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: disconnectedMcp,
    })
    assert.ok(truncatedBlocks.find((b) => b.id === 'memory.content')!.text.includes('helmx note: MEMORY.md exceeds'))
    assertNoNativeLeak(truncatedBlocks)

    rmSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'))
    const missingBlocks = await cap.buildContext({
      conversation: conv,
      nodeId: 'local',
      cwd: dir,
      isTopLevel: true,
      readOnly: false,
      mcp: disconnectedMcp,
    })
    assert.ok(missingBlocks.some((b) => b.id === 'memory.assets-missing'))
    assertNoNativeLeak(missingBlocks)

    // 4) Child conversation & non-top-level & disabled profile -> []
    await store.updateMemory('assistant', 'restored', 'replace')
    assert.deepEqual(
      await cap.buildContext({
        conversation: conv,
        nodeId: 'local',
        cwd: dir,
        isTopLevel: false,
        readOnly: false,
        mcp: directMcp,
      }),
      [],
    )
    assert.deepEqual(
      await cap.buildContext({
        conversation: { ...conv, id: 9, parentConversationId: 1 },
        nodeId: 'local',
        cwd: dir,
        isTopLevel: true,
        readOnly: false,
        mcp: directMcp,
      }),
      [],
    )
    await invokeMem(host, 'configure', { profileId: 'assistant', enabled: false })
    assert.deepEqual(
      await cap.buildContext({
        conversation: conv,
        nodeId: 'local',
        cwd: dir,
        isTopLevel: true,
        readOnly: false,
        mcp: directMcp,
      }),
      [],
    )

    // 5) Action manifest itself carries admission & topic-creation guidance (visible via discover/describe)
    const setManifest = host.listActions().find((a) => a.pluginId === MEMORY_PLUGIN_ID && a.id === 'set')
    assert.ok(setManifest !== undefined)
    assert.ok(setManifest.description.includes('durable cross-session') && setManifest.description.includes('never task progress'))
    const setProps = (setManifest.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {}
    assert.ok(setProps['topic']?.description?.includes('recurring cross-session domain'))
    assert.ok(setProps['text']?.description?.includes('NEVER store task progress'))
    assert.ok(setProps['mode']?.description?.includes('prefer replace'))
    assertNoNativeLeak([{ text: `${setManifest.description}\n${JSON.stringify(setManifest.inputSchema)}` }])
  } finally {
    await host.dispose().catch(() => {})
  }
})
