import { describe, it, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTempDir } from '@helmx/test-kit/node'
import {
  isLexicallyOutsideDir, isOutsideBase, nativeRealpathSync, resolveNearestRealpathSync,
  scanPathUsage, validatePosixScanPath, type PathUsageIo,
} from '../src/index.js'
import { errnoError, isPosix } from './helpers/fs-fixtures.js'

interface Fixture {
  pids: Record<string, { cwd?: string | Error; fds?: Record<string, string | Error> | Error; comm?: string | Error; gone?: boolean; uid?: number }>
}

const err = (code: string, message = code) => errnoError(code, message)

function makeIo(fixture: Fixture, realpaths: Record<string, string> = {}, statUid = 1000): PathUsageIo {
  const unwrap = (v: string | Error | undefined, missing = 'ENOENT'): string => {
    if (v === undefined) throw err(missing)
    if (v instanceof Error) throw v
    return v
  }
  return {
    async readlink(p) {
      const cwdM = /^\/proc\/(\d+)\/cwd$/.exec(p)
      if (cwdM) return unwrap(fixture.pids[cwdM[1]!]?.cwd)
      const fdM = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(p)
      if (fdM) {
        const fds = fixture.pids[fdM[1]!]?.fds
        if (fds instanceof Error) throw fds
        return unwrap(fds?.[fdM[2]!])
      }
      throw err('ENOENT')
    },
    async readdir(p) {
      if (p === '/proc') return Object.keys(fixture.pids)
      const m = /^\/proc\/(\d+)\/fd$/.exec(p)
      const pid = m ? fixture.pids[m[1]!] : undefined
      if (!pid) throw err('ENOENT')
      if (pid.fds instanceof Error) throw pid.fds
      if (pid.fds === undefined) throw err('EACCES', 'permission denied')
      return Object.keys(pid.fds)
    },
    async stat(p) {
      const m = /^\/proc\/(\d+)$/.exec(p)
      const pid = m ? fixture.pids[m[1]!] : undefined
      if (!pid || pid.gone === true) throw err('ENOENT')
      return { uid: pid.uid ?? statUid }
    },
    async readFile(p) {
      const m = /^\/proc\/(\d+)\/comm$/.exec(p)
      if (!m) throw err('ENOENT')
      return unwrap(fixture.pids[m[1]!]?.comm, 'EACCES')
    },
    async realpath(p) { return unwrap(realpaths[p]) },
  }
}

type TestScanOpts = Omit<NonNullable<Parameters<typeof scanPathUsage>[1]>, 'platform'> & { platform?: string }

async function scanOk(target: string, opts: TestScanOpts) {
  const r = await scanPathUsage(target, { platform: 'linux', ...opts })
  assert.equal(r.ok, true, !r.ok ? `expected ok, got ${r.error.code}: ${r.error.message}` : undefined)
  if (!r.ok) throw new Error('unreachable')
  return r.value
}

async function scanErr(target: string, opts: TestScanOpts) {
  const r = await scanPathUsage(target, { platform: 'linux', ...opts })
  assert.equal(r.ok, false)
  if (r.ok) throw new Error('unreachable')
  return r.error
}

describe('validatePosixScanPath', () => {
  it('rejects relative paths, NUL, empty, dot segments, double slashes, and >4096 chars; normalizes trailing slash', () => {
    assert.equal(validatePosixScanPath('/a/b').ok, true)
    assert.deepEqual(validatePosixScanPath('/a/b/'), { ok: true, value: '/a/b' })
    assert.equal(validatePosixScanPath('/').ok, true)
    for (const bad of ['', 'a/b', './x', '/a/../b', '/a/./b', '/a//b', '/a\0b', `/${'x'.repeat(4097)}`]) {
      assert.equal(validatePosixScanPath(bad).ok, false, `should reject ${JSON.stringify(bad)}`)
    }
  })
})

