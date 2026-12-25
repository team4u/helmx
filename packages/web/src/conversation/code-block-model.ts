/** Helpers for StandardCodeBlock: two-state fold (preview / expanded), download filename, and diff/touched-file links. */
import { resolveHighlightLanguage } from '@helmx/ui'
import { isDiffLanguage, splitCodeLines } from './syntax-code-model.js'
import type { TurnTouchedFile } from './turn-touched-files.js'

export const CODE_BLOCK_AUTO_FOLD_LINES = 36
export const CODE_BLOCK_FOLD_PREVIEW_LINES = 14

const LANGUAGE_DOWNLOAD_EXT: Readonly<Record<string, string>> = {
  typescript: 'ts', javascript: 'js', python: 'py', ruby: 'rb', go: 'go', rust: 'rs', java: 'java', kotlin: 'kt',
  swift: 'swift', c: 'c', cpp: 'cpp', csharp: 'cs', php: 'php', lua: 'lua', bash: 'sh', shell: 'sh', sh: 'sh',
  zsh: 'sh', powershell: 'ps1', css: 'css', scss: 'scss', less: 'less', xml: 'html', html: 'html', svg: 'svg',
  sql: 'sql', json: 'json', yaml: 'yml', ini: 'ini', toml: 'toml', markdown: 'md', diff: 'diff', patch: 'patch',
  dockerfile: 'Dockerfile', protobuf: 'proto', nginx: 'conf', graphql: 'graphql', makefile: 'Makefile',
  cmake: 'cmake', dart: 'dart', elixir: 'ex', groovy: 'groovy', nix: 'nix', scala: 'scala', perl: 'pl', r: 'r', wasm: 'wat',
}

function normalizeCandidatePath(raw: string): string | null {
  let p = raw.trim()
  if (p === '' || p === '/dev/null') return null
  if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) p = p.slice(1, -1)
  if (p.startsWith('a/') || p.startsWith('b/')) p = p.slice(2)
  p = p.replace(/\t.*$/, '').trim()
  return p === '' || p === '/dev/null' ? null : p
}

export function extractUnifiedDiffPaths(code: string): string[] {
  const paths: string[] = [], seen = new Set<string>()
  const push = (c: string | null): void => { if (c !== null && !seen.has(c)) { seen.add(c); paths.push(c) } }
  const lines = splitCodeLines(code)
  for (const line of lines) {
    if (line.startsWith('+++ ')) push(normalizeCandidatePath(line.slice(4)))
    else if (line.startsWith('diff --git ')) {
      const parts = line.slice('diff --git '.length).trim().split(/\s+b\//)
      if (parts.length === 2 && parts[1] !== undefined) push(normalizeCandidatePath(`b/${parts[1]}`))
    }
  }
  if (paths.length === 0) for (const line of lines) if (line.startsWith('--- ')) push(normalizeCandidatePath(line.slice(4)))
  return paths
}

/** 折叠只有「预览 / 展开」两态，折叠态始终保留前 CODE_BLOCK_FOLD_PREVIEW_LINES 行。 */
export function resolveCodeBlockFoldState(code: string, options?: { disableAutoFold?: boolean }) {
  const lines = splitCodeLines(code)
  const lineCount = code === '' ? 0 : lines.length
  // 预览确有隐藏行时才提供折叠按钮，否则按钮点下去没有任何可见变化。
  const foldable = lineCount > CODE_BLOCK_FOLD_PREVIEW_LINES
  return {
    lineCount,
    offerCollapse: foldable,
    defaultCollapsed: options?.disableAutoFold !== true && lineCount >= CODE_BLOCK_AUTO_FOLD_LINES,
    previewCode: foldable ? lines.slice(0, CODE_BLOCK_FOLD_PREVIEW_LINES).join('\n') : code,
  }
}

export function suggestCodeDownloadFilename(code: string, language: string): string {
  const resolved = resolveHighlightLanguage(language)
  if (isDiffLanguage(resolved)) {
    const diffPaths = extractUnifiedDiffPaths(code)
    if (diffPaths.length === 1) {
      const base = diffPaths[0]!.split(/[\\/]/).pop()?.trim()
      if (base && !base.includes('..') && !base.startsWith('/')) return `${base}.diff`
    }
    return 'changes.diff'
  }
  const ext = LANGUAGE_DOWNLOAD_EXT[resolved]
  if (ext === 'Dockerfile' || ext === 'Makefile') return ext
  return ext !== undefined ? `snippet.${ext}` : 'snippet.txt'
}

export interface CodeBlockChangeLink { readonly path: string; readonly displayPath: string; readonly touchedFile?: TurnTouchedFile }

function pathsMatch(a: string, b: string): boolean {
  const na = a.replace(/\\/g, '/').replace(/^\.\//, ''), nb = b.replace(/\\/g, '/').replace(/^\.\//, '')
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`)
}

export function resolveCodeBlockChangeLink(code: string, language: string, touchedFiles: ReadonlyArray<TurnTouchedFile>): CodeBlockChangeLink | null {
  if (isDiffLanguage(language)) {
    const diffPaths = extractUnifiedDiffPaths(code)
    if (diffPaths.length === 0) return null
    const primary = diffPaths[0]!
    const matched = touchedFiles.find((f) => pathsMatch(f.path, primary))
    if (matched !== undefined) return { path: matched.path, displayPath: matched.displayPath, touchedFile: matched }
    const base = primary.split(/[\\/]/).pop() ?? primary
    return { path: primary, displayPath: primary.length > 36 ? `…/${base}` : primary }
  }
  if (touchedFiles.length === 0) return null
  const firstLine = splitCodeLines(code)[0]?.trim() ?? ''
  const m = /^(?:\/\/|#|--|\/\*|<!--)\s*([^\s*<>]+?)(?:\s*\*\/|\s*-->)?$/.exec(firstLine)
  const candidate = m?.[1]?.trim()
  if (!candidate || (!candidate.includes('/') && !candidate.includes('.'))) return null
  const matched = touchedFiles.find((f) => pathsMatch(f.path, candidate))
  return matched !== undefined ? { path: matched.path, displayPath: matched.displayPath, touchedFile: matched } : null
}

export function downloadText(filename: string, text: string, type: 'text/plain' | 'text/csv'): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }))
  const a = Object.assign(document.createElement('a'), { href: url, download: filename, rel: 'noopener' })
  a.style.display = 'none'
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
