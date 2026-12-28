/** Composer-dock live task checklist (`COMPOSER_DOCK_SLOT`) for builtin:steps. */
import { useRef, useState, type ReactNode } from 'react'
import type { ComposerScopeProps, ConversationStatus } from '@helmx/protocol/browser'
import { Badge, DockTray, DockTrayRow, IconButton } from '@helmx/ui'
import { usePluginAction, usePluginContext, usePluginLocale, usePluginSessionDocState, usePluginTranslator } from '@helmx/plugin-client'
import { STEPS_COPY, stepsDismissFailedNotice, stepsHeaderStatusLabel, stepsItemStatusLabel, stepsTrayFrontline, stepsTrayHeaderCount } from './copy.ts'
import { DESKTOP_DEFAULT_EXPAND_MIN_WIDTH, deriveStepsTraySummary, isStepsEligibleConversation, parseStepsSessionView, resolveStepItemVisualTone } from './models.ts'
import { STEPS_SESSION_DOC } from './types.ts'

const isDesktopDefaultExpanded = (): boolean =>
  typeof window === 'undefined' ? true : window.innerWidth > DESKTOP_DEFAULT_EXPAND_MIN_WIDTH

function StepsActiveTrayInner({ conversationId, conversationStatus }: { conversationId: number; conversationStatus: ConversationStatus | undefined }): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const docState = usePluginSessionDocState<unknown>(STEPS_SESSION_DOC, { conversationId })
  const docView = parseStepsSessionView(docState.data)
  const visible = docView && docView.steps.length > 0 && !docView.dismissed
  const phase = visible ? (docView.allTerminal ? 'terminal' : 'active') : 'empty'
  const [tray, setTray] = useState(() => ({ phase, expanded: phase !== 'terminal' && isDesktopDefaultExpanded() }))
  // Preserve manual toggles across revisions, reset only when the checklist changes phase.
  if (phase !== tray.phase && !(docState.status === 'loading' && !docView)) {
    const expand = phase === 'active' && (isDesktopDefaultExpanded() || (tray.phase === 'terminal' && tray.expanded))
    setTray({ phase, expanded: expand })
  }
  const { expanded } = tray
  const rawDocRef = useRef(docState.data)
  rawDocRef.current = docState.data
  const [hidden, setHidden] = useState<{ doc: unknown; version: number } | null>(null)
  if (hidden && hidden.doc !== docState.data) setHidden(null)

  const dismissAction = usePluginAction({
    notifyError: true,
    formatError: (err) => stepsDismissFailedNotice(err instanceof Error ? err.message : String(err), locale),
  })

  if (!visible || (hidden?.doc === docState.data && hidden?.version === docView.version)) return null

  const summary = deriveStepsTraySummary(docView, conversationStatus)
  const headerStatusText = stepsHeaderStatusLabel(summary, locale)
  const frontlineText = stepsTrayFrontline(summary, locale)
  const toggleVerb = t(expanded ? STEPS_COPY.trayCollapse : STEPS_COPY.trayExpand)

  const dismissDisabled = dismissAction.pending || docState.status !== 'ready'
  const handleDismiss = (): void => {
    if (dismissDisabled) return
    const baseDoc = rawDocRef.current
    const targetVersion = docView.version
    void dismissAction.run('dismiss', { conversationId }, {
      conversationId,
      onSuccess: (raw) => {
        const parsed = parseStepsSessionView(raw)
        if (rawDocRef.current === baseDoc && (!parsed || parsed.dismissed)) {
          setHidden({ doc: baseDoc, version: targetVersion })
        }
      },
    })
  }

  return (
    <DockTray
      classPrefix="steps-tray"
      warn={summary.warn}
      regionLabel={t(STEPS_COPY.trayRegionAria)}
      expanded={expanded}
      onToggle={() => setTray(current => ({ ...current, expanded: !current.expanded }))}
      toggleLabel={`${headerStatusText} — ${toggleVerb}`}
      toggleTitle={toggleVerb}
      status={summary.statusTone}
      statusLabel={headerStatusText}
      badge={<Badge tone={summary.badgeTone} mono className="dock-tray-badge tabular-nums">{`${summary.done}/${summary.total}`}</Badge>}
      count={stepsTrayHeaderCount(summary, locale)}
      frontline={frontlineText !== undefined ? <span className="dock-tray-frontline" title={frontlineText}>{frontlineText}</span> : undefined}
      barAction={
        <IconButton
          variant="ghost" icon="x" size="xs" label={t(STEPS_COPY.trayDismiss)}
          className="dock-tray-workbench steps-tray-dismiss-btn"
          pending={dismissAction.pending} disabled={dismissDisabled} onClick={handleDismiss}
        />
      }
    >
      {docView.steps.map((step, index) => {
        const itemStatusText = stepsItemStatusLabel(step.status, summary.isWorking, docView.settledOutcome, locale)
        const rowBadge =
          step.status === 'failed' ? <Badge tone="err" className="steps-tray-row-tag">{t(STEPS_COPY.statusFailed)}</Badge>
            : step.status === 'skipped' ? <Badge tone="neutral" className="steps-tray-row-tag">{t(STEPS_COPY.statusSkipped)}</Badge>
              : step.status === 'in_progress' && !summary.isWorking ? <Badge tone="warn" className="steps-tray-row-tag">{itemStatusText}</Badge>
                : undefined
        return (
          <DockTrayRow
            key={`${index}:${step.title}`}
            classPrefix="steps-tray"
            status={resolveStepItemVisualTone(step.status, summary.isWorking, docView.settledOutcome)}
            statusLabel={itemStatusText}
            title={step.title}
            actions={rowBadge}
          />
        )
      })}
    </DockTray>
  )
}

export function StepsActiveTray(props: Partial<ComposerScopeProps>): ReactNode {
  const ctx = usePluginContext()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  if (conversationId === undefined || (props.conversation !== undefined && !isStepsEligibleConversation(props.conversation))) return null
  return <StepsActiveTrayInner key={conversationId} conversationId={conversationId} conversationStatus={props.conversation?.status} />
}
