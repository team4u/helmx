/**
 * Unit tests for `@helmx/protocol` pure declarative navigation target codec:
 * - Explicit-scheme parsing (`screen:`, `conversation:`, `conversation:profile:`,
 *   `conversation:tag:`, `agent:`, `artifact:`) with strict validation;
 * - Rejecting bare words, control chars, whitespace inside IDs, invalid percent-encoding,
 *   duplicate keys, empty keys/values, and prototype-pollution param keys;
 * - Canonical Web location hash formatting (`#/views/...?sp.<k>=<v>`, `#/c/<id>`, `#/a/<id>`).
 */
import assert from 'node:assert/strict'
import test, { describe } from 'node:test'
import {
  formatNavigationTargetHash,
  parseNavigationTarget,
  parseScreenTargetQuery,
} from '../src/navigation-target.js'

const TIMEOUT = { timeout: 60_000 } as const

describe('navigation-target pure codec', TIMEOUT, () => {
  test('parses valid explicit-scheme navigation targets across plugins, conversations, agents, and artifacts', TIMEOUT, () => {
    assert.deepEqual(
      parseNavigationTarget('screen:builtin:notes/library?vault=archive&path=inbox%2F2026-12%2F%E9%80%9F%E8%AE%B0%201.md'),
      {
        kind: 'screen',
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { vault: 'archive', path: 'inbox/2026-12/速记 1.md' },
      },
    )
    assert.deepEqual(
      parseNavigationTarget('screen:@acme/custom-plugin/board?tab=open'),
      {
        kind: 'screen',
        pluginId: '@acme/custom-plugin',
        screenId: 'board',
        params: { tab: 'open' },
      },
    )
    assert.deepEqual(parseNavigationTarget('screen:builtin:terminal/main'), {
      kind: 'screen',
      pluginId: 'builtin:terminal',
      screenId: 'main',
    })
    assert.deepEqual(parseNavigationTarget('screen:builtin:terminal/main?'), {
      kind: 'screen',
      pluginId: 'builtin:terminal',
      screenId: 'main',
    })
    assert.deepEqual(parseNavigationTarget('  conversation:42  '), {
      kind: 'conversation',
      conversationId: 42,
    })
    assert.deepEqual(parseNavigationTarget('conversation:profile:notes'), {
      kind: 'conversation_profile',
      profileId: 'notes',
    })
    assert.deepEqual(parseNavigationTarget('conversation:tag:worker'), {
      kind: 'conversation_tag',
      tag: 'worker',
    })
    assert.deepEqual(parseNavigationTarget('agent:assistant'), {
      kind: 'agent',
      profileId: 'assistant',
    })
    assert.deepEqual(parseNavigationTarget('artifact:art_2026_01'), {
      kind: 'artifact',
      artifactId: 'art_2026_01',
    })
  })

  test('rejects bare words, unsafe schemes, malformed query strings, prototype keys, and control characters', TIMEOUT, () => {
    const invalidTargets = [
      '',
      '   ',
      'overview',
      'profiles',
      'profiles:assistant',
      'models:openai',
      'CHANGELOG.md:3',
      'https://example.com',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'screen:',
      'screen:onlyplugin',
      'screen:/main',
      'screen:plugin/',
      'screen:plugin name/main',
      'screen:p/main?k=1&k=2',
      'screen:p/main?=v',
      'screen:p/main?k=',
      'screen:p/main?k',
      'screen:p/main?__proto__=x',
      'screen:p/main?constructor=x',
      'screen:p/main?prototype=x',
      'screen:p/main?k=%E0%A4%A',
      'screen:p/main?k=a%00b',
      'screen:p/main\n',
      'conversation:0',
      'conversation:-1',
      'conversation:1.5',
      'conversation:abc',
      'conversation:profile:',
      'conversation:profile:a/b',
      'conversation:tag:',
      'agent:',
      'agent:a/b',
      'artifact:',
      'artifact:../escape',
    ]
    for (const raw of invalidTargets) {
      assert.equal(parseNavigationTarget(raw), null, `expected null for '${raw}'`)
    }
    assert.equal(parseScreenTargetQuery(''), undefined)
    assert.deepEqual(parseScreenTargetQuery('b=2&a=1'), { b: '2', a: '1' })
    assert.equal(parseScreenTargetQuery('a=%00'), null)
  })

  test('formats static targets into canonical sp.* Web location hashes and returns null for dynamic or overlay targets', TIMEOUT, () => {
    assert.equal(
      formatNavigationTargetHash('screen:builtin:notes/library?vault=archive&path=inbox%2Fnote.md'),
      '#/views/builtin:notes/library?sp.path=inbox%2Fnote.md&sp.vault=archive',
    )
    assert.equal(
      formatNavigationTargetHash('screen:@acme/custom/view?tab=all'),
      '#/views/%40acme%2Fcustom/view?sp.tab=all',
    )
    assert.equal(formatNavigationTargetHash('screen:builtin:terminal/main'), '#/views/builtin:terminal/main')
    assert.equal(formatNavigationTargetHash('conversation:12'), '#/c/12')
    assert.equal(formatNavigationTargetHash('agent:notes'), '#/a/notes')

    assert.equal(formatNavigationTargetHash('conversation:profile:notes'), null)
    assert.equal(formatNavigationTargetHash('conversation:tag:worker'), null)
    assert.equal(formatNavigationTargetHash('artifact:art_1'), null)
    assert.equal(formatNavigationTargetHash('javascript:alert(1)'), null)
  })
})
