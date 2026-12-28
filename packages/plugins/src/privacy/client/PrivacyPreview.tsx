import { useEffect, useMemo, useState } from 'react'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { Badge, EmptyState, Field, HelperText, LoadingState, Stack, Textarea } from '@helmx/ui'
import { PrivacyError } from './ConfigEditor.js'
import { ACTION_LABEL, C, KIND_LABEL } from './copy.js'
import { callPrivacy, readPreview } from './model.js'
import type { Config, Hit, PreviewResult } from './types.js'

export function PrivacyPreview({ config }: { config: Config }) {
  const t = usePluginTranslator()
  const { callAction } = usePluginContext()
  const [text, setText] = useState('')
  const [composing, setComposing] = useState(false)
  const [retry, setRetry] = useState(0)
  const input = useMemo(() => ({ text, config, composing, retry }), [text, config, composing, retry])
  const [response, setResponse] = useState<{ input: typeof input; result?: PreviewResult }>()

  useEffect(() => {
    if (input.text === '' || input.composing) return
    const request = new AbortController()
    const timer = setTimeout(() => {
      void callPrivacy(callAction, 'preview', { text: input.text, config: input.config }, request.signal).then(readPreview).then(result => {
        if (!request.signal.aborted) setResponse({ input, result })
      }, () => {
        if (!request.signal.aborted) setResponse({ input })
      })
    }, 300)
    return () => {
      clearTimeout(timer)
      request.abort()
    }
  }, [callAction, input])

  const current = response?.input === input ? response : undefined
  const result = current?.result
  return (
    <Stack gap="sm">
      <Field label={t(C.sample)} hint={t(C.previewHint)}>
        <Textarea
          rows={3} value={text} onChange={event => { setText(event.target.value); setResponse(undefined) }}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          autoComplete="off" autoCapitalize="off" spellCheck={false}
        />
      </Field>
      {text !== '' && !composing && (!current ? <LoadingState label={t(C.previewing)} />
        : !result ? <PrivacyError message={t(C.previewFailed)} retry={() => setRetry(n => n + 1)} />
          : <Stack gap="sm">
            <Field label={t(C.output)}><Textarea mono rows={3} readOnly value={result.text} /></Field>
            {result.hits.some(hit => hit.count > 0) ? <PrivacyHits hits={result.hits} /> : <EmptyState compact title={t(C.noHits)} />}
            {result.hits.some(hit => hit.count > 0 && hit.action === 'block') && <HelperText>{t(C.blocked)}</HelperText>}
          </Stack>)}
    </Stack>
  )
}

export function PrivacyHits({ hits }: { hits: Hit[] }) {
  const t = usePluginTranslator()
  const tones = { mask: 'neutral', warn: 'warn', block: 'err', ignore: 'neutral' } as const
  return (
    <div className="flex-row-sm flex-wrap">
      {hits.filter(hit => hit.count > 0).map(hit => (
        <Badge key={`${hit.kind}/${hit.action}`} tone={tones[hit.action]}>
          {t(KIND_LABEL[hit.kind])} · {t(ACTION_LABEL[hit.action])} <span className="tabular-nums">×{hit.count}</span>
        </Badge>
      ))}
    </div>
  )
}
