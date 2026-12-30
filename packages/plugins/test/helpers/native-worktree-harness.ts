/**
 * `native-worktree-*.test.ts` 共享测试夹具与端口适配基座。
 */
import { afterAll, beforeAll } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { PROCESS_SCAN_SUPPORTED, assertCleanupPlatformRejected, cleanupFailClosedThenProceed, gitCanonicalPath, removeDirSync } from '@helmx/test-kit/node'
import { HelmxError, type AgentSpawnRequest, type NodePathUsage } from '@helmx/protocol'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { ArtifactService, PluginHost, SecretStash, type PluginHostBackend, type PluginKvStore } from '@helmx/kernel'
import { createEnvFabric } from '@helmx/envfabric'
import { actionToolResult, createPluginHostBackendFixture, runNativeSpawn, type NativeSpawnDeps } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { WorktreeAllocator, type ManagedWorktreeRecord } from '../../src/worktree/worktree.js'
import { LEASES_KV_NAMESPACE, WORKTREES_KV_NAMESPACE, type WorktreeLeaseRecord } from '../../src/worktree/worktree-store.js'
import { WorktreeIsolation, type WorktreeIsolationDeps } from '../../src/worktree/isolation.js'
import { createWorkflowPlugin } from '../../src/workflow.js'
import { createWorktreePlugin } from '../../src/worktree.js'
import {
  MemoryDocStore,
  MemoryKvStore,
  createMemoryWorktreeKv,
  createGitTemplate,
  type GitTemplate,
  makeConversationSummary,
  makeFauxModels, visitTestConversations,
  type FauxProviderHandle,
} from './plugin-test-env.js'

export { createPluginHostBackendFixture as createWorktreeHostBackendFixture }
export const PROCESS_SCAN_ON = PROCESS_SCAN_SUPPORTED
export { assertCleanupPlatformRejected, cleanupFailClosedThenProceed, gitCanonicalPath }

export function nativeWorktreeSuite(prefix: string) {
  let root: string
  let template: GitTemplate
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), `helmx-native-worktree-${prefix}-`))
    template = createGitTemplate(`helmx-native-wt-${prefix}-tpl-`)
  })
  afterAll(() => {
    template.cleanup()
    removeDirSync(root)
  })

  const dirFor = (name: string) => join(root, name)
  const makeGitRepo = (dir: string) => template.cloneTo(dir)
  async function withHarness(
    name: string,
    fn: (ctx: { dir: string; repo: string; th: Awaited<ReturnType<typeof openSpawnHarness>> }) => Promise<void>,
    setup = (dir: string) => makeGitRepo(join(dir, 'repo')),
  ) {
    const dir = dirFor(name)
    const repo = setup(dir)
    const th = await openSpawnHarness(repo, join(dir, 'data'))
    try { await fn({ dir, repo, th }) } finally { await th.close() }
  }
  return { dirFor, makeGitRepo, withHarness }
}

const EMPTY_SESSION_DOCS = {
  get: () => undefined, put: () => {}, delete: () => {}, deletePlugin: () => {},
  listConversationIds: () => [], flush: async () => {},
}

let bareFabric: ReturnType<typeof createEnvFabric> | undefined
export function bareFabricOf(): ReturnType<typeof createEnvFabric> {
  return (bareFabric ??= createEnvFabric({}))
}

export function fastInspectPathUsage(
  fallback: (nodeId: string, targetPath: string, signal?: AbortSignal) => Promise<NodePathUsage> = (n, p, s) =>
    bareFabricOf().execution.inspectPathUsage(n, p, s),
): (nodeId: string, targetPath: string, signal?: AbortSignal) => Promise<NodePathUsage> {
  return async (nodeId, targetPath, signal) => {
    if (nodeId === 'local' && process.platform === 'linux') {
      if (signal?.aborted) throw new HelmxError('aborted', 'path usage scan cancelled', 499, { nodeId })
      return { path: targetPath, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, unobservable: 0, diagnostics: [] }
    }
    return fallback(nodeId, targetPath, signal)
  }
}

