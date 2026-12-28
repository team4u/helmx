/**
 * Deterministic tests for the shared bounded evidence selection (`conversation-evidence.ts`) driven by the
 * reusable evaluation samples in `notes-evidence-samples.ts`: multiple reversals, rollback (reset + rewind +
 * compaction), unconfirmed tails (unanswered / errored / pending ask), long-conversation trimming, tool
 * evidence merging/clipping, thinking & secret exclusion, `maxTurns` windows and byte budgets.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry } from '@helmx/protocol'
import { formatEvidenceUnitHeader, selectConversationEvidence, type ConversationEvidenceSelection } from '../src/conversation-evidence.js'
import { prepareConversationTranscriptForCapture } from '../src/notes/capture.js'
import {
  EVIDENCE_SAMPLES, longTrimSample, mixedSourceEntries, multiReversalSample, pendingAskSample, rewindRollbackSample, unconfirmedSample,
} from './notes-evidence-samples.js'

const redact = (s: string): string => s.replace(/TOP_SECRET/g, '[REDACTED]').replace(/SECRET_THINKING[A-Z_]*/g, '[REDACTED]')
const texts = (s: ConversationEvidenceSelection): string[] => s.units.map((u) => u.text)
const joined = (s: ConversationEvidenceSelection): string => texts(s).join('\n')
const byRole = (s: ConversationEvidenceSelection, role: ConversationEvidenceSelection['units'][number]['role']) => s.units.filter((u) => u.role === role)

test('evidence selection: every sample stays secret-free, thinking-free, chronological and within budget', () => {
  for (const sample of EVIDENCE_SAMPLES) {
    const full = selectConversationEvidence({ entries: sample.entries, redact, includeToolEvidence: true })
    assert.ok(joined(full).indexOf('TOP_SECRET') === -1 && joined(full).indexOf('SECRET_THINKING') === -1, `${sample.id}: secrets/thinking leaked`)
    for (let i = 1; i < full.units.length; i += 1) assert.ok(full.units[i]!.index > full.units[i - 1]!.index && full.units[i]!.turn >= full.units[i - 1]!.turn, `${sample.id}: not chronological`)
    for (const budget of [1_200, 2_400, 8_000]) {
      const trimmed = selectConversationEvidence({ entries: sample.entries, redact, includeToolEvidence: true, maxChars: budget })
      assert.ok(trimmed.chars <= budget, `${sample.id}: ${trimmed.chars} > ${budget}`)
      assert.equal(trimmed.totalUnits, full.totalUnits)
      assert.equal(trimmed.omittedUnits + trimmed.units.length, trimmed.totalUnits)
      const gapSum = trimmed.gaps.reduce((n, g) => n + g.count, 0)
      assert.equal(gapSum, trimmed.omittedUnits, `${sample.id}: gaps must account for every omitted unit`)
    }
  }
})

test('evidence uses host sources, keeps tool anchors across an agent steer, and filters quiet work', () => {
  const entries = mixedSourceEntries()
  const selection = selectConversationEvidence({ entries, redact, includeToolEvidence: true })
  assert.deepEqual(selection.units.map(u => [u.entryId, u.role]), [
    [1, 'user'], [3, 'agent'], [4, 'tool'], [5, 'trigger'], [6, 'input'], [7, 'assistant'], [11, 'assistant'],
  ])
  assert.equal(selection.units[2]?.callEntryId, 2)
  assert.equal(selection.units[2]?.text, 'bash {"command":"pnpm test"}\n→ Tests passed')
  assert.equal(selection.units.at(-1)?.replySource, 'Work report & check')
  assert.doesNotMatch(joined(selection), /INTERNAL/)
  assert.equal(selection.pending, undefined)

  const pending = selectConversationEvidence({ entries: entries.filter(e => e.id !== 6 && e.id !== 7), redact, includeToolEvidence: true })
  assert.deepEqual(pending.pending, { kind: 'unanswered_input', role: 'trigger' })

  const mixed = selectConversationEvidence({ entries: [{ id: 12, kind: 'pi.assistant', model: [
    { role: 'user', content: 'Injected tool-loop continuation' },
  ] }], redact })
  assert.equal(mixed.units[0]?.role, 'input')

  const published = { ...entries.at(-1)!, quiet: true as const, replySource: { label: '回'.repeat(256) } }
  const bounded = selectConversationEvidence({ entries: [published], redact, maxChars: 200, measure: Buffer.byteLength })
  assert.equal(bounded.units[0]?.text, 'Published result')
  assert.ok(bounded.chars <= 200)
})

