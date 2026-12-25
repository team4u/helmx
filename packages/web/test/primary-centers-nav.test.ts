import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  shouldPushLocationHistory, type WorkspaceLocationState,
} from '../src/lib/url-hash-model.js'
import { isSameResolvedTarget, resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'

const baseState = (primaryTarget: ResolvedTarget): WorkspaceLocationState => ({
  primaryTarget, rightFrame: null, activeModal: null,
})

test('isSameResolvedTarget, resolveTargetString, and shouldPushLocationHistory', () => {
  for (const [a, b, eq] of [
    [{ kind: 'profiles' }, { kind: 'profiles' }, true],
    [{ kind: 'profiles', profileId: 'coder' }, { kind: 'profiles', profileId: 'coder' }, true],
    [{ kind: 'profiles', profileId: 'coder' }, { kind: 'profiles', profileId: 'reviewer' }, false],
    [{ kind: 'profiles' }, { kind: 'profiles', profileId: 'coder' }, false],
    [{ kind: 'skills' }, { kind: 'nodes' }, false],
  ] as Array<[ResolvedTarget, ResolvedTarget, boolean]>) assert.equal(isSameResolvedTarget(a, b), eq)

  for (const [raw, expected] of [
    ['profiles', { kind: 'profiles' }], ['profiles:', { kind: 'profiles' }], ['profiles:superagent', { kind: 'profiles', profileId: 'superagent' }],
    ['skills', { kind: 'skills' }], ['skills:git-commit', { kind: 'skills', skillId: 'git-commit' }],
    ['nodes', { kind: 'nodes' }], ['nodes:local', { kind: 'nodes', nodeId: 'local' }],
    ['models', { kind: 'models' }], ['models:anthropic', { kind: 'models', providerId: 'anthropic' }],
    ['models:defaults', { kind: 'models', tab: 'defaults' }],
  ] as Array<[string, ResolvedTarget]>) assert.deepEqual(resolveTargetString(raw, []), expected, raw)

  const conv = baseState({ kind: 'conversation', conversationId: 1 })
  const [pList, sList, nList, mList] = (['profiles', 'skills', 'nodes', 'models'] as const).map((kind) => baseState({ kind }))
  for (const [from, to] of [[conv, pList!], [pList!, sList!], [sList!, nList!], [nList!, mList!], [mList!, conv]] as const) {
    assert.equal(shouldPushLocationHistory(from, to), true)
  }

  for (const [list, a, b] of [
    [pList!, baseState({ kind: 'profiles', profileId: 'coder' }), baseState({ kind: 'profiles', profileId: 'reviewer' })],
    [sList!, baseState({ kind: 'skills', skillId: 'git-commit' }), baseState({ kind: 'skills', skillId: 'herdr' })],
    [nList!, baseState({ kind: 'nodes', nodeId: 'local' }), baseState({ kind: 'nodes', nodeId: 'remote' })],
    [mList!, baseState({ kind: 'models', providerId: 'anthropic' }), baseState({ kind: 'models', providerId: 'openai' })],
  ] as const) {
    assert.deepEqual([shouldPushLocationHistory(list, a), shouldPushLocationHistory(a, b), shouldPushLocationHistory(a, list)], [true, false, false])
  }
})
