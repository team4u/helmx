import { ContentProtectionRejection, contentReferences, type ContentAuthorization, type ContentProtection, type ContentUse } from '@helmx/protocol'
import { projectEditableText } from '@helmx/env-io'
import { SecretStash } from '../../services/secret-stash.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'

export class ContentBoundaryError extends Error {}

export function assertCurrentProtection(deps: HelmxToolDeps, protection: ContentProtection | undefined): void {
  if (deps.contentProtection?.() !== protection) {
    throw new ContentBoundaryError('content_protection_changed: retry with the current protection provider')
  }
}

export function captureToolText(
  deps: HelmxToolDeps, protection: ContentProtection, conversationId: number | undefined,
  redact: (text: string) => string, text: string,
): string {
  assertCurrentProtection(deps, protection)
  let captured: string
  try {
    captured = protection.capture(conversationId, deps.redact(text))
    if (typeof captured !== 'string') throw new Error('invalid captured text')
  } catch {
    throw new ContentBoundaryError('content_capture_failed: the protection provider could not capture tool content')
  }
  assertCurrentProtection(deps, protection)
  return redact(captured)
}

export function requireReferenceProtection(protection: ContentProtection | undefined): ContentProtection {
  if (!protection) throw new ContentBoundaryError('content_reference_unavailable: the protection provider is inactive; obtain a fresh reference')
  return protection
}

export async function authorizeReferences(
  deps: HelmxToolDeps, protection: ContentProtection, use: ContentUse, references: readonly string[],
): Promise<ContentAuthorization> {
  throwIfToolAborted(use.signal)
  assertCurrentProtection(deps, protection)
  let authorized: ContentAuthorization
  try {
    authorized = await protection.authorize(use, references)
  } catch (error) {
    throwIfToolAborted(use.signal)
    if (error instanceof ContentProtectionRejection) throw new ContentBoundaryError(`${error.code}: ${error.message}`)
    throw new ContentBoundaryError('content_reference_denied: the protection provider did not authorize this use')
  }
  throwIfToolAborted(use.signal)
  assertCurrentProtection(deps, protection)
  const values = new Map<string, string>()
  for (const reference of references) {
    const value = authorized.values.get(reference)
    if (typeof value !== 'string' || /[\u0000\uD800-\uDFFF]/u.test(value) ||
        deps.redact(value) !== value || deps.redact(normalizeLineEndings(value)) !== normalizeLineEndings(value) ||
        contentReferences(value).length > 0) {
      throw new ContentBoundaryError('content_reference_unavailable: an authorized value is missing or is unsuitable for this use')
    }
    values.set(reference, value)
  }
  return {
    values,
    assertCurrent() {
      throwIfToolAborted(use.signal)
      assertCurrentProtection(deps, protection)
      try { authorized.assertCurrent() } catch (error) {
        if (error instanceof ContentProtectionRejection) throw new ContentBoundaryError(`${error.code}: ${error.message}`)
        throw new ContentBoundaryError('content_reference_denied: the protection provider did not confirm this use')
      }
    },
  }
}

/** Keep resolved values private even when the provider's detector depends on the surrounding text. */
export function redactAuthorizedValues(values: ReadonlyMap<string, string> | undefined, redact: (text: string) => string) {
  const stash = new SecretStash()
  for (const value of values?.values() ?? []) if (value) stash.addRedaction(value)
  return (text: string): string => redact(stash.redact(text))
}

const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n')

export function captureFileText(capture: (text: string) => string, redact: (text: string) => string, text: string): string {
  // Managed values must be removed before both captures, including a value registered with LF line endings.
  const rawRedacted = redact(text)
  const bom = rawRedacted.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = rawRedacted.slice(bom.length)
  const normalizedBody = normalizeLineEndings(body)
  if (body === normalizedBody) return bom + capture(body)
  const normalizedRedacted = redact(normalizedBody)
  let safeBody = body
  if (normalizedRedacted !== normalizedBody) {
    // Keep the original separators around unaffected rows for detectors of literal CRLF values.
    const endings = body.match(/\r\n?|\n/g) ?? []
    const rows = projectEditableText(normalizedBody, normalizedRedacted).text.split('\n')
    safeBody = rows.map((row, index) => row + (endings[index] ?? '')).join('')
  }
  const captured = capture(safeBody)
  const normalized = normalizeLineEndings(captured)
  const normalizedCaptured = capture(normalized)
  return bom + (normalizedCaptured === normalized ? captured : normalizedCaptured)
}

export function rejectTargetReferences(target: string): void {
  if (contentReferences(target).length > 0) {
    throw new ContentBoundaryError('invalid_content_reference: references are not allowed in filesystem paths')
  }
}
