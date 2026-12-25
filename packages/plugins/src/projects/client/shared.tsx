import { Button, Callout, LoadingState, Stack } from '@helmx/ui'
import { useText, type Query } from './project-model.ts'

export function QueryState({ query }: { query: Query<unknown> }) {
  const t = useText()
  if (query.error) return <Callout tone="err"><Stack gap="xs" align="start">
    <span role="alert">{query.error}</span>
    <Button size="xs" onClick={query.retry}>{t('Retry', '重试')}</Button>
  </Stack></Callout>
  return query.data === undefined ? <LoadingState label={t('Loading…', '加载中…')} /> : null
}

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
