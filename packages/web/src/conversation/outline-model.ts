/**
 * Conversation outline pure-function layer (zero React/DOM deps).
 */
import type { ContextReference, ConversationEntry, InputOrigin } from '@helmx/protocol/browser'
import { extractMarkdownFrontmatter } from '@helmx/ui'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { extractAstHeadingsUpToH3 } from './markdown-model.js'
import {
  parseHelmxInputData,
  toolSummaryText,
  type AssistantTurn,
  type DividerItem,
  type HumanInputItem,
  type PluginCardItem,
  type TimelineItem,
  type ToolTrace,
} from './timeline-model.js'

export interface OutlineHumanNode {
  kind: 'human'
  key: string
  entryId: string
  turnIndex: number
  label: string
  fullText: string
  origin: InputOrigin
  createdAt?: number
  queuedMode?: 'steer' | 'followUp'
  attachmentCount: number
}

export type OutlineAssistantStatus = 'generating' | 'failed' | 'no-content'

export interface OutlineAssistantNode {
  kind: 'assistant'
  key: string
  entryId: string
  label: string
  fullText: string
  live: boolean
  status?: OutlineAssistantStatus
  createdAt?: number
  durationMs?: number
  parentHumanKey?: string
}

export interface OutlineHeadingNode {
  kind: 'heading'
  key: string
  entryId: string
  headingIndex: number
  level: 1 | 2 | 3
  text: string
  parentHumanKey?: string
}

export interface OutlineDividerNode {
  kind: 'divider'
  key: string
  entryId: string
  divider: 'reset' | 'compaction'
  label: string
}

export interface OutlineCardNode {
  kind: 'card'
  key: string
  entryId: string
  cardId?: string
  label: string
  searchText: string
  status?: 'running' | 'done' | 'error' | 'unknown'
  parentHumanKey?: string
}

export type OutlineNode =
  | OutlineHumanNode
  | OutlineAssistantNode
  | OutlineHeadingNode
  | OutlineCardNode
  | OutlineDividerNode

export interface ExtractedHeading {
  level: 1 | 2 | 3
  text: string
}

const OUTLINE_SUMMARY_MAX_CHARS = 72
const ASSISTANT_STATUS_KEY: Record<OutlineAssistantStatus, WebMessageKey> = {
  generating: 'conv.outline.assistantGenerating',
  failed: 'conv.turnFailed.label',
  'no-content': 'conv.outline.assistantNoContent',
}

