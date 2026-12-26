/**
 * Pure derivation for builtin:swarm tool-call timeline rows (Fast Refresh compliant).
 */
import { readEnumValue, readNonEmptyString, truncateText, type usePluginContext } from '@helmx/plugin-client'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { BOARD_POST_KINDS } from '../contracts-types.js'
import { isNonNegInt, isPlainObject, isPosInt, resolveConversationBoardLink, type BoardPostKind } from './board-model.ts'
import { SWARM_WORKBENCH_PANEL_ID, type SwarmIndexDoc } from './models.ts'

function asTrimmed(v: unknown, maxChars: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t === '' ? undefined : truncateText(t, maxChars)
}

export const extractSwarmPresentationMeta = (props: Pick<ToolViewProps, 'presentationMeta'>): Readonly<Record<string, unknown>> | undefined =>
  isPlainObject(props.presentationMeta) ? props.presentationMeta : undefined

export interface SwarmToolFacts {
  toolName: string; groupId?: string; groupTitle?: string; memberName?: string; memberConversationId?: number
  taskText?: string; taskExcerpt?: string; postKind?: BoardPostKind; postTargets?: string[]; model?: string; thinkingLevel?: string
  appliedMode?: 'live' | 'restarted' | 'idle'; retainedCount?: number; postCount?: number; seq?: number
  wake?: boolean; archived?: boolean; aborted?: boolean
}

export const SWARM_POST_KINDS = new Set(BOARD_POST_KINDS)
const MEMBER_TOOLS = new Set(['swarm_dispatch_worker', 'swarm_abort_worker', 'swarm_switch_worker_model', 'swarm_inspect_worker', 'swarm_archive_worker'])

export function resolveSwarmToolFacts(toolName: string, input: unknown, meta: Readonly<Record<string, unknown>> | undefined): SwarmToolFacts {
  const inp = isPlainObject(input) ? input : {}
  const facts: SwarmToolFacts = { toolName, groupId: readNonEmptyString(meta ?? {}, 'groupId') ?? readNonEmptyString(inp, 'groupId') }
  if (MEMBER_TOOLS.has(toolName)) {
    facts.memberName = asTrimmed(meta?.['memberName'], 32) ?? asTrimmed(inp['name'], 32)
    facts.memberConversationId = isPosInt(meta?.['workerConversationId']) ? meta['workerConversationId'] : isPosInt(inp['workerConversationId']) ? inp['workerConversationId'] : undefined
  }
  facts.groupTitle = asTrimmed(meta?.['groupTitle'], 120)
  switch (toolName) {
    case 'swarm_create_group':
    case 'swarm_update_group': facts.groupTitle ??= asTrimmed(inp['title'], 120); break
    case 'swarm_dispatch_worker':
      facts.taskText = typeof inp['prompt'] === 'string' ? inp['prompt'] : undefined
      facts.model = asTrimmed(meta?.['model'], 200) ?? asTrimmed(inp['model'], 200)
      facts.thinkingLevel = asTrimmed(meta?.['effort'], 32) ?? asTrimmed(inp['effort'], 32)
      if (typeof meta?.['wake'] === 'boolean') facts.wake = meta['wake']
      else if (typeof inp['wake'] === 'boolean') facts.wake = inp['wake']
      if (isPosInt(meta?.['seq'])) facts.seq = meta['seq']
      break
    case 'swarm_board_post': {
      facts.postKind = readEnumValue(meta?.['postKind'], SWARM_POST_KINDS) ?? readEnumValue(inp['kind'], SWARM_POST_KINDS)
      facts.wake = typeof meta?.['wake'] === 'boolean' ? meta['wake'] : typeof inp['wake'] === 'boolean' ? inp['wake'] : undefined
      if (Array.isArray(inp['to'])) {
        const targets = inp['to'].filter((t): t is string => typeof t === 'string' && t.trim() !== '')
        if (targets.length > 0) facts.postTargets = targets
      }
      facts.taskText = typeof inp['body'] === 'string' ? inp['body'] : undefined
      facts.taskExcerpt = asTrimmed(facts.taskText, 96)
      if (isPosInt(meta?.['seq'])) facts.seq = meta['seq']
      break
    }
    case 'swarm_board_read':
    case 'swarm_board_status': if (isNonNegInt(meta?.['postCount'])) facts.postCount = meta['postCount']; break
    case 'swarm_abort_worker': if (typeof meta?.['aborted'] === 'boolean') facts.aborted = meta['aborted']; break
    case 'swarm_switch_worker_model': {
      facts.model = asTrimmed(meta?.['model'], 200) ?? asTrimmed(inp['model'], 200)
      facts.thinkingLevel = asTrimmed(meta?.['effort'], 32) ?? asTrimmed(inp['effort'], 32)
      const mode = meta?.['appliedMode']
      if (mode === 'live' || mode === 'restarted' || mode === 'idle') facts.appliedMode = mode
      if (isPosInt(meta?.['seq'])) facts.seq = meta['seq']
      break
    }
    case 'swarm_archive_worker': if (typeof meta?.['archived'] === 'boolean') facts.archived = meta['archived']; break
    case 'swarm_close_group': if (isNonNegInt(meta?.['retainedCount'])) facts.retainedCount = meta['retainedCount']; break
  }
  return facts
}

export type SwarmToolClickTarget = { kind: 'member'; conversationId: number } | { kind: 'group' }

export function resolveSwarmToolClickTarget(facts: SwarmToolFacts, options: { memberLookup?: (name: string) => number | undefined } = {}): SwarmToolClickTarget | undefined {
  if (!MEMBER_TOOLS.has(facts.toolName)) return { kind: 'group' }
  const id = facts.memberConversationId ?? (facts.memberName ? options.memberLookup?.(facts.memberName) : undefined)
  return id !== undefined ? { kind: 'member', conversationId: id } : undefined
}

export function resolveSwarmToolNavigation(
  facts: SwarmToolFacts,
  ctx: Pick<ReturnType<typeof usePluginContext>, 'openConversationInSplit' | 'openWorkbench'>,
  rowContext?: { index: SwarmIndexDoc | undefined; conversationId: number | undefined },
): { kind: SwarmToolClickTarget['kind']; open: () => void } | undefined {
  const groupId = facts.groupId ?? resolveConversationBoardLink(rowContext?.conversationId, rowContext?.index)?.groupId
  const workers = rowContext?.index?.workers
  const memberLookup = groupId && Array.isArray(workers)
    ? (name: string) => workers.find((worker) => worker?.groupId === groupId && worker.name === name && isPosInt(worker.conversationId))?.conversationId
    : undefined
  const target = resolveSwarmToolClickTarget(facts, memberLookup ? { memberLookup } : undefined)
  if (target?.kind === 'member') return { kind: 'member', open: () => ctx.openConversationInSplit(target.conversationId) }
  if (target?.kind !== 'group' || (groupId === undefined && !rowContext)) return undefined
  return boardNavigation(ctx, groupId, facts.seq)
}

export function boardNavigation(ctx: Pick<ReturnType<typeof usePluginContext>, 'openWorkbench'>, groupId?: string, seq?: number) {
  const focusParams = { ...(groupId !== undefined ? { groupId } : {}), ...(seq !== undefined ? { postSeq: seq } : {}) }
  return { kind: 'group' as const, open: () => ctx.openWorkbench(SWARM_WORKBENCH_PANEL_ID, Object.keys(focusParams).length > 0 ? focusParams : undefined) }
}
