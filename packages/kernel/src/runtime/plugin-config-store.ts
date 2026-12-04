/**
 * `HelmxPluginConfigStore`: persistent configuration bridge for `PluginHost` (dedicated runtime helper).
 *
 * - Non-secret fields -> `config.json` `plugins.<pluginId>` (`ConfigStorePort` atomic write,
 *   updating only this plugin's key while preserving other plugins and top-level keys);
 * - Secret fields (schema `secret: true`) -> `credentials.json` `pluginSecrets`
 *   (`PluginSecretStore`, always `0600`, never written to `config.json`);
 * - Plugin enable/disable state -> `config.json` `pluginEnabled` map (kept separate from `plugins` config
 *   and credentials; missing means never persisted, so `PluginHost` falls back to manifest declaration);
 * - `get` synchronously returns merged effective config (in-memory mirror warmed on `load()`, kept in sync on writes);
 * - `set` validates thoroughly against schema (unknown fields / types / required), persisting only explicit
 *   user overrides (never materializing `schema.default`), with `null` resetting to default (deletes key on disk);
 * - On corrupted credentials or config file, `load()` propagates the error explicitly (fails startup) rather than
 *   swallowing errors and pretending reads/writes succeeded (honesty discipline).
 */

import {
  HelmxError,
  isJsonObject,
  validatePluginConfigFieldValue,
  type PluginConfigFieldSchema,
} from '@helmx/protocol'
import type { ConfigStorePort, PluginSecretStore } from '../platform-ports.js'
import type { PluginConfigStore } from '../plugins/index.js'

function clonePlainBucket(bucket: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(bucket)) {
    out[k] = Array.isArray(v) ? [...v] : v
  }
  return out
}

function invalid(pluginId: string, message: string): HelmxError {
  return new HelmxError('validation_error', `Plugin '${pluginId}' config validation failed: ${message}`, 400, {
    pluginId,
  })
}

/** Corrupted nested field encountered during write: reject cleanly instead of overwriting existing data with `{}`. */
function corrupt(field: string, detail: string): HelmxError {
  return new HelmxError('config_corrupt', `config.json field '${field}' has invalid structure (${detail}); write rejected`, 500)
}

interface Mirror {
  /** Effective non-secret config under `config.json` `plugins.<id>`. */
  plain: Map<string, Record<string, unknown>>
  /** `credentials.json` `pluginSecrets.<id>`. */
  secrets: Map<string, Record<string, string>>
  /** `config.json` `pluginEnabled` map (booleans; missing entries = never persisted). */
  enabled: Map<string, boolean>
}

export class HelmxPluginConfigStore implements PluginConfigStore {
  private readonly configService: ConfigStorePort
  private readonly secrets: PluginSecretStore
  private readonly mirror: Mirror = { plain: new Map(), secrets: new Map(), enabled: new Map() }
  /** In-process write serialization; file-level locking is also enforced individually by the config/credential stores. */
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(options: { config: ConfigStorePort; secrets: PluginSecretStore }) {
    this.configService = options.config
    this.secrets = options.secrets
  }

  /**
   * Startup warmup: read `config.json` and `credentials.json` to populate the synchronous mirror.
   * Any structural corruption (`FileParseError`) propagates explicitly.
   */
  async load(): Promise<void> {
    const cfg = await this.configService.get()
    const plugins = cfg['plugins']
    if (plugins !== undefined) {
      if (!isJsonObject(plugins)) {
        throw new HelmxError('config_corrupt', 'config.json field "plugins" has invalid structure (expected object)', 500)
      }
      for (const [id, value] of Object.entries(plugins)) {
        if (isJsonObject(value)) this.mirror.plain.set(id, clonePlainBucket(value))
      }
    }
    const pluginEnabled = cfg['pluginEnabled']
    if (pluginEnabled !== undefined) {
      if (!isJsonObject(pluginEnabled)) {
        throw new HelmxError(
          'config_corrupt',
          'config.json field "pluginEnabled" has invalid structure (expected pluginId -> boolean object)',
          500,
        )
      }
      for (const [id, value] of Object.entries(pluginEnabled)) {
        if (typeof value !== 'boolean') {
          throw new HelmxError(
            'config_corrupt',
            `config.json pluginEnabled.${id} must be a boolean (got ${typeof value})`,
            500,
          )
        }
        this.mirror.enabled.set(id, value)
      }
    }
    const pluginSecrets = await this.secrets.listPluginSecrets()
    for (const [id, secrets] of Object.entries(pluginSecrets)) {
      this.mirror.secrets.set(id, { ...secrets })
    }
  }

