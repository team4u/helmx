import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin, makeSkill as baseMakeSkill, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()

const React = (await import('react')).default
const { act } = await import('react')
const { renderToString } = await import('react-dom/server')

import type { NodeInfo, SkillSummary } from '@helmx/protocol'
import {
  buildSkillCategoryCounts,
  filterSkills,
  getSkillSourceBadge,
  isSkillAgents,
  isSkillBuiltin,
  isSkillCore,
  isSkillInTab,
  isSkillPlugin,
  isSkillWorkspace,
  resolveSkillOwnerTarget,
} from '../src/skills/skill-center-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { isSkillVisible } from '../src/shell/conversation-status-model.js'
import {
  buildSkillFileList,
  isSkillMarkdownFile,
  skillFileBasename,
  skillFileLanguage,
} from '../src/skills/skill-reader-model.js'
import { HelmxExternalStoreContext } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import {
  fetchScopedSkillCatalog,
  parseSkillCatalogResult,
  parseSkillReadResult,
  readScopedSkillFile,
} from '../src/skills/skill-scope-api.js'
import {
  HUB_SKILL_NODE_ID,
  buildSkillNodeOptions,
  conversationSkillScope,
  parseSkillCenterNodeId,
  skillCenterTarget,
  standbySkillScope,
} from '../src/skills/skill-scope-model.js'

// Dynamically loaded after ensureHappyDom() because Radix Select/HelmxIcon read window/document on import.
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountWithTestStore } = await import('./helpers/center-harness.js')
const { SkillCard } = await import('../src/skills/SkillCard.js')
const { SkillDetailDrawer } = await import('../src/skills/SkillDetailDrawer.js')
const { SkillCenter } = await import('../src/skills/SkillCenter.js')

const enT = createWebTranslator('en')
const e = React.createElement
const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const makeSkill = (partial: Partial<SkillSummary> & { id: string }): SkillSummary =>
  baseMakeSkill({ description: '测试技能描述', ...partial })

const renderDrawerElement = (props: React.ReactElement) =>
  e(HelmxExternalStoreContext.Provider, { value: makeTestStore() }, props)

const renderCardElement = (props: React.ReactElement) => e(HostStoreProviders, { value: makeTestStore() }, props)

async function withDrawer(
  props: Record<string, unknown>,
  fn: (host: HTMLElement) => void | Promise<void>,
): Promise<void> {
  await withMountedRoot(
    renderDrawerElement(e(SkillDetailDrawer, { open: true, inline: true, onClose: () => {}, ...props } as never)),
    async ({ host }) => fn(host),
  )
}

async function chooseSelectOption(host: HTMLElement, selector: string, optionText: string): Promise<string[]> {
  const trigger = host.querySelector(`${selector} .helmx-select-trigger`) as HTMLElement | null
  assert.ok(trigger, `select trigger ${selector} must render`)
  await actKey(trigger, 'Enter')
  const options = Array.from(host.querySelectorAll('[role="option"]')) as HTMLElement[]
  const labels = options.map((el) => el.textContent ?? '')
  const target = options.find((el) => el.textContent?.includes(optionText))
  assert.ok(target, `options must include ${optionText}, got ${JSON.stringify(labels)}`)
  await actKey(target, 'Enter')
  return labels
}

const chooseFileOption = (host: HTMLElement, optionText: string) =>
  chooseSelectOption(host, '.skill-file-select', optionText)

const chooseScopeNodeOption = (host: HTMLElement, optionText: string) =>
  chooseSelectOption(host, '.skill-scope-select', optionText)

const mockSkills: [SkillSummary, SkillSummary, SkillSummary, SkillSummary, SkillSummary, SkillSummary] = [
  makeSkill({
    id: 'helmx-cli',
    name: 'Helmx 命令行操作手册',
    description: '指导大模型通过 helmx 命令行控制 Hub、检查状态与排查问题',
    references: ['references/cli-reference.md', 'references/generative-ui.md'],
    managedByPlugin: 'builtin:workflow',
  }),
  makeSkill({
    id: 'code-review',
    name: '工程代码审查规范',
    description: '自动化审查 PR 代码规范、单元测试覆盖率与类型安全',
    references: ['references/checklist.md'],
  }),
  makeSkill({
    id: 'database-migration',
    name: '数据库迁移演练',
    description: 'SQLite 与 PostgreSQL 数据库结构平滑变更与回滚规程',
  }),
  makeSkill({
    id: 'herdr-deploy',
    name: 'Herdr 集群发布',
    description: '多节点容器部署与健康检查',
    references: ['references/cluster.md', 'references/health.md'],
    managedByPlugin: 'builtin:herdr',
  }),
  makeSkill({
    id: 'community-linter',
    name: '社区语法分析器',
    description: '基于 ESLint 与 Prettier 的第三方静态代码分析规则',
    references: ['references/rules.md'],
    managedByPlugin: 'community:linter',
  }),
  makeSkill({
    id: 'git-commit',
    name: 'Git 提交信息生成',
    description: '生成符合规范的中文 Git 提交信息',
    source: 'agents',
  }),
]

// 1. Pure model tests (skill-center-model.ts & skill-reader-model.ts)

test('skill-center-model: skill category pure functions (builtin / plugin / shared / workspace)', () => {
  const builtinAssistant = makeSkill({ id: 'assistant-helper', managedByPlugin: 'builtin:workflow' })
  const builtinCli = makeSkill({ id: 'helmx-cli', managedByPlugin: 'builtin:workflow' })
  const pluginManaged = makeSkill({ id: 'custom-skill', managedByPlugin: 'vendor:tools' })
  const workspacePrivate = makeSkill({ id: 'my-private-skill' })
  const agentsShared = makeSkill({ id: 'git-commit', source: 'agents' })

  const matrix: Array<[SkillSummary, boolean, boolean, boolean, boolean]> = [
    [builtinAssistant, true, false, false, false],
    [builtinCli, true, false, false, false],
    [pluginManaged, false, true, false, false],
    [agentsShared, false, false, true, false],
    [workspacePrivate, false, false, false, true],
  ]
  for (const [skill, builtin, plugin, agents, workspace] of matrix) {
    assert.equal(isSkillBuiltin(skill), builtin)
    assert.equal(isSkillPlugin(skill), plugin)
    assert.equal(isSkillAgents(skill), agents)
    assert.equal(isSkillWorkspace(skill), workspace)
  }
})

test('skill-center-model: buildSkillCategoryCounts counts each category accurately', () => {
  assert.deepEqual(buildSkillCategoryCounts(mockSkills), {
    all: 6,
    core: 0,
    builtin: 2,
    workspace: 2,
    plugins: 1,
    agents: 1,
    node: 0,
  })
  assert.deepEqual(buildSkillCategoryCounts([]), {
    all: 0,
    core: 0,
    builtin: 0,
    workspace: 0,
    plugins: 0,
    agents: 0,
    node: 0,
  })
})

test('skill-center-model: filterSkills category filtering and multi-dimension search (ID / name / description / references)', () => {
  const builtinSkills = filterSkills(mockSkills, { query: '', categoryTab: 'builtin' })
  assert.equal(builtinSkills.length, 2)
  assert.ok(builtinSkills.every((s) => isSkillBuiltin(s)))

  const workspaceSkills = filterSkills(mockSkills, { query: '', categoryTab: 'workspace' })
  assert.equal(workspaceSkills.length, 2)
  assert.ok(workspaceSkills.every((s) => isSkillWorkspace(s)))

  assert.deepEqual(
    filterSkills(mockSkills, { query: '', categoryTab: 'plugins' }).map((s) => s.id),
    ['community-linter'],
  )
  const agentsSkills = filterSkills(mockSkills, { query: '', categoryTab: 'agents' })
  assert.deepEqual(agentsSkills.map((s) => s.id), ['git-commit'])
  assert.ok(agentsSkills.every((s) => isSkillAgents(s)))

  const searches: Array<[string, 'all' | 'builtin' | 'workspace', string[]]> = [
    ['代码审查', 'all', ['code-review']],
    ['helmx-cli', 'all', ['helmx-cli']],
    ['PostgreSQL', 'all', ['database-migration']],
    ['generative-ui.md', 'all', ['helmx-cli']],
    ['多节点', 'builtin', ['herdr-deploy']],
    ['多节点', 'workspace', []],
  ]
  for (const [query, categoryTab, expectedIds] of searches) {
    assert.deepEqual(filterSkills(mockSkills, { query, categoryTab }).map((s) => s.id), expectedIds)
  }
})

