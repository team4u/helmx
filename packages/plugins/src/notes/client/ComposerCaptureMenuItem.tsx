/**
 * Unified composer `+` menu item (`COMPOSER_MENU_SLOT`) for silent conversation
 * distillation into `builtin:notes` (`ComposerCaptureMenuItem`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { ReactNode } from 'react'
import type { ComposerMenuSlotProps, LocalizedText } from '@helmx/protocol/browser'
import { DropdownMenuItem, HelmxIcon } from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'

import { useNoteCreation, type CreatedNote } from './use-note-creation.ts'

export interface CaptureConversationResult extends CreatedNote {}

export interface ComposerCaptureMenuItemProps extends ComposerMenuSlotProps {
  onCaptured?: (result: CaptureConversationResult) => void
}

const CAPTURE_MENU_COPY = {
  label: { en: 'Capture to Notes', 'zh-CN': '沉淀到笔记' },
  description: { en: 'Distill this conversation into a note', 'zh-CN': '将本轮对话静默提炼为一篇笔记' },
  capturing: { en: 'Capturing...', 'zh-CN': '沉淀中...' },
  success: { en: 'Captured to notes: ', 'zh-CN': '已沉淀到笔记：' },
  fallback: { en: 'Captured conversation to notes.', 'zh-CN': '已将对话沉淀到笔记。' },
  failedPrefix: { en: 'Failed to capture note: ', 'zh-CN': '沉淀笔记失败：' },
} as const satisfies Record<string, LocalizedText>

export function ComposerCaptureMenuItem({
  conversation, onCloseMenu, disabled, onCaptured,
}: ComposerCaptureMenuItemProps): ReactNode {
  const ctx = usePluginContext()
  const { t, pending, run } = useNoteCreation(CAPTURE_MENU_COPY)
  if (conversation === undefined) return null

  const handleCapture = () => {
    if (disabled === true) return
    void run(() => {
      const conversationId = conversation.id
      return ctx.callAction('capture_conversation', { conversationId }, { conversationId })
    }, (result, message) => {
      ctx.notify(message, 'success', result.target ? { view: result.target } : undefined)
      onCaptured?.(result)
    }, message => ctx.notify(message, 'error'), onCloseMenu)
  }

  return (
    <DropdownMenuItem
      className="notes-capture-menu-item"
      icon={pending ? <HelmxIcon name="loader" size={14} className="spin-slow" /> : 'notebook-pen'}
      description={pending ? t(CAPTURE_MENU_COPY.capturing) : t(CAPTURE_MENU_COPY.description)}
      disabled={disabled === true || pending}
      data-notes-capture-menu-item="true"
      onSelect={handleCapture}
    >
      {t(CAPTURE_MENU_COPY.label)}
    </DropdownMenuItem>
  )
}
