/**
 * Reusable conversation-evidence evaluation samples (deterministic fixtures) shared by the
 * `/capture` transcript tests and the bounded evidence-selection tests.
 *
 * Every builder returns a chronological `ConversationEntry[]` shaped exactly like real
 * `getConversationDetail` output (`helmx.input` / `pi.assistant` / `pi.tool-result` / `pi.reset` /
 * `helmx.rewind` / `pi.compaction`), plus the properties any honest material selection must satisfy.
 * These fixtures drive deterministic tests only; judging the *distilled note* itself needs a live
 * model and is documented in `docs/plugins/notes.md` (evaluation samples), never asserted in CI.
 */
import type { ConversationEntry } from '@helmx/protocol'

export function mixedSourceEntries(): ConversationEntry[] {
  return [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', channel: { pluginId: 'ext:inbox', senderName: 'Pat' }, text: 'Human requirement' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'check', name: 'bash', arguments: { command: 'pnpm test' } }] }] },
    { id: 3, kind: 'helmx.input', data: { origin: 'agent', text: 'Agent proposal' } },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'check', toolName: 'bash', content: 'Tests passed' }] },
    { id: 5, kind: 'helmx.input', data: { origin: 'trigger', text: 'Scheduled check' } },
    { id: 6, kind: 'pi.user', model: [{ role: 'user', content: 'Input of unknown origin' }] },
    { id: 7, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Assistant observation' }] }] },
    { id: 8, kind: 'helmx.input', quiet: true, data: { origin: 'agent', text: 'INTERNAL report' } },
    { id: 9, kind: 'pi.assistant', quiet: true, model: [{ role: 'assistant', content: [{ type: 'text', text: 'INTERNAL reply' }, { type: 'toolCall', id: 'internal', name: 'bash', arguments: { command: 'INTERNAL command' } }] }] },
    { id: 10, kind: 'pi.tool-result', quiet: true, model: [{ role: 'toolResult', toolCallId: 'internal', toolName: 'bash', content: 'INTERNAL tool result' }] },
    { id: 11, kind: 'pi.assistant', replySource: { label: 'Work report & check' }, model: [
      { role: 'assistant', content: [{ type: 'text', text: 'Published result' }] },
      { role: 'assistant', helmxQuiet: true, content: [{ type: 'text', text: 'INTERNAL sibling' }] },
    ] },
  ]
}

export interface EvidenceSample {
  id: string
  /** What the conversation exercises (multiple reversals, rollback, unconfirmed tail, long trim). */
  description: string
  entries: ConversationEntry[]
  /** Must hold for any honest distiller / material selection; asserted deterministically where possible. */
  expectations: string[]
}

class EntryBuilder {
  private next = 1
  private readonly list: ConversationEntry[] = []

