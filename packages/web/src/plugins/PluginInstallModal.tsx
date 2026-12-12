import React, { useEffect, useRef, useState } from 'react'
import type { PluginDoctorReport } from '@helmx/protocol/browser'
import { Button, Field, ModalDialog, Stack, Switch } from '@helmx/ui'
import { StatusCallout } from '../centers/CenterPrimitives.js'
import { useOptionalWebLocale } from '../centers/center-hooks.js'
import { pluginsApi } from '../lib/api.js'
import { extractDoctorReport, isInstallSourceSubmittable, pluginPackageErrorText } from './plugin-package-model.js'
import { PluginDoctorChecks, PluginSourceInput } from './PluginDoctorChecks.js'

export interface PluginInstallModalProps {
  open: boolean
  onClose: () => void
  onInstalled: (pluginId: string, enableError?: { code: string; message: string }) => void
  inline?: boolean
}

export function PluginInstallModal({
  open, onClose, onInstalled, inline = false,
}: PluginInstallModalProps): React.JSX.Element {
  const { t } = useOptionalWebLocale()
  const [source, setSource] = useState('')
  const [enableAfterInstall, setEnableAfterInstall] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [doctorReport, setDoctorReport] = useState<PluginDoctorReport | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const sourceInputRef = useRef<HTMLInputElement | null>(null)

  const trimmed = source.trim()
  const submittable = !installing && trimmed !== '' && isInstallSourceSubmittable(trimmed)

  // Reset draft and prior diagnostics on open; install drafts are transient and never persisted to URL/hash.
  useEffect(() => {
    if (!open) return
    setSource('')
    setEnableAfterInstall(false)
    setInstalling(false)
    setDoctorReport(null)
    setErrorText(null)
    if (inline) sourceInputRef.current?.focus({ preventScroll: true })
  }, [open, inline])

  const handleInstall = async () => {
    if (!submittable) return
    setInstalling(true)
    setErrorText(null)
    setDoctorReport(null)
    try {
      const result = await pluginsApi.install(trimmed, enableAfterInstall)
      onInstalled(result.summary.id, result.enableError)
      onClose()
    } catch (err) {
      setErrorText(pluginPackageErrorText(err, t('plugins.package.action.install'), t))
      const report = extractDoctorReport(err)
      if (report) setDoctorReport(report)
    } finally {
      setInstalling(false)
    }
  }

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      size="md"
      icon="download"
      title={t('plugins.installPlugin')}
      description={t('plugins.install.description')}
      closeDisabled={installing}
      closeLabel={t('common.close')}
      inline={inline}
      className="plugin-install-modal"
      onOpenAutoFocus={(event) => { event.preventDefault(); sourceInputRef.current?.focus({ preventScroll: true }) }}
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={installing} onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            size="sm"
            icon="download"
            pending={installing}
            disabled={!submittable}
            onClick={() => void handleInstall()}
          >
            {t(installing ? 'plugins.install.installing' : 'plugins.install.submit')}
          </Button>
        </>
      }
    >
      <Stack direction="vertical" gap="md">
        <Field label={t('plugins.install.sourceLabel')} htmlFor="plugin-install-source">
          <PluginSourceInput
            inputRef={sourceInputRef}
            value={source}
            onChange={setSource}
            onSubmit={() => void handleInstall()}
            disabled={installing}
            placeholder="npm:pkg@1.0.0 / git:repo@ref / https://…git / /abs/path"
            t={t}
          />
        </Field>
        <Field label={t('plugins.install.enableAfterInstall')} htmlFor={false}>
          <Switch
            checked={enableAfterInstall}
            onChange={setEnableAfterInstall}
            disabled={installing}
            label={t(enableAfterInstall ? 'plugins.install.enableNow' : 'plugins.install.keepDisabled')}
          />
        </Field>
        <StatusCallout tone="warn" role="note" textClassName="plugin-install-security">
          {t('plugins.install.securityWarning')}
        </StatusCallout>
        {errorText && <StatusCallout tone="err" selectable>{errorText}</StatusCallout>}
        {doctorReport && <PluginDoctorChecks report={doctorReport} />}
      </Stack>
    </ModalDialog>
  )
}
