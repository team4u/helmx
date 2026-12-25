import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  formatLocationHash,
  parseLocationHash,
  shouldPushLocationHistory,
  type WorkspaceLocationState,
} from '../src/lib/url-hash-model.js'
import { isSameResolvedTarget, resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'

const baseState = (primaryTarget: ResolvedTarget): WorkspaceLocationState => ({ primaryTarget, rightFrame: null, activeModal: null })

test('插件与内核能力的目标解析与相等性', () => {
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins' }), true)
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins', tab: 'plugins' }), true)
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins', tab: 'core' }), false)
  assert.equal(isSameResolvedTarget({ kind: 'plugins', pluginId: 'builtin:workflow' }, { kind: 'plugins', pluginId: 'builtin:workflow' }), true)
  assert.equal(isSameResolvedTarget({ kind: 'plugins', pluginId: 'builtin:workflow' }, { kind: 'plugins', pluginId: 'builtin:herdr' }), false)
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'plugins', pluginId: 'builtin:workflow' }), false)
  assert.equal(isSameResolvedTarget({ kind: 'plugins' }, { kind: 'conversation', conversationId: 1 }), false)
  assert.equal(isSameResolvedTarget({ kind: 'plugins', tab: 'core', coreOwner: 'core:host' }, { kind: 'plugins', tab: 'core', coreOwner: 'core:host', coreAction: 'x' }), false)

  const resolveCases: Array<[string, ResolvedTarget]> = [
    ['plugins', { kind: 'plugins' }],
    ['plugins:', { kind: 'plugins' }],
    ['plugins:builtin:workflow', { kind: 'plugins', pluginId: 'builtin:workflow' }],
    ['plugins:core', { kind: 'plugins', tab: 'core' }],
    ['plugins:core/core:host', { kind: 'plugins', tab: 'core', coreOwner: 'core:host' }],
    ['plugins:core/core:conversations/search', { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' }],
    ['plugins:core:host', { kind: 'plugins', tab: 'core', coreOwner: 'core:host' }],
  ]
  for (const [raw, expected] of resolveCases) assert.deepEqual(resolveTargetString(raw, []), expected)
})

test('shouldPushLocationHistory 与浏览器前进/后退/replace 序列一致性', () => {
  const conv = baseState({ kind: 'conversation', conversationId: 1 })
  const list = baseState({ kind: 'plugins' })
  const detailA = baseState({ kind: 'plugins', pluginId: 'builtin:workflow' })
  const detailB = baseState({ kind: 'plugins', pluginId: 'builtin:herdr' })
  const coreList = baseState({ kind: 'plugins', tab: 'core' })
  const coreOwnerA = baseState({ kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
  const coreOwnerAction = baseState({ kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' })

  const pushCases: Array<[WorkspaceLocationState, WorkspaceLocationState, boolean]> = [
    [conv, list, true], [list, conv, true], [conv, detailA, true], [list, detailA, true],
    [detailA, detailB, false], [detailA, list, false],
    [list, { ...list, rightFrame: { kind: 'conversation', conversationId: 1 } }, true],
    [list, { ...list, rightFrame: { kind: 'conversation', conversationId: 10 } }, true],
    [list, { ...list, activeModal: { kind: 'artifact-preview', artifactId: 'a1' } }, true],
    [detailA, { ...detailA, activeModal: { kind: 'workspace-file', conversationId: 1, path: 'README.md' } }, true],
    [list, { ...list, rightFrame: { kind: 'workbench', tab: 'artifacts' } }, true],
    [detailA, { ...detailA, rightFrame: { kind: 'workbench', tab: 'artifacts' } }, true],
    [list, coreList, false], [coreList, list, false], [coreList, coreOwnerA, true],
    [coreOwnerA, coreOwnerAction, false], [coreOwnerAction, coreList, false],
  ]
  for (const [from, to, expected] of pushCases) assert.equal(shouldPushLocationHistory(from, to), expected)

  // 浏览器历史栈模拟
  const history: string[] = []
  let idx = -1
  const navigate = (next: WorkspaceLocationState) => {
    const hash = formatLocationHash(next)
    if (idx >= 0 && shouldPushLocationHistory(parseLocationHash(history[idx]!), next)) {
      history.splice(idx + 1); history.push(hash); idx += 1
    } else if (idx === -1) { history.push(hash); idx = 0 } else { history[idx] = hash }
  }
  navigate(conv); assert.deepEqual([history[idx], history.length], ['#/c/1', 1])
  navigate(list); assert.deepEqual([history[idx], history.length], ['#/settings/plugins', 2])
  navigate(detailA); assert.deepEqual([history[idx], history.length], ['#/settings/plugins/builtin:workflow', 3])
  navigate(detailB); assert.deepEqual([history[idx], history.length], ['#/settings/plugins/builtin:herdr', 3])
  assert.deepEqual(parseLocationHash(history[--idx]!).primaryTarget, { kind: 'plugins' })
  assert.deepEqual(parseLocationHash(history[--idx]!).primaryTarget, { kind: 'conversation', conversationId: 1 })
  assert.equal(history[++idx], '#/settings/plugins')
  assert.deepEqual(parseLocationHash(history[++idx]!).primaryTarget, { kind: 'plugins', pluginId: 'builtin:herdr' })
  navigate(list); assert.deepEqual([history[idx], history.length], ['#/settings/plugins', 3])
})
