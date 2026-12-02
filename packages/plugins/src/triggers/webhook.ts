/**
 * triggers/webhook.ts: the inbound webhook connector.
 *
 * Contract:
 * - Public route POST /webhook/:id (host full path /api/plugins/builtin%3Atriggers/
 *   routes/webhook/:id; public:true skips token auth -- the plugin verifies signatures itself);
 * - HMAC-SHA256: required headers `x-helmx-signature: sha256=<hex>`, `x-helmx-timestamp` (Unix
 *   seconds within ±300s replay window), and `x-helmx-delivery-id` (`^[A-Za-z0-9._:-]{1,128}$`),
 *   signing `${timestamp}.${deliveryId}.${rawBody}` (Buffer-concatenated raw bytes) with timingSafeEqual;
 *   missing/malformed/expired headers or unknown id return uniform 401 unauthorized (no existence oracle,
 *   no secret read before header validation); bounded TTL dedup cache per `${webhookId}:${rev}:${deliveryId}`
 *   persisted in `ctx.kv('webhook-dedup')` returns idempotent 202 `{accepted:true}` without duplicate delivery
 *   across disable/enable or restarts;
 * - The secret lands only in credentials.json pluginSecrets['builtin:triggers']['webhook:<id>']
 *   (0600, via ctx.host.secrets) plus global secrets.addRedaction; the doc stores metadata only;
 * - webhook_create rejects conversation contexts (403 webhook_secret_context_forbidden);
 * - Delivery defaults to isolated automated (`ownedBy: 'helmx'`) runs with retention cap `keepLast`,
 *   or supports `mode: 'dedicated'` (one persistent `helmx` conversation) or explicit `targetConversationId`.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  BodyError,
  HelmxError,
  readBody,
  type HelmxPluginContext,
  type JsonSchema,
  type PluginActionContext,
  type PluginKvHandle,
} from '@helmx/protocol'
import { createKeyedQueue, errorMessageOf, listAllKvEntries } from '../shared-helpers.js'
import {
  MAX_DESCRIPTION,
  MAX_TRIGGER_KEEP_LAST,
  TRIGGERS_PLUGIN_ID,
  assertDescription,
  assertTriggerId,
  assertTriggerTargetPatchSyntax,
  assertWebhookSecret,
  assertWebhooksDoc,
  mergeTriggerTargetPatch,
  normalizeTriggerTargetInput,
  webhookPublicMeta,
  webhookSecretKey,
  type TriggerSessionMode,
  type WebhookMeta,
  type WebhooksDoc,
} from './contracts.js'
import {
  assertTriggerProfileExists,
  buildTriggerDeliveryTarget,
  type DispatchTriggerHelper,
} from './delivery.js'

/** Public webhook request body cap (raw bytes; exceeding gives an explicit 413). */
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024

/** Bounded wait on in-flight public-route requests during disable. */
export const STOP_REQUEST_WAIT_MS = 10_000

const SIGNATURE_HEADER = 'x-helmx-signature'
const TIMESTAMP_HEADER = 'x-helmx-timestamp'
const DELIVERY_ID_HEADER = 'x-helmx-delivery-id'
const SIGNATURE_PREFIX = 'sha256='
const SIGNATURE_FORMAT_RE = /^sha256=[0-9a-f]{64}$/i
const TIMESTAMP_FORMAT_RE = /^(?:0|[1-9]\d{0,15})$/
const DELIVERY_ID_FORMAT_RE = /^[A-Za-z0-9._:-]{1,128}$/
const WEBHOOK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** Anti-replay timestamp tolerance (±300 Unix seconds). */
export const WEBHOOK_REPLAY_WINDOW_SECONDS = 300
/** In-process idempotent delivery deduplication window (10 minutes). */
export const WEBHOOK_DEDUP_TTL_MS = 10 * 60 * 1000
/** Upper bound on cached `(webhookId:deliveryId)` entries in memory. */
export const WEBHOOK_DEDUP_MAX_ENTRIES = 10_000

const WEBHOOK_ID_PROP: JsonSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' }

const WEBHOOK_RECORD_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    webhook: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        rev: { type: 'string' },
        hasSecret: { type: 'boolean' },
        createdAt: { type: 'number' },
      },
      required: ['id', 'rev', 'hasSecret', 'createdAt'],
    },
  },
  required: ['webhook'],
  additionalProperties: false,
}

