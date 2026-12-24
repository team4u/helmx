import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { actClick, buttonByText, ensureHappyDom, flushMacrotask, queryByText, withMockClipboard, withMountedRoot } from './helpers/dom-harness.js'
import { getByRole, openListboxAndClick, queryAllByRole } from './helpers/dom-interactions.js'
import { jsonOk, stubFetch, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin, makeSkill as baseMakeSkill, makeTestStore, stubStoreActions } from './helpers/fixtures.js'

ensureHappyDom()

const React = (await import('react')).default
const { act } = await import('react')
const { renderToString } = await import('react-dom/server')

import type { NodeInfo, SkillSummary } from '@helmx/protocol'
import {
  buildSkillCategoryCounts, filterSkills, getSkillSourceBadge, isSkillAgents, isSkillBuiltin,
  isSkillCore, isSkillInTab, isSkillPlugin, isSkillWorkspace, resolveSkillOwnerTarget,
} from '../src/skills/skill-center-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { isSkillVisible } from '../src/shell/conversation-status-model.js'
import { buildSkillFileList, isSkillMarkdownFile, skillFileBasename, skillFileLanguage } from '../src/skills/skill-reader-model.js'
import { HelmxExternalStoreContext } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import { fetchScopedSkillCatalog, parseSkillCatalogResult, parseSkillReadResult, readScopedSkillFile } from '../src/skills/skill-scope-api.js'
import {
  HUB_SKILL_NODE_ID, buildSkillNodeOptions, conversationSkillScope,
  parseSkillCenterNodeId, skillCenterTarget, standbySkillScope,
} from '../src/skills/skill-scope-model.js'

// Dynamically loaded after ensureHappyDom() because Radix Select/HelmxIcon read window/document on import.
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { clickCategoryTab, fillToolbarSearch, withTestStore } = await import('./helpers/center-harness.js')
const { SkillCard } = await import('../src/skills/SkillCard.js')
const { SkillDetailDialog } = await import('../src/skills/SkillDetailDialog.js')
const { SkillCenter } = await import('../src/skills/SkillCenter.js')

const enT = createWebTranslator('en')
const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const makeSkill = (partial: Partial<SkillSummary> & { id: string }): SkillSummary => baseMakeSkill({ description: '测试技能描述', ...partial })
const assertHas = (text: string, fragments: readonly string[]) => { for (const f of fragments) assert.ok(text.includes(f), `missing: ${f}`) }
const assertNoEmoji = (text: string) => assert.doesNotMatch(text, EMOJI_RE)

const renderDrawerHtml = (props: Record<string, unknown>) =>
  renderToString(e(HelmxExternalStoreContext.Provider, { value: makeTestStore() }, e(SkillDetailDialog, { open: true, inline: true, onClose: () => {}, ...props } as never)))

const renderCardHtml = (skill: SkillSummary, selected = false, store = makeTestStore()) =>
  renderToString(e(HostStoreProviders, { value: store }, e(SkillCard, { skill, selected, onSelect: () => {} })))

async function withDrawer(props: Record<string, unknown>, fn: (host: HTMLElement) => void | Promise<void>): Promise<void> {
  await withMountedRoot(
    e(HelmxExternalStoreContext.Provider, { value: makeTestStore() }, e(SkillDetailDialog, { open: true, inline: true, onClose: () => {}, ...props } as never)),
    async ({ host }) => fn(host),
  )
}

const mockSkills: [SkillSummary, SkillSummary, SkillSummary, SkillSummary, SkillSummary, SkillSummary] = [
  makeSkill({ id: 'helmx-cli', name: 'Helmx 命令行操作手册', description: '指导大模型通过 helmx 命令行控制 Hub、检查状态与排查问题', references: ['references/cli-reference.md', 'references/generative-ui.md'], managedByPlugin: 'builtin:workflow' }),
  makeSkill({ id: 'code-review', name: '工程代码审查规范', description: '自动化审查 PR 代码规范、单元测试覆盖率与类型安全', references: ['references/checklist.md'] }),
  makeSkill({ id: 'database-migration', name: '数据库迁移演练', description: 'SQLite 与 PostgreSQL 数据库结构平滑变更与回滚规程' }),
  makeSkill({ id: 'herdr-deploy', name: 'Herdr 集群发布', description: '多节点容器部署与健康检查', references: ['references/cluster.md', 'references/health.md'], managedByPlugin: 'builtin:herdr' }),
  makeSkill({ id: 'community-linter', name: '社区语法分析器', description: '基于 ESLint 与 Prettier 的第三方静态代码分析规则', references: ['references/rules.md'], managedByPlugin: 'community:linter' }),
  makeSkill({ id: 'git-commit', name: 'Git 提交信息生成', description: '生成符合规范的中文 Git 提交信息', source: 'agents' }),
]

const nodeEntry = (id: string, online = true, overrides: Partial<NodeInfo> = {}): NodeInfo => ({
  id, kind: id === 'local' ? 'local' : 'byom', online, hostname: `${id}-host`, platform: 'linux', ...overrides,
})

// 1. Pure model & API tests

