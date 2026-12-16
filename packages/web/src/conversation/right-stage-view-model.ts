/** Pure presentation/layout helpers for `RightStageShell` & `App`. */
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type WorkbenchPanelLayout,
  type WorkbenchPanelSpec,
  type WorkbenchPanelWidth,
} from '@helmx/protocol/browser'
import type { HelmxIconName, ScreenTabMetaUpdate, TabStripItem } from '@helmx/ui'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import {
  activeRightStageFrame, canPromoteRightFrame, DEFAULT_WORKBENCH_TAB, normalizeWorkbenchTab,
  resolveRightWorkbenchConversationId, rightStageFrameKey, type RightStageState,
} from '../lib/right-stage-model.js'
import type { GroupedUiSpecs, RightStageFrame } from '../lib/types.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { COMPACT_WORKBENCH_SPLIT_RATIO, DEFAULT_SPLIT_RATIO } from '../shell/split-ratio-model.js'
import { extractScreenTitleParamBasename, resolveConversationTabStatus } from '../shell/workspace-tabs-model.js'

export interface ResolvedWorkbenchPanelMeta { layout: WorkbenchPanelLayout; preferredWidth: WorkbenchPanelWidth; spec?: WorkbenchPanelSpec }
export interface RightFrameParentInfo { readonly parentId: number; readonly label: string }
export type RightFrameSwapEligibility = { readonly eligible: true } | { readonly eligible: false; readonly reason: 'unsupported' | 'dirty' }

const PLACEHOLDER_CONV_TITLE_RE = /^(?:Subagent|子代理|子会话)\s+#?\d+$/i
const STATIC_FRAME_ICONS: Partial<Record<RightStageFrame['kind'], HelmxIconName>> = {
  conversation: 'message-square', file: 'file-text', artifact: 'paperclip', agent: 'bot',
  overview: 'activity', profiles: 'bot', models: 'key', skills: 'sparkles', nodes: 'network', plugins: 'puzzle',
}
const STATIC_FRAME_LABEL_KEYS: Partial<Record<RightStageFrame['kind'], WebMessageKey>> = {
  overview: 'shell.overview.title', profiles: 'profiles.center.title', models: 'models.title',
  skills: 'skills.center.title', nodes: 'nodes.title', plugins: 'plugins.center.title',
}

function meaningfulConversationTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim()
  return trimmed && !PLACEHOLDER_CONV_TITLE_RE.test(trimmed) ? trimmed : undefined
}

export function resolveRightWorkbenchTabMeta(tab: string, groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>): ResolvedWorkbenchPanelMeta {
  if (tab.startsWith('plugin:')) {
    const rest = tab.slice('plugin:'.length)
    const slash = rest.lastIndexOf('/')
    if (slash > 0 && slash < rest.length - 1) {
      const match = groupedUi.workbenchPanels.find((e) => e.pluginId === rest.slice(0, slash) && e.spec.id === rest.slice(slash + 1))
      if (match !== undefined) return { layout: match.spec.layout ?? 'padded', preferredWidth: match.spec.preferredWidth ?? 'compact', spec: match.spec }
    }
  }
  return { layout: 'padded', preferredWidth: 'compact' }
}

export function resolveInitialRightStageRatio(stage: RightStageState, groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>): number {
  const active = activeRightStageFrame(stage)
  if (active?.kind === 'workbench') {
    return resolveRightWorkbenchTabMeta(active.tab, groupedUi).preferredWidth === 'wide' ? DEFAULT_SPLIT_RATIO : COMPACT_WORKBENCH_SPLIT_RATIO
  }
  return DEFAULT_SPLIT_RATIO
}

export function shouldAutoWidenRightStage(active: RightStageFrame | undefined, groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>): boolean {
  if (active === undefined) return false
  return active.kind === 'workbench' ? resolveRightWorkbenchTabMeta(active.tab, groupedUi).preferredWidth === 'wide' : true
}

