import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  BUILTIN_NAMESPACE_PREFIX,
  CORE_NAMESPACE_PREFIX,
  CORE_OWNER_ID_PATTERN,
  MAX_SKILL_INVOCATIONS_PER_INPUT,
  SKILL_SLASH_COMMAND_PREFIX,
  expandSkillDirectoryPrefix,
  formatSkillFilesIndex,
  isBuiltinNamespace,
  isCoreNamespace,
  isProfileOwnerActive,
  isReservedPluginNamespace,
  isSkillAvailable,
  isSkillOwnerActive,
  isValidCoreOwnerId,
  parseLeadingSkillInvocations,
  parseSkillFrontmatter,
  parseSkillFrontmatterLines,
  stripBuiltinNamespace,
  type SkillSummary,
} from '../src/index.js'
import {
  expandSkillDirectoryPrefix as expandFromBrowser,
  formatSkillFilesIndex as formatFromBrowser,
  parseLeadingSkillInvocations as parseFromBrowser,
} from '../src/browser.js'

test('parseSkillFrontmatterLines & parseSkillFrontmatter: YAML ordering, duplicates, quotes, block scalars, and fences', () => {
  assert.deepEqual(
    parseSkillFrontmatterLines(['# comment', '', 'license: MIT', 'name: "quoted name"', "description: 'It''s fine'", 'name: dup', 'note: a"b']),
    [
      { key: 'license', value: 'MIT' }, { key: 'name', value: 'quoted name' },
      { key: 'description', value: "It's fine" }, { key: 'name', value: 'dup' }, { key: 'note', value: 'a"b' },
    ],
  )
  assert.deepEqual(parseSkillFrontmatterLines([]), [])
  assert.deepEqual(parseSkillFrontmatterLines(['description: >-', '  A', '', '  B', 'name: x']), [{ key: 'description', value: 'A B' }, { key: 'name', value: 'x' }])
  assert.deepEqual(parseSkillFrontmatterLines(['description: |', '  A', '  B', '', 'name: x']), [{ key: 'description', value: 'A\nB' }, { key: 'name', value: 'x' }])
  assert.deepEqual(parseSkillFrontmatterLines(['description: >', '  only', '---']), [{ key: 'description', value: 'only' }])
  assert.deepEqual(parseSkillFrontmatterLines(['description: >', '  first', '  second']), [{ key: 'description', value: 'first second' }])

  assert.deepEqual(parseSkillFrontmatter('---\nname: a\ndescription: >\n  first\n  second\nname: b\n---\nbody'), { name: 'b', description: 'first second' })
  for (const value of [true, false]) {
    assert.equal(parseSkillFrontmatter(`---\ndisable-model-invocation: ${value}\n---`).disableModelInvocation, value)
  }
  for (const value of ['', 'yes', '0']) {
    assert.throws(() => parseSkillFrontmatter(`---\ndisable-model-invocation: ${value}\n---`), /disable-model-invocation/)
  }
  assert.deepEqual(parseSkillFrontmatter('# no frontmatter\n'), { name: '', description: '' })
  assert.throws(() => parseSkillFrontmatter('---\nmanagedByPlugin:\n---\n'), /managedByPlugin value is empty/)
})

