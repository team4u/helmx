/**
 * builtin:mentions unit & PluginHost tests:
 * SYSTEM summary/catalog rendering, before_turn catalog injection, list_mentionable / composerCompleter,
 * failed-while-enabled guards, helmx.dispatch-tools capability, workspace files completion & remote honesty,
 * artifact completion & HELMX_CONTEXT_RESOLVER_CAPABILITY_ID (artifact:* and profile:*).
 */
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  CORE_CONVERSATION_REF_PROVIDER, CORE_WORKSPACE_REF_PROVIDER, HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError, type ArtifactMetadata, type ConversationSummary, type EnvScanTreeOptions,
  type EnvScanTreeResult, type PluginContextResolver, type PluginDefinition, type Profile,
  type ReadArtifactOptions,
} from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import type { PluginHost } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { createProfileFileHost } from '@helmx/platform/testing'
import {
  ARTIFACT_MAX_RESOLVE_READ_BYTES, ARTIFACT_MENTIONS_COMPLETER_ID, CONVERSATION_AT_MENTIONS_COMPLETER_ID,
  IGNORED_WORKSPACE_DIRS, MENTIONS_CATALOG_SECTION_ID, MENTIONS_COMPLETER_ID, MENTIONS_PLUGIN_ID,
  PROFILE_SUMMARY_MAX_CODEPOINTS, WORKSPACE_FILES_COMPLETER_ID, artifactCompletionIcon,
  createMentionsPlugin, createWorkspaceFileCache, describeHint, describePosition, extractSystemSummary,
  formatArtifactByteSize, isArtifactTextMime, isCollaborationCandidate,
  normalizeWorkspaceRelPath, parseArtifactReferenceId, posixBasename, rankAndFilterArtifacts,
  rankWorkspaceFiles, renderProfileCatalogSection, scanWorkspaceFiles, toArtifactCompletionItem,
  toCatalogEntry, toWorkspaceFileCompletionItem, truncateCodePoints, workspaceFileIcon,
} from '../src/mentions.js'
import { createCollaborationPlugin } from '../src/collaboration.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { assertRejectsCode, createTempDir, makeConversationSummary, openPluginHostHarness } from './helpers/plugin-test-env.js'

const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' as const } })
interface TurnLike { conversation: ConversationSummary; sections: Array<{ id: string; text: string }>; tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>; inputs: unknown[]; messages: Array<Record<string, unknown>> }
const makeTurn = (over: Partial<TurnLike> = {}): TurnLike => ({ conversation: makeConversationSummary({ id: 1 }), sections: [], tools: [tool('subagent')], inputs: [], messages: [], ...over })
const sectionsOf = (res: { action: string; value?: unknown }, turn: TurnLike) => res.action === 'transform' ? (res.value as TurnLike).sections : turn.sections
const dispatchToolsOf = (host: PluginHost) => host.listTools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> }))
const makeManagedPlugin = (id: string): PluginDefinition => ({ id, name: `managed ${id}`, definePlugin() {} })
const invokeMentions = <T = { items: Array<Record<string, unknown>> }>(host: PluginHost, action: string, input: Record<string, unknown> = {}, ctx?: { conversationId?: number }) =>
  host.invokeAction(MENTIONS_PLUGIN_ID, action, input, ctx) as Promise<T>

async function makeEnv(t: TestContext, opts: {
  extraPlugins?: PluginDefinition[]; onlineNodes?: Set<string>; redact?: (s: string) => string
  executionEnvImpl?: (n: string, cwd: string) => ExecutionEnv
  scanNodeTreeImpl?: (n: string, root: string, o?: EnvScanTreeOptions, s?: AbortSignal) => Promise<EnvScanTreeResult>
  listArtifactsImpl?: (cid: number) => Promise<ArtifactMetadata[]>
  readArtifactImpl?: (cid: number, aid: string, o?: ReadArtifactOptions) => Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }>
} = {}) {
  const dataDir = createTempDir(t, 'helmx-profile-collab-')
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  const fabric = createEnvFabric({})
  t.onTestFinished(() => fabric.dispose())
  const h = await openPluginHostHarness(t, {
    dataDir,
    seedConversations: [makeConversationSummary({ id: 1 })],
    onlineNodes: opts.onlineNodes,
    redact: opts.redact,
    plugins: [createMentionsPlugin(), ...(opts.extraPlugins ?? [])],
    backend: {
      ...createProfileFileHost(dataDir, profiles),
      ...(opts.redact ? { redact: opts.redact } : {}),
      ...(opts.listArtifactsImpl ? { listArtifacts: opts.listArtifactsImpl } : {}),
      ...(opts.readArtifactImpl ? { readArtifact: opts.readArtifactImpl } : {}),
      nodeIpc: { isOnline: (n) => n === 'local' ? true : opts.onlineNodes ? opts.onlineNodes.has(n) : fabric.execution.isOnline(n) },
      executionEnv: (n, cwd) => opts.executionEnvImpl ? opts.executionEnvImpl(n, cwd) : fabric.execution.envFor(n, cwd),
      scanNodeTree: (n, r, o, s) => opts.scanNodeTreeImpl ? opts.scanNodeTreeImpl(n, r, o, s) : fabric.execution.scanTree(n, r, o, s),
    },
  })
  return {
    ...h, profiles,
    seedProfile: async (input: Partial<Profile> & { id: string }, systemMd?: string) => {
      await profiles.save({ tags: [], ...input } as never)
      if (systemMd !== undefined) writeFileSync(join(dataDir, 'profiles', input.id, 'SYSTEM.md'), systemMd)
    },
  }
}

