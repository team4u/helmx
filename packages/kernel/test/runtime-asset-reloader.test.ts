/**
 * Unit tests for `AssetReloader`: debounce, serialization, shutdown barrier, error reporting, and targeted watching.
 */
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it, vi, type TestContext } from 'vitest'
import { AssetReloader } from '../src/runtime/asset-reloader.js'
import { deferred, useTempDir } from './helpers.js'

type AssetReloaderOptions = ConstructorParameters<typeof AssetReloader>[0]

function useFakeTimeout(t: TestContext): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
}

function makeReloader(opts: Partial<AssetReloaderOptions> = {}) {
  const notifications: Array<{ title: string; error: unknown }> = []
  let reloadModelsCount = 0
  let reloadConfigCount = 0
  const reloader = new AssetReloader({
    dataDir: '/mock/data-dir',
    reloadModels: async () => { reloadModelsCount += 1 },
    reloadPluginConfig: async () => { reloadConfigCount += 1 },
    notifyError: (title, error) => { notifications.push({ title, error }) },
    ...opts,
  })
  return {
    reloader,
    notifications,
    get reloadModelsCount() { return reloadModelsCount },
    get reloadConfigCount() { return reloadConfigCount },
  }
}

describe('AssetReloader unit tests', () => {
  it('reports plugin config hot-reload errors via notifyError', async () => {
    const done = deferred<void>()
    const { reloader, notifications } = makeReloader({
      reloadPluginConfig: async () => { throw new Error('config syntax error') },
      notifyError: (title, error) => {
        notifications.push({ title, error })
        done.resolve()
      },
    })
    reloader.onAssetsChanged(['config.json'])
    await done.promise
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, 'Plugin config hot reload failed')
    assert.ok(String(notifications[0]!.error).includes('config syntax error'))
    await reloader.close()
  })

  it('debounces providers/credentials changes over 200ms into a single reloadModels call', async (t) => {
    useFakeTimeout(t)
    const state = makeReloader()
    state.reloader.onAssetsChanged(['providers.json'])
    vi.advanceTimersByTime(100)
    await Promise.resolve()
    assert.equal(state.reloadModelsCount, 0)

    state.reloader.onAssetsChanged(['credentials.json'])
    vi.advanceTimersByTime(150)
    await Promise.resolve()
    assert.equal(state.reloadModelsCount, 0)

    vi.advanceTimersByTime(50)
    await state.reloader.waitForInflight()
    assert.equal(state.reloadModelsCount, 1)
    await state.reloader.close()
  })

  it('serializes two reloadModels calls so max concurrency is 1', async (t) => {
    useFakeTimeout(t)
    let concurrency = 0
    let maxConcurrency = 0
    let started = 0
    const s1 = deferred<void>(), g1 = deferred<void>(), s2 = deferred<void>(), g2 = deferred<void>()
    const { reloader } = makeReloader({
      reloadModels: async () => {
        const idx = started++
        maxConcurrency = Math.max(maxConcurrency, ++concurrency)
        if (idx === 0) { s1.resolve(); await g1.promise } else { s2.resolve(); await g2.promise }
        concurrency -= 1
      },
    })

    reloader.onAssetsChanged(['providers.json'])
    vi.advanceTimersByTime(200)
    await s1.promise
    assert.deepEqual([started, concurrency, maxConcurrency], [1, 1, 1])

    reloader.onAssetsChanged(['credentials.json'])
    vi.advanceTimersByTime(200)
    assert.deepEqual([started, concurrency], [1, 1])

    g1.resolve()
    await s2.promise
    assert.deepEqual([started, concurrency, maxConcurrency], [2, 1, 1])

    g2.resolve()
    await reloader.waitForInflight()
    assert.deepEqual([started, concurrency, maxConcurrency], [2, 0, 1])
    await reloader.close()
  })

  it('suppresses reload for externalModels, non-hot-reloadable paths, and post-stop events', async (t) => {
    useFakeTimeout(t)
    const cases: Array<[Partial<AssetReloaderOptions>, string[], boolean]> = [
      [{ externalModels: true }, ['providers.json', 'credentials.json'], false],
      [{}, ['profiles/assistant/MEMORY.md', 'skills/web/SKILL.md', 'state.sqlite', 'other.txt'], false],
      [{}, ['providers.json', 'credentials.json', 'config.json'], true],
    ]
    for (const [opts, paths, stopFirst] of cases) {
      const state = makeReloader(opts)
      if (stopFirst) state.reloader.stop()
      state.reloader.onAssetsChanged(paths)
      vi.advanceTimersByTime(500)
      assert.equal(state.reloadModelsCount, 0)
      assert.equal(state.reloadConfigCount, 0)
      await state.reloader.close()
    }
  })

  it('stop cancels pending debounce timer without triggering reload', async (t) => {
    useFakeTimeout(t)
    const state = makeReloader()
    state.reloader.onAssetsChanged(['providers.json'])
    vi.advanceTimersByTime(100)
    state.reloader.stop()
    vi.advanceTimersByTime(500)
    await state.reloader.waitForInflight()
    assert.equal(state.reloadModelsCount, 0)
  })

  it('waitForInflight awaits already-started model & config reloads after stop', async (t) => {
    useFakeTimeout(t)
    const mStart = deferred<void>(), mGate = deferred<void>()
    let modelDone = false
    const { reloader } = makeReloader({
      reloadModels: async () => { mStart.resolve(); await mGate.promise; modelDone = true },
    })
    reloader.onAssetsChanged(['providers.json'])
    vi.advanceTimersByTime(200)
    await mStart.promise
    assert.equal(modelDone, false)
    reloader.stop()
    mGate.resolve()
    await reloader.waitForInflight()
    assert.equal(modelDone, true)

    const cStart = deferred<void>(), cGate = deferred<void>()
    const { reloader: cfgReloader } = makeReloader({
      reloadPluginConfig: async () => { cStart.resolve(); await cGate.promise },
    })
    cfgReloader.onAssetsChanged(['config.json'])
    await cStart.promise
    cfgReloader.stop()
    let drained = false
    const waiting = cfgReloader.waitForInflight().then(() => { drained = true })
    await Promise.resolve()
    assert.equal(drained, false)
    cGate.resolve()
    await waiting
    assert.equal(drained, true)
  })

  it('in-flight reload failure after stop notifies error, and rejects barrier if notifyError throws', async (t) => {
    useFakeTimeout(t)
    const failure = new Error('simulated reload failure during shutdown')
    const s1 = deferred<void>(), g1 = deferred<void>()
    const { reloader: r1, notifications } = makeReloader({
      reloadModels: async () => { s1.resolve(); await g1.promise },
    })
    r1.onAssetsChanged(['providers.json'])
    vi.advanceTimersByTime(200)
    await s1.promise
    r1.stop()
    g1.reject(failure)
    await r1.waitForInflight()
    assert.deepEqual(notifications, [{ title: 'Model config hot reload failed', error: failure }])

    const reportFailure = new Error('notification publish failed')
    const s2 = deferred<void>(), g2 = deferred<void>()
    const { reloader: r2 } = makeReloader({
      reloadModels: async () => { s2.resolve(); await g2.promise },
      notifyError: (title, error) => {
        assert.equal(title, 'Model config hot reload failed')
        assert.equal(error, failure)
        throw reportFailure
      },
    })
    r2.onAssetsChanged(['providers.json'])
    vi.advanceTimersByTime(200)
    await s2.promise
    r2.stop()
    const rejected = assert.rejects(r2.waitForInflight(), (err) => err === reportFailure)
    g2.reject(failure)
    await rejected
  })

  it('reports watcher errors via notifyError rather than failing silently', async () => {
    let onError: ((err: Error) => void) | undefined
    const { reloader, notifications } = makeReloader({
      createWatcher: (_dir, _onChange, opts) => {
        onError = opts.onError
        return { start() {}, close() {} }
      },
    })
    reloader.start()
    assert.ok(onError)
    const watcherErr = new Error('inotify watch limit reached')
    onError(watcherErr)
    assert.deepEqual(notifications, [{ title: 'Asset hot-reload watcher failed', error: watcherErr }])
    await reloader.close()
  })

  it('watches top-level dataDir non-recursively and attaches recursive watcher only to profiles/ (lazily once)', async (t) => {
    const dir = useTempDir(t, 'helmx-asset-reloader-targeted-')
    const profileDir = join(dir, 'profiles')
    await mkdir(profileDir, { recursive: true })
    await mkdir(join(dir, 'skills'), { recursive: true })
    await mkdir(join(dir, 'artifacts', '1'), { recursive: true })
    await mkdir(join(dir, 'installed-plugins', 'demo', 'node_modules'), { recursive: true })

    const created: Array<{ dir: string; recursive: boolean | undefined; onChange: (paths: string[]) => void }> = []
    let profileInvalidations = 0
    const createWatcher: AssetReloaderOptions['createWatcher'] = (watchDir, onChange, opts) => {
      created.push({ dir: watchDir, recursive: opts.recursive, onChange })
      return { start() {}, close() {} }
    }
    const state = makeReloader({
      dataDir: dir,
      invalidateProfiles: () => { profileInvalidations += 1 },
      createWatcher,
    })

    state.reloader.start()
    assert.equal(created.length, 2)
    assert.equal(created.find((w) => w.dir === dir)?.recursive, false)
    const profilesWatch = created.find((w) => w.dir === profileDir)
    assert.equal(profilesWatch?.recursive, true)
    assert.equal(created.some((w) => w.dir === join(dir, 'skills')), false)

    profilesWatch!.onChange(['assistant/profile.json'])
    assert.equal(profileInvalidations, 1)
    assert.equal(state.reloadModelsCount, 0)
    await state.reloader.close()

    await rm(profileDir, { recursive: true, force: true })
    created.length = 0
    const { reloader: lazy } = makeReloader({ dataDir: dir, createWatcher })
    lazy.start()
    const lazyRoot = created.find((w) => w.dir === dir)
    assert.ok(lazyRoot)
    assert.equal(created.some((w) => w.dir === profileDir), false)
    await mkdir(profileDir, { recursive: true })
    lazyRoot.onChange(['profiles'])
    assert.equal(created.filter((w) => w.dir === profileDir).length, 1)
    lazyRoot.onChange(['profiles'])
    assert.equal(created.filter((w) => w.dir === profileDir).length, 1)
    await lazy.close()
  })
})
