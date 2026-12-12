/**
 * Shared unit-test host fixtures for `builtin:workflow` PluginHost and WorkflowService tests.
 * Eliminates repeated `FakeBackend extends PluginHostBackendFixtureBase` and
 * `WorkflowServiceHost` boilerplate across unit suites without altering assertions.
 */
import {
  HelmxError,
  type AgentSpawnRequest,
  type ConversationInit,
  type ConversationSummary,
  type EnvExecRequest,
  type EnvExecResponse,
  type MaybePromise,
  type NodePathUsage,
  type PluginDefinition,
} from '@helmx/protocol'
import { PluginHostBackendFixtureBase } from '@helmx/kernel/testing'
import { createWorkflowPlugin } from '../../src/workflow.js'
import type { WorkflowHost } from '../../src/workflow/dsl/index.js'
import {
  createMemoryKvStore,
  WorkflowService,
  type RunHeader,
  type WorkflowKvStore,
  type WorkflowServiceHost,
} from '../../src/workflow/runs/index.js'
import {
  createTempDir,
  makeConversationSummary,
  openMinimalRuntime,
  type CleanupRegistrar,
  type OpenMinimalRuntimeOptions,
} from './plugin-test-env.js'

export interface WorkflowPluginBackendStubOptions {
  initialConversations?: number[]
  awaitListeners?: boolean
  execEnvResult?: EnvExecResponse | 'reject'
}

/**
 * Reusable `PluginHostBackendFixtureBase` stub for workflow plugin boundary,
 * session-doc projection, and controlled-stop tests.
 */
