import { Button, Callout, LoadingState, Stack } from '@helmx/ui'
import { usePluginTranslator } from '../i18n.js'
import type { PluginQuery } from './use-plugin-query.js'

export function PluginQueryState({ query }: { query: PluginQuery<unknown> }) {
  const t = usePluginTranslator()
  if (query.error) return <Callout tone="err"><Stack gap="xs" align="start">
    <span role="alert">{query.error}</span>
    <Button size="xs" onClick={query.retry}>{t({ en: 'Retry', 'zh-CN': '重试' })}</Button>
  </Stack></Callout>
  return query.data === undefined ? <LoadingState label={t({ en: 'Loading…', 'zh-CN': '加载中…' })} /> : null
}