describe('scanPathUsage (injected io)', () => {
  it('matches cwd/fd hits, reads comm, and deduplicates multiple refs per PID with cwd taking precedence', async () => {
    const io = makeIo({
      pids: {
        '10': { cwd: '/wt/sub', fds: {}, comm: 'worker\n' },
        '11': { cwd: '/elsewhere', fds: { '3': '/wt/a.txt', '4': '/wt/sub/dir' }, comm: 'editor\n' },
        '12': { cwd: '/wt', fds: { '5': '/wt/a.txt' }, comm: 'shell\n' },
        '13': { cwd: '/other', fds: { '3': 'socket:[1]', '4': 'pipe:[2]' }, comm: 'daemon\n' },
      },
    })
    const v = await scanOk('/wt', { io })
    assert.deepEqual([v.complete, v.matchedTotal], [true, 3])
    assert.deepEqual(v.processes.map((p) => `${p.pid}:${p.source}:${p.path}`), ['10:cwd:/wt/sub', '11:fd:/wt/a.txt', '12:cwd:/wt'])
    assert.ok(v.processes.some((p) => p.pid === 10 && p.name === 'worker' && p.path === '/wt/sub'))
  })

  it('enforces component boundaries, strips " (deleted)", resolves target symlink realpath, and ignores exit races', async () => {
    const boundary = await scanOk('/a', { io: makeIo({ pids: { '20': { cwd: '/ab' }, '21': { cwd: '/ax' }, '22': { cwd: '/a', fds: {} }, '23': { fds: { '5': '/a-deep/file' } } } }) })
    assert.deepEqual([boundary.matchedTotal, boundary.processes[0]!.pid], [1, 22])

    const del = await scanOk('/wt', { io: makeIo({ pids: { '30': { cwd: '/wt/gone (deleted)', fds: {} }, '31': { cwd: '/wt (deleted)', fds: {} } } }) })
    assert.equal(del.matchedTotal, 2)
    assert.ok(del.processes.every((p) => p.path.includes('(deleted)')))

    const link = await scanOk('/link', { io: makeIo({ pids: { '40': { cwd: '/real/inner', fds: {} } } }, { '/link': '/real' }) })
    assert.deepEqual([link.matchedTotal, link.path], [1, '/link'])

    const race = await scanOk('/wt', { io: makeIo({ pids: { '50': { cwd: err('ENOENT'), fds: {} }, '51': { cwd: err('ESRCH'), fds: err('ESRCH') } } }) })
    assert.deepEqual([race.matchedTotal, race.complete, race.diagnostics], [0, true, []])

    const noComm = await scanOk('/wt', { io: makeIo({ pids: { '80': { cwd: '/wt', fds: {}, comm: err('EACCES') } } }) })
    assert.deepEqual([noComm.matchedTotal, noComm.processes[0]!.name, noComm.complete], [1, undefined, true])
  })

  it('classifies EACCES/EPERM vs EIO across cwd, fd, stat, and deduplicates per-PID denials', async () => {
    const denied = await scanOk('/wt', { io: makeIo({ pids: { '60': { cwd: err('EACCES', 'denied'), uid: 0 }, '61': { cwd: '/safe', fds: {} }, '62': { cwd: '/safe', fds: undefined, uid: 1000 } } }) })
    assert.deepEqual([denied.complete, denied.unobservable, denied.matchedTotal], [true, 2, 0])
    assert.ok(denied.diagnostics.some((d) => d.includes('pid 60') && d.includes('uid 0') && d.includes('EACCES') && d.includes('unobservable')))
    assert.ok(denied.diagnostics.some((d) => d.includes('pid 62') && d.includes('uid 1000') && d.includes('fd') && d.includes('unobservable')))

    const eio = await scanOk('/wt', { io: makeIo({ pids: { '66': { cwd: err('EIO', 'io error') } } }) })
    assert.deepEqual([eio.complete, eio.unobservable], [false, 0])
    assert.ok(eio.diagnostics.some((d) => d.includes('pid 66') && d.includes('EIO') && d.includes('unknown')))

    const baseStat = makeIo({ pids: { '67': { cwd: err('EACCES', 'denied') } } })
    const sAcc = await scanOk('/wt', { io: { ...baseStat, stat: async () => { throw err('EACCES', 'stat denied') } } })
    assert.deepEqual([sAcc.complete, sAcc.unobservable], [true, 1])
    assert.ok(sAcc.diagnostics.some((d) => d.includes('pid 67') && d.includes('EACCES')))
    const sEio = await scanOk('/wt', { io: { ...baseStat, stat: async () => { throw err('EIO', 'stat io') } } })
    assert.deepEqual([sEio.complete, sEio.unobservable], [false, 0])

    const mixed = await scanOk('/wt', { io: makeIo({ pids: { '67': { cwd: '/wt/sub', fds: {}, comm: 'worker\n', uid: 1000 }, '68': { cwd: err('EACCES', 'denied'), uid: 0 } } }) })
    assert.deepEqual([mixed.complete, mixed.unobservable, mixed.matchedTotal, mixed.processes[0]!.pid], [true, 1, 1, 67])

    const dedup = await scanOk('/wt', { io: makeIo({ pids: { '70': { cwd: err('EPERM'), fds: undefined, uid: 0 } } }) })
    assert.deepEqual([dedup.complete, dedup.unobservable, dedup.diagnostics.filter((d) => d.includes('pid 70')).length], [true, 1, 1])

    for (const code of ['EACCES', 'EPERM', 'EIO']) {
      const v = await scanOk('/wt', { io: makeIo({ pids: { '90': { cwd: '/safe', fds: { '3': '/wt/a.txt', '4': err(code), '5': '/elsewhere' } } } }) })
      assert.deepEqual([v.complete, v.unobservable, v.matchedTotal, v.processes[0]!.source], [code !== 'EIO', code === 'EIO' ? 0 : 1, 1, 'fd'])
      assert.ok(v.diagnostics.some((d) => d.includes('pid 90') && d.includes('fd/4') && d.includes(code)))
    }
  })

  it('re-checks stat on denied read and adopts transient EACCES retry success', async () => {
    const a = await scanOk('/wt', { io: makeIo({ pids: { '96': { cwd: '/safe', fds: undefined, gone: true } } }) })
    assert.deepEqual([a.complete, a.diagnostics], [true, []])
    const b = await scanOk('/wt', { io: makeIo({ pids: { '97': { cwd: err('EACCES'), fds: {}, gone: true } } }) })
    assert.equal(b.complete, true)
    const c = await scanOk('/wt', { io: makeIo({ pids: { '98': { cwd: '/safe', fds: undefined } } }) })
    assert.deepEqual([c.complete, c.unobservable], [true, 1])
    assert.ok(c.diagnostics.some((d) => d.includes('pid 98') && d.includes('fd')))

    const base = makeIo({ pids: { '99': { cwd: '/safe', fds: { '3': '/wt/a.txt' }, comm: 'flaky\n' } } })
    let fdReads = 0
    const v = await scanOk('/wt', {
      io: { ...base, readdir: async (p) => { if (p === '/proc/99/fd' && ++fdReads === 1) throw err('EACCES', 'transient'); return base.readdir(p) } },
    })
    assert.deepEqual([v.complete, v.matchedTotal, v.processes[0]!.pid], [true, 1, 99])
  })

  it('enforces maxPids, maxReported, skips /fd after cwd match, and preserves ascending PID order', async () => {
    const small: Fixture['pids'] = {}
    for (let i = 0; i < 5; i++) small[String(100 + i)] = { cwd: `/wt/x${i}`, fds: { '3': `/wt/x${i}/f` } }
    const capped = await scanOk('/wt', { io: makeIo({ pids: small }), maxPids: 2 })
    assert.deepEqual([capped.complete, capped.matchedTotal], [false, 2])
    assert.ok(capped.diagnostics.some((d) => d.includes('scan limit')))
    const reported = await scanOk('/wt', { io: makeIo({ pids: small }), maxReported: 2 })
    assert.deepEqual([reported.complete, reported.matchedTotal, reported.processes.length, reported.processesTruncated], [true, 5, 2, true])

    const fdDirsRead: string[] = []
    const pids: Fixture['pids'] = {}
    for (let i = 1; i <= 35; i += 1) {
      pids[String(i)] = i % 5 === 0 ? { cwd: `/wt/cwd-${i}`, fds: { '3': `/wt/fd-${i}` }, comm: `p-${i}\n` }
        : i % 7 === 0 ? { cwd: '/safe', fds: { '3': `/wt/fd-${i}` }, comm: `p-${i}\n` } : { cwd: '/safe', fds: {} }
    }
    const base = makeIo({ pids })
    const v = await scanOk('/wt', {
      io: { ...base, readdir: async (p) => { if (p.endsWith('/fd')) fdDirsRead.push(p); return base.readdir(p) } },
      maxReported: 8, maxPids: 35,
    })
    assert.equal(v.complete, true)
    for (const pid of [5, 10, 15, 20, 25, 30, 35]) assert.equal(fdDirsRead.includes(`/proc/${pid}/fd`), false)
    assert.deepEqual(v.processes.map((p) => p.pid), [...v.processes.map((p) => p.pid)].sort((a, b) => a - b))
    assert.deepEqual(v.processes.slice(0, 4).map((p) => `${p.pid}:${p.source}`), ['5:cwd', '7:fd', '10:cwd', '14:fd'])
    assert.deepEqual([v.matchedTotal, v.processes.length, v.processesTruncated], [11, 8, true])
  })

  it('handles platform, invalid path, abort, /proc readdir, and target realpath failures', async () => {
    const emptyIo = makeIo({ pids: {} })
    for (const platform of ['darwin', 'win32', 'freebsd']) {
      const e = await scanErr('/wt', { io: emptyIo, platform })
      assert.equal(e.code, 'not_supported')
      assert.ok(e.message.includes(platform))
    }
    for (const [target, platform, code] of [
      ['rel/x', 'win32', 'invalid'], ['/a\0b', 'win32', 'invalid'], ['C:\\wt', 'win32', 'not_supported'],
      ['relative/x', 'linux', 'invalid'], ['relative/x', 'darwin', 'invalid'],
      ['rel/x', 'linux', 'invalid'], ['/a\0b', 'linux', 'invalid'], ['/a/../b', 'linux', 'invalid'],
    ] as const) {
      assert.equal((await scanErr(target, { io: emptyIo, platform })).code, code)
    }

    const preAc = new AbortController()
    preAc.abort()
    assert.equal((await scanErr('/wt', { io: makeIo({ pids: { '1': { cwd: '/x' } } }), signal: preAc.signal })).code, 'aborted')

    const midAc = new AbortController()
    const fds: Record<string, string> = {}
    for (let i = 0; i < 8; i++) fds[String(i)] = `/wt/f${i}`
    const baseFd = makeIo({ pids: { '95': { cwd: '/safe', fds } } })
    let reads = 0
    assert.equal((await scanErr('/wt', {
      io: { ...baseFd, readlink: async (p) => { const val = await baseFd.readlink(p); if (++reads >= 2) midAc.abort(); return val } },
      signal: midAc.signal,
    })).code, 'aborted')

    assert.equal((await scanErr('/wt', { io: { ...emptyIo, readdir: async () => { throw err('EACCES', 'no') } } })).code, 'not_supported')
    assert.equal((await scanErr('/wt', { io: { ...emptyIo, readdir: async () => { throw err('EIO', 'io') } } })).code, 'unknown')

    const baseRp = makeIo({ pids: { '1': { cwd: '/wt', fds: {} } } })
    const rpAcc = await scanErr('/wt', { io: { ...baseRp, realpath: async () => { throw err('EACCES', 'no access') } } })
    assert.equal(rpAcc.code, 'permission_denied')
    assert.ok(rpAcc.message.includes('EACCES'))
    assert.equal((await scanErr('/wt', { io: { ...baseRp, realpath: async () => { throw err('EPERM') } } })).code, 'permission_denied')
    assert.equal((await scanErr('/wt', { io: { ...baseRp, realpath: async () => { throw err('ELOOP', 'loop') } } })).code, 'unknown')
    assert.equal((await scanOk('/wt', { io: baseRp })).matchedTotal, 1)
  })
})

