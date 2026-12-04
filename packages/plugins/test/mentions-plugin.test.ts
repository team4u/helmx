/**
 * builtin:mentions 跨 Profile 协作目录测试（真 PluginHost + 真 ProfileService
 * + 真文件系统；不 mock 计算结果）。
 *
 * 覆盖：
 * - 纯函数：SYSTEM.md 摘要提取（frontmatter/代码块/标题跳过、转义、码点截断）、
 *   目录排除规则（自身/humanSelectable/托管插件停用/runtime 无接管）、
 *   位置展示继承语义、目录 XML 渲染转义与 runtime 标注；
 * - 集成（真实 PluginHost）：before_turn 目录注入（fork/worker 类子会话同样
 *   注入、无派工工具不注入、工具剥离后不注入、遗留陈旧 mentions.catalog 清理）；
 *   workflow 插件停用/启用对目录的影响、候选增删改实时生效、
 *   候选 SYSTEM 缺失不告警不伪造、候选 IO 错误显式上抛；
 * - 动作契约：list_mentionable 幂等补全（上下文会话身份不可被 body 伪造、
 *   显式 conversationId 校验、query 过滤、不再按父链排除子会话、schema 输出校验）、
 *   composerCompleter 声明进入 listUi 且停用即消失。
 * runner: tsx --test；每项 timeout: 60_000。
 */
import test from 'node:test'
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

// ---------------------------------------------------------------------------
// 测试基建
// ---------------------------------------------------------------------------

const makeConversation = (id: number, over: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id, ...over })

interface ControlledBackend extends PluginHostBackend {
  conversations: Map<number, ConversationSummary>
  notifications: Array<{ title: string; body: string; level: string }>
}

class MemorySessionDocStore {
  readonly store = new Map<string, string>()
  get(_pluginId: string, name: string, conversationId: number): string | undefined {
    return this.store.get(`${name}\0${conversationId}`)
  }
  put(_pluginId: string, name: string, conversationId: number, valueJson: string): void {
    this.store.set(`${name}\0${conversationId}`, valueJson)
  }
  delete(_pluginId: string, name: string, conversationId: number): void {
    this.store.delete(`${name}\0${conversationId}`)
  }
  // 本 fake 键不含 pluginId（仅 name\0cid），无法按插件区分；测试不依赖卸载清理，空实现。
  deletePlugin(_pluginId: string): void {}
  listConversationIds(): number[] {
    return []
  }
  async flush(): Promise<void> {}
}

function makeControlledBackend(options: {
  onlineNodes?: Set<string>
  executionEnvImpl?: (nodeId: string, cwd: string) => ExecutionEnv
  scanNodeTreeImpl?: (
    nodeId: string,
    rootPath: string,
    opts?: EnvScanTreeOptions,
    signal?: AbortSignal,
  ) => Promise<EnvScanTreeResult>
} = {}): ControlledBackend {
  const fabric = createEnvFabric({})
  const onlineNodes = options.onlineNodes
  const conversations = new Map<number, ConversationSummary>()
  conversations.set(1, makeConversation(1))
  const notifications: Array<{ title: string; body: string; level: string }> = []
  const backend: ControlledBackend = {
    ...createPluginHostBackendFixture(),
    conversations,
    notifications,
    nodeIpc: {
      isOnline: (nodeId) => (nodeId === 'local' ? true : onlineNodes !== undefined ? onlineNodes.has(nodeId) : fabric.execution.isOnline(nodeId)),
    },
    executionEnv: (nodeId, cwd) =>
      options.executionEnvImpl !== undefined ? options.executionEnvImpl(nodeId, cwd) : fabric.execution.envFor(nodeId, cwd),
    scanNodeTree: (nodeId, rootPath, opts, signal) =>
      options.scanNodeTreeImpl !== undefined
        ? options.scanNodeTreeImpl(nodeId, rootPath, opts, signal)
        : fabric.execution.scanTree(nodeId, rootPath, opts, signal),
    async dispatchTrigger() {},
    async deliverAgentReport() {},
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
    listConversations() {
      return [...conversations.values()]
    },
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
    manageConversation() {
      return () => {}
    },
    markConversationOwnership() {},
    async createAsk() {
      throw new HelmxError('unsupported', 'test', 400)
    },
    async cancelAsk() {},
    onEvent() {
      return () => {}
    },
    async spawnAgent() {
      return {}
    },
    async runGate() {
      return { ok: true, output: '' }
    },
    async execEnv() {
      throw new HelmxError('unsupported', 'fixture', 501)
    },
    emitEvent(type: string, payload: unknown) {
      if (type === 'notification') notifications.push(payload as { title: string; body: string; level: string })
    },
  }
  return backend
}

/** 占位插件（验证 managedByPlugin 随插件启停显示/隐藏）。 */
function makeManagedPlugin(id: string): PluginDefinition {
  return {
    id,
    name: `managed ${id}`,
    definePlugin() {},
  }
}

/** 默认优先级剥离派工工具的钩子插件（模拟路由模式收敛后无派工工具）。 */
function makeToolStripperPlugin(names: string[]): PluginDefinition {
  const strip = new Set(names)
  return {
    id: 'test:tool-stripper',
    name: 'tool stripper',
    definePlugin(ctx) {
      ctx.hook.onBeforeTurn((turn) => {
        const tools = turn.tools.filter((t) => !strip.has(t.name))
        return { action: 'transform', value: { ...turn, tools } }
      })
    },
  }
}

function tool(name: string) {
  return { name, description: name, inputSchema: { type: 'object' as const } }
}

interface Env {
  dataDir: string
  host: PluginHost
  backend: ControlledBackend
  profiles: ProfileService
  close(): Promise<void>
}

