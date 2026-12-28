import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AskSpec } from '@helmx/protocol/browser'
import { resolveLocalizedText, Stack, Tabs, TabsList, TabsTrigger } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversations, useHelmxExternalStore, useHelmxSelector, usePendingAsks } from '../lib/store-context.js'
import { WorkAskPrompt } from './ask-dock/WorkAsk.js'
import { AskCard } from './ask-dock/AskCard.js'
import { resolveActiveAskId, selectAskDockPendingAsks } from './ask-dock-model.js'

export interface AskDockProps {
  conversationId: number
  initialAskId?: string
  onAskSelect?: (ask?: Pick<AskSpec, 'conversationId' | 'id'>) => void
  shortcutPanel?: 'primary' | 'split'
  shortcutActive?: boolean
  onFocusReturn?: () => void
}

function AskDockActive({
  conversationId, initialAskId, onAskSelect, pendingAsks, shortcutPanel, shortcutActive, onFocusReturn,
}: AskDockProps & { pendingAsks: ReadonlyArray<AskSpec>; shortcutPanel: 'primary' | 'split'; shortcutActive: boolean }) {
  const { locale, t } = useWebLocale()
  const baseId = useId()
  const conversations = useConversations()
  const pending = useMemo(() => selectAskDockPendingAsks(pendingAsks, conversations, conversationId), [pendingAsks, conversations, conversationId])
  const pendingKey = useMemo(() => pending.map((a) => a.id).join('\n'), [pending])
  const store = useHelmxExternalStore()
  const requested = useHelmxSelector(s => shortcutActive && s.nav.requestedAsk?.conversationId === conversationId ? s.nav.requestedAsk : undefined)
  const [selected, setSelected] = useState({ initialAskId, id: initialAskId ?? null })
  if (selected.initialAskId !== initialAskId) setSelected({ initialAskId, id: initialAskId ?? null })
  const setActiveId = (id: string) => setSelected({ initialAskId, id })
  const activeId = requested?.id ?? selected.id
  // A changed request set (new arrival, answer or cancel) always re-opens the folded card: fresh input needs attention.
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => { setCollapsed(false) }, [pendingKey])
  // A parent also displays descendant requests. An explicit jump must win over the default tab and a previous selection.
  useLayoutEffect(() => {
    if (!requested || store?.getNavSlice().requestedAsk !== requested) return
    if (pending.some(a => a.id === requested.id)) {
      setActiveId(requested.id)
      setCollapsed(false)
    }
    store.patchNav({ requestedAsk: undefined })
  }, [requested, store, pending, conversationId])
  // When the last sibling request settles while focus sits on the tab strip, the strip unmounts and the browser drops focus to
  // <body>; hand focus to the remaining card instead (external focus is left alone).
  const stripFocusedRef = useRef(false)
  const [focusRequest, setFocusRequest] = useState<{ askId: string; seq: number } | null>(null)
  const multiple = pending.length > 1
  const activeAskId = resolveActiveAskId(activeId, pending)
  const activeAsk = pending.find(ask => ask.id === activeAskId)
  useLayoutEffect(() => { onAskSelect?.(activeAsk) }, [onAskSelect, activeAsk])
  useEffect(() => {
    if (multiple || !stripFocusedRef.current) return
    stripFocusedRef.current = false
    // Bound to the one ask that remains: a card selected later must never replay a hand-off meant for another card.
    if (activeAskId) setFocusRequest(prev => ({ askId: activeAskId, seq: (prev?.seq ?? 0) + 1 }))
  }, [multiple, activeAskId])

  if (activeAskId === null) return <WorkAskPrompt conversationId={conversationId} />
  // Focus hand-off only when the request the user was on has settled (or on first arrival); switching tabs keeps focus on the strip.
  const userSelected = activeId === activeAskId
  const sourceOf = (ask: AskSpec) =>
    ask.conversationId !== conversationId
      ? { conversationId: ask.conversationId, title: conversations.find((c) => c.id === ask.conversationId)?.title ?? '' }
      : undefined

  // Every card stays mounted (only `hidden` changes) so partially filled answers, stepper position and conflict locks survive switching.
  return (
    <Stack gap="sm" className="ask-dock-stack" data-ask-count={pending.length} data-collapsed={collapsed ? 'true' : undefined}>
      {multiple ? (
        <Tabs
          value={activeAskId} onValueChange={setActiveId} variant="pills" size="sm" className="ask-dock-tabs-root"
          onFocus={() => { stripFocusedRef.current = true }}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) stripFocusedRef.current = false }}
        >
          <TabsList scrollable className="ask-dock-tabs" aria-label={t('composer.ask.tabsLabel')}>
            {pending.map((ask, index) => {
              const source = sourceOf(ask)
              const title = resolveLocalizedText(ask.title, locale)
              return (
                <TabsTrigger
                  key={ask.id} value={ask.id} className="ask-dock-tab" id={`${baseId}-tab-${ask.id}`} aria-controls={`${baseId}-panel-${ask.id}`}
                  aria-label={t('composer.ask.tabLabel', {
                    position: t('composer.ask.tabPosition', { index: index + 1, total: pending.length }), title,
                    source: source !== undefined ? t('composer.ask.tabSourceSuffix', { id: source.conversationId }) : '',
                  })}
                >
                  <span className="ask-dock-tab-label truncate">{title}</span>
                  {source !== undefined ? <span className="ask-dock-tab-source mono">#{source.conversationId}</span> : null}
                </TabsTrigger>
              )
            })}
          </TabsList>
        </Tabs>
      ) : null}
      {pending.map((ask) => (
        <div
          key={ask.id} className="ask-dock-panel" hidden={ask.id !== activeAskId}
          role={multiple ? 'tabpanel' : undefined} id={`${baseId}-panel-${ask.id}`} aria-labelledby={multiple ? `${baseId}-tab-${ask.id}` : undefined}
        >
          <AskCard
            ask={ask}
            hostConversationId={conversationId}
            isPrimaryCard={ask.id === activeAskId}
            hasNextPendingAsk={pending.length > 1}
            shortcutPanel={shortcutPanel}
            shortcutActive={shortcutActive}
            onFocusReturn={onFocusReturn}
            source={sourceOf(ask)}
            collapse={{ collapsed, onCollapsedChange: setCollapsed }}
            autoFocus={!userSelected}
            focusRequest={focusRequest !== null && focusRequest.askId === ask.id ? focusRequest.seq : 0}
          />
        </div>
      ))}
    </Stack>
  )
}

export function AskDock({ conversationId, initialAskId, onAskSelect, shortcutPanel = 'primary', shortcutActive = true, onFocusReturn }: AskDockProps) {
  const pendingAsks = usePendingAsks()
  if (!pendingAsks.some((a) => a.status === 'pending')) return null
  return <AskDockActive conversationId={conversationId} initialAskId={initialAskId} onAskSelect={onAskSelect} pendingAsks={pendingAsks} shortcutPanel={shortcutPanel} shortcutActive={shortcutActive} onFocusReturn={onFocusReturn} />
}
