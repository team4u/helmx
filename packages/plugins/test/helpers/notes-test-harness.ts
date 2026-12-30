/**
 * Shared test harness & binary fixtures for `builtin:notes` tests.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { TestContext } from 'vitest'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  createEnvFabric, createLocalExecutionEnv, createReadOnlyGitHistory, createScopedNodeFs,
  createTargetLock, type EnvFabric, type NodeMetadata,
} from '@helmx/envfabric'
import { createHubHandler } from '@helmx/hub-http'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { HelmxError, NODE_RPC_OFFER, negotiateNodeProtocol, type HelmxHostReadOnlyGitHistoryApi, type PluginChannelConnection, type ScopedFsTarget, type ScopedNodeFs } from '@helmx/protocol'
import { canonicalPathForCompare } from '@helmx/test-kit/node'
import type { NoteAction, ActionOutput } from '../../src/notes/actions.js'
import { createNotesPlugin } from '../../src/notes.js'
import { openVaultAssetStreamWithFs, type ScanNodeTreeFn, type VaultAssetFsLockDeps } from '../../src/notes/assets.js'
import { NOTES_META_DOC, NOTES_PLUGIN_ID, type NotesMetaDoc } from '../../src/notes/contracts.js'
import { cleanupDir, makeTempDir, openMinimalRuntime } from './plugin-test-env.js'

const execFileAsync = promisify(execFile)
const te = new TextEncoder()

export const PNG_1X1_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])
export const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
export const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
export const GIF89_BYTES = te.encode('GIF89a\x01\x00\x01\x00')
export const GIF87_BYTES = te.encode('GIF87a\x01\x00\x01\x00')
export const WEBP_BYTES = te.encode('RIFF\x24\x00\x00\x00WEBPVP8 ')
export const WAV_BYTES = te.encode('RIFF\x24\x00\x00\x00WAVEfmt ')
export const PDF_BYTES = te.encode('%PDF-1.7\n%binary\n')
export const MP3_ID3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
export const MP3_FRAME_BYTES = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00])
export const OGG_BYTES = te.encode('OggS\x00\x02\x00\x00')
export const AVIF_BYTES = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0])
export const MP4_BYTES = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x6d, 0x70, 0x34, 0x31, 0, 0, 0, 0])
export const WEBM_BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d])
export const SVG_BYTES = te.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
export const HTML_BYTES = te.encode('<!DOCTYPE html><html><script>alert(1)</script></html>')

export function assertThrowsValidation(fn: () => unknown, label?: string): void {
  assert.throws(fn, (err: unknown) => err instanceof Error && (err as HelmxError).code === 'validation_error' && (err as HelmxError).status === 400, label)
}

export async function writeTestFiles(rootDir: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(rootDir, ...relPath.split('/'))
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }
}

export async function openNotesTestDir(t: TestContext, prefix = 'helmx-notes-test-', files?: Record<string, string | Uint8Array>): Promise<string> {
  const dir = await makeTempDir(prefix)
  t.onTestFinished(() => cleanupDir(dir))
  if (files) await writeTestFiles(dir, files)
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
  t.onTestFinished(() => fabric.dispose())
  const ex = fabric.execution
  const withTargetLock: VaultAssetFsLockDeps['withTargetLock'] = (target, fn, opts) => ex.withTargetLock(target, fn, opts)
  return {
    fsFor: (rootPath) => ex.scopedFs({ nodeId: 'local', rootPath }),
    scanNodeTree: (nodeId, rootPath, opts, signal) => ex.scanTree(nodeId, rootPath, opts, signal),
    withTargetLock,
    lockDeps: (signal) => ({ withTargetLock, ...(signal ? { signal } : {}) }),
    readOnlyGitHistory: ex.readOnlyGitHistory,
  }
}

export async function streamReadAsset(fs: ScopedNodeFs, relPath: string, options: { allowAnyVaultFolder?: boolean } = {}) {
  const { streamRes } = await openVaultAssetStreamWithFs(fs, relPath, options)
  return { bytes: new Uint8Array(await new Response(streamRes.stream).arrayBuffer()), mime: streamRes.mimeType, inlineSafe: streamRes.inlineSafe, size: streamRes.size }
}

export async function runGit(cwd: string, args: string[]): Promise<string> {
  const env = { ...process.env }
  delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_INDEX_FILE
  const { stdout } = await execFileAsync('git', args, {
    cwd, windowsHide: true,
    env: { ...env, GIT_AUTHOR_NAME: 'Test Author', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test Author', GIT_COMMITTER_EMAIL: 'test@example.com' },
  })
  return stdout.trim()
}

export function createNotesAssetsHttpHarness(kernel: KernelRuntime, options: { token?: string; fullHub?: boolean } = {}) {
  const routeBase = `http://localhost/api/plugins/${encodeURIComponent(NOTES_PLUGIN_ID)}/routes/assets`
  if (options.fullHub) {
    const token = options.token
    assert.ok(token)
    return { handler: createHubHandler(kernel), routeBase, authHeaders: { authorization: `Bearer ${token}` }, token, dispose: () => {} }
  }
  const token = options.token ?? 'test-notes-bearer-token'
  const handler = createHubHandler({
    auth: { verifyToken: async (c: string) => c === token, status: async () => ({ configured: true }), setup: async () => { throw new Error('unused') }, login: async () => { throw new Error('unused') } },
    plugins: kernel.plugins, stash: kernel.stash,
  } as unknown as Parameters<typeof createHubHandler>[0])
  return { handler, routeBase, authHeaders: { authorization: `Bearer ${token}` }, token, dispose: () => {} }
}

type WatchFrame = { type: 'ready'; mode: string } | { type: 'changed'; paths: string[]; tree: boolean; overflow: boolean } | { type: 'failed'; code: string }

export async function attachNotesWatch(h: Awaited<ReturnType<typeof openNotesTestVault>>, scope: unknown) {
  const host = h.kernel.plugins
  const { ticket } = await host.withInvocation({ surface: 'http', authKind: 'user' }, undefined,
    () => host.issueChannelTicket(NOTES_PLUGIN_ID, 'watch', scope, { authKind: 'user' }))
  const grant = host.consumeChannelTicket(NOTES_PLUGIN_ID, 'watch', ticket)
  const frames: WatchFrame[] = []
  const listeners = new Set<(code: number, reason: string) => void>()
  let closed = false
  const connection: PluginChannelConnection = {
    send(data) { frames.push(JSON.parse(String(data))) },
    onMessage: () => () => {}, bufferedAmount: () => 0,
    onClose(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      for (const f of listeners) f(code, reason)
    },
  }
  await grant.attach(connection)
  return { frames, close: () => connection.close(), closed: () => closed }
}

// Inputs stay open for rejection tests. Output types always follow the registered action.
export function notesInvoker(kernel: KernelRuntime) {
  type Invoke = Parameters<KernelRuntime['plugins']['invokeAction']>
  return <K extends NoteAction>(id: K, input: Record<string, unknown> = {}, ctx?: Invoke[3], opts?: Invoke[4]) =>
    kernel.plugins.invokeAction(NOTES_PLUGIN_ID, id, input, ctx, opts) as Promise<ActionOutput<K>>
}

export async function openNotesTestVault(t: TestContext, options: {
  prefix?: string; dataDir?: string
  extraPlugins?: Parameters<typeof openMinimalRuntime>[0]; files?: Record<string, string | Uint8Array>
} = {}) {
  const rt = await openMinimalRuntime([createNotesPlugin(), ...(options.extraPlugins ?? [])], {
    prefix: options.prefix ?? 'helmx-notes-vault-', ...(options.dataDir ? { dataDir: options.dataDir } : {}),
  })
  t.onTestFinished(() => rt.close())
  const vaultDir = path.join(rt.dataDir, 'notes')
  if (options.files) await writeTestFiles(vaultDir, options.files)
  return {
    ...rt, vaultDir,
    invoke: notesInvoker(rt.kernel),
    readRev: () => (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc | undefined)?.rev ?? 0,
    seedFiles: (files: Record<string, string | Uint8Array>, baseDir = vaultDir) => writeTestFiles(baseDir, files),
  }
}

export interface SimulatedRemoteNodeSpec {
  nodeId: string; platform: 'linux' | 'darwin' | 'win32'; online: boolean; connectedAt?: number
  pathMap?: Array<{ virtualRoot: string; backingDir: string }>
}

const SINGLE_PATH_ENV_METHODS = new Set([
  'fileInfo', 'readFile', 'readTextFile', 'readBinaryFile', 'writeFile', 'writeFileCas', 'writeTextFile',
  'writeBinaryFile', 'openBinary', 'openBinaryReader', 'writeBinary', 'mkdir', 'delete', 'deleteFile', 'listDir', 'remove',
])

export function createSimulatedRemoteFabricFactory(specs: SimulatedRemoteNodeSpec[]) {
  const byId = new Map(specs.map((s) => [s.nodeId, s]))
  const nodeListeners = new Set<(nodeId: string, online: boolean) => void>()
  const translatePath = (nodeId: string, remotePath: string): string => {
    const spec = byId.get(nodeId)
    if (!spec?.pathMap) return remotePath
    const normIn = remotePath.replace(/\\/g, '/')
    for (const m of spec.pathMap) {
      const normV = m.virtualRoot.replace(/\\/g, '/').replace(/\/+$/, '')
      if (normIn.toLowerCase() === normV.toLowerCase()) return m.backingDir
      if (normIn.toLowerCase().startsWith(`${normV.toLowerCase()}/`)) return path.join(m.backingDir, ...normIn.slice(normV.length + 1).split('/'))
    }
    return remotePath
  }
  const makeMeta = (s: SimulatedRemoteNodeSpec): NodeMetadata =>
    Object.freeze({ nodeId: s.nodeId, platform: s.platform, hostname: `${s.nodeId}.test`, connectedAt: s.connectedAt ??= Date.now(), lastSeenAt: Date.now(), connectionEpoch: 1, protocol: negotiateNodeProtocol({ ...NODE_RPC_OFFER, upgradeRange: null }) })

  const factory = (opts: Parameters<typeof createEnvFabric>[0]): EnvFabric => {
    const base = createEnvFabric(opts)
    const assertOnline = (nid: string) => {
      const s = byId.get(nid)
      if (s && !s.online) throw new HelmxError('node_offline', `Node '${nid}' is offline`, 409, { nodeId: nid })
      return s
    }
    const platformOf = (nid: string) => { const s = byId.get(nid); return s ? (s.online ? s.platform : undefined) : base.execution.nodePlatformOf(nid) }
    const isOnline = (nid: string) => { const s = byId.get(nid); return s ? s.online : base.execution.isOnline(nid) }
    const withTargetLock = createTargetLock({ nodePlatformOf: platformOf })
    const envForSim = (nid: string, cwd: string) => {
      assertOnline(nid)
      const spec = byId.get(nid)
      const localEnv = createLocalExecutionEnv({ cwd: translatePath(nid, cwd) })
      if (!spec?.pathMap) return localEnv
      const cmp = (p: string) => canonicalPathForCompare(p) ?? p.replace(/\\/g, '/').replace(/\/+$/, '')
      const toVirtual = (hp: string) => {
        const nh = cmp(hp)
        for (const m of spec.pathMap!) {
          const nb = cmp(m.backingDir)
          if (nh === nb) return m.virtualRoot
          if (nh.startsWith(`${nb}/`)) return `${m.virtualRoot.replace(/[\\/]+$/, '')}\\${nh.slice(nb.length + 1).replace(/\//g, '\\')}`
        }
        return hp
      }
      return new Proxy(localEnv, {
        get(target, prop) {
          if (prop === 'canonicalPath') return async (p: string, ctx: unknown) => { const r = await target.canonicalPath(translatePath(nid, p), ctx as never); return r.ok ? { ok: true as const, value: toVirtual(r.value) } : r }
          if (typeof prop === 'string' && SINGLE_PATH_ENV_METHODS.has(prop)) {
            const fn = Reflect.get(target, prop, target) as (...args: unknown[]) => unknown
            return (p: string, ...rest: unknown[]) => fn.call(target, translatePath(nid, p), ...rest)
          }
          const v = Reflect.get(target, prop, target)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
    }
    const scopedFsForSim = (target: ScopedFsTarget) => !byId.has(target.nodeId) ? base.execution.scopedFs(target) : createScopedNodeFs({
      isOnline: (nid) => byId.get(nid)?.online ?? false,
      nodePlatformOf: (nid) => { const s = byId.get(nid); return s?.online ? s.platform : undefined },
      envFor: envForSim,
      scanTree: async (nid, rp, scanOpts, signal) => { assertOnline(nid); return base.execution.scanTree('local', translatePath(nid, rp), scanOpts, signal) },
      withTargetLock,
    }, target)
    const roGit = createReadOnlyGitHistory({ isOnline, nodePlatformOf: platformOf, envFor: (nid, cwd) => byId.has(nid) ? envForSim(nid, cwd) : base.execution.envFor(nid, cwd), scopedFs: scopedFsForSim })
    const wrapGit = <A extends unknown[], R>(fn: (nid: string, root: string, ...a: A) => R, baseFn: (nid: string, root: string, ...a: A) => R) =>
      (nid: string, root: string, ...a: A) => byId.has(nid) ? fn(nid, translatePath(nid, root), ...a) : baseFn(nid, root, ...a)

    return {
      execution: {
        ...base.execution, isOnline, nodePlatformOf: platformOf, withTargetLock, scopedFs: scopedFsForSim,
        envFor: (nid, cwd) => byId.has(nid) ? envForSim(nid, cwd) : base.execution.envFor(nid, cwd),
        async scanTree(nid, rp, scanOpts, signal) {
          if (!byId.has(nid)) return base.execution.scanTree(nid, rp, scanOpts, signal)
          assertOnline(nid); return base.execution.scanTree('local', translatePath(nid, rp), scanOpts, signal)
        },
        readOnlyGitHistory: {
          detectRepo: wrapGit(roGit.detectRepo, base.execution.readOnlyGitHistory.detectRepo),
          initRepo: wrapGit(roGit.initRepo, base.execution.readOnlyGitHistory.initRepo),
          listFileHistory: wrapGit(roGit.listFileHistory, base.execution.readOnlyGitHistory.listFileHistory),
          readFileRevision: wrapGit(roGit.readFileRevision, base.execution.readOnlyGitHistory.readFileRevision),
        },
      },
      control: {
        ...base.control,
        get: (nid) => { const s = byId.get(nid); return s ? (s.online ? makeMeta(s) : undefined) : base.control.get(nid) },
        list: () => [...base.control.list(), ...[...byId.values()].filter((s) => s.online).map(makeMeta)],
        onNodeChanged(listener) {
          nodeListeners.add(listener)
          const u = base.control.onNodeChanged(listener)
          return () => { nodeListeners.delete(listener); u() }
        },
      },
      debugBaseCount: () => base.debugBaseCount(),
      debugBases: () => base.debugBases(),
      dispose: () => base.dispose(),
    }
  }
  return {
    factory,
    setOnline(nodeId: string, online: boolean) {
      const s = byId.get(nodeId)
      if (!s || s.online === online) return
      s.online = online
      if (online) s.connectedAt = Date.now()
      for (const l of nodeListeners) l(nodeId, online)
    },
  }
}

export async function openSimulatedRemoteKernel(options: {
  dataDir: string; simFactory: (opts: Parameters<typeof createEnvFabric>[0]) => EnvFabric
  nodeIds?: string[]
  providers?: Parameters<typeof KernelRuntime.open>[0]['providers']
}) {
  const faux = fauxProvider()
  const kernel = await KernelRuntime.open({
    execution: options.simFactory, platform: createPlatform, buildProvider: createPluginBuildProvider(),
    dataDir: options.dataDir, cwd: options.dataDir, model: 'faux/faux-1',
    providers: options.providers ?? [faux.provider], autoResume: false,
  })
  for (const nid of options.nodeIds ?? []) await kernel.nodes.issueNodeToken(nid)
  await kernel.plugins.register(createNotesPlugin())
  await kernel.start()
  return { kernel, faux }
}
