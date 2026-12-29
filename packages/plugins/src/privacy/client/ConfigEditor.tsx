import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { Button, Card, EditorActions, ErrorText, LoadingState, Stack, isImeComposingEvent } from '@helmx/ui'
import { C } from './copy.js'
import type { EditorSectionProps } from '@helmx/protocol/browser'
import { getConfig, PrivacyConflict, saveConfig } from './model.js'
import type { Config } from './types.js'

export interface ConfigEditorState {
  config: Config
  status: 'idle' | 'saving' | 'saved' | 'error' | 'conflict'
  save: (update: (latest: Config) => Config) => Promise<boolean>
  clearStatus: () => void
}

export function ConfigEditor({ children }: { children: (state: ConfigEditorState) => ReactNode }) {
  const { callAction } = usePluginContext()
  const t = usePluginTranslator()
  const [config, setConfig] = useState<Config>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [status, setStatus] = useState<ConfigEditorState['status']>('idle')
  const saving = useRef(false)
  const read = useRef<AbortController | null>(null)

  useEffect(() => {
    const request = new AbortController()
    read.current = request
    setLoadFailed(false)
    void getConfig(callAction, request.signal).then(result => {
      if (!request.signal.aborted) setConfig(result)
    }, () => {
      if (!request.signal.aborted) setLoadFailed(true)
    })
    return () => request.abort()
  }, [callAction, retry])

  async function save(update: (latest: Config) => Config) {
    if (saving.current || !config) return false
    saving.current = true
    setStatus('saving')
    try {
      const saved = await saveConfig(callAction, config, update)
      // A refresh started before the write may still return the previous policy.
      read.current?.abort()
      setLoadFailed(false)
      setConfig(saved)
      setStatus('saved')
      return true
    } catch (error) {
      if (error instanceof PrivacyConflict) {
        read.current?.abort()
        setConfig(error.latest)
        setStatus('conflict')
      } else setStatus('error')
      return false
    } finally {
      saving.current = false
    }
  }

  const clearStatus = () => { if (!saving.current) setStatus('idle') }
  return <>
    {loadFailed && <PrivacyError message={t(C.loadFailed)} retry={() => setRetry(n => n + 1)} />}
    {config ? children({ config, status, save, clearStatus }) : !loadFailed && <LoadingState label={t(C.loading)} />}
  </>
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

export function ConfigSection({ label, status, dirty, disabled, conflict, onSave, onCancel, children, registerEditSection }: EditorSectionProps & {
  label?: string; status: ConfigEditorState['status']; dirty: boolean; disabled?: boolean; conflict?: boolean
  onSave: () => void; onCancel: () => void; children: ReactNode
}) {
  const t = usePluginTranslator()
  const saving = status === 'saving'
  const blocked = disabled || conflict || status === 'conflict'
  useEffect(() => {
    if (saving || dirty) return registerEditSection?.(saving ? 'busy' : 'dirty')
  }, [saving, dirty, registerEditSection])
  return (
    <Card variant="subtle" onKeyDown={event => {
      if (event.defaultPrevented || event.key !== 'Enter' || event.ctrlKey === event.metaKey || event.altKey || event.shiftKey || isImeComposingEvent(event)) return
      event.preventDefault()
      if (dirty && !blocked && !saving) onSave()
    }}>
      <Stack gap="sm">
        {children}
        <EditorActions saveLabel={label ?? t(C.save)} saving={saving} saveDisabled={blocked || !dirty} onSave={onSave}
          onCancel={dirty || blocked || status === 'error' ? onCancel : undefined} cancelLabel={t(C.cancel)}
          leading={<>
            {(conflict || status === 'conflict') && <ErrorText live>{t(C.conflict)}</ErrorText>}
            {status === 'error' && <ErrorText live>{t(C.saveFailed)}</ErrorText>}
            {status === 'saved' && !dirty && <span role="status" className="text-xs text-muted">{t(C.saved)}</span>}
          </>} />
      </Stack>
    </Card>
  )
}