test('skill-center-model: getSkillSourceBadge mapping', () => {
  assert.deepEqual(getSkillSourceBadge(makeSkill({ id: 'helmx-cli', managedByPlugin: 'builtin:workflow' }), enT), {
    label: 'Built-in',
    variant: 'builtin',
  })
  assert.deepEqual(getSkillSourceBadge(mockSkills[4], enT), { label: 'community:linter', variant: 'plugin' })
  assert.deepEqual(
    getSkillSourceBadge(makeSkill({ id: 'code-review' }), enT),
    { label: 'Workspace', variant: 'workspace' },
  )
  assert.deepEqual(getSkillSourceBadge(makeSkill({ id: 'git-commit', source: 'agents' }), enT), {
    label: 'Shared',
    variant: 'agents',
  })
})

test('skill-reader-model: buildSkillFileList main file first + reference short names and directory hints', () => {
  assert.deepEqual(buildSkillFileList(['references/cli-reference.md', 'scripts/deploy.py'], enT), [
    { path: '', fileName: 'SKILL.md', meta: 'Main file', displayPath: 'SKILL.md' },
    {
      path: 'references/cli-reference.md',
      fileName: 'cli-reference.md',
      meta: 'references/',
      displayPath: 'references/cli-reference.md',
    },
    { path: 'scripts/deploy.py', fileName: 'deploy.py', meta: 'scripts/', displayPath: 'scripts/deploy.py' },
  ])
  assert.deepEqual(buildSkillFileList(['notes.md'], enT), [
    { path: '', fileName: 'SKILL.md', meta: 'Main file', displayPath: 'SKILL.md' },
    { path: 'notes.md', fileName: 'notes.md', meta: './', displayPath: 'notes.md' },
  ])
  assert.equal(buildSkillFileList(['', '   ', undefined as unknown as string], enT).length, 1)
  assert.equal(buildSkillFileList(undefined, enT).length, 1)
  assert.equal(buildSkillFileList(null, enT).length, 1)
})

test('skill-reader-model: skillFileBasename and isSkillMarkdownFile classification', () => {
  for (const [input, expected] of [
    ['references/cli-reference.md', 'cli-reference.md'],
    ['SKILL.md', 'SKILL.md'],
    ['deploy.py?v=2', 'deploy.py'],
    ['', ''],
  ] as const) {
    assert.equal(skillFileBasename(input), expected)
  }
  for (const [input, expected] of [
    ['', true],
    ['SKILL.md', true],
    ['references/guide.MARKDOWN', true],
    ['scripts/deploy.py', false],
    ['config.json', false],
  ] as const) {
    assert.equal(isSkillMarkdownFile(input), expected)
  }
})

test('skill-reader-model: skillFileLanguage derives the syntax language from the file suffix', () => {
  for (const [input, expected] of [
    ['', 'markdown'],
    ['references/guide.md', 'markdown'],
    ['scripts/deploy.py', 'python'],
    ['configs/setup.json', 'json'],
    ['bin/run.sh', 'bash'],
    ['assets/unknown.custom', ''],
  ] as const) {
    assert.equal(skillFileLanguage(input), expected)
  }
})

// 2. SkillCard component tests

test('SkillCard: SSR structure, source badge, reference pills and the zero-emoji rule', () => {
  const html = renderToString(renderCardElement(e(
    SkillCard,
    { skill: mockSkills[0], selected: false, onSelect: () => {} },
  )))
  for (const fragment of [
    'helmx-select-card',
    'skill-card',
    'Helmx 命令行操作手册',
    'helmx-cli',
    '指导大模型通过 helmx 命令行控制 Hub',
    'Built-in',
    '2 reference files',
  ]) {
    assert.ok(html.includes(fragment))
  }
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillCard: selected state and the workspace source badge', () => {
  const html = renderToString(renderCardElement(e(
    SkillCard,
    { skill: mockSkills[1], selected: true, onSelect: () => {} },
  )))
  for (const fragment of ['is-selected', 'aria-pressed="true"', 'Workspace', '1 reference files']) {
    assert.ok(html.includes(fragment))
  }
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillCard: shared-root skills show the shared badge with the accent style', () => {
  const html = renderToString(renderCardElement(e(
    SkillCard,
    { skill: mockSkills[5], selected: false, onSelect: () => {} },
  )))
  assert.ok(html.includes('badge-accent') && html.includes('Shared') && !html.includes('Workspace'))
  assert.doesNotMatch(html, /badge-ghost|badge-subtle/)
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillCard: omits the 0-references pill without references; the /skill:<id> command pill copies and stops propagation', async () => {
  const noRefSkill = mockSkills[2]
  let selectedCount = 0

  const html = renderToString(renderCardElement(e(
    SkillCard,
    { skill: noRefSkill, selected: false, onSelect: () => {} },
  )))
  assert.ok(!html.includes('0 reference files') && html.includes('/skill:database-migration'))
  assert.match(html, /btn-xs/)
  assert.doesNotMatch(html, /btn-pill/)

  const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const copied: string[] = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  })
  try {
    await withMountedRoot(
      renderCardElement(e(SkillCard, { skill: noRefSkill, selected: false, onSelect: () => void selectedCount++ })),
      async ({ host }) => {
        const copyBtn = host.querySelector('button[aria-label="Copy slash command /skill:database-migration"]')
        assert.ok(copyBtn)
        await actClick(copyBtn, {})
        assert.equal(selectedCount, 0)
        assert.deepEqual(copied, ['/skill:database-migration'])
      },
    )
  } finally {
    if (origClipboardDesc !== undefined) Object.defineProperty(navigator, 'clipboard', origClipboardDesc)
    else delete (navigator as unknown as Record<string, unknown>).clipboard
  }
})

test('SkillCard: mouse click and keyboard accessibility activation', async () => {
  let selectedCount = 0
  await withMountedRoot(
    renderCardElement(e(SkillCard, { skill: mockSkills[0], selected: false, onSelect: () => void selectedCount++ })),
    async ({ host }) => {
      const card = host.querySelector('.skill-card') as HTMLElement
      assert.equal(card.tagName, 'ARTICLE')
      const openBtn = card.querySelector<HTMLButtonElement>('.helmx-select-card-trigger')!
      assert.equal(openBtn.tagName, 'BUTTON')

      await actClick(card, {})
      assert.equal(selectedCount, 1)
      await actClick(openBtn)
      assert.equal(selectedCount, 2)
    },
  )
})

// 4. SkillDetailDrawer component tests

