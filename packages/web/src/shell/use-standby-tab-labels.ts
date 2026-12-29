import { useMemo, useSyncExternalStore } from 'react'
import type { TabStripItem } from '@helmx/ui'
import { useShallow } from 'zustand/react/shallow'
import {
  EMPTY_STANDBY_DRAFT, getStandbyDraft, isStandbyDraftDirty, standbyDraftKey, subscribeStandbyDrafts, type StandbyDraftState,
} from '../conversation/agent-standby/standby-drafts.js'
import { readSavedComposerDraft, standbyDraftScopeKey } from '../conversation/composer-persistence.js'
import { containsSensitiveCredentialPattern } from '../conversation/credential-patterns.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { allowsLocalComposerInput } from '../lib/content-protection.js'
import { rightStageFrameKey, type RightStageState } from '../lib/right-stage-model.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import type { WorkspaceTabsControllerState } from './workspace-tabs-model.js'

const noSubscription = () => () => {}
const emptyLabels: string[] = []

function draftExcerpt({ text, references }: Pick<StandbyDraftState, 'text' | 'references'>): string {
  // A credential may straddle the cutoff or be in a quote outside the visible body.
  if (containsSensitiveCredentialPattern(text) || references.some(ref => ref.quote && containsSensitiveCredentialPattern(ref.quote.text))) return ''
  const line = text.trim().replace(/\s+/g, ' ')
  const excerpt = line.match(/^.{0,32}/u)![0]
  return line.length > excerpt.length ? `${excerpt}…` : excerpt
}

/** Keep draft text out of workspace state, closed tabs and layout persistence. */
export function useStandbyTabLabels(source: WorkspaceTabsControllerState | RightStageState, visible = true) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const allowed = useHelmxSelector(allowsLocalComposerInput)
  const entries = useMemo(() => {
    if (!visible) return []
    const primary = 'strip' in source
    const tabs = primary ? source.strip.tabs : source.tabs
    return tabs.flatMap(tab => {
      const target = 'kind' in tab ? tab : primary && source.targetByKey[tab.key]
      if (!target || target.kind !== 'agent') return []
      const key = 'kind' in tab ? rightStageFrameKey(tab) : tab.key
      const draftKey = standbyDraftKey({ ...target, panel: primary ? 'primary' : 'split' })
      const subtitle = target.draftScope ? `@${target.profileId} · ${target.draftScope.id}` : `@${target.profileId}`
      return [{ key, draftKey, subtitle }]
    })
  }, [source, visible])

  // Draft records are immutable. Don't scan every background draft for credentials on every keystroke.
  const excerpts = useMemo(() => new WeakMap<object, string>(), [allowed])
  // Subscribe to the displayed strings only. Editing another pane or typing past the excerpt is a no-op.
  const snapshot = useShallow<void, string[]>(() => entries.map(({ draftKey }) => {
    const draft = getStandbyDraft(draftKey)
    // After a reload the background composer may not have mounted yet.
    const saved = draft === EMPTY_STANDBY_DRAFT && store ? readSavedComposerDraft(store.uiState, standbyDraftScopeKey(draftKey)) : null
    if (!saved && !isStandbyDraftDirty(draftKey)) return t('conv.pane.newTopic')
    const label = t('shell.tabs.draft')
    if (!allowed) return label
    const content = saved ?? draft
    let excerpt = excerpts.get(content)
    if (excerpt === undefined) {
      excerpt = draftExcerpt(content)
      excerpts.set(content, excerpt)
    }
    return excerpt ? `${label} · ${excerpt}` : label
  }))
  const labels = useSyncExternalStore(entries.length ? subscribeStandbyDrafts : noSubscription, snapshot, () => emptyLabels)
  return useMemo(() => {
    const byKey = new Map(entries.map(({ key, subtitle }, index) => {
      const label = labels[index] ?? t('conv.pane.newTopic')
      return [key, { label, subtitle, title: `${label} · ${subtitle}` }]
    }))
    return (item: TabStripItem): TabStripItem => {
      const display = byKey.get(item.key)
      return display ? { ...item, ...display } : item
    }
  }, [entries, labels, t])
}
