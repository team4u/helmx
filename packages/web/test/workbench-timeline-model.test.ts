/**
 * timeline-model 与 workbench-model 纯函数测试（pure 池）。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type {
  ArtifactMetadata,
  ConversationEntry,
  ConversationSummary,
  PluginSummary,
  PluginUiContribution,
} from '@helmx/protocol'
import { buildTimelineItems, findLatestProcessTurnKey, type TimelineItem } from '../src/conversation/timeline-model.js'
import {
  artifactFormatLabel,
  artifactKindLabel,
  artifactMimeRedundant,
  buildArtifactTurnCorrelationMap,
  buildWorkbenchFooter,
  buildWorkbenchTabs,
  collectRelatedSubtaskArtifacts,
  countDeliverableArtifacts,
  findWorkspaceChangesWorkbenchTab,
  organizeConversationArtifacts,
  partitionArtifactsByKind,
} from '../src/conversation/workbench-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'

function makeArtifact(
  id: string,
  kind: ArtifactMetadata['kind'],
  name: string,
  mimeType = 'text/plain',
  size = 128,
): ArtifactMetadata {
  return {
    id,
    conversationId: 1,
    kind,
    name,
    path: `artifacts/1/${name}`,
    mimeType,
    size,
    createdAt: 1_700_000_000_000,
  }
}

test('timeline-model findLatestProcessTurnKey 选中最新一条含过程步骤的助手回合', () => {
  const items: TimelineItem[] = [
    {
      kind: 'assistant',
      key: 'model:turn:1',
      entryIds: ['model:1'],
      live: false,
      segments: [
        {
          kind: 'step-group',
          key: 'model:steps:1',
          stepCount: 1,
          steps: [{ kind: 'thinking', thinking: { key: 'model:think:1', text: 'early' } }],
        },
        { kind: 'text', key: 'model:txt:1', text: 'reply 1' },
      ],
    },
    {
      kind: 'assistant',
      key: 'model:turn:2',
      entryIds: ['model:2'],
      live: false,
      segments: [
        {
          kind: 'step-group',
          key: 'model:steps:2',
          stepCount: 1,
          steps: [{ kind: 'thinking', thinking: { key: 'model:think:2', text: 'latest' } }],
        },
        { kind: 'text', key: 'model:txt:2', text: 'reply 2' },
      ],
    },
    {
      kind: 'assistant',
      key: 'model:turn:3-plain',
      entryIds: ['model:3'],
      live: false,
      segments: [{ kind: 'text', key: 'model:txt:3', text: 'plain' }],
    },
  ]
  assert.equal(findLatestProcessTurnKey(items), 'model:turn:2')
  assert.equal(findLatestProcessTurnKey([items[2]!]), undefined)
  assert.equal(findLatestProcessTurnKey([]), undefined)
})

test('workbench-model 严格分离正式产物与 spill、去重计数并按 locale 解析插件页签标题', () => {
  const registered = makeArtifact('art-reg', 'registered', 'summary-report.md', 'text/markdown', 2048)
  const uploaded = makeArtifact('art-up', 'upload', 'diagram.png', 'image/png', 4096)
  const spill1 = makeArtifact('art-spill-1', 'spill', 'bash-stdout-001.log', 'text/plain', 65_536)
  const spill2 = makeArtifact('art-spill-2', 'spill', 'bash-stdout-002.log', 'text/plain', 32_768)

  const partitioned = partitionArtifactsByKind([registered, uploaded, spill1, spill2])
  assert.equal(partitioned.deliverables.length, 2)
  assert.equal(partitioned.spills.length, 2)
  assert.equal(countDeliverableArtifacts([registered, uploaded, spill1, spill2]), 2)
  assert.equal(countDeliverableArtifacts([spill1, spill2]), 0)

  const tabs = buildWorkbenchTabs({
    groupedUi: groupUiContributions([]),
    pluginDocs: {},
    artifactCount: countDeliverableArtifacts([registered, uploaded, spill1]),
    conversationId: 1,
    locale: 'en',
  })
  assert.equal(tabs[0]?.label, 'Artifacts')
  assert.equal(tabs[0]?.count, 2)
  assert.deepEqual(buildWorkbenchFooter(tabs), [])

  const localizedPanels: PluginUiContribution[] = [
    { pluginId: 'builtin:superagent', surface: 'workbench.panel', spec: { id: 'runs', label: { en: 'Workflow runs', 'zh-CN': '工作流运行' } } },
    { pluginId: 'community:logger', surface: 'workbench.panel', spec: { id: 'logs', label: 'Logger panels' } },
  ]
  assert.equal(
    buildWorkbenchTabs({ groupedUi: groupUiContributions(localizedPanels), pluginDocs: {}, artifactCount: 0, conversationId: undefined, locale: 'zh-CN' })
      .find((tab) => tab.id === 'plugin:builtin:superagent/runs')?.label,
    '工作流运行',
  )
  assert.equal(
    buildWorkbenchTabs({ groupedUi: groupUiContributions(localizedPanels), pluginDocs: {}, artifactCount: 0, conversationId: undefined, locale: 'en' })
      .find((tab) => tab.id === 'plugin:builtin:superagent/runs')?.label,
    'Workflow runs',
  )
  assert.equal(
    buildWorkbenchTabs({ groupedUi: groupUiContributions(localizedPanels), pluginDocs: {}, artifactCount: 0, conversationId: undefined, locale: 'zh-CN' })
      .find((tab) => tab.id === 'plugin:community:logger/logs')?.label,
    'Logger panels',
    '纯字符串 label 任意 locale 原样',
  )
  assert.deepEqual(buildTimelineItems([]), [])

  const zh = createWebTranslator('zh-CN')
  assert.equal(artifactKindLabel('registered', zh), '注册产物')
  assert.equal(artifactKindLabel('upload', zh), '上传附件')
  assert.equal(artifactKindLabel('spill', zh), '输出快照')
  assert.equal(artifactFormatLabel('image/png', 'diagram.png', zh), '图片')
  assert.equal(artifactFormatLabel('text/plain', 'notes.txt', zh), '文本')
  assert.equal(artifactFormatLabel('application/octet-stream', 'data', zh), '文件')
  assert.equal(artifactMimeRedundant('image/png', 'diagram.png'), true)
  assert.equal(artifactMimeRedundant('text/markdown', 'summary-report.md'), true)
  assert.equal(artifactMimeRedundant('application/pdf', 'doc.pdf'), true)
  assert.equal(artifactMimeRedundant('application/octet-stream', 'data.bin'), false)
  assert.equal(artifactMimeRedundant('application/x-custom', 'model-onnx'), false)

  const zhTabs = buildWorkbenchTabs({
    groupedUi: groupUiContributions([]),
    pluginDocs: {},
    artifactCount: 1,
    conversationId: 1,
    locale: 'zh-CN',
    t: zh,
  })
  assert.equal(zhTabs[0]?.label, '产物')
})

function makePluginSummary(overrides: Partial<PluginSummary> & { id: string }): PluginSummary {
  const { id, ...rest } = overrides
  return {
    id,
    name: id,
    version: '1.0.0',
    enabled: true,
    status: 'active',
    tools: [],
    actions: [],
    ...rest,
  }
}

function makeConversationSummary(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 42,
    title: 'Workspace Review',
    profileId: 'assistant',
    status: 'idle',
    unread: false,
    ownedBy: 'human',
    cwd: '/repo',
    tags: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeConv(id: number, parentConversationId?: number, profileId = 'code'): ConversationSummary {
  return {
    id,
    profileId,
    title: `Conv #${id}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    status: 'done',
    lastEntryId: 1,
    entryCount: 1,
    unread: false,
    completionSeq: 0,
    tags: [],
    ...(parentConversationId !== undefined ? { parentConversationId } : {}),
  }
}

test('findWorkspaceChangesWorkbenchTab 仅按协议显式 purpose="workspace-changes" 发现，拒绝同名外观猜测/停用/越界并确定性消解重复声明', () => {
  const conv = makeConversationSummary({ id: 42, tags: ['team:core'] })

  // 1. 同名 id='changes' 且带全套外观/动作伪装但未声明 purpose -> 必须拒绝
  const decoyOnly = groupUiContributions([
    {
      pluginId: 'community:decoy',
      surface: 'workbench.panel',
      spec: {
        id: 'changes',
        label: 'Decoy Changes',
        icon: 'file-diff',
        layout: 'full-bleed',
        preferredWidth: 'wide',
      },
    },
  ])
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: decoyOnly,
      plugins: [makePluginSummary({ id: 'community:decoy', actions: ['inspect_workspace', 'inspect_workspace_file'] })],
      conversation: conv,
      targetConversationId: 42,
    }),
    undefined,
    '未声明 purpose 的同名/同外观/同动作面板绝不可被误路由',
  )

  // 2. 显式声明 purpose='workspace-changes' 即使使用任意 id/layout/icon/无特定动作名也可被发现（零插件 ID 与外观猜测）
  const customDeclared = groupUiContributions([
    {
      pluginId: 'community:git-review',
      surface: 'workbench.panel',
      spec: {
        id: 'diff-inspector',
        label: 'Git Review',
        layout: 'padded',
        preferredWidth: 'compact',
        purpose: 'workspace-changes',
      },
    },
  ])
  const customPlugin = makePluginSummary({
    id: 'community:git-review',
    managed: { source: 'local', sourceSpec: '/ext/git-review', installedAt: 1 },
  })
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: customDeclared,
      plugins: [customPlugin],
      conversation: conv,
      targetConversationId: 42,
    }),
    'plugin:community:git-review/diff-inspector',
  )

  // 3. 停用、故障或不在 plugins 列表中时必须返回 undefined
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: customDeclared,
      plugins: [makePluginSummary({ id: 'community:git-review', enabled: false, status: 'disabled' })],
      conversation: conv,
      targetConversationId: 42,
    }),
    undefined,
  )
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: customDeclared,
      plugins: [makePluginSummary({ id: 'community:git-review', enabled: true, status: 'error' })],
      conversation: conv,
      targetConversationId: 42,
    }),
    undefined,
  )
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: customDeclared,
      plugins: [],
      conversation: conv,
      targetConversationId: 42,
    }),
    undefined,
  )

  // 4. 跨会话目标不匹配或缺失会话上下文时拒绝路由
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: customDeclared,
      plugins: [customPlugin],
      conversation: conv,
      targetConversationId: 99,
    }),
    undefined,
  )
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: customDeclared,
      plugins: [customPlugin],
      targetConversationId: 42,
    }),
    undefined,
  )

  // 5. 面板声明 scope 时校验真实会话上下文（缺失或不匹配均拒绝）
  const scopedDeclared = groupUiContributions([
    {
      pluginId: 'community:scoped-diff',
      surface: 'workbench.panel',
      spec: {
        id: 'review',
        label: 'Scoped Diff',
        purpose: 'workspace-changes',
        scope: { tags: ['team:core'] },
      },
    },
  ])
  const scopedPlugin = makePluginSummary({ id: 'community:scoped-diff' })
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: scopedDeclared,
      plugins: [scopedPlugin],
      conversation: conv,
      targetConversationId: 42,
    }),
    'plugin:community:scoped-diff/review',
  )
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: scopedDeclared,
      plugins: [scopedPlugin],
      conversation: makeConversationSummary({ id: 42, tags: ['team:other'] }),
      targetConversationId: 42,
    }),
    undefined,
  )
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: scopedDeclared,
      plugins: [scopedPlugin],
    }),
    undefined,
  )

  // 6. 重复声明确定性消解：内置未托管优先于外部托管；同级按 order 升序；内置停用时无缝回退至启用的外部声明面板
  const duplicateUi = groupUiContributions([
    {
      pluginId: 'community:ext-a',
      surface: 'workbench.panel',
      spec: { id: 'ext-diff-a', label: 'Ext A', order: 1, purpose: 'workspace-changes' },
    },
    {
      pluginId: 'community:ext-b',
      surface: 'workbench.panel',
      spec: { id: 'ext-diff-b', label: 'Ext B', order: 10, purpose: 'workspace-changes' },
    },
    {
      pluginId: 'builtin:changes',
      surface: 'workbench.panel',
      spec: { id: 'changes', label: 'Changes', order: 25, purpose: 'workspace-changes' },
    },
  ])
  const extA = makePluginSummary({
    id: 'community:ext-a',
    managed: { source: 'local', sourceSpec: '/ext/a', installedAt: 1 },
  })
  const extB = makePluginSummary({
    id: 'community:ext-b',
    managed: { source: 'local', sourceSpec: '/ext/b', installedAt: 2 },
  })
  const builtInActive = makePluginSummary({ id: 'builtin:changes' })
  const builtInDisabled = makePluginSummary({ id: 'builtin:changes', enabled: false, status: 'disabled' })

  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: duplicateUi,
      plugins: [extA, extB, builtInActive],
      conversation: conv,
      targetConversationId: 42,
    }),
    'plugin:builtin:changes/changes',
    '内置未托管面板优先于托管外部面板',
  )
  assert.equal(
    findWorkspaceChangesWorkbenchTab({
      groupedUi: duplicateUi,
      plugins: [extB, extA, builtInDisabled],
      conversation: conv,
      targetConversationId: 42,
    }),
    'plugin:community:ext-a/ext-diff-a',
    '内置停用后按 order 升序确定性选择外部声明面板',
  )
})

test('workbench-model 关联产物与回合、筛选过滤并收集子任务产物', () => {
  const reg = makeArtifact('art-reg', 'registered', 'build-report.md', 'text/markdown', 1024)
  const up = makeArtifact('art-up', 'upload', 'spec.txt', 'text/plain', 256)
  const spill = makeArtifact('art_spill_99', 'spill', 'stdout.log', 'text/plain', 8192)
  const entries: ConversationEntry[] = [
    {
      id: '1',
      createdAt: 1,
      kind: 'helmx.input',
      data: { text: 'read upload', attachments: [{ artifactId: 'art-up', name: 'spec.txt' }] },
      model: [],
    },
    {
      id: '2',
      createdAt: 2,
      kind: 'pi.assistant',
      data: {},
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'wrote artifact://art-reg' }] }],
    },
    {
      id: '3',
      createdAt: 3,
      kind: 'helmx.input',
      data: { text: 'rewound input' },
      model: [],
    },
    {
      id: '4',
      createdAt: 4,
      kind: 'pi.tool-result',
      data: {},
      model: [{ role: 'toolResult', content: [{ type: 'text', text: '[Artifact] id=art_spill_99' }] }],
    },
    {
      id: '5',
      createdAt: 5,
      kind: 'helmx.rewind',
      data: { fromEntryId: '3', throughEntryId: '4' },
      model: [],
    },
  ]

  const turns = buildArtifactTurnCorrelationMap(entries)
  assert.deepEqual(turns.get('art-up'), { turnNumber: 1, entryId: '1' })
  assert.deepEqual(turns.get('art-reg'), { turnNumber: 1, entryId: '1' })
  assert.equal(turns.get('art_spill_99'), undefined, '被 rewind 回退的条目不参与回合关联')

  const filtered = organizeConversationArtifacts({
    artifacts: [reg, up, spill],
    entries,
    filter: 'registered',
    query: 'report',
  })
  assert.equal(filtered.counts.all, 3)
  assert.equal(filtered.counts.registered, 1)
  assert.equal(filtered.deliverables.length, 1)
  assert.equal(filtered.deliverables[0]?.artifact.id, 'art-reg')
  assert.equal(filtered.deliverables[0]?.turn?.turnNumber, 1)
  assert.equal(filtered.spills.length, 0)

  const convs: ConversationSummary[] = [makeConv(1), makeConv(2, 1), makeConv(3, 2), makeConv(99)]
  const groups = collectRelatedSubtaskArtifacts({
    rootConversationId: 1,
    conversations: convs,
    artifactsByConversation: {
      1: [reg],
      2: [up],
      3: [spill],
      99: [makeArtifact('unrelated', 'registered', 'secret.txt')],
    },
  })
  assert.deepEqual(
    groups.map((g) => g.conversation.id),
    [2, 3],
  )
})
