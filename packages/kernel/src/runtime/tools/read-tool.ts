/**
 * Kernel `read` tool: wraps pi-durable `createReadTool` over EnvFabric with target-platform
 * normalization, `Profile.restrictToCwd`, lazy Photon WASM image scaling, and SecretStash redaction.
 *
 * `editable: true` takes a separate branch after the same path/guard resolution: one strict UTF-8 snapshot (the
 * bytes `edit` matches), a stateless `Revision` header, 1-based line numbers and the same offset/limit paging
 * (`edit-revision.ts`). With protection active, text is captured before the SDK or editable view can paginate it.
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import { LineScanner, type BinaryReader, type ExecutionEnv } from '@earendil-works/pi-durable/env'
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node'
import { createReadTool as createDurableReadTool, type ImageProcessor, type ReadToolDetails } from '@earendil-works/pi-durable/tools'
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema'
import { errorMessageOf, READ_TOOL_TRUNCATION_SCHEMA, checkSchema, isAbsoluteTargetPath, pickDefinedFields, s, type JsonSchema } from '@helmx/protocol'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { cwdScopeViolationText } from './cwd-scope.js'
import { containsRedactions, fileRevision, formatEditablePage, paginateRawLines, projectEditableText } from '@helmx/env-io'
import { assertCurrentProtection, captureFileText, captureToolText, ContentBoundaryError, rejectTargetReferences } from './content-boundary.js'
import { InvalidUtf8FileError, readStrictFileSnapshot } from './file-env.js'
import { resolveTargetPath } from './target-path.js'
import { nodeAccessErrorText } from './guards.js'
import { fileAccess, resolveToolTarget, toolTextError } from './tool-target.js'

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

const readParameters = obj({
  path: str({ description: 'File path (relative to cwd or absolute)' }),
  offset: opt(num({ description: '1-indexed start line' })),
  limit: opt(num({ description: 'Maximum lines to read' })),
  editable: opt(bool({ description: 'Return the editable view: a `Revision: <sha256>` header plus 1-based line numbers (`42 | text`) for exact-match `edit` (UTF-8 text files only)' })),
})

const READ_STRUCTURED_OUTPUT_SCHEMA: JsonSchema = s.object({
  path: s.string({ description: 'Actual resolved absolute path read (canonicalized remotely; not raw input)' }),
  nodeId: s.string({ description: 'Node where file was read' }),
  content: s.optional(s.string()),
  image: s.optional(s.object({ type: s.literal('image'), data: s.string(), mimeType: s.string() })),
  revision: s.optional(s.string({
    description: `Editable view only: SHA-256 (64 lowercase hex) over node ID, canonical path and the full raw text; pass it to edit to reject a stale view`,
    pattern: '^[0-9a-f]{64}$',
  })),
  truncation: s.optional(READ_TOOL_TRUNCATION_SCHEMA),
})

let sharedPhotonPromise: Promise<ImageProcessor> | undefined
const lazyPhotonImages: ImageProcessor = {
  async prepare(bytes, mimeType, limits) {
    sharedPhotonPromise ??= createNodePhotonImages().catch((err) => { sharedPhotonPromise = undefined; throw err })
    return (await sharedPhotonPromise).prepare(bytes, mimeType, limits)
  },
}

function buildReadCandidates(raw: string): string[] {
  const spellings = new Set<string>()
  // Only rewrite the relative component. The cwd itself may contain spaces or Unicode variants.
  for (const path of raw.startsWith('@') && raw.length > 1 ? [raw, raw.slice(1)] : [raw]) {
    spellings.add(path)
    if (isAbsoluteTargetPath(path)) continue
    const nfd = path.normalize('NFD')
    spellings.add(path.replace(UNICODE_SPACES_RE, ' '))
    spellings.add(path.replace(/ (AM|PM)\./g, '\u202F$1.'))
    spellings.add(nfd)
    spellings.add(path.replace(/'/g, '\u2019'))
    spellings.add(nfd.replace(/'/g, '\u2019'))
  }
  return [...spellings]
}

function projectedReader(path: string, text: string): BinaryReader {
  const bytes = Buffer.from(text)
  return {
    info: async () => ({ ok: true, value: { name: path, path, kind: 'file', size: bytes.byteLength, mtimeMs: 0 } }),
    read: async (offset, length) => ({ ok: true, value: bytes.subarray(offset, offset + length) }),
    scanLines: async ({ startLine, endLine }) => {
      const scanner = new LineScanner(startLine, endLine)
      scanner.push(bytes)
      return { ok: true, value: scanner.finish() }
    },
    close: async () => {},
  }
}

function wrapReadExecutionEnv(env: ExecutionEnv, statTarget: string, reader?: BinaryReader): ExecutionEnv {
  return new Proxy(env, {
    get(target, prop) {
      if (prop === 'absolutePath') return async () => ({ ok: true as const, value: statTarget })
      if (prop === 'openBinaryReader' && reader) return async () => ({ ok: true as const, value: reader })
      if (prop === 'exists') return async (candidate: string, callCtx: Context) => (candidate !== statTarget ? { ok: true as const, value: false } : target.exists(statTarget, callCtx))
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const innerReadTool = createDurableReadTool({ images: lazyPhotonImages })

function extractTruncationMeta(raw: unknown): Record<string, JsonValue> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const t = raw as Record<string, unknown>
  const projected: Record<string, unknown> = {
    truncated: t['truncated'],
    ...(t['truncatedBy'] === 'lines' || t['truncatedBy'] === 'bytes' ? { truncatedBy: t['truncatedBy'] } : {}),
    totalLines: t['totalLines'],
    totalBytes: t['totalBytes'],
    outputLines: t['outputLines'],
    outputBytes: t['outputBytes'],
    ...(typeof t['lastLinePartial'] === 'boolean' ? { lastLinePartial: t['lastLinePartial'] } : {}),
    ...(typeof t['firstLineExceedsLimit'] === 'boolean' ? { firstLineExceedsLimit: t['firstLineExceedsLimit'] } : {}),
    maxLines: t['maxLines'],
    maxBytes: t['maxBytes'],
  }
  return checkSchema(READ_TOOL_TRUNCATION_SCHEMA, projected) ? (projected as Record<string, JsonValue>) : undefined
}

interface EditableReadArgs {
  offset?: number | undefined
  limit?: number | undefined
}

/**
 * `editable: true` view of the already resolved `statTarget` (canonical path on `nodeId`): one strict snapshot, a
 * revision over its raw text, then the numbered page in original line coordinates.
 */
