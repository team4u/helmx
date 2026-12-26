/** Artifact & workspace file preview text-decoding pure helpers. */
export const MAX_PREVIEW_TEXT_BYTES = 1024 * 1024
const TEXT_MIME_RE = /^(text\/|application\/(json|xml|javascript|x-yaml|x-sh))/i
const TEXT_EXTENSION_RE = /\.(?:md|markdown|mdx|txt|log|json|jsonc|json5|ya?ml|toml|ini|properties|cfg|conf|csv|tsv|xml|svg|html?|css|scss|less|js|mjs|cjs|jsx|ts|mts|cts|tsx|vue|svelte|astro|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cc|cs|php|lua|sh|bash|zsh|fish|ps1|bat|cmd|sql|diff|patch|env|gitignore|gitattributes|editorconfig|dockerfile|makefile|proto|graphql|gql|tf|hcl|nix|rst|adoc|tex|zig|ex|exs|erl|clj|scala|dart|jl|r|lock|mod|sum)$/i
const TEXT_BASENAME_RE = /^(?:Dockerfile(?:\.[^/\\]+)?|Makefile(?:\.[^/\\]+)?|GNUmakefile|Containerfile(?:\.[^/\\]+)?|Vagrantfile|Gemfile|Rakefile|Procfile|Brewfile|LICENSE|README|CHANGELOG|\.env(?:\.[^/\\]+)?|\.gitignore|\.gitattributes|\.editorconfig|\.npmrc|\.prettierrc|\.eslintrc)$/i

export const isMarkdown = (name: string | undefined, mime: string): boolean =>
  mime.toLowerCase().startsWith('text/markdown') || (name !== undefined && /\.(?:md|markdown|mdx)$/i.test(name))

export function htmlPreviewType(name: string | undefined, mime: string): 'html' | 'zip' | undefined {
  const type = mime.split(';', 1)[0]!.trim().toLowerCase()
  if (type === 'text/html') return 'html'
  if (type === 'application/zip' || type === 'application/x-zip-compressed') return 'zip'
  if (type && type !== 'application/octet-stream' && type !== 'text/plain') return
  if (/\.html?$/i.test(name ?? '')) return 'html'
  if (/\.zip$/i.test(name ?? '')) return 'zip'
}

export const looksLikeText = (mime: string): boolean => TEXT_MIME_RE.test(mime)

export function shouldDecodeText(meta: { name?: string } | undefined, mime: string): boolean {
  if (looksLikeText(mime)) return true
  const baseMime = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (baseMime !== '' && baseMime !== 'application/octet-stream') return false
  const name = meta?.name
  if (!name) return false
  const baseName = name.split(/[\\/]/).pop() ?? name
  return TEXT_EXTENSION_RE.test(baseName) || TEXT_BASENAME_RE.test(baseName)
}

export async function decodePreviewText(blob: Blob): Promise<string | null> {
  return blob.size > MAX_PREVIEW_TEXT_BYTES ? null : await blob.text()
}
