import assert from 'node:assert/strict'
import { test } from 'vitest'
import { makeConversation } from './helpers/fixtures.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions, type RightStageFrame } from '../src/lib/types.js'
import {
  activateRightStageTab, activeRightConversationId, activeRightStageFrame, activeRightWorkbenchTab, annotateRightStageFrame, bindRightWorkbenchFrames,
  canPromoteRightFrame, closeRightStageTab, closeRightStageTabSet,
  collectRightStageConversationFrameIds, collectRightStageConversationIds, computeRightStageWindows,
  DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT, DEFAULT_WORKBENCH_TAB, EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame, isActiveRightWorkbench, isDuplicateOfPrimaryTarget,
  isOpeningCenterDrawer, isSkillsScopeChanged, MAX_REMEMBERED_TAB_RIGHT_STAGES, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
  MAX_RIGHT_STAGE_TABS, openRightStageTab, parsePluginWorkbenchTab, pinRightStageTab,
  mapRememberedStages, pruneRightStageFrames, rekeyRightStageDocFrames, removeConversationFromRightStage,
  reorderRightStageTab, replaceActiveRightWorkbenchTab, replaceRightFrameParams, replaceRightStageTab,
  resolveRightWorkbenchConversationId, rightStageActiveAsResolvedTarget, rightStageFrameAsResolvedTarget,
  rightStageFrameKey, setRememberedTabRightStage, shouldPushRightStageFrameHistory, trimRememberedStages,
  type RememberedTabRightStage, type RightStageState, type RightStageWindow,
} from '../src/lib/right-stage-model.js'
import { hydrateTabRightStage, serializeTabRightStage } from '../src/lib/workspace-scene-model.js'
import {
  buildRightStageTabStripItems, resolveRightFrameLabel,
  resolveRightFrameParentInfo,
} from '../src/conversation/right-stage-view-model.js'

const keysOf = (stage: typeof EMPTY_RIGHT_STAGE) => stage.tabs.map(rightStageFrameKey)

test('closing the active frame promotes only its MRU source, not its strip neighbour', () => {
  const tabs = [1, 2, 3, 4].map(conversationId => ({ kind: 'conversation' as const, conversationId }))
  const stage = { tabs, activeKey: 'c:1', mru: ['c:1', 'c:4', 'c:3', 'c:2'] }
  assert.deepEqual(closeRightStageTab(stage, 'c:1').mru, ['c:4', 'c:3', 'c:2'])
  assert.deepEqual(closeRightStageTabSet(stage, new Set(['c:1']), 'c:3').mru, ['c:3', 'c:4', 'c:2'])
})