test('parseLeadingSkillInvocations: single/multi/dedup/cap matches, non-matches, and invalid token diagnostics', () => {
  assert.equal(SKILL_SLASH_COMMAND_PREFIX, '/skill:')
  assert.equal(parseLeadingSkillInvocations, parseFromBrowser)
  assert.equal(MAX_SKILL_INVOCATIONS_PER_INPUT, 5)

  const five = Array.from({ length: 5 }, (_, i) => `/skill:s${i + 1}`).join(' ')
  for (const [input, skillIds, remainder] of [
    ['/skill:git-commit', ['git-commit'], ''],
    ['   /skill:git-commit   please review staged diff  ', ['git-commit'], 'please review staged diff'],
    ['/skill:my.skill_1\n  line 1\n\nline 2  \n', ['my.skill_1'], 'line 1\n\nline 2'],
    ['/skill:a  /skill:b\n  line 1\n\nline 2 ', ['a', 'b'], 'line 1\n\nline 2'],
    ['  /skill:a /skill:b /skill:c  ', ['a', 'b', 'c'], ''],
    ['/skill:a /skill:a x', ['a'], 'x'],
    ['/skill:b /skill:a /skill:b /skill:a', ['b', 'a'], ''],
    [`${five} go`, ['s1', 's2', 's3', 's4', 's5'], 'go'],
    ['/skill:a please read /skill:b carefully', ['a'], 'please read /skill:b carefully'],
    ['/skill:a\n/skill:b', ['a', 'b'], ''],
  ] as const) {
    assert.deepEqual(parseLeadingSkillInvocations(input), { kind: 'match', skillIds: [...skillIds], remainder })
  }

  for (const noneInput of ['请看 /skill:git-commit', '/new topic', 'hello world', '']) {
    assert.deepEqual(parseLeadingSkillInvocations(noneInput), { kind: 'none' })
  }

  const six = Array.from({ length: 6 }, (_, i) => `/skill:s${i + 1}`).join(' ')
  for (const [input, rawToken, reasonMatch] of [
    ['/skill: hello', '/skill:', /^missing skill id after \/skill:$/],
    ['/skill:../bad rest', '/skill:../bad', /illegal skill id/],
    ['/skill:a /skill:', '/skill:', /^missing skill id after \/skill:$/],
    ['/skill:a/skill:b x', '/skill:a/skill:b', /illegal skill id/],
    [`${six} go`, '/skill:s6', new RegExp(`^at most ${MAX_SKILL_INVOCATIONS_PER_INPUT} skills per message$`)],
  ] as const) {
    const res = parseLeadingSkillInvocations(input)
    assert.equal(res.kind, 'invalid')
    if (res.kind === 'invalid') {
      assert.equal(res.rawToken, rawToken)
      assert.match(res.reason, reasonMatch)
    }
  }
})

