/**
 * Canonical target path codec (`target-path-model.ts`) is the single grammar
 * behind both the address-bar hash and declarative navigation target strings:
 * - `parseTargetValue` <-> `formatTargetValue` round-trip every path form and
 *   keep the reserved segments (`core` / `templates` / `defaults`) out of ids;
 * - every declarative center string (`plugins:…`, `profiles:…`, `models:…`,
 *   `skills:…`, `nodes:…`) resolves to exactly what the equivalent
 *   `#/settings/<center>/…` hash resolves to, including the bare core-namespace
 *   shorthand (`plugins:core:host` ≡ `plugins:core/core:host`);
 * - the historical parser drift is closed: both syntaxes now agree on
 *   trailing slashes, slashes inside ids, `<providerId>/defaults`, and
 *   percent-encoding.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatTargetValue, parseTargetValue } from '../src/lib/target-path-model.js'
import { formatLocationHash, parseLocationHash, type WorkspaceLocationState } from '../src/lib/url-hash-model.js'
import { resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'

const state = (primaryTarget: ResolvedTarget): WorkspaceLocationState => ({
  primaryTarget,
  rightFrame: null,
  activeModal: null,
})

/** What the address bar resolves for `#/<path>`, by the exact same codec. */
const hashTarget = (path: string): ResolvedTarget => parseLocationHash(`#/${path}`).primaryTarget

