import type { ReactNode } from 'react'
import { MarkdownView, type MarkdownViewProps } from '@helmx/plugin-client'
import { parseNotesDeepLinkHref } from './models.ts'

const isNoteDeepLink = (href: string): boolean => parseNotesDeepLinkHref(href) !== null

type NoteMarkdownViewProps = Pick<MarkdownViewProps, 'text' | 'sourcePositions' | 'blockAccessory' | 'resolveImage' | 'onLinkClick'>

export function NoteMarkdownView(props: NoteMarkdownViewProps): ReactNode {
  return <MarkdownView {...props} className="notes-markdown-body" isInlineNavigationLink={isNoteDeepLink} />
}
