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
  parseSourceConversationUrl,
} from '../src/notes/capture.js'
import { parseNoteMarkdown } from '../src/notes/frontmatter.js'
import {
  APPLY_PROPOSAL_INPUT_SCHEMA,
  APPLY_PROPOSAL_OUTPUT_SCHEMA,
  ORGANIZER_PROPOSAL_ITEM_SCHEMA,
  applyOrganizerProposalItems,
  computeLineDiff,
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