test('帧键映射 + 页签打开/预览/固定/激活/关闭 + 容量淘汰 + 原地更新/投影/保活/移除', () => {
  const keyCases: Array<[RightStageFrame, string]> = [
    [{ kind: 'conversation', conversationId: 9 }, 'c:9'],
    [{ kind: 'workbench', tab: 'artifacts' }, 'wb:primary:artifacts'],
    [{ kind: 'workbench', conversationId: 5, tab: 'changes' }, 'wb:5:changes'],
    [{ kind: 'file', conversationId: 7, path: 'src/App.tsx', startLine: 10 }, 'file:7:src/App.tsx'],
    [{ kind: 'artifact', artifactId: 'art-1', conversationId: 7 }, 'artifact:art-1'],
    [{ kind: 'agent', profileId: 'coder' }, 'a:new'],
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

  assert.equal(DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT, 8)
  assert.deepEqual(removeConversationFromRightStage(s, 5), EMPTY_RIGHT_STAGE)
})

test('跨主标签预览共用六帧预算，保留最近实例并裁剪已移除布局', () => {
  const parked = new Map<string, RightStageState>()
  let windows: readonly RightStageWindow[] = []
  let id = 0
  const visit = (ownerKey: string, stage: RightStageState) => {
    windows = computeRightStageWindows({ stage, ownerKey, open: stage.tabs.length > 0, previous: windows,
      dirtyKeys: new Set(), getParkedStage: key => parked.get(key), nextId: () => ++id })
  }
  const file = { kind: 'file', conversationId: 1, path: 'same.md' } as const
  const stage = openRightStageTab(EMPTY_RIGHT_STAGE, file)
  for (let i = 1; i <= MAX_RIGHT_STAGE_KEEPALIVE_FRAMES; i++) {
    visit(`c/${i}`, stage)
    parked.set(`c/${i}`, stage)
  }
  const expected = windows.slice(0, 5)
  assert.equal(windows.length, 6)
  visit('c/7', openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 42 }))
  assert.equal(windows.length, 6, 'conversation windows use their own budget')
  const panel = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 7, tab: 'artifacts' })
  visit('c/7', panel)
  assert.equal(windows[0]?.frameKey, 'wb:7:artifacts')
  assert.deepEqual(windows.slice(1), expected)
  visit('c/8', EMPTY_RIGHT_STAGE)
  assert.deepEqual(windows, expected)
  parked.delete('c/6')
  visit('c/8', EMPTY_RIGHT_STAGE)
  assert.deepEqual(windows, expected.slice(1))
  visit('c/5', stage)
  assert.ok(windows[0] === expected[1])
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
  setRememberedTabRightStage(mem, 'c/1', remembered, true, true)
  setRememberedTabRightStage(mem, 'screen:builtin:notes/library', openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 22 }), false, true)

  const r1 = mem.get('c/1')
  assert.ok(r1?.collapsed && !r1.maximized && r1.stage.tabs.length === 3 && r1.stage.previewKey === 'file:1:README.md')

  setRememberedTabRightStage(mem, 'settings:models', openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 4, tab: 'files' }), false, true)
  trimRememberedStages(mem, ['file:1:README.md'], 2)
  assert.ok(!mem.has('screen:builtin:notes/library') && mem.has('c/1') && mem.get('settings:models')?.maximized)

  mapRememberedStages(mem, stage => removeConversationFromRightStage(stage, 2), key => key === 'c/2')
  const afterPrune = mem.get('c/1')
  assert.equal(afterPrune?.collapsed, true)
  assert.deepEqual(keysOf(afterPrune!.stage), ['wb:1:artifacts', 'file:1:README.md'])
  setRememberedTabRightStage(mem, 'c/1', EMPTY_RIGHT_STAGE)
  assert.equal(mem.get('c/1'), undefined)

  // Duplicate & exclude checks across all 5 primary kinds. Expected keys come
  // from the route examples, independent of the key builder under test.
  const note = (note: string) => ({ kind: 'screen' as const, pluginId: 'builtin:notes', screenId: 'library', params: { note } })
  const overview = { kind: 'overview' } as const
  const agent = { kind: 'agent', profileId: 'coder' } as const
  const frames = [wb, note('a.md'), pItem, overview, agent]
  const multi = frames.reduce((stage, frame) => openRightStageTab(stage, frame), EMPTY_RIGHT_STAGE)
  const keys = ['wb:primary:artifacts', 'views:builtin:notes/library', 'settings:plugins', 'overview', 'a:new']
  for (const [index, primary] of frames.entries()) {
    if (primary.kind === 'workbench') continue
    assert.ok(isDuplicateOfPrimaryTarget(primary, primary))
    assert.deepEqual(keysOf(excludePrimaryTargetFrame(multi, primary)), keys.filter((_, i) => i !== index))
  }
  assert.deepEqual(keysOf(excludePrimaryTargetFrame(multi, note('b.md'))), keys)
  assert.ok(isDuplicateOfPrimaryTarget({ ...agent, cwd: '/b' }, { ...agent, cwd: '/a' }))
  assert.ok(isDuplicateOfPrimaryTarget(c1, c1))
  assert.deepEqual(keysOf(excludePrimaryTargetFrame(openRightStageTab(remembered, c1), c1)), ['wb:1:artifacts', 'c:2', 'file:1:README.md'])
  for (const [frame, primary] of [
    [{ kind: 'workbench', conversationId: 1, tab: 'artifacts' }, c1],
    [{ kind: 'file', conversationId: 1, path: 'README.md' }, c1],
    [{ kind: 'artifact', artifactId: 'a1', conversationId: 1 }, c1],
    [c2, c1], [pItem, pList], [note('b.md'), note('a.md')],
    [{ ...overview, params: { bucket: 'running' } }, overview],
  ] as const) assert.equal(isDuplicateOfPrimaryTarget(frame, primary), false)

  assert.deepEqual(parsePluginWorkbenchTab('plugin:builtin:changes/diff'), { pluginId: 'builtin:changes', panelId: 'diff' })
  assert.equal(parsePluginWorkbenchTab('artifacts'), null)
  let pluginStage = openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, wb), { kind: 'workbench', tab: 'plugin:builtin:changes/diff' })
  pluginStage = openRightStageTab(pluginStage, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
  const prunedPlugins = pruneRightStageFrames(pluginStage, (frame) =>
    frame.kind === 'screen' ? frame.pluginId === 'builtin:notes' : frame.kind === 'workbench' && parsePluginWorkbenchTab(frame.tab)?.pluginId === 'builtin:changes')
  assert.deepEqual(keysOf(prunedPlugins), ['wb:primary:artifacts'])
})

