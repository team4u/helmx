/**
 * builtin:mentions 跨 Profile 协作目录与工作区文件补全测试（真 PluginHost + 真 ProfileService + 真文件系统）。
 */
import { test, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  CORE_CONVERSATION_REF_PROVIDER,
  CORE_WORKSPACE_REF_PROVIDER,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  type ArtifactMetadata,
  type ConversationSummary,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type PluginContextResolver,
  type PluginDefinition,
  type Profile,
  type ReadArtifactOptions,
} from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { createProfileFileHost } from '@helmx/platform/testing'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  ARTIFACT_MAX_RESOLVE_READ_BYTES,
  ARTIFACT_MENTIONS_COMPLETER_ID,
  CONVERSATION_AT_MENTIONS_COMPLETER_ID,
  IGNORED_WORKSPACE_DIRS,
  MENTIONS_CATALOG_SECTION_ID,
  MENTIONS_COMPLETER_ID,
  MENTIONS_PLUGIN_ID,
  PROFILE_SUMMARY_MAX_CODEPOINTS,
  WORKSPACE_FILES_COMPLETER_ID,
  artifactCompletionIcon,
  createMentionsPlugin,
  createWorkspaceFileCache,
  describeHint,
  describePosition,
  extractSystemSummary,
  formatArtifactByteSize,
  isArtifactTextMime,
  isCollaborationCandidate,
  isIgnoredWorkspaceDir,
  normalizeWorkspaceRelPath,
  parseArtifactReferenceId,
  posixBasename,
  rankAndFilterArtifacts,
  rankWorkspaceFiles,
  renderProfileCatalogSection,
  scanWorkspaceFiles,
  toArtifactCompletionItem,
  toCatalogEntry,
  toWorkspaceFileCompletionItem,
  truncateCodePoints,
  workspaceFileIcon,
} from '../src/mentions.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  assertRejectsCode,
  MemoryDocStore,
  MemoryKvStore,
  MemorySessionDocStore,
  makeConversationSummary,
  createTempDir,
} from './helpers/plugin-test-env.js'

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

type BackendOpts = {
  onlineNodes?: Set<string>
  executionEnvImpl?: (nodeId: string, cwd: string) => ExecutionEnv
  scanNodeTreeImpl?: (nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal) => Promise<EnvScanTreeResult>
  redact?: (text: string) => string
  listArtifactsImpl?: (conversationId: number) => Promise<ArtifactMetadata[]>
  readArtifactImpl?: (
    conversationId: number,
    artifactId: string,
    options?: ReadArtifactOptions,
  ) => Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }>
}