export class WorkflowPluginBackendStub extends PluginHostBackendFixtureBase {
  conversations = new Map<number, ConversationSummary>()
  emitted: Array<{ type: string; payload: unknown }> = []
  private listeners = new Map<string, Set<(payload: unknown) => MaybePromise<void>>>()
  private readonly awaitListeners: boolean
  private readonly execEnvResult: EnvExecResponse | 'reject'
  cleanupWorktreeImpl:
    | (() => Promise<{
        removed: boolean
        worktreeId: string
        path: string
        branch: string
        nodeId: string
        branchDeleted: boolean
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

  get events(): Array<{ type: string; payload: unknown }> {
    return this.emitted
  }

  dispatchTrigger(): Promise<void> {
    return Promise.resolve()
  }
  deliverAgentReport(): Promise<void> {
    return Promise.resolve()
  }
  createConversation(_init?: ConversationInit): Promise<ConversationSummary> {
    return Promise.resolve(makeConversationSummary({ id: 99 }))
  }
  listConversations(): ConversationSummary[] {
    return [...this.conversations.values()]
  }
  getConversation(id: number): ConversationSummary {
    const found = this.conversations.get(id)
    if (found === undefined) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
    return found
  }
  updateConversation(id: number): Promise<ConversationSummary> {
    return Promise.resolve(this.getConversation(id))
  }
  abortConversation(_id?: number): Promise<void> {
    return Promise.resolve()
  }
  getConversationActivity(): { consecutiveErrors: number } {
    return { consecutiveErrors: 0 }
  }
  getConversationOwnership(_id?: number): 'helmx' | 'human' {
    return 'human'
  }
  spawnAgent(_req?: AgentSpawnRequest): Promise<unknown> {
    return Promise.resolve('spawned')
  }
  runGate(): Promise<{ ok: boolean; output: string }> {
    return Promise.resolve({ ok: true, output: '' })
  }
  cleanupWorktree(): Promise<{
    removed: boolean
    worktreeId: string
    path: string
    branch: string
    nodeId: string
    branchDeleted: boolean
  }> {
    if (this.cleanupWorktreeImpl) return this.cleanupWorktreeImpl()
    return Promise.resolve({
      removed: true,
      worktreeId: 'local:/x',
      path: '/x',
      branch: 'b',
      nodeId: 'local',
      branchDeleted: false,
    })
  }
  execEnv(_req?: EnvExecRequest, _opts?: { signal?: AbortSignal }): Promise<EnvExecResponse> {
    if (this.execEnvResult === 'reject') {
      return Promise.reject(new HelmxError('unsupported', '本 fixture 不执行节点命令', 501))
    }
    return Promise.resolve(this.execEnvResult)
  }
  listActiveSpawnExecutions(): never[] {
    return []
  }
  redact(text: string): string {
    return text
  }
  executionEnv(nodeId: string, cwd: string): import('@earendil-works/pi-durable/env').ExecutionEnv {
    void nodeId
    void cwd
    return {
      exists: async (_path: string) => ({ ok: true, value: true }) as const,
      canonicalPath: async (path: string) => ({ ok: true, value: path }) as const,
    } as unknown as import('@earendil-works/pi-durable/env').ExecutionEnv
  }
  inspectNodePathUsage(input: { nodeId: string; path: string }): Promise<NodePathUsage> {
    return Promise.resolve({
      path: input.path,
      processes: [],
      matchedTotal: 0,
      processesTruncated: false,
      complete: true,
      unobservable: 0,
      diagnostics: [],
    })
  }
  invokeAction(): Promise<unknown> {
    return Promise.resolve({})
  }
  prepareAction(): { idempotent: boolean } {
    return { idempotent: false }
  }
  withFileMutationQueue(): Promise<never> {
    throw new Error('本 fixture 不承载文件互斥队列')
  }
  listActions(): never[] {
    return []
  }
  manageConversation(): () => void {
    return () => {}
  }
  markConversationOwnership(_id?: number, _ownedBy?: 'human' | 'helmx'): void {}
  createAsk(): Promise<never> {
    return Promise.reject(new HelmxError('unsupported', '测试后端不提供 ask', 501))
  }
  cancelAsk(): Promise<void> {
    return Promise.resolve()
  }
  registerAskSeqResolver(): () => void {
    return () => {}
  }
  onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void {
    let set = this.listeners.get(type)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
    return () => {
      set!.delete(listener)
    }
  }
  /** Synchronous dispatch for simulating kernel broadcast events (conversation.upsert / deleted). */
  emit(type: string, payload: unknown): void {
    const set = this.listeners.get(type)
    if (set === undefined) return
    for (const listener of [...set]) void listener(payload)
  }
  emitEvent(type: string, payload: unknown): MaybePromise<void> {
    this.emitted.push({ type, payload })
    const set = this.listeners.get(type)
    if (set === undefined || set.size === 0) return
    if (this.awaitListeners) {
      return (async () => {
        for (const listener of [...set]) await listener(payload)
      })()
    }
    for (const listener of [...set]) void listener(payload)
  }
}

/** Minimal `WorkflowServiceHost` stub with sensible defaults for unit tests. */
export function makeWorkflowServiceHost(
  overrides: Partial<WorkflowServiceHost> & { cwd?: string } = {},
): WorkflowServiceHost {
  const { cwd, ...rest } = overrides
  return {
    async spawnAgent() {
      throw new Error('unexpected spawnAgent in test host')
    },
    async invokeAction() {
      throw new Error('unexpected invokeAction in test host')
    },
    listActions: () => [],
    getConversation: (id) => makeConversationSummary({ id, ...(cwd !== undefined ? { cwd } : {}) }),
    async abortConversationGuarded() {},
    emitEvent() {},
    async runGate() {
      return { ok: true, output: '' }
    },
    ...rest,
  }
}

export interface FakeWorkflowHostOptions {
  agentResult?: (prompt: string) => string
  actionHandler?: (actionId: string, input: unknown) => unknown
  prepareAction?: WorkflowHost['prepareAction']
  spawnDelayMs?: number
  runGate?: WorkflowHost['runGate']
}

export interface FakeWorkflowHostExtras {
  calls: string[]
  actionCalls: number
}

/** Deterministic in-memory `WorkflowHost` stub with call log & action counter. */
export function makeFakeWorkflowHost(
  options: FakeWorkflowHostOptions = {},
): WorkflowHost & FakeWorkflowHostExtras {
  const extras: FakeWorkflowHostExtras = { calls: [], actionCalls: 0 }
  return {
    calls: extras.calls,
    get actionCalls(): number {
      return extras.actionCalls
    },
    async spawnAgent(request) {
      extras.calls.push(`agent:${request.index}:${request.prompt}`)
      if (options.spawnDelayMs) await new Promise((r) => setTimeout(r, options.spawnDelayMs))
      return {
        ok: true,
        text: options.agentResult ? options.agentResult(request.prompt) : `ok:${request.prompt}`,
      }
    },
    abortAgent() {},
    async invokeAction(actionId, input) {
      extras.actionCalls++
      extras.calls.push(`action:${actionId}:${JSON.stringify(input)}`)
      const result = options.actionHandler ? await options.actionHandler(actionId, input) : { echoed: input }
      return { pluginId: 'p', actionId, result }
    },
    ...(options.prepareAction !== undefined ? { prepareAction: options.prepareAction } : {}),
    ...(options.runGate !== undefined ? { runGate: options.runGate } : {}),
    loadWorkflow() {
      return { ok: false, message: 'no nested workflows in fake host' }
    },
  }
}

/** Open a minimal `KernelRuntime` pre-registered with `builtin:workflow` (+ optional extra plugins). */
export async function openWorkflowRuntime(
  options: OpenMinimalRuntimeOptions & { extraPlugins?: readonly PluginDefinition[] } = {},
) {
  const { extraPlugins = [], autoStart = false, ...rest } = options
  return openMinimalRuntime([createWorkflowPlugin(), ...extraPlugins], { autoStart, ...rest })
}

/** Create an isolated `WorkflowService` test env backed by `createTempDir(t)` with automatic `service.close()`. */
export function makeWorkflowServiceEnv(
  t: CleanupRegistrar,
  spawnAgent?: WorkflowServiceHost['spawnAgent'],
  hostOverrides?: Partial<WorkflowServiceHost>,
  kvOverride?: WorkflowKvStore<RunHeader>,
  prefix = 'helmx-wf-service-',
) {
  const dataDir = createTempDir(t, prefix)
  const kv: WorkflowKvStore<RunHeader> = kvOverride ?? createMemoryKvStore<RunHeader>()
  const guardedAborts: number[] = []
  const host = makeWorkflowServiceHost({
    ...(spawnAgent !== undefined ? { spawnAgent } : {}),
    getConversation: (id: number) =>
      makeConversationSummary({ id, title: '测试父会话', cwd: dataDir, createdAt: 0, updatedAt: 0 }),
    async abortConversationGuarded(id: number) {
      guardedAborts.push(id)
    },
    ...hostOverrides,
  })
  const service = new WorkflowService({ dataDir, kv, host })
  t.onTestFinished(async () => {
    await service.close().catch(() => {})
  })
  return { dataDir, kv, host, service, guardedAborts }
}
