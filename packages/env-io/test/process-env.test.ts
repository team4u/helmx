import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { deleteEnvEntry, findEnvKey, getEnvEntry, prependEnvPath, setEnvEntry } from '../src/index.js'

describe('process-env: cross-platform env variable casing primitives', () => {
  it('win32: preserves existing Path casing on prependEnvPath without creating a conflicting PATH key', () => {
    const env: Record<string, string> = { Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs', TEMP: 'C:\\Temp' }
    prependEnvPath(env, 'C:\\Users\\me\\.helmx\\bin', 'win32')
    assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'), ['Path'])
    assert.equal(env['Path'], 'C:\\Users\\me\\.helmx\\bin;C:\\Windows\\System32;C:\\Program Files\\nodejs')
    assert.equal(env['PATH'], undefined)
    assert.equal(env['TEMP'], 'C:\\Temp')
  })

  it('win32: collapses multiple case variants or creates PATH when missing on prependEnvPath', () => {
    const collided: Record<string, string> = { Path: 'C:\\Windows\\System32', PATH: 'D:\\Custom\\bin' }
    prependEnvPath(collided, 'C:\\helmx\\bin', 'win32')
    assert.deepEqual(Object.keys(collided).filter((k) => k.toUpperCase() === 'PATH'), ['PATH'])
    assert.equal(collided['PATH'], 'C:\\helmx\\bin;D:\\Custom\\bin')
    assert.equal(collided['Path'], undefined)

    const empty: Record<string, string> = {}
    prependEnvPath(empty, 'C:\\helmx\\bin', 'win32')
    assert.deepEqual(empty, { PATH: 'C:\\helmx\\bin' })
  })

  it('win32: setEnvEntry / getEnvEntry / findEnvKey / deleteEnvEntry operate case-insensitively', () => {
    const env: Record<string, string> = { Path: 'C:\\Win', helmx_token: 'old' }
    assert.deepEqual([findEnvKey(env, 'PATH', 'win32'), getEnvEntry(env, 'PATH', 'win32')], ['Path', 'C:\\Win'])
    setEnvEntry(env, 'PATH', 'D:\\Override', 'win32')
    assert.deepEqual([Object.keys(env), env['PATH'], env['Path']], [['helmx_token', 'PATH'], 'D:\\Override', undefined])
    deleteEnvEntry(env, 'HELMX_TOKEN', 'win32')
    assert.equal('helmx_token' in env, false)
  })

  it('linux: Path and PATH stay distinct and separator is colon', () => {
    const env: Record<string, string> = { Path: '/not-system-path', PATH: '/usr/bin:/bin' }
    prependEnvPath(env, '/home/me/.helmx/bin', 'linux')
    assert.deepEqual([env['PATH'], env['Path']], ['/home/me/.helmx/bin:/usr/bin:/bin', '/not-system-path'])
    setEnvEntry(env, 'path', '/lowercase', 'linux')
    assert.deepEqual([env['PATH'], env['Path'], env['path']], ['/home/me/.helmx/bin:/usr/bin:/bin', '/not-system-path', '/lowercase'])
    assert.deepEqual([getEnvEntry(env, 'PATH', 'linux'), findEnvKey(env, 'nonexistent', 'linux')], ['/home/me/.helmx/bin:/usr/bin:/bin', undefined])
    deleteEnvEntry(env, 'Path', 'linux')
    assert.deepEqual(['Path' in env, env['PATH']], [false, '/home/me/.helmx/bin:/usr/bin:/bin'])
  })
})