const truncateLabel = (text: string, maxChars = OUTLINE_SUMMARY_MAX_CHARS): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`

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

interface ScannedOutlineHeading extends ExtractedHeading {
  line: number
  headingIndex: number
}

function scanAstHeadings(markdown: string, skipFrontmatter = false): ScannedOutlineHeading[] {
  if (typeof markdown !== 'string' || markdown === '') return []
  let source = markdown
  let lineOffset = 0
  if (skipFrontmatter) {
    const frontmatter = extractMarkdownFrontmatter(markdown)
    if (frontmatter !== null) {
      lineOffset = frontmatter.closeFenceLine + 1
      source = markdown.split(/\r?\n/).slice(lineOffset).join('\n')
    }
  }
  const out: ScannedOutlineHeading[] = []
  for (const item of extractAstHeadingsUpToH3(source)) {
    if (item.text !== '') {
      out.push({ level: item.level, text: truncateLabel(item.text), line: item.line + lineOffset, headingIndex: item.headingIndex })
    }
  }
  return out
}

export function buildMarkdownOutline(markdown: string): OutlineHeadingNode[] {
  return scanAstHeadings(markdown, true).map(({ level, text, headingIndex }) => ({
    kind: 'heading',
    key: `outline:markdown:${headingIndex}`,
    entryId: 'markdown-preview',
    headingIndex,
    level,
    text,
  }))
}

export const extractMarkdownHeadings = (markdown: string): ExtractedHeading[] =>
  scanAstHeadings(markdown, true).map(({ level, text }) => ({ level, text }))

export const extractMarkdownHeadingLines = (markdown: string): number[] =>
  scanAstHeadings(markdown, true).map((h) => h.line)

function buildHumanNode(item: HumanInputItem, turnIndex: number, tt: WebMessageTranslator): OutlineHumanNode {
  const attachmentCount = item.attachments?.length ?? 0
  return {
    kind: 'human',
    key: `outline:human:${item.key}`,
    entryId: item.entryId,
    turnIndex,
    label: summarizeOutlineText(item.text, attachmentCount, tt, item.references),
    fullText: item.text,
    origin: item.origin,
    ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
    ...(item.queuedMode !== undefined ? { queuedMode: item.queuedMode } : {}),
    attachmentCount,
  }
}

function buildDividerNode(item: DividerItem, tt: WebMessageTranslator): OutlineDividerNode {
  return {
    kind: 'divider',
    key: `outline:divider:${item.key}`,
    entryId: item.entryId,
    divider: item.divider,
    label: tt(item.divider === 'reset' ? 'conv.divider.reset' : item.pending === true ? 'conv.divider.compacting' : 'conv.divider.compacted'),
  }
}

function buildToolCardNode(
  turn: AssistantTurn,
  tool: ToolTrace,
  anchorId: string,
  parentHumanKey: string | undefined,
): OutlineCardNode {
  const summary = toolSummaryText(tool.toolName, tool.input)
  return {
    kind: 'card',
    key: `outline:card:${turn.key}:${tool.key}`,
    entryId: anchorId,
    cardId: tool.key,
    label: truncateLabel(summary !== '' ? `${tool.toolName}：${summary}` : tool.toolName),
    searchText: summary !== '' ? `${tool.toolName}\n${summary}` : tool.toolName,
    ...(tool.status !== 'unknown' ? { status: tool.status } : {}),
    ...(parentHumanKey !== undefined ? { parentHumanKey } : {}),
  }
}

export function summarizePluginCardEntry(entry: ConversationEntry, t: WebMessageTranslator): { label: string; searchText: string } {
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

function buildPluginCardNode(item: PluginCardItem, parentHumanKey: string | undefined, tt: WebMessageTranslator): OutlineCardNode {
  const primary = summarizePluginCardEntry(item.entry, tt)
  const searchText =
    item.entries && item.entries.length > 1
      ? item.entries.map((entry) => summarizePluginCardEntry(entry, tt).searchText).filter(Boolean).join('\n')
      : primary.searchText
  return {
    kind: 'card',
    key: `outline:card:${item.key}`,
    entryId: item.entryId,
    label: primary.label,
    searchText,
    ...(parentHumanKey !== undefined ? { parentHumanKey } : {}),
  }
}

function makeAssistantNode(
  turn: AssistantTurn,
  anchorId: string,
  label: string,
  fullText: string,
  parentHumanKey: string | undefined,
  status?: OutlineAssistantStatus,
): OutlineAssistantNode {
  const createdAt = turn.settledAt ?? turn.startedAt
  return {
    kind: 'assistant',
    key: `outline:assistant:${turn.key}`,
    entryId: anchorId,
    label,
    fullText,
    live: turn.live,
    ...(status !== undefined ? { status } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(!turn.live && turn.durationMs !== undefined && turn.durationMs > 0 ? { durationMs: turn.durationMs } : {}),
    ...(parentHumanKey !== undefined ? { parentHumanKey } : {}),
  }
}

export interface ExtractedTurnHeading {
  level: 1 | 2 | 3
  text: string
  headingIndex: number
}

function scanAssistantTurnTextHeadings(turn: AssistantTurn): {
  textSegments: Array<Extract<AssistantTurn['segments'][number], { kind: 'text' }>>
  scannedPerSegment: ScannedOutlineHeading[][]
  allHeadings: ScannedOutlineHeading[]
} {
  const textSegments = turn.segments.filter((seg): seg is Extract<typeof seg, { kind: 'text' }> => seg.kind === 'text')
  const scannedPerSegment: ScannedOutlineHeading[][] = textSegments.map(() => [])
  const allHeadings: ScannedOutlineHeading[] = []
  if (textSegments.length === 1) {
    const scanned = scanAstHeadings(textSegments[0]!.text)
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
    const scanned = scanAstHeadings(textSegments.map((seg) => seg.text).join('\n\n'))
    let segIdx = 0
    for (const heading of scanned) {
      while (segIdx + 1 < endLines.length && heading.line > endLines[segIdx]!) segIdx += 1
      scannedPerSegment[segIdx]!.push(heading)
    }
    allHeadings.push(...scanned)
  }
  return { textSegments, scannedPerSegment, allHeadings }
}

/** Extract all H1~H3 headings for an assistant turn in DOM headingIndex order. */
export function extractAssistantTurnHeadings(turn: AssistantTurn): ExtractedTurnHeading[] {
  return scanAssistantTurnTextHeadings(turn).allHeadings.map(({ level, text, headingIndex }) => ({
    level,
    text,
    headingIndex,
  }))
}

function appendAssistantNodes(
  turn: AssistantTurn,
  parentHumanKey: string | undefined,
  failed: boolean,
  out: OutlineNode[],
  tt: WebMessageTranslator,
): void {
  const anchorId = turn.entryIds[0] ?? turn.key
  const { textSegments, scannedPerSegment, allHeadings } = scanAssistantTurnTextHeadings(turn)
  const totalHeadings = allHeadings.length
  const hasText = textSegments.some((seg) => seg.text.trim() !== '')
  const fullMarkdown = hasText && totalHeadings === 0 ? textSegments.map((seg) => seg.text).join('\n\n') : ''

  let bodyEmitted = false
  let cardEmitted = false
  let textSegIndex = 0
  for (const seg of turn.segments) {
    if (seg.kind === 'text') {
      const segHeadings = scannedPerSegment[textSegIndex++] ?? []
      if (totalHeadings > 0) {
        for (const h of segHeadings) {
          out.push({
            kind: 'heading',
            key: `outline:heading:${turn.key}:${h.headingIndex}`,
            entryId: anchorId,
            headingIndex: h.headingIndex,
            level: h.level,
            text: h.text,
            ...(parentHumanKey !== undefined ? { parentHumanKey } : {}),
          })
        }
      } else if (hasText && !bodyEmitted) {
        bodyEmitted = true
        out.push(makeAssistantNode(turn, anchorId, summarizeOutlineText(fullMarkdown, 0, tt), fullMarkdown, parentHumanKey))
      }
    } else if (seg.kind === 'tool' && seg.tool.toolView !== undefined) {
      cardEmitted = true
      out.push(buildToolCardNode(turn, seg.tool, anchorId, parentHumanKey))
    }
  }
  if (!bodyEmitted && totalHeadings === 0 && !cardEmitted) {
    const status: OutlineAssistantStatus = turn.live ? 'generating' : failed ? 'failed' : 'no-content'
    out.push(makeAssistantNode(turn, anchorId, tt(ASSISTANT_STATUS_KEY[status]), '', parentHumanKey, status))
  }
}

export interface BuildConversationOutlineOptions {
  latestAssistantTurnFailed?: boolean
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
      if (items[i]!.kind === 'assistant') {
        lastAssistantIndex = i
        break
      }
    }
  }

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!
    if (item.kind === 'human') {
      const node = buildHumanNode(item, ++humanTurnCount, t)
      lastHumanKey = node.key
      nodes.push(node)
    } else if (item.kind === 'assistant') {
      appendAssistantNodes(item, lastHumanKey, index === lastAssistantIndex, nodes, t)
    } else if (item.kind === 'plugin-card') {
      nodes.push(buildPluginCardNode(item, lastHumanKey, t))
    } else if (item.kind === 'divider') {
      lastHumanKey = undefined
      nodes.push(buildDividerNode(item, t))
    }
  }
  return nodes
}

export const countOutlineTurns = (nodes: ReadonlyArray<OutlineNode>): number =>
  nodes.reduce((n, node) => n + (node.kind === 'human' ? 1 : 0), 0)

export const countTimelineHumanTurns = (items: ReadonlyArray<TimelineItem>): number =>
  items.reduce((n, item) => n + (item.kind === 'human' ? 1 : 0), 0)

export type OutlineFilterMode = 'dialogue' | 'questions' | 'all'

export interface FilterOutlineOptions {
  query?: string
  mode?: OutlineFilterMode
}

function matchesOutlineFilterMode(node: OutlineNode, mode: OutlineFilterMode): boolean {
  if (mode === 'all') return true
  if (mode === 'questions') return (node.kind === 'human' && node.origin === 'human') || node.kind === 'divider'
  return node.kind === 'human' ? node.origin === 'human' : node.kind === 'assistant' || node.kind === 'heading' || node.kind === 'divider'
}

function nodeMatchesQuery(node: OutlineNode, q: string): boolean {
  switch (node.kind) {
    case 'human':
      return node.label.toLowerCase().includes(q) || node.fullText.toLowerCase().includes(q) || `#${node.turnIndex}` === q
    case 'assistant':
      return node.label.toLowerCase().includes(q) || node.fullText.toLowerCase().includes(q)
    case 'heading':
      return node.text.toLowerCase().includes(q)
    case 'card':
      return node.label.toLowerCase().includes(q) || node.searchText.toLowerCase().includes(q)
    case 'divider':
      return node.label.toLowerCase().includes(q)
  }
}

