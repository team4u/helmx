/**
 * Conversation right-stage Workbench Terminal panel (`workbenchPanel` id `'terminal'`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import '@xterm/xterm/css/xterm.css'
import './terminal.css'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, EmptyState,
  HelmxIcon, PaneToolbar, Select, usePersistedState, useScreenTabHost, type SelectOption,
} from '@helmx/ui'
import { useHostNodes, usePluginClientHost, usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY, buildTerminalScreenTarget, formatErrorMessage, parsePersistedRecentCwds, recordRecentCwd,
  resolvePresetIcon, resolveTerminalContextMeta, type TerminalCreateResult, type TerminalListItem,
} from './types.ts'
import {
  createTerminalRuntimeStore, useTerminalActions,
  useTerminalList, useTerminalLiveDocs, useTerminalPreferences, useTerminalRuntimeDetails, useTerminalViewportControls,
} from './live-docs.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import { isMobileViewport } from './mobile-helpers.ts'
import { TerminalMoreMenu, TerminalViewport } from './TerminalViewport.tsx'
import { TerminalCloseConfirmDialog, TerminalRenameModal, TerminalViewportToolbarControls } from './terminal-actions.tsx'

export interface TerminalWorkbenchPanelProps extends Partial<WorkbenchPanelProps> {
  inlineDialog?: boolean
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

const parseSelectedTerminalId = (raw: unknown): string | undefined => (typeof raw === 'string' ? raw : undefined)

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
  const liveDocs = useTerminalLiveDocs()

  const [selectedId, setSelectedId] = usePersistedState<string>('workbench-selected-terminal', '', {
    scopeKey: conversationId !== undefined ? `conv:${conversationId}` : undefined,
    tier: 'session', enabled: conversationId !== undefined, parse: parseSelectedTerminalId,
  })
  const [, setRecentCwds] = usePersistedState<Record<string, string[]>>('recent-cwds', {}, {
    tier: 'local', parse: parsePersistedRecentCwds,
  })

  const [launchingPresetId, setLaunchingPresetId] = useState<string | null>(null)
  const [explicitFocusSeq, setExplicitFocusSeq] = useState(0)

  const { presets } = liveDocs
  const hasShellPreset = presets.some((preset) => preset.id === 'shell')
  const preferences = useTerminalPreferences()
  const host = usePluginClientHost()
  const runtimeStore = useMemo(() => createTerminalRuntimeStore(), [host, conversationId])
  const runtimeById = useTerminalRuntimeDetails(runtimeStore, liveDocs, {
    enabled: tabHost.active && liveDocs.sessions.some((session) => session.desiredState !== 'closing'),
  })
  const allTerminals = useTerminalList(liveDocs, nodes, runtimeById)

  const scopedTerminals = useMemo(
    () => allTerminals.filter((item) =>
      (conversationId !== undefined && item.conversationId === conversationId) ||
      (targetCwd !== '' && item.nodeId === targetNodeId && item.cwd === targetCwd),
    ),
    [allTerminals, conversationId, targetNodeId, targetCwd],
  )
  const otherNodeTerminals = useMemo(() => {
    const scopedIds = new Set(scopedTerminals.map((i) => i.id))
    return allTerminals.filter((i) => i.nodeId === targetNodeId && !scopedIds.has(i.id))
  }, [allTerminals, scopedTerminals, targetNodeId])
  const selectableTerminals = useMemo(() => [...scopedTerminals, ...otherNodeTerminals], [scopedTerminals, otherNodeTerminals])

  const explicitParamId = typeof props.params?.['terminalId'] === 'string'
    ? props.params['terminalId']
    : typeof props.params?.['id'] === 'string' ? props.params['id'] : undefined

  const activeTerminal = useMemo(
    () => (explicitParamId ? allTerminals.find((i) => i.id === explicitParamId) : undefined) ??
      (selectedId ? selectableTerminals.find((i) => i.id === selectedId) : undefined) ??
      scopedTerminals[0],
    [explicitParamId, allTerminals, selectedId, selectableTerminals, scopedTerminals],
  )

  const activeTerminalId = activeTerminal?.id
  const openDrawerInScreen = (drawer: 'shortcuts' | 'shortcuts-create' | 'toolbar'): void => {
    if (activeTerminalId) ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminalId, drawer }))
  }
  const viewport = useTerminalViewportControls(activeTerminalId, preferences, openDrawerInScreen, runtimeStore.update)
  const { controllerRef, viewportState, shortcutsPopoverOpen } = viewport

  useEffect(() => {
    if (explicitFocusSeq === 0 || !activeTerminalId || isMobileViewport()) return
    let cancelled = false
    const run = (): void => { if (!cancelled && !isMobileViewport()) controllerRef.current?.focusTerminal() }
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(run)
      return () => { cancelled = true; if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId) }
    }
    const timer = setTimeout(run, 0)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [explicitFocusSeq, activeTerminalId, controllerRef])

  const selectOptions = useMemo<SelectOption<string>[]>(() => {
    const toOpt = (item: TerminalListItem, other: boolean): SelectOption<string> => {
      const meta = resolveTerminalContextMeta(item, locale)
      return {
        value: item.id, label: item.title, icon: resolvePresetIcon(item.presetId, presets),
        ...(other ? { description: `${t(TERMINAL_COPY.workbenchOtherOnNode)} · ${item.cwd}` } : {}),
        ...(meta !== undefined ? { meta } : {}),
      }
    }
    return [...scopedTerminals.map((i) => toOpt(i, false)), ...otherNodeTerminals.map((i) => toOpt(i, true))]
  }, [scopedTerminals, otherNodeTerminals, presets, locale, t])

  const focusCreated = useCallback((id: string) => { setSelectedId(id); setExplicitFocusSeq((n) => n + 1) }, [setSelectedId])
  const actions = useTerminalActions({
    requestIdPrefix: 'wb-dup',
    onDuplicated: focusCreated,
    onClosed: (target) => setSelectedId((prev) => (prev === target.id ? '' : prev)),
  })

  const handleQuickLaunch = useCallback(async (presetId: string): Promise<void> => {
    if (targetCwd.trim() === '') { ctx.openScreen(buildTerminalScreenTarget({ node: targetNodeId, create: true })); return }
    setLaunchingPresetId(presetId)
    try {
      const res = (await ctx.callAction('create', {
        nodeId: targetNodeId, cwd: targetCwd, presetId,
        ...(conversationId !== undefined ? { conversationId } : {}),
        requestId: `wb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })) as TerminalCreateResult
      setRecentCwds((prev) => recordRecentCwd(prev, targetNodeId, targetCwd))
      if (res.item.id) focusCreated(res.item.id)
    } catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
    finally { setLaunchingPresetId(null) }
  }, [ctx, targetNodeId, targetCwd, conversationId, focusCreated, setRecentCwds])

  return (
    <div className="term-workbench" data-testid="terminal-workbench">
      <PaneToolbar
        surface="transparent" density="compact" className="term-workbench-bar" label={t(TERMINAL_COPY.workbenchQuickLaunch)}
        start={selectableTerminals.length > 0 ? (
          <div className="term-workbench-select">
            <Select size="sm" inline={props.inlineDialog} value={activeTerminal?.id ?? ''} options={selectOptions} onChange={(e) => focusCreated(e.target.value)} />
          </div>
        ) : undefined}
        actions={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="secondary" size="sm" icon="plus" pending={launchingPresetId !== null} disabled={launchingPresetId !== null}
                  title={t(TERMINAL_COPY.workbenchQuickLaunch)} aria-label={t(TERMINAL_COPY.workbenchQuickLaunch)} data-testid="terminal-workbench-launch-menu"
                >
                  <span className="pane-action-label">{t(TERMINAL_COPY.workbenchQuickLaunch)}</span>
                  <HelmxIcon name="chevron-down" size={12} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" portalled inline={props.inlineDialog}>
                {presets.map((preset) => (
                  <DropdownMenuItem key={preset.id} icon={resolvePresetIcon(preset.id, presets)} disabled={launchingPresetId !== null} onSelect={() => void handleQuickLaunch(preset.id)}>
                    {preset.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {activeTerminal ? (
              <>
                <TerminalViewportToolbarControls terminal={activeTerminal} {...viewport.toolbarProps} />
                <TerminalMoreMenu
                  terminal={activeTerminal} viewportState={viewportState} controllerRef={controllerRef} inline={props.inlineDialog}
                  onOpenShortcutsManager={() => openDrawerInScreen('shortcuts')}
                  onOpenToolbarManager={() => openDrawerInScreen('toolbar')}
                  onOpenFullScreen={() => ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id }))}
                  onRequestDuplicate={() => void actions.duplicate(activeTerminal)}
                  onRequestNewFromTerminal={() => ctx.openScreen(buildTerminalScreenTarget({ node: activeTerminal.nodeId, cwd: activeTerminal.cwd, preset: activeTerminal.presetId, model: activeTerminal.model, create: true }))}
                  onRequestRename={() => actions.startRename(activeTerminal)}
                  onRestart={() => void actions.restart(activeTerminal)}
                  onRequestClose={() => actions.requestClose(activeTerminal)}
                />
              </>
            ) : null}
          </>
        }
      />

      <div className="term-workbench-body">
        {activeTerminal !== undefined ? (
          <TerminalViewport
            key={`${conversationId ?? ''}:${activeTerminal.id}`} terminal={activeTerminal} active={tabHost.active} compact inlineDialog={props.inlineDialog}
            autoFocusBlocked={shortcutsPopoverOpen || actions.pendingCloseItem !== null || actions.renamingItem !== null}
            {...viewport.viewportProps} onRestart={() => void actions.restart(activeTerminal)}
            wsOptionsOverride={props.wsOptionsOverride} xtermCtors={props.xtermCtors}
          />
        ) : (
          <div className="term-empty-stage">
            <EmptyState
              compact icon="terminal" title={t(TERMINAL_COPY.workbenchEmpty)} hint={`${targetNodeId}${targetCwd ? ` · ${targetCwd}` : ''}`}
              action={hasShellPreset ? (
                <Button variant="primary" size="sm" icon="plus" pending={launchingPresetId === 'shell'} onClick={() => void handleQuickLaunch('shell')}>
                  {t(TERMINAL_COPY.quickLaunch)}
                </Button>
              ) : undefined}
            />
          </div>
        )}
      </div>

      <TerminalCloseConfirmDialog item={actions.pendingCloseItem} pending={actions.closing} inline={props.inlineDialog} onConfirm={(item) => void actions.executeClose(item)} onClose={() => actions.setPendingCloseItem(null)} />
      <TerminalRenameModal open={actions.renamingItem !== null} value={actions.renameDraft} pending={actions.renaming} error={actions.renameError} inline={props.inlineDialog} onChange={actions.setRenameDraft} onConfirm={() => void actions.confirmRename()} onClose={() => actions.setRenamingItem(null)} />
    </div>
  )
}