test('skill-center-model & skill-reader-model: categories, counts, filtering, badges, node/core:* & file helpers', () => {
  const catCases: Array<[SkillSummary, boolean, boolean, boolean, boolean]> = [
    [makeSkill({ id: 'assistant-helper', managedByPlugin: 'builtin:workflow' }), true, false, false, false],
    [makeSkill({ id: 'helmx-cli', managedByPlugin: 'builtin:workflow' }), true, false, false, false],
    [makeSkill({ id: 'custom-skill', managedByPlugin: 'vendor:tools' }), false, true, false, false],
    [makeSkill({ id: 'git-commit', source: 'agents' }), false, false, true, false],
    [makeSkill({ id: 'my-private-skill' }), false, false, false, true],
  ]
  for (const [s, b, p, a, w] of catCases) assert.deepEqual([isSkillBuiltin(s), isSkillPlugin(s), isSkillAgents(s), isSkillWorkspace(s)], [b, p, a, w])

  assert.deepEqual(buildSkillCategoryCounts(mockSkills), { all: 6, core: 0, builtin: 2, workspace: 2, plugins: 1, agents: 1, node: 0 })
  assert.deepEqual(buildSkillCategoryCounts([]), { all: 0, core: 0, builtin: 0, workspace: 0, plugins: 0, agents: 0, node: 0 })

  const builtin = filterSkills(mockSkills, { query: '', categoryTab: 'builtin' })
  const workspace = filterSkills(mockSkills, { query: '', categoryTab: 'workspace' })
  const agents = filterSkills(mockSkills, { query: '', categoryTab: 'agents' })
  assert.ok(builtin.length === 2 && builtin.every(isSkillBuiltin) && workspace.length === 2 && workspace.every(isSkillWorkspace))
  assert.deepEqual(filterSkills(mockSkills, { query: '', categoryTab: 'plugins' }).map((s) => s.id), ['community-linter'])
  assert.ok(agents.every(isSkillAgents) && agents.map((s) => s.id).join() === 'git-commit')

  for (const [query, categoryTab, expected] of [
    ['代码审查', 'all', ['code-review']], ['helmx-cli', 'all', ['helmx-cli']], ['PostgreSQL', 'all', ['database-migration']],
    ['generative-ui.md', 'all', ['helmx-cli']], ['多节点', 'builtin', ['herdr-deploy']], ['多节点', 'workspace', []],
  ] as const) assert.deepEqual(filterSkills(mockSkills, { query, categoryTab }).map((s) => s.id), expected)

  assert.deepEqual(getSkillSourceBadge(mockSkills[0], enT), { label: 'Built-in', variant: 'builtin' })
  assert.deepEqual(getSkillSourceBadge(mockSkills[4], enT), { label: 'community:linter', variant: 'plugin' })
  assert.deepEqual(getSkillSourceBadge(mockSkills[1], enT), { label: 'Workspace', variant: 'workspace' })
  assert.deepEqual(getSkillSourceBadge(mockSkills[5], enT), { label: 'Shared', variant: 'agents' })

  // source=node & core:* classification
  const nodeSkill = makeSkill({ id: 'deploy-runbook', source: 'node' })
  assert.deepEqual([isSkillInTab(nodeSkill, 'node'), isSkillInTab(nodeSkill, 'workspace'), isSkillInTab(nodeSkill, 'all')], [true, false, true])
  const nc = buildSkillCategoryCounts([...mockSkills, nodeSkill])
  assert.deepEqual([nc.node, nc.all, nc.workspace], [1, 7, 2])
  assert.deepEqual(getSkillSourceBadge(nodeSkill, enT), { variant: 'node', label: 'Node' })

  const coreHost = makeSkill({ id: 'helmx-cli', name: 'Helmx CLI', managedByPlugin: 'core:host' })
  const corePlugins = makeSkill({ id: 'plugin-dev', name: 'Plugin Dev', managedByPlugin: 'core:plugins' })
  const thirdParty = makeSkill({ id: 'community-linter', name: 'Community Linter', managedByPlugin: 'community:linter' })
  const malformedCore = makeSkill({ id: 'bad-core', name: 'Malformed Core', managedByPlugin: 'core:bad.id' })
  assert.deepEqual([isSkillCore(coreHost), isSkillCore(corePlugins), isSkillBuiltin(coreHost), isSkillPlugin(coreHost), isSkillPlugin(corePlugins), isSkillWorkspace(coreHost)], [true, true, false, false, false, false])
  const coreList = [coreHost, corePlugins, thirdParty]
  assert.deepEqual(buildSkillCategoryCounts(coreList), { all: 3, core: 2, builtin: 0, workspace: 0, plugins: 1, agents: 0, node: 0 })
  assert.deepEqual(filterSkills(coreList, { query: '', categoryTab: 'core' }).map((s) => s.id), ['helmx-cli', 'plugin-dev'])
  assert.deepEqual(filterSkills(coreList, { query: '', categoryTab: 'plugins' }).map((s) => s.id), ['community-linter'])
  assert.deepEqual([isSkillInTab(coreHost, 'core'), isSkillInTab(coreHost, 'plugins')], [true, false])
  assert.deepEqual(getSkillSourceBadge(coreHost, enT), { label: 'Core', variant: 'core' })
  assert.deepEqual(resolveSkillOwnerTarget('core:host'), { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
  assert.deepEqual(resolveSkillOwnerTarget('builtin:workflow'), { kind: 'plugins', pluginId: 'builtin:workflow' })
  for (const invalid of [undefined, 'core:bad.id', 'core:']) assert.equal(resolveSkillOwnerTarget(invalid), null)
  const emptyEnabled = new Set<string>()
  assert.deepEqual([isSkillVisible(coreHost, emptyEnabled), isSkillVisible(corePlugins, emptyEnabled), isSkillVisible(thirdParty, emptyEnabled), isSkillVisible(malformedCore, emptyEnabled), isSkillCore(malformedCore), isSkillPlugin(malformedCore)], [true, true, false, false, false, false])

  // skill-reader-model
  assert.deepEqual(buildSkillFileList(['references/cli-reference.md', 'scripts/deploy.py'], enT), [
    { path: '', fileName: 'SKILL.md', meta: 'Main file', displayPath: 'SKILL.md' },
    { path: 'references/cli-reference.md', fileName: 'cli-reference.md', meta: 'references/', displayPath: 'references/cli-reference.md' },
    { path: 'scripts/deploy.py', fileName: 'deploy.py', meta: 'scripts/', displayPath: 'scripts/deploy.py' },
  ])
  assert.deepEqual(buildSkillFileList(['notes.md'], enT), [
    { path: '', fileName: 'SKILL.md', meta: 'Main file', displayPath: 'SKILL.md' },
    { path: 'notes.md', fileName: 'notes.md', meta: './', displayPath: 'notes.md' },
  ])
  for (const empty of [['', '   ', undefined as unknown as string], undefined, null]) assert.equal(buildSkillFileList(empty, enT).length, 1)
  for (const [inp, out] of [['references/cli-reference.md', 'cli-reference.md'], ['SKILL.md', 'SKILL.md'], ['deploy.py?v=2', 'deploy.py'], ['', '']] as const) assert.equal(skillFileBasename(inp), out)
  for (const [inp, out] of [['', true], ['SKILL.md', true], ['references/guide.MARKDOWN', true], ['scripts/deploy.py', false], ['config.json', false]] as const) assert.equal(isSkillMarkdownFile(inp), out)
  for (const [inp, out] of [['', 'markdown'], ['references/guide.md', 'markdown'], ['scripts/deploy.py', 'python'], ['configs/setup.json', 'json'], ['bin/run.sh', 'bash'], ['assets/unknown.custom', '']] as const) assert.equal(skillFileLanguage(inp), out)
})

test('skill-scope-model & skill-scope-api: options, target/scope normalization, validation & transport shapes', async () => {
  const nodes: NodeInfo[] = [
    nodeEntry('local', true, { hostname: 'hub-container' }), nodeEntry('code2', true, { hostname: 'code2' }),
    nodeEntry('lx', true, { hostname: 'fjayblue', platform: 'win32' }), nodeEntry('offline-box', false, { hostname: 'stale-box' }),
  ]
  const defaults = buildSkillNodeOptions(nodes, undefined, enT)
  assert.deepEqual(defaults.map((o) => o.value), [HUB_SKILL_NODE_ID, 'code2', 'lx'])
  assert.deepEqual([defaults[0]!.label, defaults[1]!.label, defaults[1]!.meta, defaults[2]!.meta], ['Hub (global)', 'code2', 'linux · Online', 'fjayblue · win32 · Online'])
  const offlineOpts = buildSkillNodeOptions(nodes, 'offline-box', enT)
  assert.ok(offlineOpts.length === 4 && offlineOpts[3]!.value === 'offline-box' && String(offlineOpts[3]!.meta).includes('Offline'))
  const ghostOpts = buildSkillNodeOptions(nodes, 'ghost-node', enT)
  assert.deepEqual([ghostOpts[3]!.value, ghostOpts[3]!.meta], ['ghost-node', 'Unregistered or offline'])

  for (const [inp, exp] of [
    [undefined, { nodeId: undefined, shouldNormalize: false }], ['code2', { nodeId: 'code2', shouldNormalize: false }],
    ['local', { nodeId: undefined, shouldNormalize: true }], ['   ', { nodeId: undefined, shouldNormalize: true }], [' code2 ', { nodeId: 'code2', shouldNormalize: true }],
  ] as const) assert.deepEqual(parseSkillCenterNodeId(inp), exp)
  assert.deepEqual([skillCenterTarget(undefined), skillCenterTarget('local'), skillCenterTarget('local', { skillId: 'x' }), skillCenterTarget('code2'), skillCenterTarget('code2', { skillId: 'x' })], [
    { kind: 'skills' }, { kind: 'skills' }, { kind: 'skills', skillId: 'x' }, { kind: 'skills', nodeId: 'code2' }, { kind: 'skills', skillId: 'x', nodeId: 'code2' },
  ])
  assert.deepEqual([
    conversationSkillScope({ id: 1, cwd: '/w' }), conversationSkillScope({ id: 2, nodeId: 'remote', cwd: '/w' }),
    conversationSkillScope({ id: 3, nodeId: 'remote', cwd: '' }), conversationSkillScope({ id: 4, cwd: '' }),
  ], [
    { nodeId: 'local', cwd: '/w', conversationId: 1 }, { nodeId: 'remote', cwd: '/w', conversationId: 2 },
    { nodeId: 'remote', conversationId: 3 }, { nodeId: 'local', conversationId: 4 },
  ])
  assert.deepEqual([
    standbySkillScope({ envCustomized: true, envNodeId: '', envCwd: '/draft' }, { nodeId: 'remote', cwd: '/profile' }),
    standbySkillScope({ envCustomized: false }, { nodeId: 'remote', cwd: '/profile' }),
    standbySkillScope({ envCustomized: false }, { nodeId: 'remote', cwd: undefined }),
    standbySkillScope({ envCustomized: false }, { cwd: undefined }),
    standbySkillScope({ envCustomized: false }, undefined),
  ], [{ nodeId: 'local', cwd: '/draft' }, { nodeId: 'remote', cwd: '/profile' }, { nodeId: 'remote' }, undefined, undefined])

  // skill-scope-api validation & transport shapes
  const valid = parseSkillCatalogResult({
    nodeId: 'remote-1', cwd: '/remote/work',
    skills: [{ id: 'hub-skill', name: 'Hub', references: ['references/a.md'], managedByPlugin: 'core:host' }, { id: 'node-skill', name: '节点', references: [], source: 'node', description: '来自节点' }],
    shadowedNodeSkillIds: ['dup'], nodeUnavailable: '目标节点 remote-1 当前离线',
  }, enT)
  assert.deepEqual([valid.skills.length, valid.skills[1]!.source, valid.shadowedNodeSkillIds, valid.nodeUnavailable], [2, 'node', ['dup'], '目标节点 remote-1 当前离线'])
  assert.deepEqual(parseSkillCatalogResult({ nodeId: 'code2', skills: [] }, enT), { skills: [], shadowedNodeSkillIds: [] })

  for (const [payload, re] of [
    [null, /core:skills\.catalog/], [{}, /nodeId/], [{ skills: [] }, /nodeId/], [{ nodeId: '  ', skills: [] }, /nodeId/],
    [{ nodeId: 'local', cwd: '  ', skills: [] }, /cwd/], [{ nodeId: 'local', cwd: 5, skills: [] }, /cwd/],
    [{ nodeId: 'local' }, /skills/], [{ nodeId: 'local', skills: 'x' }, /skills/],
    [{ nodeId: 'local', skills: [{ id: '', name: 'x', references: [] }] }, /id/],
    [{ nodeId: 'local', skills: [{ id: 'a', name: 1, references: [] }] }, /name/],
    [{ nodeId: 'local', skills: [{ id: 'a', name: 'x', references: [1] }] }, /references/],
    [{ nodeId: 'local', skills: [], shadowedNodeSkillIds: [1] }, /shadowedNodeSkillIds/],
    [{ nodeId: 'local', skills: [], nodeUnavailable: 5 }, /nodeUnavailable/],
    [{ nodeId: 'local', skills: [{ id: 'a', name: 'x', references: [], source: 'weird' }] }, /source/],
  ] as Array<[unknown, RegExp]>) assert.throws(() => parseSkillCatalogResult(payload, enT), re)
  assert.throws(() => parseSkillCatalogResult({}, createWebTranslator('zh-CN')), /core:skills\.catalog 输出不合法/)

  const calls: Array<Record<string, unknown>> = []
  const transport = {
    listCatalog: async (scope: { nodeId?: string; cwd?: string; conversationId?: number }) => { calls.push({ kind: 'catalog', scope }); return { nodeId: 'remote-1', skills: [], shadowedNodeSkillIds: [] } },
    readFile: async (id: string, path?: string, opts?: { nodeId?: string; cwd?: string }) => { calls.push({ kind: 'read', id, ...(path !== undefined ? { path } : {}), ...(opts !== undefined ? { opts } : {}) }); return { text: '# SKILL' } },
  }
  assert.deepEqual(await fetchScopedSkillCatalog({ nodeId: 'remote-1' }, enT, transport), { skills: [], shadowedNodeSkillIds: [] })
  await fetchScopedSkillCatalog({ nodeId: 'remote-1', cwd: '/w' }, enT, transport)
  assert.equal((await readScopedSkillFile({ nodeId: 'remote-1' }, 'node-skill', undefined, enT, transport)).text, '# SKILL')
  await readScopedSkillFile({ nodeId: 'local', cwd: '/w' }, 'node-skill', 'references/guide.md', enT, transport)
  assert.deepEqual(calls, [
    { kind: 'catalog', scope: { nodeId: 'remote-1' } }, { kind: 'catalog', scope: { nodeId: 'remote-1', cwd: '/w' } },
    { kind: 'read', id: 'node-skill', opts: { nodeId: 'remote-1' } }, { kind: 'read', id: 'node-skill', path: 'references/guide.md', opts: { nodeId: 'local', cwd: '/w' } },
  ])
  assert.deepEqual(parseSkillReadResult({ text: 'x' }, enT), { text: 'x' })
  assert.throws(() => parseSkillReadResult({}, enT), /text/)
  assert.throws(() => parseSkillReadResult('nope', enT), /core:skills\.read/)
  assert.throws(() => parseSkillReadResult('nope', createWebTranslator('zh-CN')), /core:skills\.read 输出不合法/)
})

// 2. SkillCard & SkillDetailDialog tests

test('SkillCard: SSR badges/selection/locale/zero-emoji, copy pill stopPropagation, and click activation', async () => {
  const builtinHtml = renderCardHtml(mockSkills[0])
  assertHas(builtinHtml, ['helmx-select-card', 'skill-card', 'Helmx 命令行操作手册', 'helmx-cli', '指导大模型通过 helmx 命令行控制 Hub', 'Built-in', '2 reference files'])
  assertNoEmoji(builtinHtml)

  const selectedHtml = renderCardHtml(mockSkills[1], true)
  assertHas(selectedHtml, ['is-selected', 'aria-pressed="true"', 'Workspace', '1 reference files'])
  assertNoEmoji(selectedHtml)

  const sharedHtml = renderCardHtml(mockSkills[5])
  assert.ok(sharedHtml.includes('badge-accent') && sharedHtml.includes('Shared') && !sharedHtml.includes('Workspace'))
  assert.doesNotMatch(sharedHtml, /badge-ghost|badge-subtle/)
  assertNoEmoji(sharedHtml)

  const zhHtml = renderCardHtml({ ...mockSkills[2], description: '' }, false, makeTestStore({ locale: 'zh-CN', skills: mockSkills, primaryTarget: { kind: 'skills' } }))
  assert.ok(zhHtml.includes('暂无描述') && zhHtml.includes('title="来源：工作区"') && !zhHtml.includes('No description'))

  const noRefHtml = renderCardHtml(mockSkills[2])
  assert.ok(!noRefHtml.includes('0 reference files') && noRefHtml.includes('/skill:database-migration') && /btn-xs/.test(noRefHtml) && !/btn-pill/.test(noRefHtml))

  await withMockClipboard(async (clip) => {
    let selectedCount = 0
    await withMountedRoot(e(HostStoreProviders, { value: makeTestStore() }, e(SkillCard, { skill: mockSkills[2], selected: false, onSelect: () => void selectedCount++ })), async ({ host }) => {
      await actClick(host.querySelector('button[aria-label="Copy slash command /skill:database-migration"]'), {})
      assert.equal(selectedCount, 0)
      assert.deepEqual(clip.copied, ['/skill:database-migration'])
    })
  })

  let clicks = 0
  await withMountedRoot(e(HostStoreProviders, { value: makeTestStore() }, e(SkillCard, { skill: mockSkills[0], selected: false, onSelect: () => void clicks++ })), async ({ host }) => {
    const card = host.querySelector<HTMLElement>('.skill-card')!
    const openBtn = card.querySelector<HTMLButtonElement>('.helmx-select-card-trigger')!
    assert.deepEqual([card.tagName, openBtn.tagName], ['ARTICLE', 'BUTTON'])
    await actClick(card, {})
    await actClick(openBtn)
    assert.equal(clicks, 2)
  })
})

test('SkillDetailDialog: SSR/layout, frontmatter KvGrid, Rich/Source toggle, file switching, errors, empty, and race protection', async () => {
  const ssrHtml = renderDrawerHtml({ skill: mockSkills[0], initialContent: '# Helmx CLI 技能规范\n\n这是测试用 Markdown 文档正文。' })
  assertHas(ssrHtml, [
    'helmx-modal', 'helmx-modal-title', 'Helmx 命令行操作手册', 'helmx-cli', 'Built-in',
    'skill-reader-toolbar', 'helmx-select-trigger', 'aria-label="Choose a skill file"', 'SKILL.md',
    'Rich text', 'Source', '1/3', '3 lines', 'aria-label="Copy"', 'helmx-tabs-segmented helmx-tabs-sm',
    'skill-reader-doc', 'msg-ai-body', 'Helmx CLI 技能规范</h1>', '这是测试用 Markdown 文档正文。',
  ])
  assert.ok(!ssrHtml.includes('skill file list') && !ssrHtml.includes('# Helmx CLI 技能规范'))
  assertNoEmoji(ssrHtml)

  const sharedHtml = renderDrawerHtml({ skill: mockSkills[5], initialContent: '# Git 提交技能' })
  assert.ok(sharedHtml.includes('Shared') && sharedHtml.includes('badge-accent') && sharedHtml.includes('Machine-level shared root') && !sharedHtml.includes('Workspace'))
  assertNoEmoji(sharedHtml)
  const emptyHtml = renderDrawerHtml({ skill: null })
  assert.ok(emptyHtml.includes('No skill selected'))
  assertNoEmoji(emptyHtml)

  // Layout contract
  await withDrawer({ skill: mockSkills[0], initialContent: '# Helmx CLI 技能规范\n\n正文。' }, (host) => {
    const reader = host.querySelector<HTMLElement>('.skill-reader')!
    const [toolbar, scroll] = [...reader.children] as HTMLElement[]
    assert.ok(reader.children.length === 2 && toolbar?.classList.contains('skill-reader-toolbar') && toolbar.classList.contains('helmx-pane-toolbar') && toolbar.getAttribute('role') === 'toolbar')
    for (const sel of ['.helmx-pane-toolbar-start .skill-reader-file', '.helmx-pane-toolbar-meta .skill-reader-index', '.helmx-pane-toolbar-meta .skill-reader-lines', '.helmx-pane-toolbar-actions .skill-reader-mode', '.helmx-pane-toolbar-actions .skill-reader-copy .pane-action-label']) {
      assert.ok(toolbar!.querySelector(sel) !== null, sel)
    }
    assert.ok(scroll?.classList.contains('skill-reader-scroll') && scroll.children.length === 1 && scroll.children[0]?.classList.contains('skill-reader-body'))
    assert.ok(host.querySelector('.skill-reader-desc') === null && host.querySelector('.skill-reader-copy') !== null)
  })

  // Frontmatter KvGrid + Rich/Source toggle
  await withDrawer({ skill: mockSkills[0], readSkill: async () => ({ text: '---\nname: helmx-cli\ndescription: 头部元信息\nmanagedByPlugin: builtin:workflow\n---\n\n# 正文标题\n\n内容段落。' }) }, async (host) => {
    const body = host.querySelector<HTMLElement>('.skill-reader-body')!
    const doc = host.querySelector<HTMLElement>('.skill-reader-doc')!
    const card = doc.querySelector<HTMLElement>('.md-frontmatter-card')!
    assert.equal(body.getAttribute('data-mode'), 'rich')
    assert.ok(card?.textContent?.includes('Skill metadata') && doc.textContent?.includes('正文标题') && doc.textContent?.includes('内容段落。') && !doc.textContent?.includes('name: helmx-cli') && !doc.textContent?.includes('---'))
    assert.deepEqual([...card.querySelectorAll('.kv-key')].map((el) => el.textContent), ['name', 'description', 'managedByPlugin'])
    assert.deepEqual([...card.querySelectorAll('.kv-val')].map((el) => el.textContent), ['helmx-cli', '头部元信息', 'builtin:workflow'])
    await actClick(buttonByText(host, 'Source'), {})
    assert.equal(body.getAttribute('data-mode'), 'source')
    assertHas(host.querySelector('.skill-reader-code .code-block-wrap')!.textContent ?? '', ['---', 'name: helmx-cli', '# 正文标题'])
    await actClick(buttonByText(host, 'Rich text'), {})
    assert.ok(body.getAttribute('data-mode') === 'rich' && host.querySelector('.skill-reader-doc .md-frontmatter-card') !== null)
  })

  // No standalone description block
  const longDesc = '浏览器自动化命令行工具，供智能体打开网站、填写表单、点击按钮、截图、抓取数据。'.repeat(4)
  await withDrawer({ skill: makeSkill({ id: 'agent-browser', description: longDesc }), readSkill: async () => ({ text: '---\nname: agent-browser\ndescription: 文件内描述\n---\n\n# 规程正文' }) }, (host) => {
    for (const sel of ['.skill-reader-desc', '.skill-reader-desc-text', '.skill-reader-desc-toggle']) assert.ok(host.querySelector(sel) === null)
    assert.ok(!host.querySelector('.skill-reader')?.textContent?.includes(longDesc))
    const doc = host.querySelector<HTMLElement>('.skill-reader-doc')!
    assert.ok([...doc.querySelectorAll('.md-frontmatter-card .kv-key')].some((el) => el.textContent === 'description') && [...doc.querySelectorAll('.md-frontmatter-card .kv-val')].some((el) => el.textContent === '文件内描述') && doc.textContent?.includes('规程正文'))
  })

  // File dropdown switching, non-Markdown CodeBlockView, single-file, error, empty, race protection
  const readCalls: Array<{ id: string; path?: string }> = []
  const lib: Record<string, string> = { '': '# Main file\n\n主文件正文。', 'references/cli-reference.md': '# CLI 参考\n\n命令细节一。\n\n命令细节二。', 'references/generative-ui.md': '# 生成 UI 参考\n\n卡片细节。' }
  await withDrawer({ skill: mockSkills[0], readSkill: async (id: string, path?: string) => { readCalls.push({ id, path }); return { text: lib[path ?? ''] ?? '' } } }, async (host) => {
    assert.deepEqual(readCalls, [{ id: 'helmx-cli', path: undefined }])
    assert.ok(host.querySelector('.skill-reader-doc')?.textContent?.includes('Main file') && host.querySelector('.skill-reader-index')?.textContent?.includes('1/3') && host.querySelector('.skill-reader-lines')?.textContent?.includes('3 lines'))
    await openListboxAndClick(host.querySelector('.skill-file-select .helmx-select-trigger'), 'cli-reference.md', { scope: host })
    assert.ok(readCalls[1]!.path === 'references/cli-reference.md' && host.querySelector('.skill-reader-doc')?.textContent?.includes('CLI 参考') && host.querySelector('.skill-reader-index')?.textContent?.includes('2/3') && host.querySelector('.skill-reader-lines')?.textContent?.includes('5 lines'))
    await openListboxAndClick(host.querySelector('.skill-file-select .helmx-select-trigger'), 'generative-ui.md', { scope: host })
    assert.ok(readCalls[2]!.path === 'references/generative-ui.md' && host.querySelector('.skill-reader-index')?.textContent?.includes('3/3'))
  })

  await withDrawer({ skill: makeSkill({ id: 'ops-scripts', name: '运维脚本集', references: ['scripts/deploy.py'] }), readSkill: async (_id: string, path?: string) => ({ text: path === 'scripts/deploy.py' ? 'print("deploy")' : '# Main file' }) }, async (host) => {
    await openListboxAndClick(host.querySelector('.skill-file-select .helmx-select-trigger'), 'deploy.py', { scope: host })
    const codeWrap = host.querySelector<HTMLElement>('.skill-reader-code .code-block-wrap')!
    const wrapBtn = host.querySelector<HTMLButtonElement>('.skill-reader-toolbar .skill-reader-wrap-toggle')!
    assert.ok(host.querySelector('.skill-reader-body')?.getAttribute('data-mode') === 'source' && codeWrap.querySelector('.code-block-header') === null && codeWrap.getAttribute('data-headless') === 'true' && codeWrap.textContent?.includes('print("deploy")') && host.querySelector('.skill-reader-mode') === null)
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
    await actClick(wrapBtn, {})
    assert.ok(wrapBtn.getAttribute('aria-pressed') === 'true' && codeWrap.querySelector('.code-lines-pre-wrap') !== null)
  })
  await withDrawer({ skill: mockSkills[2], readSkill: async () => ({ text: '# 迁移演练' }) }, (host) => {
    assert.ok(host.querySelector('.skill-file-select') === null && host.querySelector('.helmx-select-trigger') === null && host.querySelector('.skill-reader-file-label')?.textContent?.includes('SKILL.md') && host.querySelector('.skill-reader-index')?.textContent?.includes('1/1') && host.querySelector('.skill-reader-doc') !== null)
  })
  await withDrawer({ skill: mockSkills[1], readSkill: async () => { throw new Error('节点离线') } }, (host) => {
    const text = host.querySelector('.callout-error')?.textContent ?? ''
    assert.ok(text.includes('Failed to read') && text.includes('节点离线'))
  })
  await withDrawer({ skill: mockSkills[1], readSkill: async () => ({ text: '' }) }, (host) => {
    assert.ok(host.querySelector('.empty-state.empty-state-compact.skill-reader-placeholder')?.textContent?.includes('The file is empty'))
  })

  let callCount = 0
  const slow = deferred<{ text: string }>()
  const fast = deferred<{ text: string }>()
  await withDrawer({ skill: mockSkills[1], readSkill: async () => (++callCount === 1 ? slow.promise : fast.promise) }, async (host) => {
    await openListboxAndClick(host.querySelector('.skill-file-select .helmx-select-trigger'), 'checklist.md', { scope: host })
    assert.equal(callCount, 2)
    await act(async () => fast.resolve({ text: '快速新请求内容' }))
    assert.ok(host.querySelector('.skill-reader-body')?.textContent?.includes('快速新请求内容'))
    await act(async () => slow.resolve({ text: '过期的慢请求内容' }))
    assert.ok(!host.querySelector('.skill-reader-body')?.textContent?.includes('过期的慢请求内容'))
  })
})

// 3. SkillCenter SSR, interactive filtering, scoped node catalog, race protection & split bidirectional navigation

interface ScopeFetchStub {
  calls: Array<{ kind: 'catalog' | 'read'; input: Record<string, unknown> }>
  catalogResponse: (input: Record<string, unknown>) => unknown
  readResponse: (input: Record<string, unknown>) => unknown
}

async function withSkillActions(overrides: Partial<Pick<ScopeFetchStub, 'catalogResponse' | 'readResponse'>>, fn: (stub: ScopeFetchStub) => Promise<void>): Promise<void> {
  const stub: ScopeFetchStub = {
    calls: [],
    catalogResponse: overrides.catalogResponse ?? ((input) => ({ nodeId: String(input.nodeId ?? ''), skills: [], shadowedNodeSkillIds: [] })),
    readResponse: overrides.readResponse ?? (() => ({ text: '' })),
  }
  const restore = stubFetch(async (input, init) => {
    const rawUrl = String(input)
    const parsed = new URL(rawUrl, 'http://localhost')
    if (String(init?.method ?? 'GET') !== 'GET') return jsonOk({ error: { code: 'not_found', message: `unexpected fetch ${rawUrl}` } }, 404)
    if (parsed.pathname === '/api/skills/scoped/catalog') {
      const actionInput: Record<string, unknown> = { nodeId: parsed.searchParams.get('nodeId') ?? '', ...(parsed.searchParams.has('cwd') ? { cwd: parsed.searchParams.get('cwd')! } : {}) }
      stub.calls.push({ kind: 'catalog', input: actionInput })
      return jsonOk(stub.catalogResponse(actionInput))
    }
    if (parsed.pathname === '/api/skills/kits') return jsonOk({ kits: [] })
    const m = /^\/api\/skills\/([^/]+)$/.exec(parsed.pathname)
    if (m !== null) {
      const actionInput: Record<string, unknown> = {
        skillId: decodeURIComponent(m[1]!),
        ...(parsed.searchParams.has('path') ? { path: parsed.searchParams.get('path')! } : {}),
        ...(parsed.searchParams.has('nodeId') ? { nodeId: parsed.searchParams.get('nodeId')! } : {}),
        ...(parsed.searchParams.has('cwd') ? { cwd: parsed.searchParams.get('cwd')! } : {}),
      }
      stub.calls.push({ kind: 'read', input: actionInput })
      return jsonOk(stub.readResponse(actionInput))
    }
    return jsonOk({ error: { code: 'not_found', message: `unexpected fetch ${rawUrl}` } }, 404)
  })
  try { await fn(stub) } finally { restore() }
}

const scopedNodeSkill = makeSkill({ id: 'deploy-runbook', name: '部署规程', description: '节点共享技能', references: ['references/rollout.md'], source: 'node' })
const scopedHubSkill = makeSkill({ id: 'helmx-cli', name: 'Helmx CLI', description: 'Hub 技能（合并目录内）', managedByPlugin: 'core:host' })

const makeScopedStore = (nodeId?: string): HelmxExternalStore => makeTestStore({
  skills: [mockSkills[0]!],
  plugins: [makePlugin({ id: 'builtin:skill-kits', name: 'Skill Kits', version: '0.1.0' })],
  primaryTarget: { kind: 'skills', ...(nodeId !== undefined ? { nodeId } : {}) },
  nodes: [nodeEntry('local', true, { hostname: 'hub' }), nodeEntry('code2', true, { hostname: 'code2' }), nodeEntry('lx', true, { hostname: 'fjayblue', platform: 'win32' }), nodeEntry('offline-box', false, { hostname: 'offline-box' })],
  conversations: [makeConversation(2, { title: '不要出现在节点下拉里的会话标题', profileId: 'assistant', cwd: '/should/not/appear/in/dropdown', model: 'faux/model', createdAt: 1, updatedAt: 30 })],
})

async function withSkillCenter(store: HelmxExternalStore, fn: (host: HTMLElement) => void | Promise<void>): Promise<void> {
  await withMountedRoot(e(HostStoreProviders, { value: store }, e(SkillCenter, { inlineDialog: true })), async ({ host }) => {
    await flushMacrotask()
    await fn(host)
  })
}

test('SkillCenter: SSR (en/empty/zh-CN) and interactive filtering/search/selection', async () => {
  const enHtml = renderToString(e(HostStoreProviders, { value: makeTestStore({ skills: mockSkills, primaryTarget: { kind: 'skills' } }) }, e(SkillCenter, { inlineDialog: true })))
  assertHas(enHtml, ['pane-topbar', 'Skills Center', 'screen-toolbar-bar', 'screen-toolbar', 'helmx-tab-count', 'Search skill name, ID, description or reference files', 'tabs-pill', 'All', 'Built-in', 'Shared', 'Workspace', 'Plugins', 'helmx-card-grid', 'Helmx 命令行操作手册', '工程代码审查规范'])
  assert.ok(!enHtml.includes('screen-subtitle') && !enHtml.includes('btn-primary'))
  assertNoEmoji(enHtml)

  const emptyHtml = renderToString(e(HostStoreProviders, { value: makeTestStore({ skills: [], primaryTarget: { kind: 'skills' } }) }, e(SkillCenter, { inlineDialog: true })))
  assert.ok(emptyHtml.includes('empty-state-prominent') && emptyHtml.includes('No matching skills'))
  assertNoEmoji(emptyHtml)

  const zhHtml = renderToString(e(HostStoreProviders, { value: makeTestStore({ locale: 'zh-CN', skills: mockSkills, primaryTarget: { kind: 'skills' } }) }, e(SkillCenter, { inlineDialog: true })))
  assertHas(zhHtml, ['技能中心', '刷新技能清单', '搜索技能名称、ID、描述或参考文件…', 'aria-label="技能分类筛选"', '全部', '内置', '插件', '共享', '工作区'])
  assert.ok(!zhHtml.includes('暂无描述') && !zhHtml.includes('Skills Center'))
  assertNoEmoji(zhHtml)

  const store = makeTestStore({ skills: mockSkills, primaryTarget: { kind: 'skills' } })
  await withMountedRoot(e(HostStoreProviders, { value: store }, e(SkillCenter, { inlineDialog: true })), async ({ host }) => {
    await fillToolbarSearch(host, 'PostgreSQL')
    assert.ok(host.querySelectorAll('.skill-card').length === 1 && host.querySelector('.skill-card')?.textContent?.includes('数据库迁移演练'))
    await actClick(host.querySelector('.search-box-clear'), {})
    assert.equal(host.querySelectorAll('.skill-card').length, 6)
    await clickCategoryTab(host, 'Built-in')
    assert.equal(host.querySelectorAll('.skill-card').length, 2)
    await clickCategoryTab(host, 'Shared')
    assert.ok(host.querySelectorAll('.skill-card').length === 1 && host.querySelector('.skill-card')?.textContent?.includes('git-commit'))
    await clickCategoryTab(host, 'All')
    const cards = host.querySelectorAll('.skill-card')
    assert.equal(cards.length, 6)
    await actClick(cards[0], {})
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', skillId: 'helmx-cli' })
  })
})

test('SkillCenter: node selector, merged catalog, diagnostics, detail read, retry, offline hint, local self-heal & switch race', async () => {
  await withSkillActions({ catalogResponse: (input) => { assert.deepEqual(input, { nodeId: 'code2' }); return { nodeId: 'code2', skills: [scopedHubSkill, scopedNodeSkill], shadowedNodeSkillIds: [] } } }, async (stub) => {
    const store = makeScopedStore(undefined)
    await withSkillCenter(store, async (host) => {
      assert.ok(stub.calls.length === 0 && host.querySelector('[data-skill-id="helmx-cli"]') !== null && host.querySelector('.skill-scope-diagnostics') === null)
      await actClick(host.querySelector('.skill-scope-select .helmx-select-trigger'))
      const opts = queryAllByRole(host, 'option').map((el) => el.textContent ?? '')
      for (const expected of ['Hub (global)', 'code2', 'lx']) assert.ok(opts.some((t) => t.includes(expected)))
      for (const forbidden of ['offline-box', '不要出现在节点下拉里的会话标题', '/should/not/appear/in/dropdown']) assert.ok(!opts.some((t) => t.includes(forbidden)))
      await actClick(getByRole(host, 'option', { name: 'code2' }))
      await flushMacrotask()
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', nodeId: 'code2' })
      assert.ok(host.querySelector('[data-skill-id="helmx-cli"]') && host.querySelector('[data-skill-id="deploy-runbook"]'))
    })
  })

  await withSkillActions(
    {
      catalogResponse: (input) => { assert.deepEqual(input, { nodeId: 'code2' }); return { nodeId: 'code2', skills: [scopedHubSkill, { ...scopedNodeSkill,
        origin: { kind: 'machine', nodeId: 'code2', path: '~/.agents/skills/deploy-runbook', resolvedDirectory: '/store/deploy-runbook' },
        shadowed: [{ kind: 'hub-custom', nodeId: 'local', path: '/hub/skills/deploy-runbook' }],
      }], shadowedNodeSkillIds: ['code-review'], nodeUnavailable: '目标节点 code2 当前离线，未能读取其节点技能库。' } },
      readResponse: (input) => { assert.deepEqual(input, { nodeId: 'code2', skillId: 'deploy-runbook' }); return { text: '# 部署规程\n\n按节点共享规程执行。' } },
    },
    async (stub) => {
      const store = makeScopedStore('code2')
      await withSkillCenter(store, async (host) => {
        assert.ok(queryByText(host, 'Node', '.tabs-pill')?.textContent?.includes('1'))
        assert.ok(host.querySelector('[data-skill-id="deploy-runbook"]')?.textContent?.includes('Node'))
        const diag = host.querySelector('.skill-scope-diagnostics')!.textContent ?? ''
        assert.ok(diag.includes('目标节点 code2 当前离线') && diag.includes('code-review') && stub.calls.filter((c) => c.kind === 'catalog').length === 1)

        await actClick(host.querySelector('[data-skill-id="deploy-runbook"]'), {})
        assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', skillId: 'deploy-runbook', nodeId: 'code2' })
        await flushMacrotask()
        const drawer = host.querySelector<HTMLElement>('.skill-detail-dialog')!
        assert.ok(drawer.textContent?.includes('Source · code2 ~/.agents/skills/deploy-runbook → /store/deploy-runbook') && drawer.textContent?.includes('Shadowed · local /hub/skills/deploy-runbook') && !drawer.textContent?.includes('undefined') && drawer.textContent?.includes('按节点共享规程执行'))
        assert.equal(stub.calls.find((c) => c.kind === 'read')?.input.skillId, 'deploy-runbook')
        await actClick(drawer.querySelector('button[aria-label="Close"]'), {})
        assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', nodeId: 'code2' })
      })
    },
  )

  await withSkillActions({ catalogResponse: () => ({ nodeId: 'code2', skills: [{ id: 'broken', name: 'x', references: 'not-an-array' }] }) }, async (stub) => {
    await withSkillCenter(makeScopedStore('code2'), async (host) => {
      assert.ok(host.querySelector('.skill-scope-diagnostics')?.textContent?.includes('Failed to load the merged skill catalog'))
      stub.catalogResponse = () => ({ nodeId: 'code2', skills: [], shadowedNodeSkillIds: [] })
      await actClick(host.querySelector('.skill-scope-diagnostics .btn'), {})
      await flushMacrotask()
      assert.ok(!host.querySelector('.skill-scope-diagnostics')?.textContent?.includes('Failed to load the merged skill catalog'))
    })
  })

  await withSkillActions({ catalogResponse: () => ({ nodeId: 'offline-box', skills: [], shadowedNodeSkillIds: [] }) }, async () => {
    await withSkillCenter(makeScopedStore('offline-box'), (host) => {
      assert.ok(host.querySelector('.skill-scope-diagnostics')?.textContent?.includes('Node offline-box is currently offline'))
    })
  })

  await withSkillActions({}, async (stub) => {
    const store = makeTestStore({ skills: [mockSkills[0]!], primaryTarget: { kind: 'skills', skillId: 'helmx-cli', nodeId: 'local' }, nodes: [nodeEntry('local', true)] })
    await withSkillCenter(store, (host) => {
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', skillId: 'helmx-cli' })
      assert.ok(stub.calls.filter((c) => c.kind === 'catalog').length === 0 && !stub.calls.some((c) => 'nodeId' in c.input) && host.querySelector('.skill-scope-diagnostics') === null)
    })
  })

  // Node switch race protection
  const gates = new Map<string, ReturnType<typeof deferred<void>>>()
  const catalogSkills: Record<string, SkillSummary[]> = { code2: [{ ...scopedNodeSkill, id: 'code2-skill' }], lx: [{ ...scopedNodeSkill, id: 'lx-skill' }] }
  await withFetchStub(
    async (input) => {
      const parsed = new URL(String(input), 'http://localhost')
      if (parsed.pathname !== '/api/skills/scoped/catalog') return jsonOk({ text: '' })
      const key = String(parsed.searchParams.get('nodeId'))
      const gate = deferred<void>()
      gates.set(key, gate)
      await gate.promise
      return jsonOk({ nodeId: key, skills: catalogSkills[key] ?? [], shadowedNodeSkillIds: [] })
    },
    async () => {
      const store = makeScopedStore('code2')
      await withSkillCenter(store, async (host) => {
        assert.ok(gates.has('code2'))
        await act(async () => store.actions.openTarget({ kind: 'skills', nodeId: 'lx' }))
        await flushMacrotask()
        assert.ok(gates.has('lx'))
        await act(async () => { gates.get('lx')!.resolve(); await flushMacrotask() })
        assert.ok(host.querySelector('[data-skill-id="lx-skill"]'))
        await act(async () => { gates.get('code2')!.resolve(); await flushMacrotask() })
        assert.ok(host.querySelector('[data-skill-id="lx-skill"]') && host.querySelector('[data-skill-id="code2-skill"]') === null)
      })
    },
  )
})

test('SkillDetailDialog & SkillCenter: bidirectional owner navigation in primary and split contexts with Hash round-trip', async () => {
  const coreSkill = makeSkill({ id: 'helmx-cli', name: 'Helmx CLI', managedByPlugin: 'core:host' })
  const pluginSkill = makeSkill({ id: 'workflow-guide', name: 'Workflow Guide', managedByPlugin: 'builtin:workflow' })
  const coreTarget = { kind: 'plugins', tab: 'core', coreOwner: 'core:host' } as const
  const pluginTarget = { kind: 'plugins', pluginId: 'builtin:workflow' } as const
  const primary = { kind: 'conversation' as const, conversationId: 99 }

  const opened: unknown[] = []
  await withTestStore(
    e(SkillDetailDialog, { skill: coreSkill, open: true, inline: true, initialContent: '# Helmx CLI', readSkill: async () => ({ text: '# Helmx CLI' }), onClose: () => {} }),
    { primaryTarget: { kind: 'skills', skillId: 'helmx-cli' } },
    async ({ store, container, rerender }) => {
      stubStoreActions(store, { openTarget: (target) => { opened.push(target) } })
      await actClick(buttonByText(container, 'Inspect core capability'))
      assert.deepEqual(opened.at(-1), coreTarget)
      await rerender(e(SkillDetailDialog, { skill: pluginSkill, open: true, inline: true, initialContent: '# Workflow', readSkill: async () => ({ text: '# Workflow' }), onClose: () => {} }))
      await actClick(buttonByText(container, 'Inspect plugin'))
      assert.deepEqual(opened.at(-1), pluginTarget)
    },
  )

  const spyOpenTarget = (store: HelmxExternalStore) => {
    const calls: Array<{ target: unknown; opts: unknown }> = []
    const real = store.actions.openTarget
    stubStoreActions(store, { openTarget: (target, opts) => { calls.push({ target, opts }); real(target, opts) } })
    return { calls, real }
  }
  const assertSplitHash = (store: HelmxExternalStore, expectedRight: unknown) => {
    const loc = store.zustand.getState().locationTargets
    assert.deepEqual([loc.primaryTarget, loc.rightTarget], [primary, expectedRight])
    const parsed = parseLocationHash(formatLocationHash({ primaryTarget: loc.primaryTarget, rightFrame: loc.rightTarget, activeModal: null }))
    assert.deepEqual([parsed.primaryTarget, parsed.rightFrame], [primary, expectedRight])
  }

  await withFetchStub(
    async (input) => (String(input).startsWith('/api/skills/') ? jsonOk({ text: '# Skill Body' }) : jsonOk({ error: { code: 'not_found', message: `unexpected ${String(input)}` } }, 404)),
    async () => {
      const store = makeTestStore({ skills: [coreSkill, pluginSkill], primaryTarget: primary, rightTarget: { kind: 'skills', skillId: 'helmx-cli' } })
      const { calls, real } = spyOpenTarget(store)
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(SkillCenter, { isSplit: true, inlineDialog: true })), async ({ host, rerender }) => {
        await flushMacrotask()
        await actClick(buttonByText(host, 'Inspect core capability'))
        assert.deepEqual(calls.at(-1), { target: coreTarget, opts: { split: true } })
        assertSplitHash(store, coreTarget)

        await act(async () => real({ kind: 'skills', skillId: 'workflow-guide' }, { split: true }))
        await flushMacrotask()
        await actClick(buttonByText(host, 'Inspect plugin'))
        assert.deepEqual(calls.at(-1), { target: pluginTarget, opts: { split: true } })
        assertSplitHash(store, pluginTarget)

        const standaloneStore = makeTestStore({ primaryTarget: primary, rightTarget: { kind: 'skills', skillId: 'helmx-cli' } })
        const standaloneSpy = spyOpenTarget(standaloneStore)
        await rerender(e(HostStoreProviders, { value: standaloneStore }, e(SkillDetailDialog, { skill: coreSkill, open: true, isSplit: true, inline: true, initialContent: '# Helmx CLI', readSkill: async () => ({ text: '# Helmx CLI' }), onClose: () => {} })))
        await actClick(buttonByText(host, 'Inspect core capability'))
        assert.deepEqual(standaloneSpy.calls.at(-1), { target: coreTarget, opts: { split: true } })
        assertSplitHash(standaloneStore, coreTarget)

        const primaryStore = makeTestStore({ skills: [coreSkill, pluginSkill], primaryTarget: { kind: 'skills', skillId: 'workflow-guide' }, rightTarget: null })
        const primarySpy = spyOpenTarget(primaryStore)
        await rerender(e(HostStoreProviders, { value: primaryStore }, e(SkillCenter, { inlineDialog: true })))
        await flushMacrotask()
        await actClick(buttonByText(host, 'Inspect plugin'))
        assert.deepEqual(primarySpy.calls.at(-1), { target: pluginTarget, opts: undefined })
        assert.deepEqual([primaryStore.zustand.getState().locationTargets.primaryTarget, primaryStore.zustand.getState().locationTargets.rightTarget], [pluginTarget, null])
      })
    },
  )
})
