import { IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'

export function PreviewSequence({ index, count, move, files }: {
  index: number; count: number; move: (delta: -1 | 1) => void; files?: boolean
}) {
  const { t } = useWebLocale()
  if (index < 0 || count < 2) return null
  // The Diff pager keeps focus at either edge so keyboard users can reverse direction.
  const edge = (disabled: boolean) => files ? { 'aria-disabled': disabled } : { disabled }
  return (
    <span className="preview-sequence tabular-nums">
      <IconButton size="sm" icon="chevron-left" label={t(files ? 'conv.turn.prevFile' : 'conv.preview.previous')} {...edge(index === 0)} onClick={() => move(-1)} />
      <span className={files ? 'turn-touched-viewer-pos mono' : undefined} aria-live="polite"
        title={files ? t('conv.turn.filePosition', { index: index + 1, count }) : undefined}>{index + 1}/{count}</span>
      <IconButton size="sm" icon="chevron-right" label={t(files ? 'conv.turn.nextFile' : 'conv.preview.next')} {...edge(index + 1 === count)} onClick={() => move(1)} />
    </span>
  )
}
