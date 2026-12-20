import assert from 'node:assert/strict'
import { test } from 'vitest'
import { makeConversation } from './helpers/fixtures.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions, type RightStageFrame } from '../src/lib/types.js'
import {
  activateRightStageTab, activeRightConversationId, activeRightStageFrame, activeRightWorkbenchTab, annotateRightStageFrame,
  canPromoteRightFrame, closeRightStageTab, closeRightStageTabSet,
  collectRightStageConversationFrameIds, collectRightStageConversationIds, computeRightStageKeptAliveKeys,
  DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT, DEFAULT_WORKBENCH_TAB, EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame, isActiveRightWorkbench, isDuplicateOfPrimaryTarget,
  isOpeningCenterDrawer, isSkillsScopeChanged, MAX_REMEMBERED_TAB_RIGHT_STAGES, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
  MAX_RIGHT_STAGE_TABS, openRightStageTab, parsePluginWorkbenchTab, pinRightStageTab,
  pruneConversationFromRightStageMemory, pruneRightStageFrames, rekeyRightStageDocFrames, removeConversationFromRightStage,
  reorderRightStageTab, replaceActiveRightWorkbenchTab, replaceRightFrameParams, replaceRightStageTab,
  resolveRightWorkbenchConversationId, rightStageActiveAsResolvedTarget, rightStageFrameAsResolvedTarget,
  rightStageFrameKey, setRememberedTabRightStage, shouldPushRightStageFrameHistory,
  type RememberedTabRightStage,
} from '../src/lib/right-stage-model.js'
import {
  promoteTabMru, reconcileClosedActiveKey, rekeyTabCollection, replaceTabInPlace,
} from '../src/lib/tab-group-primitives.js'
import { hydrateTabRightStage, serializeTabRightStage } from '../src/lib/workspace-scene-model.js'
import {
  buildRightStageTabStripItems, resolveEffectiveRightWorkbenchConvId, resolveRightFrameLabel,
  resolveRightFrameParentInfo, resolveRightFrameSwapEligibility, resolveRightFrameSwapTooltip,
} from '../src/conversation/right-stage-view-model.js'

const keysOf = (stage: typeof EMPTY_RIGHT_STAGE) => stage.tabs.map(rightStageFrameKey)

