import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  formatLocationHash,
  isSameLocationState,
  parseLocationHash,
  shouldPushLocationHistory,
  type WorkspaceLocationState,
} from '../src/lib/url-hash-model.js'
import { isSameResolvedTarget, resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'

const ROOT_CONVERSATION_ID = 1 as const

const baseState = (target: ResolvedTarget): WorkspaceLocationState => ({
  primaryTarget: target,
  rightFrame: null,
  activeModal: null,
})

test('formatLocationHash: 插件中心基础路由、选中插件与空 pluginId', () => {
  assert.equal(formatLocationHash(baseState({ kind: 'plugins' })), '#/settings/plugins')
  assert.equal(
    formatLocationHash(baseState({ kind: 'plugins', pluginId: 'builtin:workflow' })),
    '#/settings/plugins/builtin:workflow',
  )
  assert.equal(formatLocationHash(baseState({ kind: 'plugins', pluginId: '' })), '#/settings/plugins')
})

test('formatLocationHash: 插件中心作为主屏时与右舞台激活帧、弹窗正交组合', () => {
  const hash = formatLocationHash({
    primaryTarget: { kind: 'plugins', pluginId: 'builtin:herdr' },
    rightFrame: { kind: 'conversation', conversationId: 11 },
    activeModal: { kind: 'artifact-preview', artifactId: 'a1' },
  })
  const search = new URLSearchParams(hash.slice(hash.indexOf('?') + 1))
  assert.equal(hash.startsWith('#/settings/plugins/builtin:herdr?'), true)
  assert.deepEqual(search.getAll('right'), ['c/11'])
  assert.equal(search.get('modal'), 'artifact')
  assert.equal(search.get('id'), 'a1')
})

test('parseLocationHash: #/settings/plugins 与 #/settings/plugins/<pluginId> 反向解析', () => {
  const parsed = parseLocationHash('#/settings/plugins')
  assert.deepEqual(parsed.primaryTarget, { kind: 'plugins' })
  assert.equal(parsed.rightFrame, null)
  assert.equal(parsed.activeModal, null)
  assert.deepEqual(parseLocationHash('#/settings/plugins/').primaryTarget, { kind: 'plugins' })
  assert.deepEqual(parseLocationHash('#/settings/plugins/builtin:workflow').primaryTarget, {
    kind: 'plugins',
    pluginId: 'builtin:workflow',
  })
  assert.deepEqual(parseLocationHash('#/settings/plugins/builtin%3Aworkflow').primaryTarget, {
    kind: 'plugins',
    pluginId: 'builtin:workflow',
  })
})

test('roundtrip: plugins 目标双向编解码往返无损', () => {
  const states: WorkspaceLocationState[] = [
    baseState({ kind: 'plugins' }),
    baseState({ kind: 'plugins', pluginId: 'builtin:workflow' }),
    baseState({ kind: 'plugins', pluginId: 'custom-tool' }),
    {
      primaryTarget: { kind: 'plugins', pluginId: 'builtin:workflow' },
      rightFrame: { kind: 'conversation', conversationId: 5 },
      activeModal: null,
    },
    {
      primaryTarget: { kind: 'plugins', pluginId: 'builtin:workflow' },
      rightFrame: { kind: 'workbench', tab: 'artifacts' },
      activeModal: null,
    },
  ]
  for (const original of states) {
    const formatted = formatLocationHash(original)
    assert.equal(isSameLocationState(parseLocationHash(formatted), original), true, `roundtrip failed: ${formatted}`)
  }
})

test('isSameResolvedTarget & resolveTargetString: plugins 目标比较与声明式解析', () => {
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins' }), true)
  assert.equal(
    isSameResolvedTarget(
      { kind: 'plugins', pluginId: 'builtin:workflow' },
      { kind: 'plugins', pluginId: 'builtin:workflow' },
    ),
    true,
  )
  assert.equal(
    isSameResolvedTarget(
      { kind: 'plugins', pluginId: 'builtin:workflow' },
      { kind: 'plugins', pluginId: 'builtin:herdr' },
    ),
    false,
  )
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins', pluginId: 'builtin:workflow' }), false)
  assert.equal(
    isSameResolvedTarget({ kind: 'plugins' }, { kind: 'conversation', conversationId: ROOT_CONVERSATION_ID }),
    false,
  )

  assert.deepEqual(resolveTargetString('plugins', []), { kind: 'plugins' })
  assert.deepEqual(resolveTargetString('plugins:', []), { kind: 'plugins' })
  assert.deepEqual(
    resolveTargetString('plugins:builtin:workflow', []),
    { kind: 'plugins', pluginId: 'builtin:workflow' },
  )
})

test('shouldPushLocationHistory: 插件中心进出、抽屉开关与辅助面板策略', () => {
  const conv = baseState({ kind: 'conversation', conversationId: 1 })
  const list = baseState({ kind: 'plugins' })
  const detailA = baseState({ kind: 'plugins', pluginId: 'builtin:workflow' })
  const detailB = baseState({ kind: 'plugins', pluginId: 'builtin:herdr' })

  assert.equal(shouldPushLocationHistory(conv, list), true)
  assert.equal(shouldPushLocationHistory(list, conv), true)
  assert.equal(shouldPushLocationHistory(conv, detailA), true)
  assert.equal(shouldPushLocationHistory(list, detailA), true)
  assert.equal(shouldPushLocationHistory(detailA, detailB), false)
  assert.equal(shouldPushLocationHistory(detailA, list), false)

  assert.equal(
    shouldPushLocationHistory(list, { ...list, rightFrame: { kind: 'conversation', conversationId: 1 } }),
    true,
  )
  assert.equal(
    shouldPushLocationHistory(list, { ...list, activeModal: { kind: 'artifact-preview', artifactId: 'a1' } }),
    true,
  )
  assert.equal(
    shouldPushLocationHistory(
      detailA,
      { ...detailA, activeModal: { kind: 'workspace-file', conversationId: 1, path: 'README.md' } },
    ),
    true,
  )
  assert.equal(shouldPushLocationHistory(list, { ...list, rightFrame: { kind: 'workbench', tab: 'artifacts' } }), true)
  assert.equal(
    shouldPushLocationHistory(detailA, { ...detailA, rightFrame: { kind: 'workbench', tab: 'artifacts' } }),
    true,
  )
  assert.equal(
    shouldPushLocationHistory(list, { ...list, rightFrame: { kind: 'conversation', conversationId: 10 } }),
    true,
  )
})

test('浏览器前进/后退/replace 序列一致性验证', () => {
  const history: string[] = []
  let currentIndex = -1
  const navigate = (nextState: WorkspaceLocationState) => {
    const nextHash = formatLocationHash(nextState)
    if (currentIndex >= 0 && shouldPushLocationHistory(parseLocationHash(history[currentIndex]!), nextState)) {
      history.splice(currentIndex + 1)
      history.push(nextHash)
      currentIndex += 1
      return
    }
    if (currentIndex === -1) {
      history.push(nextHash)
      currentIndex = 0
    } else {
      history[currentIndex] = nextHash
    }
  }

  navigate(baseState({ kind: 'conversation', conversationId: 1 }))
  assert.equal(history[currentIndex], '#/c/1')
  assert.equal(history.length, 1)

  navigate(baseState({ kind: 'plugins' }))
  assert.equal(history[currentIndex], '#/settings/plugins')
  assert.equal(history.length, 2)

  navigate(baseState({ kind: 'plugins', pluginId: 'builtin:workflow' }))
  assert.equal(history[currentIndex], '#/settings/plugins/builtin:workflow')
  assert.equal(history.length, 3)

  navigate(baseState({ kind: 'plugins', pluginId: 'builtin:herdr' }))
  assert.equal(history[currentIndex], '#/settings/plugins/builtin:herdr')
  assert.equal(history.length, 3)

  currentIndex -= 1
  assert.deepEqual(parseLocationHash(history[currentIndex]!).primaryTarget, { kind: 'plugins' })
  currentIndex -= 1
  assert.deepEqual(parseLocationHash(history[currentIndex]!).primaryTarget, { kind: 'conversation', conversationId: 1 })
  currentIndex += 1
  assert.equal(history[currentIndex], '#/settings/plugins')
  currentIndex += 1
  assert.deepEqual(
    parseLocationHash(history[currentIndex]!).primaryTarget,
    { kind: 'plugins', pluginId: 'builtin:herdr' },
  )

  navigate(baseState({ kind: 'plugins' }))
  assert.equal(history[currentIndex], '#/settings/plugins')
  assert.equal(history.length, 3)
})

test('core tab Hash 编解码、resolveTargetString 与历史栈策略', () => {
  assert.equal(formatLocationHash(baseState({ kind: 'plugins', tab: 'plugins' })), '#/settings/plugins')
  assert.equal(formatLocationHash(baseState({ kind: 'plugins', tab: 'core' })), '#/settings/plugins/core')
  assert.equal(
    formatLocationHash(baseState({ kind: 'plugins', tab: 'core', coreOwner: 'core:host' })),
    '#/settings/plugins/core/core:host',
  )
  assert.equal(
    formatLocationHash(baseState({
      kind: 'plugins',
      tab: 'core',
      coreOwner: 'core:conversations',
      coreAction: 'search',
    })),
    '#/settings/plugins/core/core:conversations/search',
  )

  assert.deepEqual(parseLocationHash('#/settings/plugins/core').primaryTarget, { kind: 'plugins', tab: 'core' })
  assert.deepEqual(
    parseLocationHash('#/settings/plugins/core/core:host').primaryTarget,
    { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
  )
  assert.deepEqual(parseLocationHash('#/settings/plugins/core/core%3Aplugins/list').primaryTarget, {
    kind: 'plugins',
    tab: 'core',
    coreOwner: 'core:plugins',
    coreAction: 'list',
  })
  assert.deepEqual(parseLocationHash('#/c/1?right=settings%2Fplugins%2Fcore%2Fcore%3Ahost').rightFrame, {
    kind: 'plugins',
    tab: 'core',
    coreOwner: 'core:host',
  })
  assert.equal(parseLocationHash('#/c/1?right=settings%2Fplugins%2Fcore%2F').rightFrame, null)
  assert.deepEqual(parseLocationHash('#/settings/plugins/core/core:host/a/b').primaryTarget, { kind: 'profiles' })

  assert.deepEqual(resolveTargetString('plugins:core', []), { kind: 'plugins', tab: 'core' })
  assert.deepEqual(
    resolveTargetString('plugins:core/core:host', []),
    { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
  )
  assert.deepEqual(resolveTargetString('plugins:core/core:conversations/search', []), {
    kind: 'plugins',
    tab: 'core',
    coreOwner: 'core:conversations',
    coreAction: 'search',
  })
  assert.deepEqual(
    resolveTargetString('plugins:core:host', []),
    { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
  )

  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins', tab: 'plugins' }), true)
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins', tab: 'core' }), false)
  assert.equal(
    isSameResolvedTarget(
      { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
      { kind: 'plugins', tab: 'core', coreOwner: 'core:host', coreAction: 'x' },
    ),
    false,
  )

  const pluginsList = baseState({ kind: 'plugins' })
  const coreList = baseState({ kind: 'plugins', tab: 'core' })
  const coreOwnerA = baseState({ kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
  const coreOwnerAction = baseState({
    kind: 'plugins',
    tab: 'core',
    coreOwner: 'core:conversations',
    coreAction: 'search',
  })
  assert.equal(shouldPushLocationHistory(pluginsList, coreList), false)
  assert.equal(shouldPushLocationHistory(coreList, pluginsList), false)
  assert.equal(shouldPushLocationHistory(coreList, coreOwnerA), true)
  assert.equal(shouldPushLocationHistory(coreOwnerA, coreOwnerAction), false)
  assert.equal(shouldPushLocationHistory(coreOwnerAction, coreList), false)
})
