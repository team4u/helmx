import { useMemo, type ReactNode } from 'react'
import { Callout, ViewBoundary } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { inspectProgram } from '../program.js'
import { OpenUiCardView } from './card-view.tsx'
import { CardShell } from './card-shell.tsx'
import { shellTr } from './shell-copy.ts'
import { PINNED_CARDS_PANEL_ID, PINNED_ENTRY_PARAM, computeCardId, pinnedTitle } from './workspace/pinned-model.ts'
import { usePinnedCards } from './workspace/use-pinned-cards.ts'
import './styles.css'

export function OpenUiCodeBlock(props: MarkdownCodeBlockProps): ReactNode {
  const locale = usePluginLocale()
  const { code, conversationId, chrome, streaming, interrupted, readOnlyPreview } = props
  const label = shellTr(locale, 'viewLabel')
  // Only the host knows if the fence closed. Even a syntactically complete partial program is inert.
  return (
    <ViewBoundary label={label} key={`${conversationId}:${streaming ? 'stream' : interrupted ? 'interrupted' : code}`}>
      {interrupted && !streaming ? (
        <Callout tone="warn" title={shellTr(locale, 'interrupted')}>
          <pre className="openui-source selectable"><code>{code}</code></pre>
        </Callout>
      ) : streaming || readOnlyPreview ? (
        <div inert aria-busy={streaming}>
          <OpenUiCardView code={code} conversationId={conversationId} chrome={chrome} streaming={streaming} readOnlyPreview />
        </div>
      ) : <ConversationCard {...props} />}
    </ViewBoundary>
  )
}

function ConversationCard({ code, conversationId, chrome }: MarkdownCodeBlockProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const store = usePinnedCards(conversationId)
  const { ok, title: heading, bindKeys } = useMemo(() => inspectProgram(code), [code])
  const title = pinnedTitle(heading, shellTr(locale, 'viewLabel'))
  const id = computeCardId(code, conversationId)
  const pinned = store.entries.some((entry) => entry.id === id && entry.code === code)
  return (
    <CardShell
      cardId={id} title={title} code={code} conversationId={conversationId} embedded={chrome === 'embedded'}
      valid={ok} bindKeys={bindKeys} pinned={pinned}
      onTogglePin={ok && conversationId !== undefined ? (params) => {
        if (pinned) { store.unpin(id); return }
        if (store.pin({ code, title, params })) ctx.openWorkbench(PINNED_CARDS_PANEL_ID, { [PINNED_ENTRY_PARAM]: id })
      } : undefined}
    />
  )
}

export { OpenUiWorkbenchPanel } from './workspace/workbench.tsx'
