/**
 * 受管 Worktree 统一持久层（登记记录 + durable 租约 + agentId 绑定 + 占用判定）。
 * 基于 `ctx.kv` 三命名空间（`worktrees`、`leases`、`agent-bindings`）单键独立读写。
 */
import { HelmxError, type AgentExecutionInfo, type AgentSpawnRequest, type PluginKvHandle } from '@helmx/protocol'
import { createHash, randomUUID } from 'node:crypto'
import { extractWorktreeExecutionMeta, type ManagedWorktreeHold, type ManagedWorktreeRecord } from '../contracts.js'
import { createKeyedQueue, errorMessageOf, hasControlChar, isConversationNotFoundError, listAllKvEntries } from '../shared-helpers.js'

export type { ManagedWorktreeHold, ManagedWorktreeRecord }

export const WORKTREES_KV_NAMESPACE = 'worktrees'
export const LEASES_KV_NAMESPACE = 'leases'
export const AGENT_BINDINGS_KV_NAMESPACE = 'agent-bindings'

const ALLOWED_HOLD_KEYS = new Set(['pluginId', 'holdId', 'label', 'acquiredAt'])
const KV_MAX_KEY_LENGTH = 256
const HASH_KEY_PREFIX = 'sha256:'

export interface WorktreeLeaseRecord {
  phase: 'pending' | 'running'
  info: AgentExecutionInfo
  worktreeId: string
  nodeId?: string
  path?: string
  neverStarted?: boolean
  createdAt: number
}

export type WorktreeAgentBinding =
  | { childId: number; parentConversationId: number }
  | { executionId: string; worktreeId: string; parentConversationId: number }

export interface WorktreeKvHandles {
  worktrees: PluginKvHandle<ManagedWorktreeRecord>
  leases: PluginKvHandle<WorktreeLeaseRecord>
  agentBindings: PluginKvHandle<WorktreeAgentBinding>
}

export interface WorktreeRecordSelector {
  worktreeId?: string
  conversationId?: number
  path?: string
  nodeId?: string
}

type WorktreeResolveMode = 'inspect' | 'cleanup'

export interface WorktreeStoreDeps {
  kv: WorktreeKvHandles
  redact: (text: string) => string
  host?: {
    getConversation(id: number): { status: string }
    listActiveSpawnExecutions(): AgentExecutionInfo[]
  }
}

export const executionBindingKvKey = (executionId: string): string => worktreeKvKey(`exec:${executionId}`)