export function resolveRightWorkbenchPanelIcon(tabId: string, groupedUi?: Pick<GroupedUiSpecs, 'workbenchPanels'>): HelmxIconName {
  const normalized = normalizeWorkbenchTab(tabId)
  if (normalized === DEFAULT_WORKBENCH_TAB) return 'paperclip'
  const icon = groupedUi !== undefined ? resolveRightWorkbenchTabMeta(normalized, groupedUi).spec?.icon?.trim() : undefined
  return (icon || 'layers') as HelmxIconName
}

function matchScreenSpec(frame: Extract<RightStageFrame, { kind: 'screen' }>, groupedUi?: Pick<GroupedUiSpecs, 'screens'>): GroupedUiSpecs['screens'][number] | undefined {
  return groupedUi?.screens.find((s) => s.pluginId === frame.pluginId && s.spec.id === frame.screenId)
}

/** Document title derived from the frame's own `titleParam` (no mounted instance needed). */
function resolveScreenDocTitle(frame: Extract<RightStageFrame, { kind: 'screen' }>, matched: ReturnType<typeof matchScreenSpec>): string | undefined {
  const titleParam = matched?.spec.workspaceTabs?.titleParam
  if (titleParam === undefined || frame.rightStageKey === undefined) return undefined
  const raw = frame.params?.[titleParam]
  return raw !== undefined && raw.trim() !== '' ? extractScreenTitleParamBasename(raw) : undefined
}

export function resolveRightFrameIcon(frame: RightStageFrame, groupedUi?: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>): HelmxIconName {
  if (frame.kind === 'workbench') return resolveRightWorkbenchPanelIcon(frame.tab, groupedUi)
  if (frame.kind === 'screen') {
    const matched = matchScreenSpec(frame, groupedUi)
    // Document frames advertise the per-document icon even before their instance is mounted.
    const docIcon = frame.rightStageKey !== undefined ? matched?.spec.workspaceTabs?.itemIcon?.trim() : undefined
    return (docIcon || matched?.spec.icon?.trim() || 'layout-grid') as HelmxIconName
  }
  return STATIC_FRAME_ICONS[frame.kind] ?? 'layout-grid'
}

function formatLineRangeSuffix(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine <= 0) return ''
  return endLine !== undefined && Number.isSafeInteger(endLine) && endLine > startLine ? `:${startLine}-${endLine}` : `:${startLine}`
}

export function resolveEffectiveRightWorkbenchConvId({
  frame, primaryConversationId, rightLocked = false, lockedWorkbenchConversationId,
}: {
  readonly frame: RightStageFrame | undefined; readonly primaryConversationId: number | undefined
  readonly rightLocked?: boolean; readonly lockedWorkbenchConversationId?: number
}): number | undefined {
  if (frame === undefined) return rightLocked && lockedWorkbenchConversationId !== undefined ? lockedWorkbenchConversationId : primaryConversationId
  if (frame.kind === 'workbench') return frame.conversationId ?? (rightLocked && lockedWorkbenchConversationId !== undefined ? lockedWorkbenchConversationId : primaryConversationId)
  return resolveRightWorkbenchConversationId(frame, primaryConversationId)
}

