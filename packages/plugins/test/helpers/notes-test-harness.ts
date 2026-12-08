/**
 * Shared test harness & binary fixtures for `builtin:notes` unit, filesystem,
 * Git history, HTTP asset route, and real `KernelRuntime` integration tests.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { TestContext } from 'vitest'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  createEnvFabric,
  createLocalExecutionEnv,
  createReadOnlyGitHistory,
  createScopedNodeFs,
  createTargetLock,
  type EnvFabric,
  type NodeMetadata,
} from '@helmx/envfabric'
import { createHubHandler } from '@helmx/hub-http'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  HelmxError,
  type HelmxHostReadOnlyGitHistoryApi,
  type ScopedFsTarget,
  type ScopedNodeFs,
} from '@helmx/protocol'
import { canonicalPathForCompare } from '@helmx/test-kit/node'
import { createNotesPlugin, type CreateNotesPluginOptions } from '../../src/notes.js'
import {
  openVaultAssetStreamWithFs,
  type ScanNodeTreeFn,
  type VaultAssetFsLockDeps,
} from '../../src/notes/assets.js'
import { NOTES_META_DOC, NOTES_PLUGIN_ID, type NotesMetaDoc } from '../../src/notes/contracts.js'
import {
  cleanupDir,
  makeTempDir,
  openMinimalRuntime,
} from './plugin-test-env.js'

type MinimalRuntimeHandle = Awaited<ReturnType<typeof openMinimalRuntime>>
type MinimalRuntimePlugin = Parameters<typeof openMinimalRuntime>[0][number]
type FauxProviderHandle = ReturnType<typeof fauxProvider>

const execFileAsync = promisify(execFile)

// Minimal valid magic-byte fixtures for MIME sniffing & HTTP asset tests.
export const PNG_1X1_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])
export const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
export const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
export const GIF89_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
export const GIF87_BYTES = new TextEncoder().encode('GIF87a\x01\x00\x01\x00')
export const WEBP_BYTES = new TextEncoder().encode('RIFF\x24\x00\x00\x00WEBPVP8 ')
export const WAV_BYTES = new TextEncoder().encode('RIFF\x24\x00\x00\x00WAVEfmt ')
export const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n%binary\n')
export const MP3_ID3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
export const MP3_FRAME_BYTES = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00])
export const OGG_BYTES = new TextEncoder().encode('OggS\x00\x02\x00\x00')
export const AVIF_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
])
export const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x6d, 0x70, 0x34, 0x31, 0x00, 0x00, 0x00, 0x00,
])
export const WEBM_BYTES = new Uint8Array([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
])
export const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
)
export const HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>')

export function assertThrowsValidation(fn: () => unknown, label?: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof Error && (err as HelmxError).code === 'validation_error' && (err as HelmxError).status === 400,
    label,
  )
}

export async function writeTestFiles(
  rootDir: string,
  files: Record<string, string | Uint8Array>,
): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(rootDir, ...relPath.split('/'))
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }
}

export async function openNotesTestDir(
  t: TestContext,
  prefix = 'helmx-notes-test-',
  files?: Record<string, string | Uint8Array>,
): Promise<string> {
  const dir = await makeTempDir(prefix)
  t.onTestFinished(async () => {
    await cleanupDir(dir)
  })
  if (files !== undefined) await writeTestFiles(dir, files)
  return dir
}

export interface NotesFsHost {
  fsFor: (rootPath: string) => ScopedNodeFs
  scanNodeTree: ScanNodeTreeFn
  withTargetLock: VaultAssetFsLockDeps['withTargetLock']
  lockDeps: (signal?: AbortSignal) => VaultAssetFsLockDeps
  readOnlyGitHistory: HelmxHostReadOnlyGitHistoryApi
}

export async function openNotesFsHost(t: TestContext): Promise<NotesFsHost> {
  const fabric = createEnvFabric({})
  t.onTestFinished(async () => {
    await fabric.dispose()
  })
  const execution = fabric.execution
  const withTargetLock: VaultAssetFsLockDeps['withTargetLock'] = (target, fn, opts) =>
    execution.withTargetLock(target, fn, opts)
  return {
    fsFor: (rootPath) => execution.scopedFs({ nodeId: 'local', rootPath }),
    scanNodeTree: (nodeId, rootPath, opts, signal) => execution.scanTree(nodeId, rootPath, opts, signal),
    withTargetLock,
    lockDeps: (signal) => ({ withTargetLock, ...(signal !== undefined ? { signal } : {}) }),
    readOnlyGitHistory: execution.readOnlyGitHistory,
  }
}

export async function streamReadAsset(
  fs: ScopedNodeFs,
  relPath: string,
  options: { allowAnyVaultFolder?: boolean } = {},
): Promise<{ bytes: Uint8Array; mime: string; inlineSafe: boolean; size: number }> {
  const { streamRes } = await openVaultAssetStreamWithFs(fs, relPath, options)
  const bytes = new Uint8Array(await new Response(streamRes.stream).arrayBuffer())
  return { bytes, mime: streamRes.mimeType, inlineSafe: streamRes.inlineSafe, size: streamRes.size }
}

export async function runGit(cwd: string, args: string[]): Promise<string> {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    windowsHide: true,
  })
  return stdout.trim()
}

export interface NotesAssetsHttpHarness {
  handler: ReturnType<typeof createHubHandler>
  routeBase: string
  authHeaders: Record<string, string>
  token: string
  dispose: () => void
}

export function createNotesAssetsHttpHarness(
  kernel: KernelRuntime,
  options: { token?: string; fullHub?: boolean } = {},
): NotesAssetsHttpHarness {
  const routeBase = `http://localhost/api/plugins/${encodeURIComponent(NOTES_PLUGIN_ID)}/routes/assets`
  if (options.fullHub === true) {
    const cred = kernel.processTokens.createProcessToken()
    return {
      handler: createHubHandler(kernel),
      routeBase,
      authHeaders: { authorization: `Bearer ${cred.token}` },
      token: cred.token,
      dispose: () => cred.dispose(),
    }
  }
  const token = options.token ?? 'test-notes-bearer-token'
  const handler = createHubHandler({
    auth: {
      verifyToken: async (candidate: string) => candidate === token,
      status: async () => ({ configured: true }),
      setup: async () => {
        throw new Error('unused')
      },
      login: async () => {
        throw new Error('unused')
      },
    },
    plugins: kernel.plugins,
    stash: kernel.stash,
  } as unknown as Parameters<typeof createHubHandler>[0])
  return {
    handler,
    routeBase,
    authHeaders: { authorization: `Bearer ${token}` },
    token,
    dispose: () => {},
  }
}

export type NotesRuntimeHarness = MinimalRuntimeHandle & {
  vaultDir: string
  invoke: <T = unknown>(
    actionId: string,
    input?: Record<string, unknown>,
    ctx?: Parameters<KernelRuntime['plugins']['invokeAction']>[3],
    opts?: Parameters<KernelRuntime['plugins']['invokeAction']>[4],
  ) => Promise<T>
  readRev: () => number
  seedFiles: (files: Record<string, string | Uint8Array>, baseDir?: string) => Promise<void>
}

export async function openNotesTestVault(
  t: TestContext,
  options: {
    prefix?: string
    dataDir?: string
    pluginOptions?: CreateNotesPluginOptions
    extraPlugins?: MinimalRuntimePlugin[]
    files?: Record<string, string | Uint8Array>
  } = {},
): Promise<NotesRuntimeHarness> {
  const rt = await openMinimalRuntime(
    [createNotesPlugin(options.pluginOptions), ...(options.extraPlugins ?? [])],
    {
      prefix: options.prefix ?? 'helmx-notes-vault-',
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    },
  )
  t.onTestFinished(async () => {
    await rt.close()
  })
  const vaultDir = path.join(rt.dataDir, 'notes')
  if (options.files !== undefined) await writeTestFiles(vaultDir, options.files)
  return {
    ...rt,
    vaultDir,
    invoke: <T = unknown>(
      actionId: string,
      input: Record<string, unknown> = {},
      ctx?: Parameters<KernelRuntime['plugins']['invokeAction']>[3],
      opts?: Parameters<KernelRuntime['plugins']['invokeAction']>[4],
    ) => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, actionId, input, ctx, opts) as Promise<T>,
    readRev: () => (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc | undefined)?.rev ?? 0,
    seedFiles: (files, baseDir = vaultDir) => writeTestFiles(baseDir, files),
  }
}

export interface SimulatedRemoteNodeSpec {
  nodeId: string
  platform: 'linux' | 'darwin' | 'win32'
  online: boolean
  pathMap?: Array<{ virtualRoot: string; backingDir: string }>
}

const SINGLE_PATH_ENV_METHODS = new Set([
  'fileInfo',
  'readFile',
  'readTextFile',
  'readBinaryFile',
  'writeFile',
  'writeTextFile',
  'writeBinaryFile',
  'openBinary',
  'openBinaryReader',
  'writeBinary',
  'mkdir',
  'delete',
  'deleteFile',
  'listDir',
  'remove',
])

export function createSimulatedRemoteFabricFactory(specs: SimulatedRemoteNodeSpec[]) {
  const byId = new Map(specs.map((s) => [s.nodeId, s]))
  const nodeListeners = new Set<(nodeId: string, online: boolean) => void>()

  const translatePath = (nodeId: string, remotePath: string): string => {
    const spec = byId.get(nodeId)
    if (spec?.pathMap === undefined) return remotePath
    const normalizedInput = remotePath.replace(/\\/g, '/')
    for (const mapping of spec.pathMap) {
      const normalizedVirtual = mapping.virtualRoot.replace(/\\/g, '/').replace(/\/+$/, '')
      if (normalizedInput.toLowerCase() === normalizedVirtual.toLowerCase()) return mapping.backingDir
      if (normalizedInput.toLowerCase().startsWith(`${normalizedVirtual.toLowerCase()}/`)) {
        return path.join(mapping.backingDir, ...normalizedInput.slice(normalizedVirtual.length + 1).split('/'))
      }
    }
    return remotePath
  }

  const makeMeta = (spec: SimulatedRemoteNodeSpec): NodeMetadata =>
    Object.freeze({
      nodeId: spec.nodeId,
      platform: spec.platform,
      hostname: `${spec.nodeId}.test`,
      connectedAt: Date.now(),
      lastSeenAt: Date.now(),
      upgradeSupport: Object.freeze({ check: false, upgrade: false }),
    })

  const factory = (opts: Parameters<typeof createEnvFabric>[0]): EnvFabric => {
    const base = createEnvFabric(opts)

    const assertRemoteOnline = (nodeId: string): SimulatedRemoteNodeSpec | undefined => {
      const spec = byId.get(nodeId)
      if (spec !== undefined && !spec.online) {
        throw new HelmxError('node_offline', `Node '${nodeId}' is offline`, 409, { nodeId })
      }
      return spec
    }

    const platformOf = (nodeId: string) => {
      const spec = byId.get(nodeId)
      return spec !== undefined ? (spec.online ? spec.platform : undefined) : base.execution.nodePlatformOf(nodeId)
    }

    const withTargetLock = createTargetLock({ nodePlatformOf: platformOf })

    const envForSim = (nodeId: string, cwd: string) => {
      assertRemoteOnline(nodeId)
      const spec = byId.get(nodeId)
      const localEnv = createLocalExecutionEnv({ cwd: translatePath(nodeId, cwd) })
      if (spec?.pathMap === undefined) return localEnv
      const toHost = (p: string): string => translatePath(nodeId, p)
      const comparablePath = (p: string): string =>
        canonicalPathForCompare(p) ?? p.replace(/\\/g, '/').replace(/\/+$/, '')
      const toVirtual = (hostPath: string): string => {
        const normHost = comparablePath(hostPath)
        for (const m of spec.pathMap!) {
          const normBacking = comparablePath(m.backingDir)
          if (normHost === normBacking) return m.virtualRoot
          if (normHost.startsWith(`${normBacking}/`)) {
            const rel = normHost.slice(normBacking.length + 1).replace(/\//g, '\\')
            return `${m.virtualRoot.replace(/[\\/]+$/, '')}\\${rel}`
          }
        }
        return hostPath
      }
      return new Proxy(localEnv, {
        get(target, prop) {
          if (prop === 'canonicalPath') {
            return async (p: string, ctx: unknown) => {
              const res = await target.canonicalPath(toHost(p), ctx as never)
              return res.ok ? { ok: true as const, value: toVirtual(res.value) } : res
            }
          }
          if (typeof prop === 'string' && SINGLE_PATH_ENV_METHODS.has(prop)) {
            const fn = Reflect.get(target, prop, target) as (...args: unknown[]) => unknown
            return (p: string, ...rest: unknown[]) => fn.call(target, toHost(p), ...rest)
          }
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }

    const scopedFsForSim = (target: ScopedFsTarget) => {
      if (!byId.has(target.nodeId)) return base.execution.scopedFs(target)
      return createScopedNodeFs(
        {
          isOnline: (nid) => byId.get(nid)?.online ?? false,
          nodePlatformOf: (nid) => {
            const s = byId.get(nid)
            return s?.online ? s.platform : undefined
          },
          envFor: envForSim,
          scanTree: async (nid, rp, scanOpts, signal) => {
            assertRemoteOnline(nid)
            return base.execution.scanTree('local', translatePath(nid, rp), scanOpts, signal)
          },
          withTargetLock,
        },
        target,
      )
    }

    const isOnline = (nodeId: string): boolean => {
      const spec = byId.get(nodeId)
      return spec !== undefined ? spec.online : base.execution.isOnline(nodeId)
    }

    const readOnlyGitHistory = createReadOnlyGitHistory({
      isOnline,
      nodePlatformOf: platformOf,
      envFor: (nodeId, cwd) => (byId.has(nodeId) ? envForSim(nodeId, cwd) : base.execution.envFor(nodeId, cwd)),
      scopedFs: scopedFsForSim,
      withTargetLock,
    })

    const execution: EnvFabric['execution'] = {
      ...base.execution,
      isOnline,
      nodePlatformOf: platformOf,
      envFor: (nodeId, cwd) => (byId.has(nodeId) ? envForSim(nodeId, cwd) : base.execution.envFor(nodeId, cwd)),
      withTargetLock,
      async scanTree(nodeId, rootPath, scanOpts, signal) {
        if (!byId.has(nodeId)) return base.execution.scanTree(nodeId, rootPath, scanOpts, signal)
        assertRemoteOnline(nodeId)
        return base.execution.scanTree('local', translatePath(nodeId, rootPath), scanOpts, signal)
      },
      scopedFs: scopedFsForSim,
      readOnlyGitHistory: {
        detectRepo: (nodeId, repoRoot, signal) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.detectRepo(nodeId, translatePath(nodeId, repoRoot), signal)
            : base.execution.readOnlyGitHistory.detectRepo(nodeId, repoRoot, signal),
        initRepo: (nodeId, repoRoot, signal) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.initRepo(nodeId, translatePath(nodeId, repoRoot), signal)
            : base.execution.readOnlyGitHistory.initRepo(nodeId, repoRoot, signal),
        commitPaths: (nodeId, repoRoot, relPaths, message, optsCommit) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.commitPaths(nodeId, translatePath(nodeId, repoRoot), relPaths, message, optsCommit)
            : base.execution.readOnlyGitHistory.commitPaths(nodeId, repoRoot, relPaths, message, optsCommit),
        listFileHistory: (nodeId, repoRoot, relPath, optsHist) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.listFileHistory(nodeId, translatePath(nodeId, repoRoot), relPath, optsHist)
            : base.execution.readOnlyGitHistory.listFileHistory(nodeId, repoRoot, relPath, optsHist),
        readFileRevision: (nodeId, repoRoot, relPath, rev, optsRev) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.readFileRevision(nodeId, translatePath(nodeId, repoRoot), relPath, rev, optsRev)
            : base.execution.readOnlyGitHistory.readFileRevision(nodeId, repoRoot, relPath, rev, optsRev),
      },
    }

    const control: EnvFabric['control'] = {
      ...base.control,
      get(nodeId) {
        const spec = byId.get(nodeId)
        return spec !== undefined ? (spec.online ? makeMeta(spec) : undefined) : base.control.get(nodeId)
      },
      list: () => [...base.control.list(), ...[...byId.values()].filter((s) => s.online).map(makeMeta)],
      onNodeChanged(listener) {
        nodeListeners.add(listener)
        const unsubBase = base.control.onNodeChanged(listener)
        return () => {
          nodeListeners.delete(listener)
          unsubBase()
        }
      },
    }

    return {
      execution,
      control,
      debugBaseCount: () => base.debugBaseCount(),
      debugBases: () => base.debugBases(),
      dispose: () => base.dispose(),
    }
  }

  return {
    factory,
    setOnline(nodeId: string, online: boolean): void {
      const spec = byId.get(nodeId)
      if (spec === undefined || spec.online === online) return
      spec.online = online
      for (const listener of nodeListeners) listener(nodeId, online)
    },
  }
}

export async function openSimulatedRemoteKernel(options: {
  dataDir: string
  simFactory: (opts: Parameters<typeof createEnvFabric>[0]) => EnvFabric
  nodeIds?: string[]
  pluginOptions?: CreateNotesPluginOptions
  providers?: Parameters<typeof KernelRuntime.open>[0]['providers']
}): Promise<{ kernel: KernelRuntime; faux: FauxProviderHandle }> {
  const faux = fauxProvider()
  const kernel = await KernelRuntime.open({
    execution: options.simFactory,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir: options.dataDir,
    cwd: options.dataDir,
    model: 'faux/faux-1',
    providers: options.providers ?? [faux.provider],
    autoResume: false,
  })
  for (const nodeId of options.nodeIds ?? []) {
    await kernel.nodes.issueNodeToken(nodeId)
  }
  await kernel.plugins.register(createNotesPlugin(options.pluginOptions))
  await kernel.start()
  return { kernel, faux }
}