describe('env-io realpath containment primitives', () => {
  test('isOutsideBase and isLexicallyOutsideDir enforce strict component boundaries', () => {
    for (const [base, target, expected] of [['/a/b', '/a/b', false], ['/a/b', '/a/b/c', false], ['/a/b', '/a/bc', true], ['/a/b', '/a', true]] as const) {
      assert.equal(isOutsideBase(base, target), expected)
    }
    for (const [rel, resolved, expected] of [
      ['./sub/file.ts', '/var/app/sub/file.ts', false], ['../evil.ts', '/var/evil.ts', true], ['/private/var/app/x.ts', '/private/var/app/x.ts', false],
    ] as const) {
      assert.equal(isLexicallyOutsideDir('/var/app', '/private/var/app', rel, resolved), expected)
    }
  })

  test('resolveNearestRealpathSync resolves missing descendants and detects dangling symlinks & loops', (t) => {
    const dir = useTempDir(t, 'helmx-containment-')
    const realDir = nativeRealpathSync(dir)
    const resolved = resolveNearestRealpathSync(join(dir, 'a', 'b', 'c.txt'))
    assert.deepEqual(resolved, { kind: 'ok', real: join(realDir, 'a', 'b', 'c.txt'), existingAncestor: realDir, trailing: ['a', 'b', 'c.txt'] })

    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'ok.txt'), 'hi')
    const okFile = resolveNearestRealpathSync(join(dir, 'sub', 'ok.txt'))
    assert.ok(okFile.kind === 'ok' && okFile.trailing.length === 0)

    if (isPosix) {
      const dangling = join(dir, 'dangling-link')
      symlinkSync(join(dir, 'does-not-exist'), dangling)
      assert.deepEqual(resolveNearestRealpathSync(dangling), { kind: 'dangling-symlink' })
      const [loopA, loopB] = [join(dir, 'loop-a'), join(dir, 'loop-b')]
      symlinkSync(loopB, loopA)
      symlinkSync(loopA, loopB)
      assert.deepEqual(resolveNearestRealpathSync(loopA), { kind: 'symlink-loop' })
    }
  })
})
