/** Conversation outline pure-function layer (zero React/DOM deps). */
import { agentInputSummary } from '@helmx/protocol/browser'
import type { ConversationDetail, ConversationEntry, HelmxLocale, ContextReference, InputOrigin, TimelineRendererProps } from '@helmx/protocol/browser'
import { extractMarkdownFrontmatter, getOutlineHeadingParents } from '@helmx/ui'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { extractAstHeadings, type AstHeadingInfo } from './markdown-model.js'
import { inputItem, parseHelmxInputData } from './timeline-input.js'
import type { AssistantTurn, DividerItem, PluginCardItem, TimelineItem, ToolTrace } from './timeline-model.js'
import { resolveAssistantAnchorEntry, timelineAnchorId, timelineEntryIds } from './timeline-entries.js'
import { formatAskUserInlineSummary, parseAskUserToolMeta } from './tool-body-model.js'
import { toolLinePresentation } from './tool-line.js'
import { isProcessStep, presentAssistantTurn } from './turn-presentation.js'

export interface OutlineHumanNode {
  kind: 'human'; key: string; entryId: string; turnIndex: number; label: string; fullText: string
  replySource?: ConversationEntry['replySource']
  answer?: OutlineAssistantNode; hasChildren?: boolean; hasExtras?: boolean; matchEntryId?: string
  origin: InputOrigin; createdAt?: number; queuedMode?: 'steer' | 'followUp'; attachmentCount: number
}
export type OutlineAssistantStatus = 'generating' | 'failed' | 'no-content'
export interface OutlineAssistantNode {
  kind: 'assistant'; key: string; entryId: string; label: string; fullText: string; live: boolean
  processEntryId?: number; processBlock?: number; status?: OutlineAssistantStatus; createdAt?: number; durationMs?: number; parentHumanKey?: string
}
export interface OutlineHeadingNode {
  kind: 'heading'; key: string; entryId: string; headingIndex: number; level: number; text: string
  processBlock?: number; searchText?: string; parentHeadingKey?: string; parentHumanKey?: string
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
// Reply headings span answer cards. Each progress update has its own Markdown body.
export interface OutlineAnchor { entryId: string; processEntryId?: number; headingIndex?: number; processBlock?: number; cardId?: string }
export interface BuildConversationOutlineOptions { presentationFor?: typeof presentAssistantTurn; latestAssistantTurnFailed?: boolean; locale?: HelmxLocale }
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

function layoutHeadings<T extends AstHeadingInfo>(headings: readonly T[]): (T & ScannedHeading)[] {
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

// MarkdownView parses each block independently. Only the heading hierarchy spans blocks.
function scanConversationHeadings(blocks: readonly { text: string }[]) {
  const lines: string[] = []
  const titles = blocks.flatMap(block => {
    const offset = lines.length
    for (const line of block.text.split('\n')) lines.push(line)
    return extractAstHeadings(block.text).filter(h => h.level <= 3).map(h => ({ ...h, block, start: offset + h.line - 1 }))
  })
  return layoutHeadings(titles.map((h, headingIndex) => ({
    ...h, headingIndex, searchText: lines.slice(headingIndex ? h.start : 0, titles[headingIndex + 1]?.start).join('\n'),
  })))
}

export function summarizePluginCardEntry(entry: TimelineRendererProps['entry'], t: WebMessageTranslator): { label: string; searchText: string } {
  if (entry.kind === 'helmx.input') {
    const data = parseHelmxInputData(entry.data)
    if (data !== undefined && (data.text.trim() !== '' || (data.references?.length ?? 0) > 0)) {
      return {
        label: summarizeOutlineText(agentInputSummary(data) ?? data.text, data.attachments?.length ?? 0, t, data.references),
        searchText: data.text !== '' ? data.text : (data.references ?? []).map((r) => r.label).join(' '),
      }
    }
  }
  return { label: entry.kind, searchText: entry.kind }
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
  turn: AssistantTurn, parentHumanKey: string | undefined, failed: boolean, out: OutlineNode[], tt: WebMessageTranslator, options: BuildConversationOutlineOptions,
): void {
  const anchorId = timelineAnchorId(turn)
  const { presentationFor = presentAssistantTurn, locale = 'en' } = options
  const { process, answer, copyText: markdown } = presentationFor(turn)
  const parent = parentHumanKey === undefined ? {} : { parentHumanKey }
  const appendCard = (tool: ToolTrace, parentHeadingKey?: string) => {
    const line = toolLinePresentation(tool, locale)
    const ask = tool.toolName === 'ask_user'
    const title = ask ? tt('conv.ask.questionRowTitle') : line.title
    const summary = ask ? formatAskUserInlineSummary(parseAskUserToolMeta(tool.presentationMeta), line.summary)
      : line.summary
    out.push({
      kind: 'card', key: `outline:card:${turn.key}:${tool.key}`, entryId: anchorId, cardId: tool.key,
      label: truncateLabel(summary ? `${title}：${summary}` : title),
      searchText: summary ? `${title}\n${summary}` : title,
      parentHeadingKey, ...parent,
      ...(tool.status !== 'unknown' ? { status: tool.status } : {}),
    })
  }

  // TurnProcess renders each text record independently, even when its container is hidden.
  const lastRange = process.findLast(block => block.kind === 'range')
  if (lastRange) {
    const label = tt('conv.turn.process')
    out.push({ kind: 'assistant', key: `outline:process:${turn.key}`, entryId: String(lastRange.fromEntryId),
      processEntryId: lastRange.throughEntryId, ...parent, label, fullText: label, live: false })
  }
  let processBlock = 0
  for (const block of process) {
    if (block.kind === 'tool' && !isProcessStep(block)) appendCard(block.tool)
    if (block.kind !== 'text') continue
    const key = `outline:process:${turn.key}:${block.key}`
    const titles = scanConversationHeadings([block])
    if (!titles.length) {
      out.push({
        kind: 'assistant', key, entryId: anchorId, processBlock, ...parent,
        label: summarizeOutlineText(block.text, 0, tt), fullText: block.text, live: false,
      })
    } else {
      titles.forEach(h => {
        out.push({
          kind: 'heading', key: `${key}:${h.headingIndex}`, entryId: anchorId, processBlock, ...parent,
          headingIndex: h.headingIndex, level: h.level, text: h.text,
          searchText: h.searchText,
          parentHeadingKey: h.parentHeadingIndex === undefined ? undefined : `${key}:${h.parentHeadingIndex}`,
        })
      })
    }
    processBlock++
  }

  const textBlocks = answer.filter(block => block.kind === 'text')
  const headings = scanConversationHeadings(textBlocks)
  const headingKey = (index: number) => `outline:heading:${turn.key}:${index}`
  const start = out.length
  let next = 0, lastHeadingKey: string | undefined
  const summary = headings.length ? undefined : textBlocks[0]
  for (const block of answer) {
    if (block.kind === 'tool') appendCard(block.tool, lastHeadingKey)
    if (block === summary) out.push(makeAssistantNode(turn, anchorId, summarizeOutlineText(markdown, 0, tt), markdown, parentHumanKey))
    while (headings[next]?.block === block) {
      const h = headings[next++]!
      lastHeadingKey = headingKey(h.headingIndex)
      out.push({
        kind: 'heading', key: lastHeadingKey, entryId: anchorId, ...parent,
        headingIndex: h.headingIndex, level: h.level, text: h.text,
        searchText: h.searchText,
        parentHeadingKey: h.parentHeadingIndex === undefined ? undefined : headingKey(h.parentHeadingIndex),
      })
    }
  }
  if (out.length === start) {
    const status: OutlineAssistantStatus = turn.live ? 'generating' : failed ? 'failed' : 'no-content'
    out.push(makeAssistantNode(turn, anchorId, tt(ASSISTANT_STATUS_KEY[status]), '', parentHumanKey, status))
  }
}

function outlineRoot(item: TimelineItem, turnIndex: number, t: WebMessageTranslator): OutlineHumanNode | undefined {
  if (item.kind === 'human') {
    const attachmentCount = item.attachments?.length ?? 0
    return {
      kind: 'human', key: `outline:human:${item.key}`, entryId: timelineAnchorId(item), turnIndex,
      label: summarizeOutlineText(agentInputSummary(item) ?? item.text, attachmentCount, t, item.references), fullText: item.text, origin: item.origin,
      createdAt: item.createdAt, queuedMode: item.queuedMode, attachmentCount,
    }
  }
  if (item.kind !== 'assistant' || !item.replySource) return
  const { replySource } = item
  const entryId = timelineAnchorId(item)
  return {
    kind: 'human', key: `outline:turn:${entryId}`, entryId, turnIndex, origin: 'agent', replySource,
    label: replySource.label, fullText: replySource.label, createdAt: item.startedAt, attachmentCount: 0,
  }
}

export function buildConversationOutline(
  items: ReadonlyArray<TimelineItem>,
  options: BuildConversationOutlineOptions = {},
  t: WebMessageTranslator,
): OutlineNode[] {
  const nodes: OutlineNode[] = []
  let turnIndex = 0
  let rootKey: string | undefined
  const lastAssistantIndex = options.latestAssistantTurnFailed ? items.findLastIndex(item => item.kind === 'assistant') : -1
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const root = outlineRoot(item, turnIndex + 1, t)
    if (root) {
      turnIndex++
      rootKey = root.key
      nodes.push(root)
    }
    if (item.kind === 'assistant') {
      appendAssistantNodes(item, rootKey, i === lastAssistantIndex, nodes, t, options)
      if (item.replySource) rootKey = undefined
    } else if (item.kind === 'plugin-card') {
      const p: PluginCardItem = item
      const primary = summarizePluginCardEntry(p.entry, t)
      const searchText = p.entries && p.entries.length > 1
        ? p.entries.map((entry) => summarizePluginCardEntry(entry, t).searchText).filter(Boolean).join('\n')
        : primary.searchText
      nodes.push({
        kind: 'card', key: `outline:card:${p.key}`, entryId: timelineAnchorId(p), label: primary.label, searchText,
        ...(rootKey !== undefined ? { parentHumanKey: rootKey } : {}),
      })
    } else if (item.kind === 'divider') {
      const d: DividerItem = item
      rootKey = undefined
      nodes.push({
        kind: 'divider', key: `outline:divider:${d.key}`, entryId: timelineAnchorId(d), divider: d.divider,
        label: t(d.divider === 'reset' ? 'conv.context.resetDone' : d.pending === true ? 'conv.divider.compacting' : 'conv.divider.compacted'),
      })
    }
  }
  return nodes
}

export const countOutlineTurns = (nodes: ReadonlyArray<OutlineNode>): number =>
  nodes.reduce((n, node) => n + (node.kind === 'human' ? 1 : 0), 0)

export function isProcessText(node: OutlineNode): node is (OutlineAssistantNode | OutlineHeadingNode) & { processBlock: number } {
  return (node.kind === 'heading' || node.kind === 'assistant') && node.processBlock !== undefined
}

export function outlineNodeMatchesQuery(node: OutlineNode, q: string): boolean {
  if (node.kind === 'heading') return node.text.toLowerCase().includes(q) || node.searchText?.toLowerCase().includes(q) === true
  if (node.kind === 'divider') return node.label.toLowerCase().includes(q)
  if (node.kind === 'card') return node.label.toLowerCase().includes(q) || node.searchText.toLowerCase().includes(q)
  if (node.kind === 'human' && `#${node.turnIndex}` === q) return true
  return node.label.toLowerCase().includes(q) || node.fullText.toLowerCase().includes(q)
}

export function outlineModeNodes(nodes: ReadonlyArray<OutlineNode>, mode: OutlineFilterMode, searching: boolean): OutlineNode[] {
  if (mode === 'all') return [...nodes]
  return nodes.filter(node => {
    if (node.kind === 'human') return node.origin === 'human' || (mode === 'dialogue' && (node.replySource !== undefined || node.hasChildren !== undefined))
    if (node.kind === 'divider') return true
    return mode === 'dialogue' && node.kind !== 'card' && (searching || !isProcessText(node))
  })
}

export function filterOutlineNodes(nodes: ReadonlyArray<OutlineNode>, options: FilterOutlineOptions = {}): OutlineNode[] {
  const q = (options.query ?? '').trim().toLowerCase()
  const base = outlineModeNodes(nodes, options.mode ?? 'all', q !== '')
  if (q === '') return base
  const matchedKeys = new Set<string>()
  for (const node of base) {
    if (!outlineNodeMatchesQuery(node, q)) continue
    matchedKeys.add(node.key)
    if (node.kind !== 'human' && node.kind !== 'divider' && node.parentHumanKey !== undefined) matchedKeys.add(node.parentHumanKey)
  }
  return base.filter((node) => matchedKeys.has(node.key))
}

export function outlineNodeAnchor(node: OutlineNode): OutlineAnchor {
  const { entryId } = node
  if (node.kind === 'assistant' && node.processEntryId) return { entryId, processEntryId: node.processEntryId }
  if (node.kind === 'card' && node.cardId !== undefined) return { entryId, cardId: node.cardId }
  const index = node.kind === 'heading' ? node.headingIndex : undefined
  if (isProcessText(node)) {
    return { entryId, processBlock: node.processBlock, headingIndex: index }
  }
  return index === undefined ? { entryId } : { entryId, headingIndex: index }
}

export function sameOutlineAnchor(a: OutlineAnchor | undefined, b: OutlineAnchor | undefined): boolean {
  if (!a || !b) return a === b
  return a.entryId === b.entryId && a.processEntryId === b.processEntryId && a.headingIndex === b.headingIndex && a.processBlock === b.processBlock && a.cardId === b.cardId
}

export function resolveOutlineNodeKey(nodes: ReadonlyArray<OutlineNode>, anchor: OutlineAnchor): string | undefined {
  const turn = nodes.filter(node => node.entryId === anchor.entryId)
  if (anchor.processEntryId !== undefined || anchor.headingIndex !== undefined || anchor.cardId !== undefined || anchor.processBlock !== undefined) {
    const exact = turn.find(node => sameOutlineAnchor(outlineNodeAnchor(node), anchor))
    if (exact) return exact.key
  }
  return (turn.find(node => node.kind !== 'card' && !isProcessText(node)) ?? turn.find(node => node.kind === 'card'))?.key
}

export function outlinePageNode(row: NonNullable<ConversationDetail['outline']>[number], t: WebMessageTranslator): OutlineHumanNode {
  const key = `outline:turn:${row.entryId}`
  return {
    kind: 'human', key, entryId: String(row.entryId), turnIndex: row.turnIndex, origin: row.origin,
    replySource: row.replySource, label: row.replySource?.label ?? summarizeOutlineText(row.question, 0, t),
    fullText: row.question, createdAt: row.createdAt,
    attachmentCount: 0, hasChildren: row.hasChildren,
    matchEntryId: row.matchEntryId === undefined ? undefined : String(row.matchEntryId),
    answer: !row.answer || !row.answerEntryId ? undefined : {
      kind: 'assistant', key: `${key}:answer`, entryId: String(row.answerEntryId), parentHumanKey: key,
      label: stripInlineMarkdown(row.answer), fullText: row.answer, live: false,
    },
  }
}

function firstSentence(markdown: string, t: WebMessageTranslator): string {
  const line = summarizeOutlineText(markdown, 0, t)
  return line.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/u)?.[0] ?? line
}