export function resolveRightFrameLabel({
  frame, conversations, activeConversationDetailTitle, primaryConversationId, rightLocked = false,
  lockedWorkbenchConversationId, artifactNames, groupedUi, locale, t,
}: {
  frame: RightStageFrame; conversations: ReadonlyArray<ConversationSummary>; activeConversationDetailTitle?: string
  primaryConversationId?: number; rightLocked?: boolean; lockedWorkbenchConversationId?: number
  artifactNames?: ReadonlyMap<string, string>; dirtyTabKeys?: ReadonlySet<string>
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>; locale: HelmxLocale; t: WebMessageTranslator
}): string {
  if (frame.kind === 'conversation') {
    const conv = conversations.find((c) => c.id === frame.conversationId)
    const title = meaningfulConversationTitle(conv?.title) ?? meaningfulConversationTitle(activeConversationDetailTitle)
    return title !== undefined ? t('conv.rightStage.convLabelWithName', { id: frame.conversationId, title }) : t('conv.rightStage.convLabel', { id: frame.conversationId })
  }
  if (frame.kind === 'workbench') {
    const normalized = normalizeWorkbenchTab(frame.tab)
    const meta = resolveRightWorkbenchTabMeta(normalized, groupedUi)
    const baseLabel = meta.spec !== undefined ? resolveLocalizedText(meta.spec.label, locale)
      : normalized === DEFAULT_WORKBENCH_TAB ? t('conv.workbench.artifactsTab') : t('conv.rightStage.workbenchLabel')
    const effectiveConvId = frame.conversationId ?? (rightLocked ? lockedWorkbenchConversationId : undefined)
    return effectiveConvId !== undefined && effectiveConvId !== primaryConversationId ? `#${effectiveConvId} · ${baseLabel}` : baseLabel
  }
  if (frame.kind === 'file') {
    const clean = frame.path.trim()
    return clean.split('/').pop() || clean
  }
  if (frame.kind === 'artifact') {
    const name = artifactNames?.get(frame.artifactId)?.trim()
    return name || t('conv.rightStage.artifactLabel', { id: frame.artifactId })
  }
  if (frame.kind === 'agent') return `@${frame.profileId}`
  if (frame.kind === 'screen') {
    const matched = matchScreenSpec(frame, groupedUi)
    // Unmounted (evicted keep-alive) document frames keep their document title instead of
    // degrading to the screen label until their instance republishes dynamic metadata.
    return resolveScreenDocTitle(frame, matched)
      ?? (matched !== undefined ? resolveLocalizedText(matched.spec.title ?? matched.spec.label, locale) : `${frame.pluginId}/${frame.screenId}`)
  }
  return t(STATIC_FRAME_LABEL_KEYS[frame.kind]!)
}

export function resolveRightFrameTitle({ frame, label }: { frame: RightStageFrame; label: string }): string {
  if (frame.kind === 'file') return `${frame.path.trim()}${formatLineRangeSuffix(frame.startLine, frame.endLine)}`
  return frame.kind === 'artifact' ? frame.artifactId : label
}

export function resolveRightFrameParentInfo(frame: RightStageFrame | undefined, conversations: ReadonlyArray<ConversationSummary>): RightFrameParentInfo | undefined {
  if (frame?.kind !== 'conversation') return undefined
  const conv = conversations.find((c) => c.id === frame.conversationId)
  if (conv?.parentConversationId === undefined) return undefined
  const parentTitle = meaningfulConversationTitle(conversations.find((c) => c.id === conv.parentConversationId)?.title)
  return { parentId: conv.parentConversationId, label: parentTitle !== undefined ? `#${conv.parentConversationId} ${parentTitle}` : `#${conv.parentConversationId}` }
}

export function resolveRightFrameSwapEligibility(input: {
  readonly frame: RightStageFrame | undefined; readonly primaryDirty?: boolean; readonly rightDirty?: boolean; readonly swapSupported?: boolean
}): RightFrameSwapEligibility {
  if (input.frame === undefined || !canPromoteRightFrame(input.frame) || input.swapSupported === false) return { eligible: false, reason: 'unsupported' }
  return input.primaryDirty === true || input.rightDirty === true ? { eligible: false, reason: 'dirty' } : { eligible: true }
}

export const resolveRightFrameSwapTooltip = (eligibility: RightFrameSwapEligibility, t: WebMessageTranslator): string =>
  eligibility.eligible ? t('conv.rightStage.swapWithPrimary') : t(eligibility.reason === 'dirty' ? 'conv.rightStage.swapWithPrimaryDirty' : 'conv.rightStage.swapWithPrimaryUnsupported')

