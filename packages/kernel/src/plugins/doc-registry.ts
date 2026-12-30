import {
  errorMessageOf,
  HelmxError,
  compareCodeUnit,
  isPlainObject,
  redactJsonValue,
  type EncryptedPluginSessionDocHandle,
  type PluginDocHandle,
  type PluginDocOptions,
  type PluginDocProjection,
  type PluginManifestDoc,
  type PluginSessionDocOptions,
  type PublicPluginDoc,
  type PublicPluginSessionDoc,
} from '@helmx/protocol'
import type { StorageEncryptionPort } from '../platform-ports.js'
import { ENCRYPTED_RESET_DOC_PREFIX, ENCRYPTED_SESSION_DOC_PREFIX, encryptedSessionDocBinding, encryptedSessionDocRecord, handoffDigest } from './encrypted-session-doc.js'
import { assertValidId, jsonClone } from './shared.js'

export interface PluginDocStore {
  get<T>(key: string, initial: T): T
  set<T>(key: string, value: T): void
  getJson?(key: string): string | undefined
  setJson?(key: string, valueJson: string): void
  deletePlugin(pluginId: string): void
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
  sessionStore?: PluginSessionDocStore
  isPluginActive?: (pluginId: string) => boolean
  assertConversationExists?: (conversationId: number) => { lastEntryId?: number } | void
  assertSessionDocWritable?: (pluginId: string, name: string, conversationId: number) => void
  encryption?: StorageEncryptionPort
  contextId?: (conversationId: number) => number
  emitSessionDocUpdated?: (doc: PublicPluginSessionDoc) => void
  maxDocJsonBytes?: number
  redactText?: (text: string) => string
}

export const PLUGIN_DOC_MAX_JSON_BYTES = 2 * 1024 * 1024
const identity = (text: string) => text

type Registration = { generation: symbol; isPublic: boolean; durable: boolean; project?: (value: unknown, id?: number) => unknown } & (
  | { kind: 'doc'; read(): unknown; capture(): () => unknown; reset(): void; pending: boolean }
  | { kind: 'sessionDoc'; read(id: number, store?: PluginSessionDocStore): unknown; capture(id: number, store?: PluginSessionDocStore): () => unknown; transient?: Map<number, unknown>; storageName: string; encode(value: unknown): { json: string } }
)

function assertSessionDocId(conversationId: number): void {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError('invalid_conversation_id', `Session doc conversationId must be a positive safe integer, received: ${String(conversationId)}`, 400, { conversationId: String(conversationId) })
  }
}

export class PluginDocRegistry {
  private readonly docs = new Map<string, Map<string, Registration>>()
  private readonly reserved = new Set<string>()

  constructor(
    private readonly store: PluginDocStore,
    private readonly emitDocUpdated: (pluginId: string, name: string, value: unknown) => void,
    private readonly options: PluginDocRegistryOptions = {},
  ) {}

