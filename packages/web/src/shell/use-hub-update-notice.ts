import { useCallback, useEffect, useRef, useState } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ApiClientError, coreRpc } from '../lib/api.js'
import { DEFAULT_HUB_STATUS_POLL_MS, fetchHubUpdateStatusOnce, publishHubUpdateStatus, useHubUpdateStatusPoll } from './hub-update-status.js'
import type { VersionBannerView } from './version-banner-bus.js'
import type { GlobalNotice } from './global-notice-model.js'

type Phase = 'idle' | 'switching' | 'switched' | 'error'

export interface HubUpdateNoticeOptions { pollMs?: number; switchPollMs?: number; switchTimeoutMs?: number }

export function useHubUpdateNotice(versionBanner: VersionBannerView, {
  pollMs = DEFAULT_HUB_STATUS_POLL_MS, switchPollMs = 2_000, switchTimeoutMs = 180_000,
}: HubUpdateNoticeOptions) {
  const { t } = useWebLocale()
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
    setApplying(true); setBusyCounts(null); setPhaseDetail(null); setPhase('idle')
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

  const ready = status?.active === true ? (status.readyVersion ?? null) : null
  const version = targetRef.current ?? status?.currentVersion ?? ''
  const readyText = ready === null ? null : t('shell.hubUpdate.ready', { current: status?.currentVersion ?? '?', version: ready })
  const upgrade: GlobalNotice['action'] = {
    label: t(busyCounts === null ? 'shell.hubUpdate.apply' : 'shell.hubUpdate.forceApply'),
    pending: applying,
    run: () => void apply(busyCounts !== null),
  }

  let attention: GlobalNotice | null = null
  let available: GlobalNotice | null = null
  if (phase === 'switching') {
    attention = { kind: 'hub-switching', icon: 'loader', busy: true, message: t('shell.hubUpdate.switching', { version }) }
  } else if (phase === 'error') {
    attention = {
      kind: 'hub-error', tone: 'err',
      icon: 'alert-circle',
      message: readyText ?? t('shell.hubUpdate.switching', { version }),
      detail: phaseDetail ?? undefined,
      action: ready === null ? undefined : upgrade,
      dismiss: { label: t('common.close'), run: () => setPhase('idle') },
    }
  } else if (phase === 'switched') {
    available = {
      kind: 'hub-switched', icon: 'check', tone: 'ok', message: t('shell.hubUpdate.switched', { version }),
      action: { label: t('shell.hubUpdate.reload'), run: versionBanner.reloadNow },
    }
  } else if (readyText !== null) {
    available = busyCounts === null
      ? { kind: 'hub-ready', icon: 'download', message: readyText, action: upgrade }
      : {
          kind: 'hub-busy', tone: 'warn', icon: 'alert-circle', message: readyText, action: upgrade,
          detail: t('shell.hubUpdate.busy', { counts: busyCounts }),
          dismiss: { label: t('common.close'), run: () => setBusyCounts(null) },
        }
  }
  return { status, attention, available }
}
