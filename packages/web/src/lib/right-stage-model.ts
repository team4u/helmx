/**
 * Pure domain model for the unified right stage (`rightStack`):
 * merges the former split-pane target and right-hand drawer stack into one
 * ordered stack of conversation (with optional inline workbench surface tab),
 * standalone workbench, or secondary ResolvedTarget frames.
 * Zero React/DOM dependencies; shared by helmx-store, url-hash-model,
 * RightStageShell, and unit tests.
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import { isSameResolvedTarget, type ResolvedTarget } from './types.js'

export const DEFAULT_WORKBENCH_TAB = 'artifacts'
export const CHAT_SURFACE_TAB = 'chat'
export const MAX_RIGHT_STAGE_DEPTH = 5
export const MAX_RIGHT_STAGE_KEEPALIVE_FRAMES = 3
export const MAX_REMEMBERED_CONVERSATION_RIGHT_STAGES = 30

export type RightStageFrame =
  | { kind: 'conversation'; conversationId: number; tab?: string }
  | { kind: 'workbench'; conversationId?: number; tab: string }
  | Exclude<ResolvedTarget, { kind: 'conversation' }>

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

export function isValidRightTabToken(raw: string): boolean {
  return raw !== '' && !CONTROL_CHAR_RE.test(raw)
}

export function normalizeWorkbenchTab(tab: string | undefined): string {
  if (typeof tab !== 'string') return DEFAULT_WORKBENCH_TAB
  const trimmed = tab.trim()
  if (trimmed === CHAT_SURFACE_TAB || !isValidRightTabToken(trimmed)) {
    return DEFAULT_WORKBENCH_TAB
  }
  return trimmed
}

export function normalizeConversationSurfaceTab(tab: string | undefined): string | undefined {
  if (typeof tab !== 'string') return undefined
  const trimmed = tab.trim()
  if (trimmed === '' || trimmed === CHAT_SURFACE_TAB || CONTROL_CHAR_RE.test(trimmed)) {
    return undefined
  }
  return trimmed
}

export function normalizeRightStageFrame(frame: RightStageFrame): RightStageFrame {
  if (frame.kind === 'conversation') {
    const tab = normalizeConversationSurfaceTab(frame.tab)
    return tab !== undefined
      ? { kind: 'conversation', conversationId: frame.conversationId, tab }
      : { kind: 'conversation', conversationId: frame.conversationId }
  }
  if (frame.kind === 'workbench') {
    const tab = normalizeWorkbenchTab(frame.tab)
    return frame.conversationId !== undefined
      ? { kind: 'workbench', conversationId: frame.conversationId, tab }
      : { kind: 'workbench', tab }
  }
  return frame
}

export function rightStageFrameKey(frame: RightStageFrame): string {
  switch (frame.kind) {
    case 'conversation':
      return `c:${frame.conversationId}`
    case 'workbench':
      return `wb:${frame.conversationId ?? 'primary'}`
    case 'agent':
      return `a:${frame.profileId}`
    case 'screen':
      return `views:${frame.pluginId}/${frame.screenId}`
    case 'overview':
      return 'overview'
    case 'profiles':
    case 'models':
    case 'skills':
    case 'nodes':
    case 'plugins':
      return `settings:${frame.kind}`
  }
}

export function isSameRightStageFrameIdentity(a: RightStageFrame, b: RightStageFrame): boolean {
  return rightStageFrameKey(a) === rightStageFrameKey(b)
}

export function isSameRightStageFrame(a: RightStageFrame, b: RightStageFrame): boolean {
  if (!isSameRightStageFrameIdentity(a, b)) return false
  if (a.kind === 'conversation' && b.kind === 'conversation') {
    return normalizeConversationSurfaceTab(a.tab) === normalizeConversationSurfaceTab(b.tab)
  }
  if (a.kind === 'workbench' && b.kind === 'workbench') {
    return normalizeWorkbenchTab(a.tab) === normalizeWorkbenchTab(b.tab)
  }
  if (a.kind !== 'conversation' && a.kind !== 'workbench' && b.kind !== 'conversation' && b.kind !== 'workbench') {
    return isSameResolvedTarget(a, b)
  }
  return false
}

export function isSameRightStageStack(a: readonly RightStageFrame[], b: readonly RightStageFrame[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!isSameRightStageFrame(a[i]!, b[i]!)) return false
  }
  return true
}

/**
 * Push a frame onto the right stage stack:
 * - If a frame with the same identity is already present, unwind everything above
 *   it and update that slot (prevents A->B->A nesting loops while letting tabs,
 *   params, or center selections update in place).
 * - Otherwise append and drop from the bottom when exceeding `maxDepth`.
 */
