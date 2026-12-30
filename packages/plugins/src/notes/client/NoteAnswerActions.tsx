import { useLayoutEffect, useState } from 'react'
import type { AssistantAnswerActionsSlotProps } from '@helmx/protocol/browser'
import { usePluginAction, usePluginContext } from '@helmx/plugin-client'
import { withNoteSource } from '../navigation.js'
import { makeNoteTabKey, type NoteReadResult } from './models.ts'
import { invalidateNotesVaultIndex, seedNotesDocument } from './notes-cache.ts'

export function NoteAnswerActions({ conversationId, markdown, registerMenuItems }: AssistantAnswerActionsSlotProps) {
  const { locale, openSplitScreen } = usePluginContext()
  const { pending, run } = usePluginAction<NoteReadResult>({ notifyError: true })
  const [receipt, setReceipt] = useState<{ markdown: string; target: string }>()
  const saved = receipt?.markdown === markdown ? receipt.target : undefined
  useLayoutEffect(() => {
    if (!markdown.trim()) return
    const open = (target: string) => openSplitScreen(target, { tabMode: 'pinned', allowOverlay: true })
    const zh = locale === 'zh-CN'
    return registerMenuItems([{
      id: 'notes-answer', icon: pending ? 'loader' : saved ? 'book-open' : 'notebook-pen', disabled: pending,
      label: saved ? (zh ? '打开已保存的笔记' : 'Open saved note') : (zh ? '转为笔记' : 'Save as note'),
      onSelect: () => {
        if (saved) return open(saved)
        const firstLine = markdown.trimStart().split(/\r?\n/, 1)[0]!.replace(/^#{1,6}\s+/, '')
        const title = Array.from(firstLine).slice(0, 60).join('')
        void run('create', { title, content: markdown }, { conversationId, onSuccess(note) {
          const target = withNoteSource(note.target, conversationId)
          invalidateNotesVaultIndex(note.vault)
          seedNotesDocument(makeNoteTabKey(note.vault, note.path), { note, editing: true, initialFocus: 'body' })
          setReceipt({ markdown, target })
          open(target)
        } })
      },
    }])
  }, [conversationId, locale, markdown, openSplitScreen, pending, registerMenuItems, run, saved])
  return null
}
