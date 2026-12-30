/**
 * builtin:magpie: Magpie gateway integration plugin (dynamic model catalog and live quotas).
 */
import {
  COMPOSER_STATUS_SLOT, HelmxError, MODEL_PROVIDER_DETAIL_SECTION_SLOT, SCHEMA_PRIMITIVES, s,
  type HelmxPluginContext, type Infer, type Schema, type PluginDefinition, type TurnSettledPayload,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { ensureCompanionSkill } from './companion-skill.js'
import { canAccess, fixedResource } from './resource-access.js'
import { errorMessageOf } from './shared-helpers.js'
import { servedByRoot, toPiModels, type PiMagpieModel } from './magpie/catalog.js'
import {
  DEFAULT_MAGPIE_REFRESH_INTERVAL_SEC, DEFAULT_MAGPIE_ROOT, DEFAULT_MAGPIE_SHOW_QUOTA_STATUS,
  MAGPIE_PLUGIN_ID, MAGPIE_PROVIDER_ID, MAGPIE_QUOTA_SCOPES, MAGPIE_STATUS_DOC, MAX_MAGPIE_REFRESH_INTERVAL_SEC,
  sameGateway, type MagpieGatewayRef, type MagpiePluginConfig, type MagpieStatusDoc,
} from './magpie/contracts.js'
import { fetchCatalog, fetchQuotas, gatewayGuard, resolveGateway } from './magpie/gateway.js'
import { directProviderOf, matchModelQuotas, quotaRows } from './magpie/quota.js'
import { createMagpieProvider } from './magpie/provider.js'

export const MAGPIE_SKILL_ID = 'magpie' as const
export { MAGPIE_PLUGIN_ID }

const gatewayRead = fixedResource(MAGPIE_PLUGIN_ID, 'gateway', 'read')
const gatewayManage = fixedResource(MAGPIE_PLUGIN_ID, 'gateway', 'manage')
const QUOTAS_SCHEMA: Schema<object[]> = s.array(s.anyObject({ additionalProperties: true }))
const STATUS_OUTPUT_SCHEMA = s.object({
  gatewayUrl: s.string(), configuredRoot: s.boolean(), local: s.boolean(), reachable: s.boolean(),
  modelCount: s.number(), lastRefreshedAt: s.optional(s.number()), lastError: s.optional(s.string()),
  quotasRefreshedAt: s.optional(s.number()), quotasUpdatedAt: s.optional(s.number()), quotasError: s.optional(s.string()),
  summaryText: s.string(), modelOwners: s.record(s.string()), modelQuotaProviders: s.record(s.array(s.string())),
  quotas: QUOTAS_SCHEMA, diagnostics: s.array(s.string()),
})
const REFRESH_INPUT_SCHEMA = s.object({
  onlyIfChanged: s.optional(s.boolean({
    description: 'Skip rewriting the persisted catalog and broadcasting models.changed when /v1/models is unchanged (used by periodic foreground polling)',
  })),
})
const REFRESH_OUTPUT_SCHEMA = s.object({
  refreshed: s.boolean(), modelCount: s.number(), reachable: s.boolean(), lastError: s.optional(s.string()),
})
const QUOTA_INPUT_SCHEMA = s.object({ model: s.optional(s.string({ description: 'Find quotas associated with the model or its gateway (optional)' })) })
const QUOTA_OUTPUT_SCHEMA = s.object({
  quotas: QUOTAS_SCHEMA, local: s.boolean(), note: s.optional(s.string()),
  scope: s.optional(s.enum(MAGPIE_QUOTA_SCOPES)), gateway: s.optional(s.string()),
})

const emptyStatus = (gatewayUrl: string): MagpieStatusDoc => ({
  gatewayUrl, configuredRoot: false, local: true, reachable: false, modelCount: 0,
  summaryText: 'Magpie · not connected', modelOwners: {}, modelQuotaProviders: {}, quotas: [], diagnostics: [],
})

const sanitizeErrorText = (error: unknown, redact?: (text: string) => string): string => {
  const stripped = errorMessageOf(error).replace(/Bearer\s+\S+/g, 'Bearer ***')
  return (redact ? redact(stripped) : stripped).slice(0, 300)
}

function modelQuotaCatalog(models: readonly PiMagpieModel[]): Pick<MagpieStatusDoc, 'modelOwners' | 'modelQuotaProviders'> {
  const modelOwners = new Map<string, string>()
  const modelQuotaProviders = new Map<string, string[]>()
  for (const m of models) {
    const owner = m.magpieOwnedBy?.trim() || directProviderOf(m.id)
    if (owner) modelOwners.set(m.id, owner)
    if (m.magpieQuotaProviders !== undefined) modelQuotaProviders.set(m.id, m.magpieQuotaProviders)
  }
  return { modelOwners: Object.fromEntries(modelOwners), modelQuotaProviders: Object.fromEntries(modelQuotaProviders) }
}

const catalogFingerprint = (models: readonly PiMagpieModel[]): string =>
  JSON.stringify([...models].sort((a, b) => a.id.localeCompare(b.id)).map((m) => ({
    id: m.id, name: m.name, api: m.api, baseUrl: m.baseUrl, reasoning: m.reasoning, input: m.input,
    contextWindow: m.contextWindow, maxTokens: m.maxTokens, magpieOwnedBy: m.magpieOwnedBy,
    magpieQuotaProviders: m.magpieQuotaProviders,
    helmxContextWindowKnown: m.helmxContextWindowKnown, thinkingLevelMap: m.thinkingLevelMap,
    compat: 'compat' in m ? m.compat : undefined,
  })))

const statusContentEqual = (a: MagpieStatusDoc, b: MagpieStatusDoc): boolean => {
  const norm = ({ lastRefreshedAt: _1, quotasRefreshedAt: _2, quotasUpdatedAt: _3, quotas, ...rest }: MagpieStatusDoc) => ({
    ...rest, quotas: quotas.map(({ resetText: _r, ...q }) => q),
  })
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b))
}

