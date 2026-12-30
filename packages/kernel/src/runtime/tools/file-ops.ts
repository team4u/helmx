/**
 * Kernel built-in writable file tools (`write` / `edit`) over EnvFabric with per-node canonical
 * mutation locking, `Profile.restrictToCwd`, multi-hunk diffing, and optional artifact registration.
 */
import type { Context } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError, Result } from '@earendil-works/pi-durable/env'
import { envWithFileMutationQueue } from '@helmx/envfabric'
import { createHash } from 'node:crypto'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import { arr, bool, int, obj, opt, str, type Static } from '@earendil-works/pi-schema'
import { EDIT_TOOL_RESULT_SCHEMA, WRITE_TOOL_META_SCHEMA, assertBoundedPresentationMeta, contentReferences, s, targetPathShape, TOOL_PRESENTATION_META_MAX_BYTES, type ContentProtection, type EditToolResult, type FileCasResult } from '@helmx/protocol'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { applyTextEdits, editableRevision, extractEditOperations, fileRevision, formatRevisionLine, prepareEditArguments, projectEditableText, type TextEditRange } from '@helmx/env-io'
import { assertCurrentProtection, authorizeReferences, captureFileText, captureToolText, ContentBoundaryError, redactAuthorizedValues, rejectTargetReferences, requireReferenceProtection } from './content-boundary.js'
import { computeTextEditDiff, editFidelityHints, formatCompactEditDiff } from '@helmx/env-io/text-edit-diff'
import { checkEditRevision, editFailure, editStructuredOutput } from './edit-feedback.js'
import { basenameForShape, changedSinceSnapshot, dirnameForShape, fileValue, readStrictFileSnapshot } from './file-env.js'
import { nodeAccessErrorText } from './guards.js'
import { fileAccess, resolveToolTarget, toolTextError } from './tool-target.js'
import { nodePathForShape } from './target-path.js'

export const FILE_TOOL_PROMPT_GUIDELINES = [
  {
    name: 'edit',
    promptGuidelines: [
      'Prefer `edit` for modifying existing text files. Use `edits[]` for multiple changes in the same file. ' +
      'Do not use shell commands such as `apply_patch`, `sed -i`, or Python scripts for routine file edits. ' +
      'Reserve shell-based modifications for bulk transformations, code generation, or operations the file tools cannot express. ' +
      'If an edit fails due to a mismatch, re-read the file and retry.',
    ],
  },
  { name: 'write', promptGuidelines: ['Prefer `write` for creating new text files.'] },
]

const writeParameters = obj({
  path: str({ description: 'Target file path (relative to cwd or absolute; creates parent dirs)' }),
  content: str({ description: 'UTF-8 text content to write' }),
  artifact: opt(bool({ description: 'Also register as a Web conversation artifact (returns artifact:<id>)' })),
})

const WRITE_STRUCTURED_OUTPUT_SCHEMA = s.object({
  path: s.string({ description: 'Actual resolved absolute path written (canonicalized if pre-existing; not raw input)' }),
  nodeId: s.string({ description: 'Node where file was written' }),
  bytesWritten: s.number(),
  artifactId: s.optional(s.string()),
})

/** Resolve a new file through its nearest existing directory, without following an ambiguous dangling link. */
async function referenceFilePath(env: ExecutionEnv, path: string, context: Context): Promise<string> {
  const initial = path
  for (;;) {
    const canonical = await env.canonicalPath(path, context)
    if (canonical.ok) return path === initial ? canonical.value : nodePathForShape(targetPathShape(initial)).join(canonical.value, initial.slice(path.length))
    if (canonical.error.code !== 'not_found') break
    const info = await env.fileInfo(path, context)
    if (info.ok || info.error.code !== 'not_found') break
    const parent = dirnameForShape(path)
    if (parent === path) break
    path = parent
  }
  throwIfToolAborted(context.abortSignal)
  throw new ContentBoundaryError('content_target_unavailable: cannot resolve the destination of a protected write')
}

async function authorizeFileReferences(
  deps: HelmxToolDeps, protection: ContentProtection | undefined, conversationId: number, nodeId: string,
  path: string, context: Context, references: readonly string[],
) {
  return authorizeReferences(deps, requireReferenceProtection(protection), {
    conversationId, nodeId, signal: context.abortSignal, target: { kind: 'file', path },
  }, references)
}

function materializeFileReferences(text: string, values: ReadonlyMap<string, string>, insertions?: readonly TextEditRange[]): string {
  const pattern = new RegExp([...values.keys()].map((key) => key.replace(/[{}]/g, '\\$&')).join('|'), 'g')
  const resolve = (inserted: string) => inserted.replace(pattern, (reference) => values.get(reference)!)
  if (!insertions) return resolve(text)
  const parts: string[] = []
  let offset = 0
  for (const { start, end } of insertions) {
    parts.push(text.slice(offset, start), resolve(text.slice(start, end)))
    offset = end
  }
  return parts.join('') + text.slice(offset)
}

