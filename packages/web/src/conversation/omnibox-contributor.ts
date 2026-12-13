/**
 * Conversation & Agent Standby domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Local conversation items & curated recent conversations (prioritizing same profile
 *   on active `conversation` and `agent` standby surfaces while preserving attention triage)
 * - Active conversation & agent standby context commands (composer focus, model picker,
 *   process steps toggle, workbench toggle)
 * - Active conversation workbench panel commands (`artifacts` + scoped plugin panels)
 * - Async FTS5 message hit mapper (`buildAsyncMessageItems`)
 * - Active surface specs for `conversation` and `agent`
 */
import {
  resolveLocalizedText,
  type ConversationSummary,
  type SearchHit,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesUiScope } from '../lib/types.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings, extractLocalizedStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem, SearchHighlightSpan } from '../omnibox/types.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import {
  formatModShortcut,
  selectRecentConversationsForPalette,
  type HelmxShortcutDetail,
} from '../shell/shortcuts-model.js'
import { WORKBENCH_ARTIFACTS_TAB_ID } from './workbench-model.js'

export type OmniboxMessageHit = SearchHit & {
  highlights?: ReadonlyArray<SearchHighlightSpan>
}

const RECENT_CONVERSATION_LIMIT = 5
const WORKBENCH_EMPTY_STATE_LIMIT = 4

function resolveAttentionTier(
  conversation: ConversationSummary,
  background: ConversationBackgroundIndex,
): number {
  if (conversation.status === 'error' || conversation.status === 'blocked') return 0
  const bgActive = background.get(conversation.id)?.active === true
  if (conversation.status === 'done' && conversation.unread === true && !bgActive) return 1
  if (conversation.status === 'working' || bgActive) return 2
  return 3
}

/**
 * Selects up to `limit` recent conversations for empty-state recall.
 * Preserves urgent attention triage (`error` / `blocked` / unread `done`) strictly first;
 * within equal attention tiers (and among normal idle/working conversations), prioritizes
 * conversations sharing `preferredProfileId` when on `conversation` or `agent` standby.
 */
export function buildRecentConversationItems(
  conversations: ReadonlyArray<ConversationSummary>,
  activeConversationId: number | undefined,
  background: ConversationBackgroundIndex,
  t: WebMessageTranslator,
  preferredProfileId?: string,
): OmniboxItem[] {
  const poolLimit =
    preferredProfileId !== undefined ? Math.max(RECENT_CONVERSATION_LIMIT, conversations.length) : RECENT_CONVERSATION_LIMIT
  const candidates = selectRecentConversationsForPalette(
    conversations,
    activeConversationId,
    poolLimit,
    background,
  )

  const ordered =
    preferredProfileId !== undefined
      ? candidates
          .slice()
          .sort((a, b) => {
            const tierA = resolveAttentionTier(a, background)
            const tierB = resolveAttentionTier(b, background)
            if (tierA !== tierB) return tierA - tierB
            const sameA = a.profileId === preferredProfileId ? 0 : 1
            const sameB = b.profileId === preferredProfileId ? 0 : 1
            if (sameA !== sameB) return sameA - sameB
            if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
            return b.id - a.id
          })
          .slice(0, RECENT_CONVERSATION_LIMIT)
      : candidates.slice(0, RECENT_CONVERSATION_LIMIT)

  return ordered.map((conv) => ({
    id: `conv:${conv.id}`,
    kind: 'conversation',
    scope: 'conversations',
    group: 'recent',
    title: conv.title.trim() || t('shell.conversationFallback', { id: conv.id }),
    subtitle: t('modals.palette.recentSnippet', { id: conv.id, profileId: conv.profileId }),
    metaText: `#${conv.id}`,
    conv,
    emptyStateVisible: true,
    recentEligible: true,
    affinity: {
      surfaces: ['overview'],
      conversationId: conv.id,
      profileId: conv.profileId,
    },
    searchTerms: {
      primary: dedupeStrings([conv.title]),
      aliases: dedupeStrings([conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? [])]),
      exactTokens: [`#${conv.id}`],
    },
    intent: { type: 'navigate', target: { kind: 'conversation', conversationId: conv.id } },
  }))
}

