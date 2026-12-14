/**
 * Bounded ANSI-stripped tail buffer (`200` lines / `128 KiB`) for `builtin:terminal`.
 *
 * Used strictly for:
 * 1. Bottom-8-lines silence heuristic inspection (`state-machine.ts`);
 * 2. Offline degraded read fallback explicitly tagged `source: 'cached_tail'`.
 */
import { RING_BUFFER_MAX_BYTES, RING_BUFFER_MAX_LINES } from './contracts.js'

const utf8Encoder = new TextEncoder()
// Comfortably covers a 1 MiB OSC 52 clipboard payload (~1.4 MiB Base64) while bounding pathological unclosed streams.
const MAX_CONTROL_STRING_SCAN_CHARS = 2 * 1024 * 1024
const MAX_CSI_CHARS = 256
const MAX_ESC_INTERMEDIATE_CHARS = 16

type AnsiStripMode =
  | 'ground'
  | 'esc'
  | 'esc_intermediate'
  | 'csi'
  | 'osc'
  | 'osc_esc'
  | 'dcs_str'
  | 'dcs_esc'

function isControlStringIntroducer(ch: string): boolean {
  return ch === 'P' || ch === '_' || ch === '^' || ch === 'X'
}

/**
 * Stateful VT500 / ECMA-48 ANSI & control-string stripper.
 * Operates in O(1) state across arbitrary chunk splits so multi-kilobyte OSC 52 / DCS / APC
 * payloads never leak raw bytes into line buffers or exhaust temporary pending buffers.
 */
class AnsiStreamStripper {
  readonly #keepLineEditing: boolean
  #mode: AnsiStripMode = 'ground'
  #seqChars = 0

  constructor(keepLineEditing: boolean) {
    this.#keepLineEditing = keepLineEditing
  }

  feed(input: string): string {
    if (input.length === 0) return ''
    let out = ''

    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i]!
      const code = input.charCodeAt(i)
      switch (this.#mode) {
        case 'ground': {
          if (code === 0x1b) {
            this.#mode = 'esc'
          } else if (code === 0x9b) {
            this.#mode = 'csi'
            this.#seqChars = 0
          } else if (code === 0x9d) {
            this.#mode = 'osc'
            this.#seqChars = 0
          } else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
            this.#mode = 'dcs_str'
            this.#seqChars = 0
          } else if (code === 0x0a || code === 0x09) {
            out += ch
          } else if (this.#keepLineEditing && (code === 0x0d || code === 0x08)) {
            out += ch
          } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
            // Drop remaining C0/DEL/C1 control characters.
          } else {
            out += ch
          }
          break
        }

        case 'esc': {
          if (ch === '[') {
            this.#mode = 'csi'
            this.#seqChars = 0
          } else if (ch === ']') {
            this.#mode = 'osc'
            this.#seqChars = 0
          } else if (isControlStringIntroducer(ch)) {
            this.#mode = 'dcs_str'
            this.#seqChars = 0
          } else if (code === 0x1b) {
            // Stay in `esc` across doubled ESC prefixes.
          } else if (code >= 0x20 && code <= 0x2f) {
            this.#mode = 'esc_intermediate'
            this.#seqChars = 1
          } else if (code >= 0x30 && code <= 0x7e) {
            this.#mode = 'ground'
          } else {
            this.#mode = 'ground'
            i -= 1
          }
          break
        }

        case 'esc_intermediate': {
          if (code === 0x1b) {
            this.#mode = 'esc'
          } else if (code === 0x18 || code === 0x1a) {
            this.#mode = 'ground'
          } else if (code >= 0x20 && code <= 0x2f) {
            this.#seqChars += 1
            if (this.#seqChars > MAX_ESC_INTERMEDIATE_CHARS) this.#mode = 'ground'
          } else if (code >= 0x30 && code <= 0x7e) {
            this.#mode = 'ground'
          } else {
            this.#mode = 'ground'
            i -= 1
          }
          break
        }

        case 'csi': {
          if (code === 0x1b) {
            this.#mode = 'esc'
          } else if (code === 0x18 || code === 0x1a) {
            this.#mode = 'ground'
          } else if (code >= 0x40 && code <= 0x7e) {
            this.#mode = 'ground'
          } else if (code >= 0x20 && code <= 0x3f) {
            this.#seqChars += 1
            if (this.#seqChars > MAX_CSI_CHARS) this.#mode = 'ground'
          } else {
            this.#mode = 'ground'
            i -= 1
          }
          break
        }

        case 'osc': {
          if (code === 0x07 || code === 0x9c || code === 0x18 || code === 0x1a) {
            this.#mode = 'ground'
          } else if (code === 0x1b) {
            this.#mode = 'osc_esc'
          } else {
            this.#seqChars += 1
            if (this.#seqChars > MAX_CONTROL_STRING_SCAN_CHARS) this.#mode = 'ground'
          }
          break
        }

        case 'osc_esc':
        case 'dcs_esc': {
          if (ch === '\\') {
            this.#mode = 'ground'
          } else if (code === 0x1b) {
            // Preserve across tmux `Ptmux;` doubled ESC (`\x1b\x1b]` / `\x1b\x1b\\`).
          } else if (ch === ']') {
            this.#mode = 'osc'
            this.#seqChars = 0
          } else if (ch === '[') {
            this.#mode = 'csi'
            this.#seqChars = 0
          } else if (isControlStringIntroducer(ch)) {
            this.#mode = 'dcs_str'
            this.#seqChars = 0
          } else if (code >= 0x20 && code <= 0x2f) {
            this.#mode = 'esc_intermediate'
            this.#seqChars = 1
          } else if (code >= 0x30 && code <= 0x7e) {
            this.#mode = 'ground'
          } else {
            this.#mode = 'ground'
          }
          break
        }

        case 'dcs_str': {
          if (code === 0x9c || code === 0x18 || code === 0x1a) {
            this.#mode = 'ground'
          } else if (code === 0x1b) {
            this.#mode = 'dcs_esc'
          } else {
            this.#seqChars += 1
            if (this.#seqChars > MAX_CONTROL_STRING_SCAN_CHARS) this.#mode = 'ground'
          }
          break
        }
      }
    }

    return out
  }

  reset(): void {
    this.#mode = 'ground'
    this.#seqChars = 0
  }
}

