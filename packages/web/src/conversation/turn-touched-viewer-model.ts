/** Pure helpers for the turn touched-files diff viewer: adjacent diff paging and safe ArrowLeft/ArrowRight paging targets. */
import type { TurnTouchedFile } from './turn-touched-files.js'

export const touchedFileKey = (file: TurnTouchedFile): string => `${file.conversationId}:${file.path}`

export type TouchedViewerVariant = 'modal' | 'sheet'

export interface TouchedViewerState {
  /** `null` 显示文件列表；否则为当前展示 diff 的文件键。 */
  readonly fileKey: string | null
  /** 由列表打开详情时，Esc 和返回手势先回到列表。 */
  readonly fromList: boolean
  readonly variant: TouchedViewerVariant
}

function diffFileKeys(files: ReadonlyArray<TurnTouchedFile>): string[] {
  return files.filter((file) => file.edits?.length).map(touchedFileKey)
}

export function resolveAdjacentDiffFileKey(files: ReadonlyArray<TurnTouchedFile>, currentKey: string, direction: -1 | 1): string | null {
  const keys = diffFileKeys(files)
  const index = keys.indexOf(currentKey)
  if (index < 0) return null
  return keys[index + direction] ?? null
}

export function diffFilePosition(files: ReadonlyArray<TurnTouchedFile>, currentKey: string): { index: number; count: number } | null {
  const keys = diffFileKeys(files)
  const index = keys.indexOf(currentKey)
  return index < 0 ? null : { index: index + 1, count: keys.length }
}

function isEditableTarget(el: Element): boolean {
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return (el as HTMLElement).isContentEditable === true || el.closest('[contenteditable]:not([contenteditable="false"])') !== null
}

/**
 * 左右键翻页只在不会劫持既有行为时生效：目标须在弹窗内、不在可编辑控件上，
 * 且从目标到弹窗的任一横向可滚动祖先在该方向仍可继续滚动时让位给原生滚动。
 */
export function isSafeArrowPagingTarget(target: EventTarget | null, key: 'ArrowLeft' | 'ArrowRight'): boolean {
  if (!(target instanceof Element) || typeof HTMLElement === 'undefined') return false
  const dialog = target.closest<HTMLElement>('.helmx-modal')
  if (dialog === null || isEditableTarget(target)) return false
  if (target.closest('[role="menu"], [role="listbox"], [role="tablist"], [role="slider"]')) return false
  const selection = target.ownerDocument.getSelection()
  if (selection && !selection.isCollapsed && dialog.contains(selection.anchorNode)) return false
  for (let cur: Element | null = target; cur !== null; cur = cur.parentElement) {
    if (cur instanceof HTMLElement) {
      const overflowX = cur.ownerDocument.defaultView?.getComputedStyle(cur).overflowX
      if ((overflowX === 'auto' || overflowX === 'scroll') && cur.scrollWidth > cur.clientWidth + 1) {
        const canScrollFurther = key === 'ArrowLeft' ? cur.scrollLeft > 0 : cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1
        if (canScrollFurther) return false
      }
    }
    if (cur === dialog) break
  }
  return true
}
