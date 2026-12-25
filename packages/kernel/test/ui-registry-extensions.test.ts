/**
 * Boundary tests for UiRegistry extension validation: `markdown.codeBlock`, finite `priority`/`order`,
 * `commandPalette` slash/reserved/duplicates/tracks, `sidebar.item` badge prototype safety,
 * `assertCrossPluginUnique` (slashes, Mod/Ctrl & scoped shortcuts), inactive probes, and clear/remove.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { UiRegistry } from '../src/plugins/ui-registry.js'
import { throwsCode } from './helpers/plugin-fixture.js'

const CLIENT_ROOT = '/tmp/helmx-test-client-root'
const makeUi = () => new UiRegistry(createPluginBuildProvider())
const registerCmd = (ui: UiRegistry, pluginId: string, id: string, slash?: string) =>
  ui.registerUi(pluginId, 'commandPalette', { id, title: id, actionId: 'noop', ...(slash !== undefined ? { slash } : {}) })

test('markdown.codeBlock: validates languages shape, rejects duplicates, requires client', () => {
  const ui = makeUi()
  const client = { module: 'index.tsx', export: 'C' }
  ui.registerUi('p1', 'markdown.codeBlock', { id: 'cb1', languages: ['ui', 'json-render'], priority: 5, client }, CLIENT_ROOT)

  for (const spec of [
    { id: 'bad1', languages: [], client },
    { id: 'bad2', languages: ['a', 1], client },
    { id: 'bad3', languages: ['UI'], client },
    { id: 'bad4', languages: ['a', 'a'], client },
    { id: 'bad5', languages: ['a'] },
  ]) {
    throwsCode(() => ui.registerUi('p1', 'markdown.codeBlock', spec), 'invalid_ui_spec')
  }
})

test('priority/order must be finite safe integers', () => {
  const ui = makeUi()
  ui.registerUi('p1', 'sidebar.item', { id: 'ok1', label: 'A', priority: 10, order: -3 })
  ui.registerUi('p1', 'sidebar.item', { id: 'ok2', label: 'B', priority: 0 })

  for (const field of ['priority', 'order']) {
    for (const bad of [1.5, NaN, Infinity, -Infinity, '3', null]) {
      throwsCode(() => ui.registerUi('p1', 'sidebar.item', { id: `bad-${field}`, label: 'B', [field]: bad }), 'invalid_ui_spec')
    }
  }
})

test('commandPalette: slash format, reserved words, intra-plugin duplicates, and triggerability', () => {
  const ui = makeUi()
  registerCmd(ui, 'p1', 'cmd1', 'wf')
  registerCmd(ui, 'p1', 'cmd2')

  for (const bad of ['/wf', 'WF', 'a b', 'a#b', 'x'.repeat(66), 'new', 'clear', 'compact', 'skill:run']) {
    throwsCode(() => registerCmd(ui, 'p1', 'cmd-bad', bad), 'invalid_ui_spec')
  }

  const dup = throwsCode(() => registerCmd(ui, 'p1', 'cmd-dup', 'wf'), 'duplicate_command_slash', 409)
  assert.deepEqual((dup.details as { pluginId: string; slash: string }).slash, 'wf')

  ui.registerUi('p1', 'commandPalette', { id: 'cmd-client', title: 'C', client: { module: 'index.tsx', export: 'X' } }, CLIENT_ROOT)
  for (const spec of [
    { id: 'cmd-empty', title: 'E' },
    { id: 'slash-client-only', title: 'C', slash: 'client-only' },
    ...(['', 5, 'bad.id'] as const).map((actionId) => ({ id: 'bad-action', title: 'A', actionId })),
  ]) {
    throwsCode(() => ui.registerUi('p1', 'commandPalette', spec), 'invalid_ui_spec')
  }
  throwsCode(() => ui.registerUi('p1', 'screen', null), 'invalid_ui_spec')
})

test('sidebar.item conversationGroups validates the directory, display label and screen destination', () => {
  const ui = makeUi()
  const spec = { id: 'teams', label: 'Teams', target: 'screen:p1/teams' }
  const groups = { doc: 'directory', label: { en: 'Team', 'zh-CN': '团队' }, groupParam: 'teamId' }
  ui.registerUi('p1', 'sidebar.item', { ...spec, conversationGroups: groups })
  assert.deepEqual(ui.listUi()[0]!.spec, { ...spec, conversationGroups: groups })
  for (const conversationGroups of [
    null, [], {}, { ...groups, extra: true }, { ...groups, doc: 'bad/name' }, { ...groups, doc: 'constructor' },
    { ...groups, homeParams: { teamId: 'other' } }, { ...groups, homeParams: { constructor: 'bad' } },
    { ...groups, links: [{ label: 'Edit', icon: 'edit', params: { teamId: 'other' } }] }, { ...groups, links: [{ params: {} }] },
    { ...groups, groupParam: '__proto__' }, { ...groups, groupParam: 'id&x' }, { ...groups, label: ' ' },
    { ...groups, label: {} }, { ...groups, label: { en: 'Team', 'zh-CN': '' } }, { ...groups, label: { fr: 'équipe' } },
  ]) throwsCode(() => ui.registerUi('p1', 'sidebar.item', { ...spec, id: 'bad', conversationGroups }), 'invalid_ui_spec')
  for (const target of [undefined, 'conversation:1', 'screen:bad']) {
    throwsCode(() => ui.registerUi('p1', 'sidebar.item', { ...spec, id: 'bad', target, conversationGroups: groups }), 'invalid_ui_spec')
  }
})

test('sidebar.item badge: plain-object shape, unknown keys, unsafe doc-key fields', () => {
  const ui = makeUi()
  ui.registerUi('p1', 'sidebar.item', {
    id: 'ok-full',
    label: 'A',
    badge: { doc: 'task-board', countField: 'attentionCount', toneField: 'badgeTone', dotField: 'hasRunning', summaryField: 'badgeSummary' },
  })
  ui.registerUi('p1', 'sidebar.item', { id: 'ok-min', label: 'B', badge: { doc: 'd', countField: 'c' } })
  ui.registerUi('p1', 'sidebar.item', { id: 'ok-none', label: 'C', docs: ['d1'] })

  const badBadges: unknown[] = [
    null, 'x', 5, [], () => {},
    { doc: 'd', countField: 'c', extra: 1 },
    { countField: 'c' }, { doc: 'd' }, { doc: '', countField: 'c' }, { doc: 'd', countField: '' }, { doc: 'd', countField: 5 },
    JSON.parse('{"doc":"d","countField":"c","__proto__":"x"}'),
    ...['toneField', 'dotField', 'summaryField'].flatMap((f) => ['', null, 7].map((v) => ({ doc: 'd', countField: 'c', [f]: v }))),
    ...['doc', 'countField', 'toneField', 'dotField', 'summaryField'].flatMap((f) =>
      ['__proto__', 'constructor', 'prototype'].map((u) => ({ doc: 'd', countField: 'c', [f]: u })),
    ),
  ]
  for (const badge of badBadges) {
    throwsCode(() => ui.registerUi('p1', 'sidebar.item', { id: 'bad-badge', label: 'B', badge }), 'invalid_ui_spec')
  }
})

test('assertCrossPluginUnique: checks across active+pending while excluding self (slashes & shortcuts)', () => {
  const ui = makeUi()
  registerCmd(ui, 'a', 'cmd', 'wf')
  registerCmd(ui, 'b', 'cmd', 'wf')
  registerCmd(ui, 'c', 'cmd', 'other')
  ui.assertCrossPluginUnique('c', ['a', 'c'])
  throwsCode(() => ui.assertCrossPluginUnique('b', ['a', 'c']), 'duplicate_command_slash')

  // Self inclusion in active set and empty pending plugin both pass.
  const ui2 = makeUi()
  registerCmd(ui2, 'a', 'cmd', 'wf')
  ui2.assertCrossPluginUnique('a', ['a'])
  makeUi().assertCrossPluginUnique('empty', ['a', 'b'])

  // Cross-plugin shortcut collisions treat Mod and Ctrl equivalently.
  const ui4 = makeUi()
  ui4.registerUi('a', 'commandPalette', { id: 'cmd-a', title: 'A', shortcut: 'Ctrl+P', actionId: 'noop' })
  ui4.registerUi('b', 'commandPalette', { id: 'cmd-b', title: 'B', shortcut: 'Mod+P', actionId: 'noop' })
  ui4.registerUi('c', 'commandPalette', { id: 'cmd-c', title: 'C', shortcut: 'Ctrl+.', actionId: 'noop' })
  ui4.assertCrossPluginUnique('c', ['a', 'c'])
  throwsCode(() => ui4.assertCrossPluginUnique('b', ['a', 'b']), 'duplicate_command_shortcut')

  // Disjoint scoped screens do not collide; intersecting qualified screen or global chord does.
  const ui5 = makeUi()
  ui5.registerUi('notes', 'commandPalette', { id: 'new-note', title: 'New', shortcut: 'N', screenIds: ['library'], actionId: 'noop' })
  ui5.registerUi('workflow', 'commandPalette', { id: 'new-wf', title: 'New WF', shortcut: 'N', screenIds: ['library'], actionId: 'noop' })
  ui5.registerUi('kanban', 'commandPalette', { id: 'new-card', title: 'New Card', shortcut: 'N', screenIds: ['board'], actionId: 'noop' })
  ui5.assertCrossPluginUnique('workflow', ['notes', 'workflow', 'kanban'])
  ui5.assertCrossPluginUnique('kanban', ['notes', 'workflow', 'kanban'])
  ui5.registerUi('ext', 'commandPalette', { id: 'ext-n', title: 'Ext', shortcut: 'n', screenIds: ['notes/library'], actionId: 'noop' })
  throwsCode(() => ui5.assertCrossPluginUnique('ext', ['notes', 'ext']), 'duplicate_command_shortcut')

  const ui6 = makeUi()
  ui6.registerUi('global-p', 'commandPalette', { id: 'g', title: 'G', shortcut: 'Mod+P', actionId: 'noop' })
  ui6.registerUi('scoped-p', 'commandPalette', { id: 's', title: 'S', shortcut: 'Ctrl+P', screenIds: ['library'], actionId: 'noop' })
  throwsCode(() => ui6.assertCrossPluginUnique('scoped-p', ['global-p', 'scoped-p']), 'duplicate_command_shortcut')
})

test('inactive probe reserves no global names, and clear/remove releases registered declarations', () => {
  const ui = makeUi()
  registerCmd(ui, 'probe', 'cmd', 'wf')
  ui.assertCrossPluginUnique('b', ['b'])
  registerCmd(ui, 'b', 'cmd', 'wf')
  throwsCode(() => ui.assertCrossPluginUnique('probe', ['b', 'probe']), 'duplicate_command_slash')
  throwsCode(() => ui.registerUi('b', 'commandPalette', { id: 'cmd2', title: 'C', slash: 'wf', actionId: 'x' }), 'duplicate_command_slash')

  // clear/remove release registered names and specs cleanly.
  const ui2 = makeUi()
  registerCmd(ui2, 'a', 'cmd', 'wf')
  ui2.registerUi('a', 'sidebar.item', { id: 's1', label: 'S', docs: ['d1'] })
  ui2.clear('a')
  assert.equal(ui2.getUiByPlugin('a').length, 0)
  registerCmd(ui2, 'b', 'cmd', 'wf')
  ui2.assertCrossPluginUnique('b', ['b'])
  ui2.removePlugin('b')
  assert.equal(ui2.listUi(['b']).length, 0)
  ui2.assertCrossPluginUnique('b', ['b'])
})
