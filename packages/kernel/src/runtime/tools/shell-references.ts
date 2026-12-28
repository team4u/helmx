import { randomUUID } from 'node:crypto'
import { contentReferences } from '@helmx/protocol'
import { ContentBoundaryError } from './content-boundary.js'

const unsupported = () => new ContentBoundaryError(
  'invalid_content_reference: use references in arguments of one simple command with a literal executable and literal arguments',
)

const SHELL_CONTROL_WORDS = new Set([
  '!', '.', 'bash', 'builtin', 'case', 'cmd', 'command', 'coproc', 'csh', 'dash', 'declare', 'do', 'done',
  'elif', 'else', 'env', 'esac', 'eval', 'exec', 'export', 'fi', 'fish', 'for', 'function', 'if', 'ksh', 'let',
  'powershell', 'pwsh', 'readonly', 'set', 'sh', 'source', 'then', 'time', 'typeset', 'until', 'while', 'zsh',
])

/** The grammar excludes shell control flow, redirections, assignments and pre-existing expansions. */
export function prepareReferenceCommand(command: string, references: readonly string[]) {
  const names = new Map(references.map((ref, i) => [ref, `HELMX_CONTENT_${randomUUID().replaceAll('-', '')}_${i}`]))
  const token = /[ \t]+|[A-Za-z0-9_@%+,.:/=~-]+|'[^'\r\n]*'|"(?:[^"\\$`\r\n]|\\[^\r\n])*"|\{\{HX_[A-Z0-9_]+_[a-zA-Z0-9-]+\}\}/gy
  const used = new Set<string>()
  const source: string[] = []
  let executable = false
  const input = command.replace(/^[ \t]+|[ \t]+$/g, '')
  if (input.includes('\0')) throw unsupported()
  for (let offset = 0; offset < input.length; offset = token.lastIndex) {
    const part = token.exec(input)?.[0]
    if (!part) throw unsupported()
    if (!executable) {
      const program = part.split('/').at(-1)!.toLowerCase().replace(/\.exe$/, '')
      if (!/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part.replace(/^\//, '')) ||
          !/^[ \t]$/.test(input[token.lastIndex] ?? '') || SHELL_CONTROL_WORDS.has(program)) throw unsupported()
      executable = true
    }
    const refs = contentReferences(part)
    if (refs.length === 0) { source.push(part); continue }
    const quote = part[0]
    if (quote === '"' && part.includes('\\')) throw unsupported()
    let rewritten = part
    for (const ref of refs) {
      const name = names.get(ref)
      if (!name) throw unsupported()
      used.add(ref)
      const expansion = '${' + name + '}'
      rewritten = rewritten.replaceAll(ref, quote === '"' ? expansion : quote === "'" ? `'"${expansion}"'` : `"${expansion}"`)
    }
    source.push(rewritten)
  }
  if (used.size !== references.length) throw unsupported()
  // Use an external executable so a shell builtin cannot reinterpret an expanded argument as shell syntax.
  return { source: `exec env -- ${source.join('')}`, names }
}
