import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary, PluginSummary, Profile } from '@helmx/protocol'
import {
  activeTargetForPanel, resolveComposerShortcutPanel, resolveFocusInputShortcutPlan, resolveFocusedPanel,
} from '../src/lib/panel-focus.js'
import type { ResolvedTarget, RightStageFrame } from '../src/lib/types.js'
import {
  buildShortcutCatalog, ESC_ABORT_WINDOW_MS, findPluginShortcut, formatAltShiftShortcut, formatModShiftShortcut, formatModShortcut,
  hasAnyOpenOverlay, isAltArrowConversationKey, isAltCloseTabKey, isAltShiftActivityKey,
  isAltShiftReopenTabKey, isAltTabStepKey, isApplePlatform, isBareSlashSearchKey, isConversationAbortable,
  isEditableShortcutTarget, isFocusRegionCycleKey, isModModifier, isSemicolonShortcutKey, isSlashShortcutKey,
  resolveAdjacentConversationId, resolveNewTopicTarget, resolveShortcutKeyLower, resolveStandbyShortcut, SIDEBAR_COLLAPSED_STORAGE_KEY,
} from '../src/shell/shortcuts-model.js'

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id, title: `测试会话 ${id}`, profileId: 'assistant', tags: [], ownedBy: 'human', cwd: '/tmp',
  model: 'faux/model', thinkingLevel: '', status: 'idle', stateChangeSeq: 1, completionSeq: 0,
  unread: false, pinned: false, pendingAskCount: 0, createdAt: id, touchedAt: id, updatedAt: id, ...overrides,
})

test('panel-focus: split focus, composer routing, and two-phase Mod+I plan', () => {
  assert.equal(SIDEBAR_COLLAPSED_STORAGE_KEY, 'helmx:sidebar-collapsed')
  assert.equal(ESC_ABORT_WINDOW_MS, 1500)

  const primary: ResolvedTarget = { kind: 'conversation', conversationId: 1 }
  const split: ResolvedTarget = { kind: 'conversation', conversationId: 2 }
  const agentPrimary: ResolvedTarget = { kind: 'agent', profileId: 'assistant' }
  const screenPrimary: ResolvedTarget = { kind: 'screen', pluginId: 'plugin:x', screenId: 'view' }
  const wbFrame: RightStageFrame = { kind: 'workbench', conversationId: 1, tab: 'artifacts' }
  const fileFrame: RightStageFrame = { kind: 'file', conversationId: 1, path: 'src/demo.ts' }
  const artifactFrame: RightStageFrame = { kind: 'artifact', artifactId: 'a1', conversationId: 1 }
  const splitConvChat: RightStageFrame = { kind: 'conversation', conversationId: 2 }
  const splitAgent: RightStageFrame = { kind: 'agent', profileId: 'coder' }
  const splitScreen: RightStageFrame = { kind: 'screen', pluginId: 'plugin:x', screenId: 'view' }

  assert.ok(resolveFocusedPanel('split', false) === 'primary' && resolveFocusedPanel('split', true) === 'split' && resolveFocusedPanel('primary', true) === 'primary')
  assert.deepEqual(activeTargetForPanel(primary, null, 'split', false), primary)
  assert.deepEqual(activeTargetForPanel(primary, split, 'split', true), split)
  assert.deepEqual(activeTargetForPanel(primary, null, 'split', true), primary)
  assert.deepEqual(activeTargetForPanel(primary, split, 'primary', true), primary)

  const base: Parameters<typeof resolveComposerShortcutPanel>[0] = { panel: 'primary', primaryTarget: primary, rightOpen: false, overlayRightOpen: false, rightMaximized: false, activeRight: undefined }
  assert.equal(resolveComposerShortcutPanel(base), 'primary')
  assert.equal(resolveComposerShortcutPanel({ ...base, primaryTarget: screenPrimary }), null)

  for (const frame of [wbFrame, fileFrame, artifactFrame]) {
    const r = { ...base, panel: 'split' as const, rightOpen: true, activeRight: frame }
    assert.equal(resolveComposerShortcutPanel(r), 'primary')
    assert.equal(resolveComposerShortcutPanel({ ...r, primaryTarget: agentPrimary }), 'primary')
    assert.equal(resolveComposerShortcutPanel({ ...r, rightMaximized: true }), null)
    assert.equal(resolveComposerShortcutPanel({ ...r, overlayRightOpen: true }), null)
  }

  const composerCases: Array<[Partial<typeof base>, 'primary' | 'split' | null]> = [
    [{ panel: 'split', rightOpen: true, activeRight: splitConvChat }, 'split'],
    [{ panel: 'split', rightOpen: true, activeRight: splitAgent }, 'split'],
    [{ panel: 'split', rightOpen: true, activeRight: splitScreen }, null],
    [{ panel: 'primary', rightOpen: true, overlayRightOpen: true, activeRight: splitConvChat }, 'split'],
    [{ panel: 'primary', primaryTarget: screenPrimary, rightOpen: true, activeRight: wbFrame }, null],
  ]
  for (const [override, expected] of composerCases) assert.equal(resolveComposerShortcutPanel({ ...base, ...override }), expected)

  const planCases: Array<[Partial<typeof base>, { claimablePanel: 'primary' | 'split' | null; composerPanel: 'primary' | 'split' | null }]> = [
    [{ primaryTarget: screenPrimary }, { claimablePanel: 'primary', composerPanel: null }],
    [{ panel: 'split', rightOpen: true, activeRight: splitScreen }, { claimablePanel: 'split', composerPanel: null }],
    [{ panel: 'split', rightOpen: true, activeRight: wbFrame }, { claimablePanel: 'split', composerPanel: 'primary' }],
    [{ rightOpen: true, rightMaximized: true, activeRight: wbFrame }, { claimablePanel: 'split', composerPanel: null }],
    [{ rightOpen: true, overlayRightOpen: true, activeRight: wbFrame }, { claimablePanel: 'split', composerPanel: null }],
    [{ rightOpen: true, activeRight: wbFrame }, { claimablePanel: null, composerPanel: 'primary' }],
  ]
  for (const [override, expected] of planCases) assert.deepEqual(resolveFocusInputShortcutPlan({ ...base, ...override }), expected)
})

