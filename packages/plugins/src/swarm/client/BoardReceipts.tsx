/**
 * Collapsible timeline receipt cards for swarm:board-report & swarm:board-wakeup (Fast Refresh compliant).
 */
import { useId, useMemo, useState, type ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, IconButton, KvGrid, resolveLocalizedText } from '@helmx/ui'
import { MarkdownView, usePluginContext, usePluginDoc, usePluginLocale } from '@helmx/plugin-client'
import {
  isReceiptDefaultOpen,
  parseBoardReportMeta,
  parseBoardWakeupMeta,
  parseSilentExitNudgeMeta,
  postDigestLine,
  postKindBadgeTone,
  selectReceiptLeadPost,
  summarizeBoardReportHeader,
  type BoardReceiptPost,
} from './board-model.ts'
import { SWARM_WORKBENCH_PANEL_ID, type SwarmIndexDoc } from './models.ts'
import * as C from './copy.ts'
import { PostWakeBadge, PostWorktreeLine } from './SwarmPostFragments.tsx'

interface BoardReceiptCardProps {
  audience: 'coordinator' | 'worker'
  conversationId: number | undefined
  title: string
  posts: readonly BoardReceiptPost[]
  fromSeq?: number
  toSeq?: number
  postCount?: number
  reportCount?: number
  truncatedPostsCount?: number
  groupId?: string
  workerName?: string
  activeWorkingMembers?: readonly string[]
}

interface BoardReceiptExpandedBodyProps {
  audience: 'coordinator' | 'worker'
  conversationId: number | undefined
  groupId?: string
  posts: readonly BoardReceiptPost[]
  truncatedPostsCount?: number
  activeWorkingMembers?: readonly string[]
}

function formatSpeakerLabel(speaker: string): string {
  return speaker === 'coordinator' ? 'coordinator' : `@${speaker}`
}

function formatReceiptActor(
  audience: 'coordinator' | 'worker',
  leadPost: BoardReceiptPost | undefined,
  workerName: string | undefined,
): string | undefined {
  const fromLabel = leadPost ? formatSpeakerLabel(leadPost.from) : undefined
  if (audience === 'coordinator') return fromLabel
  if (fromLabel !== undefined && workerName !== undefined) return `${fromLabel} -> @${workerName}`
  if (fromLabel !== undefined) return fromLabel
  return workerName !== undefined ? `@${workerName}` : undefined
}