const WEBHOOK_CREATE_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: WEBHOOK_ID_PROP,
    description: { type: 'string', maxLength: MAX_DESCRIPTION },
    secret: { type: 'string', minLength: 1, maxLength: 512 },
    mode: { type: 'string', enum: ['isolated', 'dedicated'] },
    profileId: { type: 'string', minLength: 1, maxLength: 64 },
    keepLast: { type: 'integer', minimum: 1, maximum: MAX_TRIGGER_KEEP_LAST },
    targetConversationId: { type: 'integer', minimum: 1 },
  },
  required: ['id', 'secret'],
  additionalProperties: false,
}

const WEBHOOK_UPDATE_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: WEBHOOK_ID_PROP,
    description: { type: 'string', maxLength: MAX_DESCRIPTION },
    mode: { type: 'string', enum: ['isolated', 'dedicated'] },
    profileId: { type: 'string', minLength: 1, maxLength: 64 },
    keepLast: { type: 'integer', minimum: 1, maximum: MAX_TRIGGER_KEEP_LAST },
    targetConversationId: { type: 'integer', minimum: 1 },
  },
  required: ['id'],
  additionalProperties: false,
}

const WEBHOOK_LIST_INPUT_SCHEMA: JsonSchema = { type: 'object', properties: {}, additionalProperties: false }

const WEBHOOK_LIST_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { webhooks: { type: 'array' } },
  required: ['webhooks'],
  additionalProperties: false,
}

const WEBHOOK_DELETE_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { id: WEBHOOK_ID_PROP },
  required: ['id'],
  additionalProperties: false,
}

const WEBHOOK_DELETE_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { deleted: { type: 'boolean' } },
  required: ['deleted'],
  additionalProperties: false,
}

export interface RegisterWebhookResult {
  createWebhook(input: CreateWebhookInput, context: PluginActionContext): Promise<{ webhook: WebhookMeta }>
  updateWebhook(input: UpdateWebhookInput): Promise<{ webhook: WebhookMeta }>
  listWebhooks(): { webhooks: WebhookMeta[] }
  deleteWebhook(input: { id: string }): Promise<{ deleted: true }>
  getWebhook(id: string): WebhookMeta | undefined
}

interface CreateWebhookInput {
  id: string
  description?: string
  secret: string
  targetConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
}

interface UpdateWebhookInput {
  id: string
  description?: string
  targetConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
}

interface WebhookStore {
  isActive(): boolean
  assertActive(): void
  readDoc(): WebhooksDoc
  readonly dedup: WebhookDeliveryDedupCache
  trackRequest<T>(run: () => Promise<T>): Promise<T>
  start(): Promise<void>
  stop(): Promise<void>
  liveTasks(): string[]
  persistDedicatedConversationId(id: string, rev: string, conversationId: number): Promise<void>
  createWebhook(input: CreateWebhookInput, context: PluginActionContext): Promise<{ webhook: WebhookMeta }>
  updateWebhook(input: UpdateWebhookInput): Promise<{ webhook: WebhookMeta }>
  listWebhooks(): { webhooks: WebhookMeta[] }
  deleteWebhook(input: { id: string }): Promise<{ deleted: true }>
  getWebhook(id: string): WebhookMeta | undefined
}

class WebhookDeliveryDedupCache {
  private readonly seen = new Map<string, number>()
  private readonly inflight = new Map<string, Promise<boolean>>()

  constructor(
    private readonly ttlMs: number = WEBHOOK_DEDUP_TTL_MS,
    private readonly maxEntries: number = WEBHOOK_DEDUP_MAX_ENTRIES,
    private readonly kv?: PluginKvHandle<number>,
  ) {}

  private deleteKey(key: string): void {
    this.seen.delete(key)
    this.kv?.delete(key)
  }

