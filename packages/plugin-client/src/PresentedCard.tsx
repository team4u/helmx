import type { ComponentType } from 'react'
import type { MarkdownCodeBlockProps, ToolViewProps } from '@helmx/protocol/browser'
import { TimelineRow } from '@helmx/ui'
import { usePluginTranslator } from './i18n.js'
import { asRecord } from './client-utils.js'

function readReceipt(props: ToolViewProps) {
  if (props.presentationMeta) return props.presentationMeta
  if (typeof props.result !== 'string') return asRecord(props.result)
  try { return asRecord(JSON.parse(props.result)) } catch { return undefined }
}

/** Only a completed call with a matching receipt can acquire the normal renderer and its controls. */
export function PresentedCard({ call, languages, render: Renderer }: {
  call: ToolViewProps
  languages: readonly string[]
  render: ComponentType<MarkdownCodeBlockProps & Pick<ToolViewProps, 'detail'>>
}) {
  const t = usePluginTranslator()
  const { conversationId, status, detail, isError } = call
  const args = asRecord(call.input)
  const source = args && 'input' in args ? asRecord(args.input) : args
  const language = source?.language
  const receipt = readReceipt(call)
  if (status === 'done' && !isError && receipt?.accepted === true && receipt.language === language &&
    typeof language === 'string' && languages.includes(language) && typeof source?.code === 'string') {
    return <Renderer language={language} code={source.code} conversationId={conversationId} detail={detail} />
  }
  const pending = !isError && status === 'running'
  const label = pending ? t({ en: 'Checking card…', 'zh-CN': '正在检查卡片…' })
    : t({ en: 'Card unavailable', 'zh-CN': '卡片未通过检查或内容不完整' })
  return <TimelineRow title={label} detail={detail} icon={pending ? 'loader' : 'x'} spinning={pending}
    error={!pending} errorLabel={pending ? undefined : label} />
}
