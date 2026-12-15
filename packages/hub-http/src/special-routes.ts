/**
 * Binary, streaming, upload, and SSE special routes outside declarative `CORE_OPERATIONS`.
 */
import {
  compileValidator,
  formatValidationIssues,
  HelmxError,
  isAbsoluteTargetPath,
  isValidForwardId,
  isValidNodeId,
  parseSessionDocSubParam,
  redactJsonValue,
  REQUEST_SCHEMAS,
  s,
  type EnvExecStreamFrame,
  type SessionDocSubscription,
} from '@helmx/protocol'
import {
  assertBodySchema,
  MAX_ARTIFACT_BYTES,
  parseDocNameParam,
  parseIdParam,
  requireIdParam,
  requireUtf16LengthAtMost,
  ValidationError,
  type ArtifactService,
  type ConversationService,
  type NodeManager,
  type PluginHost,
  type SecretStash,
  type SessionDocEventHub,
  type SessionDocSnapshot,
} from '@helmx/kernel'
import type { NodeForwardService } from '@helmx/envfabric'
import {
  buildContentDisposition,
  createStreamingTextRedactor,
  decodeSegment,
  errorResponse,
  jsonOk,
  methodNotAllowed,
  parseOptionalBooleanFlag,
  parseOptionalJsonObjectBody,
  readBinaryBodyWithLimit,
  readJsonBody,
  routeNotFound,
  type JsonRedactor,
  type RouteContext,
} from './http-utils.js'
import { assertProcessRequestAuth } from './process-auth.js'
import { eventStreamResponse } from './sse.js'

const ARTIFACT_JSON_UPLOAD_VALIDATOR = compileValidator(
  s.object({ name: s.string({ minLength: 1 }), contentBase64: s.string(), mimeType: s.optional(s.string()) }),
)
const MAX_SESSION_DOC_MULTIPLEX_SUBS = 64

function decodeBase64Strict(value: string): Uint8Array {
  if (value === '') return new Uint8Array(0)
  const norm = value.replaceAll('-', '+').replaceAll('_', '/')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(norm)) throw new ValidationError('contentBase64 is not valid base64')
  const buf = Buffer.from(norm, 'base64')
  if (buf.toString('base64').replaceAll('=', '') !== norm.replaceAll('=', '')) throw new ValidationError('contentBase64 is not valid base64')
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
}