function BoardReceiptExpandedBody(props: BoardReceiptExpandedBodyProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const { audience, conversationId, groupId, posts, truncatedPostsCount, activeWorkingMembers } = props
  const index = usePluginDoc<SwarmIndexDoc>('index')

  const memberConvByName = useMemo(() => {
    const map = new Map<string, number>()
    const workers = index?.workers
    if (!Array.isArray(workers) || groupId === undefined) return map
    for (const worker of workers) {
      if (worker.groupId === groupId && typeof worker.conversationId === 'number') {
        map.set(worker.name, worker.conversationId)
      }
    }
    return map
  }, [index, groupId])

  return (
    <div className="trace-expanded-body sw-receipt-expanded selectable">
      {truncatedPostsCount !== undefined && truncatedPostsCount > 0 ? (
        <div className="sw-receipt-note">{C.swReceiptTruncatedPosts(truncatedPostsCount, locale)}</div>
      ) : null}
      {posts.length === 0 ? (
        <div className="sw-receipt-note">{resolveLocalizedText(C.SW_RECEIPT_EMPTY, locale)}</div>
      ) : (
        posts.map((post) => {
          const fromText = formatSpeakerLabel(post.from)
          const toText = C.panelPostTargets(post)
          const memberConvId = post.from !== 'coordinator' ? memberConvByName.get(post.from) : undefined
          return (
            <div key={post.seq} className="sw-receipt-post">
              <div className="sw-receipt-post-head">
                <Badge tone={postKindBadgeTone(post.kind)}>{C.postKindLabel(post.kind, locale)}</Badge>
                <PostWakeBadge post={post} locale={locale} />
                <span className="sw-receipt-post-route mono">{`${fromText} -> ${toText}`}</span>
                <span className="sw-receipt-post-meta">
                  {post.refs.length > 0 ? (
                    <span className="sw-receipt-post-refs mono tabular-nums">
                      {post.refs.map((refSeq) => (
                        <span key={refSeq} className="sw-receipt-post-ref">{`#${refSeq}`}</span>
                      ))}
                    </span>
                  ) : null}
                  {memberConvId !== undefined ? (
                    <IconButton
                      variant="ghost"
                      size="xs"
                      icon="message-square"
                      className="sw-receipt-member-btn"
                      label={C.panelRowOpenLabel(post.from, locale)}
                      onClick={() => ctx.openConversationDrawer(memberConvId)}
                    />
                  ) : null}
                  <span className="sw-receipt-post-seq mono tabular-nums">{`#${post.seq}`}</span>
                </span>
              </div>
              <MarkdownView
                className="sw-receipt-post-md"
                text={post.body}
                conversationId={conversationId}
              />
              {post.bodyTruncated === true ? (
                <div className="sw-receipt-note">{resolveLocalizedText(C.SW_RECEIPT_BODY_TRUNCATED, locale)}</div>
              ) : null}
              <PostWorktreeLine snapshot={post.worktreeSnapshot} locale={locale} />
            </div>
          )
        })
      )}
      {audience === 'coordinator' && activeWorkingMembers !== undefined && activeWorkingMembers.length > 0 ? (
        <div className="sw-receipt-active-footer">
          {C.swReceiptActiveWorkers(activeWorkingMembers, locale)}
        </div>
      ) : null}
    </div>
  )
}

