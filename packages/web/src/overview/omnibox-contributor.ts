import type { OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { omniboxPageItem } from '../omnibox/center-items.js'
import type { OmniboxItem } from '../omnibox/types.js'

function buildOverviewPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { t } = ctx
  const overviewTitle = t('modals.palette.cmd.openOverview')
  const overviewCrumb = t('shell.overview.title')

  return [
    omniboxPageItem({
      id: 'builtin:open-overview',
      surface: 'overview',
      kind: 'page',
      title: overviewTitle,
      icon: 'activity',
      emptyStateVisible: true,
      search: {
        primary: [overviewTitle, 'Conversation overview', '会话总览'],
        aliases: ['overview', 'dashboard', 'lobby', 'status', '总览', '大堂', '态势', '全部会话'],
        exactTokens: ['overview'],
      },
      target: { kind: 'overview' },
    }),
    omniboxPageItem({
      id: 'builtin:overview-archived',
      surface: 'overview',
      kind: 'page',
      title: t('modals.omnibox.page.overviewArchived'),
      breadcrumb: [overviewCrumb],
      icon: 'archive',
      search: {
        primary: [t('modals.omnibox.page.overviewArchived'), 'Archived conversations', '已归档会话'],
        breadcrumb: [overviewCrumb, 'Conversation overview', '会话总览'],
        aliases: ['overview', 'archived', 'archive', 'bucket=archived', 'overview?bucket=archived', '归档', '已归档', '历史会话'],
        exactTokens: ['overview?bucket=archived'],
      },
      target: { kind: 'overview', params: { bucket: 'archived' } },
    }),
    omniboxPageItem({
      id: 'builtin:overview-attention',
      surface: 'overview',
      kind: 'page',
      title: t('modals.omnibox.page.overviewAttention'),
      breadcrumb: [overviewCrumb],
      icon: 'alert-circle',
      search: {
        primary: [t('modals.omnibox.page.overviewAttention'), 'Conversations needing attention', '需处理的会话'],
        breadcrumb: [overviewCrumb, 'Conversation overview', '会话总览'],
        aliases: ['overview', 'attention', 'needs_attention', 'blocked', 'error', 'approval', 'ask', '需处理', '待处理', '待审批', '告警'],
        exactTokens: ['overview?bucket=needs_attention'],
      },
      target: { kind: 'overview', params: { bucket: 'needs_attention' } },
    }),
  ]
}

export const overviewOmniboxModule: OmniboxDomainModule = {
  id: 'overview',
  buildPageItems: buildOverviewPageItems,
  describeActiveSurface: (ctx) =>
    ctx.activeSurface.kind !== 'overview'
      ? null
      : {
          surface: ctx.activeSurface,
          label: ctx.t('shell.overview.title'),
          icon: 'activity',
          sectionOrder: ['conversations', 'messages', 'files', 'pages', 'commands', 'resources'],
          emptyStateItems: buildOverviewPageItems(ctx).filter(
            (i) => i.id === 'builtin:overview-attention' || i.id === 'builtin:overview-archived',
          ),
        },
}