  /** Merged effective config: non-secret (`config.json`) + secrets (`credentials.json`, overriding same-named fields). */
  get(pluginId: string): Record<string, unknown> {
    const plain = this.mirror.plain.get(pluginId)
    return { ...(plain !== undefined ? clonePlainBucket(plain) : {}), ...(this.mirror.secrets.get(pluginId) ?? {}) }
  }

  set(
    pluginId: string,
    value: Record<string, unknown>,
    schema: Record<string, PluginConfigFieldSchema>,
  ): Promise<void> {
    const task = this.writeChain.then(() => this.apply(pluginId, value, schema))
    this.writeChain = task.catch(() => undefined)
    return task
  }

  private async apply(
    pluginId: string,
    value: Record<string, unknown>,
    schema: Record<string, PluginConfigFieldSchema>,
  ): Promise<void> {
    if (!isJsonObject(value)) throw invalid(pluginId, 'config value must be an object')

    const existingPlain = this.mirror.plain.get(pluginId) ?? {}
    const existingSecrets = this.mirror.secrets.get(pluginId) ?? {}
    /** Final post-write state (required-field check evaluates merged final state). */
    const nextPlain: Record<string, unknown> = clonePlainBucket(existingPlain)
    const nextSecrets: Record<string, string> = { ...existingSecrets }
    /** Incremental plain-field mutations applied inside the config store's file lock. */
    const writePlain: Record<string, unknown> = {}
    /** Keys to delete from disk (`null` resets), bucketed by secret flag. */
    const removePlain: string[] = []
    const removeSecrets: string[] = []

    for (const [key, fieldValue] of Object.entries(value)) {
      const field = schema[key]
      if (field === undefined) throw invalid(pluginId, `unknown config field '${key}' (not declared in configSchema)`)
      if (fieldValue === null) {
        // `null` clears explicit config (resets to default; merged at read time, simply deleted on disk).
        if (field.secret === true) {
          delete nextSecrets[key]
          removeSecrets.push(key)
        } else {
          delete nextPlain[key]
          removePlain.push(key)
        }
        continue
      }
      const reason = validatePluginConfigFieldValue(field, fieldValue)
      if (reason !== undefined) {
        throw invalid(pluginId, `field '${key}' ${reason}`)
      }
      if (field.secret === true) {
        nextSecrets[key] = fieldValue as string
      } else {
        const cloned = Array.isArray(fieldValue) ? [...(fieldValue as string[])] : fieldValue
        nextPlain[key] = cloned
        writePlain[key] = cloned
      }
    }

    // Required-field check: final merged state must contain all required fields without defaults
    // (fields with defaults can be omitted and fall back at read time; defaults are never persisted to disk).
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

    // Persist, then sync the mirror after each committed step: a failure in a later step (e.g. a secret write)
    // propagates without ever leaving the in-memory view behind what already reached disk.
    // Read-modify-write executes inside the config store's file lock callback applying only this patch's keys
    // so concurrent disk edits to other fields or plugins are preserved cleanly.
    const plainTouched = Object.keys(writePlain).length > 0 || removePlain.length > 0
    if (plainTouched) {
      const committed = await this.configService.updateBy((current) => {
        const plugins = current['plugins']
        if (plugins !== undefined && !isJsonObject(plugins)) {
          throw corrupt('plugins', `expected object, got ${typeof plugins}`)
        }
        const merged = isJsonObject(plugins) ? plugins : {}
        const bucket = { ...(isJsonObject(merged[pluginId]) ? (merged[pluginId] as Record<string, unknown>) : {}), ...writePlain }
        for (const key of removePlain) delete bucket[key]
        if (Object.keys(bucket).length === 0) delete merged[pluginId]
        else merged[pluginId] = bucket
        return { ...current, plugins: merged }
      })
      // `updateBy` returns the persisted document, so the mirror reflects the real committed bucket, not a prediction.
      const committedBucket = (committed['plugins'] as Record<string, unknown> | undefined)?.[pluginId]
      if (isJsonObject(committedBucket)) this.mirror.plain.set(pluginId, clonePlainBucket(committedBucket))
      else this.mirror.plain.delete(pluginId)
    }
    for (const [key, secret] of Object.entries(value)) {
      if (secret === null) continue
      const field = schema[key]
      if (field?.secret === true && typeof secret === 'string') {
        await this.secrets.setPluginSecret(pluginId, key, secret)
        this.setMirrorSecret(pluginId, key, secret)
      }
    }
    for (const key of removeSecrets) {
      await this.secrets.deletePluginSecret(pluginId, key)
      this.deleteMirrorSecret(pluginId, key)
    }
  }

