/** Browser and persisted run previews prefer prose, then a heading, then fenced code. */
export const stripStructuredOutputContract = (text: string): string =>
  text.replace(/<structured_output_contract>[\s\S]*?<\/structured_output_contract>/gi, '').trim()

export function cleanPreviewText(text: string, stripHeading: boolean): string {
  const prefix = stripHeading ? /^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+/g : /^\s*(?:[-*+>]|\d+\.)\s+/g
  return text.replace(prefix, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function previewLine(text: string, stripHeading: boolean): string {
  let inFence = false
  let firstHeading: string | undefined
  let firstCode: string | undefined
  for (const raw of stripStructuredOutputContract(text).split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      if (trimmed) firstCode ??= trimmed.replace(/\s+/g, ' ')
      continue
    }
    if (!trimmed || /^[-=_*#]{2,}$/.test(trimmed)) continue
    const heading = /^\s*#{1,6}(?:\s+(.*))?$/.exec(trimmed)
    const cleaned = cleanPreviewText(heading ? heading[1] ?? '' : raw, stripHeading)
    if (!cleaned || /^[-=_*#]{2,}$/.test(cleaned)) continue
    if (!heading) return cleaned
    firstHeading ??= cleaned
  }
  return firstHeading ?? firstCode ?? ''
}
