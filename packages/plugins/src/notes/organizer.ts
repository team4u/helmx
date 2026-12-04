/**
 * CAS-guarded Inbox Organizer proposals, deterministic line diffing, and
 * conflict-honest batch proposal application for `builtin:notes`.
 *
 * Notice: all JSON Schema `description` fields remain plain English (no Chinese)
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */
import { HelmxError, isPlainObject } from '@helmx/protocol'
import type { NoteReadResult, PlanInboxProposalItem } from './contracts.js'
import { normalizeVaultIdParam } from './sources.js'
import { normalizeNoteRelPath } from './vault.js'

export type OrganizerProposalKind = 'update' | 'create' | 'move' | 'delete' | 'merge'

export interface OrganizerMergeSource {
  path: string
  expectedSha256: string
}

export interface OrganizerProposalItem {
  id: string
  kind: OrganizerProposalKind
  summary: string
  vault: string
  path: string
  targetVault?: string
  targetPath?: string
  expectedSha256?: string
  sourcePaths?: OrganizerMergeSource[]
  newContent?: string
}

export type LineDiffKind = 'context' | 'add' | 'remove'

export interface LineDiffEntry {
  kind: LineDiffKind
  text: string
}

export interface OrganizerIoPort {
  read(vault: string, relPath: string): Promise<{ content: string; sha256: string }>
  save(input: {
    vault: string
    path: string
    content: string
    expectedSha256?: string
  }): Promise<{ path: string; sha256: string }>
  create(input: {
    vault: string
    path: string
    content: string
  }): Promise<{ path: string; sha256: string }>
  delete(input: { vault: string; path: string }): Promise<{ path: string; deleted: true }>
}

export interface OrganizerAppliedItem {
  id: string
  kind: OrganizerProposalKind
  vault: string
  path: string
  targetVault?: string
  targetPath?: string
  sha256?: string
}

export interface OrganizerSkippedConflict {
  id: string
  kind: OrganizerProposalKind
  vault: string
  path: string
  reason: string
}

export interface OrganizerApplyError {
  id: string
  kind: OrganizerProposalKind
  vault: string
  path: string
  code: string
  message: string
}

export interface ApplyOrganizerProposalResult {
  applied: OrganizerAppliedItem[]
  skippedConflicts: OrganizerSkippedConflict[]
  errors: OrganizerApplyError[]
}

export const ORGANIZER_MERGE_SOURCE_SCHEMA = {
  type: 'object',
  required: ['path', 'expectedSha256'],
  additionalProperties: false,
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      description: 'Source inbox note path absorbed atomically by a merge proposal',
    },
    expectedSha256: {
      type: 'string',
      minLength: 1,
      description: 'Optimistic CAS SHA-256 digest of the absorbed inbox source note',
    },
  },
} as const

export const ORGANIZER_PROPOSAL_ITEM_SCHEMA = {
  type: 'object',
  required: ['id', 'kind', 'summary', 'vault', 'path'],
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      minLength: 1,
      description: 'Unique proposal item identifier within the organizer batch',
    },
    kind: {
      type: 'string',
      enum: ['update', 'create', 'move', 'delete', 'merge'],
      description: 'Operation kind to perform on the target note',
    },
    summary: {
      type: 'string',
      minLength: 1,
      description: 'Short human-readable summary of the proposed change',
    },
    vault: {
      type: 'string',
      minLength: 1,
      description: 'Source Vault ID ("default" or external vault ID)',
    },
    path: {
      type: 'string',
      minLength: 1,
      description: 'Source Vault-relative POSIX Markdown note path',
    },
    targetVault: {
      type: 'string',
      minLength: 1,
      description: 'Optional destination Vault ID for move or merge operations (defaults to source vault)',
    },
    targetPath: {
      type: 'string',
      minLength: 1,
      description: 'Destination Vault-relative POSIX Markdown path required for move or merge operations',
    },
    expectedSha256: {
      type: 'string',
      minLength: 1,
      description: 'Optimistic CAS SHA-256 digest of the source note (or existing merge target) before applying changes',
    },
    sourcePaths: {
      type: 'array',
      minItems: 1,
      items: ORGANIZER_MERGE_SOURCE_SCHEMA,
      description: 'Absorbed inbox source notes with CAS digests for atomic merge operations',
    },
    newContent: {
      type: 'string',
      description: 'Full Markdown content to write for update, create, merge, or transforming move operations',
    },
  },
} as const

export const APPLY_PROPOSAL_INPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      minItems: 1,
      items: ORGANIZER_PROPOSAL_ITEM_SCHEMA,
      description: 'Selected organizer proposal items to apply sequentially under CAS protection',
    },
  },
} as const

