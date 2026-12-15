/**
 * Pure unit tests for unified `@` Context References (`context-references.ts`),
 * grouped completion selection (`composer-completion-model.ts`), and timeline/outline
 * reference handling (`timeline-helpers.ts`, `timeline-model.ts`, `outline-model.ts`).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  CORE_WORKSPACE_REF_PROVIDER,
  MAX_CONTEXT_REFERENCES_PER_INPUT,
  type ContextReference,
  type ConversationEntry,
  type PluginSummary,
} from '@helmx/protocol/browser'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  COMPLETION_GROUP_PREVIEW_LIMIT,
  COMPLETION_VISIBLE_LIMIT,
  buildCompletionCategories,
  matchCompletionCategories,
  mergeCompletionItems,
  selectVisibleCompletionGroups,
  validateCompletionItem,
} from '../src/conversation/composer-completion-model.js'
import {
  contextReferenceKey,
  contextReferenceTooltip,
  mergeContextReferences,
  normalizeContextReference,
  parseWorkspaceReferenceTarget,
  removeContextReference,
  resolveContextReferenceAction,
} from '../src/conversation/context-references.js'
import { groupUiContributions } from '../src/lib/types.js'
import { buildConversationOutline } from '../src/conversation/outline-model.js'
import {
  buildTimelineItems,
  lastEditableHumanInput,
  parseHelmxInputData,
} from '../src/conversation/timeline-model.js'

const enT = createWebTranslator('en')

describe('context-references', () => {
  test('normalizeContextReference validates required/optional fields and rejects control chars or overflows', () => {
    assert.deepEqual(
      normalizeContextReference({
        provider: '  core:workspace  ',
        id: '  src/app.ts#L10-L20  ',
        label: '  app.ts  ',
        hint: '  src/app.ts  ',
        icon: ' file-code ',
        target: '  screen:demo/view?id=1  ',
      }),
      {
        provider: 'core:workspace',
        id: 'src/app.ts#L10-L20',
        label: 'app.ts',
        hint: 'src/app.ts',
        icon: 'file-code',
        target: 'screen:demo/view?id=1',
      },
    )

    // Blank optional fields are omitted cleanly
    assert.deepEqual(
      normalizeContextReference({
        provider: 'custom:provider',
        id: 'doc-1',
        label: 'Doc 1',
        hint: '   ',
        icon: '',
        target: undefined,
      }),
      {
        provider: 'custom:provider',
        id: 'doc-1',
        label: 'Doc 1',
      },
    )

    // Reject missing/empty required fields, control characters, wrong types, or length overflows
    assert.equal(normalizeContextReference(null), null)
    assert.equal(normalizeContextReference([]), null)
    assert.equal(normalizeContextReference({ provider: '', id: 'a', label: 'A' }), null)
    assert.equal(normalizeContextReference({ provider: 'p', id: '   ', label: 'A' }), null)
    assert.equal(normalizeContextReference({ provider: 'p', id: 'a', label: 'line1\nline2' }), null)
    assert.equal(normalizeContextReference({ provider: 'p', id: 'a\u0000b', label: 'A' }), null)
    assert.equal(normalizeContextReference({ provider: 'p', id: 'a', label: 'A', hint: 123 }), null)
    assert.equal(normalizeContextReference({ provider: 'p', id: 'a', label: 'A', icon: 'x'.repeat(65) }), null)
    assert.equal(normalizeContextReference({ provider: 'p'.repeat(129), id: 'a', label: 'A' }), null)
    assert.equal(normalizeContextReference({ provider: 'p', id: 'a', label: 'A', target: 'bad\ttarget' }), null)
  })

  test('mergeContextReferences deduplicates by provider+id, isolates providers, and enforces max cap', () => {
    const wsRef: ContextReference = {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: 'README.md',
      label: 'README.md',
      hint: 'README.md',
      icon: 'file-text',
    }
    const pluginRefSameId: ContextReference = {
      provider: 'plugin:docs',
      id: 'README.md',
      label: 'Docs README',
      hint: 'Workspace · README.md',
      icon: 'book-open',
      target: 'screen:plugin:docs/view?path=README.md',
    }

    const first = mergeContextReferences([], [wsRef])
    assert.equal(first.changed, true)
    assert.deepEqual(first.references, [wsRef])

    // Duplicate provider+id does not change
    const dup = mergeContextReferences(first.references, [{ ...wsRef, label: 'Duplicate Label' }])
    assert.equal(dup.changed, false)
    assert.deepEqual(dup.references, [wsRef])

    // Same id under a different provider is distinct
    const crossProvider = mergeContextReferences(first.references, [pluginRefSameId])
    assert.equal(crossProvider.changed, true)
    assert.deepEqual(crossProvider.references, [wsRef, pluginRefSameId])
    assert.notEqual(contextReferenceKey(wsRef), contextReferenceKey(pluginRefSameId))

    // Removal only removes matching provider+id
    const afterRemove = removeContextReference(crossProvider.references, wsRef)
    assert.deepEqual(afterRemove, [pluginRefSameId])

    // Cap enforcement at MAX_CONTEXT_REFERENCES_PER_INPUT
    const many = Array.from({ length: MAX_CONTEXT_REFERENCES_PER_INPUT + 5 }, (_, i) => ({
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: `src/file-${i}.ts`,
      label: `file-${i}.ts`,
    }))
    const capped = mergeContextReferences([], many)
    assert.equal(capped.references.length, MAX_CONTEXT_REFERENCES_PER_INPUT)
  })

  test('plugin references require an active catalog entry and the exact workbench panel', () => {
    const plugin: PluginSummary = { id: 'builtin:example', name: 'Example', enabled: true, hooks: [], actions: [], tools: [] }
    const ui = groupUiContributions([{
      pluginId: plugin.id,
      surface: 'workbench.panel',
      spec: { id: 'details', label: 'Details', icon: 'file-text', client: { module: 'client.tsx', export: 'Details' } },
    }])
    const panel = { provider: plugin.id, id: 'a', target: `plugin:${plugin.id}/details` }
    const center = { ...panel, target: `plugins:${plugin.id}` }
    assert.equal(resolveContextReferenceAction(panel, undefined, ui).kind, 'workbench')
    assert.deepEqual(resolveContextReferenceAction(panel, undefined, ui), { kind: 'workbench', target: panel.target, availability: 'pending' })
    assert.deepEqual(resolveContextReferenceAction(panel, [], ui), { kind: 'workbench', target: panel.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(panel, [{ ...plugin, enabled: false }], ui), { kind: 'workbench', target: panel.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(panel, [plugin], groupUiContributions([])), { kind: 'workbench', target: panel.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(panel, [plugin], ui), { kind: 'workbench', target: panel.target, availability: 'available' })
    assert.deepEqual(resolveContextReferenceAction(center, [], ui), { kind: 'target', target: center.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(center, [plugin], ui), { kind: 'target', target: center.target, availability: 'available' })
  })

  test('contextReferenceTooltip and parseWorkspaceReferenceTarget handle line ranges cleanly', () => {
    assert.equal(
      contextReferenceTooltip({ id: 'src/a.ts', label: 'a.ts', hint: 'src/a.ts' }),
      'a.ts — src/a.ts',
    )
    assert.equal(
      contextReferenceTooltip({ id: 'src/a.ts', label: 'a.ts' }),
      'src/a.ts',
    )

    assert.deepEqual(parseWorkspaceReferenceTarget('src/app.ts'), { path: 'src/app.ts' })
    assert.deepEqual(parseWorkspaceReferenceTarget('src/app.ts#L12'), { path: 'src/app.ts', startLine: 12 })
    assert.deepEqual(parseWorkspaceReferenceTarget('src/app.ts#L12-L24'), {
      path: 'src/app.ts',
      startLine: 12,
      endLine: 24,
    })
    assert.deepEqual(parseWorkspaceReferenceTarget('src/app.ts#l5-9'), {
      path: 'src/app.ts',
      startLine: 5,
      endLine: 9,
    })
    assert.deepEqual(parseWorkspaceReferenceTarget('src/app.ts#L20-L10'), {
      path: 'src/app.ts',
      startLine: 20,
    })
    assert.equal(parseWorkspaceReferenceTarget('   '), null)
    assert.equal(parseWorkspaceReferenceTarget('#L10'), null)
  })
})

describe('grouped @ completion model', () => {
  test('validateCompletionItem validates optional reference strictly', () => {
    const valid = validateCompletionItem({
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
    assert.ok(valid !== null)
    assert.equal(valid.reference?.provider, CORE_WORKSPACE_REF_PROVIDER)

    const invalidRef = validateCompletionItem({
      id: 'bad',
      label: 'Bad',
      insertText: '',
      reference: { provider: '', id: 'bad', label: 'Bad' },
    })
    assert.equal(invalidRef, null, 'item with invalid reference is dropped')
  })

  test('selectVisibleCompletionGroups prevents cross-group drowning via per-group preview cap and unlocks full limit on locked/single group', () => {
    const makeItems = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `${prefix}-${i}`,
        label: `${prefix} ${i}`,
        insertText: `${prefix}-${i} `,
      }))

    const merged = mergeCompletionItems([
      { pluginId: 'plugin:a', specId: 'roles', groupLabel: 'Role Mentions', icon: 'bot', items: makeItems('role', 8) },
      { pluginId: 'plugin:b', specId: 'docs', groupLabel: 'Docs', icon: 'book-open', items: makeItems('doc', 20) },
      { pluginId: 'plugin:a', specId: 'files', groupLabel: 'Workspace Files', icon: 'file-code', items: makeItems('file', 30) },
      { pluginId: 'plugin:c', specId: 'convs', groupLabel: 'Conversations', icon: 'message-square', items: makeItems('conv', 12) },
    ])

    // Same pluginId with two specIds stays isolated and preserves group labels, icons, and totalCount
    assert.equal(merged.groups.length, 4)
    assert.deepEqual(
      merged.groups.map((g) => g.label),
      ['Role Mentions', 'Docs', 'Workspace Files', 'Conversations'],
    )
    assert.deepEqual(
      merged.groups.map((g) => g.totalCount),
      [8, 20, 30, 12],
    )

    // Unlocked multi-group cross-search: EVERY matching group gets top 3 items and preserves totalCount
    const crossVisible = selectVisibleCompletionGroups(merged.groups, { locked: false })
    assert.equal(crossVisible.groups.length, 4)
    assert.deepEqual(
      crossVisible.groups.map((g) => g.items.length),
      [
        COMPLETION_GROUP_PREVIEW_LIMIT,
        COMPLETION_GROUP_PREVIEW_LIMIT,
        COMPLETION_GROUP_PREVIEW_LIMIT,
        COMPLETION_GROUP_PREVIEW_LIMIT,
      ],
    )
    assert.deepEqual(
      crossVisible.groups.map((g) => g.totalCount),
      [8, 20, 30, 12],
    )
    assert.equal(crossVisible.items.length, 4 * COMPLETION_GROUP_PREVIEW_LIMIT)

    // Single matching group (even unlocked) gets full visible cap up to COMPLETION_VISIBLE_LIMIT
    const single = mergeCompletionItems([
      { pluginId: 'plugin:a', specId: 'files', groupLabel: 'Workspace Files', items: makeItems('file', 60) },
    ])
    const singleVisible = selectVisibleCompletionGroups(single.groups, { locked: false })
    assert.equal(singleVisible.groups.length, 1)
    assert.equal(singleVisible.items.length, COMPLETION_VISIBLE_LIMIT)
    assert.equal(singleVisible.groups[0]!.totalCount, 60)

    // Locked mode grants up to COMPLETION_VISIBLE_LIMIT
    const lockedVisible = selectVisibleCompletionGroups(single.groups, { locked: true })
    assert.equal(lockedVisible.items.length, COMPLETION_VISIBLE_LIMIT)
  })

  test('buildCompletionCategories & matchCompletionCategories support cross-locale Chinese/English and id queries', () => {
    const categories = buildCompletionCategories(
      [
        {
          pluginId: 'builtin:mentions',
          spec: {
            id: 'workspace-files',
            label: { en: 'Workspace Files', 'zh-CN': '工作区文件' },
            icon: 'file-code',
            trigger: '@',
            source: { kind: 'action', actionId: 'list_workspace_files' },
          },
        },
        {
          pluginId: 'builtin:notes',
          spec: {
            id: 'note-references',
            label: { en: 'Notes', 'zh-CN': '笔记库' },
            icon: 'book-open',
            trigger: '@',
            source: { kind: 'action', actionId: 'complete_notes' },
          },
        },
      ],
      'zh-CN',
    )
    assert.deepEqual(
      categories.map((c) => ({ key: c.key, label: c.label, icon: c.icon })),
      [
        { key: 'builtin:mentions/workspace-files', label: '工作区文件', icon: 'file-code' },
        { key: 'builtin:notes/note-references', label: '笔记库', icon: 'book-open' },
      ],
    )
    assert.deepEqual(
      matchCompletionCategories(categories, '文件').map((c) => c.specId),
      ['workspace-files'],
    )
    assert.deepEqual(
      matchCompletionCategories(categories, 'file').map((c) => c.specId),
      ['workspace-files'],
    )
    assert.deepEqual(
      matchCompletionCategories(categories, '@note').map((c) => c.specId),
      ['note-references'],
    )
    assert.deepEqual(matchCompletionCategories(categories, ''), [])
  })
})

describe('timeline & outline reference propagation', () => {
  test('parseHelmxInputData, buildTimelineItems, lastEditableHumanInput, and outline handle reference-only inputs', () => {
    const ref: ContextReference = {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: 'docs/plan.md#L1-L20',
      label: 'plan.md',
      hint: 'docs/plan.md',
      icon: 'file-text',
    }
    const parsed = parseHelmxInputData({
      id: 'in-1',
      text: '',
      origin: 'human',
      references: [ref, { provider: '', id: 'bad', label: 'bad' }],
    })
    assert.deepEqual(parsed?.references, [ref])

    const entries: ConversationEntry[] = [
      {
        id: '10',
        kind: 'helmx.input',
        data: { id: 'in-1', text: '', origin: 'human', references: [ref] },
        createdAt: 1000,
      },
    ]
    const items = buildTimelineItems(entries, {
      live: {
        conversationId: 1,
        text: '',
        updatedAt: 2000,
        queuedInputs: [
          {
            id: 'in-2',
            submissionId: 'sub-2',
            text: 'check queued',
            origin: 'human',
            mode: 'followUp',
            createdAt: 2000,
            references: [ref],
          },
        ],
        tools: [],
      },
    })
    assert.equal(items.length, 2)
    assert.equal(items[0]?.kind, 'human')
    assert.deepEqual(items[0]?.kind === 'human' ? items[0].references : undefined, [ref])
    assert.equal(items[1]?.kind, 'human')
    assert.deepEqual(items[1]?.kind === 'human' ? items[1].references : undefined, [ref])

    const editable = lastEditableHumanInput(entries)
    assert.deepEqual(editable, { text: '', entryId: 10, references: [ref] })

    const outline = buildConversationOutline(items, {}, enT)
    assert.equal(outline[0]?.kind, 'human')
    assert.equal(outline[0]?.kind === 'human' ? outline[0].label : '', 'plan.md')
  })

  test('resolveContextReferenceAction handles role agent:<profileId> and swarm plugin workbench targets', () => {
    assert.deepEqual(
      resolveContextReferenceAction({
        provider: 'builtin:mentions',
        id: 'profile:reviewer',
        target: 'agent:reviewer',
      }),
      { kind: 'target', target: 'agent:reviewer', availability: 'available' },
    )
    assert.deepEqual(
      resolveContextReferenceAction({
        provider: 'builtin:swarm',
        id: 'member:coder',
        target: 'conversation:42',
      }),
      { kind: 'target', target: 'conversation:42', availability: 'available' },
    )

    const activeSwarmPlugins: PluginSummary[] = [
      { id: 'builtin:swarm', name: 'Swarm', enabled: true, status: 'active' } as PluginSummary,
    ]
    const disabledSwarmPlugins: PluginSummary[] = [
      { id: 'builtin:swarm', name: 'Swarm', enabled: false, status: 'disabled' } as PluginSummary,
    ]
    const groupedUi = groupUiContributions([
      {
        pluginId: 'builtin:swarm',
        surface: 'workbench.panel',
        spec: {
          id: 'groups',
          label: 'Swarm Groups',
          client: { module: 'workbench.tsx', export: 'SwarmWorkbenchPanel' },
        },
      },
    ])
    assert.deepEqual(
      resolveContextReferenceAction(
        { provider: 'builtin:swarm', id: 'member:all', target: 'plugin:builtin:swarm/groups' },
        activeSwarmPlugins,
        groupedUi,
      ),
      { kind: 'workbench', target: 'plugin:builtin:swarm/groups', availability: 'available' },
    )
    assert.deepEqual(
      resolveContextReferenceAction(
        { provider: 'builtin:swarm', id: 'member:all', target: 'plugin:builtin:swarm/groups' },
        disabledSwarmPlugins,
        groupedUi,
      ),
      { kind: 'workbench', target: 'plugin:builtin:swarm/groups', availability: 'unavailable' },
    )
  })
})
