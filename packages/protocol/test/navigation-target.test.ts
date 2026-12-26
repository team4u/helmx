import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { formatNavigationTargetHash, parseCanonicalId, parsePositiveSafeInt, parseNavigationTarget, parseScreenTargetQuery } from '../src/navigation-target.js'

describe('navigation-target pure codec', () => {
  test('URL segments and canonical IDs differ only on leading zeros', () => {
    assert.equal(parsePositiveSafeInt('007'), 7)
    assert.equal(parseCanonicalId('007'), undefined)
    assert.equal(parseCanonicalId('7'), 7)
    for (const raw of ['', '0', '+1', '-1', ' 1', '1e2', '1.1', '9007199254740992']) {
      assert.equal(parsePositiveSafeInt(raw), null)
      assert.equal(parseCanonicalId(raw), undefined)
    }
  })

  test('parses valid explicit-scheme navigation targets across plugins, conversations, agents, and artifacts', () => {
    const cases: Array<[string, ReturnType<typeof parseNavigationTarget>]> = [
      ['screen:builtin:notes/library?vault=archive&path=inbox%2F2026-12%2F%E7%AC%94%E8%AE%B0%201.md', { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { vault: 'archive', path: 'inbox/2026-12/笔记 1.md' } }],
      ['screen:@acme/custom-plugin/board?tab=open', { kind: 'screen', pluginId: '@acme/custom-plugin', screenId: 'board', params: { tab: 'open' } }],
      ['screen:builtin:terminal/main', { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'main' }],
      ['screen:builtin:terminal/main?', { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'main' }],
      ['  conversation:42  ', { kind: 'conversation', conversationId: 42 }],
      ['conversation:42?', { kind: 'conversation', conversationId: 42 }],
      ['conversation:42?entry=7', { kind: 'conversation', conversationId: 42, entryId: 7 }],
      ['  conversation:42?entry=7  ', { kind: 'conversation', conversationId: 42, entryId: 7 }],
      ['conversation:9007199254740991?entry=9007199254740991', { kind: 'conversation', conversationId: Number.MAX_SAFE_INTEGER, entryId: Number.MAX_SAFE_INTEGER }],
      ['conversation:profile:notes', { kind: 'conversation_profile', profileId: 'notes' }],
      ['conversation:tag:worker', { kind: 'conversation_tag', tag: 'worker' }],
      ['agent:assistant', { kind: 'agent', profileId: 'assistant' }],
      ['artifact:art_2026_01', { kind: 'artifact', artifactId: 'art_2026_01' }],
    ]
    for (const [raw, expected] of cases) assert.deepEqual(parseNavigationTarget(raw), expected)
  })

  test('rejects bare words, unsafe schemes, malformed queries, prototype keys, and control chars', () => {
    const invalid = [
      '', '   ', 'overview', 'profiles', 'profiles:assistant', 'models:openai', 'CHANGELOG.md:3',
      'https://example.com', 'javascript:alert(1)', 'file:///etc/passwd', 'screen:', 'screen:onlyplugin',
      'screen:/main', 'screen:plugin/', 'screen:plugin name/main', 'screen:p/main?k=1&k=2',
      'screen:p/main?=v', 'screen:p/main?k=', 'screen:p/main?k', 'screen:p/main?__proto__=x',
      'screen:p/main?constructor=x', 'screen:p/main?prototype=x', 'screen:p/main?k=%E0%A4%A',
      'screen:p/main?k=a%00b', 'screen:p/main\n', 'conversation:0', 'conversation:-1',
      'conversation:1.5', 'conversation:abc', 'conversation:profile:', 'conversation:profile:a/b',
      'conversation:tag:', 'agent:', 'agent:a/b', 'artifact:', 'artifact:../escape',
      // Entry anchor must be the sole query key and a positive safe integer.
      'conversation:0?entry=7', 'conversation:42?entry', 'conversation:42?entry=', 'conversation:42?=7',
      'conversation:42?entry=0', 'conversation:42?entry=-1', 'conversation:42?entry=1.5', 'conversation:42?entry=abc',
      'conversation:42?entry= 7', 'conversation:42?entry=+7', 'conversation:42?entry=0x10', 'conversation:42?entry=9007199254740992',
      'conversation:42?entry=7&entry=8', 'conversation:42?entry=7&foo=1', 'conversation:42?foo=1', 'conversation:42?entries=7',
      'conversation:42?entry=%37', 'conversation:42?Entry=7', 'conversation:42?entry=7\n',
    ]
    for (const raw of invalid) assert.equal(parseNavigationTarget(raw), null, `expected null for '${raw}'`)
    assert.equal(parseScreenTargetQuery(''), undefined)
    assert.deepEqual(parseScreenTargetQuery('b=2&a=1'), { b: '2', a: '1' })
    assert.equal(parseScreenTargetQuery('a=%00'), null)
  })

  test('formats static targets into canonical sp.* hashes and returns null for dynamic/overlay targets', () => {
    const cases: Array<[string, string | null]> = [
      ['screen:builtin:notes/library?vault=archive&path=inbox%2Fnote.md', '#/views/builtin:notes/library?sp.path=inbox%2Fnote.md&sp.vault=archive'],
      ['screen:@acme/custom/view?tab=all', '#/views/%40acme%2Fcustom/view?sp.tab=all'],
      ['screen:builtin:terminal/main', '#/views/builtin:terminal/main'],
      ['conversation:12', '#/c/12'],
      ['conversation:12?', '#/c/12'],
      ['conversation:12?entry=345', '#/c/12?entry=345'],
      ['agent:notes', '#/a/notes'],
      ['conversation:profile:notes', null],
      ['conversation:tag:worker', null],
      ['artifact:art_1', null],
      ['javascript:alert(1)', null],
      ['conversation:12?entry=0', null],
    ]
    for (const [raw, expected] of cases) assert.equal(formatNavigationTargetHash(raw), expected)
    // Typed targets round-trip through the same formatter; a malformed anchor is refused, not silently dropped.
    assert.equal(formatNavigationTargetHash({ kind: 'conversation', conversationId: 12, entryId: 345 }), '#/c/12?entry=345')
    assert.equal(formatNavigationTargetHash({ kind: 'conversation', conversationId: 12 }), '#/c/12')
    assert.equal(formatNavigationTargetHash({ kind: 'conversation', conversationId: 12, entryId: 0 }), null)
  })
})