export const APPLY_PROPOSAL_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['applied', 'skippedConflicts', 'errors'],
  additionalProperties: false,
  properties: {
    applied: {
      type: 'array',
      description: 'Proposal items that were applied cleanly',
      items: {
        type: 'object',
        required: ['id', 'kind', 'vault', 'path'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Applied proposal item identifier' },
          kind: {
            type: 'string',
            enum: ['update', 'create', 'move', 'delete', 'merge'],
            description: 'Applied operation kind',
          },
          vault: { type: 'string', description: 'Source Vault ID' },
          path: { type: 'string', description: 'Source Vault-relative path' },
          targetVault: { type: 'string', description: 'Optional destination Vault ID for move items' },
          targetPath: { type: 'string', description: 'Optional destination path for move items' },
          sha256: { type: 'string', description: 'Updated SHA-256 content digest when written' },
        },
      },
    },
    skippedConflicts: {
      type: 'array',
      description: 'Proposal items skipped due to 409 CAS conflicts from concurrent edits',
      items: {
        type: 'object',
        required: ['id', 'kind', 'vault', 'path', 'reason'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Skipped proposal item identifier' },
          kind: {
            type: 'string',
            enum: ['update', 'create', 'move', 'delete', 'merge'],
            description: 'Skipped operation kind',
          },
          vault: { type: 'string', description: 'Source Vault ID' },
          path: { type: 'string', description: 'Source Vault-relative path' },
          reason: { type: 'string', description: 'Diagnostic explanation of the CAS conflict' },
        },
      },
    },
    errors: {
      type: 'array',
      description: 'Proposal items that failed due to validation or IO errors',
      items: {
        type: 'object',
        required: ['id', 'kind', 'vault', 'path', 'code', 'message'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Failed proposal item identifier' },
          kind: {
            type: 'string',
            enum: ['update', 'create', 'move', 'delete', 'merge'],
            description: 'Failed operation kind',
          },
          vault: { type: 'string', description: 'Source Vault ID' },
          path: { type: 'string', description: 'Source Vault-relative path' },
          code: { type: 'string', description: 'Machine-readable error code' },
          message: { type: 'string', description: 'Diagnostic error message' },
        },
      },
    },
  },
} as const

const MAX_MYERS_EDIT_DISTANCE = 2_000

function splitNormalizedLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n?/g, '\n').split('\n')
}

function myersMiddleDiff(a: readonly string[], b: readonly string[]): LineDiffEntry[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((text) => ({ kind: 'add', text }))
  if (m === 0) return a.map((text) => ({ kind: 'remove', text }))

  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []

  let foundD = -1
  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!
      } else {
        x = v[offset + k - 1]! + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD !== -1) break
  }

  if (foundD === -1) {
    // Fallback for extremely divergent inputs (> MAX_MYERS_EDIT_DISTANCE edits):
    // deterministic full replacement without risking O(N*M) memory blowup.
    return [
      ...a.map((text): LineDiffEntry => ({ kind: 'remove', text })),
      ...b.map((text): LineDiffEntry => ({ kind: 'add', text })),
    ]
  }

  const reversed: LineDiffEntry[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d]!
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && prevV[offset + k - 1]! < prevV[offset + k + 1]!)) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = prevV[offset + prevK]!
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      reversed.push({ kind: 'context', text: a[x - 1]! })
      x -= 1
      y -= 1
    }

    if (x === prevX) {
      reversed.push({ kind: 'add', text: b[y - 1]! })
      y -= 1
    } else {
      reversed.push({ kind: 'remove', text: a[x - 1]! })
      x -= 1
    }
  }

  while (x > 0 && y > 0) {
    reversed.push({ kind: 'context', text: a[x - 1]! })
    x -= 1
    y -= 1
  }

  return reversed.reverse()
}

/**
 * Compute a deterministic line-level Myers/LCS diff between `before` and `after`.
 * Shared by both Inbox Organizer proposal review and Git revision diff views.
 */
export function computeLineDiff(before: string, after: string): LineDiffEntry[] {
  const a = splitNormalizedLines(before)
  const b = splitNormalizedLines(after)
  if (a.length === 0 && b.length === 0) return []

  let prefixLen = 0
  const minLen = Math.min(a.length, b.length)
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1
  }

  let suffixLen = 0
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1
  }

  const out: LineDiffEntry[] = []
  for (let i = 0; i < prefixLen; i += 1) {
    out.push({ kind: 'context', text: a[i]! })
  }

  const midA = a.slice(prefixLen, a.length - suffixLen)
  const midB = b.slice(prefixLen, b.length - suffixLen)
  if (midA.length > 0 || midB.length > 0) {
    out.push(...myersMiddleDiff(midA, midB))
  }

  for (let i = a.length - suffixLen; i < a.length; i += 1) {
    out.push({ kind: 'context', text: a[i]! })
  }

  return out
}

