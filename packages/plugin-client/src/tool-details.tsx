/**
 * Inline raw tool-call details block for conversation-embedded tool traces.
 * Component & type exports only (Fast Refresh compliant).
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { LocalizedText } from '@helmx/protocol/browser'
import { Button, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { usePluginTranslator } from './i18n.js'
import { usePluginContext } from './plugin-context.js'

const TOOL_DETAILS_COPY = {
  callDetails: { en: 'Call details', 'zh-CN': '调用详情' },
  detailsInput: { en: 'Input', 'zh-CN': '输入' },
  detailsOutput: { en: 'Output', 'zh-CN': '输出' },
  openFullArtifact: { en: 'Open full artifact', 'zh-CN': '打开完整产物' },
} as const satisfies Record<string, LocalizedText>

export interface ToolCallDetailsProps {
  input?: unknown
  result?: unknown
  artifactRef?: string
  defaultOpen?: boolean
}

function stringifyPretty(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  try { return JSON.stringify(value, null, 2) ?? String(value) } catch { return String(value) }
}

export function ToolCallDetails({ input, result, artifactRef, defaultOpen = false }: ToolCallDetailsProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const [open, setOpen] = useState(defaultOpen)
  const inputJson = useMemo(() => stringifyPretty(input), [input])
  const resultText = useMemo(() => stringifyPretty(result), [result])

  return (
    <details
      className="tool-call-details"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <summary>{t(TOOL_DETAILS_COPY.callDetails)}</summary>
      <div className="trace-expanded-body selectable">
        {inputJson !== undefined ? (
          <ToolDetailSection title={t(TOOL_DETAILS_COPY.detailsInput)}>
            {typeof input === 'string' ? <ToolDetailText text={inputJson} /> : <pre className="code-block-pre code-block-pre-wrap"><code>{inputJson}</code></pre>}
          </ToolDetailSection>
        ) : null}
        {resultText !== undefined ? (
          <ToolDetailSection title={t(TOOL_DETAILS_COPY.detailsOutput)}>
            {typeof result === 'string' ? <ToolDetailText text={resultText} /> : <pre className="code-block-pre code-block-pre-wrap"><code>{resultText}</code></pre>}
          </ToolDetailSection>
        ) : null}
        {artifactRef !== undefined && artifactRef !== '' ? (
          <Button variant="inline" icon="external-link" title={artifactRef} onClick={() => ctx.openArtifact(artifactRef)}>
            {t(TOOL_DETAILS_COPY.openFullArtifact)}
          </Button>
        ) : null}
      </div>
    </details>
  )
}
