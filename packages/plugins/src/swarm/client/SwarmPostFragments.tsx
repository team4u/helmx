/**
 * 黑板帖子元数据与下方元信息片段（Fast Refresh compliant: components & types only）。
 */
import type { ReactNode } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, resolveLocalizedText } from '@helmx/ui'
import { PluginSlot } from '@helmx/plugin-client'
import { resolveNonDefaultWakeBadge, type BoardPost } from './board-model.ts'
import * as C from './copy.ts'

export interface PostWakeBadgeProps { post: Pick<BoardPost, 'kind' | 'wake'>; locale: HelmxLocale }

export function PostWakeBadge({ post, locale }: PostWakeBadgeProps): ReactNode {
  const wakeBadge = resolveNonDefaultWakeBadge(post)
  if (wakeBadge === undefined) return null
  return <Badge tone="neutral">{resolveLocalizedText(wakeBadge === 'silent' ? C.SW_WAKE_OVERRIDE_SILENT : C.SW_WAKE_OVERRIDE_WOKE, locale)}</Badge>
}

export interface PostRefButtonsProps {
  refs: readonly number[]; locale: HelmxLocale; className?: string
  onPick: (refSeq: number, anchor: HTMLButtonElement) => void
}

export function PostRefButtons({ refs, locale, className, onPick }: PostRefButtonsProps): ReactNode {
  if (refs.length === 0) return null
  return (
    <div className={`sw-panel-post-refs flex-row-sm flex-wrap${className ? ` ${className}` : ''}`}>
      {refs.map((refSeq) => (
        <button
          key={refSeq} type="button" className="sw-panel-post-ref mono tabular-nums"
          aria-label={C.panelRefJumpLabel(refSeq, locale)} onClick={(e) => onPick(refSeq, e.currentTarget)}
        >
          {`#${refSeq}`}
        </button>
      ))}
    </div>
  )
}

export interface PostWorktreeLineProps { snapshot: BoardPost['worktreeSnapshot']; locale: HelmxLocale }

export function PostWorktreeLine({ snapshot, locale }: PostWorktreeLineProps): ReactNode {
  if (snapshot === undefined) return null
  return (
    <div className="sw-panel-post-worktree flex-row-sm text-xs">
      <HelmxIcon name="git-branch" size={11} />
      <span className="truncate">{C.panelWorktreeSummary(snapshot, locale)}</span>
      <span className="sw-panel-post-worktree-actions shrink-0">
        <PluginSlot
          name="worktree-actions" inline
          slotProps={{ worktreeId: snapshot.worktreeId, ...(snapshot.branch !== undefined ? { branch: snapshot.branch } : {}), mode: 'snapshot' }}
        />
      </span>
    </div>
  )
}
