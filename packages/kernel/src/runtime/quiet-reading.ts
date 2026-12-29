import { isPlainObject, type ConversationEntry, type QuietReplyInputs } from '@helmx/protocol'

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
    const label = message.helmxReplySource
    if (typeof label === 'string' && label.length <= 256 && label.trim()) return { label }
  }
}

export function publicSource(input: ConversationEntry, describe?: (inputs: QuietReplyInputs) => string) {
  const data = isPlainObject(input.data) ? input.data : undefined
  const label = describe && typeof data?.id === 'string' ? describe([{ id: data.id, meta: isPlainObject(data.meta) ? data.meta : undefined }]) : undefined
  return { label: label || '后台回复' }
}
