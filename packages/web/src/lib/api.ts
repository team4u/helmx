import {
  omitUndefined,
  parsePositiveSafeInt,
  CoreRpcError,
  createCoreRpcClient,
  type ArtifactMetadata,
  type AuthStatus,
  type ConversationDetail,
  type ConversationDetailOptions,
  type ConversationEntry,
  type ConversationInit,
  type ConversationPatch,
  type ConversationQueuedInput,
  type CoreRpcClient,
  type CoreRpcInvokeActionOptions,
  type CoreRpcInput,
  type HelmxLocale,
  type HostModelEntry,
  type HostModelsSlice,
  type ModelCatalogEntry,
  type ModelTierCatalogEntry,
  type ModelTurnTraceSource,
  type OmniboxSurfaceContext,
  type OmniboxSurfaceKind,
  type PromptTemplate,
  type SetModelFilterBody,
  type SkillScopeTarget,
} from '@helmx/protocol/browser'
import { readStorageItem, setOrRemoveStorageItem } from './storage.js'

export { CoreRpcError as ApiClientError, type PluginConfigResponse } from '@helmx/protocol/browser'

export type SubmitInputPayload = Omit<CoreRpcInput<'conversations.send'>, 'conversationId' | 'wait'>

export interface AuthTokenSnapshot {
  token: string | null
  epoch: number
}

const TOKEN_STORAGE_KEY = 'helmx:token'
let memoryToken: string | null | undefined
let authTokenEpoch = 0

export const getAuthTokenEpoch = (): number => authTokenEpoch
export const getStoredToken = (): string | null => (memoryToken !== undefined ? memoryToken : readStorageItem(TOKEN_STORAGE_KEY))
export const captureAuthTokenSnapshot = (): AuthTokenSnapshot => ({ token: getStoredToken(), epoch: authTokenEpoch })
export const isCurrentAuthSnapshot = (s: AuthTokenSnapshot): boolean => getStoredToken() === s.token && authTokenEpoch === s.epoch

export function setStoredToken(token: string | null): void {
  memoryToken = token || null
  authTokenEpoch += 1
  setOrRemoveStorageItem(TOKEN_STORAGE_KEY, memoryToken)
}

export function notifyUnauthorizedResponse(res: Pick<Response, 'status'>, path?: string, expectedAuth?: AuthTokenSnapshot): void {
  if (res.status !== 401) return
  if (expectedAuth !== undefined && !isCurrentAuthSnapshot(expectedAuth)) return
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && (path === undefined || !path.startsWith('/api/auth/'))) {
    window.dispatchEvent(new Event('helmx:unauthorized'))
  }
}

export const coreRpc: CoreRpcClient = createCoreRpcClient<AuthTokenSnapshot>({
  captureAuthSnapshot: captureAuthTokenSnapshot,
  onUnauthorized: (res, path, snapshot) => notifyUnauthorizedResponse(res, path, snapshot),
})

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const nonEmptyTrimmed = (v: string | undefined): string | undefined => (v !== undefined && v.trim() !== '' ? v.trim() : undefined)
const sigOpt = (signal?: AbortSignal) => (signal ? { signal } : undefined)

function requireEntryId(entryId: number): number {
  if (!Number.isSafeInteger(entryId) || entryId <= 0) {
    throw new CoreRpcError('validation_error', `entryId must be a positive safe integer (got ${String(entryId)})`, 400, { entryId })
  }
  return entryId
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  // If the browser opens the URL despite the download attribute, keep active documents off the host origin.
  const active = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)(?:\s*;|$)/i.test(blob.type)
  const url = URL.createObjectURL(active ? blob.slice(0, blob.size, 'application/octet-stream') : blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  } finally {
    const timer = setTimeout(() => URL.revokeObjectURL(url), 5_000)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }
}

// Auth
let preloadedAuthStatus: Promise<AuthStatus> | null = null
export function preloadAuthStatus(): void {
  if (preloadedAuthStatus !== null || typeof fetch !== 'function') return
  const pending = coreRpc.call('auth.status')
  pending.catch(() => {})
  preloadedAuthStatus = pending
}

export const authApi = {
  status: (opts?: { signal?: AbortSignal }) => {
    if (preloadedAuthStatus !== null) {
      const pending = preloadedAuthStatus
      preloadedAuthStatus = null
      return pending
    }
    return coreRpc.call('auth.status', undefined, opts)
  },
}