export function buildRightStageTabStripItems({
  rightStage, conversations, background, activeConversationDetailTitle, primaryConversationId, rightLocked = false,
  lockedWorkbenchConversationId, artifactNames, dirtyTabKeys, dynamicMetaByKey, groupedUi, locale, t,
}: {
  rightStage: RightStageState; conversations: ReadonlyArray<ConversationSummary>; background?: ConversationBackgroundIndex
  activeConversationDetailTitle?: string; primaryConversationId?: number; rightLocked?: boolean; lockedWorkbenchConversationId?: number
  artifactNames?: ReadonlyMap<string, string>; dirtyTabKeys?: ReadonlySet<string>; dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>; locale: HelmxLocale; t: WebMessageTranslator
}): TabStripItem[] {
  return rightStage.tabs.map((frame) => {
    const key = rightStageFrameKey(frame)
    const isActive = key === rightStage.activeKey
    const dynamicMeta = frame.kind === 'screen' ? dynamicMetaByKey?.get(key) : undefined
    const baseLabel = resolveRightFrameLabel({
      frame, conversations, activeConversationDetailTitle: isActive ? activeConversationDetailTitle : undefined,
      primaryConversationId, rightLocked, lockedWorkbenchConversationId, artifactNames, groupedUi, locale, t,
    })
    const label = dynamicMeta?.title?.trim() || baseLabel
    const status = frame.kind === 'conversation'
      ? resolveConversationTabStatus(conversations.find((c) => c.id === frame.conversationId), isActive, background, conversations, t)
      : undefined
    const parentInfo = resolveRightFrameParentInfo(frame, conversations)
    const rawTitle = resolveRightFrameTitle({ frame, label })
    const defaultTitle = parentInfo !== undefined ? `${rawTitle} · ${t('conv.rightStage.subtaskOfParent', { parent: parentInfo.label })}` : rawTitle
    const dynamicTone = dynamicMeta?.statusTone ?? undefined
    const statusTone = status?.statusTone ?? dynamicTone
    const statusLabel = status?.statusTone !== undefined ? status.statusLabel : dynamicTone !== undefined ? (dynamicMeta?.statusLabel?.trim() || undefined) : undefined
    const isDirty = dirtyTabKeys?.has(key) === true || dynamicMeta?.dirty === true
    return {
      key, label, icon: dynamicMeta?.icon ?? resolveRightFrameIcon(frame, groupedUi),
      preview: rightStage.previewKey === key, title: dynamicMeta?.tooltip?.trim() || defaultTitle,
      ...(isDirty ? { dirty: true } : {}),
      ...(statusTone !== undefined ? { statusTone } : {}),
      ...(statusLabel !== undefined ? { statusLabel } : {}),
    }
  })
}

export function resolveRightStageAriaLabel({
  activeFrame, conversations, activeConversationDetailTitle, artifactNames, groupedUi, locale, t,
}: {
  activeFrame: RightStageFrame; conversations: ReadonlyArray<ConversationSummary>; activeConversationDetailTitle?: string
  artifactNames?: ReadonlyMap<string, string>; groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>; locale: HelmxLocale; t: WebMessageTranslator
}): string {
  if (activeFrame.kind === 'conversation') {
    const title = meaningfulConversationTitle(conversations.find((c) => c.id === activeFrame.conversationId)?.title) ?? meaningfulConversationTitle(activeConversationDetailTitle)
    return title !== undefined ? t('conv.rightStage.convAriaWithName', { id: activeFrame.conversationId, title }) : t('conv.rightStage.convAria', { id: activeFrame.conversationId })
  }
  if (activeFrame.kind === 'workbench') return t('conv.rightStage.workbenchAria')
  if (activeFrame.kind === 'file') return t('conv.rightStage.fileAria', { path: activeFrame.path.trim() })
  if (activeFrame.kind === 'artifact') return t('conv.rightStage.artifactAria', { id: activeFrame.artifactId })
  return resolveRightFrameLabel({ frame: activeFrame, conversations, activeConversationDetailTitle, artifactNames, groupedUi, locale, t })
}