test('SkillDetailDrawer: SSR renders the single-row file toolbar and rich reader area (no tab wall, zero emoji)', () => {
  const html = renderToString(
    renderDrawerElement(
      e(SkillDetailDrawer, {
        skill: mockSkills[0],
        open: true,
        inline: true,
        initialContent: '# Helmx CLI 技能规范\n\n这是测试用 Markdown 文档正文。',
        onClose: () => {},
      }),
    ),
  )
  for (const fragment of [
    'primary-drawer-content',
    'primary-drawer-title',
    'Helmx 命令行操作手册',
    'helmx-cli',
    'Built-in',
    'skill-reader-toolbar',
    'helmx-select-trigger',
    'aria-label="Choose a skill file"',
    'SKILL.md',
    'Rich text',
    'Source',
    '1/3',
    '3 lines',
    'aria-label="Copy"',
    'helmx-tabs-segmented helmx-tabs-sm',
    'skill-reader-doc',
    'msg-ai-body',
    'Helmx CLI 技能规范</h1>',
    '这是测试用 Markdown 文档正文。',
  ]) {
    assert.ok(html.includes(fragment))
  }
  assert.ok(!html.includes('skill file list') && !html.includes('# Helmx CLI 技能规范'))
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillDetailDrawer: rich mode converts frontmatter into a KvGrid metadata card flowing with the body; source mode keeps the raw text', async () => {
  const frontmatterDoc =
    '---\nname: helmx-cli\ndescription: 头部元信息\nmanagedByPlugin: builtin:workflow\n---\n\n# 正文标题\n\n内容段落。'
  await withDrawer({ skill: mockSkills[0], readSkill: async () => ({ text: frontmatterDoc }) }, async (host) => {
    const readerBody = host.querySelector('.skill-reader-body') as HTMLElement
    assert.equal(readerBody.getAttribute('data-mode'), 'rich')
    const doc = host.querySelector('.skill-reader-doc') as HTMLElement
    const card = doc.querySelector('.md-frontmatter-card') as HTMLElement
    assert.ok(card && card.textContent?.includes('Skill metadata'))
    assert.deepEqual(
      Array.from(card.querySelectorAll('.kv-key')).map((el) => el.textContent),
      ['name', 'description', 'managedByPlugin'],
    )
    assert.deepEqual(
      Array.from(card.querySelectorAll('.kv-val')).map((el) => el.textContent),
      ['helmx-cli', '头部元信息', 'builtin:workflow'],
    )
    assert.ok(doc.textContent?.includes('正文标题') && doc.textContent?.includes('内容段落。'))
    assert.ok(!doc.textContent?.includes('name: helmx-cli') && !doc.textContent?.includes('---'))

    await actClick(buttonByText(host, 'Source'), {})
    assert.equal(readerBody.getAttribute('data-mode'), 'source')
    const codeWrap = host.querySelector('.skill-reader-code .code-block-wrap') as HTMLElement
    assert.ok(
      codeWrap.textContent?.includes('---') &&
        codeWrap.textContent?.includes('name: helmx-cli') &&
        codeWrap.textContent?.includes('# 正文标题'),
    )

    await actClick(buttonByText(host, 'Rich text'), {})
    assert.equal(readerBody.getAttribute('data-mode'), 'rich')
    assert.ok(host.querySelector('.skill-reader-doc .md-frontmatter-card'))
  })
})

test('SkillDetailDrawer: file dropdown switches reference files with index/line-count sync', async () => {
  const readCalls: Array<{ id: string; path?: string }> = []
  const library: Record<string, string> = {
    '': '# Main file\n\n主文件正文。',
    'references/cli-reference.md': '# CLI 参考\n\n命令细节一。\n\n命令细节二。',
    'references/generative-ui.md': '# 生成 UI 参考\n\n卡片细节。',
  }
  await withDrawer(
    {
      skill: mockSkills[0],
      readSkill: async (id: string, path?: string) => {
        readCalls.push({ id, path })
        return { text: library[path ?? ''] ?? '' }
      },
    },
    async (host) => {
      assert.deepEqual(readCalls, [{ id: 'helmx-cli', path: undefined }])
      assert.ok(host.querySelector('.skill-reader-doc')?.textContent?.includes('Main file'))
      assert.ok(host.querySelector('.skill-reader-index')?.textContent?.includes('1/3'))
      assert.ok(host.querySelector('.skill-reader-lines')?.textContent?.includes('3 lines'))

      await chooseFileOption(host, 'cli-reference.md')
      assert.equal(readCalls[1]!.path, 'references/cli-reference.md')
      assert.ok(host.querySelector('.skill-reader-doc')?.textContent?.includes('CLI 参考'))
      assert.ok(host.querySelector('.skill-reader-index')?.textContent?.includes('2/3'))
      assert.ok(host.querySelector('.skill-reader-lines')?.textContent?.includes('5 lines'))

      await chooseFileOption(host, 'generative-ui.md')
      assert.equal(readCalls[2]!.path, 'references/generative-ui.md')
      assert.ok(host.querySelector('.skill-reader-index')?.textContent?.includes('3/3'))
    },
  )
})

test('SkillDetailDrawer: non-Markdown files use CodeBlockView with suffix-derived language; single-file skills render no dropdown', async () => {
  const pySkill = makeSkill({ id: 'ops-scripts', name: '运维脚本集', references: ['scripts/deploy.py'] })
  await withDrawer(
    {
      skill: pySkill,
      readSkill: async (_id: string, path?: string) => ({
        text: path === 'scripts/deploy.py' ? 'print("deploy")' : '# Main file',
      }),
    },
    async (host) => {
      await chooseFileOption(host, 'deploy.py')
      assert.equal(host.querySelector('.skill-reader-body')?.getAttribute('data-mode'), 'source')
      const codeWrap = host.querySelector('.skill-reader-code .code-block-wrap') as HTMLElement
      assert.ok(codeWrap.querySelector('.code-block-header')?.textContent?.includes('python'))
      assert.ok(codeWrap.textContent?.includes('print("deploy")'))
      assert.ok(host.querySelector('.skill-reader-mode') === null)
    },
  )

  await withDrawer({ skill: mockSkills[2], readSkill: async () => ({ text: '# 迁移演练' }) }, (host) => {
    assert.ok(host.querySelector('.skill-file-select') === null && host.querySelector('.helmx-select-trigger') === null)
    assert.ok(host.querySelector('.skill-reader-file-label')?.textContent?.includes('SKILL.md'))
    assert.ok(host.querySelector('.skill-reader-index')?.textContent?.includes('1/1'))
    assert.ok(host.querySelector('.skill-reader-doc'))
  })
})

test('SkillDetailDrawer: Failed to read errors explicitly and empty files show a placeholder, never a silent degradation', async () => {
  await withDrawer(
    {
      skill: mockSkills[1],
      readSkill: async () => {
        throw new Error('节点离线')
      },
    },
    (host) => {
      const callout = host.querySelector('.callout-error') as HTMLElement
      assert.ok(callout.textContent?.includes('Failed to read') && callout.textContent?.includes('节点离线'))
    },
  )

  await withDrawer({ skill: mockSkills[1], readSkill: async () => ({ text: '' }) }, (host) => {
    const placeholder = host.querySelector('.empty-state.empty-state-compact.skill-reader-placeholder') as HTMLElement
    assert.ok(placeholder.textContent?.includes('The file is empty'))
  })
})

test('SkillDetailDrawer: shared-root skills annotate their source with no edit entry', () => {
  const html = renderToString(
    renderDrawerElement(
      e(SkillDetailDrawer, {
        skill: mockSkills[5],
        open: true,
        inline: true,
        initialContent: '# Git 提交技能',
        onClose: () => {},
      }),
    ),
  )
  assert.ok(html.includes('Shared') && html.includes('badge-accent') && html.includes('Machine-level shared root'))
  assert.ok(!html.includes('Workspace'))
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillDetailDrawer: renders the empty state when no skill is selected', () => {
  const html = renderToString(
    renderDrawerElement(e(SkillDetailDrawer, { skill: null, open: true, inline: true, onClose: () => {} })),
  )
  assert.ok(html.includes('No skill selected'))
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillDetailDrawer: async body reads with algebraic race protection (loadGenerationRef)', async () => {
  let callCount = 0
  const slow = deferred<{ text: string }>()
  const fast = deferred<{ text: string }>()
  await withDrawer(
    {
      skill: mockSkills[1],
      readSkill: async () => (++callCount === 1 ? slow.promise : fast.promise),
    },
    async (host) => {
      await chooseFileOption(host, 'checklist.md')
      assert.equal(callCount, 2)
      await act(async () => fast.resolve({ text: '快速新请求内容' }))
      assert.ok(host.querySelector('.skill-reader-body')?.textContent?.includes('快速新请求内容'))
      await act(async () => slow.resolve({ text: '过期的慢请求内容' }))
      assert.ok(!host.querySelector('.skill-reader-body')?.textContent?.includes('过期的慢请求内容'))
    },
  )
})

