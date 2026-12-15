import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { HelmxError } from '@helmx/protocol'
import {
  normalizeCwdForPlatform,
  normalizeSessionCwd,
  resolveTargetPlatform,
  trustedPlatformFromEnvFabric,
} from '../src/runtime/target-cwd.js'

const localPlat = process.platform === 'win32' ? 'win32' : 'posix'

describe('runtime/target-cwd: platform resolution and cwd normalization', () => {
  it('resolveTargetPlatform & trustedPlatformFromEnvFabric handle local, injected Hub, remote, and unknown platforms', () => {
    for (const id of ['local', undefined, '']) assert.equal(resolveTargetPlatform(id), localPlat)
    assert.equal(resolveTargetPlatform('local', () => 'linux'), 'posix')

    const src = (id: string) => (id === 'win-node' ? 'win32' : id === 'mac-node' ? 'darwin' : id === 'silent' ? '' : undefined)
    assert.equal(resolveTargetPlatform('win-node', src), 'win32')
    assert.equal(resolveTargetPlatform('mac-node', src), 'posix')
    assert.equal(resolveTargetPlatform('silent', src), undefined)
    assert.equal(resolveTargetPlatform('unknown-node', src), undefined)
    assert.equal(resolveTargetPlatform('any-remote'), undefined)

    const s1 = trustedPlatformFromEnvFabric({ nodePlatformOf: (id: string) => (id === 'win-node' ? 'win32' : id === 'empty' ? '' : undefined) } as never)
    assert.equal(s1('local'), process.platform)
    assert.equal(s1('win-node'), 'win32')
    assert.equal(s1('empty'), undefined)
    assert.equal(s1('offline-node'), undefined)

    const s2 = trustedPlatformFromEnvFabric({ registry: { get: () => undefined }, hubPlatform: () => 'linux' } as never)
    assert.equal(s2('local'), 'linux')
    assert.equal(s2('remote'), undefined)

    const s3 = trustedPlatformFromEnvFabric(undefined)
    assert.equal(s3('local'), process.platform)
    assert.equal(s3('remote'), undefined)
  })

  it('normalizeCwdForPlatform & normalizeSessionCwd reject relative/unmappable paths and normalize per platform', () => {
    for (const bad of ['relative/ws', './here', '..', 'C:relative', 'c:']) {
      for (const plat of ['posix', 'win32'] as const) {
        assert.throws(() => normalizeCwdForPlatform(bad, plat, 'test'), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')
      }
    }
    assert.throws(() => normalizeSessionCwd('rel', { nodeId: 'unknown-node', entry: 'test' }), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')

    for (const [input, plat, expected] of [
      ['/mnt/c/work', undefined, '/mnt/c/work'],
      ['C:\\work\\x', undefined, 'C:\\work\\x'],
      ['/mnt/c/work/x', 'win32', 'C:\\work\\x'],
      ['/d/ws', 'win32', 'D:\\ws'],
      ['//server/share/ws', 'win32', '\\\\server\\share\\ws'],
      ['/mnt/c/work/x/', 'posix', '/mnt/c/work/x/'],
      ['/a//b/./c', 'posix', '/a/b/c'],
    ] as const) {
      assert.equal(normalizeCwdForPlatform(input, plat, 'test'), expected)
    }

    for (const bad of ['/home/user', '/tmp', '/', '/mnt/cdrom', '/mnt']) {
      assert.throws(() => normalizeCwdForPlatform(bad, 'win32', 'test'), (e: unknown) => e instanceof HelmxError && e.code === 'unmappable_posix_root')
    }

    const source = (id: string) => (id === 'win-node' ? 'win32' : undefined)
    assert.equal(normalizeSessionCwd('/mnt/c/work', { nodeId: 'win-node', trustedPlatform: source, entry: 'test' }), 'C:\\work')
    assert.equal(normalizeSessionCwd('/mnt/c/work', { nodeId: 'unknown-node', trustedPlatform: source, entry: 'test' }), '/mnt/c/work')
    assert.equal(
      normalizeSessionCwd('/a/b/../c', { nodeId: 'local', trustedPlatform: source, entry: 'test' }),
      localPlat === 'win32' ? normalizeCwdForPlatform('/a/b/../c', 'win32', 'test') : '/a/c',
    )
  })
})
