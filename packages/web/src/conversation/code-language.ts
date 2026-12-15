/** Syntax highlight language detection from filename extension or MIME type. */
const EXT_LANG: Record<string, string> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', json: 'json',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift',
  c: 'c', h: 'c', cpp: 'cpp', 'c++': 'cpp', hpp: 'cpp', cc: 'cpp', cs: 'csharp', php: 'php', lua: 'lua',
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash', css: 'css', scss: 'scss', less: 'less',
  html: 'xml', htm: 'xml', vue: 'xml', svelte: 'xml', astro: 'xml', svg: 'xml', xml: 'xml',
  sql: 'sql', yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', properties: 'ini',
  md: 'markdown', markdown: 'markdown', diff: 'diff', patch: 'diff', dockerfile: 'dockerfile',
  proto: 'protobuf', ps1: 'powershell', nginx: 'nginx', graphql: 'graphql', gql: 'graphql',
  mk: 'makefile', cmake: 'cmake', dart: 'dart', ex: 'elixir', exs: 'elixir', groovy: 'groovy',
  gradle: 'groovy', nix: 'nix', scala: 'scala', pl: 'perl', pm: 'perl', r: 'r', wat: 'wasm', wasm: 'wasm',
}
const MIME_LANG: Record<string, string> = {
  'text/markdown': 'markdown', 'text/x-markdown': 'markdown', 'application/json': 'json', 'text/json': 'json',
  'application/javascript': 'javascript', 'text/javascript': 'javascript', 'application/x-javascript': 'javascript',
  'application/typescript': 'typescript', 'text/x-typescript': 'typescript', 'text/x-python': 'python',
  'application/x-sh': 'bash', 'application/x-shellscript': 'bash', 'text/x-sh': 'bash',
  'text/css': 'css', 'text/x-scss': 'scss', 'text/html': 'xml', 'application/xml': 'xml', 'text/xml': 'xml',
  'text/x-sql': 'sql', 'application/x-yaml': 'yaml', 'text/x-yaml': 'yaml', 'text/x-diff': 'diff', 'text/x-patch': 'diff',
}

export function languageFromFilename(name: string | undefined): string {
  if (!name) return ''
  const base = name.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile'
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile'
  if (base === 'cmakelists.txt') return 'cmake'
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? (EXT_LANG[name.slice(dot + 1).toLowerCase()] ?? '') : ''
}

export function languageFromMime(mime: string | undefined): string {
  if (!mime) return ''
  return MIME_LANG[mime.split(';')[0]?.trim().toLowerCase() ?? ''] ?? ''
}

export const detectLanguage = (name: string | undefined, mime: string | undefined): string =>
  languageFromFilename(name) || languageFromMime(mime)
