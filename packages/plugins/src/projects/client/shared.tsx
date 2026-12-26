import { useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Button, Dialog, EmptyState, List, ListRow, DialogTitle, IconButton, MobileSheet, ModalDialog, Stack } from '@helmx/ui'
import { useText } from './project-model.ts'

export function SaveButtons({ close, submit, disabled, pending, label }: {
  close: () => void; submit: () => void; disabled: boolean; pending: boolean; label?: string
}) {
  const t = useText()
  return <>
    <div className="flex-1" />
    <Button size="sm" variant="ghost" onClick={close} disabled={pending}>{t('Cancel', '取消')}</Button>
    <Button size="sm" variant="primary" disabled={disabled} pending={pending} onClick={submit}>{label ?? t('Save', '保存')}</Button>
  </>
}

export function ProjectPickerDialog({ mobile, title, pending, close, children }: {
  mobile: boolean; title: string; pending: boolean; close: () => void; children: ReactNode
}) {
  return mobile ? <Dialog open onOpenChange={next => { if (!next && !pending) close() }}>
    <MobileSheet heading={<DialogTitle>{title}</DialogTitle>}>{children}</MobileSheet>
  </Dialog> : <ModalDialog open size="sm" title={title} initialFocus="first-field" closeDisabled={pending} onClose={close}>
    {children}
  </ModalDialog>
}

export function ProjectPager({ offset, size, change, ...page }: {
  offset: number; size: number; change: (next: number) => void
} & ({ total: number } | { more: boolean })) {
  const t = useText()
  const more = 'more' in page ? page.more : offset + size < page.total
  if (!offset && !more) return null
  return <Stack direction="horizontal" justify="center" align="center">
    <IconButton size="sm" label={t('Previous page', '上一页')} icon="chevron-left" disabled={!offset} onClick={() => change(offset - size)} />
    <span className="tabular-nums">{offset / size + 1}{'total' in page && ` / ${Math.ceil(page.total / size)}`}</span>
    <IconButton size="sm" label={t('Next page', '下一页')} icon="chevron-right" disabled={!more} onClick={() => change(offset + size)} />
  </Stack>
}

export function ConversationChoices({ rows, label, empty, disabled, describe, select }: {
  rows: ConversationSummary[]; label: string; empty: string; disabled: boolean
  describe?: (conversation: ConversationSummary) => string | undefined
  select: (conversation: ConversationSummary) => void
}) {
  const t = useText()
  const [limit, setLimit] = useState(50)
  if (!rows.length) return <EmptyState compact title={empty} />
  return <>
    <List density="compact" label={label}>{rows.slice(0, limit).map(c =>
      <ListRow key={c.id} title={c.title || `#${c.id}`} meta={`#${c.id} · ${c.profileId}`} description={describe?.(c)}
        disabled={disabled} onSelect={() => select(c)} />)}</List>
    {rows.length > limit && <Button size="sm" onClick={() => setLimit(limit + 50)}>{t('Show more', '显示更多')}</Button>}
  </>
}
