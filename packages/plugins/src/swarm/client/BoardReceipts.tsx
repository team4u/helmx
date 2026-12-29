import { useMemo, type ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { Badge, Button, CopyButton, IconButton, KvGrid, TimelineDetailRow, resolveLocalizedText } from '@helmx/ui'
import { MarkdownView, useConversationPreview, usePluginContext, usePluginDoc, usePluginLocale } from '@helmx/plugin-client'
import {
  parseBoardReportMeta, parseBoardWakeupMeta, parseSilentExitNudgeMeta,
  postKindBadgeTone, selectReceiptLeadPost, summarizeBoardReportHeader, type BoardReceiptPost,
} from './board-model.ts'
import type { SwarmIndexDoc } from './models.ts'
import { boardNavigation } from './model-tool-view.ts'
import { externalConversationId } from '../contracts-types.js'
import * as C from './copy.ts'
import { PostWakeBadge, PostWorktreeLine } from './SwarmPostFragments.tsx'

interface BoardReceiptCardProps {
  audience: 'coordinator' | 'worker'; conversationId: number | undefined; title: string
  posts: readonly BoardReceiptPost[]; fromSeq?: number; toSeq?: number; postCount?: number
  truncatedPostsCount?: number; groupId?: string; workerName?: string; activeWorkingMembers?: readonly string[]
}

const formatSpeakerLabel = (speaker: string): string => speaker === 'coordinator' || speaker === 'system' ? speaker : `@${speaker}`

function OpenBoard({ groupId, seq, onClose }: { groupId?: string; seq?: number; onClose: () => void }) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  return <Button variant="inline" size="xs" onClick={() => { onClose(); boardNavigation(ctx, groupId, seq).open() }}>
    {resolveLocalizedText(C.SW_OPEN_BOARD, locale)}
  </Button>
}

function BoardReceiptExpandedBody(props: BoardReceiptCardProps & { focusSeq?: number; onClose: () => void }): ReactNode {
  const preview = useConversationPreview(), locale = usePluginLocale()
  const { audience, conversationId, groupId, posts, truncatedPostsCount, activeWorkingMembers } = props
  const index = usePluginDoc<SwarmIndexDoc>('index')
  const memberConvByName = useMemo(() => {
    const map = new Map<string, number>()
    if (Array.isArray(index?.workers) && groupId !== undefined) {
      for (const w of index.workers) if (w.groupId === groupId && typeof w.conversationId === 'number') map.set(w.name, w.conversationId)
    }
    return map
  }, [index, groupId])

  return (
    <div className="sw-receipt-expanded flex-col gap-2 selectable">
      <div><OpenBoard groupId={groupId} seq={props.focusSeq} onClose={props.onClose} /></div>
      {truncatedPostsCount !== undefined && truncatedPostsCount > 0 ? <div className="sw-receipt-note break-word">{C.swReceiptTruncatedPosts(truncatedPostsCount, locale)}</div> : null}
      {posts.length === 0 ? (
        <div className="sw-receipt-note break-word">{resolveLocalizedText(C.SW_RECEIPT_EMPTY, locale)}</div>
      ) : (
        posts.map((post) => {
          const sourceId = externalConversationId(post.from)
          const memberConvId = sourceId ?? memberConvByName.get(post.from)
          return (
            <div key={post.seq} className="sw-receipt-post flex-col gap-1">
              <div className="sw-receipt-post-head flex-row flex-wrap min-w-0">
                <Badge tone={postKindBadgeTone(post.kind)}>{C.postKindLabel(post.kind, locale)}</Badge>
                <PostWakeBadge post={post} locale={locale} />
                <span className="sw-receipt-post-route truncate mono">{`${formatSpeakerLabel(post.from)} → ${C.panelPostTargets(post)}`}</span>
                <span className="sw-receipt-post-meta shrink-0">
                  {post.refs.length > 0 ? <span className="sw-receipt-post-refs mono tabular-nums">{post.refs.map((refSeq) => <span key={refSeq} className="sw-receipt-post-ref">{`#${refSeq}`}</span>)}</span> : null}
                  <CopyButton text={post.body} className="btn btn-ghost btn-icon-xs" />
                  {memberConvId !== undefined ? <IconButton variant="ghost" size="xs" icon="message-square" className="sw-receipt-member-btn shrink-0" label={C.panelRowOpenLabel(post.from, locale)} onClick={() => { props.onClose(); preview(memberConvId) }} /> : null}
                  <span className="sw-receipt-post-seq mono tabular-nums">{`#${post.seq}`}</span>
                </span>
              </div>
              <MarkdownView className="sw-receipt-post-md min-w-0 break-word" text={post.body} conversationId={sourceId ?? conversationId} />
              {post.bodyTruncated === true ? <div className="sw-receipt-note break-word">{resolveLocalizedText(C.SW_RECEIPT_BODY_TRUNCATED, locale)}</div> : null}
              <PostWorktreeLine snapshot={post.worktreeSnapshot} locale={locale} onNavigate={props.onClose} />
            </div>
          )
        })
      )}
      {audience === 'coordinator' && activeWorkingMembers?.length ? <div className="sw-receipt-active-footer divider-t break-word">{C.swReceiptActiveWorkers(activeWorkingMembers, locale)}</div> : null}
    </div>
  )
}

