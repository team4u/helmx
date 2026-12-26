import { useId, useMemo, useState, type ReactNode } from 'react'
import { TimelineRow } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ProcessShortcutCommand } from './timeline-model.js'
import type { TurnRenderBlock } from './tool-execution-model.js'
import { useProcessDisclosure } from './use-process-disclosure.js'
import { processPreview } from './turn-process.js'

interface TurnProcessProps {
  records: readonly TurnRenderBlock[]
  running: boolean
  interrupted: boolean
  backgroundCount: number
  elapsed?: string
  shortcut?: ProcessShortcutCommand
  onInspect?: () => void
  children: (open: boolean) => ReactNode
}

export function TurnProcess({ records, running, interrupted, backgroundCount, elapsed, shortcut, onInspect, children }: TurnProcessProps) {
  const { t } = useWebLocale()
  const bodyId = useId()
  const { open, toggle } = useProcessDisclosure(false, shortcut)
  // Keep the space the reader has already seen. A fresh history mount starts with just the disclosure.
  const [rows, setRows] = useState(0)
  const preview = useMemo(() => running || rows > 0 ? processPreview(records, backgroundCount, t) : [], [records, running, rows, backgroundCount, t])
  if (running && rows < preview.length) setRows(preview.length)
  if (records.length === 0) return null
  const lines = preview.slice(0, rows)
  while (lines.length < rows) lines.push('')
  const title = interrupted ? t('conv.turn.stopped') : backgroundCount ? t('conv.turn.waitingForReport')
    : t(running ? 'conv.turn.processRunning' : 'conv.turn.process')
  return (
    <div className="msg-ai-process">
      <TimelineRow
        data-process-toggle="shell"
        title={title}
        trailing={running || rows > 0 ? elapsed : undefined}
        preview={lines}
        disclosure={{
          open, controls: bodyId, label: t(open ? 'conv.turn.processCollapse' : 'conv.turn.processExpand'),
          onToggle: () => {
            if (!open) onInspect?.()
            toggle()
          },
        }}
      />
      <div id={bodyId} hidden={!open} className="msg-ai-process-body">{children(open)}</div>
    </div>
  )
}