/** Validate and normalize a single `OrganizerProposalItem` at entry boundaries. */
export function validateOrganizerProposalItem(raw: unknown): OrganizerProposalItem {
  if (!isPlainObject(raw)) {
    throw new HelmxError('validation_error', 'Organizer proposal item must be an object', 400)
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (id === '') {
    throw new HelmxError('validation_error', 'Proposal item id must be a non-empty string', 400)
  }
  const kind = raw.kind
  if (
    kind !== 'update' &&
    kind !== 'create' &&
    kind !== 'move' &&
    kind !== 'delete' &&
    kind !== 'merge'
  ) {
    throw new HelmxError(
      'validation_error',
      `Invalid proposal item kind '${String(kind)}' for item '${id}'`,
      400,
      { id, kind },
    )
  }
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : ''
  if (summary === '') {
    throw new HelmxError(
      'validation_error',
      `Proposal item '${id}' summary must be a non-empty string`,
      400,
      { id },
    )
  }

  const vault = normalizeVaultIdParam(typeof raw.vault === 'string' ? raw.vault : undefined)
  const notePath = normalizeNoteRelPath(typeof raw.path === 'string' ? raw.path : '')

  const targetVault =
    raw.targetVault !== undefined
      ? normalizeVaultIdParam(typeof raw.targetVault === 'string' ? raw.targetVault : '')
      : undefined
  const targetPath =
    raw.targetPath !== undefined
      ? normalizeNoteRelPath(typeof raw.targetPath === 'string' ? raw.targetPath : '')
      : undefined
  const expectedSha256 =
    typeof raw.expectedSha256 === 'string' && raw.expectedSha256.trim() !== ''
      ? raw.expectedSha256.trim()
      : undefined
  const newContent = typeof raw.newContent === 'string' ? raw.newContent : undefined

  let sourcePaths: OrganizerMergeSource[] | undefined
  if (raw.sourcePaths !== undefined) {
    if (!Array.isArray(raw.sourcePaths) || raw.sourcePaths.length === 0) {
      throw new HelmxError(
        'validation_error',
        `Proposal item '${id}' sourcePaths must be a non-empty array`,
        400,
        { id, kind },
      )
    }
    const seen = new Set<string>()
    sourcePaths = []
    for (const entry of raw.sourcePaths) {
      if (!isPlainObject(entry)) {
        throw new HelmxError(
          'validation_error',
          `Proposal item '${id}' sourcePaths entries must be objects`,
          400,
          { id },
        )
      }
      const srcPath = normalizeNoteRelPath(typeof entry.path === 'string' ? entry.path : '')
      const srcSha =
        typeof entry.expectedSha256 === 'string' ? entry.expectedSha256.trim() : ''
      if (srcSha === '') {
        throw new HelmxError(
          'validation_error',
          `Proposal item '${id}' source '${srcPath}' requires expectedSha256`,
          400,
          { id, path: srcPath },
        )
      }
      if (!seen.has(srcPath)) {
        seen.add(srcPath)
        sourcePaths.push({ path: srcPath, expectedSha256: srcSha })
      }
    }
  }

  if ((kind === 'update' || kind === 'create' || kind === 'merge') && newContent === undefined) {
    throw new HelmxError(
      'validation_error',
      `Proposal item '${id}' (${kind}) requires newContent`,
      400,
      { id, kind },
    )
  }
  if ((kind === 'move' || kind === 'merge') && targetPath === undefined) {
    throw new HelmxError(
      'validation_error',
      `Proposal item '${id}' (${kind}) requires targetPath`,
      400,
      { id, kind },
    )
  }
  if (kind === 'merge') {
    if (sourcePaths === undefined || sourcePaths.length === 0) {
      throw new HelmxError(
        'validation_error',
        `Proposal item '${id}' (merge) requires non-empty sourcePaths`,
        400,
        { id, kind },
      )
    }
    for (const src of sourcePaths) {
      if (!src.path.startsWith('inbox/')) {
        throw new HelmxError(
          'validation_error',
          `Merge source '${src.path}' must reside inside inbox/`,
          400,
          { id, path: src.path },
        )
      }
    }
  }

  return {
    id,
    kind,
    summary,
    vault,
    path: notePath,
    ...(targetVault !== undefined ? { targetVault } : {}),
    ...(targetPath !== undefined ? { targetPath } : {}),
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    ...(sourcePaths !== undefined ? { sourcePaths } : {}),
    ...(newContent !== undefined ? { newContent } : {}),
  }
}

function isConflictError(err: unknown): boolean {
  if (err instanceof HelmxError) {
    return err.status === 409 || err.code === 'conflict'
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as { status?: unknown; code?: unknown }
    return rec.status === 409 || rec.code === 'conflict'
  }
  return false
}

function extractErrorDetails(err: unknown): { code: string; message: string } {
  if (err instanceof HelmxError) {
    return { code: err.code, message: err.message }
  }
  if (err instanceof Error) {
    const code =
      typeof (err as { code?: unknown }).code === 'string'
        ? String((err as { code?: unknown }).code)
        : 'internal_error'
    return { code, message: err.message }
  }
  return { code: 'internal_error', message: String(err) }
}

/**
 * Sequentially apply selected organizer proposal items using `ioPort`.
 *
 * Honesty & CAS invariant:
 * - Every `409 conflict` (stale `expectedSha256` from a concurrent user edit,
 *   or destination collision on `create`/`move`) skips ONLY that item and
 *   records it in `skippedConflicts` without aborting remaining items or
 *   silently overwriting concurrent edits.
 */
export async function applyOrganizerProposalItems(
  items: ReadonlyArray<OrganizerProposalItem>,
  ioPort: OrganizerIoPort,
): Promise<ApplyOrganizerProposalResult> {
  const applied: OrganizerAppliedItem[] = []
  const skippedConflicts: OrganizerSkippedConflict[] = []
  const errors: OrganizerApplyError[] = []

  for (const rawItem of items) {
    let item: OrganizerProposalItem
    try {
      item = validateOrganizerProposalItem(rawItem)
    } catch (err) {
      const details = extractErrorDetails(err)
      errors.push({
        id: typeof rawItem?.id === 'string' && rawItem.id !== '' ? rawItem.id : 'unknown',
        kind:
          rawItem?.kind === 'update' ||
          rawItem?.kind === 'create' ||
          rawItem?.kind === 'move' ||
          rawItem?.kind === 'delete' ||
          rawItem?.kind === 'merge'
            ? rawItem.kind
            : 'update',
        vault: typeof rawItem?.vault === 'string' ? rawItem.vault : 'default',
        path: typeof rawItem?.path === 'string' ? rawItem.path : '',
        code: details.code,
        message: details.message,
      })
      continue
    }

    try {
      if (item.kind === 'update') {
        const saved = await ioPort.save({
          vault: item.vault,
          path: item.path,
          content: item.newContent!,
          ...(item.expectedSha256 !== undefined ? { expectedSha256: item.expectedSha256 } : {}),
        })
        applied.push({
          id: item.id,
          kind: item.kind,
          vault: item.vault,
          path: saved.path,
          sha256: saved.sha256,
        })
      } else if (item.kind === 'create') {
        const created = await ioPort.create({
          vault: item.vault,
          path: item.path,
          content: item.newContent!,
        })
        applied.push({
          id: item.id,
          kind: item.kind,
          vault: item.vault,
          path: created.path,
          sha256: created.sha256,
        })
      } else if (item.kind === 'move') {
        const destVault = item.targetVault ?? item.vault
        const destPath = item.targetPath!
        if (destVault === item.vault && destPath === item.path) {
          if (item.newContent !== undefined) {
            const saved = await ioPort.save({
              vault: item.vault,
              path: item.path,
              content: item.newContent,
              ...(item.expectedSha256 !== undefined ? { expectedSha256: item.expectedSha256 } : {}),
            })
            applied.push({
              id: item.id,
              kind: item.kind,
              vault: item.vault,
              path: item.path,
              targetVault: destVault,
              targetPath: saved.path,
              sha256: saved.sha256,
            })
          } else {
            const current = await ioPort.read(item.vault, item.path)
            if (item.expectedSha256 !== undefined && current.sha256 !== item.expectedSha256) {
              throw new HelmxError(
                'conflict',
                `Note '${item.path}' was modified on disk before move`,
                409,
                { path: item.path, expectedSha256: item.expectedSha256, actualSha256: current.sha256 },
              )
            }
            applied.push({
              id: item.id,
              kind: item.kind,
              vault: item.vault,
              path: item.path,
              targetVault: destVault,
              targetPath: destPath,
              sha256: current.sha256,
            })
          }
        } else {
          const current = await ioPort.read(item.vault, item.path)
          if (item.expectedSha256 !== undefined && current.sha256 !== item.expectedSha256) {
            throw new HelmxError(
              'conflict',
              `Note '${item.path}' was modified on disk before move; skipped to protect concurrent edits`,
              409,
              { path: item.path, expectedSha256: item.expectedSha256, actualSha256: current.sha256 },
            )
          }
          const created = await ioPort.create({
            vault: destVault,
            path: destPath,
            content: item.newContent ?? current.content,
          })
          await ioPort.delete({ vault: item.vault, path: item.path })
          applied.push({
            id: item.id,
            kind: item.kind,
            vault: item.vault,
            path: item.path,
            targetVault: destVault,
            targetPath: created.path,
            sha256: created.sha256,
          })
        }
      } else if (item.kind === 'merge') {
        const destVault = item.targetVault ?? item.vault
        const destPath = item.targetPath!
        const sources = item.sourcePaths!

        // Step 1: Verify ALL source CAS digests BEFORE any write or deletion!
        for (const src of sources) {
          let currentSrc: { content: string; sha256: string }
          try {
            currentSrc = await ioPort.read(item.vault, src.path)
          } catch (err) {
            if (err instanceof HelmxError && err.code === 'not_found') {
              throw new HelmxError(
                'conflict',
                `Merge source '${src.path}' was deleted or moved before merge; skipped to protect concurrent edits`,
                409,
                { path: src.path, expectedSha256: src.expectedSha256, actualSha256: null },
              )
            }
            throw err
          }
          if (currentSrc.sha256 !== src.expectedSha256) {
            throw new HelmxError(
              'conflict',
              `Merge source '${src.path}' was modified on disk before merge; skipped to protect concurrent edits`,
              409,
              { path: src.path, expectedSha256: src.expectedSha256, actualSha256: currentSrc.sha256 },
            )
          }
        }

        // Verify existing target CAS (if updating) or non-existence (if creating brand-new target).
        const destIsAlsoSource =
          destVault === item.vault && sources.some((src) => src.path === destPath)
        if (item.expectedSha256 !== undefined) {
          let currentDest: { content: string; sha256: string }
          try {
            currentDest = await ioPort.read(destVault, destPath)
          } catch (err) {
            if (err instanceof HelmxError && err.code === 'not_found') {
              throw new HelmxError(
                'conflict',
                `Merge target '${destPath}' was deleted or moved before merge; skipped`,
                409,
                { path: destPath, expectedSha256: item.expectedSha256, actualSha256: null },
              )
            }
            throw err
          }
          if (currentDest.sha256 !== item.expectedSha256) {
            throw new HelmxError(
              'conflict',
              `Merge target '${destPath}' was modified on disk before merge; skipped to protect concurrent edits`,
              409,
              { path: destPath, expectedSha256: item.expectedSha256, actualSha256: currentDest.sha256 },
            )
          }
        } else if (!destIsAlsoSource) {
          let destAlreadyExists = false
          try {
            await ioPort.read(destVault, destPath)
            destAlreadyExists = true
          } catch (err) {
            if (!(err instanceof HelmxError && err.code === 'not_found')) {
              throw err
            }
          }
          if (destAlreadyExists) {
            throw new HelmxError(
              'conflict',
              `Merge target '${destPath}' already exists on disk; skipped to avoid overwriting`,
              409,
              { path: destPath },
            )
          }
        }

        // Step 2: Write targetPath FIRST.
        const written =
          item.expectedSha256 !== undefined || destIsAlsoSource
            ? await ioPort.save({
                vault: destVault,
                path: destPath,
                content: item.newContent!,
                ...(item.expectedSha256 !== undefined
                  ? { expectedSha256: item.expectedSha256 }
                  : {}),
              })
            : await ioPort.create({
                vault: destVault,
                path: destPath,
                content: item.newContent!,
              })

        // Step 3: Delete absorbed inbox/ sourcePaths ONLY after targetPath write succeeds!
        for (const src of sources) {
          if (destVault === item.vault && src.path === destPath) continue
          await ioPort.delete({ vault: item.vault, path: src.path })
        }

        applied.push({
          id: item.id,
          kind: item.kind,
          vault: item.vault,
          path: item.path,
          targetVault: destVault,
          targetPath: written.path,
          sha256: written.sha256,
        })
      } else {
        // kind === 'delete'
        if (item.expectedSha256 !== undefined) {
          const current = await ioPort.read(item.vault, item.path)
          if (current.sha256 !== item.expectedSha256) {
            throw new HelmxError(
              'conflict',
              `Note '${item.path}' was modified on disk before delete; skipped to protect concurrent edits`,
              409,
              { path: item.path, expectedSha256: item.expectedSha256, actualSha256: current.sha256 },
            )
          }
        }
        await ioPort.delete({ vault: item.vault, path: item.path })
        applied.push({
          id: item.id,
          kind: item.kind,
          vault: item.vault,
          path: item.path,
        })
      }
    } catch (err) {
      if (isConflictError(err)) {
        skippedConflicts.push({
          id: item.id,
          kind: item.kind,
          vault: item.vault,
          path: item.path,
          reason: err instanceof Error ? err.message : String(err),
        })
      } else {
        const details = extractErrorDetails(err)
        errors.push({
          id: item.id,
          kind: item.kind,
          vault: item.vault,
          path: item.path,
          code: details.code,
          message: details.message,
        })
      }
    }
  }

  return { applied, skippedConflicts, errors }
}

// ---------------------------------------------------------------------------
// Strictly AI-Native Inbox Organizer Planning + Verbatim Frontmatter Updater
// ---------------------------------------------------------------------------

export const ORGANIZER_PLAN_SYSTEM_PROMPT = [
  'You are an intelligent personal knowledge base organizer reviewing notes in inbox/.',
  'Analyze the inbox notes alongside the existing folder tree, existing non-inbox note catalog, top tags, and any user focus hint.',
  'Return ONLY a valid JSON object matching this exact schema (no commentary outside JSON):',
  '{',
  '  "proposals": [',
  '    { "kind": "move", "path": "inbox/...", "targetPath": "topics/...", "title": "Optional updated title", "tags": ["optional","tags"], "summary": "Short reason" },',
  '    { "kind": "update", "path": "inbox/...", "title": "Optional updated title", "tags": ["tag1"], "summary": "Short reason" },',
  '    { "kind": "delete", "path": "inbox/...", "summary": "Short reason for removing empty/obsolete stub" },',
  '    { "kind": "merge", "sourcePaths": ["inbox/a.md", "inbox/b.md"], "targetPath": "topics/topic.md", "title": "Merged title", "tags": ["tag1"], "mergedBody": "Synthesized clean Markdown body (no YAML frontmatter)", "summary": "Short reason" }',
  '  ]',
  '}',
  'Strict rules:',
  '- NEVER emit body text for move, update, or delete (server preserves the exact disk Markdown body verbatim!).',
  '- Every path in move/delete and every entry in merge.sourcePaths MUST be an exact path from the provided inbox/ notes.',
  '- Use kind:"merge" ONLY when combining multiple related inbox notes or folding inbox note(s) into an existing topic/project note.',
  '- Never duplicate notes across multiple proposals; if an inbox note needs no action, omit it.',
  '- Keep summaries concise and match the user/note language.',
].join('\n')

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const trimmed = raw.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function stripOuterJsonFence(raw: string): string {
  const trimmed = raw.trim()
  const match = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(trimmed)
  if (match !== null) {
    return match[1]!.trim()
  }
  return trimmed
}

/**
 * Deterministically update `title` and/or `tags` inside YAML frontmatter while
 * preserving ALL existing custom frontmatter keys (`source`, `capturedAt`, `captured_at`, etc.)
 * and keeping the exact Markdown body (including trailing `### 原始记录`) verbatim!
 */
export function updateNoteFrontmatterPreservingBody(
  rawContent: string,
  patch: { title?: string; tags?: readonly string[] },
): string {
  const hasTitlePatch = patch.title !== undefined && patch.title.trim() !== ''
  const hasTagsPatch = patch.tags !== undefined
  if (!hasTitlePatch && !hasTagsPatch) return rawContent

  const cleanTitle = hasTitlePatch ? patch.title!.replace(/[\r\n]+/g, ' ').trim() : undefined
  const cleanTags = hasTagsPatch ? dedupeStrings(patch.tags!) : undefined

  const normalized = rawContent.replace(/\r\n?/g, '\n')
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized)

  if (fmMatch === null) {
    const fmLines = ['---']
    if (cleanTitle !== undefined) fmLines.push(`title: ${JSON.stringify(cleanTitle)}`)
    if (cleanTags !== undefined && cleanTags.length > 0) {
      fmLines.push(`tags: ${JSON.stringify(cleanTags)}`)
    }
    fmLines.push('---')
    if (fmLines.length === 2) return rawContent
    const bodyPart = normalized.replace(/^\n+/, '')
    return bodyPart === '' ? `${fmLines.join('\n')}\n` : `${fmLines.join('\n')}\n\n${bodyPart}`
  }

  const rawFmBody = fmMatch[1]!
  const afterFm = normalized.slice(fmMatch[0].length)
  const inputLines = rawFmBody.split('\n')
  const keptLines: string[] = []
  let skippingBlockList = false
  let replacedTitle = false
  let replacedTags = false

  for (let i = 0; i < inputLines.length; i += 1) {
    const line = inputLines[i]!
    if (skippingBlockList) {
      if (/^[ \t]+-/.test(line) || line.trim() === '') {
        continue
      }
      skippingBlockList = false
    }

    if (cleanTitle !== undefined && /^title\s*:/i.test(line)) {
      keptLines.push(`title: ${JSON.stringify(cleanTitle)}`)
      replacedTitle = true
      continue
    }
    if (cleanTags !== undefined && /^tags\s*:/i.test(line)) {
      if (cleanTags.length > 0) {
        keptLines.push(`tags: ${JSON.stringify(cleanTags)}`)
      }
      replacedTags = true
      // Skip any following indented YAML block list items under `tags:`
      if (/^tags\s*:\s*$/i.test(line)) {
        skippingBlockList = true
      }
      continue
    }
    keptLines.push(line)
  }

  if (cleanTitle !== undefined && !replacedTitle) {
    keptLines.unshift(`title: ${JSON.stringify(cleanTitle)}`)
  }
  if (cleanTags !== undefined && !replacedTags && cleanTags.length > 0) {
    keptLines.push(`tags: ${JSON.stringify(cleanTags)}`)
  }

  const rebuiltFm = `---\n${keptLines.join('\n')}\n---\n`
  return `${rebuiltFm}${afterFm}`
}

