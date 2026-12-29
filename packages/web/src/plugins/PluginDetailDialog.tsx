import React, { useEffect, useMemo, useRef, useState } from 'react'
import { isPluginSummaryActive, resolveLocalizedText, type PluginSummary, type SkillSummary } from '@helmx/protocol/browser'
import { Badge, Button, Callout, Card, ConfirmDialog, ModalDialog, EmptyState, HelmxIcon, HelperText, KvGrid, LoadingState, MonoId, ScreenSection, Stack, isImeComposingEvent } from '@helmx/ui'
import { CollapsibleSettingsGroup, SectionTitle, StatusCallout } from '../centers/CenterPrimitives.js'
import { useOptionalProfiles } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useOptionalGroupedUi, useOptionalModels, useOptionalNodes, useOptionalPlugins, useOptionalStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { useSearchFocusAnchor } from '../lib/use-search-focus-anchor.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { DiscardChangesDialog } from '../ui/ResourceEditorDialogs.js'
import { getPluginDescription, pluginErrorStageLabel } from './plugin-card-model.js'
import { PluginScreenActions } from './PluginCard.js'
import { isPluginFailed } from './plugin-center-model.js'
import { formatInstalledAt, isInstallSourceSubmittable, pluginSourceBadgeLabel, pluginSourceDisplayText } from './plugin-package-model.js'
import { PluginDoctorChecks, PluginSourceInput } from './PluginDoctorChecks.js'
import { PluginCapabilitiesCard } from './plugin-detail/PluginCapabilitiesCard.js'
import { PluginConfigForm, type PluginEditState } from './plugin-detail/PluginConfigForm.js'
import { pluginDrawerScreens, pluginDrawerSettingsPanels, pluginDrawerTitle, pluginDrawerVersionLabel } from './plugin-detail/plugin-detail-model.js'
import { analyzePluginDependencies, analyzePluginExposure, evaluatePluginReadinessChecks } from './plugin-detail/plugin-security-model.js'
import { usePluginConfigLoader, usePluginDiagnostics, usePluginDialogActions } from './plugin-detail/use-plugin-dialog-actions.js'

export { PluginConfigForm, type PluginConfigFormProps } from './plugin-detail/PluginConfigForm.js'

// Local editors handle their own shortcuts. Never submit another editor from here.
function isolateSubmit(event: React.KeyboardEvent) {
  if (event.key === 'Enter' && event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey && !isImeComposingEvent(event)) event.preventDefault()
}

