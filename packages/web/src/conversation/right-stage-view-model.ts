/**
 * Pure presentation/layout helpers for `RightStageShell` & `App`:
 * - panel metadata & split ratio policy;
 * - localized tab/frame labels, tooltips, icons, and accessibility labels;
 * - TabStrip item projection for the right-stage peer tab bar.
 */

import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type WorkbenchPanelLayout,
  type WorkbenchPanelSpec,
  type WorkbenchPanelWidth,
} from '@helmx/protocol/browser'
import type { HelmxIconName, ScreenTabMetaUpdate, TabStripItem } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import {
  activeRightStageFrame,
  canPromoteRightFrame,
  DEFAULT_WORKBENCH_TAB,
  normalizeWorkbenchTab,
  resolveRightWorkbenchConversationId,
  rightStageFrameKey,
  type RightStageState,
} from '../lib/right-stage-model.js'
import type { GroupedUiSpecs, RightStageFrame } from '../lib/types.js'
import { COMPACT_WORKBENCH_SPLIT_RATIO, DEFAULT_SPLIT_RATIO } from '../shell/split-ratio-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { resolveConversationTabStatus } from '../shell/workspace-tabs-model.js'

export interface ResolvedWorkbenchPanelMeta {
  layout: WorkbenchPanelLayout
  preferredWidth: WorkbenchPanelWidth
  spec?: WorkbenchPanelSpec
}

/** Resolve host layout and preferred width for a workbench tab (`artifacts` or `plugin:<id>/<panelId>`). */
export function resolveRightWorkbenchTabMeta(
  tab: string,
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>,
): ResolvedWorkbenchPanelMeta {
  if (tab.startsWith('plugin:')) {
    const rest = tab.slice('plugin:'.length)
    const slashIdx = rest.lastIndexOf('/')
    if (slashIdx > 0 && slashIdx < rest.length - 1) {
      const pluginId = rest.slice(0, slashIdx)
      const panelId = rest.slice(slashIdx + 1)
      const match = groupedUi.workbenchPanels.find(
        (entry) => entry.pluginId === pluginId && entry.spec.id === panelId,
      )
      if (match !== undefined) {
        return {
          layout: match.spec.layout ?? 'padded',
          preferredWidth: match.spec.preferredWidth ?? 'compact',
          spec: match.spec,
        }
      }
    }
  }
  return { layout: 'padded', preferredWidth: 'compact' }
}

/**
 * Compute initial primary-pane share ratio when opening the desktop inline right stage
 * without a user-saved split ratio:
 * - Compact standalone workbench -> 0.58 (42% right)
 * - Wide workbench, file/artifact preview, conversation, screen, overview, agent, or center -> 0.5 (50/50)
 */
export function resolveInitialRightStageRatio(
  stage: RightStageState,
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>,
): number {
  const active = activeRightStageFrame(stage)
  if (active === undefined) return DEFAULT_SPLIT_RATIO
  if (active.kind === 'workbench') {
    const meta = resolveRightWorkbenchTabMeta(active.tab, groupedUi)
    return meta.preferredWidth === 'wide' ? DEFAULT_SPLIT_RATIO : COMPACT_WORKBENCH_SPLIT_RATIO
  }
  return DEFAULT_SPLIT_RATIO
}

/**
 * Whether transitioning onto `active` while already open should auto-widen the right
 * stage to at least 50% (`0.5` primary share) when the user has not saved a manual ratio.
 * Never shrinks an already wide split during a session.
 */
export function shouldAutoWidenRightStage(
  active: RightStageFrame | undefined,
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>,
): boolean {
  if (active === undefined) return false
  if (active.kind === 'workbench') {
    return resolveRightWorkbenchTabMeta(active.tab, groupedUi).preferredWidth === 'wide'
  }
  if (active.kind === 'conversation') {
    return true
  }
  return true
}

const PLACEHOLDER_CONV_TITLE_RE = /^(?:Subagent|子代理|子会话)\s+#?\d+$/i

function meaningfulConversationTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim()
  if (trimmed === undefined || trimmed === '' || PLACEHOLDER_CONV_TITLE_RE.test(trimmed)) {
    return undefined
  }
  return trimmed
}

