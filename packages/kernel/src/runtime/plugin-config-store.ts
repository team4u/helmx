/**
 * `HelmxPluginConfigStore`: persistent configuration bridge for `PluginHost`
 * (non-secret fields -> `config.json` `plugins.<id>`, secrets -> `credentials.json` `pluginSecrets`,
 * enablement -> `config.json` `pluginEnabled`).
 */
import { HelmxError, isJsonObject, validatePluginConfigFieldValue, type PluginConfigFieldSchema } from '@helmx/protocol'
import type { ConfigStorePort, PluginSecretStore } from '../platform-ports.js'
import type { PluginConfigStore } from '../plugins/index.js'

const cloneBucket = (bucket: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(bucket).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]))

const invalid = (pluginId: string, message: string): HelmxError =>
  new HelmxError('validation_error', `Plugin '${pluginId}' config validation failed: ${message}`, 400, { pluginId })

const corrupt = (field: string, detail: string): HelmxError =>
  new HelmxError('config_corrupt', `config.json field '${field}' has invalid structure (${detail}); write rejected`, 500)

export class HelmxPluginConfigStore implements PluginConfigStore {
  private readonly configService: ConfigStorePort
  private readonly secrets: PluginSecretStore
  private readonly mirror = {
    plain: new Map<string, Record<string, unknown>>(),
    secrets: new Map<string, Record<string, string>>(),
    enabled: new Map<string, boolean>(),
  }
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(options: { config: ConfigStorePort; secrets: PluginSecretStore }) {
    this.configService = options.config
    this.secrets = options.secrets
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const task = this.writeChain.then(op)
    this.writeChain = task.catch(() => undefined)
    return task
  }

  async load(): Promise<void> {
    const cfg = await this.configService.get()
    const plugins = cfg['plugins']
    if (plugins !== undefined) {
      if (!isJsonObject(plugins)) throw new HelmxError('config_corrupt', 'config.json field "plugins" has invalid structure (expected object)', 500)
      for (const [id, value] of Object.entries(plugins)) if (isJsonObject(value)) this.mirror.plain.set(id, cloneBucket(value))
    }
    const pluginEnabled = cfg['pluginEnabled']
    if (pluginEnabled !== undefined) {
      if (!isJsonObject(pluginEnabled)) {
        throw new HelmxError('config_corrupt', 'config.json field "pluginEnabled" has invalid structure (expected pluginId -> boolean object)', 500)
      }
      for (const [id, value] of Object.entries(pluginEnabled)) {
        if (typeof value !== 'boolean') throw new HelmxError('config_corrupt', `config.json pluginEnabled.${id} must be a boolean (got ${typeof value})`, 500)
        this.mirror.enabled.set(id, value)
      }
    }
    for (const [id, secrets] of Object.entries(await this.secrets.listPluginSecrets())) this.mirror.secrets.set(id, { ...secrets })
  }

  get(pluginId: string): Record<string, unknown> {
    const plain = this.mirror.plain.get(pluginId)
    return { ...(plain !== undefined ? cloneBucket(plain) : {}), ...(this.mirror.secrets.get(pluginId) ?? {}) }
  }

  set(pluginId: string, value: Record<string, unknown>, schema: Record<string, PluginConfigFieldSchema>): Promise<void> {
    return this.enqueue(() => this.apply(pluginId, value, schema))
  }

