/**
 * Presentation of search-index hits for the `Mod+K` Omnibox provider and composer `@` completion.
 *
 * Pure functions over `NotesSearchHit`: keyword-only query handling, index-score mapping,
 * surface-scope (`?vault=` / `?folder=` / `?tag=`) boost and ordering, and redacted item
 * builders. All text leaves through the injected `redact` (SecretStash) before reaching the UI.
 */
import type { ComposerCompletionItem, ContextReference, PluginSearchItem } from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { NOTES_DEFAULT_VAULT_ID, NOTES_PLUGIN_ID, type NotesVaultInfo } from './contracts.js'
import type { NotesSearchHit } from './search-index.js'
import { buildNoteDeepLinkTarget, formatNoteReferenceId } from './sources.js'

/** Bare keywords that select the Notes surface without narrowing the query. */
const NOTE_OMNIBOX_KEYWORDS: ReadonlySet<string> = new Set([
  'note',
  'notes',
  'vault',
  'markdown',
  'capture',
  'inbox',
  '笔记',
  '速记',
  '笔记库',
])

export interface OmniboxQuery {
  /** Query with surface keywords removed; empty when every token was a keyword. */
  effectiveQuery: string
  isKeywordOnly: boolean
}

export function splitOmniboxQuery(rawQuery: string): OmniboxQuery {
  const tokens = rawQuery.split(/\s+/).filter(Boolean)
  const nonKeywordTokens = tokens.filter((tok) => !NOTE_OMNIBOX_KEYWORDS.has(tok.toLowerCase()))
  const isKeywordOnly = nonKeywordTokens.length === 0
  return { effectiveQuery: isKeywordOnly ? '' : nonKeywordTokens.join(' '), isKeywordOnly }
}

function parentFolderOf(relPath: string): string {
  const slashIdx = relPath.lastIndexOf('/')
  return slashIdx === -1 ? '' : relPath.slice(0, slashIdx)
}

function normalizeFolderScope(raw: string | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^\/+|\/+$/g, '')
}

/** Whether `hit` belongs to the active Library scope (vault / folder / tag params); false when no scope is active. */
export function matchesSurfaceScopeHit(
  hit: NotesSearchHit,
  params: Record<string, string> | undefined,
): boolean {
  const activeVault = params?.vault?.trim() ?? ''
  const activeFolder = normalizeFolderScope(params?.folder)
  const activeTag = params?.tag?.trim() ?? ''
  if (activeVault === '' && activeFolder === '' && activeTag === '') return false
  const expectedVault = activeVault !== '' ? activeVault : NOTES_DEFAULT_VAULT_ID
  if (hit.vault !== expectedVault) return false
  const hitFolder = parentFolderOf(hit.path)
  if (
    activeFolder !== '' &&
    hitFolder !== activeFolder &&
    !hitFolder.startsWith(`${activeFolder}/`)
  ) {
    return false
  }
  if (activeTag !== '' && !hit.tags.includes(activeTag)) {
    return false
  }
  return true
}

function mapIndexScoreToOmniboxScore(rawScore: number, isKeywordOnly: boolean): number {
  if (isKeywordOnly) return 50
  if (rawScore >= 1000) return 96
  if (rawScore >= 900) return 88
  if (rawScore >= 700) return 78
  if (rawScore >= 500) return 68
  if (rawScore >= 350) return 60
  return Math.min(58, Math.max(25, 40 + Math.round((rawScore - 200) / 6)))
}

function byHitIdentity(a: NotesSearchHit, b: NotesSearchHit): number {
  return formatNoteReferenceId(a.vault, a.path).localeCompare(formatNoteReferenceId(b.vault, b.path))
}

/** Map FTS scores to 25..96 (+6 inside the active surface scope) and sort best-first. */
export function rankNoteSearchHits(
  rawHits: ReadonlyArray<NotesSearchHit>,
  isKeywordOnly: boolean,
  surfaceParams: Record<string, string> | undefined,
): Array<{ hit: NotesSearchHit; finalScore: number }> {
  return rawHits
    .map((hit) => {
      const baseScore = mapIndexScoreToOmniboxScore(hit.score, isKeywordOnly)
      const boost = matchesSurfaceScopeHit(hit, surfaceParams) ? 6 : 0
      return {
        hit,
        finalScore: Math.min(100, baseScore + boost),
      }
    })
    .sort(
      (a, b) =>
        b.finalScore - a.finalScore ||
        b.hit.score - a.hit.score ||
        b.hit.modifiedAt - a.hit.modifiedAt ||
        byHitIdentity(a.hit, b.hit),
    )
}