export function buildLocalConversationItems(
  conversations: ReadonlyArray<ConversationSummary>,
  t: WebMessageTranslator,
): OmniboxItem[] {
  return conversations.map((conv) => ({
    id: `conv:${conv.id}`,
    kind: 'conversation',
    scope: 'conversations',
    group: 'conversations',
    title: conv.title.trim() || t('shell.conversationFallback', { id: conv.id }),
    subtitle: t('modals.palette.convSnippet', { id: conv.id, profileId: conv.profileId }),
    metaText: `#${conv.id}`,
    conv,
    recentEligible: true,
    affinity: {
      surfaces: ['overview'],
      conversationId: conv.id,
      profileId: conv.profileId,
    },
    searchTerms: {
      primary: dedupeStrings([conv.title]),
      aliases: dedupeStrings([conv.profileId, `#${conv.id}`, String(conv.id), ...(conv.tags ?? [])]),
      exactTokens: [`#${conv.id}`],
    },
    intent: { type: 'navigate', target: { kind: 'conversation', conversationId: conv.id } },
  }))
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
    const entryId =
      typeof hit.entryId === 'number' && Number.isSafeInteger(hit.entryId) && hit.entryId > 0
        ? String(hit.entryId)
        : ''
    const key = `${hit.conversationId}:${entryId}`
    if (seen.has(key)) continue
    seen.add(key)

    const conv = convById.get(hit.conversationId)
    const title =
      hit.title?.trim() ||
      conv?.title?.trim() ||
      t('shell.conversationFallback', { id: hit.conversationId })
    const subtitle =
      hit.snippet ||
      (conv !== undefined
        ? t('modals.palette.convSnippet', { id: hit.conversationId, profileId: conv.profileId })
        : '')
    const isCurrentConv = activeConversationId !== undefined && hit.conversationId === activeConversationId

    out.push({
      id: `msg:${key}`,
      kind: 'message',
      scope: 'conversations',
      group: 'messages',
      title,
      ...(subtitle !== '' ? { subtitle } : {}),
      metaText: `#${hit.conversationId}`,
      icon: 'message-square',
      ...(conv !== undefined ? { conv } : {}),
      ...(hit.highlights !== undefined ? { snippetHighlights: hit.highlights } : {}),
      isAsync: true,
      ...(isCurrentConv ? { contextMatch: 'primary' as const } : {}),
      affinity: {
        surfaces: ['conversation', 'overview'],
        conversationId: hit.conversationId,
        ...(conv?.profileId !== undefined ? { profileId: conv.profileId } : {}),
      },
      searchTerms: {
        primary: [title],
        aliases: [subtitle, `#${hit.conversationId}`],
      },
      intent: {
        type: 'navigate',
        target: { kind: 'conversation', conversationId: hit.conversationId },
        ...(entryId !== '' ? { highlightEntryId: entryId } : {}),
      },
    })
  }

  return out
}

function buildWorkbenchCommandItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { activeTarget, activePanel, activeConversation, activeSurface, groupedUi, plugins, locale, t } = ctx
  const items: OmniboxItem[] = []

  // Keep `focus-composer` searchable in Commands without cluttering empty-state top rows
  // (pressing Esc already returns focus to composer, and Mod+I focuses it directly).
  if (activeTarget.kind === 'conversation' || activeTarget.kind === 'agent') {
    items.push({
      id: 'builtin:focus-composer',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title: t('modals.palette.cmd.focusComposer'),
      shortcut: formatModShortcut('I'),
      icon: 'message-square',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: {
        surfaces: ['conversation', 'agent'],
        ...(activeConversation !== undefined ? { conversationId: activeConversation.id } : {}),
        ...(activeSurface.profileId !== undefined ? { profileId: activeSurface.profileId } : {}),
      },
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.focusComposer'), 'Focus message input', '聚焦对话框']),
        aliases: ['focus', 'composer', 'input', 'chat', 'message', '聚焦', '输入', '对话框'],
      },
      intent: {
        type: 'run',
        skipCloseAutoFocus: true,
        run: () => {
          const detail: HelmxShortcutDetail = { action: 'focus-composer', panel: activePanel }
          const dispatch = (): void => {
            window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
          }
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(dispatch)
          else setTimeout(dispatch, 0)
        },
      },
    })
  }

  if (activeConversation === undefined) return items

  const pluginById = new Map(plugins.map((p) => [p.id, p] as const))
  const workbenchCrumb = t('modals.omnibox.crumb.workbench')

  const artifactsLabel = t('conv.workbench.artifactsTab')
  items.push({
    id: `workbench:${WORKBENCH_ARTIFACTS_TAB_ID}`,
    kind: 'command',
    scope: 'commands',
    group: 'commands',
    title: t('modals.omnibox.cmd.openWorkbenchTab', { label: artifactsLabel }),
    breadcrumb: [workbenchCrumb],
    icon: 'package',
    emptyStateVisible: false,
    recentEligible: true,
    affinity: {
      surfaces: ['conversation'],
      conversationId: activeConversation.id,
    },
    searchTerms: {
      primary: dedupeStrings([
        t('modals.omnibox.cmd.openWorkbenchTab', { label: artifactsLabel }),
        artifactsLabel,
        'Artifacts',
        '产物',
      ]),
      breadcrumb: dedupeStrings([workbenchCrumb, 'Workbench', '工作台']),
      aliases: ['workbench', 'artifacts', 'files', 'attachments', '工作台', '产物', '附件'],
    },
    intent: {
      type: 'workbench',
      tab: WORKBENCH_ARTIFACTS_TAB_ID,
      conversationId: activeConversation.id,
    },
  })

  for (const panel of groupedUi.workbenchPanels) {
    if (!matchesUiScope(activeConversation, panel.spec.scope)) continue
    const plugin = pluginById.get(panel.pluginId)
    const pluginName =
      plugin !== undefined ? resolveLocalizedText(plugin.name, locale) || panel.pluginId : panel.pluginId
    const label = resolveLocalizedText(panel.spec.label, locale) || panel.spec.id
    const tabId = `plugin:${panel.pluginId}/${panel.spec.id}`

    items.push({
      id: `workbench:${panel.pluginId}/${panel.spec.id}`,
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title: t('modals.omnibox.cmd.openWorkbenchTab', { label }),
      breadcrumb: [workbenchCrumb, pluginName],
      icon: panel.spec.icon ?? 'panel-right',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: {
        surfaces: ['conversation'],
        conversationId: activeConversation.id,
        pluginId: panel.pluginId,
      },
      searchTerms: {
        primary: dedupeStrings([
          t('modals.omnibox.cmd.openWorkbenchTab', { label }),
          label,
          ...extractLocalizedStrings(panel.spec.label),
          panel.spec.id,
        ]),
        breadcrumb: dedupeStrings([
          workbenchCrumb,
          pluginName,
          ...(plugin !== undefined ? extractLocalizedStrings(plugin.name) : []),
          'Workbench',
          '工作台',
        ]),
        aliases: dedupeStrings([
          panel.pluginId,
          `${panel.pluginId}/${panel.spec.id}`,
          'workbench',
          'panel',
          'drawer',
          '工作台',
          '面板',
        ]),
      },
      intent: {
        type: 'workbench',
        tab: tabId,
        conversationId: activeConversation.id,
      },
    })
  }

  return items
}

