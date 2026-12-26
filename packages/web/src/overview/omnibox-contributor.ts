import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { defineOmniboxContributor, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import type { OmniboxItem } from '../omnibox/types.js'

function buildOverviewPageItems({ t, assistantHomeConversationId }: OmniboxDomainBuildContext): OmniboxItem[] {
  const title = t('modals.palette.cmd.openOverview')
  const crumb = t('shell.overview.title')
  return [
    omniboxPageItem({
      id: 'builtin:open-assistant', surface: 'assistant', kind: 'page', title: t('shell.assistant.title'), icon: 'orbit',
      search: { primary: [t('shell.assistant.title'), 'My assistant', '我的助手'], aliases: ['个人助手', '首页', 'home', 'assistant'] },
      target: assistantHomeConversationId ? { kind: 'conversation', conversationId: assistantHomeConversationId } : { kind: 'assistant' },
    }),
    omniboxPageItem({
      id: 'builtin:open-overview', surface: 'overview', kind: 'page', title, icon: 'activity', emptyStateVisible: true,
      search: { primary: [title, 'Conversation overview', '会话总览'], aliases: ['overview', 'dashboard', 'lobby', 'status', '总览', '大堂', '态势', '全部会话'], exactTokens: ['overview'] },
      target: { kind: 'overview' },
    }),
    omniboxPageItem({
      id: 'builtin:overview-archived', surface: 'overview', kind: 'page', title: t('modals.omnibox.page.overviewArchived'), breadcrumb: [crumb], icon: 'archive',
      search: {
        primary: [t('modals.omnibox.page.overviewArchived'), 'Archived conversations', '已归档会话'],
        breadcrumb: [crumb, 'Conversation overview', '会话总览'],
        aliases: ['overview', 'archived', 'archive', 'bucket=archived', 'overview?bucket=archived', '归档', '已归档', '历史会话'],
        exactTokens: ['overview?bucket=archived'],
      },
      target: { kind: 'overview', params: { bucket: 'archived' } },
    }),
    omniboxPageItem({
      id: 'builtin:overview-attention', surface: 'overview', kind: 'page', title: t('modals.omnibox.page.overviewAttention'), breadcrumb: [crumb], icon: 'alert-circle',
      search: {
        primary: [t('modals.omnibox.page.overviewAttention'), 'Conversations needing attention', '需处理的会话'],
        breadcrumb: [crumb, 'Conversation overview', '会话总览'],
        aliases: ['overview', 'attention', 'needs_attention', 'blocked', 'error', 'approval', 'ask', '需处理', '待处理', '待审批', '告警'],
        exactTokens: ['overview?bucket=needs_attention'],
      },
      target: { kind: 'overview', params: { bucket: 'needs_attention' } },
    }),
  ]
}

export const overviewOmniboxModule = defineOmniboxContributor({
  id: 'overview',
  buildPageItems: buildOverviewPageItems,
  describeActiveSurface: (ctx) =>
    omniboxSurfaceSpec(ctx, 'assistant', {
      label: ctx.t('shell.assistant.title'), icon: 'orbit', sectionOrder: ['conversations', 'messages', 'pages', 'commands'],
    }) ?? omniboxSurfaceSpec(ctx, 'overview', {
      label: ctx.t('shell.overview.title'),
      icon: 'activity',
      sectionOrder: ['conversations', 'messages', 'files', 'pages', 'commands', 'resources'],
      emptyStateItems: buildOverviewPageItems(ctx).filter((i) => i.id !== 'builtin:open-overview'),
    }),
})
