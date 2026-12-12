import {
  HelmxError,
  compareCodeUnit,
  isPlainObject,
  redactJsonValue,
  type PluginDocHandle,
  type PluginDocOptions,
  type PluginManifestDoc,
  type PluginSessionDocHandle,
  type PublicPluginDoc,
  type PublicPluginSessionDoc,
} from '@helmx/protocol'
import { assertValidId, jsonClone } from './shared.js'

export interface PluginDocStore {
  get<T>(key: string, initial: T): T
  set<T>(key: string, value: T): void
  /** Reuse the JSON already serialized for the size check. */
  setJson?(key: string, valueJson: string): void
  deletePlugin(pluginId: string): void
  /** Mirror writes are synchronous. Persistence failures surface here. */
  flush(): Promise<void>
}

export interface PluginSessionDocStore {
  get(pluginId: string, name: string, conversationId: number): string | undefined
  put(pluginId: string, name: string, conversationId: number, valueJson: string): void
  delete(pluginId: string, name: string, conversationId: number): void
  deletePlugin(pluginId: string): void
  listConversationIds(pluginId: string, name: string): number[]
  flush(): Promise<void>
}

export interface PluginDocRegistryOptions {
  /** Required for durable session documents. Transient documents never call the store. */
  sessionStore?: PluginSessionDocStore
  /** A missing conversation must fail before any read, write or update callback. */
  assertConversationExists?: (conversationId: number) => void
  emitSessionDocUpdated?: (doc: PublicPluginSessionDoc) => void
  maxDocJsonBytes?: number
  redactText?: (text: string) => string
}

export const PLUGIN_DOC_MAX_JSON_BYTES = 2 * 1024 * 1024
const identity = (text: string) => text

type Registration = { isPublic: boolean; durable: boolean } & (
  | { kind: 'doc'; read(): unknown; reset(): void }
  | { kind: 'sessionDoc'; read(id: number, store?: PluginSessionDocStore): unknown; transient?: Map<number, unknown> }
)

function assertSessionDocId(conversationId: number): void {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError(
      'invalid_conversation_id',
      `Session doc conversationId must be a positive safe integer, received: ${String(conversationId)}`,
      400,
      { conversationId: String(conversationId) },
    )
  }
}

export class PluginDocRegistry {
  // The HTTP route identifies both kinds by (pluginId, name). Keep exactly one entry per route.
  private readonly docs = new Map<string, Map<string, Registration>>()
  /** Names whose registration is still running plugin code (initial getters, redactor). */
  private readonly reserved = new Set<string>()

  constructor(
    private readonly store: PluginDocStore,
    private readonly emitDocUpdated: (pluginId: string, name: string, value: unknown) => void,
    private readonly options: PluginDocRegistryOptions = {},
  ) {}

