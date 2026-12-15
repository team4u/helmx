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

const baseState = (primaryTarget: ResolvedTarget): WorkspaceLocationState => ({ primaryTarget, rightFrame: null, activeModal: null })

test('plugins 与 core tab Hash 编解码、往返、resolveTargetString 与 isSameResolvedTarget', () => {
  // formatLocationHash
  const formatCases: Array<[ResolvedTarget, string]> = [
    [{ kind: 'plugins' }, '#/settings/plugins'],
    [{ kind: 'plugins', pluginId: 'builtin:workflow' }, '#/settings/plugins/builtin:workflow'],
    [{ kind: 'plugins', pluginId: '' }, '#/settings/plugins'],
    [{ kind: 'plugins', tab: 'plugins' }, '#/settings/plugins'],
    [{ kind: 'plugins', tab: 'core' }, '#/settings/plugins/core'],
    [{ kind: 'plugins', tab: 'core', coreOwner: 'core:host' }, '#/settings/plugins/core/core:host'],
    [{ kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' }, '#/settings/plugins/core/core:conversations/search'],
  ]
  for (const [target, expected] of formatCases) assert.equal(formatLocationHash(baseState(target)), expected)

  const comboHash = formatLocationHash({
    primaryTarget: { kind: 'plugins', pluginId: 'builtin:herdr' },
    rightFrame: { kind: 'conversation', conversationId: 11 },
    activeModal: { kind: 'artifact-preview', artifactId: 'a1' },
  })
  const sp = new URLSearchParams(comboHash.slice(comboHash.indexOf('?') + 1))
  assert.ok(comboHash.startsWith('#/settings/plugins/builtin:herdr?'))
  assert.deepEqual([sp.getAll('right'), sp.get('modal'), sp.get('id')], [['c/11'], 'artifact', 'a1'])

  // parseLocationHash
  const parseCases: Array<[string, ResolvedTarget]> = [
    ['#/settings/plugins', { kind: 'plugins' }],
    ['#/settings/plugins/', { kind: 'plugins' }],
    ['#/settings/plugins/builtin:workflow', { kind: 'plugins', pluginId: 'builtin:workflow' }],
    ['#/settings/plugins/builtin%3Aworkflow', { kind: 'plugins', pluginId: 'builtin:workflow' }],
    ['#/settings/plugins/core', { kind: 'plugins', tab: 'core' }],
    ['#/settings/plugins/core/core:host', { kind: 'plugins', tab: 'core', coreOwner: 'core:host' }],
    ['#/settings/plugins/core/core%3Aplugins/list', { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins', coreAction: 'list' }],
    ['#/settings/plugins/core/core:host/a/b', { kind: 'profiles' }],
  ]
  for (const [hash, expected] of parseCases) assert.deepEqual(parseLocationHash(hash).primaryTarget, expected)
  assert.deepEqual(parseLocationHash('#/c/1?right=settings%2Fplugins%2Fcore%2Fcore%3Ahost').rightFrame, { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
  assert.equal(parseLocationHash('#/c/1?right=settings%2Fplugins%2Fcore%2F').rightFrame, null)

  // roundtrip
  const states: WorkspaceLocationState[] = [
    baseState({ kind: 'plugins' }),
    baseState({ kind: 'plugins', pluginId: 'builtin:workflow' }),
    baseState({ kind: 'plugins', pluginId: 'custom-tool' }),
    { primaryTarget: { kind: 'plugins', pluginId: 'builtin:workflow' }, rightFrame: { kind: 'conversation', conversationId: 5 }, activeModal: null },
    { primaryTarget: { kind: 'plugins', pluginId: 'builtin:workflow' }, rightFrame: { kind: 'workbench', tab: 'artifacts' }, activeModal: null },
  ]
  for (const orig of states) assert.equal(isSameLocationState(parseLocationHash(formatLocationHash(orig)), orig), true)

  // isSameResolvedTarget & resolveTargetString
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