test('帧键映射 + 页签打开/预览/固定/激活/关闭 + 容量淘汰 + 原地更新/投影/保活/移除', () => {
  const keyCases: Array<[RightStageFrame, string]> = [
    [{ kind: 'conversation', conversationId: 9 }, 'c:9'],
    [{ kind: 'workbench', tab: 'artifacts' }, 'wb:primary:artifacts'],
    [{ kind: 'workbench', conversationId: 5, tab: 'changes' }, 'wb:5:changes'],
    [{ kind: 'file', conversationId: 7, path: 'src/App.tsx', startLine: 10 }, 'file:7:src/App.tsx'],
    [{ kind: 'artifact', artifactId: 'art-1', conversationId: 7 }, 'artifact:art-1'],
    [{ kind: 'agent', profileId: 'coder' }, 'a:coder'],
    [{ kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector' }, 'views:builtin:changes/inspector'],
    [{ kind: 'overview' }, 'overview'],
    [{ kind: 'plugins' }, 'settings:plugins'],
  ]
  for (const [frame, expected] of keyCases) assert.equal(rightStageFrameKey(frame), expected)

  let stage = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 1, tab: 'artifacts' })
  stage = openRightStageTab(stage, { kind: 'workbench', conversationId: 1, tab: 'changes' })
  stage = openRightStageTab(stage, { kind: 'conversation', conversationId: 2 })
  assert.deepEqual(keysOf(stage), ['wb:1:artifacts', 'wb:1:changes', 'c:2'])
  assert.equal(stage.activeKey, 'c:2')

  stage = activateRightStageTab(stage, 'wb:1:artifacts')
  assert.ok(stage.activeKey === 'wb:1:artifacts' && stage.mru[0] === 'wb:1:artifacts')

  stage = openRightStageTab(stage, { kind: 'file', conversationId: 1, path: 'src/a.ts', startLine: 10, endLine: 20 }, { mode: 'preview' })
  assert.deepEqual(keysOf(stage), ['wb:1:artifacts', 'file:1:src/a.ts', 'wb:1:changes', 'c:2'])
  assert.ok(stage.previewKey === 'file:1:src/a.ts' && stage.activeKey === 'file:1:src/a.ts')

  stage = activateRightStageTab(stage, 'c:2')
  stage = openRightStageTab(stage, { kind: 'artifact', artifactId: 'art-1', conversationId: 1 }, { mode: 'preview' })
  assert.deepEqual(keysOf(stage), ['wb:1:artifacts', 'artifact:art-1', 'wb:1:changes', 'c:2'])
  assert.ok(stage.previewKey === 'artifact:art-1' && stage.activeKey === 'artifact:art-1')

  stage = pinRightStageTab(stage, 'artifact:art-1')
  assert.equal(stage.previewKey, undefined)
  stage = openRightStageTab(stage, { kind: 'artifact', artifactId: 'art-1', conversationId: 1 }, { mode: 'preview' })
  assert.equal(stage.previewKey, undefined)

  stage = closeRightStageTab(activateRightStageTab(stage, 'artifact:art-1'), 'artifact:art-1')
  assert.equal(stage.activeKey, 'c:2')
  stage = activateRightStageTab(stage, 'wb:1:changes')
  stage = closeRightStageTab(openRightStageTab(stage, { kind: 'conversation', conversationId: 9 }), 'c:9')
  assert.equal(stage.activeKey, 'wb:1:changes')

  stage = closeRightStageTabSet(stage, new Set(['c:2']), 'wb:1:changes')
  assert.deepEqual(keysOf(stage), ['wb:1:artifacts', 'wb:1:changes'])
  stage = closeRightStageTabSet(stage, new Set(['wb:1:changes']), 'wb:1:artifacts')
  assert.deepEqual(keysOf(stage), ['wb:1:artifacts'])

  // Capacity LRU eviction
  let cap = EMPTY_RIGHT_STAGE
  for (let i = 1; i <= MAX_RIGHT_STAGE_TABS + 2; i += 1) cap = openRightStageTab(cap, { kind: 'conversation', conversationId: i })
  assert.ok(cap.tabs.length === MAX_RIGHT_STAGE_TABS && cap.activeKey === `c:${MAX_RIGHT_STAGE_TABS + 2}`)
  assert.ok(!keysOf(cap).includes('c:1') && !keysOf(cap).includes('c:2') && keysOf(cap).includes('c:3'))

  // In-place updates, promotion, conversation collection, keep-alive, removal
  let s = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 5 })
  assert.deepEqual(activeRightStageFrame(s), { kind: 'conversation', conversationId: 5 })
  assert.ok(activeRightWorkbenchTab(s) === undefined && !isActiveRightWorkbench(s))

  s = openRightStageTab(s, { kind: 'workbench', conversationId: 5, tab: 'artifacts' })
  assert.ok(activeRightWorkbenchTab(s) === 'artifacts' && isActiveRightWorkbench(s))
  s = openRightStageTab(s, { kind: 'workbench', conversationId: 5, tab: 'notes' })
  assert.equal(s.tabs.length, 3)
  s = replaceActiveRightWorkbenchTab(s, 'files')
  assert.equal(s.activeKey, 'wb:5:files')
  s = replaceActiveRightWorkbenchTab(s, 'artifacts')
  assert.ok(s.activeKey === 'wb:5:artifacts' && keysOf(s).includes('wb:5:files'))

  s = openRightStageTab(s, { kind: 'file', conversationId: 5, path: 'src/index.ts', startLine: 1 }, { mode: 'preview' })
  const countBefore = s.tabs.length
  s = replaceRightFrameParams(s, { kind: 'file', conversationId: 5, path: 'src/index.ts', startLine: 42, endLine: 55 })
  assert.equal(s.tabs.length, countBefore)
  assert.deepEqual(activeRightStageFrame(s), { kind: 'file', conversationId: 5, path: 'src/index.ts', startLine: 42, endLine: 55 })

  assert.ok(canPromoteRightFrame({ kind: 'conversation', conversationId: 5 }) && canPromoteRightFrame({ kind: 'overview' }))
  assert.ok(!canPromoteRightFrame({ kind: 'workbench', tab: 'artifacts' }) && !canPromoteRightFrame({ kind: 'file', conversationId: 5, path: 'a.ts' }) && !canPromoteRightFrame({ kind: 'artifact', artifactId: 'a1' }))
  assert.ok(rightStageFrameAsResolvedTarget({ kind: 'file', conversationId: 5, path: 'a.ts' }) === null && rightStageActiveAsResolvedTarget(s) === null)
  s = activateRightStageTab(s, 'c:5')
  assert.deepEqual(rightStageActiveAsResolvedTarget(s), { kind: 'conversation', conversationId: 5 })
  assert.equal(activeRightConversationId(s), 5)

  assert.equal(resolveRightWorkbenchConversationId({ kind: 'workbench', tab: DEFAULT_WORKBENCH_TAB }, 99), 99)
  assert.equal(resolveRightWorkbenchConversationId({ kind: 'workbench', conversationId: 5, tab: 'files' }, 99), 5)
  assert.deepEqual(collectRightStageConversationIds(s), [5])
  assert.deepEqual(collectRightStageConversationFrameIds(s), [5])
  const nonConv = openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 5, tab: 'artifacts' }), { kind: 'file', conversationId: 5, path: 'src/index.ts' })
  assert.deepEqual(collectRightStageConversationIds(nonConv), [5])
  assert.deepEqual(collectRightStageConversationFrameIds(nonConv), [])

  assert.ok(MAX_RIGHT_STAGE_KEEPALIVE_FRAMES === 6 && DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT === 8)
  const kept3 = computeRightStageKeptAliveKeys(s, 3)
  assert.ok(kept3.size === 3 && kept3.has('c:5'))
  let crowded = s
  for (let i = 1; i <= 4; i += 1) crowded = openRightStageTab(crowded, { kind: 'file', conversationId: 5, path: `src/f${i}.ts` })
  const keptDefault = computeRightStageKeptAliveKeys(crowded, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES)
  assert.ok(keptDefault.size === MAX_RIGHT_STAGE_KEEPALIVE_FRAMES && keptDefault.has('file:5:src/f4.ts'))
  assert.deepEqual(removeConversationFromRightStage(s, 5), EMPTY_RIGHT_STAGE)
})