function makeControlledBackend(options: BackendOpts = {}): ControlledBackend {
  const fabric = createEnvFabric({})
  const conversations = new Map<number, ConversationSummary>([[1, makeConversation(1)]])
  const notifications: Array<{ title: string; body: string; level: string }> = []
  return {
    ...createPluginHostBackendFixture(),
    ...(options.redact !== undefined ? { redact: options.redact } : {}),
    ...(options.listArtifactsImpl !== undefined ? { listArtifacts: options.listArtifactsImpl } : {}),
    ...(options.readArtifactImpl !== undefined ? { readArtifact: options.readArtifactImpl } : {}),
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
}

async function makeEnv(
  t: TestContext,
  extraPlugins: PluginDefinition[] = [],
  withSessionDocs = false,
  backendOpts?: BackendOpts,
): Promise<Env> {
  const dataDir = createTempDir(t, 'helmx-profile-collab-')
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
  t.onTestFinished(async () => {
    await host.dispose().catch(() => {})
  })
  await host.register(createMentionsPlugin(), { enabled: true })
  for (const plugin of extraPlugins) await host.register(plugin, { enabled: true })
  return { dataDir, host, backend, profiles }
}

const invokeMentions = <T = { items: Array<Record<string, unknown>> }>(
  host: PluginHost,
  action: string,
  input: Record<string, unknown> = {},
  ctx?: { conversationId?: number },
) => host.invokeAction(MENTIONS_PLUGIN_ID, action, input, ctx) as Promise<T>

async function seedProfile(
  profiles: ProfileService,
  dataDir: string,
  input: Partial<Profile> & { id: string },
  systemMd?: string,
): Promise<void> {
  await profiles.save({ tags: [], ...input } as never)
  if (systemMd !== undefined) writeFileSync(join(dataDir, 'profiles', input.id, 'SYSTEM.md'), systemMd)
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

test('before_turn：顶层与子会话注入 mentions.catalog、实时重读、工具剥离与 workflow 启停联动', async (t) => {
  const env = await makeEnv(t, [createWorkflowPlugin()], true)
  await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' }, '# Coder\n\n擅长重构与测试。')
  const turn = makeTurn({ tools: [tool('subagent'), tool('SubagentWorkflow')] })
  const result = await env.host.runHook('before_turn', turn as never)
  assert.equal(result.action, 'transform')
  const catalog = sectionsOf(result, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
  assert.ok(catalog && catalog.text.includes('id="coder"') && catalog.text.includes('擅长重构与测试') &&
    !catalog.text.includes('id="assistant"'))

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
  const stripperEnv = await makeEnv(t,
    [createWorkflowPlugin(), makeToolStripperPlugin(['subagent', 'SubagentWorkflow'])], true)
  const stripped = await stripperEnv.host.runHook('before_turn', turn as never)
  assert.ok(!sectionsOf(stripped, turn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))

  // workflow 停用 / 重新启用即时联动
  await env.host.disable('builtin:workflow')
  const noWfTurn = makeTurn({ tools: dispatchToolsOf(env.host) })
  assert.ok(!sectionsOf(await env.host.runHook('before_turn', noWfTurn as never),
    noWfTurn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))

  await env.host.enable('builtin:workflow')
  const reWfTurn = makeTurn({ tools: dispatchToolsOf(env.host) })
  assert.ok(sectionsOf(await env.host.runHook('before_turn', reWfTurn as never),
    reWfTurn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))
})

test('before_turn：托管插件停用隐藏其 Profile；保留既有段落并清理陈旧 mentions.catalog', async (t) => {
  const env = await makeEnv(t, [makeManagedPlugin('test:rt'), createWorkflowPlugin()], true)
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
  assert.deepEqual(sectionsOf(await env.host.runHook('before_turn', staleTurn as never), staleTurn).map((s) => s.id),
    ['profile.system'])
})

test('before_turn：候选 SYSTEM 缺失不告警不伪造；IO 错误显式上抛（不吞）', async (t) => {
  const env = await makeEnv(t, [createWorkflowPlugin()], true)
  await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码' })
  const systemPath = join(env.dataDir, 'profiles', 'coder', 'SYSTEM.md')
  unlinkSync(systemPath)

  const turn = makeTurn()
  const catalog = sectionsOf(await env.host.runHook('before_turn', turn as never),
    turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
  assert.ok(catalog && /<profile id="coder" name="编码" mention="@coder"( at="[^"]*")?><\/profile>/.test(catalog.text))
  assert.equal(env.backend.notifications.length, 0)

  // 用目录冒充 SYSTEM.md 触发全平台 EISDIR，必须显式失败
  mkdirSync(systemPath)
  await assertRejectsCode(() => env.host.runHook('before_turn', makeTurn() as never), 'hook_execution_failed')
})

// ---------------------------------------------------------------------------
// 动作契约：list_mentionable 与 composerCompleter 生命周期
// ---------------------------------------------------------------------------

test('list_mentionable：上下文身份、Workflow 启停、待命 profileId、schema/query 过滤与幂等性', async (t) => {
  const env = await makeEnv(t, [createWorkflowPlugin()], true)
  await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' }, '# C\n数据库迁移专家。')
  await seedProfile(env.profiles, env.dataDir, { id: 'reviewer', name: '评审' }, '# R\n代码评审。')
  env.backend.conversations.set(2, makeConversation(2, { profileId: 'coder', parentConversationId: 1 }))

  const manifest = env.host.listActions().find((a) => a.pluginId === MENTIONS_PLUGIN_ID && a.id === 'list_mentionable')
  assert.ok(manifest && manifest.idempotent === true)

  type Item = {
    id: string
    label: string
    insertText: string
    hint: string
    icon: string
    reference: { provider: string; id: string; label: string; hint: string; icon: string; target: string }
  }
  // 上下文优先于 input.conversationId / input.profileId，且 CLI --current 空 input 合法
  const byCtx = await invokeMentions<{ items: Item[] }>(
    env.host,
    'list_mentionable',
    { query: '', conversationId: 999, profileId: 'coder' },
    { conversationId: 1 },
  )
  assert.equal(byCtx.items.length, 2)
  assert.ok(!byCtx.items.some((i) => i.id === 'assistant'))
  const coder = byCtx.items.find((i) => i.id === 'coder')!
  assert.equal(coder.label, '@coder · 编码专家')
  assert.equal(coder.insertText, '')
  assert.equal(coder.icon, 'bot')
  assert.ok(coder.hint.includes('数据库迁移专家') && coder.hint.includes('继承当前会话节点与目录'))
  assert.deepEqual(coder.reference, {
    provider: MENTIONS_PLUGIN_ID,
    id: 'profile:coder',
    label: '@coder · 编码专家',
    hint: coder.hint,
    icon: 'bot',
    target: 'agent:coder',
  })

  const cliForm = await invokeMentions<{ items: Item[] }>(env.host, 'list_mentionable', {}, { conversationId: 1 })
  assert.deepEqual(cliForm.items.map((i) => i.id).sort(), ['coder', 'reviewer'])

  // query 过滤（含剥离前导 @）与零结果
  const filtered = await invokeMentions<{ items: Item[] }>(env.host, 'list_mentionable', { query: '迁移' },
    { conversationId: 1 })
  assert.deepEqual(filtered.items.map((i) => i.id), ['coder'])
  const atPrefixed = await invokeMentions<{ items: Item[] }>(env.host, 'list_mentionable', { query: '@coder' },
    { conversationId: 1 })
  assert.deepEqual(atPrefixed.items.map((i) => i.id), ['coder'])
  const none = await invokeMentions<{ items: unknown[] }>(env.host, 'list_mentionable', { query: '不存在的词' },
    { conversationId: 1 })
  assert.equal(none.items.length, 0)

  // Workflow 启停实时联动
  await env.host.disable('builtin:workflow')
  assert.equal((await invokeMentions<{ items: unknown[] }>(env.host, 'list_mentionable', { query: '' },
    { conversationId: 1 })).items.length, 0)
  await env.host.enable('builtin:workflow')
  assert.ok((await invokeMentions<{ items: Item[] }>(env.host, 'list_mentionable', { query: '' },
    { conversationId: 1 })).items.some((i) => i.id === 'coder'))

  // 无上下文显式 conversationId（含子会话）与待命 profileId
  const subCtx = await invokeMentions<{ items: Item[] }>(env.host, 'list_mentionable', { conversationId: 2 })
  assert.ok(subCtx.items.length > 0 && !subCtx.items.some((i) => i.id === 'coder'))

  const standby = await invokeMentions<{ items: Item[] }>(env.host, 'list_mentionable',
    { query: '', profileId: 'coder' })
  assert.deepEqual(standby.items.map((i) => i.id).sort(), ['assistant', 'reviewer'])
  const standbyFiltered = await invokeMentions<{ items: Item[] }>(env.host, 'list_mentionable',
    { query: 'rev', profileId: 'coder' })
  assert.deepEqual(standbyFiltered.items.map((i) => i.id), ['reviewer'])
  assert.equal(standbyFiltered.items[0]!.insertText, '')
  assert.equal(standbyFiltered.items[0]!.reference.id, 'profile:reviewer')
  assert.equal(standbyFiltered.items[0]!.reference.target, 'agent:reviewer')

  // 错误输入矩阵
  await assertRejectsCode(() => invokeMentions(env.host, 'list_mentionable', { conversationId: 404 }), 'not_found')
  await assertRejectsCode(() => invokeMentions(env.host, 'list_mentionable', { profileId: 'ghost' }), 'not_found')
  await assertRejectsCode(() => invokeMentions(env.host, 'list_mentionable', {}), 'validation_error')
  assert.equal(env.backend.notifications.length, 0)
})

test('composerCompleter：@ 与 # 触发 action 源声明进入 listUi，停用后完整移除，重启用恢复', async (t) => {
  const env = await makeEnv(t)
  env.backend.conversations.set(2, makeConversation(2, { title: '目标讨论会话', profileId: 'assistant' }))
  type CompleterSpecLike = {
    id: string; label: { en: string; 'zh-CN': string }; trigger: string; source: { kind: string; actionId: string };
    priority?: number }
  const specs = env.host.listUi().filter((u) => u.surface === 'composer.completer' &&
    u.pluginId === MENTIONS_PLUGIN_ID).map((c) => c.spec as CompleterSpecLike)
  assert.equal(specs.length, 4)
  assert.ok(specs.every((s) => s.trigger === '@'))

  const roleSpec = specs.find((s) => s.id === MENTIONS_COMPLETER_ID)
  assert.ok(roleSpec && roleSpec.trigger === '@' && roleSpec.source.kind === 'action' &&
    roleSpec.source.actionId === 'list_mentionable' && roleSpec.priority === 100)
  assert.deepEqual(roleSpec.label, { en: 'Roles', 'zh-CN': '角色' })

  const filesSpec = specs.find((s) => s.id === WORKSPACE_FILES_COMPLETER_ID)
  assert.ok(filesSpec && filesSpec.trigger === '@' && filesSpec.source.kind === 'action' &&
    filesSpec.source.actionId === 'list_workspace_files' && filesSpec.priority === 60)
  assert.deepEqual(filesSpec.label, { en: 'Workspace Files', 'zh-CN': '工作区文件' })

  const artifactSpec = specs.find((s) => s.id === ARTIFACT_MENTIONS_COMPLETER_ID)
  assert.ok(artifactSpec && artifactSpec.trigger === '@' && artifactSpec.source.kind === 'action' &&
    artifactSpec.source.actionId === 'list_artifacts' && artifactSpec.priority === 50)
  assert.deepEqual(artifactSpec.label, { en: 'Artifacts', 'zh-CN': '当前会话产物' })

  const convAtSpec = specs.find((s) => s.id === CONVERSATION_AT_MENTIONS_COMPLETER_ID)
  assert.ok(convAtSpec && convAtSpec.trigger === '@' && convAtSpec.source.kind === 'action' &&
    convAtSpec.source.actionId === 'list_conversations' && convAtSpec.priority === 40)
  assert.deepEqual(convAtSpec.label, { en: 'Conversations', 'zh-CN': '引用会话' })

  for (const query of ['', '@2', '#2', '@#2']) {
    const listAll = await invokeMentions<{
      items: Array<{ id: string; insertText: string; reference: { provider: string; id: string; target: string } }> }>(
      env.host,
      'list_conversations',
      { query },
      { conversationId: 1 },
    )
    assert.ok(listAll.items.every((item) => item.id !== '1'))
    assert.ok(listAll.items.some((item) => item.id === '2'))
    assert.equal(listAll.items[0]!.insertText, '')
    assert.equal(listAll.items[0]!.reference.provider, CORE_CONVERSATION_REF_PROVIDER)
    assert.equal(listAll.items[0]!.reference.target, `conversation:${listAll.items[0]!.id}`)
  }

  assert.equal(
    env.host.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).some((e) => e.pluginId === MENTIONS_PLUGIN_ID),
    true,
  )

  await env.host.disable(MENTIONS_PLUGIN_ID)
  assert.deepEqual(env.host.listUi().filter((u) => u.pluginId === MENTIONS_PLUGIN_ID), [])
  assert.equal(env.host.listActions().some((a) => a.pluginId === MENTIONS_PLUGIN_ID), false)
  assert.equal(
    env.host.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).some((e) => e.pluginId === MENTIONS_PLUGIN_ID),
    false,
  )

  // 5. list_conversations 标题/角色/标签在检索前与输出时均经过 redact 脱敏
  const convMarker = 'CONV-SECRET-4410'
  const convSecretEnv = await makeEnv(t, [], false, {
    redact: (text) => text.replaceAll(convMarker, '[REDACTED]'),
  })
  convSecretEnv.backend.conversations.set(20, {
    ...makeConversation(20, { profileId: `role-${convMarker}` }),
    title: `Secret ${convMarker}`,
    tags: [`tag-${convMarker}`],
  })
  const redactedConvList = await invokeMentions<{
    items: Array<{ id: string; label: string; hint: string; reference: { label: string; hint: string } }>
  }>(convSecretEnv.host, 'list_conversations', { query: 'secret' }, { conversationId: 1 })
  assert.equal(redactedConvList.items.length, 1)
  assert.equal(redactedConvList.items[0]!.label, '#20 Secret [REDACTED]')
  assert.equal(redactedConvList.items[0]!.hint, '@role-[REDACTED]')
  assert.equal(JSON.stringify(redactedConvList).includes(convMarker), false)
  const rawSecretQuery = await invokeMentions<{ items: unknown[] }>(
    convSecretEnv.host,
    'list_conversations',
    { query: convMarker },
    { conversationId: 1 },
  )
  assert.deepEqual(rawSecretQuery.items, [], '不得允许通过 query 对未脱敏会话凭据探测')

  await env.host.enable(MENTIONS_PLUGIN_ID)
  assert.equal(env.host.listUi().filter((u) => u.surface === 'composer.completer' &&
    u.pluginId === MENTIONS_PLUGIN_ID).length, 4)
  assert.equal(
    env.host.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).some((e) => e.pluginId === MENTIONS_PLUGIN_ID),
    true,
  )
})

test('failed-while-enabled 插件：托管 Profile 与派工能力均不得视为 active', async (t) => {
  const basePlugin: PluginDefinition = { id: 'dep:base', name: 'Base', definePlugin() {} }
  const managedDep: PluginDefinition = { id: 'ext:managed-dep', name: 'Managed Dep', dependencies: ['dep:base'], definePlugin() {} }
  const env = await makeEnv(t, [basePlugin, managedDep, createWorkflowPlugin()], true)
  await env.backend.skills.ensureSkill(
    { id: 'dep-skill',
      skillMd: '---\nname: dep-skill\ndescription: managed by ext:managed-dep\nmanagedByPlugin: ext:managed-dep\n---\n# Dep Skill\nBody', references: {} },
    'ext:managed-dep',
  )
  await seedProfile(env.profiles, env.dataDir, { id: 'dep-bot', name: '依赖机器人', managedByPlugin: 'ext:managed-dep' },
    '# DepBot\n负责专项分析。')
  await seedProfile(env.profiles, env.dataDir, { id: 'plain-coder', name: '普通编码' }, '# Coder\n日常开发。')

  const turn = () => makeTurn({ tools: [tool('subagent'), tool('SubagentWorkflow')] })
  const beforeFail = await env.host.runHook('before_turn', turn() as never)
  assert.ok(sectionsOf(beforeFail,
    turn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)?.text.includes('id="dep-bot"'))

  // 强停依赖 → ext:managed-dep 落入 enabled=true, status='failed'
  await env.host.disable('dep:base', { force: true })
  const depSummary = env.host.list().find((p) => p.id === 'ext:managed-dep')
  assert.equal(depSummary?.enabled, true)
  assert.equal(depSummary?.status, 'failed')

  const afterFail = await env.host.runHook('before_turn', turn() as never)
  const catalogAfter = sectionsOf(afterFail, turn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
  assert.ok(!(catalogAfter?.text.includes('id="dep-bot"') ?? false) && catalogAfter?.text.includes('id="plain-coder"'))

  const mentionable = await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_mentionable',
    { query: '' }, { conversationId: 1 })
  assert.deepEqual(mentionable.items.map((i) => i.id), ['plain-coder'])

  // 派工插件为 enabled=true, status='failed' 时不暴露协作目录
  const origList = env.host.list.bind(env.host)
  env.host.list = () =>
    origList().map((p) =>
      p.id === 'builtin:workflow'
        ? { ...p, enabled: true, status: 'failed' as const,
          error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' as const },
            tools: ['subagent', 'SubagentWorkflow'] }
        : p,
    )
  assert.deepEqual((await invokeMentions<{ items: unknown[] }>(env.host, 'list_mentionable', { query: '' },
    { conversationId: 1 })).items, [])
  assert.equal(sectionsOf(await env.host.runHook('before_turn', turn() as never),
    turn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID), undefined)
})

test.for([
  { pluginId: 'test:swarm-dispatch', toolName: 'swarm_dispatch_worker', profileId: 'reviewer', profileName: '评审专家', summary: '# Reviewer\n负责代码评审。', expectProfileIdHint: true },
  { pluginId: 'ext:custom-dispatcher', toolName: 'custom_delegate_task', profileId: 'analyst', profileName: '分析专家', summary: '# Analyst\n数据分析。', expectProfileIdHint: false },
])('before_turn 与 list_mentionable：helmx.dispatch-tools 提供方 $pluginId 解锁协作目录，停用即收回',
  async ({ pluginId, toolName, profileId, profileName, summary, expectProfileIdHint }, t) => {
  const provider: PluginDefinition = {
    id: pluginId,
    name: pluginId,
    definePlugin(ctx) {
      ctx.tool({ name: toolName, description: toolName, inputSchema: { type: 'object', properties: {} }, execute: () => ({ ok: true }) })
      ctx.provide('helmx.dispatch-tools', { toolNames: [toolName] })
    },
  }
  const env = await makeEnv(t, [provider], true)
  await seedProfile(env.profiles, env.dataDir, { id: profileId, name: profileName }, summary)
  const turn = makeTurn({ tools: [tool(toolName)] })
  const catalog = sectionsOf(await env.host.runHook('before_turn', turn as never),
    turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
  assert.ok(catalog && catalog.text.includes(`id="${profileId}"`) && catalog.text.includes(toolName))
  if (expectProfileIdHint) assert.ok(catalog.text.includes('profileId'))

  const mentionable = await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_mentionable',
    { query: '' }, { conversationId: 1 })
  assert.deepEqual(mentionable.items.map((i) => i.id), [profileId])

  await env.host.disable(pluginId)
  assert.equal(sectionsOf(await env.host.runHook('before_turn', makeTurn({ tools: [] }) as never),
    makeTurn({ tools: [] })).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID), undefined)
  assert.deepEqual((await invokeMentions<{ items: unknown[] }>(env.host, 'list_mentionable', { query: '' },
    { conversationId: 1 })).items, [])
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

test('list_workspace_files：本地真实目录扫描、忽略目录、短缓存、上下文解析优先级与 maxFiles 上限', async (t) => {
  const workspaceA = createTempDir(t, 'helmx-mentions-ws-a-')
  const workspaceB = createTempDir(t, 'helmx-mentions-ws-b-')
  for (const rel of ['src/mentions', 'docs']) mkdirSync(join(workspaceA, rel), { recursive: true })
  writeFileSync(join(workspaceA, 'README.md'), '# Repo\n')
  writeFileSync(join(workspaceA, 'package.json'), '{}\n')
  writeFileSync(join(workspaceA, 'src', 'mentions.ts'), 'export {}\n')
  writeFileSync(join(workspaceA, 'src', 'mentions', 'catalog.ts'), 'export {}\n')
  writeFileSync(join(workspaceA, 'docs', 'guide.mdx'), '# Guide\n')

  for (const [dir, file] of [
    ['.git', 'HEAD'], ['node_modules/pkg', 'index.js'], ['dist', 'bundle.js'], ['build', 'out.js'],
    ['target', 'app'], ['vendor', 'lib.go'], ['__pycache__', 'mod.pyc'], ['.next', 'cache.json'],
    ['coverage', 'lcov.info'], ['.turbo', 'state.json'], ['.helmx-worktrees/wt1', 'ignored.ts'],
      ['.hidden-dir', 'secret.txt'],
  ] as const) {
    mkdirSync(join(workspaceA, dir), { recursive: true })
    writeFileSync(join(workspaceA, dir, file), '')
  }
  symlinkSync(join(workspaceA, 'README.md'), join(workspaceA, 'linked-readme.md'))
  writeFileSync(join(workspaceB, 'only-in-b.ts'), 'export const b = 1\n')

  const fabric = createEnvFabric({})
  let scanCalls = 0
  const env = await makeEnv(t, [], false, {
    scanNodeTreeImpl: (nodeId, rootPath, opts, signal) => {
      scanCalls += 1
      return fabric.execution.scanTree(nodeId, rootPath, opts, signal)
    },
  })
  env.backend.conversations.set(1, makeConversation(1, { nodeId: 'local', cwd: workspaceA }))
  env.backend.conversations.set(2, makeConversation(2, { nodeId: 'local', cwd: workspaceB }))
  await seedProfile(env.profiles, env.dataDir, { id: 'standby-no-cwd', name: '无目录待命角色' })
  await seedProfile(env.profiles, env.dataDir, { id: 'standby-with-cwd', name: '绑定目录角色', cwd: workspaceB })

  const manifest = env.host.listActions().find((a) => a.pluginId === MENTIONS_PLUGIN_ID &&
    a.id === 'list_workspace_files')
  assert.ok(manifest && manifest.visibility === 'public' && manifest.idempotent === true)
  assert.equal(env.host.listTools().some((t) => t.name.includes('list_workspace_files')), false)

  type FileItem = {
    id: string; label: string; insertText: string; hint: string; icon: string;
    reference: { provider: string; id: string; label: string; hint: string; icon: string } }
  const resA = await invokeMentions<{ items: FileItem[] }>(
    env.host, 'list_workspace_files', { query: '', conversationId: 2, profileId: 'standby-with-cwd' },
      { conversationId: 1 },
  )
  assert.deepEqual(resA.items.map((i) => i.id),
    ['README.md', 'package.json', 'docs/guide.mdx', 'src/mentions.ts', 'src/mentions/catalog.ts'])
  assert.equal(scanCalls, 1)
  assert.deepEqual(resA.items[0], toWorkspaceFileCompletionItem('README.md'))
  const mentionsTs = resA.items.find((i) => i.id === 'src/mentions.ts')!
  assert.equal(mentionsTs.icon, 'file-code')
  assert.equal(mentionsTs.reference.icon, 'file-code')
  assert.equal(mentionsTs.reference.provider, CORE_WORKSPACE_REF_PROVIDER)

  // 3s 缓存复用
  const queried = await invokeMentions<{ items: FileItem[] }>(env.host, 'list_workspace_files', { query: 'mentions' },
    { conversationId: 1 })
  assert.deepEqual(queried.items.map((i) => i.id), ['src/mentions.ts', 'src/mentions/catalog.ts'])
  assert.equal(scanCalls, 1)

  // 无 context 时按 conversationId / profileId 解析，非法报错
  assert.deepEqual((await invokeMentions<{ items: FileItem[] }>(env.host, 'list_workspace_files',
    { conversationId: 2 })).items.map((i) => i.id), ['only-in-b.ts'])
  assert.deepEqual((await invokeMentions<{ items: unknown[] }>(env.host, 'list_workspace_files',
    { profileId: 'standby-no-cwd' })).items, [])
  assert.deepEqual((await invokeMentions<{ items: FileItem[] }>(env.host, 'list_workspace_files',
    { profileId: 'standby-with-cwd' })).items.map((i) => i.id), ['only-in-b.ts'])

  await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', { profileId: 'no-such-profile' }),
    'not_found', 404)
  await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', { conversationId: 9999 }), 'not_found',
    404)
  await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', {}), 'validation_error', 400)

  const capped = await scanWorkspaceFiles((n, r, o, s) => fabric.execution.scanTree(n, r, o, s), 'local', workspaceA,
    { maxFiles: 2 })
  assert.deepEqual(capped, ['README.md', 'package.json'])
})

test('list_workspace_files：远端节点诚实性（离线报 409 node_offline、缺能力脱敏保留 501 node_capability_unsupported；在线支持 Windows 路径规范化）',
  async (t) => {
  const marker = 'TOP-SENSITIVE-VALUE-9911'
  const scanCalls: Array<{ nodeId: string; cwd: string }> = []
  const upstreamWithSecret = new HelmxError(
    'node_capability_unsupported',
    `node remote-legacy-cause daemon does not support envScanTree (token=${marker})`,
    501,
    { nodeId: 'spoofed-node', capability: 'envScanTree', cause: `token=${marker}`, extraLeak: marker },
  )
  const env = await makeEnv(t, [], false, {
    onlineNodes: new Set(['remote-win', 'remote-legacy', 'remote-legacy-cause']),
    redact: (text) => text.replaceAll(marker, '[REDACTED]'),
    scanNodeTreeImpl: async (nodeId, rootPath) => {
      if (nodeId === 'remote-legacy') {
        throw new HelmxError('node_capability_unsupported', `node ${nodeId} daemon does not support envScanTree`, 501, {
          nodeId,
          capability: 'envScanTree',
        })
      }
      if (nodeId === 'remote-legacy-cause') throw upstreamWithSecret
      scanCalls.push({ nodeId, cwd: rootPath })
      return { entries: [{ relPath: 'README.md', size: 10, mtimeMs: 1 }, { relPath: 'src/main.ts', size: 20, mtimeMs: 1 }], truncated: false }
    },
  })
  env.backend.conversations.set(10, makeConversation(10, { nodeId: 'remote-offline', cwd: '/srv/project' }))
  env.backend.conversations.set(11, makeConversation(11, { nodeId: 'remote-win', cwd: 'C:\\repo\\app' }))
  env.backend.conversations.set(12, makeConversation(12, { nodeId: 'remote-legacy', cwd: '/srv/legacy' }))
  env.backend.conversations.set(13, makeConversation(13, { nodeId: 'remote-legacy-cause', cwd: '/srv/legacy-cause' }))
  await seedProfile(env.profiles, env.dataDir,
    { id: 'remote-standby', name: '远端待命', nodeId: 'remote-offline', cwd: '/srv/project' })

  const offlineErr = await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', {},
    { conversationId: 10 }), 'node_offline', 409)
  assert.equal((offlineErr.details as { nodeId?: string } | undefined)?.nodeId, 'remote-offline')
  await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', { profileId: 'remote-standby' }),
    'node_offline', 409)

  const legacyErr = await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', {},
    { conversationId: 12 }), 'node_capability_unsupported', 501)
  assert.deepEqual(legacyErr.details, { nodeId: 'remote-legacy', capability: 'envScanTree' })

  const causeErr = await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', {},
    { conversationId: 13 }), 'node_capability_unsupported', 501)
  assert.notEqual(causeErr, upstreamWithSecret, '不得把未脱敏的原始 501 错误对象直接透传给进程内调用者')
  assert.equal(causeErr.message.includes(marker), false, '501 message 不得泄漏机密原文')
  assert.ok(causeErr.message.includes('[REDACTED]'))
  assert.deepEqual(causeErr.details,
    { nodeId: 'remote-legacy-cause', capability: 'envScanTree', cause: 'token=[REDACTED]' })
  assert.equal(scanCalls.length, 0)

  const online = await invokeMentions<{
    items: Array<{ id: string; label: string; icon: string; reference: { provider: string } }> }>(
    env.host, 'list_workspace_files', {}, { conversationId: 11 },
  )
  assert.deepEqual(scanCalls, [{ nodeId: 'remote-win', cwd: 'C:\\repo\\app' }])
  assert.deepEqual(
    online.items.map((i) => ({ id: i.id, label: i.label, icon: i.icon, provider: i.reference.provider })),
    [
      { id: 'README.md', label: 'README.md', icon: 'file-text', provider: CORE_WORKSPACE_REF_PROVIDER },
      { id: 'src/main.ts', label: 'main.ts', icon: 'file-code', provider: CORE_WORKSPACE_REF_PROVIDER },
    ],
  )
})

