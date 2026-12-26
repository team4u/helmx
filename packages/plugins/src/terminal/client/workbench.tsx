/**
 * Conversation right-stage Workbench Terminal panel (`workbenchPanel` id `'terminal'`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { scheduleFocus } from './shortcut-reorder.ts'
import '@xterm/xterm/css/xterm.css'
import './terminal.css'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, EmptyState,
  HelmxIcon, PaneToolbar, Select, useScreenTabHost, type SelectOption,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY, buildTerminalScreenTarget,
  resolvePresetIcon, resolveTerminalContextMeta, type TerminalListItem,
} from './types.ts'
import {
  useTerminalActions, useTerminalCreate,
  useWorkbenchSelection,
  useTerminalList, useTerminalPreferences, useTerminalViewportControls,
} from './live-docs.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import { isMobileViewport } from './mobile-helpers.ts'
import { TerminalMoreMenu, TerminalViewport } from './TerminalViewport.tsx'
import { TerminalActionDialogs, TerminalViewportToolbarControls } from './terminal-actions.tsx'

export interface TerminalWorkbenchPanelProps extends Partial<WorkbenchPanelProps> {
  inlineDialog?: boolean
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

export function TerminalWorkbenchPanel(props: TerminalWorkbenchPanelProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const tabHost = useScreenTabHost()

  const conversation = props.conversation
  const conversationId = conversation?.id ?? ctx.conversationId
  const targetNodeId = conversation?.nodeId ?? 'local'
  const targetCwd = conversation?.cwd ?? ''
  const { terminals, presets, update } = useTerminalList({ list: tabHost.active, scope: conversationId })

  const { create, launchingPresetId, submitting } = useTerminalCreate('wb')
  const [explicitFocusSeq, setExplicitFocusSeq] = useState(0)

  const hasShellPreset = presets.some((preset) => preset.id === 'shell')
  const preferences = useTerminalPreferences()
  const { scopedTerminals, otherNodeTerminals, activeTerminal, setSelectedId } = useWorkbenchSelection(
    terminals, conversationId, targetNodeId, targetCwd, props.params,
  )

  const activeTerminalId = activeTerminal?.id
  const openDrawerInScreen = (drawer: 'shortcuts' | 'shortcuts-create' | 'toolbar'): void => {
    if (activeTerminalId) ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminalId, drawer }))
  }
  const viewport = useTerminalViewportControls(activeTerminalId, preferences, openDrawerInScreen, update)
  const { controllerRef, shortcutsPopoverOpen } = viewport

  useEffect(() => {
    if (explicitFocusSeq === 0 || !activeTerminalId || isMobileViewport()) return
    return scheduleFocus(() => {
      if (!isMobileViewport()) controllerRef.current?.focusTerminal()
    })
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

  const handleQuickLaunch = (presetId: string) => {
    if (!targetCwd.trim()) return ctx.openScreen(buildTerminalScreenTarget({ node: targetNodeId, create: true }))
    return create({ nodeId: targetNodeId, cwd: targetCwd, presetId, conversationId }, id => { if (id) focusCreated(id) })
  }

  return (
    <div className="term-workbench" data-testid="terminal-workbench">
      <PaneToolbar
        surface="transparent" density="compact" className="term-workbench-bar" label={t(TERMINAL_COPY.workbenchQuickLaunch)}
        start={scopedTerminals.length + otherNodeTerminals.length > 0 ? (
          <div className="term-workbench-select">
            <Select size="sm" inline={props.inlineDialog} value={activeTerminal?.id ?? ''} options={selectOptions} onChange={(e) => focusCreated(e.target.value)} />
          </div>
        ) : undefined}
        actions={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="secondary" size="sm" icon="plus" pending={submitting} disabled={submitting}
                  title={t(TERMINAL_COPY.workbenchQuickLaunch)} aria-label={t(TERMINAL_COPY.workbenchQuickLaunch)} data-testid="terminal-workbench-launch-menu"
                >
                  <span className="pane-action-label">{t(TERMINAL_COPY.workbenchQuickLaunch)}</span>
                  <HelmxIcon name="chevron-down" size={12} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" portalled inline={props.inlineDialog}>
                {presets.map((preset) => (
                  <DropdownMenuItem key={preset.id} icon={resolvePresetIcon(preset.id, presets)} disabled={submitting} onSelect={() => void handleQuickLaunch(preset.id)}>
                    {preset.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {activeTerminal ? (
              <>
                <TerminalViewportToolbarControls terminal={activeTerminal} viewport={viewport} />
                <TerminalMoreMenu
                  terminal={activeTerminal} viewport={viewport} actions={actions} inline={props.inlineDialog}
                  onOpenShortcutsManager={() => openDrawerInScreen('shortcuts')}
                  onOpenToolbarManager={() => openDrawerInScreen('toolbar')}
                  onOpenFullScreen={() => ctx.openScreen(buildTerminalScreenTarget({ id: activeTerminal.id }))}
                  onRequestNewFromTerminal={(item) => ctx.openScreen(buildTerminalScreenTarget({ node: item.nodeId, cwd: item.cwd, preset: item.presetId, model: item.model, create: true }))}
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

      <TerminalActionDialogs actions={actions} inline={props.inlineDialog} />
    </div>
  )
}
