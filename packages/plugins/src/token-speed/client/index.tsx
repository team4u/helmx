/** builtin:token-speed composer status badge (Fast Refresh compliant). */
import type { ReactNode } from 'react'
import type { ComposerScopeProps } from '@helmx/protocol/browser'
import { usePluginLocale, usePluginSessionDoc } from '@helmx/plugin-client'
import type { TokenSpeedStatus } from '../contracts.js'
import { tokenSpeedLabelOf } from './label.ts'
import './index.css'

export function TokenSpeedStatusBadge(_props: ComposerScopeProps): ReactNode {
  const status = usePluginSessionDoc<TokenSpeedStatus | null>('speed')
  const locale = usePluginLocale()
  if (!status) return null
  const label = tokenSpeedLabelOf(status, locale)
  return <span className="token-speed-status mono tabular-nums" title={label.title}>{label.text}</span>
}
