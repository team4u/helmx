import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { waitFor } from '@helmx/test-kit'
import {
  FileParseError,
  JsonConfigFile,
  getJsonConfigGeneration,
  onJsonConfigInvalidated,
  withProcessFileLock,
  type JsonConfigData,
} from '../src/index.js'

const isPosix = process.platform !== 'win32'

// Cross-process racer body: always through this repo's tsx so the child runs the same source as the parent.
const require = createRequire(import.meta.url)
const ENV_IO_DIR = fileURLToPath(new URL('../', import.meta.url))
const CHILD_SCRIPT = join(ENV_IO_DIR, 'test', 'helpers', 'json-config-child.ts')
const ENV_IO_MODULE_URL = pathToFileURL(join(ENV_IO_DIR, 'src', 'index.ts')).href
const TSX_LOADER_ARGS = ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href]

interface RacerOutcome {
  ok: boolean
  pid: number
  keys?: number
  message?: string
}

function collectRacer(
  child: ChildProcess & { stdout: NonNullable<ChildProcess['stdout']>; stderr: NonNullable<ChildProcess['stderr']> },
): Promise<RacerOutcome> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      const lastLine = stdout.trim().split('\n').pop()
      if (code !== 0 || lastLine === undefined) {
        reject(new Error(`json-config child exited with code ${code}; stderr: ${stderr}`))
        return
      }
      try {
        resolve(JSON.parse(lastLine) as RacerOutcome)
      } catch (error) {
        reject(error)
      }
    })
  })
}

