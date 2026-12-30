import assert from 'node:assert/strict'
import { HelmxError, type ConversationSummary } from '../../src/index.js'

export function assertHelmxError(
  fn: () => unknown,
  code: string,
  opts?: { status?: number; match?: string | RegExp; notInclude?: string[]; check?: (err: HelmxError) => void },
  msg?: string,
): void {
  assert.throws(
    fn,
    (err: unknown) => {
      assert.ok(err instanceof HelmxError, `${msg ?? 'expected HelmxError'}, got ${String(err)}`)
      assert.equal(err.code, code, msg)
      if (opts?.status !== undefined) assert.equal(err.status, opts.status, msg)
      if (typeof opts?.match === 'string') assert.ok(err.message.includes(opts.match), `expected "${opts.match}" in "${err.message}"`)
      else if (opts?.match) assert.match(err.message, opts.match)
      for (const forbidden of opts?.notInclude ?? []) {
        assert.ok(!err.message.includes(forbidden), `error message leaked "${forbidden}": ${err.message}`)
      }
      opts?.check?.(err)
      return true
    },
    msg,
  )
}

export function defProp<T extends object>(target: T, key: PropertyKey, desc: PropertyDescriptor): T {
  return Object.defineProperty(target, key, desc)
}

export function makeSummary(over: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 7, title: 'conv-7', profileId: 'assistant', tags: ['alpha'], cwd: '/root/code/helm',
    model: 'provider/model', thinkingLevel: 'high', status: 'working', stateChangeSeq: 3,
    completionSeq: 2, unread: false, pinned: true, pendingAskCount: 1, createdAt: 1_000, touchedAt: 1_500, updatedAt: 2_000,
    ...over,
  }
}
