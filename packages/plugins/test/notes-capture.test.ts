/**
 * Unit tests for `notes/capture.ts` (/capture args, Markdown builder, transcript budget, strict JSON parsing).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type ConversationEntry } from '@helmx/protocol'
import { buildCapturedNoteMarkdown, parseCaptureArgs, parseCaptureModelOutput, prepareConversationTranscriptForCapture } from '../src/notes/capture.js'
import { parseNoteMarkdown } from '../src/notes/note-markdown.js'

test('capture: parseCaptureArgs, pure Markdown builder, transcript budget, and strict JSON output parser', () => {
  for (const [inp, exp] of [
    [undefined, {}], ['   ', {}], ['架构决策要点', { hint: '架构决策要点' }],
    ['--vault work-docs 提炼接口边界', { vault: 'work-docs', hint: '提炼接口边界' }],
    ['--vault=work-docs 提炼接口边界', { vault: 'work-docs', hint: '提炼接口边界' }],
    ['vault:default   ', { vault: 'default' }],
  ] as const) assert.deepEqual(parseCaptureArgs(inp), exp)
  assert.throws(() => parseCaptureArgs('--vault ../escape 恶意'), /Invalid Vault ID/)

  const md = buildCapturedNoteMarkdown({ title: '微内核边界决策', conversationId: 88, summaryBody: '好的，以下是为你整理的结论：\n\n- 派生索引只落插件数据目录\n- 禁止改动 state.sqlite' })
  assert.ok(!md.startsWith('---') && !md.includes('helmx://') && md.endsWith('> 来源：[对话 #88](conversation:88)\n'))
  const parsed = parseNoteMarkdown(md, 'inbox/2026-12/微内核边界决策.md')
  assert.ok(parsed.title === '微内核边界决策' && !parsed.body.startsWith('好的') && parsed.body.includes('[对话 #88](conversation:88)'))
  assert.throws(() => buildCapturedNoteMarkdown({ title: 'Bad', conversationId: 0, summaryBody: 'Body' }), /positive safe integer/)

  const entries: ConversationEntry[] = [{ id: '1', kind: 'helmx.input', data: { text: 'pre-reset', origin: 'human' } }, { id: '2', kind: 'pi.reset' }]
  for (let i = 1; i <= 24; i += 1) {
    const m = i === 12 ? 'MIDDLE_KEY_DECISION_QUORUM_3' : `turn-${i}`
    entries.push({ id: String(i * 2 + 1), kind: 'helmx.input', data: { text: `Question ${i}: ${m} token=TOP_SECRET ${'x'.repeat(80)}`, origin: 'human' } })
    entries.push({ id: String(i * 2 + 2), kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: `Answer ${i}: confirmed ${m}` }] }] })
  }
  entries.push({ id: '100', kind: 'helmx.input', data: { text: '/capture focus', origin: 'human' } })

  const redact = (s: string) => s.replace(/TOP_SECRET/g, '[REDACTED]')
  const full = prepareConversationTranscriptForCapture(entries, { redact })
  assert.ok(full.turnCount === 48 && full.lastEntryId === 50 && !full.transcript.includes('pre-reset') && !full.transcript.includes('/capture') && !full.transcript.includes('TOP_SECRET') && full.transcript.includes('[REDACTED]') && full.transcript.includes('MIDDLE_KEY_DECISION_QUORUM_3'))

  const budgeted = prepareConversationTranscriptForCapture(entries, { maxChars: 2400, redact })
  assert.ok(budgeted.transcript.includes('Question 1:') && budgeted.transcript.includes('MIDDLE_KEY_DECISION_QUORUM_3') && budgeted.transcript.includes('Answer 24:') && budgeted.transcript.includes('turn(s) omitted'))

  const fenced = parseCaptureModelOutput('```json\n{"title":"Quorum Architecture","summaryBody":"## Key\\n- Quorum = 3"}\n```')
  assert.ok(fenced.title === 'Quorum Architecture' && fenced.summaryBody.includes('Quorum = 3'))
  for (const bad of ['', 'not json', '{"title":"No body"}', '{"title":"","summaryBody":"y"}']) {
    assert.throws(() => parseCaptureModelOutput(bad), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_model_output' && e.status === 502)
  }
})