test('scanWorkspaceFiles 错误边界：501 能力错误白名单脱敏重建，node_offline/aborted/timeout 语义保持不变', async () => {
  const marker = 'TOP-SENSITIVE-VALUE-8822'
  const edgeSpaceMarker = '  EDGE-SPACE-VALUE-7733  '
  const redact = (text: string) => text.replaceAll(edgeSpaceMarker, '[REDACTED]').replaceAll(marker, '[REDACTED]')
  const runReject = (thrown: unknown, nodeId: string, cwd: string, code: string, status: number, redactFn = redact) =>
    assertRejectsCode(
      () => scanWorkspaceFiles(async () => { throw thrown }, nodeId, cwd, { redact: redactFn }),
      code,
      status,
    )

  // 1. 含未脱敏 message、篡改 capability、cause、额外字段与 Error.cause 的 501 错误会被安全重建，capability 固定为 envScanTree
  const tainted = new HelmxError('node_capability_unsupported', `daemon rejected envScanTree: ${marker}`, 500, {
    nodeId: `other-${marker}`,
    capability: `cap-${marker}`,
    cause: `rpc=${marker}`,
    raw: marker,
  })
  ;(tainted as Error & { cause?: unknown }).cause = new Error(`inner-${marker}`)
  const e1 = await runReject(tainted, 'remote-a', `/srv/${marker}`, 'node_capability_unsupported', 501)
  assert.notEqual(e1, tainted)
  assert.equal(e1.message, 'daemon rejected envScanTree: [REDACTED]')
  assert.equal((e1 as Error & { cause?: unknown }).cause, undefined)
  assert.deepEqual(e1.details, { nodeId: 'remote-a', capability: 'envScanTree', cause: 'rpc=[REDACTED]' })

  // 2. 含首尾空白的已登记值：必须先 redact 再 trim，避免先 trim 破坏精确匹配导致机密泄漏
  const e2 = await runReject(
    new HelmxError('node_capability_unsupported', edgeSpaceMarker, 501,
      { nodeId: 'remote-edge', capability: 'envScanTree', cause: edgeSpaceMarker }),
    'remote-edge', '/srv/app', 'node_capability_unsupported', 501,
  )
  assert.equal(e2.message, '[REDACTED]')
  assert.equal(e2.message.includes('EDGE-SPACE-VALUE-7733'), false)
  assert.deepEqual(e2.details, { nodeId: 'remote-edge', capability: 'envScanTree', cause: '[REDACTED]' })

  // 3. 空 message、非对象/非字符串 cause 或脱敏后为空的 cause 走安全缺省且不崩
  const e3 = await runReject(
    new HelmxError('node_capability_unsupported', '   ', 501, { capability: 42, cause: { nested: marker } }),
    'remote-b', '/srv/app', 'node_capability_unsupported', 501,
  )
  assert.equal(e3.message, 'node remote-b daemon does not support envScanTree')
  assert.deepEqual(e3.details, { nodeId: 'remote-b', capability: 'envScanTree' })

  const e4 = await runReject(
    new HelmxError('node_capability_unsupported', 'missing envScanTree', 501,
      { nodeId: 'remote-b', capability: 'envScanTree', cause: marker }),
    'remote-b', '/srv/app', 'node_capability_unsupported', 501, (text) => text.replaceAll(marker, ''),
  )
  assert.deepEqual(e4.details, { nodeId: 'remote-b', capability: 'envScanTree' })

  // 4. node_offline / aborted / timeout 保持既有语义不变
  const offlineErr = new HelmxError('node_offline', 'node remote-a is offline', 409, { nodeId: 'remote-a' })
  assert.equal(await runReject(offlineErr, 'remote-a', '/srv/app', 'node_offline', 409), offlineErr)

  const abortErr = await runReject(
    new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId: 'remote-a' }),
    'remote-a', '/srv/app', 'aborted', 499,
  )
  assert.equal(abortErr.message, 'workspace file listing cancelled')
  assert.deepEqual(abortErr.details, { nodeId: 'remote-a' })

  const timeoutErr = await runReject(
    new HelmxError('timeout', `node remote-a envScanTree timed out (${marker})`, 504, { nodeId: 'remote-a' }),
    'remote-a', `/srv/${marker}`, 'workspace_scan_failed', 502,
  )
  assert.equal(timeoutErr.message.includes(marker), false)
  assert.deepEqual(timeoutErr.details, { nodeId: 'remote-a', cwd: '/srv/[REDACTED]' })
})

