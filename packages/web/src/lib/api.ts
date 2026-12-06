import { readStorageItem, setOrRemoveStorageItem } from './storage.js'

import type {
  ActionManifest,
  ArtifactMetadata,
  AskAnswers,
  AuthStatus,
  AuthToken,
  ContextReference,
  ConversationCompactResponse,
  ConversationBulkDeleteResponse,
  ConversationDetail,
  ConversationEntry,
  ConversationForkRequest,
  ConversationInit,
  ConversationInputResult,
  ConversationOwnership,
  ConversationPatch,
  ConversationStatus,
  ConversationSummary,
  CredentialSummary,
  HelmxLocale,
  InputOrigin,
  HostModelEntry,
  ModelCatalogEntry,
  ModelProviderSummary,
  ModelProvidersRefreshResult,
  ModelTierCatalogEntry,
  NodeAutoUpgradeStatus,
  NodeDirectoryListing,
  NodeInfo,
  NodeIssuedToken,
  NodeUpgradeCheckResult,
  OmniboxSearchResponse,
  OmniboxSuggestResponse,
  OmniboxSurfaceContext,
  OmniboxSurfaceKind,
  PluginConfigCatalogEntry,
  PluginConfigFieldSchema,
  PluginConfigFieldSource,
  PluginInstallResult,
  PluginRemoveResult,
  PluginSummary,
  PluginUpdateResult,
  Profile,
  PromptTemplate,
  ProviderConfig,
  PublicPluginDoc,
  PublicPluginSessionDoc,
  PromptModelScope,
  ScopedSkillCatalog,
  SetModelFilterBody,
  SkillSummary,
  ConversationPromoteQueuedRequest,
  ConversationPromoteQueuedResponse,
  ConversationWithdrawRequest,
  ConversationWithdrawResponse,
  WhenBusy,
  WhenPendingAsk,
} from '@helmx/protocol/browser'

export interface SubmitInputPayload {
  text: string
  origin?: InputOrigin
  whenBusy?: WhenBusy
  whenPendingAsk?: WhenPendingAsk
  meta?: Record<string, unknown>
  attachments?: string[]
  references?: ContextReference[]
  /** 历史编辑重发：覆盖该 entry 及其后全部条目（服务端执行 rewind 重放）。 */
  replaceFromEntryId?: number
  /** 模型覆写（默认单轮临时生效；传入 modelScope: 'session' 则持久切换会话模型）。 */
  model?: string
  /** 思考档位覆写（默认单轮临时生效；传入 modelScope: 'session' 则持久切换会话档位）。 */
  thinkingLevel?: string
  /** 模型覆写生效范围（'nextTurn' 默认单轮，'session' 会话持久）。 */
  modelScope?: PromptModelScope
}

const TOKEN_STORAGE_KEY = 'helmx:token'
let memoryToken: string | null | undefined
let authTokenEpoch = 0

export interface AuthTokenSnapshot {
  token: string | null
  epoch: number
}

export function getAuthTokenEpoch(): number {
  return authTokenEpoch
}

export function captureAuthTokenSnapshot(): AuthTokenSnapshot {
  return { token: getStoredToken(), epoch: authTokenEpoch }
}

export function isCurrentAuthSnapshot(snapshot: AuthTokenSnapshot): boolean {
  return getStoredToken() === snapshot.token && authTokenEpoch === snapshot.epoch
}

export function getStoredToken(): string | null {
  if (memoryToken !== undefined) return memoryToken
  return readStorageItem(TOKEN_STORAGE_KEY)
}

export function setStoredToken(token: string | null): void {
  memoryToken = token || null
  authTokenEpoch += 1
  setOrRemoveStorageItem(TOKEN_STORAGE_KEY, memoryToken)
}

export class ApiClientError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiClientError'
    this.code = code
    this.status = status
    this.details = details
  }
}

function buildAuthHeaders(extra?: Record<string, string>, tokenOverride?: string | null): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) }
  const token = tokenOverride !== undefined ? tokenOverride : getStoredToken()
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  try {
    const data = (await res.json()) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> }
    }
    if (data && typeof data === 'object' && data.error) {
      return new ApiClientError(
        data.error.code ?? `http_${res.status}`,
        data.error.message ?? `Request failed (${res.status})`,
        res.status,
        data.error.details,
      )
    }
  } catch {
    // 非 JSON 错误响应
  }
  return new ApiClientError(`http_${res.status}`, `Request failed (${res.status} ${res.statusText})`, res.status)
}

/** Notify the host auth listener on 401 responses from non-auth endpoints so logout/cleanup runs uniformly. */
export function notifyUnauthorizedResponse(
  res: Pick<Response, 'status'>,
  path?: string,
  expectedAuth?: AuthTokenSnapshot,
): void {
  if (res.status !== 401) return
  if (expectedAuth !== undefined && !isCurrentAuthSnapshot(expectedAuth)) return
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    (path === undefined || !path.startsWith('/api/auth/'))
  ) {
    window.dispatchEvent(new Event('helmx:unauthorized'))
  }
}

