import { isPaneGroupTab } from '../shell/pane-actions.js'
import { resolveLocalizedText, type ConversationSummary, type SearchHit } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesUiScope } from '../lib/types.js'
import { defineOmniboxContributor, omniboxCommandItem } from '../omnibox/center-items.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { dedupeStrings, extractLocalizedStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem, SearchHighlightSpan } from '../omnibox/types.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { formatModShortcut, selectRecentConversationsForPalette, type HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { WORKBENCH_ARTIFACTS_TAB_ID } from './workbench-model.js'

export type OmniboxMessageHit = SearchHit & { highlights?: ReadonlyArray<SearchHighlightSpan> }

const RECENT_CONVERSATION_LIMIT = 5
const WORKBENCH_EMPTY_STATE_LIMIT = 4

function resolveAttentionTier(c: ConversationSummary, bg: ConversationBackgroundIndex): number {
  if (c.status === 'error' || c.status === 'blocked') return 0
  const bgActive = bg.get(c.id)?.active === true
  if (c.status === 'done' && c.unread === true && !bgActive) return 1
  return c.status === 'working' || bgActive ? 2 : 3
}

function makeConversationItem(conv: ConversationSummary, group: 'recent' | 'conversations', t: WebMessageTranslator): OmniboxItem {
  return {
    id: `conv:${conv.id}`,
    kind: 'conversation',
    scope: 'conversations',
    group,
    title: conv.title.trim() || t('conv.labelWithId', { id: conv.id }),
    subtitle: t(group === 'recent' ? 'modals.palette.recentSnippet' : 'modals.palette.convSnippet', { id: conv.id, profileId: conv.profileId }),
    metaText: `#${conv.id}`,
    conv,
    ...(group === 'recent' ? { emptyStateVisible: true } : {}),
    recentEligible: true,
    affinity: { surfaces: ['overview'], conversationId: conv.id, profileId: conv.profileId },
    searchTerms: {
      primary: dedupeStrings([conv.title]),
      aliases: dedupeStrings([conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? [])]),
      exactTokens: [`#${conv.id}`],
    },
    intent: { type: 'navigate', target: { kind: 'conversation', conversationId: conv.id } },
  }
}

export function buildRecentConversationItems(
  conversations: ReadonlyArray<ConversationSummary>,
  activeConversationId: number | undefined,
  background: ConversationBackgroundIndex,
  t: WebMessageTranslator,
  preferredProfileId?: string,
): OmniboxItem[] {
  const poolLimit = preferredProfileId !== undefined ? Math.max(RECENT_CONVERSATION_LIMIT, conversations.length) : RECENT_CONVERSATION_LIMIT
  const candidates = selectRecentConversationsForPalette(conversations, activeConversationId, poolLimit, background)
  const ordered = preferredProfileId !== undefined
    ? candidates.slice().sort((a, b) =>
        resolveAttentionTier(a, background) - resolveAttentionTier(b, background)
        || (a.profileId === preferredProfileId ? 0 : 1) - (b.profileId === preferredProfileId ? 0 : 1)
        || b.updatedAt - a.updatedAt
        || b.id - a.id,
      ).slice(0, RECENT_CONVERSATION_LIMIT)
    : candidates.slice(0, RECENT_CONVERSATION_LIMIT)
  return ordered.map((c) => makeConversationItem(c, 'recent', t))
}

export function buildLocalConversationItems(conversations: ReadonlyArray<ConversationSummary>, t: WebMessageTranslator): OmniboxItem[] {
  return conversations.map((c) => makeConversationItem(c, 'conversations', t))
}

export function buildAsyncMessageItems(
  hits: ReadonlyArray<OmniboxMessageHit>,
  conversations: ReadonlyArray<ConversationSummary>,
  t: WebMessageTranslator,
  activeConversationId?: number,
): OmniboxItem[] {
  const convById = new Map(conversations.map((c) => [c.id, c] as const))
  const seen = new Set<string>()
  const out: OmniboxItem[] = []
  for (const hit of hits) {
    const entryId = typeof hit.entryId === 'number' && Number.isSafeInteger(hit.entryId) && hit.entryId > 0 ? hit.entryId : undefined
    const key = `${hit.conversationId}:${entryId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    const conv = convById.get(hit.conversationId)
    const title = hit.title?.trim() || conv?.title?.trim() || t('conv.labelWithId', { id: hit.conversationId })
    const subtitle = hit.snippet || (conv ? t('modals.palette.convSnippet', { id: hit.conversationId, profileId: conv.profileId }) : '')
    out.push({
      id: `msg:${key}`, kind: 'message', scope: 'conversations', group: 'messages', title,
      ...(subtitle ? { subtitle } : {}), metaText: `#${hit.conversationId}`, icon: 'message-square',
      ...(conv ? { conv } : {}), ...(hit.highlights !== undefined ? { snippetHighlights: hit.highlights } : {}),
      isAsync: true,
      ...(activeConversationId !== undefined && hit.conversationId === activeConversationId ? { contextMatch: 'primary' as const } : {}),
      affinity: { surfaces: ['conversation', 'overview'], conversationId: hit.conversationId, ...(conv?.profileId !== undefined ? { profileId: conv.profileId } : {}) },
      searchTerms: { primary: [title], aliases: [subtitle, `#${hit.conversationId}`] },
      intent: { type: 'navigate', target: { kind: 'conversation', conversationId: hit.conversationId }, ...(entryId ? { highlightEntryId: entryId } : {}) },
    })
  }
  return out
}

