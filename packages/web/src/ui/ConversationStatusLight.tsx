/**
 * 统一的会话状态指示灯组件（`@helmx/web` 唯一入口）：
 * 由纯函数 `resolveConversationStatusLight` 裁决语义 tone 与本地化 tooltip，
 * 视觉层直接复用 `@helmx/ui` `<StatusLight>`，供侧栏工作集、会话总览卡片/芯片、
 * Omnibox 搜索行等全部会话条目共用，确保 5 态 + 后台空心蓝环全站永不遗漏。
 */
import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { StatusLight, type StatusLightSize } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  resolveConversationStatusLight,
  type StatusAggregateCounts,
} from '../shell/background-activity-model.js'
import type { ConversationBackgroundActivity } from '../shell/conversation-status-model.js'

export interface ConversationStatusLightProps {
  conv: Pick<
    ConversationSummary,
    'status' | 'pendingAskCount' | 'doing' | 'lastError' | 'contextUsage'
  >
  background?: ConversationBackgroundActivity
  aggregate?: StatusAggregateCounts
  showDone?: boolean
  /** Optional wrapper slot class (e.g. `.sidebar-status-slot`, `.overview-card-status-slot`). */
  slotClassName?: string
  /** Optional class forwarded onto `<StatusLight>`. */
  className?: string
  /** Dot size tier (`'sm'` = 6px default for compact rows/chips; `'md'` = 8px). */
  size?: StatusLightSize
  /** True when inside an interactive button whose own label/title carries status. */
  decorative?: boolean
}

export function ConversationStatusLight({
  conv,
  background,
  aggregate,
  showDone = true,
  slotClassName,
  className,
  size = 'sm',
  decorative = false,
}: ConversationStatusLightProps): ReactNode {
  const { t } = useWebLocale()
  const resolved = resolveConversationStatusLight({
    conv,
    background,
    aggregate,
    showDone,
    t,
  })
  if (resolved.tone === null) return null

  const light = decorative ? (
    <StatusLight
      tone={resolved.tone}
      size={size}
      decorative
      title={resolved.tooltip}
      className={className}
    />
  ) : (
    <StatusLight
      tone={resolved.tone}
      size={size}
      role="status"
      title={resolved.tooltip}
      aria-label={resolved.tooltip}
      className={className}
    />
  )

  return slotClassName === undefined ? light : <span className={slotClassName}>{light}</span>
}
