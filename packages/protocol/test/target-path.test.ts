import { posix, win32 } from 'node:path'
import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import {
  computeCrossOsPosixRelative,
  stripNonRootTrailingSep,
  isAbsoluteTargetPath,
  normalizeTargetPath,
  pathRulesForShape,
  targetPathShape,
  targetPlatformOf,
} from '../src/index.js'

const posixRules = pathRulesForShape('posix')
const win32Rules = pathRulesForShape('win32')

function corpus(): string[] {
  const seps = ['/', '\\', '//', '\\\\', '/\\']
  const names = ['', '.', '..', 'a', 'ab', 'a.b', '.h', 'C:', 'C:a', 'AB:', 'z:', 'C:..']
  const out = new Set<string>([
    '', '.', '..', '/', '//', '///', '////', 'C:', 'C:/', 'C:\\', 'C:a', 'C:\\a',
    '\\\\srv\\share', '\\\\srv\\share\\', '\\\\srv\\share\\a', '\\\\srv\\share\\a\\b\\',
    '\\\\srv\\share\\..\\a', 'C:\\a\\..\\..\\b', 'a\\..\\', 'a/..', 'a/../', '.\\a',
    '//a', '//a/b', '///a', '/a/b//c', 'a/b//c', '/ab//', '//ab',
    'x\\C:\\..', 'x\\C:b\\..', 'x\\C:\\..\\y', 'C:x\\..', 'C:x\\..\\..', 'x\\..\\C:a\\..',
    'AB:/..', 'AB:\\..', 'AB:\\..\\', 'a\\AB:', 'a\\z:', 'a\\C:b', 'a\\C:..\\b', '.\\C:a',
    'C:b\\a', 'a\\b\\C:x', 'a\\C:\\b', 'b\\a\\C:', '.\\C:\\a', '\\a\\b', '\\a', '\\',
  ])
  for (const a of [...seps, ...names]) {
    out.add(a)
    for (const s of seps) for (const b of names) out.add(`${a}${s}${b}`)
  }
  return [...out]
}

describe('pathRulesForShape lexical rules aligned with node:path', () => {
  it('normalize / dirname / basename / join agree with node:path on the full corpus and targeted spot checks', () => {
    for (const p of corpus()) {
      assert.equal(posixRules.normalize(p), posix.normalize(p), `posix.normalize(${JSON.stringify(p)})`)
      assert.equal(posixRules.dirname(p), posix.dirname(p), `posix.dirname(${JSON.stringify(p)})`)
      assert.equal(posixRules.basename(p), posix.basename(p), `posix.basename(${JSON.stringify(p)})`)
      assert.equal(win32Rules.normalize(p), win32.normalize(p), `win32.normalize(${JSON.stringify(p)})`)
      assert.equal(win32Rules.dirname(p), win32.dirname(p), `win32.dirname(${JSON.stringify(p)})`)
      assert.equal(win32Rules.basename(p), win32.basename(p), `win32.basename(${JSON.stringify(p)})`)
    }
    const tokens = ['', 'a', '/a', 'C:\\a', 'C:', '\\\\srv\\share', '..', '.', 'b', '\\b', 'C:/a', 'a/', 'D:\\x', 'AB:']
    for (const a of tokens) {
      for (const b of tokens) {
        for (const c of ['', 'c']) {
          assert.equal(posixRules.join(a, b, c), posix.join(a, b, c))
          assert.equal(win32Rules.join(a, b, c), win32.join(a, b, c))
        }
      }
    }
    assert.deepEqual([pathRulesForShape(undefined), pathRulesForShape('win32')], [posixRules, win32Rules])
    assert.deepEqual(
      [
        win32Rules.normalize('C:/a/b'), win32Rules.normalize('C:'), win32Rules.normalize('\\\\srv\\share'),
        win32Rules.dirname('\\\\srv\\share\\a'), win32Rules.basename('C:'), posixRules.dirname('//a'),
        posixRules.normalize('a//b'), posixRules.normalize('a/../'), posixRules.basename('/a/b/'),
        posixRules.join('a', '/b'), targetPathShape('C:/x'), targetPathShape('/x'), isAbsoluteTargetPath('C:relative'),
      ],
      ['C:\\a\\b', 'C:.', '\\\\srv\\share\\', '\\\\srv\\share\\', '', '//', 'a/b', './', 'b', 'a/b', 'win32', 'posix', false],
    )
  })
})

