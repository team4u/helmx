/**
 * Live ACP turn activity tray (`COMPOSER_DOCK_SLOT`) for `builtin:acp`.
 * Displays a compact single-line tray above the composer / AskDock whenever
 * `acp_turns.activeTurn` is non-null; clicking opens `<AcpExecutionDrawer>`
 * and collapses automatically once the turn settles.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ComposerScopeProps } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, StatusLight, resolveLocalizedText } from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginSessionDoc } from '@helmx/plugin-client'
import {
  ACP_BADGE_LABEL,
  ACP_TRAY_AWAITING_APPROVAL,
  ACP_TRAY_OPEN_DRAWER_HINT,
  ACP_TRAY_REGION_ARIA,
  ACP_TRAY_WORKING_FALLBACK,
  acpExecutionStatusLabel,
  acpTrayStepsLabel,
} from './copy.ts'
import { AcpExecutionDrawer } from './execution-drawer.tsx'
import { acpExecutionStatusTone } from './execution-models.ts'
import {
  ACP_TURNS_SESSION_DOC,
  parseAcpTurnsDoc,
  type AcpTurnTrace,
} from './turn-models.ts'

export interface AcpActiveTrayProps extends Partial<ComposerScopeProps> {
  /** Render drawer inline without portal (for isolated DOM tests). */
  inlineDrawer?: boolean
}

export function AcpActiveTray(props: AcpActiveTrayProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  const rawTurns = usePluginSessionDoc<unknown>(ACP_TURNS_SESSION_DOC, { conversationId })
  const doc = useMemo(() => parseAcpTurnsDoc(rawTurns), [rawTurns])
  const activeTurn = doc?.activeTurn ?? null

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [everOpened, setEverOpened] = useState(false)
  const [openedTurnId, setOpenedTurnId] = useState<string | null>(null)
  const lastTurnSnapshotRef = useRef<AcpTurnTrace | null>(null)

  if (activeTurn !== null) {
    lastTurnSnapshotRef.current = activeTurn
  }

  // Close drawer when switching to a different conversation.
  const prevConversationIdRef = useRef(conversationId)
  useEffect(() => {
    if (prevConversationIdRef.current === conversationId) return
    prevConversationIdRef.current = conversationId
    setDrawerOpen(false)
    setOpenedTurnId(null)
    lastTurnSnapshotRef.current = null
  }, [conversationId])

  if (conversationId === undefined) return null

  const drawerTurn: AcpTurnTrace | undefined = drawerOpen
    ? (activeTurn && (openedTurnId === null || activeTurn.turnId === openedTurnId)
        ? activeTurn
        : (openedTurnId !== null ? doc?.turns.find((t) => t.turnId === openedTurnId) : undefined) ??
          activeTurn ??
          lastTurnSnapshotRef.current ??
          undefined)
    : undefined

  if (activeTurn === null && !drawerOpen) return null

  const isBlocked = activeTurn?.status === 'awaiting_ask'
  const statusLabel = activeTurn ? acpExecutionStatusLabel(activeTurn.status, locale) : ''
  const statusTone = activeTurn ? acpExecutionStatusTone(activeTurn.status) : 'idle'
  const frontlineText = activeTurn
    ? activeTurn.currentTool ??
      resolveLocalizedText(
        isBlocked ? ACP_TRAY_AWAITING_APPROVAL : ACP_TRAY_WORKING_FALLBACK,
        locale,
      )
    : ''
  const stepsText = activeTurn ? acpTrayStepsLabel(activeTurn.completedToolCount, locale) : ''
  const openHint = resolveLocalizedText(ACP_TRAY_OPEN_DRAWER_HINT, locale)
  const regionAria = resolveLocalizedText(ACP_TRAY_REGION_ARIA, locale)

  return (
    <>
      {activeTurn !== null ? (
        <div
          className={`dock-tray acp-active-tray${isBlocked ? ' dock-tray-warn' : ''}`}
          role="region"
          aria-label={regionAria}
        >
          <div className="dock-tray-bar acp-active-tray-bar">
            <button
              type="button"
              className="dock-tray-bar-toggle acp-active-tray-toggle"
              aria-label={`${activeTurn.agentName} · ${frontlineText} · ${stepsText} — ${openHint}`}
              title={openHint}
              onClick={() => {
                setOpenedTurnId(activeTurn.turnId)
                setEverOpened(true)
                setDrawerOpen(true)
              }}
            >
              <HelmxIcon name="cpu" size={12} className="acp-tray-icon" />
              <Badge tone="neutral" className="dock-tray-badge acp-tray-badge">
                {ACP_BADGE_LABEL}
              </Badge>
              <span className="acp-tray-agent">{activeTurn.agentName}</span>
              <span className="dock-tray-frontline acp-tray-frontline" title={frontlineText}>
                {frontlineText}
              </span>
              <span className="dock-tray-spacer" />
              <span className="dock-tray-elapsed acp-tray-steps tabular-nums">{stepsText}</span>
              <StatusLight tone={statusTone} label={statusLabel} />
              <HelmxIcon name="chevron-right" size={11} className="dock-tray-chevron" />
            </button>
          </div>
        </div>
      ) : null}
      {everOpened && drawerTurn !== undefined ? (
        <AcpExecutionDrawer
          open={drawerOpen}
          turn={drawerTurn}
          inline={props.inlineDrawer}
          onClose={() => setDrawerOpen(false)}
        />
      ) : null}
    </>
  )
}
