import type { ArtifactMetadata, ConversationAttachmentRef } from '@helmx/protocol'
import { prepareInput, type PrepareInputHost, type SubmitInputOptions } from './conversation-service/input-rewind.js'

export interface ConversationInputHost extends PrepareInputHost {
  readonly harness?: unknown
  readonly store?: unknown
  readonly tracker?: unknown
  readonly assertMutationGuard?: () => void
}

export class ConversationInputPipeline {
  constructor(private readonly host: ConversationInputHost) {}
  prepareInput(
    id: number,
    text: string,
    opts?: SubmitInputOptions,
    initialAttachments?: Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }>,
  ) {
    return prepareInput(this.host, id, text, opts, initialAttachments)
  }
}
