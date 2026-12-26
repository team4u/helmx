import assert from 'node:assert/strict'
import { test } from 'vitest'
import { formatTargetValue, parseTargetValue } from '../src/lib/target-path-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'

const hashTarget = (path: string): ResolvedTarget => parseLocationHash(`#/${path}`).primaryTarget

test('reserved path identifiers and malformed declarative center targets', () => {
  // Canonical routes share the independent expected targets in url-hash.test.ts.
  // These identifiers are reserved by the bare path grammar.
  assert.equal(formatTargetValue({ kind: 'plugins', pluginId: 'core' }), 'settings/plugins')
  assert.equal(formatTargetValue({ kind: 'profiles', profileId: 'templates' }), 'settings/profiles')
  assert.equal(formatTargetValue({ kind: 'models', providerId: 'defaults' }), 'settings/models')

  for (const raw of [
    'settings/plugins/core/', 'settings/plugins/core//info', 'settings/plugins/core/core:host/info/extra',
    'settings/plugins/builtin:workflow/extra', 'settings/profiles/templates/a/b', 'settings/profiles/coder/x',
    'settings/skills/a/b', 'settings/nodes/', 'settings/models/anthropic/other', 'settings/models/defaults/x',
    'settings/plugins/bad%zz', 'settings', 'settings/unknown',
  ]) assert.equal(parseTargetValue(raw), null, raw)

  assert.equal(resolveTargetString('plugins:bad%zz', []), null)
  assert.deepEqual(hashTarget('settings/plugins/bad%zz'), { kind: 'profiles' })

  for (const raw of [
    'plugins:a/b', 'plugins:builtin:workflow/extra', 'plugins:core/', 'plugins:core:host/', 'plugins:core:host//info',
    'profiles:coder/x', 'profiles:templates/a/b', 'profiles:templates/', 'skills:a/b', 'nodes:a/b', 'models:anthropic/other', 'models:defaults/x',
  ]) assert.equal(resolveTargetString(raw, []), null, raw)
})
