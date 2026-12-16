/**
 * Kernel built-in writable file tools (`write` / `edit`) over EnvFabric with per-node canonical
 * mutation locking, `Profile.restrictToCwd`, multi-hunk diffing, and optional artifact registration.
 */
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'
import { arr, bool, obj, opt, str, type Static } from '@earendil-works/pi-schema'
import { EDIT_TOOL_RESULT_SCHEMA, WRITE_TOOL_META_SCHEMA, assertBoundedPresentationMeta, s, type EditToolResult, type ToolEditDiff } from '@helmx/protocol'
import type { HelmxToolDeps } from '../tool-deps.js'
import { computeMultiEditDiff } from '../tool-edit-diff.js'
import { applyEditOperations, extractEditOperations, prepareEditArguments } from './edit-engine.js'
import { editStatsSuffix, formatCompactEditDiff } from './edit-result-text.js'
import { basenameForShape, createWritableFileEnv, dirnameForShape, resolveWritableTarget } from './file-env.js'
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

/** Model-facing success text: one summary line plus a bounded (~2 KiB / 30 rows) rendering of the redacted diff. */
function editTextResult(head: string, diff: ToolEditDiff): string {
  const compact = formatCompactEditDiff(diff)
  return compact === undefined ? head : `${head}\n${compact}`
}

export function createWriteTool(deps: HelmxToolDeps): ToolRegistration<typeof writeParameters> {
  return defineTool({
    name: 'write',
    description: 'Write a UTF-8 text file on the bound node (overwrites existing; creates missing parent directories). Pass artifact: true to also register as a conversation artifact for Web preview/download ([name](artifact:<id>)).',
    parameters: writeParameters,
    structuredOutputSchema: WRITE_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api, context) {
      const target0 = await resolveToolTarget(deps, api, context)
      if ('error' in target0) return toolTextError(`write_failed: ${target0.error}`)
      const { nodeId, base, platform } = target0
      const violation = await checkCwdScope(deps, api.conversationId as number, args.path, base, platform)
      if (violation !== undefined) return toolTextError(violation)
      const acquired = acquireNodeFileEnv(deps, api, nodeId, base, 'write')
      if ('error' in acquired) return toolTextError(acquired.error)
      try {
        const writableEnv = createWritableFileEnv(acquired.env)
        const initialResolved = resolveTargetPath(args.path, base, platform)
        if (!initialResolved.ok) return toolTextError(`invalid_path: ${initialResolved.reason}`)
        const bytes = Buffer.byteLength(args.content, 'utf8')
        return await writableEnv.withMutationQueue(
          initialResolved.abs,
          async () => {
            const target = await resolveWritableTarget(writableEnv.canonicalProbe, args.path, base, platform, context)
            if (!target.ok) return toolTextError(target.message)
            assertBoundedPresentationMeta(
              { path: target.abs, nodeId, bytesWritten: bytes, ...(args.artifact === true ? { artifactId: 'x'.repeat(240) } : {}) },
              { label: 'write', redact: deps.redact, schema: WRITE_TOOL_META_SCHEMA },
            )
            await writableEnv.ensureDir(dirnameForShape(target.abs), context)
            await writableEnv.writeFile(target.abs, args.content, context)
            if (args.artifact === true) {
              if (!deps.artifacts.writeUploaded) {
                return toolTextError('write_failed: artifact service does not support writeUploaded; cannot register conversation artifact')
              }
              const meta = await deps.artifacts.writeUploaded(api.conversationId as number, {
                name: basenameForShape(target.abs),
                bytes: Buffer.from(args.content, 'utf8'),
              })
              const data = { path: target.abs, nodeId, bytesWritten: bytes, artifactId: meta.id } as JsonValue
              return {
                output: [{ type: 'text' as const, text: `write_ok: ${target.abs} (node ${nodeId}, ${bytes} bytes)\n[Artifact] id=${meta.id} name=${meta.name}` }],
                structuredOutput: data,
                details: data,
              }
            }
            const data = { path: target.abs, nodeId, bytesWritten: bytes } as JsonValue
            return { output: [{ type: 'text' as const, text: `write_ok: ${target.abs} (node ${nodeId}, ${bytes} bytes)` }], structuredOutput: data, details: data }
          },
          context,
        )
      } catch (error) {
        return toolTextError(`write_failed: ${deps.redact(String(error))}`)
      }
    },
  })
}

const singleEditItemParameters = obj({
  oldText: str({ description: 'Exact text to replace' }),
  newText: str({ description: 'Literal replacement ("" to delete)' }),
  replaceAll: opt(bool({ description: 'Replace all occurrences' })),
  allowEmbeddedMatch: opt(bool({ description: 'Allow replaceAll inside identifiers' })),
})

const editParameters = obj({
  path: str({ description: 'Target file path (relative to cwd or absolute)' }),
  oldText: opt(str({ description: 'Exact text to replace (single-edit mode; mutually exclusive with edits[])' })),
  newText: opt(str({ description: 'Literal replacement ("" to delete)' })),
  replaceAll: opt(bool({ description: 'Replace all occurrences (default false)' })),
  allowEmbeddedMatch: opt(bool({ description: 'Allow replaceAll inside identifiers' })),
  edits: opt(arr(singleEditItemParameters, { description: 'Atomic non-adjacent edits (mutually exclusive with oldText/newText)' })),
  artifact: opt(bool({ description: 'Also register the updated file as a Web conversation artifact' })),
})