describe('normalizeTargetPath & targetPlatformOf', () => {
  it('normalizes win32 native, UNC, WSL /mnt/<drive>, Git Bash /<drive>, and posix paths deterministically', () => {
    const okCases: Array<[string, 'win32' | 'posix', string, string]> = [
      // win32 native
      ['C:\\a\\b', 'win32', 'C:\\a\\b', 'win32'], ['C:/a\\b/./c', 'win32', 'C:\\a\\b\\c', 'win32'],
      ['c:\\x', 'win32', 'C:\\x', 'win32'], ['c:/x', 'win32', 'C:\\x', 'win32'],
      ['C:/', 'win32', 'C:\\', 'win32'], ['C:\\', 'win32', 'C:\\', 'win32'], ['C:/a/b/', 'win32', 'C:\\a\\b\\', 'win32'],
      ['\\\\Srv\\Share\\x', 'win32', '\\\\Srv\\Share\\x', 'win32'], ['\\\\srv\\share\\..\\a', 'win32', '\\\\srv\\share\\a', 'win32'],
      ['a/b/./c', 'win32', 'a\\b\\c', 'win32'], ['', 'win32', '.', 'win32'], ['..', 'win32', '..', 'win32'],
      ['c:relative/./x', 'win32', 'C:relative\\x', 'win32'], ['C:', 'win32', 'C:.', 'win32'],
      // win32 UNC view (//)
      ['//srv/share/x', 'win32', '\\\\srv\\share\\x', 'unc'], ['//srv/share', 'win32', '\\\\srv\\share\\', 'unc'],
      ['//c/x', 'win32', '\\\\c\\x\\', 'unc'], ['//mnt/c/x', 'win32', '\\\\mnt\\c\\x', 'unc'], ['//server', 'win32', '\\server', 'unc'],
      // win32 WSL mount view
      ['///mnt/c/x', 'win32', 'C:\\x', 'wsl-mount'], ['/mnt/c/Users/alice/p', 'win32', 'C:\\Users\\alice\\p', 'wsl-mount'],
      ['/mnt/z/tmp', 'win32', 'Z:\\tmp', 'wsl-mount'], ['/mnt/C/x', 'win32', 'C:\\x', 'wsl-mount'],
      ['/mnt/c', 'win32', 'C:\\', 'wsl-mount'], ['/mnt/c/', 'win32', 'C:\\', 'wsl-mount'],
      ['/mnt/c//x//', 'win32', 'C:\\x\\', 'wsl-mount'], ['/mnt/c/./x/../y', 'win32', 'C:\\y', 'wsl-mount'],
      ['/mnt/c/Users/x/', 'win32', 'C:\\Users\\x\\', 'wsl-mount'], ['/mnt/c/../../mnt/d/x', 'win32', 'D:\\x', 'wsl-mount'],
      // win32 /<drive> view
      ['/c', 'win32', 'C:\\', 'drive'], ['/c/', 'win32', 'C:\\', 'drive'], ['/c/Users/x', 'win32', 'C:\\Users\\x', 'drive'],
      ['/C/x', 'win32', 'C:\\x', 'drive'], ['/q', 'win32', 'Q:\\', 'drive'],
      // posix target kept as-is
      ['/mnt/c/Users/x', 'posix', '/mnt/c/Users/x', 'posix'], ['/c/x', 'posix', '/c/x', 'posix'],
      ['/home/user', 'posix', '/home/user', 'posix'], ['/a/../..', 'posix', '/', 'posix'],
      ['/a/b/', 'posix', '/a/b/', 'posix'], ['', 'posix', '.', 'posix'],
      ['//srv/share/x', 'posix', '/srv/share/x', 'posix'], ['C:\\x', 'posix', 'C:\\x', 'posix'],
    ]
    for (const [input, target, path, view] of okCases) {
      assert.deepEqual(normalizeTargetPath(input, target), { ok: true, path, view }, `${target}:${input}`)
    }

    // Multiple spellings converge to C:\x
    for (const p of ['/c/x', '/C/x', '/mnt/c/x', '/mnt/C/x', 'c:/x', 'C:/x', 'C:\\x', 'c:\\x']) {
      const r = normalizeTargetPath(p, 'win32')
      assert.ok(r.ok && r.path === 'C:\\x', `expected convergence to C:\\x: ${p}`)
    }

    // Drive-less POSIX roots & escaped drive roots fail explicitly on win32
    for (const p of ['/', '/home/user', '/tmp', '/var/log', '/usr', '/mnt', '/mnt/', '/mnt/c/..', '/mnt/cd/x', '/mnt/wslg/x', '/mnt/一/x', '/MNT/c/x', '/c/..', '/c/a/../..', '/mnt/c\\a', '/c\\a']) {
      const r = normalizeTargetPath(p, 'win32')
      assert.equal(r.ok, false, `expected rejection: ${p}`)
      if (!r.ok) assert.ok(r.code === 'unmappable_posix_root' && r.reason.includes(p))
    }

    assert.deepEqual(
      [targetPlatformOf('win32'), targetPlatformOf('linux'), targetPlatformOf('darwin'), targetPlatformOf('')],
      ['win32', 'posix', 'posix', 'posix'],
    )
  })
})

describe('normalized directory identity on the target node', () => {
  it('preserves drive, UNC and POSIX roots when removing trailing separators', () => {
    assert.equal(stripNonRootTrailingSep('/', 'posix'), '/')
    assert.equal(stripNonRootTrailingSep('/data\\/', 'posix'), '/data\\')
    assert.equal(stripNonRootTrailingSep('c:/', 'win32'), 'C:\\')
    assert.equal(stripNonRootTrailingSep('\\\\srv\\share', 'win32'), '\\\\srv\\share\\')
    assert.equal(stripNonRootTrailingSep('D:\\work\\', 'win32'), 'D:\\work')
  })

  it('distinguishes equality, descendants and paths outside the root without folding the returned case', () => {
    assert.equal(computeCrossOsPosixRelative('/data/', '/data/./', 'posix'), '')
    assert.equal(computeCrossOsPosixRelative('/', '/data/a', 'posix'), 'data/a')
    assert.equal(computeCrossOsPosixRelative('/data', '/Data/a', 'posix'), undefined)
    assert.equal(computeCrossOsPosixRelative('/data', '/data/../data2', 'posix'), undefined)
    assert.equal(computeCrossOsPosixRelative('D:/Root', 'd:\\root\\Docs\\A.md', 'win32'), 'Docs/A.md')
    assert.equal(computeCrossOsPosixRelative('D:/Root', 'D:/Root2', 'win32'), undefined)
    assert.equal(computeCrossOsPosixRelative('D:/', 'C:/Root', 'win32'), undefined)
    assert.equal(computeCrossOsPosixRelative('\\\\srv\\share', '\\\\SRV\\Share\\A', 'win32'), 'A')
    assert.equal(computeCrossOsPosixRelative('\\\\srv\\share', '\\\\srv\\other\\A', 'win32'), undefined)
  })
})
