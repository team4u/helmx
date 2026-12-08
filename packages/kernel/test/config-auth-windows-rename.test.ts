/**
 * Windows `config.json` rename EPERM protection: cross-layer regressions that need kernel code or guard an
 * initial state not covered elsewhere. The primitives under contention are covered in their owning packages
 * (`@helmx/env-io` `atomic-write.test.ts` for atomicWriteFile / atomicWriteJson transient retry and exhaustion from
 * an existing target; `@helmx/platform` `account-service.test.ts` for the AccountService snapshot cache and the
 * cold-read ABA guard). What remains here:
 * 1. `copyFilePrivate` (env-io, consumed by kernel artifact registration) shares the bounded rename budget: persistent
 *    EPERM preserves the code, attaches retry diagnostics, cleans tmp files and keeps the old destination intact;
 * 2. `atomicWriteFile` persistent EPERM starting from a missing target: bounded backoff still fails honestly and
 *    never fabricates the target (env-io's own exhaustion case starts from an existing target);
 * 3. Concurrency simulation: under simulated Windows handle contention, high-frequency AccountService verifyToken/status
 *    interleaved with the kernel plugin config store's setEnabled achieves zero failures;
 * 4. HTTP E2E reproduction of the same contention through `@helmx/hub-http` (zero 500s across reads and toggles).
 */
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
import { createPluginHostBackendFixture, MemoryDocStore, cleanupDir, makeTempDir } from './helpers.js'

function errnoError(code: string, message = `simulated system error (${code})`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, errno: -4048, syscall: 'rename' })
}

function fakePlatform(platform: NodeJS.Platform): () => void {
  const real = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: real, configurable: true })
}

async function withTempDir(prefix: string, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await makeTempDir(prefix)
  try {
    await fn(dir)
  } finally {
    await cleanupDir(dir).catch(() => {})
  }
}

async function assertNoTmpLeftovers(dir: string): Promise<void> {
  const entries = await fsp.readdir(dir)
  const tmps = entries.filter((name) => name.includes('.tmp'))
  assert.deepEqual(tmps, [], `must not leave temporary files behind: ${tmps.join(', ')}`)
}

/**
 * Budget semantics of a persistent-lock retry exhaustion. The retry loop gives up only at the first attempt at/after
 * its deadline, so the attempt count is host-dependent (Node on Windows fires `setTimeout` at ~15ms granularity, so
 * an 80ms budget fits ~7 attempts versus ~11 on Linux) and is not a contract; what is: at least one retry, the
 * self-reported exhaustion time reaching the budget, and reported retries === observed attempts - 1.
 */
function assertBudgetExhausted(failure: NodeJS.ErrnoException, calls: number, totalMs: number, waitedMs: number): void {
  assert.ok(calls >= 2, `must retry at least once before the budget expires, actual ${calls} calls`)
  const exhausted = /still failed after (\d+) retries \/ (\d+)ms\)$/.exec(failure.message)
  assert.ok(exhausted !== null, `diagnostics must report retries and elapsed time, got: ${failure.message}`)
  assert.equal(Number(exhausted[1]), calls - 1, 'reported retry count must match the observed attempts')
  assert.ok(Number(exhausted[2]) >= totalMs, `must keep retrying until the budget is exhausted, gave up after ${exhausted[2]}ms`)
  assert.ok(waitedMs < 10_000, `backoff must be bounded and converge quickly, actual ${waitedMs}ms`)
}

test('copyFilePrivate bounded exhaustion on persistent EPERM: preserve code, attach retry diagnostics, clean tmp, keep old destination intact', async () => {
  const stub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
    void args
    throw errnoError('EPERM', 'EPERM: operation not permitted, rename')
  })
  try {
    await withTempDir('helmx-copy-exhaust-', async (dir) => {
      const src = join(dir, 'src.txt')
      const dest = join(dir, 'dest.txt')
      await fsp.writeFile(src, 'new-content', 'utf8')
      await fsp.writeFile(dest, 'old-content', 'utf8')
      const retry = { totalMs: 80, initialPollMs: 2, maxPollMs: 10 }
      let failure: NodeJS.ErrnoException | undefined
      const startedAt = Date.now()
      await assert.rejects(
        copyFilePrivate(src, dest, { retry }),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          failure = err as NodeJS.ErrnoException
          return (
            failure.code === 'EPERM' &&
            err.message.includes('rename target transiently locked') &&
            err.message.includes('still failed after')
          )
        },
      )
      assert.ok(failure !== undefined)
      assertBudgetExhausted(failure, stub.mock.calls.length, retry.totalMs, Date.now() - startedAt)
      assert.equal(await fsp.readFile(dest, 'utf8'), 'old-content')
      await assertNoTmpLeftovers(dir)
    })
  } finally {
    stub.mockRestore()
  }
})

