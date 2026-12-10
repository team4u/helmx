import { useId } from 'react'
import { Button, HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'

/** Collapsible tail of a terminal snapshot attached to the ask (context or fenced description block). */
export function AskCardSnapshot({
  text,
  open,
  onToggle,
}: {
  text: string
  open: boolean
  onToggle: () => void
}) {
  const { t } = useWebLocale()
  const panelId = useId()
  const label = t('composer.ask.terminalSnapshot')
  return (
    <div className="ask-dock-snapshot">
      <Button
        variant="ghost"
        size="sm"
        icon={<HelmxIcon name={open ? 'chevron-down' : 'chevron-right'} size={12} />}
        className="ask-dock-snapshot-btn"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
      >
        {label}
      </Button>
      {open ? (
        <pre
          id={panelId}
          tabIndex={0}
          role="region"
          aria-label={label}
          className="code-block-pre selectable ask-dock-snapshot-pre"
        >
          <code>{text}</code>
        </pre>
      ) : null}
    </div>
  )
}
