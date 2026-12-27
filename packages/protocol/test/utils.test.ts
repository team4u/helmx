import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  LOCAL_NODE_HOST_HINT,
  assertDirectoryOnEnv,
  assertProfileId,
  cwdNotFoundError,
  errorMessageOf,
  formatModelShortName,
  isJsonObject,
  isPlainObject,
  isRecord,
  resolveConversationTiming,
  HelmxError,
} from '../src/index.js'
import * as browserEntry from '../src/browser.js'
import { assertHelmxError } from './helpers/assert.js'

test('protocol utils: browser/root parity, errorMessageOf, and object type guards', () => {
  for (const key of ['errorMessageOf', 'isRecord', 'isJsonObject', 'isPlainObject', 'formatModelShortName', 'assertProfileId', 'cwdNotFoundError', 'assertDirectoryOnEnv', 'resolveConversationTiming'] as const) {
    assert.equal(browserEntry[key], { errorMessageOf, isRecord, isJsonObject, isPlainObject, formatModelShortName, assertProfileId, cwdNotFoundError, assertDirectoryOnEnv, resolveConversationTiming }[key])
  }

  const projected = browserEntry.pickDefinedFields(
    { count: 0, flag: false, value: null, missing: undefined, extra: 1, ['__proto__']: 'data' },
    'count', 'flag', 'value', 'missing', '__proto__',
  )
  assert.deepEqual(projected, { count: 0, flag: false, value: null, ['__proto__']: 'data' })

  const nested = { a: undefined }
  const fields = browserEntry.omitUndefined({ ...projected, missing: undefined, nested })
  assert.deepEqual(fields, { ...projected, nested })
  assert.ok(fields.nested === nested && Object.getPrototypeOf(fields) === Object.prototype)

  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { code: 'x' })
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  const throwingToString = { toString(): string { throw new Error('toString failed') } }
  for (const [val, expected] of [
    [new Error('boom'), 'boom'], [new Error(''), ''], [new TypeError('bad type'), 'bad type'],
    [new HelmxError('validation_error', 'invalid field', 400), 'invalid field'],
    ['plain-string', 'plain-string'], ['', ''], [0, '0'], [42, '42'], [Number.NaN, 'NaN'],
    [false, 'false'], [null, 'null'], [undefined, 'undefined'], [Symbol('err'), 'Symbol(err)'],
    [12n, '12'], [{ a: 1 }, '[object Object]'], [['a', 'b'], 'a,b'], [nullProto, '[object Object]'],
    [throwingToString, '[object Object]'], [revoked.proxy, 'Unprintable error'],
  ] as const) {
    assert.equal(errorMessageOf(val), expected)
  }

  class CustomBox { value = 1 }
  const plainObj = { a: 1 }
  const nonPlainObjs = [new Date(), new Map(), /abc/, new CustomBox()]
  for (const val of [plainObj, nullProto, ...nonPlainObjs]) {
    assert.deepEqual([isRecord(val), isJsonObject(val)], [true, true])
  }
  assert.deepEqual([isPlainObject(plainObj), isPlainObject(nullProto)], [true, true])
  for (const val of nonPlainObjs) assert.equal(isPlainObject(val), false)
  for (const nonObj of [null, undefined, [], [1, 2], '', 'text', 0, 123, true, false, Symbol('x'), () => {}]) {
    assert.deepEqual([isRecord(nonObj), isJsonObject(nonObj), isPlainObject(nonObj)], [false, false, false])
  }
})

test('JSON comparison skips undefined fields but keeps own keys, array positions and falsy values', () => {
  for (const [a, b, same] of [
    [{ value: [0, null, false], extra: undefined }, { value: [0, null, false] }, true],
    [{ a: 1, b: 2 }, { b: 2, a: 1 }, true], [{ a: undefined }, { a: null }, false],
    [{ constructor: 1 }, { other: 1 }, false], [[1, 2], [2, 1], false], [new Array(1), [0], false],
  ] as const) {
    assert.equal(browserEntry.sameJsonValue(a, b), same)
    assert.equal(browserEntry.sameJsonValue(b, a), same)
  }
})

test('formatModelShortName & assertProfileId: formatting and profile ID diagnostics', () => {
  for (const [raw, expected] of [
    [undefined, ''], ['', ''], ['   ', ''], ['tier/architect', 'tier/architect'], ['  tier/fast  ', 'tier/fast'],
    ['tier/', 'tier/'], ['anthropic/claude-3-7-sonnet', 'claude-3-7-sonnet'], ['  openai/gpt-5  ', 'gpt-5'],
    ['magpie/auto/glm-5.3', 'glm-5.3'], ['openrouter/accounts/fireworks/models/deepseek-r1-0528', 'deepseek-r1-0528'],
    ['plain-model', 'plain-model'], ['provider/', 'provider/'], ['/', '/'], ['acp/claude/default', 'claude/default'],
    ['claude/default', 'claude/default'], ['acp/claude/DEFAULT', 'claude/DEFAULT'], ['  acp/claude/default  ', 'claude/default'],
    ['default', 'default'], ['/default', 'default'], ['acp//default', 'default'], ['tier/default', 'tier/default'],
  ] as const) {
    assert.equal(formatModelShortName(raw), expected)
  }

  assert.doesNotThrow(() => assertProfileId('assistant'))
  assert.doesNotThrow(() => assertProfileId('code-reviewer-2'))
  assertHelmxError(() => assertProfileId('tier/reviewer'), 'validation_error', {
    status: 400, match: 'tier/reviewer',
    check: (err) => {
      assert.ok(err.message.includes('model') && !err.message.toLowerCase().includes('illegal profile id'))
      assert.equal((err.details as { profileId?: string })?.profileId, 'tier/reviewer')
    },
  })
  for (const bad of ['tier/', '', '../escape', 'UpperCase', 'bad_id']) {
    assertHelmxError(() => assertProfileId(bad), 'validation_error', { status: 400, match: `illegal profile id: ${bad}` })
  }
})