async function makeEnv(
  extraPlugins: PluginDefinition[] = [],
  withSessionDocs = false,
  backendOpts?: {
    onlineNodes?: Set<string>
    executionEnvImpl?: (nodeId: string, cwd: string) => ExecutionEnv
    scanNodeTreeImpl?: (
      nodeId: string,
      rootPath: string,
      opts?: EnvScanTreeOptions,
      signal?: AbortSignal,
    ) => Promise<EnvScanTreeResult>
  },
): Promise<Env> {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-profile-collab-'))
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  const backend = Object.assign(makeControlledBackend(backendOpts), createProfileFileHost(dataDir, profiles))
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(),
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

/** 写候选 Profile（真实 ProfileService 落盘）+ SYSTEM.md。 */
async function seedProfile(
  profiles: ProfileService,
  dataDir: string,
  input: Partial<Profile> & { id: string },
  systemMd?: string,
): Promise<void> {
  await profiles.save({ tags: [], ...input } as never)
  if (systemMd !== undefined) {
    writeFileSync(join(dataDir, 'profiles', input.id, 'SYSTEM.md'), systemMd)
  }
}

// ---------------------------------------------------------------------------
// 纯函数：SYSTEM.md 摘要提取
// ---------------------------------------------------------------------------

test('extractSystemSummary：跳过 frontmatter / 代码块 / 标题，取首个自然段', { timeout: 60_000 }, () => {
  const md = [
    '---',
    'name: 秘密元数据',
    'secret: 不应出现在摘要',
    '---',
    '# 角色标题',
    '',
    '数据库迁移专家，专注 PostgreSQL 与大数据量表结构演进。',
    '第二行同段落也会折叠。',
    '',
    '后续段落不取。',
  ].join('\n')
  const summary = extractSystemSummary(md)
  assert.equal(summary, '数据库迁移专家，专注 PostgreSQL 与大数据量表结构演进。 第二行同段落也会折叠。')
  assert.ok(!summary!.includes('秘密元数据'), 'frontmatter 不进入摘要')
  assert.ok(!summary!.includes('角色标题'), '标题行不进入摘要')
})

test('extractSystemSummary：围栏代码块与列表/引用/HTML 行跳过', { timeout: 60_000 }, () => {
  const md = [
    '```yaml',
    '# 代码内的伪标题',
    'db: config',
    '```',
    '- 列表项不是自然段',
    '> 引用行也不是',
    '<div>html 标签行跳过</div>',
    '| 表格 | 行 |',
    '真正的自然段在这里。',
  ].join('\n')
  assert.equal(extractSystemSummary(md), '真正的自然段在这里。')
})

test('extractSystemSummary：无自然段返回 undefined（不伪造）', { timeout: 60_000 }, () => {
  assert.equal(extractSystemSummary('# 只有标题\n\n---\nfrontmatter 未闭合也安全'), undefined)
  assert.equal(extractSystemSummary(''), undefined)
  assert.equal(extractSystemSummary('   \n\n'), undefined)
  assert.equal(extractSystemSummary('```\nall code\n```'), undefined)
})

test('extractSystemSummary 与 truncateCodePoints：100 码点截断（代理对计 1）', { timeout: 60_000 }, () => {
  const long = '首段 ' + '字'.repeat(200)
  const summary = extractSystemSummary(long)!
  assert.ok([...summary].length <= PROFILE_SUMMARY_MAX_CODEPOINTS)
  assert.ok(summary.endsWith('…'), '截断加省略号')
  const emoji = '😀'.repeat(150) // 代理对
  assert.equal([...truncateCodePoints(emoji, 10)].length, 10)
  assert.equal(truncateCodePoints('short', 100), 'short')
})

// ---------------------------------------------------------------------------
// 纯函数：目录排除规则与渲染
// ---------------------------------------------------------------------------

test('isCollaborationCandidate：排除自身与托管插件停用 Profile', { timeout: 60_000 }, () => {
  const base = { id: 'coder', name: 'Coder' } as Profile
  assert.equal(isCollaborationCandidate({ ...base, id: 'assistant' }, 'assistant', new Set()), false, '排除自身')
  assert.equal(
    isCollaborationCandidate({ ...base, managedByPlugin: 'ext:managed-plugin' }, 'assistant', new Set()),
    false,
    '托管插件未启用',
  )
  assert.equal(
    isCollaborationCandidate({ ...base, managedByPlugin: 'ext:managed-plugin' }, 'assistant', new Set(['ext:managed-plugin'])),
    true,
    '托管插件已启用',
  )
  assert.equal(isCollaborationCandidate(base, 'assistant', new Set()), true, '普通 Profile 通过')
})

test('toCatalogEntry 与 describePosition 继承语义', { timeout: 60_000 }, () => {
  const native = toCatalogEntry({ id: 'coder', name: 'Coder' } as Profile)
  assert.equal(describePosition(native), undefined, '无显式配置 → 继承（不谎报 local）')

  const pinned = toCatalogEntry({
    id: 'ops',
    name: 'Ops',
    nodeId: 'node-a',
    cwd: '/top/cwd',
  } as Profile)
  assert.equal(pinned.cwd, '/top/cwd')
  assert.equal(describePosition(pinned), 'node-a · /top/cwd')

  const nodeOnly = toCatalogEntry({ id: 'n', name: 'N', nodeId: 'node-b' } as Profile)
  assert.equal(describePosition(nodeOnly), 'node-b · 继承当前会话目录', '部分显式时明确标注继承项')
  assert.ok(describeHint({ ...nodeOnly, summary: undefined }).includes('node-b'), 'hint 含显式节点')
  assert.ok(
    describeHint({ id: 'p', name: 'P', summary: undefined }).includes(
      '继承当前会话节点与目录',
    ),
    '全继承时 hint 明确标注',
  )
})

test('renderProfileCatalogSection：动态字段 XML 转义与边界指引', { timeout: 60_000 }, () => {
  const section = renderProfileCatalogSection(
    [
      { id: 'coder', name: 'C&A<>"', summary: '专&注<迁移>' },
      { id: 'ops', name: 'Ops', nodeId: 'node-a', cwd: '/ws' },
    ],
    { dispatchToolNames: ['subagent'] },
  )
  assert.ok(section.includes('id="coder" name="C&amp;A&lt;&gt;&quot;"'))
  assert.ok(section.includes('专&amp;注&lt;迁移&gt;'), '摘要正文转义')
  assert.ok(section.includes('at="node-a · /ws"'))
  assert.ok(section.includes('不自动读取对方 SYSTEM/MEMORY 全文'))
  assert.ok(section.includes('当前会话有权使用的产物'))
  assert.ok(section.includes('没有自动文件同步'))
  assert.ok(!/\p{Extended_Pictographic}/u.test(section), '无 Emoji')

  const noTools = renderProfileCatalogSection([{ id: 'x', name: 'X' }], {
    dispatchToolNames: [],
  })
  assert.ok(noTools.includes('本回合无派工工具'))
})

// ---------------------------------------------------------------------------
// 集成：before_turn 目录注入
// ---------------------------------------------------------------------------

test('before_turn：顶层 + 有派工工具时注入 mentions.catalog；候选实时重读', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' }, '# Coder\n\n擅长重构与测试。')
    const turn = {
      conversation: makeConversation(1),
      sections: [],
      tools: [tool('subagent'), tool('SubagentWorkflow')],
      inputs: [],
      messages: [],
    }
    const result = await env.host.runHook('before_turn', turn as never)
    assert.ok(result.action === 'transform')
    const catalog = sectionsOf(result, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalog, '顶层且有派工工具 → 注入目录')
    assert.ok(catalog.text.includes('id="coder"'))
    assert.ok(catalog.text.includes('擅长重构与测试'), '候选 SYSTEM 摘要进入目录')
    assert.ok(!catalog.text.includes('id="assistant"'), '排除自身')

    // 增删改实时生效：删 coder、加 ops
    await env.profiles.delete('coder')
    await seedProfile(env.profiles, env.dataDir, { id: 'ops', name: '运维' }, '# Ops\n外部执行。')
    const again = await env.host.runHook('before_turn', { ...turn, sections: [] } as never)
    const againCatalog = sectionsOf(again, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    if (againCatalog === undefined) throw new Error('增删改后应保留 mentions.catalog')
    assert.ok(againCatalog.text.includes('id="ops"'))
    assert.ok(!againCatalog.text.includes('id="coder"'), '删除的候选下次回合消失')
  } finally {
    await env.close()
  }
})