async function mutateFile(
  deps: HelmxToolDeps,
  api: ToolExecutionApi,
  context: Context,
  action: 'write' | 'edit',
  path: string,
  protection: ContentProtection | undefined,
  hasReferences: boolean,
  run: (env: ExecutionEnv, path: string, nodeId: string, confirmTarget: () => Promise<void>) => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  const redact = protection ? (text: string) => captureToolText(deps, protection, api.conversationId, deps.redact, text) : deps.redact
  const revision = protection?.revision
  const generation = hasReferences ? protection?.useGeneration?.(api.conversationId) : undefined
  try {
    rejectTargetReferences(path)
    if (hasReferences) requireReferenceProtection(protection)
    const resolved = await resolveToolTarget(deps, api, context)
    if (resolved.error !== undefined) return toolTextError(`${action}_failed: ${protection ? redact(resolved.error) : resolved.error}`)
    const { nodeId } = resolved
    const access = await fileAccess(deps, api, resolved, path, action, context.abortSignal)
    if (access.error !== undefined) return toolTextError(protection ? redact(access.error) : access.error)
    const { env, path: initial } = access
    return await envWithFileMutationQueue(env, initial.abs, async () => {
      deps.assertNodeAccess(nodeId, 'write', api.conversationId)
      // A symlink can be retargeted while queued or while an approval is pending.
      const canonical = hasReferences ? undefined : await env.canonicalPath(initial.abs, context)
      const target = canonical === undefined ? await referenceFilePath(env, initial.abs, context) : canonical.ok ? canonical.value : initial.abs
      return run(env, target, nodeId, async () => {
        if (hasReferences && await referenceFilePath(env, initial.abs, context) !== target) {
          throw new ContentBoundaryError('content_target_changed: the protected write destination changed')
        }
        assertCurrentProtection(deps, protection)
        if (protection?.revision !== revision || (hasReferences && protection?.useGeneration?.(api.conversationId) !== generation)) {
          throw new ContentBoundaryError('content_protection_changed: review the current policy and retry')
        }
        throwIfToolAborted(context.abortSignal)
        deps.assertNodeAccess(nodeId, 'write', api.conversationId)
      })
    }, context)
  } catch (error) {
    throwIfToolAborted(context.abortSignal)
    if (error instanceof ContentBoundaryError) return toolTextError(`${action}_failed: ${error.message}`)
    try {
      return toolTextError(`${action}_failed: ${redact(nodeAccessErrorText(error) ?? String(error))}`)
    } catch (captureError) {
      if (!(captureError instanceof ContentBoundaryError)) throw captureError
      return toolTextError(`${action}_failed: ${captureError.message}`)
    }
  }
}

interface ConditionalFileEnv extends ExecutionEnv {
  writeFileCas?(path: string, content: string, sha256: string, context: Context): Promise<Result<FileCasResult, FileError>>
}

async function persistFileContent(
  env: ExecutionEnv, path: string, content: string, context: Context, protectedContent: boolean,
  expected?: Uint8Array | string,
): Promise<boolean> {
  try {
    const cas = expected === undefined ? undefined : (env as ConditionalFileEnv).writeFileCas
    if (expected !== undefined && cas) {
      const sha256 = createHash('sha256').update(expected).digest('hex')
      return fileValue(await cas.call(env, path, content, sha256, context)).written
    }
    fileValue(await env.writeFile(path, content, context))
    return true
  } catch (error) {
    if (protectedContent) throw new ContentBoundaryError('content_write_failed: the environment could not persist the protected file content')
    throw error
  }
}

async function fileResult(
  deps: HelmxToolDeps, conversationId: number, result: EditToolResult | { path: string; nodeId: string; bytesWritten: number },
  text: string, artifactContent?: string,
): Promise<ToolExecutionResult> {
  let artifactId: string | undefined
  if (artifactContent !== undefined) {
    if (!('replaced' in result) && !deps.artifacts.writeUploaded) {
      return toolTextError('write_failed: artifact service does not support writeUploaded; cannot register conversation artifact')
    }
    try {
      const meta = await deps.artifacts.writeUploaded!(conversationId, {
        name: basenameForShape(result.path), bytes: Buffer.from(artifactContent, 'utf8'),
      })
      artifactId = meta.id
      text += `\n[Artifact] id=${meta.id} name=${meta.name}`
    } catch (error) {
      if (!('replaced' in result)) throw error
      const update = result.replaced ? `file was updated at ${result.path}, but ` : ''
      return toolTextError(`edit_failed: ${update}artifact registration failed: ${deps.redact(String(error))}`)
    }
  }
  const data = (artifactId === undefined ? result : { ...result, artifactId }) as unknown as JsonValue
  return { output: [{ type: 'text', text }], structuredOutput: data, details: data }
}