export function filterOutlineNodes(nodes: ReadonlyArray<OutlineNode>, options: FilterOutlineOptions = {}): OutlineNode[] {
  const mode = options.mode ?? 'all'
  const base = mode === 'all' ? [...nodes] : nodes.filter((node) => matchesOutlineFilterMode(node, mode))
  const q = (options.query ?? '').trim().toLowerCase()
  if (q === '') return base

  const matchedKeys = new Set<string>()
  for (const node of base) {
    if (!nodeMatchesQuery(node, q)) continue
    matchedKeys.add(node.key)
    if (node.kind !== 'human' && node.kind !== 'divider' && node.parentHumanKey !== undefined) {
      matchedKeys.add(node.parentHumanKey)
    }
  }
  return base.filter((node) => matchedKeys.has(node.key))
}

export function resolveActiveOutlineEntryId(
  anchorOffsets: ReadonlyArray<{ entryId: string; top: number }>,
  thresholdPx = 96,
): string | undefined {
  if (anchorOffsets.length === 0) return undefined
  let active = anchorOffsets[0]!.entryId
  for (const item of anchorOffsets) {
    if (item.top <= thresholdPx) active = item.entryId
    else break
  }
  return active
}

export interface OutlineAnchor {
  entryId: string
  headingIndex?: number
  cardId?: string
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
