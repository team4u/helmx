import { fromMarkdown } from 'mdast-util-from-markdown'
import type { DreamMemoryCommitPatch, MemorySnapshot } from './store.js'

type Restricted = (text: string) => boolean

function entries(markdown: string, restricted: Restricted) {
  const headings: Array<{ title: string; occurrence: number; scoped: boolean }> = []
  const counts = new Map<string, number>()
  const blocks = fromMarkdown(markdown).children.flatMap(node => node.type === 'list' ? node.children : [node])
  return blocks.map(block => {
    // The source span retains multi-line items, formatting and even duplicate link definitions.
    const text = markdown.slice(block.position!.start.offset, block.position!.end.offset)
    const scoped = restricted(text)
    if (block.type === 'heading') {
      headings.length = block.depth - 1
      const path = JSON.stringify([...headings, text])
      const occurrence = (counts.get(path) ?? 0) + 1
      counts.set(path, occurrence)
      headings.push({ title: text, occurrence, scoped })
    }
    return { text, key: JSON.stringify([...headings, text]), scoped: scoped || headings.some(h => h.scoped) }
  })
}

export function dreamScopeCheck(snapshot: MemorySnapshot, restricted: Restricted) {
  const original = new Map<string, ReturnType<typeof entries>>()
  // A rule can inherit scope solely from its heading. Copying it elsewhere must not make it public.
  const protectedText = new Set<string>()
  for (const { topic, content } of [{ topic: 'MEMORY.md', content: snapshot.memory }, ...snapshot.topics]) {
    if (!restricted(content)) continue
    const blocks = entries(content, restricted)
    original.set(topic, blocks)
    for (const block of blocks) if (block.scoped) protectedText.add(block.text)
  }
  const restrictedEntries = (blocks: ReturnType<typeof entries>) => blocks
    .filter(b => b.scoped || protectedText.has(b.text))
    .map(b => b.key).sort()

  const changedBody = (file: string, before = '', after = '') => {
    if (before === after) return false
    const previous = restrictedEntries(original.get(file) ?? entries(before, restricted))
    const current = restrictedEntries(entries(after, restricted))
    return previous.length !== current.length || previous.some((entry, i) => entry !== current[i])
  }
  // Only disclose the field, never the restricted text or a model-supplied topic name.
  return (patch: DreamMemoryCommitPatch): string | undefined => {
    if (changedBody('MEMORY.md', snapshot.memory, patch.memory)) return 'MEMORY.md'
    for (const [i, op] of (patch.topics ?? []).entries()) {
      const before = snapshot.topics.find(t => t.topic === op.topic)
      const after = op.op === 'upsert' ? op : undefined
      for (const field of ['topic', 'description'] as const) {
        const oldValue = before?.[field] ?? ''
        const newValue = after?.[field] ?? ''
        if (oldValue !== newValue && (restricted(oldValue) || restricted(newValue) || protectedText.has(newValue))) return `topics[${i}].${field}`
      }
      if (changedBody(op.topic, before?.content, after?.content)) return `topics[${i}].content`
    }
  }
}