export function createWriteTool(deps: HelmxToolDeps): ToolRegistration<typeof writeParameters> {
  return defineTool({
    name: 'write',
    description: 'Write a UTF-8 text file on the bound node (overwrites existing; creates missing parent directories). Pass artifact: true to also register as a conversation artifact for Web preview/download ([name](artifact:<id>)).',
    parameters: writeParameters,
    structuredOutputSchema: WRITE_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api, context) {
      const protection = deps.contentProtection?.()
      const references = contentReferences(args.content)
      return mutateFile(deps, api, context, 'write', args.path, protection, references.length > 0, async (env, path, nodeId, confirmTarget) => {
        const approval = references.length ? await authorizeFileReferences(deps, protection, api.conversationId, nodeId, path, context, references) : undefined
        const values = approval?.values
        const redact = redactAuthorizedValues(values, deps.redact)
        const capture = protection ? (text: string) => captureToolText(deps, protection, api.conversationId, redact, text) : deps.redact
        const content = values ? materializeFileReferences(args.content, values) : args.content
        const result = { path: protection ? capture(path) : path, nodeId, bytesWritten: Buffer.byteLength(content, 'utf8') }
        const artifact = args.artifact === true ? (protection ? captureFileText(capture, redact, args.content) : args.content) : undefined
        assertBoundedPresentationMeta(
          { ...result, ...(args.artifact === true ? { artifactId: 'x'.repeat(240) } : {}) },
          { label: 'write', redact: capture, schema: WRITE_TOOL_META_SCHEMA },
        )
        await confirmTarget()
        approval?.assertCurrent()
        fileValue(await env.createDir(dirnameForShape(path), { recursive: true }, context))
        await confirmTarget()
        approval?.assertCurrent()
        await persistFileContent(env, path, content, context, protection !== undefined)
        if (deps.contentProtection?.() !== protection) {
          return toolTextError('write_failed: file was written, but content protection changed before the result could be published')
        }
        const text = `write_ok: ${result.path} (node ${nodeId}, ${result.bytesWritten} bytes)`
        return fileResult(deps, api.conversationId, result, text, artifact)
      })
    },
  })
}

const line = (description: string) => opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description }))
const editFields = {
  oldText: opt(str({ minLength: 1, description: 'Exact text to match, including whitespace' })),
  newText: opt(str({ description: 'Literal replacement (empty string deletes)' })),
  replaceAll: opt(bool({ description: 'Replace every occurrence in the file or range' })),
  allowEmbeddedMatch: opt(bool({ description: 'Allow replaceAll inside identifiers' })),
  start: line('First line of the inclusive range'),
  end: line('Last line of the inclusive range'),
  before: line('Insert above this line'),
  after: line('Insert below this line'),
  text: opt(str({ description: 'Lines to insert, without line numbers' })),
}

const editParameters = obj({
  path: str({ minLength: 1, description: 'Existing file path on the bound node' }),
  revision: opt(str({ pattern: '^[0-9a-f]{64}$', description: 'File version from read(editable:true) or the last edit. Required for all line operations.' })),
  ...editFields,
  edits: opt(arr(obj(editFields), { minItems: 1, description: 'Atomic operations on one original snapshot. Omit single-operation fields.' })),
  artifact: opt(bool({ description: 'Also register the result as a Web conversation artifact' })),
})

