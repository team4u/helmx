/**
 * `@helmx/plugins` 测试公共环境基座。
 *
 * 集中提供插件测试常用的内存存储（`MemoryDocStore` / `MemoryConfigStore`）、
 * `makeFauxModels()` 假模型工厂，并统一转发 `@helmx/test-kit` 各子入口常用辅助，
 * 消除各测试文件重复定义样板。
 */

import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { createModels } from '@earendil-works/pi-ai/models'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from '@earendil-works/pi-ai/providers/faux'
import type {
  ArtifactMetadata,
  AskCreateSpec,
  AskResult,
  ConversationDetail,
  ConversationEntry,
  ConversationInit,
  ConversationPatch,
  ConversationSummary,
  PluginDefinition,
  PluginKvHandle,
  PluginKvListOptions,
  PluginKvListResult,
  Profile,
} from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import {
  KernelRuntime,
  PluginHost,
  type KernelRuntimeOptions,
  type PluginConfigStore,
  type PluginDocStore,
  type PluginHostBackend,
  type PluginKvRawEntry,
  type PluginKvStore,
  type PluginSessionDocStore,
} from '@helmx/kernel'
import { hostBackendStub } from '@helmx/kernel/testing'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  AGENT_BINDINGS_KV_NAMESPACE,
  LEASES_KV_NAMESPACE,
  WORKTREES_KV_NAMESPACE,
  type ManagedWorktreeRecord,
  type WorktreeAgentBinding,
  type WorktreeKvHandles,
  type WorktreeLeaseRecord,
} from '../../src/worktree/worktree-store.js'
import type { CleanupResult } from '../../src/worktree/worktree-types.js'

import {
  deferred,
  jsonResponse,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  sleep,
  waitFor,
  type Deferred,
  type WaitForOptions,
} from '@helmx/test-kit'

export {
  deferred,
  jsonResponse,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  sleep,
  waitFor,
  type Deferred,
  type WaitForOptions,
}

import {
  assertRejectsCode as baseAssertRejectsCode,
  cleanupDir,
  HOST_MANAGED_HELMX_ENV_NAMES,
  makeTempDir,
  sanitizedHostEnv,
  useTempDir as createTempDir,
  type CleanupRegistrar,
} from '@helmx/test-kit/node'
import { createEnvFabric } from '@helmx/envfabric'

export {
  cleanupDir,
  createTempDir,
  createTempDir as useTempDir,
  HOST_MANAGED_HELMX_ENV_NAMES,
  makeTempDir,
  sanitizedHostEnv,
  type CleanupRegistrar,
}

export type RejectedHelmxError = Error & {
  code?: string
  status?: number
  details?: unknown
  cause?: unknown
}

export async function assertRejectsCode(
  fn: () => Promise<unknown>,
  expectedCode: string,
  expectedStatusOrMatch?: number | RegExp | string,
  messageMatch?: RegExp | string,
): Promise<RejectedHelmxError> {
  const status = typeof expectedStatusOrMatch === 'number' ? expectedStatusOrMatch : undefined
  const match = typeof expectedStatusOrMatch === 'number' ? messageMatch : expectedStatusOrMatch
  const err = (await baseAssertRejectsCode(fn, expectedCode, status)) as RejectedHelmxError
  if (match instanceof RegExp) {
    assert.match(err.message, match)
  } else if (typeof match === 'string') {
    assert.ok(err.message.includes(match), `expected error message to include ${JSON.stringify(match)},
      got: ${err.message}`)
  }
  return err
}

export {
  createGitTemplate,
  initGitRepo,
  type GitTemplate,
} from '@helmx/test-kit/git'

export type { FauxProviderHandle, RegisterFauxProviderOptions }

/**
 * 内存版 `PluginDocStore`：隔离插件全局文档（`${pluginId}:${name}`），
 * 提供 `store` / `writes` / `flushCount` 与 `clear` / `has` / `peek` / `keys` 检查辅助。
 */
export class MemoryDocStore implements PluginDocStore {
  readonly store = new Map<string, unknown>()
  readonly writes: string[] = []
  flushCount = 0

  get<T>(key: string, initial: T): T {
    return this.store.has(key) ? structuredClone(this.store.get(key) as T) : structuredClone(initial)
  }