test('before_turn：子会话不再一刀切排除；无派工工具不注入（workflow 停用 / 工具被剥离）', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码' })
    const parentTurn = {
      conversation: makeConversation(1),
      sections: [],
      tools: [tool('subagent')],
      inputs: [],
      messages: [],
    }
    // 顶层有工具 → 注入
    const topLevel = await env.host.runHook('before_turn', parentTurn as never)
    const topLevelSections = sectionsOf(topLevel, parentTurn)
    assert.ok(topLevelSections.some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))

    // 子会话（parentConversationId 存在，如 fork / Swarm worker）有工具同样
    // 注入：不再按父链一刀切（真正子代理由 builtin:workflow 钩子剥离工具后
    // 在此自然不注入）。
    const subTurn = {
      ...parentTurn,
      conversation: makeConversation(2, { parentConversationId: 1 }),
    }
    const sub = await env.host.runHook('before_turn', subTurn as never)
    assert.ok(sectionsOf(sub, subTurn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID), 'fork/worker 类子会话同样注入（不再父链一刀切）')

    // 顶层但派工工具被默认优先级钩子剥离（模拟路由模式收敛）→ 低优先级目录钩子看到最终清单，移除/不注入
    const stripperEnv = await makeEnv([createWorkflowPlugin(), makeToolStripperPlugin(['subagent', 'SubagentWorkflow'])], true)
    try {
      const stripped = await stripperEnv.host.runHook('before_turn', parentTurn as never)
      assert.ok(
        !sectionsOf(stripped, parentTurn).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID),
        '工具剥离后不注入（不教唆幻影工具）',
      )
    } finally {
      await stripperEnv.close()
    }

    // builtin:workflow 停用 → listTools 不再含派工工具 → 按实际清单不注入
    await env.host.disable('builtin:workflow')
    const noWorkflowTurn = { ...parentTurn, sections: [], tools: dispatchToolsOf(env.host) }
    const noWorkflow = await env.host.runHook('before_turn', noWorkflowTurn as never)
    const noWorkflowSections = sectionsOf(noWorkflow, noWorkflowTurn)
    assert.ok(!noWorkflowSections.some((s) => s.id === MENTIONS_CATALOG_SECTION_ID), 'workflow 停用不注入')

    // 重新启用 → 恢复注入（启停下次回合生效）
    await env.host.enable('builtin:workflow')
    const reEnabledTurn = { ...parentTurn, sections: [], tools: dispatchToolsOf(env.host) }
    const reEnabled = await env.host.runHook('before_turn', reEnabledTurn as never)
    const reEnabledSections = sectionsOf(reEnabled, reEnabledTurn)
    assert.ok(reEnabledSections.some((s) => s.id === MENTIONS_CATALOG_SECTION_ID), '重新启用恢复注入')
  } finally {
    await env.close()
  }
})

/** 从真实 PluginHost.listTools 派生本回合工具清单（启停即时反映，不手造幻影）。 */
function dispatchToolsOf(host: PluginHost): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return host.listTools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> }))
}

interface TurnLike {
  conversation: ConversationSummary
  sections: Array<{ id: string; text: string }>
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  inputs: unknown[]
  messages: Array<Record<string, unknown>>
}

/** 提取钩子链后的最终 sections（continue 时用原 turn sections，不断言 transform）。 */
function sectionsOf(result: { action: string; value?: unknown }, turn: TurnLike): Array<{ id: string; text: string }> {
  return result.action === 'transform' ? (result.value as TurnLike).sections : turn.sections
}

test('before_turn：托管插件停用隐藏其 Profile', { timeout: 60_000 }, async () => {
  const managedPlugin = makeManagedPlugin('test:rt')
  const env = await makeEnv([managedPlugin, createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, {
      id: 'custom-worker',
      name: '托管插件工人',
      managedByPlugin: 'test:rt',
    })
    const turn = {
      conversation: makeConversation(1),
      sections: [],
      tools: [tool('subagent')],
      inputs: [],
      messages: [],
    }
    const first = await env.host.runHook('before_turn', turn as never)
    const catalog = sectionsOf(first, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    if (catalog === undefined) throw new Error('启用托管插件 Profile 后应保留 mentions.catalog')
    assert.ok(catalog.text.includes('id="custom-worker"'), '启用插件的托管 Profile 进入目录')

    await env.host.disable('test:rt')
    const after = await env.host.runHook('before_turn', { ...turn, sections: [] } as never)
    const afterSections = after.action === 'transform' ? after.value.sections : turn.sections
    const afterCatalog = afterSections.find((s: { id: string }) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(
      afterCatalog === undefined || !afterCatalog.text.includes('custom-worker'),
      '托管插件停用后隐藏其托管 Profile（目录为空时不注入）',
    )
  } finally {
    await env.close()
  }
})

test('before_turn：候选 SYSTEM 缺失不告警不伪造；IO 错误显式上抛（不吞）', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码' })
    // 新建 Profile 会落默认 SYSTEM.md；显式删除模拟候选资产缺失（目录注入、无 summary、不发告警）
    unlinkSync(join(env.dataDir, 'profiles', 'coder', 'SYSTEM.md'))
    const turn = {
      conversation: makeConversation(1),
      sections: [],
      tools: [tool('subagent')],
      inputs: [],
      messages: [],
    }
    const result = await env.host.runHook('before_turn', turn as never)
    const catalog = sectionsOf(result, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalog, '候选缺 SYSTEM 不阻断目录注入')
    assert.ok(/<profile id="coder" name="编码" mention="@coder"( at="[^"]*")?><\/profile>/.test(catalog.text), 'summary 空元素（不伪造）')
    assert.equal(env.backend.notifications.length, 0, '候选缺失不告警（告警纪律只针对当前会话资产）')

    // 候选 SYSTEM 变为不可读（EISDIR）：以目录冒充 SYSTEM.md 注入 IO 错误——全平台有效（chmod 000 在
    // Windows 无效、在 root 下也不生效），读取目录在 Linux/Windows 均显式报 EISDIR；
    // 钩子链必须显式失败（hook_execution_failed），不静默降级为空 summary。
    const denied = join(env.dataDir, 'profiles', 'coder', 'SYSTEM.md')
    writeFileSync(denied, '# x\n正文')
    unlinkSync(denied)
    mkdirSync(denied)
    await assert.rejects(
      () => env.host.runHook('before_turn', { ...turn, sections: [] } as never),
      (err: unknown) => err instanceof HelmxError && err.code === 'hook_execution_failed',
      'IO 错误必须显式失败',
    )
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 动作契约：list_mentionable
// ---------------------------------------------------------------------------

test('list_mentionable：上下文会话为真实身份来源；Workflow 启停实时影响候选', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' })
    env.backend.conversations.set(2, makeConversation(2, { profileId: 'coder', parentConversationId: 1 }))

    // 有调用上下文：忽略 input.conversationId（不可被 body 伪造身份）
    const byContext = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID,
      'list_mentionable',
      { query: '', conversationId: 999 },
      { conversationId: 1 },
    )) as { items: Array<{ id: string }> }
    assert.ok(byContext.items.some((i) => i.id === 'coder'), '上下文会话 1（assistant）的候选包含 coder')

    await env.host.disable('builtin:workflow')
    const disabled = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '', conversationId: 1 }, { conversationId: 1 },
    )) as { items: unknown[] }
    assert.equal(disabled.items.length, 0, 'Workflow 停用时不推荐无法调用的角色')
    await env.host.enable('builtin:workflow')
    const enabled = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '', conversationId: 1 }, { conversationId: 1 },
    )) as { items: Array<{ id: string }> }
    assert.ok(enabled.items.some((i) => i.id === 'coder'), 'Workflow 重新启用后候选恢复')

    // 无上下文 + 显式 conversationId：真实 getConversation 校验。补全面不再
    // 按父链排除（fork / Swarm worker 同样有父链但应保留协作能力；真正
    // 子代理的回合级剥离由 builtin:workflow 钩子完成），有插件即有候选。
    const subCtx = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { conversationId: 2 })) as {
      items: Array<{ id: string }>
    }
    assert.ok(subCtx.items.length > 0, '子会话上下文不再按父链一刀切排除（fork/worker 误伤修复）')
    assert.ok(!subCtx.items.some((i) => i.id === 'coder'), '排除规则仍生效：自身 Profile 不进候选')

    // 无上下文 + 失效显式目标 → 404
    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { conversationId: 404 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found',
    )

    // 无上下文 + 无显式目标 → validation_error（不猜测默认会话）
    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', {}),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
    )
  } finally {
    await env.close()
  }
})

