/**
 * Skill bundle frontmatter contract: parseSkillFrontmatterLines is the single value-syntax reader shared by the
 * kernel catalog (parseSkillFrontmatter) and the Web skill reader, so its ordering, duplicate-key, block-scalar
 * and fence-bounding rules are pinned here at the protocol level.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  SKILL_SLASH_COMMAND_PREFIX,
  expandSkillDirectoryPrefix,
  formatSkillFilesIndex,
  parseLeadingSkillInvocation,
  parseSkillFrontmatter,
  parseSkillFrontmatterLines,
} from '../src/index.js'
import {
  expandSkillDirectoryPrefix as expandFromBrowser,
  formatSkillFilesIndex as formatFromBrowser,
  parseLeadingSkillInvocation as parseFromBrowser,
} from '../src/browser.js'

test('parseSkillFrontmatterLines: keeps YAML order and duplicate keys, skips comments and blank lines, strips symmetric quotes', { timeout: 60_000 }, () => {
  assert.deepEqual(
    parseSkillFrontmatterLines(['# comment', '', 'license: MIT', 'name: "quoted name"', "description: 'It''s fine'", 'name: dup', 'note: a"b']),
    [
      { key: 'license', value: 'MIT' },
      { key: 'name', value: 'quoted name' },
      { key: 'description', value: "It's fine" },
      { key: 'name', value: 'dup' },
      { key: 'note', value: 'a"b' },
    ],
  )
  assert.deepEqual(parseSkillFrontmatterLines([]), [])
})

test('parseSkillFrontmatterLines: folded and literal block scalars end at the first shallower line and never run past the given lines', { timeout: 60_000 }, () => {
  // Folded: trimmed lines joined by spaces; a blank line inside the block is a separator, trailing blanks are dropped.
  assert.deepEqual(parseSkillFrontmatterLines(['description: >-', '  A', '', '  B', 'name: x']), [
    { key: 'description', value: 'A B' },
    { key: 'name', value: 'x' },
  ])
  // Literal: common indent removed, newlines kept.
  assert.deepEqual(parseSkillFrontmatterLines(['description: |', '  A', '  B', '', 'name: x']), [
    { key: 'description', value: 'A\nB' },
    { key: 'name', value: 'x' },
  ])
  // An unindented closing fence left in the lines ends the block instead of becoming part of the value.
  assert.deepEqual(parseSkillFrontmatterLines(['description: >', '  only', '---']), [{ key: 'description', value: 'only' }])
  // A block reaching the end of the given lines is complete (callers bound lines to the fence body).
  assert.deepEqual(parseSkillFrontmatterLines(['description: >', '  first', '  second']), [
    { key: 'description', value: 'first second' },
  ])
})

test('parseSkillFrontmatter: last duplicate key wins, missing fence yields empty fields, empty managedByPlugin throws', { timeout: 60_000 }, () => {
  assert.deepEqual(parseSkillFrontmatter('---\nname: a\ndescription: >\n  first\n  second\nname: b\n---\nbody'), {
    name: 'b',
    description: 'first second',
  })
  assert.deepEqual(parseSkillFrontmatter('# no frontmatter\n'), { name: '', description: '' })
  assert.throws(() => parseSkillFrontmatter('---\nmanagedByPlugin:\n---\n'), /managedByPlugin value is empty/)
})

test('parseLeadingSkillInvocation: matches bare, single-line, multiline, leading-space inputs and rejects invalid or mid-sentence forms', { timeout: 60_000 }, () => {
  assert.equal(SKILL_SLASH_COMMAND_PREFIX, '/skill:')
  assert.equal(parseLeadingSkillInvocation, parseFromBrowser)

  // Bare /skill:id
  assert.deepEqual(parseLeadingSkillInvocation('/skill:git-commit'), {
    kind: 'match',
    skillId: 'git-commit',
    remainder: '',
  })

  // Leading spaces + single-line remainder
  assert.deepEqual(parseLeadingSkillInvocation('   /skill:git-commit   please review staged diff  '), {
    kind: 'match',
    skillId: 'git-commit',
    remainder: 'please review staged diff',
  })

  // Multiline remainder preserves internal newlines while trimming outer whitespace
  assert.deepEqual(parseLeadingSkillInvocation('/skill:my.skill_1\n  line 1\n\nline 2  \n'), {
    kind: 'match',
    skillId: 'my.skill_1',
    remainder: 'line 1\n\nline 2',
  })

  // Mid-sentence or non-skill slash commands return none
  assert.deepEqual(parseLeadingSkillInvocation('请看 /skill:git-commit'), { kind: 'none' })
  assert.deepEqual(parseLeadingSkillInvocation('/new topic'), { kind: 'none' })
  assert.deepEqual(parseLeadingSkillInvocation('hello world'), { kind: 'none' })

  // Empty or illegal skill id returns invalid with rawToken and diagnostic reason
  const emptyRes = parseLeadingSkillInvocation('/skill: hello')
  assert.equal(emptyRes.kind, 'invalid')
  if (emptyRes.kind === 'invalid') {
    assert.equal(emptyRes.rawToken, '/skill:')
    assert.ok(emptyRes.reason.length > 0)
  }

  const badRes = parseLeadingSkillInvocation('/skill:../bad rest')
  assert.equal(badRes.kind, 'invalid')
  if (badRes.kind === 'invalid') {
    assert.equal(badRes.rawToken, '/skill:../bad')
    assert.match(badRes.reason, /illegal skill id/)
  }
})

test('formatSkillFilesIndex: prints small non-plugin skills flat in deterministic order', { timeout: 60_000 }, () => {
  assert.equal(formatSkillFilesIndex, formatFromBrowser)
  assert.equal(expandSkillDirectoryPrefix, expandFromBrowser)
  assert.equal(formatSkillFilesIndex([]), '')

  const small = [
    'workflows/pr-audit.js',
    'references/guide.md',
    'README.md',
    'assets/logo.svg',
  ]
  const reversed = [...small].reverse()
  const expected = [
    'README.md',
    'assets/logo.svg',
    'references/guide.md',
    'workflows/pr-audit.js',
  ].join('\n')
  assert.equal(formatSkillFilesIndex(small), expected)
  assert.equal(formatSkillFilesIndex(reversed), expected)

  // Exactly 20 files without helmx/plugins/ stays completely flat
  const exactly20 = Array.from({ length: 20 }, (_, i) => `assets/item-${String(i + 1).padStart(2, '0')}.txt`)
  assert.equal(formatSkillFilesIndex(exactly20), exactly20.join('\n'))
})

test('formatSkillFilesIndex: always folds helmx/plugins/<id>/ while keeping kit metadata and primary directories direct', { timeout: 60_000 }, () => {
  // Even with <= 20 total files, helmx/plugins/<id>/ is collapsed into a single summary line
  const kitRefs = [
    'helmx/plugins/review-panel/dist-client/chunk-a.mjs',
    'helmx/plugins/review-panel/dist-client/client.mjs',
    'helmx/plugins/review-panel/dist-client/manifest.json',
    'helmx/plugins/review-panel/index.mjs',
    'helmx/plugins/review-panel/plugin.json',
    'helmx/plugins/alpha-tool/plugin.json',
    'helmx/plugins/alpha-tool/index.mjs',
    'helmx/templates/templates.json',
    'helmx/profiles/reviewer/SYSTEM.md',
    'helmx/profiles/reviewer/profile.json',
    'helmx/kit.json',
    'workflows/pr-audit.js',
    'references/guide.md',
    'README.md',
  ]
  const output = formatSkillFilesIndex(kitRefs)
  assert.equal(
    output,
    [
      'README.md',
      'references/guide.md',
      'workflows/pr-audit.js',
      'helmx/kit.json',
      'helmx/profiles/reviewer/SYSTEM.md',
      'helmx/profiles/reviewer/profile.json',
      'helmx/templates/templates.json',
      'helmx/plugins/alpha-tool/ (2 files: index.mjs, plugin.json — pass path to load_skill to list)',
      'helmx/plugins/review-panel/ (5 files: index.mjs, plugin.json, dist-client/... — pass path to load_skill to list)',
    ].join('\n'),
  )
  // Order-independent deterministic output regardless of input shuffling
  assert.equal(formatSkillFilesIndex([...kitRefs].reverse()), output)
})

test('formatSkillFilesIndex: folds remaining > 8 subdirectories on large skills and caps preview to 3 items', { timeout: 60_000 }, () => {
  const largeRefs = [
    'README.md',
    'references/overview.md',
    'workflows/deploy.js',
    'scripts/check.sh',
    'scripts/lint.sh',
    ...Array.from({ length: 10 }, (_, i) => `references/schemas/s${String(i + 1).padStart(2, '0')}.json`),
    ...Array.from({ length: 12 }, (_, i) => `templates/slide-${String(i + 1).padStart(2, '0')}.html`),
  ]
  const output = formatSkillFilesIndex(largeRefs)
  assert.equal(
    output,
    [
      'README.md',
      'references/overview.md',
      'workflows/deploy.js',
      'scripts/check.sh',
      'scripts/lint.sh',
      'references/schemas/ (10 files: s01.json, s02.json, s03.json — pass path to load_skill to list)',
      'templates/ (12 files: slide-01.html, slide-02.html, slide-03.html — pass path to load_skill to list)',
    ].join('\n'),
  )

  // Custom options override defaults cleanly
  const custom = formatSkillFilesIndex(
    ['a/1.txt', 'a/2.txt', 'a/3.txt', 'b/1.txt'],
    { maxFlatFiles: 3, maxDirFiles: 2 },
  )
  assert.equal(
    custom,
    [
      'b/1.txt',
      'a/ (3 files: 1.txt, 2.txt, 3.txt — pass path to load_skill to list)',
    ].join('\n'),
  )
})

test('expandSkillDirectoryPrefix: normalizes trailing slash, expands single level with subdir counts/hints, and rejects unsafe or non-dir paths', { timeout: 60_000 }, () => {
  const refs = [
    'references/guide.md',
    'helmx/plugins/app/plugin.json',
    'helmx/plugins/app/index.mjs',
    'helmx/plugins/app/src/helper.ts',
    'helmx/plugins/app/src/view.tsx',
    'helmx/plugins/app/dist-client/manifest.json',
    'helmx/plugins/app/dist-client/client.mjs',
    ...Array.from({ length: 8 }, (_, i) => `helmx/plugins/app/dist-client/chunk-${String(i + 1).padStart(2, '0')}.mjs`),
    'helmx/plugins/app-extra/index.mjs',
  ]

  const withoutSlash = expandSkillDirectoryPrefix(refs, 'helmx/plugins/app')
  const withSlash = expandSkillDirectoryPrefix(refs, 'helmx/plugins/app/')
  assert.deepEqual(withoutSlash, withSlash)
  assert.deepEqual(withoutSlash, {
    prefix: 'helmx/plugins/app/',
    listing: [
      'helmx/plugins/app/index.mjs',
      'helmx/plugins/app/plugin.json',
      'helmx/plugins/app/dist-client/ (10 files: chunk-01.mjs, chunk-02.mjs, chunk-03.mjs — pass path to load_skill to list)',
      'helmx/plugins/app/src/ (2 files: helper.ts, view.tsx)',
    ].join('\n'),
  })

  // Prefix boundary safety: `helmx/plugins/app` never pulls in `helmx/plugins/app-extra/*`
  assert.equal(withoutSlash!.listing.includes('app-extra'), false)

  // Expanding the deeper subdir lists all direct files deterministically
  const deeper = expandSkillDirectoryPrefix(refs, 'helmx/plugins/app/dist-client/')
  assert.ok(deeper !== undefined)
  assert.equal(deeper.prefix, 'helmx/plugins/app/dist-client/')
  assert.equal(deeper.listing.split('\n').length, 10)
  assert.ok(deeper.listing.includes('helmx/plugins/app/dist-client/manifest.json'))
  assert.ok(deeper.listing.includes('helmx/plugins/app/dist-client/client.mjs'))

  // Regular file, absent dir, and unsafe/malformed paths return undefined
  for (const invalid of [
    'references/guide.md',
    'helmx/plugins/missing',
    '',
    '/',
    '.',
    '../escape',
    '/etc/passwd',
    'helmx\\plugins\\app',
    'helmx/plugins/app//',
    'helmx/plugins/..',
    'helmx/plugins/a b',
  ]) {
    assert.equal(expandSkillDirectoryPrefix(refs, invalid), undefined, `expected undefined for ${JSON.stringify(invalid)}`)
  }
})
