/** `builtin:swarm` 组合层集成测试共享环境基座。 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll } from 'vitest'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'
import type { KernelRuntime, EnvFabricFactory } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { actionToolResult } from '@helmx/kernel/testing'
import { fastInspectPathUsage } from './native-worktree-harness.js'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import type { CleanupRegistrar } from '@helmx/test-kit/node'
import { withLocalSkillHome } from '@helmx/envfabric/testing'
import { createMentionsPlugin } from '../../src/mentions.js'
import { createSwarmPlugin, SWARM_PLUGIN_ID, type BoardPost, type BoardViewDoc, type CollabGroupRecord } from '../../src/swarm.js'
import { createWorkflowPlugin } from '../../src/workflow.js'
import { createWorktreePlugin } from '../../src/worktree.js'
import { cleanupWorktreeLikeUser, createGitTemplate, fauxToolMsg, makeFauxProvider, openMinimalRuntime, waitFor, type FauxProviderHandle, type GitTemplate } from './plugin-test-env.js'

import { makePluginSeeder } from './plugin-seeder.js'
export { PI_AI_FAUX_URL } from './plugin-seeder.js'

export const WORKFLOW_ID = 'builtin:workflow'
export const WORKTREE_ID = 'builtin:worktree'

const seeder = makePluginSeeder(['mentions', 'workflow', 'worktree', 'swarm'])

export function buildSwarmSeederOpenSnippet(): string {
  return seeder.openSnippet('openSwarmApp', [
    { entry: 'mentions', factory: 'createMentionsPlugin' },
    { entry: 'workflow', factory: 'createWorkflowPlugin' },
    { entry: 'worktree', factory: 'createWorktreePlugin' },
    { entry: 'swarm', factory: 'createSwarmPlugin' },
  ])
}

export function spawnSigkillSeeder(
  t: CleanupRegistrar, root: string, scriptName: string, scriptBody: string, readyPattern: RegExp,
  env: Record<string, string> = {},
) {
  return seeder.start(root, scriptName, scriptBody, readyPattern, { t, env })
}

export function parseSeedLine<T>(stdout: string, prefix: string): T {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith(prefix))
  assert.ok(line !== undefined, `missing ${prefix} in stdout: ${stdout}`)
  return JSON.parse(line.slice(prefix.length)) as T
}

export interface SwarmRuntimeApp { kernel: KernelRuntime; fabric: EnvFabric; close(): Promise<void> }
export interface OpenSwarmRuntimeOptions {
  dataDir: string; cwd: string; faux: FauxProviderHandle; autoStart?: boolean; hubPlatform?: () => string | undefined; fullHub?: boolean
}

export async function openSwarmRuntime(options: OpenSwarmRuntimeOptions): Promise<SwarmRuntimeApp> {
  const { dataDir, cwd, faux, autoStart = true, hubPlatform, fullHub = false } = options
  let createdFabric: EnvFabric | undefined
  const execution: EnvFabricFactory = (ports) => { createdFabric = withLocalSkillHome(createEnvFabric(ports), dataDir); return createdFabric }
  const fabricOf = (): EnvFabric => { if (createdFabric === undefined) throw new Error('swarm test env: kernel did not create its EnvFabric'); return createdFabric }
  const installFastLocalPathUsage = (kernel: KernelRuntime): void => {
    if (hubPlatform !== undefined || process.platform !== 'linux') return
    const origInspect = kernel.envFabric.inspectPathUsage.bind(kernel.envFabric)
    kernel.envFabric.inspectPathUsage = fastInspectPathUsage(origInspect)
  }
  const common = { dataDir, cwd, execution, hubPlatform, autoStart }
  if (fullHub) {
    const { createHelmx } = await import('../../../hub/src/app.js')
    const app = await createHelmx({ ...common, externalSkillRoots: [], buildProvider: createPluginBuildProvider(), model: 'faux/faux-1', providers: [faux.provider] })
    try {
      installFastLocalPathUsage(app.kernel)
      if (app.kernel.plugins.get('builtin:title')?.enabled) await app.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
      await disableMemoryDreamSchedule(app.kernel)
      return { kernel: app.kernel, fabric: fabricOf(), close: () => app.close() }
    } catch (error) {
      await app.close().catch(() => {})
      throw error
    }
  }
  const { kernel, close } = await openMinimalRuntime(
    [createMentionsPlugin(), createWorkflowPlugin(), createWorktreePlugin(), createSwarmPlugin()],
    { ...common, faux, beforeStart: installFastLocalPathUsage },
  )
  return { kernel, fabric: fabricOf(), close }
}

export interface CloseGroupSettle {
  closed: boolean
  retainedWorktrees: Array<{ memberName: string; nodeId: string; worktreeId: string; branch: string; path: string; commitsAhead: number }>
  uncleanedWorktrees?: Array<{ memberName?: string; worktreeId: string; reason: string; path: string }>
}

export interface SwarmTestEnv {
  dataDir: string; repoDir: string; faux: FauxProviderHandle; app: SwarmRuntimeApp
  invoke<T = unknown>(actionId: string, input?: Record<string, unknown>, conversationId?: number, callOpts?: Record<string, unknown>): Promise<T>
  worktreeInvoke<T = unknown>(actionId: string, input?: Record<string, unknown>): Promise<T>
  createCoord(title?: string, extra?: Record<string, unknown>): Promise<{ id: number; cwd?: string; nodeId?: string }>
  createGroup(conversationId: number, title: string, extra?: Record<string, unknown>): Promise<{ groupId: string }>
  dispatchWorker<T = { workerConversationId: number; worktreeId?: string }>(input: Record<string, unknown>, conversationId: number): Promise<T>
  boardStatus(groupId: string, conversationId?: number): Promise<BoardViewDoc>
  closeGroup(input: Record<string, unknown>, conversationId?: number): Promise<CloseGroupSettle>
  archiveWorker<T = { archived: boolean; uncleanedWorktree?: { worktreeId: string; reason: string } }>(input: Record<string, unknown>, conversationId?: number): Promise<T>
  waitIdle(conversationId: number): Promise<void>
  waitSwarmSettled(timeoutMs?: number): Promise<void>
  close(): Promise<void>
}

export { fauxToolMsg }
export const fauxBash = (command: string) => fauxToolMsg('bash', { command })
export const fauxBoardPost = (to: string[], kind: string, body: string, extra: Record<string, unknown> = {}) =>
  fauxToolMsg('swarm_board_post', { to, kind, body, ...extra })

export const swarmInvoke = async <T = unknown>(
  kernel: Pick<KernelRuntime, 'plugins'>, actionId: string, input: Record<string, unknown> = {}, conversationId?: number, callOpts?: Record<string, unknown>,
): Promise<T> =>
  (await kernel.plugins.invokeAction(SWARM_PLUGIN_ID, actionId, input, conversationId !== undefined ? { conversationId } : undefined, callOpts as never)) as T

export const worktreeInvoke = async <T = unknown>(kernel: Pick<KernelRuntime, 'plugins'>, actionId: string, input: Record<string, unknown> = {}): Promise<T> =>
  (await kernel.plugins.invokeAction(WORKTREE_ID, actionId, input)) as T

export async function execDerivedTool<TOut>(kernel: KernelRuntime, toolName: string, input: Record<string, unknown>, ctx: { conversationId: number; callId?: string }) {
  const spec = kernel.plugins.listTools().find((t) => t.name === toolName)
  assert.ok(spec && spec.sourceKind === 'action', `expected derived action tool ${toolName}`)
  const normalized = actionToolResult(await kernel.plugins.executeTool(toolName, input, ctx), input, (s) => s, {
    structuredOutputSchema: spec.structuredOutputSchema,
    presentationMetaSchema: spec.presentationMetaSchema,
    projectPresentationMeta: spec.projectPresentationMeta,
    formatOutput: spec.formatOutput,
    toolName: spec.name,
  })
  return { output: normalized.output.map((b) => b.text).join(''), structuredOutput: normalized.structuredOutput as TOut, presentationMeta: normalized.details ?? {} }
}

export const groupPaths = (dataDir: string, groupId: string) => {
  const dir = join(dataDir, 'plugins', 'builtin%3Aswarm', 'groups', groupId)
  return { dir, metaPath: join(dir, 'meta.json'), boardPath: join(dir, 'board.jsonl') }
}

export const readGroupMeta = (dataDir: string, groupId: string) =>
  JSON.parse(readFileSync(groupPaths(dataDir, groupId).metaPath, 'utf8')) as CollabGroupRecord

export function mutateGroupMeta(dataDir: string, groupId: string, mutate: (meta: CollabGroupRecord) => void) {
  const meta = readGroupMeta(dataDir, groupId)
  mutate(meta)
  writeFileSync(groupPaths(dataDir, groupId).metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

export const getInputEntries = async (kernel: KernelRuntime, convId: number, limit = 50) =>
  (await kernel.conversations.getConversationDetail(convId, { limit })).entries.filter((e) => e.kind === 'helmx.input')

export const getBoardReportEntries = async (kernel: KernelRuntime, convId: number, limit = 50) =>
  (await getInputEntries(kernel, convId, limit)).filter((e) => JSON.stringify(e.data ?? '').includes('swarm_board_report'))

export const readBoardPosts = async (kernel: Pick<KernelRuntime, 'plugins'>, groupId: string, extra: Record<string, unknown> = {}): Promise<BoardPost[]> =>
  (await swarmInvoke<{ posts: BoardPost[] }>(kernel, 'board_read', { groupId, ...extra })).posts

export async function waitBoardPost(
  kernel: Pick<KernelRuntime, 'plugins'>, groupId: string, predicate: (posts: BoardPost[]) => boolean, timeoutMs = 15_000,
): Promise<BoardPost[]> {
  let latest: BoardPost[] = []
  await waitFor(async () => { latest = await readBoardPosts(kernel, groupId); return predicate(latest) }, { timeoutMs })
  return latest
}

export async function waitSwarmIdle(kernel: Pick<KernelRuntime, 'conversations' | 'plugins'>, ...conversationIds: number[]): Promise<void> {
  for (const id of conversationIds) await kernel.conversations.waitForIdle(id)
  await waitFor(() => kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0)
  for (const id of conversationIds) await kernel.conversations.waitForIdle(id)
}

export async function waitConvSettled(
  kernel: Pick<KernelRuntime, 'conversations' | 'plugins'>, targets: Array<{ id: number; minCompletion?: number }>, timeoutMs = 8_000,
): Promise<void> {
  await waitFor(
    () =>
      targets.every(({ id, minCompletion }) => {
        const c = kernel.conversations.getConversation(id)
        return isSettledStatus(c.status) && (minCompletion === undefined || c.completionSeq >= minCompletion)
      }) && kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0,
    { timeoutMs },
  )
}

export async function createSwarmSquad(
  kernel: Pick<KernelRuntime, 'conversations' | 'plugins'>, cwd: string, coordTitle: string, groupTitle: string, extraGroup: Record<string, unknown> = {},
): Promise<{ coordId: number; groupId: string }> {
  const coord = await kernel.conversations.createConversation({ title: coordTitle, profileId: 'assistant', cwd })
  const { groupId } = await swarmInvoke<{ groupId: string }>(kernel, 'create_group', { title: groupTitle, conversationId: coord.id, ...extraGroup })
  return { coordId: coord.id, groupId }
}

export function swarmGitTemplate(): GitTemplate {
  const template = createGitTemplate()
  afterAll(() => template.cleanup())
  return template
}

export async function openSwarmEnv(
  root: string, gitTemplate: GitTemplate, options?: { hubPlatform?: () => string | undefined; fullHub?: boolean },
): Promise<SwarmTestEnv> {
  const dataDir = join(root, 'data')
  const repoDir = join(root, 'repo')
  gitTemplate.cloneTo(repoDir)
  const faux = makeFauxProvider({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] })
  const app = await openSwarmRuntime({ dataDir, cwd: repoDir, faux, ...options })
  faux.setResponses([])
  const invoke: SwarmTestEnv['invoke'] = (actionId, input = {}, conversationId, callOpts) =>
    swarmInvoke(app.kernel, actionId, input, conversationId, callOpts)
  return {
    dataDir, repoDir, faux, app, invoke,
    worktreeInvoke: (actionId, input = {}) => worktreeInvoke(app.kernel, actionId, input),
    createCoord: (title = 'Coord', extra = {}) => app.kernel.conversations.createConversation({ title, profileId: 'assistant', cwd: repoDir, ...extra }),
    createGroup: (conversationId, title, extra = {}) => invoke<{ groupId: string }>('create_group', { title, conversationId, ...extra }),
    dispatchWorker: (input, conversationId) => invoke('dispatch_worker', input, conversationId),
    boardStatus: (groupId, conversationId) => invoke<BoardViewDoc>('board_status', { groupId }, conversationId),
    closeGroup: (input, conversationId) => invoke<CloseGroupSettle>('close_group', input, conversationId),
    archiveWorker: (input, conversationId) => invoke('archive_worker', input, conversationId),
    waitIdle: (conversationId) => app.kernel.conversations.waitForIdle(conversationId),
    waitSwarmSettled: (timeoutMs) => waitFor(() => app.kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0, timeoutMs !== undefined ? { timeoutMs } : undefined),
    close: () => app.close(),
  }
}

export function useSharedSwarmEnv(gitTemplate: GitTemplate, prefix: string): () => SwarmTestEnv {
  let sharedRoot = ''
  let sharedEnv: SwarmTestEnv | undefined
  beforeAll(async () => { sharedRoot = mkdtempSync(join(tmpdir(), prefix)); sharedEnv = await openSwarmEnv(sharedRoot, gitTemplate) })
  afterEach(() => sharedEnv?.faux.setResponses([]))
  afterAll(async () => { await sharedEnv?.close().catch(() => {}); if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true }) })
  return () => sharedEnv!
}

export function captureRequestMeta(messages: readonly Record<string, unknown>[]): {
  toolNames: string[]; toolDescriptions: Record<string, string>; sectionsById: Record<string, string>
} {
  const tools = getCurrentTools(messages as never)
  const sectionsById: Record<string, string> = {}
  for (const m of messages) {
    if (m['role'] === 'system' && typeof m['sections'] === 'object' && m['sections'] !== null) {
      for (const [k, v] of Object.entries(m['sections'] as Record<string, unknown>)) if (typeof v === 'string') sectionsById[k] = v
    }
  }
  return { toolNames: tools.map((t) => t.name), toolDescriptions: Object.fromEntries(tools.map((t) => [t.name, t.description])), sectionsById }
}

type FauxStep = NonNullable<Parameters<FauxProviderHandle['setResponses']>[0]>[number]
type FauxFactoryArgs = Parameters<Extract<FauxStep, (...args: never[]) => unknown>>

export function setSwarmRoleResponses(faux: FauxProviderHandle, queues: Record<string, FauxStep[]>, maxCalls = 32): void {
  const cursors = new Map<string, number>()
  const dispatch: FauxStep = (async (ctx: FauxFactoryArgs[0], ...rest: [FauxFactoryArgs[1], FauxFactoryArgs[2], FauxFactoryArgs[3]]) => {
    const groupSec = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]).sectionsById['swarm.active_group'] ?? ''
    const workerMatch = /role="worker" name="([^"]+)"/.exec(groupSec)
    const roleKey = workerMatch ? workerMatch[1]! : groupSec.includes('role="coordinator"') ? 'coordinator' : 'other'
    const list = queues[roleKey] ?? queues['*'] ?? []
    const idx = cursors.get(roleKey) ?? 0
    cursors.set(roleKey, idx + 1)
    const step = list[idx]
    if (step === undefined) throw new Error(`Unexpected faux request for swarm role "${roleKey}" at index ${idx}`)
    return typeof step === 'function' ? await step(ctx, ...rest) : step
  }) as FauxStep
  faux.setResponses(Array.from({ length: maxCalls }, () => dispatch))
}

export const isSettledStatus = (status: string): boolean => status === 'idle' || status === 'done'

export async function closeGroupSettlingWorktrees(
  kernel: Parameters<typeof cleanupWorktreeLikeUser>[0],
  input: { groupId: string; conversationId: number; force?: boolean; abortRunning?: boolean },
): Promise<CloseGroupSettle> {
  const closed = await swarmInvoke<CloseGroupSettle>(
    kernel, 'close_group',
    { groupId: input.groupId, ...(input.force ? { force: true } : {}), ...(input.abortRunning ? { abortRunning: true } : {}) },
    input.conversationId,
  )
  for (const uncleaned of closed.uncleanedWorktrees ?? []) {
    assert.equal(uncleaned.reason, 'usage_unverifiable', '结单未清理的 worktree 必须如实标注 usage_unverifiable')
    await cleanupWorktreeLikeUser(kernel, { worktreeId: uncleaned.worktreeId, force: true, deleteBranch: true })
  }
  return closed
}