test('list_mentionable：输出 schema 严格（label/hint/insertText/icon 契约）与 query 过滤', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' }, '# C\n数据库迁移专家。')
    await seedProfile(env.profiles, env.dataDir, { id: 'reviewer', name: '评审' }, '# R\n代码评审。')

    const all = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as {
      items: Array<{ id: string; label: string; insertText: string; hint: string; icon: string }>
    }
    assert.equal(all.items.length, 2)
    const coder = all.items.find((i) => i.id === 'coder')!
    assert.equal(coder.label, '@coder · 编码专家')
    assert.equal(coder.insertText, '@coder ')
    assert.equal(coder.icon, 'bot')
    assert.ok(coder.hint.includes('数据库迁移专家'), 'hint 含摘要')
    assert.ok(coder.hint.includes('继承当前会话节点与目录'), 'hint 含位置继承说明')

    // query 过滤（id / name / summary 模糊命中）
    const filtered = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '迁移' }, { conversationId: 1 })) as {
      items: Array<{ id: string }>
    }
    assert.deepEqual(filtered.items.map((i) => i.id), ['coder'])

    const none = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '不存在的词' }, { conversationId: 1 })) as {
      items: unknown[]
    }
    assert.equal(none.items.length, 0)
  } finally {
    await env.close()
  }
})

test('list_mentionable：幂等只读（补全源绑定契约）且无副作用', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码' })
    const manifest = env.host.listActions().find((a) => a.pluginId === MENTIONS_PLUGIN_ID && a.id === 'list_mentionable')
    assert.ok(manifest, '动作进入 manifest（HTTP / CLI 自动映射）')
    assert.equal(manifest.idempotent, true, '幂等声明（composerCompleter action 源前置条件）')
    const before = JSON.stringify((env.host as unknown as { docs: MemoryDocStore }).docs ?? [])
    await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })
    await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })
    assert.equal(before, JSON.stringify((env.host as unknown as { docs: MemoryDocStore }).docs ?? []), '重复调用零写入')
    assert.equal(env.backend.notifications.length, 0)
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// UI 贡献：composerCompleter 声明与生命周期
// ---------------------------------------------------------------------------

test('composerCompleter：@ 触发 action 源声明进入 listUi（角色与工作区文件），停用后完整移除，重启用恢复', { timeout: 60_000 }, async () => {
  const env = await makeEnv()
  try {
    const completers = env.host
      .listUi()
      .filter((u) => u.surface === 'composer.completer' && u.pluginId === MENTIONS_PLUGIN_ID)
    assert.equal(completers.length, 2)
    type CompleterSpecLike = {
      id: string
      label: { en: string; 'zh-CN': string }
      trigger: string
      source: { kind: string; actionId: string }
      priority?: number
    }
    const specs = completers.map((c) => c.spec as CompleterSpecLike)
    const roleSpec = specs.find((s) => s.id === MENTIONS_COMPLETER_ID)
    assert.ok(roleSpec, '应注册 role-mentions 补全源')
    assert.equal(roleSpec.trigger, '@')
    assert.equal(roleSpec.source.kind, 'action')
    assert.equal(roleSpec.source.actionId, 'list_mentionable')
    assert.equal(roleSpec.priority, 100, '插件源间排序声明（不冒称高于宿主内置源）')

    const filesSpec = specs.find((s) => s.id === WORKSPACE_FILES_COMPLETER_ID)
    assert.ok(filesSpec, '应注册 workspace-files 补全源')
    assert.deepEqual(filesSpec.label, { en: 'Workspace Files', 'zh-CN': '工作区文件' })
    assert.equal(filesSpec.trigger, '@')
    assert.equal(filesSpec.source.kind, 'action')
    assert.equal(filesSpec.source.actionId, 'list_workspace_files')
    assert.equal(filesSpec.priority, 60)

    await env.host.disable(MENTIONS_PLUGIN_ID)
    assert.deepEqual(
      env.host.listUi().filter((u) => u.pluginId === MENTIONS_PLUGIN_ID),
      [],
      '停用 builtin:mentions 后 UI 贡献彻底消失',
    )
    assert.equal(
      env.host.listActions().some((a) => a.pluginId === MENTIONS_PLUGIN_ID),
      false,
      '停用 builtin:mentions 后 action 清单彻底消失',
    )

    await env.host.enable(MENTIONS_PLUGIN_ID)
    assert.equal(
      env.host.listUi().filter((u) => u.surface === 'composer.completer' && u.pluginId === MENTIONS_PLUGIN_ID).length,
      2,
      '重新启用 builtin:mentions 后两个 UI 贡献恢复',
    )
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 兼容回归：不覆盖已有 sections 且陈旧 mentions.catalog 自动清理
// ---------------------------------------------------------------------------

test('回归：不覆盖 profile.system 等既有段落；陈旧 mentions.catalog 在失去派工工具后被剥离', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码' }, '# C\n摘要。')
    const turn = {
      conversation: makeConversation(1),
      sections: [{ id: 'profile.system', text: '# Assistant' }],
      tools: [tool('subagent')],
      inputs: [],
      messages: [],
    }
    const result = await env.host.runHook('before_turn', turn as never)
    const ids = sectionsOf(result, turn).map((s) => s.id)
    assert.ok(ids.includes('profile.system'), '既有 profile.system 段落保留')
    assert.ok(ids.includes(MENTIONS_CATALOG_SECTION_ID), '协作目录注入新增')
    assert.ok(ids.indexOf('profile.system') < ids.indexOf(MENTIONS_CATALOG_SECTION_ID), 'SYSTEM 先于协作目录')

    // 若携带陈旧 mentions.catalog 但工具列表不再包含派工工具，应剥离陈旧节且不重复注入
    const staleTurn = {
      conversation: makeConversation(1),
      sections: [
        { id: 'profile.system', text: '# Assistant' },
        { id: MENTIONS_CATALOG_SECTION_ID, text: 'stale' },
      ],
      tools: [],
      inputs: [],
      messages: [],
    }
    const stripped = await env.host.runHook('before_turn', staleTurn as never)
    const strippedIds = sectionsOf(stripped, staleTurn).map((s) => s.id)
    assert.deepEqual(strippedIds, ['profile.system'])
  } finally {
    await env.close()
  }
})

test('list_mentionable：CLI --current 形态（仅上下文会话，input 完全省略目标与 query）', { timeout: 60_000 }, async () => {
  // 动态命令只把 --current 写入外层 body.conversationId（即 PluginActionContext），
  // input 不自动回填；本用例验证该形态下 handler 能从 context 解析且 query 缺省 ''。
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码' })
    const cliForm = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', {}, { conversationId: 1 })) as {
      items: Array<{ id: string; label: string }>
    }
    assert.deepEqual(
      cliForm.items.map((i) => i.id),
      ['coder'],
      '空 input + 上下文会话 → 全量候选（query 缺省不过滤）',
    )
    assert.equal(cliForm.items[0]!.label, '@coder · 编码')
  } finally {
    await env.close()
  }
})