const dispatchShortcut = (detail: HelmxShortcutDetail) => {
  window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
}

function buildWorkbenchCommandItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { activeTarget, activePanel, activePaneId, activeConversation, activeSurface, groupedUi, plugins, locale, t } = ctx
  const items: OmniboxItem[] = []
  if (activeTarget.kind === 'conversation' || activeTarget.kind === 'agent') {
    items.push(omniboxCommandItem({
      id: 'builtin:focus-composer', title: t('modals.palette.cmd.focusComposer'), shortcut: formatModShortcut('I'), icon: 'message-square', recentEligible: true,
      affinity: { surfaces: ['conversation', 'agent'], ...(activeConversation ? { conversationId: activeConversation.id } : {}), ...(activeSurface.profileId ? { profileId: activeSurface.profileId } : {}) },
      search: { primary: [t('modals.palette.cmd.focusComposer'), 'Focus message input', '聚焦对话框'], aliases: ['focus', 'composer', 'input', 'chat', 'message', '聚焦', '输入', '对话框'] },
      intent: {
        type: 'run', skipCloseAutoFocus: true,
        run: () => {
          const run = () => dispatchShortcut({ action: 'focus-composer', panel: activePanel, ...(activePaneId ? { paneId: activePaneId } : {}) })
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
          else setTimeout(run, 0)
        },
      },
    }))
  }
  if (!activeConversation) return items
  const pluginById = new Map(plugins.map((p) => [p.id, p] as const))
  const wbCrumb = t('common.workbench')
  const artifactsLabel = t('conv.workbench.artifactsTab')
  items.push(omniboxCommandItem({
    id: `workbench:${WORKBENCH_ARTIFACTS_TAB_ID}`, title: t('modals.omnibox.cmd.openWorkbenchTab', { label: artifactsLabel }),
    breadcrumb: [wbCrumb], icon: 'package', recentEligible: true,
    affinity: { surfaces: ['conversation'], conversationId: activeConversation.id },
    search: { primary: [t('modals.omnibox.cmd.openWorkbenchTab', { label: artifactsLabel }), artifactsLabel, 'Artifacts', '产物'], breadcrumb: [wbCrumb, 'Workbench', '工作台'], aliases: ['workbench', 'artifacts', 'files', 'attachments', '工作台', '产物', '附件'] },
    intent: { type: 'workbench', tab: WORKBENCH_ARTIFACTS_TAB_ID, conversationId: activeConversation.id },
  }))
  for (const panel of groupedUi.workbenchPanels) {
    if (!matchesUiScope(activeConversation, panel.spec.scope)) continue
    const plugin = pluginById.get(panel.pluginId)
    const pName = plugin ? resolveLocalizedText(plugin.name, locale) || panel.pluginId : panel.pluginId
    const label = resolveLocalizedText(panel.spec.label, locale) || panel.spec.id
    items.push(omniboxCommandItem({
      id: `workbench:${panel.pluginId}/${panel.spec.id}`, title: t('modals.omnibox.cmd.openWorkbenchTab', { label }),
      breadcrumb: [wbCrumb, pName], icon: panel.spec.icon ?? 'panel-right', recentEligible: true,
      affinity: { surfaces: ['conversation'], conversationId: activeConversation.id, pluginId: panel.pluginId },
      search: {
        primary: [t('modals.omnibox.cmd.openWorkbenchTab', { label }), label, ...extractLocalizedStrings(panel.spec.label), panel.spec.id],
        breadcrumb: [wbCrumb, pName, ...(plugin ? extractLocalizedStrings(plugin.name) : []), 'Workbench', '工作台'],
        aliases: [panel.pluginId, `${panel.pluginId}/${panel.spec.id}`, 'workbench', 'panel', 'drawer', '工作台', '面板'],
      },
      intent: { type: 'workbench', tab: `plugin:${panel.pluginId}/${panel.spec.id}`, conversationId: activeConversation.id },
    }))
  }
  return items
}

