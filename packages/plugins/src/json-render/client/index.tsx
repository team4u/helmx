/** builtin:json-render client component: safe JSON card rendering for ```ui chat code blocks. */
import { useCallback, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import './styles.css'
import { Callout, IconButton, Tooltip } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { isDegradedNode, normalizeSpec } from './spec-normalize.ts'
import { JsonCardView, type CardRefreshState } from './card-view.tsx'
import { JsonRenderStreamCodeBlock } from './stream.tsx'
import { CardShell } from './card-shell.tsx'
import { shellTr } from './shell-copy.ts'
import { asPlainObject } from './primitive-context.ts'
import { PINNED_CARDS_PANEL_ID, PINNED_ENTRY_PARAM, computeCardId, derivePinnedTitle } from './workspace/pinned-model.ts'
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
  const pinned = usePinnedCards(conversationId)
  const latestStateRef = useRef<Readonly<Record<string, unknown>> | undefined>(undefined)

  // Streaming / interrupted fences never mount the interactive card view (zero interaction before completion).
  if (streaming || interrupted) {
    return <JsonRenderStreamCodeBlock language={language} code={code} chrome={chrome} streaming={streaming} interrupted={interrupted} />
  }

  const spec = asPlainObject(parseJson(code))
  if (spec === null) {
    return chrome === 'embedded'
      ? <pre className="code-block-pre code-block-pre-flush selectable jr-embedded-fallback-pre"><code>{code}</code></pre>
      : <div className="code-block-wrap jr-fallback-wrap"><pre className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre></div>
  }

  const cardId = computeCardId(code, conversationId)
  const isPinned = pinned.isPinned(cardId)
  return (
    <JsonCardEntry
      spec={spec} code={code} cardId={cardId} conversationId={conversationId} chrome={chrome}
      readOnlyPreview={readOnlyPreview} pinned={isPinned} onStateChange={(state) => { latestStateRef.current = state }}
      onTogglePin={() => {
        if (isPinned) { pinned.unpin(cardId); return }
        // Only user-bound `$state` values reported so far become parameters (the model filters secrets).
        pinned.pin({ id: cardId, title: derivePinnedTitle(spec, language || 'ui'), code, params: latestStateRef.current })
        // Pinning is the explicit user gesture that opens the right-stage workbench on the new entry.
        ctx.openWorkbench(PINNED_CARDS_PANEL_ID, { [PINNED_ENTRY_PARAM]: cardId })
      }}
    />
  )
}

function parseJson(code: string): unknown {
  try { return JSON.parse(code) as unknown } catch { return null }
}

function JsonCardEntry({ spec, code, cardId, conversationId, chrome, readOnlyPreview, pinned, onTogglePin, onStateChange }: {
  spec: Record<string, unknown>
  code: string
  cardId: string
  conversationId: number | undefined
  chrome: Chrome
  readOnlyPreview: boolean
  pinned: boolean
  onTogglePin: () => void
  onStateChange: (state: Readonly<Record<string, unknown>>) => void
}): ReactNode {
  const locale = usePluginLocale()
  const normalized = useMemo(() => normalizeSpec(spec, locale), [spec, locale])
  const refresh = useRefreshControl()

  let body: ReactNode
  if (normalized.root === null) {
    body = null
  } else if (isDegradedNode(normalized.root)) {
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
      readOnlyPreview={readOnlyPreview} embedded={chrome === 'embedded'} pinned={pinned} onTogglePin={onTogglePin}
      extraToolbar={refresh.control !== null ? <RefreshButton control={refresh.control} /> : null}
    >
      {body}
    </CardShell>
  )
}

/** Bridges the runtime's `onRefreshStateChange` + `refreshHandleRef` into one toolbar control. */
function useRefreshControl(): { setRuntimeState: (state: CardRefreshState) => void; handleRef: MutableRefObject<(() => Promise<boolean>) | null>; control: RefreshControl | null } {
  const [runtimeState, setRuntimeState] = useState<CardRefreshState | null>(null)
  const handleRef = useRef<(() => Promise<boolean>) | null>(null)
  const onRefresh = useCallback(() => { void handleRef.current?.() }, [])
  const control: RefreshControl | null = runtimeState !== null && runtimeState.available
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
