import {
  assertJsonSafe, CONTEXT_REF_MAX_SINGLE_BYTES, CONTEXT_REF_MAX_TOTAL_BYTES, isAbsoluteTargetPath,
  isPlainObject, isValidNodeId, isValidProfileId, MODEL_REF_PATTERN, MODEL_THINKING_LEVELS, sameJsonValue,
  type ContextReference, type ConversationInit,
} from '@helmx/protocol/browser'
import { isDraftScope, isWorkspaceId } from '../../lib/target-path-model.js'
import type { SubmitInputPayload } from '../../lib/api.js'
import { isValidArtifactId } from '../composer-drag-drop.js'
import { mergeContextReferences } from '../context-references.js'
import { containsSensitiveCredentialPattern } from '../credential-patterns.js'

export type StandbySubmission = Pick<SubmitInputPayload, 'text' | 'model' | 'thinkingLevel' | 'meta' | 'attachments' | 'references'>
export type StandbyPendingRequest =
  | { kind: 'create'; requestId: string; submitRequestId: string; init: ConversationInit }
  | { kind: 'submit'; requestId: string; conversationId: number; payload: StandbySubmission; draftText?: string }

export const isStandbyRequestId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)

export function newStandbyRequestId(): string {
  // Web Crypto exposes randomUUID only on secure origins. LAN deployments also need UUID v4.
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function standbyReferences(raw: readonly ContextReference[]): ContextReference[] | undefined {
  const { references, overflow } = mergeContextReferences([], raw)
  if (overflow || !sameJsonValue(references, raw)) return
  let total = 0
  for (const ref of references) {
    if (!ref.quote) continue
    const bytes = new TextEncoder().encode(ref.quote.text).length
    total += bytes
    if (bytes > CONTEXT_REF_MAX_SINGLE_BYTES || total > CONTEXT_REF_MAX_TOTAL_BYTES) return
  }
  return references
}

const validModel = (model: unknown) => model === undefined || (typeof model === 'string' && MODEL_REF_PATTERN.test(model))
const only = (obj: Record<string, unknown>, keys: string[]) => Object.keys(obj).every(key => keys.includes(key))

export function validStandbyInit(init: unknown): init is ConversationInit {
  return isPlainObject(init) && only(init, ['profileId', 'scope', 'workspaceId', 'nodeId', 'cwd', 'model']) &&
    typeof init.profileId === 'string' && isValidProfileId(init.profileId) && (init.nodeId === undefined || isValidNodeId(init.nodeId)) &&
    (init.scope === undefined || (isDraftScope(init.scope) && Object.keys(init.scope).length === 2)) &&
    (init.workspaceId === undefined || (init.scope !== undefined && init.nodeId === undefined && init.cwd === undefined &&
      isWorkspaceId(init.workspaceId))) &&
    (init.cwd === undefined || (typeof init.cwd === 'string' && !init.cwd.includes('\0') && isAbsoluteTargetPath(init.cwd))) &&
    validModel(init.model)
}

function validSubmission(payload: unknown): payload is StandbySubmission {
  if (!isPlainObject(payload) || !only(payload, ['text', 'model', 'thinkingLevel', 'meta', 'attachments', 'references'])) return false
  const { text, model, thinkingLevel, meta, attachments, references } = payload
  return typeof text === 'string' && text === text.trim() && validModel(model) &&
    (thinkingLevel === undefined || MODEL_THINKING_LEVELS.some(level => level === thinkingLevel)) &&
    (meta === undefined || isPlainObject(meta)) &&
    (attachments === undefined || (Array.isArray(attachments) && attachments.every(id => typeof id === 'string' && isValidArtifactId(id)))) &&
    (references === undefined || (Array.isArray(references) && !!standbyReferences(references))) &&
    !!(text || attachments?.length || references?.length)
}

/** A saved request must round-trip exactly. Never repair a malformed request under the same ID. */
export function parseStandbyPendingRequest(value: unknown, conversationId?: number): StandbyPendingRequest | undefined {
  if (value === undefined) return
  let raw: Record<string, unknown>
  try { raw = assertJsonSafe(value, { requirePlainObject: true, maxDepth: 64 }) } catch { return }
  const { requestId, kind, init, payload, draftText } = raw
  if (!isStandbyRequestId(requestId)) return
  if (containsSensitiveCredentialPattern(JSON.stringify(raw))) return
  if (kind === 'create' && conversationId === undefined && only(raw, ['kind', 'requestId', 'submitRequestId', 'init']) &&
      isStandbyRequestId(raw.submitRequestId) && raw.submitRequestId !== requestId && validStandbyInit(init)) {
    return { kind, requestId, submitRequestId: raw.submitRequestId, init }
  }
  if (kind !== 'submit' || !only(raw, ['kind', 'requestId', 'conversationId', 'payload', 'draftText']) ||
      !conversationId || !Number.isSafeInteger(conversationId) || conversationId < 1 || conversationId !== raw.conversationId || !validSubmission(payload)) return
  if (draftText !== undefined && (typeof draftText !== 'string' || draftText.trim() !== payload.text)) return
  // JSON escaping can remove word boundaries before credentials following a newline.
  if (containsSensitiveCredentialPattern(payload.text) || payload.references?.some(ref => ref.quote && containsSensitiveCredentialPattern(ref.quote.text))) return
  return { kind, requestId, conversationId, payload, ...(draftText !== undefined && { draftText }) }
}
