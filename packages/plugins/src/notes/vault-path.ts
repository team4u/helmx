import { HelmxError } from '@helmx/protocol'
import { hasControlChar } from '../shared-helpers.js'
import { validateNoteFilenameTitle } from './note-markdown.js'
import { NOTES_ASSET_DIR, RESERVED_FOLDER_SEGMENTS } from './text-primitives.js'

const MAX_REL_PATH_LENGTH = 512

export function validateVaultRelPathSegments(raw: string, kind: 'path' | 'folder' | 'asset', allowAnyVaultFolder = false): string {
  const asset = kind === 'asset'
  const key = asset ? 'path' : kind
  const label = asset ? 'Asset path' : kind === 'path' ? 'Note path' : 'Note folder'
  if (typeof raw !== 'string') throw new HelmxError('validation_error', `${label} must be a string`, 400)
  const trimmed = kind === 'folder' ? raw.trim().replace(/\/+$/, '') : raw.trim()
  if (kind === 'folder' && trimmed === '') return ''
  if (
    !trimmed ||
    trimmed.length > MAX_REL_PATH_LENGTH ||
    (asset ? hasControlChar(trimmed) : trimmed.includes('\0')) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new HelmxError('validation_error', `Invalid Vault-relative ${asset ? 'asset' : 'note'} ${key}: '${raw}'`, 400, { [key]: raw })
  }
  const segments = trimmed.split('/')
  if (asset && !allowAnyVaultFolder && (segments.length < 2 || segments[0] !== NOTES_ASSET_DIR)) {
    throw new HelmxError('validation_error', `Asset path must reside strictly under '${NOTES_ASSET_DIR}/': '${raw}'`, 400, { path: raw })
  }
  for (const segment of segments) {
    if (!segment || segment.startsWith('.')) {
      const location = asset ? 'asset path' : `Vault ${kind}`
      throw new HelmxError('validation_error', `Illegal or hidden path segment in ${location}: '${raw}'`, 400, { [key]: raw, segment })
    }
  }
  return trimmed
}

export function normalizeNoteRelPath(rawPath: string): string {
  const normalized = validateVaultRelPathSegments(rawPath, 'path')
  if (!/\.md$/i.test(normalized)) {
    throw new HelmxError('validation_error', `Only Markdown (.md) notes are accessible: '${normalized}'`, 400, {
      path: normalized,
    })
  }
  return normalized
}

export function normalizeNoteFolderRelPath(rawFolder: string): string {
  return validateVaultRelPathSegments(rawFolder, 'folder')
}

export function normalizeMutableFolderRelPath(rawFolder: string): string {
  const normalized = normalizeNoteFolderRelPath(rawFolder)
  if (!normalized) throw new HelmxError('validation_error', 'Folder path must not be empty', 400, { path: rawFolder })
  return normalized
    .split('/')
    .map((seg) => {
      if (RESERVED_FOLDER_SEGMENTS.has(seg.toLowerCase())) {
        throw new HelmxError('validation_error', `Folder name '${seg}' is reserved or ignored by Notes Vault`, 400, {
          path: rawFolder,
          segment: seg,
        })
      }
      return validateNoteFilenameTitle(seg)
    })
    .join('/')
}
