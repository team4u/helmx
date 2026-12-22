import type { LocalizedText } from '@helmx/protocol'

export function workflowRunSubmitted(name: string): LocalizedText {
  return { en: `Run submitted for "${name}"`, 'zh-CN': `已提交「${name}」的运行请求` }
}
