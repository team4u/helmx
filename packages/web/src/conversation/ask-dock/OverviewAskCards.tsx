import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { AskSpec } from '@helmx/protocol/browser'
import { Button, useIsomorphicLayoutEffect } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { AskCard } from './AskCard.js'

interface Placement {
  hostConversationId: number
  hasNextPendingAsk: boolean
  sourceTitle?: string
}
interface Slot extends Placement { node: HTMLDivElement }
type Attach = (id: string, slot: Slot) => () => void
const OverviewAskContext = createContext<{
  attach: Attach
  expanded: ReadonlySet<string>
  toggle: (asks: readonly AskSpec[]) => void
} | null>(null)

function OverviewAskSlot({ id, hostConversationId, hasNextPendingAsk, sourceTitle }: Placement & { id: string }) {
  const { attach } = useContext(OverviewAskContext)!
  const ref = useCallback((node: HTMLDivElement | null) => {
    if (node) return attach(id, { node, hostConversationId, hasNextPendingAsk, sourceTitle })
  }, [attach, id, hostConversationId, hasNextPendingAsk, sourceTitle])
  return <div ref={ref} />
}

export function OverviewAskList({ asks, hostConversationId, sourceTitle }: {
  asks: readonly AskSpec[]
  hostConversationId: number
  sourceTitle: (conversationId: number) => string
}) {
  const { t } = useWebLocale()
  const { expanded, toggle } = useContext(OverviewAskContext)!
  const open = asks.some(ask => expanded.has(ask.id))
  return (
    <div className="overview-card-asks" onClick={event => event.stopPropagation()}>
      {(open ? asks : asks.slice(0, 1)).map(ask => (
        <OverviewAskSlot
          key={ask.id}
          id={ask.id}
          hostConversationId={hostConversationId}
          hasNextPendingAsk={asks.length > 1}
          sourceTitle={ask.conversationId === hostConversationId ? undefined : sourceTitle(ask.conversationId)}
        />
      ))}
      {asks.length > 1 && (
        <Button variant="inline" size="xs" className="overview-card-asks-toggle" onClick={() => toggle(asks)}>
          {open ? t('shell.overview.collapsePendingAsks') : t('shell.overview.morePendingAsks', { count: asks.length - 1 })}
        </Button>
      )}
    </div>
  )
}

interface Actions {
  isSplit: boolean
  onOpenSource: (conversationId: number) => void
}

// The grid owns only the destination. The pending request owns the form and portal container.
const MountedAskCard = memo(function MountedAskCard({ ask, slot, hostConversationId, isSplit, onOpenSource, retain }: Actions & {
  ask: AskSpec; slot?: Slot; hostConversationId: number; retain: (id: string, host: number) => void
}) {
  const keep = () => retain(ask.id, hostConversationId)
  // A slot ref is attached before the first mount, so no DOM is allocated during SSR.
  const [container] = useState(() => document.createElement('div'))
  const node = slot?.node
  useIsomorphicLayoutEffect(() => {
    if (!node) return
    node.appendChild(container)
    return () => container.remove()
  }, [node, container])

  return createPortal(
    <div
      onClickCapture={keep} onKeyDownCapture={keep} onChangeCapture={keep}
      onClick={event => event.stopPropagation()}
    >
      <AskCard
        ask={ask}
        hostConversationId={hostConversationId}
        isPrimaryCard={false}
        hasNextPendingAsk={slot?.hasNextPendingAsk ?? false}
        shortcutPanel={isSplit ? 'split' : 'primary'}
        shortcutActive={false}
        compact={!!slot}
        onOpenSource={onOpenSource}
        source={slot?.sourceTitle !== undefined ? { conversationId: ask.conversationId, title: slot.sourceTitle } : undefined}
      />
    </div>, container,
  )
})

export function OverviewAskCards({ pendingAsks, children, ...actions }: Actions & { pendingAsks: readonly AskSpec[]; children: ReactNode }) {
  const pending = useMemo(() => new Map(pendingAsks.filter(ask => ask.status === 'pending').map(ask => [ask.id, ask])), [pendingAsks])
  // Visiting a viewport should not retain untouched forms or mount components for offscreen asks.
  const [retained, setRetained] = useState(() => new Map<string, number>())
  const retain = useCallback((id: string, host: number) => {
    setRetained(prev => prev.get(id) === host ? prev : new Map(prev).set(id, host))
  }, [])
  const [expanded, setExpanded] = useState(() => new Set<string>())
  useEffect(() => {
    if ([...expanded].some(id => !pending.has(id))) setExpanded(new Set([...expanded].filter(id => pending.has(id))))
    if ([...retained.keys()].some(id => !pending.has(id))) setRetained(new Map([...retained].filter(([id]) => pending.has(id))))
  }, [pending, expanded, retained])
  const toggle = useCallback((asks: readonly AskSpec[]) => setExpanded(prev => {
    const next = new Set(prev)
    const open = asks.some(ask => prev.has(ask.id))
    for (const { id } of asks) {
      if (open) next.delete(id)
      else next.add(id)
    }
    return next
  }), [])
  const [slots, setSlots] = useState(() => new Map<string, Slot>())
  const attach = useCallback<Attach>((id, slot) => {
    setSlots(prev => new Map(prev).set(id, slot))
    return () => setSlots(prev => {
      if (prev.get(id) !== slot) return prev
      const next = new Map(prev)
      next.delete(id)
      return next
    })
  }, [])
  const context = useMemo(() => ({ attach, expanded, toggle }), [attach, expanded, toggle])
  return (
    <OverviewAskContext.Provider value={context}>
      {children}
      {[...new Set([...slots.keys(), ...retained.keys()])].map(id => {
        const ask = pending.get(id)
        const slot = slots.get(id)
        return ask && <MountedAskCard key={id} ask={ask} slot={slot} hostConversationId={slot?.hostConversationId ?? retained.get(id)!}
          retain={retain} {...actions} />
      })}
    </OverviewAskContext.Provider>
  )
}