test('pure helpers: extractSystemSummary, catalog rendering, workspace-files ranking/cache, and artifact helpers', () => {
  const summary = extractSystemSummary('---\nname: 秘密\n---\n# 标题\n\n数据库迁移专家。\n第二行折叠。\n\n后续不取。')
  assert.equal(summary, '数据库迁移专家。 第二行折叠。')
  assert.equal(extractSystemSummary('```yaml\n# 伪标题\n```\n- list\n> quote\n<div>html</div>\n| a | b |\n真正自然段。'), '真正自然段。')
  for (const empty of ['# 只有标题\n\n---\n未闭合', '', '   \n\n', '```\ncode\n```']) assert.equal(extractSystemSummary(empty), undefined)
  assert.ok([...extractSystemSummary('首段 ' + '字'.repeat(200))!].length <= PROFILE_SUMMARY_MAX_CODEPOINTS)
  assert.equal([...truncateCodePoints('😀'.repeat(150), 10)].length, 10)

  const base = { id: 'coder', name: 'Coder' } as Profile
  for (const [p, active, exp] of [
    [{ ...base, id: 'assistant' }, new Set<string>(), false],
    [{ ...base, managedByPlugin: 'ext:m' }, new Set<string>(), false],
    [{ ...base, managedByPlugin: 'ext:m' }, new Set(['ext:m']), true],
    [base, new Set<string>(), true],
  ] as const) assert.equal(isCollaborationCandidate(p, 'assistant', active), exp)
  assert.equal(describePosition(toCatalogEntry(base)), undefined)
  assert.equal(describePosition(toCatalogEntry({ id: 'ops', name: 'Ops', nodeId: 'node-a', cwd: '/top' } as Profile)), 'node-a · /top')
  assert.equal(describePosition(toCatalogEntry({ id: 'n', name: 'N', nodeId: 'node-b' } as Profile)), 'node-b · 继承当前会话目录')
  assert.ok(describeHint({ id: 'p', name: 'P', summary: undefined }).includes('继承当前会话节点与目录'))
  const sec = renderProfileCatalogSection([{ id: 'coder', name: 'C&A<>"', summary: '专&注<迁移>' }, { id: 'ops', name: 'Ops', nodeId: 'node-a', cwd: '/ws' }], [{ name: 'subagent' }])
  for (const s of ['id="coder" name="C&amp;A&lt;&gt;&quot;"', '专&amp;注&lt;迁移&gt;', 'at="node-a · /ws"', '不自动读取对方 SYSTEM/MEMORY 全文', '没有自动文件同步']) assert.ok(sec.includes(s))
  assert.ok(!/\p{Extended_Pictographic}/u.test(sec) && renderProfileCatalogSection([{ id: 'x', name: 'X' }], []).includes('本回合无派工工具'))

  // Workspace files helpers & cache
  assert.equal(normalizeWorkspaceRelPath('src\\mentions\\catalog.ts'), 'src/mentions/catalog.ts')
  assert.equal(normalizeWorkspaceRelPath('/packages//plugins/src/mentions.ts'), 'packages/plugins/src/mentions.ts')
  assert.equal(posixBasename('packages/plugins/src/mentions.ts'), 'mentions.ts')
  for (const [p, icon] of [['README.md', 'file-text'], ['docs/guide.mdx', 'file-text'], ['docs/api.RST', 'file-text'], ['src/mentions.ts', 'file-code'], ['Makefile', 'file-code']] as const) assert.equal(workspaceFileIcon(p), icon)
  for (const d of ['.git', 'node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__', '.next', 'coverage', '.turbo', '.helmx-worktrees']) assert.equal(IGNORED_WORKSPACE_DIRS.has(d), true)
  assert.equal(IGNORED_WORKSPACE_DIRS.has('src'), false)
  assert.deepEqual(rankWorkspaceFiles(['pnpm-lock.yaml', '.gitignore', 'a/b/c/deep.ts', 'src/index.ts', 'package.json', 'README.md', 'AGENTS.md'], '').slice(0, 4), ['AGENTS.md', 'README.md', 'package.json', 'src/index.ts'])
  assert.equal(rankWorkspaceFiles(Array.from({ length: 60 }, (_, i) => `src/f-${i}.ts`), '').length, 30)
  assert.deepEqual(rankWorkspaceFiles(['packages/mentions/src/catalog.ts', 'packages/plugins/src/my-mentions.ts', 'packages/plugins/test/mentions-plugin.test.ts', 'packages/plugins/src/mentions.ts'], 'mentions'), ['packages/plugins/src/mentions.ts', 'packages/plugins/test/mentions-plugin.test.ts', 'packages/plugins/src/my-mentions.ts', 'packages/mentions/src/catalog.ts'])
  assert.deepEqual(toWorkspaceFileCompletionItem('docs\\plugins\\mentions.md').reference, { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'docs/plugins/mentions.md', label: 'mentions.md', hint: 'docs/plugins/mentions.md', icon: 'file-text' })

  let clock = 1000
  const cache = createWorkspaceFileCache({ ttlMs: 3000, maxEntries: 2, now: () => clock })
  cache.set('local', '/a', ['README.md']); clock = 3999; assert.deepEqual(cache.get('local', '/a'), ['README.md'])
  clock = 4000; assert.equal(cache.get('local', '/a'), undefined)
  cache.set('local', '/a', ['a.ts']); cache.set('local', '/b', ['b.ts']); cache.set('local', '/c', ['c.ts'])
  assert.equal(cache.get('local', '/a'), undefined); assert.deepEqual(cache.get('local', '/c'), ['c.ts']); cache.clear()

  // Artifact pure helpers
  assert.deepEqual(parseArtifactReferenceId('artifact:art-1'), { artifactId: 'art-1' })
  assert.deepEqual(parseArtifactReferenceId('artifact:art_2.txt:v1#L10'), { artifactId: 'art_2.txt:v1', startLine: 10, endLine: 10 })
  assert.deepEqual(parseArtifactReferenceId('artifact:art-3#L2-L8'), { artifactId: 'art-3', startLine: 2, endLine: 8 })
  for (const bad of ['', 'art-1', 'artifact:', 'artifact:../etc/passwd', 'artifact:sub/file', 'artifact:foo..bar', 'artifact:bad id', 'artifact:art-1#L0', 'artifact:art-1#L8-L2', 'artifact:art-1#L99999999999999999999999']) {
    assert.throws(() => parseArtifactReferenceId(bad), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400)
  }
  assert.ok(isArtifactTextMime('text/markdown; charset=utf-8') && isArtifactTextMime('application/json') && !isArtifactTextMime('application/pdf') && !isArtifactTextMime('image/png'))
  assert.deepEqual([artifactCompletionIcon('text/markdown', 'a.md'), artifactCompletionIcon('application/json', 'a.json'), artifactCompletionIcon('application/zip', 'a.zip'), artifactCompletionIcon('application/pdf', 'a.pdf')], ['file-text', 'file-code', 'archive', 'file'])
  assert.deepEqual([formatArtifactByteSize(420), formatArtifactByteSize(1536), formatArtifactByteSize(2 * 1024 * 1024)], ['420 B', '1.5 KiB', '2.0 MiB'])
  const marker = 'SECRET-NAME-8812'; const redact = (s: string) => s.replaceAll(marker, '[REDACTED]')
  const arts: ArtifactMetadata[] = [
    { id: 'art-old', conversationId: 1, kind: 'upload', name: `old-${marker}.md`, path: 'artifacts/1/secret-disk.md', mimeType: 'text/markdown', size: 512, createdAt: 100 },
    { id: 'art-new', conversationId: 1, kind: 'spill', name: 'build-log.txt', path: 'artifacts/1/build.txt', mimeType: 'text/plain', size: 2048, createdAt: 200 },
    { id: 'art-other', conversationId: 2, kind: 'upload', name: 'other.txt', path: 'artifacts/2/o.txt', mimeType: 'text/plain', size: 64, createdAt: 300 },
  ]
  assert.deepEqual(rankAndFilterArtifacts(arts, 1, '', 30, redact).map((a) => a.id), ['art-new', 'art-old'])
  assert.deepEqual(rankAndFilterArtifacts(arts, 1, '@build', 30, redact).map((a) => a.id), ['art-new'])
  assert.equal(rankAndFilterArtifacts(arts, 1, marker, 30, redact).length, 0)
  const item = toArtifactCompletionItem(arts[0]!, MENTIONS_PLUGIN_ID, redact)
  assert.ok(item.label === 'old-[REDACTED].md' && !JSON.stringify(item).includes('secret-disk') && !JSON.stringify(item).includes(marker))
})