// ---------------------------------------------------------------------------
// Current-conversation artifact `@` completion & ContextResolver
// ---------------------------------------------------------------------------

test('artifacts 纯函数契约：ID 解析防越界、MIME 判定、过滤排序与脱敏条目构造', () => {
  assert.deepEqual(parseArtifactReferenceId('artifact:art-1'), { artifactId: 'art-1' })
  assert.deepEqual(parseArtifactReferenceId('artifact:art_2.txt:v1#L10'), {
    artifactId: 'art_2.txt:v1',
    startLine: 10,
    endLine: 10,
  })
  assert.deepEqual(parseArtifactReferenceId('artifact:art-3#L2-L8'), {
    artifactId: 'art-3',
    startLine: 2,
    endLine: 8,
  })

  for (const invalid of [
    '',
    'art-1',
    'artifact:',
    'artifact:../etc/passwd',
    'artifact:sub/file',
    'artifact:sub\\file',
    'artifact:foo..bar',
    'artifact:bad id',
    'artifact:bad\nid',
    'artifact:art-1#L0',
    'artifact:art-1#L8-L2',
    'artifact:art-1#L99999999999999999999999',
  ]) {
    assert.throws(
      () => parseArtifactReferenceId(invalid),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      `应拒绝非法 artifact 引用：${JSON.stringify(invalid)}`,
    )
  }

  assert.equal(isArtifactTextMime('text/markdown; charset=utf-8'), true)
  assert.equal(isArtifactTextMime('application/json'), true)
  assert.equal(isArtifactTextMime('application/vnd.custom+xml'), true)
  assert.equal(isArtifactTextMime('application/pdf'), false)
  assert.equal(isArtifactTextMime('image/png'), false)

  assert.equal(artifactCompletionIcon('text/markdown', 'notes.md'), 'file-text')
  assert.equal(artifactCompletionIcon('application/json', 'data.json'), 'file-code')
  assert.equal(artifactCompletionIcon('application/zip', 'bundle.zip'), 'archive')
  assert.equal(artifactCompletionIcon('application/pdf', 'report.pdf'), 'file')

  assert.equal(formatArtifactByteSize(420), '420 B')
  assert.equal(formatArtifactByteSize(1536), '1.5 KiB')
  assert.equal(formatArtifactByteSize(2 * 1024 * 1024), '2.0 MiB')

  const marker = 'SECRET-NAME-8812'
  const redact = (text: string) => text.replaceAll(marker, '[REDACTED]')
  const artOld: ArtifactMetadata = {
    id: 'art-old',
    conversationId: 1,
    kind: 'upload',
    name: `old-${marker}.md`,
    path: 'artifacts/1/secret-disk-path.md',
    mimeType: 'text/markdown',
    size: 512,
    createdAt: 100,
  }
  const artNew: ArtifactMetadata = {
    id: 'art-new',
    conversationId: 1,
    kind: 'spill',
    name: 'build-log.txt',
    path: 'artifacts/1/build-log.txt',
    mimeType: 'text/plain',
    size: 2048,
    createdAt: 200,
  }
  const artOtherConv: ArtifactMetadata = {
    id: 'art-other',
    conversationId: 2,
    kind: 'upload',
    name: 'other.txt',
    path: 'artifacts/2/other.txt',
    mimeType: 'text/plain',
    size: 64,
    createdAt: 300,
  }

  // 严格限定当前会话并按 createdAt 倒序，支持 @ 前缀过滤且不泄漏 path 与敏感值
  const ranked = rankAndFilterArtifacts([artOld, artNew, artOtherConv], 1, '', 30, redact)
  assert.deepEqual(ranked.map((a) => a.id), ['art-new', 'art-old'])
  assert.deepEqual(rankAndFilterArtifacts([artOld, artNew, artOtherConv], 1, '@build', 30, redact).map((a) => a.id), ['art-new'])
  assert.equal(rankAndFilterArtifacts([artOld, artNew], 1, marker, 30, redact).length, 0, '按脱敏后名称匹配，不得命中原始凭据')

  const item = toArtifactCompletionItem(artOld, MENTIONS_PLUGIN_ID, redact)
  assert.equal(item.id, 'art-old')
  assert.equal(item.label, 'old-[REDACTED].md')
  assert.equal(item.insertText, '')
  assert.equal(item.icon, 'file-text')
  assert.equal(JSON.stringify(item).includes('secret-disk-path'), false)
  assert.equal(JSON.stringify(item).includes(marker), false)
  assert.deepEqual(item.reference, {
    provider: MENTIONS_PLUGIN_ID,
    id: 'artifact:art-old',
    label: 'old-[REDACTED].md',
    hint: item.hint,
    icon: 'file-text',
    target: 'artifact:art-old',
  })
})

