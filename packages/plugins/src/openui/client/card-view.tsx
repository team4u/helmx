import type { ReactNode } from 'react'
import { Callout } from '@helmx/ui'
import { CodeBlockView } from '@helmx/plugin-client'
import { useCardProgram, type CardProgram } from './use-card-program.ts'
import type { SpecRenderContext } from './primitive-context.ts'
import { useCardRuntime, type StateMap } from './card-runtime.ts'
import { shellTr } from './shell-copy.ts'
import { issueSummary, renderDiagnostic } from './shell-feedback.ts'
import { SpecNodeList } from './spec-primitives.tsx'

export interface OpenUiCardViewProps {
  code: string
  conversationId?: number
  chrome?: 'standalone' | 'embedded'
  readOnlyPreview?: boolean
  streaming?: boolean
  initialState?: Record<string, unknown>
  onStateChange?: (state: StateMap) => void
  headerActions?: ReactNode
}

export function OpenUiCardView(props: OpenUiCardViewProps): ReactNode {
  const result = useCardProgram(props.code, props.conversationId, props.initialState, props.streaming)
  const runtime = useCardRuntime(result, props)
  return <PreparedCardView {...props} result={result} runtime={runtime} />
}

export function PreparedCardView({ result, runtime, code, conversationId, readOnlyPreview, streaming, chrome, headerActions }:
  OpenUiCardViewProps & { result: CardProgram; runtime: ReturnType<typeof useCardRuntime> }) {
  const { root, notice, failed, refreshing, controls } = runtime
  const { locale, readOnly } = controls
  if (result.waiting || (streaming && !result.ready))
    return <CodeBlockView.Pending label={shellTr(locale, 'pending')} title={result.pendingTitle} />
  const block = { code, language: 'ui', conversationId, readOnlyPreview }
  if (result.paramError) return <CodeBlockView.Failure {...block} summary={shellTr(locale, 'paramsFailed')}
    diagnostic="invalid_saved_parameters" localDetail={result.paramError} />
  if (!result.ready) {
    const errors = result.issues.filter(issue => issue.severity === 'error')
    const diagnostic = errors.map(issue => `L${issue.line}:${issue.column} · ${issue.code} · ${issue.path} · ${issue.message} · ${issue.suggestion}`).join('\n') || 'Missing root'
    return <CodeBlockView.Failure {...block} summary={shellTr(locale, issueSummary(errors[0]?.code))} diagnostic={diagnostic}
      sensitiveSource={errors.some(issue => issue.code === 'invalid_secret')} />
  }
  if (!root) return <CodeBlockView.Failure {...block} summary={shellTr(locale, 'runtimeFailed')}
    diagnostic={renderDiagnostic(runtime.error!)} localDetail={runtime.error} />
  const ctx: SpecRenderContext = {
    ...controls, scope: {},
    renderChildren: (nodes, scope) => <SpecNodeList nodes={nodes} ctx={scope ? { ...ctx, scope, readOnly: true } : ctx} />,
  }
  const view = (
    <div key={`${conversationId}:${streaming ? result.program : code}`} className={chrome === 'embedded' ? 'openui-card-wrap openui-card-wrap--embedded' : 'openui-card-wrap'}
      inert={readOnly || undefined} data-openui-refreshing={refreshing || undefined}>
      {notice && <Callout tone={notice.tone === 'error' ? 'err' : 'info'}>{notice.message}</Callout>}
      {failed && <CodeBlockView.Failure {...block} diagnostic={failed.diagnostic} localDetail={failed.message}
        summary={shellTr(locale, failed.key === 'refresh' ? 'refreshFailed' : failed.key === 'edit' ? 'runtimeFailed' : 'actionFailed')} />}
      <SpecNodeList nodes={[root]} ctx={ctx} headerActions={headerActions} />
    </div>
  )
  return streaming ? <div inert aria-busy="true">{view}</div> : view
}
