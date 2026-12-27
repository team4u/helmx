import { parseCanonicalId, type ConversationEntry } from '@helmx/protocol/browser'
import { buildActiveEntryIndex, resolveAssistantAnchorEntry } from './timeline-entries.js'

function element(node: Node) {
  return node instanceof Element ? node : node.parentElement
}

export function isProseSelection(range: Range): boolean {
  const controls = 'input, textarea, select, button, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="button"], [role="toolbar"]'
  return !element(range.startContainer)?.closest(controls) && !element(range.endContainer)?.closest(controls)
}

export function extractMessageSelection(container: HTMLElement, selection: Selection, range: Range, entries: readonly ConversationEntry[]) {
  if (!isProseSelection(range)) return null
  const body = element(range.startContainer)?.closest('.msg-human-pill:not(.msg-human-pill-queued) .msg-ai-body, .msg-ai-block > .msg-ai-body[data-answer-block]')
  if (!body?.contains(range.endContainer) || !container.contains(body)) return null
  const row = body.closest<HTMLElement>('[data-entry-id]')
  if (!row) return null
  const { entryId, entryIds, turnKey, turnLive } = row.dataset
  // A turn can start with tool calls and its DOM anchor can be a non-numeric steered fragment key.
  // A streaming answer may only have IDs for earlier tool calls. Cite the conversation until it settles.
  let id: number | undefined
  if (turnKey === undefined) id = parseCanonicalId(entryId)
  else if (!turnLive) {
    const ids = (entryIds ?? entryId ?? '').split(',').map(Number)
    id = resolveAssistantAnchorEntry(ids, buildActiveEntryIndex(entries))?.id
  }
  const isSplit = container.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel') === 'split'
  const author = turnKey !== undefined ? 'assistant' as const : row.dataset.origin === 'human' ? 'user' as const : undefined
  return { text: selection.toString(), data: { entryId: id, isSplit, author } }
}
