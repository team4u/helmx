import { useTempDir } from '@helmx/test-kit/node'
import { describe, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deferred, waitFor } from '@helmx/test-kit'
import {
  FileParseError, JsonConfigFile, getJsonConfigGeneration,
  withProcessFileLock, type JsonConfigData,
} from '../src/index.js'
import { assertNoTmpLeftovers, assertPosixMode, pathExists } from './helpers/fs-fixtures.js'

const ENV_IO_DIR = fileURLToPath(new URL('../', import.meta.url))
const CHILD_SCRIPT = join(ENV_IO_DIR, 'test', 'helpers', 'json-config-child.ts')
const useDist = process.env.VITEST_USE_DIST === '1'
const ENV_IO_MODULE_URL = new URL(useDist ? '../dist/json-config-file.js' : '../src/json-config-file.ts', import.meta.url).href
const loaderArgs = useDist ? [] : ['--import', import.meta.resolve('tsx')]

interface RacerOutcome { ok: boolean; pid: number; keys?: number; message?: string }

function collectRacer(child: ChildProcess & { stdout: NonNullable<ChildProcess['stdout']>; stderr: NonNullable<ChildProcess['stderr']> }): Promise<RacerOutcome> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (c: string) => { stdout += c })
    child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr += c })
    child.on('error', reject)
    child.on('close', (code) => {
      const lastLine = stdout.trim().split('\n').pop()
      if (code !== 0 || lastLine === undefined) return reject(new Error(`json-config child exited with code ${code}; stderr: ${stderr}`))
      try { resolve(JSON.parse(lastLine) as RacerOutcome) } catch (e) { reject(e) }
    })
  })
}

async function raceConfigChildren(barrierDir: string, targets: string[], updates: number): Promise<RacerOutcome[]> {
  const children = targets.map((target, i) =>
    spawn(process.execPath, [...loaderArgs, CHILD_SCRIPT, target, barrierDir, `racer-${i}`, String(updates), ENV_IO_MODULE_URL], { cwd: ENV_IO_DIR, stdio: ['ignore', 'pipe', 'pipe'] }),
  )
  const results = Promise.allSettled(children.map(collectRacer))
  try {
    await waitFor(() => {
      if (children.some((c) => c.exitCode !== null || c.signalCode !== null)) return true
      return fs.readdirSync(barrierDir).filter((n) => n.endsWith('.ready')).length === targets.length
    }, { timeoutMs: 30_000, message: 'every json-config racer must reach the barrier' })
    await fsp.writeFile(join(barrierDir, 'go'), '', 'utf8')
    return (await results).map((result) => {
      if (result.status === 'rejected') throw result.reason
      return result.value
    })
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill()
  }
}

const configFile = (dir: string) => new JsonConfigFile(join(dir, 'config.json'))