  private prepare<T>(pluginId: string, name: string, kind: Registration['kind'], initial: T, opts?: PluginSessionDocOptions & PluginDocProjection<T>) {
    assertValidId(kind, name)
    const label = `Plugin ${pluginId} ${kind} ${name}`
    const allowed = kind === 'sessionDoc' ? ['public', 'durable', 'encrypted', 'project'] : ['public', 'durable', 'project']
    if (opts !== undefined && (!isPlainObject(opts) || Object.keys(opts).some(key => !allowed.includes(key)))) {
      throw new HelmxError('invalid_doc_spec', `${label} options may only contain ${allowed.join(', ')}`)
    }
    if (opts?.encrypted !== undefined && (opts.encrypted !== true || opts.public === true || opts.durable === false)) {
      throw new HelmxError('invalid_doc_spec', `${label} encrypted session documents must be private and durable`)
    }
    for (const key of ['public', 'durable'] as const) {
      if (opts?.[key] !== undefined && typeof opts[key] !== 'boolean') throw new HelmxError('invalid_doc_spec', `${label} option '${key}' must be a boolean`)
    }
    const isPublic = opts?.public === true
    const project = opts?.project
    if (project !== undefined && (!isPublic || typeof project !== 'function')) {
      throw new HelmxError('invalid_doc_spec', `${label} project must be a function on a public document`)
    }
    const durable = opts?.durable !== false
    const ports: Partial<Pick<PluginDocRegistryOptions, 'sessionStore' | 'assertConversationExists' | 'emitSessionDocUpdated'>> =
      kind === 'sessionDoc'
        ? { sessionStore: this.options.sessionStore, assertConversationExists: this.options.assertConversationExists, emitSessionDocUpdated: this.options.emitSessionDocUpdated }
        : {}
    if (kind === 'sessionDoc') {
      const decl = `Plugin ${pluginId} declared`
      if (durable && !ports.sessionStore) throw new HelmxError('session_doc_store_unavailable', `${decl} durable sessionDoc ${name}, but no sessionDoc durable store is configured (sessionStore missing)`, 501, { pluginId, name })
      if (!ports.assertConversationExists) throw new HelmxError('session_doc_port_unavailable', `${decl} sessionDoc ${name}, but no conversation existence check port is configured (assertConversationExists missing)`, 501, { pluginId, name })
      if (isPublic && !ports.emitSessionDocUpdated) throw new HelmxError('session_doc_port_unavailable', `${decl} public sessionDoc ${name}, but no public sessionDoc event port is configured (emitSessionDocUpdated missing)`, 501, { pluginId, name })
    }
    const route = `${pluginId}\0${name}`
    const prev = this.docs.get(pluginId)?.get(name)
    if (prev || this.reserved.has(route)) {
      throw new HelmxError('duplicate_doc', `Plugin ${pluginId} declared duplicate ${kind === 'doc' && prev?.kind === 'doc' ? `doc ${name}` : `document name ${name} (doc and sessionDoc share one namespace)`}`, 409)
    }

    const encode = (next: T, conversationId?: number) => {
      const value = redactJsonValue(next, this.options.redactText ?? identity) as T
      const details = { pluginId, name, kind, ...(conversationId === undefined ? {} : { conversationId }) }
      const maxBytes = this.options.maxDocJsonBytes ?? PLUGIN_DOC_MAX_JSON_BYTES
      let json: string | undefined
      try { json = JSON.stringify(value) }
      catch (error) { throw new HelmxError('invalid_json_value', `${label} value cannot be serialized to JSON: ${errorMessageOf(error)}`, 400, details) }
      if (json === undefined) throw new HelmxError('invalid_doc_value', `${label} value cannot be serialized to JSON (top-level undefined or function)`, 400, details)
      const bytes = Buffer.byteLength(json, 'utf8')
      if (bytes > maxBytes) throw new HelmxError('plugin_doc_too_large', `${label} JSON payload is ${bytes} bytes, exceeding limit of ${maxBytes} bytes (write rejected; previous value unchanged)`, 413, { ...details, bytes, maxBytes })
      return { value, json }
    }

    this.reserved.add(route)
    let fallback: T
    try { fallback = encode(initial).value } finally { this.reserved.delete(route) }
    const docs = this.docs.get(pluginId) ?? new Map<string, Registration>()
    this.docs.set(pluginId, docs)
    const projectValue = project && ((value: unknown, id?: number) => {
      const result = project(value as T, id)
      if (result instanceof Promise) {
        void result.catch(() => {})
        throw new HelmxError('invalid_doc_value', `${label} project must be synchronous`, 500)
      }
      return encode(result, id).value
    })
    return { docs, isPublic, durable, fallback, encode, projectValue, ...ports }
  }

