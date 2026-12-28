import { useEffect, useState } from 'react'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import type { ContextReceiptDetailSlotProps } from '../../context-receipt/detail-slot.js'
import { PrivacyError } from './ConfigEditor.js'
import { C } from './copy.js'
import { callPrivacy, readHistory } from './model.js'
import { PrivacyHits } from './PrivacyPreview.js'
import type { RecordItem } from './types.js'

export function PrivacyReceipt(props: ContextReceiptDetailSlotProps) {
  const { conversationId, taskId, attempt, outcome } = props
  return <ReceiptDetails key={`${conversationId}/${taskId}/${attempt}/${outcome}`} {...props} />
}

function ReceiptDetails({ conversationId, taskId, attempt }: ContextReceiptDetailSlotProps) {
  const t = usePluginTranslator()
  const { callAction } = usePluginContext()
  const [records, setRecords] = useState<RecordItem[]>([])
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    setFailed(false)
    void callPrivacy(callAction, 'history', { conversationId }, request.signal).then(readHistory).then(result => {
      if (!request.signal.aborted) setRecords(result.filter(record => (
        record.taskId === taskId && record.attempt === attempt && record.hits.some(hit => hit.count > 0)
      )))
    }, () => {
      if (!request.signal.aborted) setFailed(true)
    })
    return () => request.abort()
  }, [callAction, conversationId, taskId, attempt, retry])

  if (failed) return <PrivacyError message={t(C.historyFailed)} retry={() => setRetry(n => n + 1)} />
  if (records.length === 0) return null
  return (
    <div className="flex-col gap-1 divider-t" role="group" aria-label={t(C.privacyReceipt)}>
      <strong className="text-xs">{t(C.privacyReceipt)}</strong>
      {records.map(({ at, provider, hits }, index) => (
        <div key={`${provider}/${at}/${index}`} className="flex-col gap-1">
          <span className="text-xs text-muted mono break-word">{provider}</span>
          <PrivacyHits hits={hits} />
        </div>
      ))}
    </div>
  )
}