/** Suggest order: active surface scope first, then most recently modified, then reference ID. */
export function orderNoteSearchHitsForSuggest(
  hits: ReadonlyArray<NotesSearchHit>,
  surfaceParams: Record<string, string> | undefined,
): NotesSearchHit[] {
  const scopePriority = (hit: NotesSearchHit): number =>
    matchesSurfaceScopeHit(hit, surfaceParams) ? 0 : 1
  return [...hits].sort(
    (a, b) => scopePriority(a) - scopePriority(b) || b.modifiedAt - a.modifiedAt || byHitIdentity(a, b),
  )
}

function buildSearchSubtitleFromHit(
  hit: NotesSearchHit,
  vaultInfo: { label: string; isDefault: boolean; nodeId?: string },
  redact: (text: string) => string,
): string | undefined {
  const parts: string[] = []
  if (!vaultInfo.isDefault) {
    parts.push(
      vaultInfo.nodeId !== undefined && vaultInfo.nodeId !== 'local'
        ? `${vaultInfo.label} (${vaultInfo.nodeId})`
        : vaultInfo.label,
    )
  }
  parts.push(hit.path)
  if (hit.tags.length > 0) {
    parts.push(hit.tags.slice(0, 4).map((tag) => `#${tag}`).join(' '))
  }
  const preview = hit.snippet !== '' ? hit.snippet : hit.excerpt
  if (preview !== '') {
    parts.push(preview)
  }
  return compactOneLine(redact(parts.join(' · ')), 160)
}

export function toNoteSearchItem(
  hit: NotesSearchHit,
  vaultMap: ReadonlyMap<string, NotesVaultInfo>,
  score: number,
  redact: (text: string) => string,
): PluginSearchItem {
  const vaultInfo = vaultMap.get(hit.vault) ?? {
    label: hit.vault,
    isDefault: hit.vault === NOTES_DEFAULT_VAULT_ID,
    nodeId: 'local',
  }
  const title = compactOneLine(redact(hit.title)) ?? redact(hit.path)
  const subtitle = buildSearchSubtitleFromHit(hit, vaultInfo, redact)
  return {
    id: vaultInfo.isDefault ? `note:${hit.path}` : `note:${hit.vault}:${hit.path}`,
    kind: 'resource',
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    breadcrumb: [{ en: 'Notes Library', 'zh-CN': '笔记库' }],
    icon: 'file-text',
    badge: { en: 'Note', 'zh-CN': '笔记' },
    target: buildNoteDeepLinkTarget(hit.path, hit.vault),
    score,
  }
}

export function toCompletionItemFromHit(
  hit: NotesSearchHit,
  vaultMap: ReadonlyMap<string, NotesVaultInfo>,
  redact: (text: string) => string,
): ComposerCompletionItem {
  const vaultInfo = vaultMap.get(hit.vault)
  const isDefault = vaultInfo?.isDefault ?? hit.vault === NOTES_DEFAULT_VAULT_ID
  const vaultLabel = vaultInfo?.label ?? hit.vault
  const id = formatNoteReferenceId(hit.vault, hit.path)
  const label =
    compactOneLine(redact(hit.title), 256) ?? compactOneLine(redact(hit.path), 256) ?? hit.path
  const hint =
    compactOneLine(redact(isDefault ? hit.path : `${vaultLabel} · ${hit.path}`), 512) ?? hit.path
  const target = buildNoteDeepLinkTarget(hit.path, hit.vault)
  const reference: ContextReference = {
    provider: NOTES_PLUGIN_ID,
    id,
    label,
    hint,
    icon: 'file-text',
    target,
  }
  return {
    id,
    label,
    insertText: '',
    hint,
    icon: 'file-text',
    reference,
  }
}