test('list_artifacts：仅返回当前会话产物、服务端上下文优先、待命态安全空列表与错误校验', async (t) => {
  const marker = 'SECRET-FILE-TOKEN-3319'
  const store = new Map<number, ArtifactMetadata[]>([
    [
      1,
      [
        {
          id: 'art-1',
          conversationId: 1,
          kind: 'upload',
          name: `notes-${marker}.md`,
          path: 'artifacts/1/notes.md',
          mimeType: 'text/markdown',
          size: 320,
          createdAt: 10,
        },
        {
          id: 'art-1b',
          conversationId: 1,
          kind: 'registered',
          name: 'diagram.png',
          path: 'artifacts/1/diagram.png',
          mimeType: 'image/png',
          size: 4096,
          createdAt: 20,
        },
        // 即使后端误混入跨会话元数据，也必须按当前 conversationId 过滤丢弃
        {
          id: 'art-leaked-from-2',
          conversationId: 2,
          kind: 'upload',
          name: 'conv2-secret.txt',
          path: 'artifacts/2/conv2-secret.txt',
          mimeType: 'text/plain',
          size: 100,
          createdAt: 30,
        },
      ],
    ],
    [
      2,
      [
        {
          id: 'art-2',
          conversationId: 2,
          kind: 'upload',
          name: 'conv2-only.json',
          path: 'artifacts/2/conv2-only.json',
          mimeType: 'application/json',
          size: 128,
          createdAt: 40,
        },
      ],
    ],
  ])

  const env = await makeEnv(t, [], false, {
    redact: (text) => text.replaceAll(marker, '[REDACTED]'),
    listArtifactsImpl: async (conversationId) => store.get(conversationId) ?? [],
  })
  env.backend.conversations.set(2, makeConversation(2))

  // 上下文优先于 spoofed input.conversationId
  const conv1Res = await invokeMentions<{ items: Array<{ id: string; label: string; reference: { provider: string; id: string; target: string } }> }>(
    env.host,
    'list_artifacts',
    { query: '', conversationId: 2 },
    { conversationId: 1 },
  )
  assert.deepEqual(conv1Res.items.map((i) => i.id), ['art-1b', 'art-1'])
  assert.equal(conv1Res.items[1]!.label, 'notes-[REDACTED].md')
  assert.equal(conv1Res.items[0]!.reference.provider, MENTIONS_PLUGIN_ID)
  assert.equal(conv1Res.items[0]!.reference.id, 'artifact:art-1b')
  assert.equal(conv1Res.items[0]!.reference.target, 'artifact:art-1b')

  // 无上下文显式 conversationId 正常查询
  const conv2Res = await invokeMentions<{ items: Array<{ id: string }> }>(
    env.host,
    'list_artifacts',
    { conversationId: 2, query: '@json' },
  )
  assert.deepEqual(conv2Res.items.map((i) => i.id), ['art-2'])

  // 待命草稿态 profileId 干净返回空列表；不存在 profile / conversationId 报 404；缺上下文报 400
  const standby = await invokeMentions<{ items: unknown[] }>(env.host, 'list_artifacts', { profileId: 'assistant' })
  assert.deepEqual(standby.items, [])
  await assertRejectsCode(() => invokeMentions(env.host, 'list_artifacts', { profileId: 'ghost' }), 'not_found', 404)
  await assertRejectsCode(() => invokeMentions(env.host, 'list_artifacts', { conversationId: 9999 }), 'not_found', 404)
  await assertRejectsCode(() => invokeMentions(env.host, 'list_artifacts', {}), 'validation_error', 400)
})