export async function handleArtifactsDomain(
  ctx: RouteContext,
  kernel: { readonly artifacts: Pick<ArtifactService, 'get' | 'readBufferForMetadata'> },
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  if (ctx.segments[1] === undefined || ctx.segments[2] !== 'content' || ctx.method !== 'GET' || ctx.segments[3] !== undefined) {
    return routeNotFound(redactor)
  }
  const metadata = await kernel.artifacts.get(requireIdParam(ctx.segments[1], 'artifactId'))
  const buffer = await kernel.artifacts.readBufferForMetadata(metadata)
  return new Response(buffer as unknown as BodyInit, {
    headers: {
      'content-type': metadata.mimeType,
      'content-length': String(buffer.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
      'content-disposition': buildContentDisposition(metadata.name, ctx.url.searchParams.get('inline') === '1'),
    },
  })
}

export async function postConversationArtifact(
  ctx: RouteContext,
  kernel: { readonly conversations: Pick<ConversationService, 'getConversationDetail'>; readonly artifacts: Pick<ArtifactService, 'writeUploaded'> },
  id: number,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  await assertProcessRequestAuth(ctx, 'allow', { pluginId: 'core:conversations', actionId: 'artifacts_upload', idempotent: false })
  await kernel.conversations.getConversationDetail(id, { limit: 1 })

  let name: string, bytes: Uint8Array, mimeType: string | undefined
  if ((ctx.request.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    const jsonMaxBytes = Math.ceil(MAX_ARTIFACT_BYTES * 1.37) + 16 * 1024
    let body: Record<string, unknown>
    try { body = await readJsonBody(ctx.request, jsonMaxBytes) } catch (error) {
      if (error instanceof HelmxError && error.code === 'body_too_large') {
        throw new HelmxError('artifact_too_large', `request body exceeds ${jsonMaxBytes} byte limit`, 413, { maxBytes: jsonMaxBytes })
      }
      throw error
    }
    if (!ARTIFACT_JSON_UPLOAD_VALIDATOR.check(body)) {
      throw new ValidationError(`invalid artifact upload body: ${formatValidationIssues(ARTIFACT_JSON_UPLOAD_VALIDATOR.errors(body))}`)
    }
    name = body.name; bytes = decodeBase64Strict(body.contentBase64); mimeType = body.mimeType
  } else {
    const headerName = ctx.request.headers.get('x-artifact-filename')
    const rawName = headerName !== null ? (headerName.includes('%') ? decodeSegment(headerName) : headerName) : ctx.url.searchParams.get('name')
    if (!rawName?.trim()) throw new ValidationError('missing filename (provide x-artifact-filename header or ?name= query parameter)')
    name = rawName
    mimeType = ctx.request.headers.get('x-artifact-mime-type')?.trim() || ctx.url.searchParams.get('mimeType')?.trim() || undefined
    bytes = await readBinaryBodyWithLimit(ctx.request, MAX_ARTIFACT_BYTES)
  }

  const metadata = await kernel.artifacts.writeUploaded(id, { name, bytes, ...(mimeType ? { mimeType } : {}) }, {
    conversationExists: async (cid) => {
      try { await kernel.conversations.getConversationDetail(cid, { limit: 1 }); return true } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') return false
        throw err
      }
    },
  })
  return jsonOk(redactor, metadata, { status: 201 })
}

export async function getConversationFileContent(
  ctx: RouteContext,
  kernel: { readonly conversations: Pick<ConversationService, 'readConversationFile'> },
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  if (ctx.method !== 'GET') return methodNotAllowed(redactor, ctx.method)
  const id = parseIdParam(ctx.segments[1]!)
  const rawPath = ctx.url.searchParams.get('path')
  if (!rawPath?.trim()) throw new ValidationError('path query parameter cannot be empty')
  const rawScope = ctx.request.headers.get('x-helmx-file-scope')?.trim().toLowerCase()
  if (rawScope && rawScope !== 'workspace' && rawScope !== 'node') {
    throw new ValidationError("x-helmx-file-scope header must be 'workspace' or 'node'")
  }
  const inline = parseOptionalBooleanFlag(ctx.url, 'inline') === true
  const result = await kernel.conversations.readConversationFile(id, rawPath, {
    scope: rawScope === 'node' ? 'node' : 'workspace',
    ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
    signal: ctx.request.signal,
  })
  return new Response(result.bytes as unknown as BodyInit, {
    headers: {
      'content-type': result.mimeType,
      'content-length': String(result.bytes.byteLength),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': buildContentDisposition(result.name, inline),
      'x-helmx-resolved-path': encodeURIComponent(result.resolvedPath),
      'x-helmx-inside-cwd': result.insideCwd ? '1' : '0',
      'access-control-expose-headers': 'x-helmx-resolved-path,x-helmx-inside-cwd,x-helmx-workspace-path',
      ...(result.insideCwd && result.workspacePath !== undefined ? { 'x-helmx-workspace-path': encodeURIComponent(result.workspacePath) } : {}),
      ...(inline && (result.mimeType.startsWith('text/html') || result.mimeType.startsWith('image/svg+xml')) ? { 'content-security-policy': 'sandbox' } : {}),
    },
  })
}

export async function postNodeForward(
  ctx: RouteContext,
  kernel: { readonly nodeForward: Pick<NodeForwardService, 'start'> },
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  await assertProcessRequestAuth(ctx, 'allow', { pluginId: 'core:nodes', actionId: 'forward', idempotent: false })
  const nodeId = decodeSegment(ctx.segments[1]!)
  if (!isValidNodeId(nodeId)) {
    throw new ValidationError('nodeId must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (starts with an alphanumeric character, may contain . _ -)')
  }
  const body = await parseOptionalJsonObjectBody(ctx.request, (raw) => {
    assertBodySchema(REQUEST_SCHEMAS.nodeForward, raw, 'node forward body')
    requireUtf16LengthAtMost('listenHost', raw.listenHost as string, 255)
    if (raw.targetHost !== undefined) requireUtf16LengthAtMost('targetHost', raw.targetHost as string, 255)
    return {
      listenHost: raw.listenHost as string, listenPort: raw.listenPort as number, targetPort: raw.targetPort as number,
      ...(raw.targetHost !== undefined ? { targetHost: raw.targetHost as string } : {}),
    }
  })
  return jsonOk(redactor, await kernel.nodeForward.start(nodeId, body), { status: 201 })
}

export function getNodeForwardEvents(
  ctx: RouteContext,
  kernel: { readonly nodeForward: Pick<NodeForwardService, 'get' | 'onEvent' | 'onStopped' | 'acquireLease'> },
): Response {
  const forwardId = decodeSegment(ctx.segments[2]!)
  if (!isValidForwardId(forwardId)) throw new ValidationError('forwardId must be in fwd-<uuid> format')
  if (ctx.request.signal.aborted) {
    return errorResponse(undefined, 409, 'client_disconnected', 'client disconnected; refusing to open forwarding monitor stream')
  }
  const session = kernel.nodeForward.get(forwardId)
  if (!session) return errorResponse(undefined, 404, 'not_found', 'forwarding session not found or already stopped')

  const encoder = new TextEncoder()
  const teardown = { run: (): void => undefined }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let finished = false
      let releaseLease: (() => void) | undefined, offEvents: (() => void) | undefined, offStopped: (() => void) | undefined
      const finish = () => {
        if (finished) return
        finished = true
        releaseLease?.(); releaseLease = undefined
        offEvents?.(); offEvents = undefined
        offStopped?.(); offStopped = undefined
        try { controller.close() } catch { /* closed */ }
      }
      const send = (ev: unknown) => {
        if (finished) return
        try { controller.enqueue(encoder.encode(`${JSON.stringify(ev)}\n`)) } catch { finish() }
      }
      teardown.run = finish
      offStopped = kernel.nodeForward.onStopped(forwardId, finish)
      releaseLease = kernel.nodeForward.acquireLease(forwardId)
      offEvents = kernel.nodeForward.onEvent(forwardId, send)
      send({ type: 'started', listenHost: session.listenHost, listenPort: session.listenPort })
      ctx.request.signal.addEventListener('abort', finish, { once: true })
    },
    cancel() { teardown.run() },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } })
}