  registerDoc<T>(pluginId: string, name: string, initial: T, opts: (PluginDocOptions & PluginDocProjection<T>) | undefined, assertUsable: () => void): PluginDocHandle<T> {
    const { docs, isPublic, durable, fallback, projectValue, encode } = this.prepare(pluginId, name, 'doc', initial, opts)
    const key = `${pluginId}:${name}`
    let current = fallback
    const read = () => (durable ? jsonClone(this.store.get(key, fallback)) : structuredClone(current))
    const capture = (): (() => unknown) => {
      if (durable && this.store.getJson) {
        const json = this.store.getJson(key)
        return json === undefined ? () => structuredClone(fallback) : () => JSON.parse(json)
      }
      const value = durable ? read() : current
      return () => (durable ? value : structuredClone(value))
    }
    const registration: Registration = {
      kind: 'doc', generation: Symbol(), isPublic, durable, project: projectValue, read, capture,
      reset: () => { current = fallback }, pending: false,
    }
    const write = (next: T) => {
      const { value, json } = encode(next)
      if (!durable) current = value
      else if (this.store.setJson) this.store.setJson(key, json)
      else this.store.set(key, value)
      if (!isPublic) return
      // Before activation the projection cannot run. Publish the committed value after plugin.changed.
      registration.pending = this.options.isPluginActive?.(pluginId) === false
      if (!registration.pending) this.emitDocUpdated(pluginId, name, durable ? value : structuredClone(value))
    }
    const get = () => { assertUsable(); return read() }
    docs.set(name, registration)
    return {
      get,
      set: (next) => { assertUsable(); write(next) },
      update: (fn) => write(fn(get())),
      flush: async () => { assertUsable(); return durable ? this.store.flush() : Promise.resolve() },
    }
  }

  private checkConversation(id: number, mode: 'require' | 'prune' = 'require'): void {
    try { this.options.assertConversationExists!(id) }
    catch (error) {
      if (!(error instanceof HelmxError && error.status === 404)) throw error
      this.deleteConversation(id)
      if (mode === 'require') throw error
    }
  }

  registerSessionDoc<T>(pluginId: string, name: string, initial: T, opts: (PluginSessionDocOptions & PluginDocProjection<T>) | undefined, assertUsable: () => void): EncryptedPluginSessionDocHandle<T> {
    const { docs, isPublic, durable, fallback, projectValue, encode, sessionStore: store, emitSessionDocUpdated: emit } = this.prepare(pluginId, name, 'sessionDoc', initial, opts)
    const transient = durable ? undefined : new Map<number, T>()
    const encrypted = opts?.encrypted === true
    const storageName = encrypted ? ENCRYPTED_SESSION_DOC_PREFIX + name : name
    const encryption = () => {
      const port = this.options.encryption
      if (!port) throw new HelmxError('platform_unavailable', 'Encrypted session document storage requires a platform encryption service.', 501)
      return port
    }
    const decode = (id: number, raw: string): T => {
      if (!encrypted) return JSON.parse(raw)
      const { through, ciphertext, handoff } = encryptedSessionDocRecord(raw)
      const json = encryption().open(ciphertext, encryptedSessionDocBinding(pluginId, name, id, through, handoff))
      try { return JSON.parse(json) } catch {
        throw new HelmxError('encrypted_session_doc_invalid', 'Decrypted session document is not valid JSON.', 500)
      }
    }
    const guard = (id: number) => { assertUsable(); assertSessionDocId(id); this.checkConversation(id) }
    const capture = (id: number, source = store): (() => T) => {
      if (transient) {
        const value = transient.has(id) ? transient.get(id)! : fallback
        return () => structuredClone(value)
      }
      const raw = source!.get(pluginId, storageName, id)
      return raw === undefined ? () => structuredClone(fallback) : () => decode(id, raw)
    }
    const read = (id: number, source = store): T => {
      if (transient) return capture(id, source)()
      const raw = source!.get(pluginId, storageName, id)
      return raw === undefined ? structuredClone(fallback) : decode(id, raw)
    }
    const publish = (conversationId: number, value: T, deleted = false) => {
      if (!isPublic) return
      if (!emit) throw new HelmxError('session_doc_port_unavailable', `Plugin ${pluginId} public sessionDoc ${name} is missing its event emitter port`, 501, { pluginId, name, conversationId })
      emit({ pluginId, name, conversationId, value: transient || deleted ? structuredClone(value) : value, ...(deleted ? { deleted } : {}) })
    }
    const writeEncrypted = (id: number, json: string, handoff?: string) => {
      const through = Math.max(this.options.assertConversationExists!(id)?.lastEntryId ?? 0, this.options.contextId?.(id) ?? 0)
      const ciphertext = encryption().seal(json, encryptedSessionDocBinding(pluginId, name, id, through, handoff))
      const row = JSON.stringify({ through, ciphertext, handoff })
      const address = handoff === undefined ? storageName : `${ENCRYPTED_RESET_DOC_PREFIX}${handoff}:${name}`
      store!.put(pluginId, address, id, row)
    }
    const write = (conversationId: number, next: T) => {
      const { value, json } = encode(next, conversationId)
      this.options.assertSessionDocWritable?.(pluginId, name, conversationId)
      if (transient) transient.set(conversationId, value)
      else if (encrypted) writeEncrypted(conversationId, json)
      else store!.put(pluginId, storageName, conversationId, json)
      publish(conversationId, value)
    }
    const get = (id: number) => { guard(id); return read(id) }
    docs.set(name, { kind: 'sessionDoc', generation: Symbol(), isPublic, durable, project: projectValue, read, capture, transient, storageName, encode })
    return {
      get,
      set: (id, next) => { guard(id); write(id, next) },
      update: (id, fn) => write(id, fn(get(id))),
      contextId: (id) => {
        guard(id)
        if (!encrypted || !this.options.contextId) throw new HelmxError('session_context_unavailable', 'Encrypted session context is unavailable.', 501)
        return this.options.contextId(id)
      },
      stageReset: (id, handoff, value) => {
        guard(id)
        if (!encrypted) throw new HelmxError('invalid_doc_spec', 'Staging a reset requires an encrypted session document.', 400)
        writeEncrypted(id, encode(value, id).json, handoffDigest(handoff))
      },
      delete: (id) => {
        guard(id)
        this.options.assertSessionDocWritable?.(pluginId, name, id)
        if (transient) transient.delete(id)
        else store!.delete(pluginId, storageName, id)
        publish(id, fallback, true)
      },
      listConversationIds: () => {
        assertUsable()
        if (!transient) return [...store!.listConversationIds(pluginId, storageName)].sort((a, b) => a - b)
        for (const id of [...transient.keys()]) this.checkConversation(id, 'prune')
        return [...transient.keys()].sort((a, b) => a - b)
      },
      flush: async () => { assertUsable(); return durable ? store!.flush() : Promise.resolve() },
    }
  }