const gatewayUnreachableError = (action: string, snapshot: MagpieGatewayRef, message: string, withConfiguredRoot = true): HelmxError =>
  new HelmxError('magpie_gateway_unreachable', `Magpie gateway ${snapshot.root} ${action} failed: ${message}`, 502, {
    gatewayUrl: snapshot.root, ...(withConfiguredRoot ? { configuredRoot: snapshot.configuredRoot } : {}),
  })

const summaryTextOf = (reachable: boolean, modelCount: number): string =>
  reachable ? `Magpie · ${modelCount} models` : 'Magpie · not connected'

function registerMagpieRuntime(ctx: HelmxPluginContext, fetchImpl: typeof fetch) {
  const gateway = (): MagpieGatewayRef => {
    const raw = ctx.getConfig() as Partial<MagpiePluginConfig>
    return resolveGateway({
      gatewayUrl: typeof raw.gatewayUrl === 'string' ? raw.gatewayUrl : undefined,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : undefined,
    })
  }
  const redactText = (text: string): string => ctx.host.redact(text)
  const sanitizeError = (error: unknown): string => sanitizeErrorText(error, redactText)
  const status = ctx.doc<MagpieStatusDoc>(MAGPIE_STATUS_DOC, emptyStatus(DEFAULT_MAGPIE_ROOT), { durable: false })
  const meta = ctx.doc('meta', { rev: 0 }, { public: true, durable: false })
  const publishStatus = (doc: MagpieStatusDoc) => {
    status.set(doc)
    meta.update(({ rev }) => ({ rev: rev + 1 }))
  }
  const checkRead = () => ctx.host.assertResourceAccess(gatewayRead.resolve(), 'read')
  const checkRefresh = () => ctx.host.assertResourceAccess(gatewayManage.resolve(), 'manage')

  // All background reads from one enable cycle expire together, including late startup callbacks.
  let lifetime = new AbortController()
  const { isCurrentGateway, assertCurrentGateway } = gatewayGuard(gateway)
  const modelsForSnapshot = (snapshot: MagpieGatewayRef): PiMagpieModel[] =>
    handle.models().filter((m) => servedByRoot(m, snapshot.root))

  const refreshModels = () => ctx.host.refreshModels({ providers: [MAGPIE_PROVIDER_ID], allowNetwork: true, force: true })
  const writeStatus = (
    snapshot: MagpieGatewayRef, patch: Partial<MagpieStatusDoc>,
    options?: { clearLastError?: boolean; clearQuotasError?: boolean; skipIfUnchanged?: boolean },
  ): void => {
    if (lifetime.signal.aborted) return
    let cur: MagpieGatewayRef
    try { cur = gateway() } catch { return }
    if (!sameGateway(snapshot, cur)) return
    const prev = status.get()
    const sameRoot = prev.gatewayUrl === snapshot.root
    const base = sameRoot ? { ...prev } : emptyStatus(cur.root)
    if (options?.clearLastError) delete base.lastError
    if (options?.clearQuotasError) delete base.quotasError
    const next: MagpieStatusDoc = { ...base, ...patch, gatewayUrl: cur.root, configuredRoot: cur.configuredRoot, local: cur.local }
    if (options?.skipIfUnchanged && sameRoot && (prev.quotasRefreshedAt !== undefined || next.quotasRefreshedAt === undefined) && statusContentEqual(prev, next)) return
    publishStatus(next)
  }

  const publishCatalogStatus = (
    snapshot: MagpieGatewayRef, reachable: boolean, error?: unknown,
    options?: { clearLastError?: boolean; skipIfUnchanged?: boolean },
  ): void => {
    if (lifetime.signal.aborted) return
    const currentModels = modelsForSnapshot(snapshot)
    const common = {
      reachable, modelCount: currentModels.length, ...modelQuotaCatalog(currentModels),
      summaryText: summaryTextOf(reachable, currentModels.length),
    }
    writeStatus(
      snapshot,
      reachable ? { ...common, lastRefreshedAt: Date.now() } : { ...common, ...(error !== undefined ? { lastError: sanitizeError(error) } : {}) },
      { clearLastError: reachable || options?.clearLastError, skipIfUnchanged: options?.skipIfUnchanged },
    )
  }

  const handle = createMagpieProvider({
    gateway, fetchImpl, checkRefresh,
    onCatalogChange: (change) =>
      publishCatalogStatus(change.gateway, change.ok, change.ok || change.idle ? undefined : change.error, { clearLastError: change.idle === true }),
  })
  ctx.provider(handle.provider)

  async function fetchAndPublishQuotas(
    snapshot: MagpieGatewayRef,
    options: { kept: boolean; throwOnError?: boolean; preserveQuotasOnError?: boolean; skipIfUnchanged?: boolean },
    check: () => void,
  ) {
    if (lifetime.signal.aborted || (!options.throwOnError && !isCurrentGateway(snapshot))) return []
    check()
    const { signal } = lifetime
    const prev = status.get()
    const sameRoot = prev.gatewayUrl === snapshot.root
    const diagnostics = options.throwOnError && sameRoot ? prev.diagnostics.filter((item) => !item.startsWith('quotas unavailable:')) : []
    let quotas: MagpieStatusDoc['quotas']
    let quotaErr: string | undefined
    try {
      const entries = await fetchQuotas(snapshot.root, snapshot.token, signal, fetchImpl, { kept: options.kept })
      quotas = quotaRows(entries, Date.now(), redactText)
    } catch (error) {
      if (!signal.aborted) check()
      quotaErr = sanitizeError(error)
      if (options.throwOnError) {
        if (!signal.aborted) writeStatus(snapshot, { quotasError: quotaErr })
        throw gatewayUnreachableError('quota read', snapshot, quotaErr, false)
      }
      quotas = options.preserveQuotasOnError && sameRoot ? prev.quotas : []
      diagnostics.push(`quotas unavailable: ${quotaErr}`)
    }
    if (signal.aborted || !isCurrentGateway(snapshot)) return quotas
    check()
    const quotaOk = quotaErr === undefined
    const now = Date.now()
    writeStatus(snapshot, {
      quotas, diagnostics, ...modelQuotaCatalog(modelsForSnapshot(snapshot)),
      ...(quotaOk ? { quotasUpdatedAt: now } : {}),
      ...(quotaOk && !options.kept ? { quotasRefreshedAt: now } : {}),
      ...(quotaErr !== undefined ? { quotasError: quotaErr } : {}),
    }, { clearQuotasError: quotaOk, skipIfUnchanged: options.skipIfUnchanged })
    return quotas
  }

  ctx.service({
    id: 'magpie-gateway',
    async start() {
      if (lifetime.signal.aborted) lifetime = new AbortController()
      const { signal } = lifetime
      await ensureCompanionSkill(ctx, MAGPIE_SKILL_ID)
      if (signal.aborted) return
      const initial = gateway()
      const cached = modelsForSnapshot(initial)
      publishStatus({
        ...emptyStatus(initial.root), configuredRoot: initial.configuredRoot, local: initial.local,
        modelCount: cached.length, ...modelQuotaCatalog(cached), summaryText: summaryTextOf(false, cached.length),
      })
      void (async () => {
        try {
          if (signal.aborted) return
          if (!canAccess(checkRefresh)) return
          const snap = gateway()
          const result = await refreshModels()
          if (signal.aborted || !isCurrentGateway(snap) || !canAccess(checkRefresh)) return
          if (result.errors['magpie'] !== undefined) { publishCatalogStatus(snap, false, result.errors['magpie']); return }
          if (handle.lastIdleError()?.root === snap.root) { publishCatalogStatus(snap, false, undefined, { clearLastError: true }); return }
          publishCatalogStatus(snap, true)
          if (!signal.aborted && isCurrentGateway(snap)) {
            await fetchAndPublishQuotas(snap, { kept: true }, checkRefresh)
          }
        } catch (error) {
          if (!signal.aborted) {
            try { checkRefresh(); publishCatalogStatus(gateway(), false, error) } catch { /* surfaced on explicit actions */ }
          }
        }
      })()
    },
    async stop() {
      lifetime.abort(new Error('magpie plugin stopping'))
    },
  })

  ctx.hook.onTurnSettled((payload: TurnSettledPayload) => {
    if (lifetime.signal.aborted || !payload.conversation.model.startsWith(`${MAGPIE_PROVIDER_ID}/`)) return
    let snapshot: MagpieGatewayRef
    try { snapshot = gateway() } catch { return }
    const { signal } = lifetime
    const delegation = ctx.host.captureDelegation()
    const check = () => ctx.host.assertResourceAccess(gatewayRead.resolve(), 'read', payload.conversation.id, delegation)
    if (!canAccess(check)) return
    void ctx.host.withDelegation(delegation, () => fetchAndPublishQuotas(snapshot, { kept: true, skipIfUnchanged: true }, check))
      .catch(error => {
        if (signal.aborted || (error instanceof HelmxError && error.code === 'resource_forbidden')) return
        ctx.host.emitEvent('notification', { level: 'warning', title: 'Magpie status read failed' })
      })
  })

  async function runCatalogRefresh(snapshot: MagpieGatewayRef) {
    checkRefresh()
    const result = await refreshModels()
    checkRefresh()
    assertCurrentGateway(snapshot)
    const idleError = handle.lastIdleError()
    const error = result.errors['magpie'] ?? (idleError?.root === snapshot.root ? idleError.error : undefined)
    publishCatalogStatus(snapshot, error === undefined, error)
    if (error !== undefined) throw gatewayUnreachableError('refresh', snapshot, sanitizeError(error))
  }

  ctx.action({
    resource: gatewayRead, exposeToPrompt: false, id: 'status', description: 'Magpie gateway status snapshot (reachability, model count, quotas)',
    idempotent: true, inputSchema: SCHEMA_PRIMITIVES.emptyObject, outputSchema: STATUS_OUTPUT_SCHEMA,
    handler: () => {
      checkRead()
      const snapshot = gateway()
      const doc = status.get()
      const gatewayStatus = { configuredRoot: snapshot.configuredRoot, local: snapshot.local }
      if (doc.gatewayUrl !== snapshot.root) return { ...emptyStatus(snapshot.root), ...gatewayStatus }
      const currentModels = modelsForSnapshot(snapshot)
      return { ...doc, ...gatewayStatus, modelCount: currentModels.length, ...modelQuotaCatalog(currentModels) }
    },
  })

  ctx.action<Infer<typeof REFRESH_INPUT_SCHEMA>, Infer<typeof REFRESH_OUTPUT_SCHEMA>>({
    resource: gatewayManage, exposeToPrompt: false, id: 'refresh', description: 'Force-refresh the Magpie model catalog and quota state (failures error explicitly)',
    inputSchema: REFRESH_INPUT_SCHEMA, outputSchema: REFRESH_OUTPUT_SCHEMA,
    handler: async (input) => {
      checkRefresh()
      const snapshot = gateway()
      if (input?.onlyIfChanged === true) {
        const { signal } = lifetime
        let entries
        try { entries = await fetchCatalog(snapshot.root, snapshot.token, signal, fetchImpl) } catch (error) {
          checkRefresh()
          assertCurrentGateway(snapshot)
          const message = sanitizeError(error)
          publishCatalogStatus(snapshot, false, message, { skipIfUnchanged: true })
          throw gatewayUnreachableError('refresh', snapshot, message)
        }
        checkRefresh()
        assertCurrentGateway(snapshot)
        const changed = !handle.synced(snapshot) || catalogFingerprint(toPiModels(entries, snapshot.root)) !== catalogFingerprint(modelsForSnapshot(snapshot))
        if (changed) { handle.primePrefetchedCatalog(snapshot, entries); await runCatalogRefresh(snapshot) }
        else publishCatalogStatus(snapshot, true, undefined, { skipIfUnchanged: true })
        assertCurrentGateway(snapshot)
        await fetchAndPublishQuotas(snapshot, { kept: false, preserveQuotasOnError: true, skipIfUnchanged: true }, checkRefresh)
      } else {
        await runCatalogRefresh(snapshot)
        await fetchAndPublishQuotas(snapshot, { kept: false }, checkRefresh)
      }
      checkRead()
      assertCurrentGateway(snapshot)
      return { refreshed: true, modelCount: status.get().modelCount, reachable: true }
    },
  })

  ctx.action<Infer<typeof QUOTA_INPUT_SCHEMA>, Infer<typeof QUOTA_OUTPUT_SCHEMA>>({
    resource: gatewayRead, exposeToPrompt: false, id: 'quota', description: 'Query Magpie quotas live (GET /v1/magpie/quotas)',
    idempotent: true, inputSchema: QUOTA_INPUT_SCHEMA, outputSchema: QUOTA_OUTPUT_SCHEMA,
    handler: async (input) => {
      checkRead()
      const snapshot = gateway()
      const rows = await fetchAndPublishQuotas(snapshot, { kept: false, throwOnError: true }, checkRead)
      checkRead()
      assertCurrentGateway(snapshot)
      const common = {
        local: snapshot.local,
        ...(snapshot.local ? {} : { note: 'non-local gateway: only quotas reported by that gateway itself are readable' }),
      }
      if (!input.model) return { ...common, quotas: rows }

      const model = input.model.trim()
      const bareModel = model.startsWith(`${MAGPIE_PROVIDER_ID}/`) ? model.slice(MAGPIE_PROVIDER_ID.length + 1) : model
      return { ...common, ...matchModelQuotas(bareModel, modelQuotaCatalog(modelsForSnapshot(snapshot)), rows) }
    },
  })
}