test('HELMX_CONTEXT_RESOLVER_CAPABILITY_ID：安全文本、行切片、超限分流、二进制元数据、谱系校验与跨会话拦截', async (t) => {
  const marker = 'CREDENTIAL-XYZ-7741'
  const readCalls: Array<{ conversationId: number; artifactId: string; options?: ReadArtifactOptions }> = []
  let listConversationsCalls = 0

  const artifactsByConv = new Map<number, ArtifactMetadata[]>([
    [
      1,
      [
        {
          id: 'art-text',
          conversationId: 1,
          kind: 'upload',
          name: `report-${marker}.md`,
          path: 'artifacts/1/report.md',
          mimeType: 'text/markdown',
          size: 64,
          createdAt: 10,
        },
        {
          id: 'art-bin-pdf',
          conversationId: 1,
          kind: 'upload',
          name: 'spec.pdf',
          path: 'artifacts/1/spec.pdf',
          mimeType: 'application/pdf',
          size: 4096,
          createdAt: 20,
        },
        {
          id: 'art-octet-png',
          conversationId: 1,
          kind: 'registered',
          name: 'image.dat',
          path: 'artifacts/1/image.dat',
          mimeType: 'application/octet-stream',
          size: 16,
          createdAt: 30,
        },
        {
          id: 'art-huge',
          conversationId: 1,
          kind: 'spill',
          name: 'huge.log',
          path: 'artifacts/1/huge.log',
          mimeType: 'text/plain',
          size: ARTIFACT_MAX_RESOLVE_READ_BYTES + 128,
          createdAt: 40,
        },
        {
          id: 'art-stale-size-text',
          conversationId: 1,
          kind: 'upload',
          name: 'stale.log',
          path: 'artifacts/1/stale.log',
          mimeType: 'text/plain',
          size: 16,
          createdAt: 41,
        },
        {
          id: 'art-stale-size-octet',
          conversationId: 1,
          kind: 'upload',
          name: 'stale.bin',
          path: 'artifacts/1/stale.bin',
          mimeType: 'application/octet-stream',
          size: 16,
          createdAt: 42,
        },
        {
          id: 'art-io-fail',
          conversationId: 1,
          kind: 'upload',
          name: 'broken.txt',
          path: 'artifacts/1/broken.txt',
          mimeType: 'text/plain',
          size: 16,
          createdAt: 43,
        },
      ],
    ],
    [
      99,
      [
        {
          id: 'art-other-secret',
          conversationId: 99,
          kind: 'upload',
          name: 'other.txt',
          path: 'artifacts/99/other.txt',
          mimeType: 'text/plain',
          size: 20,
          createdAt: 50,
        },
      ],
    ],
    [
      404,
      [
        {
          id: 'art-orphan-deleted',
          conversationId: 404,
          kind: 'upload',
          name: 'orphan.txt',
          path: 'artifacts/404/orphan.txt',
          mimeType: 'text/plain',
          size: 16,
          createdAt: 60,
        },
      ],
    ],
  ])

  const bytesById = new Map<string, Uint8Array>([
    ['art-text', Buffer.from(`line1\nsecret=${marker}\nline3\nline4`, 'utf8')],
    ['art-octet-png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])],
    ['art-other-secret', Buffer.from('TOP SECRET CONV 99', 'utf8')],
    ['art-orphan-deleted', Buffer.from('DELETED PARENT ARTIFACT', 'utf8')],
  ])

  const env = await makeEnv(t, [], false, {
    redact: (text) => text.replaceAll(marker, '[REDACTED]'),
    listArtifactsImpl: async (conversationId) => artifactsByConv.get(conversationId) ?? [],
    readArtifactImpl: async (conversationId, artifactId, options) => {
      readCalls.push({ conversationId, artifactId, options })
      if (artifactId === 'art-stale-size-text' || artifactId === 'art-stale-size-octet') {
        throw new HelmxError(
          'artifact_too_large',
          `artifact '${artifactId}' exceeds limit`,
          413,
          {
            artifactId,
            actualBytes: ARTIFACT_MAX_RESOLVE_READ_BYTES + 256,
            maxBytes: options?.maxBytes ?? ARTIFACT_MAX_RESOLVE_READ_BYTES,
          },
        )
      }
      if (artifactId === 'art-io-fail') {
        throw Object.assign(new Error('disk EIO failure'), { code: 'EIO' })
      }
      const all = [...artifactsByConv.values()].flat()
      const meta = all.find((a) => a.id === artifactId)
      if (!meta) throw new HelmxError('not_found', `artifact not found: ${artifactId}`, 404)
      return { metadata: meta, bytes: bytesById.get(artifactId) ?? new Uint8Array() }
    },
  })
  const origListConversations = env.backend.listConversations.bind(env.backend)
  env.backend.listConversations = (filter) => {
    listConversationsCalls += 1
    return origListConversations(filter)
  }

  // 会话 2 为会话 1 的子会话，会话 3 为会话 1 的分叉会话，会话 4 指向已删除的父会话 404，会话 99 为无关会话
  env.backend.conversations.set(2, makeConversation(2, { parentConversationId: 1 }))
  env.backend.conversations.set(3, makeConversation(3, { forkedFrom: { conversationId: 1, entryId: 1 } }))
  env.backend.conversations.set(4, makeConversation(4, { parentConversationId: 404 }))
  env.backend.conversations.set(99, makeConversation(99))

  const resolver = env.host
    .consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
    .find((entry) => entry.pluginId === MENTIONS_PLUGIN_ID)!.impl

  const conv1 = env.backend.getConversation(1)
  const conv2 = env.backend.getConversation(2)
  const conv3 = env.backend.getConversation(3)
  const conv4 = env.backend.getConversation(4)
  const conv99 = env.backend.getConversation(99)

  // 1. 当前会话安全文本 + SecretStash 脱敏 + 行切片
  const textRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text', label: 'report' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.equal(textRes.content, 'line1\nsecret=[REDACTED]\nline3\nline4')
  assert.equal(textRes.content.includes(marker), false)
  assert.ok(textRes.contextHint?.includes('artifact:art-text'))
  assert.deepEqual(readCalls[0]?.options, { maxBytes: ARTIFACT_MAX_RESOLVE_READ_BYTES })

  const slicedRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text#L2-L3', label: 'report' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.equal(slicedRes.content, 'secret=[REDACTED]\nline3')
  assert.ok(slicedRes.contextHint?.includes('Lines 2-3'))

  // 1b. 部分超出末行时向下钳制并明确提示；起始行完全越界报 400 validation_error
  const overhangRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text#L3-L99', label: 'report' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.equal(overhangRes.content, 'line3\nline4')
  assert.ok(overhangRes.contextHint?.includes('Lines 3-4 of 4 (clamped from requested 99)'))

  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text#L10-L12', label: 'report' },
        conversation: conv1,
        maxBytes: 4096,
      }),
    'validation_error',
    400,
  )

  // 2. maxBytes 截断保留 UTF-8 完整性 + readMoreHint
  const truncatedRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text', label: 'report' },
    conversation: conv1,
    maxBytes: 12,
  })
  assert.ok(Buffer.byteLength(truncatedRes.content, 'utf8') <= 12)
  assert.ok((truncatedRes.totalBytes ?? 0) > 12)
  assert.ok(truncatedRes.readMoreHint?.includes('read_artifact'))

  // 3. 明确二进制 MIME 不读磁盘字节，直接诚实报告元数据与可操作预览/拉取方式
  const readCountBeforeBin = readCalls.length
  const pdfRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-bin-pdf', label: 'spec.pdf' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.equal(readCalls.length, readCountBeforeBin, '已知二进制 MIME 不应读取磁盘字节')
  assert.ok(pdfRes.content.includes('application/pdf'))
  assert.ok(pdfRes.content.includes('4096 bytes'))
  assert.ok(pdfRes.content.includes('[spec.pdf](artifact:art-bin-pdf)'))
  assert.ok(pdfRes.content.includes('helmx artifacts get art-bin-pdf'))

  // 4. application/octet-stream 实测含 NUL/PNG 魔数时诚实按二进制报告
  const octetRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-octet-png', label: 'image.dat' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.ok(octetRes.content.includes('Binary Artifact: image.dat'))
  assert.ok(octetRes.content.includes('helmx artifacts get art-octet-png'))

  // 5. 超限大文件不加载全量字节，诚实引导 read_artifact 分页/检索
  const readCountBeforeHuge = readCalls.length
  const hugeRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-huge', label: 'huge.log' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.equal(readCalls.length, readCountBeforeHuge, '超大产物不得读入内存')
  assert.ok(hugeRes.content.includes('Oversized Text Artifact: huge.log'))
  assert.ok(hugeRes.content.includes('read_artifact'))
  assert.equal(hugeRes.totalBytes, ARTIFACT_MAX_RESOLVE_READ_BYTES + 128)

  // 5b. 紧缩预算（maxBytes=120）下二进制与超限摘要同样严格守限并保留 readMoreHint
  const tightBinRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-bin-pdf', label: 'spec.pdf' },
    conversation: conv1,
    maxBytes: 120,
  })
  assert.ok(Buffer.byteLength(tightBinRes.content, 'utf8') <= 120)
  assert.ok(tightBinRes.readMoreHint?.includes('helmx artifacts get art-bin-pdf'))

  const tightHugeRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-huge', label: 'huge.log' },
    conversation: conv1,
    maxBytes: 120,
  })
  assert.ok(Buffer.byteLength(tightHugeRes.content, 'utf8') <= 120)
  assert.ok(tightHugeRes.readMoreHint?.includes('read_artifact'))

  // 5c. 登记尺寸小于实际磁盘大小时：host.readArtifact({ maxBytes }) 抛 413 artifact_too_large，
  // 文本产物转为 Oversized Text Artifact（含 read_artifact），非文本 octet-stream 转为 Oversized Artifact（不含 read_artifact），
  // 且磁盘 I/O 错误不得被吞成超限摘要。
  const staleTextRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-stale-size-text', label: 'stale.log' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.ok(staleTextRes.content.includes('Oversized Text Artifact: stale.log'))
  assert.ok(staleTextRes.content.includes('read_artifact'))
  assert.equal(staleTextRes.totalBytes, ARTIFACT_MAX_RESOLVE_READ_BYTES + 256)

  const staleOctetRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-stale-size-octet', label: 'stale.bin' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.ok(staleOctetRes.content.includes('Oversized Artifact: stale.bin'))
  assert.equal(staleOctetRes.content.includes('read_artifact'), false)
  assert.ok(staleOctetRes.content.includes('helmx artifacts get art-stale-size-octet'))
  assert.equal(staleOctetRes.totalBytes, ARTIFACT_MAX_RESOLVE_READ_BYTES + 256)

  await assert.rejects(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-io-fail', label: 'broken.txt' },
        conversation: conv1,
        maxBytes: 4096,
      }),
    (err: unknown) => !(err instanceof HelmxError) && (err as { code?: string }).code === 'EIO',
  )

  // 6. 子会话与分叉谱系可继承引用存活祖先产物；已删除父会话产物不继承
  const childRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text', label: 'report' },
    conversation: conv2,
    maxBytes: 4096,
  })
  assert.equal(childRes.content, 'line1\nsecret=[REDACTED]\nline3\nline4')
  const forkRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text', label: 'report' },
    conversation: conv3,
    maxBytes: 4096,
  })
  assert.equal(forkRes.content, 'line1\nsecret=[REDACTED]\nline3\nline4')

  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-orphan-deleted', label: 'orphan' },
        conversation: conv4,
        maxBytes: 4096,
      }),
    'not_found',
    404,
  )

  // 7. 跨无关会话引用统一返回不泄漏存在性的 scope 内 404 not_found，绝不扫描无关会话亦不触发 readArtifact
  const readCountBeforeCross = readCalls.length
  const listConvBeforeCross = listConversationsCalls
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-other-secret', label: 'other' },
        conversation: conv1,
        maxBytes: 4096,
      }),
    'not_found',
    404,
  )
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text', label: 'report' },
        conversation: conv99,
        maxBytes: 4096,
      }),
    'not_found',
    404,
  )
  assert.equal(readCalls.length, readCountBeforeCross, '跨会话拒绝前不得读取产物字节')
  assert.equal(listConversationsCalls, listConvBeforeCross, '不得为区分 403/404 扫描无关会话列表')

  // 8. 不存在产物报 404、非法引用报 400、取消信号报 499
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:does-not-exist', label: 'missing' },
        conversation: conv1,
        maxBytes: 4096,
      }),
    'not_found',
    404,
  )
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:../../etc/passwd', label: 'bad' },
        conversation: conv1,
        maxBytes: 4096,
      }),
    'validation_error',
    400,
  )
  const controller = new AbortController()
  controller.abort()
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'artifact:art-text', label: 'report' },
        conversation: conv1,
        maxBytes: 4096,
        signal: controller.signal,
      }),
    'aborted',
    499,
  )
})