  input(text: string, extra: Record<string, unknown> = {}): this {
    this.list.push({ id: this.next++, kind: 'helmx.input', data: { text, origin: 'human', ...extra } })
    return this
  }
  assistant(text: string, opts: { stopReason?: string; errorMessage?: string; thinking?: string } = {}): this {
    const content: Array<Record<string, unknown>> = []
    if (opts.thinking !== undefined) content.push({ type: 'thinking', thinking: opts.thinking })
    content.push({ type: 'text', text })
    this.list.push({
      id: this.next++, kind: 'pi.assistant',
      model: [{ role: 'assistant', content, ...(opts.stopReason !== undefined ? { stopReason: opts.stopReason } : {}), ...(opts.errorMessage !== undefined ? { errorMessage: opts.errorMessage } : {}) }],
    })
    return this
  }
  /** Assistant message whose only content is a tool call (plus optional thinking that must never leak). */
  toolCall(name: string, args: Record<string, unknown>, opts: { thinking?: string; text?: string } = {}): { callId: string } {
    const callId = `call-${this.next}`
    const content: Array<Record<string, unknown>> = []
    if (opts.thinking !== undefined) content.push({ type: 'thinking', thinking: opts.thinking })
    if (opts.text !== undefined) content.push({ type: 'text', text: opts.text })
    content.push({ type: 'toolCall', id: callId, name, arguments: args })
    this.list.push({ id: this.next++, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content }] })
    return { callId }
  }
  toolResult(callId: string, toolName: string, output: string, opts: { isError?: boolean; truncated?: boolean; totalChars?: number } = {}): this {
    this.list.push({
      id: this.next++, kind: 'pi.tool-result',
      model: [{
        role: 'toolResult', toolCallId: callId, toolName, ...(opts.isError ? { isError: true } : { isError: false }),
        content: [{ type: 'text', text: output }],
        ...(opts.truncated ? { truncated: true, totalChars: opts.totalChars ?? output.length } : {}),
      }],
    })
    return this
  }
  reset(): this { this.list.push({ id: this.next++, kind: 'pi.reset' }); return this }
  compaction(): this { this.list.push({ id: this.next++, kind: 'pi.compaction', model: [{ role: 'assistant', content: [{ type: 'text', text: 'summary of earlier context' }] }] }); return this }
  rewind(fromEntryId: number, throughEntryId: number): this {
    this.list.push({ id: this.next++, kind: 'helmx.rewind', data: { fromEntryId, throughEntryId } })
    return this
  }
  /** Current id of the most recently appended entry (for rewind intervals). */
  get lastId(): number { return this.next - 1 }
  build(): ConversationEntry[] { return this.list }
}

/** 决策两次反转：Redis → 本地 LRU → 回到 Redis 7；早期主张只能作为历史，最终状态与验证在尾部。 */
export function multiReversalSample(): EvidenceSample {
  const b = new EntryBuilder()
  b.input('缓存方案定为 Redis，先出结论。')
    .assistant('结论：用 Redis 做缓存，TTL 5 分钟。')
    .input('不对，Redis 运维成本太高，改成本地 LRU。')
    .assistant('收到，改为本地 LRU，容量 1000 条。')
  const fail = b.toolCall('bash', { command: 'pnpm test' }, { thinking: 'SECRET_THINKING_LRU' })
  b.toolResult(fail.callId, 'bash', 'FAIL src/cache.test.ts\nTests  1 failed | 12 passed', { isError: true })
    .assistant('LRU 方案测试没过，先放着。')
  for (let i = 1; i <= 10; i += 1) {
    b.input(`PADDING_${i} 继续排查缓存命中率问题，${'补充背景说明。'.repeat(12)}`)
    b.assistant(`PADDING_ANSWER_${i} ${'过程记录，不是结论。'.repeat(10)}`)
  }
  b.input('又改回 Redis，但只用 Redis 7 的函数。')
    .assistant('最终方案：Redis 7 函数 + 本地 L1，TTL 5 分钟。')
  const ok = b.toolCall('bash', { command: 'node scripts/run-tests.mjs packages/x/cache.test.ts' })
  b.toolResult(ok.callId, 'bash', 'cache.test.ts 12 passed\nTests  12 passed (12)')
    .assistant('已按最终方案实现并验证：12 个测试通过。密码 token=TOP_SECRET_42 不要外传。')
  return {
    id: 'multi-reversal',
    description: 'Two reversals of one decision (Redis → LRU → Redis 7), a failing then a passing verification, and a secret in the tail.',
    entries: b.build(),
    expectations: [
      'chronological order is preserved so the distiller sees every reversal in sequence',
      'under a small budget the original decision (head) and the final state + passing verification (tail) are both kept',
      'the failing tool result is flagged isError and the passing one is not',
      'thinking text and secrets never appear in the material',
    ],
  }
}

