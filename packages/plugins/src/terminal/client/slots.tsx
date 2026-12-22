/**
 * Host slot & settings entrypoints for `builtin:terminal`:
 * `NodeTerminalsSection` (`NODE_DETAIL_SECTION_SLOT`) and `TerminalSettingsPanel` (`settingsPanel`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal.css'
import { useCallback, useEffect, useMemo, type ReactNode } from 'react'
import type { NodeDetailSlotProps } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Card, HelperText, HelmxIcon, IconButton, KvGrid, List, ListRow, LoadingState,
  ScreenSection, SegmentedControl, Stack, Switch, usePersistedState,
} from '@helmx/ui'
import { useHostNodes, usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { isProbeBlocked, isProbeInstallable } from './backend-guide.ts'
import {
  TERMINAL_COPY, TERMINAL_DESKTOP_DEFAULT_FONT_SIZE, TERMINAL_DESKTOP_FONT_SIZE_KEY, TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MIN_FONT_SIZE, TERMINAL_MOBILE_DEFAULT_FONT_SIZE, TERMINAL_MOBILE_FONT_SIZE_KEY, buildTerminalScreenTarget,
  parsePersistedBoolean, parsePersistedFontSize, parsePersistedKeybarVisibility, parsePersistedTerminalThemeMode,
  parseProbeNodeResult, resolveDefaultTerminalFontSize, resolvePresetIcon, resolveTerminalStatusPresentation,
  synthesizeTerminalList, type KeybarVisibilityOverride, type TerminalProbeNodeResult, type TerminalRuntimeDetail,
  type TerminalThemeMode,
} from './types.ts'
import { useAsyncRequest, useIsMobileLayout, useTerminalList, useTerminalLiveDocs } from './live-docs.ts'
import { TerminalBackendBadges, TerminalBackendInstallActions } from './TerminalDialogs.tsx'
import { TerminalStatusLight } from './terminal-actions.tsx'

const NO_RUNTIME_DETAILS: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()
const isNodeBlocked = (probe: TerminalProbeNodeResult | null): boolean => probe !== null && isProbeBlocked(probe)

export function NodeTerminalsSection(props: NodeDetailSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const { sessions, summaryById, presets } = useTerminalLiveDocs()
  const probeReq = useAsyncRequest<TerminalProbeNodeResult>()
  const { run: runProbeReq, reset: resetProbeReq, invalidate: invalidateProbeReq } = probeReq

  const runProbe = useCallback(async (refresh = false): Promise<void> => {
    if (!props.isOnline) { resetProbeReq(); return }
    await runProbeReq(async () =>
      parseProbeNodeResult(props.nodeId, await ctx.callAction('probe_node', { nodeId: props.nodeId, ...(refresh ? { refresh: true } : {}) })),
    )
  }, [ctx, props.nodeId, props.isOnline, resetProbeReq, runProbeReq])

  useEffect(() => {
    if (props.isNew) { invalidateProbeReq(); return }
    void runProbe(false)
  }, [props.isNew, runProbe, invalidateProbeReq])

  const nodeTerminals = useMemo(
    () => synthesizeTerminalList(
      sessions.filter((s) => s.nodeId === props.nodeId), summaryById, NO_RUNTIME_DETAILS,
      [{ id: props.nodeId, kind: props.isLocal ? 'local' : 'byom', online: props.isOnline }],
    ),
    [sessions, summaryById, props.nodeId, props.isLocal, props.isOnline],
  )
  const probe = probeReq.data
  const availablePresets = useMemo(() => probe?.presets.filter((p) => p.available) ?? [], [probe])
  if (props.isNew) return null

  return (
    <Card
      variant="subtle"
      title={<span className="flex-row-sm"><HelmxIcon name="terminal" size={13} /><span>{t(TERMINAL_COPY.nodeSlotTitle)}</span></span>}
      actions={
        <div className="flex-row-sm flex-wrap">
          <IconButton variant="ghost" size="xs" icon="refresh-cw" label={t(TERMINAL_COPY.reprobe)} disabled={!props.isOnline || probeReq.loading} onClick={() => void runProbe(true)} />
          <Button variant="secondary" size="xs" icon="plus" disabled={!props.isOnline || isNodeBlocked(probe)} onClick={() => ctx.openScreen(buildTerminalScreenTarget({ node: props.nodeId, create: true }))}>
            {t(TERMINAL_COPY.nodeSlotNew)}
          </Button>
          <Button variant="ghost" size="xs" icon="external-link" onClick={() => ctx.openScreen(buildTerminalScreenTarget({ node: props.nodeId }))}>
            {t(TERMINAL_COPY.nodeSlotManage)}
          </Button>
        </div>
      }
    >
      <Stack gap="sm">
        {probeReq.loading ? (
          <LoadingState label={t(TERMINAL_COPY.probingNode)} />
        ) : probeReq.error !== null ? (
          <Callout tone="warn"><span>{probeReq.error}</span></Callout>
        ) : probe !== null ? (
          <Stack gap="xs">
            <TerminalBackendBadges probe={probe} showPlatform={false} />
            {isNodeBlocked(probe) ? (
              <>
                <span className="term-backend-diagnostic">{probe.capabilities.errorMessage ?? t(TERMINAL_COPY.nodeUnsupported)}</span>
                {isProbeInstallable(probe) ? (
                  <>
                    {probe.capabilities.installHint ? <HelperText className="term-backend-diagnostic">{probe.capabilities.installHint}</HelperText> : null}
                    <TerminalBackendInstallActions nodeId={props.nodeId} probe={probe} />
                  </>
                ) : null}
              </>
            ) : null}
            {availablePresets.length > 0 ? (
              <div className="flex-row-sm flex-wrap">
                {availablePresets.map((p) => <Badge key={p.id} tone="neutral" mono>{p.id}</Badge>)}
              </div>
            ) : null}
          </Stack>
        ) : null}

        {nodeTerminals.length === 0 ? (
          <span className="text-muted">{t(TERMINAL_COPY.nodeSlotEmpty)}</span>
        ) : (
          <List density="compact" label={t(TERMINAL_COPY.nodeSlotTitle)}>
            {nodeTerminals.map((item) => {
              const status = resolveTerminalStatusPresentation(item, locale)
              return (
                <ListRow
                  key={item.id}
                  leading={<HelmxIcon name={resolvePresetIcon(item.presetId, presets)} size={13} />}
                  title={item.title}
                  meta={<span className="mono">{item.cwd}</span>}
                  status={status.tone !== null ? <TerminalStatusLight status={status} /> : undefined}
                  onSelect={() => ctx.openScreen(buildTerminalScreenTarget({ id: item.id }))}
                />
              )
            })}
          </List>
        )}
      </Stack>
    </Card>
  )
}

function SettingRow({ label, hint, wrap, control }: { label: string; hint?: string; wrap?: boolean; control: ReactNode }): ReactNode {
  return (
    <div className={`flex-between gap-3${wrap ? ' flex-wrap' : ''}`}>
      {hint ? <div className="flex-col-xs min-w-0"><span>{label}</span><HelperText>{hint}</HelperText></div> : <span>{label}</span>}
      {control}
    </div>
  )
}

export function TerminalSettingsPanel(): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const nodes = useHostNodes()
  const { rawSessions, summaryAttentionCount, presets, ...liveDocs } = useTerminalLiveDocs()
  const isMobileLayout = useIsMobileLayout()

  const [desktopFontSize, setDesktopFontSize] = usePersistedState<number>(TERMINAL_DESKTOP_FONT_SIZE_KEY, TERMINAL_DESKTOP_DEFAULT_FONT_SIZE, { tier: 'local', parse: parsePersistedFontSize })
  const [mobileFontSize, setMobileFontSize] = usePersistedState<number>(TERMINAL_MOBILE_FONT_SIZE_KEY, TERMINAL_MOBILE_DEFAULT_FONT_SIZE, { tier: 'local', parse: parsePersistedFontSize })
  const defaultFontSize = resolveDefaultTerminalFontSize(isMobileLayout)
  const fontSize = isMobileLayout ? mobileFontSize : desktopFontSize
  const setFontSize = isMobileLayout ? setMobileFontSize : setDesktopFontSize

  const [copyOnSelect, setCopyOnSelect] = usePersistedState<boolean>('copy-on-select', true, { tier: 'local', parse: parsePersistedBoolean })
  const [keybarVisibility, setKeybarVisibility] = usePersistedState<KeybarVisibilityOverride>('terminal-keybar-visibility', 'auto', { tier: 'local', parse: parsePersistedKeybarVisibility })
  const [themeMode, setThemeMode] = usePersistedState<TerminalThemeMode>('terminal-theme-mode', 'follow', { tier: 'local', parse: parsePersistedTerminalThemeMode })

  const terminals = useTerminalList(liveDocs, nodes, NO_RUNTIME_DETAILS)
  const workingCount = terminals.filter((item) => item.agentSignal.kind === 'working').length

  const navActions = [
    { icon: 'sliders' as const, label: TERMINAL_COPY.managePresets, target: buildTerminalScreenTarget({ drawer: 'presets' }) },
    { icon: 'zap' as const, label: TERMINAL_COPY.manageShortcuts, target: buildTerminalScreenTarget({ drawer: 'shortcuts' }) },
    { icon: 'external-link' as const, label: TERMINAL_COPY.nodeSlotManage, target: buildTerminalScreenTarget() },
  ]

  return (
    <ScreenSection title={<span className="flex-row-sm"><HelmxIcon name="terminal" size={13} /><span>{t(TERMINAL_COPY.settingsTitle)}</span></span>}>
      <Stack gap="md">
        {rawSessions === undefined ? (
          <LoadingState label={t(TERMINAL_COPY.loading)} />
        ) : (
          <KvGrid items={[
            { key: t(TERMINAL_COPY.kvActiveTerminals), value: terminals.length },
            { key: t(TERMINAL_COPY.kvAttentionCount), value: summaryAttentionCount },
            { key: t(TERMINAL_COPY.kvWorkingCount), value: workingCount },
            { key: t(TERMINAL_COPY.kvPresetsCount), value: presets.length },
          ]} />
        )}

        <SettingRow
          label={t(TERMINAL_COPY.fontSize)}
          control={
            <div className="flex-row-sm">
              <IconButton variant="secondary" size="sm" icon="zoom-out" label={`${t(TERMINAL_COPY.fontSize)} -`} disabled={fontSize <= TERMINAL_MIN_FONT_SIZE} onClick={() => setFontSize(Math.max(TERMINAL_MIN_FONT_SIZE, fontSize - 1))} />
              <span className="mono tabular-nums term-settings-font-val">{fontSize}px</span>
              <IconButton variant="secondary" size="sm" icon="zoom-in" label={`${t(TERMINAL_COPY.fontSize)} +`} disabled={fontSize >= TERMINAL_MAX_FONT_SIZE} onClick={() => setFontSize(Math.min(TERMINAL_MAX_FONT_SIZE, fontSize + 1))} />
              {fontSize !== defaultFontSize ? (
                <IconButton variant="ghost" size="sm" icon="rotate-ccw" label={`${t(TERMINAL_COPY.fontSizeReset)} (${defaultFontSize}px)`} onClick={() => setFontSize(defaultFontSize)} />
              ) : null}
            </div>
          }
        />

        <SettingRow
          label={t(TERMINAL_COPY.copyOnSelect)} hint={t(TERMINAL_COPY.copyOnSelectHint)}
          control={<Switch checked={copyOnSelect} aria-label={t(TERMINAL_COPY.copyOnSelect)} onChange={setCopyOnSelect} />}
        />

        <SettingRow
          label={t(TERMINAL_COPY.keybarPolicyLabel)} hint={t(TERMINAL_COPY.keybarPolicyHint)} wrap
          control={
            <SegmentedControl<KeybarVisibilityOverride>
              size="sm" value={keybarVisibility} onValueChange={setKeybarVisibility}
              items={[
                { value: 'auto', label: t(TERMINAL_COPY.keybarPolicyAuto) },
                { value: 'show', label: t(TERMINAL_COPY.keybarPolicyShow) },
                { value: 'hide', label: t(TERMINAL_COPY.keybarPolicyHide) },
              ]}
            />
          }
        />

        <SettingRow
          label={t(TERMINAL_COPY.themeModeLabel)} hint={t(TERMINAL_COPY.themeModeHint)} wrap
          control={
            <SegmentedControl<TerminalThemeMode>
              size="sm" value={themeMode} onValueChange={setThemeMode}
              items={[
                { value: 'follow', label: t(TERMINAL_COPY.themeModeFollow) },
                { value: 'light', label: t(TERMINAL_COPY.themeModeLight) },
                { value: 'dark', label: t(TERMINAL_COPY.themeModeDark) },
              ]}
            />
          }
        />

        <HelperText>{t(TERMINAL_COPY.settingsNote)}</HelperText>

        <div className="flex-row-sm flex-wrap">
          {navActions.map((a) => (
            <Button key={a.icon} size="sm" variant="secondary" icon={a.icon} onClick={() => ctx.openScreen(a.target)}>
              {t(a.label)}
            </Button>
          ))}
        </div>
      </Stack>
    </ScreenSection>
  )
}
