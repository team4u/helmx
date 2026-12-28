import { useRef, type RefObject } from 'react'
import { collectMarkdownBlocks, type MarkdownViewportBlock } from '@helmx/plugin-client'

export function useMarkdownBlocks(content: RefObject<HTMLElement | null>, text: string | null, source: boolean) {
  const cached = useRef<{ root: HTMLElement; text: string | null; source: boolean; blocks: MarkdownViewportBlock[] }>(undefined)
  return (body: HTMLElement): MarkdownViewportBlock[] => {
    const root = content.current ?? body
    const previous = cached.current
    if (previous?.root === root && previous.text === text && previous.source === source &&
        (!previous.blocks.length || root.contains(previous.blocks[0]!.el))) return previous.blocks
    const blocks = collectMarkdownBlocks(root, { source })
    cached.current = { root, text, source, blocks }
    return blocks
  }
}
