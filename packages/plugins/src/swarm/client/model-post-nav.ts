/**
 * Markdown `#seq` linkification for Swarm board post references.
 */
export const SWARM_POST_HREF_PREFIX = '#swarm-post-'
export interface PostPeekState { originSeq: number; targetSeq: number }

export function parseSwarmPostHref(href: string): number | undefined {
  if (!href.startsWith(SWARM_POST_HREF_PREFIX)) return undefined
  const raw = href.slice(SWARM_POST_HREF_PREFIX.length)
  if (!/^[1-9]\d*$/.test(raw)) return undefined
  const num = Number(raw)
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

const POST_REF_TOKEN_RE = /(^|[\s(\[（【，。：；、·])#([1-9]\d*)\b/g
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})/

const linkifyPlain = (segment: string, selfSeq: number | undefined): string =>
  segment.replace(POST_REF_TOKEN_RE, (full, prefix: string, digits: string) => {
    const seq = Number(digits)
    return Number.isSafeInteger(seq) && seq > 0 && seq !== selfSeq ? `${prefix}[#${digits}](${SWARM_POST_HREF_PREFIX}${digits})` : full
  })

function linkifyLine(line: string, selfSeq: number | undefined): string {
  let out = '', plainStart = 0, i = 0
  const flush = (end: number): void => { if (end > plainStart) out += linkifyPlain(line.slice(plainStart, end), selfSeq) }
  while (i < line.length) {
    const ch = line[i]
    if (ch === '`') {
      let ticks = 1
      while (line[i + ticks] === '`') ticks += 1
      const closeIdx = line.indexOf('`'.repeat(ticks), i + ticks)
      if (closeIdx !== -1) { flush(i); const end = closeIdx + ticks; out += line.slice(i, end); i = plainStart = end; continue }
      i += ticks; continue
    }
    if (ch === '[') {
      const closeBracket = line.indexOf(']', i + 1)
      if (closeBracket !== -1 && line[closeBracket + 1] === '(') {
        const closeParen = line.indexOf(')', closeBracket + 2)
        if (closeParen !== -1) { flush(i); const end = closeParen + 1; out += line.slice(i, end); i = plainStart = end; continue }
      }
    }
    i += 1
  }
  flush(line.length)
  return out
}

export function linkifyPostRefs(markdown: string, selfSeq?: number): string {
  let fenceChar: string | null = null, fenceLen = 0
  return markdown.split('\n').map((line) => {
    const m = FENCE_LINE_RE.exec(line)
    if (fenceChar !== null) {
      if (m && m[1]![0] === fenceChar && m[1]!.length >= fenceLen && line.slice(m[0].length).trim() === '') { fenceChar = null; fenceLen = 0 }
      return line
    }
    if (m) { fenceChar = m[1]![0]!; fenceLen = m[1]!.length; return line }
    return linkifyLine(line, selfSeq)
  }).join('\n')
}
