import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { mergeActivityConversations, useActivityConversations, useActivityDocs, useActivityBackground } from './use-attention-indicator.js'
import { conversationIndex } from '../lib/conversation-index.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { createWebTranslator } from '../i18n/catalog.js'
import { isPageActive, readBrowserNotificationPermission, showBrowserNotification } from '../lib/browser-notification.js'
import {
  useAuthConnection,
  useGroupedUi,
  useStoreActions,
  useThemePreferencesState,
  type HelmxStoreActions,
} from '../lib/store-context.js'
import {
  collectScreenItemStatusDocs,
  composeScreenItemNotification,
  composeTreeBlockedNotification,
  composeTreeCompletionNotification,
  getBlockedWatermark,
  isScreenItemQuietTone,
  resolveActivitySnapshot,
  resolveNotificationRootId,
  resolveScreenItemActivitySnapshot,
  shouldDeliverQuietNotification,
  type QuietNotificationDraft,
  type RootTreeActivity,
  type ScreenItemNotificationDraft,
  type ScreenItemQuietTone,
} from './quiet-notify-model.js'

export const quietNotifyTimings = { settleMs: 2_500, blockedSettleMs: 500 }

interface RootTreeCycle {
  accumulatedConversationIds: Set<number>
  rootOwnedByHelmx: boolean
  completionTimer: ReturnType<typeof setTimeout> | null
  holdForReconnect: boolean
  blockedTimer: ReturnType<typeof setTimeout> | null
  blockedHoldForReconnect: boolean
}

interface ScreenItemCycle {
  pendingTone: ScreenItemQuietTone | null
  timer: ReturnType<typeof setTimeout> | null
  holdForReconnect: boolean
}

function ensureTreeCycle(trees: Map<number, RootTreeCycle>, rootId: number): RootTreeCycle {
  let c = trees.get(rootId)
  if (!c) {
    c = { accumulatedConversationIds: new Set(), rootOwnedByHelmx: false, completionTimer: null, holdForReconnect: false, blockedTimer: null, blockedHoldForReconnect: false }
    trees.set(rootId, c)
  }
  return c
}

function pruneTreeCycleIfEmpty(trees: Map<number, RootTreeCycle>, rootId: number): void {
  const c = trees.get(rootId)
  if (c && c.accumulatedConversationIds.size === 0 && !c.completionTimer && !c.holdForReconnect && !c.blockedTimer && !c.blockedHoldForReconnect) trees.delete(rootId)
}

function hasUnacknowledgedBlocked(treeSnap: RootTreeActivity | undefined, byId: ReadonlyMap<number, ConversationSummary>, handled: ReadonlyMap<number, string>): boolean {
  if (!treeSnap) return false
  for (const id of treeSnap.blockedConversationIds) {
    const conv = byId.get(id)
    if (conv && handled.get(id) !== getBlockedWatermark(conv)) return true
  }
  return false
}

function completionSummariesReady(rootId: number, cycle: RootTreeCycle, byId: ReadonlyMap<number, ConversationSummary>, missing: ReadonlySet<number>) {
  if (!byId.has(rootId) && !missing.has(rootId)) return false
  for (const id of cycle.accumulatedConversationIds) if (!byId.has(id) && !missing.has(id)) return false
  return true
}

function canDeliver(flags: { authenticated: boolean; quietNotifyEnabled: boolean; sseConnected: boolean }): boolean {
  return shouldDeliverQuietNotification({
    authenticated: flags.authenticated,
    preferenceEnabled: flags.quietNotifyEnabled,
    permission: readBrowserNotificationPermission(),
    connected: flags.sseConnected,
    pageActive: isPageActive(),
  })
}

function deliverTreeNotification(
  rootId: number,
  draft: QuietNotificationDraft | null,
  flags: { authenticated: boolean; quietNotifyEnabled: boolean; sseConnected: boolean },
  openTarget: HelmxStoreActions['openTarget'],
): void {
  if (!draft || !canDeliver(flags)) return
  const pid = draft.primaryConversationId
  showBrowserNotification({
    title: draft.title,
    body: draft.body,
    tag: `helmx-conv-${rootId}`,
    url: pid === null ? undefined : `/#/c/${pid}`,
    onClick: pid === null ? undefined : () => openTarget({ kind: 'conversation', conversationId: pid }),
  })
}

function deliverScreenNotification(
  draft: ScreenItemNotificationDraft,
  flags: { authenticated: boolean; quietNotifyEnabled: boolean; sseConnected: boolean },
  openTarget: HelmxStoreActions['openTarget'],
): void {
  if (!canDeliver(flags)) return
  showBrowserNotification({ title: draft.title, body: draft.body, tag: draft.tag, url: draft.url, onClick: () => openTarget(draft.target) })
}