/** Index visible turns without parsing their Markdown trees or reading any hidden steps. */
export function indexOutlineTurns(
  items: readonly TimelineItem[], entries: readonly ConversationEntry[], options: BuildConversationOutlineOptions, t: WebMessageTranslator,
) {
  const roots: OutlineNode[] = []
  const turns = new Map<string, TimelineItem[]>()
  const owner = new Map<string, string>()
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const { presentationFor = presentAssistantTurn } = options
  let root: OutlineHumanNode | undefined
  let turnIndex = 0
  const lastAssistant = options.latestAssistantTurnFailed ? items.findLast(item => item.kind === 'assistant') : undefined
  for (const item of items) {
    const anchor = timelineAnchorId(item)
    const ids = timelineEntryIds(item)
    const group = ids.length ? byId.get(ids[0]!)?.readingTurnId : undefined
    if ((item.kind === 'divider' && !group) || (group !== undefined && String(group) !== root?.entryId)) root = undefined
    const input = item.kind === 'plugin-card' && group === item.entryId && group !== undefined && item.entry.kind === 'helmx.input'
      ? parseHelmxInputData(item.entry.data) : undefined
    const question = item.kind === 'plugin-card' && input ? inputItem(item.entry, input, undefined) : item
    const nextRoot = !root || group === undefined ? outlineRoot(question, turnIndex + 1, t) : undefined
    if (nextRoot) {
      turnIndex++
      root = nextRoot
      root.hasChildren = false
      roots.push(root)
      turns.set(root.entryId, [])
    }
    if (!root) {
      roots.push(...buildConversationOutline([item], { ...options, latestAssistantTurnFailed: item === lastAssistant }, t))
      continue
    }
    turns.get(root.entryId)!.push(item)
    owner.set(anchor, root.entryId)
    for (const id of ids) owner.set(String(id), root.entryId)
    if (item.kind !== 'assistant') {
      if (anchor !== root.entryId) root.hasExtras = true
      continue
    }
    const { answer, copyText, process } = presentationFor(item)
    if (copyText) {
      const response = answer.findLast(block => block.kind === 'text')?.response
      const first = answer.find(block => block.kind === 'text' && block.response === response)
      const answerId = resolveAssistantAnchorEntry(ids, byId)?.id
      root.answer = makeAssistantNode(item, answerId ? String(answerId) : anchor,
        firstSentence(first?.kind === 'text' ? first.text : copyText, t), copyText, root.key)
    } else if (!root.answer && (item.live || item === lastAssistant)) {
      const status = item.live ? 'generating' : 'failed'
      root.answer = makeAssistantNode(item, anchor, t(ASSISTANT_STATUS_KEY[status]), '', root.key, status)
    }
    root.hasExtras ||= answer.some(block => block.kind === 'tool') ||
      process.some(block => block.kind === 'text' || (block.kind === 'tool' && !isProcessStep(block)))
    root.hasChildren ||= process.some(block => block.kind === 'range') || /^(?:[ \t>]*#{1,3}\s|[ \t>]*(?:=+|-+)\s*$)/m.test(copyText)
    if (item.replySource) root = undefined
  }
  return { roots, turns, owner, sparse: entries.some(e => e.kind === 'helmx.process' || e.process) }
}

/** A fetched turn has its own timeline keys. Attach its children to the summary row shown in this page. */
export function outlineBranch(nodes: readonly OutlineNode[], root: OutlineHumanNode): OutlineNode[] {
  const children: OutlineNode[] = []
  for (const node of nodes) {
    if (node.kind === 'human' || node.kind === 'divider') continue
    if (node.kind === 'assistant' && !isProcessText(node) && !node.processEntryId && (root.answer || node.status === 'no-content')) continue
    children.push({ ...node, parentHumanKey: root.key })
  }
  return children
}