// Conversations & Artifacts
export type WorkspaceFileReadScope = 'workspace' | 'node'

export function workspaceFileQuery(path: string, binding?: string) {
  return `path=${encodeURIComponent(path)}` + (binding === undefined ? '' : `&expectedWorkspace=${encodeURIComponent(binding)}`)
}

export interface WorkspaceFileFetchResult {
  readonly blob: Blob
  readonly resolvedPath?: string
  readonly insideCwd?: boolean
  readonly workspacePath?: string
  readonly revision?: string
}

function decodeOptionalHeaderPath(value: string | null): string | undefined {
  if (!value) return undefined
  try { return decodeURIComponent(value) } catch { return value }
}

// An interrupted write can be retried safely only with its original request ID.
const requestOptions = (requestId?: string) => requestId ? { signal: AbortSignal.timeout(60_000) } : undefined

export const conversationsApi = {
  async getDetail(id: number, { signal, view = 'dialogue', ...query }: ConversationDetailOptions & { signal?: AbortSignal } = {}): Promise<ConversationDetail> {
    const detail = await coreRpc.call('conversations.get', { conversationId: id, ...omitUndefined(query), view }, sigOpt(signal))
    if (!('entries' in detail)) throw new CoreRpcError('invalid_response', 'Expected a conversation timeline', 502)
    return detail
  },
  getEntry: (id: number, entryId: number, opts?: { signal?: AbortSignal }): Promise<ConversationEntry> =>
    coreRpc.call('conversations.entry', { conversationId: id, entryId: requireEntryId(entryId) }, opts),
  async create(init?: ConversationInit, opts?: { requestId?: string }) {
    const { requestId } = opts ?? {}
    const created = await coreRpc.call('conversations.create', { ...init, ...(requestId && { requestId }) }, requestOptions(requestId))
    if (requestId && (!Number.isSafeInteger(created?.id) || created.id <= 0 || (init?.profileId && init.profileId !== created.profileId))) {
      throw new CoreRpcError('invalid_response', 'Invalid conversation creation response', 502)
    }
    return created
  },
  patch: (id: number, patch: ConversationPatch & { expectedStateSeq?: number; expectedScope?: string | string[] }) =>
    coreRpc.call('conversations.update', { conversationId: id, ...patch }),
  remove: (id: number, expectedScope?: string) => coreRpc.call('conversations.delete', { conversationId: id, expectedScope }),
  async submitInput(id: number, input: SubmitInputPayload, opts?: { wait?: boolean; requestId?: string; verifyOnly?: boolean }) {
    const { wait, requestId, verifyOnly } = opts ?? {}
    const result = await coreRpc.call('conversations.send', {
      conversationId: id, ...(wait && { wait: true }), ...input, ...(requestId && { requestId }), ...(verifyOnly && { verifyOnly }),
    }, requestOptions(requestId))
    if (requestId && result?.status !== 'handled' && (
      (result?.status !== 'accepted' && result?.status !== 'completed') ||
      !Number.isSafeInteger(result.submissionId) || result.submissionId <= 0 ||
      (result.status === 'completed' && result.conversationId !== id)
    )) throw new CoreRpcError('invalid_response', 'Invalid conversation submission response', 502)
    return result
  },
  rewrite: (id: number, input: Omit<CoreRpcInput<'conversations.rewrite'>, 'conversationId'>) =>
    coreRpc.call('conversations.rewrite', { conversationId: id, ...input }),
  continue: (id: number, opts?: { wait?: boolean; expectedStateSeq?: number }) =>
    coreRpc.call('conversations.continue', { conversationId: id, ...omitUndefined({ wait: opts?.wait || undefined, expectedStateSeq: opts?.expectedStateSeq }) }),
  abort: (id: number) => coreRpc.call('conversations.abort', { conversationId: id }),
  reset: (id: number, handoff?: string) =>
    coreRpc.call('conversations.reset', { conversationId: id, ...(handoff?.trim() ? { handoff } : {}) }),
  compact: (id: number, instructions?: string, opts?: { expectedStateSeq?: number }) =>
    coreRpc.call('conversations.compact', { conversationId: id, ...(instructions?.trim() ? { instructions } : {}), ...omitUndefined({ expectedStateSeq: opts?.expectedStateSeq }) }),
  fork: (id: number, entryId?: number, title?: string) =>
    coreRpc.call('conversations.fork', {
      conversationId: id,
      ...(title?.trim() ? { title } : {}),
      ...(entryId !== undefined ? { entryId: requireEntryId(entryId) } : {}),
    }),
  withdraw: (id: number, submissionId: number) =>
    coreRpc.call('conversations.withdraw', { conversationId: id, submissionId, requireDirectHuman: true }),
  promote: (id: number, submissionId: number) =>
    coreRpc.call('conversations.promote', { conversationId: id, submissionId, requireDirectHuman: true }),
  /** 读取仍在队列中的完整输入；已出队返回 null（改读落地条目）。 */
  getQueuedInput: (id: number, submissionId: number, opts?: { signal?: AbortSignal }): Promise<ConversationQueuedInput | null> =>
    coreRpc.call('conversations.queued_input', { conversationId: id, submissionId }, sigOpt(opts?.signal)),
  async uploadArtifact(id: number, file: File, expectedScope?: string): Promise<ArtifactMetadata> {
    const guard = expectedScope === undefined ? '' : `?expectedScope=${encodeURIComponent(expectedScope)}`
    const res = await coreRpc.requestRaw('POST', `/api/conversations/${id}/artifacts${guard}`, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Artifact-Filename': encodeURIComponent(file.name || 'attachment.bin'),
        ...(file.type ? { 'X-Artifact-Mime-Type': file.type } : {}),
      },
      body: await file.arrayBuffer(),
    })
    return (await res.json()) as ArtifactMetadata
  },
  async fetchWorkspaceFile(
    conversationId: number,
    path: string,
    opts?: { inline?: boolean; scope?: WorkspaceFileReadScope; signal?: AbortSignal; expectedResolvedPath?: string; binding?: string },
  ): Promise<WorkspaceFileFetchResult> {
    const inline = opts?.inline !== false
    const guard = opts?.expectedResolvedPath === undefined ? '' : `&expectedResolvedPath=${encodeURIComponent(opts.expectedResolvedPath)}`
    const res = await coreRpc.requestRaw(
      'GET',
      `/api/conversations/${conversationId}/files/content?${workspaceFileQuery(path, opts?.binding)}${inline ? '&inline=1' : ''}${guard}`,
      omitUndefined({ headers: opts?.scope === 'node' ? { 'X-Helmx-File-Scope': 'node' } : undefined, signal: opts?.signal }),
    )
    const insideRaw = res.headers.get('x-helmx-inside-cwd')
    return {
      blob: await res.blob(),
      ...omitUndefined({
        resolvedPath: decodeOptionalHeaderPath(res.headers.get('x-helmx-resolved-path')),
        revision: res.headers.get('x-helmx-file-revision') ?? undefined,
        workspacePath: decodeOptionalHeaderPath(res.headers.get('x-helmx-workspace-path')),
        insideCwd: insideRaw === '1' ? true : insideRaw === '0' ? false : undefined,
      }),
    }
  },
  async fetchWorkspaceFileBlob(conversationId: number, path: string, inline = true, signal?: AbortSignal, scope: WorkspaceFileReadScope = 'workspace'): Promise<Blob> {
    return (await this.fetchWorkspaceFile(conversationId, path, { inline, scope, ...(signal ? { signal } : {}) })).blob
  },
  async downloadWorkspaceFileToBrowser(conversationId: number, path: string, filename: string, binding?: string): Promise<void> {
    triggerBlobDownload((await this.fetchWorkspaceFile(conversationId, path, { inline: false, scope: binding ? 'workspace' : 'node', binding })).blob, filename)
  },
}