describe('env-io json-config-file: locked JSON config file mechanism (read / atomic update / write generations)', () => {
  it('get returns {} for a missing file, update persists 0600 2-space JSON, and creates missing parent dirs with generation tracking', async (t) => {
    const dir = useTempDir(t, 'helmx-json-config-basic-')
    const file = configFile(dir)
    assert.deepEqual(await file.get(), {})
    assert.equal(await pathExists(file.path), false)

    const next = await file.update({ theme: 'dark', nested: { a: 1 } })
    assert.deepEqual(next, { theme: 'dark', nested: { a: 1 } })
    assert.equal(await fsp.readFile(file.path, 'utf8'), `${JSON.stringify({ theme: 'dark', nested: { a: 1 } }, null, 2)}\n`)
    await assertPosixMode(file.path, 0o600)
    assert.deepEqual(await new JsonConfigFile(file.path).get(), { theme: 'dark', nested: { a: 1 } })
    await assertNoTmpLeftovers(dir)

    const deep = new JsonConfigFile(join(dir, 'deep', 'nested', 'config.json'))
    assert.equal(await deep.getCanonicalPath(), undefined)
    assert.deepEqual(await deep.getWithGeneration(), { config: {}, generation: 0, canonicalPath: undefined })
    assert.equal(getJsonConfigGeneration(deep.path), 0)

    await deep.updateBy(() => ({ created: true }))
    const canonical = await deep.getCanonicalPath()
    assert.ok(canonical !== undefined && canonical.endsWith(join('deep', 'nested', 'config.json')))
    assert.equal(getJsonConfigGeneration(canonical), 1)
    assert.deepEqual(await deep.getWithGeneration(), { config: { created: true }, generation: 1, canonicalPath: canonical })
  })

  it('corrupt JSON, non-object roots, failing callbacks, and beforeRename vetoes keep disk & generation untouched', async (t) => {
    const dir = useTempDir(t, 'helmx-json-config-corrupt-')
    const file = configFile(dir)
    await fsp.writeFile(file.path, '{ not json', 'utf8')
    await assert.rejects(file.get(), (e: unknown) => e instanceof FileParseError && e.message.includes(file.path))
    await assert.rejects(file.update({ theme: 'dark' }), FileParseError)
    assert.equal(await fsp.readFile(file.path, 'utf8'), '{ not json')

    for (const root of ['[]', '"text"', '42', 'null']) {
      await fsp.writeFile(file.path, root, 'utf8')
      await assert.rejects(file.get(), (e: unknown) => e instanceof FileParseError && e.message.includes('expected object'))
      assert.equal(await fsp.readFile(file.path, 'utf8'), root)
    }

    await fsp.rm(file.path)
    await file.update({ keep: 1 })
    const canonical = (await file.getCanonicalPath())!
    const before = await fsp.readFile(file.path, 'utf8')

    await assert.rejects(file.updateBy(() => { throw new Error('boom') }), /boom/)
    assert.deepEqual(await file.get(), { keep: 1 })
    assert.equal(getJsonConfigGeneration(canonical), 1)

    await assert.rejects(file.updateBy(() => ({ keep: 1, dropped: true }), { beforeRename: () => { throw new Error('host closed') } }), /host closed/)
    assert.equal(await fsp.readFile(file.path, 'utf8'), before)
    assert.equal(getJsonConfigGeneration(canonical), 1)
    assert.deepEqual((await fsp.readdir(dir)).filter((n) => n.includes('.lock') || n.includes('.tmp')), [])

    let checks = 0
    assert.deepEqual(await file.updateBy(() => ({ keep: 2 }), { beforeRename: () => { checks += 1 } }), { keep: 2 })
    assert.deepEqual([checks, getJsonConfigGeneration(canonical)], [1, 2])
    await assertNoTmpLeftovers(dir)
  })

  it('updateBy rejects non-object mutate results and accepts empty or prototype-less objects', async (t) => {
    const dir = useTempDir(t, 'helmx-json-config-root-')
    const file = configFile(dir)
    await file.update({ keep: 1 })
    const before = await fsp.readFile(file.path, 'utf8')
    const canonical = (await file.getCanonicalPath())!

    for (const [label, root] of [['undefined', undefined], ['null', null], ['array', []], ['array', [{ nested: 1 }]], ['string', 'text'], ['number', 42]] as Array<[string, unknown]>) {
      await assert.rejects(
        file.updateBy(() => root as JsonConfigData),
        (e: unknown) => e instanceof Error && !(e instanceof FileParseError) && e.message.includes(`got ${label}`) && e.message.includes(file.path),
      )
    }
    await assert.rejects(file.update(() => undefined as unknown as JsonConfigData), /got undefined/)
    assert.equal(await fsp.readFile(file.path, 'utf8'), before)
    assert.equal(getJsonConfigGeneration(canonical), 1)
    assert.deepEqual(await file.get(), { keep: 1 })

    assert.deepEqual(await file.updateBy(() => ({})), {})
    assert.deepEqual(JSON.parse(await fsp.readFile(file.path, 'utf8')), {})
    const prototypeLess = Object.assign(Object.create(null) as JsonConfigData, { ok: true })
    assert.equal((await file.updateBy(() => prototypeLess))['ok'], true)
    assert.deepEqual(JSON.parse(await fsp.readFile(file.path, 'utf8')), { ok: true })
    assert.equal(getJsonConfigGeneration(canonical), 3)
    await assertNoTmpLeftovers(dir)
  })

  it('update dispatches object patches vs callbacks and preserves concurrent keys across instances and symlink aliases', async (t) => {
    const root = useTempDir(t, 'helmx-json-config-concurrent-')
    const dataDir = join(root, 'data')
    await fsp.mkdir(dataDir)
    const [a, b] = [configFile(dataDir), configFile(dataDir)]
    await Promise.all([a.update({ k1: 'v1' }), b.update({ k2: 'v2' })])
    assert.deepEqual(await a.get(), { k1: 'v1', k2: 'v2' })

    const callback = Object.assign((cur: Record<string, unknown>) => ({ ...cur, k1Upper: String(cur['k1']).toUpperCase() }), { ignored: 'property' })
    const out = await a.update(callback)
    assert.equal(out['k1Upper'], 'V1')
    assert.equal('ignored' in out, false)
    assert.deepEqual(JSON.parse(await fsp.readFile(a.path, 'utf8')), { k1: 'v1', k2: 'v2', k1Upper: 'V1' })

    const wave = Array.from({ length: 8 }, () => configFile(dataDir))
    await Promise.all(wave.map((f, i) => f.update({ [`wave-${i}`]: i })))
    const linked = join(root, 'link-dir')
    await fsp.symlink(await fsp.realpath(dataDir), linked)
    await Promise.all([configFile(dataDir).update({ viaReal: 1 }), configFile(linked).update({ viaLink: 1 })])

    const final = await configFile(dataDir).get()
    for (let i = 0; i < 8; i++) assert.equal(final[`wave-${i}`], i)
    assert.deepEqual([final['viaReal'], final['viaLink']], [1, 1])
    await assertNoTmpLeftovers(dataDir)
  })

  it('get and update share the in-process file lock: a read launched inside a write\'s rename window queues and observes the new value', async (t) => {
    const dir = useTempDir(t, 'helmx-json-config-rw-lock-')
    const [realRename, realReadFile] = [fsp.rename.bind(fsp), fsp.readFile.bind(fsp)]
    let [inRename, overlapDetected] = [false, false]
    const renameEntered = deferred<void>()
    const renameStub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args) => {
      if (!String(args[1]).endsWith('config.json')) return realRename(...args)
      inRename = true
      renameEntered.resolve()
      await new Promise((r) => setTimeout(r, 40))
      try { return await realRename(...args) } finally { inRename = false }
    })
    const readStub = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
      if (String(args[0]).endsWith('config.json') && inRename) overlapDetected = true
      return realReadFile(...args)
    }) as typeof fsp.readFile)
    t.onTestFinished(() => { readStub.mockRestore(); renameStub.mockRestore() })

    const writePromise = configFile(dir).update({ step: 1 })
    await renameEntered.promise
    const [written, readAfter] = await Promise.all([writePromise, configFile(dir).get()])
    assert.deepEqual([written['step'], readAfter['step'], overlapDetected], [1, 1, false])
  })

  it('writes and invalidateCache bump canonical-path generations, including retargeted symlinked directories', async (t) => {
    const root = useTempDir(t, 'helmx-json-config-gen-')
    const [real1, real2] = [join(root, 'real-1'), join(root, 'real-2')]
    await Promise.all([fsp.mkdir(real1), fsp.mkdir(real2)])
    const link = join(root, 'data-link')
    await fsp.symlink(await fsp.realpath(real1), link)
    const file = new JsonConfigFile(join(link, 'config.json'))

    await file.updateBy(() => ({ a: 1 }))
    await file.update({ b: 2 })
    const canonical1 = (await file.getCanonicalPath())!
    assert.equal(canonical1, join(await fsp.realpath(real1), 'config.json'))
    assert.equal(getJsonConfigGeneration(canonical1), 2)
    assert.equal((await file.getWithGeneration()).generation, 2)
    assert.equal(getJsonConfigGeneration(canonical1), 2)

    await fsp.writeFile(file.path, '{}\n', 'utf8')
    await file.invalidateCache()
    assert.equal(getJsonConfigGeneration(canonical1), 3)
    assert.deepEqual(await file.getWithGeneration(), { config: {}, generation: 3, canonicalPath: canonical1 })

    await file.update({ c: 3 })
    assert.equal(getJsonConfigGeneration(canonical1), 4)

    await fsp.rm(link)
    await fsp.symlink(await fsp.realpath(real2), link)
    await fsp.writeFile(join(real2, 'config.json'), '{"where":"real-2"}\n', 'utf8')
    await file.invalidateCache()
    const canonical2 = join(await fsp.realpath(real2), 'config.json')
    assert.equal(await file.getCanonicalPath(), canonical2)
    assert.equal(getJsonConfigGeneration(canonical1), 5)
    assert.equal(getJsonConfigGeneration(canonical2), 1)
    assert.deepEqual(await file.get(), { where: 'real-2' })
  })

  it('cross-process read-modify-write: independent OS processes (real path and symlinked directory alias) racing updateBy keep every key and release the canonical lock', async (t) => {
    const root = useTempDir(t, 'helmx-json-config-xprocess-')
    const [dataDir, linkDir] = [join(root, 'data'), join(root, 'link-dir')]
    await fsp.mkdir(dataDir)
    await fsp.symlink(await fsp.realpath(dataDir), linkDir)
    const [realFile, linkFile] = [join(dataDir, 'config.json'), join(linkDir, 'config.json')]
    const [racers, updates] = [4, 3]
    const outcomes = await raceConfigChildren(useTempDir(t, 'helmx-json-config-barrier-'), [realFile, linkFile, realFile, linkFile], updates)
    assert.equal(new Set(outcomes.map((o) => o.pid)).size, racers)
    for (const o of outcomes) {
      assert.equal(o.ok, true, JSON.stringify(o))
      assert.ok(o.keys !== undefined && o.keys >= updates && o.keys <= racers * updates)
    }
    const final = await new JsonConfigFile(realFile).get()
    assert.equal(Object.keys(final).length, racers * updates)
    for (let r = 0; r < racers; r += 1) for (let u = 0; u < updates; u += 1) assert.equal(final[`racer-${r}-${u}`], u)
    const canonicalPath = join(await fsp.realpath(dataDir), 'config.json')
    assert.equal(getJsonConfigGeneration(canonicalPath), 0)
    assert.equal(fs.existsSync(`${canonicalPath}.lock`), false)
    assert.deepEqual((await fsp.readdir(dataDir)).filter((n) => n.includes('.lock')), [])
    await assertNoTmpLeftovers(dataDir)
  })

  it('withProcessFileLock keys the lock file by canonical path: a live holder on the real directory blocks a caller through a symlinked alias', async (t) => {
    const root = useTempDir(t, 'helmx-json-config-lock-alias-')
    const [dataDir, linkDir] = [join(root, 'data'), join(root, 'link-dir')]
    await fsp.mkdir(dataDir)
    await fsp.symlink(await fsp.realpath(dataDir), linkDir)
    const canonicalLock = `${join(await fsp.realpath(dataDir), 'config.json')}.lock`
    const [holderMarker, releasedMarker] = [join(root, 'holder-entered'), join(root, 'holder-released')]

    const child = spawn(process.execPath, [
      '-e',
      `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(canonicalLock)},process.pid+' holder\\n',{flag:'wx',mode:0o600});fs.writeFileSync(${JSON.stringify(holderMarker)},'');setTimeout(()=>{fs.unlinkSync(${JSON.stringify(canonicalLock)});fs.writeFileSync(${JSON.stringify(releasedMarker)},'');process.exit(0)},300)`,
    ])
    t.onTestFinished(() => { if (child.exitCode === null) child.kill() })
    const childExit = new Promise<number | null>((res) => child.on('close', res))
    await waitFor(() => fs.existsSync(holderMarker), { timeoutMs: 10_000 })

    let releasedBeforeEntry = false
    const startedAt = Date.now()
    const result = await withProcessFileLock(join(linkDir, 'config.json'), async () => {
      releasedBeforeEntry = fs.existsSync(releasedMarker)
      return 'after-holder'
    })
    assert.deepEqual([result, releasedBeforeEntry, await childExit], ['after-holder', true, 0])
    assert.ok(Date.now() - startedAt >= 200)
    assert.equal(fs.existsSync(canonicalLock), false)
    assert.equal(fs.existsSync(join(root, 'link-dir', 'config.json.lock')), false)
  })
})