  private pruneExpired(now: number): void {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= now) this.deleteKey(key)
    }
  }

  hydrate(now: number): void {
    this.seen.clear()
    if (this.kv === undefined) return
    const valid: Array<{ key: string; expiresAt: number }> = []
    for (const entry of listAllKvEntries(this.kv)) {
      if (typeof entry.value !== 'number' || !Number.isFinite(entry.value) || entry.value <= now) {
        this.kv.delete(entry.key)
        continue
      }
      valid.push({ key: entry.key, expiresAt: entry.value })
    }
    valid.sort((a, b) => a.expiresAt - b.expiresAt)
    const overflow = Math.max(0, valid.length - this.maxEntries)
    for (let i = 0; i < overflow; i++) {
      this.kv.delete(valid[i]!.key)
    }
    for (let i = overflow; i < valid.length; i++) {
      const entry = valid[i]!
      this.seen.set(entry.key, entry.expiresAt)
    }
  }

  has(key: string, now: number): boolean {
    let expiresAt = this.seen.get(key)
    if (expiresAt === undefined && this.kv !== undefined) {
      const persisted = this.kv.get(key)
      if (typeof persisted === 'number' && Number.isFinite(persisted) && persisted > now) {
        this.seen.set(key, persisted)
        expiresAt = persisted
      } else if (persisted !== undefined) {
        this.kv.delete(key)
      }
    }
    if (expiresAt === undefined) return false
    if (expiresAt <= now) {
      this.deleteKey(key)
      return false
    }
    return true
  }

  record(key: string, now: number): void {
    this.seen.delete(key)
    if (this.seen.size >= this.maxEntries) {
      this.pruneExpired(now)
      while (this.seen.size >= this.maxEntries) {
        const oldest = this.seen.keys().next().value
        if (oldest === undefined) break
        this.deleteKey(oldest)
      }
    }
    const expiresAt = now + this.ttlMs
    this.seen.set(key, expiresAt)
    this.kv?.set(key, expiresAt)
  }

  getInflight(key: string): Promise<boolean> | undefined {
    return this.inflight.get(key)
  }

  setInflight(key: string, promise: Promise<boolean>): void {
    this.inflight.set(key, promise)
  }

  clearInflight(key: string, promise: Promise<boolean>): void {
    if (this.inflight.get(key) === promise) this.inflight.delete(key)
  }

  deletePrefix(prefix: string): void {
    for (const key of this.seen.keys()) {
      if (key.startsWith(prefix)) this.seen.delete(key)
    }
    if (this.kv === undefined) return
    const keysToDelete: string[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      const page = this.kv.list({ prefix, ...(cursor !== undefined ? { cursor } : {}) })
      for (const item of page.items) {
        if (item.key.startsWith(prefix)) keysToDelete.push(item.key)
      }
      const next = page.nextCursor
      if (next === undefined || next === '' || next === cursor || seenCursors.has(next)) {
        break
      }
      seenCursors.add(next)
      cursor = next
    }
    for (const key of keysToDelete) {
      this.kv.delete(key)
    }
  }

  clearMemory(): void {
    this.seen.clear()
    this.inflight.clear()
  }

  flush(): Promise<void> {
    return this.kv !== undefined ? this.kv.flush() : Promise.resolve()
  }
}

function webhookError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

const acceptedResponse = (): Response =>
  new Response(JSON.stringify({ accepted: true }), {
    status: 202,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })

const unauthorizedWebhookResponse = (): Response =>
  webhookError(
    401,
    'unauthorized',
    `signature verification failed (expected ${SIGNATURE_HEADER}: sha256=<64-hex>, ${TIMESTAMP_HEADER}: <unix-seconds>, ${DELIVERY_ID_HEADER}: <1..128-id>, signing \${timestamp}.\${deliveryId}.\${rawBody})`,
  )

function isValidTimestampWindow(rawTimestamp: string, nowMs: number): boolean {
  if (!TIMESTAMP_FORMAT_RE.test(rawTimestamp)) return false
  const timestampSec = Number(rawTimestamp)
  if (!Number.isSafeInteger(timestampSec)) return false
  const nowSec = Math.floor(nowMs / 1000)
  return Math.abs(nowSec - timestampSec) <= WEBHOOK_REPLAY_WINDOW_SECONDS
}

function verifySignature(
  secret: string,
  timestamp: string,
  deliveryId: string,
  body: Uint8Array,
  header: string,
): boolean {
  if (!SIGNATURE_FORMAT_RE.test(header)) return false
  const hex = header.slice(SIGNATURE_PREFIX.length)
  const preimage = Buffer.concat([Buffer.from(`${timestamp}.${deliveryId}.`, 'utf8'), body])
  const expectedHex = createHmac('sha256', secret).update(preimage).digest('hex')
  const provided = Buffer.from(hex.toLowerCase(), 'utf8')
  const expected = Buffer.from(expectedHex, 'utf8')
  return timingSafeEqual(provided, expected)
}

function decodeWebhookRequestId(url: string): string | Response {
  const pathPart = url.split('?')[0] ?? ''
  const rawId = pathPart.split('/').filter(Boolean).pop()
  try {
    return rawId === undefined ? '' : decodeURIComponent(rawId)
  } catch {
    return webhookError(400, 'invalid_path_encoding', 'the webhook id path segment has invalid encoding')
  }
}

export interface WebhookRequestTracker {
  track<T>(run: () => Promise<T>): Promise<T>
  activeCount(): number
  liveTasks(): string[]
  waitForIdle(timeoutMs?: number): Promise<{ drained: boolean; remaining: number }>
}

/**
 * Tracks in-flight webhook requests with an integer counter incremented before invoking `run`,
 * so synchronous throws inside `run` never leak live tasks and always return a rejected Promise.
 */
