import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { HelmxError } from '@helmx/protocol'
import { createMasterKeyStore } from './master-key.js'

const PREFIX = 'helmx:v1'
const NONCE_BYTES = 12
const TAG_BYTES = 16
const ENVELOPE = /^helmx:v1:([a-f0-9]{64}):([A-Za-z0-9_-]+)$/

export interface PlatformEncryption {
  seal(plaintext: string, binding: readonly string[]): string
  open(ciphertext: string, binding: readonly string[]): string
}

function invalidEnvelope(message: string): never {
  throw new HelmxError('encryption_invalid_envelope', message, 500)
}

function associatedData(fingerprint: string, binding: readonly string[]): Buffer {
  return Buffer.from(JSON.stringify([PREFIX, fingerprint, ...binding]))
}

function checkBinding(binding: readonly string[]): void {
  if (!Array.isArray(binding) || [...binding].some(field => typeof field !== 'string')) {
    throw new HelmxError('encryption_invalid_input', 'Encryption binding must be an array of strings.', 500)
  }
}

export function createEncryption(dataDir: string, assertWritable?: () => void): PlatformEncryption {
  const masterKey = createMasterKeyStore(dataDir, assertWritable)
  return {
    seal(plaintext, binding) {
      if (typeof plaintext !== 'string') {
        throw new HelmxError('encryption_invalid_input', 'Encryption plaintext must be a string.', 500)
      }
      checkBinding(binding)
      const { key, fingerprint } = masterKey(true)
      try {
        const nonce = randomBytes(NONCE_BYTES)
        const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
        cipher.setAAD(associatedData(fingerprint, binding))
        // JSON string encoding preserves lone UTF-16 surrogates, too.
        const encrypted = cipher.update(JSON.stringify(plaintext), 'utf8')
        const payload = Buffer.concat([nonce, encrypted, cipher.final(), cipher.getAuthTag()])
        return `${PREFIX}:${fingerprint}:${payload.toString('base64url')}`
      } catch {
        throw new HelmxError('encryption_seal_failed', 'Could not encrypt the value.', 500)
      }
    },
    open(ciphertext, binding) {
      checkBinding(binding)
      if (typeof ciphertext !== 'string' || !ciphertext.startsWith('helmx:')) {
        invalidEnvelope('Expected a Helmx encrypted value. Legacy plaintext is unsupported.')
      }
      if (ciphertext.split(':', 3)[1] !== 'v1') invalidEnvelope('Unsupported Helmx encrypted value version.')
      const match = ENVELOPE.exec(ciphertext)
      if (!match || match[0] !== ciphertext) invalidEnvelope('Malformed Helmx encrypted value.')
      const fingerprint = match[1]!
      const encoded = match[2]!
      const payload = Buffer.from(encoded, 'base64url')
      if (payload.length < NONCE_BYTES + TAG_BYTES + 2 || payload.toString('base64url') !== encoded) {
        invalidEnvelope('Malformed Helmx encrypted value payload.')
      }
      const current = masterKey(false)
      if (current.fingerprint !== fingerprint) {
        throw new HelmxError('encryption_key_conflict', 'Encrypted value belongs to a different master key.', 500)
      }
      try {
        const decipher = createDecipheriv('aes-256-gcm', current.key, payload.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
        decipher.setAAD(associatedData(fingerprint, binding))
        decipher.setAuthTag(payload.subarray(-TAG_BYTES))
        const plaintext = Buffer.concat([decipher.update(payload.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()])
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext))
        if (typeof value === 'string') return value
      } catch {
        // OpenSSL and JSON errors may contain untrusted input.
      }
      throw new HelmxError('encryption_open_failed', 'Encrypted value failed authentication or payload validation.', 500)
    },
  }
}
