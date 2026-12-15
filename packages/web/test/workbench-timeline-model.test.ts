import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ArtifactMetadata, ConversationEntry, ConversationSummary, PluginSummary, PluginUiContribution } from '@helmx/protocol'
import { buildTimelineItems, findLatestProcessTurnKey, type TimelineItem } from '../src/conversation/timeline-model.js'
import {
  artifactFormatLabel, artifactKindLabel, artifactMimeRedundant, buildArtifactTurnCorrelationMap,
  buildWorkbenchFooter, buildWorkbenchTabs, collectRelatedSubtaskArtifacts, countDeliverableArtifacts,
  findWorkspaceChangesWorkbenchTab, organizeConversationArtifacts, partitionArtifactsByKind,
} from '../src/conversation/workbench-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'
import { makeConversation, makePlugin as makePluginSummary } from './helpers/fixtures.js'

const makeArtifact = (id: string, kind: ArtifactMetadata['kind'], name: string, mimeType = 'text/plain', size = 128): ArtifactMetadata => ({
  id, conversationId: 1, kind, name, path: `artifacts/1/${name}`, mimeType, size, createdAt: 1_700_000_000_000,
})
const makeConv = (id: number, parentConversationId?: number, profileId = 'code'): ConversationSummary =>
  makeConversation(id, { profileId, title: `Conv #${id}`, status: 'done', ...(parentConversationId !== undefined ? { parentConversationId } : {}) })
const localInstall = (id: string, path: string, installedAt: number): NonNullable<PluginSummary['managed']> => ({
  source: { kind: 'local', raw: path, path }, installId: id, installedVersion: '1.0.0', installedAt,
})