async function readEditable(
  env: ExecutionEnv, nodeId: string, displayPath: string, statTarget: string, args: EditableReadArgs, ctx: Context,
  redact: (text: string) => string, project?: (text: string) => string,
): Promise<ToolExecutionResult> {
  let raw: string
  try {
    raw = (await readStrictFileSnapshot(env, statTarget, ctx)).text
  } catch (error) {
    throwIfToolAborted(ctx.abortSignal)
    if (error instanceof InvalidUtf8FileError) {
      return toolTextError(`read_failed: editable_unavailable: ${displayPath} is not UTF-8 text (binary or invalid bytes); editable: true reads UTF-8 text only. Use the default read for other files.`)
    }
    return toolTextError(`read_failed: ${redact(errorMessageOf(error))}`)
  }
  throwIfToolAborted(ctx.abortSignal)
  if (raw.includes('\u0000')) {
    return toolTextError(`read_failed: editable_unavailable: ${displayPath} contains NUL bytes (binary); editable: true reads UTF-8 text only. Use the default read for other files.`)
  }
  if (!project && containsRedactions(raw, redact)) {
    return toolTextError(`read_failed: editable_unavailable: ${redact(displayPath)} contains redacted content; the editable view must show the exact file text that edit matches. Re-read without editable: true.`)
  }
  const page = paginateRawLines(project ? projectEditableText(raw, project(raw)).text : raw, args)
  if ('error' in page) return toolTextError(`read_failed: ${page.error}`)
  const revision = fileRevision(nodeId, statTarget, raw)
  const truncation = page.truncation === undefined ? {} : { truncation: page.truncation as unknown as JsonValue }
  return {
    output: [{ type: 'text', text: formatEditablePage(revision, page) }],
    structuredOutput: { path: displayPath, nodeId, revision, content: page.lines.join('\n'), ...truncation } as JsonValue,
    details: { path: displayPath, nodeId, ...truncation } as JsonValue,
  }
}

