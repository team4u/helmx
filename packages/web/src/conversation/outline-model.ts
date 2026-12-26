/** Conversation outline pure-function layer (zero React/DOM deps). */
import type { ContextReference, InputOrigin, TimelineRendererProps } from '@helmx/protocol/browser'
import { extractMarkdownFrontmatter, getOutlineHeadingParents } from '@helmx/ui'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { extractAstHeadings, type AstHeadingInfo } from './markdown-model.js'
import {
  parseHelmxInputData,
  toolRowView,
  toolSummaryText,
  type AssistantSegment,
  type AssistantTurn,
  type DividerItem,
  type HumanInputItem,
  type PluginCardItem,
  type TimelineItem,
  type ToolTrace,
} from './timeline-model.js'
import { timelineAnchorId } from './timeline-containment-model.js'
import { presentAssistantTurn } from './tool-execution-model.js'

export interface OutlineHumanNode {
  kind: 'human'; key: string; entryId: string; turnIndex: number; label: string; fullText: string
  origin: InputOrigin; createdAt?: number; queuedMode?: 'steer' | 'followUp'; attachmentCount: number
}
export type OutlineAssistantStatus = 'generating' | 'failed' | 'no-content'
export interface OutlineAssistantNode {
  kind: 'assistant'; key: string; entryId: string; label: string; fullText: string; live: boolean
  status?: OutlineAssistantStatus; createdAt?: number; durationMs?: number; parentHumanKey?: string
}
export interface OutlineHeadingNode {
  kind: 'heading'; key: string; entryId: string; headingIndex: number; level: number; text: string; parentHeadingKey?: string; parentHumanKey?: string
}
export interface MarkdownOutlineHeadingNode extends OutlineHeadingNode { line: number }
export interface OutlineDividerNode {
  kind: 'divider'; key: string; entryId: string; divider: 'reset' | 'compaction'; label: string
}
export interface OutlineCardNode {
  kind: 'card'; key: string; entryId: string; cardId?: string; label: string; searchText: string
  status?: 'running' | 'done' | 'error' | 'unknown'; parentHeadingKey?: string; parentHumanKey?: string
}
export type OutlineNode = OutlineHumanNode | OutlineAssistantNode | OutlineHeadingNode | OutlineCardNode | OutlineDividerNode
export interface OutlineAnchor { entryId: string; headingIndex?: number; cardId?: string }
export interface BuildConversationOutlineOptions { latestAssistantTurnFailed?: boolean }
export type OutlineFilterMode = 'dialogue' | 'questions' | 'all'
export interface FilterOutlineOptions { query?: string; mode?: OutlineFilterMode }