test('timeline-model & workbench-model 产物分类、i18n 标签、回合关联与子任务收集', () => {
  const stepTurn = (n: number, thinking: string): TimelineItem => ({
    kind: 'assistant', key: `model:turn:${n}`, entryIds: [`model:${n}`], live: false,
    segments: [
      { kind: 'step-group', key: `model:steps:${n}`, stepCount: 1, steps: [{ kind: 'thinking', thinking: { key: `model:think:${n}`, text: thinking } }] },
      { kind: 'text', key: `model:txt:${n}`, text: `reply ${n}` },
    ],
  })
  const plainTurn: TimelineItem = { kind: 'assistant', key: 'model:turn:3-plain', entryIds: ['model:3'], live: false, segments: [{ kind: 'text', key: 'model:txt:3', text: 'plain' }] }
  assert.equal(findLatestProcessTurnKey([stepTurn(1, 'early'), stepTurn(2, 'latest'), plainTurn]), 'model:turn:2')
  assert.ok(findLatestProcessTurnKey([plainTurn]) === undefined && findLatestProcessTurnKey([]) === undefined)
  assert.deepEqual(buildTimelineItems([]), [])

  const reg = makeArtifact('art-reg', 'registered', 'summary-report.md', 'text/markdown', 2048)
  const up = makeArtifact('art-up', 'upload', 'diagram.png', 'image/png', 4096)
  const spill1 = makeArtifact('art-spill-1', 'spill', 'bash-stdout-001.log', 'text/plain', 65_536)
  const spill2 = makeArtifact('art-spill-2', 'spill', 'bash-stdout-002.log', 'text/plain', 32_768)

  const part = partitionArtifactsByKind([reg, up, spill1, spill2])
  assert.ok(part.deliverables.length === 2 && part.spills.length === 2 && countDeliverableArtifacts([reg, up, spill1, spill2]) === 2 && countDeliverableArtifacts([spill1, spill2]) === 0)

  const tabs = buildWorkbenchTabs({ groupedUi: groupUiContributions([]), pluginDocs: {}, artifactCount: countDeliverableArtifacts([reg, up, spill1]), conversationId: 1, locale: 'en' })
  assert.ok(tabs[0]?.label === 'Artifacts' && tabs[0]?.count === 2)
  assert.deepEqual(buildWorkbenchFooter(tabs), [])

  const localizedPanels: PluginUiContribution[] = [
    { pluginId: 'builtin:superagent', surface: 'workbench.panel', spec: { id: 'runs', label: { en: 'Workflow runs', 'zh-CN': '工作流运行' } } },
    { pluginId: 'community:logger', surface: 'workbench.panel', spec: { id: 'logs', label: 'Logger panels' } },
  ]
  const tabLabel = (locale: 'zh-CN' | 'en', id: string) =>
    buildWorkbenchTabs({ groupedUi: groupUiContributions(localizedPanels), pluginDocs: {}, artifactCount: 0, conversationId: undefined, locale }).find((t) => t.id === id)?.label
  assert.ok(tabLabel('zh-CN', 'plugin:builtin:superagent/runs') === '工作流运行' && tabLabel('en', 'plugin:builtin:superagent/runs') === 'Workflow runs' && tabLabel('zh-CN', 'plugin:community:logger/logs') === 'Logger panels')

  const zh = createWebTranslator('zh-CN')
  assert.ok(artifactKindLabel('registered', zh) === '注册产物' && artifactKindLabel('upload', zh) === '上传附件' && artifactKindLabel('spill', zh) === '输出快照')
  assert.ok(artifactFormatLabel('image/png', 'diagram.png', zh) === '图片' && artifactFormatLabel('text/plain', 'notes.txt', zh) === '文本' && artifactFormatLabel('application/octet-stream', 'data', zh) === '文件')
  for (const [mime, name, exp] of [
    ['image/png', 'diagram.png', true], ['text/markdown', 'summary-report.md', true], ['application/pdf', 'doc.pdf', true],
    ['application/octet-stream', 'data.bin', false], ['application/x-custom', 'model-onnx', false],
  ] as const) assert.equal(artifactMimeRedundant(mime, name), exp)
  assert.equal(buildWorkbenchTabs({ groupedUi: groupUiContributions([]), pluginDocs: {}, artifactCount: 1, conversationId: 1, locale: 'zh-CN', t: zh })[0]?.label, '产物')

  // Turn correlation + filter + subtask artifacts
  const entries: ConversationEntry[] = [
    { id: '1', createdAt: 1, kind: 'helmx.input', data: { text: 'read upload', attachments: [{ artifactId: 'art-up', name: 'spec.txt' }] }, model: [] },
    { id: '2', createdAt: 2, kind: 'pi.assistant', data: {}, model: [{ role: 'assistant', content: [{ type: 'text', text: 'wrote artifact://art-reg' }] }] },
    { id: '3', createdAt: 3, kind: 'helmx.input', data: { text: 'rewound input' }, model: [] },
    { id: '4', createdAt: 4, kind: 'pi.tool-result', data: {}, model: [{ role: 'toolResult', content: [{ type: 'text', text: '[Artifact] id=art_spill_99' }] }] },
    { id: '5', createdAt: 5, kind: 'helmx.rewind', data: { fromEntryId: '3', throughEntryId: '4' }, model: [] },
  ]
  const turns = buildArtifactTurnCorrelationMap(entries)
  assert.deepEqual(turns.get('art-up'), { turnNumber: 1, entryId: '1' })
  assert.deepEqual(turns.get('art-reg'), { turnNumber: 1, entryId: '1' })
  assert.equal(turns.get('art_spill_99'), undefined)

  const spill99 = makeArtifact('art_spill_99', 'spill', 'stdout.log', 'text/plain', 8192)
  const filtered = organizeConversationArtifacts({ artifacts: [reg, up, spill99], entries, filter: 'registered', query: 'report' })
  assert.ok(filtered.counts.all === 3 && filtered.counts.registered === 1 && filtered.deliverables.length === 1 && filtered.deliverables[0]?.artifact.id === 'art-reg' && filtered.deliverables[0]?.turn?.turnNumber === 1 && filtered.spills.length === 0)

  const groups = collectRelatedSubtaskArtifacts({
    rootConversationId: 1,
    conversations: [makeConv(1), makeConv(2, 1), makeConv(3, 2), makeConv(99)],
    artifactsByConversation: { 1: [reg], 2: [up], 3: [spill99], 99: [makeArtifact('unrelated', 'registered', 'secret.txt')] },
  })
  assert.deepEqual(groups.map((g) => g.conversation.id), [2, 3])
})

