/**
 * Byte-safe `tmux -C` (Control Mode) line framer and protocol parser.
 *
 * Critical invariant: raw stdout chunks are NEVER UTF-8-decoded before `0x0A`
 * line framing. `%output` lines can carry raw multi-byte UTF-8 bytes split
 * across arbitrary pipe/WS chunks alongside tmux `\ooo` octal escapes; framing
 * on raw `Uint8Array` and decoding only octal escapes yields exact `Uint8Array`
 * payloads for `xterm.write(Uint8Array)`.
 */

const BYTE_LF = 0x0a
const BYTE_CR = 0x0d
const BYTE_SPACE = 0x20
const BYTE_BACKSLASH = 0x5c
const BYTE_ZERO = 0x30
const BYTE_SEVEN = 0x37

const OUTPUT_PREFIX = new TextEncoder().encode('%output ')
const EXTENDED_OUTPUT_PREFIX = new TextEncoder().encode('%extended-output ')
const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024

const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

export class TmuxCommandError extends Error {
  readonly timestamp: number
  readonly commandNumber: number
  readonly flags: number
  readonly lines: string[]

  constructor(header: TmuxBlockHeader, lines: string[]) {
    super(lines.join('\n') || `tmux command #${header.commandNumber} failed`)
    this.name = 'TmuxCommandError'
    this.timestamp = header.timestamp
    this.commandNumber = header.commandNumber
    this.flags = header.flags
    this.lines = lines
  }
}

export interface TmuxBlockHeader {
  timestamp: number
  commandNumber: number
  flags: number
}

export interface TmuxCommandResult extends TmuxBlockHeader {
  lines: string[]
  rawLines: Uint8Array[]
}

export interface TmuxOutputEvent {
  paneId: string
  data: Uint8Array
}

export interface TmuxSubscriptionChangedEvent {
  name: string
  sessionId: string
  windowId: string
  windowIndex: string
  paneId: string
  value: string
}

export interface TmuxExitEvent {
  reason?: string
}

export interface TmuxNotificationEvent {
  type: string
  raw: string
}

export interface TmuxProtocolErrorEvent {
  code: 'line_too_long' | 'unexpected_block_end' | 'unexpected_command_response' | 'malformed_line'
  message: string
}

export interface TmuxControlParserCallbacks {
  onOutput?: (event: TmuxOutputEvent) => void
  onSubscriptionChanged?: (event: TmuxSubscriptionChangedEvent) => void
  onExit?: (event: TmuxExitEvent) => void
  onPause?: (paneId: string) => void
  onContinue?: (paneId: string) => void
  onNotification?: (event: TmuxNotificationEvent) => void
  onUnsolicitedCommand?: (result: TmuxCommandResult, isError: boolean) => void
  onProtocolError?: (event: TmuxProtocolErrorEvent) => void
}

/**
 * Decode tmux `%output` payload bytes: unescapes 3-digit octal sequences `\ooo`
 * (`\000`–`\377`) into raw single bytes while keeping every other byte
 * (including raw high-bit UTF-8 sequences) completely untouched.
 */
export function decodeTmuxOctalBytes(payload: Uint8Array): Uint8Array {
  const len = payload.length
  const out = new Uint8Array(len)
  let outIdx = 0
  let i = 0
  while (i < len) {
    if (
      payload[i] === BYTE_BACKSLASH &&
      i + 3 < len &&
      payload[i + 1]! >= BYTE_ZERO &&
      payload[i + 1]! <= BYTE_SEVEN &&
      payload[i + 2]! >= BYTE_ZERO &&
      payload[i + 2]! <= BYTE_SEVEN &&
      payload[i + 3]! >= BYTE_ZERO &&
      payload[i + 3]! <= BYTE_SEVEN
    ) {
      const d1 = payload[i + 1]! - BYTE_ZERO
      const d2 = payload[i + 2]! - BYTE_ZERO
      const d3 = payload[i + 3]! - BYTE_ZERO
      out[outIdx++] = ((d1 << 6) | (d2 << 3) | d3) & 0xff
      i += 4
      continue
    }
    out[outIdx++] = payload[i]!
    i += 1
  }
  return out.subarray(0, outIdx)
}

function startsWithBytes(haystack: Uint8Array, prefix: Uint8Array): boolean {
  if (haystack.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i += 1) {
    if (haystack[i] !== prefix[i]) return false
  }
  return true
}

function stripTrailingCr(line: Uint8Array): Uint8Array {
  if (line.length > 0 && line[line.length - 1] === BYTE_CR) {
    return line.subarray(0, line.length - 1)
  }
  return line
}