export async function localExecCommand(
  command: string | readonly string[],
  options: { cwd: string; timeoutMs?: number },
): Promise<{ ok: boolean; exitCode: number | null; output: string; timedOut: boolean }> {
  let output = ''
  const res = await new NodeExecutionEnv({ cwd: options.cwd }).exec(
    typeof command === 'string' ? command : [...command],
    {
      cwd: options.cwd,
      ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs / 1000 } : {}),
      onOutput: (text: string) => { output += text },
    },
    BACKGROUND_CONTEXT,
  )
  if (!res.ok) return { ok: false, exitCode: null, output, timedOut: res.error.code === 'timeout' }
  return { ok: res.value.exitCode === 0, exitCode: res.value.exitCode, output, timedOut: false }
}

export function localNodePorts() {
  const envOf = (cwd: string) => new NodeExecutionEnv({ cwd })
  return {
    exec: (_nodeId: string, cwd: string, args: readonly string[], options?: { timeoutMs?: number; signal?: AbortSignal }) =>
      localExecCommand(args, { cwd, timeoutMs: options?.timeoutMs }),
    nodeExists: (_nodeId: string, path: string) => envOf(path).exists(path, BACKGROUND_CONTEXT),
    nodeCanonicalPath: (_nodeId: string, path: string) => envOf(path).canonicalPath(path, BACKGROUND_CONTEXT),
    executionEnv: (_nodeId: string, cwd: string) => envOf(cwd),
  }
}

export function makeLocalIsolationHost(
  repoDir: string,
  overrides: Partial<WorktreeIsolationDeps['host']> = {},
): WorktreeIsolationDeps['host'] {
  const inspect = fastInspectPathUsage()
  return {
    guardConversationAccess: () => () => {}, assertResourceAccess: () => {},
    resolveSpawnTarget: async (input) => ({ nodeId: input.requestNodeId ?? 'local', sourceCwd: input.requestCwd ?? repoDir, parentCwd: repoDir }),
    execEnv: (req) => localExecCommand(req.command as string | readonly string[], { cwd: req.cwd ?? repoDir, timeoutMs: req.timeoutMs }),
    executionEnv: (_nodeId, cwd) => new NodeExecutionEnv({ cwd }),
    inspectNodePathUsage: (input) => inspect(input.nodeId, input.path, input.signal),
    listActiveSpawnExecutions: () => [],
    redact: (t) => t,
    getConversation: () => ({ cwd: repoDir, nodeId: 'local', status: 'idle', profileId: 'assistant' }),
    isNodeOnline: () => true,
    getProfile: async () => undefined,
    updateConversation: async () => { throw new HelmxError('unsupported', 'test harness does not switch conversation cwd', 501) },
    ...overrides,
  }
}

export interface SpawnHarnessHandle {
  harness: Harness
  deps: NativeSpawnDeps
  faux: FauxProviderHandle
  allocator: WorktreeAllocator
  isolation: WorktreeIsolation
  mirrors: Map<number, { profileId: string; cwd: string; model: string; modelOverride?: string; title: string; tags: string[]; createdAt: number }>
  kvStore: MemoryKvStore
  spawnIsolated: (request: AgentSpawnRequest) => Promise<unknown>
  markIdle: (id: number) => void
  markWorking: (id: number) => void
  close: () => Promise<void>
}

