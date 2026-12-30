import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { checkSchema, compileLiteralRedactor, ContentProtectionRejection, contentReferences, HelmxError, s, type ContentAuthorization, type ContentProtection, type ContentRequestScope, type ContentUse } from '@helmx/protocol'
import { compilePrivacy, type PrivacyAction, type PrivacyConfig, type PrivacyKind } from './engine.js'
import type { PrivacyAccess } from './access.js'
import { fieldKind } from './engine-credentials.js'
import { KINDS, type PrivacyHit, type PrivacyRecord } from './contracts.js'

interface Entry { value: string; reference: string; kind: PrivacyKind; action: PrivacyAction }
export interface StoredPrivacyValues { actions: string; entries: Entry[] }
const storedValuesSchema = s.object({
  actions: s.string(),
  entries: s.array(s.object({
    value: s.string({ minLength: 1 }), reference: s.string({ pattern: '^\\{\\{HX_[A-Z0-9_]+_[a-f0-9]{24}\\}\\}$' }),
    kind: s.enum(KINDS), action: s.enum(['mask', 'warn', 'block'] as const),
  }), { maxItems: 4096 }),
})
const referencePattern = /\{\{HX_[A-Z0-9_]+_[a-zA-Z0-9-]+\}\}/g
const expired = () => new ContentProtectionRejection('privacy_reference_expired', 'Protected value unavailable in this conversation. Supply it again before use.', 409)

/** A short-lived dictionary per conversation. A value seen in a password field must stay hidden when echoed by itself. */
class Dictionary {
  readonly values = new Map<string, Entry>()
  readonly refs = new Map<string, Entry>()
  readonly grants = new Map<string, () => void>()
  private size = 0
  private known?: ReturnType<typeof compileLiteralRedactor>
  changed = false

  constructor(entries: readonly Entry[] = [], readonly contextId = 0) {
    for (const entry of entries) {
      if (this.values.has(entry.value) || this.refs.has(entry.reference) || !entry.reference.startsWith(`{{HX_${entry.kind}_`)) {
        throw new ContentProtectionRejection('privacy_storage_invalid', 'Stored protected values are inconsistent.', 500)
      }
      this.add(entry)
    }
  }

  private add(entry: Entry): void {
    if (this.refs.size >= 4096 || this.size + entry.value.length > 1024 * 1024) {
      throw new ContentProtectionRejection('privacy_capacity', 'This conversation reached its private value limit. Start a new conversation.', 409)
    }
    this.values.set(entry.value, entry)
    this.refs.set(entry.reference, entry)
    this.size += entry.value.length
    this.known = undefined
  }

  remember(value: string, kind: PrivacyKind, action: PrivacyAction) {
    const previous = this.values.get(value)
    if (previous) {
      if (previous.action !== action && (action === 'block' || (action === 'mask' && previous.action === 'warn'))) {
        previous.action = action
        this.changed = true
      }
      return previous.reference
    }
    const reference = `{{HX_${kind}_${randomBytes(12).toString('hex')}}}`
    this.add({ value, reference, kind, action })
    this.changed = true
    return reference
  }

  hideKnown(text: string, hide: (entry: Entry) => string = entry => entry.reference): string {
    if (!text || this.values.size === 0) return text
    this.known ??= compileLiteralRedactor(this.values.keys(), /\{\{HX_[A-Z0-9_]+_[a-zA-Z0-9-]+\}\}|\[REDACTED\]/)
    return this.known.replace(text, value => hide(this.values.get(value)!))
  }
}

export function bypassProvider(config: PrivacyConfig, { provider, baseUrl }: ContentRequestScope): boolean {
  if (config.maskProviders.includes(provider)) return false
  if (config.skipProviders.includes(provider)) return true
  if (!baseUrl || !['ollama', 'lm-studio', 'lmstudio'].includes(provider)) return false
  try {
    const url = new URL(baseUrl)
    return url.protocol === 'http:' && !url.username && !url.password && !url.search && !url.hash &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && /^\/(?:v1\/?)?$/.test(url.pathname) &&
      url.port === (provider === 'ollama' ? '11434' : '1234')
  } catch { return false }
}