  set<T>(key: string, value: T): void {
    this.store.set(key, structuredClone(value))
    this.writes.push(key)
  }

  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}:`
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) {
        this.store.delete(key)
      }
    }
  }

  async flush(): Promise<void> {
    this.flushCount += 1
  }

  /** 清空已存储文档、写记录与 flush 计数。 */
  clear(): void {
    this.store.clear()
    this.writes.length = 0
    this.flushCount = 0
  }

  /** 判断指定存储键是否存在。 */
  has(key: string): boolean {
    return this.store.has(key)
  }

  /** 读取存储键的克隆快照（不触发初值回落）。 */
  peek<T = unknown>(key: string): T | undefined {
    return this.store.has(key) ? structuredClone(this.store.get(key) as T) : undefined
  }

  /** 返回当前所有存储键列表。 */
  keys(): string[] {
    return [...this.store.keys()]
  }
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 内存版 `PluginSessionDocStore`：键语义与真实 `state.sqlite` 持久层一致（`${pluginId}\0${name}\0${conversationId}`），
 * `store` / `writes` 供测试断言零持久写入；`flush` 恒成功。
 */
export class MemorySessionDocStore implements PluginSessionDocStore {
  readonly store = new Map<string, string>()
  readonly writes: string[] = []
  private readonly onFlush?: () => void | Promise<void>
  flushCount = 0

  constructor(options: { onFlush?: () => void | Promise<void> } = {}) {
    this.onFlush = options.onFlush
  }

  get(pluginId: string, name: string, conversationId: number): string | undefined {
    return this.store.get(`${pluginId}\0${name}\0${conversationId}`)
  }

  getParsed<T = unknown>(pluginId: string, name: string, conversationId: number): T | undefined {
    const raw = this.get(pluginId, name, conversationId)
    return raw === undefined ? undefined : (JSON.parse(raw) as T)
  }

  put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    this.store.set(`${pluginId}\0${name}\0${conversationId}`, valueJson)
    this.writes.push(`${pluginId}:${name}:${conversationId}`)
  }

  setParsed<T>(pluginId: string, name: string, conversationId: number, value: T): void {
    this.put(pluginId, name, conversationId, JSON.stringify(value))
  }

  delete(pluginId: string, name: string, conversationId: number): void {
    this.store.delete(`${pluginId}\0${name}\0${conversationId}`)
  }

  deleteConversation(conversationId: number): void {
    const suffix = `\0${conversationId}`
    for (const key of [...this.store.keys()]) {
      if (key.endsWith(suffix)) this.store.delete(key)
    }
  }

  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}\0`
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix)) this.store.delete(key)
    }
  }

  listConversationIds(pluginId: string, name: string): number[] {
    const out: number[] = []
    for (const key of this.store.keys()) {
      if (!key.startsWith(`${pluginId}\0${name}\0`)) continue
      const id = Number(key.split('\0')[2])
      if (Number.isSafeInteger(id) && id > 0) out.push(id)
    }
    return out.sort((a, b) => a - b)
  }

  async flush(): Promise<void> {
    this.flushCount += 1
    if (this.onFlush) await this.onFlush()
  }
}

/**
 * 内存版 `PluginKvStore`：语义对齐 `HelmxStore` (`helmx_plugin_kv`)，
 * 既可直传 `PluginHostOptions.kv`，也可经 `handle(pluginId, namespace)` 导出独立 `PluginKvHandle<T>`。
 */
export class MemoryKvStore implements PluginKvStore {
  private readonly data = new Map<string, Map<string, Map<string, { valueJson: string; updatedAt: number }>>>()
  private readonly onFlush?: () => void | Promise<void>
  private readonly defaultListLimit: number
  flushCount = 0

  constructor(options: { onFlush?: () => void | Promise<void>; defaultListLimit?: number } = {}) {
    this.onFlush = options.onFlush
    this.defaultListLimit = options.defaultListLimit ?? 1000
  }

  get(pluginId: string, namespace: string, key: string): { valueJson: string; updatedAt: number } | undefined {
    const entry = this.data.get(pluginId)?.get(namespace)?.get(key)
    return entry === undefined ? undefined : { valueJson: entry.valueJson, updatedAt: entry.updatedAt }
  }

  put(pluginId: string, namespace: string, key: string, valueJson: string): number {
    let byNs = this.data.get(pluginId)
    if (byNs === undefined) {
      byNs = new Map()
      this.data.set(pluginId, byNs)
    }
    let byKey = byNs.get(namespace)
    if (byKey === undefined) {
      byKey = new Map()
      byNs.set(namespace, byKey)
    }
    const updatedAt = Date.now()
    byKey.set(key, { valueJson, updatedAt })
    return updatedAt
  }

  delete(pluginId: string, namespace: string, key: string): boolean {
    const byNs = this.data.get(pluginId)
    const byKey = byNs?.get(namespace)
    if (byKey === undefined || !byKey.delete(key)) return false
    if (byKey.size === 0) byNs!.delete(namespace)
    if (byNs!.size === 0) this.data.delete(pluginId)
    return true
  }