async function fetchArtifactContent(artifactId: string, inline = true, signal?: AbortSignal): Promise<{ blob: Blob; conversationId?: number }> {
  const res = await coreRpc.requestRaw('GET', `/api/artifacts/${encodeURIComponent(artifactId)}/content${inline ? '?inline=1' : ''}`, sigOpt(signal))
  const conversationId = parsePositiveSafeInt(res.headers.get('x-helmx-conversation-id') ?? '') ?? undefined
  return { blob: await res.blob(), conversationId }
}

export const artifactsApi = {
  fetchContent: fetchArtifactContent,
  async fetchBlob(artifactId: string, inline = true, signal?: AbortSignal): Promise<Blob> {
    return (await fetchArtifactContent(artifactId, inline, signal)).blob
  },
  async downloadToBrowser(artifactId: string, filename: string): Promise<void> {
    triggerBlobDownload(await this.fetchBlob(artifactId, false), filename)
  },
}

// Nodes
export const nodesApi = {
  issueToken: (nodeId: string, hubUrl?: string) => coreRpc.call('nodes.issue', hubUrl !== undefined ? { nodeId, hubUrl } : { nodeId }),
  remove: (nodeId: string) => coreRpc.call('nodes.remove', { id: nodeId }),
  checkUpgrade: (nodeId: string, registryUrl?: string) => coreRpc.call('nodes.upgrade_check', { id: nodeId, ...(registryUrl ? { registryUrl } : {}) }),
  retryAutoUpgrade: (nodeId: string) =>
    coreRpc.call('nodes.auto_upgrade_retry', { id: nodeId }),
  listDirs: (nodeId: string, opts?: { path?: string; includeFiles?: boolean; signal?: AbortSignal }) =>
    coreRpc.call('nodes.dirs', { id: nodeId, ...omitUndefined({ path: nonEmptyTrimmed(opts?.path), includeFiles: opts?.includeFiles === true ? true : undefined }) }, sigOpt(opts?.signal)),
}

