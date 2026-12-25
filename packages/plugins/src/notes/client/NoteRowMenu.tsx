import type { ReactNode } from 'react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuSeparator,
  DropdownMenuTrigger, IconButton,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { NOTES_COPY } from './copy.ts'

export interface NoteActions {
  onRequestRenameNote?: (notePath: string, title: string) => void
  onRequestMoveNote?: (notePath: string, title: string) => void
  onRequestDeleteNote?: (notePath: string, title: string) => void
}

export function NoteMenuItems({ path, title, actions, close, split, onNavigate }: {
  path: string
  title: string
  actions: NoteActions
  close: () => void
  split?: (path: string) => void
  onNavigate?: () => void
}) {
  const t = usePluginTranslator()
  const { onRequestRenameNote: rename, onRequestMoveNote: move, onRequestDeleteNote: remove } = actions
  const select = (run: (path: string, title: string) => void) => () => {
    close()
    onNavigate?.()
    run(path, title)
  }
  return (
    <>
      {split && (
        <DropdownMenuItem icon="columns" data-testid={`notes-sidebar-split-${path}`}
          onSelect={() => { close(); split(path); onNavigate?.() }}>
          {t(NOTES_COPY.openInRightSplit)}
        </DropdownMenuItem>
      )}
      {rename && <DropdownMenuItem icon="edit-3" onSelect={select(rename)}>{t(NOTES_COPY.renameNote)}</DropdownMenuItem>}
      {move && <DropdownMenuItem icon="folder" onSelect={select(move)}>{t(NOTES_COPY.moveNote)}</DropdownMenuItem>}
      {remove && (split || rename || move) && <DropdownMenuSeparator />}
      {remove && <DropdownMenuItem icon="trash-2" danger onSelect={select(remove)}>{t(NOTES_COPY.delete)}</DropdownMenuItem>}
    </>
  )
}

export function NoteRowMenu({ tree, container, label, children, ...menu }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tree?: boolean
  container?: HTMLElement | null
  label: string
  children: ReactNode
}) {
  return (
    <DropdownMenu {...menu}>
      <DropdownMenuTrigger asChild>
        <IconButton
          variant="ghost" size="xs" icon="more-horizontal" label={label} onClick={(ev) => ev.stopPropagation()}
          className={tree ? 'notes-tree-more-btn shrink-0' : 'notes-card-more-btn'} tabIndex={tree ? -1 : undefined}
        />
      </DropdownMenuTrigger>
      <DropdownMenuPortal container={container ?? undefined}>
        <DropdownMenuContent align="end" sideOffset={4}>{children}</DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}