test('POSIX persistent EPERM (unified all-platform retry) still fails honestly after bounded backoff: code preserved, diagnostics attached, tmp cleaned, no target fabricated', async () => {
  const stub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
    void args
    throw errnoError('EPERM', 'EPERM: operation not permitted')
  })
  try {
    await withTempDir('helmx-atomic-posix-', async (dir) => {
      const target = join(dir, 'config.json')
      const retry = { totalMs: 80, initialPollMs: 2, maxPollMs: 10 }
      let failure: NodeJS.ErrnoException | undefined
      const startedAt = Date.now()
      await assert.rejects(
        atomicWriteFile(target, 'abc', { retry }),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          failure = err as NodeJS.ErrnoException
          return (
            failure.code === 'EPERM' &&
            err.message.includes('rename target transiently locked') &&
            err.message.includes('still failed after')
          )
        },
      )
      assert.ok(failure !== undefined)
      // Unified semantics: transient codes are retried on POSIX too (at least one retry, exhausted only at the budget).
      assertBudgetExhausted(failure, stub.mock.calls.length, retry.totalMs, Date.now() - startedAt)
      assert.equal(await fsp.readFile(target, 'utf8').then(() => 'exists', () => 'missing'), 'missing', 'failed write must not fabricate a target')
      await assertNoTmpLeftovers(dir)
    })
  } finally {
    stub.mockRestore()
  }
})

test('Windows handle contention simulation: high-frequency verifyToken/status concurrent with setEnabled yields zero failures', async () => {
  const restore = fakePlatform('win32')
  const realReadFile = fsp.readFile.bind(fsp)
  const realRename = fsp.rename.bind(fsp)
  let activeConfigReaders = 0

  const readStub = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    const isConfig = String(args[0]).endsWith('config.json')
    if (isConfig) activeConfigReaders += 1
    try {
      if (isConfig) await new Promise((r) => setTimeout(r, 2))
      return await realReadFile(...args)
    } finally {
      if (isConfig) activeConfigReaders -= 1
    }
  }) as typeof fsp.readFile)
  const renameStub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
    // If any config.json read handle is still open (simulating external reader handle lock), mimic Windows EPERM
    if (String(args[1]).endsWith('config.json') && activeConfigReaders > 0) {
      throw errnoError('EPERM', 'EPERM: operation not permitted (active handle)')
    }
    return realRename(...args)
  })

  try {
    await withTempDir('helmx-concurrent-win-', async (dir) => {
      const auth = new AccountService(dir)
      const { token } = await auth.setup('win-concurrent-pw-123')
      const cfg = new JsonConfigFile(join(dir, 'config.json'))
      const cred = new CredentialService(dir)
      const store = new HelmxPluginConfigStore({ config: cfg, secrets: cred })
      await store.load()

      const toggles = Array.from({ length: 15 }, (_, i) =>
        store.setEnabled('builtin:magpie', i % 2 === 0),
      )
      const verifications = Array.from({ length: 80 }, () =>
        Promise.all([auth.verifyToken(token), auth.status()]),
      )

      const [, verifyResults] = await Promise.all([
        Promise.all(toggles),
        Promise.all(verifications),
      ])

      for (const [ok, st] of verifyResults) {
        assert.equal(ok, true)
        assert.equal(st.configured, true)
      }
      assert.equal(store.getEnabled('builtin:magpie'), true)
      const persisted = JSON.parse(await realReadFile(join(dir, 'config.json'), 'utf8')) as {
        pluginEnabled?: Record<string, boolean>
      }
      assert.equal(persisted.pluginEnabled?.['builtin:magpie'], true)
      await assertNoTmpLeftovers(dir)
    })
  } finally {
    renameStub.mockRestore()
    readStub.mockRestore()
    restore()
  }
})