// Models / Templates / Credentials / Skills
export type ModelDescriptor = HostModelEntry

export type ModelCatalogDefaults = Omit<HostModelsSlice, 'models'>
export interface ModelCatalogInfo extends HostModelsSlice { models: ModelDescriptor[] }

function parseModelTurnTraceSource(raw: unknown): ModelTurnTraceSource | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const pluginId = typeof rec['pluginId'] === 'string' ? rec['pluginId'].trim() : ''
  const liveDoc = typeof rec['liveDoc'] === 'string' ? rec['liveDoc'].trim() : ''
  const archiveDoc = typeof rec['archiveDoc'] === 'string' ? rec['archiveDoc'].trim() : ''
  return pluginId && liveDoc && archiveDoc ? { pluginId, liveDoc, archiveDoc } : undefined
}

function commonModelMeta(entry: Partial<ModelCatalogEntry | ModelTierCatalogEntry>) {
  return omitUndefined({
    disabled: entry.disabled === true ? true : undefined,
    executionMode: entry.executionMode === 'agent_turn' || entry.executionMode === 'llm' ? entry.executionMode : undefined,
    defaultNodeId: nonEmptyStr(entry.defaultNodeId),
    defaultCwd: nonEmptyStr(entry.defaultCwd),
    turnTrace: parseModelTurnTraceSource(entry.turnTrace),
  })
}

