/**
 * Bounded ANSI-stripped tail buffer (`200` lines / `128 KiB`) for `builtin:terminal`.
 *
 * Used strictly for:
 * 1. Bottom-8-lines silence heuristic inspection (`state-machine.ts`);
 * 2. Offline degraded read fallback explicitly tagged `source: 'cached_tail'`.
 */
import { RING_BUFFER_MAX_BYTES, RING_BUFFER_MAX_LINES } from './contracts.js'

const utf8Encoder = new TextEncoder()

// Matches ANSI CSI, OSC (BEL or ST terminated), DCS/SOS/PM/APC, and 2-byte ESC sequences.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_REGEX =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g

/**
 * Strip ANSI escape sequences and non-printable C0/DEL/C1 control characters
 * (preserving `\n`, `\r`, `\t`, and `\b` when `keepLineEditing` is true).
 */
export function stripAnsiAndControl(input: string, keepLineEditing = false): string {
  const withoutAnsi = input.replace(ANSI_ESCAPE_REGEX, '')
  let out = ''
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i)
    if (code === 0x0a || code === 0x09) {
      out += withoutAnsi[i]!
      continue
    }
    if (keepLineEditing && (code === 0x0d || code === 0x08)) {
      out += withoutAnsi[i]!
      continue
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue
    }
    out += withoutAnsi[i]!
  }
  return out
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
  #lines: string[] = ['']
  #lineBytes: number[] = [0]
  #totalBytes = 0
  #pendingEsc = ''
  #truncatedHistory = false

  constructor(maxLines = RING_BUFFER_MAX_LINES, maxBytes = RING_BUFFER_MAX_BYTES) {
    this.#maxLines = Math.max(1, Math.floor(maxLines))
    this.#maxBytes = Math.max(256, Math.floor(maxBytes))
  }

  /** Append raw terminal bytes or text into the bounded stripped buffer. */
  append(chunk: Uint8Array | string): void {
    const decoded =
      typeof chunk === 'string'
        ? chunk
        : this.#decoder.decode(chunk, { stream: true })
    if (decoded.length === 0) return

    const combined = this.#pendingEsc + decoded
    this.#pendingEsc = ''

    // Defer trailing incomplete ESC sequence to next chunk (bounded to 128 chars).
    const lastEsc = combined.lastIndexOf('\x1b')
    let processable = combined
    if (lastEsc !== -1 && combined.length - lastEsc <= 128) {
      const tail = combined.slice(lastEsc)
      const isIncompleteCsi = /^\x1b\[[0-?]*[ -/]*$/.test(tail)
      const isIncompleteOsc = /^\x1b\][^\x07\x1b]*$/.test(tail)
      const isBareEsc = tail === '\x1b'
      if (isBareEsc || isIncompleteCsi || isIncompleteOsc) {
        this.#pendingEsc = tail
        processable = combined.slice(0, lastEsc)
      }
    }

    if (processable.length === 0) return
    const cleaned = stripAnsiAndControl(processable, true)
    this.#ingestCleanedText(cleaned)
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
    this.#lines = ['']
    this.#lineBytes = [0]
    this.#totalBytes = 0
    this.#pendingEsc = ''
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

  #ingestCleanedText(text: string): void {
    let current = this.#lines[this.#lines.length - 1]!
    let prevBytes = this.#lineBytes[this.#lineBytes.length - 1]!
    let dirtyCurrent = false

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
