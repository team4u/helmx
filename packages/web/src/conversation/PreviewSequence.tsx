import { IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'

export function PreviewSequence({ index, count, move }: { index: number; count: number; move: (delta: number) => void }) {
  const { t } = useWebLocale()
  return (
    <span className="preview-sequence tabular-nums">
      <IconButton size="sm" icon="chevron-left" label={t('conv.preview.previous')} disabled={index === 0} onClick={() => move(-1)} />
      {index + 1}/{count}
      <IconButton size="sm" icon="chevron-right" label={t('conv.preview.next')} disabled={index + 1 === count} onClick={() => move(1)} />
    </span>
  )
}
