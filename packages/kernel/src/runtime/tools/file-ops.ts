/**
 * Kernel built-in writable file tools (`write` / `edit`) over EnvFabric with per-node canonical
 * mutation locking, `Profile.restrictToCwd`, multi-hunk diffing, and optional artifact registration.
 */
import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import { arr, bool, int, obj, opt, str, type Static } from '@earendil-works/pi-schema'
import { EDIT_TOOL_RESULT_SCHEMA, WRITE_TOOL_META_SCHEMA, assertBoundedPresentationMeta, s, TOOL_PRESENTATION_META_MAX_BYTES, type EditToolResult } from '@helmx/protocol'
import type { HelmxToolDeps } from '../tool-deps.js'
import { applyTextEdits, editableRevision, extractEditOperations, formatRevisionLine, prepareEditArguments } from '@helmx/env-io'
import { computeTextEditDiff, editFidelityHints, formatCompactEditDiff } from '@helmx/env-io/text-edit-diff'
import { checkEditRevision, editFailure, editStructuredOutput } from './edit-feedback.js'
import { basenameForShape, createWritableFileEnv, dirnameForShape, resolveWritableTarget, type WritableFileEnv } from './file-env.js'
import { resolveTargetPath } from './target-path.js'
import { acquireNodeFileEnv, checkCwdScope, resolveToolTarget, toolTextError } from './tool-target.js'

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

async function mutateFile(
  deps: HelmxToolDeps,
  api: ToolExecutionApi,
  context: Context,
  action: 'write' | 'edit',
  path: string,
  run: (env: WritableFileEnv, path: string, nodeId: string) => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  const resolved = await resolveToolTarget(deps, api, context)
  if ('error' in resolved) return toolTextError(`${action}_failed: ${resolved.error}`)
  const { nodeId, base, platform } = resolved
  const violation = await checkCwdScope(deps, api.conversationId, path, base, platform)
  if (violation !== undefined) return toolTextError(violation)
  const acquired = acquireNodeFileEnv(deps, api, nodeId, base, action)
  if ('error' in acquired) return toolTextError(acquired.error)
  try {
    const env = createWritableFileEnv(acquired.env)
    const initial = resolveTargetPath(path, base, platform)
    if (!initial.ok) return toolTextError(`invalid_path: ${initial.reason}`)
    return await env.withMutationQueue(initial.abs, async () => {
      const target = await resolveWritableTarget(env.canonicalProbe, path, base, platform, context)
      return target.ok ? run(env, target.abs, nodeId) : toolTextError(target.message)
    }, context)
  } catch (error) {
    return toolTextError(`${action}_failed: ${deps.redact(String(error))}`)
  }
}

function fileResult(text: string, data: JsonValue, artifact?: { id: string; name: string }): ToolExecutionResult {
  return {
    output: [{ type: 'text', text: artifact ? `${text}\n[Artifact] id=${artifact.id} name=${artifact.name}` : text }],
    structuredOutput: data,
    details: data,
  }
}

export function createWriteTool(deps: HelmxToolDeps): ToolRegistration<typeof writeParameters> {
  return defineTool({
    name: 'write',
    description: 'Write a UTF-8 text file on the bound node (overwrites existing; creates missing parent directories). Pass artifact: true to also register as a conversation artifact for Web preview/download ([name](artifact:<id>)).',
    parameters: writeParameters,
    structuredOutputSchema: WRITE_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api, context) {
      return mutateFile(deps, api, context, 'write', args.path, async (env, path, nodeId) => {
        const result = { path, nodeId, bytesWritten: Buffer.byteLength(args.content, 'utf8') }
        assertBoundedPresentationMeta(
          { ...result, ...(args.artifact === true ? { artifactId: 'x'.repeat(240) } : {}) },
          { label: 'write', redact: deps.redact, schema: WRITE_TOOL_META_SCHEMA },
        )
        await env.ensureDir(dirnameForShape(path), context)
        await env.writeFile(path, args.content, context)
        const text = `write_ok: ${path} (node ${nodeId}, ${result.bytesWritten} bytes)`
        if (args.artifact !== true) return fileResult(text, result)
        if (!deps.artifacts.writeUploaded) {
          return toolTextError('write_failed: artifact service does not support writeUploaded; cannot register conversation artifact')
        }
        const meta = await deps.artifacts.writeUploaded(api.conversationId, {
          name: basenameForShape(path),
          bytes: Buffer.from(args.content, 'utf8'),
        })
        return fileResult(text, { ...result, artifactId: meta.id }, meta)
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
      return mutateFile(deps, api, context, 'edit', args.path, async (env, path, nodeId) => {
        const snapshot = await env.readFileSnapshot(path, context)
        if (opsR.revision !== undefined) {
          const failure = checkEditRevision(snapshot.text, nodeId, path, opsR.revision, opsR.operations, deps.redact)
          if (failure) return failure
        }
        const applied = applyTextEdits(snapshot.text, opsR.operations, {
          displayPath: path, redact: deps.redact, allowLineOperations: opsR.revision !== undefined,
        })
        if (!applied.ok) return editFailure(applied.error, deps.redact)
        const revision = editableRevision(nodeId, path, applied.updatedContent, deps.redact)
        const version = revision === undefined ? {} : { revision }
        const diff = computeTextEditDiff(snapshot.text, applied.updatedContent, deps.redact, {
          maxDetailsBytes: TOOL_PRESENTATION_META_MAX_BYTES - Buffer.byteLength(JSON.stringify(version)),
          detailsEnvelope: { path, nodeId, reserveArtifactIdBytes: args.artifact === true ? 256 : 0 },
        }, applied.appliedSpans)
        const replaced = applied.changed
        const result = { path, nodeId, replaced, diff, ...version }
        assertBoundedPresentationMeta(
          { ...result, ...(args.artifact === true ? { artifactId: 'x'.repeat(240) } : {}) },
          { label: 'edit', redact: deps.redact, schema: EDIT_TOOL_RESULT_SCHEMA },
        )
        if (replaced) {
          const changed = await env.changedSinceSnapshot(path, snapshot, context)
          if (changed !== undefined) {
            return checkEditRevision(changed, nodeId, path, undefined, opsR.operations, deps.redact)!
          }
          await env.writeFile(path, applied.updatedContent, context)
        }
        let artifactMeta: { id: string; name: string } | undefined
        if (args.artifact === true) {
          try {
            const meta = await deps.artifacts.writeUploaded!(api.conversationId, {
              name: basenameForShape(path),
              bytes: Buffer.from(applied.updatedContent, 'utf8'),
            })
            artifactMeta = { id: meta.id, name: meta.name }
          } catch (artifactError) {
            return toolTextError(replaced
              ? `edit_failed: file was updated at ${path}, but artifact registration failed: ${deps.redact(String(artifactError))}`
              : `edit_failed: artifact registration failed: ${deps.redact(String(artifactError))}`)
          }
        }
        const structured: EditToolResult = { ...result, ...(artifactMeta ? { artifactId: artifactMeta.id } : {}) }
        const head = replaced
          ? `edit_ok: ${path} (node ${nodeId}, +${diff.addedLines} -${diff.removedLines} lines)`
          : `edit_noop: ${path} (node ${nodeId}, identical content, file untouched)`
        const text = [head, version.revision && formatRevisionLine(version.revision), formatCompactEditDiff(diff), ...editFidelityHints(diff)].filter(Boolean).join('\n')
        return fileResult(text, structured as unknown as JsonValue, artifactMeta)
      })
    },
  })
}