  private publicDoc(pluginId: string, name: string): Registration | undefined {
    const doc = this.docs.get(pluginId)?.get(name)
    return doc?.isPublic ? doc : undefined
  }

  publishPendingDocs(pluginId: string): void {
    for (const [name, doc] of this.docs.get(pluginId) ?? []) {
      if (doc.kind !== 'doc' || !doc.pending) continue
      doc.pending = false
      this.emitDocUpdated(pluginId, name, doc.read())
    }
  }

  capturePublicDoc({ pluginId, name }: PublicPluginDoc): () => boolean {
    // A replay entry must not retain an unloaded provider or its projection closure.
    const generation = this.publicDoc(pluginId, name)?.generation
    return () => generation !== undefined && this.options.isPluginActive?.(pluginId) !== false &&
      generation === this.publicDoc(pluginId, name)?.generation
  }

  getPublicDoc(pluginId: string, name: string, isPluginActive: boolean): PublicPluginDoc {
    const doc = isPluginActive && this.publicDoc(pluginId, name)
    if (!doc) throw new HelmxError('plugin_doc_not_found', `Plugin ${pluginId} has no public doc ${name}`, 404, { pluginId, name })
    if (doc.kind !== 'doc') throw new HelmxError('session_doc_requires_conversation', `Plugin ${pluginId} document ${name} is a sessionDoc; reading requires a conversationId query parameter`, 400, { pluginId, name })
    return this.projectPublicDoc({ pluginId, name, value: doc.read() })
  }

  getPublicSessionDoc(pluginId: string, name: string, conversationId: number, isPluginActive: boolean, snapshot = false): PublicPluginSessionDoc {
    assertSessionDocId(conversationId)
    const doc = isPluginActive && this.publicDoc(pluginId, name)
    const details = { pluginId, name, conversationId }
    if (!doc) throw new HelmxError('plugin_doc_not_found', `Plugin ${pluginId} has no public sessionDoc ${name}`, 404, details)
    if (doc.kind !== 'sessionDoc') throw new HelmxError('global_doc_unexpected_conversation', `Plugin ${pluginId} document ${name} is a global doc; do not pass conversationId`, 400, details)
    const { assertConversationExists: check, sessionStore } = this.options
    if (!check) throw new HelmxError('session_doc_port_unavailable', `Plugin ${pluginId} sessionDoc ${name} is missing conversation existence check port`, 501, details)
    if (doc.durable && !sessionStore) throw new HelmxError('session_doc_store_unavailable', `Plugin ${pluginId} durable sessionDoc ${name} is missing durable backing store (sessionStore missing)`, 501, details)
    if (doc.durable) check(conversationId)
    else this.checkConversation(conversationId)
    if (snapshot) {
      // Sample the value synchronously and defer parsing or cloning until the stream pulls this document.
      const read = doc.capture(conversationId, sessionStore)
      return { ...details, get value() { return read() } }
    }
    return this.projectPublicDoc({ ...details, value: doc.read(conversationId, sessionStore) })
  }