/** Release `count` children together through a barrier directory and collect one outcome per child. */
async function raceConfigChildren(
  t: { after: (fn: () => Promise<void>, options: { timeout: number }) => void },
  targets: string[],
  updates: number,
): Promise<RacerOutcome[]> {
  const barrierDir = makeTempDir('helmx-json-config-barrier-')
  // `stdio: ['ignore', 'pipe', 'pipe']` pins stdout/stderr to streams; the spawn return type carries the narrowing.
  const children = targets.map(
    (target, i) =>
      spawn(process.execPath, [...TSX_LOADER_ARGS, CHILD_SCRIPT, target, barrierDir, `racer-${i}`, String(updates), ENV_IO_MODULE_URL], {
        cwd: ENV_IO_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
  )
  try {
    await waitFor(
      () => fs.readdirSync(barrierDir).filter((name) => name.endsWith('.ready')).length === targets.length,
      { timeoutMs: 30_000, message: 'every json-config racer must reach the barrier' },
    )
    await fsp.writeFile(join(barrierDir, 'go'), '', 'utf8')
    return await Promise.all(children.map(collectRacer))
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill()
    }
    t.after(() => fsp.rm(barrierDir, { recursive: true, force: true }).catch(() => {}), { timeout: 60_000 })
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(join(tmpdir(), prefix))
}

async function assertNoTmpLeftovers(dir: string): Promise<void> {
  const tmps = (await fsp.readdir(dir)).filter((name) => name.includes('.tmp'))
  assert.deepEqual(tmps, [], `must not leave temporary files behind: ${tmps.join(', ')}`)
}

function configFile(dir: string): JsonConfigFile {
  return new JsonConfigFile(join(dir, 'config.json'))
}

describe('env-io json-config-file: locked JSON config file mechanism (read / atomic update / write generations)', () => {
  it('get returns {} for a missing file, update persists a 0600 2-space JSON object atomically, and no tmp file is left behind', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-basic-')
    try {
      const file = configFile(dir)
      assert.deepEqual(await file.get(), {})
      assert.equal(await fsp.readFile(file.path, 'utf8').then(() => 'exists', () => 'missing'), 'missing', 'get must never fabricate a file')

      const next = await file.update({ theme: 'dark', nested: { a: 1 } })
      assert.deepEqual(next, { theme: 'dark', nested: { a: 1 } })
      assert.equal(await fsp.readFile(file.path, 'utf8'), `${JSON.stringify({ theme: 'dark', nested: { a: 1 } }, null, 2)}\n`)
      if (isPosix) {
        assert.equal((await fsp.stat(file.path)).mode & 0o777, 0o600, 'atomic write must keep the private 0600 default')
      }
      assert.deepEqual(await new JsonConfigFile(file.path).get(), { theme: 'dark', nested: { a: 1 } })
      await assertNoTmpLeftovers(dir)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('creates missing parent directories on first write and resolves the canonical path only once the directory exists', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-mkdir-')
    try {
      const file = new JsonConfigFile(join(dir, 'deep', 'nested', 'config.json'))
      assert.equal(await file.getCanonicalPath(), undefined, 'no canonical path while the parent directory is absent')
      assert.deepEqual(await file.getWithGeneration(), { config: {}, generation: 0, canonicalPath: undefined })
      assert.equal(getJsonConfigGeneration(join(dir, 'deep', 'nested', 'config.json')), 0, 'unknown paths have generation 0')

      await file.updateBy(() => ({ created: true }))
      const canonical = await file.getCanonicalPath()
      assert.ok(canonical !== undefined)
      assert.ok(canonical.endsWith(join('deep', 'nested', 'config.json')))
      assert.equal(getJsonConfigGeneration(canonical), 1, 'the first successful write bumps the generation')
      const snapshot = await file.getWithGeneration()
      assert.equal(snapshot.canonicalPath, canonical)
      assert.equal(snapshot.generation, 1)
      assert.deepEqual(snapshot.config, { created: true })
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('corrupt JSON and non-object roots throw FileParseError explicitly and are never reset to {}', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-corrupt-')
    try {
      const file = configFile(dir)
      await fsp.writeFile(file.path, '{ not json', 'utf8')
      await assert.rejects(file.get(), (err: unknown) => err instanceof FileParseError && err.message.includes(file.path))
      await assert.rejects(file.update({ theme: 'dark' }), FileParseError)
      assert.equal(await fsp.readFile(file.path, 'utf8'), '{ not json', 'a failed update must leave the corrupt file untouched')

      for (const root of ['[]', '"text"', '42', 'null']) {
        await fsp.writeFile(file.path, root, 'utf8')
        await assert.rejects(
          file.get(),
          (err: unknown) => err instanceof FileParseError && err.message.includes('expected object'),
          `root ${root} must be rejected`,
        )
        assert.equal(await fsp.readFile(file.path, 'utf8'), root)
      }
      await assertNoTmpLeftovers(dir)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('a failing mutate callback propagates the error and writes nothing', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-fail-')
    try {
      const file = configFile(dir)
      await file.update({ keep: 1 })
      await assert.rejects(
        file.updateBy(() => {
          throw new Error('boom')
        }),
        /boom/,
      )
      assert.deepEqual(await file.get(), { keep: 1 })
      const canonical = await file.getCanonicalPath()
      assert.ok(canonical !== undefined)
      assert.equal(getJsonConfigGeneration(canonical), 1, 'a failed write must not bump the generation')
      await assertNoTmpLeftovers(dir)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('updateBy beforeRename guard: a veto at the commit keeps the file untouched, the generation unchanged, listeners silent and the cross-process lock released', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-guard-')
    try {
      const file = configFile(dir)
      await file.update({ keep: 1 })
      const canonical = await file.getCanonicalPath()
      assert.ok(canonical !== undefined)
      const before = await fsp.readFile(file.path, 'utf8')
      const events: string[] = []
      const dispose = onJsonConfigInvalidated((path) => events.push(path))
      try {
        await assert.rejects(
          file.updateBy(() => ({ keep: 1, dropped: true }), { beforeRename: () => { throw new Error('host closed') } }),
          /host closed/,
        )
        assert.equal(await fsp.readFile(file.path, 'utf8'), before, 'a vetoed commit never reaches the disk')
        assert.equal(getJsonConfigGeneration(canonical), 1, 'a vetoed commit does not advance the generation')
        assert.deepEqual(events, [], 'a vetoed commit notifies nobody')
        assert.deepEqual((await fsp.readdir(dir)).filter((name) => name.includes('.lock') || name.includes('.tmp')), [], 'lock and temp files are released')
        // A permissive guard is consulted once and the write commits normally.
        let checks = 0
        assert.deepEqual(await file.updateBy(() => ({ keep: 2 }), { beforeRename: () => { checks += 1 } }), { keep: 2 })
        assert.equal(checks, 1)
        assert.equal(getJsonConfigGeneration(canonical), 2)
      } finally {
        dispose()
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('updateBy rejects a mutate result that is not a non-null, non-array object before writing: file untouched, generation not advanced, listeners not notified', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-root-')
    try {
      const file = configFile(dir)
      await file.update({ keep: 1 })
      const before = await fsp.readFile(file.path, 'utf8')
      const canonical = await file.getCanonicalPath()
      assert.ok(canonical !== undefined)
      const events: string[] = []
      const dispose = onJsonConfigInvalidated((path) => events.push(path))
      try {
        const invalidRoots: Array<[string, unknown]> = [
          ['undefined', undefined],
          ['null', null],
          ['array', []],
          ['array', [{ nested: 1 }]],
          ['string', 'text'],
          ['number', 42],
        ]
        for (const [label, root] of invalidRoots) {
          await assert.rejects(
            file.updateBy(() => root as JsonConfigData),
            (err: unknown) =>
              err instanceof Error &&
              !(err instanceof FileParseError) &&
              err.message.includes(`got ${label}`) &&
              err.message.includes(file.path),
            `${label} root must be rejected with an explicit error naming the received shape and the path`,
          )
        }
        // The function form of `update` delegates to `updateBy` and gets the same guard.
        await assert.rejects(file.update(() => undefined as unknown as JsonConfigData), /got undefined/)
        assert.equal(await fsp.readFile(file.path, 'utf8'), before, 'rejected roots must never reach the disk')
        assert.equal(getJsonConfigGeneration(canonical), 1, 'rejected roots must not advance the generation')
        assert.deepEqual(events, [], 'rejected roots must not notify invalidation listeners')
        assert.deepEqual(await file.get(), { keep: 1 })

        // Valid roots: an empty object is an explicit clear; a prototype-less object serializes like a plain one.
        assert.deepEqual(await file.updateBy(() => ({})), {})
        assert.deepEqual(JSON.parse(await fsp.readFile(file.path, 'utf8')), {})
        const prototypeLess = Object.create(null) as JsonConfigData
        prototypeLess['ok'] = true
        const returned = await file.updateBy(() => prototypeLess)
        assert.equal(returned['ok'], true, 'the returned value is the callback result itself')
        assert.deepEqual(JSON.parse(await fsp.readFile(file.path, 'utf8')), { ok: true })
        assert.equal(getJsonConfigGeneration(canonical), 3)
        assert.deepEqual(events, [canonical, canonical], 'valid roots notify listeners once per write')
        await assertNoTmpLeftovers(dir)
      } finally {
        dispose()
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('update dispatches object patches (shallow merge, other keys preserved) and function callbacks (latest in-lock value) explicitly', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-patch-')
    try {
      const a = configFile(dir)
      const b = configFile(dir)
      await Promise.all([a.update({ k1: 'v1' }), b.update({ k2: 'v2' })])
      assert.deepEqual(await a.get(), { k1: 'v1', k2: 'v2' }, 'object patches shallow-merge and never drop other instances\' keys')

      // A function with enumerable own properties must still be treated as a callback (never spread as an empty patch).
      const callback = Object.assign((current: Record<string, unknown>) => ({ ...current, k1Upper: String(current['k1']).toUpperCase() }), {
        ignored: 'property',
      })
      const out = await a.update(callback)
      assert.equal(out['k1Upper'], 'V1', 'callback observes the latest in-lock state (even from a non-empty initial file)')
      assert.equal('ignored' in out, false, 'function properties are not materialized as keys')
      assert.deepEqual(JSON.parse(await fsp.readFile(a.path, 'utf8')), { k1: 'v1', k2: 'v2', k1Upper: 'V1' })
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('concurrency regression: separate instances for the same file (real path or symlinked directory alias) preserve every updated key', { timeout: 60_000 }, async () => {
    const root = makeTempDir('helmx-json-config-concurrent-')
    try {
      const dataDir = join(root, 'data')
      await fsp.mkdir(dataDir)
      const services = Array.from({ length: 5 }, () => configFile(dataDir))
      await Promise.all(services.map((file, i) => file.update({ [`key${i}`]: `value-${i}` })))
      const final = await services[0]!.get()
      for (let i = 0; i < 5; i++) assert.equal(final[`key${i}`], `value-${i}`, `concurrent update must preserve key${i}`)

      const wave2 = Array.from({ length: 8 }, () => configFile(dataDir))
      await Promise.all(wave2.map((file, i) => file.update({ [`wave2-${i}`]: i })))
      const final2 = await wave2[0]!.get()
      for (let i = 0; i < 8; i++) assert.equal(final2[`wave2-${i}`], i)
      for (let i = 0; i < 5; i++) assert.equal(final2[`key${i}`], `value-${i}`)

      const linked = join(root, 'link-dir')
      await fsp.symlink(await fsp.realpath(dataDir), linked)
      await Promise.all([
        configFile(dataDir).update({ viaReal: 1 }),
        configFile(linked).update({ viaLink: 1 }),
      ])
      const final3 = await configFile(dataDir).get()
      assert.equal(final3['viaReal'], 1)
      assert.equal(final3['viaLink'], 1)
      await assertNoTmpLeftovers(dataDir)
    } finally {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('get and update share the in-process file lock: a read launched inside a write\'s rename window queues and observes the new value', { timeout: 60_000 }, async (t) => {
    const realRename = fsp.rename.bind(fsp)
    const realReadFile = fsp.readFile.bind(fsp)
    let inRename = false
    let overlapDetected = false
    let notifyRenameEntered: (() => void) | undefined
    const renameEntered = new Promise<void>((resolve) => {
      notifyRenameEntered = resolve
    })
    const renameStub = t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
      if (String(args[1]).endsWith('config.json')) {
        inRename = true
        notifyRenameEntered?.()
        await new Promise((r) => setTimeout(r, 40))
        try {
          return await realRename(...args)
        } finally {
          inRename = false
        }
      }
      return realRename(...args)
    })
    const readStub = t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof fsp.readFile>) => {
      if (String(args[0]).endsWith('config.json') && inRename) overlapDetected = true
      return realReadFile(...args)
    })
    try {
      const dir = makeTempDir('helmx-json-config-rw-lock-')
      try {
        const file = configFile(dir)
        const other = configFile(dir)
        const writePromise = file.update({ step: 1 })
        await renameEntered
        const readPromise = other.get()
        const [written, readAfter] = await Promise.all([writePromise, readPromise])
        assert.equal(written['step'], 1)
        assert.equal(readAfter['step'], 1, 'in-process read queues behind the write and observes the latest value')
        assert.equal(overlapDetected, false, 'in-process readFile and rename must never overlap concurrently')
      } finally {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    } finally {
      readStub.mock.restore()
      renameStub.mock.restore()
    }
  })

  it('writes and invalidateCache bump the canonical-path generation and notify listeners; unregistering stops notifications and listener errors never break the write', { timeout: 60_000 }, async () => {
    const dir = makeTempDir('helmx-json-config-generation-')
    try {
      const file = configFile(dir)
      const canonical = join(await fsp.realpath(dir), 'config.json')
      const events: string[] = []
      const dispose = onJsonConfigInvalidated((path) => {
        events.push(path)
        throw new Error('listener failure must be isolated')
      })
      const disposeSilent = onJsonConfigInvalidated((path) => {
        events.push(`silent:${path}`)
      })
      try {
        await file.updateBy(() => ({ a: 1 }))
        await file.update({ b: 2 })
        assert.equal(getJsonConfigGeneration(canonical), 2)
        assert.deepEqual(events, [canonical, `silent:${canonical}`, canonical, `silent:${canonical}`])

        const before = await file.getWithGeneration()
        assert.equal(before.generation, 2, 'a plain read never bumps the generation')
        assert.equal(getJsonConfigGeneration(canonical), 2)

        // External edit + explicit invalidation: the generation advances so derived caches drop their snapshots.
        await fsp.writeFile(file.path, '{}\n', 'utf8')
        await file.invalidateCache()
        assert.equal(getJsonConfigGeneration(canonical), 3)
        assert.deepEqual(events.slice(4), [canonical, `silent:${canonical}`], 'invalidation notifies every registered listener once')
        assert.deepEqual(await file.getWithGeneration(), { config: {}, generation: 3, canonicalPath: canonical })
      } finally {
        dispose()
        disposeSilent()
      }
      await file.update({ c: 3 })
      assert.equal(getJsonConfigGeneration(canonical), 4)
      assert.equal(events.length, 6, 'unregistered listeners are never notified again')
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('invalidateCache re-resolves the canonical path and bumps both the stale and the current keys when a symlinked directory is retargeted', { timeout: 60_000 }, async () => {
    const root = makeTempDir('helmx-json-config-retarget-')
    try {
      const real1 = join(root, 'real-1')
      const real2 = join(root, 'real-2')
      await fsp.mkdir(real1)
      await fsp.mkdir(real2)
      const link = join(root, 'data-link')
      await fsp.symlink(await fsp.realpath(real1), link)
      const file = new JsonConfigFile(join(link, 'config.json'))
      await file.update({ where: 'real-1' })
      const canonical1 = await file.getCanonicalPath()
      assert.equal(canonical1, join(await fsp.realpath(real1), 'config.json'))

      // Retarget the directory alias: the cached canonical path is stale until invalidateCache runs.
      await fsp.rm(link)
      await fsp.symlink(await fsp.realpath(real2), link)
      await fsp.writeFile(join(real2, 'config.json'), '{"where":"real-2"}\n', 'utf8')
      const events: string[] = []
      const dispose = onJsonConfigInvalidated((path) => events.push(path))
      try {
        await file.invalidateCache()
      } finally {
        dispose()
      }
      const canonical2 = join(await fsp.realpath(real2), 'config.json')
      assert.equal(await file.getCanonicalPath(), canonical2)
      assert.deepEqual(events, [canonical1, canonical2], 'both the stale and the current canonical keys are invalidated')
      assert.equal(getJsonConfigGeneration(canonical1), 2)
      assert.equal(getJsonConfigGeneration(canonical2), 1)
      assert.deepEqual(await file.get(), { where: 'real-2' })
    } finally {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  })
  it('cross-process read-modify-write: independent OS processes (real path and symlinked directory alias) racing updateBy keep every key and release the canonical lock', { timeout: 60_000 }, async (t) => {
    const root = makeTempDir('helmx-json-config-xprocess-')
    try {
      const dataDir = join(root, 'data')
      await fsp.mkdir(dataDir)
      const linkDir = join(root, 'link-dir')
      await fsp.symlink(await fsp.realpath(dataDir), linkDir)
      const realFile = join(dataDir, 'config.json')
      const linkFile = join(linkDir, 'config.json')
      const racers = 4
      const updates = 8
      // Without the cross-process lock every racer would read a stale root and overwrite the others' keys (lost updates);
      // in-process queues cannot help here because each racer is its own OS process.
      const targets = [realFile, linkFile, realFile, linkFile]
      const outcomes = await raceConfigChildren(t, targets, updates)
      for (const outcome of outcomes) {
        assert.equal(outcome.ok, true, `every racer must complete: ${JSON.stringify(outcome)}`)
        assert.ok(outcome.keys !== undefined && outcome.keys >= updates && outcome.keys <= racers * updates, `a racer observes between its own keys and the full race: ${outcome.keys}`)
      }
      const final = await new JsonConfigFile(realFile).get()
      const keys = Object.keys(final)
      assert.equal(keys.length, racers * updates, `all ${racers * updates} keys must survive the race: ${keys.join(',')}`)
      for (let r = 0; r < racers; r += 1) {
        for (let u = 0; u < updates; u += 1) assert.equal(final[`racer-${r}-${u}`], u)
      }
      assert.equal(getJsonConfigGeneration(join(await fsp.realpath(dataDir), 'config.json')), 0, 'other processes never advance this process\'s generation')
      const lockFile = `${join(await fsp.realpath(dataDir), 'config.json')}.lock`
      assert.equal(fs.existsSync(lockFile), false, 'the canonical lock file is released after the race')
      assert.deepEqual((await fsp.readdir(dataDir)).filter((name) => name.includes('.lock')), [], 'no lock residue anywhere in the data directory')
      await assertNoTmpLeftovers(dataDir)
    } finally {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('withProcessFileLock keys the lock file by canonical path: a live holder on the real directory blocks a caller through a symlinked alias', { timeout: 60_000 }, async () => {
    const root = makeTempDir('helmx-json-config-lock-alias-')
    let child: ChildProcess | undefined
    try {
      const dataDir = join(root, 'data')
      await fsp.mkdir(dataDir)
      const linkDir = join(root, 'link-dir')
      await fsp.symlink(await fsp.realpath(dataDir), linkDir)
      const canonicalLock = `${join(await fsp.realpath(dataDir), 'config.json')}.lock`
      const holderMarker = join(root, 'holder-entered')
      const releasedMarker = join(root, 'holder-released')
      // A foreign process holds the canonical lock file for a while (live PID, so no stale recovery applies) and
      // records the moment it releases it.
      child = spawn(process.execPath, [
        '-e',
        `const fs = require('node:fs');
         fs.writeFileSync(${JSON.stringify(canonicalLock)}, process.pid + ' holder' + String.fromCharCode(10), { flag: 'wx', mode: 0o600 });
         fs.writeFileSync(${JSON.stringify(holderMarker)}, '');
         setTimeout(() => { fs.unlinkSync(${JSON.stringify(canonicalLock)}); fs.writeFileSync(${JSON.stringify(releasedMarker)}, ''); process.exit(0) }, 300)`,
      ])
      const childExit = new Promise<number | null>((resolve) => child?.on('close', (code) => resolve(code)))
      await waitFor(() => fs.existsSync(holderMarker), { timeoutMs: 10_000 })
      let releasedBeforeEntry = false
      const startedAt = Date.now()
      const result = await withProcessFileLock(join(linkDir, 'config.json'), async () => {
        releasedBeforeEntry = fs.existsSync(releasedMarker)
        return 'after-holder'
      })
      assert.equal(result, 'after-holder')
      assert.equal(releasedBeforeEntry, true, 'the alias caller must wait for the canonical lock holder to release')
      assert.ok(Date.now() - startedAt >= 200, 'the caller queued for the holder\'s residual hold time')
      assert.equal(await childExit, 0)
      assert.equal(fs.existsSync(canonicalLock), false)
      assert.equal(fs.existsSync(join(root, 'link-dir', 'config.json.lock')), false, 'no lock file is created next to the alias path')
    } finally {
      if (child !== undefined && child.exitCode === null) child.kill()
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  })
})
