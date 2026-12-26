import { CONVERSATION_DTO_SCHEMAS, HelmxError, MAX_CONTEXT_REFERENCES_PER_INPUT, MODEL_THINKING_LEVELS, REQUEST_SCHEMA_PATTERNS, s, type HelmxPluginContext } from '@helmx/protocol'

const model = s.optional(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.modelRef }))
const thinkingLevel = s.optional(s.enum(MODEL_THINKING_LEVELS))
const attachments = s.optional(s.array(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.id })))
const references = s.optional(s.array(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT }))
export const draftInputFields = { model, thinkingLevel, nextTurnModel: model, nextTurnThinkingLevel: thinkingLevel, attachments, references }

/** A peer or cross-profile temporary conversation need not be a fork of the source. */
export async function copyDraftAttachments(ctx: HelmxPluginContext, sourceId: number, targetId: number, ids: string[]) {
  const copies: string[] = []
  for (const id of new Set(ids)) {
    const { metadata, bytes } = await ctx.host.readArtifact(sourceId, id, { maxBytes: 15 * 1024 * 1024 })
    // General artifact reads are broader than the attachment scope of this draft.
    if (metadata.conversationId !== sourceId) throw new HelmxError('artifact_forbidden', 'Attachment does not belong to the source conversation.', 403)
    const copy = await ctx.host.createArtifact(targetId, { name: metadata.name, mimeType: metadata.mimeType, bytes })
    copies.push(copy.id)
  }
  return copies
}
