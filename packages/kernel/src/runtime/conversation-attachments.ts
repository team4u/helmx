/**
 * Conversation artifact authorization and attachment resolution / content assembly module.
 *
 * Responsibilities:
 * - Check conversation access authorization for artifacts:
 *   - attachment mounting (`isArtifactAuthorized`): self, ancestor conversation chain, or fork source lineage (max depth 32 to prevent cycles);
 *   - read-only inspection (`isArtifactReadable`): full agent-human parity for any live (non-deleted) conversation's artifact, plus lineage fallback for tombstoned ancestor/fork-source artifacts retained for live forks (max depth 32);
 * - Resolve and validate attachment artifact IDs (existence, authorization, lightweight ref, metadata);
 * - Assemble model-visible attachment prompt block `[Attached Files]` (with node-independent CLI pull instructions);
 * - Assemble model-visible multimodal content when image attachments are present (plain text / text block + ImageContent base64).
 */
import type { ArtifactMetadata, ConversationAttachmentRef, ReadArtifactOptions } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { FileNotFoundError } from '@helmx/env-io'
import type { ArtifactService } from '../services/index.js'
import type { HelmxStore } from './store.js'

/** Image MIME types: predicate set for assembling multimodal ImageContent blocks from attachments. */
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const SAFE_PLAIN_FILENAME_RE = /^[A-Za-z0-9._-]+$/

/** Format a shell-safe & Markdown-safe `helmx artifacts get` pull command for `[Attached Files]`. */
function formatPullCommand(artifactId: string, fileName: string): string {
  const outputArg = SAFE_PLAIN_FILENAME_RE.test(fileName)
    ? `./${fileName}`
    : `'./${fileName.replaceAll("'", "'\\''")}'`
  const cmd = `helmx artifacts get ${artifactId} --output ${outputArg}`
  return cmd.includes('`') ? `\`\` ${cmd} \`\`` : `\`${cmd}\``
}

/** Model-visible user prompt content (plain string or multimodal text + image content blocks). */
export type PromptContent =
  | string
  | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>

/** Authorized attachment reference passed into prompt and multimodal assembly. */
export interface ResolvedAttachmentItem {
  ref: ConversationAttachmentRef
}

interface ConversationAttachmentsHost {
  readonly store: HelmxStore
  readonly artifactsSvc: ArtifactService
  readonly forkSourceOf?: (conversationId: number) => number | undefined
}

export class ConversationAttachments {
  constructor(private readonly host: ConversationAttachmentsHost) {}

  /** Walk delegation ancestry (`parentConversationId`) only; capped at 32 hops, cycle-safe. */
  private isParentAncestorOrSelf(childId: number, ancestorId: number): boolean {
    if (childId === ancestorId) return true
    let current: number | undefined = childId
    const seen = new Set<number>()
    for (let depth = 0; depth < 32 && current !== undefined && !seen.has(current); depth += 1) {
      seen.add(current)
      if (current === ancestorId) return true
      current = this.host.store.getConv(current)?.parentConversationId
    }
    return false
  }

  /**
   * Walk both delegation ancestry (`parentConversationId`) and fork history provenance (`forkSourceOf`),
   * up to 32 hops and cycle-safe. Allows peer forks (and their descendants) to read/re-mount artifacts
   * inherited in their transcript without making the fork a child in the conversation tree.
   */
  private isAccessibleAncestorOrSelf(conversationId: number, targetId: number): boolean {
    if (conversationId === targetId) return true
    const visited = new Set<number>([conversationId])
    const queue: Array<{ id: number; depth: number }> = [{ id: conversationId, depth: 0 }]
    for (let i = 0; i < queue.length; i += 1) {
      const { id, depth } = queue[i]!
      if (depth >= 32) continue
      const parentId = this.host.store.getConv(id)?.parentConversationId
      const forkSourceId = this.host.forkSourceOf?.(id)
      for (const next of [parentId, forkSourceId]) {
        if (next === undefined || visited.has(next)) continue
        if (next === targetId) return true
        visited.add(next)
        queue.push({ id: next, depth: depth + 1 })
      }
    }
    return false
  }

  /** Artifact mount authorization: current conversation, its ancestor chain, or fork source lineage (children and peer forks can mount inherited artifacts); capped at 32 hops to avoid cycles. */
  isArtifactAuthorized(conversationId: number, artifactConversationId: number): boolean {
    return this.isAccessibleAncestorOrSelf(conversationId, artifactConversationId)
  }

  /**
   * Read-only artifact authorization: full agent-human parity allows any conversation to inspect artifacts
   * belonging to any live (non-deleted) conversation; tombstoned conversations' retained artifacts remain
   * readable only along their live fork/delegation lineage.
   */
  isArtifactReadable(conversationId: number, artifactConversationId: number): boolean {
    if (
      !this.host.store.isDeleted(artifactConversationId) &&
      this.host.store.getConv(artifactConversationId) !== undefined
    ) {
      return true
    }
    return (
      this.isAccessibleAncestorOrSelf(conversationId, artifactConversationId) ||
      this.isParentAncestorOrSelf(artifactConversationId, conversationId)
    )
  }

