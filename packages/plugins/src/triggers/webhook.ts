/**
 * triggers/webhook.ts: HMAC-SHA256 verified inbound webhook connector (`POST /webhook/:id`)
 * with replay window, persistent KV delivery dedup, and secret isolation in `credentials.json`.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  BodyError, HelmxError, SCHEMA_PRIMITIVES, assertJsonSafe, readBody, s,
  type HelmxPluginContext, type Infer, type PluginKvHandle, type Schema,
} from '@helmx/protocol'
import { assertRunAccess } from '../workflow/runs/access.js'
import { createSerialQueue, errorMessageOf, listAllKvEntries, reportPluginError } from '../shared-helpers.js'
import {
  TRIGGER_ID_SCHEMA, TRIGGER_ID_INPUT, TRIGGER_DELETE_OUTPUT, bindsTarget, hasTargetPatch, triggerActions,
  MAX_DESCRIPTION, MAX_TRIGGER_KEEP_LAST, TRIGGERS_PLUGIN_ID, TRIGGER_ID_RE,
  assertDescription, assertTriggerId, assertTriggerTargetPatchSyntax, assertWebhookSecret,
  EXPECTED_TRIGGER_REV, assertTriggerRevision, replyAddress, WORKFLOW_TARGET_INPUT, assertWebhooksDoc, mergeTriggerTargetPatch, normalizeTriggerTargetInput, pickTriggerTarget,
  triggerRequestPrefix, webhookPublicMeta, webhookSecretKey,
  type WebhookMeta, type WebhooksDoc,
} from './contracts.js'
import { assertReadable, assertTriggerAccess, authorizeTrigger, triggerDocument, triggerUsages, visibleTriggers, withTriggerAccess, type RecheckDelivery } from './access.js'
import { assertTriggerProfileExists, buildTriggerDeliveryTarget, runOnce, type DispatchTriggerHelper } from './delivery.js'
import { launchWorkflow, shouldNotifyLaunchFailure, workflowProvider } from './workflow.js'

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024
export const STOP_REQUEST_WAIT_MS = 10_000
export const WEBHOOK_REPLAY_WINDOW_SECONDS = 300
export const WEBHOOK_DEDUP_TTL_MS = 10 * 60 * 1000
export const WEBHOOK_DEDUP_MAX_ENTRIES = 10_000

const SIGNATURE_HEADER = 'x-helmx-signature'
const TIMESTAMP_HEADER = 'x-helmx-timestamp'
const DELIVERY_ID_HEADER = 'x-helmx-delivery-id'
const SIGNATURE_PREFIX = 'sha256='
const SIGNATURE_FORMAT_RE = /^sha256=[0-9a-f]{64}$/i
const TIMESTAMP_FORMAT_RE = /^(?:0|[1-9]\d{0,15})$/
const DELIVERY_ID_FORMAT_RE = /^[A-Za-z0-9._:-]{1,128}$/

const WEBHOOK_RECORD_OUTPUT_SCHEMA = s.object({
  webhook: s.object({ id: s.string(), rev: s.string(), hasSecret: s.boolean(), createdAt: s.number() }, { additionalProperties: true }),
})
const WEBHOOK_BASE_INPUT_SCHEMA = s.object({
  id: TRIGGER_ID_SCHEMA,
  description: s.optional(s.string({ maxLength: MAX_DESCRIPTION })),
  mode: s.optional(s.enum(['isolated', 'dedicated'] as const)),
  profileId: s.optional(s.string({ minLength: 1, maxLength: 64 })),
  keepLast: s.optional(s.integer({ minimum: 1, maximum: MAX_TRIGGER_KEEP_LAST })),
  targetConversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
  ...WORKFLOW_TARGET_INPUT,
  passPayload: s.optional(s.boolean({ description: 'Pass signed JSON as args.webhook. Requires a workflow with a declared webhook input. Default: false.' })),
  replyToConversationId: replyAddress,
})
const WEBHOOK_UPDATE_INPUT_SCHEMA = s.extend(WEBHOOK_BASE_INPUT_SCHEMA, { expectedRev: EXPECTED_TRIGGER_REV })
const WEBHOOK_CREATE_INPUT_SCHEMA = s.extend(WEBHOOK_BASE_INPUT_SCHEMA, { secret: s.string({ minLength: 1, maxLength: 512 }) })
const WEBHOOK_LIST_OUTPUT_SCHEMA: Schema<{ webhooks: object[] }> = s.object({ webhooks: s.array(s.anyObject()) })

type CreateWebhookInput = Infer<typeof WEBHOOK_CREATE_INPUT_SCHEMA>
type UpdateWebhookInput = Infer<typeof WEBHOOK_UPDATE_INPUT_SCHEMA>

export interface RegisterWebhookResult extends Pick<ReturnType<typeof createWebhookStore>,
  'createWebhook' | 'updateWebhook' | 'listWebhooks' | 'deleteWebhook' | 'getWebhook'
> {}

class WebhookDeliveryDedupCache {
  private readonly seen = new Map<string, number>()
  private readonly inflight = new Map<string, Promise<void>>()

  constructor(private readonly kv: PluginKvHandle<number>) {}

  private deleteKey(key: string): void {
    this.seen.delete(key)
    this.kv.delete(key)
  }

  hydrate(now: number): void {
    this.seen.clear()
    const entries = listAllKvEntries(this.kv).filter(({ key, value }) => {
      if (Number.isFinite(value) && value > now) return true
      this.kv.delete(key)
      return false
    }).sort((a, b) => a.value - b.value)
    for (const [index, { key, value }] of entries.entries()) {
      if (index < entries.length - WEBHOOK_DEDUP_MAX_ENTRIES) this.kv.delete(key)
      else this.seen.set(key, value)
    }
  }

  private has(key: string, now: number): boolean {
    const expiry = this.seen.get(key) ?? this.kv.get(key)
    if (expiry === undefined) return false
    if (Number.isFinite(expiry) && expiry > now) {
      this.seen.set(key, expiry)
      return true
    }
    this.deleteKey(key)
    return false
  }

  record(key: string, now: number): void {
    const expiresAt = now + WEBHOOK_DEDUP_TTL_MS
    this.seen.delete(key)
    if (this.seen.size >= WEBHOOK_DEDUP_MAX_ENTRIES) {
      for (const [k, exp] of this.seen) if (exp <= now) this.deleteKey(k)
      while (this.seen.size >= WEBHOOK_DEDUP_MAX_ENTRIES) this.deleteKey(this.seen.keys().next().value!)
    }
    this.seen.set(key, expiresAt)
    this.kv.set(key, expiresAt)
  }

  // Waiters may retry a failed delivery. A successful owner records the TTL before releasing them.
  async deliver(key: string, active: () => boolean, send: () => Promise<void>): Promise<boolean> {
    for (;;) {
      if (this.has(key, Date.now())) return true
      const pending = this.inflight.get(key)
      if (!pending) break
      const delivered = await pending.then(() => true, () => false)
      if (!active()) return false
      if (delivered) return true
    }
    await runOnce(this.inflight, key, send)
    return true
  }

  deletePrefix(prefix: string): void {
    for (const key of this.seen.keys()) if (key.startsWith(prefix)) this.seen.delete(key)
    const keys: string[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      const page = this.kv.list({ prefix, ...(cursor !== undefined ? { cursor } : {}) })
      for (const item of page.items) if (item.key.startsWith(prefix)) keys.push(item.key)
      const next = page.nextCursor
      if (!next || next === cursor || seenCursors.has(next)) break
      seenCursors.add(next)
      cursor = next
    }
    for (const key of keys) this.kv.delete(key)
  }

  clearMemory(): void { this.seen.clear(); this.inflight.clear() }
  flush(): Promise<void> { return this.kv.flush() }
}

const jsonResp = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
const webhookError = (status: number, code: string, message: string): Response => jsonResp(status, { error: { code, message } })
const acceptedResponse = (runId?: string): Response => jsonResp(202, { accepted: true, ...(runId !== undefined ? { runId } : {}) })
const unauthorizedWebhookResponse = (): Response =>
  webhookError(
    401,
    'unauthorized',
    `signature verification failed (expected ${SIGNATURE_HEADER}: sha256=<64-hex>, ${TIMESTAMP_HEADER}: <unix-seconds>, ${DELIVERY_ID_HEADER}: <1..128-id>, signing \${timestamp}.\${deliveryId}.\${rawBody})`,
  )

function parseAuthHeaders(headers: Headers, nowMs: number): { signature: string; timestamp: string; deliveryId: string } | undefined {
  const signature = headers.get(SIGNATURE_HEADER)
  const timestamp = headers.get(TIMESTAMP_HEADER)
  const deliveryId = headers.get(DELIVERY_ID_HEADER)
  if (!signature || !SIGNATURE_FORMAT_RE.test(signature) || !timestamp || !TIMESTAMP_FORMAT_RE.test(timestamp)) return undefined
  const tsSec = Number(timestamp)
  if (!Number.isSafeInteger(tsSec) || Math.abs(Math.floor(nowMs / 1000) - tsSec) > WEBHOOK_REPLAY_WINDOW_SECONDS) return undefined
  if (!deliveryId || !DELIVERY_ID_FORMAT_RE.test(deliveryId)) return undefined
  return { signature, timestamp, deliveryId }
}

function verifySignature(secret: string, timestamp: string, deliveryId: string, body: Uint8Array, header: string): boolean {
  if (!SIGNATURE_FORMAT_RE.test(header)) return false
  const hex = header.slice(SIGNATURE_PREFIX.length)
  const preimage = Buffer.concat([Buffer.from(`${timestamp}.${deliveryId}.`, 'utf8'), body])
  const expectedHex = createHmac('sha256', secret).update(preimage).digest('hex')
  return timingSafeEqual(Buffer.from(hex.toLowerCase(), 'utf8'), Buffer.from(expectedHex, 'utf8'))
}

function decodeWebhookRequestId(url: string): string | Response {
  const rawId = (url.split('?')[0] ?? '').split('/').filter(Boolean).pop()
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

export function createWebhookRequestTracker(isActive: () => boolean): WebhookRequestTracker {
  let activeRequestCount = 0
  const idleWaiters = new Set<() => void>()
  return {
    async track<T>(run: () => Promise<T>): Promise<T> {
      activeRequestCount++
      try { return await run() } finally {
        activeRequestCount--
        if (!isActive() && !activeRequestCount) {
          for (const notify of idleWaiters) notify()
          idleWaiters.clear()
        }
      }
    },
    activeCount: () => activeRequestCount,
    liveTasks: () => (isActive() && activeRequestCount > 0 ? [`webhook:inflight:${activeRequestCount}`] : []),
    async waitForIdle(timeoutMs: number = STOP_REQUEST_WAIT_MS) {
      if (activeRequestCount === 0) return { drained: true, remaining: 0 }
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          idleWaiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, timeoutMs)
        timer.unref?.()
        idleWaiters.add(done)
      })
      return { drained: activeRequestCount === 0, remaining: activeRequestCount }
    },
  }
}

function createWebhookStore(ctx: HelmxPluginContext) {
  const { host } = ctx
  const doc = triggerDocument<WebhooksDoc>(ctx, 'webhooks', { webhooks: [] })
  const mutationQueue = createSerialQueue()
  const readDoc = (): WebhooksDoc => assertWebhooksDoc(doc.get())
  const writeDoc = (next: WebhooksDoc): void => doc.set(assertWebhooksDoc(next))
  const commitDoc = async (prev: WebhooksDoc, next: WebhooksDoc): Promise<void> => {
    writeDoc(next)
    try { await doc.flush() } catch (err) { writeDoc(prev); throw err }
  }

  const getWebhook = (id: string, current = readDoc()) => current.webhooks.find(w => w.id === id)
  const requireWebhook = (id: string, current = readDoc()) => {
    const webhook = getWebhook(id, current)
    if (!webhook) throw new HelmxError('not_found', `webhook '${id}' does not exist`, 404, { id })
    return webhook
  }
  const secretRedactions = new Map<string, () => void>()
  const dedup = new WebhookDeliveryDedupCache(ctx.kv<number>('webhook-dedup'))
  let active = false
  const requestTracker = createWebhookRequestTracker(() => active)

  const setSecretRedaction = (id: string, secret: string): void => {
    secretRedactions.get(id)?.()
    secretRedactions.set(id, host.secrets.addRedaction(secret))
  }
  const assertActive = (): void => {
    if (!active) {
      throw new HelmxError('plugin_disabled', 'the builtin:triggers webhook service is disabled; refusing to handle the request', 409, { pluginId: TRIGGERS_PLUGIN_ID })
    }
  }

  return {
    isActive: () => active,
    assertActive,
    readDoc,
    dedup,
    trackRequest: requestTracker.track,
    liveTasks: requestTracker.liveTasks,

    async start(): Promise<void> {
      for (const meta of readDoc().webhooks) {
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
        console.error(`[triggers] webhook stop exceeded ${STOP_REQUEST_WAIT_MS}ms waiting for in-flight requests; ${remaining} unconverged (slow clients may still be reading the body); continuing disable`)
      }
      for (const release of secretRedactions.values()) release()
      secretRedactions.clear()
      try { await dedup.flush() } catch (err) { console.error(`[triggers] webhook dedup KV flush on stop failed: ${errorMessageOf(err)}`) }
      dedup.clearMemory()
    },

    async persistDedicatedConversationId(id: string, rev: string, conversationId: number): Promise<void> {
      await mutationQueue.enqueue(async () => {
        const current = readDoc()
        const prev = getWebhook(id, current)
        if (prev?.rev !== rev || prev.mode !== 'dedicated' || prev.dedicatedConversationId === conversationId) return
        writeDoc({ webhooks: current.webhooks.map(w => w === prev ? { ...w, dedicatedConversationId: conversationId } : w) })
        await doc.flush()
      })
    },

    async updateLaunchError(meta: WebhookMeta, lastError: string | undefined): Promise<boolean> {
      return mutationQueue.enqueue(async () => {
        const current = readDoc()
        const previous = getWebhook(meta.id, current)
        if (!active || previous?.rev !== meta.rev || previous.lastError === lastError) return false
        const { lastError: _oldError, ...updated } = previous
        await commitDoc(current, { webhooks: current.webhooks.map(w => w === previous
          ? { ...updated, ...(lastError !== undefined ? { lastError } : {}) } : w) })
        return true
      })
    },

    async createWebhook(input: CreateWebhookInput): Promise<{ webhook: WebhookMeta }> {
      const id = assertTriggerId('webhook', input.id)
      const secret = assertWebhookSecret(input.secret)
      const rawDesc = input.description === undefined ? undefined : assertDescription(input.description)
      const description = rawDesc === undefined ? undefined : assertDescription(host.redact(rawDesc).replaceAll(secret, '[REDACTED]'))
      const target = normalizeTriggerTargetInput(input)
      await assertTriggerProfileExists(host.profiles, target.profileId, 'refusing to point at the wrong role')
      const meta: WebhookMeta = {
        id, rev: randomUUID(), hasSecret: true,
        ...(description !== undefined ? { description } : {}),
        ...pickTriggerTarget(target),
        createdAt: Date.now(),
      }
      return mutationQueue.enqueue(async () => {
        if (getWebhook(id)) throw new HelmxError('webhook_exists', `webhook '${id}' already exists`, 409, { id })
        const delegation = authorizeTrigger(ctx, 'webhook', meta)
        try {
          writeDoc({ webhooks: [...readDoc().webhooks, { ...meta, delegation }] })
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
        assertReadable(host, 'webhook', meta)
        return { webhook: webhookPublicMeta(meta) }
      })
    },

    async updateWebhook(input: UpdateWebhookInput): Promise<{ webhook: WebhookMeta }> {
      assertActive()
      const id = assertTriggerId('webhook', input.id)
      if (input.description === undefined && !hasTargetPatch(input)) {
        throw new HelmxError('validation_error', 'webhook_update requires at least one updatable field besides id', 400, { field: 'id' })
      }
      const rawDesc = input.description === undefined ? undefined : assertDescription(input.description)
      const description = rawDesc === undefined ? undefined : rawDesc === '' ? '' : assertDescription(host.redact(rawDesc))
      assertTriggerTargetPatchSyntax(input)
      requireWebhook(id)
      await assertTriggerProfileExists(host.profiles, input.profileId, 'refusing to point at the wrong role')
      return mutationQueue.enqueue(async () => {
        assertActive()
        const current = readDoc()
        const prev = requireWebhook(id, current)
        assertTriggerRevision(prev, input.expectedRev)
        const nextDesc = description === undefined ? prev.description : description === '' ? undefined : description
        const target = { id, ...mergeTriggerTargetPatch(prev, input) }
        const delegation = authorizeTrigger(ctx, 'webhook', target, prev, bindsTarget(input))
        const updated = {
          delegation,
          id: prev.id, rev: randomUUID(), hasSecret: prev.hasSecret,
          ...(nextDesc !== undefined ? { description: nextDesc } : {}),
          ...pickTriggerTarget(target),
          ...(prev.lastError !== undefined && !hasTargetPatch(input) ? { lastError: prev.lastError } : {}),
          createdAt: prev.createdAt,
        }
        await commitDoc(current, { webhooks: current.webhooks.map(w => w === prev ? updated : w) })
        assertReadable(host, 'webhook', updated)
        return { webhook: webhookPublicMeta(updated) }
      })
    },

    listWebhooks: (caller?: number) => ({ webhooks: visibleTriggers(host, 'webhook', readDoc().webhooks, caller).map(webhookPublicMeta) }),

    async deleteWebhook(input: { id: string }): Promise<{ deleted: true }> {
      const id = assertTriggerId('webhook', input.id)
      return mutationQueue.enqueue(async () => {
        const current = readDoc()
        assertTriggerAccess(host, 'webhook', id, 'manage')
        requireWebhook(id, current)
        await commitDoc(current, { webhooks: current.webhooks.filter((w) => w.id !== id) })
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
        secretRedactions.get(id)?.()
        secretRedactions.delete(id)
        dedup.deletePrefix(`${id}:`)
        await dedup.flush()
        return { deleted: true }
      })
    },

    getWebhook: (id: string) => getWebhook(id),
  }
}

type WebhookStore = ReturnType<typeof createWebhookStore>

function safeRedactError(host: HelmxPluginContext['host'], err: unknown): string {
  try { return host.redact(errorMessageOf(err)) } catch { return err instanceof HelmxError ? err.code : 'redaction unavailable' }
}

function createWebhookRequestHandler(
  ctx: HelmxPluginContext,
  store: WebhookStore,
  dispatch: DispatchTriggerHelper,
): (request: Request) => Promise<Response> {
  const { host } = ctx
  const workflowStarts = new Map<string, Promise<string>>()
  const disabledResp = () => webhookError(409, 'plugin_disabled', 'the builtin:triggers webhook service is disabled; refusing delivery')

  return async (request: Request): Promise<Response> => {
    store.assertActive()
    if (request.method !== 'POST') return webhookError(404, 'not_found', `the webhook route supports POST only (got ${request.method})`)
    const id = decodeWebhookRequestId(request.url)
    if (typeof id !== 'string') return id

    // Validate all required auth headers BEFORE inspecting webhook metadata or reading secrets.
    const auth = parseAuthHeaders(request.headers, Date.now())
    if (!auth || !TRIGGER_ID_RE.test(id)) return unauthorizedWebhookResponse()
    const meta = store.getWebhook(id)
    if (!meta) return unauthorizedWebhookResponse()

    const secret = await host.secrets.get(webhookSecretKey(id))
    if (!secret) {
      return webhookError(500, 'webhook_secret_missing', `webhook '${id}' is missing its secret (credentials.json and the doc are inconsistent -- please verify manually)`)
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
    if (!verifySignature(secret, auth.timestamp, auth.deliveryId, body, auth.signature)) return unauthorizedWebhookResponse()

    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(body)
    } catch {
      return webhookError(400, 'invalid_body', 'the webhook body is not valid UTF-8')
    }

    const secretAtDispatch = await host.secrets.get(webhookSecretKey(id))
    if (!store.isActive()) return disabledResp()
    const metaAtDispatch = store.getWebhook(id)
    if (!metaAtDispatch) return webhookError(404, 'not_found', `webhook does not exist: ${id}`)
    if (secretAtDispatch !== secret || metaAtDispatch.rev !== meta.rev || metaAtDispatch.createdAt !== meta.createdAt) {
      return webhookError(409, 'webhook_changed', 'the webhook configuration changed; please resend with the current secret')
    }

    return withTriggerAccess(host, 'webhook', metaAtDispatch, recheck => deliver(metaAtDispatch, auth, text, recheck))
  }

  async function deliver(metaAtDispatch: WebhookMeta, auth: { deliveryId: string; timestamp: string }, text: string, recheck: RecheckDelivery): Promise<Response> {
    const { id } = metaAtDispatch
    if (metaAtDispatch.workflowPresetId !== undefined) {
      const deliveryId = createHash('sha256').update(auth.deliveryId).digest('hex')
      const key = `${id}:${metaAtDispatch.rev}:${deliveryId}`
      try {
        const previous = workflowProvider(ctx)?.findDelivery(id, metaAtDispatch.rev, deliveryId, Date.now() - WEBHOOK_DEDUP_TTL_MS)
        if (previous !== undefined) {
          assertRunAccess(host, previous, 'read')
          return acceptedResponse(previous)
        }
        const runId = await runOnce(workflowStarts, key, async () => {
          let payload: unknown
          if (metaAtDispatch.passPayload) {
            let parsed: unknown
            try { parsed = JSON.parse(text) } catch { throw new HelmxError('invalid_webhook_payload', 'Expected a JSON request body', 400) }
            payload = assertJsonSafe(parsed, { path: 'webhook', code: 'invalid_webhook_payload', redact: (value) => host.redact(value), maxDepth: 64, maxNodes: 20_000 })
          }
          recheck()
          const run = await launchWorkflow(ctx, 'webhook', metaAtDispatch, deliveryId, payload)
          // The run is already durable. A diagnostic write must not change the acknowledgement.
          try { await store.updateLaunchError(metaAtDispatch, undefined) } catch (err) {
            console.error(`[triggers] webhook launch diagnostic flush failed: ${safeRedactError(host, err)}`)
          }
          return run.id
        })
        recheck()
        assertRunAccess(host, runId, 'read')
        return acceptedResponse(runId)
      } catch (err) {
        if (err instanceof HelmxError && (err.code === 'resource_forbidden' || err.code === 'config_corrupt')) throw err
        const code = err instanceof HelmxError ? err.code : 'webhook_dispatch_failed'
        const status = err instanceof HelmxError ? err.status : 500
        const message = safeRedactError(host, err).slice(0, 500)
        const invalidPayload = code === 'invalid_webhook_payload'
        if (!invalidPayload) {
          try {
            if (await store.updateLaunchError(metaAtDispatch, message)) {
              reportPluginError(host, { logTag: 'triggers', title: 'Webhook workflow launch failed', detail: 'Check Trigger Manager for details.', notify: shouldNotifyLaunchFailure(metaAtDispatch, err) })
            }
          } catch (writeErr) {
            console.error(`[triggers] webhook launch diagnostic flush failed: ${safeRedactError(host, writeErr)}`)
          }
        }
        return webhookError(status, code, invalidPayload ? message : 'The workflow could not be started. Check Trigger Manager for details.')
      }
    }

    const dedupKey = `${id}:${metaAtDispatch.rev}:${auth.deliveryId}`
    try {
      const accepted = await store.dedup.deliver(dedupKey, store.isActive, async () => {
        recheck()
        if (store.getWebhook(id)?.rev !== metaAtDispatch.rev) throw new HelmxError('webhook_changed', 'Webhook changed during delivery', 409)
        await dispatch(
          {
            id: `webhook:${id}:${auth.deliveryId}`,
            requestId: `${triggerRequestPrefix('webhook', id)}${metaAtDispatch.rev}:${auth.timestamp}:${auth.deliveryId}`,
            source: `webhook:${id}`,
            text: host.redact(text),
            createdAt: Date.now(),
          },
          buildTriggerDeliveryTarget({
            triggerKind: 'webhook',
            ...metaAtDispatch,
            onDedicatedConversationId: (conversationId) =>
              store.persistDedicatedConversationId(metaAtDispatch.id, metaAtDispatch.rev, conversationId),
          }),
          recheck,
        )
        store.dedup.record(dedupKey, Date.now())
        try { await store.dedup.flush() } catch (err) { console.error(`[triggers] webhook dedup KV flush failed: ${safeRedactError(host, err)}`) }
      })
      return accepted ? acceptedResponse() : disabledResp()
    } catch (err) {
      if (err instanceof HelmxError && (err.code === 'resource_forbidden' || err.code === 'config_corrupt')) throw err
      if (err instanceof HelmxError && (err.code === 'runtime_closing' || err.code === 'not_found' || err.code === 'webhook_changed')) {
        return webhookError(err.status, err.code, err.message)
      }
      return webhookError(500, 'webhook_dispatch_failed', `trigger delivery failed: ${safeRedactError(host, err)}`)
    }
  }
}

export function registerWebhook(ctx: HelmxPluginContext, shared: { dispatch: DispatchTriggerHelper }): RegisterWebhookResult {
  const store = createWebhookStore(ctx)
  const handleWebhookRequest = createWebhookRequestHandler(ctx, store, shared.dispatch)

  ctx.route({
    method: 'POST',
    path: '/webhook/:id',
    public: true,
    handler: (request) =>
      store.trackRequest(() => handleWebhookRequest(request)).catch((err: unknown) => {
        if (err instanceof HelmxError) {
          if (err.code === 'resource_forbidden' || err.code === 'config_corrupt') return webhookError(err.status, err.code, 'Webhook delivery is not authorized')
          if (err.code === 'triggers_doc_corrupt') return webhookError(500, err.code, err.message)
          if (err.code === 'plugin_disabled' || err.code === 'plugin_host_disposed' || err.code === 'plugin_context_expired') {
            return webhookError(409, err.code, err.message)
          }
        }
        return webhookError(500, 'webhook_internal_error', `webhook handling failed: ${safeRedactError(ctx.host, err)}`)
      }),
  })

  const action = triggerActions(ctx, 'webhook')
  action('create', WEBHOOK_CREATE_INPUT_SCHEMA, WEBHOOK_RECORD_OUTPUT_SCHEMA, {
    description: 'Create an HMAC-SHA256 webhook with a write-only secret. Defaults to isolated sessions with keepLast=10. Also supports dedicated sessions, targetConversationId, or workflowPresetId.',
    handler: store.createWebhook,
  })
  action('update', WEBHOOK_UPDATE_INPUT_SCHEMA, WEBHOOK_RECORD_OUTPUT_SCHEMA, {
    description: 'Update webhook endpoint metadata or delivery target (including workflowPresetId, passPayload and notify); secret is untouched and cannot be passed here',
    handler: store.updateWebhook,
  })
  action('list', SCHEMA_PRIMITIVES.emptyObject, WEBHOOK_LIST_OUTPUT_SCHEMA, {
    description: 'List visible webhook endpoint metadata (no secrets)',
    idempotent: true,
    handler: () => store.listWebhooks(),
  })
  action('delete', TRIGGER_ID_INPUT, TRIGGER_DELETE_OUTPUT, {
    description: 'Delete a webhook endpoint (incl. secret cleanup)',
    handler: store.deleteWebhook,
  })

  ctx.service({
    id: 'triggers-webhooks',
    start: () => store.start(),
    stop: () => store.stop(),
    liveTasks: () => store.liveTasks(),
    inUse: () => triggerUsages(ctx.host, 'webhook', store.readDoc().webhooks, w => `Webhook endpoint "${w.id}"`),
  })

  const { createWebhook, updateWebhook, listWebhooks, deleteWebhook, getWebhook } = store
  return { createWebhook, updateWebhook, listWebhooks, deleteWebhook, getWebhook }
}
