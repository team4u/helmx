/**
 * Byte-safe `tmux -C` (Control Mode) line framer and protocol parser.
 * Raw stdout chunks are framed on `0x0A` BEFORE UTF-8 decoding so `%output` preserves split UTF-8 bytes.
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

export interface TmuxBlockHeader { timestamp: number; commandNumber: number; flags: number }
export interface TmuxCommandResult extends TmuxBlockHeader { lines: string[]; rawLines: Uint8Array[] }
export interface TmuxOutputEvent { paneId: string; data: Uint8Array }
export interface TmuxSubscriptionChangedEvent {
  name: string; sessionId: string; windowId: string; windowIndex: string; paneId: string; value: string
}
export interface TmuxExitEvent { reason?: string }
export interface TmuxNotificationEvent { type: string; raw: string }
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

export function decodeTmuxOctalBytes(payload: Uint8Array): Uint8Array {
  const len = payload.length
  const out = new Uint8Array(len)
  let outIdx = 0
  for (let i = 0; i < len; ) {
    const b1 = payload[i + 1]
    const b2 = payload[i + 2]
    const b3 = payload[i + 3]
    if (
      payload[i] === BYTE_BACKSLASH && i + 3 < len &&
      b1! >= BYTE_ZERO && b1! <= BYTE_SEVEN &&
      b2! >= BYTE_ZERO && b2! <= BYTE_SEVEN &&
      b3! >= BYTE_ZERO && b3! <= BYTE_SEVEN
    ) {
      out[outIdx++] = (((b1! - BYTE_ZERO) << 6) | ((b2! - BYTE_ZERO) << 3) | (b3! - BYTE_ZERO)) & 0xff
      i += 4
      continue
    }
    out[outIdx++] = payload[i++]!
  }
  return out.subarray(0, outIdx)
}

function startsWithBytes(haystack: Uint8Array, prefix: Uint8Array): boolean {
  if (haystack.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i += 1) if (haystack[i] !== prefix[i]) return false
  return true
}

const stripTrailingCr = (line: Uint8Array): Uint8Array =>
  line.length > 0 && line[line.length - 1] === BYTE_CR ? line.subarray(0, line.length - 1) : line

function parseBlockDirective(text: string, keyword: '%begin' | '%end' | '%error'): TmuxBlockHeader | undefined {
  if (!text.startsWith(`${keyword} `)) return undefined
  const parts = text.slice(keyword.length + 1).trim().split(/\s+/)
  if (parts.length !== 3) return undefined
  const [timestamp, commandNumber, flags] = parts.map(Number) as [number, number, number]
  return Number.isSafeInteger(timestamp) && Number.isSafeInteger(commandNumber) && Number.isSafeInteger(flags)
    ? { timestamp, commandNumber, flags } : undefined
}

const sameBlockHeader = (a: TmuxBlockHeader, b: TmuxBlockHeader) =>
  a.timestamp === b.timestamp && a.commandNumber === b.commandNumber && a.flags === b.flags

const findSpace = (line: Uint8Array, from: number): number => {
  for (let i = from; i < line.length; i += 1) if (line[i] === BYTE_SPACE) return i
  return -1
}

export class ByteLineFramer {
  readonly #maxLineBytes: number
  #pending: Uint8Array[] = []
  #pendingBytes = 0

  constructor(maxLineBytes = DEFAULT_MAX_LINE_BYTES) { this.#maxLineBytes = maxLineBytes }

  push(chunk: Uint8Array, onLine: (line: Uint8Array) => void, onOverflow?: (byteLength: number) => void): void {
    if (chunk.length === 0) return
    let sliceStart = 0
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk[i] !== BYTE_LF) continue
      const tail = chunk.subarray(sliceStart, i)
      const totalLen = this.#pendingBytes + tail.length
      if (totalLen > this.#maxLineBytes) {
        this.reset()
        sliceStart = i + 1
        onOverflow?.(totalLen)
        continue
      }
      if (this.#pending.length === 0) {
        const copy = new Uint8Array(tail.length)
        copy.set(tail)
        onLine(copy)
      } else {
        const merged = new Uint8Array(totalLen)
        let offset = 0
        for (const part of this.#pending) { merged.set(part, offset); offset += part.length }
        merged.set(tail, offset)
        this.reset()
        onLine(merged)
      }
      sliceStart = i + 1
    }
    if (sliceStart < chunk.length) {
      const rem = chunk.subarray(sliceStart)
      if (this.#pendingBytes + rem.length > this.#maxLineBytes) {
        const overflowLen = this.#pendingBytes + rem.length
        this.reset()
        onOverflow?.(overflowLen)
        return
      }
      const copy = new Uint8Array(rem.length)
      copy.set(rem)
      this.#pending.push(copy)
      this.#pendingBytes += copy.length
    }
  }

  reset(): void { this.#pending = []; this.#pendingBytes = 0 }
  get bufferedBytes(): number { return this.#pendingBytes }
}

interface PendingCommandEntry {
  resolve: (result: TmuxCommandResult) => void
  reject: (err: Error) => void
  onSettledSync?: () => void
}
interface ActiveBlock { header: TmuxBlockHeader; rawLines: Uint8Array[] }

export class TmuxControlParser {
  readonly #framer: ByteLineFramer
  readonly #callbacks: TmuxControlParserCallbacks
  readonly #pendingCommands: PendingCommandEntry[] = []
  #activeBlock: ActiveBlock | undefined

  constructor(callbacks: TmuxControlParserCallbacks = {}, maxLineBytes = DEFAULT_MAX_LINE_BYTES) {
    this.#callbacks = callbacks
    this.#framer = new ByteLineFramer(maxLineBytes)
  }

  enqueueCommand(onSettledSync?: () => void): Promise<TmuxCommandResult> {
    return new Promise<TmuxCommandResult>((resolve, reject) => {
      this.#pendingCommands.push({ resolve, reject, onSettledSync })
    })
  }

  get pendingCommandCount(): number { return this.#pendingCommands.length }

  failPendingCommands(err: Error): void {
    this.#activeBlock = undefined
    this.#framer.reset()
    while (this.#pendingCommands.length > 0) this.#pendingCommands.shift()?.reject(err)
  }

  feed(chunk: Uint8Array): void {
    this.#framer.push(
      chunk,
      (line) => this.#handleLine(line),
      (byteLength) => this.#callbacks.onProtocolError?.({
        code: 'line_too_long',
        message: `tmux control line exceeded maximum allowed size (${byteLength} bytes)`,
      }),
    )
  }

  #handleLine(rawLine: Uint8Array): void {
    if (this.#activeBlock !== undefined) { this.#handleBlockLine(rawLine); return }
    if (startsWithBytes(rawLine, OUTPUT_PREFIX)) { this.#handleOutputLine(rawLine, false); return }
    if (startsWithBytes(rawLine, EXTENDED_OUTPUT_PREFIX)) { this.#handleOutputLine(rawLine, true); return }

    const text = utf8Decoder.decode(stripTrailingCr(rawLine))
    if (text.length === 0) return

    if (text.startsWith('%begin ')) {
      const header = parseBlockDirective(text, '%begin')
      if (header) this.#activeBlock = { header, rawLines: [] }
      else this.#callbacks.onProtocolError?.({ code: 'malformed_line', message: `Malformed tmux %begin directive: ${text}` })
      return
    }
    if (text.startsWith('%end ') || text.startsWith('%error ')) {
      this.#callbacks.onProtocolError?.({ code: 'unexpected_block_end', message: `Received ${text} outside an active %begin block` })
      return
    }
    if (text.startsWith('%subscription-changed ')) { this.#handleSubscriptionChanged(text); return }
    if (text === '%exit' || text.startsWith('%exit ')) {
      const reason = text.length > 5 ? text.slice(6).trim() : undefined
      this.#callbacks.onExit?.({ reason: reason || undefined })
      return
    }
    if (text.startsWith('%pause ')) {
      const paneId = text.slice(7).trim()
      if (paneId) this.#callbacks.onPause?.(paneId)
      return
    }
    if (text.startsWith('%continue ')) {
      const paneId = text.slice(10).trim()
      if (paneId) this.#callbacks.onContinue?.(paneId)
      return
    }
    if (text.startsWith('%')) {
      const sp = text.indexOf(' ')
      this.#callbacks.onNotification?.({ type: sp === -1 ? text.slice(1) : text.slice(1, sp), raw: text })
    }
  }

  #handleBlockLine(rawLine: Uint8Array): void {
    const block = this.#activeBlock!
    const stripped = stripTrailingCr(rawLine)
    if (stripped.length >= 4 && stripped[0] === 0x25 && stripped[1] === 0x65) {
      const text = utf8Decoder.decode(stripped)
      const endHeader = parseBlockDirective(text, '%end')
      if (endHeader && sameBlockHeader(block.header, endHeader)) { this.#activeBlock = undefined; this.#completeBlock(block, false); return }
      const errHeader = parseBlockDirective(text, '%error')
      if (errHeader && sameBlockHeader(block.header, errHeader)) { this.#activeBlock = undefined; this.#completeBlock(block, true); return }
    }
    block.rawLines.push(stripped)
  }

  #completeBlock(block: ActiveBlock, isError: boolean): void {
    const lines = block.rawLines.map((raw) => utf8Decoder.decode(raw))
    const result: TmuxCommandResult = { ...block.header, lines, rawLines: block.rawLines }
    if (block.header.flags === 0) { this.#callbacks.onUnsolicitedCommand?.(result, isError); return }
    const pending = this.#pendingCommands.shift()
    if (!pending) {
      this.#callbacks.onProtocolError?.({ code: 'unexpected_command_response', message: `Received command response #${block.header.commandNumber} with no pending command in queue` })
      return
    }
    if (isError) pending.reject(new TmuxCommandError(block.header, lines))
    else { pending.onSettledSync?.(); pending.resolve(result) }
  }

  #handleOutputLine(rawLine: Uint8Array, extended: boolean): void {
    const line = stripTrailingCr(rawLine)
    const prefixLen = extended ? EXTENDED_OUTPUT_PREFIX.length : OUTPUT_PREFIX.length
    const paneEnd = findSpace(line, prefixLen)
    if (paneEnd === -1) {
      this.#callbacks.onProtocolError?.({
        code: 'malformed_line',
        message: extended ? 'Malformed tmux %extended-output line without pane separator' : 'Malformed tmux %output line without pane/payload separator',
      })
      return
    }
    let payloadStart = paneEnd + 1
    if (extended) {
      let colonSep = -1
      for (let i = paneEnd; i + 2 < line.length; i += 1) {
        if (line[i] === BYTE_SPACE && line[i + 1] === 0x3a && line[i + 2] === BYTE_SPACE) { colonSep = i; break }
      }
      if (colonSep === -1) {
        this.#callbacks.onProtocolError?.({ code: 'malformed_line', message: 'Malformed tmux %extended-output line without " : " payload delimiter' })
        return
      }
      payloadStart = colonSep + 3
    }
    const paneId = utf8Decoder.decode(line.subarray(prefixLen, paneEnd))
    this.#callbacks.onOutput?.({ paneId, data: decodeTmuxOctalBytes(line.subarray(payloadStart)) })
  }

  #handleSubscriptionChanged(text: string): void {
    const marker = ' : '
    const idx = text.indexOf(marker, '%subscription-changed '.length)
    if (idx === -1) {
      this.#callbacks.onProtocolError?.({ code: 'malformed_line', message: `Malformed tmux %subscription-changed line: ${text}` })
      return
    }
    const headerPart = text.slice('%subscription-changed '.length, idx).trim()
    const fields = headerPart.split(/\s+/)
    if (fields.length < 5) {
      this.#callbacks.onProtocolError?.({ code: 'malformed_line', message: `Incomplete %subscription-changed header: ${headerPart}` })
      return
    }
    this.#callbacks.onSubscriptionChanged?.({
      name: fields[0]!, sessionId: fields[1]!, windowId: fields[2]!, windowIndex: fields[3]!, paneId: fields[4]!,
      value: text.slice(idx + marker.length),
    })
  }
}
