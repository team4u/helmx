import { useLayoutEffect } from 'react'
import type { ConversationHeaderSlotProps, LocalizedText } from '@helmx/protocol/browser'
import { usePluginContext } from '@helmx/plugin-client'
import { withNoteSource } from '../navigation.js'
import { useNoteCreation } from './use-note-creation.ts'

const CAPTURE_MENU_COPY = {
  label: { en: 'Capture to Notes', 'zh-CN': '沉淀到笔记' },
  capturing: { en: 'Capturing…', 'zh-CN': '沉淀中…' },
  success: { en: 'Captured to notes: ', 'zh-CN': '已沉淀到笔记：' },
  fallback: { en: 'Captured conversation to notes.', 'zh-CN': '已将对话沉淀到笔记。' },
  failedPrefix: { en: 'Failed to capture note: ', 'zh-CN': '沉淀笔记失败：' },
} as const satisfies Record<string, LocalizedText>

export function ConversationCaptureMenuItem({ conversation, menuOpen, registerMenuItems }: ConversationHeaderSlotProps) {
  const { callAction, notify } = usePluginContext()
  const { t, pending, run } = useNoteCreation(CAPTURE_MENU_COPY)
  const conversationId = conversation.id
  useLayoutEffect(() => {
    if (!menuOpen) return
    return registerMenuItems([{
      id: 'capture-conversation', icon: pending ? 'loader' : 'notebook-pen', disabled: pending,
      label: t(pending ? CAPTURE_MENU_COPY.capturing : CAPTURE_MENU_COPY.label),
      onSelect: () => void run(
        () => callAction('capture_conversation', { conversationId }, { conversationId }),
        (note, message) => notify(message, 'success', note.target ? { view: withNoteSource(note.target, conversationId) } : undefined),
        message => notify(message, 'error'),
      ),
    }])
  }, [menuOpen, registerMenuItems, conversationId, callAction, notify, pending, run, t])
  return null
}
