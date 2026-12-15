export const BINARY_MIME = 'application/octet-stream'
const MAX_UTF8_SNIFF_BYTES = 8192

const KNOWN_MIME_BY_EXT: Readonly<Record<string, string>> = {
  md: 'text/markdown', markdown: 'text/markdown', mdx: 'text/markdown',
  json: 'application/json', xml: 'application/xml', svg: 'image/svg+xml',
  html: 'text/html', htm: 'text/html', css: 'text/css', csv: 'text/csv',
  yaml: 'text/yaml', yml: 'text/yaml', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', ico: 'image/x-icon', avif: 'image/avif', bmp: 'image/bmp',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm',
}

const TEXT_PLAIN_EXTS = new Set(
  'ts tsx mts cts jsx py go rs java kt kts swift c h cpp hpp cc hh cxx hxx cs rb php lua sh bash zsh fish ps1 bat cmd sql toml ini properties cfg conf env jsonc json5 scss sass less tsv diff patch txt log gitignore gitattributes gitmodules dockerignore npmignore eslintignore prettierignore editorconfig vue svelte astro graphql gql proto tf tfvars hcl nix zig ex exs erl hrl clj cljs scala groovy r jl pl pm awk sed vim tex bib rst adoc org lock map cmake mk'.split(' '),
)

const TEXT_BASENAMES = new Set(
  'dockerfile makefile gnumakefile license readme changelog authors contributing notice procfile gemfile rakefile justfile vagrantfile .gitignore .gitattributes .gitmodules .dockerignore .npmignore .eslintignore .prettierignore .editorconfig .env .babelrc .eslintrc .prettierrc .npmrc .nvmrc .yarnrc'.split(' '),
)

const EXTRA_TEXT_MIMES = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/x-javascript',
  'application/ecmascript', 'application/typescript', 'application/x-typescript', 'application/yaml',
  'application/x-yaml', 'application/toml', 'application/x-toml', 'application/x-ndjson',
  'application/graphql', 'application/sql', 'application/x-sh',
])

export function isTextMime(mimeType: string): boolean {
  const base = mimeType.split(';', 1)[0]!.trim().toLowerCase()
  return base.startsWith('text/') || base.endsWith('+json') || base.endsWith('+xml') || EXTRA_TEXT_MIMES.has(base)
}

export function detectMimeByExtension(fileName: string): string | undefined {
  const base = (fileName.split(/[\\/]/).pop() ?? fileName).toLowerCase()
  if (TEXT_BASENAMES.has(base) || base.startsWith('.env.') || base.startsWith('dockerfile.') || base.startsWith('makefile.')) {
    return 'text/plain'
  }
  const dot = base.lastIndexOf('.')
  if (dot === -1 || dot === base.length - 1) return undefined
  const ext = base.slice(dot + 1)
  if (Object.hasOwn(KNOWN_MIME_BY_EXT, ext)) return KNOWN_MIME_BY_EXT[ext]
  return TEXT_PLAIN_EXTS.has(ext) ? 'text/plain' : undefined
}

function utf8SniffEnd(bytes: Uint8Array, maxBytes: number): number {
  if (bytes.length <= maxBytes) return bytes.length
  let contCount = 0, idx = maxBytes - 1
  while (idx >= 0 && contCount < 3 && (bytes[idx]! & 0xc0) === 0x80) { contCount += 1; idx -= 1 }
  if (idx < 0) return maxBytes
  const lead = bytes[idx]!
  const expected = (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0
  return expected > 0 && maxBytes - idx < expected ? idx : maxBytes
}

export function detectWorkspaceFileMime(fileName: string, sampleBytes?: Uint8Array): { mimeType: string; isText: boolean } {
  const known = detectMimeByExtension(fileName)
  if (known !== undefined) return { mimeType: known, isText: isTextMime(known) }
  if (!sampleBytes) return { mimeType: BINARY_MIME, isText: false }
  const sample = sampleBytes.subarray(0, utf8SniffEnd(sampleBytes, MAX_UTF8_SNIFF_BYTES))
  if (sample.includes(0)) return { mimeType: BINARY_MIME, isText: false }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample)
    return { mimeType: 'text/plain', isText: true }
  } catch {
    return { mimeType: BINARY_MIME, isText: false }
  }
}
