import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  CORE_WORKSPACE_REF_PROVIDER, MAX_CONTEXT_REFERENCES_PER_INPUT,
  type ContextReference, type ConversationEntry, type PluginSummary,
} from '@helmx/protocol/browser'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  COMPLETION_GROUP_PREVIEW_LIMIT, COMPLETION_VISIBLE_LIMIT, buildCompletionCategories,
  matchCompletionCategories, mergeCompletionItems, selectVisibleCompletionGroups, validateCompletionItem,
} from '../src/conversation/composer-completion-model.js'
import {
  contextReferenceKey, contextReferenceTooltip, mergeContextReferences, normalizeContextReference,
  parseWorkspaceReferenceTarget, removeContextReference, resolveContextReferenceAction,
} from '../src/conversation/context-references.js'
import { groupUiContributions } from '../src/lib/types.js'
import { buildConversationOutline } from '../src/conversation/outline-model.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { lastEditableHumanInput, parseHelmxInputData } from '../src/conversation/timeline-input.js'

const enT = createWebTranslator('en')

describe('context-references & grouped @ completion & timeline/outline propagation', () => {
  test('normalizeContextReference, merge/remove/cap, tooltip, and workspace target parsing', () => {
    assert.deepEqual(
      normalizeContextReference({ provider: '  core:workspace  ', id: '  src/app.ts#L10-L20  ', label: '  app.ts  ', hint: '  src/app.ts  ', icon: ' file-code ', target: '  screen:demo/view?id=1  ' }),
      { provider: 'core:workspace', id: 'src/app.ts#L10-L20', label: 'app.ts', hint: 'src/app.ts', icon: 'file-code', target: 'screen:demo/view?id=1' },
    )
    assert.deepEqual(
      normalizeContextReference({ provider: 'custom:provider', id: 'doc-1', label: 'Doc 1', hint: '   ', icon: '', target: undefined }),
      { provider: 'custom:provider', id: 'doc-1', label: 'Doc 1' },
    )
    for (const bad of [
      null, [], { provider: '', id: 'a', label: 'A' }, { provider: 'p', id: '   ', label: 'A' },
      { provider: 'p', id: 'a', label: 'line1\nline2' }, { provider: 'p', id: 'a\u0000b', label: 'A' },
      { provider: 'p', id: 'a', label: 'A', hint: 123 }, { provider: 'p', id: 'a', label: 'A', icon: 'x'.repeat(65) },
      { provider: 'p'.repeat(129), id: 'a', label: 'A' }, { provider: 'p', id: 'a', label: 'A', target: 'bad\ttarget' },
    ]) assert.equal(normalizeContextReference(bad), null)

    const wsRef: ContextReference = { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'README.md', label: 'README.md', hint: 'README.md', icon: 'file-text' }
    const pluginRef: ContextReference = { provider: 'plugin:docs', id: 'README.md', label: 'Docs README', hint: 'Workspace · README.md', icon: 'book-open', target: 'screen:plugin:docs/view?path=README.md' }
    const first = mergeContextReferences([], [wsRef])
    assert.ok(first.changed && first.references.length === 1)
    assert.equal(mergeContextReferences(first.references, [{ ...wsRef, label: 'Dup' }]).changed, false)
    const cross = mergeContextReferences(first.references, [pluginRef])
    assert.ok(cross.changed && cross.references.length === 2 && contextReferenceKey(wsRef) !== contextReferenceKey(pluginRef))
    assert.deepEqual(removeContextReference(cross.references, wsRef), [pluginRef])
    const many = Array.from({ length: MAX_CONTEXT_REFERENCES_PER_INPUT + 5 }, (_, i) => ({ provider: CORE_WORKSPACE_REF_PROVIDER, id: `src/file-${i}.ts`, label: `file-${i}.ts` }))
    assert.equal(mergeContextReferences([], many).references.length, MAX_CONTEXT_REFERENCES_PER_INPUT)

    assert.equal(contextReferenceTooltip({ id: 'src/a.ts', label: 'a.ts', hint: 'src/a.ts' }), 'a.ts — src/a.ts')
    assert.equal(contextReferenceTooltip({ id: 'src/a.ts', label: 'a.ts' }), 'src/a.ts')
    for (const [raw, exp] of [
      ['src/app.ts', { path: 'src/app.ts' }],
      ['src/app.ts#L12', { path: 'src/app.ts', startLine: 12 }],
      ['src/app.ts#L12-L24', { path: 'src/app.ts', startLine: 12, endLine: 24 }],
      ['src/app.ts#l5-9', { path: 'src/app.ts', startLine: 5, endLine: 9 }],
      ['src/app.ts#L20-L10', { path: 'src/app.ts', startLine: 20 }],
      ['   ', null], ['#L10', null],
    ] as const) assert.deepEqual(parseWorkspaceReferenceTarget(raw), exp)
  })

  test('resolveContextReferenceAction enforces catalog & panel availability for plugins, roles, and swarm', () => {
    const plugin: PluginSummary = { id: 'builtin:example', name: 'Example', enabled: true, hooks: [], actions: [], tools: [] }
    const ui = groupUiContributions([{ pluginId: plugin.id, surface: 'workbench.panel', spec: { id: 'details', label: 'Details', icon: 'file-text', client: { module: 'client.tsx', export: 'Details' } } }])
    const panel = { provider: plugin.id, id: 'a', target: `plugin:${plugin.id}/details` }
    const center = { ...panel, target: `plugins:${plugin.id}` }
    assert.deepEqual(resolveContextReferenceAction(panel, undefined, ui), { kind: 'workbench', target: panel.target, availability: 'pending' })
    assert.deepEqual(resolveContextReferenceAction(panel, [], ui), { kind: 'workbench', target: panel.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(panel, [{ ...plugin, enabled: false }], ui), { kind: 'workbench', target: panel.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(panel, [plugin], groupUiContributions([])), { kind: 'workbench', target: panel.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(panel, [plugin], ui), { kind: 'workbench', target: panel.target, availability: 'available' })
    assert.deepEqual(resolveContextReferenceAction(center, [], ui), { kind: 'target', target: center.target, availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction(center, [plugin], ui), { kind: 'target', target: center.target, availability: 'available' })

    assert.deepEqual(resolveContextReferenceAction({ provider: 'builtin:mentions', id: 'profile:reviewer', target: 'agent:reviewer' }), { kind: 'target', target: 'agent:reviewer', availability: 'available' })
    assert.deepEqual(resolveContextReferenceAction({ provider: 'builtin:swarm', id: 'member:coder', target: 'conversation:42' }), { kind: 'target', target: 'conversation:42', availability: 'available' })

    const swarmUi = groupUiContributions([{ pluginId: 'builtin:swarm', surface: 'workbench.panel', spec: { id: 'groups', label: 'Swarm Groups', client: { module: 'workbench.tsx', export: 'SwarmWorkbenchPanel' } } }])
    assert.deepEqual(resolveContextReferenceAction({ provider: 'builtin:swarm', id: 'member:all', target: 'plugin:builtin:swarm/groups' }, [{ id: 'builtin:swarm', name: 'Swarm', enabled: true, status: 'active' } as PluginSummary], swarmUi), { kind: 'workbench', target: 'plugin:builtin:swarm/groups', availability: 'available' })
    assert.deepEqual(resolveContextReferenceAction({ provider: 'builtin:swarm', id: 'member:all', target: 'plugin:builtin:swarm/groups' }, [{ id: 'builtin:swarm', name: 'Swarm', enabled: false, status: 'disabled' } as PluginSummary], swarmUi), { kind: 'workbench', target: 'plugin:builtin:swarm/groups', availability: 'unavailable' })
  })

  test('grouped @ completion validation, preview caps, category matching, and timeline/outline propagation', () => {
    const valid = validateCompletionItem({
      id: 'README.md', label: 'README.md', insertText: '', hint: 'README.md', icon: 'file-text',
      reference: { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'README.md', label: 'README.md', hint: 'README.md', icon: 'file-text' },
    })
    assert.equal(valid?.reference?.provider, CORE_WORKSPACE_REF_PROVIDER)
    assert.equal(validateCompletionItem({ id: 'bad', label: 'Bad', insertText: '', reference: { provider: '', id: 'bad', label: 'Bad' } }), null)

    const makeItems = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, label: `${prefix} ${i}`, insertText: `${prefix}-${i} ` }))
    const merged = mergeCompletionItems([
      { pluginId: 'plugin:a', specId: 'roles', groupLabel: 'Role Mentions', icon: 'bot', items: makeItems('role', 8) },
      { pluginId: 'plugin:b', specId: 'docs', groupLabel: 'Docs', icon: 'book-open', items: makeItems('doc', 20) },
      { pluginId: 'plugin:a', specId: 'files', groupLabel: 'Workspace Files', icon: 'file-code', items: makeItems('file', 30) },
      { pluginId: 'plugin:c', specId: 'convs', groupLabel: 'Conversations', icon: 'message-square', items: makeItems('conv', 12) },
    ])
    assert.deepEqual(merged.groups.map((g) => g.label), ['Role Mentions', 'Docs', 'Workspace Files', 'Conversations'])
    assert.deepEqual(merged.groups.map((g) => g.totalCount), [8, 20, 30, 12])

    const cross = selectVisibleCompletionGroups(merged.groups, { locked: false })
    assert.deepEqual(cross.groups.map((g) => g.items.length), [COMPLETION_GROUP_PREVIEW_LIMIT, COMPLETION_GROUP_PREVIEW_LIMIT, COMPLETION_GROUP_PREVIEW_LIMIT, COMPLETION_GROUP_PREVIEW_LIMIT])
    assert.ok(cross.items.length === 4 * COMPLETION_GROUP_PREVIEW_LIMIT)

    const single = mergeCompletionItems([{ pluginId: 'plugin:a', specId: 'files', groupLabel: 'Workspace Files', items: makeItems('file', 60) }])
    assert.ok(selectVisibleCompletionGroups(single.groups, { locked: false }).items.length === COMPLETION_VISIBLE_LIMIT && selectVisibleCompletionGroups(single.groups, { locked: true }).items.length === COMPLETION_VISIBLE_LIMIT)

    const categories = buildCompletionCategories([
      { pluginId: 'builtin:mentions', spec: { id: 'workspace-files', label: { en: 'Workspace Files', 'zh-CN': '工作区文件' }, icon: 'file-code', trigger: '@', source: { kind: 'action', actionId: 'list_workspace_files' } } },
      { pluginId: 'builtin:notes', spec: { id: 'note-references', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open', trigger: '@', source: { kind: 'action', actionId: 'complete_notes' } } },
    ], 'zh-CN')
    assert.deepEqual(categories.map((c) => [c.key, c.label, c.icon]), [['builtin:mentions/workspace-files', '工作区文件', 'file-code'], ['builtin:notes/note-references', '笔记库', 'book-open']])
    assert.deepEqual(matchCompletionCategories(categories, '文件').map((c) => c.specId), ['workspace-files'])
    assert.deepEqual(matchCompletionCategories(categories, 'file').map((c) => c.specId), ['workspace-files'])
    assert.deepEqual(matchCompletionCategories(categories, '@note').map((c) => c.specId), ['note-references'])
    assert.deepEqual(matchCompletionCategories(categories, ''), [])

    // Timeline & outline reference propagation
    const ref: ContextReference = { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'docs/plan.md#L1-L20', label: 'plan.md', hint: 'docs/plan.md', icon: 'file-text' }
    assert.deepEqual(parseHelmxInputData({ id: 'in-1', text: '', origin: 'human', references: [ref, { provider: '', id: 'bad', label: 'bad' }] })?.references, [ref])

    const entries: ConversationEntry[] = [{ id: 10, kind: 'helmx.input', data: { id: 'in-1', text: '', origin: 'human', references: [ref] }, createdAt: 1000 }]
    const items = buildTimelineItems(entries, {
      live: { conversationId: 1, text: '', updatedAt: 2000, queuedInputs: [{ id: 'in-2', submissionId: 2, text: 'check queued', origin: 'human', mode: 'followUp', createdAt: 2000, references: [ref] }], tools: [] },
    })
    assert.equal(items.length, 2)
    assert.deepEqual(items[0]?.kind === 'human' ? items[0].references : undefined, [ref])
    assert.deepEqual(items[1]?.kind === 'human' ? items[1].references : undefined, [ref])
    assert.deepEqual(lastEditableHumanInput(entries), { text: '', entryId: 10, references: [ref] })
    const outline = buildConversationOutline(items, {}, enT)
    assert.equal(outline[0]?.kind === 'human' ? outline[0].label : '', 'plan.md')
  })
})
