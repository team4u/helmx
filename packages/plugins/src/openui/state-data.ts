import { OPENUI_LIMITS } from './preflight-source.js'

const unsafe = new Set(['__proto__','prototype','constructor','__reactive','valueAST','typeName','steps'])

export interface DataSize { items: number; depth: number; chars: number; arrayLength?: number }

// Count shared subtrees at each occurrence. The evaluator can stringify arrays
// (including separators) and objects during concatenation.
export function measureData(input: unknown): DataSize {
  const size: DataSize = { items: 0, depth: 0, chars: 0 }
  if (Array.isArray(input)) size.arrayLength = input.length
  function visit(value: unknown, depth: number): void {
    if (++size.items > OPENUI_LIMITS.maxWork || depth > 24) throw new Error('Card data exceeds its structural budget')
    size.depth = Math.max(size.depth, depth + 1)
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
      size.chars += String(value).length
    } else if (typeof value === 'string') {
      size.chars += value.length
    } else if (Array.isArray(value)) {
      if (value.length > 10_000) throw new Error('Card array exceeds 10000 items')
      size.chars += Math.max(0, value.length - 1)
      for (const item of value) visit(item, depth + 1)
    } else {
      if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) throw new Error('Expected plain JSON data')
      const before = size.chars
      for (const [key, item] of Object.entries(value)) {
        if (unsafe.has(key)) throw new Error('Invalid card data key')
        size.chars += key.length
        visit(item, depth + 1)
      }
      size.chars = Math.max(size.chars, before + '[object Object]'.length)
    }
    if (size.chars > 2_000_000) throw new Error('Card text exceeds its budget')
  }
  visit(input, 0)
  return size
}

export function checkValue(input: unknown) {
  measureData(input)
}