/**
 * Build merged note full Markdown content: preserves existing target's frontmatter
 * metadata (`source`, `capturedAt`, etc.) when updating an existing note, or creates
 * clean frontmatter for a brand-new merged note.
 */
function buildMergedNoteContent(
  existingTargetContent: string | undefined,
  options: { title?: string; tags?: readonly string[]; mergedBody: string },
): string {
  const cleanBody = options.mergedBody.replace(/\r\n?/g, '\n').trim()
  if (existingTargetContent !== undefined) {
    const normalized = existingTargetContent.replace(/\r\n?/g, '\n')
    const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized)
    if (fmMatch !== null) {
      const updatedHeaderOnly = updateNoteFrontmatterPreservingBody(`${fmMatch[0]}`, {
        ...(options.title !== undefined ? { title: options.title } : {}),
        ...(options.tags !== undefined ? { tags: options.tags } : {}),
      })
      return `${updatedHeaderOnly.trimEnd()}\n\n${cleanBody}\n`
    }
  }
  const fmLines = ['---']
  if (options.title !== undefined && options.title.trim() !== '') {
    fmLines.push(`title: ${JSON.stringify(options.title.replace(/[\r\n]+/g, ' ').trim())}`)
  }
  const cleanTags = options.tags !== undefined ? dedupeStrings(options.tags) : []
  if (cleanTags.length > 0) {
    fmLines.push(`tags: ${JSON.stringify(cleanTags)}`)
  }
  fmLines.push('---')
  return fmLines.length > 2 ? `${fmLines.join('\n')}\n\n${cleanBody}\n` : `${cleanBody}\n`
}

