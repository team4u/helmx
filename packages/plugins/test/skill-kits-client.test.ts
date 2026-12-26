import assert from 'node:assert/strict'
import { test } from 'vitest'
import { kitTranslator } from '../src/skill-kits/client/copy.ts'
import { parseSkillKitsResponse, type SkillKitStatusSummary } from '../src/skill-kits/client/status.ts'
import { buildSkillKitSyncDraft, getSkillKitBadge, isSkillKitPendingSync, kitFiles } from '../src/skill-kits/client/model.ts'

const enT = kitTranslator('en')
const zhT = kitTranslator('zh-CN')

test('status decoder validates the full response and keeps only display fields', () => {
  const parsed = parseSkillKitsResponse({
    kits: [
      {
        skillId: 'review-suite', source: 'agents', version: '1.2.0', status: 'outdated',
        profiles: [{ id: 'code-reviewer', status: 'conflict', base: {}, local: {}, upstream: {} }],
        templates: [{ id: 'pr-checklist', status: 'clean_update' }],
        plugins: [{ id: 'review-panel', status: 'missing', resolvedSource: '/abs/path' }],
        extraFieldFromBackend: true,
      },
      { skillId: 'broken-kit', status: 'invalid_manifest', error: 'duplicate profile id', profiles: [], templates: [], plugins: [] },
    ],
  }, enT)
  assert.equal(parsed.kits.length, 2)
  assert.deepEqual(parsed.kits[0]!.profiles, [{ id: 'code-reviewer', status: 'conflict' }])
  assert.deepEqual([parsed.kits[1]!.status, parsed.kits[1]!.error], ['invalid_manifest', 'duplicate profile id'])

  const byId = new Map(parsed.kits.map(kit => [kit.skillId, kit]))
  assert.deepEqual([byId.get('review-suite')?.version, isSkillKitPendingSync(byId.get('review-suite')), isSkillKitPendingSync(byId.get('broken-kit'))], ['1.2.0', true, false])

  const emptyKit = { skillId: 'x', status: 'outdated', profiles: [], templates: [], plugins: [] }
  for (const [payload, re] of [
    [null, /builtin:skill-kits\.status/], [[], /builtin:skill-kits\.status/], [{}, /kits must be an array/],
    [{ kits: [{ ...emptyKit, skillId: '' }] }, /skillId/], [{ kits: [{ ...emptyKit, status: 'unknown' }] }, /status/],
    [{ kits: [{ ...emptyKit, source: 'weird' }] }, /source/], [{ kits: [{ ...emptyKit, profiles: 'bad' }] }, /profiles/],
    [{ kits: [{ ...emptyKit, plugins: [{ id: 'plugin', status: 'clean_update' }] }] }, /plugins\[0\]/],
    [{ kits: [{ ...emptyKit, profiles: [{ id: '', status: 'ok' }] }] }, /profiles\[0\]/],
  ] as const) assert.throws(() => parseSkillKitsResponse(payload, enT), re)
  assert.throws(() => parseSkillKitsResponse({}, zhT), /builtin:skill-kits\.status 输出不合法/)
})

test('manifest badges, pending states and sync drafts use localized public actions and explicit scopes', () => {
  assert.equal(getSkillKitBadge(false, undefined, zhT), null)
  assert.deepEqual([getSkillKitBadge(true, undefined, zhT)?.label, getSkillKitBadge(true, undefined, zhT)?.tone], ['套件', 'neutral'])
  const outdated: SkillKitStatusSummary = { skillId: 'review-suite', status: 'outdated', profiles: [{ id: 'reviewer', status: 'clean_update' }], templates: [], plugins: [{ id: 'review-panel', status: 'missing' }] }
  const pendingZh = getSkillKitBadge(true, outdated, zhT)
  assert.deepEqual([pendingZh?.label, pendingZh?.tone, pendingZh?.needsSync], ['套件 · 待同步', 'accent', true])
  const invalidZh = getSkillKitBadge(true, { skillId: 'bad-kit', status: 'invalid_manifest', error: 'bad json', profiles: [], templates: [], plugins: [] }, zhT)
  assert.deepEqual([invalidZh?.label, invalidZh?.tone, invalidZh?.icon, invalidZh?.needsSync], ['套件 · 清单异常', 'warn', 'alert-triangle', false])

  assert.equal(buildSkillKitSyncDraft('review-suite', zhT, { nodeId: 'code2' }), '请检查并同步 review-suite 的伴生套件。调用 core:skills.read、builtin:skill-kits.status 和 builtin:skill-kits.record 时使用作用域 {"nodeId":"code2"}。')
  assert.ok(buildSkillKitSyncDraft('review-suite', enT, { conversationId: 4 }).includes('{"conversationId":4}'))
})

test('only a manifest claims the bundled files, preserving original paths for the reader', () => {
  const references = ['./helmx/kit.json', 'helmx/profiles/p/SYSTEM.md', 'helmx/templates/t.json', 'helmx/plugins/example/src/file.ts', 'docs/readme.md']
  const files = kitFiles([{ id: 'x', name: 'X', references }, { id: 'other', name: 'Y', references: references.slice(1) }])
  assert.deepEqual([...files.keys()], ['x'])
  assert.equal(files.get('x')?.get('./helmx/kit.json')?.icon, 'boxes')
  assert.deepEqual([...files.get('x')!.values()].map(file => file.group), ['helmx/', 'helmx/profiles/', 'helmx/templates/', 'helmx/plugins/example/'])
})