export function createWebhookRequestTracker(isActive: () => boolean): WebhookRequestTracker {
  let activeRequestCount = 0
  const idleWaiters = new Set<() => void>()

  const notifyIfIdle = (): void => {
    if (!isActive() && activeRequestCount === 0) {
      for (const notify of [...idleWaiters]) {
        idleWaiters.delete(notify)
        notify()
      }
    }
  }

  return {
    track<T>(run: () => Promise<T>): Promise<T> {
      activeRequestCount += 1
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        activeRequestCount -= 1
        notifyIfIdle()
      }

      let pending: Promise<T>
      try {
        pending = Promise.resolve(run())
      } catch (err) {
        release()
        return Promise.reject(err)
      }
      return pending.finally(release)
    },

    activeCount: () => activeRequestCount,

    liveTasks: (): string[] => {
      if (!isActive()) return []
      return activeRequestCount > 0 ? [`webhook:inflight:${activeRequestCount}`] : []
    },

    async waitForIdle(timeoutMs: number = STOP_REQUEST_WAIT_MS): Promise<{ drained: boolean; remaining: number }> {
      if (activeRequestCount === 0) {
        return { drained: true, remaining: 0 }
      }
      let giveUpTimer: NodeJS.Timeout | undefined
      let onIdle: (() => void) | undefined
      const idle = new Promise<void>((resolve) => {
        onIdle = resolve
        idleWaiters.add(resolve)
      })
      const deadline = new Promise<void>((resolve) => {
        giveUpTimer = setTimeout(resolve, timeoutMs)
        giveUpTimer.unref?.()
      })
      try {
        await Promise.race([idle, deadline])
      } finally {
        if (giveUpTimer !== undefined) clearTimeout(giveUpTimer)
        if (onIdle !== undefined) idleWaiters.delete(onIdle)
      }
      return { drained: activeRequestCount === 0, remaining: activeRequestCount }
    },
  }
}

function buildUpdatedWebhookMeta(
  prev: WebhookMeta,
  input: UpdateWebhookInput,
  description: string | undefined,
): WebhookMeta {
  const nextTarget = mergeTriggerTargetPatch(prev, {
    targetConversationId: input.targetConversationId,
    mode: input.mode,
    profileId: input.profileId,
    keepLast: input.keepLast,
  })
  const nextDescription =
    description === undefined ? prev.description : description === '' ? undefined : description
  return {
    id: prev.id,
    rev: randomUUID(),
    hasSecret: prev.hasSecret,
    ...(nextDescription !== undefined ? { description: nextDescription } : {}),
    ...(nextTarget.targetConversationId !== undefined ? { targetConversationId: nextTarget.targetConversationId } : {}),
    ...(nextTarget.mode !== undefined ? { mode: nextTarget.mode } : {}),
    ...(nextTarget.profileId !== undefined ? { profileId: nextTarget.profileId } : {}),
    ...(nextTarget.keepLast !== undefined ? { keepLast: nextTarget.keepLast } : {}),
    ...(nextTarget.dedicatedConversationId !== undefined
      ? { dedicatedConversationId: nextTarget.dedicatedConversationId }
      : {}),
    createdAt: prev.createdAt,
  }
}

