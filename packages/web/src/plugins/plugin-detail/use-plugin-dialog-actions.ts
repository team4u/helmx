import { useCallback, useEffect, useState } from 'react'
import {
  isPluginSummaryActive, resolveLocalizedText, type HelmxLocale, type PluginDoctorReport, type PluginManifestProjection, type PluginSummary,
} from '@helmx/protocol/browser'
import { notify, useAsyncOps } from '../../centers/center-hooks.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { ApiClientError, coreRpc, pluginsApi, type PluginConfigResponse } from '../../lib/api.js'
import { errorText } from '../../lib/error-text.js'
import type { HelmxStoreActions } from '../../lib/helmx-store.js'
import { extractPluginUsages, type PluginUsageItem } from '../plugin-card-model.js'
import {
  extractDoctorReport, formatUpdateResultDetail, isInstallSourceSubmittable, pluginPackageErrorText,
} from '../plugin-package-model.js'

export type PluginPackageOp = 'idle' | 'updating' | 'removing'
export interface PluginInUseConfirm { plugin: PluginSummary; usages: PluginUsageItem[] }

export function usePluginConfigLoader(open: boolean, pluginId: string | undefined) {
  const [state, setState] = useState<{ config: (PluginConfigResponse & { pluginId: string }) | null; loading: boolean; error: string | null }>({
    config: null, loading: false, error: null,
  })
  const ops = useAsyncOps<'load'>()

  const reload = useCallback(async (id: string) => {
    const isCurrent = ops.begin('load')
    setState((p) => ({ ...p, loading: true, error: null }))
    try {
      const result = await pluginsApi.getConfig(id)
      if (isCurrent()) setState({ config: { ...result, pluginId: id }, loading: false, error: null })
    } catch (err) {
      if (isCurrent()) setState((prev) => ({ config: prev.config?.pluginId === id ? prev.config : null, loading: false, error: errorText(err) }))
    }
  }, [ops])

  useEffect(() => {
    ops.invalidate('load')
    if (open && pluginId) { setState({ config: null, loading: true, error: null }); void reload(pluginId) }
    else setState({ config: null, loading: false, error: null })
  }, [open, pluginId, reload, ops])

  return { ...state, reload }
}

interface DialogActionsState {
  actionError: string | null; packageOp: PluginPackageOp; editingSource: boolean; sourceDraft: string
  updateDoctorReport: PluginDoctorReport | null; confirmRemoveOpen: boolean; inUseConfirm: PluginInUseConfirm | null
}
const INITIAL_ACTIONS: DialogActionsState = {
  actionError: null, packageOp: 'idle', editingSource: false, sourceDraft: '',
  updateDoctorReport: null, confirmRemoveOpen: false, inUseConfirm: null,
}

