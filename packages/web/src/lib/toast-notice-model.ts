import { ESC_ABORT_NOTICE_ID } from './store/zustand-state.js'
import { isSameResolvedTarget, type ToastNotice } from './types.js'

type NewNotice = Omit<ToastNotice, 'id' | 'createdAt'>

function hasNoticeAction(notice: NewNotice): boolean {
  return notice.action !== undefined || notice.view !== undefined || notice.target !== undefined
}

export function isTransientNotice(notice: Pick<NewNotice, 'level'>): boolean {
  return notice.level === 'info' || notice.level === 'success'
}

export function isBriefNotice(notice: NewNotice): boolean {
  return isTransientNotice(notice) && !notice.body?.trim() && !hasNoticeAction(notice)
}

export function shouldReplaceNotice(existing: ToastNotice, next: NewNotice): boolean {
  if (existing.source !== next.source || existing.view !== next.view ||
      !isSameResolvedTarget(existing.target ?? null, next.target ?? null)) return false
  if (existing.target?.kind === 'conversation' && next.target?.kind === 'conversation' &&
      existing.target.entryId !== next.target.entryId) return false
  if (next.tag !== undefined && existing.tag === next.tag) return Boolean(existing.action) === Boolean(next.action)
  return !existing.action && !next.action && existing.tag === undefined && next.tag === undefined &&
    existing.level === next.level && existing.title === next.title && existing.body === next.body
}

function noticePriority(notice: ToastNotice): number {
  if (notice.id === ESC_ABORT_NOTICE_ID) return -1
  const transient = isTransientNotice(notice)
  if (transient && notice.action) return 0
  if (!transient) return 1
  return hasNoticeAction(notice) ? 2 : 3
}

export function selectVisibleNotices(
  notices: ReadonlyArray<ToastNotice>,
  limit: number,
  engaged: ReadonlySet<string>,
  deferred: ReadonlyArray<string>,
): ToastNotice[] {
  const deferredOrder = new Map(deferred.map((id, index) => [id, index]))
  function rank(notice: ToastNotice): number {
    const deferredIndex = deferredOrder.get(notice.id)
    return deferredIndex === undefined || notice.id === ESC_ABORT_NOTICE_ID ? noticePriority(notice) : 4 + deferredIndex
  }
  const ranked = [...notices].reverse().sort((a, b) => rank(a) - rank(b))
  const selected = new Set(ranked.filter(({ id }) => id === ESC_ABORT_NOTICE_ID || engaged.has(id)).slice(0, limit))
  for (const notice of ranked) {
    if (selected.size === limit) break
    selected.add(notice)
  }
  return ranked.filter((notice) => selected.has(notice))
}