test('SkillDetailDrawer: skill.description no longer renders as a standalone block; descriptions come only from the frontmatter table', async () => {
  const longDesc =
    '浏览器自动化命令行工具，供智能体打开网站、填写表单、点击按钮、截图、抓取数据、自动化测试 Web 应用、登录站点或执行任何需要网页交互的任务；也适用于探索性测试、食粮验证与问题排查。'.repeat(2)
  const docWithFrontmatter = '---\nname: agent-browser\ndescription: 文件内描述\n---\n\n# 规程正文'

  await withDrawer(
    {
      skill: makeSkill({ id: 'agent-browser', description: longDesc }),
      readSkill: async () => ({ text: docWithFrontmatter }),
    },
    (host) => {
      assert.ok(host.querySelector('.skill-reader-desc') === null)
      assert.ok(host.querySelector('.skill-reader-desc-text') === null)
      assert.ok(host.querySelector('.skill-reader-desc-toggle') === null)
      assert.ok(!host.querySelector('.skill-reader')?.textContent?.includes(longDesc))
      const doc = host.querySelector('.skill-reader-doc') as HTMLElement
      assert.ok(Array.from(doc.querySelectorAll('.md-frontmatter-card .kv-key')).some((el) => el.textContent === 'description'))
      assert.ok(Array.from(doc.querySelectorAll('.md-frontmatter-card .kv-val')).some((el) => el.textContent === '文件内描述'))
      assert.ok(doc.textContent?.includes('规程正文'))
    },
  )
})

test('SkillDetailDrawer: layout contract — the toolbar hugs the header; metadata and body share one scroll area', async () => {
  await withDrawer({ skill: mockSkills[0], initialContent: '# Helmx CLI 技能规范\n\n正文。' }, (host) => {
    const reader = host.querySelector('.skill-reader') as HTMLElement
    const children = Array.from(reader.children) as HTMLElement[]
    assert.equal(children.length, 2)
    assert.ok(children[0]?.classList.contains('skill-reader-toolbar'))
    assert.ok(children[0]?.classList.contains('helmx-pane-toolbar'))
    assert.equal(children[0]?.getAttribute('role'), 'toolbar')
    for (const sel of [
      '.helmx-pane-toolbar-start .skill-reader-file',
      '.helmx-pane-toolbar-meta .skill-reader-index',
      '.helmx-pane-toolbar-meta .skill-reader-lines',
      '.helmx-pane-toolbar-actions .skill-reader-mode',
      '.helmx-pane-toolbar-actions .skill-reader-copy .pane-action-label',
    ]) {
      assert.ok(children[0]?.querySelector(sel) !== null)
    }
    assert.ok(children[1]?.classList.contains('skill-reader-scroll'))
    const scrollChildren = Array.from(children[1]!.children) as HTMLElement[]
    assert.equal(scrollChildren.length, 1)
    assert.ok(scrollChildren[0]?.classList.contains('skill-reader-body'))
    assert.ok(host.querySelector('.skill-reader-desc') === null && host.querySelector('.skill-reader-copy') !== null)
  })
})

// 5. SkillCenter component tests

test('SkillCenter: SSR renders the top bar, search bar, grid flow and zero-emoji rule', () => {
  const store = makeTestStore({ skills: mockSkills, primaryTarget: { kind: 'skills' } })
  const html = renderToString(e(HostStoreProviders, { value: store }, e(SkillCenter, { inlineDrawer: true })))
  for (const fragment of [
    'pane-topbar',
    'Skills Center',
    'screen-toolbar-bar',
    'screen-toolbar',
    'helmx-tab-count',
    'Search skill name, ID, description or reference files',
    'tabs-pill',
    'All',
    'Built-in',
    'Shared',
    'Workspace',
    'Plugins',
    'helmx-card-grid',
    'Helmx 命令行操作手册',
    '工程代码审查规范',
  ]) {
    assert.ok(html.includes(fragment))
  }
  assert.ok(!html.includes('screen-subtitle') && !html.includes('btn-primary'))
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillCenter: renders the empty state with zero emoji when nothing matches', () => {
  const store = makeTestStore({ skills: [], primaryTarget: { kind: 'skills' } })
  const html = renderToString(e(HostStoreProviders, { value: store }, e(SkillCenter, { inlineDrawer: true })))
  assert.ok(html.includes('empty-state-prominent') && html.includes('No matching skills'))
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillCenter: zh-CN locale renders the localized center copy', () => {
  const store = makeTestStore({ locale: 'zh-CN', skills: mockSkills, primaryTarget: { kind: 'skills' } })
  const html = renderToString(e(HostStoreProviders, { value: store }, e(SkillCenter, { inlineDrawer: true })))
  for (const fragment of [
    '技能中心',
    '刷新技能清单',
    '搜索技能名称、ID、描述或参考文件…',
    'aria-label="技能分类筛选"',
    '全部',
    '内置',
    '插件',
    '共享',
    '工作区',
  ]) {
    assert.ok(html.includes(fragment))
  }
  assert.ok(!html.includes('暂无描述') && !html.includes('Skills Center'))
  assert.doesNotMatch(html, emojiRegex)
})

test('SkillCard: zh-CN locale renders localized card copy via the store translator', () => {
  const noDescSkill: SkillSummary = { ...mockSkills[2], description: '' }
  const store = makeTestStore({ locale: 'zh-CN', skills: mockSkills, primaryTarget: { kind: 'skills' } })
  const html = renderToString(
    e(HostStoreProviders, { value: store }, e(SkillCard, { skill: noDescSkill, selected: false, onSelect: () => {} })),
  )
  assert.ok(html.includes('暂无描述') && html.includes('title="来源：工作区"') && !html.includes('No description'))
})

test('SkillCenter: interactive filtering, search and drawer wiring (openTarget)', async () => {
  const store = makeTestStore({ skills: mockSkills, primaryTarget: { kind: 'skills' } })
  await withMountedRoot(e(
    HostStoreProviders,
    { value: store },
    e(SkillCenter, { inlineDrawer: true }),
  ), async ({ host }) => {
    const searchInput = host.querySelector('.search-box-toolbar input') as HTMLInputElement
    await actType(searchInput, 'PostgreSQL')
    let cards = host.querySelectorAll('.skill-card')
    assert.equal(cards.length, 1)
    assert.ok(cards[0]!.textContent?.includes('数据库迁移演练'))

    await actClick(host.querySelector('.search-box-clear'), {})
    assert.equal(host.querySelectorAll('.skill-card').length, 6)

    const pills = Array.from(host.querySelectorAll('.tabs-pill')) as HTMLButtonElement[]
    await actClick(pills.find((p) => p.textContent?.includes('Built-in')), {})
    assert.equal(host.querySelectorAll('.skill-card').length, 2)

    await actClick(pills.find((p) => p.textContent?.includes('Shared')), {})
    cards = host.querySelectorAll('.skill-card')
    assert.equal(cards.length, 1)
    assert.ok(cards[0]!.textContent?.includes('git-commit'))

    await actClick(pills.find((p) => p.textContent?.includes('All')), {})
    cards = host.querySelectorAll('.skill-card')
    assert.equal(cards.length, 6)

    await actClick(cards[0], {})
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', skillId: 'helmx-cli' })
  })
})

// 技能中心节点选择器与 action 边界校验

const nodeEntry = (id: string, online = true, overrides: Partial<NodeInfo> = {}): NodeInfo => ({
  id,
  kind: id === 'local' ? 'local' : 'byom',
  online,
  hostname: `${id}-host`,
  platform: 'linux',
  ...overrides,
})

