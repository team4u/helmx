/**
 * Pure helpers for StandardCodeBlock:
 * - line counting & safe folding thresholds;
 * - honest filename/extension suggestion for download;
 * - unified-diff path extraction & real touched-file association.
 */
import { isPluginSummaryActive, type PluginSummary } from '@helmx/protocol/browser'
import type { GroupedUiSpecs } from '../lib/types.js'
import { isDiffLanguage, resolveHighlightLanguage, splitCodeLines } from './syntax-code-model.js'
import type { TurnTouchedFile } from './turn-touched-files.js'

/** Minimum lines before offering a manual collapse toggle in the code block header. */
export const CODE_BLOCK_COLLAPSE_OFFER_LINES = 12
/** Default auto-fold threshold for very long chat code blocks (shows head preview + expand button). */
export const CODE_BLOCK_AUTO_FOLD_LINES = 36
/** Number of preview lines shown while a long code block is folded. */
export const CODE_BLOCK_FOLD_PREVIEW_LINES = 14

const LANGUAGE_DOWNLOAD_EXT: Readonly<Record<string, string>> = {
  typescript: 'ts',
  javascript: 'js',
  python: 'py',
  ruby: 'rb',
  go: 'go',
  rust: 'rs',
  java: 'java',
  kotlin: 'kt',
  swift: 'swift',
  c: 'c',
  cpp: 'cpp',
  csharp: 'cs',
  php: 'php',
  lua: 'lua',
  bash: 'sh',
  shell: 'sh',
  sh: 'sh',
  zsh: 'sh',
  powershell: 'ps1',
  css: 'css',
  scss: 'scss',
  less: 'less',
  xml: 'html',
  html: 'html',
  svg: 'svg',
  sql: 'sql',
  json: 'json',
  yaml: 'yml',
  ini: 'ini',
  toml: 'toml',
  markdown: 'md',
  diff: 'diff',
  patch: 'patch',
  dockerfile: 'Dockerfile',
  protobuf: 'proto',
  nginx: 'conf',
  graphql: 'graphql',
  makefile: 'Makefile',
  cmake: 'cmake',
  dart: 'dart',
  elixir: 'ex',
  groovy: 'groovy',
  nix: 'nix',
  scala: 'scala',
  perl: 'pl',
  r: 'r',
  wasm: 'wat',
}

function normalizeCandidatePath(raw: string): string | null {
  let path = raw.trim()
  if (path === '' || path === '/dev/null') return null
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    path = path.slice(1, -1)
  }
  if (path.startsWith('a/') || path.startsWith('b/')) {
    path = path.slice(2)
  }
  path = path.replace(/\t.*$/, '').trim()
  if (path === '' || path === '/dev/null') return null
  return path
}

/**
 * Extract real file paths declared in unified diff / git diff headers (`+++ b/...`, `--- a/...`, `diff --git ...`).
 * Never guesses paths from arbitrary prose or code comments.
 */