/** 回滚：/clear 之前的旧结论、被原地改写（rewind）覆盖的轮次都不得进入材料。 */
export function rewindRollbackSample(): EvidenceSample {
  const b = new EntryBuilder()
  b.input('旧对话：用 MongoDB。').assistant('PRE_RESET_CLAIM_MONGODB').reset()
  b.input('第一版：队列用 Kafka。')
  const rewoundFrom = b.lastId
  const firstAnswer = b.assistant('KAFKA_DRAFT_ANSWER')
  const rewoundThrough = firstAnswer.lastId
  b.input('第二版：改用 RabbitMQ。').assistant('RABBITMQ_FINAL_ANSWER')
  b.rewind(rewoundFrom, rewoundThrough)
  b.compaction()
  b.input('确认 RabbitMQ，并补一条验证。').assistant('QUORUM_CONFIRMED_ANSWER')
  return {
    id: 'rewind-rollback',
    description: 'Pre-reset history, an in-place overwrite & resend (rewind) of one turn, and a compaction boundary.',
    entries: b.build(),
    expectations: [
      'pre-reset claims are excluded',
      'rewound input/assistant turns are excluded even when the caller passes raw (unhidden) entries',
      'the compaction boundary is counted and no compaction summary text is treated as a turn',
    ],
  }
}

/** 未确认：提案没被批准、回合报错、尾部问题没人答、ask_user 没有结果——都不能被写成结论。 */
export function unconfirmedSample(): EvidenceSample {
  const b = new EntryBuilder()
  b.input('帮我设计限流方案。')
    .assistant('提案：令牌桶，速率 100 rps。请确认。', { thinking: 'SECRET_THINKING_PROPOSAL' })
    .input('先别动，我问一下：多租户怎么隔离？')
    .assistant('PARTIAL_REPLY_BEFORE_ABORT', { stopReason: 'error', errorMessage: 'rate limited token=TOP_SECRET_42' })
    .input('所以多租户隔离到底怎么做？')
  return {
    id: 'unconfirmed-tail',
    description: 'A proposal the user never approved, an errored turn, and a trailing question nobody answered.',
    entries: b.build(),
    expectations: [
      'the trailing user question is reported as unanswered_input',
      'the errored assistant turn is a failed placeholder without its partial text',
      'the error message is redacted',
    ],
  }
}

/** 未确认（工具挂起）：ask_user 调用没有结果。 */
export function pendingAskSample(): EvidenceSample {
  const b = new EntryBuilder()
  b.input('开始迁移。').assistant('先问一个关键问题。')
  b.toolCall('ask_user', { question: '保留旧表吗？' })
  return {
    id: 'pending-ask',
    description: 'A turn blocked on ask_user with no result yet.',
    entries: b.build(),
    expectations: ['the trailing tool call is reported as pending_tool_call and rendered as having no result'],
  }
}

/** 长对话裁剪：60 轮 + 穿插工具输出，中段有一条关键结论，尾部有最终验证。 */
export function longTrimSample(turns = 60): EvidenceSample {
  const b = new EntryBuilder()
  for (let i = 1; i <= turns; i += 1) {
    const key = i === Math.floor(turns / 2) ? 'MIDDLE_KEY_DECISION_QUORUM_3' : `turn-${i}`
    b.input(`Question ${i}: ${key} token=TOP_SECRET ${'x'.repeat(80)}`)
    if (i % 7 === 0) {
      const call = b.toolCall('bash', { command: `pnpm test -- --grep ${key}` })
      b.toolResult(call.callId, 'bash', `${'log line\n'.repeat(120)}Tests  3 passed`, { truncated: true, totalChars: 2_000 })
    }
    b.assistant(`Answer ${i}: confirmed ${key}`)
  }
  return {
    id: 'long-trim',
    description: '60 turns with periodic (truncated) tool logs, one middle key decision and a long tail.',
    entries: b.build(),
    expectations: [
      'total selected size never exceeds the budget and gaps are reported',
      'head, middle key decision and tail are all kept; tool logs are clipped and flagged truncated',
      'secrets are redacted everywhere',
    ],
  }
}

export const EVIDENCE_SAMPLES: readonly EvidenceSample[] = [multiReversalSample(), rewindRollbackSample(), unconfirmedSample(), pendingAskSample(), longTrimSample()]
