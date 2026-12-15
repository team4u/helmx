import assert from 'node:assert/strict'
import { test } from 'vitest'
import { formatTargetValue, parseTargetValue } from '../src/lib/target-path-model.js'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import { resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'

const hashTarget = (path: string): ResolvedTarget => parseLocationHash(`#/${path}`).primaryTarget

test('target-path codec & declarative center targets share unified grammar and close parser drift', () => {
  const targets: ResolvedTarget[] = [
    { kind: 'conversation', conversationId: 42 }, { kind: 'agent', profileId: 'assistant' }, { kind: 'overview' },
    { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs' },
    { kind: 'plugins' }, { kind: 'plugins', pluginId: 'builtin:workflow' }, { kind: 'plugins', tab: 'core' },
    { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
    { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' },
    { kind: 'profiles' }, { kind: 'profiles', profileId: 'worker:analysis' }, { kind: 'profiles', tab: 'templates' },
    { kind: 'profiles', tab: 'templates', templateId: 'code-review' },
    { kind: 'skills' }, { kind: 'skills', skillId: 'git-commit' }, { kind: 'nodes' }, { kind: 'nodes', nodeId: 'local' },
    { kind: 'models' }, { kind: 'models', providerId: 'anthropic' }, { kind: 'models', tab: 'defaults' },
    { kind: 'models', providerId: 'anthropic', tab: 'defaults' },
  ]
  for (const target of targets) {
    const path = formatTargetValue(target)
    assert.ok(path !== '')
    assert.deepEqual(parseTargetValue(path), target, path)
    assert.deepEqual(hashTarget(path), target, `#/${path}`)
  }

  assert.equal(formatTargetValue({ kind: 'plugins', pluginId: 'core' }), 'settings/plugins')
  assert.equal(formatTargetValue({ kind: 'profiles', profileId: 'templates' }), 'settings/profiles')
  assert.equal(formatTargetValue({ kind: 'models', providerId: 'defaults' }), 'settings/models')

  for (const raw of [
    'settings/plugins/core/', 'settings/plugins/core//info', 'settings/plugins/core/core:host/info/extra',
    'settings/plugins/builtin:workflow/extra', 'settings/profiles/templates/a/b', 'settings/profiles/coder/x',
    'settings/skills/a/b', 'settings/nodes/', 'settings/models/anthropic/other', 'settings/models/defaults/x',
    'settings/plugins/bad%zz', 'settings', 'settings/unknown',
  ]) assert.equal(parseTargetValue(raw), null, raw)

  const pairs: Array<[string, string]> = [
    ['plugins', 'settings/plugins'], ['plugins:', 'settings/plugins'], ['plugins:builtin:workflow', 'settings/plugins/builtin:workflow'],
    ['plugins:core', 'settings/plugins/core'], ['plugins:core/core:host', 'settings/plugins/core/core:host'],
    ['plugins:core/core:conversations/search', 'settings/plugins/core/core:conversations/search'],
    ['plugins:core:host', 'settings/plugins/core/core:host'], ['plugins:core:conversations/search', 'settings/plugins/core/core:conversations/search'],
    ['plugins:foo%20bar', 'settings/plugins/foo%20bar'], ['profiles', 'settings/profiles'], ['profiles:coder', 'settings/profiles/coder'],
    ['profiles:templates', 'settings/profiles/templates'], ['profiles:templates/code-review', 'settings/profiles/templates/code-review'],
    ['skills', 'settings/skills'], ['skills:helmx-cli', 'settings/skills/helmx-cli'], ['nodes', 'settings/nodes'], ['nodes:local', 'settings/nodes/local'],
    ['models', 'settings/models'], ['models:anthropic', 'settings/models/anthropic'], ['models:defaults', 'settings/models/defaults'],
    ['models:anthropic/defaults', 'settings/models/anthropic/defaults'],
  ]
  for (const [declarative, path] of pairs) {
    const resolved = resolveTargetString(declarative, [])
    assert.deepEqual(resolved, hashTarget(path), declarative)
    assert.deepEqual(resolveTargetString(`  ${declarative}  `, []), resolved)
  }

  assert.deepEqual(resolveTargetString('plugins:core:host', []), { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
  assert.deepEqual(resolveTargetString('plugins:foo%20bar', []), { kind: 'plugins', pluginId: 'foo bar' })
  assert.equal(resolveTargetString('plugins:bad%zz', []), null)
  assert.deepEqual(hashTarget('settings/plugins/bad%zz'), { kind: 'profiles' })

  const providerDefaults = resolveTargetString('models:anthropic/defaults', [])
  assert.deepEqual(providerDefaults, { kind: 'models', providerId: 'anthropic', tab: 'defaults' })
  assert.deepEqual(parseLocationHash(formatLocationHash({ primaryTarget: providerDefaults!, rightFrame: null, activeModal: null })).primaryTarget, providerDefaults)

  for (const raw of [
    'plugins:a/b', 'plugins:builtin:workflow/extra', 'plugins:core/', 'plugins:core:host/', 'plugins:core:host//info',
    'profiles:coder/x', 'profiles:templates/a/b', 'profiles:templates/', 'skills:a/b', 'nodes:a/b', 'models:anthropic/other', 'models:defaults/x',
  ]) assert.equal(resolveTargetString(raw, []), null, raw)
  assert.deepEqual(resolveTargetString('plugins:core', []), { kind: 'plugins', tab: 'core' })
})
