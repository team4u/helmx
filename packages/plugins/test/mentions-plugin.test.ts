/**
 * builtin:mentions 跨 Profile 协作目录与工作区文件补全测试（真 PluginHost + 真 ProfileService + 真文件系统）。
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  CORE_WORKSPACE_REF_PROVIDER,
  HelmxError,
  type ConversationSummary,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type PluginDefinition,
  type Profile,
} from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { createProfileFileHost } from '@helmx/platform/testing'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  CONVERSATION_MENTIONS_COMPLETER_ID,
  IGNORED_WORKSPACE_DIRS,
  MENTIONS_CATALOG_SECTION_ID,
  MENTIONS_COMPLETER_ID,
  MENTIONS_PLUGIN_ID,
  PROFILE_SUMMARY_MAX_CODEPOINTS,
  WORKSPACE_FILES_COMPLETER_ID,
  createMentionsPlugin,
  createWorkspaceFileCache,
  describeHint,
  describePosition,
  extractSystemSummary,
  isCollaborationCandidate,
  isIgnoredWorkspaceDir,
  normalizeWorkspaceRelPath,
  posixBasename,
  rankWorkspaceFiles,
  renderProfileCatalogSection,
  scanWorkspaceFiles,
  toCatalogEntry,
  toWorkspaceFileCompletionItem,
  truncateCodePoints,
  workspaceFileIcon,
} from '../src/mentions.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { MemoryDocStore, MemoryKvStore, makeConversationSummary } from './helpers/plugin-test-env.js'

const makeConversation = (id: number, over: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id, ...over })

const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' as const } })

interface TurnLike {
  conversation: ConversationSummary
  sections: Array<{ id: string; text: string }>
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  inputs: unknown[]
  messages: Array<Record<string, unknown>>
}

const makeTurn = (over: Partial<TurnLike> = {}): TurnLike => ({
  conversation: makeConversation(1),
  sections: [],
  tools: [tool('subagent')],
  inputs: [],
  messages: [],
  ...over,
})

const sectionsOf = (result: { action: string; value?: unknown }, turn: TurnLike): Array<{ id: string; text: string }> =>
  result.action === 'transform' ? (result.value as TurnLike).sections : turn.sections

const dispatchToolsOf = (host: PluginHost) =>
  host.listTools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> }))

interface ControlledBackend extends PluginHostBackend {
  conversations: Map<number, ConversationSummary>
  notifications: Array<{ title: string; body: string; level: string }>
}

class MemorySessionDocStore {
  readonly store = new Map<string, string>()
  get(_p: string, name: string, cid: number): string | undefined { return this.store.get(`${name}\0${cid}`) }
  put(_p: string, name: string, cid: number, v: string): void { this.store.set(`${name}\0${cid}`, v) }
  delete(_p: string, name: string, cid: number): void { this.store.delete(`${name}\0${cid}`) }
  deletePlugin(_p: string): void {}
  listConversationIds(): number[] { return [] }
  async flush(): Promise<void> {}
}

type BackendOpts = {
  onlineNodes?: Set<string>
  executionEnvImpl?: (nodeId: string, cwd: string) => ExecutionEnv
  scanNodeTreeImpl?: (nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal) => Promise<EnvScanTreeResult>
  redact?: (text: string) => string
}

function makeControlledBackend(options: BackendOpts = {}): ControlledBackend {
  const fabric = createEnvFabric({})
  const conversations = new Map<number, ConversationSummary>([[1, makeConversation(1)]])
  const notifications: Array<{ title: string; body: string; level: string }> = []
  return {
    ...createPluginHostBackendFixture(),
    ...(options.redact !== undefined ? { redact: options.redact } : {}),
    conversations,
    notifications,
    nodeIpc: {
      isOnline: (nodeId) => (nodeId === 'local' ? true : options.onlineNodes !== undefined ? options.onlineNodes.has(nodeId) : fabric.execution.isOnline(nodeId)),
    },
    executionEnv: (nodeId, cwd) => (options.executionEnvImpl ? options.executionEnvImpl(nodeId, cwd) : fabric.execution.envFor(nodeId, cwd)),
    scanNodeTree: (nodeId, rootPath, opts, signal) =>
      options.scanNodeTreeImpl ? options.scanNodeTreeImpl(nodeId, rootPath, opts, signal) : fabric.execution.scanTree(nodeId, rootPath, opts, signal),
    async createConversation(init) {
      const id = Math.max(0, ...conversations.keys()) + 1
      const summary = makeConversation(id, {
        title: init.title ?? 'new',
        profileId: init.profileId ?? 'assistant',
        ...(init.parentConversationId !== undefined ? { parentConversationId: init.parentConversationId } : {}),
      })
      conversations.set(id, summary)
      return summary
    },
    listConversations: () => [...conversations.values()],
    getConversation(id) {
      const found = conversations.get(id)
      if (!found) throw new HelmxError('not_found', `会话不存在：${id}`, 404, { conversationId: id })
      return found
    },
    async updateConversation(id, patch) {
      const found = conversations.get(id)
      if (!found) throw new HelmxError('not_found', `会话不存在：${id}`, 404)
      const next = { ...found, ...patch }
      conversations.set(id, next)
      return next
    },
    onEvent: () => () => {},
    emitEvent(type: string, payload: unknown) {
      if (type === 'notification') notifications.push(payload as { title: string; body: string; level: string })
    },
  }
}

const makeManagedPlugin = (id: string): PluginDefinition => ({ id, name: `managed ${id}`, definePlugin() {} })

function makeToolStripperPlugin(names: string[]): PluginDefinition {
  const strip = new Set(names)
  return {
    id: 'test:tool-stripper',
    name: 'tool stripper',
    definePlugin(ctx) {
      ctx.hook.onBeforeTurn((turn) => ({
        action: 'transform',
        value: { ...turn, tools: turn.tools.filter((t) => !strip.has(t.name)) },
      }))
    },
  }
}

interface Env {
  dataDir: string
  host: PluginHost
  backend: ControlledBackend
  profiles: ProfileService
  close(): Promise<void>
}

async function makeEnv(extraPlugins: PluginDefinition[] = [], withSessionDocs = false, backendOpts?: BackendOpts): Promise<Env> {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-profile-collab-'))
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  const backend = Object.assign(
    makeControlledBackend(backendOpts),
    createProfileFileHost(dataDir, profiles),
    backendOpts?.redact !== undefined ? { redact: backendOpts.redact } : {},
  )
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend,
    docs: new MemoryDocStore(),
    kv: new MemoryKvStore(),
    ...(withSessionDocs ? { sessionDocs: new MemorySessionDocStore() } : {}),
  })
  await host.register(createMentionsPlugin(), { enabled: true })
  for (const plugin of extraPlugins) await host.register(plugin, { enabled: true })
  return {
    dataDir,
    host,
    backend,
    profiles,
    async close() {
      await host.dispose().catch(() => {})
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

async function seedProfile(profiles: ProfileService, dataDir: string, input: Partial<Profile> & { id: string }, systemMd?: string): Promise<void> {
  await profiles.save({ tags: [], ...input } as never)
  if (systemMd !== undefined) writeFileSync(join(dataDir, 'profiles', input.id, 'SYSTEM.md'), systemMd)
}

async function assertHelmxReject(fn: () => Promise<unknown>, code: string, status?: number, msg?: string): Promise<void> {
  await assert.rejects(
    fn,
    (err: unknown) => err instanceof HelmxError && err.code === code && (status === undefined || err.status === status),
    msg,
  )
}

// ---------------------------------------------------------------------------
// 纯函数：SYSTEM.md 摘要提取、目录排除规则与渲染
// ---------------------------------------------------------------------------

test('extractSystemSummary 与 truncateCodePoints：跳过非正文块、无正文返回 undefined、100 码点截断', () => {
  const frontmatterMd = [
    '---', 'name: 秘密元数据', 'secret: 不应出现在摘要', '---',
    '# 角色标题', '',
    '数据库迁移专家，专注 PostgreSQL 与大数据量表结构演进。',
    '第二行同段落也会折叠。', '', '后续段落不取。',
  ].join('\n')
  const summary = extractSystemSummary(frontmatterMd)
  assert.equal(summary, '数据库迁移专家，专注 PostgreSQL 与大数据量表结构演进。 第二行同段落也会折叠。')
  assert.ok(!summary!.includes('秘密元数据') && !summary!.includes('角色标题'))

  const fencedMd = [
    '```yaml', '# 代码内的伪标题', 'db: config', '```',
    '- 列表项不是自然段', '> 引用行也不是', '<div>html 标签行跳过</div>', '| 表格 | 行 |',
    '真正的自然段在这里。',
  ].join('\n')
  assert.equal(extractSystemSummary(fencedMd), '真正的自然段在这里。')

  for (const empty of ['# 只有标题\n\n---\nfrontmatter 未闭合也安全', '', '   \n\n', '```\nall code\n```']) {
    assert.equal(extractSystemSummary(empty), undefined)
  }

  const longSummary = extractSystemSummary('首段 ' + '字'.repeat(200))!
  assert.ok([...longSummary].length <= PROFILE_SUMMARY_MAX_CODEPOINTS && longSummary.endsWith('…'))
  assert.equal([...truncateCodePoints('😀'.repeat(150), 10)].length, 10)
  assert.equal(truncateCodePoints('short', 100), 'short')
})

test('isCollaborationCandidate / describePosition / renderProfileCatalogSection 纯函数契约', () => {
  const base = { id: 'coder', name: 'Coder' } as Profile
  const cases: Array<[Profile, Set<string>, boolean, string]> = [
    [{ ...base, id: 'assistant' }, new Set(), false, '排除自身'],
    [{ ...base, managedByPlugin: 'ext:managed-plugin' }, new Set(), false, '托管插件未启用'],
    [{ ...base, managedByPlugin: 'ext:managed-plugin' }, new Set(['ext:managed-plugin']), true, '托管插件已启用'],
    [base, new Set(), true, '普通 Profile 通过'],
  ]
  for (const [profile, active, expected, label] of cases) {
    assert.equal(isCollaborationCandidate(profile, 'assistant', active), expected, label)
  }

  assert.equal(describePosition(toCatalogEntry(base)), undefined, '无显式配置 → 继承')
  const pinned = toCatalogEntry({ id: 'ops', name: 'Ops', nodeId: 'node-a', cwd: '/top/cwd' } as Profile)
  assert.equal(pinned.cwd, '/top/cwd')
  assert.equal(describePosition(pinned), 'node-a · /top/cwd')

  const nodeOnly = toCatalogEntry({ id: 'n', name: 'N', nodeId: 'node-b' } as Profile)
  assert.equal(describePosition(nodeOnly), 'node-b · 继承当前会话目录')
  assert.ok(describeHint({ ...nodeOnly, summary: undefined }).includes('node-b'))
  assert.ok(describeHint({ id: 'p', name: 'P', summary: undefined }).includes('继承当前会话节点与目录'))

  const section = renderProfileCatalogSection(
    [
      { id: 'coder', name: 'C&A<>"', summary: '专&注<迁移>' },
      { id: 'ops', name: 'Ops', nodeId: 'node-a', cwd: '/ws' },
    ],
    { dispatchToolNames: ['subagent'] },
  )
  for (const expected of [
    'id="coder" name="C&amp;A&lt;&gt;&quot;"',
    '专&amp;注&lt;迁移&gt;',
    'at="node-a · /ws"',
    '不自动读取对方 SYSTEM/MEMORY 全文',
    '当前会话有权使用的产物',
    '没有自动文件同步',
  ]) {
    assert.ok(section.includes(expected), `应包含：${expected}`)
  }
  assert.ok(!/\p{Extended_Pictographic}/u.test(section), '无 Emoji')
  assert.ok(renderProfileCatalogSection([{ id: 'x', name: 'X' }], { dispatchToolNames: [] }).includes('本回合无派工工具'))
})

// ---------------------------------------------------------------------------
// 集成：before_turn 目录注入
// ---------------------------------------------------------------------------

test('before_turn：顶层与子会话注入 mentions.catalog、实时重读、工具剥离与 workflow 启停联动', async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' }, '# Coder\n\n擅长重构与测试。')
    const turn = makeTurn({ tools: [tool('subagent'), tool('SubagentWorkflow')] })
    const result = await env.host.runHook('before_turn', turn as never)
    assert.equal(result.action, 'transform')
    const catalog = sectionsOf(result, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalog && catalog.text.includes('id="coder"') && catalog.text.includes('擅长重构与测试') && !catalog.text.includes('id="assistant"'))

    // 增删改实时生效
    await env.profiles.delete('coder')
    await seedProfile(env.profiles, env.dataDir, { id: 'ops', name: '运维' }, '# Ops\n外部执行。')
    const again = await env.host.runHook('before_turn', { ...turn, sections: [] } as never)
    const againCatalog = sectionsOf(again, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(againCatalog && againCatalog.text.includes('id="ops"') && !againCatalog.text.includes('id="coder"'))

    // 子会话（fork/worker 类）有工具同样注入
    const subTurn = makeTurn({ conversation: makeConversation(2, { parentConversationId: 1 }) })
    const sub = await env.host.runHook('before_turn', subTurn as never)
    assert.ok(sectionsOf(sub, subTurn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))

    // 工具被剥离后不注入
    const stripperEnv = await makeEnv([createWorkflowPlugin(), makeToolStripperPlugin(['subagent', 'SubagentWorkflow'])], true)
    try {
      const stripped = await stripperEnv.host.runHook('before_turn', turn as never)
      assert.ok(!sectionsOf(stripped, turn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))
    } finally {
      await stripperEnv.close()
    }

    // workflow 停用 / 重新启用即时联动
    await env.host.disable('builtin:workflow')
    const noWfTurn = makeTurn({ tools: dispatchToolsOf(env.host) })
    assert.ok(!sectionsOf(await env.host.runHook('before_turn', noWfTurn as never), noWfTurn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))

    await env.host.enable('builtin:workflow')
    const reWfTurn = makeTurn({ tools: dispatchToolsOf(env.host) })
    assert.ok(sectionsOf(await env.host.runHook('before_turn', reWfTurn as never), reWfTurn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))
  } finally {
    await env.close()
  }
})

test('before_turn：托管插件停用隐藏其 Profile；保留既有段落并清理陈旧 mentions.catalog', async () => {
  const env = await makeEnv([makeManagedPlugin('test:rt'), createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'custom-worker', name: '托管插件工人', managedByPlugin: 'test:rt' })
    const turn = makeTurn({ sections: [{ id: 'profile.system', text: '# Assistant' }] })
    const first = await env.host.runHook('before_turn', turn as never)
    const firstSections = sectionsOf(first, turn)
    const ids = firstSections.map((s) => s.id)
    assert.ok(ids.includes('profile.system') && ids.includes(MENTIONS_CATALOG_SECTION_ID))
    assert.ok(ids.indexOf('profile.system') < ids.indexOf(MENTIONS_CATALOG_SECTION_ID))
    assert.ok(firstSections.find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)!.text.includes('id="custom-worker"'))

    await env.host.disable('test:rt')
    const after = await env.host.runHook('before_turn', makeTurn() as never)
    const afterCatalog = sectionsOf(after, makeTurn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(afterCatalog === undefined || !afterCatalog.text.includes('custom-worker'))

    // 携带陈旧 mentions.catalog 但无派工工具时剥离陈旧节
    const staleTurn = makeTurn({
      sections: [{ id: 'profile.system', text: '# Assistant' }, { id: MENTIONS_CATALOG_SECTION_ID, text: 'stale' }],
      tools: [],
    })
    assert.deepEqual(sectionsOf(await env.host.runHook('before_turn', staleTurn as never), staleTurn).map((s) => s.id), ['profile.system'])
  } finally {
    await env.close()
  }
})

test('before_turn：候选 SYSTEM 缺失不告警不伪造；IO 错误显式上抛（不吞）', async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码' })
    const systemPath = join(env.dataDir, 'profiles', 'coder', 'SYSTEM.md')
    unlinkSync(systemPath)

    const turn = makeTurn()
    const catalog = sectionsOf(await env.host.runHook('before_turn', turn as never), turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalog && /<profile id="coder" name="编码" mention="@coder"( at="[^"]*")?><\/profile>/.test(catalog.text))
    assert.equal(env.backend.notifications.length, 0)

    // 用目录冒充 SYSTEM.md 触发全平台 EISDIR，必须显式失败
    mkdirSync(systemPath)
    await assertHelmxReject(() => env.host.runHook('before_turn', makeTurn() as never), 'hook_execution_failed', undefined, 'IO 错误必须显式失败')
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 动作契约：list_mentionable 与 composerCompleter 生命周期
// ---------------------------------------------------------------------------

test('list_mentionable：上下文身份、Workflow 启停、待命 profileId、schema/query 过滤与幂等性', async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' }, '# C\n数据库迁移专家。')
    await seedProfile(env.profiles, env.dataDir, { id: 'reviewer', name: '评审' }, '# R\n代码评审。')
    env.backend.conversations.set(2, makeConversation(2, { profileId: 'coder', parentConversationId: 1 }))

    const manifest = env.host.listActions().find((a) => a.pluginId === MENTIONS_PLUGIN_ID && a.id === 'list_mentionable')
    assert.ok(manifest && manifest.idempotent === true)

    // 上下文优先于 input.conversationId / input.profileId，且 CLI --current 空 input 合法
    const byCtx = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '', conversationId: 999, profileId: 'coder' }, { conversationId: 1 })) as {
      items: Array<{ id: string; label: string; insertText: string; hint: string; icon: string }>
    }
    assert.equal(byCtx.items.length, 2)
    assert.ok(!byCtx.items.some((i) => i.id === 'assistant'))
    const coder = byCtx.items.find((i) => i.id === 'coder')!
    assert.equal(coder.label, '@coder · 编码专家')
    assert.equal(coder.insertText, '@coder ')
    assert.equal(coder.icon, 'bot')
    assert.ok(coder.hint.includes('数据库迁移专家') && coder.hint.includes('继承当前会话节点与目录'))

    const cliForm = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', {}, { conversationId: 1 })) as { items: Array<{ id: string }> }
    assert.deepEqual(cliForm.items.map((i) => i.id).sort(), ['coder', 'reviewer'])

    // query 过滤与零结果
    const filtered = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '迁移' }, { conversationId: 1 })) as { items: Array<{ id: string }> }
    assert.deepEqual(filtered.items.map((i) => i.id), ['coder'])
    const none = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '不存在的词' }, { conversationId: 1 })) as { items: unknown[] }
    assert.equal(none.items.length, 0)

    // Workflow 启停实时联动
    await env.host.disable('builtin:workflow')
    assert.equal(((await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as { items: unknown[] }).items.length, 0)
    await env.host.enable('builtin:workflow')
    assert.ok(((await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as { items: Array<{ id: string }> }).items.some((i) => i.id === 'coder'))

    // 无上下文显式 conversationId（含子会话）与待命 profileId
    const subCtx = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { conversationId: 2 })) as { items: Array<{ id: string }> }
    assert.ok(subCtx.items.length > 0 && !subCtx.items.some((i) => i.id === 'coder'))

    const standby = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '', profileId: 'coder' })) as { items: Array<{ id: string }> }
    assert.deepEqual(standby.items.map((i) => i.id).sort(), ['assistant', 'reviewer'])
    const standbyFiltered = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: 'rev', profileId: 'coder' })) as { items: Array<{ id: string; insertText: string }> }
    assert.deepEqual(standbyFiltered.items.map((i) => i.id), ['reviewer'])
    assert.equal(standbyFiltered.items[0]!.insertText, '@reviewer ')

    // 错误输入矩阵
    await assertHelmxReject(() => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { conversationId: 404 }), 'not_found')
    await assertHelmxReject(() => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { profileId: 'ghost' }), 'not_found')
    await assertHelmxReject(() => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', {}), 'validation_error')
    assert.equal(env.backend.notifications.length, 0)
  } finally {
    await env.close()
  }
})

test('composerCompleter：@ 与 # 触发 action 源声明进入 listUi，停用后完整移除，重启用恢复', async () => {
  const env = await makeEnv()
  try {
    type CompleterSpecLike = { id: string; label: { en: string; 'zh-CN': string }; trigger: string; source: { kind: string; actionId: string }; priority?: number }
    const specs = env.host.listUi().filter((u) => u.surface === 'composer.completer' && u.pluginId === MENTIONS_PLUGIN_ID).map((c) => c.spec as CompleterSpecLike)
    assert.equal(specs.length, 3)

    const roleSpec = specs.find((s) => s.id === MENTIONS_COMPLETER_ID)
    assert.ok(roleSpec && roleSpec.trigger === '@' && roleSpec.source.kind === 'action' && roleSpec.source.actionId === 'list_mentionable' && roleSpec.priority === 100)

    const filesSpec = specs.find((s) => s.id === WORKSPACE_FILES_COMPLETER_ID)
    assert.ok(filesSpec && filesSpec.trigger === '@' && filesSpec.source.kind === 'action' && filesSpec.source.actionId === 'list_workspace_files' && filesSpec.priority === 60)
    assert.deepEqual(filesSpec.label, { en: 'Workspace Files', 'zh-CN': '工作区文件' })

    const convSpec = specs.find((s) => s.id === CONVERSATION_MENTIONS_COMPLETER_ID)
    assert.ok(convSpec && convSpec.trigger === '#' && convSpec.source.kind === 'action' && convSpec.source.actionId === 'list_conversations' && convSpec.priority === 100)
    assert.deepEqual(convSpec.label, { en: 'Conversations', 'zh-CN': '引用会话' })

    const listAll = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID,
      'list_conversations',
      { query: '' },
      { conversationId: 1 },
    )) as { items: Array<{ id: string; insertText: string; reference: { provider: string; id: string; target: string } }> }
    assert.ok(listAll.items.every((item) => item.id !== '1'))
    if (listAll.items.length > 0) {
      assert.equal(listAll.items[0]!.insertText, '')
      assert.equal(listAll.items[0]!.reference.provider, 'core:conversation')
      assert.equal(listAll.items[0]!.reference.target, `conversation:${listAll.items[0]!.id}`)
    }

    await env.host.disable(MENTIONS_PLUGIN_ID)
    assert.deepEqual(env.host.listUi().filter((u) => u.pluginId === MENTIONS_PLUGIN_ID), [])
    assert.equal(env.host.listActions().some((a) => a.pluginId === MENTIONS_PLUGIN_ID), false)

    await env.host.enable(MENTIONS_PLUGIN_ID)
    assert.equal(env.host.listUi().filter((u) => u.surface === 'composer.completer' && u.pluginId === MENTIONS_PLUGIN_ID).length, 3)
  } finally {
    await env.close()
  }
})

test('failed-while-enabled 插件：托管 Profile 与派工能力均不得视为 active', async () => {
  const basePlugin: PluginDefinition = { id: 'dep:base', name: 'Base', definePlugin() {} }
  const managedDep: PluginDefinition = { id: 'ext:managed-dep', name: 'Managed Dep', dependencies: ['dep:base'], definePlugin() {} }
  const env = await makeEnv([basePlugin, managedDep, createWorkflowPlugin()], true)
  try {
    await env.backend.skills.ensureSkill(
      { id: 'dep-skill', skillMd: '---\nname: dep-skill\ndescription: managed by ext:managed-dep\nmanagedByPlugin: ext:managed-dep\n---\n# Dep Skill\nBody', references: {} },
      'ext:managed-dep',
    )
    await seedProfile(env.profiles, env.dataDir, { id: 'dep-bot', name: '依赖机器人', managedByPlugin: 'ext:managed-dep' }, '# DepBot\n负责专项分析。')
    await seedProfile(env.profiles, env.dataDir, { id: 'plain-coder', name: '普通编码' }, '# Coder\n日常开发。')

    const turn = () => makeTurn({ tools: [tool('subagent'), tool('SubagentWorkflow')] })
    const beforeFail = await env.host.runHook('before_turn', turn() as never)
    assert.ok(sectionsOf(beforeFail, turn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)?.text.includes('id="dep-bot"'))

    // 强停依赖 → ext:managed-dep 落入 enabled=true, status='failed'
    await env.host.disable('dep:base', { force: true })
    const depSummary = env.host.list().find((p) => p.id === 'ext:managed-dep')
    assert.equal(depSummary?.enabled, true)
    assert.equal(depSummary?.status, 'failed')

    const afterFail = await env.host.runHook('before_turn', turn() as never)
    const catalogAfter = sectionsOf(afterFail, turn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(!(catalogAfter?.text.includes('id="dep-bot"') ?? false) && catalogAfter?.text.includes('id="plain-coder"'))

    const mentionable = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as { items: Array<{ id: string }> }
    assert.deepEqual(mentionable.items.map((i) => i.id), ['plain-coder'])

    // 派工插件为 enabled=true, status='failed' 时不暴露协作目录
    const origList = env.host.list.bind(env.host)
    env.host.list = () =>
      origList().map((p) =>
        p.id === 'builtin:workflow'
          ? { ...p, enabled: true, status: 'failed' as const, error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' as const }, tools: ['subagent', 'SubagentWorkflow'] }
          : p,
      )
    assert.deepEqual(((await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as { items: unknown[] }).items, [])
    assert.equal(sectionsOf(await env.host.runHook('before_turn', turn() as never), turn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID), undefined)
  } finally {
    await env.close()
  }
})

test.each([
  { pluginId: 'test:swarm-dispatch', toolName: 'swarm_dispatch_worker', profileId: 'reviewer', profileName: '评审专家', summary: '# Reviewer\n负责代码评审。', expectProfileIdHint: true },
  { pluginId: 'ext:custom-dispatcher', toolName: 'custom_delegate_task', profileId: 'analyst', profileName: '分析专家', summary: '# Analyst\n数据分析。', expectProfileIdHint: false },
])('before_turn 与 list_mentionable：helmx.dispatch-tools 提供方 $pluginId 解锁协作目录，停用即收回', async ({ pluginId, toolName, profileId, profileName, summary, expectProfileIdHint }) => {
  const provider: PluginDefinition = {
    id: pluginId,
    name: pluginId,
    definePlugin(ctx) {
      ctx.tool({ name: toolName, description: toolName, inputSchema: { type: 'object', properties: {} }, execute: () => ({ ok: true }) })
      ctx.provide('helmx.dispatch-tools', { toolNames: [toolName] })
    },
  }
  const env = await makeEnv([provider], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: profileId, name: profileName }, summary)
    const turn = makeTurn({ tools: [tool(toolName)] })
    const catalog = sectionsOf(await env.host.runHook('before_turn', turn as never), turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalog && catalog.text.includes(`id="${profileId}"`) && catalog.text.includes(toolName))
    if (expectProfileIdHint) assert.ok(catalog.text.includes('profileId'))

    const mentionable = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as { items: Array<{ id: string }> }
    assert.deepEqual(mentionable.items.map((i) => i.id), [profileId])

    await env.host.disable(pluginId)
    assert.equal(sectionsOf(await env.host.runHook('before_turn', makeTurn({ tools: [] }) as never), makeTurn({ tools: [] })).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID), undefined)
    assert.deepEqual(((await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as { items: unknown[] }).items, [])
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// Workspace Local File `@` completion: pure helpers, cache & action
// ---------------------------------------------------------------------------

test('workspace-files 纯函数与缓存：路径规范化、图标判定、忽略目录、排序与 TTL/LRU 淘汰', () => {
  assert.equal(normalizeWorkspaceRelPath('src\\mentions\\catalog.ts'), 'src/mentions/catalog.ts')
  assert.equal(normalizeWorkspaceRelPath('/packages//plugins/src/mentions.ts'), 'packages/plugins/src/mentions.ts')
  assert.equal(posixBasename('packages/plugins/src/mentions.ts'), 'mentions.ts')
  assert.equal(posixBasename('README.md'), 'README.md')

  for (const [p, icon] of [
    ['README.md', 'file-text'], ['docs/guide.mdx', 'file-text'], ['notes/todo.txt', 'file-text'],
    ['docs/api.RST', 'file-text'], ['packages/plugins/src/mentions.ts', 'file-code'], ['Makefile', 'file-code'],
  ] as const) {
    assert.equal(workspaceFileIcon(p), icon)
  }

  for (const dir of ['.git', 'node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__', '.next', 'coverage', '.turbo', '.helmx-worktrees', '.vscode', '.hidden-cache']) {
    assert.equal(isIgnoredWorkspaceDir(dir), true, `应忽略目录：${dir}`)
  }
  assert.ok(IGNORED_WORKSPACE_DIRS.has('node_modules'))
  assert.equal(isIgnoredWorkspaceDir('src'), false)
  assert.equal(isIgnoredWorkspaceDir('packages'), false)

  const emptyRanked = rankWorkspaceFiles(['pnpm-lock.yaml', '.gitignore', 'a/b/c/deep.ts', 'src/index.ts', 'package.json', 'README.md', 'AGENTS.md'], '')
  assert.deepEqual(emptyRanked.slice(0, 4), ['AGENTS.md', 'README.md', 'package.json', 'src/index.ts'])
  assert.ok(emptyRanked.indexOf('src/index.ts') < emptyRanked.indexOf('pnpm-lock.yaml'))
  assert.ok(emptyRanked.indexOf('src/index.ts') < emptyRanked.indexOf('.gitignore'))

  const manyFiles = Array.from({ length: 60 }, (_, i) => `src/file-${String(i).padStart(2, '0')}.ts`)
  assert.equal(rankWorkspaceFiles(manyFiles, '').length, 30)
  assert.equal(rankWorkspaceFiles(manyFiles, 'file').length, 30)

  assert.deepEqual(
    rankWorkspaceFiles(['packages/mentions/src/catalog.ts', 'packages/plugins/src/my-mentions.ts', 'packages/plugins/test/mentions-plugin.test.ts', 'packages/plugins/src/mentions.ts'], 'mentions'),
    ['packages/plugins/src/mentions.ts', 'packages/plugins/test/mentions-plugin.test.ts', 'packages/plugins/src/my-mentions.ts', 'packages/mentions/src/catalog.ts'],
  )
  assert.deepEqual(rankWorkspaceFiles(['packages/plugins/src/mentions.ts.bak', 'packages/plugins/src/mentions.ts'], 'MENTIONS.TS'), ['packages/plugins/src/mentions.ts', 'packages/plugins/src/mentions.ts.bak'])
  assert.deepEqual(
    rankWorkspaceFiles(['packages/plugins/src/mentions/catalog.ts', 'packages/plugins/catalog/other.ts', 'docs/plugins/mentions.md'], 'PLUGINS catalog'),
    ['packages/plugins/src/mentions/catalog.ts', 'packages/plugins/catalog/other.ts'],
  )

  assert.deepEqual(toWorkspaceFileCompletionItem('docs\\plugins\\mentions.md'), {
    id: 'docs/plugins/mentions.md',
    label: 'mentions.md',
    insertText: '',
    hint: 'docs/plugins/mentions.md',
    icon: 'file-text',
    reference: { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'docs/plugins/mentions.md', label: 'mentions.md', hint: 'docs/plugins/mentions.md', icon: 'file-text' },
  })

  // 缓存 TTL 与容量淘汰
  let clock = 1000
  const cache = createWorkspaceFileCache({ ttlMs: 3000, maxEntries: 2, now: () => clock })
  cache.set('local', '/a', ['README.md'])
  clock = 3999
  assert.deepEqual(cache.get('local', '/a'), ['README.md'])
  clock = 4000
  assert.equal(cache.get('local', '/a'), undefined)
  cache.set('local', '/a', ['a.ts'])
  cache.set('local', '/b', ['b.ts'])
  cache.set('local', '/c', ['c.ts'])
  assert.equal(cache.get('local', '/a'), undefined)
  assert.deepEqual(cache.get('local', '/b'), ['b.ts'])
  assert.deepEqual(cache.get('local', '/c'), ['c.ts'])
  cache.clear()
  assert.equal(cache.get('local', '/b'), undefined)
})

test('list_workspace_files：本地真实目录扫描、忽略目录、短缓存、上下文解析优先级与 maxFiles 上限', async () => {
  const workspaceA = mkdtempSync(join(tmpdir(), 'helmx-mentions-ws-a-'))
  const workspaceB = mkdtempSync(join(tmpdir(), 'helmx-mentions-ws-b-'))
  try {
    for (const rel of ['src/mentions', 'docs']) mkdirSync(join(workspaceA, rel), { recursive: true })
    writeFileSync(join(workspaceA, 'README.md'), '# Repo\n')
    writeFileSync(join(workspaceA, 'package.json'), '{}\n')
    writeFileSync(join(workspaceA, 'src', 'mentions.ts'), 'export {}\n')
    writeFileSync(join(workspaceA, 'src', 'mentions', 'catalog.ts'), 'export {}\n')
    writeFileSync(join(workspaceA, 'docs', 'guide.mdx'), '# Guide\n')

    for (const [dir, file] of [
      ['.git', 'HEAD'], ['node_modules/pkg', 'index.js'], ['dist', 'bundle.js'], ['build', 'out.js'],
      ['target', 'app'], ['vendor', 'lib.go'], ['__pycache__', 'mod.pyc'], ['.next', 'cache.json'],
      ['coverage', 'lcov.info'], ['.turbo', 'state.json'], ['.helmx-worktrees/wt1', 'ignored.ts'], ['.hidden-dir', 'secret.txt'],
    ] as const) {
      mkdirSync(join(workspaceA, dir), { recursive: true })
      writeFileSync(join(workspaceA, dir, file), '')
    }
    symlinkSync(join(workspaceA, 'README.md'), join(workspaceA, 'linked-readme.md'))
    writeFileSync(join(workspaceB, 'only-in-b.ts'), 'export const b = 1\n')

    const fabric = createEnvFabric({})
    let scanCalls = 0
    const env = await makeEnv([], false, {
      scanNodeTreeImpl: (nodeId, rootPath, opts, signal) => {
        scanCalls += 1
        return fabric.execution.scanTree(nodeId, rootPath, opts, signal)
      },
    })
    try {
      env.backend.conversations.set(1, makeConversation(1, { nodeId: 'local', cwd: workspaceA }))
      env.backend.conversations.set(2, makeConversation(2, { nodeId: 'local', cwd: workspaceB }))
      await seedProfile(env.profiles, env.dataDir, { id: 'standby-no-cwd', name: '无目录待命角色' })
      await seedProfile(env.profiles, env.dataDir, { id: 'standby-with-cwd', name: '绑定目录角色', cwd: workspaceB })

      const manifest = env.host.listActions().find((a) => a.pluginId === MENTIONS_PLUGIN_ID && a.id === 'list_workspace_files')
      assert.ok(manifest && manifest.visibility === 'public' && manifest.idempotent === true)
      assert.equal(env.host.listTools().some((t) => t.name.includes('list_workspace_files')), false)

      const resA = (await env.host.invokeAction(
        MENTIONS_PLUGIN_ID, 'list_workspace_files', { query: '', conversationId: 2, profileId: 'standby-with-cwd' }, { conversationId: 1 },
      )) as { items: Array<{ id: string; label: string; insertText: string; hint: string; icon: string; reference: { provider: string; id: string; label: string; hint: string; icon: string } }> }
      assert.deepEqual(resA.items.map((i) => i.id), ['README.md', 'package.json', 'docs/guide.mdx', 'src/mentions.ts', 'src/mentions/catalog.ts'])
      assert.equal(scanCalls, 1)
      assert.deepEqual(resA.items[0], toWorkspaceFileCompletionItem('README.md'))
      const mentionsTs = resA.items.find((i) => i.id === 'src/mentions.ts')!
      assert.equal(mentionsTs.icon, 'file-code')
      assert.equal(mentionsTs.reference.icon, 'file-code')
      assert.equal(mentionsTs.reference.provider, CORE_WORKSPACE_REF_PROVIDER)

      // 3s 缓存复用
      const queried = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { query: 'mentions' }, { conversationId: 1 })) as { items: Array<{ id: string }> }
      assert.deepEqual(queried.items.map((i) => i.id), ['src/mentions.ts', 'src/mentions/catalog.ts'])
      assert.equal(scanCalls, 1)

      // 无 context 时按 conversationId / profileId 解析，非法报错
      assert.deepEqual(((await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { conversationId: 2 })) as { items: Array<{ id: string }> }).items.map((i) => i.id), ['only-in-b.ts'])
      assert.deepEqual(((await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { profileId: 'standby-no-cwd' })) as { items: unknown[] }).items, [])
      assert.deepEqual(((await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { profileId: 'standby-with-cwd' })) as { items: Array<{ id: string }> }).items.map((i) => i.id), ['only-in-b.ts'])

      await assertHelmxReject(() => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { profileId: 'no-such-profile' }), 'not_found', 404)
      await assertHelmxReject(() => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { conversationId: 9999 }), 'not_found', 404)
      await assertHelmxReject(() => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}), 'validation_error', 400)

      const capped = await scanWorkspaceFiles((n, r, o, s) => fabric.execution.scanTree(n, r, o, s), 'local', workspaceA, { maxFiles: 2 })
      assert.deepEqual(capped, ['README.md', 'package.json'])
    } finally {
      await env.close()
    }
  } finally {
    rmSync(workspaceA, { recursive: true, force: true })
    rmSync(workspaceB, { recursive: true, force: true })
  }
})

test('list_workspace_files：远端节点诚实性（离线报 409 node_offline、缺能力脱敏保留 501 node_capability_unsupported；在线支持 Windows 路径规范化）', async () => {
  const marker = 'TOP-SENSITIVE-VALUE-9911'
  const scanCalls: Array<{ nodeId: string; cwd: string }> = []
  const upstreamWithSecret = new HelmxError(
    'node_capability_unsupported',
    `node remote-legacy-cause daemon does not support envScanTree (token=${marker})`,
    501,
    {
      nodeId: 'spoofed-node',
      capability: 'envScanTree',
      cause: `token=${marker}`,
      extraLeak: marker,
    },
  )
  const env = await makeEnv([], false, {
    onlineNodes: new Set(['remote-win', 'remote-legacy', 'remote-legacy-cause']),
    redact: (text) => text.replaceAll(marker, '[REDACTED]'),
    scanNodeTreeImpl: async (nodeId, rootPath) => {
      if (nodeId === 'remote-legacy') {
        throw new HelmxError('node_capability_unsupported', `node ${nodeId} daemon does not support envScanTree`, 501, {
          nodeId,
          capability: 'envScanTree',
        })
      }
      if (nodeId === 'remote-legacy-cause') {
        throw upstreamWithSecret
      }
      scanCalls.push({ nodeId, cwd: rootPath })
      return { entries: [{ relPath: 'README.md', size: 10, mtimeMs: 1 }, { relPath: 'src/main.ts', size: 20, mtimeMs: 1 }], truncated: false }
    },
  })
  try {
    env.backend.conversations.set(10, makeConversation(10, { nodeId: 'remote-offline', cwd: '/srv/project' }))
    env.backend.conversations.set(11, makeConversation(11, { nodeId: 'remote-win', cwd: 'C:\\repo\\app' }))
    env.backend.conversations.set(12, makeConversation(12, { nodeId: 'remote-legacy', cwd: '/srv/legacy' }))
    env.backend.conversations.set(13, makeConversation(13, { nodeId: 'remote-legacy-cause', cwd: '/srv/legacy-cause' }))
    await seedProfile(env.profiles, env.dataDir, { id: 'remote-standby', name: '远端待命', nodeId: 'remote-offline', cwd: '/srv/project' })

    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}, { conversationId: 10 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409 && (err.details as { nodeId?: string } | undefined)?.nodeId === 'remote-offline',
    )
    await assertHelmxReject(() => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { profileId: 'remote-standby' }), 'node_offline', 409)
    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}, { conversationId: 12 }),
      (err: unknown) => {
        assert.ok(err instanceof HelmxError)
        assert.equal(err.code, 'node_capability_unsupported')
        assert.equal(err.status, 501)
        assert.deepEqual(err.details, { nodeId: 'remote-legacy', capability: 'envScanTree' })
        return true
      },
    )
    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}, { conversationId: 13 }),
      (err: unknown) => {
        assert.ok(err instanceof HelmxError)
        assert.notEqual(err, upstreamWithSecret, '不得把未脱敏的原始 501 错误对象直接透传给进程内调用者')
        assert.equal(err.code, 'node_capability_unsupported')
        assert.equal(err.status, 501)
        assert.equal(err.message.includes(marker), false, '501 message 不得泄漏机密原文')
        assert.ok(err.message.includes('[REDACTED]'))
        assert.deepEqual(err.details, {
          nodeId: 'remote-legacy-cause',
          capability: 'envScanTree',
          cause: 'token=[REDACTED]',
        })
        return true
      },
    )
    assert.equal(scanCalls.length, 0)

    const online = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}, { conversationId: 11 })) as {
      items: Array<{ id: string; label: string; icon: string; reference: { provider: string } }>
    }
    assert.deepEqual(scanCalls, [{ nodeId: 'remote-win', cwd: 'C:\\repo\\app' }])
    assert.deepEqual(
      online.items.map((i) => ({ id: i.id, label: i.label, icon: i.icon, provider: i.reference.provider })),
      [
        { id: 'README.md', label: 'README.md', icon: 'file-text', provider: CORE_WORKSPACE_REF_PROVIDER },
        { id: 'src/main.ts', label: 'main.ts', icon: 'file-code', provider: CORE_WORKSPACE_REF_PROVIDER },
      ],
    )
  } finally {
    await env.close()
  }
})

test('scanWorkspaceFiles 错误边界：501 能力错误白名单脱敏重建，node_offline/aborted/timeout 语义保持不变', async () => {
  const marker = 'TOP-SENSITIVE-VALUE-8822'
  const edgeSpaceMarker = '  EDGE-SPACE-VALUE-7733  '
  const redact = (text: string) => text.replaceAll(edgeSpaceMarker, '[REDACTED]').replaceAll(marker, '[REDACTED]')

  // 1. 含未脱敏 message、篡改 capability、cause、额外字段与 Error.cause 的 501 错误会被安全重建，capability 固定为 envScanTree
  const tainted = new HelmxError(
    'node_capability_unsupported',
    `daemon rejected envScanTree: ${marker}`,
    500,
    {
      nodeId: `other-${marker}`,
      capability: `cap-${marker}`,
      cause: `rpc=${marker}`,
      raw: marker,
    },
  )
  ;(tainted as Error & { cause?: unknown }).cause = new Error(`inner-${marker}`)

  await assert.rejects(
    () => scanWorkspaceFiles(async () => { throw tainted }, 'remote-a', `/srv/${marker}`, { redact }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.notEqual(err, tainted)
      assert.equal(err.code, 'node_capability_unsupported')
      assert.equal(err.status, 501)
      assert.equal(err.message, 'daemon rejected envScanTree: [REDACTED]')
      assert.equal((err as Error & { cause?: unknown }).cause, undefined)
      assert.deepEqual(err.details, {
        nodeId: 'remote-a',
        capability: 'envScanTree',
        cause: 'rpc=[REDACTED]',
      })
      return true
    },
  )

  // 2. 含首尾空白的已登记值：必须先 redact 再 trim，避免先 trim 破坏精确匹配导致机密泄漏
  await assert.rejects(
    () =>
      scanWorkspaceFiles(
        async () => {
          throw new HelmxError('node_capability_unsupported', edgeSpaceMarker, 501, {
            nodeId: 'remote-edge',
            capability: 'envScanTree',
            cause: edgeSpaceMarker,
          })
        },
        'remote-edge',
        '/srv/app',
        { redact },
      ),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'node_capability_unsupported')
      assert.equal(err.status, 501)
      assert.equal(err.message, '[REDACTED]')
      assert.equal(err.message.includes('EDGE-SPACE-VALUE-7733'), false)
      assert.deepEqual(err.details, {
        nodeId: 'remote-edge',
        capability: 'envScanTree',
        cause: '[REDACTED]',
      })
      return true
    },
  )

  // 3. 空 message、非对象/非字符串 cause 或脱敏后为空的 cause 走安全缺省且不崩
  await assert.rejects(
    () =>
      scanWorkspaceFiles(
        async () => {
          throw new HelmxError('node_capability_unsupported', '   ', 501, {
            capability: 42,
            cause: { nested: marker },
          })
        },
        'remote-b',
        '/srv/app',
        { redact },
      ),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'node_capability_unsupported')
      assert.equal(err.status, 501)
      assert.equal(err.message, 'node remote-b daemon does not support envScanTree')
      assert.deepEqual(err.details, { nodeId: 'remote-b', capability: 'envScanTree' })
      return true
    },
  )

  await assert.rejects(
    () =>
      scanWorkspaceFiles(
        async () => {
          throw new HelmxError('node_capability_unsupported', 'missing envScanTree', 501, {
            nodeId: 'remote-b',
            capability: 'envScanTree',
            cause: marker,
          })
        },
        'remote-b',
        '/srv/app',
        { redact: (text) => text.replaceAll(marker, '') },
      ),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'node_capability_unsupported')
      assert.equal(err.status, 501)
      assert.deepEqual(err.details, { nodeId: 'remote-b', capability: 'envScanTree' })
      return true
    },
  )

  // 4. node_offline / aborted / timeout 保持既有语义不变
  const offlineErr = new HelmxError('node_offline', 'node remote-a is offline', 409, { nodeId: 'remote-a' })
  await assert.rejects(
    () => scanWorkspaceFiles(async () => { throw offlineErr }, 'remote-a', '/srv/app', { redact }),
    (err: unknown) => err === offlineErr && err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
  )

  await assert.rejects(
    () =>
      scanWorkspaceFiles(
        async () => {
          throw new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId: 'remote-a' })
        },
        'remote-a',
        '/srv/app',
        { redact },
      ),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'aborted')
      assert.equal(err.status, 499)
      assert.equal(err.message, 'workspace file listing cancelled')
      assert.deepEqual(err.details, { nodeId: 'remote-a' })
      return true
    },
  )

  await assert.rejects(
    () =>
      scanWorkspaceFiles(
        async () => {
          throw new HelmxError('timeout', `node remote-a envScanTree timed out (${marker})`, 504, { nodeId: 'remote-a' })
        },
        'remote-a',
        `/srv/${marker}`,
        { redact },
      ),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'workspace_scan_failed')
      assert.equal(err.status, 502)
      assert.equal(err.message.includes(marker), false)
      assert.deepEqual(err.details, { nodeId: 'remote-a', cwd: '/srv/[REDACTED]' })
      return true
    },
  )
})
