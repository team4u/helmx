import { IconButton, Stack } from '@helmx/ui'
import { useText } from './model.ts'

export function Pager({ page, more, previous, next }: {
  page: number; more: boolean; previous: () => void; next: () => void
}) {
  const t = useText()
  if (!page && !more) return null
  return <Stack direction="horizontal" justify="center" align="center">
    <IconButton size="sm" label={t('Previous page', '上一页')} icon="chevron-left" disabled={!page} onClick={previous} />
    <span className="tabular-nums">{page + 1}</span>
    <IconButton size="sm" label={t('Next page', '下一页')} icon="chevron-right" disabled={!more} onClick={next} />
  </Stack>
}
