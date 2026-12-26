import { CONVERSATION_DTO_SCHEMAS, HelmxError, MAX_CONTEXT_REFERENCES_PER_INPUT, MODEL_THINKING_LEVELS, REQUEST_SCHEMA_PATTERNS, s, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'

const model = s.optional(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.modelRef }))
const thinkingLevel = s.optional(s.enum(MODEL_THINKING_LEVELS))
const attachments = s.optional(s.array(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.id })))
const references = s.optional(s.array(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT }))
export const draftInputFields = { model, thinkingLevel, nextTurnModel: model, nextTurnThinkingLevel: thinkingLevel, attachments, references }

const maxFileBytes = 15 * 1024 * 1024
const maxDraftBytes = 4 * maxFileBytes

/** Resolve existing artifacts before a temporary source is replaced. */
export async function readDraftFiles(ctx: HelmxPluginContext, sourceId: number, ids: string[] = [], files: PluginActionContext['files'] = []) {
  const resolved = []
  let total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  if (total > maxDraftBytes) throw new HelmxError('artifact_too_large', 'Draft attachments exceed 60 MiB', 413)
  for (const id of new Set(ids)) {
    const { metadata, bytes } = await ctx.host.readArtifact(sourceId, id, { maxBytes: Math.min(maxFileBytes, maxDraftBytes - total) })
    // General artifact reads are broader than the attachment scope of this draft.
    if (metadata.conversationId !== sourceId) throw new HelmxError('artifact_forbidden', 'Attachment does not belong to the source conversation.', 403)
    total += bytes.byteLength
    resolved.push({ name: metadata.name, mimeType: metadata.mimeType, bytes })
  }
  return [...resolved, ...files]
}

export async function saveDraftFiles(ctx: HelmxPluginContext, targetId: number, files: NonNullable<PluginActionContext['files']>) {
  const copies: string[] = []
  for (const file of files) copies.push((await ctx.host.createArtifact(targetId, file)).id)
  return copies
}