export async function openSpawnHarness(repoDir: string, dataDir: string): Promise<SpawnHarnessHandle> {
  const { models, faux } = makeFauxModels()
  const storage = new MemoryStorage()
  const registry = createRegistry()
  const harness = await Harness.open(storage, { models: () => models, registry }, BACKGROUND_CONTEXT)

  const stash = new SecretStash()
  const parents = new Map<number, number>()
  const lastTexts = new Map<number, string>()
  const observers = new Map<number, () => void>()
  const mirrors: SpawnHarnessHandle['mirrors'] = new Map()
  const envFabric = createEnvFabric({})
  const kvStore = new MemoryKvStore()
  const worktreeKv = createMemoryWorktreeKv(kvStore)
  const working = new Set<number>()
  const inspectPathUsage = fastInspectPathUsage((n, p, s) => envFabric.execution.inspectPathUsage(n, p, s))

  const allocator = new WorktreeAllocator({
    ...localNodePorts(), inspectPathUsage, kv: worktreeKv,
    redact: (t) => stash.redact(t), isConversationWorking: (id) => working.has(id),
  })
  const isolation = new WorktreeIsolation({
    host: makeLocalIsolationHost(repoDir, {
      resolveSpawnTarget: async (input) => ({ nodeId: 'local', sourceCwd: input.requestCwd ?? repoDir, parentCwd: repoDir }),
      inspectNodePathUsage: (input) => inspectPathUsage(input.nodeId, input.path, input.signal),
      redact: (t) => stash.redact(t),
      getConversation: (id: number) => {
        const m = mirrors.get(id)
        if (!m) throw new HelmxError('not_found', `会话不存在：${id}`, 404)
        return { cwd: m.cwd, nodeId: 'local', status: working.has(id) ? 'working' : 'idle', profileId: m.profileId }
      },
    }),
    kv: worktreeKv,
  })

  const deps: NativeSpawnDeps = {
    assertNodeAccess() {},
    dataDir, defaultCwd: repoDir, hubUrl: 'http://127.0.0.1:3200',
    redact: (t) => stash.redact(t),
    artifacts: new ArtifactService(dataDir, { get: () => undefined, list: () => [], put: () => {}, deleteByConversation: () => {} } as never),
    envFabric: envFabric.execution, harness,
    getLastAssistantText: (id) => lastTexts.get(id),
    resolveModel: () => ({ provider: 'faux', modelId: 'faux-1' }),
    agentSessions: new Map(),
    withChildMutationGate: (_id, mutate) => mutate(),
    registerChildConversation: async ({ childId, parentId, profileId, childCwd, modelMirror }) => {
      parents.set(childId, parentId)
      mirrors.set(childId, { profileId, cwd: childCwd, model: modelMirror, title: `子代理 ${childId}`, tags: [], createdAt: Date.now() })
      working.add(childId)
      const conv = await harness.conversation(childId as never, BACKGROUND_CONTEXT)
      if (!conv) return
      const obs = await harness.observeConversation(childId as never, {
        advance: (call: { kind: string; value: { entries: Array<{ kind: string; model?: ReadonlyArray<{ content?: ReadonlyArray<{ type: string; text?: string }> }> }> } }) => {
          if (call.kind !== 'value') return
          for (let i = call.value.entries.length - 1; i >= 0; i -= 1) {
            const entry = call.value.entries[i]!
            if (entry.kind !== 'pi.assistant') continue
            const text = (entry.model?.[0]?.content ?? []).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text!).join('\n')
            if (text !== '') { lastTexts.set(childId, text); break }
          }
        },
        end: () => {},
      } as never, BACKGROUND_CONTEXT)
      observers.set(childId, () => obs.detach())
    },
    resolveProfile: async (id) => (id === 'assistant' ? {} : undefined),
    getParentOfConversation: (id) => parents.get(id),
    getModelOverride: (id) => mirrors.get(id)?.modelOverride,
    getConversation: (id) => {
      const m = mirrors.get(id)
      return m ? makeConversationSummary({ id, title: m.title, profileId: m.profileId, tags: m.tags, cwd: m.cwd, model: m.model, createdAt: m.createdAt, updatedAt: m.createdAt }) : undefined
    },
    updateConversation: async (id, patch) => {
      const m = mirrors.get(id)
      if (!m) throw new HelmxError('not_found', `会话不存在：${id}`, 404)
      if (patch.cwd !== undefined) m.cwd = patch.cwd
      if (patch.profileId !== undefined) m.profileId = patch.profileId
      if (patch.model !== undefined) m.modelOverride = patch.model ?? undefined
      m.model = m.modelOverride ?? 'faux/faux-1'
      return deps.getConversation(id)!
    },
    installChildExtension: (ext) => registry.install(ext),
  }

  return {
    harness, deps, faux: faux as FauxProviderHandle, allocator, isolation, mirrors, kvStore,
    spawnIsolated: (request: AgentSpawnRequest) => isolation.aroundSpawn(request, (final) => runNativeSpawn(deps, final)),
    markIdle: (id: number) => { working.delete(id) },
    markWorking: (id: number) => { working.add(id) },
    async close() {
      for (const detach of observers.values()) detach()
      await harness.close(BACKGROUND_CONTEXT)
      await storage.close(BACKGROUND_CONTEXT)
      await envFabric.dispose()
    },
  }
}

