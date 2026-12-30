/**
 * Shared unit-test host fixtures & workflow run/script builders for `builtin:workflow` tests.
 * Keeps `WorkflowPluginBackendStub` compatible with external callers (e.g. `plugin-client.test.ts`).
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  HelmxError,
  pinAction,
  type ActionManifest,
  type AgentSpawnRequest,
  type ConversationInit,
  type ConversationSummary,
  type ConversationVisit,
  type EnvExecRequest,
  type EnvExecResponse,
  type MaybePromise,
  type NodePathUsage,
  type PluginDefinition,
} from '@helmx/protocol'
import { PluginHostBackendFixtureBase } from '@helmx/kernel/testing'
import { createWorkflowPlugin } from '../../src/workflow.js'
import {
  createMemoryKvStore,
  WorkflowService,
  type RunDetail,
  type RunHeader,
  type WorkflowKvStore,
  type WorkflowServiceHost,
  type WorkflowServiceOptions,
} from '../../src/workflow/runs/index.js'
import {
  createTempDir,
  makeConversationSummary,
  openMinimalRuntime,
  visitTestConversations,
  type CleanupRegistrar,
  type OpenMinimalRuntimeOptions,
} from './plugin-test-env.js'

export interface WorkflowPluginBackendStubOptions {
  initialConversations?: number[]
  awaitListeners?: boolean
  execEnvResult?: EnvExecResponse | 'reject'
}

export class WorkflowPluginBackendStub extends PluginHostBackendFixtureBase {
  conversations = new Map<number, ConversationSummary>()
  emitted: Array<{ type: string; payload: unknown }> = []
  private listeners = new Map<string, Set<(payload: unknown) => MaybePromise<void>>>()
  private readonly awaitListeners: boolean
  private readonly execEnvResult: EnvExecResponse | 'reject'
  cleanupWorktreeImpl:
    | (() => Promise<{
        removed: boolean; worktreeId: string; path: string; branch: string; nodeId: string; branchDeleted: boolean
      }>)
    | undefined

  constructor(options: WorkflowPluginBackendStubOptions = {}) {
    super()
    this.awaitListeners = options.awaitListeners ?? false
    this.execEnvResult = options.execEnvResult ?? 'reject'
    for (const id of options.initialConversations ?? [1, 2]) {
      this.conversations.set(id, makeConversationSummary({ id }))
    }
  }

  get events(): Array<{ type: string; payload: unknown }> { return this.emitted }
  dispatchTrigger(): Promise<void> { return Promise.resolve() }
  deliverAgentReport(): Promise<void> { return Promise.resolve() }
  createConversation(_init?: ConversationInit): Promise<ConversationSummary> { return Promise.resolve(makeConversationSummary({ id: 99 })) }
  listConversations(): ConversationSummary[] { return [...this.conversations.values()] }
  visitConversations(options: ConversationVisit) { visitTestConversations(this.conversations.values(), options) }
  getConversation(id: number): ConversationSummary {
    const found = this.conversations.get(id)
    if (found === undefined) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
    return found
  }
  updateConversation(id: number): Promise<ConversationSummary> { return Promise.resolve(this.getConversation(id)) }
  abortConversation(_id?: number): Promise<void> { return Promise.resolve() }
  getConversationActivity(): { consecutiveErrors: number } { return { consecutiveErrors: 0 } }
  getConversationOwnership(_id?: number): 'helmx' | 'human' { return 'human' }
  spawnAgent(_req?: AgentSpawnRequest): Promise<unknown> { return Promise.resolve('spawned') }
  runGate(): Promise<{ ok: boolean; output: string }> { return Promise.resolve({ ok: true, output: '' }) }
  cleanupWorktree() {
    if (this.cleanupWorktreeImpl) return this.cleanupWorktreeImpl()
    return Promise.resolve({ removed: true, worktreeId: 'local:/x', path: '/x', branch: 'b', nodeId: 'local', branchDeleted: false })
  }
  execEnv(_req?: EnvExecRequest, _opts?: { signal?: AbortSignal }): Promise<EnvExecResponse> {
    return this.execEnvResult === 'reject'
      ? Promise.reject(new HelmxError('unsupported', '本 fixture 不执行节点命令', 501))
      : Promise.resolve(this.execEnvResult)
  }
  listActiveSpawnExecutions(): never[] { return [] }
  redact(text: string): string { return text }
  executionEnv(_nodeId: string, _cwd: string): import('@earendil-works/pi-durable/env').ExecutionEnv {
    return {
      exists: async () => ({ ok: true, value: true }) as const,
      canonicalPath: async (path: string) => ({ ok: true, value: path }) as const,
    } as unknown as import('@earendil-works/pi-durable/env').ExecutionEnv
  }
  inspectNodePathUsage(input: { nodeId: string; path: string }): Promise<NodePathUsage> {
    return Promise.resolve({
      path: input.path, processes: [], matchedTotal: 0, processesTruncated: false,
      complete: true, unobservable: 0, diagnostics: [],
    })
  }
  invokeAction(): Promise<unknown> { return Promise.resolve({}) }
  prepareAction(): { idempotent: boolean } { return { idempotent: false } }
  withFileMutationQueue(): Promise<never> { throw new Error('本 fixture 不承载文件互斥队列') }
  listActions(): never[] { return [] }
  manageConversation(): () => void { return () => {} }
  markConversationOwnership(_id?: number, _ownedBy?: 'human' | 'helmx'): void {}
  createAsk(): Promise<never> { return Promise.reject(new HelmxError('unsupported', '测试后端不提供 ask', 501)) }
  cancelAsk(): Promise<void> { return Promise.resolve() }
  registerAskSeqResolver(): () => void { return () => {} }
  onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void {
    let set = this.listeners.get(type)
    if (!set) { set = new Set(); this.listeners.set(type, set) }
    set.add(listener)
    return () => { set!.delete(listener) }
  }
  emit(type: string, payload: unknown): void {
    const set = this.listeners.get(type)
    if (!set) return
    for (const listener of [...set]) void listener(payload)
  }
  emitEvent(type: string, payload: unknown): MaybePromise<void> {
    this.emitted.push({ type, payload })
    const set = this.listeners.get(type)
    if (!set || set.size === 0) return
    if (this.awaitListeners) {
      return (async () => { for (const listener of [...set]) await listener(payload) })()
    }
    for (const listener of [...set]) void listener(payload)
  }
}

export const withTestContract = (manifest: ActionManifest) => ({ ...manifest, contract: pinAction(manifest) })

export const testRunContext = {
  assertReceiptAccess() { throw new Error('Unexpected resource receipt in test host') },
  assertResourceAccess() {},
  captureDelegation: () => ({ subjects: ['plugin:builtin:workflow'], query: false }),
}
export const testDslSnapshot = { dslVersion: 1, delegation: testRunContext.captureDelegation() }

export function makeWorkflowServiceHost(
  overrides: Partial<WorkflowServiceHost> & { cwd?: string } = {},
): WorkflowServiceHost {
  const { cwd, invokeAction, listActions, ...rest } = overrides
  return {
    ...testRunContext,
    async spawnAgent() { throw new Error('unexpected spawnAgent in test host') },
    async invokeAction(p, a, input, context, origin) {
      if (!invokeAction) throw new Error('unexpected invokeAction in test host')
      const result = await invokeAction(p, a, input, context, origin)
      await context?.onCommitted?.(result, [])
      return result
    },
    listActions: () => listActions?.().map(withTestContract) ?? [],
    prepareAction: () => ({ idempotent: false }),
    getConversation: (id) => makeConversationSummary({ id, ...(cwd !== undefined ? { cwd } : {}) }),
    async abortConversationGuarded() {},
    emitEvent() {},
    async runGate() { return { ok: true, output: '' } },
    ...rest,
  }
}

export async function openWorkflowRuntime(
  options: OpenMinimalRuntimeOptions & { extraPlugins?: readonly PluginDefinition[] } = {},
) {
  const { extraPlugins = [], autoStart = false, ...rest } = options
  return openMinimalRuntime([createWorkflowPlugin(), ...extraPlugins], { autoStart, ...rest })
}

/** Keep teardown strict. Fault tests that check close failures explicitly own their service. */
export function openTestService(t: CleanupRegistrar, options: Partial<WorkflowServiceOptions> = {}) {
  const { dataDir = createTempDir(t, 'helmx-wf-service-'), host = makeWorkflowServiceHost(), ...rest } = options
  const service = new WorkflowService({ dataDir, host, ...rest })
  t.onTestFinished(() => service.close())
  return service
}