function counts(entries: Iterable<Entry>): PrivacyHit[] {
  const hits = new Map<string, PrivacyHit>()
  for (const { kind, action } of entries) {
    const key = `${kind}:${action}`
    const hit = hits.get(key)
    if (hit) hit.count++
    else hits.set(key, { kind, action, count: 1 })
  }
  return [...hits.values()]
}

export function endpointPin(baseUrl: string) {
  return createHash('sha256').update(baseUrl.replace(/\/+$/, '')).digest('hex')
}

export function compilePolicy(config: PrivacyConfig, pins: Record<string, string> = {}) {
  if (config.skipProviders.some(provider => config.maskProviders.includes(provider))) {
    throw new HelmxError('privacy_config_invalid', 'A provider cannot both skip and require masking.', 400)
  }
  const scan = compilePrivacy(config)
  function capture(dict: Dictionary, text: string, field?: string): string {
    // Scalar tool results carry the field name separately from its value.
    if (field && text && !text.includes('[REDACTED]') && !text.includes('{{HX_') && fieldKind(field)) {
      const head = `${JSON.stringify(field)}:"`
      const encoded = JSON.stringify(text)
      const end = head.length + encoded.length - 2
      const hit = scan(head + encoded.slice(1)).find(span => span.start === head.length && span.end === end)
      if (hit && hit.action !== 'ignore') return dict.remember(text, hit.kind, hit.action)
    }
    const spans = scan(text)
    if (!spans.length) return dict.hideKnown(text)
    let output = '', at = 0
    for (const { start, end, kind, action } of spans) {
      if (action === 'ignore') continue
      output += text.slice(at, start) + dict.remember(text.slice(start, end), kind, action)
      at = end
    }
    return dict.hideKnown(output + text.slice(at))
  }
  return { config, pins, capture, actions: JSON.stringify(Object.entries(config.actions).sort()) }
}

type Policy = ReturnType<typeof compilePolicy>
interface Services {
  access: PrivacyAccess
  approve(use: ContentUse, references: readonly string[]): Promise<boolean>
  redact(text: string): string
  record(id: number, record: PrivacyRecord): void
  load?(id: number): StoredPrivacyValues | null
  save?(id: number, values: StoredPrivacyValues): void
  contextId?(id: number): number
  stageReset?(id: number, handoff: string, values: StoredPrivacyValues): void
  isArchived?(id: number): boolean
}

function applyActions(dict: Dictionary, policy: Policy): void {
  for (const entry of dict.values.values()) {
    const action = policy.config.actions[entry.kind]
    // Already protected values remain masked even when a finder is turned off.
    entry.action = action === 'block' || action === 'warn' ? action : 'mask'
  }
}

function createProjection(policy: Policy, dict: Dictionary, bypass: boolean, redact: Services['redact'], beforeRelease: () => void) {
  const used = new Map<string, Entry>()
  return {
    project(text: string, field?: string): string {
      const safe = redact(text)
      const stored = policy.capture(dict, safe, field)
      let checked = false
      return stored.replace(referencePattern, ref => {
        const entry = dict.refs.get(ref)
        if (!entry) return ref
        if (!bypass) used.set(ref, entry)
        if (!bypass && entry.action !== 'warn') return ref
        // A temporary value may have become a managed credential since it was captured.
        const value = redact(entry.value)
        if (value !== entry.value) return '[REDACTED]'
        if (!checked) { beforeRelease(); checked = true }
        return value
      })
    },
    hits: () => counts(used.values()),
  }
}

export function preview(policy: Policy, input: string, redact: Services['redact']) {
  // Preview only echoes caller-supplied input. Its dictionary cannot resolve stored references.
  const request = createProjection(policy, new Dictionary(), false, redact, () => {})
  return { text: request.project(input), hits: request.hits() }
}