  private validateDeclaration(pluginId: string, name: string, kind: Registration['kind'], opts?: PluginDocOptions) {
    assertValidId(kind, name)
    const label = `Plugin ${pluginId} ${kind} ${name}`
    if (opts !== undefined && (!isPlainObject(opts) || Object.keys(opts).some((k) => k !== 'public' && k !== 'durable'))) {
      throw new HelmxError('invalid_doc_spec', `${label} options may only contain { public?: boolean, durable?: boolean }`)
    }
    for (const key of ['public', 'durable'] as const) {
      if (opts?.[key] !== undefined && typeof opts[key] !== 'boolean') {
        throw new HelmxError('invalid_doc_spec', `${label} option '${key}' must be a boolean`)
      }
    }
    const isPublic = opts?.public === true
    const durable = opts?.durable !== false
    // Session ports are read once, and only for the kind that uses them: plugin code runs below and must
    // never observe a second read of a host option, and a global doc never touches them.
    const ports: Partial<Pick<PluginDocRegistryOptions, 'sessionStore' | 'assertConversationExists' | 'emitSessionDocUpdated'>> =
      kind === 'sessionDoc'
        ? {
            sessionStore: this.options.sessionStore,
            assertConversationExists: this.options.assertConversationExists,
            emitSessionDocUpdated: this.options.emitSessionDocUpdated,
          }
        : {}
    if (kind === 'sessionDoc') {
      const { sessionStore, assertConversationExists, emitSessionDocUpdated } = ports
      const declaration = `Plugin ${pluginId} declared`
      if (durable && !sessionStore) {
        throw new HelmxError('session_doc_store_unavailable',
          `${declaration} durable sessionDoc ${name}, but no sessionDoc durable store is configured (sessionStore missing)`,
          501, { pluginId, name })
      }
      if (!assertConversationExists) {
        throw new HelmxError('session_doc_port_unavailable',
          `${declaration} sessionDoc ${name}, but no conversation existence check port is configured (assertConversationExists missing)`,
          501, { pluginId, name })
      }
      if (isPublic && !emitSessionDocUpdated) {
        throw new HelmxError('session_doc_port_unavailable',
          `${declaration} public sessionDoc ${name}, but no public sessionDoc event port is configured (emitSessionDocUpdated missing)`,
          501, { pluginId, name })
      }
    }
    const route = `${pluginId}\0${name}`
    const previous = this.docs.get(pluginId)?.get(name)
    if (previous || this.reserved.has(route)) {
      const reason = kind === 'doc' && previous?.kind === 'doc'
        ? `doc ${name}`
        : `document name ${name} (doc and sessionDoc share one namespace)`
      throw new HelmxError('duplicate_doc', `Plugin ${pluginId} declared duplicate ${reason}`, 409)
    }

    return { isPublic, durable, label, route, ...ports }
  }

  private prepare<T>(pluginId: string, name: string, kind: Registration['kind'], initial: T, opts?: PluginDocOptions) {
    const { isPublic, durable, label, route, ...ports } = this.validateDeclaration(pluginId, name, kind, opts)
    // Reject before mutating either the mirror or transient state, even for initial values.
    const encode = (next: T, conversationId?: number) => {
      const value = redactJsonValue(next, this.options.redactText ?? identity) as T
      const details = { pluginId, name, kind, ...(conversationId === undefined ? {} : { conversationId }) }
      const maxBytes = this.options.maxDocJsonBytes ?? PLUGIN_DOC_MAX_JSON_BYTES
      let json: string | undefined
      try {
        json = JSON.stringify(value)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new HelmxError('invalid_json_value', `${label} value cannot be serialized to JSON: ${reason}`, 400, details)
      }
      if (json === undefined) {
        throw new HelmxError('invalid_doc_value',
          `${label} value cannot be serialized to JSON (top-level undefined or function)`, 400, details)
      }
      const bytes = Buffer.byteLength(json, 'utf8')
      if (bytes > maxBytes) {
        throw new HelmxError('plugin_doc_too_large',
          `${label} JSON payload is ${bytes} bytes, exceeding limit of ${maxBytes} bytes (write rejected; previous value unchanged)`,
          413, { ...details, bytes, maxBytes })
      }
      return { value, json }
    }
    // Reserve the route before plugin code runs: a re-entrant registration of the same name must meet the
    // duplicate check instead of being overwritten and escaping conversation/plugin cleanup.
    this.reserved.add(route)
    let fallback: T
    try {
      fallback = encode(initial).value
    } finally {
      this.reserved.delete(route)
    }
    const docs = this.docs.get(pluginId) ?? new Map<string, Registration>()
    this.docs.set(pluginId, docs)
    return { docs, isPublic, durable, fallback, encode, ...ports }
  }

  registerDoc<T>(
    pluginId: string,
    name: string,
    initial: T,
    opts: PluginDocOptions | undefined,
    assertUsable: () => void,
  ): PluginDocHandle<T> {
    const { docs, isPublic, durable, fallback, encode } = this.prepare(pluginId, name, 'doc', initial, opts)
    const key = `${pluginId}:${name}`
    let current = fallback
    const read = () => durable ? jsonClone(this.store.get(key, fallback)) : structuredClone(current)
    const write = (next: T) => {
      const { value, json } = encode(next)
      if (!durable) current = value
      else if (this.store.setJson) this.store.setJson(key, json)
      else this.store.set(key, value)
      if (isPublic) this.emitDocUpdated(pluginId, name, durable ? value : structuredClone(value))
    }
    // Host snapshots use read directly. Handles also check the plugin epoch, including on update.
    const get = () => {
      assertUsable()
      return read()
    }
    docs.set(name, { kind: 'doc', isPublic, durable, read, reset: () => { current = fallback } })
    return {
      get,
      set: (next) => {
        assertUsable()
        write(next)
      },
      update: (fn) => write(fn(get())),
      flush: async () => {
        assertUsable()
        return durable ? this.store.flush() : Promise.resolve()
      },
    }
  }

