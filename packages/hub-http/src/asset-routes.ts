/**
 * Asset domain routes: GET /api/artifacts/:id/content (raw byte passthrough),
 * GET /api/skills, GET /api/skills/:id, and conversation artifact upload
 * POST /api/conversations/:id/artifacts (delegated from conversation-routes).
 *
 * Artifact content reads delegate to `ArtifactService.readBufferForMetadata` (metadata shape gate +
 * three-layer realpath symlink-escape guard + truthful 404 on ENOENT + isolated Uint8Array copy).
 *
 * Companion Skill Kit routes (`/api/skills/kits*`, `skills.kits_*` in `SKILL_CORE_OPERATIONS`) carry no policy
 * here: like the other core operations they are served by their `core:skills.*` action through the generic action
 * invoker. The kernel delegates those actions to the `builtin:skill-kits` plugin (protocol `delegate`), so a
 * disabled plugin rejects explicitly with `409 plugin_disabled`; this adapter knows nothing about the plugin.
 */
import {
  compileValidator,
  filterSkillSummaries,
  formatValidationIssues,
  HelmxError,
  s,
  SKILL_CORE_OPERATIONS,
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
import { createCoreOperationRouter } from './core-operation-router.js'
import { buildContentDisposition, jsonOk, readBinaryBodyWithLimit, readJsonBody, type JsonRedactor } from './http-utils.js'
import { assertProcessRequestAuth } from './process-auth.js'
import { decodeSegment } from './route-match.js'
import type { PluginRoutesHost } from './plugin-routes.js'
import { assertPort, dispatchOrNotFound, routeNotFound, type RouteContext } from './route-context.js'

export interface AssetRoutesTarget {
  readonly artifacts: Pick<ArtifactService, 'get' | 'readBufferForMetadata' | 'writeUploaded'>
  readonly skills: Pick<SkillStorePort, 'list' | 'readFile'> &
    Partial<Pick<SkillStorePort, 'saveCustomSkill' | 'deleteCustomSkill'>>
  readonly scopedSkills?: Pick<ScopedSkillService, 'listCatalog' | 'readScoped'>
  /** Generic plugin action invoker for operations served by their `core:*` action (`skills.kits_*`); unwired -> explicit 501. */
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
  return routeNotFound(redactor)
}

// ---------------------------------------------------------------------------
// Conversation artifact upload (POST /api/conversations/:id/artifacts, mounted under conversation domain)
// ---------------------------------------------------------------------------

const ARTIFACT_JSON_UPLOAD_VALIDATOR = compileValidator(
  s.object({
    name: s.string({ minLength: 1 }),
    contentBase64: s.string(),
    mimeType: s.optional(s.string()),
  }),
)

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
    if (!ARTIFACT_JSON_UPLOAD_VALIDATOR.check(body)) {
      const detail = formatValidationIssues(ARTIFACT_JSON_UPLOAD_VALIDATOR.errors(body))
      throw new ValidationError(`invalid artifact upload body: ${detail}`)
    }
    name = body.name
    bytes = decodeBase64Strict(body.contentBase64)
    mimeType = body.mimeType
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

/**
 * Serve a core operation through its `core:<domain>.<id>` action (generic action invocation, same path as
 * `POST /api/actions/core:<domain>/<id>`). Used for operations whose implementation the kernel delegates to a
 * plugin; the route already validated the input and applied the `processAuth` policy, and no conversation
 * context is attached (these routes never triggered the Plan Mode guard), so caller semantics match the
 * original handlers.
 */
function invokeCoreOperation(
  kernel: Pick<AssetRoutesTarget, 'plugins'>,
  domain: string,
  actionId: string,
  input: unknown,
): Promise<unknown> {
  const invoker = kernel.plugins
  assertPort(
    invoker,
    `current runtime has no plugin action invoker; core action ${domain}.${actionId} is unavailable`,
    'not_supported',
    { pluginId: `core:${domain}`, actionId },
  )
  return invoker.invokeAction(`core:${domain}`, actionId, input, undefined, { surface: 'http' })
}

const dispatchSkillJsonRoutes = createCoreOperationRouter(SKILL_CORE_OPERATIONS, (kernel: Pick<AssetRoutesTarget, 'skills' | 'scopedSkills' | 'plugins'>) => ({
    'skills.list': async (input) =>
      filterSkillSummaries(await kernel.skills.list(), input.q as string | undefined),

    'skills.catalog': async (input) => {
      assertPort(kernel.scopedSkills, 'scoped skill catalog service is not available', 'unsupported')
      const catalog = await kernel.scopedSkills.listCatalog({
        nodeId: input.nodeId as string,
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      })
      const q = input.q as string | undefined
      return q !== undefined ? { ...catalog, skills: filterSkillSummaries(catalog.skills, q) } : catalog
    },

    'skills.read': (input) =>
      readSkillForOperation(kernel.skills, kernel.scopedSkills, {
        id: input.id as string,
        ...(input.path !== undefined ? { path: input.path as string } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId as string } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }),

    'skills.save': (input, ctx) => {
      assertPort(kernel.skills.saveCustomSkill, 'current runtime does not support saving custom skills')
      const parsed = parseSkillSaveBody(ctx.body)
      return kernel.skills.saveCustomSkill(input.id as string, parsed)
    },

    'skills.delete': async (input) => {
      assertPort(kernel.skills.deleteCustomSkill, 'current runtime does not support deleting custom skills')
      await kernel.skills.deleteCustomSkill(input.id as string)
      return { ok: true }
    },

    // Companion kit operations are served by their original `core:skills.kits_*` actions (kernel-delegated to
    // the plugin); the typed casts only mirror the route-validated shapes those actions declare.
    'skills.kits_status': (input) =>
      invokeCoreOperation(kernel, 'skills', 'kits_status', {
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId as string } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }) as Promise<SkillKitsStatusResponse>,

    'skills.kits_record': (input) =>
      invokeCoreOperation(kernel, 'skills', 'kits_record', input as unknown as SkillKitRecordInput),

    'skills.kits_export': (input) =>
      invokeCoreOperation(kernel, 'skills', 'kits_export', input as unknown as SkillKitExportInput),
  }))

export async function handleSkillsDomain(
  ctx: RouteContext,
  kernel: Pick<AssetRoutesTarget, 'skills' | 'scopedSkills' | 'plugins'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  // Preserve 400 validation_error on non-GET /api/skills (requireIdParam('') contract).
  if (ctx.segments[1] === undefined && ctx.method !== 'GET') {
    requireIdParam('', 'skillId')
  }
  return dispatchOrNotFound(dispatchSkillJsonRoutes, kernel, ctx, redactor)
}