export function normalizeModelCatalogInfo(raw: unknown): ModelCatalogInfo {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray((raw as { models?: unknown }).models)) {
    throw new Error('Invalid model catalog format')
  }
  const body = raw as Record<string, unknown> & { models: unknown[] }
  const modelThinkingLevels: Record<string, string> = {}
  if (body.modelThinkingLevels && typeof body.modelThinkingLevels === 'object' && !Array.isArray(body.modelThinkingLevels)) {
    for (const [k, v] of Object.entries(body.modelThinkingLevels as Record<string, unknown>)) if (nonEmptyStr(v)) modelThinkingLevels[k] = v as string
  }
  const levelsRaw =
    body.thinkingLevels && typeof body.thinkingLevels === 'object' && !Array.isArray(body.thinkingLevels)
      ? (body.thinkingLevels as Record<string, unknown>)
      : {}
  const models = body.models.map((item): ModelDescriptor => {
    if (!item || typeof item !== 'object') throw new Error('Invalid model catalog entry format')
    const e = item as Partial<ModelCatalogEntry>
    if (
      typeof e.provider !== 'string' || typeof e.modelId !== 'string' || typeof e.available !== 'boolean' ||
      (e.label !== undefined && typeof e.label !== 'string')
    ) {
      throw new Error('Invalid model catalog entry format')
    }
    if (e.contextWindow !== undefined && (typeof e.contextWindow !== 'number' || !Number.isFinite(e.contextWindow) || e.contextWindow <= 0)) {
      throw new Error('Invalid model catalog entry format')
    }
    const label = nonEmptyTrimmed(e.label)
    const id = `${e.provider}/${e.modelId}`
    const levels = levelsRaw[id]
    return {
      id,
      provider: e.provider,
      modelId: e.modelId,
      ...(label && label !== e.modelId ? { label } : {}),
      available: e.available,
      ...commonModelMeta(e),
      ...(e.contextWindow !== undefined ? { contextWindow: e.contextWindow } : {}),
      thinkingLevels: Array.isArray(levels) && levels.every((l) => typeof l === 'string') && levels.length > 0 ? (levels as string[]) : ['off'],
    }
  })
  const modelTiers: ModelTierCatalogEntry[] = []
  if (Array.isArray(body.modelTiers)) {
    for (const item of body.modelTiers) {
      if (!item || typeof item !== 'object') throw new Error('Invalid model tier entry format')
      const e = item as Partial<ModelTierCatalogEntry>
      if (!nonEmptyStr(e.id) || !nonEmptyStr(e.model) || typeof e.available !== 'boolean') throw new Error('Invalid model tier entry format')
      modelTiers.push({
        id: e.id!,
        model: e.model!,
        available: e.available,
        ...commonModelMeta(e),
        ...omitUndefined({
          thinkingLevel: nonEmptyStr(e.thinkingLevel),
          description: nonEmptyStr(e.description),
          thinkingLevels: Array.isArray(e.thinkingLevels) && e.thinkingLevels.every((l) => typeof l === 'string') ? e.thinkingLevels : undefined,
        }),
      })
    }
  }
  return {
    models,
    ...omitUndefined({
      defaultModel: nonEmptyStr(body.defaultModel),
      defaultThinkingLevel: nonEmptyStr(body.defaultThinkingLevel),
      modelThinkingLevels: Object.keys(modelThinkingLevels).length > 0 ? modelThinkingLevels : undefined,
      defaultCompactionModel: nonEmptyStr(body.defaultCompactionModel),
      defaultCompactionThinkingLevel: nonEmptyStr(body.defaultCompactionThinkingLevel),
      modelTiers: modelTiers.length > 0 ? modelTiers : undefined,
    }),
  }
}

export const assetsApi = {
  saveTemplate: (id: string, template: Omit<PromptTemplate, 'id'> & { id?: string }) =>
    coreRpc.call('templates.save', { ...template, id } as CoreRpcInput<'templates.save'>),
  setCredential: (id: string, value: string) => coreRpc.call('credentials.set', { id, value }),
  listModels: async (opts?: { signal?: AbortSignal }) => normalizeModelCatalogInfo(await coreRpc.call('models.list', undefined, opts)),
  setDefaultModel: (
    model?: string,
    thinkingLevel?: string,
    compactionModel?: string,
    compactionThinkingLevel?: string,
    modelThinking?: { model: string; level: string },
    modelThinkingLevels?: Record<string, string>,
  ) =>
    coreRpc.call(
      'models.default',
      omitUndefined({
        model,
        thinkingLevel,
        compactionModel,
        compactionThinkingLevel,
        modelThinking: modelThinking?.model,
        modelThinkingLevel: modelThinking?.level,
        modelThinkingLevels,
      }),
    ) as Promise<{
      ok: boolean
      defaultModel: string
      defaultThinkingLevel: string
      modelThinkingLevels: Record<string, string>
      defaultCompactionModel?: string
      defaultCompactionThinkingLevel?: string
    }>,
  refreshModels: (providers?: string[], opts?: { force?: boolean }) =>
    coreRpc.call('models.refresh', omitUndefined({ providers: providers?.length ? providers : undefined, force: opts?.force })),
  testProvider: (provider: string) => coreRpc.call('models.test', { provider }),
  setModelFilter: async (body: SetModelFilterBody): Promise<{ ok: boolean; catalog: ModelCatalogInfo }> => {
    const res = (await coreRpc.call('models.filter', body)) as { ok: boolean; catalog: unknown }
    if (!res || typeof res !== 'object' || Array.isArray(res) || typeof res.ok !== 'boolean') throw new Error('Invalid model filter response')
    return { ok: res.ok, catalog: normalizeModelCatalogInfo(res.catalog) }
  },
  getScopedSkillCatalog: (scope: SkillScopeTarget, opts?: { signal?: AbortSignal }) => coreRpc.call('skills.catalog', scope, opts),
  readSkill: (id: string, path?: string, opts?: SkillScopeTarget & { signal?: AbortSignal }) =>
    coreRpc.call('skills.read', { id, ...omitUndefined({ path: nonEmptyStr(path), nodeId: nonEmptyStr(opts?.nodeId), cwd: nonEmptyStr(opts?.cwd), conversationId: opts?.conversationId }) }, sigOpt(opts?.signal)),
}