export async function childPromptText(harness: Harness, childId: number): Promise<string> {
  const conv = await harness.conversation(childId as never, BACKGROUND_CONTEXT)
  assert.ok(conv)
  const page = await conv.entries({ order: 'descending' }, 50, undefined, BACKGROUND_CONTEXT)
  for (const entry of page.items) {
    if (entry.kind !== 'helmx.input') continue
    let text = ''
    for (const msg of entry.model ?? []) {
      if (!msg || typeof msg !== 'object' || (msg as { role?: unknown }).role !== 'user') continue
      const content = (msg as { content?: unknown }).content
      if (typeof content === 'string') text += content
      else if (Array.isArray(content)) {
        for (const b of content) if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text') text += (b as { text?: unknown }).text ?? ''
      }
    }
    if (text !== '') return text
  }
  return ''
}

export function bareAllocator(kvStore: MemoryKvStore, extra?: { isPathInUse?: (nodeId: string, path: string) => boolean; redact?: (t: string) => string }) {
  return new WorktreeAllocator({
    ...localNodePorts(), inspectPathUsage: fastInspectPathUsage(), kv: createMemoryWorktreeKv(kvStore),
    ...(extra?.redact ? { redact: extra.redact } : {}),
    ...(extra?.isPathInUse ? { isPathInUse: extra.isPathInUse } : {}),
  })
}

export const rawRecords = (kvStore: MemoryKvStore): ManagedWorktreeRecord[] =>
  kvStore.listParsed<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE).map((e) => e.value)

export const leasesOf = (kvStore: MemoryKvStore): Record<string, { phase: string; worktreeId: string }> =>
  Object.fromEntries(kvStore.listParsed<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE).map((e) => [e.key, e.value])) as never

export const leaseCount = (kvStore: MemoryKvStore): number => kvStore.listParsed('builtin:worktree', LEASES_KV_NAMESPACE).length

export const dirnameOf = (p: string): string => { const parts = p.split('/'); parts.pop(); return parts.join('/') || '/' }

export function stubChunkedExec(scriptOf: (args: readonly string[]) => { output: string; exitCode?: number }) {
  const seen: string[][] = []
  let chunkSize = 64
  return {
    seen,
    setChunkSize: (n: number) => (chunkSize = n),
    exec: async (_nodeId: string, _cwd: string, args: readonly string[]) => {
      seen.push([...args])
      const cmdArgs = args[0] === 'git' ? (args[1] === '-C' ? args.slice(3) : args.slice(1)) : args
      const spec = scriptOf(cmdArgs)
      const exitCode = spec.exitCode ?? 0
      void chunkSize
      return { ok: exitCode === 0, exitCode, output: spec.output, timedOut: false as const }
    },
  }
}