  private checkConversation(id: number, mode: 'require' | 'prune' = 'require'): void {
    const check = this.options.assertConversationExists!
    try {
      check(id)
    } catch (error) {
      if (!(error instanceof HelmxError && error.status === 404)) throw error
      this.deleteConversation(id)
      if (mode === 'require') throw error
    }
  }

  registerSessionDoc<T>(
    pluginId: string,
    name: string,
    initial: T,
    opts: PluginDocOptions | undefined,
    assertUsable: () => void,
  ): PluginSessionDocHandle<T> {
    const {
      docs, isPublic, durable, fallback, encode, sessionStore: store, emitSessionDocUpdated: emit,
    } = this.prepare(pluginId, name, 'sessionDoc', initial, opts)
    const transient = durable ? undefined : new Map<number, T>()
    const guard = (id: number) => {
      assertUsable()
      assertSessionDocId(id)
      this.checkConversation(id)
    }
    const read = (id: number, source = store): T => {
      if (transient) return structuredClone(transient.has(id) ? transient.get(id)! : fallback)
      const raw = source!.get(pluginId, name, id)
      return raw === undefined ? structuredClone(fallback) : JSON.parse(raw)
    }
    const publish = (conversationId: number, value: T, deleted = false) => {
      if (!isPublic) return
      if (!emit) {
        throw new HelmxError('session_doc_port_unavailable', `Plugin ${pluginId} public sessionDoc ${name} is missing its event emitter port`,
          501, { pluginId, name, conversationId })
      }
      const isolated = transient || deleted ? structuredClone(value) : value
      emit({ pluginId, name, conversationId, value: isolated, ...(deleted ? { deleted } : {}) })
    }
    const write = (conversationId: number, next: T) => {
      const { value, json } = encode(next, conversationId)
      if (transient) transient.set(conversationId, value)
      else store!.put(pluginId, name, conversationId, json)
      publish(conversationId, value)
    }
    const get = (id: number) => {
      guard(id)
      return read(id)
    }
    docs.set(name, { kind: 'sessionDoc', isPublic, durable, read, transient })
    return {
      get,
      set: (id, next) => {
        guard(id)
        write(id, next)
      },
      update: (id, fn) => write(id, fn(get(id))),
      delete: (conversationId) => {
        guard(conversationId)
        if (transient) transient.delete(conversationId)
        else store!.delete(pluginId, name, conversationId)
        publish(conversationId, fallback, true)
      },
      listConversationIds: () => {
        assertUsable()
        if (!transient) return [...store!.listConversationIds(pluginId, name)].sort((a, b) => a - b)
        for (const id of [...transient.keys()]) this.checkConversation(id, 'prune')
        return [...transient.keys()].sort((a, b) => a - b)
      },
      flush: async () => {
        assertUsable()
        return durable ? store!.flush() : Promise.resolve()
      },
    }
  }

  private publicDoc(pluginId: string, name: string): Registration | undefined {
    const doc = this.docs.get(pluginId)?.get(name)
    return doc?.isPublic ? doc : undefined
  }

  getPublicDoc(pluginId: string, name: string, isPluginActive: boolean): PublicPluginDoc {
    const doc = isPluginActive && this.publicDoc(pluginId, name)
    if (!doc) {
      throw new HelmxError('plugin_doc_not_found', `Plugin ${pluginId} has no public doc ${name}`, 404, { pluginId, name })
    }
    if (doc.kind !== 'doc') {
      throw new HelmxError('session_doc_requires_conversation',
        `Plugin ${pluginId} document ${name} is a sessionDoc; reading requires a conversationId query parameter`,
        400, { pluginId, name })
    }
    return { pluginId, name, value: doc.read() }
  }

