import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { JsonConfigFile, atomicWriteFile, copyFilePrivate } from '@helmx/env-io'
import { AccountService, CredentialService } from '@helmx/platform'
import { HelmxError } from '@helmx/protocol'
import { createHubHandler, type HttpEventHub, type KernelHttpTarget } from '@helmx/hub-http'
import { PluginHost } from '../src/plugins/index.js'
import { HelmxPluginConfigStore } from '../src/runtime/plugin-config-store.js'
import { createPluginHostBackendFixture, MemoryDocStore, useTempDir } from './helpers.js'

const errnoError = (code: string, message = `simulated system error (${code})`): NodeJS.ErrnoException =>
  Object.assign(new Error(message), { code, errno: -4048, syscall: 'rename' })

async function assertNoTmpLeftovers(dir: string): Promise<void> {
  const tmps = (await fsp.readdir(dir)).filter((name) => name.includes('.tmp'))
  assert.deepEqual(tmps, [], `tmp leftovers: ${tmps.join(', ')}`)
}

function assertBudgetExhausted(failure: NodeJS.ErrnoException, calls: number, totalMs: number, waitedMs: number): void {
  assert.ok(calls >= 2, `actual ${calls} calls`)
  const m = /still failed after (\d+) retries \/ (\d+)ms\)$/.exec(failure.message)
  assert.ok(m !== null, failure.message)
  assert.equal(Number(m[1]), calls - 1)
  assert.ok(Number(m[2]) >= totalMs)
  assert.ok(waitedMs < 10_000)
}

async function withWin32ContentionStub(fn: (stats: { getConfigReadCount: () => number; realReadFile: typeof fsp.readFile }) => Promise<void>) {
  const realPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const realReadFile = fsp.readFile.bind(fsp)
  const realRename = fsp.rename.bind(fsp)
  let activeConfigReaders = 0
  let configReadCount = 0

  const readStub = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    const isConfig = String(args[0]).endsWith('config.json')
    if (isConfig) { activeConfigReaders += 1; configReadCount += 1 }
    try {
      if (isConfig) await new Promise((r) => setTimeout(r, 2))
      return await realReadFile(...args)
    } finally {
      if (isConfig) activeConfigReaders -= 1
    }
  }) as typeof fsp.readFile)
  const renameStub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]).endsWith('config.json') && activeConfigReaders > 0) {
      throw errnoError('EPERM', 'EPERM: operation not permitted (active handle)')
    }
    return realRename(...args)
  })
  try {
    await fn({ getConfigReadCount: () => configReadCount, realReadFile })
  } finally {
    renameStub.mockRestore()
    readStub.mockRestore()
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  }
}

test('copyFilePrivate and atomicWriteFile bounded EPERM exhaustion: preserve code/diagnostics, clean tmp, never corrupt/fabricate target', async (t) => {
  const retry = { totalMs: 80, initialPollMs: 2, maxPollMs: 10 }
  const stub = vi.spyOn(fsp, 'rename').mockImplementation(async () => { throw errnoError('EPERM', 'EPERM: operation not permitted, rename') })
  try {
    // 1. copyFilePrivate over existing dest
    const d1 = useTempDir(t, 'helmx-copy-exhaust-')
    const src = join(d1, 'src.txt')
    const dest = join(d1, 'dest.txt')
    await fsp.writeFile(src, 'new-content', 'utf8')
    await fsp.writeFile(dest, 'old-content', 'utf8')
    let f1: NodeJS.ErrnoException | undefined
    const t1 = Date.now()
    await assert.rejects(copyFilePrivate(src, dest, { retry }), (err: unknown) => {
      assert.ok(err instanceof Error)
      f1 = err as NodeJS.ErrnoException
      return f1.code === 'EPERM' && err.message.includes('rename target transiently locked') && err.message.includes('still failed after')
    })
    assertBudgetExhausted(f1!, stub.mock.calls.length, retry.totalMs, Date.now() - t1)
    assert.equal(await fsp.readFile(dest, 'utf8'), 'old-content')
    await assertNoTmpLeftovers(d1)

    // 2. atomicWriteFile from missing target
    stub.mockClear()
    const d2 = useTempDir(t, 'helmx-atomic-posix-')
    const target = join(d2, 'config.json')
    let f2: NodeJS.ErrnoException | undefined
    const t2 = Date.now()
    await assert.rejects(atomicWriteFile(target, 'abc', { retry }), (err: unknown) => {
      assert.ok(err instanceof Error)
      f2 = err as NodeJS.ErrnoException
      return f2.code === 'EPERM' && err.message.includes('rename target transiently locked') && err.message.includes('still failed after')
    })
    assertBudgetExhausted(f2!, stub.mock.calls.length, retry.totalMs, Date.now() - t2)
    assert.equal(await fsp.readFile(target, 'utf8').then(() => 'exists', () => 'missing'), 'missing')
    await assertNoTmpLeftovers(d2)
  } finally {
    stub.mockRestore()
  }
})

