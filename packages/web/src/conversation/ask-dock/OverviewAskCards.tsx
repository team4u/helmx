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

// The grid owns only the destination. The pending request owns the React tree and portal container.
const OverviewAskPortal = memo(function OverviewAskPortal({ slot, ...props }: Actions & { ask: AskSpec; slot?: Slot }) {
  // Scrolling past untouched requests must not keep every form and its listeners alive.
  const [retainedHostId, setRetainedHostId] = useState<number>()
  const hostConversationId = slot?.hostConversationId ?? retainedHostId
  if (hostConversationId === undefined) return null
  return <MountedAskCard {...props} slot={slot} hostConversationId={hostConversationId} retain={() => setRetainedHostId(hostConversationId)} />
})

function MountedAskCard({ ask, slot, hostConversationId, isSplit, onOpenSource, retain }: Actions & {
  ask: AskSpec; slot?: Slot; hostConversationId: number; retain: () => void
}) {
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
      onClickCapture={retain} onKeyDownCapture={retain} onChangeCapture={retain}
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
}

export function OverviewAskCards({ pendingAsks, children, ...actions }: Actions & { pendingAsks: readonly AskSpec[]; children: ReactNode }) {
  const pending = useMemo(() => pendingAsks.filter(ask => ask.status === 'pending'), [pendingAsks])
  const [expanded, setExpanded] = useState(() => new Set<string>())
  useEffect(() => {
    if (!expanded.size) return
    const remaining = pending.filter(ask => expanded.has(ask.id))
    if (remaining.length !== expanded.size) setExpanded(new Set(remaining.map(ask => ask.id)))
  }, [pending, expanded])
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
      {pending.map(ask => (
        <OverviewAskPortal key={ask.id} ask={ask} slot={slots.get(ask.id)} {...actions} />
      ))}
    </OverviewAskContext.Provider>
  )
}