export interface PluginDetailDialogProps {
  plugin: PluginSummary | null; open: boolean; onClose: () => void
  onToggleEnabled: (plugin: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => Promise<void>
  toggling: boolean; onPackageChanged?: () => void; onRemoved?: () => void
  externalUpdating?: boolean; inline?: boolean; skills?: SkillSummary[]; onOpenSkill?: (skillId: string) => void
  /** Center-owned navigation (keeps split / right-stage panel semantics for cross-center jumps); falls back to raw `openTarget`. */
  navigate?: (target: ResolvedTarget) => void
}

export function PluginDetailDialog({
  plugin, open, onClose, onToggleEnabled, toggling, onPackageChanged, onRemoved,
  externalUpdating = false, inline = false, skills, onOpenSkill, navigate,
}: PluginDetailDialogProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const groupedUi = useOptionalGroupedUi()
  const actions = useOptionalStoreActions()
  const allPlugins = useOptionalPlugins() ?? []
  const nodes = useOptionalNodes() ?? []
  const models = useOptionalModels() ?? []
  const profiles = useOptionalProfiles() ?? []
  const configLoader = usePluginConfigLoader(open, plugin)
  const configSubmitRef = useRef<(() => void) | null>(null)
  useSearchFocusAnchor()

  const ops = usePluginDialogActions({ open, plugin, toggling, externalUpdating, actions, locale, t, onToggleEnabled, onPackageChanged, onRemoved })
  const diagnostics = usePluginDiagnostics(open, plugin, { actions, locale, t, onPackageChanged })
  const [configState, setConfigState] = useState<PluginEditState>('idle')
  const [panelStates, setPanelStates] = useState<Record<string, PluginEditState>>({})
  const settingsPanels = useMemo(() => pluginDrawerSettingsPanels(groupedUi, plugin).map(panel => ({
    ...panel,
    onEditStateChange: (state: PluginEditState) => setPanelStates(prev =>
      (prev[panel.spec.id] ?? 'idle') === state ? prev : { ...prev, [panel.spec.id]: state }),
  })), [groupedUi, plugin])
  const [pendingExit, setPendingExit] = useState<(() => void) | null>(null)
  useEffect(() => { setPendingExit(null) }, [plugin?.id, open])
  const busy = configState === 'busy' || settingsPanels.some(panel => panelStates[panel.spec.id] === 'busy')
  const panelDirty = settingsPanels.some(panel => panelStates[panel.spec.id] === 'dirty')
  const dirty = configState === 'dirty' || panelDirty ||
    (ops.editingSource && ops.sourceDraft !== plugin?.managed?.source.raw)
  const requestExit = (leave: () => void) => {
    if (busy) return
    if (dirty) setPendingExit(() => leave)
    else leave()
  }
  const togglePlugin = (target: PluginSummary) => {
    const toggle = () => void ops.handleToggle(target, !target.enabled)
    if (target.enabled && panelDirty) requestExit(toggle)
    else toggle()
  }
  const pluginScreens = pluginDrawerScreens(plugin, groupedUi)
  const primaryScreen = pluginScreens[0] ?? null
  const pluginTitle = pluginDrawerTitle(plugin, locale, t)
  const versionLabel = pluginDrawerVersionLabel(plugin)
  const activeConfig = configLoader.data
  const managed = plugin?.managed
  const updating = ops.pendingAction === 'update' || externalUpdating
  const removing = ops.pendingAction === 'remove'
  const installedAt = managed ? formatInstalledAt(managed.installedAt, locale) : ''
  const isExternalPlugin = plugin !== null && !plugin.id.startsWith('builtin:')
  const depAnalysis = plugin ? analyzePluginDependencies(plugin, allPlugins, locale) : null
  const exposure = plugin ? analyzePluginExposure(plugin, diagnostics.manifest, activeConfig) : null
  const readinessChecks = plugin && diagnostics.checkedAt !== null
    ? evaluatePluginReadinessChecks({ plugin, allPlugins, manifest: diagnostics.manifest, config: activeConfig, nodes, profiles, models, locale, t }) : null
  // Provider entries come from the (possibly cached) manifest; the live `plugin` summary gates them so a plugin
  // disabled while its drawer is open drops the link immediately and a re-enable in the same drawer restores it.
  const providerLinks = plugin !== null && isPluginSummaryActive(plugin) ? exposure?.providers ?? [] : []

  return (
    <>
      <ModalDialog size="lg"
        open={open} inline={inline} closeWatcher={false} onClose={() => requestExit(onClose)} closeDisabled={busy} title={pluginTitle}
        onSubmit={() => { if (!busy) configSubmitRef.current?.() }}
        titleExtra={
          <>
            {versionLabel && <Badge tone="neutral" mono title={t('common.version', { version: versionLabel })}>{versionLabel}</Badge>}
            {plugin?.dependencies && plugin.dependencies.length > 0 && (
              <Badge tone="neutral" icon="network" title={t('plugins.drawer.dependenciesTitle', { deps: plugin.dependencies.join(t('plugins.desc.listSeparator')) })}>
                {t('plugins.drawer.dependenciesCount', { count: plugin.dependencies.length })}
              </Badge>
            )}
          </>
        }
        meta={plugin?.id ? <MonoId value={plugin.id} /> : undefined}
        headerDetails={plugin ? <div className="plugin-dialog-desc">{getPluginDescription(plugin, locale, t)}</div> : undefined}
        aria-label={plugin ? t('plugins.drawer.ariaSelected', { name: resolveLocalizedText(plugin.name, locale) || plugin.id }) : t('plugins.drawer.titleFallback')}
        closeLabel={t('common.close')}
      >
        {!plugin ? <EmptyState>{t('plugins.drawer.noSelection')}</EmptyState> : (
          <>
            <Card variant="subtle">
              <Stack direction="horizontal" gap="md" align="center" justify="between" wrap>
                <Stack direction="horizontal" gap="sm" align="center" wrap className="plugin-dialog-status-wrap">
                  <span className="text-subtle">{t('plugins.drawer.currentStatus')}</span>
                  {isPluginFailed(plugin) ? <Badge tone="err" icon="alert-circle" title={t('plugins.drawer.errorBadgeTitle')}>{t('plugins.status.error')}</Badge>
                    : isPluginSummaryActive(plugin) ? <Badge tone="ok" icon="check">{t('status.enabled')}</Badge>
                    : <Badge tone="neutral">{t('status.disabled')}</Badge>}
                  {/* Model-provider plugins keep their status / quota surfaces in the Models provider drawer; link there instead of duplicating them. */}
                  {providerLinks.map((provider) => (
                    <Button key={provider.id} variant="inline" size="xs" icon="arrow-up-right" className="plugin-dialog-provider-link"
                      title={t('plugins.drawer.openProviderTitle', { name: provider.name || provider.id, id: provider.id })}
                      onClick={() => requestExit(() => (navigate ?? actions?.openTarget)?.({ kind: 'models', providerId: provider.id }))}>
                      {t('plugins.drawer.openProvider', { name: provider.name || provider.id })}
                    </Button>
                  ))}
                </Stack>
                <Stack direction="horizontal" gap="xs" align="center" justify="end" wrap className="plugin-dialog-screen-actions">
                  {primaryScreen && (
                    <PluginScreenActions
                      screen={primaryScreen} requestExit={requestExit}
                      title={pluginScreens.length > 1
                        ? t('plugins.drawer.openMainViewMultiTitle', { screenId: primaryScreen.screenId, count: pluginScreens.length })
                        : t('plugins.drawer.openMainViewTitle')}
                    />
                  )}
                  {plugin.required ? <Badge tone="neutral">{t('plugins.status.required')}</Badge> : (
                    <Button variant={plugin.enabled ? 'secondary' : 'primary'} size="sm" icon={plugin.enabled ? 'square' : 'play'} disabled={ops.actionBusy || busy} onClick={() => togglePlugin(plugin)}>
                      {t(plugin.enabled ? 'plugins.drawer.disablePlugin' : 'plugins.drawer.enablePlugin')}
                    </Button>
                  )}
                </Stack>
              </Stack>
            </Card>

            {plugin.error && (
              <Callout tone="err">
                <div className="plugin-diagnostic-body flex-col flex-1" role="alert">
                  <div className="plugin-diagnostic-title">{t('plugins.drawer.diagnosticTitle')}</div>
                  <div className="text-subtle">{t('plugins.drawer.diagnosticMetaPrefix', { stage: pluginErrorStageLabel(plugin.error.stage, t) })}<span className="mono">{plugin.error.code}</span></div>
                  <div className="selectable plugin-diagnostic-message text-sm">{plugin.error.message}</div>
                </div>
              </Callout>
            )}

            {ops.actionSuccess && <StatusCallout tone="ok" role="status">{ops.actionSuccess}</StatusCallout>}
            {ops.actionError && <StatusCallout tone="err" selectable>{ops.actionError}</StatusCallout>}

            {(configLoader.error || (activeConfig && Object.keys(activeConfig.schema.properties ?? {}).length > 0) || settingsPanels.length === 0) && (
              <Card variant="subtle" title={<SectionTitle icon="sliders" label={t('plugins.drawer.configuration')} />}>
                {configLoader.error && (
                  <StatusCallout tone="err" selectable onRetry={configLoader.reload} retryLabel={t('common.retry')} retryIcon="rotate-cw" retryDisabled={busy}>{configLoader.error}</StatusCallout>
                )}
                {activeConfig ? (
                  <PluginConfigForm key={plugin.id} pluginId={plugin.id} pluginName={pluginTitle} config={activeConfig} locale={locale} inline={inline}
                    submitRef={configSubmitRef} onSaved={configLoader.reload} onEditStateChange={setConfigState} />
                ) : configLoader.loading ? <LoadingState label={t('plugins.drawer.loadingConfig')} /> : !configLoader.error && <HelperText>{t('plugins.drawer.configUnavailable')}</HelperText>}
              </Card>
            )}

            {settingsPanels.map(({ spec, onEditStateChange }) => {
              const label = resolveLocalizedText(spec.label, locale) || spec.id
              const showTitle = settingsPanels.length > 1 || label !== pluginTitle
              return (
                <ScreenSection key={`${plugin.id}/${spec.id}`} data-search-anchor={`panel:${plugin.id}/${spec.id}`}
                  title={showTitle ? label : undefined} rule={showTitle} aria-label={label} onKeyDown={isolateSubmit}>
                  <PluginUiView pluginId={plugin.id} spec={spec} slotProps={{ onEditStateChange }} label={t('plugins.drawer.settingsPanelLabel', { id: spec.id })} />
                </ScreenSection>
              )
            })}

            {managed && (
              <Card variant="subtle" title={<SectionTitle icon="boxes" label={t('plugins.package.sectionTitle')} />} onKeyDown={isolateSubmit}>
                <KvGrid className="plugin-package-meta" items={[
                  {
                    key: t('plugins.package.sourceLabel'),
                    value: (
                      <Stack direction="vertical" gap="xs">
                        <Stack direction="horizontal" gap="xs" align="center" wrap className="plugin-package-source-row">
                          <Badge tone="neutral" mono data-source-kind={managed.source.kind}>{pluginSourceBadgeLabel(managed.source, t)}</Badge>
                          <span className="mono selectable plugin-package-source-text">{pluginSourceDisplayText(managed.source)}</span>
                          <Button variant="ghost" size="xs" disabled={busy || ops.actionBusy} onClick={() => ops.patch({ editingSource: !ops.editingSource, sourceDraft: ops.editingSource ? '' : managed.source.raw })}>
                            {t(ops.editingSource ? 'common.cancel' : 'plugins.package.changeSource')}
                          </Button>
                        </Stack>
                        {ops.editingSource && (
                          <Stack direction="vertical" gap="xs" className="plugin-package-source-editor">
                            <PluginSourceInput value={ops.sourceDraft} onChange={(sourceDraft) => ops.patch({ sourceDraft })} onSubmit={() => void ops.handleUpdatePackage()} disabled={busy || ops.actionBusy} placeholder={t('plugins.package.newSourcePlaceholder')} ariaLabel={t('plugins.package.changeSource')} t={t} />
                          </Stack>
                        )}
                      </Stack>
                    ),
                  },
                  ...(managed.installedVersion ? [{ key: t('plugins.package.installedVersionLabel'), value: <span className="mono tabular-nums">{managed.installedVersion}</span> }] : []),
                  ...(installedAt ? [{ key: t('plugins.package.installedAtLabel'), value: <span className="tabular-nums">{installedAt}</span> }] : []),
                ]} />
                <Stack direction="horizontal" gap="sm" align="center" wrap className="plugin-package-actions">
                  <Button size="sm" icon={<HelmxIcon name="refresh-cw" size={12} className={updating ? 'spin' : undefined} />}
                    disabled={busy || ops.actionBusy || (ops.editingSource && !isInstallSourceSubmittable(ops.sourceDraft))} onClick={() => void ops.handleUpdatePackage()}>
                    {t(updating ? 'plugins.package.updating' : 'plugins.package.updatePlugin')}
                  </Button>
                  <Button variant="danger" size="sm" icon="trash-2" disabled={busy || ops.actionBusy} onClick={() => ops.patch({ confirmRemoveOpen: true })}>
                    {t(removing ? 'plugins.package.uninstalling' : 'plugins.package.uninstallPlugin')}
                  </Button>
                </Stack>
                {ops.updateDoctorReport && <PluginDoctorChecks report={ops.updateDoctorReport} />}
              </Card>
            )}

            {!plugin.required && ops.inUseConfirm && ops.inUseConfirm.plugin.id === plugin.id && (
              <Callout tone="warn">
                <div className="plugin-inuse-body flex-col flex-1" role="alert">
                  <div className="plugin-diagnostic-title">{t('plugins.drawer.inUseTitle')}</div>
                  <div className="text-subtle">{t('plugins.drawer.inUseHint')}</div>
                  <ul className="plugin-inuse-list flex-col-xs text-sm">{ops.inUseConfirm.usages.map((u) => <li key={`${u.kind}/${u.id}`} title={`${u.kind}/${u.id}`}>{u.label}</li>)}</ul>
                  <Stack direction="horizontal" gap="sm" align="center" justify="end" className="plugin-inuse-actions">
                    <Button variant="ghost" size="sm" onClick={() => ops.patch({ inUseConfirm: null })}>{t('common.cancel')}</Button>
                    <Button variant="danger" size="sm" icon="square" disabled={busy || ops.actionBusy} onClick={() => void ops.handleForceDisable()}>{t('plugins.drawer.forceDisable')}</Button>
                  </Stack>
                </div>
              </Callout>
            )}

            {depAnalysis && (depAnalysis.dependencies.length > 0 || depAnalysis.dependents.length > 0) && (
              <Card variant="subtle" title={<SectionTitle icon="network" label={t('plugins.dependencies.sectionTitle')} />}>
                <Stack direction="vertical" gap="sm">
                  {depAnalysis.dependencies.length > 0 && (
                    <div className="plugin-capability-group flex-col">
                      <span className="plugin-capability-group-title text-xs font-medium mono">{t('plugins.dependencies.requiredLabel')}</span>
                      <div className="plugin-dep-list flex-col">
                        {depAnalysis.dependencies.map((dep) => (
                          <div key={dep.id} className="plugin-dep-row">
                            <Stack direction="horizontal" gap="xs" align="center" wrap>
                              <HelmxIcon name={dep.state === 'active' ? 'check' : dep.state === 'disabled' ? 'circle' : 'alert-circle'} size={12} />
                              <span className="text-sm">{dep.name}</span>
                              <span className="text-subtle mono text-xs">{dep.id}</span>
                              <Badge tone={dep.state === 'active' ? 'ok' : dep.state === 'disabled' ? 'neutral' : 'err'}>{t(`plugins.dependencies.state.${dep.state}`)}</Badge>
                            </Stack>
                            {dep.state !== 'missing' && actions && <Button size="xs" variant="ghost" icon="arrow-up-right" onClick={() => requestExit(() => actions.openTarget({ kind: 'plugins', pluginId: dep.id }))}>{t('plugins.dependencies.openPlugin')}</Button>}
                          </div>
                        ))}
                      </div>
                      {depAnalysis.hasBlockedDependency && <HelperText>{t('plugins.dependencies.blockedHint')}</HelperText>}
                    </div>
                  )}
                  {depAnalysis.dependents.length > 0 && (
                    <div className="plugin-capability-group flex-col">
                      <span className="plugin-capability-group-title text-xs font-medium mono">{t('plugins.dependencies.dependentsLabel')}</span>
                      <Stack direction="horizontal" gap="xs" align="center" wrap className="plugin-capability-tags">
                        {depAnalysis.dependents.map((item) => <Button key={item.id} variant="secondary" size="xs" icon="arrow-up-right" onClick={() => requestExit(() => actions?.openTarget({ kind: 'plugins', pluginId: item.id }))}><span>{item.name}</span></Button>)}
                      </Stack>
                    </div>
                  )}
                </Stack>
              </Card>
            )}

            <Card variant="subtle" title={<SectionTitle icon="check-circle" label={t('plugins.diagnostics.sectionTitle')} />}>
              <Stack direction="vertical" gap="sm">
                <Stack direction="horizontal" gap="xs" align="center" wrap>
                  <Button size="sm" variant="secondary" icon="play" disabled={diagnostics.testing} onClick={() => void diagnostics.runQuickTest()}>{t(diagnostics.testing ? 'plugins.diagnostics.runningQuickTest' : 'plugins.diagnostics.runQuickTest')}</Button>
                  {isExternalPlugin && <Button size="sm" variant="secondary" icon="rotate-cw" disabled={busy || diagnostics.reloading || toggling} onClick={() => void diagnostics.handleReloadPlugin()}>{t(diagnostics.reloading ? 'plugins.diagnostics.reloadingPlugin' : 'plugins.diagnostics.reloadPlugin')}</Button>}
                </Stack>
                <HelperText>{t(isExternalPlugin ? 'plugins.diagnostics.quickTestDesc' : 'plugins.diagnostics.builtinDoctorNote')}</HelperText>
                {diagnostics.testError && <StatusCallout tone="err" selectable>{diagnostics.testError}</StatusCallout>}
                {diagnostics.reloadSuccess && <StatusCallout tone="ok" role="status">{diagnostics.reloadSuccess}</StatusCallout>}
                {diagnostics.reloadError && <StatusCallout tone="err" selectable>{diagnostics.reloadError}</StatusCallout>}
                {readinessChecks && (
                  <div className="plugin-readiness-list flex-col">
                    {readinessChecks.map((check) => (
                      <div key={check.id} className="plugin-check-row" data-check-id={check.id} data-check-tone={check.tone}>
                        <span className={`plugin-check-mark tone-${check.tone}`}><HelmxIcon name={check.tone === 'ok' ? 'check' : check.tone === 'err' ? 'x' : 'alert-triangle'} size={12} /></span>
                        <div className="plugin-check-body"><div className="plugin-check-label">{check.label}</div><div className="text-subtle text-xs">{check.detail}</div></div>
                      </div>
                    ))}
                  </div>
                )}
                {diagnostics.doctorReport && <Stack direction="vertical" gap="xs"><div className="text-subtle text-xs">{t('plugins.diagnostics.packageDoctorTitle')}</div><PluginDoctorChecks report={diagnostics.doctorReport} /></Stack>}
              </Stack>
            </Card>

            {exposure && (
              <Card variant="subtle" title={<SectionTitle icon="shield" label={t('plugins.exposure.sectionTitle')} />}>
                <CollapsibleSettingsGroup persistKey="plugin-exposure-summary" title={t('plugins.exposure.runtimeNote')} defaultOpen={false} keepMounted>
                  <KvGrid className="plugin-exposure-grid" items={[
                    { key: t('plugins.exposure.scopeLabel'), value: <Badge tone={exposure.executionScope === 'builtin' ? 'neutral' : 'accent'}>{t(exposure.executionScope === 'builtin' ? 'plugins.exposure.scopeBuiltin' : exposure.executionScope === 'managed' ? 'plugins.exposure.scopeManaged' : 'plugins.exposure.scopeLocalExternal')}</Badge> },
                    { key: t('plugins.exposure.hooksLabel'), value: <Stack direction="horizontal" gap="xs" align="center" wrap>{exposure.hooks.length > 0 ? exposure.hooks.map((hook) => <Badge key={hook} tone={hook === 'input' ? 'accent' : 'neutral'} mono>{hook === 'input' ? t('plugins.exposure.inputHookBadge', { hook }) : hook}</Badge>) : <span className="text-subtle">{t('plugins.drawer.noHooks')}</span>}</Stack> },
                    {
                      key: t('plugins.exposure.routesLabel'),
                      value: exposure.publicRoutes.length + exposure.protectedRouteCount > 0 ? (
                        <Stack direction="vertical" gap="xs">
                          <span>{t('plugins.exposure.routesPublicAndProtected', { publicCount: exposure.publicRoutes.length, protectedCount: exposure.protectedRouteCount })}</span>
                          {exposure.publicRoutes.length > 0 && <Stack direction="horizontal" gap="xs" wrap>{exposure.publicRoutes.map((r) => <Badge key={`${r.method}:${r.path}`} tone="warn" mono>{`${r.method} ${r.path}`}</Badge>)}</Stack>}
                        </Stack>
                      ) : <span className="text-subtle">{t('plugins.exposure.routesNone')}</span>,
                    },
                    { key: t('plugins.exposure.actionsLabel'), value: exposure.mutatingActionCount !== undefined ? t('plugins.exposure.actionsManifest', { mutating: exposure.mutatingActionCount, idempotent: exposure.idempotentActionCount ?? 0, unsafeTools: exposure.unsafeToolCount ?? 0 }) : t('plugins.exposure.actionsSummaryOnly', { actions: plugin.actions.length, tools: plugin.tools.length }) },
                    { key: t('plugins.exposure.secretsLabel'), value: exposure.secretCount > 0 ? t('plugins.exposure.secretsConfigured', { configured: exposure.configuredSecretCount, total: exposure.secretCount }) : t('plugins.exposure.secretsNone') },
                    ...(exposure.services.length > 0 || exposure.providers.length > 0 ? [{ key: t('plugins.exposure.servicesLabel'), value: [...exposure.services, ...exposure.providers.map((p) => p.name)].join(', ') }] : []),
                  ]} />
                </CollapsibleSettingsGroup>
              </Card>
            )}

            <PluginCapabilitiesCard plugin={plugin} skills={skills} actions={actions}
              onOpenSkill={id => requestExit(() => onOpenSkill ? onOpenSkill(id) : actions?.openTarget({ kind: 'skills', skillId: id }))} />
          </>
        )}
      </ModalDialog>
      <DiscardChangesDialog open={open && pendingExit !== null} inline={inline} onCancel={() => setPendingExit(null)}
        onDiscard={() => { setPendingExit(null); if (!busy) pendingExit?.() }} />
      <ConfirmDialog
          open={ops.confirmRemoveOpen && Boolean(plugin?.managed)} inline={inline} contentClassName="plugin-remove-confirm"
          onOpenChange={(isOpen) => { if (!isOpen && !removing) ops.patch({ confirmRemoveOpen: false }) }}
          title={t('plugins.package.uninstallPlugin')}
          description={t('plugins.package.confirmUninstallBody', { name: (plugin ? resolveLocalizedText(plugin.name, locale) : '') || plugin?.id || '', id: plugin?.id ?? '' })}
          confirmText={t(removing ? 'plugins.package.uninstalling' : 'plugins.package.confirmUninstall')}
          cancelText={t('common.cancel')} danger pending={removing}
          onConfirm={() => void ops.handleRemovePackage()} onCancel={() => ops.patch({ confirmRemoveOpen: false })}
        />
    </>
  )
}