export class PrivacyProtection implements ContentProtection {
  private readonly sessions = new Map<number, Dictionary>()
  private readonly grantGenerations = new Map<number, number>()
  private policy?: Policy
  revision = randomUUID()
  readonly pending = new Set<string>()

  constructor(private readonly services: Services) {}

  configure(policy: Policy): void {
    this.policy = policy
    this.revision = randomUUID()
    for (const dict of this.sessions.values()) {
      dict.grants.clear()
      applyActions(dict, policy)
    }
  }

  get current() {
    if (!this.policy) throw new ContentProtectionRejection('privacy_unavailable', 'Privacy protection is unavailable. Nothing was sent.', 503)
    return this.policy
  }

  conversationIds() { return this.sessions.keys() }
  revokeGrants(id: number) {
    const dict = this.sessions.get(id)
    if (!dict) return
    dict.grants.clear()
    this.grantGenerations.set(id, (this.grantGenerations.get(id) ?? 0) + 1)
  }
  clearPreviousContext(id: number) {
    const dict = this.sessions.get(id)
    if (dict && !this.activeDictionary(id, dict)) this.forget(id)
  }
  forget(id: number) { this.sessions.delete(id); this.grantGenerations.delete(id) }
  useGeneration(id: number): string {
    return `${this.services.contextId?.(id) ?? 0}:${this.grantGenerations.get(id) ?? 0}:${this.services.isArchived?.(id) === true}`
  }
  prepareReset(id: number, handoff: string): string {
    const policy = this.current
    const current = this.dictionary(id)
    const next = new Dictionary()
    const carry = (entry: Entry) => this.services.redact(entry.value) === entry.value
      ? next.remember(entry.value, entry.kind, entry.action) : '[REDACTED]'
    const masked = current.hideKnown(this.services.redact(handoff), carry).replace(referencePattern, ref => {
      const entry = current.refs.get(ref)
      return entry ? carry(entry) : ref
    })
    const prepared = policy.capture(next, masked)
    if (next.changed) {
      if (!this.services.stageReset) throw new ContentProtectionRejection('privacy_storage_unavailable', 'Protected handoff storage is unavailable.', 503)
      this.services.stageReset(id, prepared, this.storedValues(next))
    }
    return prepared
  }
  stop() { this.sessions.clear(); this.grantGenerations.clear(); this.policy = undefined }

  private dictionary(id: number | undefined) {
    if (id === undefined) return new Dictionary()
    const contextId = this.services.contextId?.(id) ?? 0
    const previous = this.sessions.get(id)
    if (previous?.contextId === contextId) return previous
    const policy = this.current
    const saved = this.services.load?.(id)
    if (saved != null && !checkSchema(storedValuesSchema, saved)) {
      throw new ContentProtectionRejection('privacy_storage_invalid', 'Stored protected values are malformed.', 500)
    }
    const dict = new Dictionary(saved?.entries, contextId)
    if (saved && saved.actions !== policy.actions) applyActions(dict, policy)
    this.sessions.set(id, dict)
    return dict
  }

  private storedValues(dict: Dictionary): StoredPrivacyValues {
    const entries = [...dict.values.values()].filter(entry => this.services.redact(entry.value) === entry.value)
    return { actions: this.current.actions, entries }
  }

  private activeDictionary(id: number, dict: Dictionary): boolean {
    return this.sessions.get(id) === dict && (this.services.contextId?.(id) ?? 0) === dict.contextId
  }

  private persist(id: number | undefined, dict: Dictionary): void {
    if (id === undefined || !dict.changed) return
    try {
      if (!this.activeDictionary(id, dict)) throw expired()
      this.services.save?.(id, this.storedValues(dict))
      dict.changed = false
    } catch (error) {
      this.forget(id)
      if (error instanceof HelmxError) throw new ContentProtectionRejection(error.code, 'Could not save protected values for this conversation.', error.status)
      throw error
    }
  }

