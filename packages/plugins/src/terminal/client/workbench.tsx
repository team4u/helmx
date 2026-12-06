/**
 * Conversation right-stage Workbench Terminal panel (`workbenchPanel` id `'terminal'`,
 * `layout: 'full-bleed'`, `preferredWidth: 'wide'`):
 * - Single compact `.term-workbench-bar` header (terminal `<Select>` switcher + `[SendBox]` +
 *   `[...]` `<TerminalMoreMenu>` + quick launch presets — ZERO duplicate `.term-viewport-bar`);
 * - Automatically filters terminals bound to the active conversation `(nodeId, cwd)` or `conversationId`;
 * - Offers one-click quick launch for available presets right in the conversation's `(nodeId, cwd)`;
 * - Uses `@helmx/ui` Radix `<Select>` to switch between workspace terminals and persists selection
 *   per conversation via `usePersistedState(..., { scopeKey: 'conv:<id>', tier: 'session' })`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './xterm.css'
import './terminal.css'
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Button,
  ConfirmDialog,
  EmptyState,
  IconButton,
  Select,
  usePersistedState,
  type SelectOption,
} from '@helmx/ui'
import {
  useHostNodes,
  usePluginContext,
  usePluginDoc,
  usePluginTranslator,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  TERMINAL_DEFAULT_FONT_SIZE,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  buildTerminalScreenTarget,
  formatErrorMessage,
  parsePresetsDoc,
  parseSessionsDoc,
  parseSummaryDoc,
  resolvePresetIcon,
  synthesizeTerminalList,
  type TerminalCreateResult,
  type TerminalRuntimeDetail,
} from './types.ts'
import {
  TERMINAL_INPUT_COPY,
  TERMINAL_PREFERENCES_DOC,
  parsePreferencesDoc,
} from './keybindings.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import {
  TerminalMoreMenu,
  TerminalViewport,
  type TerminalViewportController,
  type TerminalViewportUiState,
} from './TerminalViewport.tsx'

export interface TerminalWorkbenchPanelProps extends Partial<WorkbenchPanelProps> {
  inlineDrawer?: boolean
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

const DEFAULT_VIEWPORT_UI_STATE: TerminalViewportUiState = {
  desktopSendBoxOpen: false,
  searchOpen: false,
  fontSize: TERMINAL_DEFAULT_FONT_SIZE,
  desktopNotifications: false,
  keybarVisibility: 'auto',
  keybarChecked: false,
}

function parseSelectedTerminalId(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

export function TerminalWorkbenchPanel(props: TerminalWorkbenchPanelProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const nodes = useHostNodes()

  const conversation = props.conversation
  const conversationId = conversation?.id ?? ctx.conversationId
  const targetNodeId = conversation?.nodeId ?? 'local'
  const targetCwd = conversation?.cwd ?? ''
  const scopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined

  const rawSessions = usePluginDoc(TERMINAL_SESSIONS_DOC)
  const rawSummary = usePluginDoc(TERMINAL_SUMMARY_DOC)
  const rawPresets = usePluginDoc(TERMINAL_PRESETS_DOC)
  const rawPreferences = usePluginDoc(TERMINAL_PREFERENCES_DOC)

  const [selectedId, setSelectedId] = usePersistedState<string>(
    'workbench-selected-terminal',
    '',
    {
      scopeKey,
      tier: 'session',
      enabled: conversationId !== undefined,
      parse: parseSelectedTerminalId,
    },
  )

  const [runtimeById, setRuntimeById] = useState<Map<string, TerminalRuntimeDetail>>(
    () => new Map(),
  )
  const [launchingPresetId, setLaunchingPresetId] = useState<string | null>(null)
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null)
  const [closing, setClosing] = useState(false)
  const [viewportState, setViewportState] = useState<TerminalViewportUiState>(
    DEFAULT_VIEWPORT_UI_STATE,
  )
  const viewportControllerRef = useRef<TerminalViewportController | null>(null)

  const sessions = useMemo(() => parseSessionsDoc(rawSessions), [rawSessions])
  const { byId: summaryById } = useMemo(() => parseSummaryDoc(rawSummary), [rawSummary])
  const presets = useMemo(() => parsePresetsDoc(rawPresets), [rawPresets])
  const preferences = useMemo(() => parsePreferencesDoc(rawPreferences), [rawPreferences])

  const allTerminals = useMemo(
    () => synthesizeTerminalList(sessions, summaryById, runtimeById, nodes),
    [sessions, summaryById, runtimeById, nodes],
  )

  const scopedTerminals = useMemo(() => {
    return allTerminals.filter((item) => {
      if (conversationId !== undefined && item.conversationId === conversationId) return true
      if (targetCwd !== '' && item.nodeId === targetNodeId && item.cwd === targetCwd) return true
      return false
    })
  }, [allTerminals, conversationId, targetNodeId, targetCwd])

  const explicitParamId =
    typeof props.params?.['terminalId'] === 'string'
      ? props.params['terminalId']
      : typeof props.params?.['id'] === 'string'
        ? props.params['id']
        : undefined

  const activeTerminal = useMemo(() => {
    if (explicitParamId) {
      const matched = allTerminals.find((item) => item.id === explicitParamId)
      if (matched) return matched
    }
    if (selectedId !== '') {
      const matched = scopedTerminals.find((item) => item.id === selectedId)
      if (matched) return matched
    }
    return scopedTerminals[0]
  }, [explicitParamId, allTerminals, selectedId, scopedTerminals])

  const selectOptions = useMemo<SelectOption<string>[]>(
    () =>
      scopedTerminals.map((item) => ({
        value: item.id,
        label: item.title,
        icon: resolvePresetIcon(item.presetId, presets),
        meta: item.presetId,
      })),
    [scopedTerminals, presets],
  )

  const handleQuickLaunch = useCallback(
    async (presetId: string): Promise<void> => {
      if (targetCwd.trim() === '') {
        ctx.openScreen(buildTerminalScreenTarget({ node: targetNodeId, create: true }))
        return
      }
      setLaunchingPresetId(presetId)
      try {
        const res = (await ctx.callAction('create', {
          nodeId: targetNodeId,
          cwd: targetCwd,
          presetId,
          ...(conversationId !== undefined ? { conversationId } : {}),
          requestId: `wb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        })) as TerminalCreateResult
        const createdId = res?.item?.id ?? res?.terminal?.id ?? res?.id
        if (createdId) {
          setSelectedId(createdId)
        }
      } catch (err) {
        ctx.notify(formatErrorMessage(err), 'error')
      } finally {
        setLaunchingPresetId(null)
      }
    },
    [ctx, targetNodeId, targetCwd, conversationId, setSelectedId],
  )

  const handleRestartActive = useCallback((): void => {
    if (!activeTerminal) return
    void ctx
      .callAction('restart', {
        id: activeTerminal.id,
        expectedGeneration: activeTerminal.generation,
      })
      .catch((err) => ctx.notify(formatErrorMessage(err), 'error'))
  }, [activeTerminal, ctx])

  const handleConfirmClose = useCallback(async (): Promise<void> => {
    if (!confirmCloseId) return
    setClosing(true)
    try {
      await ctx.callAction('close', { id: confirmCloseId })
      setConfirmCloseId(null)
      if (selectedId === confirmCloseId) setSelectedId('')
    } catch (err) {
      ctx.notify(formatErrorMessage(err), 'error')
    } finally {
      setClosing(false)
    }
  }, [confirmCloseId, ctx, selectedId, setSelectedId])

  const quickPresets = presets.slice(0, 4)

  return (
    <div className="term-workbench" data-testid="terminal-workbench">
      <div className="term-workbench-bar">
        {scopedTerminals.length > 0 ? (
          <div className="term-workbench-select">
            <Select
              size="sm"
              inline={props.inlineDrawer}
              value={activeTerminal?.id ?? ''}
              options={selectOptions}
              onChange={(e) => setSelectedId(e.target.value)}
            />
          </div>
        ) : (
          <span className="term-workbench-scope mono" title={targetCwd}>
            {targetNodeId}
            {targetCwd ? ` · ${targetCwd}` : ''}
          </span>
        )}

        <div className="term-workbench-actions">
          <div className="term-workbench-quick">
            {quickPresets.map((preset) => (
              <Button
                key={preset.id}
                variant={preset.id === 'shell' ? 'secondary' : 'ghost'}
                size="xs"
                icon={resolvePresetIcon(preset.id, presets)}
                pending={launchingPresetId === preset.id}
                disabled={launchingPresetId !== null}
                onClick={() => void handleQuickLaunch(preset.id)}
              >
                {preset.name}
              </Button>
            ))}
          </div>

          {activeTerminal ? (
            <div className="term-workbench-controls">
              <IconButton
                variant="ghost"
                size="sm"
                icon="message-square"
                active={viewportState.desktopSendBoxOpen}
                aria-pressed={viewportState.desktopSendBoxOpen}
                label={t(TERMINAL_INPUT_COPY.toggleSendBox)}
                data-testid="terminal-desktop-sendbox-toggle"
                onClick={() => viewportControllerRef.current?.toggleSendBox()}
              />
              <TerminalMoreMenu
                terminal={activeTerminal}
                viewportState={viewportState}
                controllerRef={viewportControllerRef}
                inline={props.inlineDrawer}
                onOpenShortcutsManager={() =>
                  ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id, shortcuts: true }))
                }
                onOpenToolbarManager={() =>
                  ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id, toolbar: true }))
                }
                onOpenFullScreen={() =>
                  ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id }))
                }
                onRestart={handleRestartActive}
                onRequestClose={() => setConfirmCloseId(activeTerminal.id)}
              />
            </div>
          ) : null}
        </div>
      </div>

      <div className="term-workbench-body">
        {activeTerminal !== undefined ? (
          <TerminalViewport
            key={activeTerminal.id}
            terminal={activeTerminal}
            active={true}
            compact
            inlineDrawer={props.inlineDrawer}
            controllerRef={viewportControllerRef}
            preferences={preferences}
            onOpenShortcutsManager={() =>
              ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id, shortcuts: true }))
            }
            onOpenToolbarManager={() =>
              ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id, toolbar: true }))
            }
            onViewportStateChange={setViewportState}
            onRuntimeUpdate={(detail) => {
              setRuntimeById((prev) => {
                const next = new Map(prev)
                next.set(detail.id, detail)
                return next
              })
            }}
            onRestart={handleRestartActive}
            wsOptionsOverride={props.wsOptionsOverride}
            xtermCtors={props.xtermCtors}
          />
        ) : (
          <div className="term-empty-stage">
            <EmptyState
              compact
              icon="terminal"
              title={t(TERMINAL_COPY.workbenchEmpty)}
              hint={targetCwd ? `${targetNodeId} · ${targetCwd}` : undefined}
              action={
                <Button
                  variant="primary"
                  size="sm"
                  icon="plus"
                  pending={launchingPresetId === 'shell'}
                  onClick={() => void handleQuickLaunch('shell')}
                >
                  {t(TERMINAL_COPY.quickLaunch)}
                </Button>
              }
            />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmCloseId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmCloseId(null)
        }}
        title={t(TERMINAL_COPY.confirmCloseTitle)}
        description={t(TERMINAL_COPY.confirmCloseDesc)}
        confirmText={t(TERMINAL_COPY.closeTerminal)}
        cancelText={t(TERMINAL_COPY.cancel)}
        danger
        pending={closing}
        inline={props.inlineDrawer}
        onConfirm={() => void handleConfirmClose()}
        onCancel={() => setConfirmCloseId(null)}
      />
    </div>
  )
}