export function createReadTool(deps: HelmxToolDeps): ToolRegistration<typeof readParameters> {
  return defineTool({
    name: 'read',
    replay: 'safe',
    description: 'Read text files or images (jpg, png, gif, webp, bmp) on the bound node. Text is capped at 2000 lines / 50 KiB per call; paginate with offset/limit. With editable: true, text comes as an editable view for edit: a `Revision: <sha256>` header, 1-based line numbers (`42 | text`) and the same pagination; pass that revision to edit so a stale view is rejected. UTF-8 text only for the editable view.',
    parameters: readParameters,
    structuredOutputSchema: READ_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api, context) {
      const ctx = context ?? BACKGROUND_CONTEXT
      throwIfToolAborted(ctx.abortSignal)
      const raw = args.path
      const protection = deps.contentProtection?.()
      const redact = protection ? (text: string) => captureToolText(deps, protection, api.conversationId, deps.redact, text) : deps.redact
      try {
        rejectTargetReferences(raw)
        const target0 = await resolveToolTarget(deps, api, ctx)
        throwIfToolAborted(ctx.abortSignal)
        if (target0.error !== undefined) return toolTextError(`read_failed: ${protection ? redact(target0.error) : target0.error}`)
        const { nodeId, base, platform, agent } = target0

        const access = await fileAccess(deps, api, target0, raw, 'read', ctx.abortSignal)
        if (access.error !== undefined) return toolTextError(protection ? redact(access.error) : access.error)
        const { env, restricted, path: rawResolvedR } = access
        let displayPath = rawResolvedR.abs
        let statTarget = rawResolvedR.abs
        for (const [idx, candidateRaw] of buildReadCandidates(raw).entries()) {
          const candidate = idx === 0 ? rawResolvedR : resolveTargetPath(candidateRaw, base, platform)
          if (!candidate.ok) continue
          if (idx > 0 && restricted) {
            const violation = cwdScopeViolationText(candidateRaw, base, platform, { resolved: candidate })
            if (violation !== undefined) return toolTextError(protection ? redact(violation) : violation)
          }
          const canonical = await env.canonicalPath(candidate.abs, ctx)
          if (!canonical.ok && canonical.error.code === 'aborted') throwIfToolAborted(ctx.abortSignal)
          const path = canonical.ok ? canonical.value : candidate.abs
          const info = await env.fileInfo(path, ctx)
          // When all spellings miss, let the SDK report the original path's error.
          if (idx === 0 || info.ok) {
            statTarget = path
            displayPath = nodeId === 'local' ? candidate.abs : path
          }
          if (!info.ok) {
            if (info.error.code === 'not_found') continue
            if (info.error.code === 'aborted') throwIfToolAborted(ctx.abortSignal)
            return toolTextError(`read_failed: ${redact(info.error.message)}`)
          }
          if (info.value.kind === 'directory') return toolTextError(`read_failed: ${protection ? redact(raw) : raw} is directory; read only supports regular files`)
          if (info.value.kind !== 'file') return toolTextError(`read_failed: ${protection ? redact(raw) : raw} is not ordinary file (kind=${info.value.kind})`)
          break
        }
        const project = protection ? (text: string) => captureFileText(redact, deps.redact, text) : undefined
        if (protection) displayPath = redact(displayPath)
        if (args.editable === true) {
          const editable = await readEditable(env, nodeId, displayPath, statTarget, args, ctx, redact, project)
          assertCurrentProtection(deps, protection)
          deps.assertNodeAccess(nodeId, 'read', api.conversationId)
          return editable
        }
        let reader: BinaryReader | undefined
        if (project) {
          try {
            const snapshot = await readStrictFileSnapshot(env, statTarget, ctx)
            throwIfToolAborted(ctx.abortSignal)
            reader = projectedReader(statTarget, project(snapshot.text))
          } catch (error) {
            // Leave image detection to the SDK. Invalid UTF-8 decoded by its text path must stay private.
            if (!(error instanceof InvalidUtf8FileError)) throw error
          }
        }
        const readEnvProxy = wrapReadExecutionEnv(env, statTarget, reader)
        const modelsPort = api.models && typeof (api.models as { getModel?: unknown }).getModel === 'function'
          ? api.models
          : ({ getModel: () => undefined } as unknown as ToolExecutionApi['models'])
        const upstream = await innerReadTool.execute(
          { path: statTarget, ...pickDefinedFields(args, 'offset', 'limit') },
          { ...api, get env() { return readEnvProxy }, models: modelsPort, agent: async () => agent },
          ctx,
        )
        throwIfToolAborted(ctx.abortSignal)

        assertCurrentProtection(deps, protection)
        deps.assertNodeAccess(nodeId, 'read', api.conversationId)
        if (project && !reader && upstream.isError !== true && !upstream.output?.some((b) => b.type === 'image')) {
          return toolTextError('read_failed: content protection requires UTF-8 text or a supported image')
        }
        const redactedOutput = (upstream.output ?? []).map((b) => (b.type === 'text' ? { ...b, text: redact(b.text) } : b))
        const redactedDiags = upstream.diagnostics?.map((d) => ({ ...d, message: redact(d.message) }))
        const diagsField = redactedDiags && redactedDiags.length > 0 ? { diagnostics: redactedDiags } : {}

        if (upstream.isError === true) {
          const hasText = redactedOutput.some((b) => b.type === 'text' && b.text !== '')
          if (!hasText) {
            const diagText = redactedDiags?.map((d) => d.message).filter(Boolean).join('\n') ?? ''
            return { output: [{ type: 'text', text: diagText ? `read_failed: ${diagText}` : `read_failed: ${protection ? redact(raw) : raw}` }], isError: true, ...diagsField }
          }
          return { output: redactedOutput, isError: true, ...diagsField }
        }

        const imageBlock = redactedOutput.find((b): b is Extract<(typeof redactedOutput)[number], { type: 'image' }> => b.type === 'image')
        const upstreamDetails = upstream.details as ReadToolDetails | undefined
        const truncation = extractTruncationMeta(upstreamDetails?.truncation)
        const imageUnsupported = typeof upstreamDetails?.imageUnsupportedByModel === 'string' && upstreamDetails.imageUnsupportedByModel ? upstreamDetails.imageUnsupportedByModel : undefined
        const details: Record<string, JsonValue> = {
          path: displayPath,
          nodeId,
          ...(imageBlock ? { mimeType: imageBlock.mimeType } : {}),
          ...(imageUnsupported ? { imageUnsupportedByModel: imageUnsupported } : {}),
          ...(truncation ? { truncation } : {}),
        }

        const output = redactedOutput.length ? redactedOutput : [{ type: 'text' as const, text: '' }]
        const payload = imageBlock
          ? { image: { type: 'image', data: imageBlock.data, mimeType: imageBlock.mimeType } }
          : { content: output.map((b) => b.type === 'text' ? b.text : '').join(''), ...(truncation ? { truncation } : {}) }
        return { output, structuredOutput: { path: displayPath, nodeId, ...payload } as JsonValue, details, ...diagsField }
      } catch (error) {
        throwIfToolAborted(ctx.abortSignal)
        if (error instanceof ContentBoundaryError) return toolTextError(`read_failed: ${error.message}`)
        try {
          return toolTextError(`read_failed: ${redact(nodeAccessErrorText(error) ?? errorMessageOf(error))}`)
        } catch (captureError) {
          if (!(captureError instanceof ContentBoundaryError)) throw captureError
          return toolTextError(`read_failed: ${captureError.message}`)
        }
      }
    },
  })
}