export function pushRightStageFrame(
  stack: readonly RightStageFrame[],
  frame: RightStageFrame,
  maxDepth = MAX_RIGHT_STAGE_DEPTH,
): RightStageFrame[] {
  const normalized = normalizeRightStageFrame(frame)
  const existingIdx = stack.findIndex((item) => isSameRightStageFrameIdentity(item, normalized))
  if (existingIdx !== -1) {
    if (existingIdx === stack.length - 1 && isSameRightStageFrame(stack[existingIdx]!, normalized)) {
      return stack as RightStageFrame[]
    }
    return [...stack.slice(0, existingIdx), normalized]
  }
  const appended = [...stack, normalized]
  return appended.length > maxDepth ? appended.slice(appended.length - maxDepth) : appended
}

/**
 * Replace the top frame (or unwind to an existing matching identity earlier in
 * the stack when jumping back to an earlier frame).
 */
export function replaceTopRightStageFrame(
  stack: readonly RightStageFrame[],
  frame: RightStageFrame,
): RightStageFrame[] {
  const normalized = normalizeRightStageFrame(frame)
  if (stack.length === 0) return [normalized]
  const existingIdx = stack.findIndex((item) => isSameRightStageFrameIdentity(item, normalized))
  if (existingIdx !== -1 && existingIdx < stack.length - 1) {
    return [...stack.slice(0, existingIdx), normalized]
  }
  if (isSameRightStageFrame(stack[stack.length - 1]!, normalized)) {
    return stack as RightStageFrame[]
  }
  return [...stack.slice(0, -1), normalized]
}

export function popRightStageFrame(stack: readonly RightStageFrame[]): RightStageFrame[] {
  if (stack.length === 0) return stack as RightStageFrame[]
  return stack.slice(0, -1)
}

export function truncateRightStageStack(stack: readonly RightStageFrame[], index: number): RightStageFrame[] {
  if (stack.length === 0) return stack as RightStageFrame[]
  const clamped = Math.max(0, Math.min(index, stack.length - 1))
  if (clamped === stack.length - 1) return stack as RightStageFrame[]
  return stack.slice(0, clamped + 1)
}

export function updateTopRightTab(stack: readonly RightStageFrame[], tab: string): RightStageFrame[] {
  if (stack.length === 0) return stack as RightStageFrame[]
  const top = stack[stack.length - 1]!
  if (top.kind === 'workbench') {
    const normalizedTab = normalizeWorkbenchTab(tab)
    if (top.tab === normalizedTab) return stack as RightStageFrame[]
    return [...stack.slice(0, -1), { ...top, tab: normalizedTab }]
  }
  if (top.kind === 'conversation') {
    const normalizedTab = normalizeConversationSurfaceTab(tab)
    if (normalizeConversationSurfaceTab(top.tab) === normalizedTab) return stack as RightStageFrame[]
    const nextTop: RightStageFrame =
      normalizedTab !== undefined
        ? { kind: 'conversation', conversationId: top.conversationId, tab: normalizedTab }
        : { kind: 'conversation', conversationId: top.conversationId }
    return [...stack.slice(0, -1), nextTop]
  }
  return stack as RightStageFrame[]
}

export function removeConversationFromRightStage(
  stack: readonly RightStageFrame[],
  conversationId: number,
): RightStageFrame[] {
  const filtered = stack.filter(
    (frame) =>
      !((frame.kind === 'conversation' || frame.kind === 'workbench') && frame.conversationId === conversationId),
  )
  return filtered.length === stack.length ? (stack as RightStageFrame[]) : filtered
}

export function topRightStageFrame(stack: readonly RightStageFrame[]): RightStageFrame | undefined {
  return stack.length > 0 ? stack[stack.length - 1] : undefined
}

