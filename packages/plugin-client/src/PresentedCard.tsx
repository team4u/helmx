import { hash as sha256 } from 'fast-sha256'
import { useMemo, type ComponentType } from 'react'
import type { MarkdownCodeBlockProps, ToolViewProps } from '@helmx/protocol/browser'
import { TimelineRow } from '@helmx/ui'
import { usePluginTranslator } from './i18n.js'
import { asRecord } from './client-utils.js'

function readReceipt(props: ToolViewProps) {
  if (props.presentationMeta) return props.presentationMeta
  if (typeof props.result !== 'string') return asRecord(props.result)
  try { return asRecord(JSON.parse(props.result)) } catch { return undefined }
}

// LAN deployments may be plain HTTP, where browsers do not expose crypto.subtle.
function digestInput(code: string, language: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ code, language }))
  return Array.from(sha256(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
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
  const code = source?.code
  const receipt = readReceipt(call)
  const expected = receipt?.inputSha256
  const eligible = status === 'done' && !isError && args?._truncated !== true && source?._truncated !== true &&
    receipt?.accepted === true && receipt.language === language && typeof expected === 'string' && /^[0-9a-f]{64}$/.test(expected) &&
    typeof language === 'string' && languages.includes(language) && typeof code === 'string' && code.length > 0
  const digest = useMemo(() => eligible ? digestInput(code, language) : undefined, [eligible, code, language])
  if (eligible && digest === expected) {
    return <Renderer code={code} language={language} conversationId={conversationId} detail={detail} />
  }
  const pending = !isError && status === 'running'
  const label = pending ? t({ en: 'Checking card…', 'zh-CN': '正在检查卡片…' })
    : t({ en: 'Card unavailable. Validation failed or the source could not be verified.', 'zh-CN': '卡片未通过检查或无法核实源码完整性' })
  return <TimelineRow title={label} detail={detail} icon={pending ? 'loader' : 'x'} spinning={pending}
    error={!pending} errorLabel={pending ? undefined : label} />
}