test('multi-reversal: final state and passing verification are kept while the original decision stays as history', () => {
  const sample = multiReversalSample()
  const full = selectConversationEvidence({ entries: sample.entries, redact, includeToolEvidence: true })
  const fullText = joined(full)
  assert.ok(fullText.indexOf('最终方案：Redis 7') > fullText.indexOf('改为本地 LRU') && fullText.indexOf('改为本地 LRU') > fullText.indexOf('用 Redis 做缓存'))
  const tools = byRole(full, 'tool')
  assert.deepEqual(tools.map((t) => [t.toolName, t.isError === true, t.pending === true]), [['bash', true, false], ['bash', false, false]])
  assert.ok(tools[0]!.text.startsWith('bash {"command":"pnpm test"}\n→ ERROR: FAIL src/cache.test.ts') && tools[0]!.entryId === 6, 'a merged tool unit is anchored at its result entry')
  assert.ok(fullText.includes('12 passed') && fullText.includes('TOP_SECRET') === false && fullText.includes('[REDACTED]'))

  for (const budget of [1_200, 2_400]) {
    const small = selectConversationEvidence({ entries: sample.entries, redact, includeToolEvidence: true, maxChars: budget })
    const smallText = joined(small)
    assert.ok(smallText.includes('缓存方案定为 Redis'), 'head (original decision) must survive a small budget')
    assert.ok(smallText.includes('已按最终方案实现并验证'), 'tail (final state) must survive a small budget')
    assert.ok(small.units[small.units.length - 1]!.role === 'assistant', 'the latest turn wins the tail')
    const keptPadding = smallText.split('PADDING_ANSWER_').length - 1
    assert.ok(small.gaps.length > 0 && keptPadding < 10, `padding must be partly omitted and omissions reported (kept ${keptPadding})`)
  }
})

test('rollback: pre-reset and rewound turns are dropped, compaction is counted, invalid rewind markers are ignored', () => {
  const sample = rewindRollbackSample()
  const sel = selectConversationEvidence({ entries: sample.entries, redact, includeToolEvidence: true })
  const text = joined(sel)
  for (const gone of ['PRE_RESET_CLAIM_MONGODB', 'MongoDB', 'KAFKA_DRAFT_ANSWER', 'Kafka', 'summary of earlier context']) assert.ok(!text.includes(gone), `${gone} must not appear`)
  assert.ok(text.includes('RABBITMQ_FINAL_ANSWER') && text.includes('QUORUM_CONFIRMED_ANSWER'))
  assert.equal(sel.compactions, 1)
  assert.equal(sel.units.some((u) => u.role === 'assistant' && u.text.includes('summary')), false)

  const bogus: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'kept-before-bogus' } },
    { id: 2, kind: 'helmx.rewind', data: { fromEntryId: 5, throughEntryId: 99 } },
    { id: 3, kind: 'pi.system', model: [{ role: 'system', content: 'SYSTEM_PROMPT_LEAK' }] },
    { id: 4, kind: 'helmx.input', data: { origin: 'human', text: 'kept-after-bogus' } },
  ]
  const sel2 = selectConversationEvidence({ entries: bogus, redact: (s) => s })
  assert.deepEqual(texts(sel2), ['kept-before-bogus', 'kept-after-bogus'])
})

