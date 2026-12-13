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
  COMPLETION_EMPTY_QUERY_PER_GROUP_LIMIT,
  COMPLETION_VISIBLE_LIMIT,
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

  test('selectVisibleCompletionGroups applies balanced per-group quota on empty query and full filtering on non-empty query', () => {
    const makeItems = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `${prefix}-${i}`,
        label: `${prefix} ${i}`,
        insertText: `${prefix}-${i} `,
      }))

    const merged = mergeCompletionItems([
      { pluginId: 'plugin:a', specId: 'roles', groupLabel: 'Role Mentions', items: makeItems('role', 8) },
      { pluginId: 'plugin:b', specId: 'docs', groupLabel: 'Docs', items: makeItems('doc', 10) },
      { pluginId: 'plugin:a', specId: 'files', groupLabel: 'Workspace Files', items: makeItems('file', 12) },
    ])

    // Same pluginId with two specIds stays isolated and preserves group labels
    assert.equal(merged.groups.length, 3)
    assert.deepEqual(
      merged.groups.map((g) => g.label),
      ['Role Mentions', 'Docs', 'Workspace Files'],
    )

    // Empty query: balanced 5 per group across 3 groups = 15 total
    const emptyVisible = selectVisibleCompletionGroups(merged.groups, '')
    assert.equal(emptyVisible.items.length, COMPLETION_VISIBLE_LIMIT)
    assert.deepEqual(
      emptyVisible.groups.map((g) => g.items.length),
      [
        COMPLETION_EMPTY_QUERY_PER_GROUP_LIMIT,
        COMPLETION_EMPTY_QUERY_PER_GROUP_LIMIT,
        COMPLETION_EMPTY_QUERY_PER_GROUP_LIMIT,
      ],
    )

    // Non-empty query: takes matching groups in priority order up to 15 total (no per-group 5 cap)
    const queryVisible = selectVisibleCompletionGroups(merged.groups, 'r')
    assert.equal(queryVisible.items.length, COMPLETION_VISIBLE_LIMIT)
    assert.deepEqual(
      queryVisible.groups.map((g) => g.items.length),
      [8, 7],
    )

    // 4 groups on empty query: distributes so all 4 groups show up within 15 total
    const fourGroups = mergeCompletionItems([
      { pluginId: 'p1', specId: 'g1', groupLabel: 'G1', items: makeItems('g1', 6) },
      { pluginId: 'p2', specId: 'g2', groupLabel: 'G2', items: makeItems('g2', 6) },
      { pluginId: 'p3', specId: 'g3', groupLabel: 'G3', items: makeItems('g3', 6) },
      { pluginId: 'p4', specId: 'g4', groupLabel: 'G4', items: makeItems('g4', 6) },
    ])
    const fourVisible = selectVisibleCompletionGroups(fourGroups.groups, '')
    assert.equal(fourVisible.groups.length, 4)
    assert.deepEqual(fourVisible.groups.map((g) => g.items.length), [3, 3, 3, 3])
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
})