export function resolveRightWorkbenchPanelIcon(
  tabId: string,
  groupedUi?: Pick<GroupedUiSpecs, 'workbenchPanels'>,
): HelmxIconName {
  const normalized = normalizeWorkbenchTab(tabId)
  if (normalized === DEFAULT_WORKBENCH_TAB) return 'paperclip'
  const specIcon =
    groupedUi !== undefined
      ? resolveRightWorkbenchTabMeta(normalized, groupedUi).spec?.icon?.trim()
      : undefined
  return (specIcon && specIcon !== '' ? specIcon : 'layers') as HelmxIconName
}

export function resolveRightFrameIcon(
  frame: RightStageFrame,
  groupedUi?: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>,
): HelmxIconName {
  switch (frame.kind) {
    case 'conversation':
      return 'message-square'
    case 'workbench':
      return resolveRightWorkbenchPanelIcon(frame.tab, groupedUi)
    case 'file':
      return 'file-text'
    case 'artifact':
      return 'paperclip'
    case 'agent':
      return 'bot'
    case 'screen': {
      const matched = groupedUi?.screens.find(
        (s) => s.pluginId === frame.pluginId && s.spec.id === frame.screenId,
      )
      return (matched?.spec.icon?.trim() || 'layout-grid') as HelmxIconName
    }
    case 'overview':
      return 'activity'
    case 'profiles':
      return 'bot'
    case 'models':
      return 'key'
    case 'skills':
      return 'sparkles'
    case 'nodes':
      return 'network'
    case 'plugins':
      return 'puzzle'
  }
}

function formatLineRangeSuffix(startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine <= 0) return ''
  if (endLine !== undefined && Number.isSafeInteger(endLine) && endLine > startLine) {
    return `:${startLine}-${endLine}`
  }
  return `:${startLine}`
}

export function resolveEffectiveRightWorkbenchConvId(input: {
  readonly frame: RightStageFrame | undefined
  readonly primaryConversationId: number | undefined
  readonly rightLocked?: boolean
  readonly lockedWorkbenchConversationId?: number
}): number | undefined {
  const { frame, primaryConversationId, rightLocked = false, lockedWorkbenchConversationId } = input
  if (frame === undefined) {
    return rightLocked && lockedWorkbenchConversationId !== undefined
      ? lockedWorkbenchConversationId
      : primaryConversationId
  }
  if (frame.kind === 'workbench') {
    if (frame.conversationId !== undefined) return frame.conversationId
    if (rightLocked && lockedWorkbenchConversationId !== undefined) return lockedWorkbenchConversationId
    return primaryConversationId
  }
  return resolveRightWorkbenchConversationId(frame, primaryConversationId)
}

export function resolveRightFrameLabel(input: {
  frame: RightStageFrame
  conversations: ReadonlyArray<ConversationSummary>
  activeConversationDetailTitle?: string
  primaryConversationId?: number
  rightLocked?: boolean
  lockedWorkbenchConversationId?: number
  artifactNames?: ReadonlyMap<string, string>
  dirtyTabKeys?: ReadonlySet<string>
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>
  locale: HelmxLocale
  t: WebMessageTranslator
}): string {
  const {
    frame,
    conversations,
    activeConversationDetailTitle,
    primaryConversationId,
    rightLocked = false,
    lockedWorkbenchConversationId,
    artifactNames,
    groupedUi,
    locale,
    t,
  } = input
  switch (frame.kind) {
    case 'conversation': {
      const conv = conversations.find((c) => c.id === frame.conversationId)
      const title = meaningfulConversationTitle(conv?.title) ?? meaningfulConversationTitle(activeConversationDetailTitle)
      return title !== undefined
        ? t('conv.rightStage.convLabelWithName', { id: frame.conversationId, title })
        : t('conv.rightStage.convLabel', { id: frame.conversationId })
    }
    case 'workbench': {
      const normalized = normalizeWorkbenchTab(frame.tab)
      const meta = resolveRightWorkbenchTabMeta(normalized, groupedUi)
      const baseLabel =
        meta.spec !== undefined
          ? resolveLocalizedText(meta.spec.label, locale)
          : normalized === DEFAULT_WORKBENCH_TAB
            ? t('conv.workbench.artifactsTab')
            : t('conv.rightStage.workbenchLabel')
      const effectiveConvId =
        frame.conversationId ?? (rightLocked ? lockedWorkbenchConversationId : undefined)
      if (effectiveConvId !== undefined && effectiveConvId !== primaryConversationId) {
        return `#${effectiveConvId} · ${baseLabel}`
      }
      return baseLabel
    }
    case 'file': {
      const cleanPath = frame.path.trim()
      const segments = cleanPath.split('/')
      return segments[segments.length - 1] || cleanPath
    }
    case 'artifact': {
      const name = artifactNames?.get(frame.artifactId)
      if (name !== undefined && name.trim() !== '') return name.trim()
      return t('conv.rightStage.artifactLabel', { id: frame.artifactId })
    }
    case 'agent':
      return `@${frame.profileId}`
    case 'screen': {
      const matched = groupedUi.screens.find(
        (s) => s.pluginId === frame.pluginId && s.spec.id === frame.screenId,
      )
      return matched !== undefined
        ? resolveLocalizedText(matched.spec.title ?? matched.spec.label, locale)
        : `${frame.pluginId}/${frame.screenId}`
    }
    case 'overview':
      return t('shell.overview.title')
    case 'profiles':
      return t('profiles.center.title')
    case 'models':
      return t('models.title')
    case 'skills':
      return t('skills.center.title')
    case 'nodes':
      return t('nodes.title')
    case 'plugins':
      return t('plugins.center.title')
  }
}

