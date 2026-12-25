import type { TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { useConversation, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { Badge, StatusLight, TimelineDetailRow, TimelineRow, ToolDetailText } from '@helmx/ui'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function useConversationLink(id: unknown) {
  const ctx = usePluginContext(), zh = usePluginLocale() === 'zh-CN'
  const target = typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
  const { summary } = useConversation(target, { includeDetail: false, includeLive: false })
  const title = summary?.title || (target ? `#${target}` : '')
  const tone = summary?.pendingAskCount ? 'blocked' : summary?.status === 'error' ? 'failed' : summary?.status
  return {
    zh, title,
    secondary: summary && <><Badge>{summary.profileId}</Badge><span title={summary.cwd} className="truncate">{summary.nodeId ?? 'local'} · {summary.cwd}</span></>,
    statusLight: tone && <StatusLight tone={tone} label={zh ? `当前会话状态 ${tone}` : `Current conversation status ${tone}`} />,
    navigation: target ? { label: `${zh ? '打开会话' : 'Open conversation'} ${title}`, onClick: () => ctx.openScreen(`conversation:${target}`) } : undefined,
  }
}

export function ProjectMessage({ entry, conversationId }: TimelineRendererProps) {
  const data = record(entry.data), meta = record(data.meta)
  const report = meta.renderer === 'projects:report'
  const otherId = meta.targetConversationId === conversationId ? meta.sourceConversationId : meta.targetConversationId
  const { zh, title, ...link } = useConversationLink(otherId)
  const text = typeof data.text === 'string' ? data.text : JSON.stringify(data)
  const label = report ? (zh ? '项目回报' : 'Project report') : (zh ? '项目委托' : 'Project request')
  return <TimelineDetailRow {...link} title={title ? `${label} · ${title}` : label} icon={report ? 'message-square' : 'arrow-right'} stacked
    summary={text.replace(/\s+/g, ' ').slice(0, 180)}><ToolDetailText text={text}/></TimelineDetailRow>
}

export function ProjectDispatchRow(props: ToolViewProps) {
  const failed = props.isError || props.status === 'error'
  const report = props.toolName === 'projects_report'
  const meta = props.presentationMeta
  const { zh, title, ...link } = useConversationLink(failed ? undefined : report ? meta?.recipientConversationId : meta?.targetConversationId)
  const label = report
    ? failed ? (zh ? '回报失败' : 'Report failed') : props.status === 'running' ? (zh ? '正在回报' : 'Reporting')
      : meta?.delivery === 'delivered' ? (zh ? '已回报' : 'Reported to') : meta?.delivery === 'pending' ? (zh ? '回报待投递' : 'Delivery pending') : (zh ? '回报已保存' : 'Report saved')
    : failed ? (zh ? '转交失败' : 'Dispatch failed') : props.status === 'running' ? (zh ? '正在转交' : 'Dispatching') : (zh ? '已转交' : 'Sent to')
  return <TimelineRow {...link} title={`${label} ${title}`.trim()} icon={failed ? 'x' : 'arrow-right'} error={failed} errorLabel={failed ? label : undefined}
    detail={props.detail} stacked spinning={props.status === 'running'}/>
}