  capture(id: number | undefined, text: string, field?: string) {
    const policy = this.current
    const dict = this.dictionary(id)
    const safe = policy.capture(dict, this.services.redact(text), field)
    this.persist(id, dict)
    return safe
  }

  request(scope: ContentRequestScope) {
    const policy = this.current
    const { conversationId, taskId, attempt, provider } = scope
    if (policy.config.skipProviders.includes(provider) && (!scope.baseUrl || policy.pins[provider] !== endpointPin(scope.baseUrl))) {
      throw new ContentProtectionRejection('privacy_destination_changed', 'Provider endpoint changed. Review its privacy setting before sending.', 409)
    }
    const dict = this.dictionary(conversationId)
    const check = this.services.access.model(scope)
    let released = false
    const assertCurrent = () => {
      if (conversationId !== undefined && !this.activeDictionary(conversationId, dict)) throw expired()
      if (this.current !== policy) throw new ContentProtectionRejection('privacy_policy_changed', 'Policy changed during request preparation.', 409)
      if (released) check()
    }
    const projection = createProjection(policy, dict, bypassProvider(policy.config, scope), this.services.redact, () => {
      released = true
      assertCurrent()
    })
    return {
      project: projection.project,
      finish: () => {
        assertCurrent()
        this.persist(conversationId, dict)
        const hits = projection.hits()
        if (conversationId && taskId && hits.length) {
          this.services.record(conversationId, { provider, taskId, attempt: attempt ?? 1, at: Date.now(), hits })
        }
        const blocked = hits.filter(hit => hit.action === 'block')
        if (blocked.length) throw new ContentProtectionRejection('privacy_blocked', `Privacy policy blocked ${blocked.map(hit => hit.kind).join(', ')}. Nothing was sent.`, 403)
      },
    }
  }

  async authorize(use: ContentUse, references: readonly string[]): Promise<ContentAuthorization> {
    const { conversationId, nodeId, target, signal } = use
    const policy = this.current
    const refs = [...new Set(references)].sort()
    if (!refs.length) return { values: new Map(), assertCurrent() {} }
    const { subject, check } = this.services.access.use(use)
    check()
    const dict = this.dictionary(conversationId)
    const grant = JSON.stringify([subject, nodeId, target, refs])
    const generation = this.useGeneration(conversationId)
    const values = () => {
      signal?.throwIfAborted()
      const result = new Map<string, string>()
      if (!this.activeDictionary(conversationId, dict) || this.current !== policy || this.useGeneration(conversationId) !== generation) throw expired()
      for (const ref of refs) {
        const entry = dict.refs.get(ref)
        if (!entry || entry.value.includes('[REDACTED]') || this.services.redact(entry.value) !== entry.value || contentReferences(entry.value).length) throw expired()
        if (entry.action === 'block') throw new ContentProtectionRejection('privacy_blocked', 'Privacy policy blocks use of this value.', 403)
        result.set(ref, entry.value)
      }
      return result
    }
    const authorize = (resolved: Map<string, string>): ContentAuthorization => ({
      values: resolved,
      assertCurrent() {
        check()
        for (const [ref, value] of values()) if (resolved.get(ref) !== value) throw expired()
      },
    })
    const resolved = values()
    const previous = dict.grants.get(grant)
    if (previous) {
      try { previous() } catch (error) { dict.grants.delete(grant); throw error }
      return authorize(resolved)
    }
    const key = randomBytes(12).toString('hex')
    this.pending.add(key)
    try {
      const safeTarget = (text: string) => this.capture(conversationId, text)
      const display = target.kind === 'file' ? { ...target, path: safeTarget(target.path) }
        : { ...target, cwd: safeTarget(target.cwd), command: safeTarget(target.command) }
      const remember = await this.services.approve({ ...use, nodeId: safeTarget(nodeId), target: display }, refs)
      check()
      const authorized = values()
      if (remember) dict.grants.set(grant, check)
      return authorize(authorized)
    } finally { this.pending.delete(key) }
  }
}