test('formatSkillFilesIndex & expandSkillDirectoryPrefix: flat/plugin/subdir folding, single-level expansion, and path safety', () => {
  assert.equal(formatSkillFilesIndex, formatFromBrowser)
  assert.equal(expandSkillDirectoryPrefix, expandFromBrowser)
  assert.equal(formatSkillFilesIndex([]), '')

  const small = ['workflows/pr-audit.js', 'references/guide.md', 'README.md', 'assets/logo.svg']
  const smallExpected = 'README.md\nassets/logo.svg\nreferences/guide.md\nworkflows/pr-audit.js'
  assert.equal(formatSkillFilesIndex(small), smallExpected)
  assert.equal(formatSkillFilesIndex([...small].reverse()), smallExpected)
  const exactly20 = Array.from({ length: 20 }, (_, i) => `assets/item-${String(i + 1).padStart(2, '0')}.txt`)
  assert.equal(formatSkillFilesIndex(exactly20), exactly20.join('\n'))

  const kitRefs = [
    'helmx/plugins/review-panel/dist-client/chunk-a.mjs', 'helmx/plugins/review-panel/dist-client/client.mjs',
    'helmx/plugins/review-panel/dist-client/manifest.json', 'helmx/plugins/review-panel/index.mjs',
    'helmx/plugins/review-panel/plugin.json', 'helmx/plugins/alpha-tool/plugin.json', 'helmx/plugins/alpha-tool/index.mjs',
    'helmx/templates/templates.json', 'helmx/profiles/reviewer/SYSTEM.md', 'helmx/profiles/reviewer/profile.json',
    'helmx/kit.json', 'workflows/pr-audit.js', 'references/guide.md', 'README.md',
  ]
  const kitOut = formatSkillFilesIndex(kitRefs)
  assert.equal(kitOut, [
    'README.md', 'helmx/kit.json',
    'helmx/profiles/reviewer/SYSTEM.md', 'helmx/profiles/reviewer/profile.json', 'helmx/templates/templates.json',
    'references/guide.md', 'workflows/pr-audit.js',
    'helmx/plugins/alpha-tool/ (2 files: index.mjs, plugin.json — pass path to load_skill to list)',
    'helmx/plugins/review-panel/ (5 files: index.mjs, plugin.json, dist-client/... — pass path to load_skill to list)',
  ].join('\n'))
  assert.equal(formatSkillFilesIndex([...kitRefs].reverse()), kitOut)
  const renamed = (path: string) => path.replaceAll('helmx/', 'assets/').replaceAll('plugins/', 'modules/')
    .replaceAll('workflows/', 'scripts/').replaceAll('plugin.json', 'spec.json').replaceAll('kit.json', 'index.json')
  assert.equal(formatSkillFilesIndex(kitRefs.map(renamed)), renamed(kitOut))

  const largeRefs = [
    'README.md', 'references/overview.md', 'scripts/check.sh', 'scripts/lint.sh', 'workflows/deploy.js',
    ...Array.from({ length: 10 }, (_, i) => `references/schemas/s${String(i + 1).padStart(2, '0')}.json`),
    ...Array.from({ length: 12 }, (_, i) => `templates/slide-${String(i + 1).padStart(2, '0')}.html`),
  ]
  assert.equal(formatSkillFilesIndex(largeRefs), [
    'README.md', 'references/overview.md', 'scripts/check.sh', 'scripts/lint.sh', 'workflows/deploy.js',
    'references/schemas/ (10 files: s01.json, s02.json, s03.json — pass path to load_skill to list)',
    'templates/ (12 files: slide-01.html, slide-02.html, slide-03.html — pass path to load_skill to list)',
  ].join('\n'))
  assert.equal(
    formatSkillFilesIndex(['a/1.txt', 'a/2.txt', 'a/3.txt', 'b/1.txt'], { maxFlatFiles: 3, maxDirFiles: 2 }),
    'b/1.txt\na/ (3 files: 1.txt, 2.txt, 3.txt — pass path to load_skill to list)',
  )

  const refs = [
    'references/guide.md', 'helmx/plugins/app/plugin.json', 'helmx/plugins/app/index.mjs',
    'helmx/plugins/app/src/helper.ts', 'helmx/plugins/app/src/view.tsx',
    'helmx/plugins/app/dist-client/manifest.json', 'helmx/plugins/app/dist-client/client.mjs',
    ...Array.from({ length: 8 }, (_, i) => `helmx/plugins/app/dist-client/chunk-${String(i + 1).padStart(2, '0')}.mjs`),
    'helmx/plugins/app-extra/index.mjs',
  ]
  const expanded = expandSkillDirectoryPrefix(refs, 'helmx/plugins/app')
  assert.deepEqual(expanded, expandSkillDirectoryPrefix(refs, 'helmx/plugins/app/'))
  assert.deepEqual(expanded, {
    prefix: 'helmx/plugins/app/',
    listing: [
      'helmx/plugins/app/index.mjs', 'helmx/plugins/app/plugin.json',
      'helmx/plugins/app/dist-client/ (10 files: chunk-01.mjs, chunk-02.mjs, chunk-03.mjs — pass path to load_skill to list)',
      'helmx/plugins/app/src/ (2 files: helper.ts, view.tsx)',
    ].join('\n'),
  })
  assert.equal(expanded!.listing.includes('app-extra'), false)

  const deeper = expandSkillDirectoryPrefix(refs, 'helmx/plugins/app/dist-client/')
  assert.ok(deeper && deeper.prefix === 'helmx/plugins/app/dist-client/' && deeper.listing.split('\n').length === 10)
  assert.ok(deeper.listing.includes('helmx/plugins/app/dist-client/manifest.json') && deeper.listing.includes('helmx/plugins/app/dist-client/client.mjs'))

  for (const invalid of ['references/guide.md', 'helmx/plugins/missing', '', '/', '.', '../escape', '/etc/passwd', 'helmx\\plugins\\app', 'helmx/plugins/app//', 'helmx/plugins/..', 'helmx/plugins/a b']) {
    assert.equal(expandSkillDirectoryPrefix(refs, invalid), undefined, JSON.stringify(invalid))
  }
})