export async function runAndWait(service: WorkflowService, ...args: Parameters<WorkflowService['run']>) {
  const started = await service.run(...args)
  await service.wait(started.id)
  return started
}

export function readHeader(kv: WorkflowKvStore<RunHeader>, runId: string): RunHeader {
  const hit = kv.get(runId)
  assert.ok(hit !== undefined, `missing RunHeader for ${runId}`)
  return hit
}

export function makeNotificationHost(notifyFailTimes = 0) {
  type Notify = Parameters<NonNullable<WorkflowServiceHost['onBackgroundAgentSettled']>>
  const settledCalls: Array<{ summary: Notify[0] } & Notify[1]> = []
  const guardedAborts: number[] = []
  return {
    ...makeWorkflowServiceHost({
      spawnAgent: async () => '后台节点结果',
      invokeAction: async () => { throw new Error('此测试不调用动作') },
      getConversation: (id) => makeConversationSummary({ id, title: `conv-${id}`, cwd: '/tmp', model: 'x/y', createdAt: 0, updatedAt: 0 }),
      abortConversationGuarded: async (id) => { guardedAborts.push(id) },
      onBackgroundAgentSettled: async (summary, info) => {
        if (notifyFailTimes > 0) {
          notifyFailTimes--
          throw new Error('simulated notify failure')
        }
        settledCalls.push({ summary, ...info })
      },
    }),
    guardedAborts,
    settledCalls,
  }
}

