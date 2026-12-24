import {
  annotateRightStageFrame,
  provisionalRightStageFrame,
  rightStageFrameKey,
  type RightStageFrame,
  type RightStageScreenCatalog,
} from './right-stage-model.js'
import { isValidSplitGroupId } from './target-path-model.js'
import { formatRightFrameToken, parseRightFrameToken } from './url-hash-model.js'

export const newPaneId = (): string => Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, '0')).join('')

export interface SplitPane {
  id: string
  target: RightStageFrame
}

export interface FloatingPage extends SplitPane {
  mode: import('@helmx/ui').ModalWindowMode
  tabIndex?: number
  groupId?: string
}

export interface WorkspaceGroup {
  mode: 'single' | 'tiled'
  id: string
  title: string
  panes: readonly SplitPane[]
  layout: 'auto' | 'columns' | 'rows' | 'grid' | 'primary'
  focusedId: string
  maximizedId?: string
  ratios?: readonly number[]
}

export type WorkspaceGroups = Readonly<Record<string, WorkspaceGroup>>

export interface PersistedWorkspaceGroup extends Omit<WorkspaceGroup, 'panes'> {
  panes: readonly { id: string; targetToken: string }[]
}

const isGroupMode = (value: unknown): value is WorkspaceGroup['mode'] => value === 'single' || value === 'tiled'

const LAYOUTS: ReadonlySet<unknown> = new Set(['auto', 'columns', 'rows', 'grid', 'primary'])

function normalizePaneTarget(target: RightStageFrame, screens: RightStageScreenCatalog | undefined): RightStageFrame | null {
  switch (target.kind) {
    case 'conversation':
    case 'screen':
    case 'workbench':
    case 'file':
    case 'artifact': {
      const parsed = parseRightFrameToken(formatRightFrameToken(target, { includeScreenParams: true }))
      if (!parsed || (parsed.kind === 'workbench' && parsed.conversationId === undefined)) return null
      if (parsed.kind !== 'screen') return parsed
      const knownScreen = screens?.some((entry) => entry.pluginId === parsed.pluginId && entry.spec.id === parsed.screenId)
      return knownScreen ? annotateRightStageFrame(parsed, screens) : provisionalRightStageFrame(parsed)
    }
    default: return null
  }
}

function settleGroupPanes(group: WorkspaceGroup, panes: readonly SplitPane[], focus = group.focusedId, maximized = group.maximizedId): WorkspaceGroup | null {
  if (panes.length === 0) return null
  const { ratios, maximizedId: _maximizedId, ...base } = group
  return {
    ...base,
    panes,
    focusedId: panes.some((pane) => pane.id === focus) ? focus : panes[0]!.id,
    ...(maximized !== undefined && panes.some((pane) => pane.id === maximized) ? { maximizedId: maximized } : {}),
    ...(panes.length === group.panes.length && ratios !== undefined && ratios.every((ratio) => Number.isFinite(ratio) && ratio > 0) ? { ratios: [...ratios] } : {}),
  }
}

export function normalizeSplitGroup(group: WorkspaceGroup, screens?: RightStageScreenCatalog): WorkspaceGroup | null {
  if (!isGroupMode(group.mode) || !isValidSplitGroupId(group.id) || !LAYOUTS.has(group.layout)) return null
  const panes: SplitPane[] = []
  const ids = new Set<string>()
  const targets = new Map<string, string>()
  let focus = group.focusedId
  let maximized = group.maximizedId
  for (const pane of group.panes) {
    if (!isValidSplitGroupId(pane.id) || pane.id.startsWith('float:') || ids.has(pane.id)) continue
    const target = normalizePaneTarget(pane.target, screens)
    if (!target) continue
    const key = rightStageFrameKey(target)
    const existing = targets.get(key)
    ids.add(pane.id)
    if (existing !== undefined) {
      if (focus === pane.id) focus = existing
      if (maximized === pane.id) maximized = existing
      continue
    }
    targets.set(key, pane.id)
    panes.push({ id: pane.id, target })
  }
  return settleGroupPanes({ ...group, title: group.title.trim().slice(0, 256) }, panes, focus, maximized)
}

export function pruneSplitGroupPanes(group: WorkspaceGroup, shouldPrune: (target: RightStageFrame) => boolean): WorkspaceGroup | null {
  const panes = group.panes.filter((pane) => !shouldPrune(pane.target))
  return panes.length === group.panes.length ? group : settleGroupPanes(group, panes)
}

export function serializeSplitGroup(group: WorkspaceGroup): PersistedWorkspaceGroup {
  return {
    ...group,
    panes: group.panes.map(({ id, target }) => ({ id, targetToken: formatRightFrameToken(target, { includeScreenParams: true }) })),
  }
}

export function parsePersistedSplitGroup(raw: unknown): WorkspaceGroup | null {
  if (raw === null || typeof raw !== 'object') return null
  const { id, title, mode, panes, layout, focusedId, maximizedId, ratios } = raw as Record<string, unknown>
  if (!isGroupMode(mode) || typeof id !== 'string' || typeof title !== 'string' || typeof focusedId !== 'string' || !Array.isArray(panes) || !LAYOUTS.has(layout)) return null
  const decoded: SplitPane[] = []
  for (const pane of panes) {
    if (!pane || typeof pane !== 'object' || typeof pane.id !== 'string' || typeof pane.targetToken !== 'string') continue
    const target = parseRightFrameToken(pane.targetToken)
    if (target) decoded.push({ id: pane.id, target })
  }
  return normalizeSplitGroup({
    id, title, mode, layout: layout as WorkspaceGroup['layout'], focusedId, panes: decoded,
    ...(typeof maximizedId === 'string' ? { maximizedId } : {}),
    ...(decoded.length === panes.length && Array.isArray(ratios) ? { ratios } : {}),
  })
}