test('list_mentionable：待命草稿态支持显式 profileId（无会话时校验真实角色，有会话上下文时不可伪造）', { timeout: 60_000 }, async () => {
  const env = await makeEnv([createWorkflowPlugin()], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'coder', name: '编码专家' }, '# C\n后端开发。')
    await seedProfile(env.profiles, env.dataDir, { id: 'reviewer', name: '代码评审' }, '# R\n代码评审。')

    // 无会话上下文 + 显式 profileId：排除自身，返回其余可用协作角色
    const standby = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '', profileId: 'coder' })) as {
      items: Array<{ id: string; insertText: string }>
    }
    assert.deepEqual(
      standby.items.map((i) => i.id).sort(),
      ['assistant', 'reviewer'],
      '待命草稿态按 profileId 排除自身并返回可用Mention roles',
    )
    assert.ok(!standby.items.some((i) => i.id === 'coder'), '排除自身 Profile')

    // query 过滤生效
    const filtered = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: 'rev', profileId: 'coder' })) as {
      items: Array<{ id: string; insertText: string }>
    }
    assert.deepEqual(filtered.items.map((i) => i.id), ['reviewer'])
    assert.equal(filtered.items[0]!.insertText, '@reviewer ')

    // 不存在的 profileId -> 404 not_found（绝不猜测或放行）
    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { profileId: 'ghost' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found',
    )

    // 有会话上下文（conv 1 属 assistant）时不得被 input.profileId 冒充成 coder
    const contextWins = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID,
      'list_mentionable',
      { query: '', profileId: 'coder' },
      { conversationId: 1 },
    )) as { items: Array<{ id: string }> }
    assert.ok(contextWins.items.some((i) => i.id === 'coder'), '有调用上下文时以会话所属 assistant 为准')
    assert.ok(!contextWins.items.some((i) => i.id === 'assistant'), '有调用上下文时仍排除会话自身 assistant')
  } finally {
    await env.close()
  }
})

test('failed-while-enabled 插件：托管 Profile 与派工能力均不得视为 active', { timeout: 60_000 }, async () => {
  const basePlugin: PluginDefinition = {
    id: 'dep:base',
    name: 'Base',
    definePlugin() {},
  }
  const managedDep: PluginDefinition = {
    id: 'ext:managed-dep',
    name: 'Managed Dep',
    dependencies: ['dep:base'],
    definePlugin() {},
  }
  const env = await makeEnv([basePlugin, managedDep, createWorkflowPlugin()], true)
  try {
    await env.backend.skills.ensureSkill(
      {
        id: 'dep-skill',
        skillMd: '---\nname: dep-skill\ndescription: managed by ext:managed-dep\nmanagedByPlugin: ext:managed-dep\n---\n# Dep Skill\nBody',
        references: {},
      },
      'ext:managed-dep',
    )
    await seedProfile(
      env.profiles,
      env.dataDir,
      { id: 'dep-bot', name: '依赖机器人', managedByPlugin: 'ext:managed-dep' },
      '# DepBot\n负责专项分析。',
    )
    await seedProfile(env.profiles, env.dataDir, { id: 'plain-coder', name: '普通编码' }, '# Coder\n日常开发。')

    const makeTurn = () => ({
      conversation: makeConversation(1),
      sections: [],
      tools: [tool('subagent'), tool('SubagentWorkflow')],
      inputs: [],
      messages: [],
    })

    // 1. 正常 active 时：托管 Profile 出现在 <available_profiles>
    const beforeFail = await env.host.runHook('before_turn', makeTurn() as never)
    assert.equal(beforeFail.action, 'transform')
    const catalogBefore = sectionsOf(beforeFail, makeTurn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalogBefore?.text.includes('id="dep-bot"'), '活跃时托管 Profile 应出现在 <available_profiles>')

    // 2. 强停依赖 dep:base → ext:managed-dep 落入真实 enabled=true, status='failed'
    await env.host.disable('dep:base', { force: true })
    const depSummary = env.host.list().find((p) => p.id === 'ext:managed-dep')
    assert.equal(depSummary?.enabled, true)
    assert.equal(depSummary?.status, 'failed')

    // 2a. before_turn 不得再注入 failed-while-enabled 托管 Profile（普通 Profile 仍保留）
    const afterFail = await env.host.runHook('before_turn', makeTurn() as never)
    assert.equal(afterFail.action, 'transform')
    const catalogAfter = sectionsOf(afterFail, makeTurn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(!(catalogAfter?.text.includes('id="dep-bot"') ?? false), 'failed-while-enabled 插件托管 Profile 不得进入 <available_profiles>')
    assert.ok(catalogAfter?.text.includes('id="plain-coder"'), '普通 Profile 不受影响')

    // 2c. list_mentionable 同样排除 failed-while-enabled 插件托管 Profile
    const mentionable = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: '' }, { conversationId: 1 })) as {
      items: Array<{ id: string }>
    }
    assert.deepEqual(mentionable.items.map((i) => i.id), ['plain-coder'])

    // 3. 派工工具判定同样按 active 谓词：即使某插件摘要仍挂着 tools=['subagent']，只要 enabled=true, status='failed' 即不视为具备派工能力
    const origList = env.host.list.bind(env.host)
    env.host.list = () =>
      origList().map((p) =>
        p.id === 'builtin:workflow'
          ? {
              ...p,
              enabled: true,
              status: 'failed' as const,
              error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' as const },
              tools: ['subagent', 'SubagentWorkflow'],
            }
          : p,
      )
    const mentionWithFailedDispatch = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID,
      'list_mentionable',
      { query: '' },
      { conversationId: 1 },
    )) as { items: Array<{ id: string }> }
    assert.deepEqual(mentionWithFailedDispatch.items, [], '派工插件为 enabled=true, status=failed 时 list_mentionable 不得暴露协作目录')
    const turnWithFailedDispatch = await env.host.runHook('before_turn', makeTurn() as never)
    const catalogWithFailedDispatch = sectionsOf(turnWithFailedDispatch, makeTurn()).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.equal(catalogWithFailedDispatch, undefined, '派工插件为 enabled=true, status=failed 时 before_turn 不得注入 <available_profiles>')
  } finally {
    await env.close()
  }
})