export async function apiRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const auth = captureAuthTokenSnapshot()
  const hasBody = method !== 'GET' && body !== undefined
  const headers = buildAuthHeaders(hasBody ? { 'Content-Type': 'application/json' } : undefined, auth.token)
  const res = await fetch(path, {
    method,
    headers,
    ...(hasBody ? { body: JSON.stringify(body) } : {}),
    signal,
  })
  notifyUnauthorizedResponse(res, path, auth)
  if (!res.ok) throw await parseErrorResponse(res)
  return (await res.json()) as T
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

let preloadedAuthStatus: Promise<AuthStatus> | null = null

/** Start `/api/auth/status` in parallel with initial locale chunk preloading; consumed once by `authApi.status()`. */
export function preloadAuthStatus(): void {
  if (preloadedAuthStatus !== null || typeof fetch !== 'function') return
  const pending = apiRequest<AuthStatus>('GET', '/api/auth/status')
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
    return apiRequest<AuthStatus>('GET', '/api/auth/status', undefined, opts?.signal)
  },
  setup: (password: string) => apiRequest<AuthToken>('POST', '/api/auth/setup', { password }),
  login: (password: string) => apiRequest<AuthToken>('POST', '/api/auth/login', { password }),
}

// ---------------------------------------------------------------------------
// Conversations & Context Ops & Artifacts
// ---------------------------------------------------------------------------

export interface ConversationListFilter {
  profileId?: string
  tag?: string
  status?: ConversationStatus
  ownedBy?: ConversationOwnership
  topLevelOnly?: boolean
  all?: boolean
  parent?: number
}

function parseSubmissionIdParam(submissionId: string | number): number {
  // 契约 ConversationWithdrawRequest / ConversationPromoteQueuedRequest 要求 submissionId 为安全正整数。
  const raw = String(submissionId)
  const numericId = typeof submissionId === 'number' ? submissionId : /^[0-9]+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isInteger(numericId) || !Number.isSafeInteger(numericId) || numericId <= 0) {
    throw new ApiClientError(
      'validation_error',
      `submissionId must be a safe positive integer (got ${String(submissionId)})`,
      400,
      { submissionId },
    )
  }
  return numericId
}

