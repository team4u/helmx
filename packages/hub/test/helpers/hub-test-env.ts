/**
 * Hub 集成测试共享环境与 fixture 辅助，复用 `@helmx/test-kit` 原语。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { makeFauxProvider, type FauxProviderHandle, type RegisterFauxProviderOptions } from '@helmx/kernel/testing'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Harness } from '@earendil-works/pi-durable'
import {
  deferred,
  disableMemoryDreamSchedule,
  makeConversationSummary,
  sleep,
  waitFor,
} from '@helmx/test-kit'
import { createGitTemplate, type GitTemplate } from '@helmx/test-kit/git'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { KernelRuntime } from '@helmx/kernel'
import { JsonConfigFile } from '@helmx/env-io'
import { createHubHandler, startHub } from '@helmx/hub-http'
import { createEnvFabric, sha256hex } from '@helmx/envfabric'
import { withLocalSkillHome } from '@helmx/envfabric/testing'
import { HelmxError, type HubActivityCounts, type PluginManagementPort } from '@helmx/protocol'
import { assembleHub, createHelmx, type HelmxOptions } from '../../src/app.js'

export function emptyCounts(): HubActivityCounts {
  return { activeConversations: 0, activeCompactions: 0, queuedConversations: 0, settlingConversations: 0 }
}

export function makeApply(body?: Record<string, unknown>): Request {
  return new Request('http://x/api/hub-update/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
}

export {
  cleanupDir,
  createGitTemplate,
  makeConversationSummary,
  makeTempDir,
  sleep,
  useTempDir,
  waitFor,
}
export type { GitTemplate, FauxProviderHandle }
export { makeFauxProvider }

/**
 * `createHelmx` 始终注入外部插件管理端口；返回 `kernel.pluginManagement`（缺失即断言失败，绝不回退到宿主方法）。
 */
export function managementOf(kernel: Pick<KernelRuntime, 'pluginManagement'>): PluginManagementPort {
  const management = kernel.pluginManagement
  assert.ok(management, 'createHelmx wires external plugin management (kernel.pluginManagement)')
  return management
}

export { makeFauxModels, MemoryDocStore } from '@helmx/kernel/testing'

export type HubTestApp = Awaited<ReturnType<typeof createHelmx>>

export interface CreateHubTestAppOptions extends HelmxOptions {
  builtinFactories?: Parameters<typeof assembleHub>[1]
  fauxOptions?: RegisterFauxProviderOptions
}

export async function createHubTestApp({ builtinFactories, fauxOptions, ...options }: CreateHubTestAppOptions = {}) {
  const faux = makeFauxProvider(fauxOptions)
  const hubOptions = {
    ...options,
    model: options.model ?? 'faux/faux-1',
    ...(options.models === undefined ? { providers: options.providers ?? [faux.provider] } : {}),
  }
  const app = await (builtinFactories ? assembleHub(hubOptions, builtinFactories) : createHelmx(hubOptions))
  // 避免后台自动命名抢占共享 faux 响应队列。
  if (app.kernel.plugins.get('builtin:title')?.enabled) {
    await app.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
  }
  await disableMemoryDreamSchedule(app.kernel)
  return { app, kernel: app.kernel, faux }
}

export type HubTestEnv = Awaited<ReturnType<typeof createHubTestApp>> & {
  dataDir: string
  close(): Promise<void>
}

export interface OpenHubTestEnvOptions extends CreateHubTestAppOptions {
  /** 临时目录前缀（仅在未传 dataDir 时生效）。 */
  prefix?: string
  /** 是否忽略 app.close() 异常（少数测试在已有已知底座关闭缺陷痕迹时显式开启）。 */
  swallowCloseError?: boolean
}

/**
 * 创建自带临时 `dataDir`（若未显式提供）的真实 `createHelmx` 环境。
 * 仅当目录由本函数自建时，`close` 才会递归清理该目录。
 */
