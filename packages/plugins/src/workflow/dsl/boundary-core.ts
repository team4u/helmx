/**
 * dsl/boundary-core.ts — Self-contained VM boundary validator shared by host `boundary.ts`
 * and the serialized worker runtime (`worker-runtime.ts` via `.toString()`).
 *
 * Keep this function free of module-level imports or closure captures so it executes cleanly
 * when serialized into a `Worker(..., { eval: true })` thread across `tsc`, `vitest`, and `tsx`.
 */

export interface BoundaryValidationOptions {
  allowRootUndefined?: boolean
  allowOptionalFields?: boolean
  allowTopLevelUndefinedFields?: boolean
  extraObjectPrototype?: object | null
  forbiddenKeys: ReadonlySet<string>
  createError: (message: string) => Error
  checkBudget?: (value: unknown) => void
}

export function validateBoundaryValue(
  value: unknown,
  path: string,
  options: BoundaryValidationOptions,
): unknown {
  const {
    allowRootUndefined = false,
    allowOptionalFields = false,
    allowTopLevelUndefinedFields = false,
    extraObjectPrototype = null,
    forbiddenKeys,
    createError,
    checkBudget,
  } = options

  function fail(what: string, at: string): never {
    throw createError(`Cannot pass ${what} across the workflow VM boundary (at ${at}).`)
  }

  function visit(entry: unknown, at: string, allowUndefined: boolean, seen: Set<object>, isRoot: boolean): void {
    if (entry === null) return
    const kind = typeof entry
    if (kind === 'string' || kind === 'boolean') return
    if (kind === 'number') {
      if (!Number.isFinite(entry)) fail('a non-finite number', at)
      return
    }
    if (kind === 'undefined') {
      if (allowUndefined) return
      fail('undefined', at)
    }
    if (kind !== 'object') {
      const what = kind === 'bigint' ? 'a BigInt' : kind === 'symbol' ? 'a symbol' : kind === 'function' ? 'a function' : `a ${kind}`
      fail(what, at)
    }
    const obj = entry as object
    if (seen.has(obj)) fail('a circular structure', at)
    seen.add(obj)
    if (Object.getOwnPropertySymbols(obj).length > 0) fail('an object with symbol keys', at)
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        if (!Object.hasOwn(obj, i)) fail('a sparse array', `${at}[${i}]`)
        visit(obj[i], `${at}[${i}]`, false, seen, false)
      }
    } else {
      const proto = Object.getPrototypeOf(obj)
      if (proto !== null && proto !== Object.prototype && (extraObjectPrototype === null || proto !== extraObjectPrototype)) {
        fail('a non-plain object', at)
      }
      const allowChildUndefined = allowOptionalFields || (isRoot && allowTopLevelUndefinedFields)
      for (const [key, child] of Object.entries(obj)) {
        if (forbiddenKeys.has(key)) fail(`the forbidden prototype key "${key}"`, `${at}.${key}`)
        visit(child, `${at}.${key}`, allowChildUndefined, seen, false)
      }
    }
    seen.delete(obj)
  }

  if (checkBudget !== undefined) checkBudget(value)
  visit(value, path, allowRootUndefined, new Set(), true)
  return value
}
