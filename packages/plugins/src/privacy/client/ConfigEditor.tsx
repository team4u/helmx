import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { Button, ErrorText, LoadingState } from '@helmx/ui'
import { C } from './copy.js'
import { getConfig, saveConfig } from './model.js'
import type { Config } from './types.js'

export interface ConfigEditorState {
  config: Config
  status: 'idle' | 'saving' | 'saved' | 'error'
  save: (update: (latest: Config) => Config) => Promise<boolean>
}

export function ConfigEditor({ children }: { children: (state: ConfigEditorState) => ReactNode }) {
  const { callAction } = usePluginContext()
  const t = usePluginTranslator()
  const [config, setConfig] = useState<Config>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [status, setStatus] = useState<ConfigEditorState['status']>('idle')
  const saving = useRef(false)

  useEffect(() => {
    const request = new AbortController()
    setLoadFailed(false)
    void getConfig(callAction, request.signal).then(result => {
      if (!request.signal.aborted) setConfig(result)
    }, () => {
      if (!request.signal.aborted) setLoadFailed(true)
    })
    return () => request.abort()
  }, [callAction, retry])

  async function save(update: (latest: Config) => Config) {
    if (saving.current) return false
    saving.current = true
    setStatus('saving')
    try {
      setConfig(await saveConfig(callAction, update))
      setStatus('saved')
      return true
    } catch {
      setStatus('error')
      return false
    } finally {
      saving.current = false
    }
  }

  if (loadFailed) return <PrivacyError message={t(C.loadFailed)} retry={() => setRetry(n => n + 1)} />
  if (!config) return <LoadingState label={t(C.loading)} />
  return children({ config, status, save })
}

export function PrivacyError({ message, retry }: { message: string; retry: () => void }) {
  const t = usePluginTranslator()
  return (
    <div className="flex-row-sm flex-wrap">
      <ErrorText live>{message}</ErrorText>
      <Button size="xs" variant="inline" onClick={retry}>{t(C.retry)}</Button>
    </div>
  )
}

export function ConfigSave({ label, status, dirty, disabled, onClick }: {
  label: string; status: ConfigEditorState['status']; dirty: boolean; disabled?: boolean; onClick: () => void
}) {
  const t = usePluginTranslator()
  return (
    <div className="flex-between flex-wrap gap-2">
      <div>
        {status === 'error' && <ErrorText live>{t(C.saveFailed)}</ErrorText>}
        {status === 'saved' && !dirty && <span role="status" className="text-xs text-muted">{t(C.saved)}</span>}
      </div>
      <Button variant="primary" size="sm" pending={status === 'saving'} disabled={disabled || !dirty} onClick={onClick}>{label}</Button>
    </div>
  )
}
