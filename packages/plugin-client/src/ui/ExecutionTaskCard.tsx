import { ConversationActivityLine } from '../conversation-activity-host.js'
import { useConversationPreview } from '../host-port.js'
import { PluginSlot } from '../plugin-slot.js'
import { ExecutionCard, HelmxIcon, ModelBadge, StatusLight, type ExecutionCardProps } from '@helmx/ui'

export interface ExecutionWorktree {
  worktreeId?: string
  path?: string
  branch?: string
  nodeId?: string
}

export function WorktreeAction(props: ExecutionWorktree & { onNavigate?: () => void }) {
  return <PluginSlot name="worktree-actions" inline slotProps={{ ...props }} />
}

type TaskProps = Omit<ExecutionCardProps, 'tone' | 'status' | 'navigation'> & {
  state: 'working' | 'blocked' | 'error' | 'done' | 'idle' | 'missing' | 'pending' | 'aborted'
  statusLabel: string
  conversationId?: number
  previewLabel?: string
  model?: string
  thinkingLevel?: string
  worktree?: ExecutionWorktree
  branchLabel?: string
  branchTitle?: string
  branchClass?: string
}

/** Only a live conversation supplies activity. Aggregate and historical rows supply their own text. */
export function ExecutionTaskCard({ state, statusLabel, conversationId, previewLabel, model, thinkingLevel,
  worktree, branchLabel, branchTitle, branchClass, meta, actions, live, ...card }: TaskProps) {
  const preview = useConversationPreview()
  const activity = conversationId !== undefined && (state === 'working' || state === 'blocked')
    ? <ConversationActivityLine conversationId={conversationId} status={state} /> : undefined
  return <ExecutionCard {...card}
    tone={state === 'error' ? 'error' : state === 'blocked' ? 'warn' : 'default'}
    status={<StatusLight status={state} label={statusLabel} />}
    navigation={conversationId !== undefined && previewLabel ? { label: previewLabel, onClick: () => preview(conversationId) } : undefined}
    actions={worktree ? <><WorktreeAction {...worktree} />{actions}</> : actions}
    meta={model || branchLabel ? <>
      <ModelBadge model={model} thinkingLevel={thinkingLevel} />
      {branchLabel && <span className={branchClass} title={branchTitle}>
        <HelmxIcon name="git-branch" size={11} /><span className="mono truncate">{branchLabel}</span>
      </span>}
      {meta}
    </> : meta}
    live={live ?? activity}
  />
}