export function resolveRightFrameTitle(input: {
  frame: RightStageFrame
  label: string
}): string {
  const { frame, label } = input
  if (frame.kind === 'file') {
    return `${frame.path.trim()}${formatLineRangeSuffix(frame.startLine, frame.endLine)}`
  }
  if (frame.kind === 'artifact') {
    return frame.artifactId
  }
  return label
}

export interface RightFrameParentInfo {
  readonly parentId: number
  readonly label: string
}

export function resolveRightFrameParentInfo(
  frame: RightStageFrame | undefined,
  conversations: ReadonlyArray<ConversationSummary>,
): RightFrameParentInfo | undefined {
  if (frame === undefined || frame.kind !== 'conversation') return undefined
  const conv = conversations.find((c) => c.id === frame.conversationId)
  if (conv?.parentConversationId === undefined) return undefined
  const parentConv = conversations.find((c) => c.id === conv.parentConversationId)
  const parentTitle = meaningfulConversationTitle(parentConv?.title)
  return {
    parentId: conv.parentConversationId,
    label: parentTitle !== undefined ? `#${conv.parentConversationId} ${parentTitle}` : `#${conv.parentConversationId}`,
  }
}

export type RightFrameSwapEligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: 'unsupported' | 'dirty' }

export function resolveRightFrameSwapEligibility(input: {
  readonly frame: RightStageFrame | undefined
  readonly primaryDirty?: boolean
  readonly rightDirty?: boolean
  readonly swapSupported?: boolean
}): RightFrameSwapEligibility {
  if (input.frame === undefined || !canPromoteRightFrame(input.frame) || input.swapSupported === false) {
    return { eligible: false, reason: 'unsupported' }
  }
  if (input.primaryDirty === true || input.rightDirty === true) {
    return { eligible: false, reason: 'dirty' }
  }
  return { eligible: true }
}

export function resolveRightFrameSwapTooltip(
  eligibility: RightFrameSwapEligibility,
  t: WebMessageTranslator,
): string {
  if (eligibility.eligible) return t('conv.rightStage.swapWithPrimary')
  return eligibility.reason === 'dirty'
    ? t('conv.rightStage.swapWithPrimaryDirty')
    : t('conv.rightStage.swapWithPrimaryUnsupported')
}