  private async apply(pluginId: string, value: Record<string, unknown>, schema: Record<string, PluginConfigFieldSchema>): Promise<void> {
    if (!isJsonObject(value)) throw invalid(pluginId, 'config value must be an object')
    const nextPlain = cloneBucket(this.mirror.plain.get(pluginId) ?? {})
    const nextSecrets: Record<string, string> = { ...(this.mirror.secrets.get(pluginId) ?? {}) }
    const writePlain: Record<string, unknown> = {}
    const removePlain: string[] = []
    const removeSecrets: string[] = []

    for (const [key, fieldValue] of Object.entries(value)) {
      const field = schema[key]
      if (field === undefined) throw invalid(pluginId, `unknown config field '${key}' (not declared in configSchema)`)
      if (fieldValue === null) {
        if (field.secret === true) { delete nextSecrets[key]; removeSecrets.push(key) }
        else { delete nextPlain[key]; removePlain.push(key) }
        continue
      }
      const reason = validatePluginConfigFieldValue(field, fieldValue)
      if (reason !== undefined) throw invalid(pluginId, `field '${key}' ${reason}`)
      if (field.secret === true) {
        nextSecrets[key] = fieldValue as string
      } else {
        const cloned = Array.isArray(fieldValue) ? [...(fieldValue as string[])] : fieldValue
        nextPlain[key] = cloned
        writePlain[key] = cloned
      }
    }

    for (const [key, field] of Object.entries(schema)) {
      if (field.required !== true || field.default !== undefined) continue
      const stored = field.secret === true ? nextSecrets[key] : nextPlain[key]
      const empty = field.secret === true
        ? typeof stored !== 'string' || stored.length === 0
        : field.type === 'string[]'
          ? !Array.isArray(stored) || stored.length === 0
          : stored === undefined || stored === null || stored === ''
      if (empty) throw invalid(pluginId, `missing required field '${key}'`)
    }

    if (Object.keys(writePlain).length > 0 || removePlain.length > 0) {
      const committed = await this.configService.updateBy((current) => {
        const plugins = current['plugins']
        if (plugins !== undefined && !isJsonObject(plugins)) throw corrupt('plugins', `expected object, got ${typeof plugins}`)
        const merged = isJsonObject(plugins) ? plugins : {}
        const bucket = { ...(isJsonObject(merged[pluginId]) ? (merged[pluginId] as Record<string, unknown>) : {}), ...writePlain }
        for (const key of removePlain) delete bucket[key]
        if (Object.keys(bucket).length === 0) delete merged[pluginId]
        else merged[pluginId] = bucket
        return { ...current, plugins: merged }
      })
      const committedBucket = (committed['plugins'] as Record<string, unknown> | undefined)?.[pluginId]
      if (isJsonObject(committedBucket)) this.mirror.plain.set(pluginId, cloneBucket(committedBucket))
      else this.mirror.plain.delete(pluginId)
    }
    for (const [key, secret] of Object.entries(value)) {
      if (secret !== null && schema[key]?.secret === true && typeof secret === 'string') {
        await this.secrets.setPluginSecret(pluginId, key, secret)
        this.mirror.secrets.set(pluginId, { ...(this.mirror.secrets.get(pluginId) ?? {}), [key]: secret })
      }
    }
    for (const key of removeSecrets) {
      await this.secrets.deletePluginSecret(pluginId, key)
      const { [key]: _removed, ...rest } = this.mirror.secrets.get(pluginId) ?? {}
      if (Object.keys(rest).length === 0) this.mirror.secrets.delete(pluginId)
      else this.mirror.secrets.set(pluginId, rest)
    }
  }

  getEnabled(pluginId: string): boolean | undefined { return this.mirror.enabled.get(pluginId) }

  async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') {
      throw new HelmxError('validation_error', `Plugin '${pluginId}' enabled state must be a boolean (got ${typeof enabled})`, 400, { pluginId })
    }
    return this.enqueue(async () => {
      await this.configService.updateBy((current) => {
        const existing = current['pluginEnabled']
        if (existing !== undefined && !isJsonObject(existing)) throw corrupt('pluginEnabled', `expected pluginId -> boolean object, got ${typeof existing}`)
        if (isJsonObject(existing)) {
          for (const [id, v] of Object.entries(existing)) if (typeof v !== 'boolean') throw corrupt('pluginEnabled', `'${id}' must be a boolean (got ${typeof v})`)
        }
        return { ...current, pluginEnabled: { ...(isJsonObject(existing) ? existing : {}), [pluginId]: enabled } }
      })
      this.mirror.enabled.set(pluginId, enabled)
    })
  }
}
