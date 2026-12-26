import assert from 'node:assert/strict'
import { HelmxError } from '@helmx/protocol'

type ExpectedError = [code: string, status?: number, message?: string | RegExp]

/** Unlike the structural test-kit assertion, require a real HelmxError. */
export function isHelmxError(code: string, status?: number, message?: string | RegExp) {
  return (err: unknown): err is HelmxError => {
    assert.ok(err instanceof HelmxError, `expected HelmxError(${code}), got: ${String(err)}`)
    assert.equal(err.code, code)
    if (status !== undefined) assert.equal(err.status, status)
    if (typeof message === 'string') {
      assert.ok(err.message.includes(message), `expected message to include "${message}", got "${err.message}"`)
    } else if (message) assert.match(err.message, message)
    return true
  }
}

function capture(expected: ExpectedError) {
  const matches = isHelmxError(...expected)
  let error: HelmxError
  return {
    check(err: unknown) {
      if (!matches(err)) return false
      error = err
      return true
    },
    get error() { return error },
  }
}

export function throwsCode(fn: () => unknown, ...expected: ExpectedError): HelmxError {
  const caught = capture(expected)
  assert.throws(fn, caught.check)
  return caught.error
}

export async function rejectsCode(
  fn: (() => Promise<unknown>) | Promise<unknown>, ...expected: ExpectedError
): Promise<HelmxError> {
  const caught = capture(expected)
  await assert.rejects(fn, caught.check)
  return caught.error
}
