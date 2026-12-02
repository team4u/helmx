/**
 * Pure display & sizing derivation helpers for RightStageShell and App:
 * resolves human labels, workbench panel metadata (`layout` / `preferredWidth`),
 * and non-shrinking initial split ratios for desktop inline right stages.
 */
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type WorkbenchPanelLayout,
  type WorkbenchPanelSpec,
  type WorkbenchPanelWidth,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { topRightStageFrame } from '../lib/right-stage-model.js'
import type { GroupedUiSpecs, RightStageFrame } from '../lib/types.js'
import { COMPACT_WORKBENCH_SPLIT_RATIO, DEFAULT_SPLIT_RATIO } from '../shell/split-ratio-model.js'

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
 * - Wide workbench, conversation, screen, overview, agent, or center -> 0.5 (50/50)
 */
export function resolveInitialRightStageRatio(
  stack: readonly RightStageFrame[],
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>,
): number {
  const top = topRightStageFrame(stack)
  if (top === undefined) return DEFAULT_SPLIT_RATIO
  if (top.kind === 'workbench') {
    const meta = resolveRightWorkbenchTabMeta(top.tab, groupedUi)
    return meta.preferredWidth === 'wide' ? DEFAULT_SPLIT_RATIO : COMPACT_WORKBENCH_SPLIT_RATIO
  }
  return DEFAULT_SPLIT_RATIO
}

/**
 * Whether transitioning onto `top` while already open should auto-widen the right
 * stage to at least 50% (`0.5` primary share) when the user has not saved a manual ratio.
 * Never shrinks an already wide split during a session.
 */
export function shouldAutoWidenRightStage(
  top: RightStageFrame | undefined,
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>,
): boolean {
  if (top === undefined) return false
  if (top.kind === 'workbench') {
    return resolveRightWorkbenchTabMeta(top.tab, groupedUi).preferredWidth === 'wide'
  }
  if (top.kind === 'conversation') {
    if (top.tab === undefined) return true
    return resolveRightWorkbenchTabMeta(top.tab, groupedUi).preferredWidth === 'wide'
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

export function resolveRightFrameLabel(input: {
  frame: RightStageFrame
  conversations: ReadonlyArray<ConversationSummary>
  topConversationDetailTitle?: string
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>
  locale: HelmxLocale
  t: WebMessageTranslator
}): string {
  const { frame, conversations, topConversationDetailTitle, groupedUi, locale, t } = input
  switch (frame.kind) {
    case 'conversation': {
      const conv = conversations.find((c) => c.id === frame.conversationId)
      const title = meaningfulConversationTitle(conv?.title) ?? meaningfulConversationTitle(topConversationDetailTitle)
      return title !== undefined
        ? t('conv.rightStage.convLabelWithName', { id: frame.conversationId, title })
        : t('conv.rightStage.convLabel', { id: frame.conversationId })
    }
    case 'workbench': {
      const meta = resolveRightWorkbenchTabMeta(frame.tab, groupedUi)
      if (meta.spec !== undefined) {
        return resolveLocalizedText(meta.spec.label, locale)
      }
      return t('conv.rightStage.workbenchLabel')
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

export function resolveRightStageAriaLabel(input: {
  topFrame: RightStageFrame
  conversations: ReadonlyArray<ConversationSummary>
  topConversationDetailTitle?: string
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'workbenchPanels'>
  locale: HelmxLocale
  t: WebMessageTranslator
}): string {
  const { topFrame, conversations, topConversationDetailTitle, groupedUi, locale, t } = input
  if (topFrame.kind === 'conversation') {
    const conv = conversations.find((c) => c.id === topFrame.conversationId)
    const title = meaningfulConversationTitle(conv?.title) ?? meaningfulConversationTitle(topConversationDetailTitle)
    return title !== undefined
      ? t('conv.rightStage.convAriaWithName', { id: topFrame.conversationId, title })
      : t('conv.rightStage.convAria', { id: topFrame.conversationId })
  }
  if (topFrame.kind === 'workbench') {
    return t('conv.rightStage.workbenchAria')
  }
  return resolveRightFrameLabel({ frame: topFrame, conversations, groupedUi, locale, t })
}
