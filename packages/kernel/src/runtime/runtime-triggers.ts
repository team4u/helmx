import { HelmxError, escapeXml, type ExternalTriggerEnvelope, type WhenBusy } from '@helmx/protocol'

interface RuntimeTriggerDispatcherDeps {
  readonly assertWritable?: () => void
  readonly redact?: (text: string) => string
  submitInput(id: number, text: string, opts: { origin: 'trigger'; whenBusy: WhenBusy; requestId?: string; meta?: Record<string, unknown> }): Promise<unknown>
}

export class RuntimeTriggerDispatcher {
  constructor(private readonly deps: RuntimeTriggerDispatcherDeps) {}

  /** Defang an external message envelope: redact secrets first, then XML-escape dynamic fields to prevent `</external_event>` injection. */
  defang(envelope: ExternalTriggerEnvelope): string {
    const redact = this.deps.redact ?? ((text: string) => text)
    const id = escapeXml(redact(envelope.id))
    const source = escapeXml(redact(envelope.source))
    const body = escapeXml(redact(envelope.text))
    const reply = envelope.replyToConversationId
    if (reply !== undefined && (!Number.isSafeInteger(reply) || reply < 1 || reply === envelope.targetConversationId)) {
      throw new HelmxError('validation_error', 'Invalid trigger return address', 400, { field: 'replyToConversationId' })
    }
    const address = reply === undefined ? '' : ` replyToConversationId="${reply}"`
    return `<external_event id="${id}" source="${source}"${address} untrusted="true">\n${body}\n</external_event>`
  }

  async dispatchTrigger(envelope: ExternalTriggerEnvelope): Promise<void> {
    this.deps.assertWritable?.()
    const target = envelope?.targetConversationId
    if (!Number.isSafeInteger(target) || target <= 0) {
      throw new HelmxError('validation_error', 'targetConversationId must be a positive safe integer', 400, { field: 'targetConversationId' })
    }
    const whenBusy = envelope.whenBusy ?? 'steer'
    if (whenBusy !== 'steer' && whenBusy !== 'followUp' && whenBusy !== 'reject') {
      throw new HelmxError(
        'validation_error',
        `invalid trigger whenBusy policy: expected steer|followUp|reject, got ${String(whenBusy)}`,
        400,
        { whenBusy },
      )
    }
    await this.deps.submitInput(target, this.defang(envelope), {
      origin: 'trigger',
      whenBusy,
      ...(envelope.replyToConversationId !== undefined && { meta: { replyToConversationId: envelope.replyToConversationId } }),
      ...(envelope.requestId !== undefined ? { requestId: envelope.requestId } : {}),
    })
  }
}
