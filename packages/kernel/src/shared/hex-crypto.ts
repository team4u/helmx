/**
 * Hex-digest helpers for the kernel's in-process process tokens (`ProcessTokenAuthority` and the
 * turn-context receipt digests): constant-time comparisons only, never a non-constant fallback.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

export function hmacSha256Hex(key: Buffer, input: string): string {
  return createHmac('sha256', key).update(input, 'utf8').digest('hex')
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex')
  const bufB = Buffer.from(b, 'hex')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return timingSafeEqual(bufA, bufB)
}
