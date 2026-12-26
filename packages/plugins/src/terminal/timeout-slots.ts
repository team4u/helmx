/** Clear the slot before firing so a callback can rearm itself. */
export class TimeoutSlots<Key extends string> {
  readonly #handles = new Map<Key, ReturnType<typeof setTimeout>>()

  has(key: Key): boolean { return this.#handles.has(key) }

  cancel(key: Key): void {
    const handle = this.#handles.get(key)
    if (handle === undefined) return
    clearTimeout(handle)
    this.#handles.delete(key)
  }

  clear(): void {
    for (const timer of this.#handles.values()) clearTimeout(timer)
    this.#handles.clear()
  }

  schedule(key: Key, delayMs: number, run: () => void): void {
    this.cancel(key)
    const timer = setTimeout(() => {
      this.#handles.delete(key)
      run()
    }, delayMs)
    timer.unref?.()
    this.#handles.set(key, timer)
  }
}
