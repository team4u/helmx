import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  formatLocationHash, isSameLocationState, parseLocationHash,
  shouldPushLocationHistory, type WorkspaceLocationState,
} from '../src/lib/url-hash-model.js'
import { isSameResolvedTarget, resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'

const baseState = (primaryTarget: ResolvedTarget): WorkspaceLocationState => ({
  primaryTarget, rightFrame: null, activeModal: null,
})

test('formatLocationHash & parseLocationHash: base routes, sub-items, blank IDs, defaults, orthogonal state, and roundtrip', () => {
  const formatCases: Array<[ResolvedTarget, string]> = [
    [{ kind: 'profiles' }, '#/settings/profiles'],
    [{ kind: 'skills' }, '#/settings/skills'],
    [{ kind: 'nodes' }, '#/settings/nodes'],
    [{ kind: 'models' }, '#/settings/models'],
    [{ kind: 'profiles', profileId: 'superagent' }, '#/settings/profiles/superagent'],
    [{ kind: 'profiles', profileId: 'worker:analysis' }, '#/settings/profiles/worker:analysis'],
    [{ kind: 'skills', skillId: 'git-commit' }, '#/settings/skills/git-commit'],
    [{ kind: 'nodes', nodeId: 'gpu-server-1' }, '#/settings/nodes/gpu-server-1'],
    [{ kind: 'models', providerId: 'anthropic' }, '#/settings/models/anthropic'],
    [{ kind: 'models', tab: 'defaults' }, '#/settings/models/defaults'],
    [{ kind: 'models', providerId: 'anthropic', tab: 'defaults' }, '#/settings/models/anthropic/defaults'],
    [{ kind: 'profiles', profileId: '' }, '#/settings/profiles'],
    [{ kind: 'skills', skillId: '' }, '#/settings/skills'],
    [{ kind: 'nodes', nodeId: '' }, '#/settings/nodes'],
    [{ kind: 'models', providerId: '' }, '#/settings/models'],
  ]
  for (const [target, expected] of formatCases) assert.equal(formatLocationHash(baseState(target)), expected)

  const composed = formatLocationHash({
    primaryTarget: { kind: 'profiles', profileId: 'superagent' },
    rightFrame: { kind: 'conversation', conversationId: 5 },
    activeModal: { kind: 'artifact-preview', artifactId: 'a1' },
  })
  const search = new URLSearchParams(composed.slice(composed.indexOf('?') + 1))
  assert.ok(composed.startsWith('#/settings/profiles/superagent?'))
  assert.deepEqual(search.getAll('right'), ['c/5'])
  assert.equal(search.get('modal'), 'artifact')

  const parseCases: Array<[string, ResolvedTarget]> = [
    ['#/settings/profiles', { kind: 'profiles' }],
    ['#/settings/skills', { kind: 'skills' }],
    ['#/settings/nodes', { kind: 'nodes' }],
    ['#/settings/models', { kind: 'models' }],
    ['#/providers', { kind: 'profiles' }],
    ['#/profiles', { kind: 'profiles' }],
    ['#/settings/profiles/', { kind: 'profiles' }],
    ['#/settings/skills/', { kind: 'skills' }],
    ['#/settings/profiles/superagent', { kind: 'profiles', profileId: 'superagent' }],
    ['#/settings/skills/git-commit', { kind: 'skills', skillId: 'git-commit' }],
    ['#/settings/nodes/local', { kind: 'nodes', nodeId: 'local' }],
    ['#/settings/models/openai', { kind: 'models', providerId: 'openai' }],
    ['#/settings/profiles/worker%3Aanalysis', { kind: 'profiles', profileId: 'worker:analysis' }],
    ['#/settings/models/defaults', { kind: 'models', tab: 'defaults' }],
    ['#/settings/models/anthropic/defaults', { kind: 'models', providerId: 'anthropic', tab: 'defaults' }],
  ]
  for (const [hash, expected] of parseCases) assert.deepEqual(parseLocationHash(hash).primaryTarget, expected, hash)

  const roundtripStates: WorkspaceLocationState[] = [
    baseState({ kind: 'profiles' }), baseState({ kind: 'profiles', profileId: 'watchdog' }),
    baseState({ kind: 'skills' }), baseState({ kind: 'skills', skillId: 'git-commit' }),
    baseState({ kind: 'nodes' }), baseState({ kind: 'nodes', nodeId: 'gpu-box' }),
    baseState({ kind: 'models' }), baseState({ kind: 'models', providerId: 'deepseek' }),
    baseState({ kind: 'models', tab: 'defaults' }), baseState({ kind: 'models', providerId: 'deepseek', tab: 'defaults' }),
    { primaryTarget: { kind: 'profiles', profileId: 'coder' }, rightFrame: { kind: 'nodes', nodeId: 'local' }, activeModal: null },
    { primaryTarget: { kind: 'profiles', profileId: 'coder' }, rightFrame: { kind: 'workbench', tab: 'artifacts' }, activeModal: null },
  ]
  for (const orig of roundtripStates) {
    const hash = formatLocationHash(orig)
    assert.equal(isSameLocationState(parseLocationHash(hash), orig), true, `roundtrip: ${hash}`)
  }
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