  list(
    pluginId: string,
    namespace: string,
    opts?: { prefix?: string; limit?: number; cursor?: string },
  ): { items: PluginKvRawEntry[]; nextCursor?: string } {
    const byKey = this.data.get(pluginId)?.get(namespace)
    if (byKey === undefined || byKey.size === 0) return { items: [] }
    const prefix = opts?.prefix
    const cursor = opts?.cursor
    const limit = opts?.limit ?? this.defaultListLimit
    const keys: string[] = []
    for (const key of byKey.keys()) {
      if (prefix !== undefined && !key.startsWith(prefix)) continue
      if (cursor !== undefined && compareCodeUnit(key, cursor) <= 0) continue
      keys.push(key)
    }
    keys.sort(compareCodeUnit)
    const hasMore = keys.length > limit
    const pageKeys = hasMore ? keys.slice(0, limit) : keys
    const items: PluginKvRawEntry[] = pageKeys.map((key) => {
      const entry = byKey.get(key)!
      return { key, valueJson: entry.valueJson, updatedAt: entry.updatedAt }
    })
    return {
      items,
      ...(hasMore && items.length > 0 ? { nextCursor: items[items.length - 1]!.key } : {}),
    }
  }

  clearNamespace(pluginId: string, namespace: string): void {
    const byNs = this.data.get(pluginId)
    if (byNs === undefined) return
    byNs.delete(namespace)
    if (byNs.size === 0) this.data.delete(pluginId)
  }

  deletePlugin(pluginId: string): void {
    this.data.delete(pluginId)
  }

  async flush(): Promise<void> {
    this.flushCount += 1
    if (this.onFlush !== undefined) await this.onFlush()
  }

  /** 清空全部插件命名空间与 flush 计数。 */
  clearAll(): void {
    this.data.clear()
    this.flushCount = 0
  }

  /** `clearAll()` 别名。 */
  clear(): void {
    this.clearAll()
  }

  /** 测试辅助：按反序列化对象读取单条记录。 */
  getParsed<T>(pluginId: string, namespace: string, key: string): T | undefined {
    const raw = this.get(pluginId, namespace, key)
    return raw === undefined ? undefined : (JSON.parse(raw.valueJson) as T)
  }

  /** 测试辅助：写入单条 JSON 序列化记录。 */
  setParsed<T>(pluginId: string, namespace: string, key: string, value: T): void {
    this.put(pluginId, namespace, key, JSON.stringify(value))
  }

  /** 测试辅助：读取命名空间全量反序列化条目（自动跨页遍历）。 */
  listParsed<T>(pluginId: string, namespace: string): Array<{ key: string; value: T; updatedAt: number }> {
    const out: Array<{ key: string; value: T; updatedAt: number }> = []
    let cursor: string | undefined
    for (;;) {
      const page = this.list(pluginId, namespace, cursor !== undefined ? { cursor } : undefined)
      for (const row of page.items) {
        out.push({ key: row.key, value: JSON.parse(row.valueJson) as T, updatedAt: row.updatedAt })
      }
      if (page.nextCursor === undefined) break
      cursor = page.nextCursor
    }
    return out
  }

  /** 测试辅助：读取命名空间原始 JSON 字符串列表（用于脱敏/落库格式断言）。 */
  rawJsonEntries(pluginId: string, namespace: string): Array<{ key: string; valueJson: string }> {
    const byKey = this.data.get(pluginId)?.get(namespace)
    if (byKey === undefined) return []
    return [...byKey.entries()].map(([key, entry]) => ({ key, valueJson: entry.valueJson }))
  }

  /** 构造绑定到指定 `(pluginId, namespace)` 的 `PluginKvHandle<T>`（供单测直传 `WorktreeStore`）。 */
  handle<T = unknown>(pluginId: string, namespace: string): PluginKvHandle<T> {
    return {
      get: (key: string): T | undefined => this.getParsed<T>(pluginId, namespace, key),
      set: (key: string, value: T): void => {
        this.setParsed(pluginId, namespace, key, value)
      },
      delete: (key: string): boolean => this.delete(pluginId, namespace, key),
      list: (opts?: PluginKvListOptions): PluginKvListResult<T> => {
        const page = this.list(pluginId, namespace, opts)
        return {
          items: page.items.map((row) => ({
            key: row.key,
            value: JSON.parse(row.valueJson) as T,
            updatedAt: row.updatedAt,
          })),
          ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        }
      },
      clear: (): void => {
        this.clearNamespace(pluginId, namespace)
      },
      flush: (): Promise<void> => this.flush(),
    }
  }
}

/** 创建独立内存 `PluginKvHandle<T>`（适合单测直接实例化 `WorktreeStore` / `WorktreeAllocator`）。 */
export function createMemoryPluginKvHandle<T = unknown>(
  options: { onFlush?: () => void | Promise<void>; defaultListLimit?: number } = {},
): PluginKvHandle<T> {
  return new MemoryKvStore(options).handle<T>('test:plugin', 'default')
}

