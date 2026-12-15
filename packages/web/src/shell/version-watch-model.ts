import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { tryReadStorageItem, writeStorageItem } from '../lib/storage.js'

export const INDEX_PROBE_URL = '/index.html'
export const RELOAD_CACHE_BUSTER_PARAM = 'helmx_reload'
export const FINGERPRINT_RELOAD_GUARD_KEY = 'helmx:version-fingerprint-reload'

const ENTRY_RE = /^\/assets\/[A-Za-z0-9_.@-]+\.js$/
const STYLE_RE = /^\/assets\/[A-Za-z0-9_.@-]+\.css$/
const INDEX_PROBE_CACHE_PARAM = 'helmxv'
const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])
let probeNonceSeq = 0

export interface IndexEntryProbeDeps { fetchHtml: (url: string, init: RequestInit) => Promise<Response>; nonce?: () => string }
export interface VersionWatchState { currentEntry: string; latestEntry: string | null }
export type VersionDeferReason = 'draft' | 'background-draft' | 'modal' | 'draft-and-modal' | 'background-draft-and-modal' | null
export interface VersionReloadUrlSource { readonly pathname: string; readonly search: string; readonly hash: string }
export interface VersionReloadLocation extends VersionReloadUrlSource { replace(url: string): void }

export function productionEntryCandidates(doc: Document): string[] {
  const sources: string[] = []
  let scripts: NodeListOf<HTMLScriptElement>
  try { scripts = doc.querySelectorAll<HTMLScriptElement>('script[type="module"][src]') } catch { return [] }
  for (const s of Array.from(scripts)) {
    const path = s.getAttribute('src')?.split(/[?#]/, 1)[0]
    if (path && ENTRY_RE.test(path) && !sources.includes(path)) sources.push(path)
  }
  return sources
}

export function detectDocumentProductionEntry(doc: Document): string | null {
  const candidates = productionEntryCandidates(doc)
  if (candidates.length !== 1) return null
  const styles = new Set<string>()
  const preloads = new Set<string>()
  try {
    for (const link of Array.from((doc.head ?? doc).querySelectorAll<HTMLLinkElement>('link[rel][href]'))) {
      const rel = (link.getAttribute('rel') ?? '').trim().toLowerCase()
      const path = link.getAttribute('href')?.split(/[?#]/, 1)[0]
      if (!path) continue
      if (rel === 'stylesheet' && STYLE_RE.test(path)) styles.add(path)
      else if (rel === 'modulepreload' && ENTRY_RE.test(path)) preloads.add(path)
    }
  } catch { /* ignore */ }
  return styles.size === 0 && preloads.size === 0 ? candidates[0]! : [candidates[0]!, ...Array.from(styles).sort(), ...Array.from(preloads).sort()].join('|')
}

export function parseIndexHtmlProductionEntry(html: string): string | null {
  if (typeof DOMParser === 'undefined') return null
  try { return detectDocumentProductionEntry(new DOMParser().parseFromString(html, 'text/html')) } catch { return null }
}

export const buildIndexProbeUrl = (nonce: string): string => `${INDEX_PROBE_URL}?${new URLSearchParams({ [INDEX_PROBE_CACHE_PARAM]: nonce }).toString()}`

export async function probeLatestIndexEntry(deps: IndexEntryProbeDeps): Promise<string | null> {
  const nonce = (deps.nonce ?? (() => `${Date.now().toString(36)}-${++probeNonceSeq}`))()
  let res: Response
  try { res = await deps.fetchHtml(buildIndexProbeUrl(nonce), { cache: 'no-store', headers: { accept: 'text/html' } }) } catch { return null }
  if (!res.ok || !/^\s*text\/html\b/i.test(res.headers.get('content-type') ?? '')) return null
  try { return parseIndexHtmlProductionEntry(await res.text()) } catch { return null }
}

export const initialVersionWatchState = (currentEntry: string): VersionWatchState => ({ currentEntry, latestEntry: currentEntry })
export const applyProbeResult = (state: VersionWatchState, entry: string | null): VersionWatchState => (entry === null ? state : { ...state, latestEntry: entry })
export const versionUpdatePending = (state: VersionWatchState): boolean => state.latestEntry !== null && state.latestEntry !== state.currentEntry
export const shouldReloadNow = (i: { pending: boolean; dirty: boolean; reloadTriggered: boolean }): boolean => i.pending && !i.dirty && !i.reloadTriggered
export const probeAllowed = (now: number, lastProbeAt: number | null, throttleMs: number): boolean => lastProbeAt === null || now - lastProbeAt >= throttleMs

const isInteractiveHost = (el: Element): boolean =>
  typeof el.getAttribute !== 'function' || (el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('aria-readonly') !== 'true')

export function isTextInputElement(el: Element | null): el is HTMLElement {
  if (!el) return false
  if (el.tagName === 'TEXTAREA') { const t = el as HTMLTextAreaElement; return !t.disabled && !t.readOnly }
  if (el.tagName === 'INPUT') {
    const i = el as HTMLInputElement
    return !i.disabled && !i.readOnly && !NON_TEXT_INPUT_TYPES.has((i.getAttribute('type') ?? i.type ?? 'text').trim().toLowerCase())
  }
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null
  if (attr !== null) return attr.trim().toLowerCase() !== 'false' && isInteractiveHost(el)
  if ((el as Partial<HTMLElement>).isContentEditable === true) return isInteractiveHost(el)
  const host = typeof el.closest === 'function' ? el.closest('[contenteditable]') : null
  const hostAttr = host?.getAttribute('contenteditable')
  return host !== null && hostAttr !== null && hostAttr !== undefined && hostAttr.trim().toLowerCase() !== 'false' && isInteractiveHost(host)
}

export const readTextInputValue = (el: Element): string =>
  el.tagName === 'TEXTAREA' ? (el as HTMLTextAreaElement).value : el.tagName === 'INPUT' ? (el as HTMLInputElement).value : (el.textContent ?? '')

export const isComposerManagedInput = (el: Element | null): boolean =>
  el !== null && (el.getAttribute('data-composer-draft-managed') === 'true' || (typeof el.closest === 'function' && el.closest('[data-composer-draft-managed="true"]') !== null))

export function resolveVersionDeferReason(i: { foregroundDraft: boolean; backgroundDraft: boolean; modalOpen: boolean }): VersionDeferReason {
  if (i.foregroundDraft) return i.modalOpen ? 'draft-and-modal' : 'draft'
  if (i.backgroundDraft) return i.modalOpen ? 'background-draft-and-modal' : 'background-draft'
  return i.modalOpen ? 'modal' : null
}

const DEFER_HINT_KEYS: Record<Exclude<VersionDeferReason, null>, WebMessageKey> = {
  draft: 'shell.version.deferDraft',
  'background-draft': 'shell.version.deferBackgroundDraft',
  modal: 'shell.version.deferModal',
  'draft-and-modal': 'shell.version.deferBoth',
  'background-draft-and-modal': 'shell.version.deferBackgroundBoth',
}

export const versionDeferHint = (reason: VersionDeferReason, t: WebMessageTranslator): string => (reason ? t(DEFER_HINT_KEYS[reason]) : '')

export const versionWatchTimings = { visibilityThrottleMs: 5_000, pollIntervalMs: 60_000, reloadEscalateMs: 2_000 }
const DEFAULT_TIMINGS = { ...versionWatchTimings }
export const patchVersionWatchTimings = (patch: Partial<typeof versionWatchTimings>): void => { Object.assign(versionWatchTimings, patch) }
export const resetVersionWatchTimings = (): void => { Object.assign(versionWatchTimings, DEFAULT_TIMINGS) }

export function buildVersionReloadUrl(loc: VersionReloadUrlSource, nonce: string | null): string {
  const params = new URLSearchParams(loc.search)
  params.delete(RELOAD_CACHE_BUSTER_PARAM)
  if (nonce !== null) params.set(RELOAD_CACHE_BUSTER_PARAM, nonce)
  const search = params.toString()
  return `${loc.pathname}${search ? `?${search}` : ''}${loc.hash}`
}

export function claimFingerprintAutoReload(storage: Storage | null, latestEntry: string | null): boolean {
  if (latestEntry === null) return true
  const read = tryReadStorageItem(FINGERPRINT_RELOAD_GUARD_KEY, storage)
  return read.ok && read.value !== latestEntry && writeStorageItem(FINGERPRINT_RELOAD_GUARD_KEY, latestEntry, storage)
}