function createWebhookStore(ctx: HelmxPluginContext): WebhookStore {
  const host = ctx.host
  const doc = ctx.doc<WebhooksDoc>('webhooks', { webhooks: [] }, { public: true })
  const mutationQueue = createKeyedQueue<'webhooks'>()
  const readDoc = (): WebhooksDoc => assertWebhooksDoc(doc.get())
  const writeDoc = (next: WebhooksDoc): void => {
    doc.set(assertWebhooksDoc(next))
  }

  const secretRedactions = new Map<string, () => void>()
  const dedupKv = ctx.kv<number>('webhook-dedup')
  const dedup = new WebhookDeliveryDedupCache(WEBHOOK_DEDUP_TTL_MS, WEBHOOK_DEDUP_MAX_ENTRIES, dedupKv)
  let active = false
  const requestTracker = createWebhookRequestTracker(() => active)

  const setSecretRedaction = (id: string, secret: string): void => {
    secretRedactions.get(id)?.()
    secretRedactions.set(id, host.secrets.addRedaction(secret))
  }

  const releaseSecretRedaction = (id: string): void => {
    const release = secretRedactions.get(id)
    if (release !== undefined) {
      secretRedactions.delete(id)
      release()
    }
  }

  const assertActive = (): void => {
    if (!active) {
      throw new HelmxError(
        'plugin_disabled',
        'the builtin:triggers webhook service is disabled; refusing to handle the request',
        409,
        { pluginId: TRIGGERS_PLUGIN_ID },
      )
    }
  }

  return {
    isActive: () => active,
    assertActive,
    readDoc,
    dedup,

    trackRequest<T>(run: () => Promise<T>): Promise<T> {
      return requestTracker.track(run)
    },

    async start(): Promise<void> {
      const metas = readDoc().webhooks
      for (const meta of metas) {
        const secret = await host.secrets.get(webhookSecretKey(meta.id))
        if (secret !== undefined) setSecretRedaction(meta.id, secret)
      }
      dedup.hydrate(Date.now())
      await dedup.flush()
      active = true
    },

    async stop(): Promise<void> {
      active = false
      const { drained, remaining } = await requestTracker.waitForIdle(STOP_REQUEST_WAIT_MS)
      if (!drained) {
        console.error(
          `[triggers] webhook stop exceeded ${STOP_REQUEST_WAIT_MS}ms waiting for in-flight requests; ${remaining} unconverged (slow clients may still be reading the body); continuing disable`,
        )
      }
      for (const release of secretRedactions.values()) release()
      secretRedactions.clear()
      try {
        await dedup.flush()
      } catch (flushErr) {
        console.error(`[triggers] webhook dedup KV flush on stop failed: ${errorMessageOf(flushErr)}`)
      }
      dedup.clearMemory()
      mutationQueue.clear()
    },

    liveTasks: () => requestTracker.liveTasks(),

    async persistDedicatedConversationId(id: string, rev: string, conversationId: number): Promise<void> {
      await mutationQueue.enqueue('webhooks', async () => {
        const current = readDoc()
        const idx = current.webhooks.findIndex((w) => w.id === id && w.rev === rev && w.mode === 'dedicated')
        if (idx < 0 || current.webhooks[idx]?.dedicatedConversationId === conversationId) return
        const prev = current.webhooks[idx]
        if (prev === undefined) return
        const webhooks = [...current.webhooks]
        webhooks[idx] = { ...prev, dedicatedConversationId: conversationId }
        writeDoc({ webhooks })
        await doc.flush()
      })
    },

    async createWebhook(input: CreateWebhookInput, context: PluginActionContext): Promise<{ webhook: WebhookMeta }> {
      if (context.conversationId !== undefined) {
        throw new HelmxError(
          'webhook_secret_context_forbidden',
          'webhook_create carries a plaintext secret; calling from a conversation context (run_action/workflow) is forbidden; configure it via manual HTTP/CLI (helmx webhook create)',
          403,
          { pluginId: TRIGGERS_PLUGIN_ID, conversationId: context.conversationId },
        )
      }
      const id = assertTriggerId('webhook', input.id)
      const secret = assertWebhookSecret(input.secret)
      const rawDescription = input.description === undefined ? undefined : assertDescription(input.description)
      const description =
        rawDescription === undefined
          ? undefined
          : assertDescription(host.redact(rawDescription).replaceAll(secret, '[REDACTED]'))
      const target = normalizeTriggerTargetInput({
        targetConversationId: input.targetConversationId,
        mode: input.mode,
        profileId: input.profileId,
        keepLast: input.keepLast,
      })
      await assertTriggerProfileExists(host.profiles, target.profileId, 'refusing to point at the wrong role')
      const meta: WebhookMeta = {
        id,
        rev: randomUUID(),
        hasSecret: true,
        ...(description !== undefined ? { description } : {}),
        ...(target.targetConversationId !== undefined ? { targetConversationId: target.targetConversationId } : {}),
        ...(target.mode !== undefined ? { mode: target.mode } : {}),
        ...(target.profileId !== undefined ? { profileId: target.profileId } : {}),
        ...(target.keepLast !== undefined ? { keepLast: target.keepLast } : {}),
        createdAt: Date.now(),
      }
      return mutationQueue.enqueue('webhooks', async () => {
        if (readDoc().webhooks.some((w) => w.id === id)) {
          throw new HelmxError('webhook_exists', `webhook '${id}' already exists`, 409, { id })
        }
        try {
          writeDoc({ webhooks: [...readDoc().webhooks, meta] })
          await doc.flush()
          await host.secrets.set(webhookSecretKey(id), secret)
        } catch (secretError) {
          try {
            writeDoc({ webhooks: readDoc().webhooks.filter((w) => w.id !== id) })
            await doc.flush()
          } catch (rollbackError) {
            throw new HelmxError(
              'webhook_create_rollback_failed',
              `webhook '${id}' secret write failed and the doc rollback also failed (a doc entry without a secret remains; the next request will explicitly report the inconsistency -- please verify manually): ${errorMessageOf(rollbackError)}`,
              500,
              { id, secretError: errorMessageOf(secretError) },
            )
          }
          throw secretError
        }
        setSecretRedaction(id, secret)
        return { webhook: webhookPublicMeta(meta) }
      })
    },

    async updateWebhook(input: UpdateWebhookInput): Promise<{ webhook: WebhookMeta }> {
      assertActive()
      const id = assertTriggerId('webhook', input.id)
      const hasPatchField =
        input.description !== undefined ||
        input.mode !== undefined ||
        input.profileId !== undefined ||
        input.keepLast !== undefined ||
        input.targetConversationId !== undefined
      if (!hasPatchField) {
        throw new HelmxError(
          'validation_error',
          'webhook_update requires at least one updatable field besides id',
          400,
          { field: 'id' },
        )
      }
      const rawDescription = input.description === undefined ? undefined : assertDescription(input.description)
      const description =
        rawDescription === undefined
          ? undefined
          : rawDescription === ''
            ? ''
            : assertDescription(host.redact(rawDescription))
      assertTriggerTargetPatchSyntax({
        targetConversationId: input.targetConversationId,
        mode: input.mode,
        profileId: input.profileId,
        keepLast: input.keepLast,
      })
      if (!readDoc().webhooks.some((w) => w.id === id)) {
        throw new HelmxError('not_found', `webhook '${id}' does not exist`, 404, { id })
      }
      await assertTriggerProfileExists(host.profiles, input.profileId, 'refusing to point at the wrong role')
      return mutationQueue.enqueue('webhooks', async () => {
        assertActive()
        const current = readDoc()
        const index = current.webhooks.findIndex((w) => w.id === id)
        const prev = index >= 0 ? current.webhooks[index] : undefined
        if (prev === undefined) {
          throw new HelmxError('not_found', `webhook '${id}' does not exist`, 404, { id })
        }
        const updated = buildUpdatedWebhookMeta(prev, input, description)
        const webhooks = [...current.webhooks]
        webhooks[index] = updated
        writeDoc({ webhooks })
        try {
          await doc.flush()
        } catch (err) {
          writeDoc(current)
          throw err
        }
        return { webhook: webhookPublicMeta(updated) }
      })
    },

    listWebhooks: () => ({ webhooks: readDoc().webhooks.map((w) => webhookPublicMeta(w)) }),

    async deleteWebhook(input: { id: string }): Promise<{ deleted: true }> {
      const id = assertTriggerId('webhook', input.id)
      return mutationQueue.enqueue('webhooks', async () => {
        const current = readDoc()
        if (!current.webhooks.some((w) => w.id === id)) {
          throw new HelmxError('not_found', `webhook '${id}' does not exist`, 404, { id })
        }
        writeDoc({ webhooks: current.webhooks.filter((w) => w.id !== id) })
        try {
          await doc.flush()
        } catch (err) {
          writeDoc(current)
          throw err
        }
        try {
          await host.secrets.delete(webhookSecretKey(id))
        } catch (err) {
          throw new HelmxError(
            'webhook_delete_secret_failed',
            `webhook '${id}' metadata deleted, but secret cleanup failed (left in credentials.json, unusable without an entry -- please verify manually): ${errorMessageOf(err)}`,
            500,
            { id },
          )
        }
        releaseSecretRedaction(id)
        dedup.deletePrefix(`${id}:`)
        await dedup.flush()
        return { deleted: true }
      })
    },

    getWebhook: (id: string) => readDoc().webhooks.find((w) => w.id === id),
  }
}

