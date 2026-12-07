/**
 * Canonical code-block language catalog & search filter for `<MarkdownEditor />`'s
 * searchable language picker popover (aligned with `highlight.js/lib/common` and
 * `packages/web/src/conversation/code-language.ts`).
 */

export interface CodeLanguageOption {
  readonly value: string
  readonly label: string
  readonly aliases?: ReadonlyArray<string>
}

export const CODE_BLOCK_LANGUAGE_OPTIONS: ReadonlyArray<CodeLanguageOption> = [
  { value: '', label: 'plain text', aliases: ['text', 'plaintext', 'txt', 'none'] },
  { value: 'mermaid', label: 'mermaid', aliases: ['diagram', 'flowchart'] },
  { value: 'typescript', label: 'typescript', aliases: ['ts', 'mts', 'cts'] },
  { value: 'tsx', label: 'tsx', aliases: ['react-ts'] },
  { value: 'javascript', label: 'javascript', aliases: ['js', 'mjs', 'cjs'] },
  { value: 'jsx', label: 'jsx', aliases: ['react-js'] },
  { value: 'python', label: 'python', aliases: ['py'] },
  { value: 'bash', label: 'bash', aliases: ['sh', 'shell', 'zsh'] },
  { value: 'json', label: 'json', aliases: ['jsonc'] },
  { value: 'yaml', label: 'yaml', aliases: ['yml'] },
  { value: 'markdown', label: 'markdown', aliases: ['md'] },
  { value: 'sql', label: 'sql', aliases: ['postgres', 'sqlite', 'mysql'] },
  { value: 'html', label: 'html', aliases: ['htm', 'vue', 'svelte', 'astro', 'svg'] },
  { value: 'xml', label: 'xml' },
  { value: 'css', label: 'css' },
  { value: 'scss', label: 'scss', aliases: ['less'] },
  { value: 'go', label: 'go', aliases: ['golang'] },
  { value: 'rust', label: 'rust', aliases: ['rs'] },
  { value: 'java', label: 'java' },
  { value: 'kotlin', label: 'kotlin', aliases: ['kt'] },
  { value: 'swift', label: 'swift' },
  { value: 'c', label: 'c', aliases: ['h'] },
  { value: 'cpp', label: 'cpp', aliases: ['c++', 'hpp', 'cc'] },
  { value: 'csharp', label: 'csharp', aliases: ['cs', 'c#'] },
  { value: 'php', label: 'php' },
  { value: 'ruby', label: 'ruby', aliases: ['rb'] },
  { value: 'lua', label: 'lua' },
  { value: 'toml', label: 'toml' },
  { value: 'ini', label: 'ini', aliases: ['properties', 'conf'] },
  { value: 'diff', label: 'diff', aliases: ['patch'] },
  { value: 'dockerfile', label: 'dockerfile', aliases: ['docker'] },
  { value: 'protobuf', label: 'protobuf', aliases: ['proto'] },
  { value: 'nginx', label: 'nginx', aliases: ['nginxconf'] },
  { value: 'powershell', label: 'powershell', aliases: ['ps1', 'pwsh'] },
  { value: 'graphql', label: 'graphql', aliases: ['gql'] },
  { value: 'makefile', label: 'makefile', aliases: ['make', 'mk'] },
  { value: 'cmake', label: 'cmake' },
  { value: 'dart', label: 'dart' },
  { value: 'elixir', label: 'elixir', aliases: ['ex', 'exs'] },
  { value: 'groovy', label: 'groovy', aliases: ['gradle'] },
  { value: 'nix', label: 'nix' },
  { value: 'scala', label: 'scala' },
  { value: 'perl', label: 'perl', aliases: ['pl'] },
  { value: 'r', label: 'r' },
  { value: 'wasm', label: 'wasm' },
] as const

const CUSTOM_LANGUAGE_ID_RE = /^[a-z0-9][a-z0-9_+#.-]{0,31}$/i

export interface FilteredCodeLanguages {
  readonly items: ReadonlyArray<CodeLanguageOption>
  readonly customCandidate: string | null
}

export function filterCodeBlockLanguages(rawQuery: string): FilteredCodeLanguages {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') {
    return { items: CODE_BLOCK_LANGUAGE_OPTIONS, customCandidate: null }
  }

  const exactOrPrefix: CodeLanguageOption[] = []
  const substring: CodeLanguageOption[] = []

  for (const opt of CODE_BLOCK_LANGUAGE_OPTIONS) {
    const val = opt.value.toLowerCase()
    const lbl = opt.label.toLowerCase()
    const aliases = opt.aliases ?? []
    if (
      val === q ||
      lbl === q ||
      val.startsWith(q) ||
      lbl.startsWith(q) ||
      aliases.some((a) => a.toLowerCase() === q || a.toLowerCase().startsWith(q))
    ) {
      exactOrPrefix.push(opt)
    } else if (
      val.includes(q) ||
      lbl.includes(q) ||
      aliases.some((a) => a.toLowerCase().includes(q))
    ) {
      substring.push(opt)
    }
  }

  const items = [...exactOrPrefix, ...substring]
  const hasExactValue = CODE_BLOCK_LANGUAGE_OPTIONS.some(
    (opt) => opt.value.toLowerCase() === q || (opt.value === '' && (q === 'text' || q === 'plain' || q === 'plaintext')),
  )
  const customCandidate = !hasExactValue && CUSTOM_LANGUAGE_ID_RE.test(q) ? q : null

  return { items, customCandidate }
}