test('Windows handle contention simulation (AccountService + HelmxPluginConfigStore + HTTP E2E plugin toggles) yields zero failures', async (t) => {
  await withWin32ContentionStub(async ({ getConfigReadCount, realReadFile }) => {
    // 1. Direct service concurrency
    const d1 = useTempDir(t, 'helmx-concurrent-win-')
    const auth1 = new AccountService(d1)
    const { token: tok1 } = await auth1.setup('win-concurrent-pw-123')
    const store1 = new HelmxPluginConfigStore({ config: new JsonConfigFile(join(d1, 'config.json')), secrets: new CredentialService(d1) })
    await store1.load()

    const [, verifyResults] = await Promise.all([
      Promise.all(Array.from({ length: 15 }, (_, i) => store1.setEnabled('builtin:magpie', i % 2 === 0))),
      Promise.all(Array.from({ length: 80 }, () => Promise.all([auth1.verifyToken(tok1), auth1.status()]))),
    ])
    for (const [ok, st] of verifyResults) assert.ok(ok && st.configured)
    assert.equal(store1.getEnabled('builtin:magpie'), true)
    assert.equal((JSON.parse(await realReadFile(join(d1, 'config.json'), 'utf8')) as { pluginEnabled?: Record<string, boolean> }).pluginEnabled?.['builtin:magpie'], true)
    await assertNoTmpLeftovers(d1)

    // 2. HTTP E2E reproduction through createHubHandler
    const d2 = useTempDir(t, 'helmx-http-win-toggle-')
    const auth2 = new AccountService(d2)
    const { token: tok2 } = await auth2.setup('http-e2e-password-123')
    const configStore = new HelmxPluginConfigStore({ config: new JsonConfigFile(join(d2, 'config.json')), secrets: new CredentialService(d2) })
    await configStore.load()
    const fixture = Object.assign(createPluginHostBackendFixture(), { emitEvent: () => {} })
    const host = new PluginHost({ dataDir: d2, host: fixture, docs: new MemoryDocStore(), config: configStore, buildProvider: createPluginBuildProvider() })
    try {
      await host.register({ id: 'builtin:magpie', name: 'magpie', version: '0.1.0', definePlugin: () => {} }, { enabled: false })
      await host.start()
      const events: HttpEventHub = { openStream: (): never => { throw new HelmxError('not_implemented', 'unwired', 501) } }
      const handler = createHubHandler({ dataDir: d2, auth: auth2, events, plugins: host } as unknown as KernelHttpTarget)
      const callHttp = (method: string, path: string) => handler(new Request(`http://127.0.0.1:3202${path}`, { method, headers: { authorization: `Bearer ${tok2}` } }))

      const readsBefore = getConfigReadCount()
      const [readResponses, toggleStatuses] = await Promise.all([
        Promise.all(Array.from({ length: 60 }, (_, i) => callHttp('GET', i % 2 === 0 ? '/api/plugins' : '/api/auth/status'))),
        (async () => {
          const statuses: number[] = []
          for (let i = 0; i < 6; i++) statuses.push((await callHttp('POST', i % 2 === 0 ? '/api/plugins/builtin:magpie/enable' : '/api/plugins/builtin:magpie/disable')).status)
          statuses.push((await callHttp('POST', '/api/plugins/builtin:magpie/enable')).status)
          return statuses
        })(),
      ])
      for (const res of readResponses) assert.equal(res.status, 200)
      assert.deepEqual(toggleStatuses, [200, 200, 200, 200, 200, 200, 200])
      assert.equal((JSON.parse(await realReadFile(join(d2, 'config.json'), 'utf8')) as { pluginEnabled?: Record<string, boolean> }).pluginEnabled?.['builtin:magpie'], true)
      assert.ok(getConfigReadCount() - readsBefore < 25)
      await assertNoTmpLeftovers(d2)
    } finally {
      await host.dispose().catch(() => {})
    }
  })
})
