import { PluginQueryState, type PluginQuery } from '@helmx/plugin-client'
import { Button, Callout, ScreenSection, Stack, ToolDetailText } from '@helmx/ui'
import { useText } from './project-model.ts'

export function ProjectReadError({ message, detail, retry, warning = false }: {
  message: string; detail: string; retry?: () => void; warning?: boolean
}) {
  const t = useText()
  return <Callout tone={warning ? 'warn' : 'err'}><Stack gap="xs">
    <Stack direction="horizontal" gap="sm" align="center" wrap>
      <span role="alert">{message}</span>
      {retry && <Button variant="inline" size="xs" onClick={retry}>{t('Retry', '重试')}</Button>}
    </Stack>
    <ScreenSection key={detail} title={t('Error details', '错误详情')} collapsible defaultOpen={false}>
      <ToolDetailText text={detail} />
    </ScreenSection>
  </Stack></Callout>
}

export function ProjectDetailState({ query }: { query: PluginQuery<unknown> }) {
  const t = useText()
  const { error, retry } = query
  if (!error) return <PluginQueryState query={query} />
  const removed = /\bproject_not_found\b|^Project '.+' does not exist/i.test(error)
  const archived = /\bproject_archived\b|^Project '.+' is archived/i.test(error)
  const malformed = /\b(?:invalid_plugin_output|invalid_project_record|outputSchema)\b|^Invalid project record\b/i.test(error)
  const message = removed ? t('This project was deleted or is no longer available.', '此项目已删除或不可用。')
    : archived ? t('This project is archived.', '此项目已归档。')
      : malformed ? t('The project data has an unexpected format.', '项目数据格式异常。')
        : t('Could not load the project. Please try again.', '无法加载项目，请重试。')
  return <ProjectReadError message={message} detail={error} warning={removed || archived} retry={removed || archived ? undefined : retry} />
}
