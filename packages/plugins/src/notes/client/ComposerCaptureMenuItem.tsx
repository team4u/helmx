/**
 * Unified composer `+` menu item (`COMPOSER_MENU_SLOT`) for silent conversation
 * distillation into `builtin:notes` (`ComposerCaptureMenuItem`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ComposerMenuSlotProps, HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { DropdownMenuItem, HelmxIcon, resolveLocalizedText } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'

export interface CaptureConversationResult {
  vault?: string
  path?: string
  title?: string
  target?: string
}

export interface ComposerCaptureMenuItemProps extends ComposerMenuSlotProps {
  onCaptured?: (result: CaptureConversationResult) => void
}

const CAPTURE_MENU_COPY = {
  label: { en: 'Capture to Notes', 'zh-CN': '沉淀到笔记' },
  description: { en: 'Distill this conversation into a note', 'zh-CN': '将本轮对话静默提炼为一篇笔记' },
  capturing: { en: 'Capturing...', 'zh-CN': '沉淀中...' },
  capturedFallback: { en: 'Captured conversation to notes.', 'zh-CN': '已将对话沉淀到笔记。' },
  failedPrefix: { en: 'Failed to capture note: ', 'zh-CN': '沉淀笔记失败：' },
} as const satisfies Record<string, LocalizedText>

function parseCaptureResult(raw: unknown): CaptureConversationResult {
  if (typeof raw !== 'object' || raw === null) return {}
  const r = raw as Record<string, unknown>
  return {
    ...(typeof r.vault === 'string' ? { vault: r.vault } : {}),
    ...(typeof r.path === 'string' ? { path: r.path } : {}),
    ...(typeof r.title === 'string' ? { title: r.title } : {}),
    ...(typeof r.target === 'string' ? { target: r.target } : {}),
  }
}

function formatCapturedNotice(result: CaptureConversationResult, locale: HelmxLocale): string {
  const title = result.title?.trim() ?? ''
  const notePath = result.path?.trim() ?? ''
  const detail = title && notePath ? `${title} (${notePath})` : title || notePath
  if (detail === '') return resolveLocalizedText(CAPTURE_MENU_COPY.capturedFallback, locale)
  return locale === 'zh-CN' ? `已沉淀到笔记：${detail}` : `Captured to notes: ${detail}`
}

export function ComposerCaptureMenuItem({
  conversation, onCloseMenu, disabled, onCaptured,
}: ComposerCaptureMenuItemProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const [pending, setPending] = useState(false)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  if (conversation === undefined) return null

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const handleCapture = async (): Promise<void> => {
    if (inFlightRef.current || disabled === true) return
    inFlightRef.current = true
    if (mountedRef.current) setPending(true)
    onCloseMenu?.()
    try {
      const raw = await ctx.callAction('capture_conversation', { conversationId: conversation.id }, { conversationId: conversation.id })
      const result = parseCaptureResult(raw)
      ctx.notify(formatCapturedNotice(result, locale), 'success', result.target ? { view: result.target } : undefined)
      onCaptured?.(result)
    } catch (err) {
      ctx.notify(`${t(CAPTURE_MENU_COPY.failedPrefix)}${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) setPending(false)
    }
  }

  return (
    <DropdownMenuItem
      className="notes-capture-menu-item"
      icon={pending ? <HelmxIcon name="loader" size={14} className="spin-slow" /> : 'notebook-pen'}
      description={pending ? t(CAPTURE_MENU_COPY.capturing) : t(CAPTURE_MENU_COPY.description)}
      disabled={disabled === true || pending}
      data-notes-capture-menu-item="true"
      onSelect={() => void handleCapture()}
    >
      {t(CAPTURE_MENU_COPY.label)}
    </DropdownMenuItem>
  )
}