  projectPublicDoc<T extends PublicPluginDoc>(doc: T): T {
    const registration = this.publicDoc(doc.pluginId, doc.name)
    const id = 'conversationId' in doc ? (doc as PublicPluginSessionDoc).conversationId : undefined
    if (!registration || (registration.kind === 'sessionDoc') !== (id !== undefined)) {
      throw new HelmxError('plugin_doc_not_found', 'Public document is no longer available', 404)
    }
    if (!registration.project) return doc
    return { ...doc, value: registration.project(doc.value, id) }
  }

  listPublicDocs(activePluginIds: Iterable<string>): PublicPluginDoc[] {
    const out: PublicPluginDoc[] = []
    for (const pluginId of activePluginIds) {
      for (const [name, doc] of this.docs.get(pluginId) ?? []) {
        if (!doc.isPublic || doc.kind !== 'doc') continue
        const read = doc.capture()
        out.push({ pluginId, name, get value() { return read() } })
      }
    }
    return out
  }

  encodeMembership(pluginId: string, name: string, value: unknown) {
    const registration = this.publicDoc(pluginId, name)
    if (registration?.kind !== 'sessionDoc' || !registration.durable || registration.storageName !== name) {
      throw new HelmxError('invalid_conversation_initializer', `Expected public durable membership document ${pluginId}/${name}`, 500)
    }
    return registration.encode(value).json
  }

  hasPublicDoc(pluginId: string, name: string): boolean { return this.publicDoc(pluginId, name)?.kind === 'doc' }
  hasPublicSessionDoc(pluginId: string, name: string): boolean { return this.publicDoc(pluginId, name)?.kind === 'sessionDoc' }

  listPublicDocDescriptors(pluginId: string): PluginManifestDoc[] {
    return [...(this.docs.get(pluginId)?.entries() ?? [])]
      .filter(([, d]) => d.isPublic)
      .map(([name, d]) => ({ name, kind: d.kind, public: true as const, durable: d.durable }))
      .sort((a, b) => compareCodeUnit(a.kind, b.kind) || compareCodeUnit(a.name, b.name))
  }

  hasTransientSessionDocs(pluginId: string): boolean {
    for (const doc of this.docs.get(pluginId)?.values() ?? []) if (doc.kind === 'sessionDoc' && doc.transient) return true
    return false
  }

  deleteConversation(conversationId: number): void {
    for (const docs of this.docs.values()) for (const doc of docs.values()) if (doc.kind === 'sessionDoc') doc.transient?.delete(conversationId)
    const store = this.options.sessionStore
    if (!store) return
    for (const [pluginId, docs] of this.docs) {
      for (const doc of docs.values()) if (doc.kind === 'sessionDoc' && doc.durable) store.delete(pluginId, doc.storageName, conversationId)
    }
  }

  private resetTransient(pluginId: string): void {
    for (const doc of this.docs.get(pluginId)?.values() ?? []) {
      if (doc.kind === 'doc') doc.reset()
      else doc.transient?.clear()
    }
  }

  clear(pluginId: string): void { this.resetTransient(pluginId); this.docs.delete(pluginId) }
  removePlugin(pluginId: string): void { this.clear(pluginId) }

  async purgePlugin(pluginId: string): Promise<void> {
    this.resetTransient(pluginId)
    this.store.deletePlugin(pluginId)
    this.options.sessionStore?.deletePlugin(pluginId)
    await Promise.all([this.store.flush(), this.options.sessionStore?.flush()])
  }
}
