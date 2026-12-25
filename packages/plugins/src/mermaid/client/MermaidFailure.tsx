import type { ReactNode } from 'react'
import { Button, Callout } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { MERMAID_COPY as C } from './copy.ts'

export function MermaidFailure({ message, retry, children }: { message: string; retry: () => void; children?: ReactNode }) {
  const t = usePluginTranslator()
  return (
    <Callout tone="err" title={t(C.renderFailed)}>
      <div className="mermaid-error-body flex-col gap-2">
        <span className="selectable">{message}</span>
        <div className="flex-row-md">
          <Button variant="secondary" size="sm" icon="refresh-cw" onClick={retry}>{t(C.retry)}</Button>
        </div>
        {children}
      </div>
    </Callout>
  )
}
