/**
 * Unit tests for `notes/capture.ts` (silent conversation -> note distillation).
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

const TIMEOUT = { timeout: 60_000 } as const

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