export function worktreeKvKey(rawKey: string): string {
  if (rawKey.length > 0 && rawKey.length <= KV_MAX_KEY_LENGTH && !hasControlChar(rawKey) && !rawKey.startsWith(HASH_KEY_PREFIX)) {
    return rawKey
  }
  return `${HASH_KEY_PREFIX}${createHash('sha256').update(rawKey, 'utf8').digest('hex')}`
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isNonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const isNonNegFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const latestBy = <T>(items: readonly T[], ts: (item: T) => number): T | undefined =>
  items.length === 0 ? undefined : items.reduce((a, b) => (ts(b) >= ts(a) ? b : a))

function assertNonBlankArg(value: unknown, field: string): asserts value is string {
  if (!isNonBlank(value)) throw new HelmxError('validation_error', `${field} 必须为非空字符串`, 400)
}

function assertPersistedRecordValid(raw: unknown, key: string): asserts raw is ManagedWorktreeRecord {
  const corrupt = (reason: string) =>
    new HelmxError('worktree_doc_corrupted', `受管 worktree 存储 '${WORKTREES_KV_NAMESPACE}' 损坏（${reason}）`, 500)
  if (!isRecord(raw)) throw corrupt(`键 '${key}' 的 record 非对象`)
  const hold = raw['hold']
  if (hold === undefined) return
  const recLabel = `记录 ${String(raw['id'] ?? key)}`
  if (!isRecord(hold)) throw corrupt(`${recLabel} 的 hold 非对象`)
  for (const k of Object.keys(hold)) {
    if (!ALLOWED_HOLD_KEYS.has(k)) throw corrupt(`${recLabel} 的 hold 含未知字段 '${k}'`)
  }
  if (!isNonBlank(hold['pluginId']) || !isNonBlank(hold['holdId']) || !isNonBlank(hold['label']) || !isNonNegFinite(hold['acquiredAt'])) {
    throw corrupt(`${recLabel} 的 hold 字段非法`)
  }
}

export function validateWorktreeSelector(input: WorktreeRecordSelector, mode: WorktreeResolveMode): void {
  if (input.worktreeId === undefined && input.conversationId === undefined && input.path === undefined) {
    throw new HelmxError('validation_error', `${mode} 需提供 worktreeId、conversationId 或 path 之一`, 400)
  }
  if (input.worktreeId !== undefined && (input.conversationId !== undefined || input.path !== undefined)) {
    throw new HelmxError('validation_error', 'worktreeId 与 conversationId/path 互斥（worktreeId 单独使用）', 400)
  }
  if (input.nodeId !== undefined && input.path === undefined) {
    throw new HelmxError('validation_error', 'nodeId 仅可与 path 搭配使用（跨节点同名路径消歧）', 400)
  }
  if (input.conversationId !== undefined && input.path !== undefined) {
    throw new HelmxError('validation_error', 'conversationId 与 path 择一提供', 400)
  }
}

function assertSingleNode(records: readonly ManagedWorktreeRecord[], path: string, label: string, action: string, suffix = ''): void {
  const nodeIds = new Set(records.map((r) => r.nodeId))
  if (nodeIds.size > 1) {
    throw new HelmxError(
      'validation_error',
      `路径 ${path} 在多个节点存在 ${label}（${[...nodeIds].join(', ')}），${action}需指定 nodeId 消歧${suffix}`,
      400,
      { path, nodeIds: [...nodeIds] },
    )
  }
}

export class WorktreeStore {
  private readonly kv: WorktreeKvHandles
  private readonly redact: (text: string) => string
  private readonly host: WorktreeStoreDeps['host']
  private hydrated = false
  private recordsById = new Map<string, ManagedWorktreeRecord>()
  private activeCount = 0
  private readonly liveLeaseTokens = new Set<string>()
  private readonly worktreeQueue = createKeyedQueue<string>()

  constructor(deps: WorktreeStoreDeps) {
    this.kv = deps.kv
    this.redact = deps.redact
    this.host = deps.host
  }

  invalidateCache(): void {
    this.hydrated = false
    this.recordsById.clear()
    this.activeCount = 0
  }

  private ensureHydrated(): void {
    if (this.hydrated) return
    const nextMap = new Map<string, ManagedWorktreeRecord>()
    let nextActive = 0
    for (const entry of listAllKvEntries(this.kv.worktrees)) {
      assertPersistedRecordValid(entry.value, entry.key)
      nextMap.set(entry.key, entry.value)
      if (entry.value.status === 'active') nextActive += 1
    }
    this.recordsById = nextMap
    this.activeCount = nextActive
    this.hydrated = true
  }

  private putCachedRecord(kvKey: string, next: ManagedWorktreeRecord): void {
    if (this.recordsById.get(kvKey)?.status === 'active') this.activeCount -= 1
    if (next.status === 'active') this.activeCount += 1
    this.recordsById.set(kvKey, next)
  }

  withWorktreeLock<T>(recordId: string, fn: () => Promise<T>): Promise<T> {
    return this.worktreeQueue.enqueue(recordId, fn)
  }

  async flush(): Promise<void> {
    await Promise.all([this.kv.worktrees.flush(), this.kv.leases.flush(), this.kv.agentBindings.flush()])
  }

  hasActiveRecords(): boolean { this.ensureHydrated(); return this.activeCount > 0 }
  records(): ManagedWorktreeRecord[] { this.ensureHydrated(); return [...this.recordsById.values()] }
  list(): ManagedWorktreeRecord[] { return this.records().sort((a, b) => b.createdAt - a.createdAt) }
  findById(id: string): ManagedWorktreeRecord | undefined { this.ensureHydrated(); return this.recordsById.get(worktreeKvKey(id)) }

  append(record: ManagedWorktreeRecord): void {
    this.ensureHydrated()
    const kvKey = worktreeKvKey(record.id)
    this.kv.worktrees.set(kvKey, record)
    this.putCachedRecord(kvKey, record)
  }

  requireById(id: string): ManagedWorktreeRecord {
    const record = this.findById(id)
    if (record === undefined) throw new HelmxError('not_found', `受管 worktree 记录 ${id} 不存在（存储状态不一致）`, 404, { id })
    return record
  }

  updateRecord(id: string, mutate: (record: ManagedWorktreeRecord) => ManagedWorktreeRecord): void {
    const existing = this.requireById(id)
    const kvKey = worktreeKvKey(id)
    const next = mutate(existing)
    assertPersistedRecordValid(next, kvKey)
    this.kv.worktrees.set(kvKey, next)
    this.putCachedRecord(kvKey, next)
  }

  assertMetadataSecretFree(fields: Record<string, string>, identity: Record<string, string | number | undefined>): void {
    const offenders: string[] = []
    for (const [name, value] of Object.entries(fields)) {
      if (value !== '' && this.redact(value) !== value) offenders.push(`${name}=${this.redact(value)}`)
    }
    if (offenders.length === 0) return
    const identityEntries = Object.entries(identity).filter(([, v]) => v !== undefined && v !== '')
    const identityText = identityEntries.map(([k, v]) => `${k}: ${String(v)}`).join('，')
    throw new HelmxError(
      'worktree_metadata_secret',
      `受管 worktree 元数据疑似包含已登记机密，拒绝登记与原始落库（脱敏值：${offenders.join('；')}）${identityText ? `【定位：${identityText}】` : ''}；请调整路径/分支命名或先轮换机密`,
      400,
      { ...Object.fromEntries(identityEntries), redactedFields: offenders },
    )
  }

  prepareHold(
    hold: { pluginId: string; holdId: string; label: string; acquiredAt?: number },
    identity: Record<string, string | number | undefined> = {},
  ): ManagedWorktreeHold {
    if (!isRecord(hold)) throw new HelmxError('validation_error', 'hold 必须为对象', 400)
    for (const key of Object.keys(hold)) {
      if (!ALLOWED_HOLD_KEYS.has(key)) throw new HelmxError('validation_error', `hold 含未知字段 '${key}'`, 400, { key })
    }
    assertNonBlankArg(hold['pluginId'], 'hold.pluginId')
    assertNonBlankArg(hold['holdId'], 'hold.holdId')
    assertNonBlankArg(hold['label'], 'hold.label')
    const acquiredAt = hold['acquiredAt'] ?? Date.now()
    if (!isNonNegFinite(acquiredAt)) throw new HelmxError('validation_error', 'hold.acquiredAt 必须为非负有限数值', 400)
    const safeLabel = this.redact(hold['label'].trim())
    if (!isNonBlank(safeLabel)) throw new HelmxError('validation_error', 'hold.label 脱敏后为空，拒绝登记', 400)
    this.assertMetadataSecretFree({ holdPluginId: hold['pluginId'], holdId: hold['holdId'], holdLabel: safeLabel }, identity)
    return { pluginId: hold['pluginId'], holdId: hold['holdId'], label: safeLabel, acquiredAt }
  }

  setHold(
    id: string,
    hold: { pluginId: string; holdId: string; label: string; acquiredAt?: number },
    identity: Record<string, string | number | undefined> = {},
  ): ManagedWorktreeRecord {
    assertNonBlankArg(id, 'worktreeId')
    const normalized = this.prepareHold(hold, { worktreeId: id, ...identity })
    let updated!: ManagedWorktreeRecord
    this.updateRecord(id, (record) => {
      if (record.status === 'removed') {
        throw new HelmxError('worktree_missing', `受管 worktree '${record.path}' 已被清理，无法挂载持久持有锁`, 409, { worktreeId: id, path: record.path })
      }
      return (updated = { ...record, hold: normalized })
    })
    return updated
  }

  releaseHold(id: string, pluginId: string, holdId: string): boolean {
    assertNonBlankArg(id, 'worktreeId')
    assertNonBlankArg(pluginId, 'pluginId')
    assertNonBlankArg(holdId, 'holdId')
    const record = this.findById(id)
    if (record?.hold === undefined) return false
    if (record.hold.pluginId !== pluginId || record.hold.holdId !== holdId) {
      throw new HelmxError(
        'worktree_hold_mismatch',
        `受管 worktree '${record.path}' 当前持有锁归属不匹配（持有方 ${record.hold.pluginId}:${record.hold.holdId}，请求释放方 ${pluginId}:${holdId}）`,
        409,
        {
          worktreeId: record.id,
          path: record.path,
          expectedPluginId: pluginId,
          expectedHoldId: holdId,
          actualPluginId: record.hold.pluginId,
          actualHoldId: record.hold.holdId,
          label: this.redact(record.hold.label),
        },
      )
    }
    const { hold: _cleared, ...clean } = record
    const kvKey = worktreeKvKey(id)
    this.kv.worktrees.set(kvKey, clean)
    this.putCachedRecord(kvKey, clean)
    return true
  }

  getForConversation(conversationId: number): ManagedWorktreeRecord | undefined {
    const records = this.records().filter((r) => r.conversationId === conversationId)
    const active = records.filter((r) => r.status === 'active')
    return latestBy(active.length > 0 ? active : records, (r) => r.createdAt)
  }

  getForExecution(executionId: string): ManagedWorktreeRecord | undefined {
    if (!isNonBlank(executionId)) return undefined
    const binding = this.kv.agentBindings.get(executionBindingKvKey(executionId))
    return binding !== undefined && 'worktreeId' in binding && binding.executionId === executionId ? this.findById(binding.worktreeId) : undefined
  }

  findAttachable(conversationId: number): ManagedWorktreeRecord | undefined {
    return latestBy(
      this.records().filter((r) => r.status === 'active' && r.attachOrigin !== undefined && r.parentConversationId === conversationId),
      (r) => r.createdAt,
    )
  }

  findActive(query: WorktreeRecordSelector): ManagedWorktreeRecord | undefined {
    if (query.worktreeId !== undefined) {
      const record = this.findById(query.worktreeId)
      return record?.status === 'active' ? record : undefined
    }
    const active = this.records().filter((r) => r.status === 'active')
    if (query.conversationId !== undefined) return latestBy(active.filter((r) => r.conversationId === query.conversationId), (r) => r.createdAt)
    if (query.path !== undefined) {
      const byPath = active.filter((r) => r.path === query.path && (query.nodeId === undefined || r.nodeId === query.nodeId))
      assertSingleNode(byPath, query.path, 'active 登记', '查询')
      return latestBy(byPath, (r) => r.createdAt)
    }
    return undefined
  }

  findByLocation(nodeId: string, cwd: string, opts?: { activeOnly?: boolean }): ManagedWorktreeRecord | undefined {
    if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
    const normalizedNode = nodeId.trim() || 'local'
    const activeOnly = opts?.activeOnly === true
    const matches = this.records().filter((r) => (!activeOnly || r.status === 'active') && r.nodeId === normalizedNode && this.containsPath(r.path, cwd))
    if (matches.length === 0) return undefined
    return matches.reduce((best, cur) => {
      if (cur.path.length !== best.path.length) return cur.path.length > best.path.length ? cur : best
      if ((cur.status === 'active') !== (best.status === 'active')) return cur.status === 'active' ? cur : best
      return cur.createdAt >= best.createdAt ? cur : best
    })
  }

  findActiveByLocation(nodeId: string, cwd: string): ManagedWorktreeRecord | undefined {
    return this.findByLocation(nodeId, cwd, { activeOnly: true })
  }

  resolveRecord(input: WorktreeRecordSelector, mode: WorktreeResolveMode): ManagedWorktreeRecord {
    validateWorktreeSelector(input, mode)
    const scopeHint = mode === 'inspect' ? 'inspect 仅检视 helmx 登记的隔离 worktree' : 'cleanup 仅清理 helmx 登记的隔离 worktree，绝不触碰未登记目录'
    if (input.worktreeId !== undefined) {
      const record = this.findById(input.worktreeId)
      if (record === undefined) throw new HelmxError('not_found', `未找到受管 worktree 记录 ${input.worktreeId}`, 404, { worktreeId: input.worktreeId })
      return record
    }
    if (input.conversationId !== undefined) {
      const record = this.getForConversation(input.conversationId)
      if (record === undefined) {
        throw new HelmxError('not_found', `未找到会话 ${input.conversationId} 绑定的受管 worktree 记录；${scopeHint}`, 404, { conversationId: input.conversationId })
      }
      return record
    }
    const matches = this.records().filter((r) => r.path === input.path && (input.nodeId === undefined || r.nodeId === input.nodeId))
    if (matches.length === 0) {
      const suffix = mode === 'inspect' ? `${scopeHint}，不支持任意目录` : scopeHint
      throw new HelmxError(
        'not_found',
        `未找到路径 ${input.path}${input.nodeId !== undefined ? `（节点 ${input.nodeId}）` : ''} 的受管 worktree 记录；${suffix}`,
        404,
        { path: input.path, ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}) },
      )
    }
    const pool = mode === 'inspect' ? matches : matches.filter((r) => r.status === 'active')
    assertSingleNode(pool, input.path!, mode === 'inspect' ? '登记' : 'active 登记', mode === 'inspect' ? '检视' : '清理', '（或改用 worktreeId 精确指定）')
    return (pool.length > 0 ? latestBy(pool, (r) => r.createdAt) : latestBy(matches, (r) => r.removedAt ?? r.createdAt))!
  }

  containsPath(path: string, candidate: string): boolean {
    const win = /^[A-Za-z]:[\\/]|^\\\\/.test(path)
    const norm = (v: string) => { const s = v.replaceAll('\\', '/').replace(/\/$/, ''); return win ? s.toLowerCase() : s }
    const base = norm(path)
    const probe = norm(candidate)
    return probe === base || probe.startsWith(`${base}/`)
  }

  isConversationWorking(id: number): boolean {
    if (this.host === undefined) return false
    const status = this.host.getConversation(id).status
    return status === 'working' || status === 'blocked'
  }

  leasePathOf(lease: WorktreeLeaseRecord, nodeId: string): string | undefined {
    if (lease.nodeId !== undefined && lease.path !== undefined) return lease.nodeId === nodeId ? lease.path : undefined
    const record = this.findById(lease.worktreeId)
    if (record !== undefined) return record.nodeId === nodeId ? record.path : undefined
    return lease.info.nodeId === nodeId ? (lease.info.effectiveCwd ?? extractWorktreeExecutionMeta(lease.info).worktree?.path) : undefined
  }

  private executionKey(info: Pick<AgentExecutionInfo, 'executionId' | 'conversationId'>): string {
    return `${info.executionId ?? ''}\u0000${info.conversationId ?? ''}`
  }

  private executionCoversPath(info: AgentExecutionInfo, targetPath: string): boolean {
    const wt = extractWorktreeExecutionMeta(info).worktree
    return (info.effectiveCwd !== undefined && this.containsPath(targetPath, info.effectiveCwd)) || (wt !== undefined && this.containsPath(targetPath, wt.path))
  }

  private matchingLeases(nodeId: string, path: string): WorktreeLeaseRecord[] {
    const out: WorktreeLeaseRecord[] = []
    for (const lease of this.listLeases().values()) {
      const leasePath = this.leasePathOf(lease, nodeId)
      if (leasePath !== undefined && this.containsPath(path, leasePath)) out.push(lease)
    }
    return out
  }

  findOverlappingHeldRecord(nodeId: string, path: string, ignore?: { recordId: string; pluginId?: string }): ManagedWorktreeRecord | undefined {
    return this.records().find(
      (r) =>
        r.status === 'active' &&
        r.hold !== undefined &&
        !(ignore !== undefined && r.id === ignore.recordId && (ignore.pluginId === undefined || r.hold.pluginId === ignore.pluginId)) &&
        r.nodeId === nodeId &&
        (this.containsPath(path, r.path) || this.containsPath(r.path, path)),
    )
  }

  isPathInUse(nodeId: string, path: string, options?: { ignoreRecordHold?: { recordId: string; pluginId: string } }): boolean {
    if ((this.host?.listActiveSpawnExecutions() ?? []).some((info) => info.nodeId === nodeId && this.executionCoversPath(info, path))) return true
    if (this.matchingLeases(nodeId, path).length > 0) return true
    return this.findOverlappingHeldRecord(nodeId, path, options?.ignoreRecordHold) !== undefined
  }

  assertNoUnknownExecution(nodeId: string, path: string): void {
    const active = new Set((this.host?.listActiveSpawnExecutions() ?? []).map((info) => this.executionKey(info)))
    for (const lease of this.matchingLeases(nodeId, path)) {
      if (!active.has(this.executionKey(lease.info))) {
        throw new HelmxError(
          'worktree_execution_unknown',
          '工作树存在重启中断或未确认停止的执行，不能清理；请先检视并续接收尾，或确认停止后在目标节点手动清理 Git 工作树',
          409,
          { nodeId, path, executionId: lease.info.executionId, conversationId: lease.info.conversationId, phase: lease.phase },
        )
      }
    }
  }

  listLeases(): Map<string, WorktreeLeaseRecord> {
    return new Map(listAllKvEntries(this.kv.leases).map((e) => [e.key, e.value]))
  }

  findConversationLease(worktreeId: string, conversationId: number): { token: string; lease: WorktreeLeaseRecord } | undefined {
    for (const [token, lease] of this.listLeases()) {
      if (lease.worktreeId === worktreeId && lease.info.conversationId === conversationId) return { token, lease }
    }
    return undefined
  }

  private async persistNewLease(record: WorktreeLeaseRecord): Promise<string> {
    const token = randomUUID()
    this.liveLeaseTokens.add(token)
    try {
      this.kv.leases.set(token, record)
      await this.kv.leases.flush()
      return token
    } catch (error) {
      this.kv.leases.delete(token)
      this.liveLeaseTokens.delete(token)
      throw error
    }
  }

  openPendingLease(target: { nodeId: string; path: string; worktreeId?: string }): Promise<string> {
    return this.persistNewLease({
      phase: 'pending',
      nodeId: target.nodeId,
      path: target.path,
      info: { nodeId: target.nodeId },
      worktreeId: target.worktreeId ?? `${target.nodeId}:${target.path}`,
      createdAt: Date.now(),
    })
  }

  updateLease(token: string, info: AgentExecutionInfo): void {
    const lease = this.kv.leases.get(token)
    if (lease !== undefined) this.kv.leases.set(token, { ...lease, phase: 'running', info })
  }

  async acquireReattachLease(
    target: { worktreeId: string; nodeId: string; path: string },
    match: { conversationId?: number },
    info: AgentExecutionInfo,
  ): Promise<string> {
    const existing = match.conversationId !== undefined ? this.findConversationLease(target.worktreeId, match.conversationId) : undefined
    if (existing !== undefined) {
      this.liveLeaseTokens.add(existing.token)
      this.kv.leases.set(existing.token, {
        ...existing.lease,
        phase: 'running',
        nodeId: target.nodeId,
        path: target.path,
        info: { ...existing.lease.info, ...info },
      })
      await this.kv.leases.flush()
      return existing.token
    }
    return this.persistNewLease({ phase: 'running', nodeId: target.nodeId, path: target.path, info, worktreeId: target.worktreeId, createdAt: Date.now() })
  }

  async restoreLease(token: string, previous: WorktreeLeaseRecord): Promise<void> {
    this.liveLeaseTokens.delete(token)
    this.kv.leases.set(token, previous)
    await this.kv.leases.flush()
  }

  async settleLease(token: string, succeeded: boolean, neverStarted: boolean): Promise<void> {
    if (!succeeded && !neverStarted) return
    this.liveLeaseTokens.delete(token)
    if (this.kv.leases.delete(token)) await this.kv.leases.flush()
  }

  async settleLeaseAfterNextFailure(token: string, execution: AgentExecutionInfo | undefined): Promise<void> {
    if (execution === undefined) return
    if (execution.conversationId !== undefined) {
      try { if (!this.isConversationWorking(execution.conversationId)) await this.settleLease(token, true, false) } catch { return }
      return
    }
    if (execution.executionId !== undefined) await this.settleLease(token, true, false)
  }

  async clearStaleLeases(worktreeId: string): Promise<void> {
    let changed = false
    for (const entry of listAllKvEntries(this.kv.leases)) {
      if (entry.value.worktreeId === worktreeId && !this.liveLeaseTokens.has(entry.key) && this.kv.leases.delete(entry.key)) changed = true
    }
    if (changed) await this.kv.leases.flush()
  }

  async reconcileStoppedNativeLeases(): Promise<number> {
    const entries = listAllKvEntries(this.kv.leases)
    if (entries.length === 0) return 0
    const activeInfos = this.host?.listActiveSpawnExecutions() ?? []
    const activeKeys = new Set(activeInfos.map((info) => this.executionKey(info)))
    const isLeaseActive = (lease: WorktreeLeaseRecord): boolean =>
      ((lease.info.executionId !== undefined || lease.info.conversationId !== undefined) && activeKeys.has(this.executionKey(lease.info))) ||
      activeInfos.some((info) => {
        const leasePath = info.nodeId !== undefined ? this.leasePathOf(lease, info.nodeId) : undefined
        return leasePath !== undefined && this.executionCoversPath(info, leasePath)
      })
    let removed = 0
    for (const { key: token, value: lease } of entries) {
      if (this.liveLeaseTokens.has(token) || isLeaseActive(lease)) continue
      let drop = lease.phase === 'pending'
      if (!drop && lease.phase === 'running') {
        if (lease.info.conversationId !== undefined) {
          try { drop = !this.isConversationWorking(lease.info.conversationId) } catch (error) {
            if (isConversationNotFoundError(error)) drop = true
            else process.stderr.write(`builtin:worktree reconcileStoppedNativeLeases: skip lease ${lease.worktreeId} (conv ${lease.info.conversationId} lookup failed): ${errorMessageOf(error)}\n`)
          }
        } else if (lease.info.executionId !== undefined) {
          drop = true
        }
      }
      if (drop && this.kv.leases.delete(token)) removed += 1
    }
    if (removed > 0) await this.kv.leases.flush()
    return removed
  }

  resolveResumeChildId(request: AgentSpawnRequest): number | undefined {
    if (request.resume === undefined) return undefined
    if (/^\d+$/.test(request.resume)) return Number(request.resume)
    const binding = this.kv.agentBindings.get(worktreeKvKey(request.resume))
    return binding !== undefined && 'childId' in binding ? binding.childId : undefined
  }

  recordAgentBinding(agentId: string | undefined, childId: number | undefined, parentConversationId: number): void {
    if (!agentId || childId === undefined) return
    const kvKey = worktreeKvKey(agentId)
    const prev = this.kv.agentBindings.get(kvKey)
    if (prev !== undefined && 'childId' in prev && prev.childId === childId && prev.parentConversationId === parentConversationId) return
    this.kv.agentBindings.set(kvKey, { childId, parentConversationId })
  }

  recordExecutionBinding(executionId: string | undefined, worktreeId: string, parentConversationId: number): void {
    if (!isNonBlank(executionId) || !isNonBlank(worktreeId)) return
    const kvKey = executionBindingKvKey(executionId)
    const prev = this.kv.agentBindings.get(kvKey)
    if (prev !== undefined && 'executionId' in prev && prev.executionId === executionId && prev.worktreeId === worktreeId && prev.parentConversationId === parentConversationId) return
    this.kv.agentBindings.set(kvKey, { executionId, worktreeId, parentConversationId })
  }

  private pruneEntries(
    shouldDropBinding: (binding: WorktreeAgentBinding) => boolean,
    shouldDropRecord: (record: ManagedWorktreeRecord) => boolean,
  ): number {
    let pruned = 0
    for (const entry of listAllKvEntries(this.kv.agentBindings)) {
      if (shouldDropBinding(entry.value) && this.kv.agentBindings.delete(entry.key)) pruned += 1
    }
    this.ensureHydrated()
    if (this.recordsById.size === 0) return pruned
    const leasedIds = new Set(Array.from(this.listLeases().values(), (l) => l.worktreeId))
    for (const [kvKey, r] of [...this.recordsById.entries()]) {
      if (r.status === 'removed' && r.hold === undefined && !leasedIds.has(r.id) && shouldDropRecord(r)) {
        if (this.kv.worktrees.delete(kvKey)) pruned += 1
        this.recordsById.delete(kvKey)
      }
    }
    return pruned
  }

  pruneConversation(conversationId: number): void {
    this.pruneEntries(
      (b) => ('childId' in b && b.childId === conversationId) || b.parentConversationId === conversationId,
      (r) => r.conversationId === conversationId || r.parentConversationId === conversationId,
    )
  }

  async reconcileDeletedConversations(isConversationAlive: (id: number) => boolean): Promise<number> {
    const pruned = this.pruneEntries(
      (b) => ('childId' in b && !isConversationAlive(b.childId)) || !isConversationAlive(b.parentConversationId),
      (r) => {
        const convIds = [r.conversationId, r.parentConversationId].filter((cid): cid is number => cid !== undefined)
        return convIds.length > 0 && convIds.every((cid) => !isConversationAlive(cid))
      },
    )
    if (pruned > 0) await this.flush()
    return pruned
  }
}