export const conversationsApi = {
  list(filter?: ConversationListFilter, opts?: { signal?: AbortSignal }): Promise<ConversationSummary[]> {
    const params = new URLSearchParams()
    if (filter?.profileId) params.set('profileId', filter.profileId)
    if (filter?.tag) params.set('tag', filter.tag)
    if (filter?.status) params.set('status', filter.status)
    if (filter?.ownedBy !== undefined) params.set('ownedBy', filter.ownedBy)
    if (filter?.topLevelOnly !== undefined) params.set('topLevelOnly', filter.topLevelOnly ? '1' : '0')
    if (filter?.all !== undefined) params.set('all', filter.all ? '1' : '0')
    if (filter?.parent !== undefined) params.set('parent', String(filter.parent))
    const qs = params.toString()
    return apiRequest<ConversationSummary[]>('GET', `/api/conversations${qs ? `?${qs}` : ''}`, undefined, opts?.signal)
  },
  getDetail(
    id: number,
    opts?: { limit?: number; turns?: number; cursor?: string; signal?: AbortSignal },
  ): Promise<ConversationDetail> {
    const params = new URLSearchParams()
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit))
    if (opts?.turns !== undefined) params.set('turns', String(opts.turns))
    if (opts?.cursor) params.set('cursor', opts.cursor)
    const qs = params.toString()
    return apiRequest<ConversationDetail>('GET', `/api/conversations/${id}${qs ? `?${qs}` : ''}`, undefined, opts?.signal)
  },
  /** 单条目全文取回（服务端时间线预览截断时；返回完整 ConversationEntry）。 */
  getEntry(id: number, entryId: string | number, opts?: { signal?: AbortSignal }): Promise<ConversationEntry> {
    // entryId 是与 ConversationEntry.id 对应的安全正整数（数字字符串）；
    // 严格整数字符串校验与 fork/withdraw 同一防错锚点，绝不容忍 '3oops' 锚定 3。
    const raw = String(entryId)
    const numericEntryId = typeof entryId === 'number' ? entryId : /^[0-9]+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isInteger(numericEntryId) || !Number.isSafeInteger(numericEntryId) || numericEntryId <= 0) {
      throw new ApiClientError(
        'validation_error',
        `entryId must be a safe positive integer (got ${String(entryId)})`,
        400,
        { entryId },
      )
    }
    return apiRequest<ConversationEntry>('GET', `/api/conversations/${id}/entries/${numericEntryId}`, undefined, opts?.signal)
  },
  create(init?: ConversationInit): Promise<ConversationSummary> {
    return apiRequest<ConversationSummary>('POST', '/api/conversations', init ?? {})
  },
  /** `expectedStateSeq` binds the write to the state the caller saw (server rejects a stale watermark with `409 state_seq_conflict`). */
  patch(id: number, patch: ConversationPatch & { expectedStateSeq?: number }): Promise<ConversationSummary> {
    return apiRequest<ConversationSummary>('PATCH', `/api/conversations/${id}`, patch)
  },
  remove(id: number): Promise<{ ok: boolean }> {
    return apiRequest<{ ok: boolean }>('DELETE', `/api/conversations/${id}`)
  },
  bulkRemove(ids: readonly number[]): Promise<ConversationBulkDeleteResponse> {
    return apiRequest<ConversationBulkDeleteResponse>('POST', '/api/conversations/bulk-delete', { ids: [...ids] })
  },
  submitInput(
    id: number,
    input: SubmitInputPayload,
    opts?: { wait?: boolean },
  ): Promise<{ submissionId: string } | ConversationInputResult> {
    const qs = opts?.wait ? '?wait=1' : ''
    return apiRequest<{ submissionId: string } | ConversationInputResult>(
      'POST',
      `/api/conversations/${id}/input${qs}`,
      input,
    )
  },
  continue(
    id: number,
    opts?: { wait?: boolean },
  ): Promise<{ submissionId: string } | ConversationInputResult> {
    const qs = opts?.wait ? '?wait=1' : ''
    return apiRequest<{ submissionId: string } | ConversationInputResult>(
      'POST',
      `/api/conversations/${id}/continue${qs}`,
    )
  },
  abort(id: number): Promise<{ ok: boolean }> {
    return apiRequest<{ ok: boolean }>('POST', `/api/conversations/${id}/abort`)
  },
  reset(id: number, handoff?: string): Promise<ConversationSummary> {
    return apiRequest<ConversationSummary>(
      'POST',
      `/api/conversations/${id}/reset`,
      handoff !== undefined && handoff.trim() !== '' ? { handoff } : {},
    )
  },
  compact(id: number, instructions?: string): Promise<ConversationCompactResponse> {
    return apiRequest<ConversationCompactResponse>(
      'POST',
      `/api/conversations/${id}/compact`,
      instructions !== undefined && instructions.trim() !== '' ? { instructions } : {},
    )
  },
  fork(id: number, entryId?: string | number, title?: string): Promise<ConversationSummary> {
    // 契约 ConversationForkRequest 要求 entryId 为安全正整数（可选，省略时由服务端取最新安全锚点）；
    // 严格整数字符串正则：拒绝空白/小数/指数/尾杂字符（Number.parseInt('3oops')===3 属错锚点，绝不容忍）。
    const body: ConversationForkRequest = {
      ...(title !== undefined && title.trim() !== '' ? { title } : {}),
    }
    if (entryId !== undefined) {
      const raw = String(entryId)
      const numericEntryId = typeof entryId === 'number' ? entryId : /^[0-9]+$/.test(raw) ? Number(raw) : NaN
      if (!Number.isInteger(numericEntryId) || !Number.isSafeInteger(numericEntryId) || numericEntryId <= 0) {
        throw new ApiClientError(
          'validation_error',
          `entryId must be a safe positive integer (got ${String(entryId)})`,
          400,
          { entryId },
        )
      }
      body.entryId = numericEntryId
    }
    return apiRequest<ConversationSummary>('POST', `/api/conversations/${id}/fork`, body)
  },
  withdraw(id: number, submissionId: string | number): Promise<ConversationWithdrawResponse> {
    const body: ConversationWithdrawRequest = { submissionId: parseSubmissionIdParam(submissionId) }
    return apiRequest<ConversationWithdrawResponse>('POST', `/api/conversations/${id}/withdraw`, body)
  },
  promote(id: number, submissionId: string | number): Promise<ConversationPromoteQueuedResponse> {
    const body: ConversationPromoteQueuedRequest = { submissionId: parseSubmissionIdParam(submissionId) }
    return apiRequest<ConversationPromoteQueuedResponse>('POST', `/api/conversations/${id}/promote`, body)
  },
  listArtifacts(id: number, opts?: { signal?: AbortSignal }): Promise<ArtifactMetadata[]> {
    return apiRequest<ArtifactMetadata[]>('GET', `/api/conversations/${id}/artifacts`, undefined, opts?.signal)
  },
  async uploadArtifact(id: number, file: File): Promise<ArtifactMetadata> {
    const bytes = await file.arrayBuffer()
    const auth = captureAuthTokenSnapshot()
    const headers = buildAuthHeaders({
      'Content-Type': 'application/octet-stream',
      'X-Artifact-Filename': encodeURIComponent(file.name || 'attachment.bin'),
      ...(file.type ? { 'X-Artifact-Mime-Type': file.type } : {}),
    }, auth.token)
    const res = await fetch(`/api/conversations/${id}/artifacts`, {
      method: 'POST',
      headers,
      body: bytes,
    })
    notifyUnauthorizedResponse(res, undefined, auth)
    if (!res.ok) {
      throw await parseErrorResponse(res)
    }
    return (await res.json()) as ArtifactMetadata
  },
  async fetchWorkspaceFileBlob(
    conversationId: number,
    path: string,
    inline = true,
    signal?: AbortSignal,
  ): Promise<Blob> {
    const auth = captureAuthTokenSnapshot()
    const res = await fetch(
      `/api/conversations/${conversationId}/files/content?path=${encodeURIComponent(path)}${inline ? '&inline=1' : ''}`,
      { headers: buildAuthHeaders(undefined, auth.token), signal },
    )
    notifyUnauthorizedResponse(res, undefined, auth)
    if (!res.ok) {
      throw await parseErrorResponse(res)
    }
    return await res.blob()
  },
  async downloadWorkspaceFileToBrowser(
    conversationId: number,
    path: string,
    filename: string,
  ): Promise<void> {
    const blob = await this.fetchWorkspaceFileBlob(conversationId, path, false)
    triggerBlobDownload(blob, filename)
  },
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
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