export function extractUnifiedDiffPaths(code: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const pushPath = (candidate: string | null): void => {
    if (candidate === null || seen.has(candidate)) return
    seen.add(candidate)
    paths.push(candidate)
  }

  for (const line of splitCodeLines(code)) {
    if (line.startsWith('+++ ')) {
      pushPath(normalizeCandidatePath(line.slice(4)))
    } else if (line.startsWith('diff --git ')) {
      const rest = line.slice('diff --git '.length).trim()
      const parts = rest.split(/\s+b\//)
      if (parts.length === 2 && parts[1] !== undefined) {
        pushPath(normalizeCandidatePath(`b/${parts[1]}`))
      }
    }
  }
  if (paths.length === 0) {
    for (const line of splitCodeLines(code)) {
      if (line.startsWith('--- ')) {
        pushPath(normalizeCandidatePath(line.slice(4)))
      }
    }
  }
  return paths
}

/** Compute line count and fold behavior for a code block. */
export function resolveCodeBlockFoldState(
  code: string,
  options?: { disableAutoFold?: boolean },
): {
  lineCount: number
  offerCollapse: boolean
  defaultCollapsed: boolean
  previewCode: string
} {
  const lines = splitCodeLines(code)
  const lineCount = code === '' ? 0 : lines.length
  const offerCollapse = lineCount >= CODE_BLOCK_COLLAPSE_OFFER_LINES
  const defaultCollapsed =
    options?.disableAutoFold !== true && lineCount >= CODE_BLOCK_AUTO_FOLD_LINES
  const previewCode =
    lineCount > CODE_BLOCK_FOLD_PREVIEW_LINES
      ? lines.slice(0, CODE_BLOCK_FOLD_PREVIEW_LINES).join('\n')
      : code
  return { lineCount, offerCollapse, defaultCollapsed, previewCode }
}

/** Derive an honest download filename from language and (when diff) explicit diff headers. */
export function suggestCodeDownloadFilename(code: string, language: string): string {
  const resolved = resolveHighlightLanguage(language)
  if (isDiffLanguage(resolved)) {
    const diffPaths = extractUnifiedDiffPaths(code)
    if (diffPaths.length === 1) {
      const base = diffPaths[0]!.split(/[\\/]/).pop()?.trim()
      if (base && !base.includes('..') && !base.startsWith('/')) {
        return `${base}.diff`
      }
    }
    return 'changes.diff'
  }
  const ext = LANGUAGE_DOWNLOAD_EXT[resolved]
  if (ext === 'Dockerfile' || ext === 'Makefile') return ext
  if (ext !== undefined) return `snippet.${ext}`
  return 'snippet.txt'
}

export interface CodeBlockChangeLink {
  readonly path: string
  readonly displayPath: string
  readonly touchedFile?: TurnTouchedFile
}

function normalizePathTail(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

function pathsMatch(a: string, b: string): boolean {
  const na = normalizePathTail(a)
  const nb = normalizePathTail(b)
  if (na === nb) return true
  return na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`)
}

function extractLeadingCommentPath(code: string): string | null {
  const firstLine = splitCodeLines(code)[0]?.trim() ?? ''
  if (firstLine === '') return null
  const m = /^(?:\/\/|#|--|\/\*|<!--)\s*([^\s*<>]+?)(?:\s*\*\/|\s*-->)?$/.exec(firstLine)
  if (m === null || m[1] === undefined) return null
  const candidate = m[1].trim()
  return candidate.includes('/') || candidate.includes('.') ? candidate : null
}

/**
 * Associate a code block with real turn-touched files or explicit unified-diff file paths.
 * Returns `null` when no verifiable file association exists.
 */
export function resolveCodeBlockChangeLink(
  code: string,
  language: string,
  touchedFiles: ReadonlyArray<TurnTouchedFile>,
): CodeBlockChangeLink | null {
  if (isDiffLanguage(language)) {
    const diffPaths = extractUnifiedDiffPaths(code)
    if (diffPaths.length === 0) return null
    const primaryPath = diffPaths[0]!
    const matched = touchedFiles.find((file) => pathsMatch(file.path, primaryPath))
    if (matched !== undefined) {
      return {
        path: matched.path,
        displayPath: matched.displayPath,
        touchedFile: matched,
      }
    }
    const base = primaryPath.split(/[\\/]/).pop() ?? primaryPath
    return {
      path: primaryPath,
      displayPath: primaryPath.length > 36 ? `…/${base}` : primaryPath,
    }
  }
  if (touchedFiles.length === 0) return null
  const commentPath = extractLeadingCommentPath(code)
  if (commentPath === null) return null
  const matched = touchedFiles.find((file) => pathsMatch(file.path, commentPath))
  if (matched === undefined) return null
  return {
    path: matched.path,
    displayPath: matched.displayPath,
    touchedFile: matched,
  }
}

/**
 * Discover a Changes-capable workbench panel without hardcoding plugin IDs or routing params
 * blindly to arbitrary third-party decoy panels claiming `id: 'changes'`.
 */
export function resolveChangesWorkbenchTabId(
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'> | undefined,
  plugins: ReadonlyArray<PluginSummary> | undefined,
): string | undefined {
  if (groupedUi === undefined || plugins === undefined || plugins.length === 0) return undefined
  for (const panel of groupedUi.workbenchPanels) {
    if (
      panel.spec.id !== 'changes' ||
      panel.spec.icon !== 'file-diff' ||
      panel.spec.layout !== 'full-bleed' ||
      panel.spec.preferredWidth !== 'wide'
    ) {
      continue
    }
    const owner = plugins.find((p) => p.id === panel.pluginId)
    if (
      owner !== undefined &&
      isPluginSummaryActive(owner) &&
      owner.actions.includes('inspect_workspace') &&
      owner.actions.includes('inspect_workspace_file')
    ) {
      return `plugin:${panel.pluginId}/${panel.spec.id}`
    }
  }
  return undefined
}