/** 创建绑定到同一 `MemoryKvStore` 的 `builtin:worktree` 三命名空间句柄组。 */
export function createMemoryWorktreeKv(store: MemoryKvStore = new MemoryKvStore()): WorktreeKvHandles {
  return {
    worktrees: store.handle<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE),
    leases: store.handle<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE),
    agentBindings: store.handle<WorktreeAgentBinding>('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE),
  }
}

/**
 * 内存版 `PluginConfigStore`：支持可选的全局默认配置 `initial`，
 * 并按 `pluginId` 独立持久化 `set()` 写入的配置快照。
 */
export class MemoryConfigStore implements PluginConfigStore {
  readonly store = new Map<string, Record<string, unknown>>()
  private readonly defaults: Record<string, unknown>

  constructor(initial: Record<string, unknown> = {}) {
    this.defaults = structuredClone(initial)
  }

  get(pluginId: string): Record<string, unknown> {
    const saved = this.store.get(pluginId)
    return saved !== undefined ? structuredClone(saved) : structuredClone(this.defaults)
  }

  set(pluginId: string, value: Record<string, unknown>): void {
    this.store.set(pluginId, structuredClone(value))
  }

  /** 清空已写入的插件级配置覆盖。 */
  clear(): void {
    this.store.clear()
  }
}

/** 创建官方 `fauxProvider` 句柄（配合 `KernelRuntimeOptions.providers` 注入，不阻断插件 `ctx.provider`）。 */
export function makeFauxProvider(options?: RegisterFauxProviderOptions): FauxProviderHandle {
  return fauxProvider(options)
}

/** 创建单工具调用的 faux assistant 回合消息（`stopReason: 'toolUse'`）。 */
export function fauxToolMsg(
  name: string,
  args: Record<string, unknown> = {},
  callOpts?: { id?: string },
) {
  return fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1], callOpts)], {
    stopReason: 'toolUse',
  })
}

/** 创建挂载 `fauxProvider` 的真实 `Models` 集合与控制句柄。 */
export function makeFauxModels(options?: RegisterFauxProviderOptions): {
  models: ReturnType<typeof createModels>
  faux: FauxProviderHandle
} {
  const models = createModels()
  const faux = fauxProvider(options)
  models.setProvider(faux.provider)
  return { models, faux }
}

export interface OpenMinimalRuntimeOptions {
  t?: CleanupRegistrar
  dataDir?: string
  prefix?: string
  cwd?: string
  hubUrl?: string
  model?: string
  faux?: FauxProviderHandle
  fauxOptions?: RegisterFauxProviderOptions
  autoResume?: boolean
  /** Default `true`; pass `false` to register additional test plugins before calling `kernel.start()`. */
  autoStart?: boolean
  providers?: KernelRuntimeOptions['providers']
  execution?: KernelRuntimeOptions['execution']
  hubPlatform?: KernelRuntimeOptions['hubPlatform']
  nodeJoinGraceMs?: KernelRuntimeOptions['nodeJoinGraceMs']
  /** Optional hook before `start()` (e.g., to disable `builtin:title` autoTitle if registered). */
  beforeStart?: (kernel: KernelRuntime) => Promise<void> | void
}

/**
 * 启动仅装配指定插件子集的极简 `KernelRuntime`（跳过其余内置插件初始化与技能复制），
 * 用于无需 16 插件全量 `createHelmx()` 的集成测试。
 */
export async function openMinimalRuntime(
  plugins: readonly PluginDefinition[],
  options: OpenMinimalRuntimeOptions = {},
): Promise<{
  dataDir: string
  kernel: KernelRuntime
  faux: FauxProviderHandle
  close: () => Promise<void>
}> {
  const ownedTempDir = options.dataDir === undefined
  const dataDir = options.dataDir ?? await makeTempDir(options.prefix ?? 'helmx-min-rt-')
  const faux = options.faux ?? fauxProvider(options.fauxOptions)
  let runtime: KernelRuntime | undefined
  let closing: Promise<void> | undefined
  const dispose = async () => {
    try {
      await runtime?.close()
    } finally {
      if (ownedTempDir && options.t === undefined) await cleanupDir(dataDir)
    }
  }
  const close = () => closing ??= dispose()
  try {
    runtime = await KernelRuntime.open({
      execution: options.execution ?? createEnvFabric,
      platform: createPlatform,
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: options.cwd ?? dataDir,
      ...(options.hubUrl !== undefined ? { hubUrl: options.hubUrl } : {}),
      ...(options.hubPlatform !== undefined ? { hubPlatform: options.hubPlatform } : {}),
      ...(options.nodeJoinGraceMs !== undefined ? { nodeJoinGraceMs: options.nodeJoinGraceMs } : {}),
      model: options.model ?? 'faux/faux-1',
      providers: options.providers ?? [faux.provider],
      autoResume: options.autoResume ?? false,
    })
    for (const plugin of plugins) await runtime.plugins.register(plugin)
    await options.beforeStart?.(runtime)
    if (options.autoStart !== false) await runtime.start()
  } catch (error) {
    await close().catch(() => {})
    if (ownedTempDir && options.t !== undefined) await cleanupDir(dataDir).catch(() => {})
    throw error
  }
  options.t?.onTestFinished(async () => {
    try {
      await close()
    } finally {
      if (ownedTempDir) await cleanupDir(dataDir)
    }
  })
  return { dataDir, kernel: runtime, faux, close }
}

