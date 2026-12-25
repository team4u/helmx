import { useEffect, useMemo, useState, type ComponentType } from 'react'
import type { MarkdownCodeBlockProps, ToolViewProps } from '@helmx/protocol/browser'
import { TimelineRow } from '@helmx/ui'
import { usePluginTranslator } from './i18n.js'
import { asRecord } from './client-utils.js'

function readReceipt(props: ToolViewProps) {
  if (props.presentationMeta) return props.presentationMeta
  if (typeof props.result !== 'string') return asRecord(props.result)
  try { return asRecord(JSON.parse(props.result)) } catch { return undefined }
}

async function digestInput(code: string, language: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ code, language }))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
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
  // A previous verification must never authorize a new input, even during the render before effects run.
  const candidate = useMemo(() => eligible ? { code, language } : undefined, [eligible, code, language])
  const [checked, setChecked] = useState<{ input: NonNullable<typeof candidate>; digest?: string }>()
  useEffect(() => {
    if (!candidate) return
    let active = true
    void digestInput(candidate.code, candidate.language).then(
      digest => { if (active) setChecked({ input: candidate, digest }) },
      () => { if (active) setChecked({ input: candidate }) },
    )
    return () => { active = false }
  }, [candidate])
  if (candidate && checked?.input === candidate && checked.digest === expected) {
    return <Renderer {...candidate} conversationId={conversationId} detail={detail} />
  }
  const pending = !isError && (status === 'running' || (candidate !== undefined && checked?.input !== candidate))
  const label = pending ? t({ en: 'Checking card…', 'zh-CN': '正在检查卡片…' })
    : candidate && !checked?.digest ? t({ en: 'Card verification requires Web Crypto. Use HTTPS or localhost.', 'zh-CN': '卡片校验需要 Web Crypto，请使用 HTTPS 或 localhost' })
    : t({ en: 'Card unavailable. Validation failed or the source could not be verified.', 'zh-CN': '卡片未通过检查或无法核实源码完整性' })
  return <TimelineRow title={label} detail={detail} icon={pending ? 'loader' : 'x'} spinning={pending}
    error={!pending} errorLabel={pending ? undefined : label} />
}