  private setMirrorSecret(pluginId: string, key: string, value: string): void {
    this.mirror.secrets.set(pluginId, { ...(this.mirror.secrets.get(pluginId) ?? {}), [key]: value })
  }

  private deleteMirrorSecret(pluginId: string, key: string): void {
    const { [key]: _removed, ...rest } = this.mirror.secrets.get(pluginId) ?? {}
    if (Object.keys(rest).length === 0) this.mirror.secrets.delete(pluginId)
    else this.mirror.secrets.set(pluginId, rest)
  }

  /** Read plugin enabled state (synchronous cache; `undefined` = never persisted). */
  getEnabled(pluginId: string): boolean | undefined {
    return this.mirror.enabled.get(pluginId)
  }

  /**
   * Persist plugin enabled state: writes `config.json` `pluginEnabled.<pluginId>` (updates only this key,
   * preserving other plugins and all existing keys) and updates the mirror upon success. Failures propagate
   * without mutating the mirror (so subsequent `getEnabled` stays consistent with disk).
   */
  async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') {
      throw new HelmxError(
        'validation_error',
        `Plugin '${pluginId}' enabled state must be a boolean (got ${typeof enabled})`,
        400,
        { pluginId },
      )
    }
    const task = this.writeChain.then(() => this.applyEnabled(pluginId, enabled))
    this.writeChain = task.catch(() => undefined)
    return task
  }

  private async applyEnabled(pluginId: string, enabled: boolean): Promise<void> {
    // Locked read-modify-write: updates only pluginEnabled.<pluginId> on the latest disk state so concurrent
    // writes from other modules are not clobbered; corruption fails with config_corrupt rather than rebuilding `{}`.
    await this.configService.updateBy((current) => {
      const existing = current['pluginEnabled']
      if (existing !== undefined && !isJsonObject(existing)) {
        throw corrupt('pluginEnabled', `expected pluginId -> boolean object, got ${typeof existing}`)
      }
      if (isJsonObject(existing)) {
        for (const [id, value] of Object.entries(existing)) {
          if (typeof value !== 'boolean') {
            throw corrupt('pluginEnabled', `'${id}' must be a boolean (got ${typeof value})`)
          }
        }
      }
      return {
        ...current,
        pluginEnabled: { ...(isJsonObject(existing) ? existing : {}), [pluginId]: enabled },
      }
    })
    this.mirror.enabled.set(pluginId, enabled)
  }
}