test('skill-scope-model: buildSkillNodeOptions 仅列 Hub 与在线节点（排除离线与会话）并如实保留深链离线节点', () => {
  const nodes: NodeInfo[] = [
    nodeEntry('local', true, { hostname: 'hub-container' }),
    nodeEntry('code2', true, { hostname: 'code2', platform: 'linux' }),
    nodeEntry('lx', true, { hostname: 'fjayblue', platform: 'win32' }),
    nodeEntry('offline-box', false, { hostname: 'stale-box', platform: 'linux' }),
  ]

  const defaultOptions = buildSkillNodeOptions(nodes, undefined, enT)
  assert.deepEqual(defaultOptions.map((o) => o.value), [HUB_SKILL_NODE_ID, 'code2', 'lx'])
  assert.equal(defaultOptions[0]!.label, 'Hub (global)')
  assert.equal(defaultOptions[1]!.label, 'code2')
  assert.equal(defaultOptions[1]!.meta, 'linux · Online')
  assert.equal(defaultOptions[2]!.meta, 'fjayblue · win32 · Online')

  const offlineLinkOptions = buildSkillNodeOptions(nodes, 'offline-box', enT)
  assert.equal(offlineLinkOptions.length, 4)
  assert.equal(offlineLinkOptions[3]!.value, 'offline-box')
  assert.ok(String(offlineLinkOptions[3]!.meta).includes('Offline'))

  const ghostOptions = buildSkillNodeOptions(nodes, 'ghost-node', enT)
  assert.equal(ghostOptions[3]!.value, 'ghost-node')
  assert.equal(ghostOptions[3]!.meta, 'Unregistered or offline')
})

test('skill-scope-model: parseSkillCenterNodeId 与 skillCenterTarget 的坐标归一', () => {
  for (const [input, expected] of [
    [undefined, { nodeId: undefined, shouldNormalize: false }],
    ['code2', { nodeId: 'code2', shouldNormalize: false }],
    ['local', { nodeId: undefined, shouldNormalize: true }],
    ['   ', { nodeId: undefined, shouldNormalize: true }],
    [' code2 ', { nodeId: 'code2', shouldNormalize: true }],
  ] as const) {
    assert.deepEqual(parseSkillCenterNodeId(input), expected)
  }
  assert.deepEqual(skillCenterTarget(undefined), { kind: 'skills' })
  assert.deepEqual(skillCenterTarget('local'), { kind: 'skills' })
  assert.deepEqual(skillCenterTarget('local', { skillId: 'x' }), { kind: 'skills', skillId: 'x' })
  assert.deepEqual(skillCenterTarget('code2'), { kind: 'skills', nodeId: 'code2' })
  assert.deepEqual(skillCenterTarget('code2', { skillId: 'x' }), { kind: 'skills', skillId: 'x', nodeId: 'code2' })
})

test('skill-scope-model: conversationSkillScope 与 standbySkillScope 的节点/工作区归一', () => {
  assert.deepEqual(conversationSkillScope({ cwd: '/w' }), { nodeId: 'local', cwd: '/w' })
  assert.deepEqual(conversationSkillScope({ nodeId: 'remote', cwd: '/w' }), { nodeId: 'remote', cwd: '/w' })
  assert.deepEqual(conversationSkillScope({ nodeId: 'remote', cwd: '' }), { nodeId: 'remote' })
  assert.equal(conversationSkillScope({ cwd: '' }), undefined)

  assert.deepEqual(
    standbySkillScope({ envCustomized: true, envNodeId: '', envCwd: '/draft' }, { nodeId: 'remote', cwd: '/profile' }),
    { nodeId: 'local', cwd: '/draft' },
  )
  assert.deepEqual(
    standbySkillScope({ envCustomized: false }, { nodeId: 'remote', cwd: '/profile' }),
    { nodeId: 'remote', cwd: '/profile' },
  )
  assert.deepEqual(
    standbySkillScope({ envCustomized: false }, { nodeId: 'remote', cwd: undefined }),
    { nodeId: 'remote' },
  )
  assert.equal(standbySkillScope({ envCustomized: false }, { cwd: undefined }), undefined)
  assert.equal(standbySkillScope({ envCustomized: false }, undefined), undefined)
})

test('skill-center-model: source=node 技能独立分类（tab、计数、徽章），不再折入工作区', () => {
  const nodeSkill = makeSkill({ id: 'deploy-runbook', source: 'node' })
  assert.equal(isSkillInTab(nodeSkill, 'node'), true)
  assert.equal(isSkillInTab(nodeSkill, 'workspace'), false)
  assert.equal(isSkillInTab(nodeSkill, 'all'), true)
  const counts = buildSkillCategoryCounts([...mockSkills, nodeSkill])
  assert.equal(counts.node, 1)
  assert.equal(counts.all, 7)
  assert.equal(counts.workspace, 2)
  assert.deepEqual(getSkillSourceBadge(nodeSkill, enT), { variant: 'node', label: 'Node' })
})

test('skill-scope-api: parseSkillCatalogResult 边界校验（nodeId 必填、cwd 可选、非法输入显式拒绝）', () => {
  const valid = parseSkillCatalogResult(
    {
      nodeId: 'remote-1',
      cwd: '/remote/work',
      skills: [
        { id: 'hub-skill', name: 'Hub', references: ['references/a.md'], managedByPlugin: 'core:host' },
        { id: 'node-skill', name: '节点', references: [], source: 'node', description: '来自节点' },
      ],
      shadowedNodeSkillIds: ['dup'],
      nodeUnavailable: '目标节点 remote-1 当前离线',
    },
    enT,
  )
  assert.equal(valid.skills.length, 2)
  assert.equal(valid.skills[1]!.source, 'node')
  assert.deepEqual(valid.shadowedNodeSkillIds, ['dup'])
  assert.equal(valid.nodeUnavailable, '目标节点 remote-1 当前离线')
  assert.deepEqual(
    parseSkillCatalogResult({ nodeId: 'code2', skills: [] }, enT),
    { skills: [], shadowedNodeSkillIds: [] },
  )

  const invalidCases: Array<[unknown, RegExp]> = [
    [null, /core:skills\.catalog/],
    [{}, /nodeId/],
    [{ skills: [] }, /nodeId/],
    [{ nodeId: '  ', skills: [] }, /nodeId/],
    [{ nodeId: 'local', cwd: '  ', skills: [] }, /cwd/],
    [{ nodeId: 'local', cwd: 5, skills: [] }, /cwd/],
    [{ nodeId: 'local' }, /skills/],
    [{ nodeId: 'local', skills: 'x' }, /skills/],
    [{ nodeId: 'local', skills: [{ id: '', name: 'x', references: [] }] }, /id/],
    [{ nodeId: 'local', skills: [{ id: 'a', name: 1, references: [] }] }, /name/],
    [{ nodeId: 'local', skills: [{ id: 'a', name: 'x', references: [1] }] }, /references/],
    [{ nodeId: 'local', skills: [], shadowedNodeSkillIds: [1] }, /shadowedNodeSkillIds/],
    [{ nodeId: 'local', skills: [], nodeUnavailable: 5 }, /nodeUnavailable/],
    [{ nodeId: 'local', skills: [{ id: 'a', name: 'x', references: [], source: 'weird' }] }, /source/],
  ]
  for (const [payload, pattern] of invalidCases) {
    assert.throws(() => parseSkillCatalogResult(payload, enT), pattern)
  }
  assert.throws(() => parseSkillCatalogResult({}, createWebTranslator('zh-CN')), /core:skills\.catalog 输出不合法/)
})