/** Each probe starts a fresh service against the same KV, detail files and notification sink. */
export async function checkOnRestart(options: WorkflowServiceOptions, check: () => void, times = 1) {
  for (let i = 0; i < times; i++) {
    const reopened = new WorkflowService(options)
    try {
      await reopened.init()
      check()
    } finally { await reopened.close() }
  }
}

export function makeWorkflowServiceEnv(
  t: CleanupRegistrar,
  spawnAgent?: WorkflowServiceHost['spawnAgent'],
  hostOverrides?: Partial<WorkflowServiceHost>,
  options: Omit<WorkflowServiceOptions, 'dataDir' | 'host' | 'kv'> & { kv?: WorkflowKvStore<RunHeader>; prefix?: string } = {},
) {
  const { prefix = 'helmx-wf-service-', kv = createMemoryKvStore<RunHeader>(), ...config } = options
  const dataDir = createTempDir(t, prefix)
  const guardedAborts: number[] = []
  const host = makeWorkflowServiceHost({
    ...(spawnAgent !== undefined ? { spawnAgent } : {}),
    getConversation: (id: number) =>
      makeConversationSummary({ id, title: '测试父会话', cwd: dataDir, createdAt: 0, updatedAt: 0 }),
    async abortConversationGuarded(id: number) { guardedAborts.push(id) },
    ...hostOverrides,
  })
  const service = new WorkflowService({ dataDir, kv, host, ...config })
  t.onTestFinished(async () => { await service.close().catch(() => {}) })
  return { dataDir, kv, host, service, guardedAborts }
}

/** Shared run-detail file helpers for workflow service / plugin tests. */
export const runDetailPath = (dataDir: string, runId: string): string =>
  join(dataDir, 'runs', `${runId}.detail.json`)

export const readRunDetail = (dataDir: string, runId: string): RunDetail =>
  JSON.parse(readFileSync(runDetailPath(dataDir, runId), 'utf8')) as RunDetail

export function writeRunDetail(dataDir: string, runId: string, detail: RunDetail): void {
  const path = runDetailPath(dataDir, runId)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(detail), 'utf8')
}

/** Tool-result message inspectors shared by subagent/workflow tool tests. */
export function toolNameOf(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const m = message as { role?: string; toolName?: string }
  return m.role === 'toolResult' ? m.toolName : undefined
}

export function findToolResultMessage(messages: readonly unknown[], toolName: string): Record<string, unknown> | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (toolNameOf(messages[i]) === toolName) return messages[i] as Record<string, unknown>
  }
  return undefined
}

export function toolResultText(message: unknown): string {
  const content = (message as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

export function toolResultDetails<T = Record<string, unknown>>(message: unknown): T | undefined {
  return (message as { details?: T } | undefined)?.details
}

export function extractRunId(text: string): string {
  const m = /\bwf_[a-zA-Z0-9_-]+\b/.exec(text)
  if (!m) throw new Error(`runId not found in text: ${text}`)
  return m[0]
}
