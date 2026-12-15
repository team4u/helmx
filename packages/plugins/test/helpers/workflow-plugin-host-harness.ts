/**
 * Shared unit-test host fixtures & workflow run/script builders for `builtin:workflow` tests.
 * Keeps `WorkflowPluginBackendStub` compatible with external callers (e.g. `plugin-client.test.ts`).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
  type RunDetail,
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

export function makeWorkflowServiceHost(
  overrides: Partial<WorkflowServiceHost> & { cwd?: string } = {},
): WorkflowServiceHost {
  const { cwd, ...rest } = overrides
  return {
    async spawnAgent() { throw new Error('unexpected spawnAgent in test host') },
    async invokeAction() { throw new Error('unexpected invokeAction in test host') },
    listActions: () => [],
    getConversation: (id) => makeConversationSummary({ id, ...(cwd !== undefined ? { cwd } : {}) }),
    async abortConversationGuarded() {},
    emitEvent() {},
    async runGate() { return { ok: true, output: '' } },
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

export function makeFakeWorkflowHost(
  options: FakeWorkflowHostOptions = {},
): WorkflowHost & FakeWorkflowHostExtras {
  const extras: FakeWorkflowHostExtras = { calls: [], actionCalls: 0 }
  return {
    calls: extras.calls,
    get actionCalls(): number { return extras.actionCalls },
    async spawnAgent(request) {
      extras.calls.push(`agent:${request.index}:${request.prompt}`)
      if (options.spawnDelayMs) await new Promise((r) => setTimeout(r, options.spawnDelayMs))
      return { ok: true, text: options.agentResult ? options.agentResult(request.prompt) : `ok:${request.prompt}` }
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
    loadWorkflow() { return { ok: false, message: 'no nested workflows in fake host' } },
  }
}

export async function openWorkflowRuntime(
  options: OpenMinimalRuntimeOptions & { extraPlugins?: readonly PluginDefinition[] } = {},
) {
  const { extraPlugins = [], autoStart = false, ...rest } = options
  return openMinimalRuntime([createWorkflowPlugin(), ...extraPlugins], { autoStart, ...rest })
}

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
    async abortConversationGuarded(id: number) { guardedAborts.push(id) },
    ...hostOverrides,
  })
  const service = new WorkflowService({ dataDir, kv, host })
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