export interface ParseOrganizerModelPlanContext {
  vaultId: string
  inboxNotes: ReadonlyMap<string, NoteReadResult>
  readExistingTarget: (relPath: string) => Promise<NoteReadResult | undefined>
}

/**
 * Strictly parse LLM organizer output JSON and hydrate deterministic server-side
 * `beforeContent`, `newContent`, and `expectedSha256` / `sourcePaths` CAS digests:
 * - For `move` / `update` / `delete`: NEVER takes body prose from the model — updates
 *   YAML frontmatter deterministically over exact disk body!
 * - Enforces `move` / `delete` / `merge` source paths strictly inside `inbox/`.
 * - Throws `502 invalid_model_output` on invalid JSON or schema violations.
 */
export async function parseOrganizerModelPlan(
  rawText: string,
  ctx: ParseOrganizerModelPlanContext,
): Promise<PlanInboxProposalItem[]> {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    throw new HelmxError(
      'invalid_model_output',
      'Model returned empty output for inbox cleanup planning',
      502,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stripOuterJsonFence(rawText))
  } catch (err) {
    throw new HelmxError(
      'invalid_model_output',
      `Model returned invalid JSON for inbox cleanup planning: ${err instanceof Error ? err.message : String(err)}`,
      502,
    )
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.proposals)) {
    throw new HelmxError(
      'invalid_model_output',
      'Model output for inbox cleanup planning must be a JSON object with a "proposals" array',
      502,
    )
  }

  const proposals: PlanInboxProposalItem[] = []
  const usedInboxSources = new Set<string>()
  const reservedNewTargets = new Set<string>()

  for (let idx = 0; idx < parsed.proposals.length; idx += 1) {
    const raw = parsed.proposals[idx]
    if (!isPlainObject(raw)) {
      throw new HelmxError(
        'invalid_model_output',
        `Organizer proposal at index ${idx} must be an object`,
        502,
      )
    }

    const kind = raw.kind
    if (kind !== 'move' && kind !== 'update' && kind !== 'delete' && kind !== 'merge') {
      throw new HelmxError(
        'invalid_model_output',
        `Unsupported organizer proposal kind '${String(kind)}' at index ${idx}`,
        502,
      )
    }

    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : ''
    if (summary === '') {
      throw new HelmxError(
        'invalid_model_output',
        `Organizer proposal at index ${idx} requires a non-empty summary`,
        502,
      )
    }

    const patchTitle =
      typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : undefined
    let patchTags: string[] | undefined
    if (raw.tags !== undefined) {
      if (!Array.isArray(raw.tags) || !raw.tags.every((t) => typeof t === 'string')) {
        throw new HelmxError(
          'invalid_model_output',
          `Organizer proposal at index ${idx} tags must be an array of strings`,
          502,
        )
      }
      patchTags = dedupeStrings(raw.tags)
    }

    if (kind === 'merge') {
      if (!Array.isArray(raw.sourcePaths) || raw.sourcePaths.length === 0) {
        throw new HelmxError(
          'invalid_model_output',
          `Merge proposal at index ${idx} requires non-empty sourcePaths`,
          502,
        )
      }
      const targetPathRaw = typeof raw.targetPath === 'string' ? raw.targetPath : ''
      let targetPath: string
      try {
        targetPath = normalizeNoteRelPath(targetPathRaw)
      } catch {
        throw new HelmxError(
          'invalid_model_output',
          `Merge proposal at index ${idx} has invalid targetPath '${targetPathRaw}'`,
          502,
        )
      }
      const mergedBody = typeof raw.mergedBody === 'string' ? raw.mergedBody.trim() : ''
      if (mergedBody === '') {
        throw new HelmxError(
          'invalid_model_output',
          `Merge proposal at index ${idx} requires non-empty mergedBody`,
          502,
        )
      }

      const mergeSources: OrganizerMergeSource[] = []
      const localSeen = new Set<string>()
      for (const rawSrc of raw.sourcePaths) {
        if (typeof rawSrc !== 'string') {
          throw new HelmxError(
            'invalid_model_output',
            `Merge proposal at index ${idx} sourcePaths must be strings`,
            502,
          )
        }
        let normSrc: string
        try {
          normSrc = normalizeNoteRelPath(rawSrc)
        } catch {
          continue
        }
        if (!normSrc.startsWith('inbox/')) {
          throw new HelmxError(
            'invalid_model_output',
            `Merge source '${normSrc}' must reside strictly inside inbox/`,
            502,
          )
        }
        if (localSeen.has(normSrc) || usedInboxSources.has(normSrc)) continue
        const diskSrc = ctx.inboxNotes.get(normSrc)
        if (diskSrc === undefined) continue
        localSeen.add(normSrc)
        mergeSources.push({ path: normSrc, expectedSha256: diskSrc.sha256 })
      }
      if (mergeSources.length === 0) continue

      for (const s of mergeSources) usedInboxSources.add(s.path)
      const existingTarget = await ctx.readExistingTarget(targetPath)
      const newContent = buildMergedNoteContent(existingTarget?.content, {
        ...(patchTitle !== undefined ? { title: patchTitle } : {}),
        ...(patchTags !== undefined ? { tags: patchTags } : {}),
        mergedBody,
      })

      proposals.push({
        id: `merge:${idx + 1}:${targetPath}`,
        kind: 'merge',
        summary,
        vault: ctx.vaultId,
        path: mergeSources[0]!.path,
        targetVault: ctx.vaultId,
        targetPath,
        sourcePaths: mergeSources,
        ...(existingTarget !== undefined ? { expectedSha256: existingTarget.sha256 } : {}),
        beforeContent: existingTarget?.content ?? '',
        newContent,
      })
      continue
    }

    // move / update / delete
    const rawPath = typeof raw.path === 'string' ? raw.path : ''
    let srcPath: string
    try {
      srcPath = normalizeNoteRelPath(rawPath)
    } catch {
      throw new HelmxError(
        'invalid_model_output',
        `Organizer proposal at index ${idx} has invalid path '${rawPath}'`,
        502,
      )
    }

    if ((kind === 'delete' || kind === 'move') && !srcPath.startsWith('inbox/')) {
      throw new HelmxError(
        'invalid_model_output',
        `Organizer ${kind} proposal path '${srcPath}' must reside strictly inside inbox/`,
        502,
      )
    }

    const diskNote = ctx.inboxNotes.get(srcPath)
    if (diskNote === undefined || usedInboxSources.has(srcPath)) continue

    if (kind === 'delete') {
      usedInboxSources.add(srcPath)
      proposals.push({
        id: `delete:${srcPath}`,
        kind: 'delete',
        summary,
        vault: ctx.vaultId,
        path: srcPath,
        expectedSha256: diskNote.sha256,
        beforeContent: diskNote.content,
      })
      continue
    }

    const updatedContent = updateNoteFrontmatterPreservingBody(diskNote.content, {
      ...(patchTitle !== undefined ? { title: patchTitle } : {}),
      ...(patchTags !== undefined ? { tags: patchTags } : {}),
    })

    if (kind === 'update') {
      if (updatedContent === diskNote.content) continue
      usedInboxSources.add(srcPath)
      proposals.push({
        id: `update:${srcPath}`,
        kind: 'update',
        summary,
        vault: ctx.vaultId,
        path: srcPath,
        expectedSha256: diskNote.sha256,
        beforeContent: diskNote.content,
        newContent: updatedContent,
      })
      continue
    }

    // kind === 'move'
    const rawTargetPath = typeof raw.targetPath === 'string' ? raw.targetPath : ''
    let targetPath: string
    try {
      targetPath = normalizeNoteRelPath(rawTargetPath)
    } catch {
      throw new HelmxError(
        'invalid_model_output',
        `Move proposal at index ${idx} has invalid targetPath '${rawTargetPath}'`,
        502,
      )
    }
    if (targetPath === srcPath || reservedNewTargets.has(targetPath.toLowerCase())) continue
    const existingDest = await ctx.readExistingTarget(targetPath)
    if (existingDest !== undefined) continue

    usedInboxSources.add(srcPath)
    reservedNewTargets.add(targetPath.toLowerCase())
    proposals.push({
      id: `move:${srcPath}`,
      kind: 'move',
      summary,
      vault: ctx.vaultId,
      path: srcPath,
      targetVault: ctx.vaultId,
      targetPath,
      expectedSha256: diskNote.sha256,
      beforeContent: diskNote.content,
      newContent: updatedContent,
    })
  }

  return proposals
}
