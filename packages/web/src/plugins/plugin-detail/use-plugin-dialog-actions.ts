import { useCallback, useEffect, useRef, useState } from 'react'
import {
  isPluginSummaryActive, resolveLocalizedText, type HelmxLocale, type PluginDoctorReport, type PluginManifestProjection, type PluginSummary,
} from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { notify, useAsyncOps } from '../../centers/center-hooks.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { ApiClientError, coreRpc, pluginsApi, type PluginConfigResponse } from '../../lib/api.js'
import { errorText } from '../../lib/error-text.js'
import type { HelmxStoreActions } from '../../lib/helmx-store.js'
import { extractPluginUsages, type PluginUsageItem } from '../plugin-card-model.js'
import {
  extractDoctorReport, formatUpdateResultDetail, isInstallSourceSubmittable, isPluginConflict, pluginPackageErrorText, pluginToggleErrorText,
} from '../plugin-package-model.js'

type PluginDialogAction = 'toggle' | 'update' | 'remove'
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
  actionError: { text: string; enableRequest?: ApiClientError } | null; editingSource: boolean; sourceDraft: string
  actionSuccess: string | null; updateDoctorReport: PluginDoctorReport | null; confirmRemoveOpen: boolean; inUseConfirm: PluginInUseConfirm | null
}
const INITIAL_ACTIONS: DialogActionsState = {
  actionError: null, actionSuccess: null, editingSource: false, sourceDraft: '',
  updateDoctorReport: null, confirmRemoveOpen: false, inUseConfirm: null,
}