test('HTTP E2E reproduction: under Windows handle contention, concurrent GET /api/plugins + GET /api/auth/status and plugin toggles yield zero 500s', async () => {
  const restore = fakePlatform('win32')
  const realReadFile = fsp.readFile.bind(fsp)
  const realRename = fsp.rename.bind(fsp)
  let activeConfigReaders = 0
  let configReadCount = 0

  const readStub = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    const isConfig = String(args[0]).endsWith('config.json')
    if (isConfig) {
      activeConfigReaders += 1
      configReadCount += 1
    }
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
    await withTempDir('helmx-http-win-toggle-', async (dir) => {
      const auth = new AccountService(dir)
      const { token } = await auth.setup('http-e2e-password-123')
      const cfg = new JsonConfigFile(join(dir, 'config.json'))
      const cred = new CredentialService(dir)
      const configStore = new HelmxPluginConfigStore({ config: cfg, secrets: cred })
      await configStore.load()

      const fixture = createPluginHostBackendFixture()
      fixture.emitEvent = () => {}
      const host = new PluginHost({
        dataDir: dir,
        host: fixture,
        docs: new MemoryDocStore(),
        config: configStore,
        buildProvider: createPluginBuildProvider(),
      })
      try {
        await host.register({
          id: 'builtin:magpie',
          name: 'magpie',
          version: '0.1.0',
          definePlugin: () => {},
        }, { enabled: false })
        await host.start()

        const events: HttpEventHub = {
          openStream: (): never => {
            throw new HelmxError('not_implemented', 'global event stream is not wired in this fixture', 501)
          },
        }
        const kernel = {
          dataDir: dir,
          auth,
          events,
          plugins: host,
        } as unknown as KernelHttpTarget
        const handler = createHubHandler(kernel)

        const authHeaders = { authorization: `Bearer ${token}` }
        const callHttp = (method: string, path: string): Promise<Response> =>
          handler(new Request(`http://127.0.0.1:3202${path}`, { method, headers: authHeaders }))

        const readsBeforeBurst = configReadCount
        // Concurrently burst authenticated reads alongside sequential plugin toggles (reproducing original 3/3 500 report)
        const readBurst = Promise.all(
          Array.from({ length: 60 }, (_, i) =>
            callHttp('GET', i % 2 === 0 ? '/api/plugins' : '/api/auth/status'),
          ),
        )
        const toggleLoop = (async () => {
          const statuses: number[] = []
          for (let i = 0; i < 6; i++) {
            const res = await callHttp(
              'POST',
              i % 2 === 0 ? '/api/plugins/builtin:magpie/enable' : '/api/plugins/builtin:magpie/disable',
            )
            statuses.push(res.status)
          }
          // End in enabled=true
          const finalEnable = await callHttp('POST', '/api/plugins/builtin:magpie/enable')
          statuses.push(finalEnable.status)
          return statuses
        })()

        const [readResponses, toggleStatuses] = await Promise.all([readBurst, toggleLoop])
        for (const res of readResponses) {
          assert.equal(res.status, 200, `concurrent read must return 200, got ${res.status}`)
        }
        assert.deepEqual(
          toggleStatuses,
          [200, 200, 200, 200, 200, 200, 200],
          'all toggle persistence calls must succeed with 200',
        )
        const persisted = JSON.parse(await realReadFile(join(dir, 'config.json'), 'utf8')) as {
          pluginEnabled?: Record<string, boolean>
        }
        assert.equal(persisted.pluginEnabled?.['builtin:magpie'], true)
        // Verify the account snapshot cache drastically reduces disk reads (60 concurrent reads + 7 toggles << 67+ reads)
        assert.ok(configReadCount - readsBeforeBurst < 25, `read count should drop sharply, got ${configReadCount - readsBeforeBurst}`)
        await assertNoTmpLeftovers(dir)
      } finally {
        await host.dispose().catch(() => {})
      }
    })
  } finally {
    renameStub.mockRestore()
    readStub.mockRestore()
    restore()
  }
})
