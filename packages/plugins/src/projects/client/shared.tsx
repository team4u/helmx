import { Button } from '@helmx/ui'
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