function safeRedactError(host: HelmxPluginContext['host'], err: unknown): string {
  const raw = errorMessageOf(err)
  try {
    return host.redact(raw)
  } catch {
    return err instanceof HelmxError ? `${err.code}` : 'redaction unavailable'
  }
}

function createWebhookRequestHandler(
  ctx: HelmxPluginContext,
  store: WebhookStore,
  dispatch: DispatchTriggerHelper,
): (request: Request) => Promise<Response> {
  const host = ctx.host
  return async (request: Request): Promise<Response> => {
    store.assertActive()
    if (request.method !== 'POST') {
      return webhookError(404, 'not_found', `the webhook route supports POST only (got ${request.method})`)
    }
    const decodedId = decodeWebhookRequestId(request.url)
    if (typeof decodedId !== 'string') return decodedId
    const id = decodedId

    // Check ALL required auth headers (signature, timestamp window, delivery ID format) BEFORE
    // inspecting webhook metadata or reading secrets so unsigned/malformed/expired probes cannot
    // enumerate IDs or trigger secret I/O.
    const signature = request.headers.get(SIGNATURE_HEADER)
    const timestamp = request.headers.get(TIMESTAMP_HEADER)
    const deliveryId = request.headers.get(DELIVERY_ID_HEADER)
    if (
      signature === null ||
      !SIGNATURE_FORMAT_RE.test(signature) ||
      timestamp === null ||
      !isValidTimestampWindow(timestamp, Date.now()) ||
      deliveryId === null ||
      !DELIVERY_ID_FORMAT_RE.test(deliveryId)
    ) {
      return unauthorizedWebhookResponse()
    }

    if (!WEBHOOK_ID_RE.test(id)) {
      return unauthorizedWebhookResponse()
    }
    const meta = store.readDoc().webhooks.find((w) => w.id === id)
    if (meta === undefined) {
      return unauthorizedWebhookResponse()
    }

    const secret = await host.secrets.get(webhookSecretKey(id))
    if (secret === undefined || secret === '') {
      return webhookError(
        500,
        'webhook_secret_missing',
        `webhook '${id}' is missing its secret (credentials.json and the doc are inconsistent -- please verify manually)`,
      )
    }

    let body: Uint8Array
    try {
      body = await readBody(request, MAX_WEBHOOK_BODY_BYTES)
    } catch (err) {
      if (err instanceof BodyError && err.code === 'body_too_large') {
        return webhookError(413, 'payload_too_large', `webhook body over the cap (${MAX_WEBHOOK_BODY_BYTES} bytes)`)
      }
      return webhookError(400, 'invalid_body', `webhook body read failed: ${safeRedactError(host, err)}`)
    }
    if (!verifySignature(secret, timestamp, deliveryId, body, signature)) {
      return unauthorizedWebhookResponse()
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(body)
    } catch {
      return webhookError(400, 'invalid_body', 'the webhook body is not valid UTF-8')
    }
    const secretAtDispatch = await host.secrets.get(webhookSecretKey(id))
    if (!store.isActive()) {
      return webhookError(409, 'plugin_disabled', 'the builtin:triggers webhook service is disabled; refusing delivery')
    }
    const metaAtDispatch = store.readDoc().webhooks.find((w) => w.id === id)
    if (metaAtDispatch === undefined) {
      return webhookError(404, 'not_found', `webhook does not exist: ${id}`)
    }
    if (secretAtDispatch !== secret || metaAtDispatch.rev !== meta.rev || metaAtDispatch.createdAt !== meta.createdAt) {
      return webhookError(409, 'webhook_changed', 'the webhook configuration changed; please resend with the current secret')
    }

    const dedupKey = `${id}:${metaAtDispatch.rev}:${deliveryId}`
    for (;;) {
      if (store.dedup.has(dedupKey, Date.now())) {
        return acceptedResponse()
      }
      const pending = store.dedup.getInflight(dedupKey)
      if (pending === undefined) break
      const settledOk = await pending
      if (!store.isActive()) {
        return webhookError(409, 'plugin_disabled', 'the builtin:triggers webhook service is disabled; refusing delivery')
      }
      if (settledOk) return acceptedResponse()
    }

    let resolveInflight!: (ok: boolean) => void
    const inflightPromise = new Promise<boolean>((resolve) => {
      resolveInflight = resolve
    })
    store.dedup.setInflight(dedupKey, inflightPromise)
    let dispatched = false
    try {
      const redactedText = host.redact(text)
      await dispatch(
        {
          id: `webhook:${id}:${deliveryId}`,
          requestId: `trigger:webhook:${id}:${metaAtDispatch.rev}:${timestamp}:${deliveryId}`,
          source: `webhook:${id}`,
          text: redactedText,
          whenBusy: 'followUp',
          ...(metaAtDispatch.targetConversationId !== undefined
            ? { targetConversationId: metaAtDispatch.targetConversationId }
            : {}),
          createdAt: Date.now(),
        },
        buildTriggerDeliveryTarget({
          triggerKind: 'webhook',
          id: metaAtDispatch.id,
          description: metaAtDispatch.description,
          targetConversationId: metaAtDispatch.targetConversationId,
          mode: metaAtDispatch.mode,
          profileId: metaAtDispatch.profileId,
          keepLast: metaAtDispatch.keepLast,
          dedicatedConversationId: metaAtDispatch.dedicatedConversationId,
          onDedicatedConversationId: (conversationId) =>
            store.persistDedicatedConversationId(metaAtDispatch.id, metaAtDispatch.rev, conversationId),
        }),
      )
      store.dedup.record(dedupKey, Date.now())
      try {
        await store.dedup.flush()
      } catch (flushErr) {
        console.error(`[triggers] webhook dedup KV flush failed: ${safeRedactError(host, flushErr)}`)
      }
      dispatched = true
    } catch (err) {
      if (err instanceof HelmxError && (err.code === 'runtime_closing' || err.code === 'not_found')) {
        return webhookError(err.status, err.code, err.message)
      }
      return webhookError(500, 'webhook_dispatch_failed', `trigger delivery failed: ${safeRedactError(host, err)}`)
    } finally {
      store.dedup.clearInflight(dedupKey, inflightPromise)
      resolveInflight(dispatched)
    }
    return acceptedResponse()
  }
}

