/**
 * Conversation Overview domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Overview page + `archived` and `needs_attention` bucket sub-views
 * - Overview surface spec prioritizing conversations/messages and bucket jumps
 */
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'

function buildOverviewPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { t } = ctx
  const overviewTitle = t('modals.palette.cmd.openOverview')
  const overviewCrumb = t('shell.overview.title')

  return [
    {
      id: 'builtin:open-overview',
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: overviewTitle,
      icon: 'activity',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: { surfaces: ['overview'] },
      searchTerms: {
        primary: dedupeStrings([overviewTitle, 'Conversation overview', '会话总览']),
        aliases: ['overview', 'dashboard', 'lobby', 'status', '总览', '大堂', '态势', '全部会话'],
        exactTokens: ['overview'],
      },
      intent: { type: 'navigate', target: { kind: 'overview' } },
    },
    {
      id: 'builtin:overview-archived',
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: t('modals.omnibox.page.overviewArchived'),
      breadcrumb: [overviewCrumb],
      icon: 'archive',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: { surfaces: ['overview'] },
      searchTerms: {
        primary: dedupeStrings([
          t('modals.omnibox.page.overviewArchived'),
          'Archived conversations',
          '已归档会话',
        ]),
        breadcrumb: [overviewCrumb, 'Conversation overview', '会话总览'],
        aliases: ['overview', 'archived', 'archive', 'bucket=archived', 'overview?bucket=archived', '归档', '已归档', '历史会话'],
        exactTokens: ['overview?bucket=archived'],
      },
      intent: { type: 'navigate', target: { kind: 'overview', params: { bucket: 'archived' } } },
    },
    {
      id: 'builtin:overview-attention',
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: t('modals.omnibox.page.overviewAttention'),
      breadcrumb: [overviewCrumb],
      icon: 'alert-circle',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: { surfaces: ['overview'] },
      searchTerms: {
        primary: dedupeStrings([
          t('modals.omnibox.page.overviewAttention'),
          'Conversations needing attention',
          '需处理的会话',
        ]),
        breadcrumb: [overviewCrumb, 'Conversation overview', '会话总览'],
        aliases: ['overview', 'attention', 'needs_attention', 'blocked', 'error', 'approval', 'ask', '需处理', '待处理', '待审批', '告警'],
        exactTokens: ['overview?bucket=needs_attention'],
      },
      intent: { type: 'navigate', target: { kind: 'overview', params: { bucket: 'needs_attention' } } },
    },
  ]
}

function describeOverviewSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  if (ctx.activeSurface.kind !== 'overview') return null
  const pages = buildOverviewPageItems(ctx)
  const bucketJumps = pages.filter(
    (item) => item.id === 'builtin:overview-attention' || item.id === 'builtin:overview-archived',
  )
  return {
    surface: ctx.activeSurface,
    label: ctx.t('shell.overview.title'),
    icon: 'activity',
    sectionOrder: ['conversations', 'messages', 'pages', 'commands', 'resources'],
    emptyStateItems: bucketJumps,
  }
}

export const overviewOmniboxModule: OmniboxDomainModule = {
  id: 'overview',
  buildPageItems: buildOverviewPageItems,
  describeActiveSurface: describeOverviewSurface,
}