export interface PluginDialogActionsOptions {
  open: boolean; plugin: PluginSummary | null; toggling: boolean; externalUpdating: boolean
  actions: HelmxStoreActions | null; locale: HelmxLocale; t: WebMessageTranslator
  onToggleEnabled: (plugin: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => Promise<void>
  onPackageChanged?: () => void; onRemoved?: () => void
}

export function usePluginDialogActions({
  open, plugin, toggling, externalUpdating, actions, locale, t, onToggleEnabled, onPackageChanged, onRemoved,
}: PluginDialogActionsOptions) {
  const [state, setState] = useState<DialogActionsState>(INITIAL_ACTIONS)
  const ops = useAsyncOps<'action'>()
  const patch = (p: Partial<DialogActionsState>) => setState((prev) => ({ ...prev, ...p }))

  useEffect(() => { ops.invalidate('action'); setState(INITIAL_ACTIONS) }, [open, plugin?.id, ops])

  const handleToggle = async (target: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => {
    if (toggling) return
    const isCurrent = ops.begin('action')
    patch({ actionError: null, inUseConfirm: null })
    try {
      await onToggleEnabled(target, targetEnabled, options)
    } catch (err) {
      if (!isCurrent()) return
      if (err instanceof ApiClientError && err.status === 409 && err.code === 'plugin_in_use') {
        const usages = extractPluginUsages(err.details)
        patch(usages.length > 0 ? { inUseConfirm: { plugin: target, usages } } : { actionError: t('plugins.drawer.disableInUseError') })
      } else if (err instanceof ApiClientError && err.status === 409) {
        patch({ actionError: t('plugins.drawer.disableLiveTasksError', { code: err.code }) })
      } else {
        patch({ actionError: errorText(err) })
      }
    }
  }

  const handleUpdatePackage = async () => {
    if (!plugin?.managed || state.packageOp !== 'idle' || externalUpdating) return
    const nextSource = state.editingSource ? state.sourceDraft.trim() : undefined
    if (state.editingSource && (!nextSource || !isInstallSourceSubmittable(nextSource))) return
    const target = plugin
    const isCurrent = ops.begin('action')
    patch({ packageOp: 'updating', actionError: null, updateDoctorReport: null })
    try {
      const result = nextSource !== undefined ? await pluginsApi.update(target.id, { source: nextSource }) : await pluginsApi.update(target.id)
      notify(actions?.pushNotice, 'info', t('plugins.package.updateNoticeTitle'), t('plugins.package.updateNoticeBody', {
        name: resolveLocalizedText(target.name, locale) || target.id, detail: formatUpdateResultDetail(result, t),
      }))
      if (isCurrent()) patch({ editingSource: false, sourceDraft: '' })
      onPackageChanged?.()
    } catch (err) {
      if (isCurrent()) patch({ actionError: pluginPackageErrorText(err, t('plugins.package.action.update'), t), updateDoctorReport: extractDoctorReport(err) })
    } finally {
      if (isCurrent()) patch({ packageOp: 'idle' })
    }
  }

  const handleRemovePackage = async () => {
    if (!plugin?.managed || state.packageOp !== 'idle') return
    const target = plugin
    const isCurrent = ops.begin('action')
    patch({ packageOp: 'removing', actionError: null })
    try {
      await pluginsApi.remove(target.id)
      notify(actions?.pushNotice, 'info', t('plugins.package.removeNoticeTitle'), t('plugins.package.removeNoticeBody', {
        name: resolveLocalizedText(target.name, locale) || target.id, id: target.id,
      }))
      if (isCurrent()) { patch({ confirmRemoveOpen: false }); onRemoved?.() }
      onPackageChanged?.()
    } catch (err) {
      if (isCurrent()) patch({ actionError: pluginPackageErrorText(err, t('plugins.package.action.uninstall'), t), confirmRemoveOpen: false })
    } finally {
      if (isCurrent()) patch({ packageOp: 'idle' })
    }
  }

  const handleForceDisable = async () => {
    const pending = state.inUseConfirm
    if (!pending) return
    patch({ inUseConfirm: null })
    await handleToggle(pending.plugin, false, { force: true })
  }

  return { ...state, patch, handleToggle, handleUpdatePackage, handleRemovePackage, handleForceDisable }
}

export interface PluginDiagnosticsState {
  manifest: PluginManifestProjection | null; checkedAt: number | null; testing: boolean; reloading: boolean
  doctorReport: PluginDoctorReport | null; testError: string | null; reloadError: string | null
}
const INITIAL_DIAGNOSTICS: PluginDiagnosticsState = {
  manifest: null, checkedAt: null, testing: false, reloading: false, doctorReport: null, testError: null, reloadError: null,
}

export function usePluginDiagnostics(
  open: boolean,
  plugin: PluginSummary | null,
  { actions, locale, t, onPackageChanged }: { actions: HelmxStoreActions | null; locale: HelmxLocale; t: WebMessageTranslator; onPackageChanged?: () => void },
) {
  const [diag, setDiag] = useState<PluginDiagnosticsState>(INITIAL_DIAGNOSTICS)
  const ops = useAsyncOps<'manifest' | 'test' | 'reload'>()
  const pluginId = plugin?.id
  // The kernel manifest projects current registrations (actions / routes / providers / client modules) only while the
  // plugin is active, so it is re-read whenever the live active state flips: a plugin that was disabled when the
  // drawer opened shows its providers right after being enabled in the same drawer, and an in-flight response from
  // the previous state is dropped (`invalidate` + per-op `begin`).
  const active = plugin !== null && isPluginSummaryActive(plugin)

  // Every writer of the displayed manifest goes through this single `manifest` op sequence (drawer open, active-state
  // flip, reload, quick test), so a slower reader can never write an older projection over a newer one.
  const loadManifest = useCallback((): Promise<{ error: string | null }> => {
    if (!pluginId) return Promise.resolve({ error: null })
    const isCurrent = ops.begin('manifest')
    return coreRpc.call('plugins.manifest', { id: pluginId })
      .then((manifest) => {
        if (isCurrent()) setDiag((p) => ({ ...p, manifest }))
        return { error: null }
      })
      .catch((err) => ({ error: errorText(err) }))
  }, [pluginId, ops])

  useEffect(() => {
    ops.invalidate()
    setDiag(INITIAL_DIAGNOSTICS)
    if (!open || !pluginId) return
    void loadManifest()
  }, [open, pluginId, active, ops, loadManifest])

  const runQuickTest = async () => {
    if (!plugin || diag.testing) return
    const isCurrent = ops.begin('test')
    const targetId = plugin.id
    setDiag((p) => ({ ...p, testing: true, testError: null, doctorReport: null }))
    // The quick test refreshes the display manifest through the shared sequence and commits only its own diagnostics;
    // a reload landing while `plugins.doctor` is in flight therefore keeps the newer projection.
    const manifestRead = loadManifest()
    const { error: manifestFailure } = await manifestRead
    if (!isCurrent()) return
    let doctorReport: PluginDoctorReport | null = null
    let doctorFailure: string | null = null
    if (!targetId.startsWith('builtin:')) {
      try {
        doctorReport = await coreRpc.call('plugins.doctor', { id: targetId })
      } catch (err) {
        if (err instanceof ApiClientError && err.code === 'plugin_doctor_failed') doctorReport = extractDoctorReport(err)
        if (doctorReport === null) doctorFailure = errorText(err)
      }
    }
    if (isCurrent()) setDiag((p) => ({ ...p, checkedAt: Date.now(), testing: false, doctorReport, testError: doctorFailure ?? manifestFailure }))
  }

  const handleReloadPlugin = async () => {
    if (!plugin || plugin.id.startsWith('builtin:') || diag.reloading) return
    const isCurrent = ops.begin('reload')
    const target = plugin
    setDiag((p) => ({ ...p, reloading: true, reloadError: null }))
    try {
      const result = await coreRpc.call('plugins.reload', { id: target.id })
      if (!isCurrent()) return
      setDiag((p) => ({ ...p, reloading: false }))
      // A reload may change the plugin's registrations while its summary stays active: re-read the manifest projection.
      void loadManifest()
      notify(actions?.pushNotice, 'info', t('plugins.diagnostics.reloadNoticeTitle'), t('plugins.diagnostics.reloadNoticeBody', {
        name: resolveLocalizedText(target.name, locale) || target.id,
        status: result.summary.status ?? (result.summary.enabled ? 'loaded' : 'disabled'),
      }))
      onPackageChanged?.()
    } catch (err) {
      if (isCurrent()) setDiag((p) => ({ ...p, reloading: false, reloadError: errorText(err) }))
    }
  }

  return { ...diag, runQuickTest, handleReloadPlugin }
}