test('skill-scope-api: fetch/read 调用形状（nodeId 必填、cwd 可选）', async () => {
  const calls: Array<
    | { kind: 'catalog'; scope: { nodeId: string; cwd?: string } }
    | { kind: 'read'; id: string; path?: string; opts?: { nodeId?: string; cwd?: string } }
  > = []
  const transport = {
    listCatalog: async (scope: { nodeId: string; cwd?: string }) => {
      calls.push({ kind: 'catalog', scope })
      return { nodeId: 'remote-1', skills: [], shadowedNodeSkillIds: [] }
    },
    readFile: async (id: string, path?: string, opts?: { nodeId?: string; cwd?: string }) => {
      calls.push({ kind: 'read', id, ...(path !== undefined ? { path } : {}), ...(opts !== undefined ? { opts } : {}) })
      return { text: '# SKILL' }
    },
  }
  assert.deepEqual(await fetchScopedSkillCatalog({ nodeId: 'remote-1' }, enT, transport), {
    skills: [],
    shadowedNodeSkillIds: [],
  })
  assert.deepEqual(calls[0], { kind: 'catalog', scope: { nodeId: 'remote-1' } })

  await fetchScopedSkillCatalog({ nodeId: 'remote-1', cwd: '/w' }, enT, transport)
  assert.deepEqual(calls[1], { kind: 'catalog', scope: { nodeId: 'remote-1', cwd: '/w' } })

  assert.equal(
    (await readScopedSkillFile({ nodeId: 'remote-1' }, 'node-skill', undefined, enT, transport)).text,
    '# SKILL',
  )
  assert.deepEqual(calls[2], { kind: 'read', id: 'node-skill', opts: { nodeId: 'remote-1' } })
  await readScopedSkillFile({ nodeId: 'local', cwd: '/w' }, 'node-skill', 'references/guide.md', enT, transport)
  assert.deepEqual(calls[3], {
    kind: 'read',
    id: 'node-skill',
    path: 'references/guide.md',
    opts: { nodeId: 'local', cwd: '/w' },
  })

  assert.deepEqual(parseSkillReadResult({ text: 'x' }, enT), { text: 'x' })
  assert.throws(() => parseSkillReadResult({}, enT), /text/)
  assert.throws(() => parseSkillReadResult('nope', enT), /core:skills\.read/)
  assert.throws(() => parseSkillReadResult('nope', createWebTranslator('zh-CN')), /core:skills\.read 输出不合法/)
})

// SkillCenter 节点选择器与合并目录行为（真实 store + fetch 桩）

interface CapturedActionCall {
  kind: 'catalog' | 'read'
  input: Record<string, unknown>
}

interface ScopeFetchStub {
  calls: CapturedActionCall[]
  catalogResponse: (input: Record<string, unknown>) => unknown
  readResponse: (input: Record<string, unknown>) => unknown
  restore: () => void
}

function stubSkillActions(overrides: Partial<Pick<ScopeFetchStub, 'catalogResponse' | 'readResponse'>> = {}): ScopeFetchStub {
  const calls: CapturedActionCall[] = []
  const stub: ScopeFetchStub = {
    calls,
    catalogResponse:
      overrides.catalogResponse ??
      ((input) => ({ nodeId: String(input.nodeId ?? ''), skills: [], shadowedNodeSkillIds: [] })),
    readResponse: overrides.readResponse ?? (() => ({ text: '' })),
    restore: () => {},
  }
  stub.restore = stubFetch(async (input, init) => {
    const rawUrl = String(input)
    const parsed = new URL(rawUrl, 'http://localhost')
    if (String(init?.method ?? 'GET') !== 'GET') {
      return jsonOk({ error: { code: 'not_found', message: `unexpected fetch ${rawUrl}` } }, 404)
    }
    if (parsed.pathname === '/api/skills/scoped/catalog') {
      const actionInput: Record<string, unknown> = {
        nodeId: parsed.searchParams.get('nodeId') ?? '',
        ...(parsed.searchParams.has('cwd') ? { cwd: parsed.searchParams.get('cwd')! } : {}),
      }
      calls.push({ kind: 'catalog', input: actionInput })
      return jsonOk(stub.catalogResponse(actionInput))
    }
    if (parsed.pathname === '/api/skills/kits') return jsonOk({ kits: [] })
    const readMatch = /^\/api\/skills\/([^/]+)$/.exec(parsed.pathname)
    if (readMatch !== null) {
      const actionInput: Record<string, unknown> = {
        skillId: decodeURIComponent(readMatch[1]!),
        ...(parsed.searchParams.has('path') ? { path: parsed.searchParams.get('path')! } : {}),
        ...(parsed.searchParams.has('nodeId') ? { nodeId: parsed.searchParams.get('nodeId')! } : {}),
        ...(parsed.searchParams.has('cwd') ? { cwd: parsed.searchParams.get('cwd')! } : {}),
      }
      calls.push({ kind: 'read', input: actionInput })
      return jsonOk(stub.readResponse(actionInput))
    }
    return jsonOk({ error: { code: 'not_found', message: `unexpected fetch ${rawUrl}` } }, 404)
  })
  return stub
}

const scopedNodeSkill: SkillSummary = makeSkill({
  id: 'deploy-runbook',
  name: '部署规程',
  description: '节点共享技能',
  references: ['references/rollout.md'],
  source: 'node',
})

const scopedHubSkill: SkillSummary = makeSkill({
  id: 'helmx-cli',
  name: 'Helmx CLI',
  description: 'Hub 技能（合并目录内）',
  managedByPlugin: 'core:host',
})

function makeScopedStore(nodeId?: string): HelmxExternalStore {
  return makeTestStore({
    skills: [mockSkills[0]!],
    plugins: [makePlugin({ id: 'builtin:skill-kits', name: 'Skill Kits', version: '0.1.0' })],
    primaryTarget: { kind: 'skills', ...(nodeId !== undefined ? { nodeId } : {}) },
    nodes: [
      nodeEntry('local', true, { hostname: 'hub' }),
      nodeEntry('code2', true, { hostname: 'code2', platform: 'linux' }),
      nodeEntry('lx', true, { hostname: 'fjayblue', platform: 'win32' }),
      nodeEntry('offline-box', false, { hostname: 'offline-box', platform: 'linux' }),
    ],
    conversations: [
      makeConversation(2, {
        title: '不要出现在节点下拉里的会话标题',
        profileId: 'assistant',
        cwd: '/should/not/appear/in/dropdown',
        model: 'faux/model',
        createdAt: 1,
        updatedAt: 30,
      }),
    ],
  })
}

async function withSkillCenter(store: HelmxExternalStore, fn: (host: HTMLElement) => void | Promise<void>): Promise<void> {
  await withMountedRoot(e(
    HostStoreProviders,
    { value: store },
    e(SkillCenter, { inlineDrawer: true }),
  ), async ({ host }) => {
    await flushMacrotask()
    await fn(host)
  })
}

test('SkillCenter: 下拉列表仅显示 Hub 与在线节点（绝不出现会话或离线节点），切换节点实时加载全部可用技能', async () => {
  const stub = stubSkillActions({
    catalogResponse: (input) => {
      assert.deepEqual(input, { nodeId: 'code2' })
      return { nodeId: 'code2', skills: [scopedHubSkill, scopedNodeSkill], shadowedNodeSkillIds: [] }
    },
  })
  try {
    const store = makeScopedStore(undefined)
    await withSkillCenter(store, async (host) => {
      assert.equal(stub.calls.length, 0)
      const optionTexts = await chooseScopeNodeOption(host, 'code2')
      for (const expected of ['Hub (global)', 'code2', 'lx']) assert.ok(optionTexts.some((t) => t.includes(expected)))
      for (const forbidden of ['offline-box', '不要出现在节点下拉里的会话标题', '/should/not/appear/in/dropdown']) {
        assert.ok(!optionTexts.some((t) => t.includes(forbidden)))
      }
      await flushMacrotask()
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', nodeId: 'code2' })
      assert.ok(host.querySelector('[data-skill-id="helmx-cli"]'))
      assert.ok(host.querySelector('[data-skill-id="deploy-runbook"]'))
    })
  } finally {
    stub.restore()
  }
})

