/**
 * Conversation right-stage Workbench Terminal panel (`workbenchPanel` id `'terminal'`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './xterm.css'
import './terminal.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  HelmxIcon,
  IconButton,
  Input,
  ModalDialog,
  PaneToolbar,
  Select,
  formatShortcutDisplay,
  isImeComposingEvent,
  usePersistedState,
  useScreenTabHost,
  type SelectOption,
} from '@helmx/ui'
import {
  useHostNodes,
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  TERMINAL_DEFAULT_FONT_SIZE,
  buildTerminalScreenTarget,
  formatErrorMessage,
  parsePersistedRecentCwds,
  recordRecentCwd,
  resolvePresetIcon,
  resolveTerminalContextMeta,
  type TerminalCreateResult,
} from './types.ts'
import {
  hydrateTerminalRuntimeList,
  updateTerminalRuntimeDetail,
  useTerminalList,
  useTerminalLiveDocs,
  useTerminalPreferences,
  useTerminalRuntimeDetails,
} from './live-docs.ts'
import {
  TERMINAL_INPUT_COPY,
  parseDesktopShortcutPinned,
  parsePersistedProcessOverride,
} from './keybindings.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import { isMobileViewport } from './mobile-helpers.ts'
import { DesktopShortcutPopover } from './ShortcutDrawers.tsx'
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
  defaultFontSize: TERMINAL_DEFAULT_FONT_SIZE,
  keybarVisibility: 'auto',
  keybarChecked: false,
  themeMode: 'follow',
}

function parseSelectedTerminalId(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

export function TerminalWorkbenchPanel(props: TerminalWorkbenchPanelProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const nodes = useHostNodes()
  const tabHost = useScreenTabHost()

  const conversation = props.conversation
  const conversationId = conversation?.id ?? ctx.conversationId
  const targetNodeId = conversation?.nodeId ?? 'local'
  const targetCwd = conversation?.cwd ?? ''
  const scopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined

  const liveDocs = useTerminalLiveDocs()

  const [selectedId, setSelectedId] = usePersistedState<string>('workbench-selected-terminal', '', {
    scopeKey,
    tier: 'session',
    enabled: conversationId !== undefined,
    parse: parseSelectedTerminalId,
  })
  const [shortcutsPinned, setShortcutsPinned] = usePersistedState<boolean>(
    'desktop-shortcuts-pinned',
    false,
    { tier: 'local', parse: parseDesktopShortcutPinned },
  )
  const [, setRecentCwds] = usePersistedState<Record<string, string[]>>(
    'recent-cwds',
    {},
    { tier: 'local', parse: parsePersistedRecentCwds },
  )

  const runtimeById = useTerminalRuntimeDetails()
  const [launchingPresetId, setLaunchingPresetId] = useState<string | null>(null)
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null)
  const [closing, setClosing] = useState(false)
  const [renamingOpen, setRenamingOpen] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [shortcutsPopoverOpen, setShortcutsPopoverOpen] = useState(false)
  const [viewportState, setViewportState] = useState<TerminalViewportUiState>(DEFAULT_VIEWPORT_UI_STATE)
  const [explicitFocusSeq, setExplicitFocusSeq] = useState(0)
  const viewportControllerRef = useRef<TerminalViewportController | null>(null)

  const { presets } = liveDocs
  const preferences = useTerminalPreferences()
  const allTerminals = useTerminalList(liveDocs, nodes, runtimeById)
  const hasOpenSessions = useMemo(
    () => liveDocs.sessions.some((s) => s.desiredState !== 'closing'),
    [liveDocs.sessions],
  )

  useEffect(() => {
    if (!hasOpenSessions) return
    void hydrateTerminalRuntimeList(ctx.callAction, {
      minIntervalMs: 3_000,
      rawSessions: liveDocs.rawSessions,
      rawSummary: liveDocs.rawSummary,
    })
  }, [hasOpenSessions, liveDocs.rawSessions, liveDocs.rawSummary, ctx])

  const scopedTerminals = useMemo(
    () =>
      allTerminals.filter(
        (item) =>
          (conversationId !== undefined && item.conversationId === conversationId) ||
          (targetCwd !== '' && item.nodeId === targetNodeId && item.cwd === targetCwd),
      ),
    [allTerminals, conversationId, targetNodeId, targetCwd],
  )

  const otherNodeTerminals = useMemo(() => {
    const scopedIds = new Set(scopedTerminals.map((item) => item.id))
    return allTerminals.filter((item) => item.nodeId === targetNodeId && !scopedIds.has(item.id))
  }, [allTerminals, scopedTerminals, targetNodeId])

  const selectableTerminals = useMemo(
    () => [...scopedTerminals, ...otherNodeTerminals],
    [scopedTerminals, otherNodeTerminals],
  )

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
      const matched = selectableTerminals.find((item) => item.id === selectedId)
      if (matched) return matched
    }
    return scopedTerminals[0]
  }, [explicitParamId, allTerminals, selectedId, selectableTerminals, scopedTerminals])

  const activeTerminalId = activeTerminal?.id
  const [processOverride, setProcessOverride] = usePersistedState<string | null>(
    'terminal-shortcut-process',
    null,
    {
      tier: 'local',
      scopeKey: activeTerminalId ? `term:${activeTerminalId}` : undefined,
      enabled: activeTerminalId !== undefined,
      parse: parsePersistedProcessOverride,
    },
  )

  useEffect(() => {
    if (explicitFocusSeq === 0 || !activeTerminalId || isMobileViewport()) return
    let cancelled = false
    const run = (): void => {
      if (!cancelled && !isMobileViewport()) viewportControllerRef.current?.focusTerminal()
    }
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(run)
      return () => {
        cancelled = true
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      }
    }
    const timer = setTimeout(run, 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [explicitFocusSeq, activeTerminalId])

  const selectOptions = useMemo<SelectOption<string>[]>(
    () => [
      ...scopedTerminals.map((item) => {
        const meta = resolveTerminalContextMeta(item, locale)
        return {
          value: item.id,
          label: item.title,
          icon: resolvePresetIcon(item.presetId, presets),
          ...(meta !== undefined ? { meta } : {}),
        }
      }),
      ...otherNodeTerminals.map((item) => {
        const meta = resolveTerminalContextMeta(item, locale)
        return {
          value: item.id,
          label: item.title,
          description: `${t(TERMINAL_COPY.workbenchOtherOnNode)} · ${item.cwd}`,
          icon: resolvePresetIcon(item.presetId, presets),
          ...(meta !== undefined ? { meta } : {}),
        }
      }),
    ],
    [scopedTerminals, otherNodeTerminals, presets, locale, t],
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
        setRecentCwds((prev) => recordRecentCwd(prev, targetNodeId, targetCwd))
        const createdId = res.item.id
        if (createdId) {
          setSelectedId(createdId)
          setExplicitFocusSeq((n) => n + 1)
        }
      } catch (err) {
        ctx.notify(formatErrorMessage(err), 'error')
      } finally {
        setLaunchingPresetId(null)
      }
    },
    [ctx, targetNodeId, targetCwd, conversationId, setSelectedId, setRecentCwds],
  )

  const handleDuplicateActive = useCallback(async (): Promise<void> => {
    if (!activeTerminal) return
    try {
      const res = (await ctx.callAction('duplicate', {
        id: activeTerminal.id,
        requestId: `wb-dup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })) as TerminalCreateResult
      const createdId = res.item.id
      if (createdId) {
        setSelectedId(createdId)
        setExplicitFocusSeq((n) => n + 1)
      }
    } catch (err) {
      ctx.notify(formatErrorMessage(err), 'error')
    }
  }, [activeTerminal, ctx, setSelectedId])

  const handleRestartActive = useCallback((): void => {
    if (!activeTerminal) return
    void ctx
      .callAction('restart', { id: activeTerminal.id, expectedGeneration: activeTerminal.generation })
      .catch((err) => ctx.notify(formatErrorMessage(err), 'error'))
  }, [activeTerminal, ctx])

  const closeTerminalById = useCallback(
    async (id: string): Promise<void> => {
      setClosing(true)
      try {
        await ctx.callAction('close', { id })
        setConfirmCloseId(null)
        if (selectedId === id) setSelectedId('')
      } catch (err) {
        ctx.notify(formatErrorMessage(err), 'error')
      } finally {
        setClosing(false)
      }
    },
    [ctx, selectedId, setSelectedId],
  )

  const handleRequestCloseActive = useCallback((): void => {
    if (!activeTerminal) return
    if (activeTerminal.processState === 'exited' && activeTerminal.exitCode === 0) {
      void closeTerminalById(activeTerminal.id)
    } else {
      setConfirmCloseId(activeTerminal.id)
    }
  }, [activeTerminal, closeTerminalById])

  const handleConfirmRename = useCallback(async (): Promise<void> => {
    if (!activeTerminal) return
    const nextTitle = renameDraft.trim()
    if (nextTitle === '') return
    setRenaming(true)
    try {
      await ctx.callAction('rename', { id: activeTerminal.id, title: nextTitle })
      setRenamingOpen(false)
    } catch (err) {
      ctx.notify(formatErrorMessage(err), 'error')
    } finally {
      setRenaming(false)
    }
  }, [activeTerminal, renameDraft, ctx])

  const openDrawerInScreen = (drawerName: 'shortcuts' | 'shortcuts-create' | 'toolbar'): void => {
    if (activeTerminal) {
      ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id, drawer: drawerName }))
    }
  }

  return (
    <div className="term-workbench" data-testid="terminal-workbench">
      <PaneToolbar
        surface="transparent"
        density="compact"
        className="term-workbench-bar"
        label={t(TERMINAL_COPY.workbenchQuickLaunch)}
        start={
          selectableTerminals.length > 0 ? (
            <div className="term-workbench-select">
              <Select
                size="sm"
                inline={props.inlineDrawer}
                value={activeTerminal?.id ?? ''}
                options={selectOptions}
                onChange={(e) => {
                  setSelectedId(e.target.value)
                  setExplicitFocusSeq((n) => n + 1)
                }}
              />
            </div>
          ) : undefined
        }
        meta={
          selectableTerminals.length === 0 ? (
            <span className="term-workbench-scope mono truncate" title={targetCwd}>
              {targetNodeId}
              {targetCwd ? ` · ${targetCwd}` : ''}
            </span>
          ) : undefined
        }
        actions={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="secondary"
                  size="sm"
                  icon="plus"
                  pending={launchingPresetId !== null}
                  disabled={launchingPresetId !== null}
                  title={t(TERMINAL_COPY.workbenchQuickLaunch)}
                  aria-label={t(TERMINAL_COPY.workbenchQuickLaunch)}
                  data-testid="terminal-workbench-launch-menu"
                >
                  <span className="pane-action-label">{t(TERMINAL_COPY.workbenchQuickLaunch)}</span>
                  <HelmxIcon name="chevron-down" size={12} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" portalled inline={props.inlineDrawer}>
                {presets.map((preset) => (
                  <DropdownMenuItem
                    key={preset.id}
                    icon={resolvePresetIcon(preset.id, presets)}
                    disabled={launchingPresetId !== null}
                    onSelect={() => void handleQuickLaunch(preset.id)}
                  >
                    {preset.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {activeTerminal ? (
              <>
                <DesktopShortcutPopover
                  className="term-topbar-desktop-only"
                  open={shortcutsPopoverOpen}
                  onOpenChange={setShortcutsPopoverOpen}
                  activePresetId={activeTerminal.presetId}
                  activeProcess={activeTerminal.activeProcess}
                  foregroundCommand={activeTerminal.foregroundCommand}
                  processOverride={processOverride}
                  onProcessOverrideChange={setProcessOverride}
                  onSendSequence={(seq) => viewportControllerRef.current?.sendSequence(seq)}
                  onInsertToSendBox={(text) => viewportControllerRef.current?.insertToSendBox(text)}
                  onReturnFocus={() => viewportControllerRef.current?.focusTerminal()}
                  onOpenCreate={() => openDrawerInScreen('shortcuts-create')}
                  onOpenManager={() => openDrawerInScreen('shortcuts')}
                  preferencesOverride={preferences}
                  pinned={shortcutsPinned}
                  onPinnedChange={setShortcutsPinned}
                />
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="message-square"
                  active={viewportState.desktopSendBoxOpen}
                  aria-pressed={viewportState.desktopSendBoxOpen}
                  label={t(TERMINAL_INPUT_COPY.toggleSendBox)}
                  title={`${t(TERMINAL_INPUT_COPY.toggleSendBox)} (${formatShortcutDisplay('Mod+Shift+E')})`}
                  data-testid="terminal-desktop-sendbox-toggle"
                  onClick={() => viewportControllerRef.current?.toggleSendBox()}
                />
                <TerminalMoreMenu
                  terminal={activeTerminal}
                  viewportState={viewportState}
                  controllerRef={viewportControllerRef}
                  inline={props.inlineDrawer}
                  onOpenShortcutsManager={() => openDrawerInScreen('shortcuts')}
                  onOpenToolbarManager={() => openDrawerInScreen('toolbar')}
                  onOpenFullScreen={() =>
                    ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id }))
                  }
                  onRequestDuplicate={() => void handleDuplicateActive()}
                  onRequestNewFromTerminal={() =>
                    ctx.openScreen(
                      buildTerminalScreenTarget({
                        node: activeTerminal.nodeId,
                        cwd: activeTerminal.cwd,
                        preset: activeTerminal.presetId,
                        model: activeTerminal.model,
                        create: true,
                      }),
                    )
                  }
                  onRequestRename={() => {
                    setRenameDraft(activeTerminal.title)
                    setRenamingOpen(true)
                  }}
                  onRestart={handleRestartActive}
                  onRequestClose={handleRequestCloseActive}
                />
              </>
            ) : null}
          </>
        }
      />

      <div className="term-workbench-body">
        {activeTerminal !== undefined ? (
          <TerminalViewport
            key={activeTerminal.id}
            terminal={activeTerminal}
            active={tabHost.active}
            autoFocusBlocked={shortcutsPopoverOpen || confirmCloseId !== null || renamingOpen}
            compact
            inlineDrawer={props.inlineDrawer}
            controllerRef={viewportControllerRef}
            preferences={preferences}
            shortcutsPinned={shortcutsPinned}
            processOverride={processOverride}
            onProcessOverrideChange={setProcessOverride}
            onUnpinShortcuts={() => setShortcutsPinned(false)}
            onOpenShortcutsPopover={() => setShortcutsPopoverOpen(true)}
            onOpenShortcutsManager={() => openDrawerInScreen('shortcuts')}
            onOpenShortcutsCreate={() => openDrawerInScreen('shortcuts-create')}
            onOpenToolbarManager={() => openDrawerInScreen('toolbar')}
            onViewportStateChange={setViewportState}
            onRuntimeUpdate={(detail) => {
              updateTerminalRuntimeDetail(detail)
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
        onOpenChange={(open) => !open && setConfirmCloseId(null)}
        title={t(TERMINAL_COPY.confirmCloseTitle)}
        description={t(TERMINAL_COPY.confirmCloseDesc)}
        confirmText={t(TERMINAL_COPY.closeTerminal)}
        cancelText={t(TERMINAL_COPY.cancel)}
        danger
        pending={closing}
        inline={props.inlineDrawer}
        onConfirm={() => confirmCloseId && void closeTerminalById(confirmCloseId)}
        onCancel={() => setConfirmCloseId(null)}
      />

      <ModalDialog
        open={renamingOpen}
        onClose={() => setRenamingOpen(false)}
        size="sm"
        title={t(TERMINAL_COPY.rename)}
        inline={props.inlineDrawer}
        footer={
          <>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={renaming} onClick={() => setRenamingOpen(false)}>
              {t(TERMINAL_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              pending={renaming}
              disabled={renameDraft.trim() === ''}
              onClick={() => void handleConfirmRename()}
            >
              {t(TERMINAL_COPY.save)}
            </Button>
          </>
        }
      >
        <Input
          value={renameDraft}
          placeholder={t(TERMINAL_COPY.renamePlaceholder)}
          onChange={(e) => setRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e)) return
            if (e.key === 'Enter' && renameDraft.trim() !== '') {
              e.preventDefault()
              void handleConfirmRename()
            }
          }}
        />
      </ModalDialog>
    </div>
  )
}