  getPublicSessionDoc(
    pluginId: string, name: string, conversationId: number, isPluginActive: boolean,
  ): PublicPluginSessionDoc {
    assertSessionDocId(conversationId)
    const doc = isPluginActive && this.publicDoc(pluginId, name)
    const details = { pluginId, name, conversationId }
    if (!doc) {
      throw new HelmxError('plugin_doc_not_found', `Plugin ${pluginId} has no public sessionDoc ${name}`, 404, details)
    }
    if (doc.kind !== 'sessionDoc') {
      throw new HelmxError('global_doc_unexpected_conversation',
        `Plugin ${pluginId} document ${name} is a global doc; do not pass conversationId`, 400, details)
    }
    const { assertConversationExists: check, sessionStore } = this.options
    if (!check) {
      throw new HelmxError('session_doc_port_unavailable',
        `Plugin ${pluginId} sessionDoc ${name} is missing conversation existence check port`, 501, details)
    }
    if (doc.durable && !sessionStore) {
      throw new HelmxError('session_doc_store_unavailable',
        `Plugin ${pluginId} durable sessionDoc ${name} is missing durable backing store (sessionStore missing)`, 501, details)
    }
    // Durable snapshots are read-only. Only transient snapshots prune orphaned conversations.
    if (doc.durable) check(conversationId)
    else this.checkConversation(conversationId)
    return { ...details, value: doc.read(conversationId, sessionStore) }
  }

  listPublicDocs(activePluginIds: Iterable<string>): PublicPluginDoc[] {
    const out: PublicPluginDoc[] = []
    for (const pluginId of activePluginIds) {
      for (const [name, doc] of this.docs.get(pluginId) ?? []) {
        if (doc.isPublic && doc.kind === 'doc') out.push({ pluginId, name, value: doc.read() })
      }
    }
    return out
  }

  hasPublicDoc(pluginId: string, name: string): boolean {
    return this.publicDoc(pluginId, name)?.kind === 'doc'
  }

  hasPublicSessionDoc(pluginId: string, name: string): boolean {
    return this.publicDoc(pluginId, name)?.kind === 'sessionDoc'
  }

  listPublicDocDescriptors(pluginId: string): PluginManifestDoc[] {
    const out: PluginManifestDoc[] = []
    for (const [name, doc] of this.docs.get(pluginId) ?? []) {
      if (doc.isPublic) out.push({ name, kind: doc.kind, public: true, durable: doc.durable })
    }
    return out.sort((a, b) => compareCodeUnit(a.kind, b.kind) || compareCodeUnit(a.name, b.name))
  }

  hasTransientSessionDocs(pluginId: string): boolean {
    for (const doc of this.docs.get(pluginId)?.values() ?? []) {
      if (doc.kind === 'sessionDoc' && doc.transient) return true
    }
    return false
  }

  deleteConversation(conversationId: number): void {
    // Evict all in-memory values first, even if a durable delete subsequently fails.
    for (const docs of this.docs.values()) {
      for (const doc of docs.values()) {
        if (doc.kind === 'sessionDoc') doc.transient?.delete(conversationId)
      }
    }
    const store = this.options.sessionStore
    if (!store) return
    for (const [pluginId, docs] of this.docs) {
      for (const [name, doc] of docs) {
        if (doc.kind === 'sessionDoc' && doc.durable) store.delete(pluginId, name, conversationId)
      }
    }
  }

  private resetTransient(pluginId: string): void {
    for (const doc of this.docs.get(pluginId)?.values() ?? []) {
      if (doc.kind === 'doc') doc.reset()
      else doc.transient?.clear()
    }
  }

  clear(pluginId: string): void {
    this.resetTransient(pluginId)
    this.docs.delete(pluginId)
  }

  removePlugin(pluginId: string): void {
    this.clear(pluginId)
  }

  async purgePlugin(pluginId: string): Promise<void> {
    this.resetTransient(pluginId)
    const { sessionStore } = this.options
    this.store.deletePlugin(pluginId)
    sessionStore?.deletePlugin(pluginId)
    await Promise.all([this.store.flush(), sessionStore?.flush()])
  }
}