test('findWorkspaceChangesWorkbenchTab 仅按 purpose="workspace-changes" 发现并确定性消解', () => {
  const conv = makeConversation({ id: 42, tags: ['team:core'] })
  const decoyOnly = groupUiContributions([{
    pluginId: 'community:decoy', surface: 'workbench.panel',
    spec: { id: 'changes', label: 'Decoy Changes', icon: 'file-diff', layout: 'full-bleed', preferredWidth: 'wide' },
  }])
  assert.equal(findWorkspaceChangesWorkbenchTab({
    groupedUi: decoyOnly, plugins: [makePluginSummary({ id: 'community:decoy', actions: ['inspect_workspace', 'inspect_workspace_file'] })],
    conversation: conv, targetConversationId: 42,
  }), undefined)

  const customDeclared = groupUiContributions([{
    pluginId: 'community:git-review', surface: 'workbench.panel',
    spec: { id: 'diff-inspector', label: 'Git Review', layout: 'padded', preferredWidth: 'compact', purpose: 'workspace-changes' },
  }])
  const customPlugin = makePluginSummary({ id: 'community:git-review', managed: localInstall('git-review', '/ext/git-review', 1) })
  assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: customDeclared, plugins: [customPlugin], conversation: conv, targetConversationId: 42 }), 'plugin:community:git-review/diff-inspector')

  // Disabled / failed / missing / mismatched target / missing conversation
  for (const input of [
    { groupedUi: customDeclared, plugins: [makePluginSummary({ id: 'community:git-review', enabled: false, status: 'disabled' })], conversation: conv, targetConversationId: 42 },
    { groupedUi: customDeclared, plugins: [makePluginSummary({ id: 'community:git-review', enabled: true, status: 'failed' })], conversation: conv, targetConversationId: 42 },
    { groupedUi: customDeclared, plugins: [], conversation: conv, targetConversationId: 42 },
    { groupedUi: customDeclared, plugins: [customPlugin], conversation: conv, targetConversationId: 99 },
    { groupedUi: customDeclared, plugins: [customPlugin], targetConversationId: 42 },
  ]) assert.equal(findWorkspaceChangesWorkbenchTab(input), undefined)

  // Scope guard
  const scopedDeclared = groupUiContributions([{
    pluginId: 'community:scoped-diff', surface: 'workbench.panel',
    spec: { id: 'review', label: 'Scoped Diff', purpose: 'workspace-changes', scope: { tags: ['team:core'] } },
  }])
  const scopedPlugin = makePluginSummary({ id: 'community:scoped-diff' })
  assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: scopedDeclared, plugins: [scopedPlugin], conversation: conv, targetConversationId: 42 }), 'plugin:community:scoped-diff/review')
  assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: scopedDeclared, plugins: [scopedPlugin], conversation: makeConversation({ id: 42, tags: ['team:other'] }), targetConversationId: 42 }), undefined)
  assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: scopedDeclared, plugins: [scopedPlugin] }), undefined)

  // Duplicate tie-breaking: builtin unmanaged > external by order asc
  const dupUi = groupUiContributions([
    { pluginId: 'community:ext-a', surface: 'workbench.panel', spec: { id: 'ext-diff-a', label: 'Ext A', order: 1, purpose: 'workspace-changes' } },
    { pluginId: 'community:ext-b', surface: 'workbench.panel', spec: { id: 'ext-diff-b', label: 'Ext B', order: 10, purpose: 'workspace-changes' } },
    { pluginId: 'builtin:changes', surface: 'workbench.panel', spec: { id: 'changes', label: 'Changes', order: 25, purpose: 'workspace-changes' } },
  ])
  const extA = makePluginSummary({ id: 'community:ext-a', managed: localInstall('ext-a', '/ext/a', 1) })
  const extB = makePluginSummary({ id: 'community:ext-b', managed: localInstall('ext-b', '/ext/b', 2) })
  assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: dupUi, plugins: [extA, extB, makePluginSummary({ id: 'builtin:changes' })], conversation: conv, targetConversationId: 42 }), 'plugin:builtin:changes/changes')
  assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: dupUi, plugins: [extB, extA, makePluginSummary({ id: 'builtin:changes', enabled: false, status: 'disabled' })], conversation: conv, targetConversationId: 42 }), 'plugin:community:ext-a/ext-diff-a')
})
