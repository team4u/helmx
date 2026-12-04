/**
 * CAS-guarded Inbox Organizer proposals, deterministic line diffing, and
 * conflict-honest batch proposal application for `builtin:notes`.
 *
 * Notice: all JSON Schema `description` fields remain plain English (no Chinese)
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */
import { HelmxError, isPlainObject } from '@helmx/protocol'
import { normalizeVaultIdParam } from './sources.js'
import { normalizeNoteRelPath } from './vault.js'

export type OrganizerProposalKind = 'update' | 'create' | 'move' | 'delete'

export interface OrganizerProposalItem {
  id: string
  kind: OrganizerProposalKind
  summary: string
  vault: string
  path: string
  targetVault?: string
  targetPath?: string
  expectedSha256?: string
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
      enum: ['update', 'create', 'move', 'delete'],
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
      description: 'Optional destination Vault ID for move operations (defaults to source vault)',
    },
    targetPath: {
      type: 'string',
      minLength: 1,
      description: 'Destination Vault-relative POSIX Markdown path required for move operations',
    },
    expectedSha256: {
      type: 'string',
      minLength: 1,
      description: 'Optimistic CAS SHA-256 digest of the source note before applying changes',
    },
    newContent: {
      type: 'string',
      description: 'Full Markdown content to write for update, create, or transforming move operations',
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
            enum: ['update', 'create', 'move', 'delete'],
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
            enum: ['update', 'create', 'move', 'delete'],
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
            enum: ['update', 'create', 'move', 'delete'],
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
  if (kind !== 'update' && kind !== 'create' && kind !== 'move' && kind !== 'delete') {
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

  if ((kind === 'update' || kind === 'create') && newContent === undefined) {
    throw new HelmxError(
      'validation_error',
      `Proposal item '${id}' (${kind}) requires newContent`,
      400,
      { id, kind },
    )
  }
  if (kind === 'move' && targetPath === undefined) {
    throw new HelmxError(
      'validation_error',
      `Proposal item '${id}' (move) requires targetPath`,
      400,
      { id, kind },
    )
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
          rawItem?.kind === 'delete'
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