// ---------------------------------------------------------------------------
// Artifacts Content (带 Bearer 鉴权的二进制/文本拉取)
// ---------------------------------------------------------------------------

export const artifactsApi = {
  async fetchBlob(artifactId: string, inline = true, signal?: AbortSignal): Promise<Blob> {
    const auth = captureAuthTokenSnapshot()
    const res = await fetch(
      `/api/artifacts/${encodeURIComponent(artifactId)}/content${inline ? '?inline=1' : ''}`,
      { headers: buildAuthHeaders(undefined, auth.token), signal },
    )
    notifyUnauthorizedResponse(res, undefined, auth)
    if (!res.ok) {
      throw await parseErrorResponse(res)
    }
    return await res.blob()
  },
  async downloadToBrowser(artifactId: string, filename: string): Promise<void> {
    const blob = await this.fetchBlob(artifactId, false)
    triggerBlobDownload(blob, filename)
  },
}

// ---------------------------------------------------------------------------
// Nodes（跨平台计算节点）
// ---------------------------------------------------------------------------

export const nodesApi = {
  list: (opts?: { signal?: AbortSignal }) => apiRequest<NodeInfo[]>('GET', '/api/nodes', undefined, opts?.signal),
  issueToken: (nodeId: string, hubUrl?: string) =>
    apiRequest<NodeIssuedToken>(
      'POST',
      '/api/nodes/issue',
      hubUrl !== undefined ? { nodeId, hubUrl } : { nodeId },
    ),
  remove: (nodeId: string) =>
    apiRequest<{ ok: boolean }>('DELETE', `/api/nodes/${encodeURIComponent(nodeId)}`),
  checkUpgrade: (nodeId: string, registryUrl?: string) => {
    const qs = registryUrl ? `?registryUrl=${encodeURIComponent(registryUrl)}` : ''
    return apiRequest<NodeUpgradeCheckResult>('GET', `/api/nodes/${encodeURIComponent(nodeId)}/upgrade/check${qs}`)
  },
  retryAutoUpgrade: (nodeId: string) =>
    apiRequest<{ ok: boolean; autoUpgrade: NodeAutoUpgradeStatus }>(
      'POST',
      `/api/nodes/${encodeURIComponent(nodeId)}/auto-upgrade/retry`,
    ),
  listDirs: (nodeId: string, opts?: { path?: string; includeFiles?: boolean; signal?: AbortSignal }) => {
    const params = new URLSearchParams()
    if (opts?.path !== undefined && opts.path.trim() !== '') {
      params.set('path', opts.path.trim())
    }
    if (opts?.includeFiles === true) {
      params.set('includeFiles', 'true')
    }
    const qs = params.toString()
    return apiRequest<NodeDirectoryListing>(
      'GET',
      `/api/nodes/${encodeURIComponent(nodeId)}/dirs${qs ? `?${qs}` : ''}`,
      undefined,
      opts?.signal,
    )
  },
}

// ---------------------------------------------------------------------------
// Asks
// ---------------------------------------------------------------------------

export const asksApi = {
  answer: (askId: string, answers: AskAnswers, expectedStateSeq?: number) =>
    apiRequest<{ ok: boolean }>('POST', `/api/asks/${encodeURIComponent(askId)}/answer`, {
      answers,
      ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}),
    }),
  cancel: (askId: string) =>
    apiRequest<{ ok: boolean }>('POST', `/api/asks/${encodeURIComponent(askId)}/cancel`),
}

// ---------------------------------------------------------------------------
// Profiles / Providers / Credentials / Models / Skills
// ---------------------------------------------------------------------------

/**
 * Flattened model catalog view (id = 'provider/modelId'; thinking levels
 * inlined). Shape is owned by @helmx/protocol (HostModelEntry) — the host web
 * app consumes the shared contract instead of keeping a private duplicate.
 */
export type ModelDescriptor = HostModelEntry

