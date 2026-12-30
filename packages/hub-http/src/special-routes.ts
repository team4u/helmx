/**
 * Binary, streaming, upload, and SSE special routes outside declarative `CORE_OPERATIONS`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { projectDocuments } from './conversation-access.js'
import { createHash } from 'node:crypto'
import {
  errorMessageOf, isWorkspaceBinding,
  buildSafeContentDisposition,
  compileValidator,
  conversationGroupScopeSchema,
  formatValidationIssues,
  HelmxError,
  isAbsoluteTargetPath,
  parseSessionDocSubParam,
  redactJsonValue,
  REQUEST_SCHEMAS,
  s,
  type ConversationFileWatchFrame,
  type EnvExecStreamFrame,
  type EnvExecRequest,
  type NodeForwardInput,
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
} from '@helmx/kernel'
import type { NodeForwardService } from '@helmx/envfabric'
import {
  createStreamingTextRedactor,
  decodeSegment,
  errorResponse,
  jsonOk,
  methodNotAllowed,
  parseOptionalBooleanFlag,
  readOptionalJsonBody,
  readBinaryBodyWithLimit,
  readJsonBody,
  routeNotFound,
  type JsonRedactor,
  type RouteContext,
} from './http-utils.js'
import { validatePathParam } from './core-operation-router.js'
import { assertProcessRequestAuth } from './process-auth.js'
import { eventStreamResponse } from './sse.js'
import { ndjsonStreamResponse } from './ndjson-stream.js'

const ARTIFACT_SCOPE_VALIDATOR = compileValidator(conversationGroupScopeSchema)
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

// A direct navigation to a raw HTML file must never run as the Hub origin.
function documentHeaders(mime: string, inline: boolean) {
  const active = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)(?:\s*;|$)/i.test(mime.trim())
  return {
    'x-content-type-options': 'nosniff',
    ...(inline && active ? { 'content-security-policy': "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'" } : {}),
  }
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
  const check = ctx.guardConversationRead(metadata.conversationId)
  const buffer = await kernel.artifacts.readBufferForMetadata(metadata)
  check()
  const inline = ctx.url.searchParams.get('inline') === '1'
  return new Response(buffer as unknown as BodyInit, {
    headers: {
      'content-type': metadata.mimeType,
      'content-length': String(buffer.byteLength),
      'cache-control': 'private, no-store',
      'content-disposition': buildSafeContentDisposition(metadata.name, inline),
      'x-helmx-conversation-id': String(metadata.conversationId),
      ...documentHeaders(metadata.mimeType, inline),
    },
  })
}

export interface ConversationArtifactUploadTarget {
  readonly conversations: Pick<ConversationService, 'getConversationDetail'>
  readonly artifacts: Pick<ArtifactService, 'writeUploaded'>
  readonly plugins: Pick<PluginHost, 'assertConversationGroupScope'>
}

export async function postConversationArtifact(
  ctx: RouteContext,
  kernel: ConversationArtifactUploadTarget,
  id: number,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  await assertProcessRequestAuth(ctx, 'allow', { pluginId: 'core:conversations', actionId: 'artifacts_upload', idempotent: false })
  const scopes = ctx.url.searchParams.getAll('expectedScope')
  const expectedScope = scopes[0]
  if (expectedScope !== undefined && (scopes.length !== 1 || !ARTIFACT_SCOPE_VALIDATOR.check(expectedScope))) {
    throw new ValidationError('expectedScope must be a single groups:<plugin>/<doc>/<group> scope')
  }
  ctx.assertConversationAccess(id, 'send')
  const check = ctx.guardConversationRead(id)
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
    const rawName = headerName !== null ? decodeSegment(headerName) : ctx.url.searchParams.get('name')
    if (!rawName?.trim()) throw new ValidationError('missing filename (provide x-artifact-filename header or ?name= query parameter)')
    name = rawName
    mimeType = ctx.request.headers.get('x-artifact-mime-type')?.trim() || ctx.url.searchParams.get('mimeType')?.trim() || undefined
    bytes = await readBinaryBodyWithLimit(ctx.request, MAX_ARTIFACT_BYTES)
  }

  ctx.assertConversationAccess(id, 'send')
  const metadata = await kernel.artifacts.writeUploaded(id, { name, bytes, ...(mimeType ? { mimeType } : {}) }, {
    assertScope: () => {
      check()
      ctx.assertConversationAccess(id, 'send')
      if (expectedScope !== undefined) kernel.plugins.assertConversationGroupScope(id, expectedScope)
    },
    conversationExists: async (cid) => {
      try { await kernel.conversations.getConversationDetail(cid, { limit: 1 }); return true } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') return false
        throw err
      }
    },
  })
  check()
  return jsonOk(redactor, metadata, { status: 201 })
}

export async function getConversationFile(
  ctx: RouteContext,
  kernel: { readonly conversations: Pick<ConversationService, 'readConversationFile' | 'watchConversationFile'> },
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
  const bindings = ctx.url.searchParams.getAll('expectedWorkspace')
  const expectedWorkspace = bindings[0]
  if (bindings.length > 1 || (expectedWorkspace !== undefined && !isWorkspaceBinding(expectedWorkspace))) throw new ValidationError('Invalid workspace binding')
  const options = {
    ...(expectedWorkspace && { expectedWorkspace }),
    scope: rawScope === 'node' ? 'node' as const : 'workspace' as const,
    ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
  }
  if (ctx.segments[3] === 'watch') {
    const check = ctx.guardConversationRead(id)
    return ndjsonStreamResponse(ctx.request, ctx.sse, async (write, signal) => {
      try {
        await kernel.conversations.watchConversationFile(id, rawPath, { ...options, signal, emit: write })
      } catch (error) {
        if (signal.aborted) return
        const frame: ConversationFileWatchFrame = {
          type: 'error',
          error: {
            code: error instanceof HelmxError ? error.code : 'file_watch_failed',
            message: errorMessageOf(error),
          },
        }
        write(redactor ? JSON.parse(redactor(frame)) : frame)
      }
    }, AsyncLocalStorage.bind(check))
  }
  const inline = parseOptionalBooleanFlag(ctx.url, 'inline') === true
  const expected = ctx.url.searchParams.getAll('expectedResolvedPath')
  const expectedResolvedPath = expected[0]
  if (expectedResolvedPath !== undefined && (expected.length !== 1 || !isAbsoluteTargetPath(expectedResolvedPath) || expectedResolvedPath.includes('\0'))) {
    throw new ValidationError('expectedResolvedPath must be a single absolute path')
  }
  const check = ctx.guardConversationRead(id)
  const result = await kernel.conversations.readConversationFile(id, rawPath, {
    ...options, signal: ctx.request.signal, ...(expectedResolvedPath !== undefined ? { expectedResolvedPath } : {}),
  })
  check()
  return new Response(result.bytes as unknown as BodyInit, {
    headers: {
      'content-type': result.mimeType,
      'content-length': String(result.bytes.byteLength),
      'cache-control': 'private, no-store',
      ...documentHeaders(result.mimeType, inline),
      'content-disposition': buildSafeContentDisposition(result.name, inline),
      'x-helmx-file-revision': createHash('sha256').update(result.bytes).digest('hex'),
      'x-helmx-resolved-path': encodeURIComponent(result.resolvedPath),
      'x-helmx-inside-cwd': result.insideCwd ? '1' : '0',
      'access-control-expose-headers': 'x-helmx-resolved-path,x-helmx-inside-cwd,x-helmx-workspace-path,x-helmx-file-revision',
      ...(result.insideCwd && result.workspacePath !== undefined ? { 'x-helmx-workspace-path': encodeURIComponent(result.workspacePath) } : {}),
    },
  })
}

type SpecialBodies = { nodeForward: NodeForwardInput; envExec: EnvExecRequest }

function validatedBody<K extends keyof SpecialBodies>(schema: K, body: unknown, label: string): SpecialBodies[K] {
  assertBodySchema(REQUEST_SCHEMAS[schema], body, label)
  return body as SpecialBodies[K]
}

export async function postNodeForward(
  ctx: RouteContext,
  kernel: { readonly nodeForward: Pick<NodeForwardService, 'start'> },
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  await assertProcessRequestAuth(ctx, 'allow', { pluginId: 'core:nodes', actionId: 'forward', idempotent: false })
  const nodeId = validatePathParam(ctx.segments[1]!, 'nodeId', 'nodeId')
  const input = validatedBody('nodeForward', await readOptionalJsonBody(ctx.request), 'node forward body')
  requireUtf16LengthAtMost('listenHost', input.listenHost, 255)
  if (input.targetHost !== undefined) requireUtf16LengthAtMost('targetHost', input.targetHost, 255)
  return jsonOk(redactor, await kernel.nodeForward.start(nodeId, input), { status: 201 })
}

export function getNodeForwardEvents(
  ctx: RouteContext,
  kernel: { readonly nodeForward: Pick<NodeForwardService, 'get' | 'onEvent' | 'onStopped' | 'acquireLease'> },
): Response {
  const forwardId = validatePathParam(ctx.segments[2]!, 'forwardId', 'forwardId')
  if (ctx.request.signal.aborted) {
    return errorResponse(undefined, 409, 'client_disconnected', 'client disconnected; refusing to open forwarding monitor stream')
  }
  const session = kernel.nodeForward.get(forwardId)
  if (!session) return errorResponse(undefined, 404, 'not_found', 'forwarding session not found or already stopped')

  return ndjsonStreamResponse(ctx.request, ctx.sse, (write, _signal, finish) => {
    const offStopped = kernel.nodeForward.onStopped(forwardId, finish)
    const releaseLease = kernel.nodeForward.acquireLease(forwardId)
    const offEvents = kernel.nodeForward.onEvent(forwardId, write)
    const cleanup = () => { offEvents(); offStopped(); releaseLease() }
    write({ type: 'started', listenHost: session.listenHost, listenPort: session.listenPort })
    return cleanup
  })
}

export async function handleEnvExecDomain(
  ctx: RouteContext,
  kernel: { readonly nodes: Pick<NodeManager, 'execEnv'>; readonly stash?: Pick<SecretStash, 'redact'> & Partial<Pick<SecretStash, 'createStreamingRedactor'>> },
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  if (ctx.segments[1] !== 'exec' || ctx.method !== 'POST' || ctx.segments[2] !== undefined) return routeNotFound(redactor)
  await assertProcessRequestAuth(ctx, 'allow', { pluginId: 'core:env', actionId: 'exec', idempotent: false })
  const req = validatedBody('envExec', await readJsonBody(ctx.request), 'env exec body')
  if (req.cwd !== undefined && !isAbsoluteTargetPath(req.cwd)) {
    throw new ValidationError('cwd must be an absolute path (POSIX /..., Windows drive, or UNC; drive-relative and relative paths are rejected)')
  }
  const { conversationId } = req
  const check = () => {
    if (conversationId !== undefined) ctx.assertConversationAccess(conversationId, 'read')
  }
  if (conversationId !== undefined) ctx.assertConversationAccess(conversationId, 'run')
  if (req.stream !== true) {
    const result = await kernel.nodes.execEnv(req, undefined, ctx.request.signal)
    check()
    return jsonOk(redactor, result)
  }

  const redact = (t: string) => (kernel.stash ? kernel.stash.redact(t) : t)
  const outR = createStreamingTextRedactor(kernel.stash)
  const errR = createStreamingTextRedactor(kernel.stash)
  return ndjsonStreamResponse(ctx.request, ctx.sse, async (write, signal) => {
    const send = (frame: EnvExecStreamFrame) => write(frame)
    try {
      const result = await kernel.nodes.execEnv(req, (c) => {
        if (signal.aborted) return
        const safe = (c.stream === 'stderr' ? errR : outR).push(c.text)
        if (safe) send({ type: 'output', stream: c.stream, text: safe })
      }, signal)
      if (signal.aborted) return
      for (const [stream, tail] of [['stdout', outR.flush()], ['stderr', errR.flush()]] as const) {
        if (tail) send({ type: 'output', stream, text: tail })
      }
      send({ type: 'exit', ok: result.ok, exitCode: result.exitCode, timedOut: result.timedOut })
    } catch (err) {
      if (signal.aborted) return
      send(err instanceof HelmxError
        ? { type: 'error', error: { code: err.code, message: redact(err.message), ...(err.details !== undefined ? { details: redactJsonValue(err.details, redact) } : {}) } }
        : { type: 'error', error: { code: 'internal_error', message: redact(errorMessageOf(err)) } })
    }
  }, AsyncLocalStorage.bind(check))
}

export interface SessionDocRoutesTarget {
  readonly plugins: Pick<PluginHost, 'getPublicSessionDoc' | 'projectPublicDoc'>
  readonly sessionDocEvents: Pick<SessionDocEventHub, 'seq' | 'openMultiplexStream'>
}

const assertNotAborted = (ctx: RouteContext) => {
  if (ctx.request.signal.aborted) throw new HelmxError('aborted', 'request aborted before subscription was established', 499)
}

function docSnapshot(
  { plugins, sessionDocEvents }: Pick<SessionDocRoutesTarget, 'plugins'> & { sessionDocEvents: { readonly seq: number } },
  { pluginId, name, conversationId }: SessionDocSubscription,
) {
  // Reads may publish updates. Sample the watermark after reading the doc.
  const doc = plugins.getPublicSessionDoc(pluginId, name, conversationId, { snapshot: true })
  return { seq: sessionDocEvents.seq, doc }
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
  const guards = [...new Set(subs.map(sub => sub.conversationId))].map(ctx.guardConversationRead)
  const check = AsyncLocalStorage.bind(() => { for (const guard of guards) guard() })
  return eventStreamResponse(
    (sink) => kernel.sessionDocEvents.openMultiplexStream(sink, subs, {
      snapshot: (s) => docSnapshot(kernel, s),
    }),
    { request: ctx.request, ...ctx.sse, guardFor: () => check, project: projectDocuments(kernel.plugins) },
  )
}

export function sessionDocEventsResponse(
  ctx: RouteContext,
  kernel: { readonly plugins: Pick<PluginHost, 'getPublicSessionDoc' | 'projectPublicDoc'>; readonly sessionDocEvents: Pick<SessionDocEventHub, 'seq' | 'openStream'> },
  pluginId: string,
  rawName: string,
): Response {
  const name = parseDocNameParam(rawName)
  const raw = ctx.url.searchParams.get('conversationId')
  const conversationId = raw === null ? undefined : parseIdParam(raw, 'conversationId')
  if (conversationId === undefined) throw new ValidationError('sessionDoc subscription requires ?conversationId=<positive integer>')
  assertNotAborted(ctx)
  const target = { pluginId, name, conversationId }
  const check = AsyncLocalStorage.bind(ctx.guardConversationRead(conversationId))
  return eventStreamResponse(
    (sink) => kernel.sessionDocEvents.openStream(sink, { target, snapshot: () => docSnapshot(kernel, target) }),
    { request: ctx.request, ...ctx.sse, guardFor: () => check, project: projectDocuments(kernel.plugins) },
  )
}
