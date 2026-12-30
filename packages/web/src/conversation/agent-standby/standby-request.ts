import {
  CONTEXT_REF_MAX_SINGLE_BYTES, CONTEXT_REF_MAX_TOTAL_BYTES, isAbsoluteTargetPath,
  isPlainObject, isValidNodeId, isValidProfileId, MODEL_REF_PATTERN, sameJsonValue,
  type ContextReference, type ConversationInit,
} from '@helmx/protocol/browser'
import { isDraftScope, isWorkspaceId } from '../../lib/target-path-model.js'
import type { SubmitInputPayload } from '../../lib/api.js'
import { mergeContextReferences } from '../context-references.js'

export type StandbySubmission = Pick<SubmitInputPayload, 'text' | 'model' | 'thinkingLevel' | 'meta' | 'attachments' | 'references'>
export type StandbyPendingRequest =
  | { kind: 'create'; requestId: string; submitRequestId: string; init: ConversationInit }
  | { kind: 'submit'; requestId: string; conversationId: number; payload: StandbySubmission; draftText?: string }

export { newConversationRequestId as newStandbyRequestId } from '@helmx/plugin-client/pure'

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