/** GET /api/models 顶层全局默认链（HostModelsSlice 除 models 外的部分）。 */
export interface ModelCatalogDefaults {
  /** 全局默认模型（未配置省略）。 */
  defaultModel?: string
  /** 全局默认思考档位（未配置省略）。 */
  defaultThinkingLevel?: string
  /** 逐模型思考默认（'provider/modelId' -> level；未配置省略）。 */
  modelThinkingLevels?: Record<string, string>
  /** 全局压缩模型（未配置省略）。 */
  defaultCompactionModel?: string
  /** 全局压缩思考档位（未配置省略）。 */
  defaultCompactionThinkingLevel?: string
  /** 当前已挂载的运行时模型档位（未配置省略）。 */
  modelTiers?: ModelTierCatalogEntry[]
}

export interface ModelCatalogInfo extends ModelCatalogDefaults {
  models: ModelDescriptor[]
}

/** 解析 GET /api/models：新版 { models, thinkingLevels, defaultModel } 形状。 */
export function normalizeModelCatalogInfo(raw: unknown): ModelCatalogInfo {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !('models' in raw) || !Array.isArray((raw as { models?: unknown }).models)) {
    throw new Error('Invalid model catalog format')
  }
  const body = raw as {
    models: unknown[]
    thinkingLevels?: unknown
    defaultModel?: unknown
    defaultThinkingLevel?: unknown
    modelThinkingLevels?: unknown
    defaultCompactionModel?: unknown
    defaultCompactionThinkingLevel?: unknown
    modelTiers?: unknown
  }
  const modelThinkingLevelsRaw =
    body.modelThinkingLevels && typeof body.modelThinkingLevels === 'object' && !Array.isArray(body.modelThinkingLevels)
      ? (body.modelThinkingLevels as Record<string, unknown>)
      : {}
  const modelThinkingLevels: Record<string, string> = {}
  for (const [key, level] of Object.entries(modelThinkingLevelsRaw)) {
    if (typeof level === 'string' && level !== '') modelThinkingLevels[key] = level
  }
  const levelsRaw = body.thinkingLevels && typeof body.thinkingLevels === 'object' && !Array.isArray(body.thinkingLevels)
    ? body.thinkingLevels as Record<string, unknown>
    : {}
  const models = body.models.map((item: unknown): ModelDescriptor => {
    if (item === null || typeof item !== 'object') throw new Error('Invalid model catalog entry format')
    const entry = item as Partial<ModelCatalogEntry>
    if (
      typeof entry.provider !== 'string' ||
      typeof entry.modelId !== 'string' ||
      typeof entry.available !== 'boolean'
    ) {
      throw new Error('Invalid model catalog entry format')
    }
    const id = `${entry.provider}/${entry.modelId}`
    const levels = levelsRaw[id]
    // 窗口边界校验：出现即必须是有限正数（真实已知 tokens）；非法显式拒绝，未知省略。
    if (
      entry.contextWindow !== undefined &&
      (typeof entry.contextWindow !== 'number' || !Number.isFinite(entry.contextWindow) || entry.contextWindow <= 0)
    ) {
      throw new Error('Invalid model catalog entry format')
    }
    return {
      id,
      provider: entry.provider,
      modelId: entry.modelId,
      available: entry.available,
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      thinkingLevels: Array.isArray(levels) && levels.every((level) => typeof level === 'string') && levels.length > 0 ? levels as string[] : ['off'],
    }
  })
  const modelTiers: ModelTierCatalogEntry[] = []
  if (Array.isArray(body.modelTiers)) {
    for (const item of body.modelTiers) {
      if (item === null || typeof item !== 'object') throw new Error('Invalid model tier entry format')
      const entry = item as Partial<ModelTierCatalogEntry>
      if (
        typeof entry.id !== 'string' ||
        entry.id === '' ||
        typeof entry.model !== 'string' ||
        entry.model === '' ||
        typeof entry.available !== 'boolean'
      ) {
        throw new Error('Invalid model tier entry format')
      }
      modelTiers.push({
        id: entry.id,
        model: entry.model,
        available: entry.available,
        ...(entry.disabled === true ? { disabled: true } : {}),
        ...(typeof entry.thinkingLevel === 'string' && entry.thinkingLevel !== ''
          ? { thinkingLevel: entry.thinkingLevel }
          : {}),
        ...(typeof entry.description === 'string' && entry.description !== ''
          ? { description: entry.description }
          : {}),
        ...(Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.every((l) => typeof l === 'string')
          ? { thinkingLevels: entry.thinkingLevels }
          : {}),
      })
    }
  }
  return {
    models,
    ...(typeof body.defaultModel === 'string' && body.defaultModel !== '' ? { defaultModel: body.defaultModel } : {}),
    ...(typeof body.defaultThinkingLevel === 'string' && body.defaultThinkingLevel !== '' ? { defaultThinkingLevel: body.defaultThinkingLevel } : {}),
    ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels } : {}),
    ...(typeof body.defaultCompactionModel === 'string' && body.defaultCompactionModel !== '' ? { defaultCompactionModel: body.defaultCompactionModel } : {}),
    ...(typeof body.defaultCompactionThinkingLevel === 'string' && body.defaultCompactionThinkingLevel !== ''
      ? { defaultCompactionThinkingLevel: body.defaultCompactionThinkingLevel }
      : {}),
    ...(modelTiers.length > 0 ? { modelTiers } : {}),
  }
}