export interface PluginDialogActionsOptions {
  open: boolean; plugin: PluginSummary | null; toggling: boolean; externalUpdating: boolean
  actions: HelmxStoreActions | null; locale: HelmxLocale; t: WebMessageTranslator
  onToggleEnabled: (plugin: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => Promise<void>
  onPackageChanged?: () => void; onRemoved?: () => void
}

/** The ref blocks same-tick repeats. The snapshot drives rendering through selection changes. */
export function usePendingPluginActions<K extends string>(isMounted: () => boolean) {
  const running = useRef(new Map<string, K>())
  const [pending, setPending] = useState<ReadonlyMap<string, K>>(() => new Map())
  const run = async (id: string, action: K, task: () => Promise<unknown>) => {
    if (running.current.has(id)) return
    running.current.set(id, action)
    setPending(new Map(running.current))
    try {
      await task()
    } finally {
      running.current.delete(id)
      if (isMounted()) setPending(new Map(running.current))
    }
  }
  return { pending, run, isBusy: () => running.current.size > 0 }
}

export function usePluginDialogActions({
  open, plugin, toggling, externalUpdating, actions, locale, t, onToggleEnabled, onPackageChanged, onRemoved,
}: PluginDialogActionsOptions) {
  const [state, setState] = useState<DialogActionsState>(INITIAL_ACTIONS)
  const ops = useAsyncOps<'action'>()
  const { pending: pendingActions, run } = usePendingPluginActions<PluginDialogAction>(ops.isMounted)
  const pendingAction = plugin ? pendingActions.get(plugin.id) : undefined
  const actionBusy = pendingAction !== undefined || toggling || externalUpdating
  const patch = (p: Partial<DialogActionsState>) => setState((prev) => ({ ...prev, ...p }))

  useIsomorphicLayoutEffect(() => () => ops.invalidate('action'), [open, plugin?.id, ops])
  useEffect(() => { setState(INITIAL_ACTIONS) }, [open, plugin?.id])

  const { actionError } = state
  const enableRequest = actionError?.enableRequest
  const diagnostic = plugin?.error
  // The kernel publishes the underlying exception, and wraps non-Helmx errors for the RPC response.
  const hasMatchingDiagnostic = plugin !== null && enableRequest !== undefined && diagnostic?.stage === 'enable' && (
    (diagnostic.code === enableRequest.code && diagnostic.message === enableRequest.message) ||
    (diagnostic.code === 'plugin_execution_failed' && enableRequest.code === 'plugin_enable_failed' &&
      enableRequest.message === `Failed to enable plugin ${plugin.id}: ${diagnostic.message}`)
  )
  useEffect(() => {
    if (hasMatchingDiagnostic) setState((prev) => prev.actionError === actionError ? { ...prev, actionError: null } : prev)
  }, [actionError, hasMatchingDiagnostic])

  const runAction = async (id: string, action: PluginDialogAction, task: (isCurrent: () => boolean) => Promise<void>) => {
    if (!open || plugin?.id !== id || toggling || externalUpdating) return
    await run(id, action, () => task(ops.begin('action')))
  }

  const handleToggle = (target: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => runAction(target.id, 'toggle', async (isCurrent) => {
    const enabled = targetEnabled ?? !target.enabled
    const name = resolveLocalizedText(target.name, locale) || target.id
    patch({ actionError: null, actionSuccess: null, inUseConfirm: null })
    try {
      await onToggleEnabled(target, enabled, options)
      const message = t(enabled ? 'plugins.notice.enabled' : 'plugins.notice.disabled', { name })
      if (isCurrent()) patch({ actionSuccess: message })
      else notify(actions?.pushNotice, 'success', message)
    } catch (err) {
      if (!isCurrent()) {
        notify(actions?.pushNotice, 'error', t(enabled ? 'plugins.notice.enableFailed' : 'plugins.notice.disableFailed', { name }), pluginToggleErrorText(err, t))
        return
      }
      if (!enabled && !options?.force && isPluginConflict(err, 'plugin_in_use')) {
        const usages = extractPluginUsages(err.details)
        if (usages.length > 0) {
          patch({ inUseConfirm: { plugin: target, usages } })
          return
        }
      }
      patch({ actionError: { text: pluginToggleErrorText(err, t), ...(enabled && err instanceof ApiClientError ? { enableRequest: err } : {}) } })
    }
  })

  const handleUpdatePackage = async () => {
    if (!plugin?.managed) return
    const nextSource = state.editingSource ? state.sourceDraft.trim() : undefined
    if (state.editingSource && (!nextSource || !isInstallSourceSubmittable(nextSource))) return
    const target = plugin
    await runAction(target.id, 'update', async (isCurrent) => {
      const name = resolveLocalizedText(target.name, locale) || target.id
      patch({ actionError: null, actionSuccess: null, updateDoctorReport: null })
      try {
        const result = nextSource !== undefined ? await pluginsApi.update(target.id, { source: nextSource }) : await pluginsApi.update(target.id)
        const message = t('plugins.package.updateNotice', { name, detail: formatUpdateResultDetail(result, t) })
        if (isCurrent()) patch({ editingSource: false, sourceDraft: '', actionSuccess: message })
        else notify(actions?.pushNotice, 'success', message)
        onPackageChanged?.()
      } catch (err) {
        const text = pluginPackageErrorText(err, t('plugins.package.action.update'), t)
        if (isCurrent()) patch({ actionError: { text }, updateDoctorReport: extractDoctorReport(err) })
        else notify(actions?.pushNotice, 'error', t('plugins.package.updateFailedNotice', { name }), text)
      }
    })
  }

  const handleRemovePackage = async () => {
    if (!plugin?.managed) return
    const target = plugin
    await runAction(target.id, 'remove', async (isCurrent) => {
      patch({ actionError: null, actionSuccess: null })
      try {
        await pluginsApi.remove(target.id)
        notify(actions?.pushNotice, 'success', t('plugins.package.removeNotice', { name: resolveLocalizedText(target.name, locale) || target.id }))
        if (isCurrent()) { patch({ confirmRemoveOpen: false }); onRemoved?.() }
        onPackageChanged?.()
      } catch (err) {
        if (isCurrent()) patch({ actionError: { text: pluginPackageErrorText(err, t('plugins.package.action.uninstall'), t) }, confirmRemoveOpen: false })
      }
    })
  }

  const handleForceDisable = async () => {
    const pending = state.inUseConfirm
    if (!pending) return
    await handleToggle(pending.plugin, false, { force: true })
  }

  return { ...state, actionError: hasMatchingDiagnostic ? null : actionError?.text, pendingAction, actionBusy, patch, handleToggle, handleUpdatePackage, handleRemovePackage, handleForceDisable }
}

export interface PluginDiagnosticsState {
  manifest: PluginManifestProjection | null; checkedAt: number | null; testing: boolean; reloading: boolean
  doctorReport: PluginDoctorReport | null; testError: string | null; reloadError: string | null; reloadSuccess: string | null
}
const INITIAL_DIAGNOSTICS: PluginDiagnosticsState = {
  manifest: null, checkedAt: null, testing: false, reloading: false, doctorReport: null, testError: null, reloadError: null, reloadSuccess: null,
}

export function usePluginDiagnostics(
  open: boolean,
  plugin: PluginSummary | null,
  { actions, locale, t, onPackageChanged }: { actions: HelmxStoreActions | null; locale: HelmxLocale; t: WebMessageTranslator; onPackageChanged?: () => void },
) {
  const [diag, setDiag] = useState<PluginDiagnosticsState>(INITIAL_DIAGNOSTICS)
  const ops = useAsyncOps<'manifest' | 'test' | 'reload'>()
  const pluginId = plugin?.id
  useIsomorphicLayoutEffect(() => () => ops.invalidate(), [open, pluginId, ops])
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
    const name = resolveLocalizedText(plugin.name, locale) || plugin.id
    const id = plugin.id
    setDiag((p) => ({ ...p, reloading: true, reloadError: null, reloadSuccess: null }))
    try {
      const result = await coreRpc.call('plugins.reload', { id })
      const reloadSuccess = t('plugins.diagnostics.reloadNotice', {
        name, status: result.summary.status ?? (result.summary.enabled ? 'loaded' : 'disabled'),
      })
      if (isCurrent()) {
        setDiag((p) => ({ ...p, reloading: false, reloadSuccess }))
        // A reload can change registrations before the live summary changes.
        void loadManifest()
      } else {
        notify(actions?.pushNotice, 'success', reloadSuccess)
      }
      onPackageChanged?.()
    } catch (err) {
      const reloadError = errorText(err)
      if (isCurrent()) setDiag((p) => ({ ...p, reloading: false, reloadError }))
      else notify(actions?.pushNotice, 'error', t('plugins.diagnostics.reloadFailedNotice', { name }), reloadError)
    }
  }

  return { ...diag, runQuickTest, handleReloadPlugin }
}