export function buildRightStageTabStripItems(input: {
  rightStage: RightStageState
  conversations: ReadonlyArray<ConversationSummary>
  background?: ConversationBackgroundIndex
  activeConversationDetailTitle?: string
  primaryConversationId?: number
  rightLocked?: boolean
  lockedWorkbenchConversationId?: number
  artifactNames?: ReadonlyMap<string, string>
  dirtyTabKeys?: ReadonlySet<string>
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>
  locale: HelmxLocale
  t: WebMessageTranslator
}): TabStripItem[] {
  const {
    rightStage,
    conversations,
    background,
    activeConversationDetailTitle,
    primaryConversationId,
    rightLocked = false,
    lockedWorkbenchConversationId,
    artifactNames,
    dirtyTabKeys,
    dynamicMetaByKey,
    groupedUi,
    locale,
    t,
  } = input
  return rightStage.tabs.map((frame) => {
    const key = rightStageFrameKey(frame)
    const isActive = key === rightStage.activeKey
    const dynamicMeta = frame.kind === 'screen' ? dynamicMetaByKey?.get(key) : undefined
    const baseLabel = resolveRightFrameLabel({
      frame,
      conversations,
      activeConversationDetailTitle: isActive ? activeConversationDetailTitle : undefined,
      primaryConversationId,
      rightLocked,
      lockedWorkbenchConversationId,
      artifactNames,
      groupedUi,
      locale,
      t,
    })
    const label = dynamicMeta?.title?.trim() || baseLabel
    const status =
      frame.kind === 'conversation'
        ? resolveConversationTabStatus(
            conversations.find((c) => c.id === frame.conversationId),
            isActive,
            background,
            conversations,
            t,
          )
        : undefined
    const parentInfo = resolveRightFrameParentInfo(frame, conversations)
    const defaultTitle =
      parentInfo !== undefined
        ? `${resolveRightFrameTitle({ frame, label })} · ${t('conv.rightStage.subtaskOfParent', { parent: parentInfo.label })}`
        : resolveRightFrameTitle({ frame, label })
    const dynamicStatusTone =
      dynamicMeta?.statusTone !== undefined && dynamicMeta.statusTone !== null
        ? dynamicMeta.statusTone
        : undefined
    const trimmedDynamicStatusLabel = dynamicMeta?.statusLabel?.trim() || ''
    const statusTone = status?.statusTone ?? dynamicStatusTone
    const statusLabel =
      status?.statusTone !== undefined
        ? status.statusLabel
        : dynamicStatusTone !== undefined && trimmedDynamicStatusLabel !== ''
          ? trimmedDynamicStatusLabel
          : undefined
    const isDirty = dirtyTabKeys?.has(key) === true || dynamicMeta?.dirty === true
    return {
      key,
      label,
      icon: dynamicMeta?.icon ?? resolveRightFrameIcon(frame, groupedUi),
      preview: rightStage.previewKey === key,
      title: dynamicMeta?.tooltip?.trim() || defaultTitle,
      ...(isDirty ? { dirty: true } : {}),
      ...(statusTone !== undefined ? { statusTone } : {}),
      ...(statusLabel !== undefined ? { statusLabel } : {}),
    }
  })
}

export function resolveRightStageAriaLabel(input: {
  activeFrame: RightStageFrame
  conversations: ReadonlyArray<ConversationSummary>
  activeConversationDetailTitle?: string
  artifactNames?: ReadonlyMap<string, string>
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>
  locale: HelmxLocale
  t: WebMessageTranslator
}): string {
  const { activeFrame, conversations, activeConversationDetailTitle, artifactNames, groupedUi, locale, t } = input
  if (activeFrame.kind === 'conversation') {
    const conv = conversations.find((c) => c.id === activeFrame.conversationId)
    const title = meaningfulConversationTitle(conv?.title) ?? meaningfulConversationTitle(activeConversationDetailTitle)
    return title !== undefined
      ? t('conv.rightStage.convAriaWithName', { id: activeFrame.conversationId, title })
      : t('conv.rightStage.convAria', { id: activeFrame.conversationId })
  }
  if (activeFrame.kind === 'workbench') {
    return t('conv.rightStage.workbenchAria')
  }
  if (activeFrame.kind === 'file') {
    return t('conv.rightStage.fileAria', { path: activeFrame.path.trim() })
  }
  if (activeFrame.kind === 'artifact') {
    return t('conv.rightStage.artifactAria', { id: activeFrame.artifactId })
  }
  return resolveRightFrameLabel({
    frame: activeFrame,
    conversations,
    activeConversationDetailTitle,
    artifactNames,
    groupedUi,
    locale,
    t,
  })
}
