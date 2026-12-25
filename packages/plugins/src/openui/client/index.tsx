import { useMemo, type ReactNode } from 'react'
import { CodeBlockView, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps, ToolViewProps } from '@helmx/protocol/browser'
import { inspectProgram } from '../program.js'
import { OpenUiCardView } from './card-view.tsx'
import { CardShell } from './card-shell.tsx'
import { shellTr } from './shell-copy.ts'
import { PINNED_CARDS_PANEL_ID, PINNED_ENTRY_PARAM, computeCardId, pinnedTitle } from './workspace/pinned-model.ts'
import { usePinnedCards } from './workspace/use-pinned-cards.ts'
import './styles.css'

type BlockProps = MarkdownCodeBlockProps & Pick<ToolViewProps, 'detail'>

export function OpenUiCodeBlock(props: BlockProps): ReactNode {
  const locale = usePluginLocale()
  const { code, conversationId, chrome, streaming, interrupted, readOnlyPreview } = props
  const block = { code, language: 'ui', conversationId, readOnlyPreview }
  if (streaming) return <OpenUiCardView {...block} streaming />
  if (interrupted) return <CodeBlockView.Failure {...block} summary={shellTr(locale, 'interrupted')} diagnostic="unclosed_fence" />
  return (
    <CodeBlockView.Boundary {...block} key={`${conversationId}:${code}`}>
      {readOnlyPreview ? <OpenUiCardView {...block} chrome={chrome} /> : <ConversationCard {...props} />}
    </CodeBlockView.Boundary>
  )
}

function ConversationCard({ code, conversationId, chrome, detail }: BlockProps): ReactNode {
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
      detail={detail} valid={ok} bindKeys={bindKeys} pinned={pinned}
      onTogglePin={ok && conversationId !== undefined ? (params) => {
        if (pinned) { store.unpin(id); return }
        if (store.pin({ code, title, params })) ctx.openWorkbench(PINNED_CARDS_PANEL_ID, { [PINNED_ENTRY_PARAM]: id })
      } : undefined}
    />
  )
}

export { OpenUiWorkbenchPanel } from './workspace/workbench.tsx'
