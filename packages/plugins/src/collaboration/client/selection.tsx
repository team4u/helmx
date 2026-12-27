import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useState } from 'react'
import { DiscussionDialog } from './project-discussion.tsx'
import { useText } from './model.ts'

export function SelectionActions({ registerActions, ...source }: SelectionProps) {
  const t = useText()
  const [mode, setMode] = useState<'discuss' | 'dispatch'>()
  const discuss = t('Discuss separately', '单独讨论')
  const dispatch = t('Delegate to AI', '交给 AI')
  useLayoutEffect(() => registerActions([
    { id: 'discuss', label: discuss, icon: 'git-branch', onSelect: () => setMode('discuss') },
    { id: 'dispatch', label: dispatch, icon: 'arrow-up-right', onSelect: () => setMode('dispatch') },
  ]), [registerActions, discuss, dispatch])
  return mode && <DiscussionDialog {...source} delegate={mode === 'dispatch'}
    close={navigate => { setMode(undefined); source.dismiss(navigate) }} />
}
