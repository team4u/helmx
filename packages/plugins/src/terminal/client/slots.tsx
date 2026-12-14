/**
 * Host slot & settings entrypoints for `builtin:terminal`:
 * - `NodeTerminalsSection` (`NODE_DETAIL_SECTION_SLOT`)
 * - `TerminalSettingsPanel` (`settingsPanel`)
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { NodeDetailSlotProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  Card,
  HelperText,
  HelmxIcon,
  IconButton,
  KvGrid,
  List,
  ListRow,
  LoadingState,
  ScreenSection,
  SegmentedControl,
  Stack,
  StatusLight,
  Switch,
  usePersistedState,
} from '@helmx/ui'
import {
  useHostNodes,
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
} from '@helmx/plugin-client'
import { isMobileViewport } from './mobile-helpers.ts'
import { isProbeBlocked, isProbeInstallable } from './backend-guide.ts'
import {
  TERMINAL_COPY,
  TERMINAL_DESKTOP_DEFAULT_FONT_SIZE,
  TERMINAL_DESKTOP_FONT_SIZE_KEY,
  TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MIN_FONT_SIZE,
  TERMINAL_MOBILE_DEFAULT_FONT_SIZE,
  TERMINAL_MOBILE_FONT_SIZE_KEY,
  buildTerminalScreenTarget,
  formatErrorMessage,
  parsePersistedBoolean,
  parsePersistedFontSize,
  parsePersistedKeybarVisibility,
  parsePersistedTerminalThemeMode,
  parseProbeNodeResult,
  resolveDefaultTerminalFontSize,
  resolvePresetIcon,
  resolveTerminalStatusPresentation,
  synthesizeTerminalList,
  type KeybarVisibilityOverride,
  type TerminalProbeNodeResult,
  type TerminalRuntimeDetail,
  type TerminalThemeMode,
} from './types.ts'
import { useTerminalList, useTerminalLiveDocs } from './live-docs.ts'
import { TerminalBackendBadges, TerminalBackendInstallActions } from './TerminalDrawers.tsx'

/** Slots and the settings panel never hydrate `list` runtime details; live `summary` is their only runtime source. */
const NO_RUNTIME_DETAILS: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()

function isNodeBlocked(probe: TerminalProbeNodeResult | null): boolean {
  return probe !== null && isProbeBlocked(probe)
}