test('before_turn catalog injection, live reload, tool stripping, managed/failed plugin guards, and IO error propagation', async (t) => {
  const basePlugin: PluginDefinition = { id: 'dep:base', name: 'Base', definePlugin() {} }
  const managedDep: PluginDefinition = { id: 'ext:managed-dep', name: 'Managed Dep', dependencies: ['dep:base'], definePlugin() {} }
  const env = await makeEnv(t, { extraPlugins: [basePlugin, managedDep, createWorkflowPlugin()] })
  await env.seedProfile({ id: 'coder', name: '编码专家' }, '# Coder\n\n擅长重构与测试。')
  await env.seedProfile({ id: 'dep-bot', name: '依赖机器人', managedByPlugin: 'ext:managed-dep' }, '# DepBot\n专项分析。')

  const turn = makeTurn({ sections: [{ id: 'profile.system', text: '# Assistant' }], tools: [tool('subagent'), tool('SubagentWorkflow')] })
  const r1 = await env.host.runHook('before_turn', turn as never)
  const sec1 = sectionsOf(r1, turn)
  assert.ok(sec1.findIndex((s) => s.id === 'profile.system') < sec1.findIndex((s) => s.id === MENTIONS_CATALOG_SECTION_ID))
  const cat1 = sec1.find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)!
  assert.ok(cat1.text.includes('id="coder"') && cat1.text.includes('id="dep-bot"') && !cat1.text.includes('id="assistant"'))

  // Child conversation with dispatch tool also receives catalog; disabling dep:base puts ext:managed-dep into failed-while-enabled
  assert.ok(sectionsOf(await env.host.runHook('before_turn', makeTurn({ conversation: makeConversationSummary({ id: 2, parentConversationId: 1 }) }) as never), makeTurn()).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))
  await env.host.disable('dep:base', { force: true })
  assert.equal(env.host.list().find((p) => p.id === 'ext:managed-dep')?.status, 'failed')
  assert.ok(!sectionsOf(await env.host.runHook('before_turn', turn as never), turn).find((s) => s.id === MENTIONS_CATALOG_SECTION_ID)?.text.includes('dep-bot'))

  // Stale mentions.catalog stripped when no dispatch tools; workflow disable/enable toggles catalog
  const stale = makeTurn({ sections: [{ id: 'profile.system', text: '# A' }, { id: MENTIONS_CATALOG_SECTION_ID, text: 'stale' }], tools: [] })
  assert.deepEqual(sectionsOf(await env.host.runHook('before_turn', stale as never), stale).map((s) => s.id), ['profile.system'])
  await env.host.disable('builtin:workflow')
  assert.equal(sectionsOf(await env.host.runHook('before_turn', makeTurn({ tools: dispatchToolsOf(env.host) }) as never), makeTurn()).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID), false)
  await env.host.enable('builtin:workflow')
  assert.equal(sectionsOf(await env.host.runHook('before_turn', makeTurn({ tools: dispatchToolsOf(env.host) }) as never), makeTurn()).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID), true)

  // Missing SYSTEM.md silent, EISDIR throws
  const sysPath = join(env.dataDir, 'profiles', 'coder', 'SYSTEM.md')
  unlinkSync(sysPath)
  assert.ok(sectionsOf(await env.host.runHook('before_turn', makeTurn() as never), makeTurn()).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID))
  mkdirSync(sysPath)
  await assertRejectsCode(() => env.host.runHook('before_turn', makeTurn() as never), 'hook_execution_failed')

  // Tool stripper & custom helmx.dispatch-tools capability
  for (const [pid, tname] of [['test:swarm-d', 'swarm_dispatch_worker'], ['ext:custom-d', 'custom_delegate']] as const) {
    const prov: PluginDefinition = {
      id: pid, name: pid,
      definePlugin(ctx) { ctx.tool({ name: tname, description: tname, inputSchema: { type: 'object', properties: {} }, execute: () => ({ ok: true }) }); ctx.provide('helmx.dispatch-tools', { toolNames: [tname] }) },
    }
    const e2 = await makeEnv(t, { extraPlugins: [prov] })
    await e2.seedProfile({ id: 'rev', name: 'Rev' }, '# Rev\nReview.')
    assert.ok(sectionsOf(await e2.host.runHook('before_turn', makeTurn({ tools: [tool(tname)] }) as never), makeTurn()).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID && s.text.includes(tname)))
    await e2.host.disable(pid)
    assert.equal(sectionsOf(await e2.host.runHook('before_turn', makeTurn({ tools: [] }) as never), makeTurn()).some((s) => s.id === MENTIONS_CATALOG_SECTION_ID), false)
  }
})

