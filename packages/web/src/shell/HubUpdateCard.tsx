import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Card, HelmxIcon, Stack, useWindowHeader } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ApiClientError, coreRpc } from '../lib/api.js'
import { DEFAULT_HUB_STATUS_POLL_MS, fetchHubUpdateStatusOnce, publishHubUpdateStatus, useHubUpdateStatusPoll } from './hub-update-status.js'
import { useVersionBanner } from './version-banner-bus.js'

type Phase = 'idle' | 'switching' | 'switched' | 'error'

export interface HubUpdateCardProps { pollMs?: number; switchPollMs?: number; switchTimeoutMs?: number }

export function HubUpdateCard({ pollMs = DEFAULT_HUB_STATUS_POLL_MS, switchPollMs = 2_000, switchTimeoutMs = 180_000 }: HubUpdateCardProps): ReactNode | null {
  const headerRef = useWindowHeader<HTMLElement>()
  const { t } = useWebLocale()
  const versionBanner = useVersionBanner()
  const [status, setStatus] = useHubUpdateStatusPoll(pollMs)
  const [phase, setPhase] = useState<Phase>('idle')
  const [phaseDetail, setPhaseDetail] = useState<string | null>(null)
  const [busyCounts, setBusyCounts] = useState<string | null>(null)
  const [applying, setApplying] = useState(false)
  const targetRef = useRef<string | null>(null)
  const startedAtRef = useRef(0)

  useEffect(() => { if (phase === 'switched') versionBanner.probeNow() }, [phase, versionBanner.probeNow])

  useEffect(() => {
    const target = targetRef.current
    if (phase !== 'switching' || target === null) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = () => {
      void fetchHubUpdateStatusOnce(controller.signal).then((next) => {
        if (controller.signal.aborted) return
        if (next) {
          publishHubUpdateStatus(next)
          setStatus(next)
          if (next.currentVersion === target && (next.readyVersion ?? null) !== target) { setPhase('switched'); return }
        }
        if (Date.now() - startedAtRef.current > switchTimeoutMs) {
          setPhase('error')
          setPhaseDetail(t('shell.hubUpdate.switchTimeout', { version: target }))
          return
        }
        timer = setTimeout(poll, switchPollMs)
      })
    }
    timer = setTimeout(poll, switchPollMs)
    return () => { controller.abort(); if (timer !== undefined) clearTimeout(timer) }
  }, [phase, setStatus, switchPollMs, switchTimeoutMs, t])

  const apply = useCallback(async (force: boolean) => {
    setApplying(true); setBusyCounts(null); setPhaseDetail(null)
    try {
      const res = await coreRpc.request<{ ok: boolean; switching: boolean; targetVersion: string }>('POST', '/api/hub-update/apply', force ? { force: true } : {})
      if (res.switching) { targetRef.current = res.targetVersion; startedAtRef.current = Date.now(); setPhase('switching') }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409 && err.code === 'hub_busy') {
        const counts = ((err.details ?? {}) as { counts?: Record<string, number> }).counts ?? {}
        setBusyCounts(Object.entries(counts).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(' ') || 'busy')
      } else {
        setPhase('error')
        setPhaseDetail(err instanceof Error ? err.message : String(err))
      }
    } finally { setApplying(false) }
  }, [])

  const ver = targetRef.current ?? status?.currentVersion ?? ''
  if (phase === 'switched') {
    if (versionBanner.updateAvailable) return null
    return (
      <Card ref={headerRef} variant="subtle" className="hub-update-card hub-update-card-switched" role="status">
        <Stack direction="horizontal" gap="sm" align="center" wrap>
          <HelmxIcon name="check" size={14} />
          <span className="hub-update-card-text">{t('shell.hubUpdate.switched', { version: ver })}</span>
          <Button size="sm" className="hub-update-card-action" onClick={versionBanner.reloadNow}>{t('shell.hubUpdate.reload')}</Button>
        </Stack>
      </Card>
    )
  }
  if (phase === 'switching') {
    return (
      <Card ref={headerRef} variant="subtle" className="hub-update-card hub-update-card-switching" role="status">
        <Stack direction="horizontal" gap="sm" align="center" wrap>
          <HelmxIcon name="loader" size={14} className="spin-slow" />
          <span className="hub-update-card-text">{t('shell.hubUpdate.switching', { version: ver })}</span>
        </Stack>
      </Card>
    )
  }
  if (phase === 'error') {
    const ready = status?.active === true ? (status.readyVersion ?? null) : null
    return (
      <Card ref={headerRef} variant="subtle" className="hub-update-card" role="status">
        <Stack direction="horizontal" gap="sm" align="center" wrap>
          <HelmxIcon name="alert-circle" size={14} />
          {ready ? <span className="hub-update-card-text">{t('shell.hubUpdate.ready', { current: status?.currentVersion ?? '?', version: ready })}</span>
            : ver ? <span className="hub-update-card-text">{t('shell.hubUpdate.switching', { version: ver })}</span> : null}
          {phaseDetail && <span className="hub-update-card-error">{phaseDetail}</span>}
          {ready && <Button size="sm" className="hub-update-card-action" pending={applying} onClick={() => void apply(false)}>{t('shell.hubUpdate.apply')}</Button>}
        </Stack>
      </Card>
    )
  }
  if (!status?.active || status.readyVersion == null) return null
  return (
    <Card ref={headerRef} variant="subtle" className="hub-update-card" role="status">
      <Stack direction="horizontal" gap="sm" align="center" wrap>
        <HelmxIcon name="download" size={14} />
        <span className="hub-update-card-text">{t('shell.hubUpdate.ready', { current: status.currentVersion ?? '?', version: status.readyVersion })}</span>
        {busyCounts && <span className="hub-update-card-busy">{t('shell.hubUpdate.busy', { counts: busyCounts })}</span>}
        <Button size="sm" className="hub-update-card-action" pending={applying} onClick={() => void apply(busyCounts !== null)}>
          {t(busyCounts !== null ? 'shell.hubUpdate.forceApply' : 'shell.hubUpdate.apply')}
        </Button>
      </Stack>
    </Card>
  )
}
