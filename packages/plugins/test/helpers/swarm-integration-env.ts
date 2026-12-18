/** `builtin:swarm` 组合层集成测试共享环境基座。 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll } from 'vitest'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'
import { KernelRuntime, type EnvFabricFactory } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { HelmxError } from '@helmx/protocol'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import { isForcedKillExit, type CleanupRegistrar } from '@helmx/test-kit/node'
import { createHelmx } from '../../../hub/src/app.js'
import { createMentionsPlugin } from '../../src/mentions.js'
import { createSwarmPlugin, SWARM_PLUGIN_ID, type BoardPost, type BoardViewDoc } from '../../src/swarm.js'
import { createWorkflowPlugin } from '../../src/workflow.js'
import { createWorktreePlugin } from '../../src/worktree.js'
import { cleanupWorktreeLikeUser, makeFauxProvider, sanitizedHostEnv, waitFor, type FauxProviderHandle, type GitTemplate } from './plugin-test-env.js'

export const WORKFLOW_ID = 'builtin:workflow'
export const WORKTREE_ID = 'builtin:worktree'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const require = createRequire(import.meta.url)
const DIST_DEPS = [
  'packages/protocol/dist/index.js', 'packages/env-io/dist/index.js', 'packages/kernel/dist/index.js',
  'packages/plugin-build/dist/index.js', 'packages/plugins/dist/mentions.js', 'packages/plugins/dist/workflow.js',
  'packages/plugins/dist/worktree.js', 'packages/plugins/dist/swarm.js', 'packages/hub/dist/app.js',
].map((p) => join(REPO_ROOT, p))

export const SEEDER_USE_DIST = DIST_DEPS.every((p) => existsSync(p))
const seederUrl = (relDist: string, relSrc: string): string => pathToFileURL(join(REPO_ROOT, SEEDER_USE_DIST ? relDist : relSrc)).href

export const PI_AI_FAUX_URL = import.meta.resolve('@earendil-works/pi-ai/providers/faux')
const SEEDER_URLS = {
  kernel: seederUrl('packages/kernel/dist/index.js', 'packages/kernel/src/index.ts'),
  platform: seederUrl('packages/platform/dist/index.js', 'packages/platform/src/index.ts'),
  envfabric: seederUrl('packages/envfabric/dist/index.js', 'packages/envfabric/src/index.ts'),
  pluginBuild: SEEDER_USE_DIST ? pathToFileURL(join(REPO_ROOT, 'packages/plugin-build/dist/index.js')).href : import.meta.resolve('@helmx/plugin-build'),
  mentions: seederUrl('packages/plugins/dist/mentions.js', 'packages/plugins/src/mentions.ts'),
  workflow: seederUrl('packages/plugins/dist/workflow.js', 'packages/plugins/src/workflow.ts'),
  worktree: seederUrl('packages/plugins/dist/worktree.js', 'packages/plugins/src/worktree.ts'),
  swarm: seederUrl('packages/plugins/dist/swarm.js', 'packages/plugins/src/swarm.ts'),
}

let cachedTsxLoaderArgs: readonly string[] | undefined
const tsxDirectArgs = (): readonly string[] =>
  (cachedTsxLoaderArgs ??= ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href])

export function buildSwarmSeederOpenSnippet(): string {
  return `
import { KernelRuntime } from ${JSON.stringify(SEEDER_URLS.kernel)}
import { createEnvFabric } from ${JSON.stringify(SEEDER_URLS.envfabric)}
import { createPlatform } from ${JSON.stringify(SEEDER_URLS.platform)}
import { createPluginBuildProvider } from ${JSON.stringify(SEEDER_URLS.pluginBuild)}
import { createMentionsPlugin } from ${JSON.stringify(SEEDER_URLS.mentions)}
import { createWorkflowPlugin } from ${JSON.stringify(SEEDER_URLS.workflow)}
import { createWorktreePlugin } from ${JSON.stringify(SEEDER_URLS.worktree)}
import { createSwarmPlugin } from ${JSON.stringify(SEEDER_URLS.swarm)}
async function openSwarmApp({ dataDir, cwd, model, providers }) {
  const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd, model, providers, autoResume: false })
  await kernel.plugins.register(createMentionsPlugin())
  await kernel.plugins.register(createWorkflowPlugin())
  await kernel.plugins.register(createWorktreePlugin())
  await kernel.plugins.register(createSwarmPlugin())
  await kernel.start()
  return { kernel, close: () => kernel.close() }
}
`
}

export async function spawnSigkillSeeder(
  t: CleanupRegistrar, root: string, scriptName: string, scriptBody: string, readyPattern: RegExp, extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  const effectiveName = SEEDER_USE_DIST ? scriptName.replace(/\.mts$/i, '.mjs') : scriptName.replace(/\.mjs$/i, '.mts')
  const scriptPath = join(root, effectiveName)
  writeFileSync(scriptPath, scriptBody, 'utf8')
  let child: ChildProcess | undefined
  t.onTestFinished(() => { if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL') })
  const spawnArgs = SEEDER_USE_DIST ? [scriptPath] : [...tsxDirectArgs(), scriptPath]
  const spawnEnv = SEEDER_USE_DIST
    ? sanitizedHostEnv({ ...extraEnv })
    : sanitizedHostEnv({ TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.dev.json'), ...extraEnv })
  return await new Promise((resolvePromise, reject) => {
    child = spawn(process.execPath, spawnArgs, { cwd: root, env: spawnEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (c) => { stdout += String(c) })
    child.stderr?.on('data', (c) => { stderr += String(c) })
    const timer = setTimeout(() => { child?.kill('SIGKILL'); reject(new Error(`SIGKILL seeder ${effectiveName} timed out (30s):\n${stdout}\n${stderr}`)) }, 30_000)
    child.once('error', (err) => { clearTimeout(timer); reject(err) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (isForcedKillExit({ code, signal }, { readySeen: readyPattern.test(stdout) })) resolvePromise({ stdout, stderr })
      else reject(new Error(`Seeder ${effectiveName} did not exit via SIGKILL (code=${code}, signal=${signal}):\n${stdout}\n${stderr}`))
    })
  })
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
  const execution: EnvFabricFactory = (ports) => { createdFabric = createEnvFabric(ports); return createdFabric }
  const fabricOf = (): EnvFabric => { if (createdFabric === undefined) throw new Error('swarm test env: kernel did not create its EnvFabric'); return createdFabric }
  const installFastLocalPathUsage = (kernel: KernelRuntime): void => {
    if (hubPlatform !== undefined || process.platform !== 'linux') return
    const origInspect = kernel.envFabric.inspectPathUsage.bind(kernel.envFabric)
    kernel.envFabric.inspectPathUsage = async (nodeId, targetPath, signal) => {
      if (nodeId !== 'local') return origInspect(nodeId, targetPath, signal)
      if (signal?.aborted) throw new HelmxError('aborted', 'path usage scan cancelled', 499, { nodeId })
      return { path: targetPath, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, unobservable: 0, diagnostics: [] }
    }
  }
  const common = {
    execution, buildProvider: createPluginBuildProvider(), dataDir, cwd, model: 'faux/faux-1', providers: [faux.provider],
    ...(hubPlatform !== undefined ? { hubPlatform } : {}),
  }
  if (fullHub) {
    const app = await createHelmx({ ...common, autoStart })
    installFastLocalPathUsage(app.kernel)
    if (app.kernel.plugins.get('builtin:title')?.enabled) await app.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
    await disableMemoryDreamSchedule(app.kernel)
    return { kernel: app.kernel, fabric: fabricOf(), close: () => app.close() }
  }
  const kernel = await KernelRuntime.open({ ...common, platform: createPlatform, autoResume: false })
  installFastLocalPathUsage(kernel)
  try {
    for (const p of [createMentionsPlugin(), createWorkflowPlugin(), createWorktreePlugin(), createSwarmPlugin()]) await kernel.plugins.register(p)
    if (autoStart) await kernel.start()
    return { kernel, fabric: fabricOf(), close: () => kernel.close() }
  } catch (err) {
    await kernel.close().catch(() => {})
    throw err
  }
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

export const fauxToolMsg = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])], { stopReason: 'toolUse' })
export const fauxBash = (command: string) => fauxToolMsg('bash', { command })
export const fauxBoardPost = (to: string[], kind: string, body: string, extra: Record<string, unknown> = {}) =>
  fauxToolMsg('swarm_board_post', { to, kind, body, ...extra })

export const swarmInvoke = async <T = unknown>(
  kernel: Pick<KernelRuntime, 'plugins'>, actionId: string, input: Record<string, unknown> = {}, conversationId?: number, callOpts?: Record<string, unknown>,
): Promise<T> =>
  (await kernel.plugins.invokeAction(SWARM_PLUGIN_ID, actionId, input, conversationId !== undefined ? { conversationId } : undefined, callOpts as never)) as T

export const worktreeInvoke = async <T = unknown>(kernel: Pick<KernelRuntime, 'plugins'>, actionId: string, input: Record<string, unknown> = {}): Promise<T> =>
  (await kernel.plugins.invokeAction(WORKTREE_ID, actionId, input)) as T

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

export async function openSwarmEnv(
  root: string, gitTemplate: GitTemplate, options?: { hubPlatform?: () => string | undefined; fullHub?: boolean },
): Promise<SwarmTestEnv> {
  const dataDir = join(root, 'data')
  const repoDir = join(root, 'repo')
  gitTemplate.cloneTo(repoDir)
  const faux = makeFauxProvider({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] })
  const app = await openSwarmRuntime({
    dataDir, cwd: repoDir, faux,
    ...(options?.hubPlatform !== undefined ? { hubPlatform: options.hubPlatform } : {}),
    ...(options?.fullHub !== undefined ? { fullHub: options.fullHub } : {}),
  })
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