function BoardReceiptCard(props: BoardReceiptCardProps): ReactNode {
  const locale = usePluginLocale()
  const { audience, title, posts, fromSeq, toSeq, postCount, workerName } = props
  const leadPost = selectReceiptLeadPost(posts, audience)
  const { speakers, kindCounts, seqRange } = summarizeBoardReportHeader(posts, fromSeq, toSeq)
  const kinds = kindCounts.slice(0, 3).map(({ kind, count }) => {
    const label = C.postKindLabel(kind, locale)
    return count > 1 ? `${label} ×${count}` : label
  }).join(', ')
  const sources = speakers.slice(0, 3).map(formatSpeakerLabel).join(', ') + (speakers.length > 3 ? ` +${speakers.length - 3}` : '')
  const route = [sources, workerName && `@${workerName}`].filter(Boolean).join(' → ')
  const count = postCount ?? posts.length
  const trailing = [seqRange, count > 1 && C.swReceiptCountCompact(count, locale)].filter(Boolean).join(' · ')
  return (
    <TimelineDetailRow title={title} icon={audience === 'coordinator' ? 'network' : 'bell'}
      summary={[kinds, route].filter(Boolean).join(' · ')} trailing={trailing || undefined}>
      {(close) => <BoardReceiptExpandedBody {...props} focusSeq={leadPost?.seq ?? toSeq ?? fromSeq} onClose={close} />}
    </TimelineDetailRow>
  )
}

export function SwarmBoardReportCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext(), locale = usePluginLocale(), meta = parseBoardReportMeta(props)
  return <BoardReceiptCard {...meta} audience="coordinator" conversationId={props.conversationId ?? ctx.conversationId}
    title={resolveLocalizedText(meta.idleCatchup ? C.SW_BOARD_IDLE_TITLE : C.SW_BOARD_MESSAGE_TITLE, locale)} />
}

export function SwarmBoardWakeupCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext(), locale = usePluginLocale(), meta = parseBoardWakeupMeta(props)
  return <BoardReceiptCard {...meta} audience="worker" conversationId={props.conversationId ?? ctx.conversationId}
    title={resolveLocalizedText(C.SW_BOARD_WAKEUP_TITLE, locale)} />
}

export function SwarmSilentExitNudgeCard(props: TimelineRendererProps): ReactNode {
  const locale = usePluginLocale(), meta = parseSilentExitNudgeMeta(props)
  const title = resolveLocalizedText(C.SW_NUDGE_TITLE, locale), actorText = meta.workerName !== undefined ? `@${meta.workerName}` : undefined
  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    ...(actorText !== undefined ? [{ key: resolveLocalizedText(C.SW_NUDGE_KV_MEMBER, locale), value: <span className="mono">{actorText}</span> }] : []),
    ...(meta.taskSeq !== undefined ? [{ key: resolveLocalizedText(C.SW_NUDGE_KV_TASK, locale), value: <span className="mono tabular-nums">{`#${meta.taskSeq}`}</span> }] : []),
    ...(meta.groupId !== undefined ? [{ key: resolveLocalizedText(C.SW_NUDGE_KV_GROUP, locale), value: <span className="mono">{meta.groupId}</span> }] : []),
  ]
  return (
    <TimelineDetailRow title={title} icon="bell" summary={actorText} trailing={meta.taskSeq !== undefined ? `#${meta.taskSeq}` : undefined}>
      {(close) => <div className="sw-receipt-expanded flex-col gap-2 selectable">
        <div className="flex-row-sm">
          {(meta.groupId !== undefined || meta.taskSeq !== undefined) && <OpenBoard groupId={meta.groupId} seq={meta.taskSeq} onClose={close} />}
          {meta.rawText && <CopyButton text={meta.rawText} className="btn btn-ghost btn-icon-xs" />}
        </div>
        {kvItems.length > 0 ? <KvGrid items={kvItems} /> : null}
        <div className="sw-receipt-note break-word">{C.swNudgeExplanation(meta.taskSeq, meta.workerName, locale)}</div>
      </div>}
    </TimelineDetailRow>
  )
}
