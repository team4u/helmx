import { randomBytes } from 'node:crypto'
import { contentReferences, HelmxError, type ContentProtection, type ContentRequestScope, type ContentUse } from '@helmx/protocol'
import { compilePrivacy, type PrivacyAction, type PrivacyConfig, type PrivacyKind } from './engine.js'
import type { PrivacyHit, PrivacyRecord } from './contracts.js'

interface Entry { value: string; reference: string; kind: PrivacyKind; action: PrivacyAction }
const referencePattern = /\{\{HX_[A-Z0-9_]+_[a-zA-Z0-9-]+\}\}/g
const expired = () => new HelmxError('privacy_reference_expired', 'Protected value unavailable in this conversation. Supply it again before use.', 409)

/** A short-lived dictionary per conversation. A value seen in a password field must stay hidden when echoed by itself. */
class Dictionary {
  readonly values = new Map<string, Entry>()
  readonly refs = new Map<string, Entry>()
  readonly grants = new Set<string>()
  private size = 0
  private known?: RegExp

  remember(value: string, kind: PrivacyKind, action: PrivacyAction) {
    const previous = this.values.get(value)
    if (previous) {
      if (action === 'block' || (action === 'mask' && previous.action === 'warn')) previous.action = action
      return previous.reference
    }
    if (this.refs.size >= 4096 || this.size + value.length > 1024 * 1024) {
      throw new HelmxError('privacy_capacity', 'This conversation reached its private value limit. Start a new conversation.', 409)
    }
    const reference = `{{HX_${kind}_${randomBytes(12).toString('hex')}}}`
    const entry = { value, reference, kind, action }
    this.values.set(value, entry)
    this.refs.set(reference, entry)
    this.size += value.length
    this.known = undefined
    return reference
  }

  hideKnown(text: string): string {
    if (!text || this.values.size === 0) return text
    if (!this.known) {
      const escaped = [...this.values.keys()].sort((a, b) => b.length - a.length).map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      this.known = new RegExp(`${referencePattern.source}|\\[REDACTED\\]|${escaped.join('|')}`, 'g')
    }
    return text.replace(this.known, value => this.values.get(value)?.reference ?? value)
  }
}

export function bypassProvider(config: PrivacyConfig, { provider, baseUrl }: ContentRequestScope): boolean {
  if (config.maskProviders.includes(provider)) return false
  if (config.skipProviders.includes(provider)) return true
  if (!baseUrl || !['ollama', 'lm-studio', 'lmstudio'].includes(provider)) return false
  try {
    const url = new URL(baseUrl)
    return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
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

export function compilePolicy(config: PrivacyConfig) {
  if (config.skipProviders.some(provider => config.maskProviders.includes(provider))) {
    throw new HelmxError('privacy_config_invalid', 'A provider cannot both skip and require masking.', 400)
  }
  const scan = compilePrivacy(config)
  function capture(dict: Dictionary, text: string, field?: string): string {
    // Scalar tool results carry the field name separately from its value.
    if (field && text && !text.includes('[REDACTED]') && !text.includes('{{HX_') && /(?:password|passwd|secret|token|authorization|api[_-]?key|cookie|private[_-]?key)/i.test(field)) {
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
  return { config, capture }
}

type Policy = ReturnType<typeof compilePolicy>
interface Services {
  approve(use: ContentUse, references: readonly string[]): Promise<boolean>
  redact(text: string): string
  record(id: number, record: PrivacyRecord): void
}

function createProjection(policy: Policy, dict: Dictionary, bypass: boolean, redact: Services['redact']) {
  const used = new Map<string, Entry>()
  return {
    project(text: string): string {
      const safe = redact(text)
      const stored = policy.capture(dict, safe)
      return stored.replace(referencePattern, ref => {
        const entry = dict.refs.get(ref)
        if (!entry) return ref
        if (!bypass) used.set(ref, entry)
        if (!bypass && entry.action !== 'warn') return ref
        // A temporary value may have become a managed credential since it was captured.
        return redact(entry.value)
      })
    },
    hits: () => counts(used.values()),
  }
}

export function preview(policy: Policy, input: string, redact: Services['redact']) {
  const request = createProjection(policy, new Dictionary(), false, redact)
  return { text: request.project(input), hits: request.hits() }
}

export class PrivacyProtection implements ContentProtection {
  private readonly sessions = new Map<number, Dictionary>()
  private policy?: Policy
  readonly pending = new Set<string>()

  constructor(private readonly services: Services) {}

  configure(policy: Policy): void {
    this.policy = policy
    for (const dict of this.sessions.values()) {
      dict.grants.clear()
      for (const entry of dict.values.values()) {
        const action = policy.config.actions[entry.kind]
        // Never disclose an older protected value merely because a finder has been switched off.
        entry.action = action === 'block' || action === 'warn' ? action : 'mask'
      }
    }
  }

  get current() {
    if (!this.policy) throw new HelmxError('privacy_unavailable', 'Privacy protection is unavailable. Nothing was sent.', 503)
    return this.policy
  }

  conversationIds() { return this.sessions.keys() }
  forget(id: number) { this.sessions.delete(id) }
  stop() { this.sessions.clear(); this.policy = undefined }

  private dictionary(id: number | undefined) {
    if (id === undefined) return new Dictionary()
    let dict = this.sessions.get(id)
    if (!dict) { dict = new Dictionary(); this.sessions.set(id, dict) }
    return dict
  }

  capture(id: number | undefined, text: string, field?: string) {
    return this.current.capture(this.dictionary(id), this.services.redact(text), field)
  }

  request(scope: ContentRequestScope) {
    const policy = this.current
    const { conversationId, taskId, attempt, provider } = scope
    const projection = createProjection(policy, this.dictionary(conversationId), bypassProvider(policy.config, scope), this.services.redact)
    return {
      project: projection.project,
      finish: () => {
        if (this.current !== policy) throw new HelmxError('privacy_policy_changed', 'Policy changed during request preparation.', 409)
        const hits = projection.hits()
        if (conversationId && taskId && hits.length) {
          this.services.record(conversationId, { provider, taskId, attempt: attempt ?? 1, at: Date.now(), hits })
        }
        const blocked = hits.filter(hit => hit.action === 'block')
        if (blocked.length) throw new HelmxError('privacy_blocked', `Privacy policy blocked ${blocked.map(hit => hit.kind).join(', ')}. Nothing was sent.`, 403)
      },
    }
  }

  async authorize(use: ContentUse, references: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const { conversationId, nodeId, target, signal } = use
    const dict = this.sessions.get(conversationId)
    const policy = this.current
    if (!dict) throw expired()
    const refs = [...new Set(references)].sort()
    const grant = JSON.stringify([nodeId, target, refs])
    const values = () => {
      signal?.throwIfAborted()
      const result = new Map<string, string>()
      if (this.sessions.get(conversationId) !== dict || this.current !== policy) throw expired()
      for (const ref of refs) {
        const entry = dict.refs.get(ref)
        if (!entry || this.services.redact(entry.value) !== entry.value || contentReferences(entry.value).length) throw expired()
        if (entry.action === 'block') throw new HelmxError('privacy_blocked', 'Privacy policy blocks use of this value.', 403)
        result.set(ref, entry.value)
      }
      return result
    }
    const resolved = values()
    if (!refs.length || dict.grants.has(grant)) return resolved
    const key = randomBytes(12).toString('hex')
    this.pending.add(key)
    try {
      const remember = await this.services.approve(use, refs)
      const authorized = values()
      if (remember) dict.grants.add(grant)
      return authorized
    } finally { this.pending.delete(key) }
  }
}
