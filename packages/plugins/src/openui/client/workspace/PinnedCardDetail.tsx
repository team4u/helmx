/**
 * Reopened pinned card detail inside the workbench panel: renders the saved spec snapshot with the
 * persisted `$state` parameters injected once at mount. Nothing executes until the user clicks; the
 * card is a live render of the snapshot, not a replay of historical actions.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, IconButton, PaneToolbar, Tooltip } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { JsonCardView } from '../card-view.tsx'
import { shellTr } from '../shell-copy.ts'
import { normalizeSpec } from '../spec-normalize.ts'
import type { PinnedCardEntry } from './pinned-model.ts'
import { ParamsEditorDialog } from './ParamsEditorDialog.tsx'

export function PinnedCardDetail({ entry, conversationId, onBack, onSaveParams }: {
  entry: PinnedCardEntry
  conversationId: number
  onBack: () => void
  onSaveParams: (params: Readonly<Record<string, unknown>>) => void
}): ReactNode {
  const locale = usePluginLocale()
  const [paramsOpen, setParamsOpen] = useState(false)
  const latestStateRef = useRef<Readonly<Record<string, unknown>>>(entry.params)

  const spec = useMemo(() => {
    try {
      const value = JSON.parse(entry.code) as unknown
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
    } catch { return null }
  }, [entry.code])
  // Stable identity per entry: `JsonCardView` reads `initialState` once at mount, so a fresh object every
  // render would only churn its memoised initial scope without ever re-applying the params.
  const initialState = useMemo(() => ({ ...entry.params }), [entry.params])
  const normalized = useMemo(() => (spec === null ? null : normalizeSpec(spec, locale)), [spec, locale])

  const header = (
    <PaneToolbar
      surface="transparent" border="bottom" density="compact"
      start={<IconButton variant="ghost" size="sm" icon="arrow-left" label={shellTr(locale, 'pinnedClose')} onClick={onBack} />}
      meta={<span className="jr-wb-detail-title truncate">{entry.title}</span>}
      actions={
        <>
          <Tooltip content={shellTr(locale, 'pinnedSaveParams')}>
            <Button variant="secondary" size="sm" icon="save" aria-label={shellTr(locale, 'pinnedSaveParams')} onClick={() => setParamsOpen(true)}>
              <span className="pane-action-label">{shellTr(locale, 'pinnedSaveParams')}</span>
            </Button>
          </Tooltip>
        </>
      }
    />
  )

  let body: ReactNode
  if (spec === null || normalized === null) {
    body = <pre className="jr-shell-pre selectable" tabIndex={0}><code>{entry.code}</code></pre>
  } else if (normalized.degraded) {
    body = <JsonCardView key={entry.id} spec={spec} code={entry.code} conversationId={conversationId} chrome="embedded" initialState={initialState} />
  } else {
    body = (
      <JsonCardView
        // Keyed by entry so switching the open pinned card remounts the runtime: `$state` / `$result` /
        // refresh state of the previous card must never bleed into the next one (same class as #275).
        key={entry.id}
        spec={spec} code={entry.code} conversationId={conversationId} chrome="embedded"
        initialState={initialState}
        onStateChange={(state) => { latestStateRef.current = state }}
      />
    )
  }

  return (
    <div className="jr-wb-detail" data-entry-id={entry.id}>
      {header}
      <div className="jr-wb-detail-hint">{shellTr(locale, 'pinnedReadOnlyHint')}</div>
      <div className="jr-wb-detail-body">{body}</div>
      <ParamsEditorDialog
        open={paramsOpen} onOpenChange={setParamsOpen}
        initialParams={latestStateRef.current}
        onSave={(next) => { latestStateRef.current = next; onSaveParams(next) }}
      />
    </div>
  )
}
