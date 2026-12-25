/**
 * Bounded ANSI-stripped tail buffer (`200` lines / `128 KiB`) for `builtin:terminal`.
 */
import { RING_BUFFER_MAX_BYTES, RING_BUFFER_MAX_LINES } from './contracts.js'

const utf8Encoder = new TextEncoder()
const MAX_CONTROL_STRING_SCAN_CHARS = 2 * 1024 * 1024
const MAX_CSI_CHARS = 256
const MAX_ESC_INTERMEDIATE_CHARS = 16

type AnsiStripMode = 'ground' | 'esc' | 'esc_intermediate' | 'csi' | 'osc' | 'string_esc' | 'dcs_str'
const isCtrlStrIntro = (ch: string) => ch === 'P' || ch === '_' || ch === '^' || ch === 'X'
const byteLengthOf = (text: string) => utf8Encoder.encode(text).length

class AnsiStreamStripper {
  readonly #keepLineEditing: boolean
  #mode: AnsiStripMode = 'ground'
  #seqChars = 0

  constructor(keepLineEditing: boolean) { this.#keepLineEditing = keepLineEditing }

  feed(input: string): string {
    if (input.length === 0) return ''
    let out = ''
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i]!
      const code = input.charCodeAt(i)
      const enter = (m: AnsiStripMode, seq = 0) => { this.#mode = m; this.#seqChars = seq }
      switch (this.#mode) {
        case 'ground':
          if (code === 0x1b) this.#mode = 'esc'
          else if (code === 0x9b) enter('csi')
          else if (code === 0x9d) enter('osc')
          else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) enter('dcs_str')
          else if (code === 0x0a || code === 0x09 || (this.#keepLineEditing && (code === 0x0d || code === 0x08))) out += ch
          else if (code > 0x1f && (code < 0x7f || code > 0x9f)) out += ch
          break
        case 'esc':
          if (ch === '[') enter('csi')
          else if (ch === ']') enter('osc')
          else if (isCtrlStrIntro(ch)) enter('dcs_str')
          else if (code === 0x1b) { /* stay across doubled ESC */ }
          else if (code >= 0x20 && code <= 0x2f) enter('esc_intermediate', 1)
          else { this.#mode = 'ground'; if (code < 0x30 || code > 0x7e) i -= 1 }
          break
        case 'esc_intermediate':
        case 'csi': {
          const csi = this.#mode === 'csi'
          const finalByte = csi ? 0x40 : 0x30
          if (code === 0x1b) this.#mode = 'esc'
          else if (code === 0x18 || code === 0x1a || (code >= finalByte && code <= 0x7e)) this.#mode = 'ground'
          else if (code >= 0x20 && code < finalByte) {
            if (++this.#seqChars > (csi ? MAX_CSI_CHARS : MAX_ESC_INTERMEDIATE_CHARS)) this.#mode = 'ground'
          } else { this.#mode = 'ground'; i -= 1 }
          break
        }
        case 'osc':
        case 'dcs_str':
          if ((code === 0x07 && this.#mode === 'osc') || code === 0x9c || code === 0x18 || code === 0x1a) this.#mode = 'ground'
          else if (code === 0x1b) this.#mode = 'string_esc'
          else if (++this.#seqChars > MAX_CONTROL_STRING_SCAN_CHARS) this.#mode = 'ground'
          break
        case 'string_esc':
          if (ch === '\\') this.#mode = 'ground'
          else if (code === 0x1b) { /* tmux Ptmux doubled ESC */ }
          else if (ch === ']') enter('osc')
          else if (ch === '[') enter('csi')
          else if (isCtrlStrIntro(ch)) enter('dcs_str')
          else if (code >= 0x20 && code <= 0x2f) enter('esc_intermediate', 1)
          else this.#mode = 'ground'
          break
      }
    }
    return out
  }

  reset(): void { this.#mode = 'ground'; this.#seqChars = 0 }
}

export function stripAnsiAndControl(input: string, keepLineEditing = false): string {
  return new AnsiStreamStripper(keepLineEditing).feed(input)
}

function tailLines(lines: string[], limit?: number): string[] {
  if (limit === undefined || limit >= lines.length) return lines
  return lines.slice(Math.max(0, lines.length - Math.max(0, Math.floor(limit))))
}

function tailText(lines: readonly string[], limit: number | undefined, truncatedHistory: boolean): RingBufferTextResult {
  const effectiveLimit = limit !== undefined ? Math.max(1, Math.floor(limit)) : lines.length
  const slice = effectiveLimit < lines.length ? lines.slice(lines.length - effectiveLimit) : lines
  return { content: slice.join('\n'), lines: slice.length, truncated: truncatedHistory || effectiveLimit < lines.length }
}

function truncateLineFrontToBytes(line: string, maxBytes: number): string {
  if (byteLengthOf(line) <= maxBytes) return line
  const chars = Array.from(line)
  let bytes = 0
  let start = chars.length
  while (start > 0) {
    const nextBytes = byteLengthOf(chars[start - 1]!)
    if (bytes + nextBytes > maxBytes) break
    bytes += nextBytes
    start -= 1
  }
  return chars.slice(start).join('')
}

export interface RingBufferTextResult { content: string; lines: number; truncated: boolean }

export class TerminalRingBuffer {
  readonly #maxLines: number
  readonly #maxBytes: number
  #decoder = new TextDecoder('utf-8', { fatal: false })
  #stripper = new AnsiStreamStripper(true)
  #lines: string[] = ['']
  #lineBytes: number[] = [0]
  #totalBytes = 0
  #truncatedHistory = false

  constructor(maxLines = RING_BUFFER_MAX_LINES, maxBytes = RING_BUFFER_MAX_BYTES) {
    this.#maxLines = Math.max(1, Math.floor(maxLines))
    this.#maxBytes = Math.max(256, Math.floor(maxBytes))
  }

  append(chunk: Uint8Array | string): string[] {
    const decoded = typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true })
    if (decoded.length === 0) return []
    const cleaned = this.#stripper.feed(decoded)
    return cleaned.length > 0 ? this.#ingestCleanedText(cleaned) : []
  }

  replaceFromSnapshot(snapshotText: string): void {
    this.clear()
    const rawLines = stripAnsiAndControl(snapshotText, false).split('\n')
    while (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop()
    this.#lines = rawLines.map((line) => truncateLineFrontToBytes(line, this.#maxBytes))
    this.#lineBytes = this.#lines.map(byteLengthOf)
    this.#totalBytes = this.#lineBytes.reduce((sum, size) => sum + size, 0)
    this.#enforceBounds()
  }

  clear(): void {
    this.#decoder = new TextDecoder('utf-8', { fatal: false })
    this.#stripper.reset()
    this.#lines = ['']
    this.#lineBytes = [0]
    this.#totalBytes = 0
    this.#truncatedHistory = false
  }

  get lineCount(): number { return this.#nonEmptyTrimmedLines().length }
  get byteLength(): number { return this.#totalBytes }
  getLines(limit?: number): string[] { return tailLines(this.#nonEmptyTrimmedLines(), limit) }
  getCompletedLines(limit?: number): string[] { return tailLines(this.#lines.slice(0, -1), limit) }
  getCompletedText(limit?: number): RingBufferTextResult { return tailText(this.#lines.slice(0, -1), limit, this.#truncatedHistory) }
  getText(limit?: number): RingBufferTextResult { return tailText(this.#nonEmptyTrimmedLines(), limit, this.#truncatedHistory) }

  getTailLines(count: number): string[] {
    const all = this.#nonEmptyTrimmedLines()
    const nonBlank: string[] = []
    for (let i = all.length - 1; i >= 0 && nonBlank.length < count; i -= 1) {
      if (all[i]!.trim().length > 0) nonBlank.push(all[i]!)
    }
    return nonBlank.reverse()
  }

  #nonEmptyTrimmedLines(): string[] {
    const end = this.#lines.length > 1 && this.#lines[this.#lines.length - 1] === '' ? this.#lines.length - 1 : this.#lines.length
    return this.#lines.slice(0, end)
  }

  #ingestCleanedText(text: string): string[] {
    const completed: string[] = []
    let current = this.#lines.pop()!
    this.#totalBytes -= this.#lineBytes.pop()!
    const commit = () => {
      const line = truncateLineFrontToBytes(current, this.#maxBytes)
      const bytes = byteLengthOf(line)
      this.#lines.push(line)
      this.#lineBytes.push(bytes)
      this.#totalBytes += bytes
      return line
    }
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      if (ch === '\n') {
        completed.push(commit())
        current = ''
      } else if (ch === '\r') {
        if (text[i + 1] !== '\n') current = ''
      } else if (ch === '\b') current = current.slice(0, -1)
      else current += ch
    }
    commit()
    this.#enforceBounds()
    return completed
  }

  #enforceBounds(): void {
    const maxSlots = this.#lines.length > 1 && this.#lines[this.#lines.length - 1] === '' ? this.#maxLines + 1 : this.#maxLines
    // Each individual line is already bounded on insertion. Keep at least the live line.
    let drop = Math.max(0, this.#lines.length - maxSlots)
    for (let i = 0; i < drop; i += 1) this.#totalBytes -= this.#lineBytes[i]!
    while (drop < this.#lines.length - 1 && this.#totalBytes > this.#maxBytes) this.#totalBytes -= this.#lineBytes[drop++]!
    if (!drop) return
    this.#lines.splice(0, drop)
    this.#lineBytes.splice(0, drop)
    this.#truncatedHistory = true
  }
}