function BoardReceiptCard(props: BoardReceiptCardProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const {
    audience, conversationId, title, posts, fromSeq, toSeq, postCount, reportCount,
    truncatedPostsCount, groupId, workerName, activeWorkingMembers,
  } = props
  const [open, setOpen] = useState(() => isReceiptDefaultOpen(posts))
  const bodyId = useId()

  const leadPost = useMemo(() => selectReceiptLeadPost(posts, audience), [posts, audience])
  const headerSummary = useMemo(
    () =>
      audience === 'coordinator'
        ? summarizeBoardReportHeader(posts, fromSeq, toSeq, reportCount)
        : { isAggregated: false, speakers: [], kindCounts: [], seqRange: undefined },
    [audience, posts, fromSeq, toSeq, reportCount],
  )
  const hasError = posts.some((p) => p.kind === 'blocker')
  const actorText = headerSummary.isAggregated
    ? headerSummary.speakers.map(formatSpeakerLabel).join(', ')
    : formatReceiptActor(audience, leadPost, workerName)
  const digest = leadPost ? postDigestLine(leadPost.body, 120) : ''
  const displayPostCount = postCount ?? (posts.length > 0 ? posts.length : undefined)
  const focusSeq = leadPost?.seq ?? toSeq ?? fromSeq
  const openParams: Record<string, unknown> | undefined =
    groupId !== undefined || focusSeq !== undefined
      ? {
          ...(groupId !== undefined ? { groupId } : {}),
          ...(focusSeq !== undefined ? { postSeq: focusSeq } : {}),
        }
      : undefined
  const toggleLabel = C.swReceiptToggleLabel(actorText ? `${title} · ${actorText}` : title, open, locale)
  const visibleSpeakers = headerSummary.speakers.slice(0, 3)
  const overflowSpeakers = headerSummary.speakers.length - visibleSpeakers.length
  const visibleKindCounts = headerSummary.kindCounts.slice(0, 3)

  return (
    <div className={`trace-entry${hasError ? ' trace-entry-error' : ''}`}>
      <div className={`trace-row sw-receipt-row${hasError ? ' trace-row-error' : ''}`}>
        <button
          type="button"
          className="trace-row-left sw-receipt-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={toggleLabel}
          onClick={() => setOpen((v) => !v)}
        >
          <HelmxIcon name={open ? 'chevron-down' : 'chevron-right'} size={11} className="trace-row-chevron" />
          <HelmxIcon name={audience === 'coordinator' ? 'network' : 'bell'} size={12} />
          <span className="trace-tool-name sw-receipt-title">{title}</span>
          {headerSummary.isAggregated ? (
            <>
              {visibleSpeakers.length > 0 ? (
                <span className="sw-receipt-speakers">
                  {visibleSpeakers.map((speaker) => (
                    <Badge key={speaker} tone="neutral" className="sw-receipt-speaker-chip mono">
                      {formatSpeakerLabel(speaker)}
                    </Badge>
                  ))}
                  {overflowSpeakers > 0 ? (
                    <Badge tone="neutral" className="sw-receipt-speaker-chip mono tabular-nums">
                      {`+${overflowSpeakers}`}
                    </Badge>
                  ) : null}
                </span>
              ) : null}
              {visibleKindCounts.length > 0 ? (
                <span className="sw-receipt-kind-counts">
                  {visibleKindCounts.map(({ kind, count }) => (
                    <Badge key={kind} tone={postKindBadgeTone(kind)} className="sw-receipt-kind">
                      {count > 1 ? `${C.postKindLabel(kind, locale)} ×${count}` : C.postKindLabel(kind, locale)}
                    </Badge>
                  ))}
                </span>
              ) : null}
            </>
          ) : (
            <>
              {leadPost ? (
                <Badge tone={postKindBadgeTone(leadPost.kind)} className="sw-receipt-kind">
                  {C.postKindLabel(leadPost.kind, locale)}
                </Badge>
              ) : null}
              {actorText ? <span className="sw-receipt-actor mono">{actorText}</span> : null}
            </>
          )}
          {digest !== '' ? <span className="trace-tool-summary" title={digest}>{digest}</span> : null}
        </button>

        <span className="trace-row-right sw-receipt-right">
          {headerSummary.isAggregated && headerSummary.seqRange !== undefined ? (
            <span className="sw-receipt-seq-range mono tabular-nums">{headerSummary.seqRange}</span>
          ) : null}
          {displayPostCount !== undefined && displayPostCount > 1 ? (
            <span className="tabular-nums">{C.swReceiptCountCompact(displayPostCount, locale)}</span>
          ) : null}
          <IconButton
            variant="ghost"
            size="xs"
            icon="external-link"
            className="sw-receipt-open-btn"
            label={resolveLocalizedText(C.SW_PILL_OPEN_WORKBENCH, locale)}
            onClick={() => ctx.openWorkbench(SWARM_WORKBENCH_PANEL_ID, openParams)}
          />
        </span>
      </div>

      <div id={bodyId} hidden={!open}>
        {open ? (
          <BoardReceiptExpandedBody
            audience={audience}
            conversationId={conversationId}
            groupId={groupId}
            posts={posts}
            truncatedPostsCount={truncatedPostsCount}
            activeWorkingMembers={activeWorkingMembers}
          />
        ) : null}
      </div>
    </div>
  )
}

export function SwarmBoardReportCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const meta = useMemo(() => parseBoardReportMeta(props), [props])
  const title = resolveLocalizedText(meta.idleCatchup ? C.SW_BOARD_IDLE_TITLE : C.SW_BOARD_MESSAGE_TITLE, locale)
  return (
    <BoardReceiptCard
      audience="coordinator"
      conversationId={props.conversationId ?? ctx.conversationId}
      title={title}
      posts={meta.posts}
      fromSeq={meta.fromSeq}
      toSeq={meta.toSeq}
      postCount={meta.postCount}
      reportCount={meta.reportCount}
      truncatedPostsCount={meta.truncatedPostsCount}
      groupId={meta.groupId}
      activeWorkingMembers={meta.activeWorkingMembers}
    />
  )
}