const ASSISTANT_STATUS_KEY: Record<OutlineAssistantStatus, WebMessageKey> = {
  generating: 'status.generating',
  failed: 'conv.turnFailed.label',
  'no-content': 'conv.outline.assistantNoContent',
}
const truncateLabel = (text: string, maxChars = 72): string => (text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`)

export function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function summarizeOutlineText(
  text: string,
  attachmentCount: number,
  t: WebMessageTranslator,
  references?: ReadonlyArray<Pick<ContextReference, 'label'>>,
): string {
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripInlineMarkdown(rawLine.replace(/^#{1,6}\s+/, '').replace(/^>\s*/, '').replace(/^[-*+]\s+/, ''))
    if (cleaned !== '') return truncateLabel(cleaned)
  }
  if (references && references.length > 0) {
    const refSummary = references.map((ref) => ref.label.trim()).filter(Boolean).join(' · ')
    if (refSummary !== '') return truncateLabel(refSummary)
  }
  return attachmentCount > 0 ? t('conv.outline.attachmentLabel', { count: attachmentCount }) : t('conv.outline.emptyMessage')
}

interface ScannedHeading extends AstHeadingInfo { parentHeadingIndex?: number }

function layoutHeadings(headings: readonly AstHeadingInfo[]): ScannedHeading[] {
  return getOutlineHeadingParents(headings.filter(({ text }) => text !== '')).map(({ heading, parent }) => ({
    ...heading, text: truncateLabel(heading.text), parentHeadingIndex: parent?.headingIndex,
  }))
}

export function buildMarkdownOutline(markdown: string): MarkdownOutlineHeadingNode[] {
  const frontmatter = extractMarkdownFrontmatter(markdown)
  return layoutHeadings(extractAstHeadings(frontmatter?.body ?? markdown)).map(({ parentHeadingIndex, ...heading }) => ({
    ...heading,
    kind: 'heading',
    key: `outline:markdown:${heading.headingIndex}`,
    entryId: 'markdown-preview',
    parentHeadingKey: parentHeadingIndex === undefined ? undefined : `outline:markdown:${parentHeadingIndex}`,
    line: heading.line + (frontmatter?.bodyLineOffset ?? 0),
  }))
}

function scanConversationHeadings(markdown: string): ScannedHeading[] {
  // Timeline jumps index the rendered H1–H3 headings within the reply.
  const headings = extractAstHeadings(markdown).filter(({ level }) => level <= 3)
  return layoutHeadings(headings.map((heading, headingIndex) => ({ ...heading, headingIndex })))
}

export function summarizePluginCardEntry(entry: TimelineRendererProps['entry'], t: WebMessageTranslator): { label: string; searchText: string } {
  if (entry.kind === 'helmx.input') {
    const data = parseHelmxInputData(entry.data)
    if (data !== undefined && (data.text.trim() !== '' || (data.references?.length ?? 0) > 0)) {
      return {
        label: summarizeOutlineText(data.text, data.attachments?.length ?? 0, t, data.references),
        searchText: data.text !== '' ? data.text : (data.references ?? []).map((r) => r.label).join(' '),
      }
    }
  }
  return { label: entry.kind, searchText: entry.kind }
}

function scanAssistantTurnTextHeadings(segments: readonly AssistantSegment[]) {
  const textSegments = segments.filter((seg): seg is Extract<typeof seg, { kind: 'text' }> => seg.kind === 'text')
  const scannedPerSegment: ScannedHeading[][] = textSegments.map(() => [])
  const allHeadings: ScannedHeading[] = []
  if (textSegments.length === 1) {
    const scanned = scanConversationHeadings(textSegments[0]!.text)
    scannedPerSegment[0] = scanned
    allHeadings.push(...scanned)
  } else if (textSegments.length > 1) {
    const endLines: number[] = []
    let cursorLine = 1
    for (const seg of textSegments) {
      const lineCount = seg.text.split(/\r?\n/).length
      endLines.push(cursorLine + lineCount - 1)
      cursorLine += lineCount + 1
    }
    const scanned = scanConversationHeadings(textSegments.map((seg) => seg.text).join('\n\n'))
    let segIdx = 0
    for (const heading of scanned) {
      while (segIdx + 1 < endLines.length && heading.line > endLines[segIdx]!) segIdx += 1
      scannedPerSegment[segIdx]!.push(heading)
    }
    allHeadings.push(...scanned)
  }
  return { textSegments, scannedPerSegment, allHeadings }
}

function makeAssistantNode(
  turn: AssistantTurn, anchorId: string, label: string, fullText: string, parentHumanKey: string | undefined, status?: OutlineAssistantStatus,
): OutlineAssistantNode {
  const createdAt = turn.settledAt ?? turn.startedAt
  return {
    kind: 'assistant', key: `outline:assistant:${turn.key}`, entryId: anchorId, label, fullText, live: turn.live,
    ...(status !== undefined ? { status } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(!turn.live && turn.durationMs !== undefined && turn.durationMs > 0 ? { durationMs: turn.durationMs } : {}),
    ...(parentHumanKey !== undefined ? { parentHumanKey } : {}),
  }
}

function appendAssistantNodes(
  turn: AssistantTurn, parentHumanKey: string | undefined, failed: boolean, out: OutlineNode[], tt: WebMessageTranslator,
): void {
  const anchorId = timelineAnchorId(turn)
  const { processBlocks, visibleBlocks } = presentAssistantTurn(turn)
  // A batch has one outline anchor per tool, in rendered order.
  const segments = [...processBlocks, ...visibleBlocks].flatMap<AssistantSegment>(block => block.kind === 'tool-batch'
    ? block.tools.map(tool => ({ kind: 'tool' as const, key: tool.key, tool }))
    : [block])
  const { textSegments, scannedPerSegment, allHeadings } = scanAssistantTurnTextHeadings(segments)
  const totalHeadings = allHeadings.length
  const hasText = textSegments.some((seg) => seg.text.trim() !== '')
  const fullMarkdown = hasText && totalHeadings === 0 ? textSegments.map((seg) => seg.text).join('\n\n') : ''

  let bodyEmitted = false, cardEmitted = false, textSegIndex = 0
  let lastHeadingKey: string | undefined
  for (const seg of segments) {
    if (seg.kind === 'text') {
      const segHeadings = scannedPerSegment[textSegIndex++] ?? []
      if (totalHeadings > 0) {
        for (const h of segHeadings) {
          lastHeadingKey = `outline:heading:${turn.key}:${h.headingIndex}`
          out.push({
            kind: 'heading', key: lastHeadingKey, entryId: anchorId,
            headingIndex: h.headingIndex, level: h.level, text: h.text,
            parentHeadingKey: h.parentHeadingIndex === undefined ? undefined : `outline:heading:${turn.key}:${h.parentHeadingIndex}`,
            ...(parentHumanKey !== undefined ? { parentHumanKey } : {}),
          })
        }
      } else if (hasText && !bodyEmitted) {
        bodyEmitted = true
        out.push(makeAssistantNode(turn, anchorId, summarizeOutlineText(fullMarkdown, 0, tt), fullMarkdown, parentHumanKey))
      }
    } else if (seg.kind === 'tool' && toolRowView(seg.tool) !== undefined) {
      cardEmitted = true
      const tool: ToolTrace = seg.tool
      const summary = toolSummaryText(tool.toolName, tool.input)
      out.push({
        kind: 'card', key: `outline:card:${turn.key}:${tool.key}`, entryId: anchorId, cardId: tool.key,
        label: truncateLabel(summary !== '' ? `${tool.toolName}：${summary}` : tool.toolName),
        searchText: summary !== '' ? `${tool.toolName}\n${summary}` : tool.toolName,
        parentHeadingKey: lastHeadingKey,
        ...(tool.status !== 'unknown' ? { status: tool.status } : {}),
        ...(parentHumanKey !== undefined ? { parentHumanKey } : {}),
      })
    }
  }
  if (!bodyEmitted && totalHeadings === 0 && !cardEmitted) {
    const status: OutlineAssistantStatus = turn.live ? 'generating' : failed ? 'failed' : 'no-content'
    out.push(makeAssistantNode(turn, anchorId, tt(ASSISTANT_STATUS_KEY[status]), '', parentHumanKey, status))
  }
}

export function buildConversationOutline(
  items: ReadonlyArray<TimelineItem>,
  options: BuildConversationOutlineOptions = {},
  t: WebMessageTranslator,
): OutlineNode[] {
  const nodes: OutlineNode[] = []
  let humanTurnCount = 0
  let lastHumanKey: string | undefined
  let lastAssistantIndex = -1
  if (options.latestAssistantTurnFailed === true) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.kind === 'assistant') { lastAssistantIndex = i; break }
    }
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.kind === 'human') {
      const h: HumanInputItem = item
      const attachmentCount = h.attachments?.length ?? 0
      const node: OutlineHumanNode = {
        kind: 'human', key: `outline:human:${h.key}`, entryId: String(h.entryId ?? h.key), turnIndex: ++humanTurnCount,
        label: summarizeOutlineText(h.text, attachmentCount, t, h.references), fullText: h.text, origin: h.origin,
        ...(h.createdAt !== undefined ? { createdAt: h.createdAt } : {}),
        ...(h.queuedMode !== undefined ? { queuedMode: h.queuedMode } : {}),
        attachmentCount,
      }
      lastHumanKey = node.key
      nodes.push(node)
    } else if (item.kind === 'assistant') {
      appendAssistantNodes(item, lastHumanKey, i === lastAssistantIndex, nodes, t)
    } else if (item.kind === 'plugin-card') {
      const p: PluginCardItem = item
      const primary = summarizePluginCardEntry(p.entry, t)
      const searchText = p.entries && p.entries.length > 1
        ? p.entries.map((entry) => summarizePluginCardEntry(entry, t).searchText).filter(Boolean).join('\n')
        : primary.searchText
      nodes.push({
        kind: 'card', key: `outline:card:${p.key}`, entryId: String(p.entryId ?? p.key), label: primary.label, searchText,
        ...(lastHumanKey !== undefined ? { parentHumanKey: lastHumanKey } : {}),
      })
    } else if (item.kind === 'divider') {
      const d: DividerItem = item
      lastHumanKey = undefined
      nodes.push({
        kind: 'divider', key: `outline:divider:${d.key}`, entryId: String(d.entryId ?? d.key), divider: d.divider,
        label: t(d.divider === 'reset' ? 'conv.context.resetDone' : d.pending === true ? 'conv.divider.compacting' : 'conv.divider.compacted'),
      })
    }
  }
  return nodes
}

export const countOutlineTurns = (nodes: ReadonlyArray<OutlineNode>): number =>
  nodes.reduce((n, node) => n + (node.kind === 'human' ? 1 : 0), 0)

function matchesMode(node: OutlineNode, mode: OutlineFilterMode): boolean {
  if (mode === 'all') return true
  if (mode === 'questions') return (node.kind === 'human' && node.origin === 'human') || node.kind === 'divider'
  return node.kind === 'human' ? node.origin === 'human' : node.kind === 'assistant' || node.kind === 'heading' || node.kind === 'divider'
}

export function outlineNodeMatchesQuery(node: OutlineNode, q: string): boolean {
  if (node.kind === 'heading') return node.text.toLowerCase().includes(q)
  if (node.kind === 'divider') return node.label.toLowerCase().includes(q)
  if (node.kind === 'card') return node.label.toLowerCase().includes(q) || node.searchText.toLowerCase().includes(q)
  if (node.kind === 'human' && `#${node.turnIndex}` === q) return true
  return node.label.toLowerCase().includes(q) || node.fullText.toLowerCase().includes(q)
}