function registerWebhookActions(ctx: HelmxPluginContext, store: WebhookStore): void {
  ctx.action<CreateWebhookInput, { webhook: WebhookMeta }>({
    id: 'webhook_create',
    description:
      'Create a webhook inbound endpoint (HMAC-SHA256 verified); defaults to isolated automated sessions with keepLast=10, or dedicated / explicit targetConversationId; secret is CLI/HTTP-only',
    exposeToPrompt: false,
    scope: { conversationIds: [] },
    cli: { command: ['webhook', 'create'] },
    inputSchema: WEBHOOK_CREATE_INPUT_SCHEMA,
    outputSchema: WEBHOOK_RECORD_OUTPUT_SCHEMA,
    handler: (input, context) => store.createWebhook(input, context),
  })

  ctx.action<UpdateWebhookInput, { webhook: WebhookMeta }>({
    id: 'webhook_update',
    description:
      'Update webhook endpoint metadata or delivery target (description, mode, profileId, keepLast, targetConversationId); secret is untouched and cannot be passed here',
    exposeToPrompt: false,
    cli: { command: ['webhook', 'update'] },
    inputSchema: WEBHOOK_UPDATE_INPUT_SCHEMA,
    outputSchema: WEBHOOK_RECORD_OUTPUT_SCHEMA,
    handler: (input) => store.updateWebhook(input),
  })

  ctx.action<Record<string, never>, { webhooks: WebhookMeta[] }>({
    id: 'webhook_list',
    description: 'List all webhook endpoint metadata (no secrets)',
    exposeToPrompt: false,
    idempotent: true,
    cli: { command: ['webhook', 'list'] },
    inputSchema: WEBHOOK_LIST_INPUT_SCHEMA,
    outputSchema: WEBHOOK_LIST_OUTPUT_SCHEMA,
    handler: () => store.listWebhooks(),
  })

  ctx.action<{ id: string }, { deleted: true }>({
    id: 'webhook_delete',
    description: 'Delete a webhook endpoint (incl. secret cleanup)',
    exposeToPrompt: false,
    cli: { command: ['webhook', 'delete'] },
    inputSchema: WEBHOOK_DELETE_INPUT_SCHEMA,
    outputSchema: WEBHOOK_DELETE_OUTPUT_SCHEMA,
    handler: (input) => store.deleteWebhook(input),
  })

  ctx.service({
    id: 'triggers-webhooks',
    start: () => store.start(),
    stop: () => store.stop(),
    liveTasks: () => store.liveTasks(),
    inUse: () =>
      store.readDoc().webhooks.map((w) => ({
        kind: 'webhook_endpoint',
        id: w.id,
        label: `Webhook endpoint "${w.id}"`,
      })),
  })
}