function buildConversationContextCommands(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { activeTarget, activePanel, activePaneId, activeConversation, activeSurface, workbenchOpen, setWorkbenchOpen, t } = ctx
  const list: OmniboxItem[] = []
  if (activeTarget.kind === 'conversation' || activeTarget.kind === 'agent') {
    list.push(omniboxCommandItem({
      id: 'builtin:toggle-model-picker', group: 'context', title: t('modals.palette.cmd.toggleModelPicker'), shortcut: 'Ctrl+L', icon: 'sparkles', emptyStateVisible: true,
      affinity: { surfaces: ['conversation', 'agent'], ...(activeConversation ? { conversationId: activeConversation.id } : {}), ...(activeSurface.profileId ? { profileId: activeSurface.profileId } : {}) },
      search: { primary: [t('modals.palette.cmd.toggleModelPicker'), 'Switch current model', '切换当前模型'], aliases: ['model', 'picker', 'switch model', '模型', '切换模型'] },
      intent: { type: 'run', skipCloseAutoFocus: true, run: () => dispatchShortcut({ action: 'toggle-model-picker', panel: activePanel, ...(activePaneId ? { paneId: activePaneId } : {}) }) },
    }))
  }
  if (activeTarget.kind === 'conversation') {
    list.push(omniboxCommandItem({
      id: 'builtin:toggle-process-groups', group: 'context', title: t('modals.palette.cmd.toggleProcessGroups'), shortcut: 'Ctrl+O', icon: 'list-tree', emptyStateVisible: true,
      affinity: { surfaces: ['conversation'], conversationId: activeTarget.conversationId },
      search: { primary: [t('modals.palette.cmd.toggleProcessGroups'), 'Expand / collapse recent process steps', '展开 / 收起最近过程步骤'], aliases: ['process', 'thinking', 'tools', 'collapse', 'expand', '过程', '思考', '工具', '收起', '展开'] },
      intent: { type: 'run', run: () => dispatchShortcut({ action: 'toggle-process-groups', panel: activePanel, ...(activePaneId ? { paneId: activePaneId } : {}) }) },
    }))
  }
  if (!isPaneGroupTab(ctx.workspaceTabs?.strip.activeKey ?? '') && (activeTarget.kind === 'conversation' || workbenchOpen)) {
    const wbTitle = t(workbenchOpen ? 'modals.palette.cmd.closeWorkbench' : 'modals.palette.cmd.openWorkbench')
    list.push(omniboxCommandItem({
      id: 'builtin:toggle-workbench', group: 'context', title: wbTitle, shortcut: formatModShortcut('J'), icon: 'panel-right', emptyStateVisible: true,
      statusBadge: { label: t(workbenchOpen ? 'modals.omnibox.status.open' : 'modals.omnibox.status.closed'), tone: workbenchOpen ? 'accent' : 'neutral' },
      affinity: { surfaces: ['conversation'], ...(activeTarget.kind === 'conversation' ? { conversationId: activeTarget.conversationId } : {}) },
      search: { primary: [wbTitle, 'Open workbench drawer', 'Close workbench drawer', '打开右侧工作台', '关闭右侧工作台'], aliases: ['workbench', 'drawer', 'artifacts', '工作台', '产物'] },
      intent: { type: 'run', run: () => setWorkbenchOpen(!workbenchOpen) },
    }))
  }
  return list
}

function describeConversationSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  const { activeSurface, activeConversation, profiles, conversations, background, t } = ctx
  if (activeSurface.kind === 'conversation') {
    const label = activeConversation?.title.trim() || t('conv.labelWithId', { id: activeSurface.conversationId ?? 0 })
    const emptyStateItems = buildWorkbenchCommandItems(ctx).slice(0, WORKBENCH_EMPTY_STATE_LIMIT)
    return { surface: activeSurface, label, icon: 'message-square', sectionOrder: ['conversations', 'files', 'messages', 'commands', 'pages', 'resources'], ...(emptyStateItems.length > 0 ? { emptyStateItems } : {}) }
  }
  if (activeSurface.kind === 'agent') {
    const profileId = activeSurface.profileId
    const label = profiles.find((p) => p.id === profileId)?.name?.trim() || profileId || t('shell.center.profiles')
    const sameProfile = profileId ? buildRecentConversationItems(conversations, undefined, background, t, profileId).filter((i) => i.conv?.profileId === profileId) : []
    return { surface: activeSurface, label, icon: 'bot', sectionOrder: ['conversations', 'commands', 'pages', 'files', 'messages', 'resources'], ...(sameProfile.length > 0 ? { emptyStateItems: sameProfile } : {}) }
  }
  return null
}

export const conversationOmniboxModule = defineOmniboxContributor({
  id: 'conversation',
  buildContextCommands: buildConversationContextCommands,
  buildCommandItems: buildWorkbenchCommandItems,
  buildConversationItems: (ctx) => buildLocalConversationItems(ctx.conversations, ctx.t),
  buildRecentConversationItems: (ctx) => buildRecentConversationItems(
    ctx.conversations, ctx.activeConversation?.id, ctx.background, ctx.t,
    ctx.activeSurface.kind === 'conversation' || ctx.activeSurface.kind === 'agent' ? ctx.activeSurface.profileId : undefined,
  ),
  describeActiveSurface: describeConversationSurface,
})
