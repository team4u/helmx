/**
 * Hub 集成测试共享环境与 fixture 辅助，复用 `@helmx/test-kit` 原语。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { makeFauxProvider, type FauxProviderHandle, type RegisterFauxProviderOptions } from '@helmx/kernel/testing'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai'
import type { Harness } from '@earendil-works/pi-durable'
import {
  deferred,
  disableMemoryDreamSchedule,
  makeConversationSummary,
  sleep,
  waitFor,
} from '@helmx/test-kit'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
  makeConversationSummary,
  makeTempDir,
  sleep,
  useTempDir,
  waitFor,
}
export type { FauxProviderHandle }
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
  const { kernel } = app
  try {
    // 避免后台自动命名抢占共享 faux 响应队列。
    if (kernel.plugins.get('builtin:title')?.enabled) await kernel.plugins.setConfig('builtin:title', { autoTitle: false })
    await disableMemoryDreamSchedule(kernel)
    return { app, kernel, faux }
  } catch (error) {
    await app.close()
    throw error
  }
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

export type HubHandlerTestEnv = HubTestEnv & ReturnType<typeof hubTestClient>
export type HubHttpTestEnv = HubHandlerTestEnv & { hubUrl: string }

/** The environment owns only directories it creates. Close ingress before the app,
 * including when setup fails after the listener has already started. */
export function openHubTestEnv(options: OpenHubTestEnvOptions & { transport: 'http' }): Promise<HubHttpTestEnv>
export function openHubTestEnv(options: OpenHubTestEnvOptions & { transport: 'handler' }): Promise<HubHandlerTestEnv>
export function openHubTestEnv(options?: OpenHubTestEnvOptions): Promise<HubTestEnv>
export async function openHubTestEnv({
  prefix = 'helmx-hub-test-', dataDir: givenDataDir, cwd, swallowCloseError, transport, ...options
}: OpenHubTestEnvOptions & { transport?: 'http' | 'handler' } = {}) {
  const dataDir = givenDataDir ?? await makeTempDir(prefix)
  let app: HubTestApp | undefined
  let hub: Awaited<ReturnType<typeof startHub>> | undefined
  const close = async () => {
    await hub?.close().catch(() => {})
    try { await app?.close() }
    catch (err) { if (!swallowCloseError) throw err }
    finally { if (givenDataDir === undefined) await cleanupDir(dataDir) }
  }
  try {
    const env = await createHubTestApp({
      dataDir, cwd: cwd ?? dataDir, externalSkillRoots: [],
      execution: (ports) => withLocalSkillHome(createEnvFabric(ports), dataDir),
      ...options,
    })
    app = env.app
    const base = { ...env, dataDir, close }
    if (!transport) return base
    if (transport === 'http') hub = await startHub({ kernel: env.kernel, port: 0 })
    const token = await createFastTestUserToken(dataDir)
    return hub
      ? { ...base, ...hubTestClient(fetch, hub.url, token), hubUrl: hub.url }
      : { ...base, ...hubTestClient(createHubHandler(env.kernel), 'http://127.0.0.1:3202', token) }
  } catch (error) {
    await close()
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

/** Use the same request on the wire and in memory. Stream tests consume the untouched Response. */
export function hubTestClient(send: (request: Request) => Promise<Response>, baseUrl: string, token: string) {
  const request = (method: string, path: string, body?: unknown, opts: HttpCallOptions = {}) => {
    const payload = opts.rawBody ?? JSON.stringify(body)
    return send(new Request(`${baseUrl}${path}`, {
      method, body: payload, signal: opts.signal,
      headers: {
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(opts.auth === false ? {} : { authorization: `Bearer ${opts.token ?? token}` }),
        ...opts.headers,
      },
    }))
  }
  async function call<T = unknown>(...args: Parameters<typeof request>) {
    const response = await request(...args)
    const raw = await response.text()
    let parsed: unknown
    try { parsed = raw ? JSON.parse(raw) : null } catch { parsed = raw }
    return { status: response.status, body: parsed as T, raw, headers: response.headers }
  }
  return { token, request, call }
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

/** Keep each observation local to one turn, including the provider request after any tool calls. */
export async function captureTurn(
  env: Pick<HubTestEnv, 'kernel' | 'faux'>, conversationId: number, prompt: string,
  steps: FauxResponseStep[] = [], reply = 'captured',
) {
  let transcript: TranscriptContext | undefined
  await runTurn(env, conversationId, prompt, [...steps, (ctx) => {
    transcript = ctx
    return fauxAssistantMessage(reply)
  }])
  assert.ok(transcript, `no provider request captured for ${prompt}`)
  const { messages } = transcript
  const sectionsById: Record<string, string | null> = {}
  const systemSections: string[] = []
  for (const message of messages) {
    if (message.role !== 'system' || !message.sections) continue
    Object.assign(sectionsById, message.sections)
    for (const text of Object.values(message.sections)) if (typeof text === 'string') systemSections.push(text)
  }
  return {
    messages, sectionsById, systemSections,
    toolNames: getCurrentTools(messages).map(tool => tool.name),
    userTexts: messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)),
    toolResults: messages.filter(m => m.role === 'toolResult').map(m => ({
      toolName: m.toolName, isError: m.isError === true, text: messageTextsOf([m]).join('\n'),
    })),
  }
}

export async function sdkConversation(kernel: KernelRuntime, id: number) {
  const harness = (kernel as unknown as { harness: Harness }).harness
  const conv = await harness.conversation(id as never, BACKGROUND_CONTEXT)
  assert.ok(conv)
  return conv
}

export async function sdkContext(kernel: KernelRuntime, id: number) {
  return (await sdkConversation(kernel, id)).context(BACKGROUND_CONTEXT)
}

/** 读取 SDK 底层会话的原始 entries 摘要（验证 rewind 逻辑隐藏而非物理删除等契约）。 */
export async function sdkEntrySummaries(
  kernel: HubTestApp['kernel'],
  convId: number,
): Promise<SdkTurnEntrySummary[]> {
  const conv = await sdkConversation(kernel, convId)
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
  env: Pick<HubTestEnv, 'kernel' | 'faux'>,
  conversationId: number,
  text: string,
  responses?: FauxResponseStep[],
): Promise<string> {
  if (responses) env.faux.setResponses(responses)
  await env.kernel.conversations.submitInput(conversationId, text)
  await env.kernel.conversations.waitForIdle(conversationId)
  return env.kernel.conversations.getLastAssistantText(conversationId)
}

export function sqliteTablesContaining(dbPath: string, needle: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    return tables.filter(({ name }) => (db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).map((r) => JSON.stringify(r)).join('\n').includes(needle)).map((t) => t.name)
  } finally { db.close() }
}