export function registerWebhook(
  ctx: HelmxPluginContext,
  shared: { dispatch: DispatchTriggerHelper },
): RegisterWebhookResult {
  const store = createWebhookStore(ctx)
  const handleWebhookRequest = createWebhookRequestHandler(ctx, store, shared.dispatch)

  ctx.route({
    method: 'POST',
    path: '/webhook/:id',
    public: true,
    handler(request) {
      return store.trackRequest(() => handleWebhookRequest(request)).catch((err: unknown) => {
        if (err instanceof HelmxError) {
          if (err.code === 'triggers_doc_corrupt') return webhookError(500, err.code, err.message)
          if (err.code === 'plugin_disabled' || err.code === 'plugin_host_disposed' || err.code === 'plugin_context_expired') {
            return webhookError(409, err.code, err.message)
          }
        }
        return webhookError(500, 'webhook_internal_error', `webhook handling failed: ${safeRedactError(ctx.host, err)}`)
      })
    },
  })

  registerWebhookActions(ctx, store)

  return {
    createWebhook: (input, context) => store.createWebhook(input, context),
    updateWebhook: (input) => store.updateWebhook(input),
    listWebhooks: () => store.listWebhooks(),
    deleteWebhook: (input) => store.deleteWebhook(input),
    getWebhook: (id: string) => store.getWebhook(id),
  }
}