// Plugins / Actions / Omnibox
export const pluginsApi = {
  list: (opts?: { signal?: AbortSignal }) => coreRpc.call('plugins.list', undefined, opts),
  enable: (id: string) => coreRpc.call('plugins.enable', { id }),
  disable: (id: string, opts?: { force?: boolean }) => coreRpc.call('plugins.disable', { id, ...(opts?.force === true ? { force: true } : {}) }),
  getConfig: (id: string, opts?: { signal?: AbortSignal }) => coreRpc.call('plugins.config_get', { id }, opts),
  setConfig: (id: string, values: CoreRpcInput<'plugins.config_set'>['values']) =>
    coreRpc.call('plugins.config_set', { id, values }),
  install: (source: string, enable?: boolean) => coreRpc.call('plugins.install', { source, ...(enable ? { enable: true } : {}) }),
  update: (id: string, opts?: { source?: string }) => coreRpc.call('plugins.update', { id, ...omitUndefined({ source: opts?.source }) }),
  remove: (id: string) => coreRpc.call('plugins.remove', { id }),
  listActions: (opts?: { signal?: AbortSignal }) => coreRpc.listActions(opts),
  invokeAction: <T = unknown>(pluginId: string, actionId: string, input: unknown, conversationId?: number, opts?: CoreRpcInvokeActionOptions) =>
    coreRpc.invokeAction<T>(pluginId, actionId, input, conversationId, opts),
}

export interface OmniboxSearchOptions {
  limit?: number
  locale?: HelmxLocale
  conversationId?: number
  surface?: OmniboxSurfaceKind | OmniboxSurfaceContext
  pluginId?: string
  screenId?: string
  profileId?: string
  entityId?: string
  surfaceParams?: Record<string, string> | string
  contextOnly?: boolean
  signal?: AbortSignal
}

export interface OmniboxSuggestOptions {
  limit?: number
  locale?: HelmxLocale
  conversationId?: number
  signal?: AbortSignal
}

function flattenOmniboxSurface(
  surface: OmniboxSurfaceKind | OmniboxSurfaceContext | undefined,
  overrides?: Pick<OmniboxSearchOptions, 'pluginId' | 'screenId' | 'profileId' | 'entityId' | 'surfaceParams'>,
) {
  const obj = typeof surface === 'object' ? surface : undefined
  const rawParams = overrides?.surfaceParams ?? obj?.params
  const serializedParams =
    typeof rawParams === 'string'
      ? rawParams.trim()
      : rawParams && Object.keys(rawParams).length > 0
        ? JSON.stringify(rawParams)
        : ''
  return omitUndefined({
    surface: typeof surface === 'string' ? surface : obj?.kind,
    pluginId: nonEmptyStr(overrides?.pluginId ?? obj?.pluginId),
    screenId: nonEmptyStr(overrides?.screenId ?? obj?.screenId),
    profileId: nonEmptyStr(overrides?.profileId ?? obj?.profileId),
    entityId: nonEmptyStr(overrides?.entityId ?? obj?.entityId),
    surfaceParams: serializedParams || undefined,
  })
}

export const omniboxApi = {
  search: (q: string, opts?: OmniboxSearchOptions) =>
    coreRpc.call(
      'omnibox.search',
      {
        q,
        ...omitUndefined({
          limit: opts?.limit,
          locale: opts?.locale,
          conversationId: opts?.conversationId ?? (typeof opts?.surface === 'object' ? opts.surface.conversationId : undefined),
          contextOnly: opts?.contextOnly === true ? true : undefined,
        }),
        ...flattenOmniboxSurface(opts?.surface, opts),
      },
      sigOpt(opts?.signal),
    ),
  suggest: (surface: OmniboxSurfaceContext, opts?: OmniboxSuggestOptions) =>
    coreRpc.call(
      'omnibox.suggest',
      {
        ...flattenOmniboxSurface(surface),
        surface: surface.kind,
        ...omitUndefined({ limit: opts?.limit, locale: opts?.locale, conversationId: opts?.conversationId ?? surface.conversationId }),
      },
      sigOpt(opts?.signal),
    ),
}