export function filterOutlineNodes(nodes: ReadonlyArray<OutlineNode>, options: FilterOutlineOptions = {}): OutlineNode[] {
  const mode = options.mode ?? 'all'
  const base = mode === 'all' ? [...nodes] : nodes.filter((node) => matchesMode(node, mode))
  const q = (options.query ?? '').trim().toLowerCase()
  if (q === '') return base
  const matchedKeys = new Set<string>()
  for (const node of base) {
    if (!outlineNodeMatchesQuery(node, q)) continue
    matchedKeys.add(node.key)
    if (node.kind !== 'human' && node.kind !== 'divider' && node.parentHumanKey !== undefined) matchedKeys.add(node.parentHumanKey)
  }
  return base.filter((node) => matchedKeys.has(node.key))
}

export function sameOutlineAnchor(a: OutlineAnchor | undefined, b: OutlineAnchor | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.entryId === b.entryId && a.headingIndex === b.headingIndex && a.cardId === b.cardId)
}

export function resolveOutlineNodeKey(nodes: ReadonlyArray<OutlineNode>, anchor: OutlineAnchor): string | undefined {
  if (anchor.headingIndex !== undefined) {
    const heading = nodes.find((n): n is OutlineHeadingNode => n.kind === 'heading' && n.entryId === anchor.entryId && n.headingIndex === anchor.headingIndex)
    if (heading !== undefined) return heading.key
  } else if (anchor.cardId !== undefined) {
    const card = nodes.find((n): n is OutlineCardNode => n.kind === 'card' && n.entryId === anchor.entryId && n.cardId === anchor.cardId)
    if (card !== undefined) return card.key
  }
  return nodes.find((node) => node.entryId === anchor.entryId)?.key
}
