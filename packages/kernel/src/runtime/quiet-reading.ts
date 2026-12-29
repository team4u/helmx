import { compileValidator, CONVERSATION_DTO_SCHEMAS, isPlainObject, type ConversationEntry, type QuietReplyInputs, type QuietReplySource } from '@helmx/protocol'

export const replySourceValidator = compileValidator<QuietReplySource>(CONVERSATION_DTO_SCHEMAS.replySource)

export interface QuietFacts {
  id: number
  kind: string
  quiet?: boolean
  reply?: boolean
  published?: boolean
  answer?: number
}

/** A hidden run contributes no reading slot until its public answer. The SDK can append
 * interrupted responses without invoking afterResponse. Never expose those as prose. */
export class QuietReading {
  private input?: { id: number; answer?: number }
  private tools = false

  get active() { return this.input !== undefined }
  get hasPendingVisibility() { return this.active || this.tools }

  reset() {
    this.input = undefined
    this.tools = false
  }

  visit(row: QuietFacts, mixed = false) {
    if (row.kind === 'helmx.input' || row.kind === 'pi.user' || row.kind === 'helmx.rewind') {
      this.input = row.quiet && !mixed ? { id: row.id, answer: row.answer } : undefined
    }
    const receipt = this.tools && row.kind === 'pi.tool-result'
    this.tools = receipt || (row.kind === 'pi.assistant' && !!row.quiet)
    const source = this.input
    if (row.published || (source && row.reply && (!source.answer || source.answer === row.id))) {
      this.input = undefined
      return { publishedBy: source?.id ?? row.id }
    }
    if (source?.answer === row.id) this.input = undefined
    const internal = source && (row.kind.startsWith('pi.') || row.kind === 'helmx.turn_failure')
    return { hidden: !!(row.quiet || receipt || internal) }
  }
}

export function stampedSource(model: readonly unknown[] | undefined) {
  for (const message of model ?? []) {
    if (!isPlainObject(message) || message.role !== 'assistant' || message.helmxQuiet) continue
    const { helmxReplySource: label, helmxReplyDetail: detail } = message
    if (label !== undefined) return replySourceValidator.parse(detail === undefined ? { label } : { label, detail }, 'reply source', 'invalid_reply_source', 500)
  }
}

export function publicSource(input: ConversationEntry, describe?: (inputs: QuietReplyInputs) => QuietReplySource) {
  const data = isPlainObject(input.data) ? input.data : undefined
  return describe && typeof data?.id === 'string'
    ? describe([{ id: data.id, meta: isPlainObject(data.meta) ? data.meta : undefined }]) : { label: '后台回复' }
}