export function createEditTool(deps: HelmxToolDeps): ToolRegistration<typeof editParameters> {
  return defineTool({
    name: 'edit',
    description:
      'Replace text in an existing file on the bound node. Provide EITHER { path, oldText, newText } OR atomic { path, edits: [{ oldText, newText }, ...] } (never both). oldText must match exact whitespace/indentation and be unique unless replaceAll is true; newText must be complete literal text ("" to delete). Pass artifact: true to also register as a Web artifact.',
    parameters: editParameters,
    prepareArguments: (raw) => prepareEditArguments(raw) as Static<typeof editParameters>,
    structuredOutputSchema: EDIT_TOOL_RESULT_SCHEMA,
    async execute(args, api, context) {
      const opsR = extractEditOperations(args)
      if (!opsR.ok) return toolTextError(opsR.error)
      if (args.artifact === true && !deps.artifacts.writeUploaded) {
        return toolTextError('edit_failed: artifact service does not support writeUploaded; cannot register conversation artifact')
      }
      const target0 = await resolveToolTarget(deps, api, context)
      if ('error' in target0) return toolTextError(`edit_failed: ${target0.error}`)
      const { nodeId, base, platform } = target0
      const violation = await checkCwdScope(deps, api.conversationId as number, args.path, base, platform)
      if (violation !== undefined) return toolTextError(violation)
      const acquired = acquireNodeFileEnv(deps, api, nodeId, base, 'edit')
      if ('error' in acquired) return toolTextError(acquired.error)
      try {
        const writableEnv = createWritableFileEnv(acquired.env)
        const initialResolved = resolveTargetPath(args.path, base, platform)
        if (!initialResolved.ok) return toolTextError(`invalid_path: ${initialResolved.reason}`)
        return await writableEnv.withMutationQueue(
          initialResolved.abs,
          async () => {
            const target = await resolveWritableTarget(writableEnv.canonicalProbe, args.path, base, platform, context)
            if (!target.ok) return toolTextError(target.message)
            const snapshot = await writableEnv.readFileSnapshot(target.abs, context)
            const applied = applyEditOperations(snapshot.text, opsR.operations, target.abs, deps.redact)
            if (!applied.ok) return toolTextError(applied.error)
            const diff = computeMultiEditDiff(applied.lfOriginal, applied.lfUpdated, applied.appliedSpans, deps.redact, {
              detailsEnvelope: { path: target.abs, nodeId, reserveArtifactIdBytes: args.artifact === true ? 256 : 0 },
            })
            const replaced = applied.changed
            assertBoundedPresentationMeta(
              { path: target.abs, nodeId, replaced, diff, ...(args.artifact === true ? { artifactId: 'x'.repeat(240) } : {}) },
              { label: 'edit', redact: deps.redact, schema: EDIT_TOOL_RESULT_SCHEMA },
            )
            if (replaced) {
              await writableEnv.verifySnapshotUnchanged(target.abs, snapshot, context)
              await writableEnv.writeFile(target.abs, applied.updatedFileContent, context)
            }
            let artifactMeta: { id: string; name: string } | undefined
            if (args.artifact === true) {
              try {
                const meta = await deps.artifacts.writeUploaded!(api.conversationId as number, {
                  name: basenameForShape(target.abs),
                  bytes: Buffer.from(applied.updatedFileContent, 'utf8'),
                })
                artifactMeta = { id: meta.id, name: meta.name }
              } catch (artifactError) {
                return toolTextError(replaced
                  ? `edit_failed: file was updated at ${target.abs}, but artifact registration failed: ${deps.redact(String(artifactError))}`
                  : `edit_failed: artifact registration failed: ${deps.redact(String(artifactError))}`)
              }
            }
            const structured: EditToolResult = { path: target.abs, nodeId, replaced, diff, ...(artifactMeta ? { artifactId: artifactMeta.id } : {}) }
            const okLine = replaced
              ? `edit_ok: ${target.abs} (node ${nodeId}, replaced ${applied.totalReplacements} ${applied.totalReplacements === 1 ? 'occurrence' : 'occurrences'}, ${editStatsSuffix(diff)})`
              : `edit_noop: ${target.abs} (node ${nodeId}, ${applied.totalReplacements} ${applied.totalReplacements === 1 ? 'occurrence' : 'occurrences'} matched but newText is identical; file untouched)`
            const text = editTextResult(okLine, diff)
            return {
              output: [{ type: 'text', text: artifactMeta ? `${text}\n[Artifact] id=${artifactMeta.id} name=${artifactMeta.name}` : text }],
              structuredOutput: structured as unknown as JsonValue,
              details: structured as unknown as JsonValue,
            }
          },
          context,
        )
      } catch (error) {
        return toolTextError(`edit_failed: ${deps.redact(String(error))}`)
      }
    },
  })
}
