import type { ReactNode } from 'react'
import { Button, Dialog, DialogTitle, IconButton, MobileSheet, ModalDialog, Stack } from '@helmx/ui'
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