function parseBlockDirective(
  text: string,
  keyword: '%begin' | '%end' | '%error',
): TmuxBlockHeader | undefined {
  if (!text.startsWith(`${keyword} `)) return undefined
  const parts = text.slice(keyword.length + 1).trim().split(/\s+/)
  if (parts.length !== 3) return undefined
  const timestamp = Number(parts[0])
  const commandNumber = Number(parts[1])
  const flags = Number(parts[2])
  if (
    !Number.isSafeInteger(timestamp) ||
    !Number.isSafeInteger(commandNumber) ||
    !Number.isSafeInteger(flags)
  ) {
    return undefined
  }
  return { timestamp, commandNumber, flags }
}

function sameBlockHeader(a: TmuxBlockHeader, b: TmuxBlockHeader): boolean {
  return (
    a.timestamp === b.timestamp &&
    a.commandNumber === b.commandNumber &&
    a.flags === b.flags
  )
}

/**
 * Raw byte-level `0x0A` line framer operating purely on `Uint8Array`.
 */
export class ByteLineFramer {
  readonly #maxLineBytes: number
  #pending: Uint8Array[] = []
  #pendingBytes = 0

  constructor(maxLineBytes = DEFAULT_MAX_LINE_BYTES) {
    this.#maxLineBytes = maxLineBytes
  }

  /** Feed an arbitrary raw byte chunk and invoke `onLine` for each `0x0A`-terminated line. */
  push(
    chunk: Uint8Array,
    onLine: (line: Uint8Array) => void,
    onOverflow?: (byteLength: number) => void,
  ): void {
    if (chunk.length === 0) return
    let sliceStart = 0
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk[i] !== BYTE_LF) continue
      const tail = chunk.subarray(sliceStart, i)
      const totalLen = this.#pendingBytes + tail.length
      if (totalLen > this.#maxLineBytes) {
        this.#pending = []
        this.#pendingBytes = 0
        sliceStart = i + 1
        onOverflow?.(totalLen)
        continue
      }
      if (this.#pending.length === 0) {
        // Copy so downstream consumers hold an independent slice if chunk is reused.
        const copy = new Uint8Array(tail.length)
        copy.set(tail)
        onLine(copy)
      } else {
        const merged = new Uint8Array(totalLen)
        let offset = 0
        for (const part of this.#pending) {
          merged.set(part, offset)
          offset += part.length
        }
        merged.set(tail, offset)
        this.#pending = []
        this.#pendingBytes = 0
        onLine(merged)
      }
      sliceStart = i + 1
    }

    if (sliceStart < chunk.length) {
      const rem = chunk.subarray(sliceStart)
      if (this.#pendingBytes + rem.length > this.#maxLineBytes) {
        const overflowLen = this.#pendingBytes + rem.length
        this.#pending = []
        this.#pendingBytes = 0
        onOverflow?.(overflowLen)
        return
      }
      const copy = new Uint8Array(rem.length)
      copy.set(rem)
      this.#pending.push(copy)
      this.#pendingBytes += copy.length
    }
  }

  /** Clear buffered partial line state. */
  reset(): void {
    this.#pending = []
    this.#pendingBytes = 0
  }

  get bufferedBytes(): number {
    return this.#pendingBytes
  }
}

interface PendingCommandEntry {
  resolve: (result: TmuxCommandResult) => void
  reject: (err: Error) => void
  onSettledSync?: () => void
}

interface ActiveBlock {
  header: TmuxBlockHeader
  rawLines: Uint8Array[]
}

/**
 * Stateful `tmux -C` control-mode protocol parser with strict FIFO command
 * response matching.
 *
 * In tmux control mode, every command submitted via stdin produces a response
 * block with `flags !== 0` (bit 0 = 1), whereas initial/unsolicited commands
 * (such as the initial `attach-session`) produce `flags === 0` blocks.
 */
export class TmuxControlParser {
  readonly #framer: ByteLineFramer
  readonly #callbacks: TmuxControlParserCallbacks
  readonly #pendingCommands: PendingCommandEntry[] = []
  #activeBlock: ActiveBlock | undefined

  constructor(callbacks: TmuxControlParserCallbacks = {}, maxLineBytes = DEFAULT_MAX_LINE_BYTES) {
    this.#callbacks = callbacks
    this.#framer = new ByteLineFramer(maxLineBytes)
  }

  /**
   * Register an in-flight stdin command expecting a `flags !== 0` `%begin`..`%end`/`%error` block.
   * Optional `onSettledSync` runs synchronously at the exact `%end` boundary before any trailing
   * lines in the same stdout chunk are parsed.
   */
  enqueueCommand(onSettledSync?: () => void): Promise<TmuxCommandResult> {
    return new Promise<TmuxCommandResult>((resolve, reject) => {
      this.#pendingCommands.push({ resolve, reject, onSettledSync })
    })
  }