export function topRightConversationId(stack: readonly RightStageFrame[]): number | undefined {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const frame = stack[i]!
    if (frame.kind === 'conversation') return frame.conversationId
  }
  return undefined
}

export function rightStageTopAsResolvedTarget(stack: readonly RightStageFrame[]): ResolvedTarget | null {
  const top = topRightStageFrame(stack)
  if (top === undefined || top.kind === 'workbench') return null
  if (top.kind === 'conversation') {
    return { kind: 'conversation', conversationId: top.conversationId }
  }
  return top
}

export function activeRightWorkbenchTab(stack: readonly RightStageFrame[]): string | undefined {
  const top = topRightStageFrame(stack)
  if (top === undefined) return undefined
  if (top.kind === 'workbench') return normalizeWorkbenchTab(top.tab)
  if (top.kind === 'conversation') return normalizeConversationSurfaceTab(top.tab)
  return undefined
}

export function isTopRightWorkbenchActive(stack: readonly RightStageFrame[]): boolean {
  return activeRightWorkbenchTab(stack) !== undefined
}

/**
 * Resolve which conversation a workbench frame at `frameIndex` is bound to:
 * explicit `frame.conversationId` wins; otherwise inherit the nearest
 * conversation frame below it in the stack; otherwise follow the primary
 * conversation.
 */
export function resolveRightWorkbenchConversationId(
  stack: readonly RightStageFrame[],
  frameIndex: number,
  primaryConversationId: number | undefined,
): number | undefined {
  const frame = stack[frameIndex]
  if (frame === undefined) return undefined
  if (frame.kind === 'conversation') return frame.conversationId
  if (frame.kind !== 'workbench') return undefined
  if (frame.conversationId !== undefined) return frame.conversationId
  for (let i = frameIndex - 1; i >= 0; i -= 1) {
    const below = stack[i]!
    if (below.kind === 'conversation') return below.conversationId
  }
  return primaryConversationId
}

export function collectRightStageConversationIds(stack: readonly RightStageFrame[]): number[] {
  const ids = new Set<number>()
  for (const frame of stack) {
    if ((frame.kind === 'conversation' || frame.kind === 'workbench') && frame.conversationId !== undefined) {
      ids.add(frame.conversationId)
    }
  }
  return [...ids]
}

export function isRightStageFrameKeepAlive(
  stackLength: number,
  index: number,
  limit = MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
): boolean {
  return index >= Math.max(0, stackLength - limit)
}

/** Whether a transition inside a System Center opens an item drawer from its bare list view. */
export function isOpeningCenterDrawer(
  prevT: RightStageFrame | ResolvedTarget,
  nextT: RightStageFrame | ResolvedTarget,
): boolean {
  if (prevT.kind === 'plugins' && nextT.kind === 'plugins') {
    const prevHasDrawer =
      (prevT.pluginId !== undefined && prevT.pluginId !== '') ||
      (prevT.coreOwner !== undefined && prevT.coreOwner !== '')
    const nextHasDrawer =
      (nextT.pluginId !== undefined && nextT.pluginId !== '') ||
      (nextT.coreOwner !== undefined && nextT.coreOwner !== '')
    return !prevHasDrawer && nextHasDrawer
  }
  if (prevT.kind === 'profiles' && nextT.kind === 'profiles') {
    const prevHasDrawer =
      (prevT.profileId !== undefined && prevT.profileId !== '') ||
      (prevT.templateId !== undefined && prevT.templateId !== '')
    const nextHasDrawer =
      (nextT.profileId !== undefined && nextT.profileId !== '') ||
      (nextT.templateId !== undefined && nextT.templateId !== '')
    return !prevHasDrawer && nextHasDrawer
  }
  if (prevT.kind === 'skills' && nextT.kind === 'skills') {
    return prevT.skillId === undefined && nextT.skillId !== undefined
  }
  if (prevT.kind === 'nodes' && nextT.kind === 'nodes') {
    return prevT.nodeId === undefined && nextT.nodeId !== undefined
  }
  if (prevT.kind === 'models' && nextT.kind === 'models') {
    return prevT.providerId === undefined && nextT.providerId !== undefined
  }
  return false
}

