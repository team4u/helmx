import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { access, mkdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { createEnvFabric } from '@helmx/envfabric'
import { withTimeout } from '@helmx/test-kit'
import type { CliBinDirectoryHost, EnvFabricFactoryPorts } from '../src/runtime/index.js'
import { deferred, useTempDir, type CleanupRegistrar } from './helpers.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

async function openCaptured(t: CleanupRegistrar, dataDir: string, cwd: string, cliBin?: (h: CliBinDirectoryHost) => Promise<string | undefined>) {
  let captured: EnvFabricFactoryPorts | undefined
  const kernel = await openTestRuntime(t, {
    dir: dataDir, cwd, useFaux: false, autoResume: false,
    ...(cliBin !== undefined ? { cliBin } : {}),
    execution: (ports) => { captured = ports; return createEnvFabric(ports) },
  })
  return { kernel, fabricPorts: () => captured }
}

describe('CliBinDirectoryPort: Hub-injected installer, kernel keeps only the directory fact', () => {
  it('injected installer runs once, reaches cliBinDir/fabric/local PATH; bare kernel installs nothing', async (t) => {
    const root = useTempDir(t, 'helmx-cli-bin-port-')
    const dataDir = join(root, 'data')
    const binDir = join(root, 'custom-cli-bin')
    await mkdir(binDir, { recursive: true })
    const hosts: CliBinDirectoryHost[] = []

    const { kernel, fabricPorts } = await openCaptured(t, dataDir, root, async (h) => { hosts.push(h); return binDir })
    assert.equal(hosts.length, 1)
    assert.equal(hosts[0]?.dataDir, dataDir)
    assert.equal(typeof hosts[0]?.onWarning, 'function')
    assert.equal(kernel.nodes.cliBinDir, binDir)
    assert.equal(fabricPorts()?.cliBinDir(), binDir)
    await assert.rejects(access(join(dataDir, 'bin')))

    // Bare kernel without cliBin
    const bareData = join(root, 'bare-data')
    const bare = await openCaptured(t, bareData, root)
    assert.equal(bare.kernel.nodes.cliBinDir, undefined)
    assert.equal(bare.fabricPorts()?.cliBinDir(), undefined)
    await assert.rejects(access(join(bareData, 'bin')))

    if (process.platform === 'win32') {
      t.skip('live PATH probe needs a POSIX shell; Hub env-app suite covers Windows shell path')
      return
    }
    const r1 = await kernel.nodes.execEnv({ command: 'echo "$PATH"', cwd: root })
    assert.ok(r1.ok && r1.output.trim().split(delimiter)[0] === binDir, r1.output)
    const r2 = await bare.kernel.nodes.execEnv({ command: 'echo "$PATH"', cwd: root })
    assert.ok(r2.ok && !r2.output.includes(bareData), r2.output)
  })

  it('installer failure keeps cliBinDir undefined and wires onWarning to EventHub notification channel', async (t) => {
    const root = useTempDir(t, 'helmx-cli-bin-fail-')
    const dataDir = join(root, 'data')
    let host: CliBinDirectoryHost | undefined
    const { kernel, fabricPorts } = await openCaptured(t, dataDir, root, async (h) => {
      host = h
      h.onWarning('Failed to generate helmx CLI wrapper script', 'EEXIST: file already exists, mkdir')
      return undefined
    })
    assert.ok(host !== undefined)
    assert.equal(kernel.nodes.cliBinDir, undefined)
    assert.equal(fabricPorts()?.cliBinDir(), undefined)
    await assert.rejects(access(join(dataDir, 'bin')))

    const received = deferred<{ level?: string; title?: string; body?: string }>()
    const off = kernel.onEvent('notification', (payload) => received.resolve(payload as never))
    try {
      host.onWarning('wrapper title', 'wrapper body')
      const payload = await withTimeout(received.promise, 5_000, 'notification event not published')
      assert.deepEqual({ level: payload.level, title: payload.title, body: payload.body }, { level: 'warning', title: 'wrapper title', body: 'wrapper body' })
    } finally {
      off()
    }
  })
})
