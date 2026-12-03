/**
 * Asset domain routes: GET /api/artifacts/:id/content (raw byte passthrough),
 * GET /api/skills, GET /api/skills/:id, and conversation artifact upload
 * POST /api/conversations/:id/artifacts (delegated from conversation-routes).
 *
 * Artifact content reads delegate to `ArtifactService.readBufferForMetadata` (metadata shape gate +
 * three-layer realpath symlink-escape guard + truthful 404 on ENOENT + isolated Uint8Array copy).
 *
 * Companion Skill Kit routes (`/api/skills/kits*`) keep their original paths / methods / schemas (declared in
 * protocol `SKILL_KITS_OPERATIONS`) but carry no policy here: each handler forwards the route-validated input
 * to the `builtin:skill-kits` plugin action named by `spec.delegate` through the generic action invoker, so a
 * disabled plugin rejects explicitly with `409 plugin_disabled` and nothing is duplicated or faked.
 */
import {
  HelmxError,
  SKILL_CORE_OPERATIONS,
  SKILL_KITS_EXPORT_OPERATION,
  SKILL_KITS_OPERATIONS,
  SKILL_KITS_RECORD_OPERATION,
  SKILL_KITS_STATUS_OPERATION,
  type CoreOperationSpec,
  type SkillKitExportInput,
  type SkillKitRecordInput,
  type SkillKitsStatusResponse,
} from '@helmx/protocol'
import {
  MAX_ARTIFACT_BYTES,
  readSkillForOperation,
  parseSkillSaveBody,
  requireIdParam,
  ValidationError,
  type ArtifactService,
  type SkillStorePort,
  type ConversationService,
  type ScopedSkillService,
} from '@helmx/kernel'
import { createCoreOperationRouter, type CoreOperationHttpHandlerContext } from './core-operation-router.js'
import { buildContentDisposition, errorResponse, jsonOk, readBinaryBodyWithLimit, readJsonBody, type JsonRedactor } from './http-utils.js'
import { assertProcessRequestAuth } from './process-auth.js'
import { decodeSegment } from './route-match.js'
import type { PluginRoutesHost } from './plugin-routes.js'
import type { RouteContext } from './route-context.js'

export interface AssetRoutesTarget {
  readonly artifacts: Pick<ArtifactService, 'get' | 'readBufferForMetadata' | 'writeUploaded'>
  readonly skills: Pick<SkillStorePort, 'list' | 'readFile'> &
    Partial<Pick<SkillStorePort, 'saveCustomSkill' | 'deleteCustomSkill'>>
  readonly scopedSkills?: Pick<ScopedSkillService, 'listCatalog' | 'readScoped'>
  /** Generic plugin action invoker backing the delegated `skills.kits_*` operations (`builtin:skill-kits`); unwired -> explicit 501. */
  readonly plugins?: Pick<PluginRoutesHost, 'invokeAction'>
  readonly conversations: Pick<ConversationService, 'getConversationDetail'>
}

export type ConversationArtifactUploadTarget = Pick<AssetRoutesTarget, 'conversations'> & {
  readonly artifacts: Pick<ArtifactService, 'writeUploaded'>
}

// ---------------------------------------------------------------------------
// /api/artifacts
// ---------------------------------------------------------------------------

export async function handleArtifactsDomain(
  ctx: RouteContext,
  kernel: Pick<AssetRoutesTarget, 'artifacts'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const { method, segments } = ctx
  const second = segments[1]
  const third = segments[2]
  const fourth = segments[3]
  if (second !== undefined && third === 'content' && method === 'GET' && fourth === undefined) {
    const artifactId = requireIdParam(second, 'artifactId')
    const metadata = await kernel.artifacts.get(artifactId)
    const buffer = await kernel.artifacts.readBufferForMetadata(metadata)
    const inline = ctx.url.searchParams.get('inline') === '1'
    const headers: Record<string, string> = {
      'content-type': metadata.mimeType,
      'content-length': String(buffer.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
      'content-disposition': buildContentDisposition(metadata.name, inline),
    }
    // Raw bytes passthrough (binary is not converted to string; no JSON redaction buffering).
    return new Response(buffer as unknown as BodyInit, { headers })
  }
  return errorResponse(redactor, 404, 'not_found', 'route not found')
}

// ---------------------------------------------------------------------------
// Conversation artifact upload (POST /api/conversations/:id/artifacts, mounted under conversation domain)
// ---------------------------------------------------------------------------

/** Strict base64 decoder (both standard and URL-safe reject malformed trailing bits; empty string yields 0 bytes). */
function decodeBase64Strict(value: string): Uint8Array {
  if (value === '') return new Uint8Array(0)
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new ValidationError('contentBase64 is not valid base64')
  }
  const buffer = Buffer.from(normalized, 'base64')
  // Round-trip re-encode must match (Node Buffer tolerates malformed trailing characters, so reject them here).
  const recheck = buffer.toString('base64').replaceAll('=', '')
  if (recheck !== normalized.replaceAll('=', '')) {
    throw new ValidationError('contentBase64 is not valid base64')
  }
  return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength))
}