test('unconfirmed tails: unanswered input, failed turn without partial text, and pending ask_user are flagged', () => {
  const unanswered = selectConversationEvidence({ entries: unconfirmedSample().entries, redact, includeToolEvidence: true })
  assert.deepEqual(unanswered.pending, { kind: 'unanswered_input', role: 'user' })
  const failed = unanswered.units.find((u) => u.failed === true)
  assert.ok(failed !== undefined && failed.role === 'assistant' && failed.text.includes('rate limited') && failed.text.includes('[REDACTED]'))
  assert.ok(!joined(unanswered).includes('PARTIAL_REPLY_BEFORE_ABORT'))
  assert.equal(unanswered.pending?.kind, 'unanswered_input', 'a failed turn earlier in the tail does not hide the trailing question')

  const ask = selectConversationEvidence({ entries: pendingAskSample().entries, redact, includeToolEvidence: true })
  assert.deepEqual(ask.pending, { kind: 'pending_tool_call', toolName: 'ask_user' })
  const askUnit = ask.units[ask.units.length - 1]!
  assert.ok(askUnit.pending === true && askUnit.text === 'ask_user {"question":"保留旧表吗？"}')

  const withoutTools = selectConversationEvidence({ entries: pendingAskSample().entries, redact })
  assert.equal(withoutTools.units.some((u) => u.role === 'tool'), false)
  assert.deepEqual(withoutTools.pending, { kind: 'pending_tool_call', toolName: 'ask_user' }, 'an unanswered call is pending even without tool evidence')
  const answered = selectConversationEvidence({ entries: [...pendingAskSample().entries, { id: 5, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'call-3', toolName: 'ask_user', isError: false, content: 'yes' }] }], redact })
  assert.equal(answered.pending, undefined, 'a call that returned is no longer pending')
  const mixed: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'go' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'let me check' }, { type: 'toolCall', id: 'c9', name: 'ask_user', arguments: { question: 'sure?' } }] }] },
  ]
  assert.deepEqual(selectConversationEvidence({ entries: mixed, redact }).pending, { kind: 'pending_tool_call', toolName: 'ask_user' }, 'text before the call in the same message must not hide the pending call')
  const mixedDone = selectConversationEvidence({
    entries: [...mixed, { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c9', toolName: 'ask_user', isError: false, content: 'yes' }] }, { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'proceeding' }] }] }],
    redact, includeToolEvidence: true,
  })
  assert.equal(mixedDone.pending, undefined)
  assert.deepEqual(mixedDone.units.map((u) => [u.role, u.entryId, u.pending === true]), [['user', 1, false], ['assistant', 2, false], ['tool', 3, false], ['assistant', 4, false]])
})

test('long trim: head, middle key decision and tail survive; tool logs are clipped head+tail and flagged; tools spend only leftover budget', () => {
  const sample = longTrimSample()
  const sel = selectConversationEvidence({ entries: sample.entries, redact, includeToolEvidence: true, maxChars: 6_000 })
  const text = joined(sel)
  assert.ok(sel.chars <= 6_000 && text.includes('Question 1:') && text.includes('MIDDLE_KEY_DECISION_QUORUM_3') && text.includes('Answer 60:'))
  const tools = byRole(sel, 'tool')
  assert.ok(tools.length > 0 && tools.every((t) => t.truncated === true && t.text.includes('…[truncated]…') && t.text.includes('Tests  3 passed')))
  assert.ok(tools.every((t) => t.text.length <= 600 && !t.text.includes('log line\n'.repeat(40))))
  assert.ok(text.includes('TOP_SECRET') === false)

  const noTools = selectConversationEvidence({ entries: sample.entries, redact, maxChars: 6_000 })
  assert.ok(noTools.chars > sel.chars - 1 || noTools.units.length > byRole(sel, 'user').length + byRole(sel, 'assistant').length)
})

test('tool evidence: kernel truncation marker is rewritten, args are clipped, unmatched results and errors are kept honest', () => {
  const longLog = `${'a'.repeat(1_024)}\n\n...[helmx truncate: omitted 9000 characters (10000 chars / 300 lines; GET /api/conversations/1/entries/9 for untruncated original text)]...\n\n${'z'.repeat(512)}`
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'run it' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'thinking', thinking: 'NEVER_LEAK_REASONING' },
      { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.md', content: 'W'.repeat(5_000) } },
      { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'cat big.log' } },
    ] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'write', isError: false, content: 'ok' }] },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c2', toolName: 'bash', isError: false, truncated: true, totalChars: 10_000, content: [{ type: 'text', text: longLog }] }] },
    { id: 5, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'orphan', toolName: 'grep', isError: true, content: 'no match' }] },
    { id: 6, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }] },
  ]
  const sel = selectConversationEvidence({ entries, redact: (s) => s, includeToolEvidence: true })
  const tools = byRole(sel, 'tool')
  assert.equal(tools.length, 3)
  assert.ok(tools[0]!.text.startsWith('write {"path":"a.md","content":"WWW') && tools[0]!.text.includes('…\n→ ok') && tools[0]!.text.length < 400)
  assert.ok(!tools[1]!.text.includes('helmx truncate') && tools[1]!.truncated === true && tools[1]!.sourceChars === 10_000 && tools[1]!.text.includes('…[truncated]…') && tools[1]!.text.includes('zzz'))
  assert.ok(tools[2]!.text === 'grep → ERROR: no match' && tools[2]!.isError === true)
  assert.equal(joined(sel).includes('NEVER_LEAK_REASONING'), false)
  assert.deepEqual(tools.map((t) => t.entryId), [3, 4, 5])
  assert.equal(sel.units.find((u) => u.role === 'assistant' && u.text === 'done')?.entryId, 6)
})

