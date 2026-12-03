/** Pure domain unit tests for the unified right-stage tab group model. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activateRightStageTab,
  activeRightConversationId,
  activeRightStageFrame,
  activeRightWorkbenchTab,
  canPromoteRightFrame,
  CHAT_SURFACE_TAB,
  closeAllRightStageTabs,
  closeOtherRightStageTabs,
  closeRightStageTab,
  closeRightStageTabsToRight,
  collectRightStageConversationIds,
  computeRightStageKeptAliveKeys,
  DEFAULT_WORKBENCH_TAB,
  EMPTY_RIGHT_STAGE,
  getRememberedConversationRightStage,
  isActiveRightWorkbench,
  isCompanionRightStage,
  isOpeningCenterDrawer,
  isSkillsScopeChanged,
  MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
  MAX_RIGHT_STAGE_TABS,
  openRightStageTab,
  pinRightStageTab,
  pruneConversationFromRightStageMemory,
  removeConversationFromRightStage,
  replaceActiveRightWorkbenchTab,
  replaceRightFrameParams,
  resolveRightWorkbenchConversationId,
  rightStageActiveAsResolvedTarget,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  setRememberedConversationRightStage,
  shouldPushRightStageFrameHistory,
  updateActiveRightConversationTab,
  type RightStageState,
} from '../src/lib/right-stage-model.js'
import type { RightStageFrame } from '../src/lib/types.js'

const TIMEOUT = { timeout: 60_000 } as const

test('right-stage-model 帧键映射（含扁平工作台、文件、产物、会话与中心帧）', TIMEOUT, () => {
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

test('right-stage-model 非重排页签打开/预览复用/固定/激活与关闭操作', TIMEOUT, () => {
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

  // 5. 关闭当前激活页签优先落到右侧邻居，再回退左侧邻居
  stage = activateRightStageTab(stage, 'artifact:art-1')
  stage = closeRightStageTab(stage, 'artifact:art-1')
  assert.equal(stage.activeKey, 'wb:1:changes')
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), ['wb:1:artifacts', 'wb:1:changes', 'c:2'])

  // 6. 关闭右侧 & 关闭其他 & 全部关闭
  stage = closeRightStageTabsToRight(stage, 'wb:1:changes')
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), ['wb:1:artifacts', 'wb:1:changes'])
  stage = closeOtherRightStageTabs(stage, 'wb:1:artifacts')
  assert.deepEqual(stage.tabs.map(rightStageFrameKey), ['wb:1:artifacts'])
  assert.equal(stage.activeKey, 'wb:1:artifacts')
  stage = closeAllRightStageTabs()
  assert.deepEqual(stage, EMPTY_RIGHT_STAGE)
})

test('right-stage-model 容量上限 MAX_RIGHT_STAGE_TABS 淘汰最久未用页签', TIMEOUT, () => {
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

test('right-stage-model 原地更新（对话表面tab、工作台面板、参数替换）与投影/保活/移除', TIMEOUT, () => {
  let stage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 5 })
  stage = updateActiveRightConversationTab(stage, 'changes')
  assert.deepEqual(activeRightStageFrame(stage), { kind: 'conversation', conversationId: 5, tab: 'changes' })
  assert.equal(activeRightWorkbenchTab(stage), 'changes')
  assert.equal(isActiveRightWorkbench(stage), true)
  stage = updateActiveRightConversationTab(stage, CHAT_SURFACE_TAB)
  assert.deepEqual(activeRightStageFrame(stage), { kind: 'conversation', conversationId: 5 })
  assert.equal(activeRightWorkbenchTab(stage), undefined)
  assert.equal(isActiveRightWorkbench(stage), false)

  // 工作台原地切面板与切向已存在的同行页签
  stage = openRightStageTab(stage, { kind: 'workbench', conversationId: 5, tab: 'artifacts' })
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
  const kept = computeRightStageKeptAliveKeys(stage, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES)
  assert.equal(kept.size, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES)
  assert.equal(kept.has('c:5'), true)

  // 删除会话 #5 会同时清掉绑定 #5 的会话/工作台/文件标签
  const pruned = removeConversationFromRightStage(stage, 5)
  assert.deepEqual(pruned, EMPTY_RIGHT_STAGE)
})

test('right-stage-model 历史策略（shouldPushRightStageFrameHistory）与伴随判定/记忆', TIMEOUT, () => {
  const c1: RightStageFrame = { kind: 'conversation', conversationId: 1 }
  const c1Changes: RightStageFrame = { kind: 'conversation', conversationId: 1, tab: 'changes' }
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
  assert.equal(shouldPushRightStageFrameHistory(c1, c1Changes), false)
  assert.equal(shouldPushRightStageFrameHistory(fileLine1, fileLine20), false)
  assert.equal(shouldPushRightStageFrameHistory(pluginsList, pluginItem), true)
  assert.equal(isOpeningCenterDrawer(pluginsList, pluginItem), true)
  assert.equal(isSkillsScopeChanged(skillsNodeA, skillsNodeB), true)
  assert.equal(shouldPushRightStageFrameHistory(skillsNodeA, skillsNodeB), true)

  const convs = [
    { id: 1, parentConversationId: undefined },
    { id: 2, parentConversationId: 1 },
    { id: 3, parentConversationId: undefined },
  ]
  let companionStage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 1, tab: 'artifacts' })
  companionStage = openRightStageTab(companionStage, { kind: 'conversation', conversationId: 2 })
  companionStage = openRightStageTab(companionStage, { kind: 'file', conversationId: 1, path: 'README.md' }, { mode: 'preview' })
  assert.equal(isCompanionRightStage(companionStage, 1, convs), true)

  // 混入独立中心或无关根会话即不再视为纯伴随组
  const mixedWithOverview = openRightStageTab(companionStage, { kind: 'overview' })
  assert.equal(isCompanionRightStage(mixedWithOverview, 1, convs), false)
  const mixedWithRootConv = openRightStageTab(companionStage, { kind: 'conversation', conversationId: 3 })
  assert.equal(isCompanionRightStage(mixedWithRootConv, 1, convs), false)

  // 会话伴随记忆 LRU（存完整 RightStageState，浅拷贝隔离，删会话联动裁剪）
  const memory = new Map<number, RightStageState>()
  setRememberedConversationRightStage(memory, 1, companionStage, 2)
  const conv3Stage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 22 })
  setRememberedConversationRightStage(memory, 3, conv3Stage, 2)

  const restored1 = getRememberedConversationRightStage(memory, 1)
  assert.equal(restored1?.tabs.length, 3)
  assert.equal(restored1?.previewKey, 'file:1:README.md')

  // 写入第 3 条会淘汰最旧的 #3（因为刚才读过 #1 刷新了 LRU）
  setRememberedConversationRightStage(memory, 4, openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 4, tab: 'files' }), 2)
  assert.equal(getRememberedConversationRightStage(memory, 3), undefined)
  assert.notEqual(getRememberedConversationRightStage(memory, 1), undefined)

  // 删子会话 #2 仅裁剪 #1 中的 c:2，保留其工作台与文件标签
  pruneConversationFromRightStageMemory(memory, 2)
  const afterPrune = getRememberedConversationRightStage(memory, 1)
  assert.deepEqual(afterPrune?.tabs.map(rightStageFrameKey), ['wb:1:artifacts', 'file:1:README.md'])
  setRememberedConversationRightStage(memory, 1, EMPTY_RIGHT_STAGE, 2)
  assert.equal(getRememberedConversationRightStage(memory, 1), undefined)
})