export function createEditTool(deps: HelmxToolDeps): ToolRegistration<typeof editParameters> {
  return defineTool({
    name: 'edit',
    description:
      'Edit a file using one operation or a non-overlapping edits[] batch. {oldText,newText} matches exact text uniquely unless replaceAll is true. Add start,end to limit matching to a line range. {start,end,newText} replaces whole lines (empty deletes). {before,text} or {after,text} inserts lines. Line numbers are 1-based, inclusive and require the same top-level revision from read with editable:true. Check current lines on conflict. Omit line labels from all text. Use {oldText,newText} for small unique changes; prefer the line-based forms (read editable:true) for large replacements, insertions, deletions or repeated text.',
    parameters: editParameters,
    prepareArguments: (raw) => prepareEditArguments(raw) as Static<typeof editParameters>,
    structuredOutputSchema: editStructuredOutput,
    async execute(args, api, context) {
      const opsR = extractEditOperations(args)
      if (!opsR.ok) return editFailure(opsR.error, deps.redact)
      if (args.artifact === true && !deps.artifacts.writeUploaded) {
        return toolTextError('edit_failed: artifact service does not support writeUploaded; cannot register conversation artifact')
      }
      const protection = deps.contentProtection?.()
      if (opsR.operations.some((op) => 'oldText' in op && contentReferences(op.oldText).length > 0)) {
        return toolTextError('edit_failed: invalid_content_reference: use a revision and a complete line range to replace projected text')
      }
      const references = [...new Set(opsR.operations.flatMap((op) => contentReferences('text' in op ? op.text : op.newText)))]
      return mutateFile(deps, api, context, 'edit', args.path, protection, references.length > 0, async (env, path, nodeId, confirmTarget) => {
        const capture = protection ? (text: string) => captureToolText(deps, protection, api.conversationId, deps.redact, text) : deps.redact
        const project = (raw: string) => protection ? projectEditableText(raw, captureFileText(capture, deps.redact, raw)) : undefined
        const displayPath = protection ? capture(path) : path
        const snapshot = await readStrictFileSnapshot(env, path, context)
        assertCurrentProtection(deps, protection)
        const projection = project(snapshot.text)
        if (protection && snapshot.text.includes('\0')) {
          return editFailure({ code: 'unsafe_snapshot', message: 'Protected editing requires UTF-8 text without NUL bytes.' }, capture)
        }
        if (opsR.revision !== undefined) {
          const failure = checkEditRevision(snapshot.text, nodeId, path, opsR.revision, opsR.operations, capture, projection)
          if (failure) return failure
        }
        const applied = applyTextEdits(snapshot.text, opsR.operations, {
          displayPath, redact: capture, allowLineOperations: opsR.revision !== undefined,
          protectedRanges: projection?.protectedRanges, diagnosticText: projection?.text.replace(/\r\n?/g, '\n'),
        })
        if (!applied.ok) return editFailure(applied.error, capture)
        const approval = references.length ? await authorizeFileReferences(deps, protection, api.conversationId, nodeId, path, context, references) : undefined
        const values = approval?.values
        const content = values ? materializeFileReferences(applied.updatedContent, values, applied.insertedRanges) : applied.updatedContent
        const redact = redactAuthorizedValues(values, deps.redact)
        const present = protection ? (text: string) => captureToolText(deps, protection, api.conversationId, redact, text) : deps.redact
        const safeFile = protection ? (text: string) => captureFileText(present, redact, text) : deps.redact
        const revision = protection && !content.includes('\0') ? fileRevision(nodeId, path, content) : editableRevision(nodeId, path, content, deps.redact)
        const artifact = args.artifact === true ? (protection ? safeFile(applied.updatedContent) : applied.updatedContent) : undefined
        const version = revision === undefined ? {} : { revision }
        const diff = computeTextEditDiff(snapshot.text, content, safeFile, {
          maxDetailsBytes: TOOL_PRESENTATION_META_MAX_BYTES - Buffer.byteLength(JSON.stringify(version)),
          detailsEnvelope: { path: displayPath, nodeId, reserveArtifactIdBytes: args.artifact === true ? 256 : 0 },
        }, values ? undefined : applied.appliedSpans)
        const replaced = content !== snapshot.text
        const result: EditToolResult = { path: displayPath, nodeId, replaced, diff, ...version }
        assertBoundedPresentationMeta(
          { ...result, ...(args.artifact === true ? { artifactId: 'x'.repeat(240) } : {}) },
          { label: 'edit', redact: present, schema: EDIT_TOOL_RESULT_SCHEMA },
        )
        const conflict = (raw: string) => checkEditRevision(raw, nodeId, path, undefined, opsR.operations, present,
          protection ? projectEditableText(raw, safeFile(raw)) : undefined)!
        if (replaced) {
          await confirmTarget()
          const changed = await changedSinceSnapshot(env, path, snapshot, context)
          assertCurrentProtection(deps, protection)
          deps.assertNodeAccess(nodeId, 'write', api.conversationId)
          if (changed !== undefined) return conflict(changed)
          approval?.assertCurrent()
          const written = await persistFileContent(env, path, content, context, protection !== undefined,
            protection ? snapshot.bytes ?? snapshot.text : undefined)
          if (!written) {
            const latest = await readStrictFileSnapshot(env, path, context)
            assertCurrentProtection(deps, protection)
            return conflict(latest.text)
          }
        }
        if (deps.contentProtection?.() !== protection) {
          const status = replaced ? 'file was updated, but ' : ''
          return toolTextError(`edit_failed: ${status}content protection changed before the result could be published`)
        }
        const head = replaced
          ? `edit_ok: ${displayPath} (node ${nodeId}, +${diff.addedLines} -${diff.removedLines} lines)`
          : `edit_noop: ${displayPath} (node ${nodeId}, identical content, file untouched)`
        const text = [head, version.revision && formatRevisionLine(version.revision), formatCompactEditDiff(diff), ...editFidelityHints(diff)].filter(Boolean).join('\n')
        return fileResult(deps, api.conversationId, result, text, artifact)
      })
    },
  })
}
