import { createHash } from 'node:crypto'
import { HelmxError, isPlainObject } from '@helmx/protocol'

// Plugin document IDs cannot contain this prefix. It identifies reset-scoped rows even when their plugin is disabled.
export const ENCRYPTED_SESSION_DOC_PREFIX = '$encrypted:'
export const ENCRYPTED_RESET_DOC_PREFIX = '$reset:'

export function resetHandoffDigest(model: readonly unknown[] | undefined): string | undefined {
  const message = model?.[0]
  return isPlainObject(message) && message['role'] === 'user' && typeof message['content'] === 'string'
    ? handoffDigest(message['content']) : undefined
}

export const handoffDigest = (handoff: string): string => createHash('sha256').update(handoff).digest('hex')

export function encryptedSessionDocRecord(raw: string): { through: number; ciphertext: string; handoff?: string; applied?: number } {
  const value: unknown = JSON.parse(raw)
  if (!isPlainObject(value) || typeof value['through'] !== 'number' || !Number.isSafeInteger(value['through']) ||
      value['through'] < 0 || typeof value['ciphertext'] !== 'string' || !value['ciphertext'] ||
      (value['handoff'] !== undefined && (typeof value['handoff'] !== 'string' || !/^[a-f0-9]{64}$/.test(value['handoff']))) ||
      (value['applied'] !== undefined && (typeof value['applied'] !== 'number' || !Number.isSafeInteger(value['applied']) || value['applied'] <= value['through']))) {
    throw new HelmxError('encrypted_session_doc_invalid', 'Stored encrypted session document is malformed.', 500)
  }
  return {
    through: value['through'], ciphertext: value['ciphertext'],
    ...(typeof value['handoff'] === 'string' && { handoff: value['handoff'] }),
    ...(typeof value['applied'] === 'number' && { applied: value['applied'] }),
  }
}

export const encryptedSessionDocBinding = (pluginId: string, name: string, conversationId: number, through: number, handoff?: string) =>
  ['session-doc', 'v1', pluginId, name, String(conversationId), String(through), handoff ?? '']