export async function handleEnvExecDomain(
  ctx: RouteContext,
  kernel: { readonly nodes: Pick<NodeManager, 'execEnv'>; readonly stash?: Pick<SecretStash, 'redact'> & Partial<Pick<SecretStash, 'createStreamingRedactor'>> },
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  if (ctx.segments[1] !== 'exec' || ctx.method !== 'POST' || ctx.segments[2] !== undefined) return routeNotFound(redactor)
  await assertProcessRequestAuth(ctx, 'allow', { pluginId: 'core:env', actionId: 'exec', idempotent: false })
  const body = await readJsonBody(ctx.request)
  assertBodySchema(REQUEST_SCHEMAS.envExec, body, 'env exec body')
  if (body.cwd !== undefined && !isAbsoluteTargetPath(body.cwd as string)) {
    throw new ValidationError('cwd must be an absolute path (POSIX /..., Windows drive, or UNC; drive-relative and relative paths are rejected)')
  }
  const req = {
    command: body.command as string | string[],
    ...(body.nodeId !== undefined ? { nodeId: body.nodeId as string } : {}),
    ...(body.cwd !== undefined ? { cwd: body.cwd as string } : {}),
    ...(body.conversationId !== undefined ? { conversationId: body.conversationId as number } : {}),
    ...(body.env !== undefined ? { env: { ...(body.env as Record<string, string>) } } : {}),
    ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs as number } : {}),
    ...(body.stream !== undefined ? { stream: body.stream as boolean } : {}),
  }
  if (body.stream !== true) return jsonOk(redactor, await kernel.nodes.execEnv(req, undefined, ctx.request.signal))

  const redact = (t: string) => (kernel.stash ? kernel.stash.redact(t) : t)
  const encoder = new TextEncoder()
  const outR = createStreamingTextRedactor(kernel.stash)
  const errR = createStreamingTextRedactor(kernel.stash)
  const streamAbort = new AbortController()
  const signal = AbortSignal.any([ctx.request.signal, streamAbort.signal])
  const readableStream = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        const write = (payload: EnvExecStreamFrame) => {
          try { controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`)) } catch { streamAbort.abort() }
        }
        try {
          const result = await kernel.nodes.execEnv(req, (c) => {
            const safe = (c.stream === 'stderr' ? errR : outR).push(c.text)
            if (safe) write({ type: 'output', stream: c.stream, text: safe })
          }, signal)
          for (const [s, tail] of [['stdout', outR.flush()], ['stderr', errR.flush()]] as const) {
            if (tail) write({ type: 'output', stream: s, text: tail })
          }
          write({ type: 'exit', ok: result.ok, exitCode: result.exitCode, timedOut: result.timedOut })
        } catch (err) {
          write(err instanceof HelmxError
            ? { type: 'error', error: { code: err.code, message: redact(err.message), ...(err.details !== undefined ? { details: redactJsonValue(err.details, redact) } : {}) } }
            : { type: 'error', error: { code: 'internal_error', message: redact(err instanceof Error ? err.message : String(err)) } })
        } finally { try { controller.close() } catch { /* closed */ } }
      })()
    },
    cancel() { streamAbort.abort() },
  })
  return new Response(readableStream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache' } })
}

export interface SessionDocRoutesTarget {
  readonly plugins: Pick<PluginHost, 'getPublicSessionDoc'>
  readonly sessionDocEvents: Pick<SessionDocEventHub, 'seq' | 'openMultiplexStream'>
}

const assertNotAborted = (ctx: RouteContext) => {
  if (ctx.request.signal.aborted) throw new HelmxError('aborted', 'request aborted before subscription was established', 499)
}

const docSnapshot = (
  port: { readonly seq: number },
  plugins: Pick<PluginHost, 'getPublicSessionDoc'>,
  pluginId: string,
  name: string,
  conversationId: number,
): SessionDocSnapshot => {
  const doc = plugins.getPublicSessionDoc(pluginId, name, conversationId)
  return { seq: port.seq, doc }
}

export async function handleSessionDocsDomain(ctx: RouteContext, kernel: SessionDocRoutesTarget, redactor: JsonRedactor | undefined): Promise<Response> {
  if (ctx.method !== 'GET' || ctx.segments[1] !== 'events' || ctx.segments[2] !== undefined) return routeNotFound(redactor)
  const rawSubs = ctx.url.searchParams.getAll('sub')
  if (rawSubs.length === 0) throw new ValidationError('at least one ?sub=<pluginId>/<name>/<conversationId> query parameter is required')
  if (rawSubs.length > MAX_SESSION_DOC_MULTIPLEX_SUBS) {
    throw new ValidationError(`too many session doc subscriptions (${rawSubs.length}); maximum is ${MAX_SESSION_DOC_MULTIPLEX_SUBS}`)
  }
  const seen = new Set<string>()
  const subs: SessionDocSubscription[] = rawSubs.map((raw) => {
    const parsed = parseSessionDocSubParam(raw)
    const key = `${parsed.pluginId}\0${parsed.name}\0${parsed.conversationId}`
    if (seen.has(key)) throw new ValidationError(`duplicate session doc subscription: ${parsed.pluginId}/${parsed.name}/${parsed.conversationId}`)
    seen.add(key)
    return parsed
  })
  assertNotAborted(ctx)
  return eventStreamResponse(
    (sink) => kernel.sessionDocEvents.openMultiplexStream(sink, subs, {
      snapshot: (s) => docSnapshot(kernel.sessionDocEvents, kernel.plugins, s.pluginId, s.name, s.conversationId),
    }),
    { request: ctx.request, ...ctx.sse },
  )
}

export function sessionDocEventsResponse(
  ctx: RouteContext,
  kernel: { readonly plugins: Pick<PluginHost, 'getPublicSessionDoc'>; readonly sessionDocEvents: Pick<SessionDocEventHub, 'seq' | 'openStream'> },
  pluginId: string,
  rawName: string,
): Response {
  const name = parseDocNameParam(rawName)
  const raw = ctx.url.searchParams.get('conversationId')
  const conversationId = raw === null ? undefined : parseIdParam(raw, 'conversationId')
  if (conversationId === undefined) throw new ValidationError('sessionDoc subscription requires ?conversationId=<positive integer>')
  assertNotAborted(ctx)
  return eventStreamResponse(
    (sink) => kernel.sessionDocEvents.openStream(sink, {
      snapshot: () => docSnapshot(kernel.sessionDocEvents, kernel.plugins, pluginId, name, conversationId),
      target: { pluginId, name, conversationId },
    }),
    { request: ctx.request, ...ctx.sse },
  )
}