/**
 * Strip ANSI escape sequences and non-printable C0/DEL/C1 control characters
 * (preserving `\n`, `\r`, `\t`, and `\b` when `keepLineEditing` is true).
 */
export function stripAnsiAndControl(input: string, keepLineEditing = false): string {
  return new AnsiStreamStripper(keepLineEditing).feed(input)
}

function byteLengthOf(text: string): number {
  return utf8Encoder.encode(text).length
}

/** Most recent `limit` lines (all of them when `limit` is omitted). */
function tailLines(lines: readonly string[], limit?: number): string[] {
  if (limit === undefined || limit >= lines.length) return lines as string[]
  return lines.slice(Math.max(0, lines.length - Math.max(0, Math.floor(limit))))
}

/** Formatted tail text and truncation indicator. */
function tailText(lines: readonly string[], limit: number | undefined, truncatedHistory: boolean): RingBufferTextResult {
  const effectiveLimit = limit !== undefined ? Math.max(1, Math.floor(limit)) : lines.length
  const slice = effectiveLimit < lines.length ? lines.slice(lines.length - effectiveLimit) : lines
  return {
    content: slice.join('\n'),
    lines: slice.length,
    truncated: truncatedHistory || effectiveLimit < lines.length,
  }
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

export interface RingBufferTextResult {
  content: string
  lines: number
  truncated: boolean
}

/**
 * Bounded in-memory ANSI-stripped line ring buffer (`<= 200` lines and `<= 128 KiB`).
 * Preserves UTF-8 across chunk splits and interprets `\r` overwrites / `\b` backspaces
 * so CLI spinners do not pollute heuristic tail lines.
 */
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

  /**
   * Append raw terminal bytes or text into the bounded stripped buffer.
   * Returns any newly newline-terminated lines produced by this chunk.
   */
  append(chunk: Uint8Array | string): string[] {
    const decoded =
      typeof chunk === 'string'
        ? chunk
        : this.#decoder.decode(chunk, { stream: true })
    if (decoded.length === 0) return []

    const cleaned = this.#stripper.feed(decoded)
    if (cleaned.length === 0) return []
    return this.#ingestCleanedText(cleaned)
  }

  /** Replace buffer contents from a snapshot string (e.g. after `capture-pane`). */
  replaceFromSnapshot(snapshotText: string): void {
    this.clear()
    const cleaned = stripAnsiAndControl(snapshotText, false)
    const rawLines = cleaned.split('\n')
    // Trim trailing empty lines typical of fixed-height tmux captures.
    while (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop()
    }
    this.#lines = []
    this.#lineBytes = []
    this.#totalBytes = 0
    for (const rawLine of rawLines) {
      const bounded = truncateLineFrontToBytes(rawLine, this.#maxBytes)
      const b = byteLengthOf(bounded)
      this.#lines.push(bounded)
      this.#lineBytes.push(b)
      this.#totalBytes += b
    }
    if (this.#lines.length === 0) {
      this.#lines.push('')
      this.#lineBytes.push(0)
    }
    this.#enforceBounds()
  }

  /** Clear all buffered lines and reset decoder state. */
  clear(): void {
    this.#decoder = new TextDecoder('utf-8', { fatal: false })
    this.#stripper.reset()
    this.#lines = ['']
    this.#lineBytes = [0]
    this.#totalBytes = 0
    this.#truncatedHistory = false
  }

  get lineCount(): number {
    return this.#nonEmptyTrimmedLines().length
  }

  get byteLength(): number {
    return this.#totalBytes
  }

  /** Return up to `limit` most recent lines (excluding trailing blank cursor line). */
  getLines(limit?: number): string[] {
    return tailLines(this.#nonEmptyTrimmedLines(), limit)
  }

  /**
   * Newline-terminated lines only. `\n` always opens a fresh slot, so the last slot is the cursor
   * line (empty after a terminator, or still being written). An output chunk boundary may cut that
   * line mid-secret and SecretStash redacts whole values only, so it is never offered as a match.
   */
  getCompletedLines(limit?: number): string[] {
    return tailLines(this.#lines.slice(0, -1), limit)
  }

  /** Same as `getText()` over newline-terminated lines only. */
  getCompletedText(limit?: number): RingBufferTextResult {
    return tailText(this.#lines.slice(0, -1), limit, this.#truncatedHistory)
  }

  /** Return up to `count` bottom non-empty lines for heuristic prompt inspection. */
  getTailLines(count: number): string[] {
    const all = this.#nonEmptyTrimmedLines()
    const nonBlank: string[] = []
    for (let i = all.length - 1; i >= 0 && nonBlank.length < count; i -= 1) {
      if (all[i]!.trim().length > 0) {
        nonBlank.push(all[i]!)
      }
    }
    return nonBlank.reverse()
  }

  /** Return formatted tail text and truncation indicator for `cached_tail` reads. */
  getText(limit?: number): RingBufferTextResult {
    return tailText(this.#nonEmptyTrimmedLines(), limit, this.#truncatedHistory)
  }

  #nonEmptyTrimmedLines(): string[] {
    const end =
      this.#lines.length > 1 && this.#lines[this.#lines.length - 1] === ''
        ? this.#lines.length - 1
        : this.#lines.length
    return this.#lines.slice(0, end)
  }

  #ingestCleanedText(text: string): string[] {
    let current = this.#lines[this.#lines.length - 1]!
    let prevBytes = this.#lineBytes[this.#lineBytes.length - 1]!
    let dirtyCurrent = false
    const completed: string[] = []

    const commitCurrent = (): void => {
      if (!dirtyCurrent) return
      const bounded = truncateLineFrontToBytes(current, this.#maxBytes)
      const nextBytes = byteLengthOf(bounded)
      this.#lines[this.#lines.length - 1] = bounded
      this.#lineBytes[this.#lineBytes.length - 1] = nextBytes
      this.#totalBytes += nextBytes - prevBytes
      current = bounded
      prevBytes = nextBytes
      dirtyCurrent = false
    }

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      if (ch === '\r') {
        if (text[i + 1] === '\n') {
          i += 1
          commitCurrent()
          completed.push(current)
          this.#lines.push('')
          this.#lineBytes.push(0)
          current = ''
          prevBytes = 0
        } else {
          // Bare CR overwrites the current line (progress bars / spinners).
          current = ''
          dirtyCurrent = true
        }
        continue
      }
      if (ch === '\n') {
        commitCurrent()
        completed.push(current)
        this.#lines.push('')
        this.#lineBytes.push(0)
        current = ''
        prevBytes = 0
        continue
      }
      if (ch === '\b') {
        if (current.length > 0) {
          current = current.slice(0, -1)
          dirtyCurrent = true
        }
        continue
      }
      current += ch
      dirtyCurrent = true
    }

    commitCurrent()
    this.#enforceBounds()
    return completed
  }

  #enforceBounds(): void {
    // Allow 1 extra slot for the empty open cursor line after a trailing `\n` so
    // `maxLines` completed lines are always preserved.
    const maxSlots =
      this.#lines.length > 1 && this.#lines[this.#lines.length - 1] === ''
        ? this.#maxLines + 1
        : this.#maxLines
    while (this.#lines.length > maxSlots) {
      this.#lines.shift()
      const removed = this.#lineBytes.shift() ?? 0
      this.#totalBytes -= removed
      this.#truncatedHistory = true
    }
    while (this.#lines.length > 1 && this.#totalBytes > this.#maxBytes) {
      this.#lines.shift()
      const removed = this.#lineBytes.shift() ?? 0
      this.#totalBytes -= removed
      this.#truncatedHistory = true
    }
    if (this.#lines.length === 1 && this.#totalBytes > this.#maxBytes) {
      const bounded = truncateLineFrontToBytes(this.#lines[0]!, this.#maxBytes)
      const b = byteLengthOf(bounded)
      this.#lines[0] = bounded
      this.#lineBytes[0] = b
      this.#totalBytes = b
      this.#truncatedHistory = true
    }
  }
}