export async function openWorkflowPluginHost(options: {
  repoDir: string
  dataDir: string
  docs: MemoryKvStore
  plugins?: 'both' | 'worktree-only'
  stash?: SecretStash
  onResolveSpawnTarget?: (input: { parentConversationId: number; profileId?: string; requestNodeId?: string; requestCwd?: string; fork?: boolean }) => void
  onFlush?: () => void
  backendOverrides?: Partial<PluginHostBackend>
}) {
  const stash = options.stash ?? new SecretStash()
  const backend: PluginHostBackend = {
    ...createPluginHostBackendFixture(),
    dispatchTrigger: async () => {}, deliverAgentReport: async () => {},
    createConversation: async () => ({}) as never, listConversations: () => [],
    visitConversations: options => visitTestConversations(backend.listConversations(), options),
    getConversation: (id: number) => makeConversationSummary({ id, cwd: options.repoDir, model: '', createdAt: 1, updatedAt: 1 }),
    updateConversation: async () => ({}) as never,
    getConversationOwnership: (id: number) => (id === 1 ? 'human' : 'helmx'),
    spawnAgent: async () => ({}), runGate: async () => ({ ok: true, output: '' }),
    resolveSpawnTarget: async (input) => {
      options.onResolveSpawnTarget?.(input)
      return { nodeId: input.requestNodeId ?? 'local', sourceCwd: input.requestCwd ?? options.repoDir, parentCwd: options.repoDir }
    },
    listActiveSpawnExecutions: () => [],
    inspectNodePathUsage: (input) => fastInspectPathUsage()(input.nodeId, input.path, input.signal),
    executionEnv: (_nodeId: string, cwd: string) => new NodeExecutionEnv({ cwd }),
    redact: (t: string) => stash.redact(t),
    execEnv: (req: { command: string | string[]; cwd?: string; timeoutMs?: number }) =>
      localExecCommand(req.command, { cwd: req.cwd ?? options.repoDir, timeoutMs: req.timeoutMs }),
    manageConversation: () => () => {}, markConversationOwnership: () => {},
    createAsk: async () => ({}) as never, cancelAsk: async () => {},
    onEvent: () => () => {}, emitEvent: () => {},
    ...options.backendOverrides,
  }
  const globalDocs = new MemoryDocStore()
  const kvStore: PluginKvStore = {
    get: (p, ns, k) => options.docs.get(p, ns, k),
    put: (p, ns, k, v) => options.docs.put(p, ns, k, v),
    delete: (p, ns, k) => options.docs.delete(p, ns, k),
    list: (p, ns, o) => options.docs.list(p, ns, o),
    clearNamespace: (p, ns) => options.docs.clearNamespace(p, ns),
    deletePlugin: (p) => options.docs.deletePlugin(p),
    flush: async () => { await options.docs.flush(); options.onFlush?.() },
  }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir: options.dataDir, host: backend,
    redactText: (t) => stash.redact(t), docs: globalDocs, kv: kvStore, sessionDocs: EMPTY_SESSION_DOCS,
  })
  if (options.plugins !== 'worktree-only') await host.register(createWorkflowPlugin())
  await host.register(createWorktreePlugin())
  return { host, globalDocs, close: async () => { await host.dispose().catch(() => {}) } }
}

