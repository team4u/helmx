/**
 * `HelmxPluginConfigStore`: persistent configuration bridge for `PluginHost`
 * (non-secret fields -> `config.json` `plugins.<id>`, secrets -> `credentials.json` `pluginSecrets`,
 * enablement -> `config.json` `pluginEnabled`).
 */
import {
  HelmxError, assertPluginConfigData, compileValidator, formatValidationIssues, isJsonObject, isPlainObject,
  ownValue, pluginConfigMetadata, pluginConfigProperties, resolvePluginConfig, schemaFormInputIssues, type JsonSchema,
} from '@helmx/protocol'
import type { ConfigStorePort, PluginSecretStore } from '../platform-ports.js'
import type { PluginConfigStore } from '../plugins/index.js'

const invalid = (pluginId: string, message: string, errors?: unknown): HelmxError =>
  new HelmxError('validation_error', `Plugin '${pluginId}' config validation failed: ${message}`, 400, { pluginId, ...(errors !== undefined ? { errors } : {}) })

const corrupt = (field: string, detail: string): HelmxError =>
  new HelmxError('config_corrupt', `config.json field '${field}' has invalid structure (${detail}); write rejected`, 500)

function joinBuckets(schema: JsonSchema, plain: Record<string, unknown>, secrets: Record<string, string>): Record<string, unknown> {
  const joined: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(pluginConfigProperties(schema) ?? {})) {
    const bucket = pluginConfigMetadata(field)?.secret === true ? secrets : plain
    if (Object.hasOwn(bucket, key)) joined[key] = bucket[key]
  }
  return joined
}

function patchObject(
  schema: JsonSchema,
  stored: Record<string, unknown>,
  patch: Record<string, unknown>,
  path: string,
  fail: (reason: string) => never,
): Record<string, unknown> {
  const properties = pluginConfigProperties(schema) ?? {}
  const next = { ...stored }
  for (const [key, value] of Object.entries(patch)) {
    const fieldPath = `${path}/${key}`
    if (!Object.hasOwn(properties, key)) fail(`unknown config field '${fieldPath}'`)
    const field = properties[key]!
    if (value === null) {
      delete next[key]
    } else if (pluginConfigProperties(field)) {
      if (!isPlainObject(value)) return fail(`field '${fieldPath}' must be an object patch`)
      const previous = ownValue(stored, key)
      const merged = patchObject(field, isPlainObject(previous) ? previous : {}, value, fieldPath, fail)
      if (Object.keys(merged).length > 0 || Object.keys(value).length === 0 || (isPlainObject(previous) && Object.keys(previous).length === 0)) {
        next[key] = merged
      } else {
        delete next[key]
      }
    } else {
      next[key] = structuredClone(value)
    }
  }
  return next
}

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
      for (const [id, value] of Object.entries(plugins)) {
        if (!isPlainObject(value)) throw corrupt('plugins', `expected an object for '${id}'`)
        assertPluginConfigData(value, (reason) => { throw corrupt(`plugins.${id}`, reason) })
        this.mirror.plain.set(id, structuredClone(value))
      }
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

  get(pluginId: string, schema?: JsonSchema): Record<string, unknown> {
    const plain = this.mirror.plain.get(pluginId) ?? {}
    const secrets = this.mirror.secrets.get(pluginId) ?? {}
    return structuredClone(schema ? joinBuckets(schema, plain, secrets) : { ...plain, ...secrets })
  }

  set(pluginId: string, value: Record<string, unknown>, schema: JsonSchema, assertBeforeCommit?: () => void): Promise<void> {
    const fail = (message: string): never => { throw invalid(pluginId, message) }
    return this.enqueue(async () => {
      assertBeforeCommit?.()
      if (!isPlainObject(value)) fail('config value must be an object')
      assertPluginConfigData(value, fail)
      const properties = pluginConfigProperties(schema) ?? {}
      const plainPatch = { ...value }
      const secretPatch = new Map<string, string | null>()
      const nextSecrets = { ...(this.mirror.secrets.get(pluginId) ?? {}) }
      for (const [key, field] of Object.entries(properties)) {
        if (pluginConfigMetadata(field)?.secret !== true || !Object.hasOwn(value, key)) continue
        const secret = value[key]
        if (secret !== null && (typeof secret !== 'string' || secret.length === 0)) return fail(`field '${key}' must be a non-empty string`)
        delete plainPatch[key]
        secretPatch.set(key, secret)
        if (secret === null) delete nextSecrets[key]
        else nextSecrets[key] = secret
      }

      const apply = (plain: Record<string, unknown>): Record<string, unknown> => {
        const next = patchObject(schema, plain, plainPatch, '', fail)
        for (const key of secretPatch.keys()) delete next[key]
        const effective = resolvePluginConfig(schema, joinBuckets(schema, next, nextSecrets))
        assertPluginConfigData(effective, fail)
        const validator = compileValidator(schema)
        const formIssues = schemaFormInputIssues(schema, effective)
        const errors = formIssues.length > 0 ? formIssues : validator.check(effective) ? [] : validator.errors(effective)
        if (errors.length > 0) throw invalid(pluginId, formatValidationIssues(errors), errors)
        return next
      }

      if (Object.keys(plainPatch).length > 0) {
        const committed = await this.configService.updateBy((current) => {
          const plugins = current['plugins']
          if (plugins !== undefined && !isPlainObject(plugins)) throw corrupt('plugins', `expected object, got ${typeof plugins}`)
          const merged = { ...(isPlainObject(plugins) ? plugins : {}) }
          const stored = ownValue(merged, pluginId)
          const next = apply(isPlainObject(stored) ? stored : {})
          if (Object.keys(next).length === 0) delete merged[pluginId]
          else merged[pluginId] = next
          return { ...current, plugins: merged }
        }, { beforeRename: assertBeforeCommit })
        const bucket = ownValue(committed['plugins'], pluginId)
        if (isPlainObject(bucket)) this.mirror.plain.set(pluginId, bucket)
        else this.mirror.plain.delete(pluginId)
      } else {
        apply(this.mirror.plain.get(pluginId) ?? {})
      }

      for (const [key, secret] of secretPatch) {
        const committed = { ...(this.mirror.secrets.get(pluginId) ?? {}) }
        if (secret === null) {
          await this.secrets.deletePluginSecret(pluginId, key, assertBeforeCommit)
          delete committed[key]
        } else {
          await this.secrets.setPluginSecret(pluginId, key, secret, assertBeforeCommit)
          committed[key] = secret
        }
        if (Object.keys(committed).length === 0) this.mirror.secrets.delete(pluginId)
        else this.mirror.secrets.set(pluginId, committed)
      }
    })
  }

  getEnabled(pluginId: string): boolean | undefined { return this.mirror.enabled.get(pluginId) }

  async setEnabled(pluginId: string, enabled: boolean, assertBeforeCommit?: () => void): Promise<void> {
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
      }, { beforeRename: assertBeforeCommit })
      this.mirror.enabled.set(pluginId, enabled)
    })
  }
}