export function SwarmBoardWakeupCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const meta = useMemo(() => parseBoardWakeupMeta(props), [props])
  const title = resolveLocalizedText(C.SW_BOARD_WAKEUP_TITLE, locale)
  return (
    <BoardReceiptCard
      audience="worker"
      conversationId={props.conversationId ?? ctx.conversationId}
      title={title}
      posts={meta.posts}
      fromSeq={meta.fromSeq}
      toSeq={meta.toSeq}
      postCount={meta.postCount}
      truncatedPostsCount={meta.truncatedPostsCount}
      groupId={meta.groupId}
      workerName={meta.workerName}
    />
  )
}

export function SwarmSilentExitNudgeCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const meta = useMemo(() => parseSilentExitNudgeMeta(props), [props])
  const [open, setOpen] = useState(false)
  const bodyId = useId()

  const title = resolveLocalizedText(C.SW_NUDGE_TITLE, locale)
  const badgeText = resolveLocalizedText(C.SW_NUDGE_BADGE, locale)
  const summary = C.swNudgeSummary(meta.taskSeq, locale)
  const actorText = meta.workerName !== undefined ? `@${meta.workerName}` : undefined
  const toggleLabel = C.swReceiptToggleLabel(actorText ? `${title} · ${actorText}` : title, open, locale)
  const openParams: Record<string, unknown> | undefined =
    meta.groupId !== undefined || meta.taskSeq !== undefined
      ? {
          ...(meta.groupId !== undefined ? { groupId: meta.groupId } : {}),
          ...(meta.taskSeq !== undefined ? { postSeq: meta.taskSeq } : {}),
        }
      : undefined

  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    ...(actorText !== undefined ? [{ key: resolveLocalizedText(C.SW_NUDGE_KV_MEMBER, locale), value: <span className="mono">{actorText}</span> }] : []),
    ...(meta.taskSeq !== undefined ? [{ key: resolveLocalizedText(C.SW_NUDGE_KV_TASK, locale), value: <span className="mono tabular-nums">{`#${meta.taskSeq}`}</span> }] : []),
    ...(meta.groupId !== undefined ? [{ key: resolveLocalizedText(C.SW_NUDGE_KV_GROUP, locale), value: <span className="mono">{meta.groupId}</span> }] : []),
  ]

  return (
    <div className="trace-entry">
      <div className="trace-row sw-receipt-row">
        <button
          type="button"
          className="trace-row-left sw-receipt-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={toggleLabel}
          onClick={() => setOpen((v) => !v)}
        >
          <HelmxIcon name={open ? 'chevron-down' : 'chevron-right'} size={11} className="trace-row-chevron" />
          <HelmxIcon name="bell" size={12} />
          <span className="trace-tool-name sw-receipt-title">{title}</span>
          <Badge tone="warn" className="sw-receipt-kind">{badgeText}</Badge>
          {actorText !== undefined ? <span className="sw-receipt-actor mono">{actorText}</span> : null}
          <span className="trace-tool-summary" title={summary}>{summary}</span>
        </button>

        <span className="trace-row-right sw-receipt-right">
          {meta.taskSeq !== undefined ? (
            <span className="sw-receipt-seq-range mono tabular-nums">{`#${meta.taskSeq}`}</span>
          ) : null}
          {openParams !== undefined ? (
            <IconButton
              variant="ghost"
              size="xs"
              icon="external-link"
              className="sw-receipt-open-btn"
              label={resolveLocalizedText(C.SW_PILL_OPEN_WORKBENCH, locale)}
              onClick={() => ctx.openWorkbench(SWARM_WORKBENCH_PANEL_ID, openParams)}
            />
          ) : null}
        </span>
      </div>

      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-expanded-body sw-receipt-expanded selectable">
            {kvItems.length > 0 ? <KvGrid items={kvItems} /> : null}
            <div className="sw-receipt-note">{C.swNudgeExplanation(meta.taskSeq, meta.workerName, locale)}</div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