test('skill availability policy and core:/builtin: namespace predicates', () => {
  const ordinary: SkillSummary = { id: 'review', name: 'Review', references: [] }
  const managed: SkillSummary = { ...ordinary, managedByPlugin: 'community:review' }
  const coreManaged: SkillSummary = { id: 'helmx-cli', name: 'Helmx CLI', references: [], managedByPlugin: 'core:host' }
  const malformedCore: SkillSummary = { id: 'bad-core', name: 'Bad Core', references: [], managedByPlugin: 'core:' }
  const empty = new Set<string>()
  const withRev = new Set(['community:review'])

  const policyCases: Array<[SkillSummary, { skills?: string[] }, Set<string>, boolean]> = [
    [ordinary, {}, empty, true], [ordinary, { skills: [] }, empty, false],
    [ordinary, { skills: ['review'] }, empty, true], [ordinary, { skills: ['other'] }, empty, false],
    [managed, {}, empty, false], [managed, { skills: ['review'] }, empty, false],
    [managed, {}, withRev, true], [managed, { skills: ['review'] }, withRev, true], [managed, { skills: [] }, withRev, false],
    [coreManaged, {}, empty, true], [coreManaged, { skills: ['helmx-cli'] }, empty, true],
    [coreManaged, { skills: [] }, empty, false], [coreManaged, { skills: ['other'] }, empty, false],
    [malformedCore, {}, empty, false],
  ]
  for (const [skill, profile, enabled, expected] of policyCases) {
    assert.equal(isSkillAvailable(skill, profile, enabled), expected)
  }

  for (const [owner, enabled, expected] of [
    [undefined, empty, true], ['core:host', empty, true], ['core:conversations', empty, true],
    ['core:profiles', empty, true], ['core:plugins', empty, true], ['core:', empty, false], ['core:bad.id', empty, false],
    ['builtin:mentions', empty, false], ['builtin:mentions', new Set(['builtin:mentions']), true],
  ] as const) {
    assert.equal(isSkillOwnerActive(owner, enabled), expected)
  }
  for (const [owner, enabled, expected] of [
    [undefined, empty, true], ['core:profiles', empty, true], ['core:', empty, false], ['core:bad.id', empty, false],
    ['builtin:superagent', empty, false], ['builtin:superagent', new Set(['builtin:superagent']), true],
  ] as const) {
    assert.equal(isProfileOwnerActive(owner, enabled), expected)
  }

  assert.deepEqual([CORE_NAMESPACE_PREFIX, BUILTIN_NAMESPACE_PREFIX, CORE_OWNER_ID_PATTERN.test('core:conversations')], ['core:', 'builtin:', true])
  for (const [s, expected] of [['core:host', true], ['core:', true], ['builtin:mentions', false], ['my-plugin', false]] as const) assert.equal(isCoreNamespace(s), expected)
  for (const [s, expected] of [['core:host', true], ['core:node_v2-beta', true], ['core:', false], ['core:bad.name', false], ['core:a:b', false], ['builtin:host', false]] as const) assert.equal(isValidCoreOwnerId(s), expected)
  for (const [s, expected] of [['builtin:mentions', true], ['core:host', false], ['custom', false]] as const) assert.equal(isBuiltinNamespace(s), expected)
  for (const [s, expected] of [['core:conversations', true], ['builtin:mentions', true], ['community-plugin', false]] as const) assert.equal(isReservedPluginNamespace(s), expected)
  for (const [s, expected] of [['builtin:workflow', 'workflow'], ['core:conversations', 'core:conversations'], ['community-plugin', 'community-plugin']] as const) assert.equal(stripBuiltinNamespace(s), expected)
})