test('cwdNotFoundError, assertDirectoryOnEnv, and resolveConversationTiming', async () => {
  const localErr = cwdNotFoundError('local', '/missing/dir')
  assert.deepEqual([localErr.code, localErr.status, localErr.details, localErr.message.includes(LOCAL_NODE_HOST_HINT)], ['cwd_not_found', 400, { nodeId: 'local', cwd: '/missing/dir' }, true])
  const remoteErr = cwdNotFoundError('gpu-1', '/srv/missing', { detailField: 'sourceCwd' })
  assert.deepEqual([remoteErr.code, remoteErr.status, remoteErr.details, remoteErr.message.includes(LOCAL_NODE_HOST_HINT)], ['cwd_not_found', 400, { nodeId: 'gpu-1', sourceCwd: '/srv/missing' }, false])

  let canonicalCalls = 0
  await assertDirectoryOnEnv(
    { fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }), canonicalPath: async () => { canonicalCalls += 1; return { ok: true, value: '/real/dir' } } },
    'gpu-1', '/srv/repo', {},
  )
  assert.equal(canonicalCalls, 0)

  await assertDirectoryOnEnv(
    { fileInfo: async (p) => ({ ok: true, value: { kind: p === '/srv/link' ? 'symlink' : 'directory' } }), canonicalPath: async () => ({ ok: true, value: '/srv/real' }) },
    'gpu-1', '/srv/link', {},
  )

  const checkReject = async (run: () => Promise<unknown>, code: string, status: number, extra?: (err: HelmxError) => void) => {
    await assert.rejects(run, (err: unknown) => {
      assert.ok(err instanceof HelmxError && err.code === code && err.status === status)
      extra?.(err)
      return true
    })
  }
  await checkReject(() => assertDirectoryOnEnv({ fileInfo: async () => ({ ok: true, value: { kind: 'file' } }) }, 'local', '/tmp/afile', {}), 'cwd_not_found', 400, (e) => assert.ok(e.message.includes(LOCAL_NODE_HOST_HINT)))
  await checkReject(
    () => assertDirectoryOnEnv({ fileInfo: async (p) => ({ ok: true, value: { kind: p === '/srv/link-file' ? 'symlink' : 'file' } }), canonicalPath: async () => ({ ok: true, value: '/srv/target.txt' }) }, 'gpu-1', '/srv/link-file', {}),
    'cwd_not_found', 400,
  )
  for (const [rpcCode, errCode, status] of [
    ['not_found', 'cwd_not_found', 400], ['not_directory', 'cwd_not_found', 400],
    ['aborted', 'aborted', 499], ['unknown', 'cwd_check_failed', 502],
  ] as const) {
    await checkReject(() => assertDirectoryOnEnv({ fileInfo: async () => ({ ok: false, error: { code: rpcCode, message: rpcCode } }) }, 'local', '/x', {}), errCode, status)
  }
  await checkReject(
    () => assertDirectoryOnEnv({ fileInfo: async () => ({ ok: false, error: { code: 'permission_denied', message: 'EACCES' } }) }, 'gpu-1', '/secret/dir', {}, { redact: (t) => t.replace('/secret', '/[REDACTED]') }),
    'permission_denied', 403, (e) => assert.ok(e.message.includes('/[REDACTED]/dir') && !e.message.includes('/secret')),
  )

  for (const [input, now, expected] of [
    [{ status: 'idle', runDurationMs: 1250 }, 5000, { settledRunMs: 1250, totalRunMs: 1250, isRunning: false, isBlocked: false }],
    [{ status: 'idle', runDurationMs: 0, runStartedAt: 1000 }, 5000, { settledRunMs: 0, isRunning: false, isBlocked: false }],
    [{ status: 'working', runDurationMs: 2000, runStartedAt: 3000 }, 5500, { settledRunMs: 2000, currentRunMs: 2500, totalRunMs: 4500, isRunning: true, isBlocked: false }],
    [{ status: 'blocked', runDurationMs: 1000, runStartedAt: 2000, pendingAskSince: 3500, pendingAskCount: 1 }, 6000, { settledRunMs: 1000, currentRunMs: 4000, totalRunMs: 5000, waitingMs: 2500, isRunning: true, isBlocked: true }],
    [{ status: 'working', runDurationMs: 500, runStartedAt: 2000 }, undefined, { settledRunMs: 500, totalRunMs: 500, isRunning: true, isBlocked: false }],
  ] as const) {
    assert.deepEqual(resolveConversationTiming(input, now), expected)
  }
})
