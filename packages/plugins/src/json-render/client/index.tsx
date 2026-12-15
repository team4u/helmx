/** builtin:json-render client component: safe JSON card rendering for ```ui chat code blocks. */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import './styles.css'
import { Callout, IconButton, Tooltip, ViewBoundary } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { isDegradedNode, normalizeSpec } from './spec-normalize.ts'
import { JsonCardView, type CardRefreshState } from './card-view.tsx'

// The card runtime is the single implementation of the card; the workbench panel and tests import it from here.
export { JsonCardView, type CardRefreshState, type JsonCardViewProps } from './card-view.tsx'
import { JsonStreamBlock } from './stream.tsx'
import { CardShell, CardSourceDialog } from './card-shell.tsx'
import { shellTr } from './shell-copy.ts'
import { asPlainObject } from './primitive-context.ts'
import { PINNED_CARDS_PANEL_ID, PINNED_ENTRY_PARAM, collectBindKeys, computeCardId, derivePinnedTitle } from './workspace/pinned-model.ts'
import { usePinnedCards } from './workspace/use-pinned-cards.ts'

type Chrome = NonNullable<MarkdownCodeBlockProps['chrome']>

/** Toolbar-facing refresh control: runtime state plus the imperative handle (shown only when `available`). */
interface RefreshControl extends CardRefreshState { onRefresh: () => void }

/**
 * Entry component. Hook order is constant across all branches (streaming / invalid JSON / valid card):
 * branching happens only in what gets rendered, never in which hooks run, so the host can re-render the
 * same mounted instance from streaming to complete without violating the rules of hooks.
 */
export function JsonRenderCodeBlock({
  language, code, conversationId, chrome = 'standalone', readOnlyPreview = false, streaming = false, interrupted = false,
}: MarkdownCodeBlockProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const pinned = usePinnedCards(conversationId)
  const latestStateRef = useRef<Readonly<Record<string, unknown>> | undefined>(undefined)
  const [sourceOpen, setSourceOpen] = useState(false)
  const openSource = useCallback(() => setSourceOpen(true), [])
  // The host guarantees streaming / interrupted are mutually exclusive (streaming wins) and both are
  // undefined once the fence closes; closure is never inferred from JSON validity.
  const streamBlock = streaming || interrupted

  const body: ReactNode = streamBlock
    ? <JsonStreamBlock code={code} language={language} chrome={chrome} streaming={streaming} interrupted={interrupted} onViewSource={openSource} />
    : renderClosedBlock({ language, code, conversationId, chrome, readOnlyPreview, pinned, ctx, latestStateRef })

  return (
    <>
      <ViewBoundary label={shellTr(locale, 'viewLabel')}>{body}</ViewBoundary>
      {sourceOpen ? <CardSourceDialog open onOpenChange={setSourceOpen} code={code} /> : null}
    </>
  )
}

/** Closed fence: parse once; invalid JSON keeps the plain code-block fallback, valid specs get the shell + runtime card. */
function renderClosedBlock({ language, code, conversationId, chrome, readOnlyPreview, pinned, ctx, latestStateRef }: {
  language: string
  code: string
  conversationId: number | undefined
  chrome: Chrome
  readOnlyPreview: boolean
  pinned: ReturnType<typeof usePinnedCards>
  ctx: ReturnType<typeof usePluginContext>
  latestStateRef: MutableRefObject<Readonly<Record<string, unknown>> | undefined>
}): ReactNode {
  const spec = asPlainObject(parseJson(code))
  if (spec === null) {
    return chrome === 'embedded'
      ? <pre className="code-block-pre code-block-pre-flush selectable jr-embedded-fallback-pre"><code>{code}</code></pre>
      : <div className="code-block-wrap jr-fallback-wrap"><pre className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre></div>
  }

  return (
    <JsonCardEntry
      spec={spec} code={code} language={language} conversationId={conversationId} chrome={chrome} latestStateRef={latestStateRef}
      readOnlyPreview={readOnlyPreview} pinned={pinned} onStateChange={(state) => { latestStateRef.current = state }}
      onPinned={() => {
        // Pinning is the explicit user gesture that opens the right-stage workbench on the new entry.
        ctx.openWorkbench(PINNED_CARDS_PANEL_ID, { [PINNED_ENTRY_PARAM]: computeCardId(code, conversationId) })
      }}
    />
  )
}

function parseJson(code: string): unknown {
  try { return JSON.parse(code) as unknown } catch { return null }
}

