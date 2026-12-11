import {
  CoreRpcError,
  createCoreRpcClient,
  type ActionManifest,
  type ArtifactMetadata,
  type AskAnswers,
  type AuthStatus,
  type ContextReference,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationInit,
  type ConversationInputResult,
  type ConversationOwnership,
  type ConversationPatch,
  type ConversationStatus,
  type CoreHttpRouteMethod,
  type CoreRpcClient,
  type CoreRpcInput,
  type HelmxLocale,
  type HostModelEntry,
  type InputOrigin,
  type ModelCatalogEntry,
  type ModelTierCatalogEntry,
  type NodeAutoUpgradeStatus,
  type OmniboxSurfaceContext,
  type OmniboxSurfaceKind,
  type PluginConfigFieldSchema,
  type PluginConfigFieldSource,
  type Profile,
  type PromptModelScope,
  type PromptTemplate,
  type ProviderConfig,
  type PublicPluginDoc,
  type PublicPluginSessionDoc,
  type SetModelFilterBody,
  type UiPreferences,
  type WhenBusy,
  type WhenPendingAsk,
} from '@helmx/protocol/browser'
import { readStorageItem, setOrRemoveStorageItem } from './storage.js'

export { CoreRpcError as ApiClientError } from '@helmx/protocol/browser'

export interface SubmitInputPayload {
  text: string
  origin?: InputOrigin
  whenBusy?: WhenBusy
  whenPendingAsk?: WhenPendingAsk
  meta?: Record<string, unknown>
  attachments?: string[]
  references?: ContextReference[]
  replaceFromEntryId?: number
  model?: string
  thinkingLevel?: string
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

export const coreRpc: CoreRpcClient = createCoreRpcClient<AuthTokenSnapshot>({
  captureAuthSnapshot: captureAuthTokenSnapshot,
  onUnauthorized: (res, path, snapshot) => notifyUnauthorizedResponse(res, path, snapshot),
})

export async function apiRequest<T>(
  method: CoreHttpRouteMethod,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return coreRpc.request<T>(method, path, body, signal !== undefined ? { signal } : undefined)
}

function parsePositiveSafeIntParam(fieldName: string, rawInput: string | number): number {
  const raw = String(rawInput)
  const numeric = typeof rawInput === 'number' ? rawInput : /^[0-9]+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isInteger(numeric) || !Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new CoreRpcError(
      'validation_error',
      `${fieldName} must be a safe positive integer (got ${String(rawInput)})`,
      400,
      { [fieldName]: rawInput },
    )
  }
  return numeric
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
// Auth
// ---------------------------------------------------------------------------

let preloadedAuthStatus: Promise<AuthStatus> | null = null

/** Start `/api/auth/status` in parallel with initial locale chunk preloading; consumed once by `authApi.status()`. */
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
  setup: (password: string) => coreRpc.call('auth.setup', { password }),
  login: (password: string) => coreRpc.call('auth.login', { password }),
}

// ---------------------------------------------------------------------------
// Conversations & Artifacts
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

export type WorkspaceFileReadScope = 'workspace' | 'node'

export interface WorkspaceFileFetchResult {
  readonly blob: Blob
  readonly resolvedPath?: string
  readonly insideCwd?: boolean
  readonly workspacePath?: string
}