test('SkillCenter: 节点深链渲染合并目录、节点分类与显式诊断（不可用/同名遮蔽）', async () => {
  const stub = stubSkillActions({
    catalogResponse: (input) => {
      assert.deepEqual(input, { nodeId: 'code2' })
      return {
        nodeId: 'code2',
        skills: [scopedHubSkill, scopedNodeSkill],
        shadowedNodeSkillIds: ['code-review'],
        nodeUnavailable: '目标节点 code2 当前离线，未能读取其节点技能库。',
      }
    },
  })
  try {
    await withSkillCenter(makeScopedStore('code2'), (host) => {
      const nodePill = Array.from(host.querySelectorAll('.tabs-pill')).find((p) => p.textContent?.includes('Node'))
      assert.ok(nodePill && nodePill.textContent?.includes('1'))
      const card = host.querySelector('[data-skill-id="deploy-runbook"]')
      assert.ok(card && card.textContent?.includes('Node'))

      const diagnostics = host.querySelector('.skill-scope-diagnostics')!.textContent ?? ''
      assert.ok(diagnostics.includes('目标节点 code2 当前离线') && diagnostics.includes('code-review'))
      assert.equal(stub.calls.filter((c) => c.kind === 'catalog').length, 1)
    })
  } finally {
    stub.restore()
  }
})

test('SkillCenter: 节点技能详情经 action 读取并展示节点来源；关闭详情保留 nodeId', async () => {
  const stub = stubSkillActions({
    catalogResponse: () => ({ nodeId: 'code2', skills: [scopedHubSkill, scopedNodeSkill], shadowedNodeSkillIds: [] }),
    readResponse: (input) => {
      assert.deepEqual(input, { nodeId: 'code2', skillId: 'deploy-runbook' })
      return { text: '# 部署规程\n\n按节点共享规程执行。' }
    },
  })
  try {
    const store = makeScopedStore('code2')
    await withSkillCenter(store, async (host) => {
      await actClick(host.querySelector('[data-skill-id="deploy-runbook"]'), {})
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', skillId: 'deploy-runbook', nodeId: 'code2' })
      await flushMacrotask()

      const drawer = host.querySelector('.skill-drawer-content') as HTMLElement
      assert.ok(
        drawer.textContent?.includes('Node source: code2') &&
          !drawer.textContent?.includes('undefined') &&
          drawer.textContent?.includes('按节点共享规程执行'),
      )
      assert.equal(stub.calls.find((c) => c.kind === 'read')?.input.skillId, 'deploy-runbook')

      await actClick(drawer.querySelector('button[aria-label="Close"]'), {})
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', nodeId: 'code2' })
    })
  } finally {
    stub.restore()
  }
})

test('SkillCenter: 节点目录加载失败显式报错并可重试；离线深链给出离线提示；Hub 默认不经 action', async () => {
  const stub = stubSkillActions({
    catalogResponse: () => ({ nodeId: 'code2', skills: [{ id: 'broken', name: 'x', references: 'not-an-array' }] }),
  })
  try {
    await withSkillCenter(makeScopedStore('code2'), async (host) => {
      assert.ok(host.querySelector('.skill-scope-diagnostics')?.textContent?.includes('Failed to load the merged skill catalog'))
      const retryBtn = host.querySelector('.skill-scope-diagnostics .btn')
      assert.ok(retryBtn)

      stub.catalogResponse = () => ({ nodeId: 'code2', skills: [], shadowedNodeSkillIds: [] })
      await actClick(retryBtn, {})
      await flushMacrotask()
      assert.ok(!host.querySelector('.skill-scope-diagnostics')?.textContent?.includes('Failed to load the merged skill catalog'))
    })
  } finally {
    stub.restore()
  }

  const offlineStub = stubSkillActions({
    catalogResponse: () => ({ nodeId: 'offline-box', skills: [], shadowedNodeSkillIds: [] }),
  })
  try {
    await withSkillCenter(makeScopedStore('offline-box'), (host) => {
      assert.ok(host.querySelector('.skill-scope-diagnostics')?.textContent?.includes('Node offline-box is currently offline'))
    })
  } finally {
    offlineStub.restore()
  }

  const hubStub = stubSkillActions()
  try {
    await withSkillCenter(makeScopedStore(undefined), (host) => {
      assert.equal(hubStub.calls.length, 0)
      assert.ok(host.querySelector('[data-skill-id="helmx-cli"]'))
      assert.ok(host.querySelector('.skill-scope-diagnostics') === null)
    })
  } finally {
    hubStub.restore()
  }
})

test('SkillCenter: 切换节点的代数竞争保护——慢的旧目录不得覆盖新节点', async () => {
  const gates = new Map<string, ReturnType<typeof deferred<void>>>()
  const catalogSkills: Record<string, SkillSummary[]> = {
    code2: [{ ...scopedNodeSkill, id: 'code2-skill' }],
    lx: [{ ...scopedNodeSkill, id: 'lx-skill' }],
  }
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

        await act(async () => {
          gates.get('lx')!.resolve()
          await flushMacrotask()
        })
        assert.ok(host.querySelector('[data-skill-id="lx-skill"]'))

        await act(async () => {
          gates.get('code2')!.resolve()
          await flushMacrotask()
        })
        assert.ok(host.querySelector('[data-skill-id="lx-skill"]'))
        assert.ok(host.querySelector('[data-skill-id="code2-skill"]') === null)
      })
    },
  )
})

test('SkillCenter: ?node=local 自愈归一为 Hub 并保持详情子项', async () => {
  const stub = stubSkillActions()
  try {
    const store = makeTestStore({
      skills: [mockSkills[0]!],
      primaryTarget: { kind: 'skills', skillId: 'helmx-cli', nodeId: 'local' },
      nodes: [nodeEntry('local', true)],
    })
    await withSkillCenter(store, (host) => {
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'skills', skillId: 'helmx-cli' })
      assert.equal(stub.calls.filter((c) => c.kind === 'catalog').length, 0)
      assert.equal(stub.calls.some((c) => 'nodeId' in c.input), false)
      assert.ok(host.querySelector('.skill-scope-diagnostics') === null)
    })
  } finally {
    stub.restore()
  }
})

// core:* 受管技能分类、恒定可见性与双向导航