test('review regressions: rendered budget holds for dense short entries, parallel unanswered calls, out-of-order results, and pre-serialization redaction', () => {
  // Dense short entries: the budget is spent on what is rendered (headers included), not only on body text.
  const dense: ConversationEntry[] = [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'run all' } }]
  for (let i = 1; i <= 5_000; i += 1) {
    dense.push({ id: i * 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: `step ${i}` } }] }] })
    dense.push({ id: i * 2 + 1, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', isError: false, content: 'ok' }] })
  }
  const denseSel = selectConversationEvidence({ entries: dense, redact: (t) => t, includeToolEvidence: true, maxChars: 48_000 })
  const denseRendered = prepareConversationTranscriptForCapture(dense).transcript
  assert.ok(denseSel.chars <= 48_000 && denseRendered.length <= 48_000, `rendered ${denseRendered.length} chars for ${denseSel.units.length} units`)
  assert.ok(denseSel.units[denseSel.units.length - 1]!.text.includes('step 5000') && denseSel.units[denseSel.units.length - 1]!.entryId === 10_001, 'the latest turn stays in the tail')
  // 1,666 short turns (input → call → result, 4,998 entries) with many omission markers: the rendered transcript itself must fit.
  const turnwise: ConversationEntry[] = []
  for (let i = 1; i <= 1_666; i += 1) {
    const base = (i - 1) * 3 + 1
    turnwise.push({ id: base, kind: 'helmx.input', data: { origin: 'human', text: `question ${i}` } })
    turnwise.push({ id: base + 1, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: `t${i}`, name: 'bash', arguments: { command: `echo ${i}` } }] }] })
    turnwise.push({ id: base + 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: `t${i}`, toolName: 'bash', isError: false, content: `out ${i}` }] })
  }
  for (const budget of [48_000, 6_000, 1_200]) {
    const turnwiseRendered = prepareConversationTranscriptForCapture(turnwise, { maxChars: budget }).transcript
    assert.ok(turnwiseRendered.length <= budget, `${turnwiseRendered.length} > ${budget}`)
    assert.ok(turnwiseRendered.includes('question 1') && turnwiseRendered.includes('→ out 1666') && turnwiseRendered.includes('message(s) omitted'), 'head and latest turn survive with explicit omissions')
  }
  const turnwiseSel = selectConversationEvidence({ entries: turnwise, redact: (t) => t, includeToolEvidence: true })
  assert.ok(turnwiseSel.gaps.length <= 6, `runs stay contiguous (${turnwiseSel.gaps.length} gaps)`)

  // Parallel calls where only the later one returns: the earlier one is still pending (with and without tool evidence).
  const parallel: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'go' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'a', name: 'ask_user', arguments: { question: 'A?' } }, { type: 'toolCall', id: 'b', name: 'bash', arguments: { command: 'echo B' } },
    ] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'b', toolName: 'bash', isError: false, content: 'B' }] },
  ]
  for (const includeToolEvidence of [true, false]) {
    const sel = selectConversationEvidence({ entries: parallel, redact: (t) => t, includeToolEvidence })
    assert.deepEqual(sel.pending, { kind: 'pending_tool_call', toolName: 'ask_user' }, `includeToolEvidence=${includeToolEvidence}: call A never returned`)
  }
  // Out-of-order results: merged units render where their result appears, anchors stay chronological, call association is kept.
  const reordered: ConversationEntry[] = [
    ...parallel.slice(0, 2),
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'b', toolName: 'bash', isError: false, content: 'B' }] },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'a', toolName: 'ask_user', isError: false, content: 'A' }] },
  ]
  const ro = selectConversationEvidence({ entries: reordered, redact: (t) => t, includeToolEvidence: true })
  assert.deepEqual(ro.units.map((u) => [u.role, u.entryId, u.callEntryId, u.toolName]), [['user', 1, undefined, undefined], ['tool', 3, 2, 'bash'], ['tool', 4, 2, 'ask_user']])
  assert.deepEqual(ro.units.map((u) => u.index), [0, 1, 2])
  assert.deepEqual(ro.pending, { kind: 'unanswered_input', role: 'user' }, 'both calls returned but no assistant reply yet: the question is still unanswered')

  // Secrets containing quotes / backslashes are redacted on the raw value, before JSON escaping; tool names are redacted too.
  const quotedSecret = 'pa"ss\\word\'x'
  const leaky: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'deploy' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'k1', name: `tool_${quotedSecret}`, arguments: { [`key_${quotedSecret}`]: quotedSecret, nested: { token: quotedSecret } } }] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'k1', toolName: 'bash', isError: false, content: 'done' }] },
  ]
  const redactExact = (t: string): string => t.split(quotedSecret).join('[R]')
  const leakySel = selectConversationEvidence({ entries: leaky, redact: redactExact, includeToolEvidence: true })
  assert.ok(!JSON.stringify(leakySel.units).includes('pa\"ss') && leakySel.units[1]!.text.includes('[R]') && leakySel.units[1]!.toolName === 'tool_[R]')
  assert.deepEqual(selectConversationEvidence({ entries: [{ id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'z', name: 'x', arguments: undefined }] }] }], redact: (t) => t, includeToolEvidence: true }).units[0]!.text, 'x')

  // A pre-call announcement is not the final reply: the turn is unanswered once the result is in, with or without tool evidence.
  const announcement: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'is it green?' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'I will check first.' }, { type: 'toolCall', id: 'c', name: 'bash', arguments: { command: 'make test' } }] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', toolName: 'bash', isError: false, content: 'ok' }] },
  ]
  for (const includeToolEvidence of [true, false]) {
    const sel = selectConversationEvidence({ entries: announcement, redact: (t) => t, includeToolEvidence })
    assert.deepEqual(sel.pending, { kind: 'unanswered_input', role: 'user' }, `includeToolEvidence=${includeToolEvidence}: announcement + result is not a final reply`)
    assert.equal(sel.units.find((u) => u.text === 'I will check first.')?.interim, true)
    const done = selectConversationEvidence({ entries: [...announcement, { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Yes, it is green.' }] }] }], redact: (t) => t, includeToolEvidence })
    assert.equal(done.pending, undefined)
    assert.equal(done.units.find((u) => u.text === 'Yes, it is green.')?.interim, undefined)
  }

  // An in-place steer (helmx.input landing between a call and its result) never drops the open call; the
  // maxTurns window is anchored at the latest user turn, not at a late result of an older call.
  const steer: ConversationEntry[] = [
    ...parallel.slice(0, 2), // input(1) + assistant with calls a (ask_user) and b (bash)
    { id: 3, kind: 'helmx.input', data: { origin: 'human', text: 'also check CI', whenBusy: 'steer' } },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'b', toolName: 'bash', isError: false, content: 'B' }] },
  ]
  for (const includeToolEvidence of [true, false]) {
    assert.deepEqual(selectConversationEvidence({ entries: steer, redact: (t) => t, includeToolEvidence }).pending, { kind: 'pending_tool_call', toolName: 'ask_user' }, `steer keeps the open call (tools=${includeToolEvidence})`)
  }
  const steerWindow = selectConversationEvidence({ entries: steer, redact: (t) => t, includeToolEvidence: true, maxTurns: 1 })
  assert.deepEqual(steerWindow.units.map((u) => [u.role, u.turn]), [['user', 2]], 'only the latest user turn is in the window')
  const steerResolved = selectConversationEvidence({
    entries: [...steer, { id: 5, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'a', toolName: 'ask_user', isError: false, content: 'A' }] }], redact: (t) => t, includeToolEvidence: true,
  })
  assert.deepEqual(steerResolved.pending, { kind: 'unanswered_input', role: 'user' }, 'every call returned but the latest input has no final reply')
  const abandoned = selectConversationEvidence({
    entries: [
      { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'go' } },
      { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'x', name: 'bash', arguments: {} }, { type: 'toolCall', id: 'y', name: 'bash', arguments: {} }] }] },
      { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'y', toolName: 'bash', isError: false, content: 'ok' }] },
      { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'done with what I have.' }] }] },
    ],
    redact: (t) => t, includeToolEvidence: true,
  })
  assert.equal(abandoned.pending, undefined, 'a real final reply closes the run even if one parallel call never returned')
})