function decodeOptionalHeaderPath(value: string | null): string | undefined {
  if (value === null || value === '') return undefined
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export const conversationsApi = {
  list(filter?: ConversationListFilter, opts?: { signal?: AbortSignal }) {
    return coreRpc.call(
      'conversations.list',
      {
        ...(filter?.profileId ? { profileId: filter.profileId } : {}),
        ...(filter?.tag ? { tag: filter.tag } : {}),
        ...(filter?.status ? { status: filter.status } : {}),
        ...(filter?.ownedBy !== undefined ? { ownedBy: filter.ownedBy } : {}),
        ...(filter?.topLevelOnly !== undefined ? { topLevelOnly: filter.topLevelOnly } : {}),
        ...(filter?.all !== undefined ? { all: filter.all } : {}),
        ...(filter?.parent !== undefined ? { parentConversationId: filter.parent } : {}),
      },
      opts,
    )
  },
  getDetail(
    id: number,
    opts?: { limit?: number; turns?: number; cursor?: string; signal?: AbortSignal },
  ): Promise<ConversationDetail> {
    return coreRpc.call(
      'conversations.get',
      {
        conversationId: id,
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.turns !== undefined ? { turns: opts.turns } : {}),
        ...(opts?.cursor ? { cursor: opts.cursor } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    )
  },
  getEntry(id: number, entryId: string | number, opts?: { signal?: AbortSignal }): Promise<ConversationEntry> {
    return coreRpc.call(
      'conversations.entry',
      { conversationId: id, entryId: parsePositiveSafeIntParam('entryId', entryId) },
      opts,
    )
  },
  create: (init?: ConversationInit) => coreRpc.call('conversations.create', init ?? {}),
  /** `expectedStateSeq` binds the write to the state the caller saw (server rejects a stale watermark with `409 state_seq_conflict`). */
  patch: (id: number, patch: ConversationPatch & { expectedStateSeq?: number }) =>
    coreRpc.call('conversations.update', { conversationId: id, ...patch }),
  remove: (id: number) => coreRpc.call('conversations.delete', { conversationId: id }),
  bulkRemove: (ids: readonly number[]) => coreRpc.call('conversations.bulk_delete', { ids: [...ids] }),
  submitInput(
    id: number,
    input: SubmitInputPayload,
    opts?: { wait?: boolean },
  ): Promise<{ submissionId: string } | ConversationInputResult> {
    return coreRpc.call('conversations.send', {
      conversationId: id,
      ...(opts?.wait ? { wait: true } : {}),
      ...input,
    } as CoreRpcInput<'conversations.send'>) as Promise<{ submissionId: string } | ConversationInputResult>
  },
  continue(
    id: number,
    opts?: { wait?: boolean },
  ): Promise<{ submissionId: string } | ConversationInputResult> {
    return coreRpc.call('conversations.continue', {
      conversationId: id,
      ...(opts?.wait ? { wait: true } : {}),
    }) as Promise<{ submissionId: string } | ConversationInputResult>
  },
  abort: (id: number) => coreRpc.call('conversations.abort', { conversationId: id }),
  reset: (id: number, handoff?: string) =>
    coreRpc.call('conversations.reset', {
      conversationId: id,
      ...(handoff !== undefined && handoff.trim() !== '' ? { handoff } : {}),
    }),
  compact: (id: number, instructions?: string) =>
    coreRpc.call('conversations.compact', {
      conversationId: id,
      ...(instructions !== undefined && instructions.trim() !== '' ? { instructions } : {}),
    }),
  fork(id: number, entryId?: string | number, title?: string) {
    return coreRpc.call('conversations.fork', {
      conversationId: id,
      ...(title !== undefined && title.trim() !== '' ? { title } : {}),
      ...(entryId !== undefined ? { entryId: parsePositiveSafeIntParam('entryId', entryId) } : {}),
    })
  },
  withdraw: (id: number, submissionId: string | number) =>
    coreRpc.call('conversations.withdraw', {
      conversationId: id,
      submissionId: parsePositiveSafeIntParam('submissionId', submissionId),
    }),
  promote: (id: number, submissionId: string | number) =>
    coreRpc.call('conversations.promote', {
      conversationId: id,
      submissionId: parsePositiveSafeIntParam('submissionId', submissionId),
    }),
  listArtifacts: (id: number, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('conversations.artifacts_list', { conversationId: id }, opts),
  async uploadArtifact(id: number, file: File): Promise<ArtifactMetadata> {
    const res = await coreRpc.requestRaw('POST', `/api/conversations/${id}/artifacts`, {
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
    opts?: { inline?: boolean; scope?: WorkspaceFileReadScope; signal?: AbortSignal },
  ): Promise<WorkspaceFileFetchResult> {
    const inline = opts?.inline !== false
    const scope = opts?.scope ?? 'workspace'
    const res = await coreRpc.requestRaw(
      'GET',
      `/api/conversations/${conversationId}/files/content?path=${encodeURIComponent(path)}${inline ? '&inline=1' : ''}`,
      {
        ...(scope === 'node' ? { headers: { 'X-Helmx-File-Scope': 'node' } } : {}),
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
      },
    )
    const resolvedPath = decodeOptionalHeaderPath(res.headers.get('x-helmx-resolved-path'))
    const workspacePath = decodeOptionalHeaderPath(res.headers.get('x-helmx-workspace-path'))
    const insideRaw = res.headers.get('x-helmx-inside-cwd')
    const insideCwd = insideRaw === '1' ? true : insideRaw === '0' ? false : undefined
    const blob = await res.blob()
    return {
      blob,
      ...(resolvedPath !== undefined ? { resolvedPath } : {}),
      ...(insideCwd !== undefined ? { insideCwd } : {}),
      ...(workspacePath !== undefined ? { workspacePath } : {}),
    }
  },
  async fetchWorkspaceFileBlob(
    conversationId: number,
    path: string,
    inline = true,
    signal?: AbortSignal,
    scope: WorkspaceFileReadScope = 'workspace',
  ): Promise<Blob> {
    const result = await this.fetchWorkspaceFile(conversationId, path, {
      inline,
      scope,
      ...(signal !== undefined ? { signal } : {}),
    })
    return result.blob
  },
  async downloadWorkspaceFileToBrowser(conversationId: number, path: string, filename: string): Promise<void> {
    triggerBlobDownload(await this.fetchWorkspaceFileBlob(conversationId, path, false, undefined, 'node'), filename)
  },
}

export const artifactsApi = {
  async fetchBlob(artifactId: string, inline = true, signal?: AbortSignal): Promise<Blob> {
    const res = await coreRpc.requestRaw(
      'GET',
      `/api/artifacts/${encodeURIComponent(artifactId)}/content${inline ? '?inline=1' : ''}`,
      signal !== undefined ? { signal } : undefined,
    )
    return await res.blob()
  },
  async downloadToBrowser(artifactId: string, filename: string): Promise<void> {
    triggerBlobDownload(await this.fetchBlob(artifactId, false), filename)
  },
}

// ---------------------------------------------------------------------------
// Nodes & Asks
// ---------------------------------------------------------------------------

export const nodesApi = {
  list: (opts?: { signal?: AbortSignal }) => coreRpc.call('nodes.list', undefined, opts),
  issueToken: (nodeId: string, hubUrl?: string) =>
    coreRpc.call('nodes.issue', hubUrl !== undefined ? { nodeId, hubUrl } : { nodeId }),
  remove: (nodeId: string) => coreRpc.call('nodes.remove', { id: nodeId }),
  checkUpgrade: (nodeId: string, registryUrl?: string) =>
    coreRpc.call('nodes.upgrade_check', { id: nodeId, ...(registryUrl ? { registryUrl } : {}) }),
  retryAutoUpgrade: (nodeId: string) =>
    coreRpc.call('nodes.auto_upgrade_retry', { id: nodeId }) as unknown as Promise<{
      ok: boolean
      autoUpgrade: NodeAutoUpgradeStatus
    }>,
  listDirs: (nodeId: string, opts?: { path?: string; includeFiles?: boolean; signal?: AbortSignal }) =>
    coreRpc.call(
      'nodes.dirs',
      {
        id: nodeId,
        ...(opts?.path !== undefined && opts.path.trim() !== '' ? { path: opts.path.trim() } : {}),
        ...(opts?.includeFiles === true ? { includeFiles: true } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
}

export const asksApi = {
  answer: (askId: string, answers: AskAnswers, expectedStateSeq?: number) =>
    coreRpc.call('asks.answer', {
      id: askId,
      answers,
      ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}),
    }),
  cancel: (askId: string) => coreRpc.call('asks.cancel', { id: askId }),
}

// ---------------------------------------------------------------------------
// Profiles / Providers / Credentials / Models / Skills
// ---------------------------------------------------------------------------

export type ModelDescriptor = HostModelEntry

export interface ModelCatalogDefaults {
  defaultModel?: string
  defaultThinkingLevel?: string
  modelThinkingLevels?: Record<string, string>
  defaultCompactionModel?: string
  defaultCompactionThinkingLevel?: string
  modelTiers?: ModelTierCatalogEntry[]
}

export interface ModelCatalogInfo extends ModelCatalogDefaults {
  models: ModelDescriptor[]
}

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

export function normalizeModelCatalogInfo(raw: unknown): ModelCatalogInfo {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray((raw as { models?: unknown }).models)) {
    throw new Error('Invalid model catalog format')
  }
  const body = raw as Record<string, unknown> & { models: unknown[] }
  const modelThinkingLevels: Record<string, string> = {}
  if (body.modelThinkingLevels && typeof body.modelThinkingLevels === 'object' && !Array.isArray(body.modelThinkingLevels)) {
    for (const [key, level] of Object.entries(body.modelThinkingLevels as Record<string, unknown>)) {
      if (typeof level === 'string' && level !== '') modelThinkingLevels[key] = level
    }
  }
  const levelsRaw =
    body.thinkingLevels && typeof body.thinkingLevels === 'object' && !Array.isArray(body.thinkingLevels)
      ? (body.thinkingLevels as Record<string, unknown>)
      : {}
  const models = body.models.map((item): ModelDescriptor => {
    if (item === null || typeof item !== 'object') throw new Error('Invalid model catalog entry format')
    const entry = item as Partial<ModelCatalogEntry>
    if (typeof entry.provider !== 'string' || typeof entry.modelId !== 'string' || typeof entry.available !== 'boolean') {
      throw new Error('Invalid model catalog entry format')
    }
    if (
      entry.contextWindow !== undefined &&
      (typeof entry.contextWindow !== 'number' || !Number.isFinite(entry.contextWindow) || entry.contextWindow <= 0)
    ) {
      throw new Error('Invalid model catalog entry format')
    }
    const id = `${entry.provider}/${entry.modelId}`
    const levels = levelsRaw[id]
    const executionMode =
      entry.executionMode === 'agent_turn' || entry.executionMode === 'llm'
        ? entry.executionMode
        : undefined
    const defaultNodeId = nonEmptyStr(entry.defaultNodeId)
    const defaultCwd = nonEmptyStr(entry.defaultCwd)
    return {
      id,
      provider: entry.provider,
      modelId: entry.modelId,
      available: entry.available,
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(executionMode !== undefined ? { executionMode } : {}),
      ...(defaultNodeId !== undefined ? { defaultNodeId } : {}),
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      thinkingLevels:
        Array.isArray(levels) && levels.every((l) => typeof l === 'string') && levels.length > 0
          ? (levels as string[])
          : ['off'],
    }
  })
  const modelTiers: ModelTierCatalogEntry[] = []
  if (Array.isArray(body.modelTiers)) {
    for (const item of body.modelTiers) {
      if (item === null || typeof item !== 'object') throw new Error('Invalid model tier entry format')
      const entry = item as Partial<ModelTierCatalogEntry>
      if (!nonEmptyStr(entry.id) || !nonEmptyStr(entry.model) || typeof entry.available !== 'boolean') {
        throw new Error('Invalid model tier entry format')
      }
      const tierExecutionMode =
        entry.executionMode === 'agent_turn' || entry.executionMode === 'llm'
          ? entry.executionMode
          : undefined
      const tierDefaultNodeId = nonEmptyStr(entry.defaultNodeId)
      const tierDefaultCwd = nonEmptyStr(entry.defaultCwd)
      modelTiers.push({
        id: entry.id!,
        model: entry.model!,
        available: entry.available,
        ...(entry.disabled === true ? { disabled: true } : {}),
        ...(nonEmptyStr(entry.thinkingLevel) ? { thinkingLevel: entry.thinkingLevel } : {}),
        ...(nonEmptyStr(entry.description) ? { description: entry.description } : {}),
        ...(tierExecutionMode !== undefined ? { executionMode: tierExecutionMode } : {}),
        ...(tierDefaultNodeId !== undefined ? { defaultNodeId: tierDefaultNodeId } : {}),
        ...(tierDefaultCwd !== undefined ? { defaultCwd: tierDefaultCwd } : {}),
        ...(Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.every((l) => typeof l === 'string')
          ? { thinkingLevels: entry.thinkingLevels }
          : {}),
      })
    }
  }
  const defaultModel = nonEmptyStr(body.defaultModel)
  const defaultThinkingLevel = nonEmptyStr(body.defaultThinkingLevel)
  const defaultCompactionModel = nonEmptyStr(body.defaultCompactionModel)
  const defaultCompactionThinkingLevel = nonEmptyStr(body.defaultCompactionThinkingLevel)
  return {
    models,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
    ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels } : {}),
    ...(defaultCompactionModel !== undefined ? { defaultCompactionModel } : {}),
    ...(defaultCompactionThinkingLevel !== undefined ? { defaultCompactionThinkingLevel } : {}),
    ...(modelTiers.length > 0 ? { modelTiers } : {}),
  }
}

export const assetsApi = {
  listProfiles: (opts?: { signal?: AbortSignal }) => coreRpc.call('profiles.list', undefined, opts),
  getProfile: (id: string, opts?: { signal?: AbortSignal }) => coreRpc.call('profiles.get', { id }, opts),
  createProfile: (profile: Profile) =>
    coreRpc.call('profiles.create', profile as CoreRpcInput<'profiles.create'>),
  updateProfile: (id: string, profile: Omit<Profile, 'id'> & { id?: string }) =>
    coreRpc.call('profiles.update', { profileId: id, ...profile } as CoreRpcInput<'profiles.update'>),
  deleteProfile: (id: string) => coreRpc.call('profiles.delete', { id }),

  listTemplates: (opts?: { signal?: AbortSignal }) => coreRpc.call('templates.list', undefined, opts),
  saveTemplate: (id: string, template: Omit<PromptTemplate, 'id'> & { id?: string }) =>
    coreRpc.call('templates.save', { ...template, id } as CoreRpcInput<'templates.save'>),
  deleteTemplate: (id: string) => coreRpc.call('templates.delete', { id }),

  listProviders: (opts?: { signal?: AbortSignal }) => coreRpc.call('providers.list', undefined, opts),
  saveProviders: (providers: ProviderConfig[]) => coreRpc.call('providers.set', { providers }),

  listCredentials: (opts?: { signal?: AbortSignal }) => coreRpc.call('credentials.list', undefined, opts),
  setCredential: (id: string, value: string) => coreRpc.call('credentials.set', { id, value }),
  deleteCredential: (id: string) => coreRpc.call('credentials.delete', { id }),

  listModels: async (opts?: { signal?: AbortSignal }) =>
    normalizeModelCatalogInfo(await coreRpc.call('models.list', undefined, opts)),
  setDefaultModel: (
    model?: string,
    thinkingLevel?: string,
    compactionModel?: string,
    compactionThinkingLevel?: string,
    modelThinking?: { model: string; level: string },
    modelThinkingLevels?: Record<string, string>,
  ) =>
    coreRpc.call('models.default', {
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(compactionModel !== undefined ? { compactionModel } : {}),
      ...(compactionThinkingLevel !== undefined ? { compactionThinkingLevel } : {}),
      ...(modelThinking !== undefined ? { modelThinking: modelThinking.model, modelThinkingLevel: modelThinking.level } : {}),
      ...(modelThinkingLevels !== undefined ? { modelThinkingLevels } : {}),
    }) as Promise<{
      ok: boolean
      defaultModel: string
      defaultThinkingLevel: string
      modelThinkingLevels: Record<string, string>
      defaultCompactionModel?: string
      defaultCompactionThinkingLevel?: string
    }>,
  listModelProviders: (opts?: { signal?: AbortSignal }) => coreRpc.call('models.providers', undefined, opts),
  refreshModels: (providers?: string[], opts?: { force?: boolean }) =>
    coreRpc.call('models.refresh', {
      ...(providers && providers.length > 0 ? { providers } : {}),
      ...(opts?.force !== undefined ? { force: opts.force } : {}),
    }),
  setModelFilter: async (body: SetModelFilterBody): Promise<{ ok: boolean; catalog: ModelCatalogInfo }> => {
    const res = (await coreRpc.call('models.filter', body)) as { ok: boolean; catalog: unknown }
    if (res === null || typeof res !== 'object' || Array.isArray(res) || typeof res.ok !== 'boolean') {
      throw new Error('Invalid model filter response')
    }
    return { ok: res.ok, catalog: normalizeModelCatalogInfo(res.catalog) }
  },

  listSkills: (opts?: { signal?: AbortSignal }) => coreRpc.call('skills.list', undefined, opts),
  listSkillKits: (scope?: { nodeId?: string; cwd?: string }, opts?: { signal?: AbortSignal }) =>
    coreRpc.call(
      'skills.kits_status',
      {
        ...(nonEmptyStr(scope?.nodeId) ? { nodeId: scope!.nodeId } : {}),
        ...(nonEmptyStr(scope?.cwd) ? { cwd: scope!.cwd } : {}),
      },
      opts,
    ) as Promise<unknown>,
  getScopedSkillCatalog: (scope: { nodeId: string; cwd?: string }, opts?: { signal?: AbortSignal }) =>
    coreRpc.call(
      'skills.catalog',
      { nodeId: scope.nodeId, ...(nonEmptyStr(scope.cwd) ? { cwd: scope.cwd } : {}) },
      opts,
    ),
  readSkill: (id: string, path?: string, opts?: { nodeId?: string; cwd?: string; signal?: AbortSignal }) =>
    coreRpc.call(
      'skills.read',
      {
        id,
        ...(nonEmptyStr(path) ? { path } : {}),
        ...(nonEmptyStr(opts?.nodeId) ? { nodeId: opts!.nodeId } : {}),
        ...(nonEmptyStr(opts?.cwd) ? { cwd: opts!.cwd } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
}

// ---------------------------------------------------------------------------
// Plugins / Actions / Public Docs / Omnibox
// ---------------------------------------------------------------------------

export interface PluginConfigResponse {
  values: Record<string, unknown>
  schema: Record<string, PluginConfigFieldSchema>
  sources?: Record<string, PluginConfigFieldSource>
}

export const pluginsApi = {
  list: (opts?: { signal?: AbortSignal }) => coreRpc.call('plugins.list', undefined, opts),
  enable: (id: string) => coreRpc.call('plugins.enable', { id }),
  disable: (id: string, opts?: { force?: boolean }) =>
    coreRpc.call('plugins.disable', { id, ...(opts?.force === true ? { force: true } : {}) }),
  getConfig: (id: string, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('plugins.config_get', { id }, opts) as Promise<PluginConfigResponse>,
  setConfig: (id: string, values: Record<string, unknown>) =>
    coreRpc.call('plugins.config_set', { id, values: values as CoreRpcInput<'plugins.config_set'>['values'] }),
  install: (source: string, enable?: boolean) =>
    coreRpc.call('plugins.install', { source, ...(enable ? { enable: true } : {}) }),
  update: (id: string, opts?: { source?: string }) =>
    coreRpc.call('plugins.update', { id, ...(opts?.source !== undefined ? { source: opts.source } : {}) }),
  remove: (id: string) => coreRpc.call('plugins.remove', { id }),
  getPublicDoc: (pluginId: string, name: string, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('plugins.doc', { pluginId, name }, opts) as Promise<PublicPluginDoc>,
  getPublicSessionDoc: (pluginId: string, name: string, conversationId: number, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('plugins.doc', { pluginId, name, conversationId }, opts) as Promise<PublicPluginSessionDoc>,
  listActions: (opts?: { signal?: AbortSignal }) =>
    coreRpc.request<ActionManifest[]>('GET', '/api/actions', undefined, opts),
  configCatalog: (opts?: { signal?: AbortSignal }) => coreRpc.call('plugins.config_catalog', undefined, opts),
  invokeAction: <T = unknown>(pluginId: string, actionId: string, input: unknown, conversationId?: number) =>
    coreRpc.invokeAction<T>(pluginId, actionId, input, conversationId),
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
  const surfaceKind = typeof surface === 'string' ? surface : obj?.kind
  const pluginId = nonEmptyStr(overrides?.pluginId ?? obj?.pluginId)
  const screenId = nonEmptyStr(overrides?.screenId ?? obj?.screenId)
  const profileId = nonEmptyStr(overrides?.profileId ?? obj?.profileId)
  const entityId = nonEmptyStr(overrides?.entityId ?? obj?.entityId)
  const rawParams = overrides?.surfaceParams ?? obj?.params
  const serializedParams =
    typeof rawParams === 'string'
      ? rawParams.trim()
      : rawParams !== undefined && Object.keys(rawParams).length > 0
        ? JSON.stringify(rawParams)
        : ''
  return {
    ...(surfaceKind !== undefined ? { surface: surfaceKind } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(screenId !== undefined ? { screenId } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(entityId !== undefined ? { entityId } : {}),
    ...(serializedParams !== '' ? { surfaceParams: serializedParams } : {}),
  }
}

export const omniboxApi = {
  search: (q: string, opts?: OmniboxSearchOptions) => {
    const conversationId =
      opts?.conversationId ?? (typeof opts?.surface === 'object' ? opts.surface.conversationId : undefined)
    return coreRpc.call(
      'omnibox.search',
      {
        q,
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.locale !== undefined ? { locale: opts.locale } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...flattenOmniboxSurface(opts?.surface, opts),
        ...(opts?.contextOnly === true ? { contextOnly: true } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    )
  },
  suggest: (surface: OmniboxSurfaceContext, opts?: OmniboxSuggestOptions) => {
    const conversationId = opts?.conversationId ?? surface.conversationId
    return coreRpc.call(
      'omnibox.suggest',
      {
        ...flattenOmniboxSurface(surface),
        surface: surface.kind,
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.locale !== undefined ? { locale: opts.locale } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    )
  },
}

export const preferencesApi = {
  getUi: (opts?: { signal?: AbortSignal }) => coreRpc.call('preferences.ui_get', undefined, opts),
  updateUi: (prefs: UiPreferences) => coreRpc.call('preferences.ui_update', prefs),
}
