/** Split process stdout before UTF-8 decoding. Neither pending nor emitted lines alias pipe buffers. */
export class ByteLineFramer {
  #pending: Uint8Array[] = []
  #bytes = 0

  readonly #maxLineBytes: number
  readonly #overflow: 'stop' | 'continue'

  constructor(maxLineBytes = 4 * 1024 * 1024, overflow: 'stop' | 'continue' = 'continue') {
    this.#maxLineBytes = maxLineBytes
    this.#overflow = overflow
  }

  push(chunk: Uint8Array, onLine: (line: Uint8Array) => void, onOverflow?: (byteLength: number) => void): void {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(0x0a, start)
      const tail = chunk.subarray(start, end < 0 ? chunk.length : end)
      const size = this.#bytes + tail.length
      if (size > this.#maxLineBytes) {
        this.reset()
        onOverflow?.(size)
        if (this.#overflow === 'stop') return
      } else if (end < 0) {
        this.#pending.push(new Uint8Array(tail))
        this.#bytes = size
      } else if (!this.#pending.length) {
        onLine(new Uint8Array(tail))
      } else {
        const bytes = new Uint8Array(size)
        let offset = 0
        for (const part of this.#pending) {
          bytes.set(part, offset)
          offset += part.length
        }
        bytes.set(tail, offset)
        this.reset()
        onLine(bytes)
      }
      if (end < 0) return
      start = end + 1
    }
  }

  reset(): void {
    this.#pending = []
    this.#bytes = 0
  }

  get bufferedBytes(): number { return this.#bytes }
}
