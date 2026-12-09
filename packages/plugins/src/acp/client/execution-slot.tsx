/**
 * Decoupled UI slot contribution from `builtin:acp` into `builtin:workflow`:
 * - `AcpExecutionInspectSlot` (`builtin:workflow/external-execution-inspect`):
 *   claims only ACP executions (`agentType` starts with `acp:` or `executionId` starts with `acp_`),
 *   renders a compact `activity` icon button, and lazily mounts `<AcpExecutionDrawer>`
 *   on first open so untouched timeline rows mount zero hidden Dialog instances while
 *   still allowing Radix DialogContent to restore focus on close.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { useState, type MouseEvent, type ReactNode } from 'react'
import { IconButton } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { acpInspectExecutionTitle } from './copy.ts'
import { AcpExecutionDrawer } from './execution-drawer.tsx'
import { isAcpExternalExecution } from './execution-models.ts'

export interface AcpExecutionInspectSlotProps {
  executionId?: string
  agentType?: string
  label?: string
  nodeId?: string
  status?: string
  surface?: 'trace' | 'card'
  /** Render drawer inline without portal (for isolated DOM tests). */
  inlineDrawer?: boolean
}

export function AcpExecutionInspectSlot(props: AcpExecutionInspectSlotProps): ReactNode {
  const locale = usePluginLocale()
  const [open, setOpen] = useState(false)
  const [everOpened, setEverOpened] = useState(false)

  if (!isAcpExternalExecution(props.agentType, props.executionId)) {
    return null
  }

  const executionId = props.executionId.trim()
  const triggerLabel = acpInspectExecutionTitle(props.label ?? executionId, locale)

  return (
    <>
      <IconButton
        variant="ghost"
        size="xs"
        icon="activity"
        className={props.surface === 'card' ? 'acp-compact-slot-btn' : undefined}
        label={triggerLabel}
        title={triggerLabel}
        onClick={(e: MouseEvent<HTMLButtonElement>) => {
          e.stopPropagation()
          setEverOpened(true)
          setOpen(true)
        }}
      />
      {everOpened ? (
        <AcpExecutionDrawer
          open={open}
          executionId={executionId}
          agentType={props.agentType}
          label={props.label}
          nodeId={props.nodeId}
          fallbackStatus={props.status}
          inline={props.inlineDrawer}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}
