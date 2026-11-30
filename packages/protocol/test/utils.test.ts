import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HelmxError,
  LOCAL_NODE_HOST_HINT,
  assertDirectoryOnEnv,
  assertProfileId,
  cwdNotFoundError,
  errorMessageOf,
  formatModelShortName,
  isJsonObject,
  isPlainObject,
  isRecord,
} from '../src/index.js'
import * as browserEntry from '../src/browser.js'

const TIMEOUT = { timeout: 60_000 } as const

test('protocol utils: browser and root entries expose identical canonical helper instances', TIMEOUT, () => {
  assert.equal(browserEntry.errorMessageOf, errorMessageOf)
  assert.equal(browserEntry.isRecord, isRecord)
  assert.equal(browserEntry.isJsonObject, isJsonObject)
  assert.equal(browserEntry.isPlainObject, isPlainObject)
  assert.equal(browserEntry.formatModelShortName, formatModelShortName)
  assert.equal(browserEntry.assertProfileId, assertProfileId)
  assert.equal(browserEntry.cwdNotFoundError, cwdNotFoundError)
  assert.equal(browserEntry.assertDirectoryOnEnv, assertDirectoryOnEnv)
})

test('errorMessageOf: extracts Error.message, stringifies primitives, and never throws on exotic objects', TIMEOUT, () => {
  assert.equal(errorMessageOf(new Error('boom')), 'boom')
  assert.equal(errorMessageOf(new Error('')), '')
  assert.equal(errorMessageOf(new TypeError('bad type')), 'bad type')
  assert.equal(errorMessageOf(new HelmxError('validation_error', 'invalid field', 400)), 'invalid field')

  assert.equal(errorMessageOf('plain-string'), 'plain-string')
  assert.equal(errorMessageOf(''), '')
  assert.equal(errorMessageOf(0), '0')
  assert.equal(errorMessageOf(42), '42')
  assert.equal(errorMessageOf(Number.NaN), 'NaN')
  assert.equal(errorMessageOf(false), 'false')
  assert.equal(errorMessageOf(null), 'null')
  assert.equal(errorMessageOf(undefined), 'undefined')
  assert.equal(errorMessageOf(Symbol('err')), 'Symbol(err)')
  assert.equal(errorMessageOf(12n), '12')
  assert.equal(errorMessageOf({ a: 1 }), '[object Object]')
  assert.equal(errorMessageOf(['a', 'b']), 'a,b')

  // Null-prototype and throwing-toString objects must never crash error handlers.
  const nullProto = Object.create(null) as Record<string, unknown>
  nullProto['code'] = 'x'
  assert.equal(errorMessageOf(nullProto), '[object Object]')

  const throwingToString = {
    toString(): string {
      throw new Error('toString failed')
    },
  }
  assert.equal(errorMessageOf(throwingToString), '[object Object]')
})

test('isRecord / isJsonObject vs isPlainObject: enforces loose vs strict prototype boundaries', TIMEOUT, () => {
  class CustomBox {
    value = 1
  }
  const plainObj = { a: 1 }
  const nullProtoObj = Object.create(null) as Record<string, unknown>
  const dateObj = new Date()
  const mapObj = new Map()
  const regexObj = /abc/
  const classInstance = new CustomBox()

  // True for all non-null non-array objects under isRecord / isJsonObject
  for (const val of [plainObj, nullProtoObj, dateObj, mapObj, regexObj, classInstance]) {
    assert.equal(isRecord(val), true)
    assert.equal(isJsonObject(val), true)
  }

  // Strictly plain-object check accepts only Object.prototype and null prototype
  assert.equal(isPlainObject(plainObj), true)
  assert.equal(isPlainObject(nullProtoObj), true)
  assert.equal(isPlainObject(dateObj), false)
  assert.equal(isPlainObject(mapObj), false)
  assert.equal(isPlainObject(regexObj), false)
  assert.equal(isPlainObject(classInstance), false)

  // False across all three guards for null, arrays, primitives, and functions
  for (const nonObj of [null, undefined, [], [1, 2], '', 'text', 0, 123, true, false, Symbol('x'), () => {}]) {
    assert.equal(isRecord(nonObj), false)
    assert.equal(isJsonObject(nonObj), false)
    assert.equal(isPlainObject(nonObj), false)
  }
})

test('formatModelShortName: keeps tier/<id>, strips provider/route segments, and handles edge inputs', TIMEOUT, () => {
  assert.equal(formatModelShortName(undefined), '')
  assert.equal(formatModelShortName(''), '')
  assert.equal(formatModelShortName('   '), '')

  assert.equal(formatModelShortName('tier/architect'), 'tier/architect')
  assert.equal(formatModelShortName('  tier/fast  '), 'tier/fast')
  assert.equal(formatModelShortName('tier/'), 'tier/')

  assert.equal(formatModelShortName('anthropic/claude-3-7-sonnet'), 'claude-3-7-sonnet')
  assert.equal(formatModelShortName('  openai/gpt-5  '), 'gpt-5')
  assert.equal(formatModelShortName('magpie/auto/glm-5.3'), 'glm-5.3')
  assert.equal(
    formatModelShortName('openrouter/accounts/fireworks/models/deepseek-r1-0528'),
    'deepseek-r1-0528',
  )
  assert.equal(formatModelShortName('plain-model'), 'plain-model')
  assert.equal(formatModelShortName('provider/'), 'provider/')
  assert.equal(formatModelShortName('/'), '/')
})