export function NodeTerminalsSection(props: NodeDetailSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  // The slot trusts the host's node detail (`isOnline`) over the global node slice.
  const { sessions, summaryById, presets } = useTerminalLiveDocs()

  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<TerminalProbeNodeResult | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)
  const probeReqSeqRef = useRef(0)

  const runProbe = useCallback(
    async (refresh = false): Promise<void> => {
      const seq = ++probeReqSeqRef.current
      if (!props.isOnline) {
        setProbe(null)
        setProbeError(null)
        setProbing(false)
        return
      }
      setProbing(true)
      setProbeError(null)
      try {
        const raw = await ctx.callAction('probe_node', {
          nodeId: props.nodeId,
          ...(refresh ? { refresh: true } : {}),
        })
        if (seq === probeReqSeqRef.current) setProbe(parseProbeNodeResult(props.nodeId, raw))
      } catch (err) {
        if (seq === probeReqSeqRef.current) {
          setProbe(null)
          setProbeError(formatErrorMessage(err))
        }
      } finally {
        if (seq === probeReqSeqRef.current) setProbing(false)
      }
    },
    [ctx, props.nodeId, props.isOnline],
  )

  useEffect(() => {
    if (props.isNew) {
      probeReqSeqRef.current += 1
      return
    }
    void runProbe(false)
  }, [props.isNew, runProbe])

  const nodeTerminals = useMemo(
    () =>
      synthesizeTerminalList(
        sessions.filter((s) => s.nodeId === props.nodeId),
        summaryById,
        NO_RUNTIME_DETAILS,
        [{ id: props.nodeId, kind: props.isLocal ? 'local' : 'byom', online: props.isOnline }],
      ),
    [sessions, summaryById, props.nodeId, props.isLocal, props.isOnline],
  )

  const availablePresets = useMemo(() => probe?.presets.filter((p) => p.available) ?? [], [probe])

  if (props.isNew) return null

  return (
    <Card
      variant="subtle"
      title={
        <span className="flex-row-sm">
          <HelmxIcon name="terminal" size={13} />
          <span>{t(TERMINAL_COPY.nodeSlotTitle)}</span>
        </span>
      }
      actions={
        <div className="flex-row-sm flex-wrap">
          <IconButton
            variant="ghost"
            size="xs"
            icon="refresh-cw"
            label={t(TERMINAL_COPY.reprobe)}
            disabled={!props.isOnline || probing}
            onClick={() => void runProbe(true)}
          />
          <Button
            variant="secondary"
            size="xs"
            icon="plus"
            disabled={!props.isOnline || isNodeBlocked(probe)}
            onClick={() =>
              ctx.openScreen(buildTerminalScreenTarget({ node: props.nodeId, create: true }))
            }
          >
            {t(TERMINAL_COPY.nodeSlotNew)}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            icon="external-link"
            onClick={() => ctx.openScreen(buildTerminalScreenTarget({ node: props.nodeId }))}
          >
            {t(TERMINAL_COPY.nodeSlotManage)}
          </Button>
        </div>
      }
    >
      <Stack gap="sm">
        {probing ? (
          <LoadingState label={t(TERMINAL_COPY.probingNode)} />
        ) : probeError !== null ? (
          <Callout tone="warn">
            <span>{probeError}</span>
          </Callout>
        ) : probe !== null ? (
          <Stack gap="xs">
            <TerminalBackendBadges probe={probe} showPlatform={false} />
            {isNodeBlocked(probe) ? (
              <>
                <span className="term-backend-diagnostic">
                  {probe.capabilities.errorMessage ?? t(TERMINAL_COPY.nodeUnsupported)}
                </span>
                {/* Install guidance only applies to a supported platform with a missing / incompatible backend;
                    an unsupported platform or failed probe just reports why. */}
                {isProbeInstallable(probe) ? (
                  <>
                    {probe.capabilities.installHint ? (
                      <HelperText className="term-backend-diagnostic">{probe.capabilities.installHint}</HelperText>
                    ) : null}
                    <TerminalBackendInstallActions nodeId={props.nodeId} probe={probe} />
                  </>
                ) : null}
              </>
            ) : null}
            {availablePresets.length > 0 ? (
              <div className="flex-row-sm flex-wrap">
                {availablePresets.map((p) => (
                  <Badge key={p.id} tone="neutral" mono>
                    {p.id}
                  </Badge>
                ))}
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
                  status={
                    status.tone !== null ? (
                      <StatusLight
                        size="sm"
                        tone={status.tone}
                        label={status.badgeLabel ?? status.tooltip}
                        title={status.tooltip}
                      />
                    ) : undefined
                  }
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

export function TerminalSettingsPanel(): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const nodes = useHostNodes()
  const { rawSessions, summaryAttentionCount, presets, ...liveDocs } = useTerminalLiveDocs()

  const [isMobileLayout, setIsMobileLayout] = useState<boolean>(() => isMobileViewport())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = (): void => setIsMobileLayout(isMobileViewport())
    update()
    window.addEventListener('resize', update)
    const mqs: MediaQueryList[] = []
    if (typeof window.matchMedia === 'function') {
      for (const query of ['(max-width: 860px)', '(pointer: coarse)']) {
        try {
          const mq = window.matchMedia(query)
          if (typeof mq.addEventListener === 'function') {
            mq.addEventListener('change', update)
            mqs.push(mq)
          }
        } catch {
          /* ignore */
        }
      }
    }
    return () => {
      window.removeEventListener('resize', update)
      for (const mq of mqs) mq.removeEventListener('change', update)
    }
  }, [])

  const [desktopFontSize, setDesktopFontSize] = usePersistedState<number>(
    TERMINAL_DESKTOP_FONT_SIZE_KEY,
    TERMINAL_DESKTOP_DEFAULT_FONT_SIZE,
    { tier: 'local', parse: parsePersistedFontSize },
  )
  const [mobileFontSize, setMobileFontSize] = usePersistedState<number>(
    TERMINAL_MOBILE_FONT_SIZE_KEY,
    TERMINAL_MOBILE_DEFAULT_FONT_SIZE,
    { tier: 'local', parse: parsePersistedFontSize },
  )
  const defaultFontSize = resolveDefaultTerminalFontSize(isMobileLayout)
  const fontSize = isMobileLayout ? mobileFontSize : desktopFontSize
  const setFontSize = isMobileLayout ? setMobileFontSize : setDesktopFontSize

  const [copyOnSelect, setCopyOnSelect] = usePersistedState<boolean>('copy-on-select', true, {
    tier: 'local',
    parse: parsePersistedBoolean,
  })
  const [keybarVisibility, setKeybarVisibility] = usePersistedState<KeybarVisibilityOverride>(
    'terminal-keybar-visibility',
    'auto',
    { tier: 'local', parse: parsePersistedKeybarVisibility },
  )
  const [themeMode, setThemeMode] = usePersistedState<TerminalThemeMode>(
    'terminal-theme-mode',
    'follow',
    { tier: 'local', parse: parsePersistedTerminalThemeMode },
  )

  const terminals = useTerminalList(liveDocs, nodes, NO_RUNTIME_DETAILS)
  const workingCount = terminals.filter((item) => item.agentSignal.kind === 'working').length

  return (
    <ScreenSection
      title={
        <span className="flex-row-sm">
          <HelmxIcon name="terminal" size={13} />
          <span>{t(TERMINAL_COPY.settingsTitle)}</span>
        </span>
      }
    >
      <Stack gap="md">
        {rawSessions === undefined ? (
          <LoadingState label={t(TERMINAL_COPY.loading)} />
        ) : (
          <KvGrid
            items={[
              { key: t(TERMINAL_COPY.kvActiveTerminals), value: terminals.length },
              { key: t(TERMINAL_COPY.kvAttentionCount), value: summaryAttentionCount },
              { key: t(TERMINAL_COPY.kvWorkingCount), value: workingCount },
              { key: t(TERMINAL_COPY.kvPresetsCount), value: presets.length },
            ]}
          />
        )}

        <div className="flex-between gap-3">
          <span>{t(TERMINAL_COPY.fontSize)}</span>
          <div className="flex-row-sm">
            <IconButton
              variant="secondary"
              size="sm"
              icon="zoom-out"
              label={`${t(TERMINAL_COPY.fontSize)} -`}
              disabled={fontSize <= TERMINAL_MIN_FONT_SIZE}
              onClick={() => setFontSize(Math.max(TERMINAL_MIN_FONT_SIZE, fontSize - 1))}
            />
            <span className="mono tabular-nums term-settings-font-val">{fontSize}px</span>
            <IconButton
              variant="secondary"
              size="sm"
              icon="zoom-in"
              label={`${t(TERMINAL_COPY.fontSize)} +`}
              disabled={fontSize >= TERMINAL_MAX_FONT_SIZE}
              onClick={() => setFontSize(Math.min(TERMINAL_MAX_FONT_SIZE, fontSize + 1))}
            />
            {fontSize !== defaultFontSize ? (
              <IconButton
                variant="ghost"
                size="sm"
                icon="rotate-ccw"
                label={`${t(TERMINAL_COPY.fontSizeReset)} (${defaultFontSize}px)`}
                onClick={() => setFontSize(defaultFontSize)}
              />
            ) : null}
          </div>
        </div>

        <div className="flex-between gap-3">
          <div className="flex-col-xs min-w-0">
            <span>{t(TERMINAL_COPY.copyOnSelect)}</span>
            <HelperText>{t(TERMINAL_COPY.copyOnSelectHint)}</HelperText>
          </div>
          <Switch
            checked={copyOnSelect}
            aria-label={t(TERMINAL_COPY.copyOnSelect)}
            onChange={setCopyOnSelect}
          />
        </div>

        <div className="flex-between gap-3 flex-wrap">
          <div className="flex-col-xs min-w-0">
            <span>{t(TERMINAL_COPY.keybarPolicyLabel)}</span>
            <HelperText>{t(TERMINAL_COPY.keybarPolicyHint)}</HelperText>
          </div>
          <SegmentedControl<KeybarVisibilityOverride>
            size="sm"
            value={keybarVisibility}
            onValueChange={setKeybarVisibility}
            items={[
              { value: 'auto', label: t(TERMINAL_COPY.keybarPolicyAuto) },
              { value: 'show', label: t(TERMINAL_COPY.keybarPolicyShow) },
              { value: 'hide', label: t(TERMINAL_COPY.keybarPolicyHide) },
            ]}
          />
        </div>

        <div className="flex-between gap-3 flex-wrap">
          <div className="flex-col-xs min-w-0">
            <span>{t(TERMINAL_COPY.themeModeLabel)}</span>
            <HelperText>{t(TERMINAL_COPY.themeModeHint)}</HelperText>
          </div>
          <SegmentedControl<TerminalThemeMode>
            size="sm"
            value={themeMode}
            onValueChange={setThemeMode}
            items={[
              { value: 'follow', label: t(TERMINAL_COPY.themeModeFollow) },
              { value: 'light', label: t(TERMINAL_COPY.themeModeLight) },
              { value: 'dark', label: t(TERMINAL_COPY.themeModeDark) },
            ]}
          />
        </div>

        <HelperText>{t(TERMINAL_COPY.settingsNote)}</HelperText>

        <div className="flex-row-sm flex-wrap">
          <Button
            size="sm"
            variant="secondary"
            icon="sliders"
            onClick={() => ctx.openScreen(buildTerminalScreenTarget({ drawer: 'presets' }))}
          >
            {t(TERMINAL_COPY.managePresets)}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="zap"
            onClick={() => ctx.openScreen(buildTerminalScreenTarget({ drawer: 'shortcuts' }))}
          >
            {t(TERMINAL_COPY.manageShortcuts)}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="external-link"
            onClick={() => ctx.openScreen(buildTerminalScreenTarget())}
          >
            {t(TERMINAL_COPY.nodeSlotManage)}
          </Button>
        </div>
      </Stack>
    </ScreenSection>
  )
}
