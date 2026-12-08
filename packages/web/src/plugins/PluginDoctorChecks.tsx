import React from 'react'
import type { PluginDoctorReport } from '@helmx/protocol/browser'
import { HelmxIcon, Stack } from '@helmx/ui'
import { buildDoctorCheckItems } from './plugin-package-model.js'

export interface PluginDoctorChecksProps {
  report: PluginDoctorReport
}

/**
 * Render structured doctor preflight check items (shared by install modal and update drawer).
 */
export function PluginDoctorChecks({ report }: PluginDoctorChecksProps): React.JSX.Element {
  const items = buildDoctorCheckItems(report)
  return (
    <Stack direction="vertical" gap="sm" className="plugin-install-doctor" data-doctor-ok={report.ok}>
      {items.map((item) => (
        <div
          key={item.id}
          className={`plugin-doctor-check flex-row-md items-start${item.ok ? '' : ' is-failed'}`}
        >
          <span className="plugin-doctor-check-mark shrink-0">
            {item.ok ? <HelmxIcon name="check" size={11} /> : <HelmxIcon name="x" size={11} />}
          </span>
          <span className="plugin-doctor-check-body flex-col">
            <span className="plugin-doctor-check-label text-sm">{item.label}</span>
            {!item.ok && (
              <span className="plugin-doctor-check-error text-xs text-err mono selectable">
                {item.errorText}
              </span>
            )}
          </span>
        </div>
      ))}
    </Stack>
  )
}