export function useQuietNotifier(): void {
  const groupedUi = useGroupedUi()
  const { background, pendingBadgeDocs } = useActivityBackground()
  const { authenticated, sseConnected } = useAuthConnection()
  const { locale, quietNotifyEnabled } = useThemePreferencesState()
  const { openTarget } = useStoreActions()
  const liveActivity = useActivityConversations(background, undefined, authenticated && quietNotifyEnabled)
  const [completionIds, setCompletionIds] = useState<ReadonlySet<number>>(() => new Set())
  const omittedIds = useMemo(() => {
    const liveById = conversationIndex(liveActivity)
    return new Set([...completionIds].filter(id => !liveById.has(id)))
  }, [completionIds, liveActivity])
  const { summaries, missing } = useRetainedConversationSummaries(omittedIds, 'parents')
  const conversations = useMemo(() => mergeActivityConversations(liveActivity, summaries), [liveActivity, summaries])
  const byId = conversationIndex(conversations)

  const localeRef = useRef(locale)
  const screenDocRefs = useMemo(() => collectScreenItemStatusDocs(groupedUi.screens), [groupedUi.screens])
  const screenPluginDocs = useActivityDocs(screenDocRefs, quietNotifyEnabled)

  const snapshot = useMemo(() => resolveActivitySnapshot({ conversations, background, pendingBadgeDocs }), [conversations, background, pendingBadgeDocs])
  const screenSnapshot = useMemo(() => resolveScreenItemActivitySnapshot({ screens: groupedUi.screens, pluginDocs: screenPluginDocs }), [groupedUi.screens, screenPluginDocs])

  const snapshotRef = useRef(snapshot)
  const screenSnapshotRef = useRef(screenSnapshot)
  const flagsRef = useRef({ authenticated, quietNotifyEnabled, sseConnected })
  const stateRef = useRef({ trees: new Map<number, RootTreeCycle>(), handledBlockedWatermarks: new Map<number, string>(), baselineSeeded: false })
  const screenStateRef = useRef({ seededDocKeys: new Set<string>(), handledTones: new Map<string, ScreenItemQuietTone>(), cycles: new Map<string, ScreenItemCycle>() })
  const settleCompletionRef = useRef<(rootId: number) => void>(() => {})
  const settleBlockedRef = useRef<(rootId: number) => void>(() => {})
  const settleScreenItemRef = useRef<(key: string) => void>(() => {})

  const updateCompletionIds = () => {
    const ids = new Set<number>()
    for (const [rootId, cycle] of stateRef.current.trees) {
      if (!cycle.accumulatedConversationIds.size) continue
      ids.add(rootId)
      for (const id of cycle.accumulatedConversationIds) ids.add(id)
    }
    setCompletionIds(previous => previous.size === ids.size && [...ids].every(id => previous.has(id)) ? previous : ids)
  }

  const clearScreenCycle = (cycles: Map<string, ScreenItemCycle>, key: string) => {
    const c = cycles.get(key)
    if (c?.timer) clearTimeout(c.timer)
    cycles.delete(key)
  }

  useLayoutEffect(() => {
    snapshotRef.current = snapshot
    screenSnapshotRef.current = screenSnapshot
    flagsRef.current = { authenticated, quietNotifyEnabled, sseConnected }
    localeRef.current = locale

    const state = stateRef.current
    const screenState = screenStateRef.current
    if (authenticated && quietNotifyEnabled) {
      if (!state.baselineSeeded && sseConnected) {
        for (const c of conversations) if (c.status === 'blocked') state.handledBlockedWatermarks.set(c.id, getBlockedWatermark(c))
        state.baselineSeeded = true
      }
      const currentBlocked = new Set<number>()
      for (const tree of snapshot.trees.values()) for (const id of tree.blockedConversationIds) currentBlocked.add(id)
      for (const id of state.handledBlockedWatermarks.keys()) if (!currentBlocked.has(id)) state.handledBlockedWatermarks.delete(id)

      for (const docKey of [...screenState.seededDocKeys]) {
        if (!screenSnapshot.declaredDocKeys.has(docKey) || !screenSnapshot.loadedDocKeys.has(docKey)) screenState.seededDocKeys.delete(docKey)
      }
      if (sseConnected) {
        for (const docKey of screenSnapshot.loadedDocKeys) {
          if (screenState.seededDocKeys.has(docKey)) continue
          for (const e of screenSnapshot.items.values()) {
            if (e.docKey === docKey && isScreenItemQuietTone(e.statusTone)) screenState.handledTones.set(e.key, e.statusTone)
          }
          screenState.seededDocKeys.add(docKey)
        }
      }
      for (const [k, tone] of [...screenState.handledTones.entries()]) {
        if (screenSnapshot.items.get(k)?.statusTone !== tone) screenState.handledTones.delete(k)
      }

      for (const [treeId, cycle] of state.trees) {
        for (const cid of [...cycle.accumulatedConversationIds]) {
          if (!byId.has(cid)) continue
          const curRoot = resolveNotificationRootId(byId, cid)
          if (curRoot !== treeId) {
            cycle.accumulatedConversationIds.delete(cid)
            const dst = ensureTreeCycle(state.trees, curRoot)
            dst.accumulatedConversationIds.add(cid)
            const rs = byId.get(curRoot)
            if (rs) dst.rootOwnedByHelmx = rs.ownedBy === 'helmx'
          }
        }
      }
      for (const [rootId, treeSnap] of snapshot.trees) {
        if (treeSnap.activeConversationIds.size === 0) continue
        const cycle = ensureTreeCycle(state.trees, rootId)
        const rs = byId.get(rootId)
        if (rs) cycle.rootOwnedByHelmx = rs.ownedBy === 'helmx'
        for (const id of treeSnap.activeConversationIds) cycle.accumulatedConversationIds.add(id)
      }
      updateCompletionIds()
    }

    settleCompletionRef.current = (rootId: number) => {
      const f = flagsRef.current
      if (!f.authenticated || !f.quietNotifyEnabled) return
      const st = stateRef.current
      const cycle = st.trees.get(rootId)
      if (!cycle || cycle.accumulatedConversationIds.size === 0) return
      const snap = snapshotRef.current
      const treeSnap = snap.trees.get(rootId)
      if (snap.badgeUnknown || (treeSnap && (treeSnap.activeConversationIds.size > 0 || treeSnap.blockedConversationIds.size > 0))) return
      // Replacing the working set can drop a settled participant or the entire tree.
      if (!completionSummariesReady(rootId, cycle, byId, missing)) return
      if (!f.sseConnected) { cycle.holdForReconnect = true; return }
      const accumulated = new Set(cycle.accumulatedConversationIds)
      const rootOwnedByHelmx = cycle.rootOwnedByHelmx
      cycle.accumulatedConversationIds.clear()
      cycle.rootOwnedByHelmx = false
      cycle.holdForReconnect = false
      pruneTreeCycleIfEmpty(st.trees, rootId)
      updateCompletionIds()
      if (![...accumulated].some(id => byId.has(id))) return
      const draft = composeTreeCompletionNotification({ rootId, accumulatedConversationIds: accumulated, rootOwnedByHelmx, conversations, t: createWebTranslator(localeRef.current) })
      deliverTreeNotification(rootId, draft, f, openTarget)
    }

    settleBlockedRef.current = (rootId: number) => {
      const f = flagsRef.current
      if (!f.authenticated || !f.quietNotifyEnabled) return
      const st = stateRef.current
      const cycle = st.trees.get(rootId)
      const treeSnap = snapshotRef.current.trees.get(rootId)
      if (!hasUnacknowledgedBlocked(treeSnap, byId, st.handledBlockedWatermarks)) {
        if (cycle) cycle.blockedHoldForReconnect = false
        return
      }
      if (!f.sseConnected) { ensureTreeCycle(st.trees, rootId).blockedHoldForReconnect = true; return }
      const blockedNow = treeSnap?.blockedConversationIds ?? new Set<number>()
      const draft = composeTreeBlockedNotification({ rootId, blockedConversationIds: blockedNow, accumulatedConversationIds: cycle?.accumulatedConversationIds, conversations, t: createWebTranslator(localeRef.current) })
      for (const id of blockedNow) { const c = byId.get(id); if (c) st.handledBlockedWatermarks.set(id, getBlockedWatermark(c)) }
      if (cycle) {
        cycle.blockedHoldForReconnect = false
        cycle.accumulatedConversationIds = new Set(treeSnap?.activeConversationIds ?? [])
        if (cycle.completionTimer) { clearTimeout(cycle.completionTimer); cycle.completionTimer = null }
        cycle.holdForReconnect = false
        pruneTreeCycleIfEmpty(st.trees, rootId)
        updateCompletionIds()
      }
      deliverTreeNotification(rootId, draft, f, openTarget)
    }

    settleScreenItemRef.current = (key: string) => {
      const f = flagsRef.current
      if (!f.authenticated || !f.quietNotifyEnabled) return
      const ss = screenStateRef.current
      const live = screenSnapshotRef.current.items.get(key)
      if (!live || !ss.seededDocKeys.has(live.docKey) || !isScreenItemQuietTone(live.statusTone) || ss.handledTones.get(key) === live.statusTone) {
        clearScreenCycle(ss.cycles, key)
        return
      }
      if (!f.sseConnected) {
        let c = ss.cycles.get(key)
        if (!c) { c = { pendingTone: null, timer: null, holdForReconnect: false }; ss.cycles.set(key, c) }
        c.pendingTone = live.statusTone
        c.holdForReconnect = true
        return
      }
      const tone = live.statusTone
      ss.handledTones.set(key, tone)
      clearScreenCycle(ss.cycles, key)
      const loc = localeRef.current
      deliverScreenNotification(composeScreenItemNotification({ item: live, tone, locale: loc, t: createWebTranslator(loc) }), f, openTarget)
    }
  }, [snapshot, screenSnapshot, conversations, byId, missing, authenticated, quietNotifyEnabled, sseConnected, locale, openTarget])

  useEffect(() => {
    const st = stateRef.current
    const ss = screenStateRef.current
    if (!authenticated || !quietNotifyEnabled) {
      for (const c of st.trees.values()) { if (c.completionTimer) clearTimeout(c.completionTimer); if (c.blockedTimer) clearTimeout(c.blockedTimer) }
      st.trees.clear(); st.handledBlockedWatermarks.clear(); st.baselineSeeded = false
      updateCompletionIds()
      for (const c of ss.cycles.values()) if (c.timer) clearTimeout(c.timer)
      ss.cycles.clear(); ss.handledTones.clear(); ss.seededDocKeys.clear()
      return
    }
    for (const rootId of new Set([...snapshot.trees.keys(), ...st.trees.keys()])) {
      const treeSnap = snapshot.trees.get(rootId)
      const cycle = st.trees.get(rootId)
      if (!hasUnacknowledgedBlocked(treeSnap, byId, st.handledBlockedWatermarks)) {
        if (cycle) { if (cycle.blockedTimer) { clearTimeout(cycle.blockedTimer); cycle.blockedTimer = null } cycle.blockedHoldForReconnect = false }
      } else {
        const tc = ensureTreeCycle(st.trees, rootId)
        if (tc.blockedHoldForReconnect) { if (sseConnected) { tc.blockedHoldForReconnect = false; settleBlockedRef.current(rootId) } }
        else if (!tc.blockedTimer) {
          tc.blockedTimer = setTimeout(() => { const cur = stateRef.current.trees.get(rootId); if (cur) cur.blockedTimer = null; settleBlockedRef.current(rootId) }, quietNotifyTimings.blockedSettleMs)
        }
      }
      const latest = st.trees.get(rootId)
      if (!latest) continue
      const idle = !snapshot.badgeUnknown && !(treeSnap?.activeConversationIds.size) && !(treeSnap?.blockedConversationIds.size) &&
        completionSummariesReady(rootId, latest, byId, missing)
      if (!idle) {
        if (latest.completionTimer) { clearTimeout(latest.completionTimer); latest.completionTimer = null }
        latest.holdForReconnect = false
      } else if (latest.holdForReconnect) {
        if (sseConnected) { latest.holdForReconnect = false; settleCompletionRef.current(rootId) }
      } else if (latest.accumulatedConversationIds.size > 0 && !latest.completionTimer) {
        latest.completionTimer = setTimeout(() => { const cur = stateRef.current.trees.get(rootId); if (cur) cur.completionTimer = null; settleCompletionRef.current(rootId) }, quietNotifyTimings.settleMs)
      }
      pruneTreeCycleIfEmpty(st.trees, rootId)
    }

    for (const key of new Set([...screenSnapshot.items.keys(), ...ss.cycles.keys()])) {
      const entry = screenSnapshot.items.get(key)
      if (!entry || !ss.seededDocKeys.has(entry.docKey) || !isScreenItemQuietTone(entry.statusTone) || ss.handledTones.get(key) === entry.statusTone) {
        clearScreenCycle(ss.cycles, key)
        continue
      }
      let c = ss.cycles.get(key)
      if (!c) { c = { pendingTone: null, timer: null, holdForReconnect: false }; ss.cycles.set(key, c) }
      if (c.holdForReconnect) { if (sseConnected) { c.holdForReconnect = false; settleScreenItemRef.current(key) } continue }
      if (c.timer && c.pendingTone !== entry.statusTone) { clearTimeout(c.timer); c.timer = null }
      if (!c.timer) {
        c.pendingTone = entry.statusTone
        c.timer = setTimeout(() => { const cur = screenStateRef.current.cycles.get(key); if (cur) cur.timer = null; settleScreenItemRef.current(key) }, quietNotifyTimings.blockedSettleMs)
      }
    }
  }, [snapshot, screenSnapshot, byId, missing, authenticated, quietNotifyEnabled, sseConnected])

  useEffect(() => () => {
    for (const c of stateRef.current.trees.values()) {
      if (c.completionTimer) { clearTimeout(c.completionTimer); c.completionTimer = null }
      if (c.blockedTimer) { clearTimeout(c.blockedTimer); c.blockedTimer = null }
    }
    for (const c of screenStateRef.current.cycles.values()) if (c.timer) { clearTimeout(c.timer); c.timer = null }
  }, [])
}