function renderDense(sel: ConversationEvidenceSelection): string {
  return sel.units.map((u) => `${formatEvidenceUnitHeader(u)}\n${u.text}`).join('\n\n') + sel.gaps.map((g) => `[... ${g.count} message(s) omitted ...]`).join('')
}

test('latest user constraint wins over tool floods; tiny budgets keep the latest input; abandoned calls are not pending', () => {
  // 100 turns of ~500-char context, then the latest user input carries an explicit revocation and the same turn
  // floods 80 bash results (~600 chars each) with no final reply: the revocation must survive at the default budget.
  const flood: ConversationEntry[] = []
  let id = 1
  for (let i = 1; i <= 100; i += 1) {
    flood.push({ id: id++, kind: 'helmx.input', data: { origin: 'human', text: `context question ${i} ${'q'.repeat(230)}` } })
    flood.push({ id: id++, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: `context answer ${i} ${'a'.repeat(230)}` }] }] })
  }
  flood.push({ id: id++, kind: 'helmx.input', data: { origin: 'human', text: `LATEST_CORRECTION: withdraw the earlier migration. Keep the original database. ${'constraint '.repeat(28)}` } })
  for (let i = 1; i <= 80; i += 1) {
    flood.push({ id: id++, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: `f${i}`, name: 'bash', arguments: { command: `diag ${i}` } }] }] })
    flood.push({ id: id++, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: `f${i}`, toolName: 'bash', isError: false, content: `diagnostic output ${i} ${'d'.repeat(580)}` }] })
  }
  const flooded = prepareConversationTranscriptForCapture(flood)
  assert.ok(flooded.transcript.length <= 48_000 && flooded.transcript.includes('LATEST_CORRECTION: withdraw the earlier migration'), 'the latest user constraint survives a tool flood')
  assert.ok(flooded.transcript.includes('→ diagnostic output 80') && !flooded.transcript.includes('→ diagnostic output 70'), 'only the most recent tool results of the latest turn fit the per-turn allowance')
  const floodedSel = selectConversationEvidence({ entries: flood, redact: (t) => t, includeToolEvidence: true })
  const latestTools = floodedSel.units.filter((u) => u.role === 'tool' && u.entryId! > 201)
  assert.ok(latestTools.length >= 1 && latestTools.length <= 10 && floodedSel.gaps.length <= 6, `${latestTools.length} tools, ${floodedSel.gaps.length} gaps`)
  assert.equal(floodedSel.pending?.kind, 'unanswered_input')
  assert.ok(flooded.transcript.includes('context question 1'), 'head context still survives')

  // Tiny budgets: the fallback keeps the latest input (clipped, flagged), counts the leading omission marker, and
  // never prefers a short old input over the long latest one.
  const twoLong: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: `OLD_INPUT_HEAD ${'o'.repeat(1_000)}` } },
    { id: 2, kind: 'helmx.input', data: { origin: 'human', text: `NEW_INPUT_HEAD ${'n'.repeat(1_000)}` } },
  ]
  const tiny = prepareConversationTranscriptForCapture(twoLong, { maxChars: 200 })
  assert.ok(tiny.transcript.length <= 200 && tiny.transcript.includes('NEW_INPUT_HEAD') && !tiny.transcript.includes('OLD_INPUT_HEAD'), `rendered ${tiny.transcript.length}: the latest long input wins over the old one`)
  const tinySel = selectConversationEvidence({ entries: twoLong, redact: (t) => t, maxChars: 200 })
  assert.ok(tinySel.units.length === 1 && tinySel.units[0]!.truncated === true && tinySel.chars <= 200)
  const mixed = prepareConversationTranscriptForCapture([twoLong[0]!, { id: 2, kind: 'helmx.input', data: { origin: 'human', text: 'short old' } }, twoLong[1]!], { maxChars: 200 })
  assert.ok(mixed.transcript.length <= 200 && mixed.transcript.includes('NEW_INPUT_HEAD') && !mixed.transcript.includes('OLD_INPUT_HEAD'), 'a short older input may share a tiny budget, the latest input is never dropped')
  // #52: a window holding only a tool result must still produce a usable (clipped) unit instead of an empty selection.
  const toolOnly: ConversationEntry[] = [
    { id: 5, kind: 'pi.reset' },
    { id: 6, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 's', name: 'bash', arguments: { command: 'late' } }] }] },
    { id: 7, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 's', toolName: 'bash', isError: false, content: 'x'.repeat(100) }] },
  ]
  const toolOnlySel = selectConversationEvidence({ entries: toolOnly, redact: (t) => t, includeToolEvidence: true, maxChars: 200 })
  assert.ok(toolOnlySel.totalUnits === 1 && toolOnlySel.units.length === 1 && toolOnlySel.chars <= 200 && toolOnlySel.units[0]!.truncated === true)
  const toolOnlyPrepared = prepareConversationTranscriptForCapture(toolOnly, { maxChars: 200 })
  assert.ok(toolOnlyPrepared.transcript.length <= 200 && toolOnlyPrepared.turnCount === 1 && toolOnlyPrepared.transcript.includes('entry 7'))
  assert.deepEqual(prepareConversationTranscriptForCapture([], { maxChars: 200 }), { transcript: '', turnCount: 0, evidenceEntryIds: [], materialNotes: [] })

  // #52: the latest block's dialogue is not pinned — 15 final replies of 4,310 chars after one input (as `continue`
  // without new input produces) must fit the budget by keeping the end of the block, and a short turn with interim
  // announcements at 200 must fit too.
  const continued: ConversationEntry[] = [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'continue please' } }]
  for (let i = 1; i <= 15; i += 1) continued.push({ id: i + 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: `final reply ${i} ${'r'.repeat(4_290)}` }] }] })
  for (const budget of [48_000, 6_000]) {
    const continuedRendered = prepareConversationTranscriptForCapture(continued, { maxChars: budget }).transcript
    assert.ok(continuedRendered.length <= budget, `${continuedRendered.length} > ${budget}`)
    assert.ok(continuedRendered.includes('continue please') && continuedRendered.includes('final reply 15') && continuedRendered.includes('message(s) omitted'), 'latest input + final reply survive, the rest is an explicit omission (unit caps shrink with the budget)')
    assert.equal(continuedRendered.includes('final reply 1 '), false, 'the over-budget head of the latest block is dropped')
  }

  const shortTurn: ConversationEntry[] = [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'do it' } }]
  let sid = 2
  for (let i = 1; i <= 3; i += 1) {
    shortTurn.push({ id: sid++, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: `announcement ${i} ${'a'.repeat(180)}` }, { type: 'toolCall', id: `st${i}`, name: 'bash', arguments: { command: `c${i}` } }] }] })
    shortTurn.push({ id: sid++, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: `st${i}`, toolName: 'bash', isError: false, content: 'ok' }] })
  }
  const shortRendered = prepareConversationTranscriptForCapture(shortTurn, { maxChars: 200 }).transcript
  assert.ok(shortRendered.length <= 200 && shortRendered.includes('do it'), `short interim turn rendered ${shortRendered.length}`)

  // Abandoned calls: the run closed with a final reply, so the open call is neither pending nor citable; a late
  // result renders as its own unit instead of merging into the abandoned call.
  const abandoned: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'go' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'k', name: 'bash', arguments: { command: 'never-returns' } }] }] },
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'done without it.' }] }] },
  ]
  const ab = selectConversationEvidence({ entries: abandoned, redact: (t) => t, includeToolEvidence: true })
  assert.equal(ab.pending, undefined)
  assert.deepEqual(ab.units.map((u) => [u.role, u.pending === true, u.abandoned === true]), [['user', false, false], ['tool', false, true], ['assistant', false, false]])
  const abRendered = prepareConversationTranscriptForCapture(abandoned)
  assert.ok(abRendered.transcript.includes('[Turn 1 - Tool bash (abandoned) | entry 2]') && !abRendered.transcript.includes('no result yet') && abRendered.evidenceEntryIds.length === 0)
  const late = selectConversationEvidence({ entries: [...abandoned, { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'k', toolName: 'bash', isError: false, content: 'late' }] }], redact: (t) => t, includeToolEvidence: true })
  assert.deepEqual(late.units.filter((u) => u.role === 'tool').map((u) => [u.abandoned === true, u.text]), [[true, 'bash {"command":"never-returns"}'], [false, 'bash → late']])
})

