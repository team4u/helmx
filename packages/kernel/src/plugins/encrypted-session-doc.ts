import { HelmxError, isPlainObject } from '@helmx/protocol'

// Plugin document IDs cannot contain this prefix. It identifies reset-scoped rows even when their plugin is disabled.
export const ENCRYPTED_SESSION_DOC_PREFIX = '$encrypted:'

export function encryptedSessionDocRecord(raw: string): { through: number; ciphertext: string } {
  const value: unknown = JSON.parse(raw)
  if (!isPlainObject(value) || typeof value['through'] !== 'number' || !Number.isSafeInteger(value['through']) ||
      value['through'] < 0 || typeof value['ciphertext'] !== 'string' || !value['ciphertext']) {
    throw new HelmxError('encrypted_session_doc_invalid', 'Stored encrypted session document is malformed.', 500)
  }
  return { through: value['through'], ciphertext: value['ciphertext'] }
}

export const encryptedSessionDocBinding = (pluginId: string, name: string, conversationId: number, through: number) =>
  ['session-doc', 'v1', pluginId, name, String(conversationId), String(through)]
