/**
 * Kernel `read` tool: wraps pi-durable `createReadTool` over EnvFabric with target-platform
 * normalization, `Profile.restrictToCwd`, lazy Photon WASM image scaling, and SecretStash redaction.
 *
 * `editable: true` takes a separate branch after the same path/guard resolution: one strict UTF-8 snapshot (the
 * bytes `edit` matches), a stateless `Revision` header, 1-based line numbers and the same offset/limit paging
 * (`edit-revision.ts`). The default read is untouched, so it pays nothing for the editable view.
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node'
import { createReadTool as createDurableReadTool, type ImageProcessor, type ReadToolDetails } from '@earendil-works/pi-durable/tools'
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema'
import { READ_TOOL_TRUNCATION_SCHEMA, checkSchema, isAbsoluteTargetPath, s, type JsonSchema } from '@helmx/protocol'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { cwdScopeViolationText } from './cwd-scope.js'
import { FILE_REVISION_HEX_LENGTH, fileRevision, formatEditablePage, paginateRawLines } from './edit-revision.js'
import { InvalidUtf8FileError, readStrictFileSnapshot } from './file-env.js'
import { resolveTargetPath } from './target-path.js'
import { acquireNodeFileEnv, isCwdRestricted, resolveToolTarget, toolTextError } from './tool-target.js'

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
    description: `Editable view only: SHA-256 (${FILE_REVISION_HEX_LENGTH} lowercase hex) over node ID, canonical path and the full raw text; pass it to edit to reject a stale view`,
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
  const out = [raw]
  const seen = new Set(out)
  const add = (s: string) => { if (!seen.has(s)) { seen.add(s); out.push(s) } }
  const addVariants = (rel: string) => {
    for (const c of [rel.replace(UNICODE_SPACES_RE, ' '), rel.replace(/ (AM|PM)\./g, '\u202F$1.'), rel.normalize('NFD'), rel.replace(/'/g, '\u2019'), rel.normalize('NFD').replace(/'/g, '\u2019')]) add(c)
  }
  if (!isAbsoluteTargetPath(raw)) addVariants(raw)
  if (raw.startsWith('@') && raw.length > 1) {
    const stripped = raw.slice(1)
    add(stripped)
    if (!isAbsoluteTargetPath(stripped)) addVariants(stripped)
  }
  return out
}

function wrapReadExecutionEnv(env: ExecutionEnv, statTarget: string): ExecutionEnv {
  return new Proxy(env, {
    get(target, prop) {
      if (prop === 'absolutePath') return async () => ({ ok: true as const, value: statTarget })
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
 * revision over its raw text, then the numbered page. Refuses explicitly — never silently degrades to the default
 * read — when the file is not UTF-8 text or contains a registered secret: the model would edit text it cannot see
 * verbatim, and a secret split across lines could leak through a per-line redaction.
 */
