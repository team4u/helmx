/**
 * `helmx` CLI wrapper directory port (`KernelRuntimeOptions.cliBin`, `CliBinDirectoryPort`): the kernel
 * carries no installer (the `<dataDir>/bin` layout, entrypoint resolution and shim dialects are Hub product
 * policy) and only runs the injected installer once at boot with its resolved `dataDir` + a warning publisher.
 * The returned directory is the single `cliBinDir` fact consumed by the EnvFabric factory's `cliBinDir` port
 * and the managed local `PATH` (tool deps). A bare kernel (no port) installs nothing and never writes
 * `<dataDir>/bin`; a reported failure keeps the fact `undefined` and reaches the EventHub as a `warning`
 * notification — never a fabricated directory, never a kernel-side fallback.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { createPlatform } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'
import { withTimeout } from '@helmx/test-kit'
import {
  KernelRuntime,
  type CliBinDirectoryHost,
  type EnvFabricFactory,
  type EnvFabricFactoryPorts,
} from '../src/runtime/index.js'
import { cleanupDir, deferred, makeTempDir } from './helpers.js'

/** Opens a kernel whose EnvFabric factory is wrapped so the kernel-owned ports handed to the fabric are observable. */
async function openWithCapturedFabricPorts(
  options: Omit<Parameters<typeof KernelRuntime.open>[0], 'execution'>,
): Promise<{ kernel: KernelRuntime; fabricPorts: () => EnvFabricFactoryPorts | undefined }> {
  let captured: EnvFabricFactoryPorts | undefined
  const execution: EnvFabricFactory = (ports) => {
    captured = ports
    return createEnvFabric(ports)
  }
  const kernel = await KernelRuntime.open({ ...options, execution })
  return { kernel, fabricPorts: () => captured }
}

describe('CliBinDirectoryPort: Hub-injected installer, kernel keeps only the directory fact', { timeout: 60_000 }, () => {
  it('runs the injected installer once with kernel host facts; its directory reaches cliBinDir, the fabric cliBinDir port and the local managed PATH', { timeout: 60_000 }, async (t) => {
    const root = await makeTempDir('helmx-cli-bin-port-')
    const dataDir = join(root, 'data')
    // Deliberately not `<dataDir>/bin`: the kernel takes whatever directory the Hub installer returns.
    const binDir = join(root, 'custom-cli-bin')
    await mkdir(binDir, { recursive: true })
    const hosts: CliBinDirectoryHost[] = []
    const { kernel, fabricPorts } = await openWithCapturedFabricPorts({
      platform: createPlatform,
      dataDir,
      cwd: root,
      autoResume: false,
      cliBin: async (host) => {
        hosts.push(host)
        return binDir
      },
    })
    try {
      assert.equal(hosts.length, 1, 'the installer runs exactly once at boot (NodeManager.initialize)')
      assert.equal(hosts[0]?.dataDir, dataDir, 'the kernel hands the installer its resolved data directory')
      assert.equal(typeof hosts[0]?.onWarning, 'function', 'the kernel hands the installer its warning publisher')
      assert.equal(kernel.nodes.cliBinDir, binDir)
      assert.equal(fabricPorts()?.cliBinDir(), binDir, 'the EnvFabric factory port reads the same directory fact')
      await assert.rejects(access(join(dataDir, 'bin')), 'the kernel itself never writes a wrapper layout')
      if (process.platform === 'win32') {
        t.skip('live PATH probe needs a POSIX shell; the Hub env-app suite covers the Windows shell path')
        return
      }
      const res = await kernel.nodes.execEnv({ command: 'echo "$PATH"', cwd: root })
      assert.equal(res.ok, true, res.output)
      assert.equal(
        res.output.trim().split(delimiter)[0],
        binDir,
        'the managed local PATH must start with the installed directory',
      )
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })

  it('bare kernel without cliBin: no installer runs, no wrapper dir appears, and both consumers report undefined', { timeout: 60_000 }, async (t) => {
    const root = await makeTempDir('helmx-cli-bin-bare-')
    const dataDir = join(root, 'data')
    const { kernel, fabricPorts } = await openWithCapturedFabricPorts({
      platform: createPlatform,
      dataDir,
      cwd: root,
      autoResume: false,
    })
    try {
      assert.equal(kernel.nodes.cliBinDir, undefined)
      assert.equal(fabricPorts()?.cliBinDir(), undefined)
      await assert.rejects(access(join(dataDir, 'bin')), 'a bare kernel must not fabricate a wrapper directory')
      if (process.platform === 'win32') {
        t.skip('live PATH probe needs a POSIX shell')
        return
      }
      const res = await kernel.nodes.execEnv({ command: 'echo "$PATH"', cwd: root })
      assert.equal(res.ok, true, res.output)
      assert.ok(!res.output.includes(dataDir), 'managed PATH stays untouched when no installer is composed')
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })

  it('installer failure: the kernel boots, cliBinDir stays undefined, and onWarning is wired to the EventHub notification channel', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-cli-bin-fail-')
    const dataDir = join(root, 'data')
    let host: CliBinDirectoryHost | undefined
    const { kernel, fabricPorts } = await openWithCapturedFabricPorts({
      platform: createPlatform,
      dataDir,
      cwd: root,
      autoResume: false,
      cliBin: async (h) => {
        host = h
        h.onWarning('Failed to generate helmx CLI wrapper script', 'EEXIST: file already exists, mkdir')
        return undefined
      },
    })
    try {
      assert.ok(host !== undefined, 'the installer was invoked')
      assert.equal(kernel.nodes.cliBinDir, undefined, 'a reported failure never yields a directory')
      assert.equal(fabricPorts()?.cliBinDir(), undefined)
      await assert.rejects(access(join(dataDir, 'bin')))
      // The publisher handed to the installer is the EventHub `notification` channel (late call proves the
      // wiring independently of boot-time delivery ordering).
      const received = deferred<unknown>()
      const off = kernel.onEvent('notification', (payload) => {
        received.resolve(payload)
      })
      try {
        host.onWarning('wrapper title', 'wrapper body')
        const payload = (await withTimeout(received.promise, 5_000, 'notification event was not published')) as {
          level?: string
          title?: string
          body?: string
        }
        assert.ok(payload.level === 'warning' && payload.title === 'wrapper title' && payload.body === 'wrapper body')
      } finally {
        off()
      }
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })
})
