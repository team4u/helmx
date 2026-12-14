/** Pure domain unit tests for the unified right-stage tab group model. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { makeConversation } from './helpers/fixtures.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'
import {
  activateRightStageTab,
  activeRightConversationId,
  activeRightStageFrame,
  activeRightWorkbenchTab,
  canPromoteRightFrame,
  closeOtherRightStageTabs,
  closeRightStageTab,
  closeRightStageTabsToRight,
  collectRightStageConversationFrameIds,
  collectRightStageConversationIds,
  computeRightStageKeptAliveKeys,
  DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT,
  DEFAULT_WORKBENCH_TAB,
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  getRememberedTabRightStage,
  isActiveRightWorkbench,
  isDuplicateOfPrimaryTarget,
  isOpeningCenterDrawer,
  isSkillsScopeChanged,
  MAX_REMEMBERED_TAB_RIGHT_STAGES,
  MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
  MAX_RIGHT_STAGE_TABS,
  openRightStageTab,
  parsePluginWorkbenchTab,
  pinRightStageTab,
  reorderRightStageTab,
  pruneConversationFromRightStageMemory,
  pruneRightStageFrames,
  removeConversationFromRightStage,
  replaceActiveRightWorkbenchTab,
  replaceRightFrameParams,
  replaceRightStageTab,
  resolveRightWorkbenchConversationId,
  rightStageActiveAsResolvedTarget,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  setRememberedTabRightStage,
  shouldPushRightStageFrameHistory,
  type RememberedTabRightStage,
  type RightStageState,
} from '../src/lib/right-stage-model.js'
import {
  buildRightStageTabStripItems,
  resolveEffectiveRightWorkbenchConvId,
  resolveRightFrameLabel,
  resolveRightFrameParentInfo,
  resolveRightFrameSwapEligibility,
  resolveRightFrameSwapTooltip,
} from '../src/conversation/right-stage-view-model.js'
import type { RightStageFrame } from '../src/lib/types.js'

test('right-stage-model 帧键映射（含扁平工作台、文件、产物、会话与中心帧）', () => {
  assert.equal(rightStageFrameKey({ kind: 'conversation', conversationId: 9 }), 'c:9')
  assert.equal(rightStageFrameKey({ kind: 'workbench', tab: 'artifacts' }), 'wb:primary:artifacts')
  assert.equal(rightStageFrameKey({ kind: 'workbench', conversationId: 5, tab: 'changes' }), 'wb:5:changes')
  assert.equal(
    rightStageFrameKey({ kind: 'file', conversationId: 7, path: 'src/App.tsx', startLine: 10 }),
    'file:7:src/App.tsx',
  )
  assert.equal(
    rightStageFrameKey({ kind: 'artifact', artifactId: 'art-1', conversationId: 7 }),
    'artifact:art-1',
  )
  assert.equal(rightStageFrameKey({ kind: 'agent', profileId: 'coder' }), 'a:coder')
  assert.equal(
    rightStageFrameKey({ kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector' }),
    'views:builtin:changes/inspector',
  )
  assert.equal(rightStageFrameKey({ kind: 'overview' }), 'overview')
  assert.equal(rightStageFrameKey({ kind: 'plugins' }), 'settings:plugins')
})

test('right-stage-model 非重排页签打开/预览复用/固定/激活与关闭操作', () => {
  let stage = EMPTY_RIGHT_STAGE

  // 1. 打开扁平工作台与对话标签，各自成为独立页签且不重排已有页签
  stage = openRightStageTab(stage, { kind: 'workbench', conversationId: 1, tab: 'artifacts' })
  stage = openRightStageTab(stage, { kind: 'workbench', conversationId: 1, tab: 'changes' })
  stage = openRightStageTab(stage, { kind: 'conversation', conversationId: 2 })
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), [
    'wb:1:artifacts',
    'wb:1:changes',
    'c:2',
  ])
  assert.equal(stage.activeKey, 'c:2')

  // 2. 激活已有页签保持顺序不变并更新 MRU
  stage = activateRightStageTab(stage, 'wb:1:artifacts')
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), [
    'wb:1:artifacts',
    'wb:1:changes',
    'c:2',
  ])
  assert.equal(stage.activeKey, 'wb:1:artifacts')
  assert.equal(stage.mru[0], 'wb:1:artifacts')

  // 3. 预览模式打开文件：在激活页签后插入并记录 previewKey；再次预览另一个文件原地替换预览槽
  stage = openRightStageTab(
    stage,
    { kind: 'file', conversationId: 1, path: 'src/a.ts', startLine: 10, endLine: 20 },
    { mode: 'preview' },
  )
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), [
    'wb:1:artifacts',
    'file:1:src/a.ts',
    'wb:1:changes',
    'c:2',
  ])
  assert.equal(stage.previewKey, 'file:1:src/a.ts')
  assert.equal(stage.activeKey, 'file:1:src/a.ts')

  // 切走后再预览另一个文件仍原地复用原预览槽位置
  stage = activateRightStageTab(stage, 'c:2')
  stage = openRightStageTab(
    stage,
    { kind: 'artifact', artifactId: 'art-1', conversationId: 1 },
    { mode: 'preview' },
  )
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), [
    'wb:1:artifacts',
    'artifact:art-1',
    'wb:1:changes',
    'c:2',
  ])
  assert.equal(stage.previewKey, 'artifact:art-1')
  assert.equal(stage.activeKey, 'artifact:art-1')

  // 4. 固定预览页签（pin 或以 pinned 重开）；对已固定页签以 preview 重开不降级回预览
  stage = pinRightStageTab(stage, 'artifact:art-1')
  assert.equal(stage.previewKey, undefined)
  stage = openRightStageTab(
    stage,
    { kind: 'artifact', artifactId: 'art-1', conversationId: 1 },
    { mode: 'preview' },
  )
  assert.equal(stage.previewKey, undefined)

  // 5. 关闭当前激活页签优先按 MRU 回到来源页签，无可用 MRU 时再回退左/右邻居
  // 上一步从 artifact:art-1 切到 c:2 又切到 artifact:art-1（实际刚打开时 activeKey 为 art-1、前一激活为 c:2）
  stage = activateRightStageTab(stage, 'artifact:art-1')
  stage = closeRightStageTab(stage, 'artifact:art-1')
  assert.equal(stage.activeKey, 'c:2')
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), ['wb:1:artifacts', 'wb:1:changes', 'c:2'])

  // 再从 wb:1:changes 打开新页签并关闭，验证 MRU 直接回到触发它的 wb:1:changes，而不是右邻 c:2
  stage = activateRightStageTab(stage, 'wb:1:changes')
  stage = openRightStageTab(stage, { kind: 'conversation', conversationId: 9 })
  assert.equal(stage.activeKey, 'c:9')
  stage = closeRightStageTab(stage, 'c:9')
  assert.equal(stage.activeKey, 'wb:1:changes')

  // 6. 关闭右侧其他页签
  stage = closeRightStageTabsToRight(stage, 'wb:1:changes')
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), ['wb:1:artifacts', 'wb:1:changes'])
  stage = closeOtherRightStageTabs(stage, 'wb:1:artifacts')
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), ['wb:1:artifacts'])
  assert.equal(stage.activeKey, 'wb:1:artifacts')
})

test('right-stage-model 容量上限 MAX_RIGHT_STAGE_TABS 淘汰最久未用页签', () => {
  let stage = EMPTY_RIGHT_STAGE
  for (let i = 1; i <= MAX_RIGHT_STAGE_TABS + 2; i += 1) {
    stage = openRightStageTab(stage, { kind: 'conversation', conversationId: i })
  }
  assert.equal(stage.tabs.length, MAX_RIGHT_STAGE_TABS)
  assert.equal(stage.activeKey, `c:${MAX_RIGHT_STAGE_TABS + 2}`)
  // 最早打开的 c:1 与 c:2 已按 LRU 被淘汰，c:3..c:14 仍在
  assert.equal(stage.tabs.some((t) => rightStageFrameKey(t) === 'c:1'), false)
  assert.equal(stage.tabs.some((t) => rightStageFrameKey(t) === 'c:2'), false)
  assert.equal(stage.tabs.some((t) => rightStageFrameKey(t) === 'c:3'), true)
})

test('right-stage-model 原地更新（工作台面板、参数替换）与投影/保活/移除', () => {
  let stage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 5 })
  assert.deepEqual(activeRightStageFrame(stage), { kind: 'conversation', conversationId: 5 })
  assert.equal(activeRightWorkbenchTab(stage), undefined)
  assert.equal(isActiveRightWorkbench(stage), false)

  // 工作台原地切面板与切向已存在的同行页签
  stage = openRightStageTab(stage, { kind: 'workbench', conversationId: 5, tab: 'artifacts' })
  assert.equal(activeRightWorkbenchTab(stage), 'artifacts')
  assert.equal(isActiveRightWorkbench(stage), true)
  stage = openRightStageTab(stage, { kind: 'workbench', conversationId: 5, tab: 'notes' })
  assert.equal(stage.tabs.length, 3)
  stage = replaceActiveRightWorkbenchTab(stage, 'files')
  assert.equal(stage.activeKey, 'wb:5:files')
  stage = replaceActiveRightWorkbenchTab(stage, 'artifacts')
  assert.equal(stage.activeKey, 'wb:5:artifacts')
  assert.equal(stage.tabs.some((t) => rightStageFrameKey(t) === 'wb:5:files'), true)

  // replaceRightFrameParams 原地更新文件行号 / 屏幕参数而不新增页签
  stage = openRightStageTab(stage, { kind: 'file', conversationId: 5, path: 'src/index.ts', startLine: 1 }, { mode: 'preview' })
  const countBefore = stage.tabs.length
  stage = replaceRightFrameParams(stage, {
    kind: 'file',
    conversationId: 5,
    path: 'src/index.ts',
    startLine: 42,
    endLine: 55,
  })
  assert.equal(stage.tabs.length, countBefore)
  assert.deepEqual(activeRightStageFrame(stage), {
    kind: 'file',
    conversationId: 5,
    path: 'src/index.ts',
    startLine: 42,
    endLine: 55,
  })

  // canPromoteRightFrame & rightStageFrameAsResolvedTarget
  assert.equal(canPromoteRightFrame({ kind: 'conversation', conversationId: 5 }), true)
  assert.equal(canPromoteRightFrame({ kind: 'overview' }), true)
  assert.equal(canPromoteRightFrame({ kind: 'workbench', tab: 'artifacts' }), false)
  assert.equal(canPromoteRightFrame({ kind: 'file', conversationId: 5, path: 'a.ts' }), false)
  assert.equal(canPromoteRightFrame({ kind: 'artifact', artifactId: 'a1' }), false)
  assert.equal(rightStageFrameAsResolvedTarget({ kind: 'file', conversationId: 5, path: 'a.ts' }), null)
  assert.equal(rightStageActiveAsResolvedTarget(stage), null)
  stage = activateRightStageTab(stage, 'c:5')
  assert.deepEqual(rightStageActiveAsResolvedTarget(stage), { kind: 'conversation', conversationId: 5 })
  assert.equal(activeRightConversationId(stage), 5)

  // resolveRightWorkbenchConversationId / collectRightStageConversationIds / MRU keep-alive
  assert.equal(
    resolveRightWorkbenchConversationId({ kind: 'workbench', tab: DEFAULT_WORKBENCH_TAB }, 99),
    99,
  )
  assert.equal(
    resolveRightWorkbenchConversationId({ kind: 'workbench', conversationId: 5, tab: 'files' }, 99),
    5,
  )
  assert.deepEqual(collectRightStageConversationIds(stage).sort((a, b) => a - b), [5])
  assert.deepEqual(collectRightStageConversationFrameIds(stage), [5])
  const onlyNonConvStage = openRightStageTab(
    openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 5, tab: 'artifacts' }),
    { kind: 'file', conversationId: 5, path: 'src/index.ts' },
  )
  assert.deepEqual(collectRightStageConversationIds(onlyNonConvStage), [5])
  assert.deepEqual(collectRightStageConversationFrameIds(onlyNonConvStage), [])

  assert.equal(MAX_RIGHT_STAGE_KEEPALIVE_FRAMES, 6)
  assert.equal(DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT, 8)
  const keptThree = computeRightStageKeptAliveKeys(stage, 3)
  assert.equal(keptThree.size, 3)
  assert.equal(keptThree.has('c:5'), true)
  let crowded = stage
  for (let i = 1; i <= 4; i += 1) {
    crowded = openRightStageTab(crowded, { kind: 'file', conversationId: 5, path: `src/f${i}.ts` })
  }
  const keptDefault = computeRightStageKeptAliveKeys(crowded, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES)
  assert.equal(keptDefault.size, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES)
  assert.equal(keptDefault.has('file:5:src/f4.ts'), true)

  // 删除会话 #5 会同时清掉绑定 #5 的会话/工作台/文件标签
  const pruned = removeConversationFromRightStage(stage, 5)
  assert.deepEqual(pruned, EMPTY_RIGHT_STAGE)
})

test('right-stage-model 历史策略（shouldPushRightStageFrameHistory）与会话记忆/折叠态', () => {
  const c1: RightStageFrame = { kind: 'conversation', conversationId: 1 }
  const c2: RightStageFrame = { kind: 'conversation', conversationId: 2 }
  const wbArtifacts: RightStageFrame = { kind: 'workbench', tab: 'artifacts' }
  const fileLine1: RightStageFrame = { kind: 'file', conversationId: 1, path: 'a.ts', startLine: 1 }
  const fileLine20: RightStageFrame = { kind: 'file', conversationId: 1, path: 'a.ts', startLine: 20 }
  const pluginsList: RightStageFrame = { kind: 'plugins' }
  const pluginItem: RightStageFrame = { kind: 'plugins', pluginId: 'builtin:changes' }
  const skillsNodeA: RightStageFrame = { kind: 'skills', nodeId: 'local' }
  const skillsNodeB: RightStageFrame = { kind: 'skills', nodeId: 'remote-1' }

  assert.equal(shouldPushRightStageFrameHistory(null, c1), true)
  assert.equal(shouldPushRightStageFrameHistory(c1, null), false)
  assert.equal(shouldPushRightStageFrameHistory(c1, wbArtifacts), true)
  assert.equal(shouldPushRightStageFrameHistory(c1, c2), true)
  assert.equal(shouldPushRightStageFrameHistory(fileLine1, fileLine20), false)
  assert.equal(shouldPushRightStageFrameHistory(pluginsList, pluginItem), true)
  assert.equal(isOpeningCenterDrawer(pluginsList, pluginItem), true)
  assert.equal(isSkillsScopeChanged(skillsNodeA, skillsNodeB), true)
  assert.equal(shouldPushRightStageFrameHistory(skillsNodeA, skillsNodeB), true)

  let rememberedStage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 1, tab: 'artifacts' })
  rememberedStage = openRightStageTab(rememberedStage, { kind: 'conversation', conversationId: 2 })
  rememberedStage = openRightStageTab(rememberedStage, { kind: 'file', conversationId: 1, path: 'README.md' }, { mode: 'preview' })

  // 全 5 类主标签独立记忆 LRU（按 tabKey 索引，存 { stage, collapsed, maximized }，浅拷贝隔离，删会话/停用插件联动裁剪）
  assert.equal(MAX_REMEMBERED_TAB_RIGHT_STAGES, 40)
  const memory = new Map<string, RememberedTabRightStage>()
  setRememberedTabRightStage(memory, 'c/1', rememberedStage, true, true, 2)
  const notesStage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 22 })
  setRememberedTabRightStage(memory, 'screen:builtin:notes/library', notesStage, false, true, 2)

  const restored1 = getRememberedTabRightStage(memory, 'c/1')
  assert.equal(restored1?.collapsed, true)
  assert.equal(restored1?.maximized, false, '折叠态下 maximized 强制归零')
  assert.equal(restored1?.stage.tabs.length, 3)
  assert.equal(restored1?.stage.previewKey, 'file:1:README.md')

  // 写入第 3 条会淘汰最旧的 screen:builtin:notes/library（因为刚才读过 c/1 刷新了 LRU）
  setRememberedTabRightStage(
    memory,
    'settings:models',
    openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 4, tab: 'files' }),
    false,
    true,
    2,
  )
  assert.equal(getRememberedTabRightStage(memory, 'screen:builtin:notes/library'), undefined)
  assert.notEqual(getRememberedTabRightStage(memory, 'c/1'), undefined)
  assert.equal(getRememberedTabRightStage(memory, 'settings:models')?.maximized, true)

  // 删子会话 #2 仅裁剪 c/1 中的 c:2，保留其工作台与文件标签及折叠标志
  pruneConversationFromRightStageMemory(memory, 2)
  const afterPrune = getRememberedTabRightStage(memory, 'c/1')
  assert.equal(afterPrune?.collapsed, true)
  assert.deepEqual(afterPrune?.stage.tabs.map(rightStageFrameKey), ['wb:1:artifacts', 'file:1:README.md'])
  setRememberedTabRightStage(memory, 'c/1', EMPTY_RIGHT_STAGE, false, false, 2)
  assert.equal(getRememberedTabRightStage(memory, 'c/1'), undefined)

  // isDuplicateOfPrimaryTarget / excludePrimaryTargetFrame 覆盖全部 5 类主目标，同时保留伴生帧与同页异参对比
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'workbench', conversationId: 1, tab: 'artifacts' }, { kind: 'conversation', conversationId: 1 }),
    false,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'file', conversationId: 1, path: 'README.md' }, { kind: 'conversation', conversationId: 1 }),
    false,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'artifact', artifactId: 'a1', conversationId: 1 }, { kind: 'conversation', conversationId: 1 }),
    false,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'conversation', conversationId: 1 }, { kind: 'conversation', conversationId: 1 }),
    true,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'conversation', conversationId: 2 }, { kind: 'conversation', conversationId: 1 }),
    false,
  )
  assert.equal(isDuplicateOfPrimaryTarget({ kind: 'overview' }, { kind: 'overview' }), true)
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'overview', params: { bucket: 'running' } }, { kind: 'overview' }),
    false,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget(
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } },
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } },
    ),
    true,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget(
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'b.md' } },
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } },
    ),
    false,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'plugins', pluginId: 'builtin:changes' }, { kind: 'plugins', pluginId: 'builtin:changes' }),
    true,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'plugins', pluginId: 'builtin:changes' }, { kind: 'plugins' }),
    false,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'agent', profileId: 'coder' }, { kind: 'agent', profileId: 'coder' }),
    true,
  )
  assert.equal(
    isDuplicateOfPrimaryTarget({ kind: 'agent', profileId: 'coder', cwd: '/b' }, { kind: 'agent', profileId: 'coder', cwd: '/a' }),
    false,
  )

  const withSelf = openRightStageTab(rememberedStage, { kind: 'conversation', conversationId: 1 })
  const withoutSelf = excludePrimaryTargetFrame(withSelf, { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(withoutSelf.tabs.map(rightStageFrameKey), ['wb:1:artifacts', 'c:2', 'file:1:README.md'])

  let multiTargetStage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', tab: 'artifacts' })
  multiTargetStage = openRightStageTab(multiTargetStage, {
    kind: 'screen',
    pluginId: 'builtin:notes',
    screenId: 'library',
    params: { note: 'a.md' },
  })
  multiTargetStage = openRightStageTab(multiTargetStage, {
    kind: 'plugins',
    pluginId: 'builtin:changes',
  })
  multiTargetStage = openRightStageTab(multiTargetStage, { kind: 'overview' })
  multiTargetStage = openRightStageTab(multiTargetStage, { kind: 'agent', profileId: 'coder' })
  assert.deepEqual(
    excludePrimaryTargetFrame(multiTargetStage, {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { note: 'a.md' },
    }).tabs.map(rightStageFrameKey),
    ['wb:primary:artifacts', 'settings:plugins', 'overview', 'a:coder'],
  )
  assert.deepEqual(
    excludePrimaryTargetFrame(multiTargetStage, {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { note: 'b.md' },
    }).tabs.map(rightStageFrameKey),
    ['wb:primary:artifacts', 'views:builtin:notes/library', 'settings:plugins', 'overview', 'a:coder'],
  )
  assert.deepEqual(
    excludePrimaryTargetFrame(multiTargetStage, { kind: 'plugins', pluginId: 'builtin:changes' }).tabs.map(
      rightStageFrameKey,
    ),
    ['wb:primary:artifacts', 'views:builtin:notes/library', 'overview', 'a:coder'],
  )
  assert.deepEqual(
    excludePrimaryTargetFrame(multiTargetStage, { kind: 'overview' }).tabs.map(rightStageFrameKey),
    ['wb:primary:artifacts', 'views:builtin:notes/library', 'settings:plugins', 'a:coder'],
  )
  assert.deepEqual(
    excludePrimaryTargetFrame(multiTargetStage, { kind: 'agent', profileId: 'coder' }).tabs.map(rightStageFrameKey),
    ['wb:primary:artifacts', 'views:builtin:notes/library', 'settings:plugins', 'overview'],
  )

  // pruneRightStageFrames 以谓词裁剪停用插件的 screen 与 workbench (plugin:<id>/...) 帧
  assert.deepEqual(parsePluginWorkbenchTab('plugin:builtin:changes/diff'), {
    pluginId: 'builtin:changes',
    panelId: 'diff',
  })
  assert.equal(parsePluginWorkbenchTab('artifacts'), null)
  let pluginStage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', tab: 'artifacts' })
  pluginStage = openRightStageTab(pluginStage, { kind: 'workbench', tab: 'plugin:builtin:changes/diff' })
  pluginStage = openRightStageTab(pluginStage, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
  const prunedPlugins = pruneRightStageFrames(pluginStage, (frame) => {
    if (frame.kind === 'screen') return frame.pluginId === 'builtin:notes'
    if (frame.kind === 'workbench') return parsePluginWorkbenchTab(frame.tab)?.pluginId === 'builtin:changes'
    return false
  })
  assert.deepEqual(prunedPlugins.tabs.map(rightStageFrameKey), ['wb:primary:artifacts'])
})

test('replaceRightStageTab 就地替换标签、按 mode 迁移或清理 previewKey、支持自反更新与已存在去重', () => {
  // 1. Replace preview standby tab with pinned conversation commit -> replaces in place & clears previewKey
  const baseStage = openRightStageTab(
    openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 1, tab: 'files' }),
    { kind: 'agent', profileId: 'notes' },
    { mode: 'preview' },
  )
  const withTrailing = openRightStageTab(baseStage, { kind: 'overview' })
  const activated = activateRightStageTab(withTrailing, 'a:notes')
  assert.equal(activated.previewKey, 'a:notes')

  const committed = replaceRightStageTab(
    activated,
    'a:notes',
    { kind: 'conversation', conversationId: 99 },
    { mode: 'pinned' },
  )
  assert.deepEqual(
    committed.tabs.map(rightStageFrameKey),
    ['wb:1:files', 'c:99', 'overview'],
    'replaces a:notes in place at index 1 without creating duplicate tab',
  )
  assert.equal(committed.activeKey, 'c:99')
  assert.equal(committed.previewKey, undefined, 'clears previewKey when mode is pinned')
  assert.equal(committed.mru[0], 'c:99')
  assert.equal(committed.mru.includes('a:notes'), false)

  // 2. Replace preview standby tab with another standby profile without forcing pinned -> migrates previewKey
  const switched = replaceRightStageTab(activated, 'a:notes', { kind: 'agent', profileId: 'coder' })
  assert.deepEqual(switched.tabs.map(rightStageFrameKey), ['wb:1:files', 'a:coder', 'overview'])
  assert.equal(switched.activeKey, 'a:coder')
  assert.equal(switched.previewKey, 'a:coder', 'migrates previewKey to replacement key when not forcing pinned')

  // 3. Reflexive replacement (fromKey === nextKey) updates params in place without reordering or losing previewKey
  const envUpdated = replaceRightStageTab(switched, 'a:coder', {
    kind: 'agent',
    profileId: 'coder',
    nodeId: 'remote-1',
    cwd: '/srv',
  })
  assert.deepEqual(envUpdated.tabs.map(rightStageFrameKey), ['wb:1:files', 'a:coder', 'overview'])
  assert.equal(envUpdated.previewKey, 'a:coder')
  assert.deepEqual(envUpdated.tabs[1], {
    kind: 'agent',
    profileId: 'coder',
    nodeId: 'remote-1',
    cwd: '/srv',
  })

  // 4. Target already open elsewhere alongside source tab -> closes source and activates target (merging pinned)
  let bothOpen = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 99 }, { mode: 'preview' })
  bothOpen = openRightStageTab(bothOpen, { kind: 'agent', profileId: 'notes' }, { mode: 'pinned' })
  const deduped = replaceRightStageTab(bothOpen, 'a:notes', { kind: 'conversation', conversationId: 99 })
  assert.deepEqual(deduped.tabs.map(rightStageFrameKey), ['c:99'])
  assert.equal(deduped.activeKey, 'c:99')
  assert.equal(deduped.previewKey, undefined, 'pinned source promotes existing preview target to pinned')

  // 5. Source tab absent -> opens target normally
  const fallback = replaceRightStageTab(
    EMPTY_RIGHT_STAGE,
    'a:notes',
    { kind: 'conversation', conversationId: 42 },
    { mode: 'pinned' },
  )
  assert.deepEqual(fallback.tabs.map(rightStageFrameKey), ['c:42'])
  assert.equal(fallback.activeKey, 'c:42')
})

test('reorderRightStageTab 重排标签顺序并保留 activeKey/mru/previewKey，触发伴随记忆变更检测', () => {
  let stage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', tab: 'artifacts' })
  stage = openRightStageTab(stage, { kind: 'conversation', conversationId: 2 })
  stage = openRightStageTab(stage, { kind: 'file', conversationId: 1, path: 'README.md' }, { mode: 'preview' })
  // tabs: [wb:primary:artifacts, c:2, file:1:README.md], activeKey: file:1:README.md, previewKey: file:1:README.md
  const moved = reorderRightStageTab(stage, 'file:1:README.md', 0)
  assert.deepEqual(moved.tabs.map(rightStageFrameKey), ['file:1:README.md', 'wb:primary:artifacts', 'c:2'])
  assert.equal(moved.activeKey, 'file:1:README.md')
  assert.equal(moved.previewKey, 'file:1:README.md', 'reordering preserves previewKey')
  assert.deepEqual(moved.mru, stage.mru)

  // Clamps out-of-range indices and returns original ref on no-op / NaN / missing key.
  const clamped = reorderRightStageTab(moved, 'file:1:README.md', 99)
  assert.deepEqual(clamped.tabs.map(rightStageFrameKey), ['wb:primary:artifacts', 'c:2', 'file:1:README.md'])
  assert.equal(reorderRightStageTab(clamped, 'c:2', 1), clamped)
  assert.equal(reorderRightStageTab(clamped, 'missing', 0), clamped)
  assert.equal(reorderRightStageTab(clamped, 'c:2', Number.NaN), clamped)

  // closeRightStageTabsToRight respects the reordered visual sequence.
  const closedRight = closeRightStageTabsToRight(moved, 'wb:primary:artifacts')
  assert.deepEqual(closedRight.tabs.map(rightStageFrameKey), ['file:1:README.md', 'wb:primary:artifacts'])
})

test('right-stage-view-model 跨会话锁定、子任务父上下文提示与左右交换守卫', () => {
  const en = createWebTranslator('en')
  const groupedUi = groupUiContributions([])
  const conversations = [
    makeConversation(10, { title: 'Parent Task', profileId: 'code', status: 'done' }),
    makeConversation(11, { title: 'Subtask A', profileId: 'code', status: 'working', parentConversationId: 10 }),
  ]

  // 1) rightLocked 为 true 时固定未显式绑定 conversationId 的工作台，并在切到其他主会话后显示 #lockedConv · Artifacts
  const unscopedWb: RightStageFrame = { kind: 'workbench', tab: 'artifacts' }
  assert.equal(
    resolveEffectiveRightWorkbenchConvId({
      frame: unscopedWb,
      primaryConversationId: 20,
      rightLocked: true,
      lockedWorkbenchConversationId: 10,
    }),
    10,
  )
  assert.equal(
    resolveRightFrameLabel({
      frame: unscopedWb,
      conversations,
      primaryConversationId: 20,
      rightLocked: true,
      lockedWorkbenchConversationId: 10,
      groupedUi,
      locale: 'en',
      t: en,
    }),
    '#10 · Artifacts',
  )

  // 2) 子任务在右屏标签条暴露父上下文归属与父对话标题
  const subtaskFrame: RightStageFrame = { kind: 'conversation', conversationId: 11 }
  assert.deepEqual(resolveRightFrameParentInfo(subtaskFrame, conversations), {
    parentId: 10,
    label: '#10 Parent Task',
  })
  const items = buildRightStageTabStripItems({
    rightStage: openRightStageTab(EMPTY_RIGHT_STAGE, subtaskFrame),
    conversations,
    primaryConversationId: 20,
    groupedUi,
    locale: 'en',
    t: en,
  })
  assert.match(items[0]?.title ?? '', /Subtask of #10 Parent Task/)

  // 3) 左右交换合法性与脏态保护
  const wbEligibility = resolveRightFrameSwapEligibility({ frame: unscopedWb })
  assert.equal(wbEligibility.eligible, false)
  assert.equal(wbEligibility.reason, 'unsupported')
  assert.match(resolveRightFrameSwapTooltip(wbEligibility, en), /cannot be swapped/)

  const dirtyEligibility = resolveRightFrameSwapEligibility({
    frame: subtaskFrame,
    primaryDirty: true,
    rightDirty: false,
  })
  assert.equal(dirtyEligibility.eligible, false)
  assert.equal(dirtyEligibility.reason, 'dirty')
  assert.match(resolveRightFrameSwapTooltip(dirtyEligibility, en), /unsaved edits/)

  assert.deepEqual(
    resolveRightFrameSwapEligibility({ frame: subtaskFrame, primaryDirty: false, rightDirty: false }),
    { eligible: true },
  )
})
