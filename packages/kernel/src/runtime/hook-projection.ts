import type { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { escapeXml, HelmxError, type BeforeTurnHookPayload } from '@helmx/protocol'
import { textContentOf } from './entries.js'

export function systemSectionsOf(messages: ReadonlyArray<{ role?: string; sections?: unknown }>): Array<{ id: string; text: string }> {
  const sections = new Map<string, string>()
  for (const m of messages) {
    if (m.role !== 'system' || !m.sections || typeof m.sections !== 'object') continue
    for (const [k, v] of Object.entries(m.sections as Record<string, unknown>)) {
      if (v === null) sections.delete(k)
      else if (typeof v === 'string') sections.set(k, v)
    }
  }
  return [...sections.entries()].map(([id, text]) => ({ id, text }))
}

export function projectToolPromptSections(
  sections: ReadonlyArray<{ id: string; text: string }>,
  tools: ReadonlyArray<{ name: string; promptSnippet?: string; promptGuidelines?: string[] }>,
): Array<{ id: string; text: string }> {
  const desired = new Map<string, string>()
  for (const t of tools) { if (t.promptSnippet !== undefined) desired.set(`prompt.tools.${t.name}`, t.promptSnippet) }
  const guidelineLines = tools.flatMap((t) => (t.promptGuidelines ?? []).map((g) => `- ${t.name}: ${g}`))
  if (guidelineLines.length > 0) desired.set('prompt.tools.guidelines', `Available tool guidelines:\n${guidelineLines.join('\n')}`)
  let changed = false
  const out: Array<{ id: string; text: string }> = []
  for (const s of sections) {
    if (s.id === 'prompt.tools.guidelines' || s.id.startsWith('prompt.tools.')) {
      const next = desired.get(s.id)
      if (next !== undefined) {
        out.push({ id: s.id, text: next })
        desired.delete(s.id)
        if (next !== s.text) changed = true
      } else changed = true
    } else out.push(s)
  }
  for (const [id, text] of desired) { out.push({ id, text }); changed = true }
  return changed ? out : (sections as Array<{ id: string; text: string }>)
}

export function assertSafeMessageSurgery(
  original: ReadonlyArray<Record<string, unknown>>, replacement: unknown,
): Array<Record<string, unknown>> {
  function fail(detail: string): never {
    throw new HelmxError('invalid_hook_result', `before_turn messages rewrite out of bounds: ${detail}`, 500)
  }
  if (!Array.isArray(replacement) || replacement.length === 0) fail('must be a non-empty message array')
  if (replacement[0]!['role'] !== 'system') fail('first message must remain system (SDK replay mechanism relies on a leading system message)')
  if (original.length === 0 || original[0]!['role'] !== 'system') fail('original request is missing a leading system message (unexpected kernel state; rewrite rejected)')
  if (textContentOf(original[0]!['content']) !== textContentOf(replacement[0]!['content'])) {
    fail('leading system message base content was overwritten (base formatting and body are immutable; update sections/tools via declarations)')
  }
  let firstNonSystem = 0
  while (firstNonSystem < original.length && original[firstNonSystem]!['role'] === 'system') firstNonSystem += 1
  for (let i = firstNonSystem; i < original.length; i += 1) {
    if (replacement[i] !== original[i]) {
      fail('historical messages may only be appended after; truncating, rewriting, or fabricating history is not allowed (use rewrite/reset channels for truncation)')
    }
  }
  return replacement as Array<Record<string, unknown>>
}

export function withDynamicContext(
  messages: Array<Record<string, unknown>>, original: ReadonlyArray<Record<string, unknown>>,
  context: BeforeTurnHookPayload['dynamicContext'], redact: (text: string) => string,
): Array<Record<string, unknown>> {
  if (!context?.length) return messages
  // Anchor to the SDK input, never an appended hook message or a gap between a tool call and its results.
  let index = original.findLastIndex(m => m.role === 'user')
  if (index === -1) {
    index = 0
    while (index < original.length && original[index]?.role === 'system') index++
  }
  const content = [
    '<dynamic_context source="plugin">',
    ...context.map(({ id, text }) => `<item id="${escapeXml(redact(id))}">${escapeXml(redact(text))}</item>`),
    '</dynamic_context>',
  ].join('\n')
  return messages.toSpliced(index, 0, { role: 'user', content, timestamp: original[index]?.timestamp ?? Date.now() })
}

export function sectionsEqual(a: Array<{ id: string; text: string }>, b: Array<{ id: string; text: string }>): boolean {
  return a.length === b.length && a.every((s, i) => s.id === b[i]!.id && s.text === b[i]!.text)
}

export function withSections(
  messages: ReadonlyArray<Record<string, unknown>>, desired: Array<{ id: string; text: string }>,
): Array<Record<string, unknown>> {
  if (messages.length === 0 || messages[0]!['role'] !== 'system') return [...messages]
  const out = [...messages]
  const lead = out[0]!
  const prev = lead['sections']
  const next: Record<string, string | null> = {}
  for (const s of desired) next[s.id] = s.text
  if (prev && typeof prev === 'object') {
    for (const k of Object.keys(prev as Record<string, unknown>)) { if (!(k in next)) next[k] = null }
  }
  out[0] = { ...lead, sections: next }
  for (let i = 1; i < out.length; i += 1) {
    const m = out[i]!
    if (m['role'] !== 'system' || m['sections'] === undefined) continue
    const { sections: _, ...rest } = m
    out[i] = rest
  }
  return out
}

export function withToolDeclarations(
  messages: ReadonlyArray<Record<string, unknown>>, declared: Set<string>, tools: ReturnType<typeof getCurrentTools>,
): Array<Record<string, unknown>> {
  const available = new Map(tools.map((t) => [t.name, t]))
  const added = [...declared].map((name) => {
    const tool = available.get(name)
    if (!tool) throw new HelmxError('unknown_tool', `before_turn selected unregistered tool: ${name}`, 500)
    return { ...tool } as Record<string, unknown>
  })
  if (messages.length === 0 || messages[0]!['role'] !== 'system') return [...messages]
  const out = [...messages]
  const lead = out[0]!
  const next: Record<string, unknown> = {
    ...lead,
    sections: lead['sections'] && typeof lead['sections'] === 'object' ? { ...(lead['sections'] as Record<string, unknown>) } : {},
    toolsAdded: added,
  }
  delete next['toolsRemoved']
  out[0] = next
  for (let i = 1; i < out.length; i += 1) {
    const m = out[i]!
    if (m['role'] !== 'system' || (m['toolsAdded'] === undefined && m['toolsRemoved'] === undefined)) continue
    const { toolsAdded: _a, toolsRemoved: _r, ...rest } = m
    out[i] = rest
  }
  return out
}
