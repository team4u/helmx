/**
 * Unit tests for `notes/capture.ts` (silent conversation -> note distillation)
 * and `notes/organizer.ts` (CAS-guarded Inbox Organizer proposals + Myers line diff).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HelmxError, type ConversationEntry } from '@helmx/protocol'
import {
  buildCapturedNoteMarkdown,
  extractDistilledConversationDraft,
  extractSourceConversationFromFields,
  formatSourceConversationUrl,
  parseCaptureArgs,
  parseCaptureModelOutput,
  parseSourceConversationUrl,
  prepareConversationTranscriptForCapture,
} from '../src/notes/capture.js'
import { parseNoteMarkdown } from '../src/notes/frontmatter.js'
import {
  APPLY_PROPOSAL_INPUT_SCHEMA,
  APPLY_PROPOSAL_OUTPUT_SCHEMA,
  ORGANIZER_PROPOSAL_ITEM_SCHEMA,
  applyOrganizerProposalItems,
  computeLineDiff,
  parseOrganizerModelPlan,
  updateNoteFrontmatterPreservingBody,
  validateOrganizerProposalItem,
  type OrganizerIoPort,
  type OrganizerProposalItem,
} from '../src/notes/organizer.js'
import { sha256Hex } from '../src/notes/vault.js'

const TIMEOUT = { timeout: 60_000 } as const

function collectSchemaDescriptions(schema: unknown, out: string[] = []): string[] {
  if (schema === null || typeof schema !== 'object') return out
  if (Array.isArray(schema)) {
    for (const item of schema) collectSchemaDescriptions(item, out)
    return out
  }
  const obj = schema as Record<string, unknown>
  if (typeof obj.description === 'string') {
    out.push(obj.description)
  }
  for (const val of Object.values(obj)) {
    collectSchemaDescriptions(val, out)
  }
  return out
}

test('capture: parseSourceConversationUrl & formatSourceConversationUrl round-trip strictly', TIMEOUT, () => {
  assert.equal(formatSourceConversationUrl(17), 'helmx://conversation/17')
  assert.equal(formatSourceConversationUrl(17, 42), 'helmx://conversation/17#entry-42')

  assert.deepEqual(parseSourceConversationUrl('helmx://conversation/17'), {
    conversationId: 17,
  })
  assert.deepEqual(parseSourceConversationUrl('  helmx://conversation/17#entry-42  '), {
    conversationId: 17,
    entryId: 42,
  })

  for (const invalid of [
    null,
    undefined,
    123,
    '',
    'https://example.com/conversation/17',
    'helmx://conversation/0',
    'helmx://conversation/-5',
    'helmx://conversation/17#entry-0',
    'helmx://conversation/17/extra',
  ]) {
    assert.equal(parseSourceConversationUrl(invalid), undefined)
  }

  assert.throws(() => formatSourceConversationUrl(0), /positive safe integer/)
  assert.throws(() => formatSourceConversationUrl(1, -2), /positive safe integer/)
})

test('capture: parseCaptureArgs parses optional vault prefixes and hint text', TIMEOUT, () => {
  assert.deepEqual(parseCaptureArgs(undefined), {})
  assert.deepEqual(parseCaptureArgs('   '), {})
  assert.deepEqual(parseCaptureArgs('架构决策要点'), { hint: '架构决策要点' })
  assert.deepEqual(parseCaptureArgs('--vault work-docs 提炼接口边界'), {
    vault: 'work-docs',
    hint: '提炼接口边界',
  })
  assert.deepEqual(parseCaptureArgs('--vault=work-docs 提炼接口边界'), {
    vault: 'work-docs',
    hint: '提炼接口边界',
  })
  assert.deepEqual(parseCaptureArgs('vault:default   '), {
    vault: 'default',
  })
  assert.throws(() => parseCaptureArgs('--vault ../escape 恶意'), /Invalid Vault ID/)
})

test('capture: buildCapturedNoteMarkdown strips AI fluff and round-trips cleanly with parseNoteMarkdown', TIMEOUT, () => {
  const md = buildCapturedNoteMarkdown({
    title: '微内核边界决策',
    conversationId: 88,
    entryId: 105,
    summaryBody: '好的，以下是为你整理的结论：\n\n- 派生索引只落插件数据目录\n- 禁止改动 state.sqlite',
    rawTranscriptExcerpt: '**用户**：索引应该放哪里？\n\n**助手**：放在插件数据目录。',
    tags: ['架构', 'notes', '架构'],
    capturedAt: '2026-12-04T21:00:00+08:00',
  })

  const parsed = parseNoteMarkdown(md, 'inbox/2026-12/capture.md')
  assert.equal(parsed.title, '微内核边界决策')
  assert.equal(parsed.capturedAt, '2026-12-04T21:00:00+08:00')
  assert.deepEqual(parsed.tags, ['架构', 'notes'])
  assert.ok(!parsed.body.startsWith('好的'))
  assert.ok(parsed.body.includes('派生索引只落插件数据目录'))
  assert.ok(parsed.rawRecord?.includes('**用户**：索引应该放哪里？'))
  assert.deepEqual(extractSourceConversationFromFields(parsed.extraFields), {
    conversationId: 88,
    entryId: 105,
  })
})

test('capture: extractDistilledConversationDraft ignores pre-reset & tool noise, strips fluff, and redacts secrets', TIMEOUT, () => {
  const entries: ConversationEntry[] = [
    {
      id: '1',
      kind: 'helmx.input',
      data: { text: 'reset 之前被忽略的历史提问', origin: 'human' },
    },
    { id: '2', kind: 'pi.reset' },
    {
      id: '3',
      kind: 'helmx.input',
      data: { text: '如何避免并发编辑覆盖笔记？token=SECRET_XYZ', origin: 'human' },
    },
    {
      id: '4',
      kind: 'pi.tool-result',
      data: { output: 'noisy tool output that must be excluded' },
    },
    {
      id: '5',
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: '好的，这里为你总结：使用 expectedSha256 乐观锁校验，遇到 409 冲突跳过该项。token=SECRET_XYZ',
            },
          ],
        },
      ],
    },
  ]

  const draft = extractDistilledConversationDraft(entries, '并发编辑保护', 'CAS 乐观锁实践', {
    redact: (text) => text.replace(/SECRET_XYZ/g, '[REDACTED]'),
  })

  assert.equal(draft.title, 'CAS 乐观锁实践')
  assert.equal(draft.turnCount, 2)
  assert.equal(draft.lastEntryId, 5)
  assert.ok(!draft.summaryBody.includes('reset 之前'))
  assert.ok(!draft.summaryBody.includes('noisy tool output'))
  assert.ok(!draft.summaryBody.includes('SECRET_XYZ'))
  assert.ok(draft.summaryBody.includes('[REDACTED]'))
  assert.ok(draft.summaryBody.includes('expectedSha256'))
  assert.ok(!draft.rawTranscriptExcerpt.includes('SECRET_XYZ'))
  assert.ok(draft.rawTranscriptExcerpt.includes('**用户**：'))
  assert.ok(draft.rawTranscriptExcerpt.includes('**助手**：'))
})

test('organizer: JSON schemas keep English-only descriptions and validateProposalItem enforces per-kind contracts', TIMEOUT, () => {
  const descriptions = [
    ...collectSchemaDescriptions(ORGANIZER_PROPOSAL_ITEM_SCHEMA),
    ...collectSchemaDescriptions(APPLY_PROPOSAL_INPUT_SCHEMA),
    ...collectSchemaDescriptions(APPLY_PROPOSAL_OUTPUT_SCHEMA),
  ]
  assert.ok(descriptions.length > 10)
  for (const desc of descriptions) {
    assert.ok(!/[\u4e00-\u9fff]/.test(desc), `Expected English-only schema description, got: ${desc}`)
  }

  const valid = validateOrganizerProposalItem({
    id: 'p1',
    kind: 'move',
    summary: 'Move inbox note into topics',
    vault: 'default',
    path: 'inbox/2026-12/note.md',
    targetPath: 'topics/note.md',
    expectedSha256: 'abc123',
  })
  assert.equal(valid.kind, 'move')
  assert.equal(valid.targetPath, 'topics/note.md')

  assert.throws(
    () =>
      validateOrganizerProposalItem({
        id: 'bad-update',
        kind: 'update',
        summary: 'Missing content',
        vault: 'default',
        path: 'topics/a.md',
      }),
    /requires newContent/,
  )
  assert.throws(
    () =>
      validateOrganizerProposalItem({
        id: 'bad-move',
        kind: 'move',
        summary: 'Missing targetPath',
        vault: 'default',
        path: 'inbox/a.md',
      }),
    /requires targetPath/,
  )
  assert.throws(
    () =>
      validateOrganizerProposalItem({
        id: 'bad-path',
        kind: 'delete',
        summary: 'Escape path',
        vault: 'default',
        path: '../escape.md',
      }),
    /Invalid Vault-relative|Illegal/,
  )
})

test('organizer: computeLineDiff produces deterministic Myers diff reconstructing both before and after', TIMEOUT, () => {
  assert.deepEqual(computeLineDiff('', ''), [])

  const before = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n')
  const after = ['line 1', 'line 2 edited', 'line 3', 'line 3.5', 'line 5'].join('\r\n')

  const diff = computeLineDiff(before, after)
  const reconstructedBefore = diff
    .filter((d) => d.kind === 'context' || d.kind === 'remove')
    .map((d) => d.text)
    .join('\n')
  const reconstructedAfter = diff
    .filter((d) => d.kind === 'context' || d.kind === 'add')
    .map((d) => d.text)
    .join('\n')

  assert.equal(reconstructedBefore, before)
  assert.equal(reconstructedAfter, after.replace(/\r\n/g, '\n'))
  assert.ok(diff.some((d) => d.kind === 'context' && d.text === 'line 1'))
  assert.ok(diff.some((d) => d.kind === 'remove' && d.text === 'line 2'))
  assert.ok(diff.some((d) => d.kind === 'add' && d.text === 'line 2 edited'))
  assert.ok(diff.some((d) => d.kind === 'add' && d.text === 'line 3.5'))
  assert.ok(diff.some((d) => d.kind === 'remove' && d.text === 'line 4'))
})

test('organizer: applyOrganizerProposalItems applies valid items and skips 409 CAS conflicts honestly without overwriting concurrent edits', TIMEOUT, async () => {
  const store = new Map<string, string>([
    ['default:inbox/clean.md', '# Clean Inbox Note\n'],
    ['default:inbox/edited-by-user.md', '# User Concurrent Edit\n'],
    ['default:inbox/move-me.md', '# Move Source\n'],
    ['default:inbox/delete-me.md', '# Obsolete Draft\n'],
  ])

  const ioPort: OrganizerIoPort = {
    async read(vault, relPath) {
      const key = `${vault}:${relPath}`
      const content = store.get(key)
      if (content === undefined) {
        throw new HelmxError('not_found', `Note '${relPath}' not found`, 404)
      }
      return { content, sha256: sha256Hex(content) }
    },
    async save({ vault, path: relPath, content, expectedSha256 }) {
      const key = `${vault}:${relPath}`
      const current = store.get(key)
      if (expectedSha256 !== undefined) {
        if (current === undefined || sha256Hex(current) !== expectedSha256) {
          throw new HelmxError(
            'conflict',
            `Note '${relPath}' changed concurrently`,
            409,
          )
        }
      }
      store.set(key, content)
      return { path: relPath, sha256: sha256Hex(content) }
    },
    async create({ vault, path: relPath, content }) {
      const key = `${vault}:${relPath}`
      if (store.has(key)) {
        throw new HelmxError('conflict', `Destination '${relPath}' already exists`, 409)
      }
      store.set(key, content)
      return { path: relPath, sha256: sha256Hex(content) }
    },
    async delete({ vault, path: relPath }) {
      const key = `${vault}:${relPath}`
      if (!store.has(key)) {
        throw new HelmxError('not_found', `Note '${relPath}' not found`, 404)
      }
      store.delete(key)
      return { path: relPath, deleted: true }
    },
  }

  const proposals: OrganizerProposalItem[] = [
    {
      id: 'item-1-update-ok',
      kind: 'update',
      summary: 'Tag clean inbox note',
      vault: 'default',
      path: 'inbox/clean.md',
      expectedSha256: sha256Hex('# Clean Inbox Note\n'),
      newContent: '---\ntags: ["organized"]\n---\n\n# Clean Inbox Note\n',
    },
    {
      id: 'item-2-update-conflict',
      kind: 'update',
      summary: 'Stale proposal on concurrently edited note',
      vault: 'default',
      path: 'inbox/edited-by-user.md',
      expectedSha256: sha256Hex('# Older Version Before User Edit\n'),
      newContent: '# Organizer Overwrite Attempt\n',
    },
    {
      id: 'item-3-move-cross-vault',
      kind: 'move',
      summary: 'Move note to work-docs vault',
      vault: 'default',
      path: 'inbox/move-me.md',
      targetVault: 'work-docs',
      targetPath: 'topics/moved.md',
      expectedSha256: sha256Hex('# Move Source\n'),
    },
    {
      id: 'item-4-create-ok',
      kind: 'create',
      summary: 'Create index note',
      vault: 'default',
      path: 'topics/index.md',
      newContent: '# Index\n',
    },
    {
      id: 'item-5-delete-ok',
      kind: 'delete',
      summary: 'Delete obsolete draft',
      vault: 'default',
      path: 'inbox/delete-me.md',
      expectedSha256: sha256Hex('# Obsolete Draft\n'),
    },
    {
      id: 'item-6-delete-missing',
      kind: 'delete',
      summary: 'Delete missing file',
      vault: 'default',
      path: 'inbox/does-not-exist.md',
    },
  ]

  const result = await applyOrganizerProposalItems(proposals, ioPort)

  assert.deepEqual(
    result.applied.map((a) => a.id),
    ['item-1-update-ok', 'item-3-move-cross-vault', 'item-4-create-ok', 'item-5-delete-ok'],
  )
  assert.deepEqual(
    result.skippedConflicts.map((c) => c.id),
    ['item-2-update-conflict'],
  )
  assert.deepEqual(
    result.errors.map((e) => ({ id: e.id, code: e.code })),
    [{ id: 'item-6-delete-missing', code: 'not_found' }],
  )

  // Verify user's concurrent edit was NOT overwritten!
  assert.equal(store.get('default:inbox/edited-by-user.md'), '# User Concurrent Edit\n')
  // Verify move transferred content and deleted source.
  assert.equal(store.has('default:inbox/move-me.md'), false)
  assert.equal(store.get('work-docs:topics/moved.md'), '# Move Source\n')
  // Verify create and delete took effect.
  assert.equal(store.get('default:topics/index.md'), '# Index\n')
  assert.equal(store.has('default:inbox/delete-me.md'), false)
})

test('capture: prepareConversationTranscriptForCapture slices post-reset, strips trailing /capture, preserves >20 turns including middle conclusions under budget, and parseCaptureModelOutput validates JSON', TIMEOUT, () => {
  const entries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: 'pre-reset ignored message', origin: 'human' } },
    { id: '2', kind: 'pi.reset' },
  ]
  for (let i = 1; i <= 24; i += 1) {
    const marker = i === 12 ? 'MIDDLE_KEY_DECISION_QUORUM_3' : `turn-${i}-payload`
    entries.push({
      id: String(i * 2 + 1),
      kind: 'helmx.input',
      data: { text: `Question ${i}: ${marker} token=TOP_SECRET ${'x'.repeat(80)}`, origin: 'human' },
    })
    entries.push({
      id: String(i * 2 + 2),
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: `Answer ${i}: confirmed ${marker}` }] }],
    })
  }
  entries.push({ id: '100', kind: 'helmx.input', data: { text: '/capture focus on architecture', origin: 'human' } })

  const full = prepareConversationTranscriptForCapture(entries, {
    redact: (s) => s.replace(/TOP_SECRET/g, '[REDACTED]'),
  })
  assert.equal(full.turnCount, 48)
  assert.equal(full.lastEntryId, 50)
  assert.ok(!full.transcript.includes('pre-reset ignored'))
  assert.ok(!full.transcript.includes('/capture focus'))
  assert.ok(!full.transcript.includes('TOP_SECRET'))
  assert.ok(full.transcript.includes('[REDACTED]'))
  assert.ok(full.transcript.includes('MIDDLE_KEY_DECISION_QUORUM_3'))

  // Tight budget still preserves head + middle + tail conclusions
  const budgeted = prepareConversationTranscriptForCapture(entries, {
    maxChars: 2400,
    redact: (s) => s.replace(/TOP_SECRET/g, '[REDACTED]'),
  })
  assert.ok(budgeted.transcript.includes('Question 1:'), 'head turn preserved')
  assert.ok(budgeted.transcript.includes('MIDDLE_KEY_DECISION_QUORUM_3'), 'middle conclusion preserved')
  assert.ok(budgeted.transcript.includes('Answer 24:'), 'tail turn preserved')
  assert.ok(budgeted.transcript.includes('turn(s) omitted'))

  const parsedFenced = parseCaptureModelOutput(
    '```json\n{"title":"Quorum Architecture","tags":["distributed","quorum","distributed"],"summaryBody":"## Key Decision\\n- Quorum size = 3"}\n```',
  )
  assert.equal(parsedFenced.title, 'Quorum Architecture')
  assert.deepEqual(parsedFenced.tags, ['distributed', 'quorum'])
  assert.ok(parsedFenced.summaryBody.includes('Quorum size = 3'))

  for (const bad of ['', 'not json at all', '{"title":"Missing body"}', '{"title":"x","summaryBody":"y","tags":"bad"}']) {
    assert.throws(
      () => parseCaptureModelOutput(bad),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_model_output' && err.status === 502,
    )
  }
})

test('organizer: updateNoteFrontmatterPreservingBody keeps body & source verbatim, parseOrganizerModelPlan hydrates CAS, and atomic merge protects against partial deletion on conflict', TIMEOUT, async () => {
  const original = [
    '---',
    'title: "Raw Inbox Note"',
    'capturedAt: "2026-12-04T20:00:00+08:00"',
    'source: "helmx://conversation/77"',
    '---',
    '',
    'Exact verbatim body with code `const x = 1` and link [A](./a.md).',
    '',
  ].join('\n')

  const updated = updateNoteFrontmatterPreservingBody(original, {
    title: 'Clean Title',
    tags: ['architecture', 'cache'],
  })
  assert.ok(updated.includes('title: "Clean Title"'))
  assert.ok(updated.includes('tags: ["architecture","cache"]'))
  assert.ok(updated.includes('source: "helmx://conversation/77"'))
  assert.ok(updated.includes('capturedAt: "2026-12-04T20:00:00+08:00"'))
  assert.ok(updated.endsWith('\nExact verbatim body with code `const x = 1` and link [A](./a.md).\n'))

  const inboxA = '---\ntitle: "Cache A"\n---\n\nPoint A.\n'
  const inboxB = '---\ntitle: "Cache B"\n---\n\nPoint B.\n'
  const existingTarget = '---\ntitle: "Cache Guide"\nsource: "helmx://conversation/10"\n---\n\nExisting guide.\n'
  const inboxMap = new Map([
    [
      'inbox/a.md',
      {
        vault: 'default',
        path: 'inbox/a.md',
        title: 'Cache A',
        folder: 'inbox',
        tags: [],
        content: inboxA,
        body: 'Point A.',
        sha256: sha256Hex(inboxA),
        modifiedAt: 1,
        size: inboxA.length,
      },
    ],
    [
      'inbox/b.md',
      {
        vault: 'default',
        path: 'inbox/b.md',
        title: 'Cache B',
        folder: 'inbox',
        tags: [],
        content: inboxB,
        body: 'Point B.',
        sha256: sha256Hex(inboxB),
        modifiedAt: 2,
        size: inboxB.length,
      },
    ],
  ])

  const parsedPlan = await parseOrganizerModelPlan(
    JSON.stringify({
      proposals: [
        {
          kind: 'merge',
          summary: 'Merge Cache A and B into Cache Guide',
          sourcePaths: ['inbox/a.md', 'inbox/b.md'],
          targetPath: 'topics/cache-guide.md',
          title: 'Cache Guide',
          tags: ['cache'],
          mergedBody: 'Existing guide.\n\n- Point A\n- Point B',
        },
      ],
    }),
    {
      vaultId: 'default',
      inboxNotes: inboxMap,
      readExistingTarget: async (relPath) =>
        relPath === 'topics/cache-guide.md'
          ? {
              vault: 'default',
              path: relPath,
              title: 'Cache Guide',
              folder: 'topics',
              tags: [],
              content: existingTarget,
              body: 'Existing guide.',
              sha256: sha256Hex(existingTarget),
              modifiedAt: 3,
              size: existingTarget.length,
            }
          : undefined,
    },
  )

  assert.equal(parsedPlan.length, 1)
  const mergePlan = parsedPlan[0]!
  assert.equal(mergePlan.kind, 'merge')
  assert.equal(mergePlan.targetPath, 'topics/cache-guide.md')
  assert.equal(mergePlan.expectedSha256, sha256Hex(existingTarget))
  assert.equal(mergePlan.sourcePaths?.length, 2)
  assert.ok(mergePlan.newContent?.includes('source: "helmx://conversation/10"'))

  // 1) Source CAS mismatch MUST skip whole merge with ZERO target write and ZERO source deletions!
  const storeConflict = new Map<string, string>([
    ['default:inbox/a.md', inboxA],
    ['default:inbox/b.md', '---\ntitle: "Cache B"\n---\n\nUser edited B concurrently!\n'],
    ['default:topics/cache-guide.md', existingTarget],
  ])
  const makeIoPort = (store: Map<string, string>): OrganizerIoPort => ({
    async read(vault, relPath) {
      const content = store.get(`${vault}:${relPath}`)
      if (content === undefined) throw new HelmxError('not_found', `Not found: ${relPath}`, 404)
      return { content, sha256: sha256Hex(content) }
    },
    async save({ vault, path: relPath, content, expectedSha256 }) {
      const key = `${vault}:${relPath}`
      const cur = store.get(key)
      if (expectedSha256 !== undefined && (cur === undefined || sha256Hex(cur) !== expectedSha256)) {
        throw new HelmxError('conflict', `Conflict on ${relPath}`, 409)
      }
      store.set(key, content)
      return { path: relPath, sha256: sha256Hex(content) }
    },
    async create({ vault, path: relPath, content }) {
      const key = `${vault}:${relPath}`
      if (store.has(key)) throw new HelmxError('conflict', `Exists: ${relPath}`, 409)
      store.set(key, content)
      return { path: relPath, sha256: sha256Hex(content) }
    },
    async delete({ vault, path: relPath }) {
      const key = `${vault}:${relPath}`
      if (!store.has(key)) throw new HelmxError('not_found', `Not found: ${relPath}`, 404)
      store.delete(key)
      return { path: relPath, deleted: true }
    },
  })

  const conflictRes = await applyOrganizerProposalItems([mergePlan], makeIoPort(storeConflict))
  assert.equal(conflictRes.applied.length, 0)
  assert.deepEqual(conflictRes.skippedConflicts.map((c) => c.id), [mergePlan.id])
  assert.equal(storeConflict.get('default:topics/cache-guide.md'), existingTarget, 'target must remain untouched')
  assert.equal(storeConflict.has('default:inbox/a.md'), true, 'source A must NOT be deleted on conflict')
  assert.equal(storeConflict.has('default:inbox/b.md'), true, 'source B must NOT be deleted on conflict')

  // 2) Atomic merge happy path: writes target first, then deletes both absorbed inbox sources!
  const storeOk = new Map<string, string>([
    ['default:inbox/a.md', inboxA],
    ['default:inbox/b.md', inboxB],
    ['default:topics/cache-guide.md', existingTarget],
  ])
  const okRes = await applyOrganizerProposalItems([mergePlan], makeIoPort(storeOk))
  assert.deepEqual(okRes.applied.map((a) => a.id), [mergePlan.id])
  assert.equal(okRes.skippedConflicts.length, 0)
  assert.equal(okRes.errors.length, 0)
  assert.ok(storeOk.get('default:topics/cache-guide.md')?.includes('- Point A'))
  assert.ok(storeOk.get('default:topics/cache-guide.md')?.includes('- Point B'))
  assert.equal(storeOk.has('default:inbox/a.md'), false)
  assert.equal(storeOk.has('default:inbox/b.md'), false)
})