  /**
   * Resolve and authorize a list of attachment artifact IDs:
   * - artifact must exist (FileNotFoundError -> 404 not_found with artifactId);
   * - artifact's conversation must be this conversation or an ancestor (unauthorized mount -> 403 artifact_forbidden);
   * - returns lightweight pointer (ref) and full metadata (for prompt and multimodal assembly).
   */
  async resolveAuthorizedAttachments(
    conversationId: number,
    attachmentIds: readonly string[],
  ): Promise<
    Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }>
  > {
    const unique = [...new Set(attachmentIds)]
    const out: Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }> = []
    for (const artifactId of unique) {
      const metadata = await this.host.artifactsSvc.get(artifactId).catch((error: unknown) => {
        if (error instanceof FileNotFoundError) {
          throw new HelmxError('not_found', `attachment artifact not found: ${artifactId}`, 404, { artifactId })
        }
        throw error
      })
      if (!this.isArtifactAuthorized(conversationId, metadata.conversationId)) {
        throw new HelmxError(
          'artifact_forbidden',
          `artifact ${artifactId} does not belong to conversation ${conversationId} or its ancestor chain; refusing unauthorized attachment`,
          403,
          { conversationId, artifactId, artifactConversationId: metadata.conversationId },
        )
      }
      out.push({
        ref: { id: metadata.id, name: metadata.name, mimeType: metadata.mimeType, size: metadata.size },
        metadata,
      })
    }
    return out
  }

  /**
   * Authorized artifact byte read (any live conversation's artifacts; tombstoned conversations' retained
   * artifacts only along live fork/delegation lineage, max depth 32): validates boundary inputs (400), artifact
   * existence (404 not_found), conversation scope (403 artifact_forbidden), and reads raw bytes via
   * `ArtifactService.readBufferForMetadata` (metadata shape gate + 3-layer realpath guard + ENOENT ->
   * 404 artifact_file_missing + isolated Uint8Array copy; never exposes host disk paths).
   */
  async readAuthorizedArtifact(
    conversationId: number,
    artifactId: string,
    options?: ReadArtifactOptions,
  ): Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }> {
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new HelmxError(
        'validation_error',
        `invalid conversationId: ${String(conversationId)}`,
        400,
        { conversationId },
      )
    }
    if (typeof artifactId !== 'string' || artifactId.trim() === '') {
      throw new HelmxError('validation_error', 'artifactId must be a non-empty string', 400, {
        conversationId,
        artifactId,
      })
    }
    if (options?.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0)) {
      throw new HelmxError(
        'validation_error',
        `readArtifact maxBytes must be a non-negative safe integer (got ${String(options.maxBytes)})`,
        400,
        { conversationId, artifactId, maxBytes: options.maxBytes },
      )
    }
    const metadata = await this.host.artifactsSvc.get(artifactId).catch((error: unknown) => {
      if (error instanceof FileNotFoundError) {
        throw new HelmxError('not_found', `artifact not found: ${artifactId}`, 404, { artifactId })
      }
      throw error
    })
    if (!this.isArtifactReadable(conversationId, metadata.conversationId)) {
      throw new HelmxError(
        'artifact_forbidden',
        `artifact ${artifactId} belongs to conversation ${metadata.conversationId}, which is no longer live and outside conversation ${conversationId}'s fork/ancestor lineage; refusing unauthorized read`,
        403,
        { conversationId, artifactId, artifactConversationId: metadata.conversationId },
      )
    }
    const bytes = await this.host.artifactsSvc.readBufferForMetadata(metadata, options)
    return { metadata: { ...metadata }, bytes }
  }

  /** Plaintext `[Attached Files]` manifest block (without body text prefix). */
  buildAttachmentBlock(
    resolved: ReadonlyArray<ResolvedAttachmentItem>,
  ): string {
    const lines = resolved.map(({ ref }) => {
      const pull = formatPullCommand(ref.id, ref.name)
      const inlinedNote = IMAGE_MIMES.has(ref.mimeType)
        ? ', inlined=true (already attached as image in this message; no need to read or pull unless a tool/script needs a local file)'
        : ''
      return `- ${ref.name} (id=${ref.id}, mime=${ref.mimeType}, size=${ref.size} bytes${inlinedNote}, pull=${pull})`
    })
    return `[Attached Files]\n${lines.join('\n')}`
  }

  /**
   * Build model-visible content with attachments:
   * - appends the `[Attached Files]` manifest (via `buildAttachmentBlock`) after `effectiveText`,
   *   and optional `suffixText` (e.g., `<structured_output_contract>`) after the manifest;
   * - if any image attachments exist, returns a multimodal block array (text block + base64 ImageContent blocks);
   * - if no image attachments exist, returns the concatenated plain string.
   */
  async buildAttachmentContent(
    effectiveText: string,
    resolved: ReadonlyArray<ResolvedAttachmentItem>,
    options?: { suffixText?: string },
  ): Promise<PromptContent> {
    const attachedBlock = this.buildAttachmentBlock(resolved)
    const sections: string[] = []
    if (effectiveText.length > 0) sections.push(effectiveText)
    sections.push(attachedBlock)
    if (options?.suffixText !== undefined && options.suffixText.length > 0) {
      sections.push(options.suffixText)
    }
    const modelText = sections.join('\n\n')
    const hasImage = resolved.some(({ ref }) => IMAGE_MIMES.has(ref.mimeType))
    if (!hasImage) return modelText
    const contentParts: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
      { type: 'text', text: modelText },
    ]
    for (const item of resolved) {
      if (!IMAGE_MIMES.has(item.ref.mimeType)) continue
      const bytes = await this.host.artifactsSvc.readBuffer(item.ref.id)
      contentParts.push({
        type: 'image',
        data: Buffer.from(bytes).toString('base64'),
        mimeType: item.ref.mimeType,
      })
    }
    return contentParts
  }
}