test('target-path codec: parse <-> format round-trip every path form and keep reserved segments out of ids', { timeout: 60_000 }, () => {
  const targets: ResolvedTarget[] = [
    { kind: 'conversation', conversationId: 42 },
    { kind: 'agent', profileId: 'assistant' },
    { kind: 'overview' },
    { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs' },
    { kind: 'plugins' },
    { kind: 'plugins', pluginId: 'builtin:workflow' },
    { kind: 'plugins', tab: 'core' },
    { kind: 'plugins', tab: 'core', coreOwner: 'core:host' },
    { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' },
    { kind: 'profiles' },
    { kind: 'profiles', profileId: 'worker:analysis' },
    { kind: 'profiles', tab: 'templates' },
    { kind: 'profiles', tab: 'templates', templateId: 'code-review' },
    { kind: 'skills' },
    { kind: 'skills', skillId: 'git-commit' },
    { kind: 'nodes' },
    { kind: 'nodes', nodeId: 'local' },
    { kind: 'models' },
    { kind: 'models', providerId: 'anthropic' },
    { kind: 'models', tab: 'defaults' },
    { kind: 'models', providerId: 'anthropic', tab: 'defaults' },
  ]
  for (const target of targets) {
    const path = formatTargetValue(target)
    assert.notEqual(path, '', `formatTargetValue must serialize ${JSON.stringify(target)}`)
    assert.deepEqual(parseTargetValue(path), target, `round-trip ${path}`)
    // The hash codec is the same function, so the address bar agrees.
    assert.deepEqual(hashTarget(path), target, `hash agrees for #/${path}`)
  }

  // Reserved segments are never serialized as plain ids (they would re-parse as the tab).
  assert.equal(formatTargetValue({ kind: 'plugins', pluginId: 'core' }), 'settings/plugins')
  assert.equal(formatTargetValue({ kind: 'profiles', profileId: 'templates' }), 'settings/profiles')
  assert.equal(formatTargetValue({ kind: 'models', providerId: 'defaults' }), 'settings/models')

  // Path grammar strictness: extra levels / empty segments / invalid encodings are null, never a prefix.
  for (const raw of [
    'settings/plugins/core/',
    'settings/plugins/core//info',
    'settings/plugins/core/core:host/info/extra',
    'settings/plugins/builtin:workflow/extra',
    'settings/profiles/templates/a/b',
    'settings/profiles/coder/x',
    'settings/skills/a/b',
    'settings/nodes/',
    'settings/models/anthropic/other',
    'settings/models/defaults/x',
    'settings/plugins/bad%zz',
    'settings',
    'settings/unknown',
  ]) {
    assert.equal(parseTargetValue(raw), null, `parseTargetValue('${raw}')`)
  }
})

test('declarative center targets share the hash grammar: every <center>:<sub> string equals its #/settings/<center>/<sub> hash', { timeout: 60_000 }, () => {
  const pairs: Array<[string, string]> = [
    ['plugins', 'settings/plugins'],
    ['plugins:', 'settings/plugins'],
    ['plugins:builtin:workflow', 'settings/plugins/builtin:workflow'],
    ['plugins:core', 'settings/plugins/core'],
    ['plugins:core/core:host', 'settings/plugins/core/core:host'],
    ['plugins:core/core:conversations/search', 'settings/plugins/core/core:conversations/search'],
    ['plugins:core:host', 'settings/plugins/core/core:host'],
    ['plugins:core:conversations/search', 'settings/plugins/core/core:conversations/search'],
    ['plugins:foo%20bar', 'settings/plugins/foo%20bar'],
    ['profiles', 'settings/profiles'],
    ['profiles:coder', 'settings/profiles/coder'],
    ['profiles:templates', 'settings/profiles/templates'],
    ['profiles:templates/code-review', 'settings/profiles/templates/code-review'],
    ['skills', 'settings/skills'],
    ['skills:helmx-cli', 'settings/skills/helmx-cli'],
    ['nodes', 'settings/nodes'],
    ['nodes:local', 'settings/nodes/local'],
    ['models', 'settings/models'],
    ['models:anthropic', 'settings/models/anthropic'],
    ['models:defaults', 'settings/models/defaults'],
    ['models:anthropic/defaults', 'settings/models/anthropic/defaults'],
  ]
  for (const [declarative, path] of pairs) {
    const resolved = resolveTargetString(declarative, [])
    assert.deepEqual(resolved, hashTarget(path), `'${declarative}' must equal '#/${path}'`)
    assert.ok(resolved !== null)
    // Whitespace around a declarative string is trimmed, never part of the id.
    assert.deepEqual(resolveTargetString(`  ${declarative}  `, []), resolved)
  }
  // The core-namespace shorthand and the explicit `core/` form are the same target.
  assert.deepEqual(resolveTargetString('plugins:core:host', []), resolveTargetString('plugins:core/core:host', []))
  assert.deepEqual(resolveTargetString('plugins:core:host', []), {
    kind: 'plugins',
    tab: 'core',
    coreOwner: 'core:host',
  })

  // Percent-encoded declarative ids decode exactly like hash segments; invalid encoding rejects the target.
  assert.deepEqual(resolveTargetString('plugins:foo%20bar', []), { kind: 'plugins', pluginId: 'foo bar' })
  assert.equal(resolveTargetString('plugins:bad%zz', []), null)
  // An invalid hash path falls back to the default profile center (same codec, hash-layer policy).
  assert.equal(parseTargetValue('settings/plugins/bad%zz'), null)
  assert.deepEqual(hashTarget('settings/plugins/bad%zz'), { kind: 'profiles' })

  // `models:<providerId>/defaults` is a valid provider + global-default tab target and round-trips through the hash.
  const providerDefaults = resolveTargetString('models:anthropic/defaults', [])
  assert.deepEqual(providerDefaults, { kind: 'models', providerId: 'anthropic', tab: 'defaults' })
  assert.deepEqual(parseLocationHash(formatLocationHash(state(providerDefaults!))).primaryTarget, providerDefaults)
})

test('declarative center targets: the former parser drift is closed — ids never contain slashes and trailing slashes are not sub-items', { timeout: 60_000 }, () => {
  // Before the unification these fell through as raw ids (`pluginId: 'a/b'`, `skillId: 'a/b'`, `providerId: 'x/defaults'`).
  for (const raw of [
    'plugins:a/b',
    'plugins:builtin:workflow/extra',
    'plugins:core/',
    'plugins:core:host/',
    'plugins:core:host//info',
    'profiles:coder/x',
    'profiles:templates/a/b',
    'profiles:templates/',
    'skills:a/b',
    'nodes:a/b',
    'models:anthropic/other',
    'models:defaults/x',
  ]) {
    assert.equal(resolveTargetString(raw, []), null, `'${raw}' must be rejected`)
  }
  // `plugins:core` (the reserved tab) is not a plugin id and not a core namespace shorthand either.
  assert.deepEqual(resolveTargetString('plugins:core', []), { kind: 'plugins', tab: 'core' })
})
