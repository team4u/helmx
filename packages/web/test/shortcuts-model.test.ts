/**
 * Pure unit tests for `shortcuts-model` & `panel-focus` (runs in `pure` pool).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary, PluginSummary, Profile } from '@helmx/protocol'
import {
  activeTargetForPanel,
  resolveComposerShortcutPanel,
  resolveFocusInputShortcutPlan,
  resolveFocusedPanel,
} from '../src/lib/panel-focus.js'
import type { ResolvedTarget, RightStageFrame } from '../src/lib/types.js'
import {
  buildShortcutCatalog,
  ESC_ABORT_WINDOW_MS,
  formatAltShiftShortcut,
  formatModShiftShortcut,
  formatModShortcut,
  hasAnyOpenOverlay,
  hasMultipleNewTopicProfiles,
  isAltArrowConversationKey,
  isAltCloseTabKey,
  isAltShiftActivityKey,
  isAltShiftReopenTabKey,
  isAltTabStepKey,
  isApplePlatform,
  isBareSlashSearchKey,
  isConversationAbortable,
  isEditableShortcutTarget,
  isFocusRegionCycleKey,
  isModModifier,
  isSemicolonShortcutKey,
  isSlashShortcutKey,
  resolveAdjacentConversationId,
  resolveNewTopicTarget,
  resolveShortcutKeyLower,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
} from '../src/shell/shortcuts-model.js'

function makeConversation(
  id: number,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    title: `测试会话 ${id}`,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    cwd: '/tmp',
    model: 'faux/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id,
    updatedAt: id,
    ...overrides,
  }
}

test('shortcuts-model pure functions: split focus, status checks, key matchers and catalog contracts', () => {
  assert.equal(SIDEBAR_COLLAPSED_STORAGE_KEY, 'helmx:sidebar-collapsed')
  assert.equal(ESC_ABORT_WINDOW_MS, 1500)

  const primary: ResolvedTarget = { kind: 'conversation', conversationId: 1 }
  const split: ResolvedTarget = { kind: 'conversation', conversationId: 2 }

  assert.equal(resolveFocusedPanel('split', false), 'primary')
  assert.equal(resolveFocusedPanel('split', true), 'split')
  assert.equal(resolveFocusedPanel('primary', true), 'primary')

  assert.deepEqual(activeTargetForPanel(primary, null, 'split', false), primary)
  assert.deepEqual(activeTargetForPanel(primary, split, 'split', true), split)
  assert.deepEqual(activeTargetForPanel(primary, null, 'split', true), primary)
  assert.deepEqual(activeTargetForPanel(primary, split, 'primary', true), primary)

  const agentPrimary: ResolvedTarget = { kind: 'agent', profileId: 'assistant' }
  const screenPrimary: ResolvedTarget = { kind: 'screen', pluginId: 'plugin:x', screenId: 'view' }
  const wbFrame: RightStageFrame = { kind: 'workbench', conversationId: 1, tab: 'artifacts' }
  const fileFrame: RightStageFrame = { kind: 'file', conversationId: 1, path: 'src/demo.ts' }
  const artifactFrame: RightStageFrame = { kind: 'artifact', artifactId: 'a1', conversationId: 1 }
  const splitConvChat: RightStageFrame = { kind: 'conversation', conversationId: 2 }
  const splitAgent: RightStageFrame = { kind: 'agent', profileId: 'coder' }
  const splitScreen: RightStageFrame = { kind: 'screen', pluginId: 'plugin:x', screenId: 'view' }

  assert.equal(
    resolveComposerShortcutPanel({
      panel: 'primary',
      primaryTarget: primary,
      rightOpen: false,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: undefined,
    }),
    'primary',
  )
  assert.equal(
    resolveComposerShortcutPanel({
      panel: 'primary',
      primaryTarget: screenPrimary,
      rightOpen: false,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: undefined,
    }),
    null,
  )
  for (const frame of [wbFrame, fileFrame, artifactFrame]) {
    assert.equal(
      resolveComposerShortcutPanel({
        panel: 'split',
        primaryTarget: primary,
        rightOpen: true,
        overlayRightOpen: false,
        rightMaximized: false,
        activeRight: frame,
      }),
      'primary',
      `split-focused ${frame.kind} must fall back to primary composer`,
    )
    assert.equal(
      resolveComposerShortcutPanel({
        panel: 'split',
        primaryTarget: agentPrimary,
        rightOpen: true,
        overlayRightOpen: false,
        rightMaximized: false,
        activeRight: frame,
      }),
      'primary',
      `split-focused ${frame.kind} must fall back to primary agent standby composer`,
    )
    assert.equal(
      resolveComposerShortcutPanel({
        panel: 'split',
        primaryTarget: primary,
        rightOpen: true,
        overlayRightOpen: false,
        rightMaximized: true,
        activeRight: frame,
      }),
      null,
      `maximized ${frame.kind} must not target inert primary composer`,
    )
    assert.equal(
      resolveComposerShortcutPanel({
        panel: 'split',
        primaryTarget: primary,
        rightOpen: true,
        overlayRightOpen: true,
        rightMaximized: false,
        activeRight: frame,
      }),
      null,
      `narrow overlay ${frame.kind} must not target inert primary composer`,
    )
  }
  assert.equal(
    resolveComposerShortcutPanel({
      panel: 'split',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: splitConvChat,
    }),
    'split',
  )
  assert.equal(
    resolveComposerShortcutPanel({
      panel: 'split',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: splitAgent,
    }),
    'split',
  )
  assert.equal(
    resolveComposerShortcutPanel({
      panel: 'split',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: splitScreen,
    }),
    null,
  )
  assert.equal(
    resolveComposerShortcutPanel({
      panel: 'primary',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: true,
      rightMaximized: false,
      activeRight: splitConvChat,
    }),
    'split',
  )
  assert.equal(
    resolveComposerShortcutPanel({
      panel: 'primary',
      primaryTarget: screenPrimary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: wbFrame,
    }),
    null,
  )

  // Two-phase Mod+I plan: interactive plugin screens and workbenches can claim focus first,
  // while read-only inline workbenches still fall back to primary composer.
  assert.deepEqual(
    resolveFocusInputShortcutPlan({
      panel: 'primary',
      primaryTarget: screenPrimary,
      rightOpen: false,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: undefined,
    }),
    { claimablePanel: 'primary', composerPanel: null },
  )
  assert.deepEqual(
    resolveFocusInputShortcutPlan({
      panel: 'split',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: splitScreen,
    }),
    { claimablePanel: 'split', composerPanel: null },
  )
  assert.deepEqual(
    resolveFocusInputShortcutPlan({
      panel: 'split',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: wbFrame,
    }),
    { claimablePanel: 'split', composerPanel: 'primary' },
  )
  assert.deepEqual(
    resolveFocusInputShortcutPlan({
      panel: 'primary',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: true,
      activeRight: wbFrame,
    }),
    { claimablePanel: 'split', composerPanel: null },
  )
  assert.deepEqual(
    resolveFocusInputShortcutPlan({
      panel: 'primary',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: true,
      rightMaximized: false,
      activeRight: wbFrame,
    }),
    { claimablePanel: 'split', composerPanel: null },
  )
  assert.deepEqual(
    resolveFocusInputShortcutPlan({
      panel: 'primary',
      primaryTarget: primary,
      rightOpen: true,
      overlayRightOpen: false,
      rightMaximized: false,
      activeRight: wbFrame,
    }),
    { claimablePanel: null, composerPanel: 'primary' },
  )

  assert.equal(isConversationAbortable(undefined), false)
  assert.equal(isConversationAbortable(makeConversation(1, { status: 'idle' })), false)
  assert.equal(isConversationAbortable(makeConversation(2, { status: 'working' })), true)

  assert.equal(formatModShortcut('K').includes('/'), false)
  assert.equal(formatModShortcut('B').endsWith('B'), true)
  assert.equal(formatModShortcut('/').endsWith('/'), true)
  assert.equal(formatModShortcut('Enter').endsWith('Enter'), true)
  assert.equal(formatModShiftShortcut('O'), isApplePlatform() ? '⌘⇧O' : 'Ctrl+Shift+O')
  assert.equal(formatAltShiftShortcut('T'), isApplePlatform() ? '⌥⇧T' : 'Alt+Shift+T')

  // Strict platform Mod matching: macOS never hijacks Ctrl+*, non-Apple never hijacks Meta+*
  assert.equal(isModModifier({ key: 'k', metaKey: true }, true), true)
  assert.equal(isModModifier({ key: 'k', ctrlKey: true }, true), false)
  assert.equal(isModModifier({ key: 'k', metaKey: true, ctrlKey: true }, true), false)
  assert.equal(isModModifier({ key: 'k', ctrlKey: true }, false), true)
  assert.equal(isModModifier({ key: 'k', metaKey: true }, false), false)
  assert.equal(isModModifier({ key: 'k', ctrlKey: true, metaKey: true }, false), false)

  // New host navigation matchers: F6/Shift+F6, Alt+[/], Alt+Shift+T, bare /
  assert.equal(isFocusRegionCycleKey({ key: 'F6' }), 1)
  assert.equal(isFocusRegionCycleKey({ key: 'F6', shiftKey: true }), -1)
  assert.equal(isFocusRegionCycleKey({ key: 'F6', ctrlKey: true }), null)
  assert.equal(isFocusRegionCycleKey({ key: 'F6', isComposing: true }), null)
  assert.equal(isAltTabStepKey({ key: '[', code: 'BracketLeft', altKey: true }), -1)
  assert.equal(isAltTabStepKey({ key: '“', code: 'BracketLeft', altKey: true }), -1)
  assert.equal(isAltTabStepKey({ key: ']', code: 'BracketRight', altKey: true }), 1)
  assert.equal(isAltTabStepKey({ key: '‘', code: 'BracketRight', altKey: true }), 1)
  assert.equal(isAltTabStepKey({ key: '[', code: 'BracketLeft', altKey: true, shiftKey: true }), null)
  assert.equal(isAltShiftReopenTabKey({ key: 'T', code: 'KeyT', altKey: true, shiftKey: true }), true)
  assert.equal(isAltShiftReopenTabKey({ key: 'ˇ', code: 'KeyT', altKey: true, shiftKey: true }), true)
  assert.equal(isAltShiftReopenTabKey({ key: 't', code: 'KeyT', altKey: true }), false)
  assert.equal(isAltShiftActivityKey({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }), true)
  assert.equal(isAltShiftActivityKey({ key: 'Å', code: 'KeyA', altKey: true, shiftKey: true }), true)
  assert.equal(isAltShiftActivityKey({ key: 'a', code: 'KeyA', altKey: true }), false)
  assert.equal(isAltShiftActivityKey({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true, ctrlKey: true }), false)
  assert.equal(isBareSlashSearchKey({ key: '/', code: 'Slash' }), true)
  assert.equal(isBareSlashSearchKey({ key: '/', code: 'Slash', ctrlKey: true }), false)
  assert.equal(isBareSlashSearchKey({ key: 'Process', code: 'Slash', keyCode: 229 }), false)

  assert.equal(isSlashShortcutKey({ key: '/' }), true)
  assert.equal(isSlashShortcutKey({ key: '、', code: 'Slash' }), true)
  assert.equal(isSlashShortcutKey({ key: 'Process', code: 'Slash', keyCode: 229 }), true)
  assert.equal(isSlashShortcutKey({ key: '/', isComposing: true }), false)
  assert.equal(isSlashShortcutKey({ key: '、', code: 'Slash', keyCode: 229 }, { blockProcessKeyCode: true }), false)
  assert.equal(isSlashShortcutKey({ key: 'k', code: 'KeyK' }), false)

  assert.equal(isSemicolonShortcutKey({ key: ';' }), true)
  assert.equal(isSemicolonShortcutKey({ key: '；', code: 'Semicolon' }), true)
  assert.equal(isSemicolonShortcutKey({ key: '；' }), true)
  assert.equal(isSemicolonShortcutKey({ key: 'Process', code: 'Semicolon', keyCode: 229 }), true)
  assert.equal(isSemicolonShortcutKey({ key: ';', isComposing: true }), false)
  assert.equal(isSemicolonShortcutKey({ key: '；', code: 'Semicolon', keyCode: 229 }, { blockProcessKeyCode: true }), false)
  assert.equal(isSemicolonShortcutKey({ key: '.', code: 'Period' }), false)

  assert.equal(resolveShortcutKeyLower({ key: 'Process', code: 'KeyI', keyCode: 229 }), 'i')
  assert.equal(resolveShortcutKeyLower({ key: 'a', code: 'KeyQ' }), 'a')

  const testProfiles: Profile[] = [
    { id: 'assistant', name: 'Assistant' },
    { id: 'coder', name: 'Coder' },
    { id: 'managed-disabled', name: 'Managed', managedByPlugin: 'ext:off' },
  ]
  const testPlugins: PluginSummary[] = [
    { id: 'ext:off', name: 'Off', version: '1.0.0', enabled: false, hooks: [], actions: [], tools: [] },
  ]
  const testConvs: ConversationSummary[] = [
    makeConversation(10, { profileId: 'coder', nodeId: 'remote-box', cwd: '/srv/app', updatedAt: 500 }),
    makeConversation(11, { profileId: 'assistant', nodeId: 'local', cwd: '', updatedAt: 200 }),
    makeConversation(12, { profileId: 'coder', ownedBy: 'helmx', nodeId: 'remote-box', cwd: '/srv/auto', updatedAt: 900 }),
    makeConversation(13, { profileId: 'managed-disabled', ownedBy: 'human', cwd: '/srv/disabled', updatedAt: 300 }),
  ]
  assert.deepEqual(
    resolveNewTopicTarget({
      activeTarget: { kind: 'conversation', conversationId: 10 },
      conversations: testConvs,
      profiles: testProfiles,
      plugins: testPlugins,
      locale: 'en',
    }),
    { kind: 'agent', profileId: 'coder', nodeId: 'remote-box', cwd: '/srv/app' },
  )
  assert.deepEqual(
    resolveNewTopicTarget({
      activeTarget: { kind: 'conversation', conversationId: 11 },
      conversations: testConvs,
      profiles: testProfiles,
      plugins: testPlugins,
      locale: 'en',
    }),
    { kind: 'agent', profileId: 'assistant' },
  )
  const standbyTarget: ResolvedTarget = { kind: 'agent', profileId: 'coder', nodeId: 'remote-box', cwd: '/srv/app' }
  assert.deepEqual(
    resolveNewTopicTarget({
      activeTarget: standbyTarget,
      conversations: testConvs,
      profiles: testProfiles,
      plugins: testPlugins,
      locale: 'en',
    }),
    standbyTarget,
  )
  assert.deepEqual(
    resolveNewTopicTarget({
      activeTarget: { kind: 'overview' },
      conversations: testConvs,
      profiles: testProfiles,
      plugins: testPlugins,
      locale: 'en',
    }),
    { kind: 'agent', profileId: 'coder' },
  )
  assert.deepEqual(
    resolveNewTopicTarget({
      activeTarget: { kind: 'conversation', conversationId: 12 },
      conversations: testConvs,
      profiles: testProfiles,
      plugins: testPlugins,
      locale: 'en',
    }),
    { kind: 'agent', profileId: 'coder' },
  )
  assert.deepEqual(
    resolveNewTopicTarget({
      activeTarget: { kind: 'conversation', conversationId: 13 },
      conversations: testConvs,
      profiles: testProfiles,
      plugins: testPlugins,
      locale: 'en',
    }),
    { kind: 'agent', profileId: 'coder' },
  )
  assert.deepEqual(
    resolveNewTopicTarget({
      activeTarget: { kind: 'overview' },
      conversations: [],
      profiles: [],
      plugins: [],
      locale: 'en',
    }),
    { kind: 'profiles' },
  )

  const catalogWithPlugin = buildShortcutCatalog({
    pluginCommands: [
      {
        pluginId: 'ext:alpha',
        spec: {
          id: 'toggle-alpha',
          title: { en: 'Toggle Alpha mode', 'zh-CN': '切换 Alpha 模式' },
          shortcut: 'Ctrl+.',
          scope: { tags: ['restricted-tag'] },
        },
      },
      {
        pluginId: 'ext:beta',
        spec: {
          id: 'no-shortcut',
          title: 'No Shortcut Command',
        },
      },
      {
        pluginId: 'ext:gamma',
        spec: {
          id: 'new-terminal',
          title: { en: 'New Terminal', 'zh-CN': '新建终端' },
          shortcut: 'Mod+Alt+T',
        },
      },
      {
        pluginId: 'ext:notes',
        spec: {
          id: 'new-note',
          title: { en: 'New Note', 'zh-CN': '新建笔记' },
          shortcut: 'N',
          screenIds: ['library'],
          target: 'command:new-note',
        },
      },
    ],
    locale: 'en',
  })
  assert.deepEqual(catalogWithPlugin.map((s) => s.key), ['navigation', 'conversation', 'composer', 'lists'])
  const navItemsEn = catalogWithPlugin.find((s) => s.key === 'navigation')?.items ?? []
  assert.deepEqual(
    navItemsEn.map((item) => item.id),
    [
      'nav:command-palette',
      'nav:cycle-focus-region',
      'nav:focus-search',
      'nav:adjacent-conversation',
      'nav:switch-tab',
      'nav:new-topic',
      'nav:close-tab',
      'nav:reopen-tab',
      'nav:exit-right-panel',
      'nav:toggle-sidebar',
      'nav:toggle-activity',
      'nav:focus-mode',
      'nav:open-shortcuts',
      'plugin:ext:gamma/new-terminal',
    ],
  )
  assert.equal(navItemsEn.find((i) => i.id === 'nav:adjacent-conversation')?.keys, 'Alt+↑ / Alt+↓')
  assert.equal(navItemsEn.find((i) => i.id === 'nav:switch-tab')?.keys, 'Alt+[ / Alt+]')
  assert.equal(navItemsEn.find((i) => i.id === 'nav:close-tab')?.keys, 'Alt+W')
  assert.equal(navItemsEn.find((i) => i.id === 'nav:reopen-tab')?.keys, 'Alt+Shift+T')
  assert.equal(navItemsEn.find((i) => i.id === 'nav:toggle-activity')?.keys, 'Alt+Shift+A')
  assert.equal(navItemsEn.find((i) => i.id === 'nav:exit-right-panel')?.keys, 'Esc')
  assert.equal(navItemsEn.some((item) => item.keys === 'Ctrl+Alt+T' && item.label === 'New Terminal'), true)
  assert.equal(navItemsEn.some((item) => item.id === 'plugin:ext:notes/new-note'), false)

  // Screen-scoped plugin commands project into dedicated "Current view" section ONLY when activeTarget matches
  const catalogOnNotesScreen = buildShortcutCatalog({
    pluginCommands: [
      {
        pluginId: 'ext:notes',
        spec: {
          id: 'new-note',
          title: { en: 'New Note', 'zh-CN': '新建笔记' },
          shortcut: 'N',
          screenIds: ['library'],
          target: 'command:new-note',
        },
      },
    ],
    activeTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
    locale: 'zh-CN',
  })
  assert.deepEqual(catalogOnNotesScreen.map((s) => s.key), ['current-view', 'navigation', 'conversation', 'composer', 'lists'])
  assert.equal(catalogOnNotesScreen[0]?.title, '当前视图')
  assert.deepEqual(catalogOnNotesScreen[0]?.items.map((i) => [i.id, i.keys, i.label]), [
    ['plugin:ext:notes/new-note', 'N', '新建笔记'],
  ])

  const catalogZh = buildShortcutCatalog({ pluginCommands: [], locale: 'zh-CN' })
  const navItemsZh = catalogZh.find((s) => s.key === 'navigation')?.items ?? []
  assert.deepEqual(
    navItemsZh.map((item) => item.id),
    [
      'nav:command-palette',
      'nav:cycle-focus-region',
      'nav:focus-search',
      'nav:adjacent-conversation',
      'nav:switch-tab',
      'nav:new-topic',
      'nav:close-tab',
      'nav:reopen-tab',
      'nav:exit-right-panel',
      'nav:toggle-sidebar',
      'nav:toggle-activity',
      'nav:focus-mode',
      'nav:open-shortcuts',
    ],
  )
  assert.equal(navItemsZh.find((i) => i.id === 'nav:adjacent-conversation')?.label, '下一条 / 上一条会话')
  assert.equal(navItemsZh.find((i) => i.id === 'nav:close-tab')?.label, '关闭当前标签页')
  const listItemsZh = catalogZh.find((s) => s.key === 'lists')?.items ?? []
  assert.deepEqual(
    listItemsZh.map((item) => item.id),
    ['lists:skip-to-main', 'lists:arrow-roving', 'lists:row-actions', 'lists:open-split', 'lists:timeline-scroll'],
  )
  assert.equal(listItemsZh[0]?.label, '跳到主内容（首个 Tab 停靠点）')

  // Alt+Arrow prev/next conversation: display-order walk without wrap-around; entering from outside
  // the working set lands on the first (ArrowDown) or last (ArrowUp) conversation.
  assert.equal(resolveAdjacentConversationId([], 7, 1), null)
  assert.equal(resolveAdjacentConversationId([49, 43, 37], 43, 1), 37)
  assert.equal(resolveAdjacentConversationId([49, 43, 37], 43, -1), 49)
  assert.equal(resolveAdjacentConversationId([49, 43, 37], 49, -1), null)
  assert.equal(resolveAdjacentConversationId([49, 43, 37], 37, 1), null)
  assert.equal(resolveAdjacentConversationId([49, 43, 37], undefined, 1), 49)
  assert.equal(resolveAdjacentConversationId([49, 43, 37], 999, -1), 37)
  assert.equal(isAltArrowConversationKey({ key: 'ArrowDown', altKey: true }), 'ArrowDown')
  assert.equal(isAltCloseTabKey({ key: 'w', altKey: true }), true)
  assert.equal(isAltCloseTabKey({ key: 'W', altKey: true }), true)
  assert.equal(isAltCloseTabKey({ key: '∑', code: 'KeyW', altKey: true }), true)
  assert.equal(isAltCloseTabKey({ key: 'w', ctrlKey: true }), false)
  assert.equal(isAltCloseTabKey({ key: 'w', metaKey: true }), false)
  assert.equal(isAltCloseTabKey({ key: 'w', altKey: true, shiftKey: true }), false)
  assert.equal(isAltCloseTabKey({ key: 'w', altKey: true, isComposing: true }), false)
  assert.equal(isAltArrowConversationKey({ key: 'ArrowUp', altKey: true, shiftKey: false }), 'ArrowUp')
  assert.equal(isAltArrowConversationKey({ key: 'ArrowUp', altKey: true, ctrlKey: true }), null, 'other modifiers disqualify the chord')
  assert.equal(isAltArrowConversationKey({ key: 'ArrowUp', altKey: true, isComposing: true }), null, 'IME composition never switches conversations')
  assert.equal(isAltArrowConversationKey({ key: 'ArrowUp' }), null)
  assert.equal(isAltArrowConversationKey({ key: 'ArrowLeft', altKey: true }), null)
  const convItems = catalogWithPlugin.find((s) => s.key === 'conversation')?.items ?? []
  const switchModelIdx = convItems.findIndex((item) => item.id === 'conv:switch-model')
  const togglePlusIdx = convItems.findIndex((item) => item.id === 'conv:toggle-plus-menu')
  assert.ok(switchModelIdx >= 0)
  assert.equal(togglePlusIdx, switchModelIdx + 1, 'Ctrl+; must appear immediately after Ctrl+L in conversation shortcuts')
  assert.equal(convItems[togglePlusIdx]?.keys, 'Ctrl+;')
  assert.equal(convItems[togglePlusIdx]?.label, 'Toggle attachments & actions menu')
  assert.equal(convItems.some((item) => item.id === 'conv:toggle-outline'), true)
  assert.equal(convItems.some((item) => item.keys === 'Ctrl+.' && item.label === 'Toggle Alpha mode'), true)
  assert.equal(convItems.some((item) => item.keys === 'Ctrl+Alt+T' && item.label === 'New Terminal'), false)
  assert.equal(convItems.some((item) => item.label === 'No Shortcut Command'), false)

  const convItemsZh = catalogZh.find((s) => s.key === 'conversation')?.items ?? []
  const togglePlusZh = convItemsZh.find((item) => item.id === 'conv:toggle-plus-menu')
  assert.equal(togglePlusZh?.keys, 'Ctrl+;')
  assert.equal(togglePlusZh?.label, '展开 / 收起附件与操作菜单')

  const catalogWithoutPlugin = buildShortcutCatalog({ pluginCommands: [], locale: 'en' })
  const convItemsEmpty = catalogWithoutPlugin.find((s) => s.key === 'conversation')?.items ?? []
  assert.equal(convItemsEmpty.some((item) => item.keys === 'Ctrl+.'), false)
  const composerItemsNoMentions = catalogWithoutPlugin.find((s) => s.key === 'composer')?.items ?? []
  assert.equal(composerItemsNoMentions.some((item) => item.id === 'composer:mentions'), false)

  const catalogWithHashCompleter = buildShortcutCatalog({
    pluginCommands: [],
    composerCompleters: [
      { pluginId: 'ext:tags', spec: { id: 'tags', label: 'Tags', trigger: '#', source: { kind: 'doc', name: 'tags', itemsField: 'items' } } },
    ],
    locale: 'en',
  })
  assert.equal(
    (catalogWithHashCompleter.find((s) => s.key === 'composer')?.items ?? []).some((item) => item.id === 'composer:mentions'),
    false,
  )

  const catalogWithMentionCompleter = buildShortcutCatalog({
    pluginCommands: [],
    composerCompleters: [
      { pluginId: 'builtin:mentions', spec: { id: 'mentions', label: 'Mentions', trigger: '@', source: { kind: 'doc', name: 'catalog', itemsField: 'items' } } },
    ],
    locale: 'en',
  })
  assert.equal(
    (catalogWithMentionCompleter.find((s) => s.key === 'composer')?.items ?? []).some((item) => item.id === 'composer:mentions'),
    true,
  )

  assert.equal(isEditableShortcutTarget(null), false)
  assert.equal(hasAnyOpenOverlay({ kind: 'command-palette' }, false), true)
  assert.equal(hasAnyOpenOverlay(null, true), true)
  assert.equal(hasAnyOpenOverlay(null, false), false)

  assert.equal(hasMultipleNewTopicProfiles([{ id: 'assistant', name: 'Assistant' }]), false)
  assert.equal(
    hasMultipleNewTopicProfiles([
      { id: 'assistant', name: 'Assistant' },
      { id: 'coder', name: 'Coder' },
    ]),
    true,
  )
  assert.equal(
    hasMultipleNewTopicProfiles(
      [
        { id: 'assistant', name: 'Assistant' },
        { id: 'managed', name: 'Managed', managedByPlugin: 'plugin:disabled' },
      ],
      [],
    ),
    false,
  )
})