test('skill-center-model & sidebar-model: core:* 技能归属 Core 分类（绝不落入第三方插件）且恒定可见', () => {
  const coreHostSkill = makeSkill({ id: 'helmx-cli', name: 'Helmx CLI', managedByPlugin: 'core:host' })
  const corePluginsSkill = makeSkill({ id: 'plugin-dev', name: 'Plugin Dev', managedByPlugin: 'core:plugins' })
  const thirdPartySkill = makeSkill({
    id: 'community-linter',
    name: 'Community Linter',
    managedByPlugin: 'community:linter',
  })
  const malformedCoreSkill = makeSkill({ id: 'bad-core', name: 'Malformed Core', managedByPlugin: 'core:bad.id' })

  assert.equal(isSkillCore(coreHostSkill), true)
  assert.equal(isSkillCore(corePluginsSkill), true)
  assert.equal(isSkillBuiltin(coreHostSkill), false)
  assert.equal(isSkillPlugin(coreHostSkill), false)
  assert.equal(isSkillPlugin(corePluginsSkill), false)
  assert.equal(isSkillWorkspace(coreHostSkill), false)

  const list = [coreHostSkill, corePluginsSkill, thirdPartySkill]
  assert.deepEqual(
    buildSkillCategoryCounts(list),
    { all: 3, core: 2, builtin: 0, workspace: 0, plugins: 1, agents: 0, node: 0 },
  )
  assert.deepEqual(filterSkills(list, { query: '', categoryTab: 'core' }).map((s) => s.id), ['helmx-cli', 'plugin-dev'])
  assert.deepEqual(filterSkills(list, { query: '', categoryTab: 'plugins' }).map((s) => s.id), ['community-linter'])
  assert.equal(isSkillInTab(coreHostSkill, 'core'), true)
  assert.equal(isSkillInTab(coreHostSkill, 'plugins'), false)

  assert.deepEqual(getSkillSourceBadge(coreHostSkill, enT), { label: 'Core', variant: 'core' })
  assert.deepEqual(resolveSkillOwnerTarget('core:host'), { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
  assert.deepEqual(resolveSkillOwnerTarget('builtin:workflow'), { kind: 'plugins', pluginId: 'builtin:workflow' })
  assert.equal(resolveSkillOwnerTarget(undefined), null)
  assert.equal(resolveSkillOwnerTarget('core:bad.id'), null)
  assert.equal(resolveSkillOwnerTarget('core:'), null)

  const emptyEnabled = new Set<string>()
  assert.equal(isSkillVisible(coreHostSkill, emptyEnabled), true)
  assert.equal(isSkillVisible(corePluginsSkill, emptyEnabled), true)
  assert.equal(isSkillVisible(thirdPartySkill, emptyEnabled), false)
  assert.equal(isSkillVisible(malformedCoreSkill, emptyEnabled), false)
  assert.equal(isSkillCore(malformedCoreSkill), false)
  assert.equal(isSkillPlugin(malformedCoreSkill), false)
})

test('SkillDetailDrawer: core:* 与插件受管技能支持双向导航回插件中心对应详情', async () => {
  const opened: unknown[] = []
  const coreSkill = makeSkill({ id: 'helmx-cli', name: 'Helmx CLI', managedByPlugin: 'core:host' })
  const pluginSkill = makeSkill({ id: 'workflow-guide', name: 'Workflow Guide', managedByPlugin: 'builtin:workflow' })

  const mounted = await mountWithTestStore(
    e(SkillDetailDrawer, {
      skill: coreSkill,
      open: true,
      inline: true,
      initialContent: '# Helmx CLI',
      readSkill: async () => ({ text: '# Helmx CLI' }),
      onClose: () => {},
    }),
    { primaryTarget: { kind: 'skills', skillId: 'helmx-cli' } },
  )
  const { container: host, store } = mounted
  ;(store.actions as unknown as { openTarget: (target: unknown) => void }).openTarget = (target) => opened.push(target)

  try {
    await actClick(buttonByText(host, 'Inspect core capability'))
    assert.deepEqual(opened.at(-1), { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })

    await mounted.rerender(
      e(SkillDetailDrawer, {
        skill: pluginSkill,
        open: true,
        inline: true,
        initialContent: '# Workflow',
        readSkill: async () => ({ text: '# Workflow' }),
        onClose: () => {},
      }),
    )
    await actClick(buttonByText(host, 'Inspect plugin'))
    assert.deepEqual(opened.at(-1), { kind: 'plugins', pluginId: 'builtin:workflow' })
  } finally {
    await mounted.unmount()
  }
})

test('SkillCenter(isSplit=true) & SkillDetailDrawer: 分屏上下文反向跳转 core 与普通插件归属仅替换 rightTarget 且 Hash 往返一致', async () => {
  const primary = { kind: 'conversation' as const, conversationId: 99 }
  const coreSkill = makeSkill({ id: 'helmx-cli', name: 'Helmx CLI', managedByPlugin: 'core:host' })
  const pluginSkill = makeSkill({ id: 'workflow-guide', name: 'Workflow Guide', managedByPlugin: 'builtin:workflow' })

  const spyOpenTarget = (store: HelmxExternalStore) => {
    const calls: Array<{ target: unknown; opts: unknown }> = []
    const real = store.actions.openTarget
    ;(store.actions as unknown as { openTarget: typeof real }).openTarget = (target, opts) => {
      calls.push({ target, opts })
      real(target, opts)
    }
    return { calls, real }
  }

  await withFetchStub(
    async (input) =>
      String(input).startsWith('/api/skills/')
        ? jsonOk({ text: '# Skill Body' })
        : jsonOk({ error: { code: 'not_found', message: `unexpected ${String(input)}` } }, 404),
    async () => {
      const store = makeTestStore({
        skills: [coreSkill, pluginSkill],
        primaryTarget: primary,
        rightTarget: { kind: 'skills', skillId: 'helmx-cli' },
      })
      const { calls, real } = spyOpenTarget(store)

      await withMountedRoot(
        e(HostStoreProviders, { value: store }, e(SkillCenter, { isSplit: true, inlineDrawer: true })),
        async ({ host, rerender }) => {
          await flushMacrotask()
          await actClick(buttonByText(host, 'Inspect core capability'))
          assert.deepEqual(calls.at(-1), {
            target: { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
            opts: { split: true },
          })
          const afterCore = store.zustand.getState().locationTargets
          assert.deepEqual(afterCore.primaryTarget, primary)
          assert.deepEqual(afterCore.rightTarget, { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
          const parsedCore = parseLocationHash(
            formatLocationHash({
              primaryTarget: afterCore.primaryTarget,
              rightFrame: afterCore.rightTarget,
              activeModal: null,
            }),
          )
          assert.deepEqual(parsedCore.primaryTarget, primary)
          assert.deepEqual(parsedCore.rightFrame, { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })

          await act(async () => real({ kind: 'skills', skillId: 'workflow-guide' }, { split: true }))
          await flushMacrotask()
          await actClick(buttonByText(host, 'Inspect plugin'))
          assert.deepEqual(
            calls.at(-1),
            { target: { kind: 'plugins', pluginId: 'builtin:workflow' }, opts: { split: true } },
          )
          const afterPlugin = store.zustand.getState().locationTargets
          assert.deepEqual(afterPlugin.primaryTarget, primary)
          assert.deepEqual(afterPlugin.rightTarget, { kind: 'plugins', pluginId: 'builtin:workflow' })
          const parsedPlugin = parseLocationHash(
            formatLocationHash({
              primaryTarget: afterPlugin.primaryTarget,
              rightFrame: afterPlugin.rightTarget,
              activeModal: null,
            }),
          )
          assert.deepEqual(parsedPlugin.primaryTarget, primary)
          assert.deepEqual(parsedPlugin.rightFrame, { kind: 'plugins', pluginId: 'builtin:workflow' })

          const standaloneStore = makeTestStore({
            primaryTarget: primary,
            rightTarget: { kind: 'skills', skillId: 'helmx-cli' },
          })
          const standaloneSpy = spyOpenTarget(standaloneStore)
          await rerender(
            e(
              HostStoreProviders,
              { value: standaloneStore },
              e(SkillDetailDrawer, {
                skill: coreSkill,
                open: true,
                isSplit: true,
                inline: true,
                initialContent: '# Helmx CLI',
                readSkill: async () => ({ text: '# Helmx CLI' }),
                onClose: () => {},
              }),
            ),
          )
          await actClick(buttonByText(host, 'Inspect core capability'))
          assert.deepEqual(standaloneSpy.calls.at(-1), {
            target: { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
            opts: { split: true },
          })
          assert.deepEqual(standaloneStore.zustand.getState().locationTargets.primaryTarget, primary)
          assert.deepEqual(standaloneStore.zustand.getState().locationTargets.rightTarget, {
            kind: 'plugins',
            tab: 'core',
            coreOwner: 'core:host',
          })

          const primaryStore = makeTestStore({
            skills: [coreSkill, pluginSkill],
            primaryTarget: { kind: 'skills', skillId: 'workflow-guide' },
            rightTarget: null,
          })
          const primarySpy = spyOpenTarget(primaryStore)
          await rerender(e(HostStoreProviders, { value: primaryStore }, e(SkillCenter, { inlineDrawer: true })))
          await flushMacrotask()
          await actClick(buttonByText(host, 'Inspect plugin'))
          assert.deepEqual(primarySpy.calls.at(-1), {
            target: { kind: 'plugins', pluginId: 'builtin:workflow' },
            opts: undefined,
          })
          assert.deepEqual(primaryStore.zustand.getState().locationTargets.primaryTarget, {
            kind: 'plugins',
            pluginId: 'builtin:workflow',
          })
          assert.equal(primaryStore.zustand.getState().locationTargets.rightTarget, null)
        },
      )
    },
  )
})
