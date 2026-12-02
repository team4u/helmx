/**
 * right-stage-model 纯函数单元测试（pure 池）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activeRightWorkbenchTab,
  CHAT_SURFACE_TAB,
  collectRightStageConversationIds,
  DEFAULT_WORKBENCH_TAB,
  getRememberedConversationRightStage,
  isCompanionRightStage,
  isOpeningCenterDrawer,
  isRightStageFrameKeepAlive,
  isSkillsScopeChanged,
  MAX_RIGHT_STAGE_DEPTH,
  popRightStageFrame,
  pruneConversationFromRightStageMemory,
  pushRightStageFrame,
  removeConversationFromRightStage,
  replaceTopRightStageFrame,
  resolveRightWorkbenchConversationId,
  rightStageFrameKey,
  rightStageTopAsResolvedTarget,
  setRememberedConversationRightStage,
  shouldPushRightStageHistory,
  truncateRightStageStack,
  updateTopRightTab,
} from '../src/lib/right-stage-model.js'
import type { RightStageFrame } from '../src/lib/types.js'

const TIMEOUT = { timeout: 60_000 } as const

test('right-stage-model 纯函数契约：压栈去重截断、替换栈顶、深度上限 5、表面页签与删除清理', TIMEOUT, () => {
  let stack: RightStageFrame[] = []
  for (let id = 1; id <= MAX_RIGHT_STAGE_DEPTH + 2; id += 1) {
    stack = pushRightStageFrame(stack, { kind: 'conversation', conversationId: id })
  }
  assert.equal(stack.length, MAX_RIGHT_STAGE_DEPTH, '超限时丢弃最底层')
  assert.deepEqual(
    stack.map((f) => (f.kind === 'conversation' ? f.conversationId : -1)),
    [3, 4, 5, 6, 7],
  )
  assert.equal(isRightStageFrameKeepAlive(stack.length, 0), false)
  assert.equal(isRightStageFrameKeepAlive(stack.length, 1), false)
  assert.equal(isRightStageFrameKeepAlive(stack.length, 2), true)
  assert.equal(isRightStageFrameKeepAlive(stack.length, 4), true)

  stack = pushRightStageFrame(stack, { kind: 'conversation', conversationId: 4, tab: 'changes' })
  assert.deepEqual(stack, [
    { kind: 'conversation', conversationId: 3 },
    { kind: 'conversation', conversationId: 4, tab: 'changes' },
  ])

  assert.equal(activeRightWorkbenchTab(stack), 'changes')
  stack = updateTopRightTab(stack, CHAT_SURFACE_TAB)
  assert.deepEqual(stack, [
    { kind: 'conversation', conversationId: 3 },
    { kind: 'conversation', conversationId: 4 },
  ])
  assert.equal(activeRightWorkbenchTab(stack), undefined)

  stack = replaceTopRightStageFrame(stack, { kind: 'workbench', tab: ' artifacts ' })
  assert.deepEqual(stack, [
    { kind: 'conversation', conversationId: 3 },
    { kind: 'workbench', tab: DEFAULT_WORKBENCH_TAB },
  ])
  assert.equal(activeRightWorkbenchTab(stack), DEFAULT_WORKBENCH_TAB)
  assert.equal(rightStageTopAsResolvedTarget(stack), null)

  stack = updateTopRightTab(stack, CHAT_SURFACE_TAB)
  assert.deepEqual(stack, [
    { kind: 'conversation', conversationId: 3 },
    { kind: 'workbench', tab: DEFAULT_WORKBENCH_TAB },
  ])

  const mixed: RightStageFrame[] = [
    { kind: 'workbench', tab: 'artifacts' },
    { kind: 'conversation', conversationId: 67, tab: 'changes' },
    { kind: 'workbench', tab: 'artifacts' },
    { kind: 'workbench', conversationId: 88, tab: 'artifacts' },
  ]
  assert.equal(resolveRightWorkbenchConversationId(mixed, 0, 10), 10)
  assert.equal(resolveRightWorkbenchConversationId(mixed, 1, 10), 67)
  assert.equal(resolveRightWorkbenchConversationId(mixed, 2, 10), 67)
  assert.equal(resolveRightWorkbenchConversationId(mixed, 3, 10), 88)

  assert.deepEqual(popRightStageFrame(mixed), mixed.slice(0, 3))
  assert.deepEqual(truncateRightStageStack(mixed, 1), mixed.slice(0, 2))
  assert.equal(rightStageFrameKey({ kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector' }), 'views:builtin:changes/inspector')
  assert.deepEqual(rightStageTopAsResolvedTarget([{ kind: 'conversation', conversationId: 42, tab: 'changes' }]), {
    kind: 'conversation',
    conversationId: 42,
  })

  const pruned = removeConversationFromRightStage(
    [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 67 },
      { kind: 'workbench', conversationId: 67, tab: 'artifacts' },
    ],
    67,
  )
  assert.deepEqual(pruned, [{ kind: 'workbench', tab: 'artifacts' }])

  assert.deepEqual(
    collectRightStageConversationIds([
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 67 },
      { kind: 'workbench', conversationId: 67, tab: 'artifacts' },
      { kind: 'workbench', conversationId: 88, tab: 'changes' },
    ]),
    [67, 88],
    '应同时收集 conversation 与携带 conversationId 的 workbench 帧并去重',
  )
})

test('right-stage-model 历史策略与伴随判据', TIMEOUT, () => {
  const c1: RightStageFrame = { kind: 'conversation', conversationId: 2 }
  const c1Changes: RightStageFrame = { kind: 'conversation', conversationId: 2, tab: 'changes' }
  const wb: RightStageFrame = { kind: 'workbench', tab: 'artifacts' }
  const pluginsList: RightStageFrame = { kind: 'plugins' }
  const pluginItem: RightStageFrame = { kind: 'plugins', pluginId: 'builtin:changes' }
  const skillsNodeA: RightStageFrame = { kind: 'skills', nodeId: 'local' }
  const skillsNodeB: RightStageFrame = { kind: 'skills', nodeId: 'remote-1' }

  assert.equal(shouldPushRightStageHistory([], [c1]), true)
  assert.equal(shouldPushRightStageHistory([c1], [c1, wb]), true)
  assert.equal(shouldPushRightStageHistory([c1, wb], [c1]), false)
  assert.equal(shouldPushRightStageHistory([c1], [c1Changes]), false, '同帧内切表面 tab 不额外 push 历史')
  assert.equal(shouldPushRightStageHistory([pluginsList], [pluginItem]), true)
  assert.equal(isOpeningCenterDrawer(pluginsList, pluginItem), true)
  assert.equal(isSkillsScopeChanged(skillsNodeA, skillsNodeB), true)
  assert.equal(shouldPushRightStageHistory([skillsNodeA], [skillsNodeB]), true)

  const convs = [
    { id: 1, parentConversationId: undefined },
    { id: 2, parentConversationId: 1 },
    { id: 3, parentConversationId: undefined },
  ]
  assert.equal(isCompanionRightStage([{ kind: 'workbench', tab: 'artifacts' }], 1, convs), true)
  assert.equal(isCompanionRightStage([{ kind: 'workbench', conversationId: 1, tab: 'changes' }], 1, convs), true)
  assert.equal(isCompanionRightStage([{ kind: 'workbench', conversationId: 3, tab: 'changes' }], 1, convs), false)
  assert.equal(isCompanionRightStage([{ kind: 'conversation', conversationId: 2 }], 1, convs), true)
  assert.equal(isCompanionRightStage([{ kind: 'conversation', conversationId: 3 }], 1, convs), false)
  assert.equal(isCompanionRightStage([{ kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector' }], 1, convs), false)
})

test('right-stage-model 按会话记忆纯函数契约：LRU 淘汰、浅拷贝隔离、空栈清理与删除级联裁剪', TIMEOUT, () => {
  const memory = new Map<number, RightStageFrame[]>()
  setRememberedConversationRightStage(memory, 1, [{ kind: 'workbench', tab: ' artifacts ' }], 2)
  setRememberedConversationRightStage(memory, 2, [{ kind: 'conversation', conversationId: 22 }], 2)

  const copy1 = getRememberedConversationRightStage(memory, 1)
  assert.deepEqual(copy1, [{ kind: 'workbench', tab: 'artifacts' }])
  copy1!.push({ kind: 'conversation', conversationId: 999 })
  assert.deepEqual(getRememberedConversationRightStage(memory, 1), [{ kind: 'workbench', tab: 'artifacts' }])

  setRememberedConversationRightStage(memory, 3, [{ kind: 'workbench', tab: 'changes' }, { kind: 'conversation', conversationId: 33 }], 2)
  assert.equal(getRememberedConversationRightStage(memory, 2), undefined)
  assert.deepEqual(getRememberedConversationRightStage(memory, 1), [{ kind: 'workbench', tab: 'artifacts' }])

  setRememberedConversationRightStage(memory, 1, [], 2)
  assert.equal(getRememberedConversationRightStage(memory, 1), undefined)

  setRememberedConversationRightStage(memory, 10, [
    { kind: 'workbench', tab: 'artifacts' },
    { kind: 'conversation', conversationId: 33 },
    { kind: 'workbench', conversationId: 33, tab: 'changes' },
  ], 10)
  setRememberedConversationRightStage(memory, 20, [
    { kind: 'conversation', conversationId: 33 },
  ], 10)
  pruneConversationFromRightStageMemory(memory, 33)
  assert.equal(getRememberedConversationRightStage(memory, 33), undefined)
  assert.deepEqual(getRememberedConversationRightStage(memory, 10), [{ kind: 'workbench', tab: 'artifacts' }])
  assert.equal(getRememberedConversationRightStage(memory, 20), undefined)
})
