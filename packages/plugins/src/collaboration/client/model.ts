import { usePluginLocale } from '@helmx/plugin-client'
export { questionLabel, useConversationLink, useConversationComparison as useComparison, useEnvironmentCheck } from '@helmx/plugin-client'

export function useText() {
  const locale = usePluginLocale()
  return (en: string, zh: string) => locale === 'zh-CN' ? zh : en
}