export function createMagpiePlugin(): PluginDefinition {
  const fetchImpl: typeof fetch = fetch
  return {
    id: MAGPIE_PLUGIN_ID,
    name: { en: 'Magpie Gateway', 'zh-CN': 'Magpie 网关' },
    description: {
      en: 'Magpie model gateway integration: dynamic model catalog and quotas, with silent refresh and a status panel.',
      'zh-CN': 'Magpie 模型网关集成：动态模型目录与配额，静默刷新与状态面板。',
    },
    icon: 'globe', version: '0.1.0',
    ...resolvePluginClientAssets(MAGPIE_PLUGIN_ID, 'magpie', 'magpie_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        gatewayUrl: s.optional(s.string({
          'x-helmx': {
            title: { en: 'Magpie gateway address', 'zh-CN': 'Magpie 网关地址' },
            description: { en: 'Defaults to the local http://127.0.0.1:3425 (you may set http://host:3425)', 'zh-CN': '缺省为本地 http://127.0.0.1:3425（可设 http://host:3425）' },
          },
        })),
        apiKey: s.optional(s.string({
          'x-helmx': {
            title: { en: 'Magpie API Key', 'zh-CN': 'Magpie API 密钥' },
            description: { en: 'Defaults to magpie on the local loopback; fill in the matching key for a remote gateway', 'zh-CN': '缺省使用本地回环上的 magpie；远端网关填写对应密钥' },
            secret: true,
          },
        })),
        showQuotaStatus: s.optional(s.boolean({
          default: DEFAULT_MAGPIE_SHOW_QUOTA_STATUS,
          'x-helmx': {
            title: { en: 'Show quota information', 'zh-CN': '显示配额信息' },
            description: {
              en: 'Display Magpie model quotas in the composer status bar and settings panel (enabled by default; disabling also pauses foreground quota polling)',
              'zh-CN': '在输入框状态栏与设置面板中展示 Magpie 配额信息（默认开启；关闭后同时停止前台配额轮询）',
            },
          },
        })),
        refreshIntervalSec: s.optional(s.integer({
          default: DEFAULT_MAGPIE_REFRESH_INTERVAL_SEC,
          minimum: 0,
          maximum: MAX_MAGPIE_REFRESH_INTERVAL_SEC,
          'x-helmx': {
            title: { en: 'Auto-refresh interval (seconds)', 'zh-CN': '自动刷新间隔（秒）' },
            description: {
              en: 'Interval to refresh Magpie models and quotas while a Magpie model is open in the foreground (0 disables auto-refresh; default 5 seconds)',
              'zh-CN': '前台使用 Magpie 模型时自动刷新模型目录与配额的间隔秒数（0 表示关闭自动刷新，默认 5 秒）',
            },
          },
        })),
      }))

      registerMagpieRuntime(ctx, fetchImpl)

      ctx.ui.slot({ id: 'magpie-composer-quota', target: COMPOSER_STATUS_SLOT, order: 20, client: { module: 'composer-quota.tsx', export: 'MagpieComposerQuotaStatus' } })
      ctx.ui.slot({ id: 'magpie-provider-detail', target: MODEL_PROVIDER_DETAIL_SECTION_SLOT, order: 20, client: { module: 'settings.tsx', export: 'MagpieProviderDetailSection' } })
      ctx.ui.command({
        id: 'magpie-refresh', title: { en: 'Refresh the Magpie model catalog', 'zh-CN': '刷新 Magpie 模型目录' },
        actionId: 'refresh', input: {},
        keywords: ['magpie', 'gateway', 'quota', 'models', 'refresh', '网关', '额度', '刷新'],
      })
    },
  }
}
