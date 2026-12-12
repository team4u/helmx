import { useCallback, useEffect, useState } from 'react'
import { resolveLocalizedText, type HelmxLocale, type PluginDoctorReport, type PluginSummary } from '@helmx/protocol/browser'
import { notify, useAsyncOps } from '../../centers/center-hooks.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { ApiClientError, pluginsApi, type PluginConfigResponse } from '../../lib/api.js'
import { errorText } from '../../lib/error-text.js'
import type { HelmxStoreActions } from '../../lib/helmx-store.js'
import { extractPluginUsages, type PluginUsageItem } from '../plugin-card-model.js'
import {
  extractDoctorReport, formatUpdateResultDetail, isInstallSourceSubmittable, pluginPackageErrorText,
} from '../plugin-package-model.js'

export type PluginPackageOp = 'idle' | 'updating' | 'removing'
export interface PluginInUseConfirm { plugin: PluginSummary; usages: PluginUsageItem[] }

export function usePluginConfigLoader(open: boolean, pluginId: string | undefined) {
  const [state, setState] = useState<{
    config: (PluginConfigResponse & { pluginId: string }) | null
    loading: boolean
    error: string | null
  }>({ config: null, loading: false, error: null })
  const ops = useAsyncOps<'load'>()

  const reload = useCallback(async (id: string) => {
    const isCurrent = ops.begin('load')
    setState((prev) => ({ ...prev, loading: true, error: null }))
    try {
      const result = await pluginsApi.getConfig(id)
      if (isCurrent()) setState({ config: { ...result, pluginId: id }, loading: false, error: null })
    } catch (err) {
      if (isCurrent()) setState({ config: null, loading: false, error: errorText(err) })
    }
  }, [ops])

  useEffect(() => {
    ops.invalidate('load')
    if (open && pluginId) { setState({ config: null, loading: true, error: null }); void reload(pluginId) }
    else setState({ config: null, loading: false, error: null })
  }, [open, pluginId, reload, ops])

  return { ...state, reload }
}

interface DrawerActionsState {
  actionError: string | null
  packageOp: PluginPackageOp
  editingSource: boolean
  sourceDraft: string
  updateDoctorReport: PluginDoctorReport | null
  confirmRemoveOpen: boolean
  inUseConfirm: PluginInUseConfirm | null
}
const INITIAL_ACTIONS: DrawerActionsState = {
  actionError: null, packageOp: 'idle', editingSource: false, sourceDraft: '',
  updateDoctorReport: null, confirmRemoveOpen: false, inUseConfirm: null,
}

export interface PluginDrawerActionsOptions {
  open: boolean; plugin: PluginSummary | null; toggling: boolean; externalUpdating: boolean
  actions: HelmxStoreActions | null; locale: HelmxLocale; t: WebMessageTranslator
  onToggleEnabled: (plugin: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => Promise<void>
  onPackageChanged?: () => void; onRemoved?: () => void
}

export function usePluginDrawerActions({
  open, plugin, toggling, externalUpdating, actions, locale, t, onToggleEnabled, onPackageChanged, onRemoved,
}: PluginDrawerActionsOptions) {
  const [state, setState] = useState<DrawerActionsState>(INITIAL_ACTIONS)
  const ops = useAsyncOps<'action'>()
  const patch = (p: Partial<DrawerActionsState>) => setState((prev) => ({ ...prev, ...p }))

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
        patch(
          usages.length > 0
            ? { inUseConfirm: { plugin: target, usages } }
            : { actionError: t('plugins.drawer.disableInUseError') },
        )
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
      const result =
        nextSource !== undefined
          ? await pluginsApi.update(target.id, { source: nextSource })
          : await pluginsApi.update(target.id)
      notify(
        actions?.pushNotice,
        'info',
        t('plugins.package.updateNoticeTitle'),
        t('plugins.package.updateNoticeBody', {
          name: resolveLocalizedText(target.name, locale) || target.id,
          detail: formatUpdateResultDetail(result, t),
        }),
      )
      if (isCurrent()) patch({ editingSource: false, sourceDraft: '' })
      onPackageChanged?.()
    } catch (err) {
      if (isCurrent()) {
        patch({
          actionError: pluginPackageErrorText(err, t('plugins.package.action.update'), t),
          updateDoctorReport: extractDoctorReport(err),
        })
      }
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
      notify(
        actions?.pushNotice,
        'info',
        t('plugins.package.removeNoticeTitle'),
        t('plugins.package.removeNoticeBody', {
          name: resolveLocalizedText(target.name, locale) || target.id,
          id: target.id,
        }),
      )
      if (isCurrent()) {
        patch({ confirmRemoveOpen: false })
        onRemoved?.()
      }
      onPackageChanged?.()
    } catch (err) {
      if (isCurrent()) {
        patch({
          actionError: pluginPackageErrorText(err, t('plugins.package.action.uninstall'), t),
          confirmRemoveOpen: false,
        })
      }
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

  return {
    ...state,
    patch,
    handleToggle,
    handleUpdatePackage,
    handleRemovePackage,
    handleForceDisable,
  }
}
