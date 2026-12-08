/**
 * Inline peek popover for Swarm board `#seq` references (Fast Refresh compliant).
 */
import { useRef, type ReactNode, type RefObject } from 'react'
import {
  Badge, Button, Callout, IconButton, LoadingState, Popover, PopoverAnchor, PopoverContent, resolveLocalizedText,
} from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { extractPostRefs, postKindBadgeTone, type BoardPost } from './board-model.ts'
import * as C from './copy.ts'
import { currentPeekSeq, previousPeekSeq, type PostPeekState } from './model-post-nav.ts'
import { PostBodyText } from './PostBodyText.tsx'
import { PostRefButtons, PostWakeBadge, PostWorktreeLine } from './SwarmPostFragments.tsx'

export interface SwarmPostPeekPopoverProps {
  peekState: PostPeekState; anchorRef: RefObject<HTMLElement | null>; post: BoardPost | undefined
  conversationId?: number; loading: boolean; error: string | undefined
  onPushRef: (seq: number) => void; onBack: () => void; onLocate: (seq: number) => void
  onRetry: () => void; onClose: () => void
}

export function SwarmPostPeekPopover({
  peekState, anchorRef, post, conversationId, loading, error, onPushRef, onBack, onLocate, onRetry, onClose,
}: SwarmPostPeekPopoverProps): ReactNode {
  const locale = usePluginLocale()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const targetSeq = currentPeekSeq(peekState)
  const prevSeq = previousPeekSeq(peekState)
  const refs = post ? extractPostRefs(post) : []

  return (
    <Popover open onOpenChange={(nextOpen) => { if (!nextOpen) onClose() }}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLElement>} />
      <PopoverContent
        ref={contentRef} tabIndex={-1} portalled={false} side="top" align="start" sideOffset={6} collisionPadding={12}
        className="sw-peek-popover flex-col" aria-label={C.peekRegionAria(targetSeq, locale)}
        onOpenAutoFocus={(event) => { event.preventDefault(); contentRef.current?.focus({ preventScroll: true }) }}
        onEscapeKeyDown={(e) => { if (prevSeq !== undefined) { e.preventDefault(); onBack() } }}
      >
        <div className="sw-peek-head flex-between">
          <div className="sw-peek-head-left flex-row flex-wrap flex-1">
            {prevSeq !== undefined ? (
              <Button variant="ghost" size="xs" icon="arrow-left" className="sw-peek-back-btn" aria-label={C.peekBackLabel(prevSeq, locale)} title={C.peekBackLabel(prevSeq, locale)} onClick={onBack}>
                <span className="mono tabular-nums">{`#${prevSeq}`}</span>
              </Button>
            ) : null}
            <Badge tone="neutral" mono className="tabular-nums sw-peek-seq">{`#${targetSeq}`}</Badge>
            {post ? (
              <>
                <Badge tone={postKindBadgeTone(post.kind)}>{C.postKindLabel(post.kind, locale)}</Badge>
                <PostWakeBadge post={post} locale={locale} />
                <span className="sw-peek-from truncate">{`${post.from === 'coordinator' ? 'coordinator' : `@${post.from}`} -> ${C.panelPostTargets(post)}`}</span>
              </>
            ) : null}
          </div>
          <div className="sw-peek-head-actions flex-row-sm shrink-0">
            {post ? (
              <Button variant="ghost" size="xs" icon="corner-down-right" className="sw-peek-locate-btn" onClick={() => onLocate(post.seq)}>
                {resolveLocalizedText(C.PEEK_LOCATE, locale)}
              </Button>
            ) : null}
            <IconButton variant="ghost" size="xs" icon="x" className="sw-peek-close-btn" label={resolveLocalizedText(C.PEEK_CLOSE, locale)} onClick={onClose} />
          </div>
        </div>

        <div className="sw-peek-body flex-col gap-2">
          {post ? (
            <>
              <PostBodyText body={post.body} collapsible={false} selfSeq={post.seq} conversationId={conversationId} onRefClick={(seq) => onPushRef(seq)} />
              <PostRefButtons refs={refs} locale={locale} className="sw-peek-refs divider-t" onPick={(refSeq) => onPushRef(refSeq)} />
              <PostWorktreeLine snapshot={post.worktreeSnapshot} locale={locale} />
            </>
          ) : loading ? (
            <LoadingState label={C.peekLoadingLabel(targetSeq, locale)} className="sw-peek-status" />
          ) : error ? (
            <Callout tone="err" title={resolveLocalizedText(C.PEEK_LOAD_FAILED, locale)}>
              <p className="sw-panel-error-text break-word">{error}</p>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRetry}>{resolveLocalizedText(C.PANEL_RETRY, locale)}</Button>
            </Callout>
          ) : (
            <div className="sw-peek-not-found">{C.peekNotFoundLabel(targetSeq, locale)}</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