test('trim never drops the latest user constraint when it forms an isolated inner run (32,000 UTF-8 bytes, Chinese turns)', () => {
  // Reviewer repro: turns t∈{0,13,14} (or 0..14) with Chinese-heavy user/final texts and bash tool groups whose
  // preliminary texts make the latest user unit an isolated run; the trim's inner-run branch used to delete it whole.
  const buildTurns = (ts: number[]): ConversationEntry[] => {
    const out: ConversationEntry[] = []
    let id = 1
    for (const t of ts) {
      out.push({ id: id++, kind: 'helmx.input', data: { origin: 'human', text: `user feedback ${t} ${'字'.repeat((613 + 138 * t) % 1_500)}` } })
      const j0 = t === 13 ? 0 : 2
      const j1 = t === 0 ? 0 : t === 13 ? 5 : 10
      for (let j = j0; j <= j1; j += 1) {
        out.push({ id: id++, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: `preliminary progress ${j} ${'字'.repeat((613 + t * j) % 1_500)}` }, { type: 'toolCall', id: `t${t}j${j}`, name: 'bash', arguments: { command: 'test' } }] }] })
        out.push({ id: id++, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: `t${t}j${j}`, toolName: 'bash', isError: false, content: `output ${j} ${'字'.repeat((613 + 105 * j) % 1_500)}` }] })
      }
      out.push({ id: id++, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: `final ${t} ${'字'.repeat((613 + 272 * (t + 1)) % 1_500)}` }] }] })
    }
    return out
  }
  const bytes = (t: string): number => Buffer.byteLength(t, 'utf8')
  for (const [ts, budget] of [[[0, 13, 14], 32_000], [[0, 13, 14], 16_000], [Array.from({ length: 15 }, (_, i) => i), 32_000]] as const) {
    const entries = buildTurns(ts as number[])
    const lastUserEntry = entries.filter((e) => e.kind === 'helmx.input').at(-1)!
    const sel = selectConversationEvidence({ entries, redact: (t) => t, includeToolEvidence: true, maxChars: budget, measure: bytes })
    const rendered = renderDense(sel)
    assert.ok(sel.units.some((u) => u.role === 'user' && u.entryId === Number(lastUserEntry.id)), `${budget}: the latest user constraint survives the trim even as an isolated inner run`)
    assert.ok(sel.units.at(-1)!.role === 'assistant' && sel.units.at(-1)!.text.startsWith(`final ${ts.at(-1)}`), 'the final reply of the latest turn survives')
    assert.ok(bytes(rendered) <= budget + 2, `rendered ${bytes(rendered)} bytes > ${budget}`)
    assert.ok(sel.gaps.length <= 8, `${sel.gaps.length} gaps`)
  }
})

