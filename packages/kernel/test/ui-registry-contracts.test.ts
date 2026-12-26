/**
 * Registration, boundary validation, display copy (`LocalizedText`), and PluginHost lifecycle tests
 * for UI contracts (`composer.completer`, `plugin.slot`, and same/cross-plugin completer action checks).
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { KNOWN_PLUGIN_UI_SURFACES, OVERVIEW_CARD_META_SLOT, PLUGIN_UI_METHOD_NAMES, UI_SURFACES, type PluginActionSpec, type PluginDefinition, type UiSurfaceName } from '@helmx/protocol'
import { UiRegistry } from '../src/plugins/ui-registry.js'
import { MemorySessionDocStore, makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'

const noopAction = (id: string, extra: Partial<PluginActionSpec<unknown, unknown>> = {}): PluginActionSpec<unknown, unknown> => ({
  id, description: id, inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', additionalProperties: false }, handler: () => ({}), ...extra,
})

test('composer.completer & plugin.slot: valid sources/targets pass; disallowed client, prototype keys, and builder/path escapes reject', () => {
  const ui = new UiRegistry(createPluginBuildProvider())
  for (const [id, source] of [
    ['a1', { kind: 'action', actionId: 'complete' }],
    ['a2', { kind: 'action', actionId: 'complete', actionPluginId: 'other' }],
    ['d1', { kind: 'doc', name: 'items', itemsField: 'entries' }],
    ['s1', { kind: 'sessionDoc', name: 'ctx', itemsField: 'list' }],
  ] as const) {
    ui.registerUi('p1', 'composer.completer', { id, label: id, trigger: '@', source })
  }
  ui.registerUi('p1', 'plugin.slot', { id: 'slot-ok', target: 'owner/panel', client: { module: 'slot.tsx', export: 'SlotPanel' } }, '/tmp/client-root')
  assert.equal(ui.listUi().length, 5)

  for (const [surface, spec, root, code] of [
    ['composer.completer', { id: 'bad-trigger', label: 'L', trigger: '?', source: { kind: 'action', actionId: 'complete' } }, undefined, 'invalid_ui_spec'],
    ['composer.completer', { id: 'bad-label', trigger: '@', source: { kind: 'action', actionId: 'x' } }, undefined, 'invalid_ui_spec'],
    ['composer.completer', { id: 'bad-client', label: 'x', trigger: '@', source: { kind: 'action', actionId: 'x' }, client: { module: 'x.tsx', export: 'X' } }, undefined, 'invalid_ui_spec'],
    ['composer.completer', { id: 'bad-proto', label: 'x', trigger: '@', source: { kind: 'doc', name: 'items', itemsField: '__proto__' } }, undefined, 'invalid_ui_spec'],
    ['plugin.slot', { id: 'no-client', target: 'owner/panel' }, '/tmp/client-root', 'invalid_ui_spec'],
    ['plugin.slot', { id: 'no-root', target: 'owner/panel', client: { module: 'slot.tsx', export: 'SlotPanel' } }, undefined, 'invalid_ui_spec'],
    ['plugin.slot', { id: 'escape', target: 'owner/panel', client: { module: '../escape.tsx', export: 'SlotPanel' } }, '/tmp/client-root', 'invalid_client_module'],
  ] as ReadonlyArray<readonly [UiSurfaceName, Record<string, unknown>, string | undefined, string]>) {
    throwsCode(() => ui.registerUi('p1', surface, spec, root), code)
  }
  throwsCode(
    () => new UiRegistry().registerUi('p1', 'plugin.slot', { id: 'no-builder', target: 'owner/panel', client: { module: 'slot.tsx', export: 'SlotPanel' } }, '/tmp/client-root'),
    'unsupported_client_build',
  )
})

test('trackingDoc is a safe doc name scoped to the overview card metadata slot', () => {
  const ui = new UiRegistry(createPluginBuildProvider())
  const spec = { id: 'badge', target: OVERVIEW_CARD_META_SLOT, client: { module: 'index.tsx', export: 'Badge' } }
  const register = (trackingDoc: unknown, target: string = spec.target) =>
    ui.registerUi('p1', 'plugin.slot', { ...spec, target, trackingDoc }, process.cwd())
  for (const doc of [null, 1, '', 'bad/name', 'constructor', '__proto__']) {
    throwsCode(() => register(doc), 'invalid_ui_spec')
  }
  throwsCode(() => register('index', 'owner/panel'), 'invalid_ui_spec')
  register('tracking-index')
  assert.deepEqual(ui.listUi()[0]!.spec, { ...spec, trackingDoc: 'tracking-index' })
})

test('display copy fields: one registerUi guard covers label/title/description on every surface (maps preserved, blanks rejected)', () => {
  const ui = new UiRegistry(createPluginBuildProvider())
  for (const [surface, spec, root] of [
    ['sidebar.item', { id: 'nav', label: { en: 'Work', 'zh-CN': '工作' }, title: { en: 'Workbench', 'zh-CN': '工作台' } }],
    ['commandPalette', { id: 'cmd', title: { en: 'New', 'zh-CN': '新建' }, description: { en: 'Create', 'zh-CN': '创建' }, actionId: 'new' }],
    ['workbench.panel', { id: 'panel', label: { en: 'Stats', 'zh-CN': '统计' } }],
    ['settings.panel', { id: 'settings', label: { en: 'Settings', 'zh-CN': '设置' } }],
    ['composer.completer', { id: 'at', label: { en: 'Mention', 'zh-CN': '提及' }, trigger: '@', source: { kind: 'action', actionId: 'complete' } }],
    ['timeline.renderer', { id: 'render', title: { en: 'Custom', 'zh-CN': '自定义' } }],
    ['plugin.slot', { id: 'slot', target: 'owner/panel', title: { en: 'Extra', 'zh-CN': '扩展' }, client: { module: 'slot.tsx', export: 'SlotView' } }, '/tmp/client-root'],
  ] as ReadonlyArray<readonly [UiSurfaceName, Record<string, unknown>, string?]>) {
    ui.registerUi('p1', surface, spec, root)
  }
  assert.equal(ui.listUi().length, 7)
  assert.deepEqual((ui.listUi().find((c) => c.surface === 'sidebar.item')!.spec as { label: unknown }).label, { en: 'Work', 'zh-CN': '工作' })
  assert.deepEqual((ui.listUi().find((c) => c.surface === 'commandPalette')!.spec as { description: unknown }).description, { en: 'Create', 'zh-CN': '创建' })

  const badCopy: readonly unknown[] = ['', '   ', 42, true, null, [], { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: '' }, { en: 'Hi', 'zh-CN': ' ' }]
  for (const [surface, field, baseSpec] of [
    ['sidebar.item', 'label', { id: 'bad' }], ['screen', 'label', { id: 'bad' }], ['settings.panel', 'label', { id: 'bad' }],
    ['workbench.panel', 'label', { id: 'bad' }], ['timeline.renderer', 'label', { id: 'bad' }], ['timeline.renderer', 'title', { id: 'bad' }],
    ['sidebar.item', 'title', { id: 'bad' }], ['commandPalette', 'description', { id: 'bad', actionId: 'new' }], ['workbench.panel', 'description', { id: 'bad', label: 'ok' }],
  ] as ReadonlyArray<readonly [UiSurfaceName, 'label' | 'title' | 'description', Record<string, unknown>]>) {
    const msg = `ui.${UI_SURFACES[surface].method}  ${field} must be display copy`
    for (const value of badCopy) throwsCode(() => ui.registerUi('p1', surface, { ...baseSpec, [field]: value }), 'invalid_ui_spec', undefined, msg)
  }
})

test('host: contributions survive disable/enable, ctx.ui matches UI_SURFACES, and completer action validation works', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-ui-contracts-', sessionDocs: new MemorySessionDocStore() })
  const ctxUiMethods = new Set<string>()
  await host.register(makeTestPlugin('test:contracts', (ctx) => {
    for (const m of Object.keys(ctx.ui)) ctxUiMethods.add(m)
    ctx.doc('items', { entries: [] }, { public: true })
    ctx.sessionDoc('ctx-items', { list: [] }, { public: true })
    ctx.action(noopAction('complete', { idempotent: true }))
    ctx.ui.composerCompleter({ id: 'at-mentions', label: 'Mention', trigger: '@', source: { kind: 'action', actionId: 'complete' } })
    ctx.ui.composerCompleter({ id: 'hash-docs', label: 'Documents', trigger: '#', source: { kind: 'doc', name: 'items', itemsField: 'entries' } })
    ctx.ui.composerCompleter({ id: 'colon-session', label: 'Context', trigger: ':', source: { kind: 'sessionDoc', name: 'ctx-items', itemsField: 'list' } })
  }))
  assert.deepEqual(host.listUi().map((c) => c.surface), ['composer.completer', 'composer.completer', 'composer.completer'])
  await host.disable('test:contracts')
  assert.equal(host.listUi().length, 0)
  await host.enable('test:contracts')
  assert.equal(host.listUi().length, 3)

  assert.deepEqual([...ctxUiMethods].sort(), [...PLUGIN_UI_METHOD_NAMES].sort())
  assert.equal(new Set(PLUGIN_UI_METHOD_NAMES).size, KNOWN_PLUGIN_UI_SURFACES.length)
  assert.equal(PLUGIN_UI_METHOD_NAMES.length, 10)
  for (const m of ['markdownCodeBlock', 'composerCompleter', 'slot'] as const) assert.ok(PLUGIN_UI_METHOD_NAMES.includes(m))
  assert.equal(UI_SURFACES['commandPalette'].method, 'command')
  assert.equal(UI_SURFACES['plugin.slot'].phase, 'early')
  await host.disable('test:contracts')

  // Completer action validation: same-plugin, cross-plugin, and purpose: 'workspace-files'
  const makeCompleter = (id: string, actionId: string, actionPluginId?: string): PluginDefinition =>
    makeTestPlugin(id, (ctx) => {
      ctx.ui.composerCompleter({ id: 'c1', label: 'c', trigger: '@', source: { kind: 'action', actionId, ...(actionPluginId !== undefined ? { actionPluginId } : {}) } })
    })

  await rejectsCode(() => host.register(makeCompleter('test:missing-action', 'nope')), 'invalid_ui_spec')
  assert.equal(host.listUi().length, 0)
  await rejectsCode(() => host.register(makeTestPlugin('test:non-idem', (ctx) => {
    ctx.action(noopAction('mutate'))
    ctx.ui.composerCompleter({ id: 'c1', label: 'c', trigger: '@', source: { kind: 'action', actionId: 'mutate' } })
  })), 'invalid_ui_spec')
  await host.register(makeTestPlugin('test:later-action', (ctx) => {
    ctx.ui.composerCompleter({ id: 'c1', label: 'c', trigger: '@', source: { kind: 'action', actionId: 'complete' } })
    ctx.action(noopAction('complete', { idempotent: true }))
  }))
  assert.equal(host.listUi().length, 1)

  await host.register(makeCompleter('test:consumer', 'complete', 'test:provider'))
  assert.equal(host.listUi().length, 2)
  await host.register(makeTestPlugin('test:provider', (ctx) => { ctx.action(noopAction('complete', { idempotent: false })) }))
  assert.notEqual(host.listActions().find((a) => a.pluginId === 'test:provider' && a.id === 'complete')!.idempotent, true)
  await host.register(makeCompleter('test:consumer2', 'complete', 'test:provider'), { enabled: false })
  await rejectsCode(() => host.enable('test:consumer2'), 'invalid_ui_spec')

  await host.register(makeTestPlugin('test:provider2', (ctx) => { ctx.action(noopAction('complete', { idempotent: true })) }), { enabled: false })
  await host.enable('test:provider2')
  await host.register(makeCompleter('test:consumer3', 'complete', 'test:provider2'), { enabled: false })
  await host.enable('test:consumer3')
  assert.equal(host.listUi().filter((c) => c.pluginId === 'test:consumer3').length, 1)

  await host.register(makeTestPlugin('test:ws-files-ok', (ctx) => {
    ctx.action(noopAction('list_files', { idempotent: true }))
    ctx.ui.composerCompleter({ id: 'ws-files', label: 'Workspace Files', trigger: '@', purpose: 'workspace-files', source: { kind: 'action', actionId: 'list_files' } })
  }))
  assert.equal((host.listUi().find((c) => c.pluginId === 'test:ws-files-ok')?.spec as { purpose?: string } | undefined)?.purpose, 'workspace-files')

  for (const bad of [
    makeTestPlugin('test:ws-files-bad-doc', (ctx) => { ctx.ui.composerCompleter({ id: 'ws-files-doc', label: 'Workspace Files', trigger: '@', purpose: 'workspace-files', source: { kind: 'doc', name: 'files', itemsField: 'items' } }) }),
    makeTestPlugin('test:ws-files-bad-purpose', (ctx) => {
      ctx.action(noopAction('list_files', { idempotent: true }))
      ctx.ui.composerCompleter({ id: 'ws-files-bad', label: 'Workspace Files', trigger: '@', purpose: 'invalid-purpose' as never, source: { kind: 'action', actionId: 'list_files' } })
    }),
  ]) {
    await rejectsCode(() => host.register(bad), 'invalid_ui_spec')
  }
})
