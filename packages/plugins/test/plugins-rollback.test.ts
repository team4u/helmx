/**
 * 插件行为级边界回归：
 *
 * 1. profiles-skills：MEMORY.md 大小防线收敛到 ProfileService.updateMemory
 *    文件锁内（合并后检查）——跨实例并发 append 不可能叠加突破上限；
 *    save(memory)（HTTP/CLI 唯一写入路径）同限拒绝，不写半截；
 * 2. assistant：update_memory 并发（同 Profile 双会话）最终内容 ≤ 上限且
 *    超限方显式 memory_limit_exceeded；资产缺失时向模型注入显式
 *    assets-missing 节（不沉默换人格）+ 每文件独立告警去重与恢复后可重新告警；
 * 3. profile：restrictToCwd 开启时注入 workspace_boundary 边界声明。
 *
 * 组合纪律：真实插件代码路径 + 受控 PluginHost backend；profile 边界用真实
 * ProfileService 临时目录验证纯文件行为。
 */

import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import type { PluginHost, PluginHostBackend } from '@helmx/kernel'
import { ProfileService, SkillService } from '@helmx/platform'
import { PRE_HOOK_PROFILE_SECTION_IDS, ScopedSkillService, TurnContextAssembler, projectManagedSections } from '@helmx/kernel/testing'
import { MAX_MEMORY_CHARS as MEM_MAX, MemoryStore } from '../src/memory.js'
import { createProfileFileHost } from '@helmx/platform/testing'
import { makeConversationSummary, openPluginHostHarness, useTempDir } from './helpers/plugin-test-env.js'
import { openMemoryHost } from './helpers/memory-host.js'

function makeAssembler(profiles: ProfileService, dataDir: string, backend: PluginHostBackend, listPlugins: PluginHost['list']) {
  const skills = new SkillService(dataDir)
  const scopedSkills = new ScopedSkillService({
    skills,
    profiles,
    getConversation: (id) => backend.getConversation(id),
    executionEnv: () => { throw new Error('unused') },
    redact: (t) => t,
    isNodeOnline: () => true,
    isNodeRegistered: () => true,
    listPlugins,
  })
  return new TurnContextAssembler({
    profiles,
    scopedSkills,
    executionEnv: () => { throw new Error('unused') },
    isNodeOnline: () => true,
    redact: (t) => t,
    notifyWarning: (n) => backend.emitEvent('notification', { ...n, level: 'warning' }),
  })
}

const emptyTurn = () => ({ conversation: makeConversationSummary({ id: 1 }), sections: [], tools: [], inputs: [], messages: [] })

// ---------------------------------------------------------------------------
// 1. MemoryStore：锁内大小防线（并发 append 不可叠加突破；无绕过上限参数）
// ---------------------------------------------------------------------------

test('memory：并发 append（跨实例、锁内合并检查）最终不超上限且超限方显式拒绝', async (t) => {
  const dataDir = useTempDir(t, 'helmx-mem-limit-')
  // 预置接近上限：剩余空间只够一次追加。
  const base = new MemoryStore(createProfileFileHost(dataDir))
  await base.ensureMemory('assistant')
  await base.updateMemory('assistant', 'x'.repeat(MEM_MAX - 1_000), 'replace')

  // 跨实例并发 append（每个都单独看是合法的 800 字符）：合并后必有一笔超限。
  const stores = Array.from({ length: 4 }, () => new MemoryStore(createProfileFileHost(dataDir)))
  const outcomes = await Promise.allSettled(
    stores.map((store) => store.updateMemory('assistant', 'y'.repeat(800), 'append')),
  )
  const rejected = outcomes.filter((o) => o.status === 'rejected')
  // 4 笔 × 800 = 3200 > 1000 余量：至少一笔被锁内拒绝；全部成功即防线失效。
  assert.ok(rejected.length >= 1, `至少一笔 append 应被锁内拒绝（实际 ${rejected.length} 笔被拒）`)
  for (const r of rejected) {
    assert.ok(r.reason instanceof HelmxError, '拒绝应是 HelmxError')
    assert.equal(r.reason.code, 'memory_limit_exceeded')
    assert.equal(r.reason.status, 400)
    assert.ok(/replace/.test(r.reason.message), '错误信息应提示 replace 整理')
  }
  // 最终文件 ≤ 上限（锁内串行合并，绝不写半截超限内容）。
  const final = await base.getMemory('assistant')
  assert.ok(final.length <= MEM_MAX, `最终内容 ${final.length} 不得超过上限`)
})