export async function openHubTestEnv({
  prefix = 'helmx-hub-test-', dataDir: givenDataDir, cwd, swallowCloseError, ...options
}: OpenHubTestEnvOptions = {}): Promise<HubTestEnv> {
  const dataDir = givenDataDir ?? await makeTempDir(prefix)
  const cleanup = () => givenDataDir === undefined ? cleanupDir(dataDir) : undefined
  try {
    const env = await createHubTestApp({
      dataDir, cwd: cwd ?? dataDir, externalSkillRoots: [],
      execution: (ports) => withLocalSkillHome(createEnvFabric(ports), dataDir),
      ...options,
    })
    return {
      dataDir, ...env,
      async close() {
        try { await env.app.close() }
        catch (err) { if (!swallowCloseError) throw err }
        finally { await cleanup() }
      },
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export interface HttpCallOptions {
  auth?: boolean
  token?: string
  rawBody?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

/**
 * Write a fast, scrypt-free `'user'` auth token directly into `config.json.auth` via the shared
 * `@helmx/env-io` `JsonConfigFile` mechanism: the write advances the process-wide write generation, so the
 * platform account snapshot is dropped and the token is recognized immediately without paying scrypt cost.
 */
export async function createFastTestUserToken(dataDir: string): Promise<string> {
  const token = randomBytes(32).toString('hex')
  const config = new JsonConfigFile(join(dataDir, 'config.json'))
  const existing = (await config.get()) as Record<string, unknown>
  const existingAuth = existing['auth'] as
    | { passwordSalt?: string; passwordHash?: string; tokens?: Record<string, { digest: string; createdAt: string }> }
    | undefined
  const tokens = { ...(existingAuth?.tokens ?? {}) }
  const tokenId = `t-fast-${Object.keys(tokens).length + 1}-${randomBytes(4).toString('hex')}`
  tokens[tokenId] = { digest: sha256hex(token), createdAt: new Date().toISOString() }
  await config.update({
    auth: {
      passwordSalt: typeof existingAuth?.passwordSalt === 'string' ? existingAuth.passwordSalt : '0'.repeat(32),
      passwordHash: typeof existingAuth?.passwordHash === 'string' ? existingAuth.passwordHash : '0'.repeat(128),
      tokens,
    },
  })
  return token
}

export interface HttpCallResult<T = unknown> {
  status: number
  body: T
  raw: string
  headers: Headers
}

async function parseHttpResponse<T = unknown>(response: Response): Promise<HttpCallResult<T>> {
  const raw = await response.text()
  let parsed: unknown = null
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = raw
    }
  }
  return { status: response.status, body: parsed as T, raw, headers: response.headers }
}

async function hubTestClient(send: (request: Request) => Promise<Response>, baseUrl: string, dataDir: string) {
  const token = await createFastTestUserToken(dataDir)
  return {
    token,
    async call<T = unknown>(method: string, path: string, body?: unknown, opts?: HttpCallOptions) {
      const payload = opts?.rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined)
      const request = new Request(`${baseUrl}${path}`, {
        method, body: payload, signal: opts?.signal,
        headers: {
          ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(opts?.auth === false ? {} : { authorization: `Bearer ${opts?.token ?? token}` }),
          ...opts?.headers,
        },
      })
      return parseHttpResponse<T>(await send(request))
    },
  }
}

export type HubHandlerTestEnv = Awaited<ReturnType<typeof openHubHandlerEnv>>
export type HubHttpTestEnv = HubTestEnv & Awaited<ReturnType<typeof hubTestClient>> & {
  hub: Awaited<ReturnType<typeof startHub>>
  hubUrl: string
}

/** 内存级 `createHubHandler` 集成环境，免 TCP 监听开销。 */
export async function openHubHandlerEnv(options: OpenHubTestEnvOptions = {}) {
  const env = await openHubTestEnv(options)
  try {
    const handler = createHubHandler(env.kernel)
    return { ...env, handler, ...await hubTestClient(handler, 'http://127.0.0.1:3202', env.dataDir) }
  } catch (error) {
    await env.close()
    throw error
  }
}

/** 真实 `startHub(port: 0)` HTTP/WS 集成环境。 */
export async function openHubHttpEnv(options: OpenHubTestEnvOptions = {}): Promise<HubHttpTestEnv> {
  const env = await openHubTestEnv(options)
  try {
    const hub = await startHub({ kernel: env.kernel, port: 0 })
    const client = await hubTestClient(fetch, hub.url, env.dataDir).catch(async (error) => {
      await hub.close().catch(() => {})
      throw error
    })
    return {
      ...env, ...client, hub, hubUrl: hub.url,
      async close() {
        await hub.close().catch(() => {})
        await env.close()
      },
    }
  } catch (error) {
    await env.close()
    throw error
  }
}

export interface SdkTurnEntrySummary {
  id: number
  kind: string
  text: string
  data?: unknown
}

/** 提取模型消息列表中全部文本块（供 context / provider transcript 断言共用）。 */
export function messageTextsOf(messages: ReadonlyArray<{ content: unknown }>): string[] {
  const out: string[] = []
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push(m.content)
      continue
    }
    if (!Array.isArray(m.content)) continue
    for (const block of m.content as Array<{ type?: string; text?: string }>) {
      if (block?.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out
}

/** 读取 SDK 底层会话的原始 entries 摘要（验证 rewind 逻辑隐藏而非物理删除等契约）。 */
export async function sdkEntrySummaries(
  kernel: HubTestApp['kernel'],
  convId: number,
): Promise<SdkTurnEntrySummary[]> {
  const harness = (kernel as unknown as { harness: Harness }).harness
  const conv = await harness.conversation(convId as never, BACKGROUND_CONTEXT)
  assert.ok(conv)
  const out: SdkTurnEntrySummary[] = []
  let cursor: unknown = undefined
  for (;;) {
    const page = await conv.entries({ order: 'ascending' }, 100, cursor as never, BACKGROUND_CONTEXT)
    for (const raw of page.items as never as Array<{ id: number; kind: string; model?: unknown[]; data?: unknown }>) {
      const content = (raw.model?.[0] as { content?: unknown } | undefined)?.content
      let text = messageTextsOf([{ content }]).join('\n')
      if (raw.kind === 'helmx.input') {
        const data = raw.data as { text?: unknown } | undefined
        if (typeof data?.text === 'string') text = data.text
      }
      out.push({ id: Number(raw.id), kind: raw.kind, text, data: raw.data })
    }
    if (!page.next) break
    cursor = page.next
  }
  return out
}

export function isHelmxErr(code?: string, status?: number, message?: RegExp): (err: unknown) => boolean {
  return (err: unknown) => {
    if (code !== undefined || status !== undefined) {
      assert.ok(err instanceof HelmxError, `expected HelmxError, got ${String(err)}`)
      if (code !== undefined) assert.equal(err.code, code)
      if (status !== undefined) assert.equal(err.status, status)
    }
    if (message !== undefined) assert.match(err instanceof Error ? err.message : String(err), message)
    return true
  }
}

export function heldResponse(
  onEnter?: () => void,
): { step: () => Promise<AssistantMessage>; release: (message: AssistantMessage) => void } {
  const held = deferred<AssistantMessage>()
  return { step: () => { onEnter?.(); return held.promise }, release: held.resolve }
}

export async function runTurn(
  env: { kernel: HubTestApp['kernel']; faux: FauxProviderHandle },
  conversationId: number,
  text: string,
  responses?: FauxResponseStep[],
): Promise<string> {
  if (responses) env.faux.setResponses(responses)
  await env.kernel.conversations.submitInput(conversationId, text)
  await env.kernel.conversations.waitForIdle(conversationId)
  return env.kernel.conversations.getLastAssistantText(conversationId)
}