test('replaceRightStageTab、reorderRightStageTab 与 right-stage-view-model 锁定/子任务', () => {
  // replaceRightStageTab
  const base = activateRightStageTab(
    openRightStageTab(
      openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'workbench', conversationId: 1, tab: 'files' }), { kind: 'agent', profileId: 'notes' }, { mode: 'preview' }),
      { kind: 'overview' },
    ),
    'a:new',
  )
  assert.equal(base.previewKey, 'a:new')

  const committed = replaceRightStageTab(base, 'a:new', { kind: 'conversation', conversationId: 99 }, { mode: 'pinned' })
  assert.deepEqual(keysOf(committed), ['wb:1:files', 'c:99', 'overview'])
  assert.ok(committed.activeKey === 'c:99' && committed.previewKey === undefined && committed.mru[0] === 'c:99' && !committed.mru.includes('a:new'))

  const switched = replaceRightStageTab(base, 'a:new', { kind: 'agent', profileId: 'coder' })
  assert.deepEqual(keysOf(switched), ['wb:1:files', 'a:new', 'overview'])
  assert.ok(switched.activeKey === 'a:new' && switched.previewKey === 'a:new')

  const envUpdated = replaceRightStageTab(switched, 'a:new', { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' })
  assert.ok(envUpdated.previewKey === 'a:new')
  assert.deepEqual(envUpdated.tabs[1], { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' })

  let both = openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'conversation', conversationId: 99 }, { mode: 'preview' })
  both = openRightStageTab(both, { kind: 'agent', profileId: 'notes' }, { mode: 'pinned' })
  const deduped = replaceRightStageTab(both, 'a:new', { kind: 'conversation', conversationId: 99 })
  assert.deepEqual(keysOf(deduped), ['c:99'])
  assert.ok(deduped.activeKey === 'c:99' && deduped.previewKey === undefined)

  const fallback = replaceRightStageTab(EMPTY_RIGHT_STAGE, 'a:new', { kind: 'conversation', conversationId: 42 }, { mode: 'pinned' })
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
  const stage = openRightStageTab(EMPTY_RIGHT_STAGE, { ...unscopedWb, params: { file: 'README.md' } })
  const bound = bindRightWorkbenchFrames(stage, 10)
  const boundFrame = activeRightStageFrame(bound)!
  assert.equal(bound.activeKey, 'wb:10:artifacts')
  assert.equal(resolveRightWorkbenchConversationId(boundFrame, 20), 10)
  assert.equal(resolveRightFrameLabel({ frame: boundFrame, conversations, primaryConversationId: 20, groupedUi, locale: 'en', t: en }), '#10 · Artifacts')

  const subtaskFrame: RightStageFrame = { kind: 'conversation', conversationId: 11 }
  assert.deepEqual(resolveRightFrameParentInfo(subtaskFrame, conversations), { parentId: 10, label: '#10 Parent Task' })
  const items = buildRightStageTabStripItems({ rightStage: openRightStageTab(EMPTY_RIGHT_STAGE, subtaskFrame), conversations, primaryConversationId: 20, groupedUi, locale: 'en', t: en })
  assert.match(items[0]?.title ?? '', /Subtask of #10 Parent Task/)


})


test('workspaceTabs doc frames derive right-stage keys from keyParams and stay independent', () => {
  const screens = [
    {
      pluginId: 'builtin:notes',
      spec: { id: 'library', workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], defaultKeyParams: { vault: 'default' } } },
    },
    { pluginId: 'builtin:changes', spec: { id: 'inspector' } },
  ]
  const noteA = annotateRightStageFrame({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/a.md' } }, screens)
  const noteB = annotateRightStageFrame({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/b.md' } }, screens)
  const plain = annotateRightStageFrame({ kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector', params: { conv: '1' } }, screens)
  assert.equal(rightStageFrameKey(noteA), 'views:builtin:notes/library?path=inbox%2Fa.md')
  const inVault = (vault: string) => annotateRightStageFrame({ ...noteA, params: { path: 'inbox/a.md', vault } }, screens)
  assert.equal(rightStageFrameKey(inVault('default')), rightStageFrameKey(noteA))
  const cold = hydrateTabRightStage({
    tabs: ['views/builtin%3Anotes/library?ssp.path=inbox%2Fa.md', 'views/builtin%3Anotes/library?ssp.path=inbox%2Fa.md&ssp.vault=default&ssp.line=27'],
    activeKey: 'views:builtin:notes/library?line=27&path=inbox%2Fa.md&vault=default',
    previewKey: 'views:builtin:notes/library?line=27&path=inbox%2Fa.md&vault=default',
  })!.stage
  assert.equal(cold.tabs.length, 2)
  const merged = rekeyRightStageDocFrames(cold, screens).stage
  assert.deepEqual(merged.mru, [rightStageFrameKey(noteA)])
  assert.equal(merged.previewKey, undefined)
  const selected = activeRightStageFrame(merged)
  assert.ok(selected?.kind === 'screen' && selected.params?.line === '27')
  assert.notEqual(rightStageFrameKey(inVault('work')), rightStageFrameKey(noteA))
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