test('memory：set 动作超限在写盘前拒绝（MEMORY.md 不半截写入）', async (t) => {
  const { host, dataDir, store } = await openMemoryHost(t)
  await assert.rejects(
    () => host.invokeAction('builtin:memory', 'set', { profileId: 'assistant', text: 'M'.repeat(MEM_MAX + 1) }),
    (err: unknown) => err instanceof HelmxError && err.code === 'memory_limit_exceeded' && err.status === 400,
  )
  // MEMORY.md 未被创建（超限拒绝不留半截）。
  const memoryExists = existsSync(join(dataDir, 'profiles', 'assistant', 'MEMORY.md'))
  assert.ok(!memoryExists ||
    !(await store.getMemory('assistant')).startsWith('M'.repeat(100)),
      '超限 memory 不得落盘')
  // 合法大小（恰在上限）通过。
  await host.invokeAction('builtin:memory', 'set', { profileId: 'assistant', text: 'M'.repeat(MEM_MAX) })
  assert.equal((await store.getMemory('assistant')).length, MEM_MAX)
})

test('memory：写入路径无绕过上限参数（任何调用均强制 4k）', async (t) => {
  const dataDir = useTempDir(t, 'helmx-mem-nolimit-')
  const store = new MemoryStore(createProfileFileHost(dataDir))
  await store.ensureMemory('assistant')
  // MemoryStore 公开 API 无 maxChars 参数：超限即拒绝，无「不设限」路径。
  await assert.rejects(
    () => store.updateMemory('assistant', 'x'.repeat(MEM_MAX + 100), 'replace'),
    (err: unknown) => err instanceof HelmxError && err.code === 'memory_limit_exceeded',
  )
})

// ---------------------------------------------------------------------------
// 2. memory：update_memory 并发 + 资产缺失的模型可见告知
// ---------------------------------------------------------------------------

test('memory：同 Profile 双会话并发 update_memory append 最终不超上限', async (t) => {
  const { host, store, conversations } = await openMemoryHost(t, {
    async beforeRegister(store) { await store.updateMemory('assistant', 'x'.repeat(MEM_MAX - 1_000), 'replace') },
  })
  for (const id of [10, 20]) conversations.set(id, makeConversationSummary({ id }))
  const writes = [[10, 'y'], [20, 'z'], [1, 'w']] as const
  const outcomes = await Promise.allSettled(writes.map(([conversationId, char]) =>
    host.executeTool('update_memory', { text: char.repeat(800), mode: 'append', scope: 'profile' }, { conversationId }),
  ))
  const rejected = outcomes.filter((o) => o.status === 'rejected')
  assert.ok(rejected.length >= 1, '并发 append 必有超限方被锁内拒绝')
  for (const r of rejected) {
    assert.ok(r.reason instanceof HelmxError && r.reason.code === 'memory_limit_exceeded')
  }
  const final = await store.getMemory('assistant')
  assert.ok(final.length <= MEM_MAX, `最终 ${final.length} ≤ 上限`)
})