test('角色点名与本轮可用的派工参数一致，正式委托使用 profileId', async t => {
  const env = await makeEnv(t, { extraPlugins: [createWorkflowPlugin(), createCollaborationPlugin()] })
  await env.seedProfile({ id: 'reviewer' })
  const resolver = env.host.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === MENTIONS_PLUGIN_ID)!.impl
  const mention = async () => (await resolver.resolve({ purpose: 'input', conversation: env.conversations.get(1)!, maxBytes: 4096,
    reference: { provider: MENTIONS_PLUGIN_ID, id: 'profile:reviewer', label: '@reviewer' } })).content
  const turn = makeTurn({ tools: [tool('collaboration_dispatch')] })
  const catalog = sectionsOf(await env.host.runHook('before_turn', turn as never), turn).find(s => s.id === MENTIONS_CATALOG_SECTION_ID)!.text
  assert.match(catalog, /collaboration_dispatch \(profileId/)
  assert.doesNotMatch(catalog, /agentType|subagent/)
  assert.match(await mention(), /subagent \(agentType="reviewer"/)
  assert.match(await mention(), /collaboration_dispatch \(profileId="reviewer"/)
  await env.host.disable('builtin:collaboration')
  assert.doesNotMatch(await mention(), /collaboration_dispatch/)
})

test('list_mentionable, composerCompleter lifecycle, and list_conversations redaction', async (t) => {
  const marker = 'CONV-SECRET-4410'
  const env = await makeEnv(t, { extraPlugins: [createWorkflowPlugin()], redact: (s) => s.replaceAll(marker, '[REDACTED]') })
  await env.seedProfile({ id: 'coder', name: '编码专家' }, '# C\n数据库迁移专家。')
  await env.seedProfile({ id: 'reviewer', name: '评审' }, '# R\n代码评审。')
  env.conversations.set(2, makeConversationSummary({ id: 2, profileId: 'coder', parentConversationId: 1, title: '目标会话' }))
  env.conversations.set(20, makeConversationSummary({ id: 20, profileId: `role-${marker}`, title: `Secret ${marker}`, tags: [`tag-${marker}`] }))

  // 4 @ completers registered with exact priorities & labels
  const specs = env.host.listUi().filter((u) => u.surface === 'composer.completer' && u.pluginId === MENTIONS_PLUGIN_ID).map((c) => c.spec as Record<string, unknown>).sort((a, b) => Number(b['priority']) - Number(a['priority']))
  assert.deepEqual(specs.map((s) => [s['id'], s['trigger'], s['priority']]), [
    [MENTIONS_COMPLETER_ID, '@', 100], [WORKSPACE_FILES_COMPLETER_ID, '@', 60],
    [ARTIFACT_MENTIONS_COMPLETER_ID, '@', 50], [CONVERSATION_AT_MENTIONS_COMPLETER_ID, '@', 40],
  ])

  // list_mentionable context precedence, filtering, standby profileId, workflow toggle, error matrix
  const byCtx = await invokeMentions<{ items: Array<{ id: string; label: string; insertText: string; reference: Record<string, unknown> }> }>(env.host, 'list_mentionable', { query: '', conversationId: 999, profileId: 'coder' }, { conversationId: 1 })
  assert.deepEqual(byCtx.items.map((i) => i.id).sort(), ['coder', 'reviewer'])
  assert.equal(byCtx.items.find((i) => i.id === 'coder')!.reference['target'], 'agent:coder')
  assert.deepEqual((await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_mentionable', { query: '@coder' }, { conversationId: 1 })).items.map((i) => i.id), ['coder'])
  assert.deepEqual((await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_mentionable', { query: '', profileId: 'coder' })).items.map((i) => i.id).sort(), ['assistant', 'reviewer'])
  for (const [inp, code] of [[{ conversationId: 404 }, 'not_found'], [{ profileId: 'ghost' }, 'not_found'], [{}, 'validation_error']] as const) {
    await assertRejectsCode(() => invokeMentions(env.host, 'list_mentionable', { ...inp }), code)
  }

  // list_conversations strips @/# and redacts secrets before filtering
  for (const q of ['', '@2', '#2', '@#2']) {
    const r = await invokeMentions<{ items: Array<{ id: string; reference: { provider: string; target: string } }> }>(env.host, 'list_conversations', { query: q }, { conversationId: 1 })
    assert.ok(r.items.every((i) => i.id !== '1') && r.items.some((i) => i.id === '2') && r.items[0]!.reference.provider === CORE_CONVERSATION_REF_PROVIDER)
  }
  const redConv = await invokeMentions<{ items: Array<{ label: string; hint: string }> }>(env.host, 'list_conversations', { query: 'secret' }, { conversationId: 1 })
  assert.ok(redConv.items.length === 1 && redConv.items[0]!.label === '#20 Secret [REDACTED]' && !JSON.stringify(redConv).includes(marker))
  assert.deepEqual((await invokeMentions<{ items: unknown[] }>(env.host, 'list_conversations', { query: marker }, { conversationId: 1 })).items, [])

  // Disable / re-enable removes & restores UI, actions & capability
  await env.host.disable(MENTIONS_PLUGIN_ID)
  assert.equal(env.host.listUi().filter((u) => u.pluginId === MENTIONS_PLUGIN_ID).length, 0)
  assert.equal(env.host.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).some((e) => e.pluginId === MENTIONS_PLUGIN_ID), false)
  await env.host.enable(MENTIONS_PLUGIN_ID)
  assert.equal(env.host.listUi().filter((u) => u.pluginId === MENTIONS_PLUGIN_ID && u.surface === 'composer.completer').length, 4)
})

test('list_workspace_files & scanWorkspaceFiles: local scan, cache, remote honesty, and 501 redaction boundary', async (t) => {
  const wsA = createTempDir(t, 'helmx-mentions-ws-a-')
  const wsB = createTempDir(t, 'helmx-mentions-ws-b-')
  for (const rel of ['src/mentions', 'docs', '.git', 'node_modules/pkg', 'dist', '.hidden-dir']) mkdirSync(join(wsA, rel), { recursive: true })
  writeFileSync(join(wsA, 'README.md'), '# R\n'); writeFileSync(join(wsA, 'package.json'), '{}\n')
  writeFileSync(join(wsA, 'src/mentions.ts'), 'export {}\n'); writeFileSync(join(wsA, 'src/mentions/catalog.ts'), 'export {}\n')
  writeFileSync(join(wsA, 'docs/guide.mdx'), '# G\n'); writeFileSync(join(wsA, 'node_modules/pkg/i.js'), '')
  symlinkSync(join(wsA, 'README.md'), join(wsA, 'linked.md'))
  writeFileSync(join(wsB, 'only-b.ts'), 'export const b = 1\n')

  const marker = 'TOP-SENSITIVE-9911'
  const fabric = createEnvFabric({}); t.onTestFinished(() => fabric.dispose())
  let scanCalls = 0
  const env = await makeEnv(t, {
    onlineNodes: new Set(['remote-win', 'remote-legacy', 'remote-legacy-cause']),
    redact: (s) => s.replaceAll(marker, '[REDACTED]'),
    scanNodeTreeImpl: async (nodeId, rootPath, o, s) => {
      if (nodeId === 'remote-legacy') throw new HelmxError('node_capability_unsupported', `no envScanTree`, 501, { nodeId, capability: 'envScanTree' })
      if (nodeId === 'remote-legacy-cause') throw new HelmxError('node_capability_unsupported', `no envScanTree (${marker})`, 501, { nodeId: 'spoofed', capability: 'envScanTree', cause: `tok=${marker}`, extra: marker })
      if (nodeId === 'remote-win') return { entries: [{ relPath: 'README.md', size: 10, mtimeMs: 1 }, { relPath: 'src/main.ts', size: 20, mtimeMs: 1 }], truncated: false }
      scanCalls += 1
      return fabric.execution.scanTree(nodeId, rootPath, o, s)
    },
  })
  env.conversations.set(1, makeConversationSummary({ id: 1, nodeId: 'local', cwd: wsA }))
  env.conversations.set(2, makeConversationSummary({ id: 2, nodeId: 'local', cwd: wsB }))
  env.conversations.set(10, makeConversationSummary({ id: 10, nodeId: 'remote-offline', cwd: '/srv' }))
  env.conversations.set(11, makeConversationSummary({ id: 11, nodeId: 'remote-win', cwd: 'C:\\repo\\app' }))
  env.conversations.set(12, makeConversationSummary({ id: 12, nodeId: 'remote-legacy', cwd: '/srv' }))
  env.conversations.set(13, makeConversationSummary({ id: 13, nodeId: 'remote-legacy-cause', cwd: '/srv' }))
  await env.seedProfile({ id: 'standby-no-cwd', name: 'NoCwd' })
  await env.seedProfile({ id: 'standby-cwd', name: 'Cwd', cwd: wsB })

  const resA = await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_workspace_files', { query: '', conversationId: 2 }, { conversationId: 1 })
  assert.deepEqual(resA.items.map((i) => i.id), ['README.md', 'package.json', 'docs/guide.mdx', 'src/mentions.ts', 'src/mentions/catalog.ts'])
  assert.equal(scanCalls, 1)
  assert.deepEqual((await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_workspace_files', { query: 'mentions' }, { conversationId: 1 })).items.map((i) => i.id), ['src/mentions.ts', 'src/mentions/catalog.ts'])
  assert.equal(scanCalls, 1) // cached
  assert.deepEqual((await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_workspace_files', { profileId: 'standby-no-cwd' })).items, [])
  assert.deepEqual((await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_workspace_files', { profileId: 'standby-cwd' })).items.map((i) => i.id), ['only-b.ts'])
  assert.deepEqual(await scanWorkspaceFiles((n, r, o, s) => fabric.execution.scanTree(n, r, o, s), 'local', wsA, { maxFiles: 2 }), ['README.md', 'package.json'])

  // Remote node honesty & 501 whitelist redaction
  await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', {}, { conversationId: 10 }), 'node_offline', 409)
  await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', {}, { conversationId: 12 }), 'node_capability_unsupported', 501)
  const causeErr = await assertRejectsCode(() => invokeMentions(env.host, 'list_workspace_files', {}, { conversationId: 13 }), 'node_capability_unsupported', 501)
  assert.ok(!causeErr.message.includes(marker) && causeErr.message.includes('[REDACTED]'))
  assert.deepEqual(causeErr.details, { nodeId: 'remote-legacy-cause', capability: 'envScanTree', cause: 'tok=[REDACTED]' })
  assert.deepEqual((await invokeMentions<{ items: Array<{ id: string }> }>(env.host, 'list_workspace_files', {}, { conversationId: 11 })).items.map((i) => i.id), ['README.md', 'src/main.ts'])

  // scanWorkspaceFiles direct error boundary (edge spaces redact-before-trim, empty msg, aborted, timeout)
  const edge = '  EDGE-SPACE-7733  '
  const redact = (s: string) => s.replaceAll(edge, '[REDACTED]').replaceAll(marker, '[REDACTED]')
  const eEdge = await assertRejectsCode(() => scanWorkspaceFiles(async () => { throw new HelmxError('node_capability_unsupported', edge, 501, { cause: edge }) }, 'r-e', '/srv', { redact }), 'node_capability_unsupported', 501)
  assert.deepEqual({ msg: eEdge.message, details: eEdge.details }, { msg: '[REDACTED]', details: { nodeId: 'r-e', capability: 'envScanTree', cause: '[REDACTED]' } })
  const eBlank = await assertRejectsCode(() => scanWorkspaceFiles(async () => { throw new HelmxError('node_capability_unsupported', '  ', 501, { cause: { bad: 1 } }) }, 'r-b', '/srv', { redact }), 'node_capability_unsupported', 501)
  assert.deepEqual(eBlank.details, { nodeId: 'r-b', capability: 'envScanTree' })
  await assertRejectsCode(() => scanWorkspaceFiles(async () => { throw new HelmxError('aborted', 'cancel', 499) }, 'r-a', '/srv', { redact }), 'aborted', 499)
  const eTo = await assertRejectsCode(() => scanWorkspaceFiles(async () => { throw new HelmxError('timeout', `to ${marker}`, 504) }, 'r-a', `/srv/${marker}`, { redact }), 'workspace_scan_failed', 502)
  assert.deepEqual(eTo.details, { nodeId: 'r-a', cwd: '/srv/[REDACTED]' })
})

test('list_artifacts & HELMX_CONTEXT_RESOLVER_CAPABILITY_ID (artifact:* and profile:*)', async (t) => {
  const marker = 'CRED-XYZ-7741'
  const readCalls: Array<{ cid: number; aid: string; options?: ReadArtifactOptions }> = []
  const artifact = (id: string, name: string, file: string, createdAt: number, size = 16, mimeType = 'text/plain',
    kind: ArtifactMetadata['kind'] = 'upload', conversationId = 1): ArtifactMetadata => ({
    id, conversationId, kind, name, path: `a/${conversationId}/${file}`, mimeType, size, createdAt,
  })
  const artsByConv = new Map<number, ArtifactMetadata[]>([
    [1, [
      artifact('art-text', `report-${marker}.md`, 'r.md', 10, 64, 'text/markdown'),
      artifact('art-pdf', 'spec.pdf', 's.pdf', 20, 4096, 'application/pdf'),
      artifact('art-png', 'img.dat', 'i.dat', 30, 16, 'application/octet-stream', 'registered'),
      artifact('art-huge', 'huge.log', 'h.log', 40, ARTIFACT_MAX_RESOLVE_READ_BYTES + 128, 'text/plain', 'spill'),
      artifact('art-stale-txt', 'stale.log', 'st.log', 41),
      artifact('art-stale-bin', 'stale.bin', 'st.bin', 42, 16, 'application/octet-stream'),
      artifact('art-eio', 'bad.txt', 'b.txt', 43),
      artifact('art-leaked-2', 'leak.txt', 'l.txt', 50, 10, 'text/plain', 'upload', 2),
    ]],
    [99, [artifact('art-99', 'o.txt', 'o.txt', 60, 10, 'text/plain', 'upload', 99)]],
    [404, [artifact('art-404', 'd.txt', 'd.txt', 60, 10, 'text/plain', 'upload', 404)]],
  ])
  const bytesById = new Map<string, Uint8Array>([
    ['art-text', Buffer.from(`line1\nsecret=${marker}\nline3\nline4`, 'utf8')],
    ['art-png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1])],
  ])

  const env = await makeEnv(t, {
    extraPlugins: [createWorkflowPlugin(), makeManagedPlugin('plugin:managed')],
    redact: (s) => s.replaceAll(marker, '[REDACTED]'),
    listArtifactsImpl: async (cid) => artsByConv.get(cid) ?? [],
    readArtifactImpl: async (cid, aid, options) => {
      readCalls.push({ cid, aid, options })
      if (aid === 'art-stale-txt' || aid === 'art-stale-bin') throw new HelmxError('artifact_too_large', 'too large', 413, { actualBytes: ARTIFACT_MAX_RESOLVE_READ_BYTES + 256, maxBytes: options?.maxBytes })
      if (aid === 'art-eio') throw Object.assign(new Error('EIO'), { code: 'EIO' })
      const meta = [...artsByConv.values()].flat().find((a) => a.id === aid)
      if (!meta) throw new HelmxError('not_found', 'missing', 404)
      return { metadata: meta, bytes: bytesById.get(aid) ?? new Uint8Array() }
    },
  })
  await env.seedProfile({ id: 'reviewer', name: '代码评审', nodeId: 'gpu-1', cwd: '/srv/repo' }, `# Rev\n安全审计 (${marker})。`)
  await env.seedProfile({ id: 'managed-bot', name: 'Bot', managedByPlugin: 'plugin:managed' }, '托管。')
  env.conversations.set(2, makeConversationSummary({ id: 2, parentConversationId: 1 }))
  env.conversations.set(3, makeConversationSummary({ id: 3, forkedFrom: { conversationId: 1, entryId: 1 } }))
  env.conversations.set(4, makeConversationSummary({ id: 4, parentConversationId: 404 }))
  env.conversations.set(99, makeConversationSummary({ id: 99 }))

  // list_artifacts filters cross-conv leaks & redacts names
  const listed = await invokeMentions<{ items: Array<{ id: string; label: string }> }>(env.host, 'list_artifacts', { conversationId: 99 }, { conversationId: 1 })
  assert.ok(!listed.items.some((i) => i.id === 'art-leaked-2') && listed.items.find((i) => i.id === 'art-text')!.label === 'report-[REDACTED].md')
  assert.deepEqual((await invokeMentions<{ items: unknown[] }>(env.host, 'list_artifacts', { profileId: 'assistant' })).items, [])
  for (const [inp, code, st] of [[{ profileId: 'ghost' }, 'not_found', 404], [{ conversationId: 9999 }, 'not_found', 404], [{}, 'validation_error', 400]] as const) {
    await assertRejectsCode(() => invokeMentions(env.host, 'list_artifacts', { ...inp }), code, st)
  }

  const resolver = env.host.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((e) => e.pluginId === MENTIONS_PLUGIN_ID)!.impl
  const conv1 = env.conversations.get(1)!
  const resolve = (id: string, conv = conv1, maxBytes = 4096, signal?: AbortSignal) =>
    resolver.resolve({ purpose: 'input', reference: { provider: MENTIONS_PLUGIN_ID, id, label: id }, conversation: conv, maxBytes, ...(signal ? { signal } : {}) })

  // Artifact resolution: text, line slice, clamp, truncation, binary/huge/stale/EIO, lineage, cross-conv 404
  assert.equal((await resolve('artifact:art-text')).content, 'line1\nsecret=[REDACTED]\nline3\nline4')
  assert.deepEqual(readCalls[0]?.options, { maxBytes: ARTIFACT_MAX_RESOLVE_READ_BYTES })
  assert.equal((await resolve('artifact:art-text#L2-L3')).content, 'secret=[REDACTED]\nline3')
  const clamped = await resolve('artifact:art-text#L3-L99')
  assert.ok(clamped.content === 'line3\nline4' && clamped.contextHint?.includes('clamped from requested 99'))
  await assertRejectsCode(() => resolve('artifact:art-text#L10-L12'), 'validation_error', 400)
  const trunc = await resolve('artifact:art-text', conv1, 12)
  assert.ok(Buffer.byteLength(trunc.content, 'utf8') <= 12 && trunc.readMoreHint?.includes('read_artifact'))

  const rcBin = readCalls.length
  const pdf = await resolve('artifact:art-pdf')
  assert.ok(readCalls.length === rcBin && pdf.content.includes('application/pdf') && pdf.content.includes('helmx artifacts get art-pdf'))
  assert.ok((await resolve('artifact:art-png')).content.includes('Binary Artifact: img.dat'))
  const rcHuge = readCalls.length
  assert.ok((await resolve('artifact:art-huge')).content.includes('Oversized Text Artifact: huge.log') && readCalls.length === rcHuge)
  assert.ok(Buffer.byteLength((await resolve('artifact:art-pdf', conv1, 120)).content, 'utf8') <= 120)
  assert.ok((await resolve('artifact:art-stale-txt')).content.includes('Oversized Text Artifact: stale.log'))
  const staleBin = await resolve('artifact:art-stale-bin')
  assert.ok(staleBin.content.includes('Oversized Artifact: stale.bin') && !staleBin.content.includes('read_artifact'))
  await assert.rejects(() => resolve('artifact:art-eio'), (e: unknown) => (e as { code?: string }).code === 'EIO')

  // Lineage inheritance (child & fork inherit; deleted parent & unrelated conv rejected 404 without readArtifact)
  for (const id of [2, 3]) assert.equal((await resolve('artifact:art-text', env.conversations.get(id)!)).content, 'line1\nsecret=[REDACTED]\nline3\nline4')
  const rcCross = readCalls.length
  for (const [id, conv, code, st] of [
    ['artifact:art-404', env.conversations.get(4)!, 'not_found', 404],
    ['artifact:art-99', conv1, 'not_found', 404],
    ['artifact:art-text', env.conversations.get(99)!, 'not_found', 404],
    ['artifact:missing', conv1, 'not_found', 404],
    ['artifact:../../etc/passwd', conv1, 'validation_error', 400],
  ] as const) await assertRejectsCode(() => resolve(id, conv), code, st)
  assert.equal(readCalls.length, rcCross)

  // profile:<id> resolution: metadata, redaction, self-ref, disabled dispatch, disabled owner, invalid IDs, tight budget, abort
  const pRev = await resolve('profile:reviewer')
  assert.ok(pRev.content.includes('Explicitly Mentioned Role: @reviewer') && pRev.content.includes('gpu-1 · /srv/repo') && pRev.content.includes('[REDACTED]') && !pRev.content.includes(marker) && pRev.content.includes('agentType="reviewer"') && pRev.content.includes('do NOT impersonate'))
  assert.ok((await resolve('profile:assistant')).content.includes('own active profile'))
  await env.host.disable('builtin:workflow')
  assert.ok((await resolve('profile:reviewer')).content.includes('No dispatch plugin is currently active'))
  await env.host.enable('builtin:workflow')
  await env.host.disable('plugin:managed')
  await assertRejectsCode(() => resolve('profile:managed-bot'), 'plugin_disabled', 409)
  await assertRejectsCode(() => resolve('profile:ghost'), 'not_found', 404)
  for (const bad of ['profile:', 'profile:a b', 'profile:../etc', 'profile:a/b', 'profile:a\\b', 'profile:reviewer\n']) await assertRejectsCode(() => resolve(bad), 'validation_error', 400)
  const beforeName = pRev.content.slice(0, pRev.content.indexOf('代码评审'))
  const tightP = await resolve(' profile:reviewer ', conv1, Buffer.byteLength(`${beforeName}代`) - 1)
  assert.equal(tightP.content, beforeName)
  assert.equal(tightP.totalBytes, Buffer.byteLength(pRev.content))
  assert.match(tightP.readMoreHint ?? '', /core:profiles.get/)
  const ac = new AbortController(); ac.abort()
  await assertRejectsCode(() => resolve('artifact:art-text', conv1, 4096, ac.signal), 'aborted', 499)
  await assertRejectsCode(() => resolve('profile:reviewer', conv1, 4096, ac.signal), 'aborted', 499)
})