test('HELMX_CONTEXT_RESOLVER_CAPABILITY_ID：profile:<id> 角色元数据、脱敏、委派规约、自引用与停用/缺失校验', async (t) => {
  const redactSecret = (text: string) => text.replace(/TOP_SECRET_KEY/g, '[REDACTED]')
  const env = await makeEnv(t, [createWorkflowPlugin(), makeManagedPlugin('plugin:managed')], true, {
    redact: redactSecret,
  })
  await seedProfile(
    env.profiles,
    env.dataDir,
    { id: 'reviewer', name: '代码评审', nodeId: 'gpu-1', cwd: '/srv/repo' },
    '# Reviewer\n只读安全审计专家（密钥 TOP_SECRET_KEY 不得泄漏）。',
  )
  await seedProfile(
    env.profiles,
    env.dataDir,
    { id: 'managed-bot', name: 'Managed Bot', managedByPlugin: 'plugin:managed' },
    '托管角色。',
  )

  const resolver = env.host
    .consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
    .find((entry) => entry.pluginId === MENTIONS_PLUGIN_ID)?.impl
  assert.ok(resolver !== undefined, 'builtin:mentions 应提供 context-resolver')
  const conv1 = env.backend.conversations.get(1)!

  // 1. 正常角色引用：包含元数据、脱敏摘要与明确委派规约（含派工工具参数指引与 /plan 诚实约束）
  const resolved = await resolver.resolve({
    reference: {
      provider: MENTIONS_PLUGIN_ID,
      id: 'profile:reviewer',
      label: '@reviewer · 代码评审',
      target: 'agent:reviewer',
    },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.ok(resolved.content.includes('Explicitly Mentioned Role: @reviewer (代码评审)'))
  assert.ok(resolved.content.includes('Profile ID: reviewer'))
  assert.ok(resolved.content.includes('gpu-1 · /srv/repo'))
  assert.ok(resolved.content.includes('[REDACTED]'))
  assert.equal(resolved.content.includes('TOP_SECRET_KEY'), false)
  assert.ok(resolved.content.includes('agentType="reviewer"'))
  assert.ok(resolved.content.includes('do NOT impersonate @reviewer'))
  assert.ok(resolved.content.includes('/plan'))

  // 2. 自引用当前会话所属角色：诚实说明直接处理，不自委派
  const selfRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'profile:assistant', label: '@assistant', target: 'agent:assistant' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.ok(selfRes.content.includes('own active profile'))
  assert.ok(selfRes.content.includes('rather than delegating to yourself'))

  // 3. 停用派工插件后：角色引用仍可诚实解析元数据，但显式提示无派工插件，禁止伪造派工
  await env.host.disable('builtin:workflow')
  const noDispatchRes = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'profile:reviewer', label: '@reviewer', target: 'agent:reviewer' },
    conversation: conv1,
    maxBytes: 4096,
  })
  assert.ok(noDispatchRes.content.includes('No dispatch plugin is currently active'))
  await env.host.enable('builtin:workflow')

  // 4. 托管插件停用报 409 plugin_disabled，不存在角色报 404 not_found，非法语法报 400 validation_error，取消信号报 499
  await env.host.disable('plugin:managed')
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'profile:managed-bot', label: '@managed-bot' },
        conversation: conv1,
        maxBytes: 4096,
      }),
    'plugin_disabled',
    409,
  )
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'profile:ghost', label: '@ghost' },
        conversation: conv1,
        maxBytes: 4096,
      }),
    'not_found',
    404,
  )
  for (const badId of ['profile:', 'profile:a b', 'profile:../etc', 'profile:a/b']) {
    await assertRejectsCode(
      () =>
        resolver.resolve({
          reference: { provider: MENTIONS_PLUGIN_ID, id: badId, label: badId },
          conversation: conv1,
          maxBytes: 4096,
        }),
      'validation_error',
      400,
    )
  }

  // 5. 紧凑预算下 UTF-8 安全截断
  const tight = await resolver.resolve({
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'profile:reviewer', label: '@reviewer' },
    conversation: conv1,
    maxBytes: 64,
  })
  assert.ok(Buffer.byteLength(tight.content, 'utf8') <= 64)
  assert.ok((tight.totalBytes ?? 0) > 64)
  assert.ok(tight.readMoreHint?.includes('core:profiles.get'))

  const controller = new AbortController()
  controller.abort()
  await assertRejectsCode(
    () =>
      resolver.resolve({
        reference: { provider: MENTIONS_PLUGIN_ID, id: 'profile:reviewer', label: '@reviewer' },
        conversation: conv1,
        maxBytes: 4096,
        signal: controller.signal,
      }),
    'aborted',
    499,
  )
})
