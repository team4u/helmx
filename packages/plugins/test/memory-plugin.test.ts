/**
 * builtin:memory 插件行为测试（真 PluginHost + 真 ProfileService + 真文件系统）。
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
import { PluginHost, type PluginDocStore } from '@helmx/kernel'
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
import { assertRejectsCode as expectErr, MemoryDocStore, makeConversationSummary, useTempDir } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

const makeConv = (id: number, profileId = 'assistant'): ConversationSummary => makeConversationSummary({ id, profileId, model: 'faux/model' })

const makeTurn = (profileId: string, withMemoryTool = true, conv?: ConversationSummary) => {
  const base = { name: 'load_skill', description: 'probe', inputSchema: { type: 'object' as const }, execute: async () => ({}) }
  return {
    conversation: conv ?? makeConv(1, profileId),
    sections: [],
    tools: [...(withMemoryTool ? [{ ...base, name: 'update_memory' }] : []), base],
    inputs: [],
    messages: [],
  }
}

const invokeMem = <T = unknown>(host: PluginHost, action: string, input: Record<string, unknown>, ctx?: { conversationId?: number }) =>
  host.invokeAction('builtin:memory', action, input, ctx) as Promise<T>

const runBeforeTurn = async (host: PluginHost, profileId: string, conv?: ConversationSummary) => {
  const res = await host.runHook('before_turn', makeTurn(profileId, true, conv) as never)
  assert.equal(res.action, 'transform')
  return res.value as { sections: Array<{ id: string; text: string }>; tools: Array<{ name: string }> }
}

async function setup(dataDir: string, extraPlugins: PluginDefinition[] = [], docs: PluginDocStore = new MemoryDocStore()) {
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  await profiles.save({ id: 'coder', name: 'coder', tags: [] })
  const conversations = new Map<number, ConversationSummary>([[1, makeConv(1)], [2, makeConv(2, 'coder')]])
  const notifications: Array<{ title: string; body: string; level: string }> = []
  const listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  const backend = Object.assign(
    {
      ...createPluginHostBackendFixture(),
      conversations,
      notifications,
      async dispatchEvent(type: string, payload: unknown) {
        for (const l of listeners.get(type) ?? []) await l(payload)
      },
      async createConversation(init: { profileId?: string }) {
        const summary = makeConv(Math.max(...conversations.keys()) + 1, init.profileId ?? 'assistant')
        conversations.set(summary.id, summary)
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
    },
    createProfileFileHost(dataDir, profiles),
  )
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs })
  await host.register(createMemoryPlugin(), { enabled: true })
  for (const p of extraPlugins) await host.register(p, { enabled: true })
  return { host, profiles, store: new MemoryStore(createProfileFileHost(dataDir, profiles)), backend }
}

let scratchRoot: string
describe('memory 插件行为', () => {
  beforeAll(() => { scratchRoot = mkdtempSync(join(tmpdir(), 'helmx-memory-plugin-')) })
  afterAll(() => { rmSync(scratchRoot, { recursive: true, force: true }) })

  test('get/set/configure 目标解析、单 Profile 开关隔离、执行期守卫与 before_turn 剥离', async () => {
    const dir = join(scratchRoot, 'core')
    const { host, store } = await setup(dir)
    try {
      const init = await invokeMem<{ enabled: boolean; content: string; initialized: boolean }>(host, 'get', { profileId: 'coder' })
      assert.deepEqual({ enabled: init.enabled, content: init.content, initialized: init.initialized }, { enabled: true, content: '', initialized: false })
      await expectErr(() => invokeMem(host, 'get', { profileId: 'no-such' }), 'profile_not_found', 404)
      await assert.rejects(() => invokeMem(host, 'get', { profileId: '../etc' }), (e: unknown) => e instanceof Error && /only allows a-z 0-9 and hyphen/.test(e.message))

      // conversationId 缺省目标 + 显式 profileId 优先 + 无目标 400
      assert.equal((await invokeMem<{ profileId: string }>(host, 'get', {}, { conversationId: 2 })).profileId, 'coder')
      assert.equal((await invokeMem<{ profileId: string }>(host, 'set', { text: '# 当前会话' }, { conversationId: 2 })).profileId, 'coder')
      assert.equal(await store.getMemory('coder'), '# 当前会话')
      await invokeMem(host, 'set', { profileId: 'assistant', text: '# 显式优先' }, { conversationId: 2 })
      assert.equal(await store.getMemory('assistant'), '# 显式优先')
      await invokeMem(host, 'configure', { enabled: false }, { conversationId: 2 })
      assert.deepEqual(await invokeMem(host, 'get', {}, { conversationId: 2 }), {
        profileId: 'coder', enabled: false, content: '# 当前会话', initialized: true, topics: [],
      })
      for (const [a, inp] of [['get', {}], ['set', { text: 'no target' }], ['configure', { enabled: true }]] as const) {
        await expectErr(() => invokeMem(host, a, inp), 'validation_error', 400)
      }
      await expectErr(() => invokeMem(host, 'get', { profileId: 'missing' }, { conversationId: 2 }), 'profile_not_found', 404)
      await expectErr(() => invokeMem(host, 'get', {}, { conversationId: 999 }), 'not_found', 404)

      // 关闭后拒绝 set 与 update_memory；assistant 不受影响；before_turn 不读文件并剥离工具
      await expectErr(() => invokeMem(host, 'set', { profileId: 'coder', text: 'x' }), 'memory_disabled_for_profile', 403)
      await expectErr(() => host.executeTool('update_memory', { text: 'x', mode: 'append' }, { conversationId: 2 }), 'memory_disabled_for_profile', 403)
      const assistant = await invokeMem<{ enabled: boolean; content: string }>(host, 'get', { profileId: 'assistant' })
      assert.deepEqual({ enabled: assistant.enabled, content: assistant.content }, { enabled: true, content: '# 显式优先' })
      rmSync(join(dir, 'profiles', 'coder', 'MEMORY.md'))
      const disabledTurn = await runBeforeTurn(host, 'coder')
      assert.equal(disabledTurn.tools.some((t) => t.name === 'update_memory'), false)
      assert.equal(disabledTurn.sections.some((s) => s.id.startsWith('memory.')), false)

      // 重启单 Profile + update_memory 正常写入 + isProfileMemoryEnabled 判定
      const doc: MemoryPluginDoc = { disabledProfiles: ['coder'], initializedProfiles: ['coder', 'assistant'] }
      assert.deepEqual([isProfileMemoryEnabled(doc, 'coder'), isProfileMemoryEnabled(doc, 'assistant'), isProfileMemoryEnabled(undefined, 'assistant')], [false, true, true])
      await invokeMem(host, 'configure', { profileId: 'coder', enabled: true, text: '# 重启后的记忆' })
      assert.equal(await store.getMemory('coder'), '# 重启后的记忆')
      assert.equal(((await host.executeTool('update_memory', { text: '偏好深色主题', mode: 'append' }, { conversationId: 1 })) as { presentationMeta: { changed: boolean } }).presentationMeta.changed, true)
      assert.ok((await store.getMemory('assistant')).includes('偏好深色主题'))
    } finally {
      await host.dispose()
    }
  })

  test('before_turn 与 update_memory：子会话隔离；全局停用正交性；4k 上限与截断说明', async () => {
    const dir = join(scratchRoot, 'scope')
    const { host, store, backend } = await setup(dir, [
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
    try {
      await store.updateMemory('assistant', '# 仅顶层会话可见', 'replace')
      const child = makeConversationSummary({ id: 30, profileId: 'assistant', parentConversationId: 1, ownedBy: 'helmx', model: 'faux/model' })
      const humanChild = makeConversationSummary({ id: 31, profileId: 'assistant', parentConversationId: 1, ownedBy: 'human', model: 'faux/model' })
      const topHelmx = makeConversationSummary({ id: 33, profileId: 'assistant', ownedBy: 'helmx', model: 'faux/model' })
      for (const c of [child, humanChild, topHelmx]) backend.conversations.set(c.id, c)
      assert.deepEqual([isMemorySessionEligible(makeConv(1)), isMemorySessionEligible(topHelmx), isMemorySessionEligible(child), isMemorySessionEligible(humanChild)], [true, true, false, false])

      for (const conv of [child, humanChild]) {
        const val = await runBeforeTurn(host, 'assistant', conv)
        assert.equal(val.tools.some((t) => t.name === 'update_memory'), false)
        assert.equal(val.sections.some((s) => s.id.startsWith('memory.')), false)
        await expectErr(() => host.executeTool('update_memory', { text: 'leak', mode: 'append' }, { conversationId: conv.id }), 'memory_session_not_eligible', 403)
      }
      assert.ok((await runBeforeTurn(host, 'assistant', topHelmx)).sections.some((s) => s.id === 'memory.content'))
      const coderChild = makeConversationSummary({ id: 32, profileId: 'coder', parentConversationId: 2, ownedBy: 'helmx', model: 'faux/model' })
      await host.runHook('before_turn', makeTurn('coder', false, coderChild) as never)
      assert.equal(existsSync(join(dir, 'profiles', 'coder', 'MEMORY.md')), false)

      // 常量镜像与 4k 上限双路径拒绝
      assert.deepEqual([MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPIC_DESCRIPTION_CHARS, MAX_TOPICS_PER_PROFILE], [4_000, 8_000, 120, 32])
      assert.deepEqual(
        [CLIENT_MAX_MEMORY_CHARS, CLIENT_MAX_TOPIC_CHARS, CLIENT_MAX_TOPIC_DESCRIPTION_CHARS, CLIENT_MAX_TOPICS_PER_PROFILE],
        [MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPIC_DESCRIPTION_CHARS, MAX_TOPICS_PER_PROFILE],
      )
      await store.updateMemory('assistant', 'x'.repeat(MAX_MEMORY_CHARS - 100), 'replace')
      await expectErr(() => invokeMem(host, 'set', { profileId: 'assistant', text: 'y'.repeat(200), mode: 'append' }), 'memory_limit_exceeded', 400)
      assert.equal((await store.getMemory('assistant')).length, MAX_MEMORY_CHARS - 100)
      const runUpd = (input: { text: string; mode: string }) => host.executeTool('update_memory', input, { conversationId: 1 })
      await store.updateMemory('assistant', 'x'.repeat(MAX_MEMORY_CHARS - 10), 'replace')
      await assert.rejects(() => runUpd({ text: 'y'.repeat(20), mode: 'append' }), (e: unknown) => e instanceof HelmxError && e.code === 'memory_limit_exceeded' && e.status === 400 && /replace/.test(e.message))
      assert.equal((await store.getMemory('assistant')).length, MAX_MEMORY_CHARS - 10)
      await expectErr(() => runUpd({ text: 'z'.repeat(MAX_MEMORY_CHARS + 1), mode: 'replace' }), 'memory_limit_exceeded')
      await runUpd({ text: 'a'.repeat(MAX_MEMORY_CHARS), mode: 'replace' })
      assert.equal((await store.getMemory('assistant')).length, MAX_MEMORY_CHARS)

      // 存量超限截断说明
      writeFileSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'), 'M'.repeat(MAX_MEMORY_CHARS + 5_000))
      const memSec = (await runBeforeTurn(host, 'assistant')).sections.find((s) => s.id === 'memory.content')
      assert.ok(memSec && memSec.text.includes('helmx note: MEMORY.md exceeds') && memSec.text.length <= MAX_MEMORY_CHARS + 500)

      // 全局停用与正交性
      await host.disable('builtin:memory')
      assert.equal(host.list().find((p) => p.id === 'builtin:memory')?.enabled, false)
      assert.equal(host.list().find((p) => p.id === 'builtin:mentions')?.enabled, true)
      await expectErr(() => host.executeTool('update_memory', { text: 'x', mode: 'append' }, { conversationId: 1 }), 'unknown_tool')
      await assert.rejects(() => invokeMem(host, 'get', { profileId: 'assistant' }), (e: unknown) => e instanceof HelmxError)
      assert.ok((await runBeforeTurn(host, 'assistant')).sections.some((s) => s.id === 'probe.system'))
      await host.enable('builtin:memory')
      assert.equal((await invokeMem<{ enabled: boolean }>(host, 'get', { profileId: 'assistant' })).enabled, true)
    } finally {
      await host.dispose()
    }
  })

  test('已初始化文件跨重启被删告警不重建、自愈与空白 guide', async () => {
    const dir = join(scratchRoot, 'missing-after-restart')
    const docs = new MemoryDocStore()
    const memoryPath = join(dir, 'profiles', 'assistant', 'MEMORY.md')
    const first = await setup(dir, [], docs)
    await first.host.runHook('before_turn', makeTurn('assistant') as never)
    assert.equal(existsSync(memoryPath), true)
    await first.host.dispose()
    rmSync(memoryPath)

    const restarted = await setup(dir, [], docs)
    try {
      const missing = await runBeforeTurn(restarted.host, 'assistant')
      assert.ok(missing.sections.some((s) => s.id === 'memory.assets-missing') && !existsSync(memoryPath))
      assert.equal(restarted.backend.notifications.length, 1)
      await restarted.host.runHook('before_turn', makeTurn('assistant') as never)
      assert.equal(restarted.backend.notifications.length, 1)

      await restarted.host.executeTool('update_memory', { text: '经工具恢复', mode: 'replace' }, { conversationId: 1 })
      assert.ok(existsSync(memoryPath) && !(await runBeforeTurn(restarted.host, 'assistant')).sections.some((s) => s.id === 'memory.assets-missing'))

      rmSync(memoryPath)
      assert.ok((await runBeforeTurn(restarted.host, 'assistant')).sections.some((s) => s.id === 'memory.assets-missing'))
      assert.equal(restarted.backend.notifications.length, 2)

      writeFileSync(memoryPath, '')
      const ext = await runBeforeTurn(restarted.host, 'assistant')
      assert.ok(ext.sections.some((s) => s.id === 'memory.guide') && !ext.sections.some((s) => s.id === 'memory.assets-missing'))
      rmSync(memoryPath)
      await restarted.host.runHook('before_turn', makeTurn('assistant') as never)
      assert.equal(restarted.backend.notifications.length, 3)
    } finally {
      await restarted.host.dispose()
    }
  })
})

test('memory 真实 createHelmx：单 Profile 开关跨重启持久 + 受管技能生命周期', async (t) => {
  const dir = useTempDir(t, 'helmx-memory-persist-')
  const first = await openHelmxApp({ t, dataDir: dir })
  const { kernel } = first
  // 受管技能自举/停用/恢复
  const memSkill = (await kernel.skills.list()).find((s) => s.id === MEMORY_SKILL_ID)
  assert.equal(memSkill?.managedByPlugin, 'builtin:memory')
  const skillMd = await kernel.skills.readFile(MEMORY_SKILL_ID)
  assert.ok(skillMd.includes('managedByPlugin: builtin:memory'))
  for (const a of ['get', 'set', 'delete', 'search', 'configure', 'dream', 'dream_status', 'dream_configure']) {
    assert.ok(skillMd.includes(`builtin:memory.${a}`))
  }
  const availIds = async () =>
    (await kernel.scopedSkills.listAvailableForConversation('assistant', kernel.conversations.getConversation(1))).available.map((s) => s.id)
  assert.ok((await availIds()).includes(MEMORY_SKILL_ID))
  assert.ok((await kernel.scopedSkills.loadSkillForConversation(1, { skillId: MEMORY_SKILL_ID })).text.includes('# Long-Term Memory'))
  await kernel.plugins.disable('builtin:memory')
  assert.equal((await availIds()).includes(MEMORY_SKILL_ID), false)
  await expectErr(() => kernel.scopedSkills.loadSkillForConversation(1, { skillId: MEMORY_SKILL_ID }), 'skill_not_available', 403)
  await kernel.plugins.enable('builtin:memory')
  assert.ok((await availIds()).includes(MEMORY_SKILL_ID))

  // 开关跨重启持久
  await invokeMem(kernel.plugins, 'set', { profileId: 'assistant', text: '# 助理记忆\n偏好中文回复。' })
  await invokeMem(kernel.plugins, 'configure', { profileId: 'assistant', enabled: false })
  await first.close()

  const second = await openHelmxApp({ t, dataDir: dir })
  const got = await invokeMem<{ enabled: boolean; content: string }>(second.kernel.plugins, 'get', { profileId: 'assistant' })
  assert.deepEqual({ enabled: got.enabled, content: got.content }, { enabled: false, content: '# 助理记忆\n偏好中文回复。' })
  await invokeMem(second.kernel.plugins, 'configure', { profileId: 'assistant', enabled: true })
  await second.close()

  const third = await openHelmxApp({ t, dataDir: dir })
  assert.equal((await invokeMem<{ enabled: boolean }>(third.kernel.plugins, 'get', { profileId: 'assistant' })).enabled, true)
})

test('memory 清单、Profile 删除清理与 A6 写入脱敏', async (t) => {
  const dir = useTempDir(t, 'helmx-memory-misc-')
  const docs = new MemoryDocStore()
  const stateKey = `${MEMORY_PLUGIN_ID}:state`
  const emptyDoc: MemoryPluginDoc = { disabledProfiles: [], initializedProfiles: [] }
  docs.set(stateKey, { disabledProfiles: ['stale-gone', 'coder'], initializedProfiles: ['stale-gone', 'assistant'] })
  const { host, profiles, backend } = await setup(dir, [], docs)
  t.onTestFinished(() => host.dispose().catch(() => {}))

  // 动作清单
  const manifests = host.listActions().filter((a) => a.pluginId === 'builtin:memory')
  assert.deepEqual(manifests.map((a) => a.id).sort(), ['configure', 'delete', 'dream', 'dream_configure', 'dream_status', 'get', 'search', 'set'])
  for (const m of manifests) {
    assert.deepEqual(m.cli, m.id === 'dream' ? { timeoutMs: 0 } : undefined)
    assert.equal(m.exposeToPrompt, false)
    assert.ok(m.inputSchema.type === 'object' && m.outputSchema.type === 'object' && !(m.inputSchema as { required?: string[] }).required?.includes('profileId'))
  }
  const setM = manifests.find((m) => m.id === 'set')!
  assert.deepEqual((setM.inputSchema as { properties: { mode?: { enum?: string[] } } }).properties.mode?.enum, ['replace', 'append'])
  const dsM = manifests.find((m) => m.id === 'dream_status')!
  assert.equal(dsM.idempotent, true)
  const profItems = (dsM.outputSchema as { properties: { profiles: { items: { properties: Record<string, { type?: unknown }>; required: string[] } } } }).properties.profiles.items
  assert.ok(profItems.properties['enabled']?.type === 'boolean' && profItems.required.includes('enabled'))

  // 启动对账 + 删除事件清理
  assert.deepEqual(docs.get<MemoryPluginDoc>(stateKey, emptyDoc), { disabledProfiles: ['coder'], initializedProfiles: ['assistant'] })
  await profiles.save({ id: 'temp-role', name: 'Temp', tags: [] })
  await invokeMem(host, 'set', { profileId: 'temp-role', text: '# Temp' })
  await invokeMem(host, 'configure', { profileId: 'temp-role', enabled: false })
  await profiles.delete('temp-role')
  await backend.dispatchEvent('profile.changed', { type: 'profile.changed', profile: { id: 'temp-role', name: 'Temp', tags: [] }, removed: true })
  assert.equal(docs.get<MemoryPluginDoc>(stateKey, emptyDoc).initializedProfiles.includes('temp-role'), false)
  assert.equal(docs.get<MemoryPluginDoc>(stateKey, emptyDoc).disabledProfiles.includes('temp-role'), false)
  await profiles.save({ id: 'temp-role', name: 'Temp Reborn', tags: [] })
  const reborn = await invokeMem<{ enabled: boolean; initialized: boolean }>(host, 'get', { profileId: 'temp-role' })
  assert.deepEqual({ enabled: reborn.enabled, initialized: reborn.initialized }, { enabled: true, initialized: false })

  // A6 脱敏与膨胀拦截
  const redactStore = new MemoryStore({
    ...createProfileFileHost(dir, profiles),
    redact: (text) => text.replace(/sk-mem-secret/g, '[REDACTED]').replace(/!expand!/g, 'E'.repeat(100)),
  })
  assert.equal(await redactStore.updateMemory('assistant', '# Prefs\ntoken=sk-mem-secret', 'replace'), '# Prefs\ntoken=[REDACTED]')
  assert.equal(await redactStore.updateMemory('assistant', 'second=sk-mem-secret', 'append'), '# Prefs\ntoken=[REDACTED]\nsecond=[REDACTED]')
  const beforeOverflow = await redactStore.getMemory('assistant')
  await expectErr(() => redactStore.updateMemory('assistant', `${'a'.repeat(MAX_MEMORY_CHARS - 20)}!expand!`, 'replace'), 'memory_limit_exceeded', 400)
  assert.equal(await redactStore.getMemory('assistant'), beforeOverflow)
})

test('L1 主题记忆：parseTopicMarkdown / CRUD / search / 8k+32篇上限 / 符号链接防护 / <memory_topics>', async (t) => {
  assert.deepEqual([isValidTopicId('deploy-topology'), isValidTopicId('../escape'), isValidTopicId('UpperCase')], [true, false, false])
  const parsed = parseTopicMarkdown(serializeTopicMarkdown('line1\n  line2', '# Topic\nBody'))
  assert.deepEqual({ hasFrontmatter: parsed.hasFrontmatter, description: parsed.description, body: parsed.body }, { hasFrontmatter: true, description: 'line1 line2', body: '# Topic\nBody' })
  const plain = parseTopicMarkdown('# Fallback Heading\nSome details')
  assert.deepEqual({ hasFrontmatter: plain.hasFrontmatter, description: plain.description }, { hasFrontmatter: false, description: 'Fallback Heading' })

  const dir = useTempDir(t, 'helmx-memory-topics-')
  const { host, backend } = await setup(dir)
  t.onTestFinished(() => host.dispose().catch(() => {}))

  const saved = await invokeMem<{ updated: boolean; topic: string; description: string; length: number }>(host, 'set', {
    profileId: 'assistant', topic: 'deploy-topology', description: 'Hub 3202\n与 GPU 节点', text: '# Deploy\n- Hub port 3202',
  })
  assert.deepEqual(
    { updated: saved.updated, topic: saved.topic, description: saved.description, length: saved.length },
    { updated: true, topic: 'deploy-topology', description: 'Hub 3202 与 GPU 节点', length: '# Deploy\n- Hub port 3202'.length },
  )

  await invokeMem(host, 'set', { profileId: 'assistant', topic: 'exact-max', description: 'Full body cap', text: 'b'.repeat(MAX_TOPIC_CHARS) })
  const gotMax = await invokeMem<{ content: string; description: string; topics: Array<{ topic: string }> }>(host, 'get', { profileId: 'assistant', topic: 'exact-max' })
  assert.deepEqual([gotMax.content.length, gotMax.description, gotMax.topics.length], [MAX_TOPIC_CHARS, 'Full body cap', 2])

  for (const [action, input, code, st] of [
    ['set', { profileId: 'assistant', topic: 'exact-max', text: 'b'.repeat(MAX_TOPIC_CHARS + 1) }, 'memory_limit_exceeded', 400],
    ['set', { profileId: 'assistant', topic: 'deploy-topology', description: 'd'.repeat(MAX_TOPIC_DESCRIPTION_CHARS + 1), text: 'ok' }, 'validation_error', 400],
    ['get', { profileId: 'assistant', topic: 'missing-topic' }, 'not_found', 404],
    ['get', { profileId: 'assistant', topic: '../etc' }, 'validation_error', 400],
  ] as const) {
    await expectErr(() => invokeMem(host, action, input as Record<string, unknown>), code, st)
  }

  assert.deepEqual(host.list().find((p) => p.id === MEMORY_PLUGIN_ID)?.tools, ['update_memory'])
  const ciRes = (await host.executeTool('update_memory', { target: 'ci-notes', description: 'CI conventions', text: '- Run pnpm verify', mode: 'replace' }, { conversationId: 1 })) as { presentationMeta: unknown }
  assert.deepEqual(ciRes.presentationMeta, { changed: true, target: 'ci-notes', profileId: 'assistant' })
  await host.executeTool('update_memory', { target: 'ci-notes', text: '- Windows needs CRLF clean', mode: 'append' }, { conversationId: 1 })
  const ciTopic = await invokeMem<{ content: string; description: string }>(host, 'get', { profileId: 'assistant', topic: 'ci-notes' })
  assert.ok(ciTopic.description === 'CI conventions' && ciTopic.content.includes('- Run pnpm verify\n- Windows needs CRLF clean'))

  // search: single / multi-term AND / limit+hasMore / allProfiles
  await invokeMem(host, 'set', { profileId: 'assistant', text: '# Memory\nPort 3202 in core too.' })
  await invokeMem(host, 'set', { profileId: 'coder', text: '# Coder Memory\nPort 3202 coder endpoint.' })
  const s1 = await invokeMem<{ results: Array<{ target: string }>; hasMore: boolean }>(host, 'search', { profileId: 'assistant', query: '3202' })
  assert.deepEqual({ targets: s1.results.map((r) => r.target), hasMore: s1.hasMore }, { targets: ['MEMORY.md', 'deploy-topology'], hasMore: false })
  const sAnd = await invokeMem<{ results: Array<{ target: string }> }>(host, 'search', { profileId: 'assistant', query: 'GPU 3202' })
  assert.deepEqual(sAnd.results.map((r) => r.target), ['deploy-topology'])
  const sLim = await invokeMem<{ results: Array<{ target: string }>; hasMore: boolean }>(host, 'search', { profileId: 'assistant', query: '3202', limit: 1 })
  assert.deepEqual({ len: sLim.results.length, hasMore: sLim.hasMore }, { len: 1, hasMore: true })
  const sCross = await invokeMem<{ profileId?: string; results: Array<{ profileId?: string; target: string }>; hasMore: boolean }>(host, 'search', { allProfiles: true, query: '3202' })
  assert.deepEqual({ profileId: sCross.profileId, hasMore: sCross.hasMore, hits: sCross.results.map((r) => `${r.profileId}:${r.target}`) }, {
    profileId: undefined, hasMore: false, hits: ['assistant:MEMORY.md', 'assistant:deploy-topology', 'coder:MEMORY.md'],
  })
  const sCrossLim = await invokeMem<{ results: unknown[]; hasMore: boolean }>(host, 'search', { allProfiles: true, query: '3202', limit: 2 })
  assert.deepEqual({ len: sCrossLim.results.length, hasMore: sCrossLim.hasMore }, { len: 2, hasMore: true })
  await expectErr(() => invokeMem(host, 'search', { profileId: 'assistant', allProfiles: true, query: '3202' }), 'validation_error', 400)

  // before_turn sections + blank + missing
  const topicsSec = (await runBeforeTurn(host, 'assistant')).sections.find((s) => s.id === 'memory.topics')
  assert.ok(topicsSec && topicsSec.text.includes('- `deploy-topology`: Hub 3202 与 GPU 节点') && !topicsSec.text.includes('chars'))
  await invokeMem(host, 'set', { profileId: 'assistant', text: '' })
  const blankIds = (await runBeforeTurn(host, 'assistant')).sections.map((s) => s.id)
  assert.ok(blankIds.includes('memory.guide') && blankIds.includes('memory.topics'))
  rmSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'))
  const missIds = (await runBeforeTurn(host, 'assistant')).sections.map((s) => s.id)
  assert.ok(missIds.includes('memory.assets-missing') && missIds.includes('memory.topics') && backend.notifications.some((n) => n.title.includes('MEMORY.md')))

  // delete + 32 篇上限 + symlink 逃逸拦截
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
})

test('HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID: 直出/元工具/断连/冷启动/子会话边界与无原生泄露', async (t) => {
  const dir = useTempDir(t, 'helmx-memory-ext-ctx-')
  const { host, store } = await setup(dir)
  t.onTestFinished(() => host.dispose().catch(() => {}))

  const forbidden = ['update_memory', 'run_action', 'load_skill', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']
  const assertNoLeak = (blocks: ReadonlyArray<{ text: string }>) => {
    const joined = blocks.map((b) => b.text).join('\n')
    for (const tok of forbidden) assert.equal(joined.includes(tok), false, `must not leak '${tok}'`)
  }

  const providers = host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)
  assert.equal(providers.length, 1)
  assert.equal(providers[0]!.pluginId, MEMORY_PLUGIN_ID)
  const cap = providers[0]!.impl

  const memActions: McpProjectableAction[] = ['get', 'search', 'set', 'delete'].map((id) => ({ pluginId: MEMORY_PLUGIN_ID, id, exposeAsTool: false }))
  const directMcp = createExternalMcpActionToolResolver(memActions, true)
  const metaMcp = createExternalMcpActionToolResolver([...memActions, ...Array.from({ length: 12 }, (_, i) => ({ pluginId: 'builtin:extra', id: `act_${i}`, exposeAsTool: false }))], true)
  const disconnectedMcp = createExternalMcpActionToolResolver(memActions, false)
  const conv = makeConv(1, 'assistant')
  const buildCtx = (mcp: typeof directMcp, extra: { conversation?: ConversationSummary; isTopLevel?: boolean; readOnly?: boolean } = {}) =>
    cap.buildContext({ conversation: extra.conversation ?? conv, nodeId: 'local', cwd: dir, isTopLevel: extra.isTopLevel ?? true, readOnly: extra.readOnly ?? false, mcp })

  // 1) 冷启动 + 空白断连/直连
  const cold = await buildCtx(disconnectedMcp)
  assert.ok(cold.length === 1 && cold[0]!.id === 'memory.content' && cold[0]!.text.startsWith('<memory>\n# Memory'))
  assertNoLeak(cold)
  await invokeMem(host, 'set', { profileId: 'assistant', text: '' })
  assert.deepEqual(await buildCtx(disconnectedMcp), [])
  const blankConn = await buildCtx(directMcp)
  assert.ok(blankConn.length === 1 && blankConn[0]!.scope === 'session_open' && blankConn[0]!.priority === 100 && blankConn[0]!.text.includes('<memory_guide>') && blankConn[0]!.text.includes('memory_get') && blankConn[0]!.text.includes('memory_set'))
  assertNoLeak(blankConn)

  // 2) 填充 L0 + L1：direct / meta / subset / disconnected
  await invokeMem(host, 'set', { profileId: 'assistant', text: '- Prefer concise Chinese replies.' })
  await invokeMem(host, 'set', { profileId: 'assistant', topic: 'deploy-notes', description: 'Hub 3202 deployment facts', text: 'Port 3202 is reserved for Hub.' })

  const direct = await buildCtx(directMcp)
  assert.ok(direct.length === 2 && direct.every((b) => b.scope === 'session_open' && b.priority === 100))
  const dMem = direct.find((b) => b.id === 'memory.content')!.text
  const dTop = direct.find((b) => b.id === 'memory.topics')!.text
  for (const s of ['<memory>\n- Prefer concise Chinese replies.\n</memory>', '`memory_get`', '`memory_search`', '`memory_set`', '`memory_delete`', 'never store task progress/completion status']) {
    assert.ok(dMem.includes(s))
  }
  assert.ok(dTop.includes('<memory_topics>') && dTop.includes('Read an L1 topic body on demand only when the task actually touches that domain:') && dTop.includes('- `deploy-notes`: Hub 3202 deployment facts'))
  assertNoLeak(direct)

  const meta = await buildCtx(metaMcp)
  const mMem = meta.find((b) => b.id === 'memory.content')!.text
  for (const a of ['get', 'search', 'set', 'delete']) assert.ok(mMem.includes(`helmx_action({ actionId: "builtin:memory.${a}", ... })`))
  assertNoLeak(meta)

  const subsetMcp = createExternalMcpActionToolResolver([{ pluginId: MEMORY_PLUGIN_ID, id: 'get', exposeAsTool: false }], true)
  const subset = await buildCtx(subsetMcp, { readOnly: true })
  const sMem = subset.find((b) => b.id === 'memory.content')!.text
  assert.ok(sMem.includes('`memory_get`') && !sMem.includes('memory_set') && !sMem.includes('memory_delete') && !sMem.includes('memory_search'))
  assertNoLeak(subset)

  const disc = await buildCtx(disconnectedMcp)
  assert.equal(disc.length, 2)
  assert.equal(disc.find((b) => b.id === 'memory.content')!.text, '<memory>\n- Prefer concise Chinese replies.\n</memory>')
  assert.equal(disc.some((b) => b.text.includes('helmx_action') || b.text.includes('memory_get')), false)
  assertNoLeak(disc)

  // 3) 截断与缺失
  writeFileSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'), 'A'.repeat(MAX_MEMORY_CHARS + 500))
  const trunc = await buildCtx(disconnectedMcp)
  assert.ok(trunc.find((b) => b.id === 'memory.content')!.text.includes('helmx note: MEMORY.md exceeds'))
  assertNoLeak(trunc)

  rmSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'))
  const miss = await buildCtx(disconnectedMcp)
  assert.ok(miss.some((b) => b.id === 'memory.assets-missing'))
  assertNoLeak(miss)

  // 4) 非顶层 / 子会话 / 关闭 Profile -> []
  await store.updateMemory('assistant', 'restored', 'replace')
  assert.deepEqual(await buildCtx(directMcp, { isTopLevel: false }), [])
  assert.deepEqual(await buildCtx(directMcp, { conversation: { ...conv, id: 9, parentConversationId: 1 } }), [])
  await invokeMem(host, 'configure', { profileId: 'assistant', enabled: false })
  assert.deepEqual(await buildCtx(directMcp), [])

  // 5) Action manifest 准入指导与无泄露
  const setManifest = host.listActions().find((a) => a.pluginId === MEMORY_PLUGIN_ID && a.id === 'set')!
  assert.ok(setManifest.description.includes('durable cross-session') && setManifest.description.includes('never task progress'))
  const setProps = (setManifest.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {}
  assert.ok(setProps['topic']?.description?.includes('recurring cross-session domain') && setProps['text']?.description?.includes('NEVER store task progress') && setProps['mode']?.description?.includes('prefer replace'))
  assertNoLeak([{ text: `${setManifest.description}\n${JSON.stringify(setManifest.inputSchema)}` }])
})