test('maxTurns window, byte budgets and empty input', () => {
  const sample = longTrimSample(10)
  const windowed = selectConversationEvidence({ entries: sample.entries, redact, maxTurns: 3 })
  assert.ok(windowed.units.every((u) => u.turn > 7) && windowed.units.some((u) => u.turn === 10))
  assert.equal(windowed.omittedUnits, windowed.totalUnits - windowed.units.length)
  assert.deepEqual(windowed.gaps, [{ beforeIndex: windowed.units[0]!.index, count: windowed.omittedUnits }], 'a gap is anchored at the first selected unit after it')

  const bytes = selectConversationEvidence({ entries: sample.entries, redact, maxChars: 3_000, measure: (t) => Buffer.byteLength(t, 'utf8') })
  assert.ok(bytes.units.every((u) => Buffer.byteLength(u.text, 'utf8') + 2 <= 3_000) && bytes.chars <= 3_000)

  const empty = selectConversationEvidence({ entries: [], redact })
  assert.deepEqual({ units: empty.units.length, total: empty.totalUnits, gaps: empty.gaps.length, pending: empty.pending }, { units: 0, total: 0, gaps: 0, pending: undefined })
  const resetOnly = selectConversationEvidence({ entries: [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'x' } }, { id: 2, kind: 'pi.reset' }], redact })
  assert.equal(resetOnly.totalUnits, 0)
  assert.equal(selectConversationEvidence({ entries: [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'y'.repeat(5_000) } }], redact, maxChars: 300 }).units[0]!.text.length <= 300, true)
})