test('assertProfileId: guides tier/<id> mistakes to model parameter while preserving illegal profile id diagnostics', TIMEOUT, () => {
  assert.doesNotThrow(() => assertProfileId('assistant'))
  assert.doesNotThrow(() => assertProfileId('code-reviewer-2'))

  assert.throws(
    () => assertProfileId('tier/reviewer'),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'validation_error' &&
      err.status === 400 &&
      err.message.includes('tier/reviewer') &&
      err.message.includes('model') &&
      !err.message.toLowerCase().includes('illegal profile id') &&
      (err.details as { profileId?: string })?.profileId === 'tier/reviewer',
  )

  assert.throws(
    () => assertProfileId('tier/'),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'validation_error' &&
      err.status === 400 &&
      err.message.includes('illegal profile id:'),
  )

  for (const bad of ['', '../escape', 'UpperCase', 'bad_id']) {
    assert.throws(
      () => assertProfileId(bad),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'validation_error' &&
        err.status === 400 &&
        err.message.includes(`illegal profile id: ${bad}`),
    )
  }
})

test('cwdNotFoundError and assertDirectoryOnEnv: distinguish directory, symlink target, missing/file, permission, and transport errors', TIMEOUT, async () => {
  const localErr = cwdNotFoundError('local', '/missing/dir')
  assert.equal(localErr.code, 'cwd_not_found')
  assert.equal(localErr.status, 400)
  assert.deepEqual(localErr.details, { nodeId: 'local', cwd: '/missing/dir' })
  assert.ok(localErr.message.includes(LOCAL_NODE_HOST_HINT))

  const remoteErr = cwdNotFoundError('gpu-1', '/srv/missing', { detailField: 'sourceCwd' })
  assert.equal(remoteErr.code, 'cwd_not_found')
  assert.equal(remoteErr.status, 400)
  assert.deepEqual(remoteErr.details, { nodeId: 'gpu-1', sourceCwd: '/srv/missing' })
  assert.equal(remoteErr.message.includes(LOCAL_NODE_HOST_HINT), false)

  // Normal directory passes in a single fileInfo RPC (no canonicalPath call).
  let canonicalCalls = 0
  await assertDirectoryOnEnv(
    {
      fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }),
      canonicalPath: async () => {
        canonicalCalls += 1
        return { ok: true, value: '/real/dir' }
      },
    },
    'gpu-1',
    '/srv/repo',
    {},
  )
  assert.equal(canonicalCalls, 0)

  // Symlink pointing to directory passes via canonicalPath + fileInfo.
  await assertDirectoryOnEnv(
    {
      fileInfo: async (p) => ({ ok: true, value: { kind: p === '/srv/link' ? 'symlink' : 'directory' } }),
      canonicalPath: async () => ({ ok: true, value: '/srv/real' }),
    },
    'gpu-1',
    '/srv/link',
    {},
  )

  // Regular file and symlink-to-file fail with 400 cwd_not_found.
  await assert.rejects(
    () => assertDirectoryOnEnv({ fileInfo: async () => ({ ok: true, value: { kind: 'file' } }) }, 'local', '/tmp/afile', {}),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'cwd_not_found' &&
      err.status === 400 &&
      err.message.includes(LOCAL_NODE_HOST_HINT),
  )
  await assert.rejects(
    () =>
      assertDirectoryOnEnv(
        {
          fileInfo: async (p) => ({ ok: true, value: { kind: p === '/srv/link-file' ? 'symlink' : 'file' } }),
          canonicalPath: async () => ({ ok: true, value: '/srv/target.txt' }),
        },
        'gpu-1',
        '/srv/link-file',
        {},
      ),
    (err: unknown) => err instanceof HelmxError && err.code === 'cwd_not_found' && err.status === 400,
  )

  // Missing/not_directory -> 400 cwd_not_found; permission_denied -> 403; aborted -> 499; unknown -> 502.
  for (const code of ['not_found', 'not_directory'] as const) {
    await assert.rejects(
      () => assertDirectoryOnEnv({ fileInfo: async () => ({ ok: false, error: { code, message: code } }) }, 'local', '/nope', {}),
      (err: unknown) => err instanceof HelmxError && err.code === 'cwd_not_found' && err.status === 400,
    )
  }
  await assert.rejects(
    () =>
      assertDirectoryOnEnv(
        { fileInfo: async () => ({ ok: false, error: { code: 'permission_denied', message: 'EACCES' } }) },
        'gpu-1',
        '/secret/dir',
        {},
        { redact: (t) => t.replace('/secret', '/[REDACTED]') },
      ),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'permission_denied' &&
      err.status === 403 &&
      err.message.includes('/[REDACTED]/dir') &&
      !err.message.includes('/secret'),
  )
  await assert.rejects(
    () => assertDirectoryOnEnv({ fileInfo: async () => ({ ok: false, error: { code: 'aborted', message: 'cancelled' } }) }, 'local', '/x', {}),
    (err: unknown) => err instanceof HelmxError && err.code === 'aborted' && err.status === 499,
  )
  await assert.rejects(
    () => assertDirectoryOnEnv({ fileInfo: async () => ({ ok: false, error: { code: 'unknown', message: 'rpc failed' } }) }, 'gpu-1', '/x', {}),
    (err: unknown) => err instanceof HelmxError && err.code === 'cwd_check_failed' && err.status === 502,
  )
})
