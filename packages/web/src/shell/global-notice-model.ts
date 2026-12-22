import type { HelmxIconName } from '@helmx/ui'

export interface GlobalNotice {
  kind: 'offline' | 'reconnecting' | 'version' | 'hub-ready' | 'hub-switching' | 'hub-switched' | 'hub-upgraded' | 'hub-busy' | 'hub-error'
  icon: HelmxIconName
  tone?: 'ok' | 'warn' | 'err'
  busy?: boolean
  message: string
  detail?: string | undefined
  action?: { label: string; run: () => void; pending?: boolean } | undefined
  dismiss?: { label: string; run: () => void } | undefined
}