/**
 * POST /api/conversations/:id/artifacts: cross-platform artifact upload.
 * - application/json: `{ name, contentBase64, mimeType? }` (Web frontend / base64 path);
 * - otherwise (application/octet-stream and other binary streams): filename via
 *   x-artifact-filename header (strictly decoded when containing `%`) or `?name=` query param;
 * Body size cap is MAX_ARTIFACT_BYTES (15 MiB); returns 201 with artifact metadata on success.
 */
export async function postConversationArtifact(
  ctx: RouteContext,
  kernel: ConversationArtifactUploadTarget,
  id: number,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  await assertProcessRequestAuth(ctx, 'allow', {
    pluginId: 'core:conversations',
    actionId: 'artifacts_upload',
    idempotent: false,
  })
  // Verify conversation exists upfront (missing -> 404 immediately to avoid orphaned artifacts).
  await kernel.conversations.getConversationDetail(id, { limit: 1 })
  const contentType = (ctx.request.headers.get('content-type') ?? '').toLowerCase()
  let name: string
  let bytes: Uint8Array
  let mimeType: string | undefined
  if (contentType.includes('application/json')) {
    // Base64 expansion factor ~1.37 + 16 KiB headroom; exceeding maps to 413 artifact_too_large.
    const jsonMaxBytes = Math.ceil(MAX_ARTIFACT_BYTES * 1.37) + 16 * 1024
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(ctx.request, jsonMaxBytes)
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'body_too_large') {
        throw new HelmxError('artifact_too_large', `request body exceeds ${jsonMaxBytes} byte limit`, 413, {
          maxBytes: jsonMaxBytes,
        })
      }
      throw error
    }
    const rawName = body.name
    if (typeof rawName !== 'string' || rawName.length === 0) {
      throw new ValidationError('name must be a non-empty string')
    }
    name = rawName
    const rawContent = body.contentBase64
    if (typeof rawContent !== 'string') {
      throw new ValidationError('contentBase64 must be a string')
    }
    bytes = decodeBase64Strict(rawContent)
    const rawMime = body.mimeType
    if (rawMime !== undefined && typeof rawMime !== 'string') {
      throw new ValidationError('mimeType must be a string')
    }
    mimeType = rawMime
    const unknown = Object.keys(body).filter((k) => !['name', 'contentBase64', 'mimeType'].includes(k))
    if (unknown.length > 0) throw new ValidationError(`unsupported field(s): ${unknown.join(', ')}`)
  } else {
    const headerName = ctx.request.headers.get('x-artifact-filename')
    const rawName =
      headerName !== null
        ? headerName.includes('%')
          ? decodeSegment(headerName)
          : headerName
        : ctx.url.searchParams.get('name')
    if (rawName === null || rawName.trim() === '') {
      throw new ValidationError('missing filename (provide x-artifact-filename header or ?name= query parameter)')
    }
    name = rawName
    const headerMime = ctx.request.headers.get('x-artifact-mime-type')
    mimeType =
      headerMime !== null && headerMime.trim() !== ''
        ? headerMime
        : (() => {
            const q = ctx.url.searchParams.get('mimeType')
            return q !== null && q.trim() !== '' ? q : undefined
          })()
    bytes = await readBinaryBodyWithLimit(ctx.request, MAX_ARTIFACT_BYTES)
  }
  // Service-layer safety net: recheck conversation existence inside writeUploaded (between the initial
  // fast check and writing, reading up to a 15 MiB upload body may take a long time); rethrow non-not_found
  // errors as-is rather than misreporting missing conversation.
  const metadata = await kernel.artifacts.writeUploaded(id, {
    name,
    bytes,
    ...(mimeType !== undefined ? { mimeType } : {}),
  }, {
    conversationExists: async (cid) => {
      try {
        await kernel.conversations.getConversationDetail(cid, { limit: 1 })
        return true
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') return false
        throw error
      }
    },
  })
  return jsonOk(redactor, metadata, { status: 201 })
}

// ---------------------------------------------------------------------------
// /api/skills
// ---------------------------------------------------------------------------

