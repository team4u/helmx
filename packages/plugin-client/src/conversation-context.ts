import type { AskSpec, HelmxLocale, HostNodesSlice } from '@helmx/protocol/browser'
import { useHostNodes, useHostProfiles } from './conversation-hooks.js'
import { usePluginLocale } from './i18n.js'
import { extractSchemaFormFields } from './ui/schema-form-model.js'

export function nodeIssue(nodes: HostNodesSlice | undefined, id: string, t: (en: string, zh: string) => string) {
  if (!nodes) return t('Checking nodes…', '正在检查节点…')
  const node = nodes.find(n => n.id === id)
  if (!node) return t(`Unknown node · ${id}`, `节点不存在 · ${id}`)
  if (!node.online) return t(`Offline · ${id}`, `节点离线 · ${id}`)
}

export function useEnvironmentCheck() {
  const nodes = useHostNodes()
  const profiles = useHostProfiles()
  const locale = usePluginLocale()
  const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
  return (profileId?: string, nodeId?: string) => {
    const profile = profiles?.find(p => p.id === profileId)
    if (profileId && !profiles) return t('Checking profiles…', '正在检查角色…')
    if (profileId && !profile) return t(`Profile unavailable · ${profileId}`, `角色不可用 · ${profileId}`)
    const node = nodeId ?? profile?.nodeId
    return node ? nodeIssue(nodes, node, t) : undefined
  }
}

export function questionLabel(ask: AskSpec, locale: HelmxLocale) {
  if (ask.kind !== 'question') return
  const field = extractSchemaFormFields(ask.inputSchema, { locale }).fields[0]
  return field && field.label !== field.key ? field.label : undefined
}