  /** Number of stdin commands currently awaiting a tmux control-mode response. */
  get pendingCommandCount(): number {
    return this.#pendingCommands.length
  }

  /** Reject all pending commands (called when the underlying pipe disconnects or errors). */
  failPendingCommands(err: Error): void {
    this.#activeBlock = undefined
    this.#framer.reset()
    while (this.#pendingCommands.length > 0) {
      const entry = this.#pendingCommands.shift()
      entry?.reject(err)
    }
  }

  /** Feed raw stdout bytes from the `tmux -C` pipe. */
  feed(chunk: Uint8Array): void {
    this.#framer.push(
      chunk,
      (line) => this.#handleLine(line),
      (byteLength) => {
        this.#callbacks.onProtocolError?.({
          code: 'line_too_long',
          message: `tmux control line exceeded maximum allowed size (${byteLength} bytes)`,
        })
      },
    )
  }

  #handleLine(rawLine: Uint8Array): void {
    if (this.#activeBlock !== undefined) {
      this.#handleBlockLine(rawLine)
      return
    }

    // Fast path for `%output %<paneId> <payload>` and `%extended-output %<paneId> <age> : <payload>`
    // directly on raw bytes (never UTF-8-decoding before framing/octal decoding).
    if (startsWithBytes(rawLine, OUTPUT_PREFIX)) {
      this.#handleOutputLine(rawLine)
      return
    }
    if (startsWithBytes(rawLine, EXTENDED_OUTPUT_PREFIX)) {
      this.#handleExtendedOutputLine(rawLine)
      return
    }

    const line = stripTrailingCr(rawLine)
    const text = utf8Decoder.decode(line)
    // psmux opens the attach stream with a bare `\n` and may emit blank lines between notifications;
    // outside a block they carry no meaning and must neither reach the command queue nor raise an event.
    if (text.length === 0) return

    if (text.startsWith('%begin ')) {
      const header = parseBlockDirective(text, '%begin')
      if (header !== undefined) {
        this.#activeBlock = { header, rawLines: [] }
        return
      }
      this.#callbacks.onProtocolError?.({
        code: 'malformed_line',
        message: `Malformed tmux %begin directive: ${text}`,
      })
      return
    }

    if (text.startsWith('%end ') || text.startsWith('%error ')) {
      this.#callbacks.onProtocolError?.({
        code: 'unexpected_block_end',
        message: `Received ${text} outside an active %begin block`,
      })
      return
    }

    if (text.startsWith('%subscription-changed ')) {
      this.#handleSubscriptionChanged(text)
      return
    }

    if (text === '%exit' || text.startsWith('%exit ')) {
      const reason = text.length > 5 ? text.slice(6).trim() : undefined
      this.#callbacks.onExit?.({ reason: reason && reason.length > 0 ? reason : undefined })
      return
    }

    if (text.startsWith('%pause ')) {
      const paneId = text.slice(7).trim()
      if (paneId.length > 0) this.#callbacks.onPause?.(paneId)
      return
    }

    if (text.startsWith('%continue ')) {
      const paneId = text.slice(10).trim()
      if (paneId.length > 0) this.#callbacks.onContinue?.(paneId)
      return
    }

    if (text.startsWith('%')) {
      const spaceIdx = text.indexOf(' ')
      const type = spaceIdx === -1 ? text.slice(1) : text.slice(1, spaceIdx)
      this.#callbacks.onNotification?.({ type, raw: text })
    }
  }

  #handleBlockLine(rawLine: Uint8Array): void {
    const block = this.#activeBlock!
    const stripped = stripTrailingCr(rawLine)
    // Only check for block end markers when line begins with `%e` (0x25, 0x65).
    if (stripped.length >= 4 && stripped[0] === 0x25 && stripped[1] === 0x65) {
      const text = utf8Decoder.decode(stripped)
      const endHeader = parseBlockDirective(text, '%end')
      if (endHeader !== undefined && sameBlockHeader(block.header, endHeader)) {
        this.#activeBlock = undefined
        this.#completeBlock(block, false)
        return
      }
      const errHeader = parseBlockDirective(text, '%error')
      if (errHeader !== undefined && sameBlockHeader(block.header, errHeader)) {
        this.#activeBlock = undefined
        this.#completeBlock(block, true)
        return
      }
    }
    block.rawLines.push(stripped)
  }

  #completeBlock(block: ActiveBlock, isError: boolean): void {
    const lines = block.rawLines.map((raw) => utf8Decoder.decode(raw))
    const result: TmuxCommandResult = {
      ...block.header,
      lines,
      rawLines: block.rawLines,
    }

    // flags === 0 marks unsolicited / non-stdin commands (such as initial `attach-session`).
    if (block.header.flags === 0) {
      this.#callbacks.onUnsolicitedCommand?.(result, isError)
      return
    }

    const pending = this.#pendingCommands.shift()
    if (pending === undefined) {
      this.#callbacks.onProtocolError?.({
        code: 'unexpected_command_response',
        message: `Received command response #${block.header.commandNumber} with no pending command in queue`,
      })
      return
    }

    if (isError) {
      pending.reject(new TmuxCommandError(block.header, lines))
    } else {
      pending.onSettledSync?.()
      pending.resolve(result)
    }
  }

  #handleOutputLine(rawLine: Uint8Array): void {
    // Windows control clients terminate lines with `\r\n`; the framing already consumed `\n`, so the
    // stray `\r` must be dropped here or every frame would leak a bare CR into xterm (pane output
    // CRs are octal-escaped as `\015` by the protocol itself and are never affected).
    const line = stripTrailingCr(rawLine)
    // Format: `%output %<paneId> <payload>`
    let paneEnd = -1
    for (let i = OUTPUT_PREFIX.length; i < line.length; i += 1) {
      if (line[i] === BYTE_SPACE) {
        paneEnd = i
        break
      }
    }
    if (paneEnd === -1) {
      this.#callbacks.onProtocolError?.({
        code: 'malformed_line',
        message: 'Malformed tmux %output line without pane/payload separator',
      })
      return
    }
    const paneId = utf8Decoder.decode(line.subarray(OUTPUT_PREFIX.length, paneEnd))
    const payload = line.subarray(paneEnd + 1)
    const data = decodeTmuxOctalBytes(payload)
    this.#callbacks.onOutput?.({ paneId, data })
  }

  #handleExtendedOutputLine(rawLine: Uint8Array): void {
    const line = stripTrailingCr(rawLine)
    // Format (tmux 3.2+ when `pause-after` is active):
    // `%extended-output %<paneId> <ageMs> [future...] : <payload>`
    let paneEnd = -1
    for (let i = EXTENDED_OUTPUT_PREFIX.length; i < line.length; i += 1) {
      if (line[i] === BYTE_SPACE) {
        paneEnd = i
        break
      }
    }
    if (paneEnd === -1) {
      this.#callbacks.onProtocolError?.({
        code: 'malformed_line',
        message: 'Malformed tmux %extended-output line without pane separator',
      })
      return
    }
    // Locate ` : ` (`0x20 0x3a 0x20`) directly on raw bytes.
    let colonSep = -1
    for (let i = paneEnd; i + 2 < line.length; i += 1) {
      if (line[i] === BYTE_SPACE && line[i + 1] === 0x3a && line[i + 2] === BYTE_SPACE) {
        colonSep = i
        break
      }
    }
    if (colonSep === -1) {
      this.#callbacks.onProtocolError?.({
        code: 'malformed_line',
        message: 'Malformed tmux %extended-output line without " : " payload delimiter',
      })
      return
    }
    const paneId = utf8Decoder.decode(line.subarray(EXTENDED_OUTPUT_PREFIX.length, paneEnd))
    const payload = line.subarray(colonSep + 3)
    const data = decodeTmuxOctalBytes(payload)
    this.#callbacks.onOutput?.({ paneId, data })
  }

  #handleSubscriptionChanged(text: string): void {
    // Format: `%subscription-changed <name> <session-id> <window-id> <window-index> <pane-id> : <value>`
    const colonMarker = ' : '
    const markerIdx = text.indexOf(colonMarker, '%subscription-changed '.length)
    if (markerIdx === -1) {
      this.#callbacks.onProtocolError?.({
        code: 'malformed_line',
        message: `Malformed tmux %subscription-changed line: ${text}`,
      })
      return
    }
    const headerPart = text.slice('%subscription-changed '.length, markerIdx).trim()
    const value = text.slice(markerIdx + colonMarker.length)
    const fields = headerPart.split(/\s+/)
    if (fields.length < 5) {
      this.#callbacks.onProtocolError?.({
        code: 'malformed_line',
        message: `Incomplete %subscription-changed header: ${headerPart}`,
      })
      return
    }
    this.#callbacks.onSubscriptionChanged?.({
      name: fields[0]!,
      sessionId: fields[1]!,
      windowId: fields[2]!,
      windowIndex: fields[3]!,
      paneId: fields[4]!,
      value,
    })
  }
}