function buildConversationContextCommands(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { activeTarget, activePanel, activeConversation, activeSurface, workbenchOpen, setWorkbenchOpen, t } = ctx
  const list: OmniboxItem[] = []

  if (activeTarget.kind === 'conversation' || activeTarget.kind === 'agent') {
    const sharedAffinity = {
      surfaces: ['conversation', 'agent'] as const,
      ...(activeConversation !== undefined ? { conversationId: activeConversation.id } : {}),
      ...(activeSurface.profileId !== undefined ? { profileId: activeSurface.profileId } : {}),
    }

    list.push({
      id: 'builtin:toggle-model-picker',
      kind: 'command',
      scope: 'commands',
      group: 'context',
      title: t('modals.palette.cmd.toggleModelPicker'),
      shortcut: 'Ctrl+L',
      icon: 'sparkles',
      emptyStateVisible: true,
      affinity: sharedAffinity,
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.toggleModelPicker'), 'Switch current model', '切换当前模型']),
        aliases: ['model', 'picker', 'switch model', '模型', '切换模型'],
      },
      intent: {
        type: 'run',
        skipCloseAutoFocus: true,
        run: () => {
          const detail: HelmxShortcutDetail = { action: 'toggle-model-picker', panel: activePanel }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        },
      },
    })
  }

  if (activeTarget.kind === 'conversation') {
    list.push({
      id: 'builtin:toggle-process-groups',
      kind: 'command',
      scope: 'commands',
      group: 'context',
      title: t('modals.palette.cmd.toggleProcessGroups'),
      shortcut: 'Ctrl+O',
      icon: 'list-tree',
      emptyStateVisible: true,
      affinity: {
        surfaces: ['conversation'],
        conversationId: activeTarget.conversationId,
      },
      searchTerms: {
        primary: dedupeStrings([
          t('modals.palette.cmd.toggleProcessGroups'),
          'Expand / collapse recent process steps',
          '展开 / 收起最近过程步骤',
        ]),
        aliases: ['process', 'thinking', 'tools', 'collapse', 'expand', '过程', '思考', '工具', '收起', '展开'],
      },
      intent: {
        type: 'run',
        run: () => {
          const detail: HelmxShortcutDetail = { action: 'toggle-process-groups', panel: activePanel }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        },
      },
    })
  }

  if (activeTarget.kind === 'conversation' || workbenchOpen) {
    const wbTitle = workbenchOpen
      ? t('modals.palette.cmd.closeWorkbench')
      : t('modals.palette.cmd.openWorkbench')
    list.push({
      id: 'builtin:toggle-workbench',
      kind: 'command',
      scope: 'commands',
      group: 'context',
      title: wbTitle,
      shortcut: formatModShortcut('J'),
      icon: 'panel-right',
      statusBadge: {
        label: workbenchOpen ? t('modals.omnibox.status.open') : t('modals.omnibox.status.closed'),
        tone: workbenchOpen ? 'accent' : 'neutral',
      },
      emptyStateVisible: true,
      affinity: {
        surfaces: ['conversation'],
        ...(activeTarget.kind === 'conversation' ? { conversationId: activeTarget.conversationId } : {}),
      },
      searchTerms: {
        primary: dedupeStrings([wbTitle, 'Open workbench drawer', 'Close workbench drawer', '打开右侧工作台', '关闭右侧工作台']),
        aliases: ['workbench', 'drawer', 'artifacts', '工作台', '产物'],
      },
      intent: {
        type: 'run',
        run: () => setWorkbenchOpen(!workbenchOpen),
      },
    })
  }

  return list
}

function describeConversationSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  const { activeSurface, activeConversation, profiles, conversations, background, t } = ctx

  if (activeSurface.kind === 'conversation') {
    const convId = activeSurface.conversationId ?? 0
    const label = activeConversation?.title.trim() || t('shell.conversationFallback', { id: convId })
    const workbenchEmptyItems = buildWorkbenchCommandItems(ctx).slice(0, WORKBENCH_EMPTY_STATE_LIMIT)
    return {
      surface: activeSurface,
      label,
      icon: 'message-square',
      sectionOrder: ['conversations', 'files', 'messages', 'commands', 'pages', 'resources'],
      ...(workbenchEmptyItems.length > 0 ? { emptyStateItems: workbenchEmptyItems } : {}),
    }
  }

  if (activeSurface.kind === 'agent') {
    const profileId = activeSurface.profileId
    const profile = profileId !== undefined ? profiles.find((p) => p.id === profileId) : undefined
    const label = profile?.name?.trim() || profileId || t('shell.center.profiles')
    const sameProfileRecent =
      profileId !== undefined
        ? buildRecentConversationItems(conversations, undefined, background, t, profileId).filter(
            (item) => item.conv?.profileId === profileId,
          )
        : []
    return {
      surface: activeSurface,
      label,
      icon: 'bot',
      sectionOrder: ['conversations', 'commands', 'pages', 'files', 'messages', 'resources'],
      ...(sameProfileRecent.length > 0 ? { emptyStateItems: sameProfileRecent } : {}),
    }
  }

  return null
}

export const conversationOmniboxModule: OmniboxDomainModule = {
  id: 'conversation',
  buildContextCommands: buildConversationContextCommands,
  buildCommandItems: buildWorkbenchCommandItems,
  buildConversationItems: (ctx) => buildLocalConversationItems(ctx.conversations, ctx.t),
  buildRecentConversationItems: (ctx) => {
    const preferredProfileId =
      ctx.activeSurface.kind === 'conversation' || ctx.activeSurface.kind === 'agent'
        ? ctx.activeSurface.profileId
        : undefined
    return buildRecentConversationItems(
      ctx.conversations,
      ctx.activeConversation?.id,
      ctx.background,
      ctx.t,
      preferredProfileId,
    )
  },
  describeActiveSurface: describeConversationSurface,
}