export const assetsApi = {
  listProfiles: (opts?: { signal?: AbortSignal }) => apiRequest<Profile[]>('GET', '/api/profiles', undefined, opts?.signal),
  getProfile: (id: string, opts?: { signal?: AbortSignal }) =>
    apiRequest<Profile>('GET', `/api/profiles/${encodeURIComponent(id)}`, undefined, opts?.signal),
  createProfile: (profile: Profile) => apiRequest<Profile>('POST', '/api/profiles', profile),
  updateProfile: (id: string, profile: Omit<Profile, 'id'> & { id?: string }) =>
    apiRequest<Profile>('PUT', `/api/profiles/${encodeURIComponent(id)}`, profile),
  deleteProfile: (id: string) =>
    apiRequest<{ ok: boolean }>('DELETE', `/api/profiles/${encodeURIComponent(id)}`),

  listTemplates: (opts?: { signal?: AbortSignal }) =>
    apiRequest<PromptTemplate[]>('GET', '/api/templates', undefined, opts?.signal),
  saveTemplate: (id: string, template: Omit<PromptTemplate, 'id'> & { id?: string }) =>
    apiRequest<PromptTemplate>('PUT', `/api/templates/${encodeURIComponent(id)}`, template),
  deleteTemplate: (id: string) =>
    apiRequest<{ ok: boolean }>('DELETE', `/api/templates/${encodeURIComponent(id)}`),

  listProviders: (opts?: { signal?: AbortSignal }) => apiRequest<ProviderConfig[]>('GET', '/api/providers', undefined, opts?.signal),
  saveProviders: (providers: ProviderConfig[]) =>
    apiRequest<ProviderConfig[]>('PUT', '/api/providers', { providers }),

  listCredentials: (opts?: { signal?: AbortSignal }) => apiRequest<CredentialSummary[]>('GET', '/api/credentials', undefined, opts?.signal),
  setCredential: (id: string, value: string) =>
    apiRequest<{ ok: boolean }>('PUT', `/api/credentials/${encodeURIComponent(id)}`, { value }),
  deleteCredential: (id: string) =>
    apiRequest<{ ok: boolean }>('DELETE', `/api/credentials/${encodeURIComponent(id)}`),

  listModels: async (opts?: { signal?: AbortSignal }) =>
    normalizeModelCatalogInfo(await apiRequest<unknown>('GET', '/api/models', undefined, opts?.signal)),
  setDefaultModel: (
    model?: string,
    thinkingLevel?: string,
    compactionModel?: string,
    compactionThinkingLevel?: string,
    modelThinking?: { model: string; level: string },
    modelThinkingLevels?: Record<string, string>,
  ) =>
    apiRequest<{
      ok: boolean
      defaultModel: string
      defaultThinkingLevel: string
      modelThinkingLevels: Record<string, string>
      defaultCompactionModel?: string
      defaultCompactionThinkingLevel?: string
    }>('PUT', '/api/models/default', {
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(compactionModel !== undefined ? { compactionModel } : {}),
      ...(compactionThinkingLevel !== undefined ? { compactionThinkingLevel } : {}),
      ...(modelThinking !== undefined ? { modelThinking: modelThinking.model, modelThinkingLevel: modelThinking.level } : {}),
      ...(modelThinkingLevels !== undefined ? { modelThinkingLevels } : {}),
    }),
  listModelProviders: (opts?: { signal?: AbortSignal }) =>
    apiRequest<ModelProviderSummary[]>('GET', '/api/models/providers', undefined, opts?.signal),
  refreshModels: (providers?: string[], opts?: { force?: boolean }) =>
    apiRequest<ModelProvidersRefreshResult>('POST', '/api/models/refresh', {
      ...(providers && providers.length > 0 ? { providers } : {}),
      ...(opts?.force !== undefined ? { force: opts.force } : {}),
    }),
  setModelFilter: async (body: SetModelFilterBody): Promise<{ ok: boolean; catalog: ModelCatalogInfo }> => {
    const res = await apiRequest<{ ok: boolean; catalog: unknown }>('PUT', '/api/models/filter', body)
    if (res === null || typeof res !== 'object' || Array.isArray(res) || typeof res.ok !== 'boolean') {
      throw new Error('Invalid model filter response')
    }
    return { ok: res.ok, catalog: normalizeModelCatalogInfo(res.catalog) }
  },

  listSkills: (opts?: { signal?: AbortSignal }) => apiRequest<SkillSummary[]>('GET', '/api/skills', undefined, opts?.signal),
  /** Companion skill kit status (`GET /api/skills/kits`); served by the `builtin:skill-kits` plugin, 409 `plugin_disabled` while it is disabled. */
  listSkillKits: (scope?: { nodeId?: string; cwd?: string }, opts?: { signal?: AbortSignal }) => {
    const params = new URLSearchParams()
    if (scope?.nodeId !== undefined && scope.nodeId !== '') params.set('nodeId', scope.nodeId)
    if (scope?.cwd !== undefined && scope.cwd !== '') params.set('cwd', scope.cwd)
    const qs = params.toString()
    return apiRequest<unknown>('GET', `/api/skills/kits${qs ? `?${qs}` : ''}`, undefined, opts?.signal)
  },
  getScopedSkillCatalog: (scope: { nodeId: string; cwd?: string }, opts?: { signal?: AbortSignal }) => {
    const params = new URLSearchParams({ nodeId: scope.nodeId })
    if (scope.cwd !== undefined && scope.cwd !== '') params.set('cwd', scope.cwd)
    return apiRequest<ScopedSkillCatalog>('GET', `/api/skills/scoped/catalog?${params.toString()}`, undefined, opts?.signal)
  },
  readSkill: (id: string, path?: string, opts?: { nodeId?: string; cwd?: string; signal?: AbortSignal }) => {
    const params = new URLSearchParams()
    if (path !== undefined && path !== '') params.set('path', path)
    if (opts?.nodeId !== undefined && opts.nodeId !== '') params.set('nodeId', opts.nodeId)
    if (opts?.cwd !== undefined && opts.cwd !== '') params.set('cwd', opts.cwd)
    const qs = params.toString()
    return apiRequest<{ text: string }>('GET', `/api/skills/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`, undefined, opts?.signal)
  },
}

