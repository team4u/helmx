import { questionLabel, usePluginClientHost } from '@helmx/plugin-client'
import type { AskSpec } from '@helmx/protocol/browser'
import { HelmxIcon, ListRow, resolveLocalizedText } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'

export function AskReminder({ ask, context, split, more, onLeave, isCurrent, onPreview }: {
  ask: AskSpec
  context?: string
  split?: boolean
  more?: number
  onLeave?: () => void
  isCurrent?: () => boolean
  onPreview?: (ask: AskSpec, origin: HTMLElement) => void
}) {
  const { locale, t } = useWebLocale()
  const host = usePluginClientHost()
  const approval = ask.kind === 'approval'
  const title = questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale)
  const action = t(approval ? 'composer.ask.goToApproval' : 'composer.ask.goToQuestion')
  const source = `#${ask.conversationId}`
  const label = [action, title, source, context].filter(Boolean).join(' · ')
  return <ListRow className="ask-reminder" data-request-key={`ask:${ask.id}`} aria-label={label}
    onSelect={event => {
      if (isCurrent?.() === false) return
      if (onPreview) return onPreview(ask, event.currentTarget)
      onLeave?.()
      host.openTarget(`conversation:${ask.conversationId}`, { askId: ask.id, split })
    }}
    leading={<HelmxIcon name={approval ? 'shield' : 'help-circle'} size={14} />}
    title={<span className="ask-reminder-content" title={label}>
      <span className="truncate">{title}</span>
      {context && context !== title && <small className="truncate">{context}</small>}
    </span>}
    meta={<span className="ask-reminder-source mono">{source}{more ? ` +${more}` : ''}<HelmxIcon name="arrow-up-right" size={13} /></span>} />
}
