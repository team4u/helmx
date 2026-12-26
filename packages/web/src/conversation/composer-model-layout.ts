import { useLayoutEffect, useState, type RefObject } from 'react'

export const isComposerLongDraft = (text: string): boolean => text.length >= 120 || text.split('\n', 4).length === 4

export function useComposerLayout(
  boxRef: RefObject<HTMLElement | null>, textareaRef: RefObject<HTMLTextAreaElement | null>,
  text: string, mobile: boolean, measureOverflow: boolean,
) {
  const [narrow, setNarrow] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const el = textareaRef.current
    let width: number | undefined
    const measure = () => {
      const boxWidth = box.clientWidth
      setNarrow(boxWidth > 0 && boxWidth <= 500)
      if (!el) return false
      if (width !== el.clientWidth) {
        width = el.clientWidth
        el.style.height = '0px'
        el.style.height = `${el.scrollHeight}px`
      }
      return measureOverflow && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 2
    }
    // Fold and width transitions can report transient overflow. Only a settled frame may expose Expand.
    if (!measure()) setOverflowing(false)
    const sync = () => setOverflowing(measure())
    const frame = window.requestAnimationFrame(sync)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync)
    observer?.observe(box)
    if (el) observer?.observe(el)
    window.addEventListener('resize', sync)
    return () => {
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [boxRef, textareaRef, text, mobile, measureOverflow])
  return { narrow, overflowing }
}
