import { HelmxError, type ResolvedContextReferenceContent } from '@helmx/protocol'

export function parseMentionReferenceId(
  rawId: string, prefix: string, kind: string, expected: string, targetName: string,
): string {
  const id = typeof rawId === 'string' && !/[\x00-\x1f\x7f]/.test(rawId) ? rawId.trim() : ''
  if (!id.startsWith(prefix)) {
    throw new HelmxError('validation_error', `invalid ${kind} reference id '${String(rawId)}': expected '${expected}'`, 400, { id: rawId })
  }
  const target = id.slice(prefix.length)
  if (!target || /[\s/\\]|\.\./.test(target)) {
    throw new HelmxError('validation_error', `invalid ${kind} reference id '${rawId}': ${targetName} must be non-empty without whitespace or path segments`, 400, { id: rawId })
  }
  return target
}

function sanitizeSingleLine(raw: string, fallback: string, maxLength: number): string {
  const text = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim() || fallback
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text
}

export function buildMentionCompletion<Icon extends string>(input: {
  id: string
  label: string
  hint: string
  icon: Icon
  provider: string
  prefix: string
  target: string
  redact?: (text: string) => string
}) {
  const { icon, provider, prefix, target, redact = (text) => text } = input
  const id = input.id.trim()
  const label = sanitizeSingleLine(redact(input.label), `@${id}`, 256)
  const hint = sanitizeSingleLine(redact(input.hint), id, 512)
  return { id, label, hint, icon, insertText: '', reference: { provider, id: `${prefix}${id}`, label, hint, icon, target } }
}

export function boundMentionContent(content: string, maxBytes: number, readMoreHint: string): ResolvedContextReferenceContent {
  const totalBytes = Buffer.byteLength(content)
  if (totalBytes <= maxBytes) return { content, totalBytes, readMoreHint }
  let end = 0
  let bytes = 0
  for (const char of content) {
    bytes += Buffer.byteLength(char)
    if (bytes > maxBytes) break
    end += char.length
  }
  return { content: content.slice(0, end), totalBytes, readMoreHint }
}