/** 可控时钟：手动推进 `now` 并依序触发到期 timer（供 `triggers-cron` 与 `memory-dream` 共用）。 */
export class FakeClock {
  private current: number
  private seq = 0
  private pending: Array<{ at: number; seq: number; fn: () => void; cleared: boolean }> = []
  private readonly yieldMode: 'microtask' | 'immediate'

  readonly api = {
    now: () => this.current,
    setTimeout: (fn: () => void, ms: number) => {
      const entry = { at: this.current + Math.max(0, ms), seq: this.seq++, fn, cleared: false }
      this.pending.push(entry)
      return { clear: () => { entry.cleared = true } }
    },
  }

  constructor(start: number, opts?: { yieldMode?: 'microtask' | 'immediate' }) {
    this.current = start
    this.yieldMode = opts?.yieldMode ?? 'microtask'
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms
    for (;;) {
      const due = this.pending
        .filter((e) => !e.cleared && e.at <= target)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
      if (!due) break
      this.current = due.at
      due.cleared = true
      due.fn()
      if (this.yieldMode === 'immediate') {
        await Promise.resolve()
        await Promise.resolve()
        await new Promise<void>((r) => setImmediate(r))
      } else {
        for (let i = 0; i < 8; i += 1) await Promise.resolve()
      }
    }
    this.current = target
  }

  activeTimers(): number {
    return this.pending.filter((e) => !e.cleared).length
  }
}

/** 断言异步过程不会产生逃逸 `unhandledRejection`（观察面故障须就地诊断）。 */
export async function assertNoUnhandledRejection(body: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    await body()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(unhandled, [], '不得产生 unhandledRejection（观察面故障须就地诊断）')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
}

// ---------------------------------------------------------------------------
// 跨平台路径事实辅助（Windows CI：8.3 短名、MSYS shell 视图、进程占用扫描仅 Linux）
// ---------------------------------------------------------------------------

/**
 * 两个路径是否指向同一目录：两侧先取 OS 真实路径（Windows 上把 `%TEMP%` 的 8.3 短名如
 * `RUNNER~1` 解析成长名；产品经 git/realpath 回显的是长名），再统一分隔符；win32 大小写不敏感。
 * 不存在的路径按词法值比较（不猜测）。
 */
export function sameRealPath(a: string, b: string): boolean {
  const canonical = (p: string): string => {
    let resolved = p
    try {
      resolved = realpathSync.native(p)
    } catch {
      // 路径不存在：保留词法值（断言由调用方的存在性检查负责）
    }
    const unified = resolved.replace(/\\/g, '/')
    return process.platform === 'win32' ? unified.toLowerCase() : unified
  }
  return canonical(a) === canonical(b)
}

/** Hub 进程所在节点是否支持进程占用扫描（产品事实：仅 Linux /proc；测试注入 hubPlatform 时以其为准）。 */
export function hubProcessScanSupported(kernel: Pick<KernelRuntime, 'envFabric'>): boolean {
  return (kernel.envFabric.hubPlatform?.() ?? process.platform) === 'linux'
}

/**
 * 像真实用户一样清理受管 worktree：支持进程占用扫描的节点直接清理；不支持的节点先断言产品的显式
 * fail-closed 结果（501 `worktree_usage_unverifiable`），再显式传 `allowUnverifiedUsage: true` 承担风险
 * 走完流程并核对留痕（不伪造扫描结果、不静默跳过）。
 */
