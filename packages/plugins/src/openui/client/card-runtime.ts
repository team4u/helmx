import type { ReadyProgram } from '../program.js'

export type StateMap = Readonly<Record<string, unknown>>
export { checkValue } from '../state-data.js'

export function write(program: ReadyProgram, key: unknown, value: unknown) {
  program.write(key, value)
}

export class SequenceGate {
  private next = 1
  private readonly latest = new Map<string, number>()

  issue(): number {
    return this.next++
  }

  /** Returns true when `seq` is the newest for `slot` and should be applied. */
  claim(slot: string, seq: number): boolean {
    const current = this.latest.get(slot)
    if (current !== undefined && seq < current) return false
    this.latest.set(slot, seq)
    return true
  }

  release(slot: string): void {
    this.latest.delete(slot)
  }
}

export interface ControlStatus {
  pending: boolean
  succeeded: boolean
  error?: string
}

export type StatusMap = Readonly<Record<string, ControlStatus>>

export const setStatus = (prev: StatusMap, key: string, patch: Partial<ControlStatus> | null): StatusMap => {
  if (patch === null) {
    if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev
    const next = { ...prev }
    delete next[key]
    return next
  }
  return { ...prev, [key]: { pending: false, succeeded: false, ...(prev[key] ?? {}), ...patch } }
}