test('kernel/memory：SYSTEM 与已初始化 MEMORY 缺失时注入显式 assets-missing 节（不沉默换人格）', async (t) => {
  const { host, dataDir, profiles, backend, notifications } = await openMemoryHost(t)
  const assembler = makeAssembler(profiles, dataDir, backend, () => host.list())
  const runCombinedBeforeTurn = async (sections: Array<{ id: string; text: string }> = []) => {
    const turn = { ...emptyTurn(), sections }
    const prepared = await assembler.prepare(turn.conversation)
    const preSections = projectManagedSections(turn.sections, PRE_HOOK_PROFILE_SECTION_IDS, prepared.preSections)
    const res = await host.runHook('before_turn', { ...turn, sections: preSections } as never)
    const afterHooks = res.action === 'transform' ? (res.value as typeof turn).sections : preSections
    return assembler.applyPostSections(afterHooks, prepared.resolvePostSections(false))
  }

  // 先跑一回合建立 memory initializedProfiles 标记（惰性初始化 MEMORY.md）。
  await runCombinedBeforeTurn()
  unlinkSync(join(dataDir, 'profiles', 'assistant', 'MEMORY.md'))
  unlinkSync(join(dataDir, 'profiles', 'assistant', 'SYSTEM.md'))

  const base = [{ id: 'base', text: 'base' }]
  const sections = await runCombinedBeforeTurn(base)
  const sysMissing = sections.find((s) => s.id === 'profile.assets-missing')
  assert.ok(sysMissing !== undefined, '必须注入 profile.assets-missing 节')
  assert.ok(sysMissing.text.includes('SYSTEM.md'), '显式点名 SYSTEM.md 缺失')
  const memMissing = sections.find((s) => s.id === 'memory.assets-missing')
  assert.ok(memMissing !== undefined, '必须注入 memory.assets-missing 节')
  assert.ok(memMissing.text.includes('MEMORY.md'), '显式点名 MEMORY.md 缺失')
  assert.ok(memMissing.text.includes('until then you have no long-term memory') ||
    sysMissing.text.includes('do not pretend'), 'the model is told not to fabricate missing memory or persona')
  // 人类侧告警也发出（双通道：模型可见 + 人类通知）。
  assert.ok(
    notifications.some((n) => n.title.includes('MEMORY.md') || n.title.includes('Long-term Memory')),
    'MEMORY.md 缺失应有人类侧告警',
  )
  assert.ok(
    notifications.some((n) => n.title.includes('SYSTEM.md')),
    'SYSTEM.md 缺失应有人类侧告警（每文件独立）',
  )

  // 同一缺失状态第二回合：不再重复告警（去重），但模型仍每回合可见。
  notifications.length = 0
  const sections2 = await runCombinedBeforeTurn(base)
  assert.equal(notifications.length, 0, '持续缺失不重复告警')
  assert.ok(sections2.some((s) => s.id === 'profile.assets-missing'), '模型每回合仍可见 SYSTEM 缺失说明')
  assert.ok(sections2.some((s) => s.id === 'memory.assets-missing'), '模型每回合仍可见 MEMORY 缺失说明')

  // 文件恢复：告警标记复位——再次缺失可重新告警。
  const memoryPath = join(dataDir, 'profiles', 'assistant', 'MEMORY.md')
  writeFileSync(memoryPath, '# Memory\n\n恢复的记忆。\n')
  const healedSections = await runCombinedBeforeTurn()
  // SYSTEM 仍缺失：profile.assets-missing 节仍在；MEMORY 恢复后 memory 段落回归。
  assert.ok(healedSections.some((s) => s.id === 'profile.assets-missing'), 'SYSTEM 仍缺失时节仍在')
  assert.ok(!healedSections.some((s) => s.id === 'memory.assets-missing'), 'MEMORY 恢复后缺失节移除')
  assert.ok(healedSections.some((s) => s.id === 'memory.content'), '恢复后正常注入 memory.content')
  notifications.length = 0
  unlinkSync(memoryPath)
  await runCombinedBeforeTurn()
  assert.ok(
    notifications.some((n) => n.title.includes('MEMORY.md') || n.title.includes('Long-term Memory')),
    '恢复后再次缺失应重新告警（去重状态已复位）',
  )
})

test('memory：权限/IO 错误不被吞（仅 FileNotFoundError 走缺失路径）', async (t) => {
  const dataDir = useTempDir(t, 'helmx-memory-ioerr-')
  const { host, notifications } = await openMemoryHost(t, {
    dataDir,
    async beforeRegister(store) {
      // 用同名目录触发真实 EISDIR，宿主包装后仍应保留原始错误。
      await store.ensureMemory('assistant')
      const path = join(dataDir, 'profiles', 'assistant', 'MEMORY.md')
      unlinkSync(path)
      mkdirSync(path)
    },
  })
  await assert.rejects(() => host.runHook('before_turn', emptyTurn() as never), { message: /EISDIR/ })
  // 也没发缺失告警（不是缺失路径）。
  assert.equal(notifications.filter((n) => n.title.includes('缺失')).length, 0)
})

test('kernel：restrictToCwd 开启时注入 workspace_boundary 边界声明（关闭时不注入）', async (t) => {
  const dataDir = useTempDir(t, 'helmx-pm-restrict-')
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  const conv = makeConversationSummary({ id: 1, cwd: '/tmp/helmx/repo' })
  const { backend } = await openPluginHostHarness(t, { dataDir, seedConversations: [conv] })
  const assembler = makeAssembler(profiles, dataDir, backend, () => [])
  // 默认（未开启）：不注入边界节。
  const offPrepared = await assembler.prepare(conv)
  assert.ok(!offPrepared.preSections.some((s) => s.id === 'profile.workspace-boundary'), '未开启 restrictToCwd 不注入边界节')

  // 开启：注入边界节，点名会话 cwd 与 path_outside_workspace。
  await profiles.save({ id: 'assistant', tags: ['assistant'], restrictToCwd: true })
  const onPrepared = await assembler.prepare(conv)
  const boundary = onPrepared.preSections.find((s) => s.id === 'profile.workspace-boundary')
  assert.ok(boundary !== undefined, '开启 restrictToCwd 必须注入边界节')
  assert.ok(boundary.text.includes('/tmp/helmx/repo'), '点名会话 cwd')
  assert.ok(boundary.text.includes('path_outside_workspace'), '点名拒绝错误码')
})