test('before_turn 与 list_mentionable：仅启用 Swarm（经 helmx.dispatch-tools 声明 swarm_dispatch_worker、无 workflow）时仍暴露协作目录', { timeout: 60_000 }, async () => {
  const swarmLikePlugin: PluginDefinition = {
    id: 'test:swarm-dispatch',
    name: 'Swarm Dispatch Fixture',
    definePlugin(ctx) {
      ctx.tool({
        name: 'swarm_dispatch_worker',
        description: 'Dispatch a swarm worker',
        inputSchema: { type: 'object', properties: {} },
        execute: () => ({ ok: true }),
      })
      ctx.provide('helmx.dispatch-tools', { toolNames: ['swarm_dispatch_worker'] })
    },
  }
  const env = await makeEnv([swarmLikePlugin], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'reviewer', name: '评审专家' }, '# Reviewer\n负责代码评审。')
    const turn = {
      conversation: makeConversation(1),
      sections: [],
      tools: [tool('swarm_dispatch_worker')],
      inputs: [],
      messages: [],
    }
    const result = await env.host.runHook('before_turn', turn as never)
    const catalog = sectionsOf(result, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalog, '仅有 swarm_dispatch_worker 时应注入 <available_profiles>')
    assert.ok(catalog.text.includes('id="reviewer"'))
    assert.ok(catalog.text.includes('swarm_dispatch_worker'))
    assert.ok(catalog.text.includes('profileId'))

    const mentionable = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID,
      'list_mentionable',
      { query: '' },
      { conversationId: 1 },
    )) as { items: Array<{ id: string }> }
    assert.deepEqual(mentionable.items.map((i) => i.id), ['reviewer'])

    await env.host.disable('test:swarm-dispatch')
    const disabledTurn = { ...turn, sections: [], tools: [] }
    const afterDisable = await env.host.runHook('before_turn', disabledTurn as never)
    assert.equal(sectionsOf(afterDisable, disabledTurn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID), undefined)
  } finally {
    await env.close()
  }
})