export async function executeCleanupTool(kvStore: MemoryKvStore, input: Record<string, unknown>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-wf-tool-'))
  const { host, close } = await openWorkflowPluginHost({ repoDir: dataDir, dataDir, docs: kvStore })
  try {
    const spec = host.listTools().find((t) => t.name === 'cleanup_worktree')
    assert.ok(spec, 'cleanup_worktree derived tool must be registered')
    const raw = await host.executeTool('cleanup_worktree', input, { conversationId: 1 })
    const normalized = actionToolResult(raw, input, (text) => text, {
      structuredOutputSchema: spec.structuredOutputSchema, presentationMetaSchema: spec.presentationMetaSchema,
      projectPresentationMeta: spec.projectPresentationMeta, formatOutput: spec.formatOutput, toolName: spec.name,
    })
    return { output: normalized.output, structuredOutput: normalized.structuredOutput as Record<string, unknown>, presentationMeta: normalized.details }
  } finally {
    await close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

export function makeFakeIsolation(options: { gatedExistsPath?: string; existsValue?: boolean; failFlushFirst?: number } = {}) {
  let flushes = 0
  const kvStore = new MemoryKvStore({
    onFlush: async () => {
      if (options.failFlushFirst !== undefined && ++flushes <= options.failFlushFirst) throw new Error('simulated kv flush failure')
    },
  })
  let releaseProbe: () => void = () => {}
  let probeEnteredNotify: () => void = () => {}
  const probeEntered = new Promise<void>((r) => { probeEnteredNotify = r })
  let gateConsumed = false
  const execCalls: Array<{ command: string | string[]; cwd?: string }> = []
  return {
    kvStore, probeEntered, releaseProbe: () => releaseProbe(), execCalls,
    isolation: new WorktreeIsolation({
      host: {
        guardConversationAccess: () => () => {}, assertResourceAccess: () => {},
        resolveSpawnTarget: async (input) => ({ nodeId: 'local', sourceCwd: input.requestCwd ?? '/repo', parentCwd: '/repo' }),
        execEnv: async (req) => { execCalls.push({ command: req.command, cwd: req.cwd }); return { ok: true, exitCode: 0, output: 'true\n', timedOut: false } },
        executionEnv: ((_n: string, _c: string) => ({
          exists: async (path: string) => {
            if (options.gatedExistsPath !== undefined && path === options.gatedExistsPath && !gateConsumed) {
              gateConsumed = true; probeEnteredNotify(); await new Promise<void>((r) => { releaseProbe = r })
            }
            return { ok: true, value: options.existsValue ?? true } as const
          },
          canonicalPath: async (path: string) => ({ ok: true, value: path } as const),
        }) as never) as WorktreeIsolationDeps['host']['executionEnv'],
        listActiveSpawnExecutions: () => [], redact: (t) => t,
        inspectNodePathUsage: async ({ path }) => ({ path, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, unobservable: 0, diagnostics: [] }),
        getConversation: () => ({ cwd: options.gatedExistsPath ?? '/repo', nodeId: 'local', status: 'idle' }),
        isNodeOnline: () => true, getProfile: async () => undefined,
        updateConversation: async () => { throw new HelmxError('unsupported', 'makeFakeIsolation 不支持会话目录切换', 501) },
      },
      kv: createMemoryWorktreeKv(kvStore),
    }),
  }
}

export async function assertHelmxReject(fn: () => Promise<unknown>, code: string, extra?: (err: HelmxError) => void): Promise<HelmxError> {
  let caught: unknown
  try { await fn() } catch (err) { caught = err }
  assert.ok(caught instanceof HelmxError, `expected HelmxError(${code}), got ${String(caught)}`)
  assert.equal(caught.code, code, `expected ${code}, got ${caught.code}: ${caught.message}`)
  extra?.(caught)
  return caught
}

export async function spawnOneWorktreeRecord(
  th: Awaited<ReturnType<typeof openSpawnHarness>>,
  opts: { prompt?: string; agentId?: string; markIdle?: boolean } = {},
): Promise<{ childId: number; record: ManagedWorktreeRecord }> {
  let childId = 0
  await th.spawnIsolated({
    parentConversationId: 1, prompt: opts.prompt ?? '任务', isolation: 'worktree',
    ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
    onResolved: (info: { conversationId?: number }) => { childId = info.conversationId ?? 0 },
  })
  th.allocator.invalidateCache()
  const record = th.allocator.getForConversation(childId)
  assert.ok(record, 'expected managed worktree record for spawned child')
  if (opts.markIdle) th.markIdle(childId)
  return { childId, record }
}