/** Static HTTP contract of the skills domain: core skill CRUD plus the plugin-delegated companion kit operations. */
const SKILLS_HTTP_OPERATIONS = [...SKILL_CORE_OPERATIONS, ...SKILL_KITS_OPERATIONS] as const

/**
 * Forward a delegated operation to its owning plugin action. The router already validated the HTTP input against
 * the same `inputSchema` the action declares, process tokens passed the route's `processAuth` policy, and no
 * conversation context is attached (these routes never triggered the Plan Mode guard before either). A disabled
 * plugin therefore surfaces `409 plugin_disabled` verbatim; the action output is returned for JSON redaction.
 */
function invokeDelegatedKitOperation(
  kernel: Pick<AssetRoutesTarget, 'plugins'>,
  spec: CoreOperationSpec,
  input: unknown,
  ctx: CoreOperationHttpHandlerContext,
): Promise<unknown> {
  const delegate = spec.delegate
  if (delegate === undefined) {
    throw new HelmxError('internal_error', `operation ${spec.key} declares no plugin delegate`, 500, {
      operation: spec.key,
    })
  }
  const invoker = kernel.plugins
  if (invoker === undefined) {
    throw new HelmxError(
      'not_supported',
      `current runtime has no plugin action invoker; companion skill kit operation ${spec.key} is unavailable`,
      501,
      { operation: spec.key, pluginId: delegate.pluginId },
    )
  }
  return invoker.invokeAction(delegate.pluginId, delegate.actionId, input, undefined, {
    surface: 'http',
    ...(ctx.route.authKind !== undefined ? { authKind: ctx.route.authKind } : {}),
  })
}

function dispatchSkillJsonRoutes(
  kernel: Pick<AssetRoutesTarget, 'skills' | 'scopedSkills' | 'plugins'>,
): (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined> {
  return createCoreOperationRouter(SKILLS_HTTP_OPERATIONS, {
    'skills.list': () => kernel.skills.list(),

    'skills.catalog': (input) => {
      if (kernel.scopedSkills === undefined) {
        throw new HelmxError('unsupported', 'scoped skill catalog service is not available', 501)
      }
      return kernel.scopedSkills.listCatalog({
        nodeId: input.nodeId as string,
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      })
    },

    'skills.read': (input) =>
      readSkillForOperation(kernel.skills, kernel.scopedSkills, {
        id: input.id as string,
        ...(input.path !== undefined ? { path: input.path as string } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId as string } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }),

    'skills.save': (input, ctx) => {
      if (kernel.skills.saveCustomSkill === undefined) {
        throw new HelmxError('not_implemented', 'current runtime does not support saving custom skills', 501)
      }
      const parsed = parseSkillSaveBody(ctx.body)
      return kernel.skills.saveCustomSkill(input.id as string, parsed)
    },

    'skills.delete': async (input) => {
      if (kernel.skills.deleteCustomSkill === undefined) {
        throw new HelmxError('not_implemented', 'current runtime does not support deleting custom skills', 501)
      }
      await kernel.skills.deleteCustomSkill(input.id as string)
      return { ok: true }
    },

    // Companion kit operations are thin adapters over the `builtin:skill-kits` plugin actions (see
    // `invokeDelegatedKitOperation`); the typed casts only mirror the route-validated shapes the actions declare.
    'skills.kits_status': (input, ctx) =>
      invokeDelegatedKitOperation(kernel, SKILL_KITS_STATUS_OPERATION, {
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId as string } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }, ctx) as Promise<SkillKitsStatusResponse>,

    'skills.kits_record': (input, ctx) =>
      invokeDelegatedKitOperation(kernel, SKILL_KITS_RECORD_OPERATION, input as unknown as SkillKitRecordInput, ctx),

    'skills.kits_export': (input, ctx) =>
      invokeDelegatedKitOperation(kernel, SKILL_KITS_EXPORT_OPERATION, input as unknown as SkillKitExportInput, ctx),
  })
}

export async function handleSkillsDomain(
  ctx: RouteContext,
  kernel: Pick<AssetRoutesTarget, 'skills' | 'scopedSkills' | 'plugins'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  // Preserve 400 validation_error on non-GET /api/skills (requireIdParam('') contract).
  if (ctx.segments[1] === undefined && ctx.method !== 'GET') {
    requireIdParam('', 'skillId')
  }
  const matched = await dispatchSkillJsonRoutes(kernel)(ctx, redactor)
  if (matched !== undefined) return matched
  return errorResponse(redactor, 404, 'not_found', 'route not found')
}