test('历史策略、伴随记忆 LRU、主目标去重与插件裁剪', () => {
  const c1: RightStageFrame = { kind: 'conversation', conversationId: 1 }
  const c2: RightStageFrame = { kind: 'conversation', conversationId: 2 }
  const wb: RightStageFrame = { kind: 'workbench', tab: 'artifacts' }
  const f1: RightStageFrame = { kind: 'file', conversationId: 1, path: 'a.ts', startLine: 1 }
  const f2: RightStageFrame = { kind: 'file', conversationId: 1, path: 'a.ts', startLine: 20 }
  const pList: RightStageFrame = { kind: 'plugins' }
  const pItem: RightStageFrame = { kind: 'plugins', pluginId: 'builtin:changes' }
  const skA: RightStageFrame = { kind: 'skills', nodeId: 'local' }
  const skB: RightStageFrame = { kind: 'skills', nodeId: 'remote-1' }

  for (const [prev, next, expected] of [
    [null, c1, true], [c1, null, false], [c1, wb, true], [c1, c2, true],
    [f1, f2, false], [pList, pItem, true], [skA, skB, true],
  ] as const) assert.equal(shouldPushRightStageFrameHistory(prev, next), expected)
  assert.ok(isOpeningCenterDrawer(pList, pItem) && isSkillsScopeChanged(skA, skB))

  let remembered = openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 1, tab: 'artifacts' }), c2)
  remembered = openRightStageTab(remembered, { kind: 'file', conversationId: 1, path: 'README.md' }, { mode: 'preview' })
  assert.equal(MAX_REMEMBERED_TAB_RIGHT_STAGES, 40)
  const mem = new Map<string, RememberedTabRightStage>()
  setRememberedTabRightStage(mem, 'c/1', remembered, true, true, 2)
  setRememberedTabRightStage(mem, 'screen:builtin:notes/library', openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 22 }), false, true, 2)

  const r1 = mem.get('c/1')
  assert.ok(r1?.collapsed && !r1.maximized && r1.stage.tabs.length === 3 && r1.stage.previewKey === 'file:1:README.md')

  setRememberedTabRightStage(mem, 'settings:models', openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 4, tab: 'files' }), false, true, 2, ['file:1:README.md'])
  assert.ok(!mem.has('screen:builtin:notes/library') && mem.has('c/1') && mem.get('settings:models')?.maximized)

  pruneConversationFromRightStageMemory(mem, 2)
  const afterPrune = mem.get('c/1')
  assert.equal(afterPrune?.collapsed, true)
  assert.deepEqual(keysOf(afterPrune!.stage), ['wb:1:artifacts', 'file:1:README.md'])
  setRememberedTabRightStage(mem, 'c/1', EMPTY_RIGHT_STAGE, false, false, 2)
  assert.equal(mem.get('c/1'), undefined)

  // Duplicate & exclude checks across all 5 primary kinds
  const dupCases: Array<[RightStageFrame, Parameters<typeof isDuplicateOfPrimaryTarget>[1], boolean]> = [
    [{ kind: 'workbench', conversationId: 1, tab: 'artifacts' }, c1, false],
    [{ kind: 'file', conversationId: 1, path: 'README.md' }, c1, false],
    [{ kind: 'artifact', artifactId: 'a1', conversationId: 1 }, c1, false],
    [c1, c1, true], [c2, c1, false],
    [{ kind: 'overview' }, { kind: 'overview' }, true],
    [{ kind: 'overview', params: { bucket: 'running' } }, { kind: 'overview' }, false],
    [{ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } }, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } }, true],
    [{ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'b.md' } }, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } }, false],
    [pItem, pItem, true], [pItem, pList, false],
    [{ kind: 'agent', profileId: 'coder' }, { kind: 'agent', profileId: 'coder' }, true],
    [{ kind: 'agent', profileId: 'coder', cwd: '/b' }, { kind: 'agent', profileId: 'coder', cwd: '/a' }, false],
  ]
  for (const [frame, primary, exp] of dupCases) assert.equal(isDuplicateOfPrimaryTarget(frame, primary), exp)

  assert.deepEqual(keysOf(excludePrimaryTargetFrame(openRightStageTab(remembered, c1), c1)), ['wb:1:artifacts', 'c:2', 'file:1:README.md'])
  let multi = openRightStageTab(EMPTY_RIGHT_STAGE, wb)
  for (const f of [
    { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } },
    pItem, { kind: 'overview' }, { kind: 'agent', profileId: 'coder' },
  ] as RightStageFrame[]) multi = openRightStageTab(multi, f)

  assert.deepEqual(keysOf(excludePrimaryTargetFrame(multi, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } })), ['wb:primary:artifacts', 'settings:plugins', 'overview', 'a:coder'])
  assert.deepEqual(keysOf(excludePrimaryTargetFrame(multi, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'b.md' } })), ['wb:primary:artifacts', 'views:builtin:notes/library', 'settings:plugins', 'overview', 'a:coder'])
  assert.deepEqual(keysOf(excludePrimaryTargetFrame(multi, pItem)), ['wb:primary:artifacts', 'views:builtin:notes/library', 'overview', 'a:coder'])
  assert.deepEqual(keysOf(excludePrimaryTargetFrame(multi, { kind: 'overview' })), ['wb:primary:artifacts', 'views:builtin:notes/library', 'settings:plugins', 'a:coder'])
  assert.deepEqual(keysOf(excludePrimaryTargetFrame(multi, { kind: 'agent', profileId: 'coder' })), ['wb:primary:artifacts', 'views:builtin:notes/library', 'settings:plugins', 'overview'])

  assert.deepEqual(parsePluginWorkbenchTab('plugin:builtin:changes/diff'), { pluginId: 'builtin:changes', panelId: 'diff' })
  assert.equal(parsePluginWorkbenchTab('artifacts'), null)
  let pluginStage = openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, wb), { kind: 'workbench', tab: 'plugin:builtin:changes/diff' })
  pluginStage = openRightStageTab(pluginStage, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
  const prunedPlugins = pruneRightStageFrames(pluginStage, (frame) =>
    frame.kind === 'screen' ? frame.pluginId === 'builtin:notes' : frame.kind === 'workbench' && parsePluginWorkbenchTab(frame.tab)?.pluginId === 'builtin:changes')
  assert.deepEqual(keysOf(prunedPlugins), ['wb:primary:artifacts'])
})

