import type { ReadyProgram } from '../program.js'
import { isSafeStateKey } from '../data-contract.js'

export type StateMap = Readonly<Record<string, unknown>>
const unsafe = new Set(['__proto__','prototype','constructor','__reactive','valueAST','typeName','steps'])

// Values enter the renderer from host actions and controls as well as from generated source.
export function checkValue(input: unknown) {
  let remaining = 100_000
  let characters = 2_000_000
  function visit(value: unknown, depth: number):void {
    if (--remaining < 0 || depth > 24) throw new Error('Card data exceeds its structural budget')
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return
    if (typeof value === 'string') {
      if ((characters -= value.length) < 0) throw new Error('Card text exceeds its budget')
      return
    }
    if (Array.isArray(value)) {
      if (value.length > 10_000) throw new Error('Card array exceeds 10000 items')
      value.forEach(item => visit(item, depth + 1))
      return
    }
    if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) throw new Error('Expected plain JSON data')
    for (const [key, item] of Object.entries(value)) {
      if (unsafe.has(key) || (characters -= key.length) < 0) throw new Error('Invalid card data key')
      visit(item, depth + 1)
    }
  }
  visit(input, 0)
}

export function write(program: ReadyProgram, key: unknown, value: unknown) {
  if (!isSafeStateKey(key) || !Object.hasOwn(program.defaults, `$${key}`)) throw new Error('Invalid or undeclared state key')
  checkValue(value)
  program.view.store.set(`$${key}`, value)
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