function JsonCardEntry({ spec, code, language, conversationId, chrome, readOnlyPreview, pinned, onPinned, onStateChange, latestStateRef }: {
  spec: Record<string, unknown>
  code: string
  language: string
  conversationId: number | undefined
  chrome: Chrome
  readOnlyPreview: boolean
  pinned: ReturnType<typeof usePinnedCards>
  onPinned: () => void
  onStateChange: (state: Readonly<Record<string, unknown>>) => void
  latestStateRef: MutableRefObject<Readonly<Record<string, unknown>> | undefined>
}): ReactNode {
  const locale = usePluginLocale()
  const cardId = useMemo(() => computeCardId(code, conversationId), [code, conversationId])
  const normalized = useMemo(() => normalizeSpec(spec, locale), [spec, locale])
  // Only `$state` keys the spec binds to a control may become reusable parameters; derived values
  // (state:set from $row/$category/$selection) stay runtime-only (#111-1).
  const bindKeys = useMemo(() => collectBindKeys(normalized.root), [normalized.root])
  const isPinned = pinned.isPinned(cardId)
  // No conversation scope means the pin could not persist; hide the control instead of failing silently (#111-2).
  const canPin = conversationId !== undefined
  // The runtime card is mounted only for a valid root; a degraded / empty root renders a Callout instead
  // and must not keep a Refresh control published by the *previous* spec (#275).
  const cardMounted = normalized.root !== null && !isDegradedNode(normalized.root)
  const refresh = useRefreshControl(cardMounted)
  const onTogglePin = useCallback(() => {
    if (isPinned) { pinned.unpin(cardId); return }
    pinned.pin({ id: cardId, title: derivePinnedTitle(spec, language || 'ui'), code, params: latestStateRef.current, bindKeys })
    onPinned()
  }, [isPinned, pinned, cardId, spec, language, code, latestStateRef, bindKeys, onPinned])

  let body: ReactNode
  if (normalized.root === null) {
    body = null
  } else if (!cardMounted) {
    const reason = typeof normalized.root.props['reason'] === 'string' ? normalized.root.props['reason'] : shellTr(locale, 'unknownReason')
    body = <Callout tone="warn" title={shellTr(locale, 'invalidSpecTitle')}><span>{reason}</span></Callout>
  } else {
    body = (
      <JsonCardView
        spec={spec} code={code} conversationId={conversationId} chrome="embedded" readOnlyPreview={readOnlyPreview}
        onRefreshStateChange={refresh.setRuntimeState} refreshHandleRef={refresh.handleRef} onStateChange={onStateChange}
      />
    )
  }

  return (
    <CardShell
      cardId={cardId} code={code} data={spec} title={derivePinnedTitle(spec, shellTr(locale, 'viewLabel'))}
      readOnlyPreview={readOnlyPreview} embedded={chrome === 'embedded'} pinned={isPinned} canPin={canPin} onTogglePin={onTogglePin}
      extraToolbar={refresh.control !== null ? <RefreshButton control={refresh.control} /> : null}
    >
      {body}
    </CardShell>
  )
}

/**
 * Bridges the runtime's `onRefreshStateChange` + `refreshHandleRef` into one toolbar control.
 * `active` is false whenever the runtime card is not mounted (degraded / empty root, spec switch): the
 * runtime never reports on unmount, so the previous spec's state and handle are discarded here instead
 * of leaking a stale Refresh button into the next card (#275).
 */
function useRefreshControl(active: boolean): { setRuntimeState: (state: CardRefreshState) => void; handleRef: MutableRefObject<(() => Promise<boolean>) | null>; control: RefreshControl | null } {
  const [runtimeState, setRuntimeStateInner] = useState<CardRefreshState | null>(null)
  const handleRef = useRef<(() => Promise<boolean>) | null>(null)
  // Track `active` during render so child effects (which run before this component's effects) already see
  // the current value; the effect below only performs the reset side effects on the false edge.
  const prevActiveRef = useRef(active)
  const activeRef = useRef(active)
  activeRef.current = active
  useEffect(() => {
    if (active === prevActiveRef.current) return
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (active || !wasActive) return
    // Card left the render path: drop its published state and imperative handle so nothing from the
    // previous spec can be clicked or observed by the next card.
    handleRef.current = null
    setRuntimeStateInner(null)
  }, [active])
  const setRuntimeState = useCallback((state: CardRefreshState) => { if (activeRef.current) setRuntimeStateInner(state) }, [])
  const onRefresh = useCallback(() => { void handleRef.current?.() }, [])
  const control: RefreshControl | null = active && runtimeState !== null && runtimeState.available
    ? { ...runtimeState, onRefresh }
    : null
  return { setRuntimeState, handleRef, control }
}

function RefreshButton({ control }: { control: RefreshControl }): ReactNode {
  const locale = usePluginLocale()
  return (
    <Tooltip content={control.error ?? shellTr(locale, control.refreshing ? 'refreshing' : 'refresh')}>
      <IconButton
        variant="ghost" size="xs" icon="refresh-cw" pending={control.refreshing} disabled={control.refreshing}
        label={shellTr(locale, 'refresh')} onClick={control.onRefresh}
      />
    </Tooltip>
  )
}