test('key matchers, platform modifiers, conversation navigation, and new-topic resolution', () => {
  assert.ok(!isConversationAbortable(undefined) && !isConversationAbortable(makeConv(1, { status: 'idle' })) && isConversationAbortable(makeConv(2, { status: 'working' })))
  assert.ok(!formatModShortcut('K').includes('/') && formatModShortcut('B').endsWith('B') && formatModShortcut('/').endsWith('/') && formatModShortcut('Enter').endsWith('Enter'))
  assert.equal(formatModShiftShortcut('O'), isApplePlatform() ? '⌘⇧O' : 'Ctrl+Shift+O')
  assert.equal(formatAltShiftShortcut('T'), isApplePlatform() ? '⌥⇧T' : 'Alt+Shift+T')

  // Platform Mod matching
  for (const [ev, apple, expected] of [
    [{ key: 'k', metaKey: true }, true, true], [{ key: 'k', ctrlKey: true }, true, false],
    [{ key: 'k', metaKey: true, ctrlKey: true }, true, false], [{ key: 'k', ctrlKey: true }, false, true],
    [{ key: 'k', metaKey: true }, false, false], [{ key: 'k', ctrlKey: true, metaKey: true }, false, false],
  ] as const) assert.equal(isModModifier(ev, apple), expected)

  // Host navigation matchers
  for (const [ev, expected] of [
    [{ key: 'F6' }, 1], [{ key: 'F6', shiftKey: true }, -1], [{ key: 'F6', ctrlKey: true }, null], [{ key: 'F6', isComposing: true }, null],
  ] as const) assert.equal(isFocusRegionCycleKey(ev), expected)
  for (const [ev, expected] of [
    [{ key: '[', code: 'BracketLeft', altKey: true }, -1], [{ key: '“', code: 'BracketLeft', altKey: true }, -1],
    [{ key: ']', code: 'BracketRight', altKey: true }, 1], [{ key: '‘', code: 'BracketRight', altKey: true }, 1],
    [{ key: '[', code: 'BracketLeft', altKey: true, shiftKey: true }, null],
  ] as const) assert.equal(isAltTabStepKey(ev), expected)
  for (const [ev, expected] of [
    [{ key: 'T', code: 'KeyT', altKey: true, shiftKey: true }, true], [{ key: 'ˇ', code: 'KeyT', altKey: true, shiftKey: true }, true],
    [{ key: 't', code: 'KeyT', altKey: true }, false],
  ] as const) assert.equal(isAltShiftReopenTabKey(ev), expected)
  for (const [ev, expected] of [
    [{ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }, true], [{ key: 'Å', code: 'KeyA', altKey: true, shiftKey: true }, true],
    [{ key: 'a', code: 'KeyA', altKey: true }, false], [{ key: 'A', code: 'KeyA', altKey: true, shiftKey: true, ctrlKey: true }, false],
  ] as const) assert.equal(isAltShiftActivityKey(ev), expected)
  assert.ok(isBareSlashSearchKey({ key: '/', code: 'Slash' }) && !isBareSlashSearchKey({ key: '/', code: 'Slash', ctrlKey: true }) && !isBareSlashSearchKey({ key: 'Process', code: 'Slash', keyCode: 229 }))

  for (const [ev, opts, expected] of [
    [{ key: '/' }, undefined, true], [{ key: '、', code: 'Slash' }, undefined, true],
    [{ key: 'Process', code: 'Slash', keyCode: 229 }, undefined, true], [{ key: '/', isComposing: true }, undefined, false],
    [{ key: '、', code: 'Slash', keyCode: 229 }, { blockProcessKeyCode: true }, false], [{ key: 'k', code: 'KeyK' }, undefined, false],
  ] as const) assert.equal(isSlashShortcutKey(ev, opts), expected)
  for (const [ev, opts, expected] of [
    [{ key: ';' }, undefined, true], [{ key: '；', code: 'Semicolon' }, undefined, true], [{ key: '；' }, undefined, true],
    [{ key: 'Process', code: 'Semicolon', keyCode: 229 }, undefined, true], [{ key: ';', isComposing: true }, undefined, false],
    [{ key: '；', code: 'Semicolon', keyCode: 229 }, { blockProcessKeyCode: true }, false], [{ key: '.', code: 'Period' }, undefined, false],
  ] as const) assert.equal(isSemicolonShortcutKey(ev, opts), expected)

  assert.ok(resolveShortcutKeyLower({ key: 'Process', code: 'KeyI', keyCode: 229 }) === 'i' && resolveShortcutKeyLower({ key: 'a', code: 'KeyQ' }) === 'a')

  // Alt+Arrow & Alt+W
  for (const [ids, cur, dir, exp] of [
    [[], 7, 1, null], [[49, 43, 37], 43, 1, 37], [[49, 43, 37], 43, -1, 49],
    [[49, 43, 37], 49, -1, null], [[49, 43, 37], 37, 1, null], [[49, 43, 37], undefined, 1, 49], [[49, 43, 37], 999, -1, 37],
  ] as const) assert.equal(resolveAdjacentConversationId([...ids], cur, dir), exp)
  for (const [ev, exp] of [
    [{ key: 'w', altKey: true }, true], [{ key: 'W', altKey: true }, true], [{ key: '∑', code: 'KeyW', altKey: true }, true],
    [{ key: 'w', ctrlKey: true }, false], [{ key: 'w', metaKey: true }, false],
    [{ key: 'w', altKey: true, shiftKey: true }, false], [{ key: 'w', altKey: true, isComposing: true }, false],
  ] as const) assert.equal(isAltCloseTabKey(ev), exp)
  for (const [ev, exp] of [
    [{ key: 'ArrowDown', altKey: true }, 'ArrowDown'], [{ key: 'ArrowUp', altKey: true, shiftKey: false }, 'ArrowUp'],
    [{ key: 'ArrowUp', altKey: true, ctrlKey: true }, null], [{ key: 'ArrowUp', altKey: true, isComposing: true }, null],
    [{ key: 'ArrowUp' }, null], [{ key: 'ArrowLeft', altKey: true }, null],
  ] as const) assert.equal(isAltArrowConversationKey(ev), exp)

  // resolveNewTopicTarget + overlays + multiple profiles
  const profiles: Profile[] = [
    { id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' },
    { id: 'managed-disabled', name: 'Managed', managedByPlugin: 'ext:off' },
  ]
  const plugins: PluginSummary[] = [{ id: 'ext:off', name: 'Off', version: '1.0.0', enabled: false, hooks: [], actions: [], tools: [] }]
  const conversations: ConversationSummary[] = [
    makeConv(10, { profileId: 'coder', nodeId: 'remote-box', cwd: '/srv/app', updatedAt: 500 }),
    makeConv(11, { profileId: 'assistant', nodeId: 'local', cwd: '', updatedAt: 200 }),
    makeConv(12, { profileId: 'coder', ownedBy: 'helmx', nodeId: 'remote-box', cwd: '/srv/auto', updatedAt: 900 }),
    makeConv(13, { profileId: 'managed-disabled', ownedBy: 'human', cwd: '/srv/disabled', updatedAt: 300 }),
  ]
  const catalog = { conversations, profiles, plugins, locale: 'en' as const }
  for (const profileId of [undefined, 'missing', 'managed-disabled']) {
    assert.deepEqual(resolveNewTopicTarget(catalog, profileId), { kind: 'agent', profileId: 'assistant' })
  }
  assert.deepEqual(resolveNewTopicTarget(catalog, 'coder'), { kind: 'agent', profileId: 'coder' })
  assert.deepEqual(resolveNewTopicTarget({ ...catalog, profiles: [] }, 'coder'), { kind: 'profiles' })

  assert.ok(!isEditableShortcutTarget(null) && hasAnyOpenOverlay({ kind: 'command-palette' }, false) && hasAnyOpenOverlay(null, true) && !hasAnyOpenOverlay(null, false))
  assert.equal(resolveStandbyShortcut('assistant', profiles, plugins), 'toggle-profile-picker')
  assert.equal(resolveStandbyShortcut('assistant', [profiles[0]!, profiles[2]!], plugins), 'focus-composer')
  assert.equal(resolveStandbyShortcut('managed-disabled', profiles, plugins), null)
  assert.equal(resolveStandbyShortcut('missing', profiles, plugins), null)
})

test('plugin shortcuts keep the first match within the active surface, plugin and screen', () => {
  const target = { kind: 'screen', pluginId: 'notes', screenId: 'library' } as const
  const spec = { id: 'new-note', title: 'New note', shortcut: 'N', screenIds: ['library'] }
  const commands: Parameters<typeof findPluginShortcut>[0] = [
    { pluginId: 'other', spec },
    { pluginId: 'notes', spec: { ...spec, id: 'archive', screenIds: ['archive'] } },
    { pluginId: 'notes', spec: { ...spec, id: 'conversation', surfaces: ['conversation'] } },
    { pluginId: 'notes', spec },
    { pluginId: 'notes', spec: { ...spec, id: 'later' } },
  ]
  const key = { key: 'n', code: 'KeyN' }
  assert.equal(findPluginShortcut(commands, key, target, false), commands[3])
  assert.equal(findPluginShortcut(commands, key, target, true), undefined)
  assert.equal(findPluginShortcut(commands, { ...key, keyCode: 229 }, target, false), undefined)
  assert.equal(findPluginShortcut(commands, key, { kind: 'overview' }, false), undefined)
})

test('buildShortcutCatalog: i18n, plugin commands, screen-scoped section, and completer triggers', () => {
  const expectedNavIds = [
    'nav:command-palette', 'nav:cycle-focus-region', 'nav:focus-search', 'nav:adjacent-conversation',
    'nav:switch-tab', 'nav:new-topic', 'nav:close-tab', 'nav:reopen-tab', 'nav:exit-right-panel',
    'nav:toggle-sidebar', 'nav:toggle-activity', 'nav:open-shortcuts',
  ]
  const notesCmd = {
    pluginId: 'ext:notes',
    spec: { id: 'new-note', title: { en: 'New Note', 'zh-CN': '新建笔记' }, shortcut: 'N', screenIds: ['library'], target: 'command:new-note' },
  }
  const catalogWithPlugin = buildShortcutCatalog({
    pluginCommands: [
      { pluginId: 'ext:alpha', spec: { id: 'toggle-alpha', title: { en: 'Toggle Alpha mode', 'zh-CN': '切换 Alpha 模式' }, shortcut: 'Ctrl+.', scope: { tags: ['restricted-tag'] } } },
      { pluginId: 'ext:beta', spec: { id: 'no-shortcut', title: 'No Shortcut Command' } },
      { pluginId: 'ext:gamma', spec: { id: 'new-terminal', title: { en: 'New Terminal', 'zh-CN': '新建终端' }, shortcut: 'Mod+Alt+T' } },
      notesCmd,
    ],
    locale: 'en',
  })
  assert.deepEqual(catalogWithPlugin.map((s) => s.key), ['navigation', 'conversation', 'composer', 'lists'])
  const navEn = catalogWithPlugin.find((s) => s.key === 'navigation')!.items
  assert.deepEqual(navEn.map((i) => i.id), [...expectedNavIds, 'plugin:ext:gamma/new-terminal'])
  for (const [id, keys] of [
    ['nav:adjacent-conversation', 'Alt+↑ / Alt+↓'], ['nav:switch-tab', 'Alt+[ / Alt+]'], ['nav:close-tab', 'Alt+W'],
    ['nav:reopen-tab', 'Alt+Shift+T'], ['nav:toggle-activity', 'Alt+Shift+A'], ['nav:exit-right-panel', 'Esc'],
  ] as const) assert.equal(navEn.find((i) => i.id === id)?.keys, keys)
  assert.ok(navEn.some((i) => i.keys === 'Ctrl+Alt+T' && i.label === 'New Terminal'))
  assert.ok(!navEn.some((i) => i.id === 'plugin:ext:notes/new-note'))

  const convEn = catalogWithPlugin.find((s) => s.key === 'conversation')!.items
  assert.equal(convEn.find(item => item.id === 'conv:switch-profile')?.keys, 'Ctrl+Shift+;')
  const switchIdx = convEn.findIndex((i) => i.id === 'conv:switch-model')
  assert.ok(switchIdx >= 0)
  assert.deepEqual(convEn.slice(switchIdx, switchIdx + 3).map(({ id, keys }) => [id, keys]), [
    ['conv:switch-model', 'Ctrl+L'], ['conv:switch-next-turn-model', 'Ctrl+Shift+L'], ['conv:toggle-plus-menu', 'Ctrl+;'],
  ])
  assert.equal(convEn[switchIdx + 1]?.label, 'Choose a model for the next turn')
  assert.match(convEn[switchIdx]?.description ?? '', /↑↓.*←→.*Enter/)
  assert.match(convEn[switchIdx + 1]?.description ?? '', /Shift\+click.*Shift\+Enter/)
  assert.equal(convEn[switchIdx + 2]?.label, 'Toggle attachments & actions menu')
  assert.ok(convEn.some((i) => i.id === 'conv:toggle-outline') && convEn.some((i) => i.keys === 'Ctrl+.' && i.label === 'Toggle Alpha mode'))
  assert.ok(!convEn.some((i) => i.keys === 'Ctrl+Alt+T') && !convEn.some((i) => i.label === 'No Shortcut Command'))

  // Screen-scoped plugin command appears in "当前视图" ONLY on matching screen
  const catalogOnNotes = buildShortcutCatalog({
    pluginCommands: [notesCmd], activeTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }, locale: 'zh-CN',
  })
  assert.deepEqual(catalogOnNotes.map((s) => s.key), ['current-view', 'navigation', 'conversation', 'composer', 'lists'])
  assert.equal(catalogOnNotes[0]?.title, '当前视图')
  assert.deepEqual(catalogOnNotes[0]?.items.map((i) => [i.id, i.keys, i.label]), [['plugin:ext:notes/new-note', 'N', '新建笔记']])

  // zh-CN defaults + lists + composer completers
  const catalogZh = buildShortcutCatalog({ pluginCommands: [], locale: 'zh-CN' })
  const navZh = catalogZh.find((s) => s.key === 'navigation')!.items
  assert.deepEqual(navZh.map((i) => i.id), expectedNavIds)
  assert.equal(navZh.find((i) => i.id === 'nav:adjacent-conversation')?.label, '下一条 / 上一条会话')
  assert.equal(navZh.find((i) => i.id === 'nav:close-tab')?.label, '关闭当前标签页')
  const listZh = catalogZh.find((s) => s.key === 'lists')!.items
  assert.deepEqual(listZh.map((i) => i.id), ['lists:skip-to-main', 'lists:arrow-roving', 'lists:row-actions', 'lists:open-split', 'lists:timeline-scroll'])
  assert.equal(listZh[0]?.label, '跳到主内容（首个 Tab 停靠点）')
  const toggleZh = catalogZh.find((s) => s.key === 'conversation')!.items.find((i) => i.id === 'conv:toggle-plus-menu')
  assert.ok(toggleZh?.keys === 'Ctrl+;' && toggleZh?.label === '展开 / 收起附件与操作菜单')

  const hasMentions = (completers?: Parameters<typeof buildShortcutCatalog>[0]['composerCompleters']) =>
    buildShortcutCatalog({ pluginCommands: [], composerCompleters: completers, locale: 'en' })
      .find((s) => s.key === 'composer')!.items.some((i) => i.id === 'composer:mentions')
  assert.equal(buildShortcutCatalog({ pluginCommands: [], locale: 'en' }).find((s) => s.key === 'conversation')!.items.some((i) => i.keys === 'Ctrl+.'), false)
  assert.equal(hasMentions(undefined), false)
  assert.equal(hasMentions([{ pluginId: 'ext:tags', spec: { id: 'tags', label: 'Tags', trigger: '#', source: { kind: 'doc', name: 'tags', itemsField: 'items' } } }]), false)
  assert.equal(hasMentions([{ pluginId: 'builtin:mentions', spec: { id: 'mentions', label: 'Mentions', trigger: '@', source: { kind: 'doc', name: 'catalog', itemsField: 'items' } } }]), true)
})