/** Skills center node switch (`nodeId` change): data-source change deserving a history push. */
export function isSkillsScopeChanged(
  prevT: RightStageFrame | ResolvedTarget | null,
  nextT: RightStageFrame | ResolvedTarget | null,
): boolean {
  if (prevT === null || nextT === null || prevT.kind !== 'skills' || nextT.kind !== 'skills') return false
  return (prevT.nodeId ?? undefined) !== (nextT.nodeId ?? undefined)
}

/**
 * History policy for right-stage stack transitions:
 * - Opening or pushing deeper -> push so browser Back steps back one layer;
 * - Popping, breadcrumb truncating, closing -> replace (or symmetric back);
 * - Same depth & different frame identity, or opening a center item drawer /
 *   switching skills node scope -> push;
 * - In-place workbench/conversation tab switches, screen/overview params, agent
 *   draft env, or center item-to-item switches -> replace.
 */
export function shouldPushRightStageHistory(
  prev: readonly RightStageFrame[],
  next: readonly RightStageFrame[],
): boolean {
  if (isSameRightStageStack(prev, next)) return false
  if (next.length > prev.length) return true
  if (next.length < prev.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const prevFrame = prev[i]!
    const nextFrame = next[i]!
    if (!isSameRightStageFrameIdentity(prevFrame, nextFrame)) return true
    if (isOpeningCenterDrawer(prevFrame, nextFrame)) return true
    if (isSkillsScopeChanged(prevFrame, nextFrame)) return true
  }
  return false
}

/**
 * Whether `stack` is a companion right-stage view belonging to `primaryConversationId`
 * (either a workbench scoped to the primary conversation, or a child conversation with a
 * parent chain), as opposed to an independent right-stage view (root conversation split,
 * screen, overview, agent standby, or system center) that stays open across primary switches.
 */
export function isCompanionRightStage(
  stack: readonly RightStageFrame[],
  primaryConversationId: number | undefined,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId'>>,
): boolean {
  if (stack.length === 0) return false
  const root = stack[0]!
  if (root.kind === 'workbench') {
    return root.conversationId === undefined || root.conversationId === primaryConversationId
  }
  if (root.kind === 'conversation') {
    const conv = conversations.find((c) => c.id === root.conversationId)
    return conv !== undefined && conv.parentConversationId !== undefined
  }
  return false
}

/**
 * Remember a primary conversation's companion right-stage stack in a bounded LRU map.
 * Empty stacks delete the entry so closed stages stay closed on return.
 */
export function setRememberedConversationRightStage(
  memory: Map<number, RightStageFrame[]>,
  conversationId: number,
  stack: readonly RightStageFrame[],
  maxEntries = MAX_REMEMBERED_CONVERSATION_RIGHT_STAGES,
): void {
  if (stack.length === 0) {
    memory.delete(conversationId)
    return
  }
  const normalized = stack.map(normalizeRightStageFrame)
  memory.delete(conversationId)
  memory.set(conversationId, normalized)
  const cap = Math.max(0, maxEntries)
  while (memory.size > cap) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

/**
 * Read a primary conversation's remembered companion right-stage stack
 * (refreshing LRU recency) and return a shallow copy.
 */
export function getRememberedConversationRightStage(
  memory: Map<number, RightStageFrame[]>,
  conversationId: number,
): RightStageFrame[] | undefined {
  const saved = memory.get(conversationId)
  if (saved === undefined || saved.length === 0) return undefined
  memory.delete(conversationId)
  memory.set(conversationId, saved)
  return [...saved]
}

/**
 * Remove a deleted conversation from companion memory: drop its own entry and
 * strip any frame bound to it from other conversations' remembered stacks.
 */
export function pruneConversationFromRightStageMemory(
  memory: Map<number, RightStageFrame[]>,
  deletedConversationId: number,
): void {
  memory.delete(deletedConversationId)
  for (const [ownerId, stack] of [...memory.entries()]) {
    const pruned = removeConversationFromRightStage(stack, deletedConversationId)
    if (pruned !== stack) {
      if (pruned.length === 0) memory.delete(ownerId)
      else memory.set(ownerId, pruned)
    }
  }
}