test('before_turn 与 list_mentionable：任意第三方插件通过 helmx.dispatch-tools 声明自定义派工工具即解锁协作目录（零硬编码）', { timeout: 60_000 }, async () => {
  const customDispatchPlugin: PluginDefinition = {
    id: 'ext:custom-dispatcher',
    name: 'Custom Dispatcher',
    definePlugin(ctx) {
      ctx.tool({
        name: 'custom_delegate_task',
        description: 'Delegate task to another profile',
        inputSchema: { type: 'object', properties: {} },
        execute: () => ({ ok: true }),
      })
      ctx.provide('helmx.dispatch-tools', { toolNames: ['custom_delegate_task'] })
    },
  }
  const env = await makeEnv([customDispatchPlugin], true)
  try {
    await seedProfile(env.profiles, env.dataDir, { id: 'analyst', name: '分析专家' }, '# Analyst\n数据分析。')
    const turn = {
      conversation: makeConversation(1),
      sections: [],
      tools: [tool('custom_delegate_task')],
      inputs: [],
      messages: [],
    }
    const result = await env.host.runHook('before_turn', turn as never)
    const catalog = sectionsOf(result, turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)
    assert.ok(catalog, '第三方 helmx.dispatch-tools 提供方应解锁 <available_profiles>')
    assert.ok(catalog.text.includes('custom_delegate_task'))
    assert.ok(catalog.text.includes('id="analyst"'))

    const mentionable = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID,
      'list_mentionable',
      { query: '' },
      { conversationId: 1 },
    )) as { items: Array<{ id: string }> }
    assert.deepEqual(mentionable.items.map((i) => i.id), ['analyst'])

    await env.host.disable('ext:custom-dispatcher')
    const afterDisable = (await env.host.invokeAction(
      MENTIONS_PLUGIN_ID,
      'list_mentionable',
      { query: '' },
      { conversationId: 1 },
    )) as { items: Array<{ id: string }> }
    assert.deepEqual(afterDisable.items, [], '停用后能力自动释放，不再暴露协作目录')
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// Workspace Local File `@` completion: pure helpers, scanner, cache & action
// ---------------------------------------------------------------------------

test('workspace-files 纯函数：路径规范化、图标判定、忽略目录与排序规则', { timeout: 60_000 }, () => {
  assert.equal(normalizeWorkspaceRelPath('src\\mentions\\catalog.ts'), 'src/mentions/catalog.ts')
  assert.equal(normalizeWorkspaceRelPath('/packages//plugins/src/mentions.ts'), 'packages/plugins/src/mentions.ts')
  assert.equal(posixBasename('packages/plugins/src/mentions.ts'), 'mentions.ts')
  assert.equal(posixBasename('README.md'), 'README.md')

  assert.equal(workspaceFileIcon('README.md'), 'file-text')
  assert.equal(workspaceFileIcon('docs/guide.mdx'), 'file-text')
  assert.equal(workspaceFileIcon('notes/todo.txt'), 'file-text')
  assert.equal(workspaceFileIcon('docs/api.RST'), 'file-text')
  assert.equal(workspaceFileIcon('packages/plugins/src/mentions.ts'), 'file-code')
  assert.equal(workspaceFileIcon('Makefile'), 'file-code')

  for (const dir of [
    '.git',
    'node_modules',
    'dist',
    'build',
    'target',
    'vendor',
    '__pycache__',
    '.next',
    'coverage',
    '.turbo',
    '.helmx-worktrees',
    '.vscode',
    '.hidden-cache',
  ]) {
    assert.equal(isIgnoredWorkspaceDir(dir), true, `应忽略目录：${dir}`)
  }
  assert.ok(IGNORED_WORKSPACE_DIRS.has('node_modules'))
  assert.equal(isIgnoredWorkspaceDir('src'), false)
  assert.equal(isIgnoredWorkspaceDir('packages'), false)

  // 空 query：优先浅层/根目录文档与源码，压后 lockfile 与隐藏文件，上限 30
  const emptyRanked = rankWorkspaceFiles([
    'pnpm-lock.yaml',
    '.gitignore',
    'a/b/c/deep.ts',
    'src/index.ts',
    'package.json',
    'README.md',
    'AGENTS.md',
  ], '')
  assert.deepEqual(emptyRanked.slice(0, 4), ['AGENTS.md', 'README.md', 'package.json', 'src/index.ts'])
  assert.ok(emptyRanked.indexOf('src/index.ts') < emptyRanked.indexOf('pnpm-lock.yaml'))
  assert.ok(emptyRanked.indexOf('src/index.ts') < emptyRanked.indexOf('.gitignore'))

  const manyFiles = Array.from({ length: 60 }, (_, i) => `src/file-${String(i).padStart(2, '0')}.ts`)
  assert.equal(rankWorkspaceFiles(manyFiles, '').length, 30)
  assert.equal(rankWorkspaceFiles(manyFiles, 'file').length, 30)

  // 非空 query：精确文件名 > 精确去扩展名 > 前缀文件名 > 子串文件名 > 路径匹配
  const queryCandidates = [
    'packages/mentions/src/catalog.ts',
    'packages/plugins/src/my-mentions.ts',
    'packages/plugins/test/mentions-plugin.test.ts',
    'packages/plugins/src/mentions.ts',
  ]
  assert.deepEqual(rankWorkspaceFiles(queryCandidates, 'mentions'), [
    'packages/plugins/src/mentions.ts',
    'packages/plugins/test/mentions-plugin.test.ts',
    'packages/plugins/src/my-mentions.ts',
    'packages/mentions/src/catalog.ts',
  ])
  assert.deepEqual(rankWorkspaceFiles(['packages/plugins/src/mentions.ts.bak', 'packages/plugins/src/mentions.ts'], 'MENTIONS.TS'), [
    'packages/plugins/src/mentions.ts',
    'packages/plugins/src/mentions.ts.bak',
  ])

  // 空格分词（AND 语义 + 大小写无关）
  assert.deepEqual(
    rankWorkspaceFiles(
      ['packages/plugins/src/mentions/catalog.ts', 'packages/plugins/catalog/other.ts', 'docs/plugins/mentions.md'],
      'PLUGINS catalog',
    ),
    ['packages/plugins/src/mentions/catalog.ts', 'packages/plugins/catalog/other.ts'],
  )

  const item = toWorkspaceFileCompletionItem('docs\\plugins\\mentions.md')
  assert.deepEqual(item, {
    id: 'docs/plugins/mentions.md',
    label: 'mentions.md',
    insertText: '',
    hint: 'docs/plugins/mentions.md',
    icon: 'file-text',
    reference: {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: 'docs/plugins/mentions.md',
      label: 'mentions.md',
      hint: 'docs/plugins/mentions.md',
      icon: 'file-text',
    },
  })
})

test('createWorkspaceFileCache：TTL 命中/过期、容量淘汰与清空', { timeout: 60_000 }, () => {
  let clock = 1000
  const cache = createWorkspaceFileCache({ ttlMs: 3000, maxEntries: 2, now: () => clock })
  cache.set('local', '/a', ['README.md'])
  assert.deepEqual(cache.get('local', '/a'), ['README.md'])

  clock = 3999
  assert.deepEqual(cache.get('local', '/a'), ['README.md'])
  clock = 4000
  assert.equal(cache.get('local', '/a'), undefined, '达到 TTL 后过期')

  cache.set('local', '/a', ['a.ts'])
  cache.set('local', '/b', ['b.ts'])
  cache.set('local', '/c', ['c.ts'])
  assert.equal(cache.get('local', '/a'), undefined, '超出容量淘汰最旧条目')
  assert.deepEqual(cache.get('local', '/b'), ['b.ts'])
  assert.deepEqual(cache.get('local', '/c'), ['c.ts'])

  cache.clear()
  assert.equal(cache.get('local', '/b'), undefined)
})

test('list_workspace_files：本地真实目录扫描、忽略目录、短缓存与上下文解析优先级', { timeout: 60_000 }, async () => {
  const workspaceA = mkdtempSync(join(tmpdir(), 'helmx-mentions-ws-a-'))
  const workspaceB = mkdtempSync(join(tmpdir(), 'helmx-mentions-ws-b-'))
  try {
    mkdirSync(join(workspaceA, 'src', 'mentions'), { recursive: true })
    mkdirSync(join(workspaceA, 'docs'), { recursive: true })
    mkdirSync(join(workspaceA, '.git'), { recursive: true })
    mkdirSync(join(workspaceA, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(workspaceA, 'dist'), { recursive: true })
    mkdirSync(join(workspaceA, 'build'), { recursive: true })
    mkdirSync(join(workspaceA, 'target'), { recursive: true })
    mkdirSync(join(workspaceA, 'vendor'), { recursive: true })
    mkdirSync(join(workspaceA, '__pycache__'), { recursive: true })
    mkdirSync(join(workspaceA, '.next'), { recursive: true })
    mkdirSync(join(workspaceA, 'coverage'), { recursive: true })
    mkdirSync(join(workspaceA, '.turbo'), { recursive: true })
    mkdirSync(join(workspaceA, '.helmx-worktrees', 'wt1'), { recursive: true })
    mkdirSync(join(workspaceA, '.hidden-dir'), { recursive: true })

    writeFileSync(join(workspaceA, 'README.md'), '# Repo\n')
    writeFileSync(join(workspaceA, 'package.json'), '{}\n')
    writeFileSync(join(workspaceA, 'src', 'mentions.ts'), 'export {}\n')
    writeFileSync(join(workspaceA, 'src', 'mentions', 'catalog.ts'), 'export {}\n')
    writeFileSync(join(workspaceA, 'docs', 'guide.mdx'), '# Guide\n')
    // 忽略目录内的文件不得泄露
    writeFileSync(join(workspaceA, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(workspaceA, 'node_modules', 'pkg', 'index.js'), '')
    writeFileSync(join(workspaceA, 'dist', 'bundle.js'), '')
    writeFileSync(join(workspaceA, 'build', 'out.js'), '')
    writeFileSync(join(workspaceA, 'target', 'app'), '')
    writeFileSync(join(workspaceA, 'vendor', 'lib.go'), '')
    writeFileSync(join(workspaceA, '__pycache__', 'mod.pyc'), '')
    writeFileSync(join(workspaceA, '.next', 'cache.json'), '')
    writeFileSync(join(workspaceA, 'coverage', 'lcov.info'), '')
    writeFileSync(join(workspaceA, '.turbo', 'state.json'), '')
    writeFileSync(join(workspaceA, '.helmx-worktrees', 'wt1', 'ignored.ts'), '')
    writeFileSync(join(workspaceA, '.hidden-dir', 'secret.txt'), '')
    // 符号链接不进入文件列表也不递归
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
      assert.ok(manifest, 'list_workspace_files 应进入 action manifest')
      assert.equal(manifest.visibility, 'public')
      assert.equal(manifest.idempotent, true)
      assert.equal(
        env.host.listTools().some((t) => t.name.includes('list_workspace_files')),
        false,
        'exposeToPrompt: false 不注册为模型工具',
      )

      // 1. context.conversationId 优先于 input.conversationId / input.profileId
      const resA = (await env.host.invokeAction(
        MENTIONS_PLUGIN_ID,
        'list_workspace_files',
        { query: '', conversationId: 2, profileId: 'standby-with-cwd' },
        { conversationId: 1 },
      )) as {
        items: Array<{
          id: string
          label: string
          insertText: string
          hint: string
          icon: string
          reference: { provider: string; id: string; label: string; hint: string; icon: string }
        }>
      }
      const idsA = resA.items.map((i) => i.id)
      assert.deepEqual(idsA, ['README.md', 'package.json', 'docs/guide.mdx', 'src/mentions.ts', 'src/mentions/catalog.ts'])
      assert.equal(scanCalls, 1)

      const readme = resA.items[0]!
      assert.deepEqual(readme, {
        id: 'README.md',
        label: 'README.md',
        insertText: '',
        hint: 'README.md',
        icon: 'file-text',
        reference: {
          provider: CORE_WORKSPACE_REF_PROVIDER,
          id: 'README.md',
          label: 'README.md',
          hint: 'README.md',
          icon: 'file-text',
        },
      })
      const mentionsTs = resA.items.find((i) => i.id === 'src/mentions.ts')!
      assert.equal(mentionsTs.icon, 'file-code')
      assert.equal(mentionsTs.reference.icon, 'file-code')
      assert.equal(mentionsTs.reference.provider, CORE_WORKSPACE_REF_PROVIDER)

      // 2. 短期缓存生效：同工作区带 query 查询不再触发 executionEnv 重扫
      const queried = (await env.host.invokeAction(
        MENTIONS_PLUGIN_ID,
        'list_workspace_files',
        { query: 'mentions' },
        { conversationId: 1 },
      )) as { items: Array<{ id: string }> }
      assert.deepEqual(queried.items.map((i) => i.id), ['src/mentions.ts', 'src/mentions/catalog.ts'])
      assert.equal(scanCalls, 1, '3s 缓存命中应复用已扫描文件列表')

      // 3. 无 context 时使用 input.conversationId
      const byConv = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {
        conversationId: 2,
      })) as { items: Array<{ id: string }> }
      assert.deepEqual(byConv.items.map((i) => i.id), ['only-in-b.ts'])

      // 4. 无 context 时使用 input.profileId（无 cwd 干净返回空数组；有 cwd 扫描对应目录；不存在 404）
      const noCwd = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {
        profileId: 'standby-no-cwd',
      })) as { items: unknown[] }
      assert.deepEqual(noCwd.items, [])

      const withCwd = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {
        profileId: 'standby-with-cwd',
      })) as { items: Array<{ id: string }> }
      assert.deepEqual(withCwd.items.map((i) => i.id), ['only-in-b.ts'])

      await assert.rejects(
        () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { profileId: 'no-such-profile' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
      )
      await assert.rejects(
        () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { conversationId: 9999 }),
        (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
      )
      await assert.rejects(
        () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      )

      // 5. scanWorkspaceFiles 严格遵守 maxFiles 上限（单次 scanNodeTree 边界裁剪）
      const capped = await scanWorkspaceFiles(
        (nodeId, rootPath, opts, sig) => fabric.execution.scanTree(nodeId, rootPath, opts, sig),
        'local',
        workspaceA,
        { maxFiles: 2 },
      )
      assert.equal(capped.length, 2)
      assert.deepEqual(capped, ['README.md', 'package.json'])
    } finally {
      await env.close()
    }
  } finally {
    rmSync(workspaceA, { recursive: true, force: true })
    rmSync(workspaceB, { recursive: true, force: true })
  }
})

