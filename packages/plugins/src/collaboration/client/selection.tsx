import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useState } from 'react'
import { DiscussionDialog } from './project-discussion.tsx'
import { useText } from './model.ts'

export function SelectionActions({ registerActions, ...source }: SelectionProps) {
  const t = useText()
  const [open, setOpen] = useState(false)
  const discuss = t('Discuss separately', '单独讨论')
  useLayoutEffect(() => registerActions([
    { id: 'discuss', label: discuss, icon: 'git-branch', onSelect: () => setOpen(true) },
  ]), [registerActions, discuss])
  return open && <DiscussionDialog {...source}
    close={navigate => { setOpen(false); source.dismiss(navigate) }} />
}