test('replaceRightStageTab、reorderRightStageTab 与 right-stage-view-model 锁定/子任务/交换守卫', () => {
  // replaceRightStageTab
  const base = activateRightStageTab(
    openRightStageTab(
      openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 1, tab: 'files' }), { kind: 'agent', profileId: 'notes' }, { mode: 'preview' }),
      { kind: 'overview' },
    ),
    'a:notes',
  )
  assert.equal(base.previewKey, 'a:notes')

  const committed = replaceRightStageTab(base, 'a:notes', { kind: 'conversation', conversationId: 99 }, { mode: 'pinned' })
  assert.deepEqual(keysOf(committed), ['wb:1:files', 'c:99', 'overview'])
  assert.ok(committed.activeKey === 'c:99' && committed.previewKey === undefined && committed.mru[0] === 'c:99' && !committed.mru.includes('a:notes'))

  const switched = replaceRightStageTab(base, 'a:notes', { kind: 'agent', profileId: 'coder' })
  assert.deepEqual(keysOf(switched), ['wb:1:files', 'a:coder', 'overview'])
  assert.ok(switched.activeKey === 'a:coder' && switched.previewKey === 'a:coder')

  const envUpdated = replaceRightStageTab(switched, 'a:coder', { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' })
  assert.ok(envUpdated.previewKey === 'a:coder')
  assert.deepEqual(envUpdated.tabs[1], { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' })

  let both = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 99 }, { mode: 'preview' })
  both = openRightStageTab(both, { kind: 'agent', profileId: 'notes' }, { mode: 'pinned' })
  const deduped = replaceRightStageTab(both, 'a:notes', { kind: 'conversation', conversationId: 99 })
  assert.deepEqual(keysOf(deduped), ['c:99'])
  assert.ok(deduped.activeKey === 'c:99' && deduped.previewKey === undefined)

  const fallback = replaceRightStageTab(EMPTY_RIGHT_STAGE, 'a:notes', { kind: 'conversation', conversationId: 42 }, { mode: 'pinned' })
  assert.deepEqual(keysOf(fallback), ['c:42'])

  // reorderRightStageTab
  let re = openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', tab: 'artifacts' }), { kind: 'conversation', conversationId: 2 })
  re = openRightStageTab(re, { kind: 'file', conversationId: 1, path: 'README.md' }, { mode: 'preview' })
  const moved = reorderRightStageTab(re, 'file:1:README.md', 0)
  assert.deepEqual(keysOf(moved), ['file:1:README.md', 'wb:primary:artifacts', 'c:2'])
  assert.ok(moved.activeKey === 'file:1:README.md' && moved.previewKey === 'file:1:README.md')
  assert.deepEqual(moved.mru, re.mru)
  const clamped = reorderRightStageTab(moved, 'file:1:README.md', 99)
  assert.deepEqual(keysOf(clamped), ['wb:primary:artifacts', 'c:2', 'file:1:README.md'])
  assert.ok(reorderRightStageTab(clamped, 'c:2', 1) === clamped && reorderRightStageTab(clamped, 'missing', 0) === clamped && reorderRightStageTab(clamped, 'c:2', Number.NaN) === clamped)
  const closed = closeRightStageTabSet(activateRightStageTab(moved, 'c:2'), new Set(['c:2']), 'wb:primary:artifacts')
  assert.deepEqual(keysOf(closed), ['file:1:README.md', 'wb:primary:artifacts'])
  assert.equal(closed.activeKey, 'wb:primary:artifacts')

  // right-stage-view-model
  const en = createWebTranslator('en'), groupedUi = groupUiContributions([])
  const conversations = [
    makeConversation(10, { title: 'Parent Task', profileId: 'code', status: 'done' }),
    makeConversation(11, { title: 'Subtask A', profileId: 'code', status: 'working', parentConversationId: 10 }),
  ]
  const unscopedWb: RightStageFrame = { kind: 'workbench', tab: 'artifacts' }
  assert.equal(resolveEffectiveRightWorkbenchConvId({ frame: unscopedWb, primaryConversationId: 20, rightLocked: true, lockedWorkbenchConversationId: 10 }), 10)
  assert.equal(resolveRightFrameLabel({ frame: unscopedWb, conversations, primaryConversationId: 20, rightLocked: true, lockedWorkbenchConversationId: 10, groupedUi, locale: 'en', t: en }), '#10 · Artifacts')

  const subtaskFrame: RightStageFrame = { kind: 'conversation', conversationId: 11 }
  assert.deepEqual(resolveRightFrameParentInfo(subtaskFrame, conversations), { parentId: 10, label: '#10 Parent Task' })
  const items = buildRightStageTabStripItems({ rightStage: openRightStageTab(EMPTY_RIGHT_STAGE, subtaskFrame), conversations, primaryConversationId: 20, groupedUi, locale: 'en', t: en })
  assert.match(items[0]?.title ?? '', /Subtask of #10 Parent Task/)

  const wbElig = resolveRightFrameSwapEligibility({ frame: unscopedWb })
  assert.ok(!wbElig.eligible && wbElig.reason === 'unsupported')
  assert.match(resolveRightFrameSwapTooltip(wbElig, en), /cannot be swapped/)
  const dirtyElig = resolveRightFrameSwapEligibility({ frame: subtaskFrame, primaryDirty: true, rightDirty: false })
  assert.ok(!dirtyElig.eligible && dirtyElig.reason === 'dirty')
  assert.match(resolveRightFrameSwapTooltip(dirtyElig, en), /unsaved edits/)
  assert.deepEqual(resolveRightFrameSwapEligibility({ frame: subtaskFrame, primaryDirty: false, rightDirty: false }), { eligible: true })
})


test('workspaceTabs doc frames derive right-stage keys from keyParams and stay independent', () => {
  const screens = [
    {
      pluginId: 'builtin:notes',
      spec: { id: 'library', workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'] } },
    },
    { pluginId: 'builtin:changes', spec: { id: 'inspector' } },
  ]
  const noteA = annotateRightStageFrame({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/a.md' } }, screens)
  const noteB = annotateRightStageFrame({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/b.md' } }, screens)
  const plain = annotateRightStageFrame({ kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector', params: { conv: '1' } }, screens)
  assert.equal(rightStageFrameKey(noteA), 'views:builtin:notes/library?path=inbox%2Fa.md')
  assert.equal(rightStageFrameKey(noteB), 'views:builtin:notes/library?path=inbox%2Fb.md')
  assert.equal(rightStageFrameKey(plain), 'views:builtin:changes/inspector')

  let stage = openRightStageTab(EMPTY_RIGHT_STAGE, noteA, { mode: 'pinned' })
  stage = openRightStageTab(stage, noteB, { mode: 'pinned' })
  assert.equal(stage.tabs.length, 2)
  assert.deepEqual(keysOf(stage), [
    'views:builtin:notes/library?path=inbox%2Fa.md',
    'views:builtin:notes/library?path=inbox%2Fb.md',
  ])
  assert.equal(stage.activeKey, 'views:builtin:notes/library?path=inbox%2Fb.md')
  const reopened = openRightStageTab(stage, noteA, { mode: 'pinned' })
  assert.equal(reopened.tabs.length, 2)
  assert.equal(reopened.activeKey, 'views:builtin:notes/library?path=inbox%2Fa.md')

  // Persisted single-slot frame rekeys once the plugin catalog knows keyParams.
  const legacy = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/a.md' } })
  const rekeyed = rekeyRightStageDocFrames(legacy, screens)
  assert.equal(rekeyed.stage.activeKey, 'views:builtin:notes/library?path=inbox%2Fa.md')
  assert.equal(rekeyed.rekeyed.get('views:builtin:notes/library'), 'views:builtin:notes/library?path=inbox%2Fa.md')
  assert.equal(rightStageFrameKey(rekeyed.stage.tabs[0]!), rekeyed.stage.activeKey)

  // Persisted multi-document right-stage tabs survive reload before spec catalog hydrates, then rekey canonically.
  const persisted = serializeTabRightStage({ stage, collapsed: false, maximized: false })
  assert.ok(persisted !== undefined && persisted.tabs.length === 2)
  const hydrated = hydrateTabRightStage(persisted)!
  assert.equal(hydrated.stage.tabs.length, 2)
  const rehydrated = rekeyRightStageDocFrames(hydrated.stage, screens)
  assert.deepEqual(rehydrated.stage.tabs.map(rightStageFrameKey), [
    'views:builtin:notes/library?path=inbox%2Fa.md',
    'views:builtin:notes/library?path=inbox%2Fb.md',
  ])
  assert.equal(rehydrated.stage.activeKey, 'views:builtin:notes/library?path=inbox%2Fb.md')
})

test('tab-group-primitives: promoteTabMru, reconcileClosedActiveKey, replaceTabInPlace, and rekeyTabCollection', () => {
  type Item = { key: string; pinned?: boolean }
  const keyOf = (i: Item) => i.key
  const items: Item[] = [{ key: 'a' }, { key: 'b' }, { key: 'c' }]

  assert.deepEqual(promoteTabMru(['b', 'stale'], items, keyOf, { promoteKey: 'c', appendMissing: true }), ['c', 'b', 'a'])
  assert.deepEqual(promoteTabMru(['b', 'a'], items, keyOf, { dropKey: 'b', appendMissing: false }), ['a'])

  // Neighbor order & MRU fallback policies
  assert.equal(reconcileClosedActiveKey(items, [items[0]!, items[2]!], 'b', keyOf, { mru: ['a'], neighborOrder: 'right-then-left' }), 'a')
  assert.equal(reconcileClosedActiveKey(items, [items[0]!, items[2]!], 'b', keyOf, { neighborOrder: 'left-then-right' }), 'a')
  assert.equal(reconcileClosedActiveKey(items, [items[0]!, items[2]!], 'b', keyOf, { neighborOrder: 'right-then-left' }), 'c')
  assert.equal(reconcileClosedActiveKey(items, [items[0]!, items[2]!], 'b', keyOf, { fallbackActiveKey: 'c', mru: ['a'] }), 'c')

  // In-place replacement drops old key from MRU and promotes new key unless fixed
  const replaced = replaceTabInPlace(items, ['b', 'a', 'c'], 1, { key: 'x' }, keyOf, { appendMissingMru: false })
  assert.deepEqual(replaced.tabs.map(keyOf), ['a', 'x', 'c'])
  assert.deepEqual([replaced.activeKey, replaced.mru], ['x', ['x', 'a', 'c']])
  const replacedFixed = replaceTabInPlace(items, ['b', 'a', 'c'], 1, { key: 'x' }, keyOf, { isFixed: true })
  assert.deepEqual([replacedFixed.activeKey, replacedFixed.mru], ['x', ['a', 'c']])

  // Rekeying deduplicates colliding keys via mergeCollision and remaps active/mru/preview
  const rekeyed = rekeyTabCollection(
    { tabs: [{ key: 'raw-1' }, { key: 'raw-2', pinned: true }, { key: 'keep' }], activeKey: 'raw-1', mru: ['raw-2', 'raw-1', 'keep'], previewKey: 'raw-1' },
    keyOf,
    (it) => (it.key.startsWith('raw-') ? { ...it, key: 'canon' } : it),
    (existing, incoming) => (incoming.pinned ? { ...existing, pinned: true } : existing),
  )
  assert.deepEqual(rekeyed.tabs, [{ key: 'canon', pinned: true }, { key: 'keep' }])
  assert.deepEqual([rekeyed.activeKey, rekeyed.previewKey, rekeyed.mru], ['canon', 'canon', ['canon', 'keep']])
  assert.deepEqual([...rekeyed.rekeyed.entries()], [['raw-1', 'canon'], ['raw-2', 'canon']])
})
