import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import {
  isLexicallyOutsideDir,
  isOutsideBase,
  nativeRealpathSync,
  resolveNearestRealpathSync,
} from '../src/index.js'

describe('env-io realpath containment primitives', () => {
  test('isOutsideBase and isLexicallyOutsideDir enforce strict component boundaries', () => {
    assert.equal(isOutsideBase('/a/b', '/a/b'), false)
    assert.equal(isOutsideBase('/a/b', '/a/b/c'), false)
    assert.equal(isOutsideBase('/a/b', '/a/bc'), true)
    assert.equal(isOutsideBase('/a/b', '/a'), true)

    assert.equal(isLexicallyOutsideDir('/var/app', '/private/var/app', './sub/file.ts', '/var/app/sub/file.ts'), false)
    assert.equal(isLexicallyOutsideDir('/var/app', '/private/var/app', '../evil.ts', '/var/evil.ts'), true)
    assert.equal(isLexicallyOutsideDir('/var/app', '/private/var/app', '/private/var/app/x.ts', '/private/var/app/x.ts'), false)
  })

  test('resolveNearestRealpathSync resolves missing descendants and detects dangling symlinks & loops', async (t) => {
    const dir = await makeTempDir('helmx-containment-')
    t.onTestFinished(() => cleanupDir(dir))

    const realDir = nativeRealpathSync(dir)
    const nested = join(dir, 'a', 'b', 'c.txt')
    const resolved = resolveNearestRealpathSync(nested)
    assert.equal(resolved.kind, 'ok')
    if (resolved.kind === 'ok') {
      assert.equal(resolved.real, join(realDir, 'a', 'b', 'c.txt'))
      assert.equal(resolved.existingAncestor, realDir)
      assert.deepEqual(resolved.trailing, ['a', 'b', 'c.txt'])
    }

    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'ok.txt'), 'hi')
    const okFile = resolveNearestRealpathSync(join(dir, 'sub', 'ok.txt'))
    assert.equal(okFile.kind, 'ok')
    if (okFile.kind === 'ok') assert.equal(okFile.trailing.length, 0)

    if (process.platform !== 'win32') {
      const dangling = join(dir, 'dangling-link')
      symlinkSync(join(dir, 'does-not-exist'), dangling)
      assert.deepEqual(resolveNearestRealpathSync(dangling), { kind: 'dangling-symlink' })

      const loopA = join(dir, 'loop-a')
      const loopB = join(dir, 'loop-b')
      symlinkSync(loopB, loopA)
      symlinkSync(loopA, loopB)
      assert.deepEqual(resolveNearestRealpathSync(loopA), { kind: 'symlink-loop' })
    }
  })
})