async function readEditable(deps: HelmxToolDeps, env: ExecutionEnv, nodeId: string, displayPath: string, statTarget: string, args: EditableReadArgs, ctx: Context): Promise<ToolExecutionResult> {
  let raw: string
  try {
    raw = (await readStrictFileSnapshot(env, statTarget, ctx)).text
  } catch (error) {
    throwIfToolAborted(ctx.abortSignal)
    if (error instanceof InvalidUtf8FileError) {
      return toolTextError(`read_failed: editable_unavailable: ${deps.redact(displayPath)} is not UTF-8 text (binary or invalid bytes); editable: true reads UTF-8 text only. Use the default read for other files.`)
    }
    return toolTextError(`read_failed: ${deps.redact(error instanceof Error ? error.message : String(error))}`)
  }
  throwIfToolAborted(ctx.abortSignal)
  if (raw.includes('\u0000')) {
    return toolTextError(`read_failed: editable_unavailable: ${deps.redact(displayPath)} contains NUL bytes (binary); editable: true reads UTF-8 text only. Use the default read for other files.`)
  }
  // Redaction runs on the whole snapshot before any line is cut, so a secret spanning lines is caught here rather
  // than leaked by a per-line pass. Any redaction means the numbered lines would not be the text edit matches against.
  if (deps.redact(raw) !== raw) {
    return toolTextError(`read_failed: editable_unavailable: ${deps.redact(displayPath)} contains redacted content; the editable view must show the exact file text that edit matches. Re-read without editable: true.`)
  }
  const revision = fileRevision(nodeId, statTarget, raw)
  const page = paginateRawLines(raw, args)
  if ('error' in page) return toolTextError(`read_failed: ${page.error}`)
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
    description: 'Read text files or images (jpg, png, gif, webp, bmp) on the bound node. Text is capped at 2000 lines / 50 KiB per call; paginate with offset/limit. With editable: true, text comes as an editable view for edit: a `Revision: <sha256>` header, 1-based line numbers (`42 | text`) and the same pagination; pass that revision to edit so a stale view is rejected. UTF-8 text only: binary, images and files containing redacted secrets are refused (use the default read).',
    parameters: readParameters,
    structuredOutputSchema: READ_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api, context) {
      const ctx = context ?? BACKGROUND_CONTEXT
      throwIfToolAborted(ctx.abortSignal)
      const raw = args.path
      const target0 = await resolveToolTarget(deps, api, ctx)
      throwIfToolAborted(ctx.abortSignal)
      if ('error' in target0) return toolTextError(`read_failed: ${target0.error}`)
      const { nodeId, base, platform, agent } = target0

      const rawResolvedR = resolveTargetPath(raw, base, platform)
      if (!rawResolvedR.ok) return toolTextError(`invalid_path: ${rawResolvedR.reason}`)
      const restricted = await isCwdRestricted(deps, api.conversationId as number)
      if (restricted) {
        const violation = cwdScopeViolationText(raw, base, platform)
        if (violation !== undefined) return toolTextError(violation)
      }
      const acquired = acquireNodeFileEnv(deps, api, nodeId, base, 'read')
      if ('error' in acquired) { throwIfToolAborted(ctx.abortSignal); return toolTextError(acquired.error) }
      const env = acquired.env

      try {
        let primaryDisplay: string | undefined, primaryStat: string | undefined
        let resolvedDisplay: string | undefined, resolvedStat: string | undefined
        for (const [idx, candidateRaw] of buildReadCandidates(raw).entries()) {
          if (idx > 0 && restricted) {
            const violation = cwdScopeViolationText(candidateRaw, base, platform)
            if (violation !== undefined) return toolTextError(violation)
          }
          const candR = idx === 0 ? rawResolvedR : resolveTargetPath(candidateRaw, base, platform)
          if (!candR.ok) continue
          const canonR = await env.canonicalPath(candR.abs, ctx)
          if (!canonR.ok && canonR.error.code === 'aborted') throwIfToolAborted(ctx.abortSignal)
          const canonical = canonR.ok ? canonR.value : undefined
          const candDisplay = nodeId !== 'local' ? (canonical ?? candR.abs) : candR.abs
          const candStat = canonical ?? candR.abs
          if (idx === 0) { primaryDisplay = candDisplay; primaryStat = candStat }
          const infoR = await env.fileInfo(candStat, ctx)
          if (infoR.ok) {
            if (infoR.value.kind === 'directory') return toolTextError(`read_failed: ${raw} is directory; read only supports regular files`)
            if (infoR.value.kind !== 'file') return toolTextError(`read_failed: ${raw} is not ordinary file (kind=${infoR.value.kind})`)
            resolvedDisplay = candDisplay; resolvedStat = candStat; break
          }
          if (infoR.error.code === 'aborted') throwIfToolAborted(ctx.abortSignal)
          if (infoR.error.code !== 'not_found') return toolTextError(`read_failed: ${deps.redact(infoR.error.message)}`)
        }

        const displayPath = resolvedDisplay ?? primaryDisplay ?? rawResolvedR.abs
        const statTarget = resolvedStat ?? primaryStat ?? rawResolvedR.abs
        if (args.editable === true) return await readEditable(deps, env, nodeId, displayPath, statTarget, args, ctx)
        const readEnvProxy = wrapReadExecutionEnv(env, statTarget)
        const modelsPort = api.models && typeof (api.models as { getModel?: unknown }).getModel === 'function'
          ? api.models
          : ({ getModel: () => undefined } as unknown as ToolExecutionApi['models'])
        const upstream = await innerReadTool.execute(
          { path: statTarget, ...(args.offset !== undefined ? { offset: args.offset } : {}), ...(args.limit !== undefined ? { limit: args.limit } : {}) },
          { ...api, get env() { return readEnvProxy }, models: modelsPort, agent: async () => agent },
          ctx,
        )
        throwIfToolAborted(ctx.abortSignal)

        const redactedOutput = (upstream.output ?? []).map((b) => (b.type === 'text' ? { ...b, text: deps.redact(b.text) } : b))
        const redactedDiags = upstream.diagnostics?.map((d) => ({ ...d, message: deps.redact(d.message) }))
        const diagsField = redactedDiags && redactedDiags.length > 0 ? { diagnostics: redactedDiags } : {}

        if (upstream.isError === true) {
          const hasText = redactedOutput.some((b) => b.type === 'text' && b.text !== '')
          if (!hasText) {
            const diagText = redactedDiags?.map((d) => d.message).filter(Boolean).join('\n') ?? ''
            return { output: [{ type: 'text', text: diagText ? `read_failed: ${diagText}` : `read_failed: ${raw}` }], isError: true, ...diagsField }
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

        if (imageBlock) {
          return {
            output: redactedOutput,
            structuredOutput: { path: displayPath, nodeId, image: { type: 'image', data: imageBlock.data, mimeType: imageBlock.mimeType } } as JsonValue,
            details: details as JsonValue,
            ...diagsField,
          }
        }
        const finalOutput = redactedOutput.length === 0 ? [{ type: 'text' as const, text: '' }] : redactedOutput
        const content = finalOutput.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('')
        return {
          output: finalOutput,
          structuredOutput: { path: displayPath, nodeId, content, ...(truncation ? { truncation } : {}) } as JsonValue,
          details: details as JsonValue,
          ...diagsField,
        }
      } catch (error) {
        throwIfToolAborted(ctx.abortSignal)
        return toolTextError(`read_failed: ${deps.redact(error instanceof Error ? error.message : String(error))}`)
      }
    },
  })
}