test('list_workspace_files：远端节点诚实性（离线报 409 node_offline 绝不回退本机；在线单次 scanNodeTree 支持 Windows 路径规范化）', { timeout: 60_000 }, async () => {
  const scanCalls: Array<{ nodeId: string; cwd: string }> = []
  const env = await makeEnv([], false, {
    onlineNodes: new Set(['remote-win']),
    scanNodeTreeImpl: async (nodeId, rootPath) => {
      scanCalls.push({ nodeId, cwd: rootPath })
      return {
        entries: [
          { relPath: 'README.md', size: 10, mtimeMs: 1 },
          { relPath: 'src/main.ts', size: 20, mtimeMs: 1 },
        ],
        truncated: false,
      }
    },
  })

  try {
    env.backend.conversations.set(10, makeConversation(10, { nodeId: 'remote-offline', cwd: '/srv/project' }))
    env.backend.conversations.set(11, makeConversation(11, { nodeId: 'remote-win', cwd: 'C:\\repo\\app' }))
    await seedProfile(env.profiles, env.dataDir, {
      id: 'remote-standby',
      name: '远端待命',
      nodeId: 'remote-offline',
      cwd: '/srv/project',
    })

    // 离线远端会话 → 409 node_offline，绝不调用 scanNodeTree 或回退 local
    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}, { conversationId: 10 }),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'node_offline' &&
        err.status === 409 &&
        (err.details as { nodeId?: string } | undefined)?.nodeId === 'remote-offline',
    )
    // 离线远端待命 Profile → 同样 409 node_offline
    await assert.rejects(
      () => env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', { profileId: 'remote-standby' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    assert.equal(scanCalls.length, 0, '离线节点绝不得调用 scanNodeTree 或静默回退本机')

    // 在线远端 Windows 节点 → 单次 scanNodeTree 并输出 POSIX 相对路径
    const online = (await env.host.invokeAction(MENTIONS_PLUGIN_ID, 'list_workspace_files', {}, { conversationId: 11 })) as {
      items: Array<{ id: string; label: string; hint: string; icon: string; reference: { provider: string; id: string } }>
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