// ---------------------------------------------------------------------------
// Plugins / Actions / Public Docs
// ---------------------------------------------------------------------------

export interface PluginConfigResponse {
  values: Record<string, unknown>
  schema: Record<string, PluginConfigFieldSchema>
  /** 各字段当前生效来源（configured | default | unset）；现役内核对 schema 的每个字段都给出，仅缺少该端口的宿主才省略。 */
  sources?: Record<string, PluginConfigFieldSource>
}

export const pluginsApi = {
  list: (opts?: { signal?: AbortSignal }) => apiRequest<PluginSummary[]>('GET', '/api/plugins', undefined, opts?.signal),
  enable: (id: string) =>
    apiRequest<PluginSummary[]>('POST', `/api/plugins/${encodeURIComponent(id)}/enable`),
  /** 停用插件；force: true 用于在知情前提下越过 409 plugin_in_use 占用拦截。 */
  disable: (id: string, opts?: { force?: boolean }) =>
    apiRequest<PluginSummary[]>(
      'POST',
      `/api/plugins/${encodeURIComponent(id)}/disable`,
      opts?.force === true ? { force: true } : undefined,
    ),
  getConfig: (id: string, opts?: { signal?: AbortSignal }) =>
    apiRequest<PluginConfigResponse>('GET', `/api/plugins/${encodeURIComponent(id)}/config`, undefined, opts?.signal),
  setConfig: (id: string, values: Record<string, unknown>) =>
    apiRequest<{ ok: boolean }>('PUT', `/api/plugins/${encodeURIComponent(id)}/config`, { values }),
  /** 安装外部插件包（POST /api/plugins/install）。 */
  install: (source: string, enable?: boolean) =>
    apiRequest<PluginInstallResult>('POST', '/api/plugins/install', {
      source,
      ...(enable ? { enable: true } : {}),
    }),
  /** 更新已安装的外部插件包（POST /api/plugins/:id/update；可选 source 换源升级）。 */
  update: (id: string, opts?: { source?: string }) =>
    apiRequest<PluginUpdateResult>(
      'POST',
      `/api/plugins/${encodeURIComponent(id)}/update`,
      opts?.source !== undefined ? { source: opts.source } : undefined,
    ),
  /** 移除已安装的外部插件包（POST /api/plugins/:id/remove）。 */
  remove: (id: string) =>
    apiRequest<PluginRemoveResult>('POST', `/api/plugins/${encodeURIComponent(id)}/remove`),
  getPublicDoc: (pluginId: string, name: string, opts?: { signal?: AbortSignal }) =>
    apiRequest<PublicPluginDoc>(
      'GET',
      `/api/plugins/${encodeURIComponent(pluginId)}/docs/${encodeURIComponent(name)}`,
      undefined,
      opts?.signal,
    ),
  /** 会话级文档一次性读取（扩展同一路径 ?conversationId=；订阅式更新用 usePluginSessionDoc）。 */
  getPublicSessionDoc: (
    pluginId: string,
    name: string,
    conversationId: number,
    opts?: { signal?: AbortSignal },
  ) =>
    apiRequest<PublicPluginSessionDoc>(
      'GET',
      `/api/plugins/${encodeURIComponent(pluginId)}/docs/${encodeURIComponent(name)}?conversationId=${conversationId}`,
      undefined,
      opts?.signal,
    ),
  listActions: (opts?: { signal?: AbortSignal }) =>
    apiRequest<ActionManifest[]>('GET', '/api/actions', undefined, opts?.signal),
  configCatalog: (opts?: { signal?: AbortSignal }) =>
    apiRequest<PluginConfigCatalogEntry[]>('GET', '/api/plugins/config-catalog', undefined, opts?.signal),
  invokeAction: <T = unknown>(
    pluginId: string,
    actionId: string,
    input: unknown,
    conversationId?: number,
  ) =>
    apiRequest<T>(
      'POST',
      `/api/actions/${encodeURIComponent(pluginId)}/${encodeURIComponent(actionId)}`,
      {
        input: input ?? {},
        ...(conversationId !== undefined ? { conversationId } : {}),
      },
    ),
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

function appendOmniboxSurfaceQueryParams(
  params: string[],
  surface: OmniboxSurfaceKind | OmniboxSurfaceContext | undefined,
  overrides?: {
    pluginId?: string
    screenId?: string
    profileId?: string
    entityId?: string
    surfaceParams?: Record<string, string> | string
  },
): void {
  const surfaceObj = typeof surface === 'object' ? surface : undefined
  const surfaceKind = typeof surface === 'string' ? surface : surfaceObj?.kind
  const pluginId = overrides?.pluginId ?? surfaceObj?.pluginId
  const screenId = overrides?.screenId ?? surfaceObj?.screenId
  const profileId = overrides?.profileId ?? surfaceObj?.profileId
  const entityId = overrides?.entityId ?? surfaceObj?.entityId
  const rawSurfaceParams = overrides?.surfaceParams ?? surfaceObj?.params

  if (surfaceKind !== undefined) {
    params.push(`surface=${encodeURIComponent(surfaceKind)}`)
  }
  if (pluginId !== undefined && pluginId !== '') {
    params.push(`pluginId=${encodeURIComponent(pluginId)}`)
  }
  if (screenId !== undefined && screenId !== '') {
    params.push(`screenId=${encodeURIComponent(screenId)}`)
  }
  if (profileId !== undefined && profileId !== '') {
    params.push(`profileId=${encodeURIComponent(profileId)}`)
  }
  if (entityId !== undefined && entityId !== '') {
    params.push(`entityId=${encodeURIComponent(entityId)}`)
  }
  if (rawSurfaceParams !== undefined) {
    const serialized =
      typeof rawSurfaceParams === 'string'
        ? rawSurfaceParams.trim()
        : Object.keys(rawSurfaceParams).length > 0
          ? JSON.stringify(rawSurfaceParams)
          : ''
    if (serialized !== '') {
      params.push(`surfaceParams=${encodeURIComponent(serialized)}`)
    }
  }
}

export const omniboxApi = {
  search: (q: string, opts?: OmniboxSearchOptions) => {
    const params: string[] = [`q=${encodeURIComponent(q)}`]
    if (opts?.limit !== undefined) {
      params.push(`limit=${encodeURIComponent(String(opts.limit))}`)
    }
    if (opts?.locale !== undefined) {
      params.push(`locale=${encodeURIComponent(opts.locale)}`)
    }
    const conversationId =
      opts?.conversationId ?? (typeof opts?.surface === 'object' ? opts.surface.conversationId : undefined)
    if (conversationId !== undefined) {
      params.push(`conversationId=${encodeURIComponent(String(conversationId))}`)
    }
    appendOmniboxSurfaceQueryParams(params, opts?.surface, {
      ...(opts?.pluginId !== undefined ? { pluginId: opts.pluginId } : {}),
      ...(opts?.screenId !== undefined ? { screenId: opts.screenId } : {}),
      ...(opts?.profileId !== undefined ? { profileId: opts.profileId } : {}),
      ...(opts?.entityId !== undefined ? { entityId: opts.entityId } : {}),
      ...(opts?.surfaceParams !== undefined ? { surfaceParams: opts.surfaceParams } : {}),
    })
    if (opts?.contextOnly === true) {
      params.push('contextOnly=true')
    }
    return apiRequest<OmniboxSearchResponse>(
      'GET',
      `/api/omnibox/search?${params.join('&')}`,
      undefined,
      opts?.signal,
    )
  },
  suggest: (surface: OmniboxSurfaceContext, opts?: OmniboxSuggestOptions) => {
    const params: string[] = []
    appendOmniboxSurfaceQueryParams(params, surface)
    if (opts?.limit !== undefined) {
      params.push(`limit=${encodeURIComponent(String(opts.limit))}`)
    }
    if (opts?.locale !== undefined) {
      params.push(`locale=${encodeURIComponent(opts.locale)}`)
    }
    const conversationId = opts?.conversationId ?? surface.conversationId
    if (conversationId !== undefined) {
      params.push(`conversationId=${encodeURIComponent(String(conversationId))}`)
    }
    return apiRequest<OmniboxSuggestResponse>(
      'GET',
      `/api/omnibox/suggest?${params.join('&')}`,
      undefined,
      opts?.signal,
    )
  },
}