export async function cleanupWorktreeLikeUser(
  kernel: Pick<KernelRuntime, 'plugins' | 'envFabric'>,
  input: { worktreeId: string; force?: boolean; deleteBranch?: boolean },
): Promise<CleanupResult> {
  const invoke = (extra: { allowUnverifiedUsage?: boolean } = {}) =>
    kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', { ...input, ...extra }) as Promise<CleanupResult>
  if (hubProcessScanSupported(kernel)) return await invoke()
  await assert.rejects(
    () => invoke(),
    (err: unknown) =>
      err instanceof HelmxError && err.code === 'worktree_usage_unverifiable' && err.status === 501,
    '不支持进程占用扫描的节点：默认清理必须显式 fail-closed（501 worktree_usage_unverifiable）',
  )
  const cleaned = await invoke({ allowUnverifiedUsage: true })
  assert.equal(cleaned.processUsage, 'unverified', '显式承担风险放行必须回写 processUsage: unverified')
  return cleaned
}

export type RuntimeModelTarget = { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null

export interface PendingAskEntry {
  spec: AskCreateSpec
  id: string
  status: 'pending' | 'answered' | 'cancelled' | 'superseded'
  waiter: Deferred<AskResult>
}

export interface OpenPluginHostHarnessOptions {
  prefix?: string
  dataDir?: string
  plugins?: readonly PluginDefinition[]
  deferServices?: boolean
  docs?: MemoryDocStore
  sessionDocs?: MemorySessionDocStore
  kv?: MemoryKvStore
  config?: MemoryConfigStore
  initialConfig?: Record<string, unknown>
  seedConversations?: ConversationSummary[]
  seedProfiles?: Profile[]
  onlineNodes?: Set<string>
  conversationEntries?: Map<number, ConversationEntry[]>
  redact?: (text: string) => string
  registerCoreSendDelete?: boolean
  backend?: Partial<PluginHostBackend>
  beforeRegister?: (host: PluginHost) => Promise<void> | void
}

/**
 * 通用内存 `PluginHost` 测试基座：统一提供会话/Profile/Ask/Artifact/事件/核心动作桩与自动清理，
 * 避免各插件单测重复构建 `hostBackendStub()` 与内存存储样板。
 */
export async function openPluginHostHarness(t: CleanupRegistrar, opts: OpenPluginHostHarnessOptions = {}) {
  const ownedDir = opts.dataDir === undefined
  const dataDir = opts.dataDir ?? (await makeTempDir(opts.prefix ?? 'helmx-plugin-host-'))
  const docs = opts.docs ?? new MemoryDocStore()
  const sessionDocs = opts.sessionDocs ?? new MemorySessionDocStore()
  const kv = opts.kv ?? new MemoryKvStore()
  const config = opts.config ?? new MemoryConfigStore(opts.initialConfig ?? {})
  const conversations = new Map<number, ConversationSummary>((opts.seedConversations ?? []).map((c) => [c.id, c]))
  const profiles = new Map<string, Profile>((opts.seedProfiles ?? []).map((p) => [p.id, p]))
  const onlineNodes = opts.onlineNodes ?? new Set<string>(['local'])
  const conversationEntries = opts.conversationEntries ?? new Map<number, ConversationEntry[]>()
  let nextConvId = Math.max(100, ...[...conversations.keys()])
  let artifactSeq = 0

  const createdConversations: Array<{ init: ConversationInit; conversation: ConversationSummary }> = []
  const sentInputs: Array<{ conversationId: number; text: string }> = []
  const deletedConversations: number[] = []
  const resolveSpawnTargetCalls: Array<{ parentConversationId: number; profileId?: string; fork?: boolean }> = []
  const createdAsks: AskCreateSpec[] = []
  const cancelledAsks: Array<{ askId: string; reason: 'cancelled' | 'superseded' }> = []
  const createdArtifacts: Array<{ conversationId: number; name: string; text: string; artifact: ArtifactMetadata }> = []
  const updateCalls: Array<{ id: number; patch: ConversationPatch }> = []
  const runtimeModelCalls: Array<{ id: number; target: RuntimeModelTarget }> = []
  const emittedEvents: Array<{ type: string; payload: unknown }> = []
  const listeners = new Map<string, Set<(payload: unknown) => Promise<void> | void>>()
  const pendingAsks = new Map<string, PendingAskEntry>()

  const hooks: {
    runtimeModel?: (id: number, target: RuntimeModelTarget) => Promise<ConversationSummary>
    createConversation?: (init: ConversationInit) => Promise<ConversationSummary>
    createArtifact?: (conversationId: number, input: { name: string; bytes: Uint8Array; mimeType?: string }) => Promise<ArtifactMetadata>
    send?: (input: { conversationId: number; text: string }) => Promise<{ status: 'accepted'; submissionId: number }>
  } = {}

  const base = hostBackendStub()
  const backend: PluginHostBackend = {
    ...base,
    isClosing: () => false,
    ...(opts.redact !== undefined ? { redact: opts.redact } : {}),
    profiles: {
      ...base.profiles,
      list: () => Promise.resolve([...profiles.values()].map((p) => structuredClone(p))),
      get: (id: string) => Promise.resolve(profiles.has(id) ? structuredClone(profiles.get(id)!) : undefined),
    },
    nodeIpc: { isOnline: (nodeId: string) => nodeId === 'local' || onlineNodes.has(nodeId) },
    async resolveSpawnTarget(input) {
      resolveSpawnTargetCalls.push({
        parentConversationId: input.parentConversationId,
        ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
        ...(input.fork !== undefined ? { fork: input.fork } : {}),
      })
      const parent = conversations.get(input.parentConversationId)
      if (!parent) throw new HelmxError('not_found', `Parent conversation ${input.parentConversationId} not found`, 404)
      const targetProfileId = input.profileId ?? parent.profileId
      const profile = profiles.get(targetProfileId)
      if (!profile) throw new HelmxError('not_found', `Profile '${targetProfileId}' not found`, 404)
      return {
        nodeId: input.requestNodeId ?? profile.nodeId ?? parent.nodeId ?? 'local',
        sourceCwd: input.requestCwd ?? profile.cwd ?? parent.cwd,
        parentCwd: parent.cwd,
      }
    },
    async createConversation(init) {
      const created = hooks.createConversation
        ? await hooks.createConversation(init)
        : makeConversationSummary({
            id: ++nextConvId,
            title: init.title ?? '',
            profileId: init.profileId ?? 'assistant',
            ownedBy: init.ownedBy ?? 'human',
            ...(init.parentConversationId !== undefined ? { parentConversationId: init.parentConversationId } : {}),
            nodeId: init.nodeId ?? 'local',
            cwd: init.cwd ?? '/repo',
            model: init.model ?? 'faux/faux-1',
          })
      conversations.set(created.id, structuredClone(created))
      createdConversations.push({ init: structuredClone(init), conversation: structuredClone(created) })
      return structuredClone(created)
    },
    async getConversationDetail(id): Promise<ConversationDetail> {
      const conv = conversations.get(id)
      if (!conv) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      return { ...structuredClone(conv), entries: structuredClone(conversationEntries.get(id) ?? []) }
    },
    async readArtifact(conversationId, artifactId) {
      const found = createdArtifacts.find((a) => a.conversationId === conversationId && a.artifact.id === artifactId)
      if (!found) throw new HelmxError('not_found', `Artifact ${artifactId} not found`, 404)
      return { metadata: structuredClone(found.artifact), bytes: new TextEncoder().encode(found.text) }
    },
    listConversations(filter) {
      let items = [...conversations.values()].map((c) => structuredClone(c))
      if (filter?.ownedBy !== undefined) items = items.filter((c) => (c.ownedBy ?? 'human') === filter.ownedBy)
      if (filter?.level === 'top') items = items.filter((c) => c.parentConversationId === undefined)
      return items
    },
    getConversation(id) {
      const conv = conversations.get(id)
      if (!conv) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      return structuredClone(conv)
    },
    async updateConversation(id, patch) {
      updateCalls.push({ id, patch: structuredClone(patch) })
      const existing = conversations.get(id)
      if (!existing) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      const updated: ConversationSummary = {
        ...existing,
        ...(patch.model !== undefined ? { model: patch.model ?? '' } : {}),
        ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel ?? '' } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        stateChangeSeq: existing.stateChangeSeq + 1,
        updatedAt: Date.now(),
      }
      conversations.set(id, updated)
      return structuredClone(updated)
    },
    async setConversationRuntimeModel(id, target) {
      runtimeModelCalls.push({ id, target: structuredClone(target) })
      if (hooks.runtimeModel) return hooks.runtimeModel(id, target)
      const existing = conversations.get(id)
      if (!existing) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      const updated: ConversationSummary = target === null
        ? { ...existing, runtimeModelOverride: false, updatedAt: Date.now() }
        : {
            ...existing,
            model: target.model,
            ...(target.thinkingLevel !== undefined ? { thinkingLevel: target.thinkingLevel } : {}),
            runtimeModelOverride: true,
            updatedAt: Date.now(),
          }
      conversations.set(id, updated)
      return structuredClone(updated)
    },
    async createArtifact(conversationId, input) {
      if (hooks.createArtifact) return hooks.createArtifact(conversationId, input)
      if (!conversations.has(conversationId)) throw new HelmxError('not_found', `Conversation ${conversationId} not found`, 404, { conversationId })
      const id = `art-${++artifactSeq}`
      const artifact: ArtifactMetadata = {
        id, conversationId, kind: 'upload', name: input.name,
        mimeType: input.mimeType ?? 'text/markdown', size: input.bytes.byteLength,
        path: `uploads/${id}-${input.name}`, createdAt: Date.now(),
      }
      createdArtifacts.push({ conversationId, name: input.name, text: new TextDecoder().decode(input.bytes), artifact })
      return structuredClone(artifact)
    },
    async createAsk(spec) {
      createdAsks.push(structuredClone(spec))
      const id = spec.id ?? `ask-${createdAsks.length}`
      if (pendingAsks.has(id)) throw new HelmxError('ask_id_conflict', `AskDoc '${id}' already exists`, 409)
      const entry: PendingAskEntry = { spec: structuredClone(spec), id, status: 'pending', waiter: deferred<AskResult>() }
      pendingAsks.set(id, entry)
      return entry.waiter.promise
    },
    async cancelAsk(askId, reason = 'cancelled') {
      cancelledAsks.push({ askId, reason })
      const entry = pendingAsks.get(askId)
      if (!entry) throw new HelmxError('not_found', `AskDoc not found: ${askId}`, 404)
      if (entry.status !== 'pending') throw new HelmxError('ask_already_settled', `AskDoc already settled: ${entry.status}`, 409)
      entry.status = reason
      entry.waiter.resolve({ id: askId, status: reason, answers: {} })
    },
    onEvent(type: string, listener: (payload: unknown) => Promise<void> | void) {
      let set = listeners.get(type)
      if (!set) listeners.set(type, (set = new Set()))
      set.add(listener)
      return () => { set.delete(listener) }
    },
    emitEvent(type: string, payload: unknown) {
      emittedEvents.push({ type, payload: structuredClone(payload) })
    },
    ...opts.backend,
  }

  const host = new PluginHost({
    dataDir, host: backend, docs, sessionDocs, kv, config,
    buildProvider: createPluginBuildProvider(),
    deferServices: opts.deferServices ?? false,
  })

  if (opts.registerCoreSendDelete) {
    host.registerCoreAction('core:conversations', {
      id: 'send', description: 'Mock send input', visibility: 'public', exposeToPrompt: false,
      cli: { command: ['send'] },
      inputSchema: { type: 'object', properties: { conversationId: { type: 'integer', minimum: 1 }, text: { type: 'string' } }, required: ['conversationId', 'text'] },
      outputSchema: { type: 'object', properties: { status: { const: 'accepted' }, submissionId: { type: 'integer' } }, required: ['status', 'submissionId'] },
      async handler(raw) {
        const input = raw as { conversationId: number; text: string }
        if (hooks.send) return hooks.send(input)
        if (!conversations.has(input.conversationId)) throw new HelmxError('not_found', `Conversation ${input.conversationId} not found`, 404)
        sentInputs.push({ conversationId: input.conversationId, text: input.text })
        return { status: 'accepted', submissionId: sentInputs.length }
      },
    })
    host.registerCoreAction('core:conversations', {
      id: 'delete', description: 'Mock delete conversation', visibility: 'public', exposeToPrompt: false,
      cli: { hidden: true },
      inputSchema: { type: 'object', properties: { conversationId: { type: 'integer', minimum: 1 } }, required: ['conversationId'] },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      handler(raw) {
        const { conversationId } = raw as { conversationId: number }
        conversations.delete(conversationId)
        deletedConversations.push(conversationId)
        return { ok: true }
      },
    })
  }

  if (opts.beforeRegister) await opts.beforeRegister(host)
  for (const plugin of opts.plugins ?? []) await host.register(plugin)

  t.onTestFinished(async () => {
    await host.dispose().catch(() => {})
    if (ownedDir) await cleanupDir(dataDir)
  })

  const settleAsk = (askId: string, status: 'answered' | 'cancelled' | 'superseded', answers: Record<string, string>) => {
    const entry = pendingAsks.get(askId)
    if (!entry) throw new Error(`No pending ask ${askId}`)
    if (entry.status !== 'pending') throw new Error(`Ask ${askId} already settled as ${entry.status}`)
    entry.status = status
    entry.waiter.resolve({ id: askId, status, answers })
  }

  return {
    dataDir, host, backend, docs, sessionDocs, kv, config,
    conversations, profiles, conversationEntries,
    createdConversations, sentInputs, deletedConversations, resolveSpawnTargetCalls,
    createdAsks, cancelledAsks, createdArtifacts, updateCalls, runtimeModelCalls, emittedEvents, pendingAsks,
    hooks,
    answerAsk: (askId: string, answers: Record<string, string>) => settleAsk(askId, 'answered', answers),
    cancelAsk: (askId: string, reason: 'cancelled' | 'superseded') => settleAsk(askId, reason, {}),
    async dispatchEvent(type: string, payload: unknown) {
      for (const fn of [...(listeners.get(type) ?? [])]) await fn(payload)
    },
  }
}
