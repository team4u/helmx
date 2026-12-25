/** @json-render standard primitive dispatcher (29 built-in components, Fast Refresh compliant). */
import { Component, useRef, type ComponentType, type ErrorInfo, type ReactNode } from 'react'
import { Callout } from '@helmx/ui'
import { jrTr, jsonRenderUnknownComponent } from './copy.ts'
import { isDegradedNode, type NormalizedSpecNode } from './spec-normalize.ts'
import { useVisibleResult } from './use-control-controller.ts'
import { resolveComponentProps } from './prop-resolver.ts'
import type { SpecRenderContext } from './primitive-context.ts'
import {
  AccordionImpl, BadgeImpl, BarListImpl, CalloutImpl, CardImpl, KeyValueListImpl,
  MarkdownImpl, MetricCardImpl, MetricGridImpl, StackImpl, StepsImpl, TextImpl,
} from './primitives-display.tsx'
import {
  ActionBarImpl, ButtonImpl, CheckboxGroupImpl, SelectImpl, SlotImpl, SwitchImpl, TabsImpl, TextInputImpl,
} from './primitives-interactive.tsx'
import { SchemaFormImpl } from './primitive-schema-form.tsx'
import { TableImpl } from './table.tsx'
// charts.tsx owns `import './charts.css'` (#75); the registry must not import it again.
import {
  BarChartImpl, DonutChartImpl, HeatmapImpl, LineChartImpl, ProgressImpl, SparklineImpl, TrendImpl,
} from './charts.tsx'

export type { SpecRenderContext }

interface SpecNodeProps { node: NormalizedSpecNode; ctx: SpecRenderContext }
export interface SpecImplProps extends SpecNodeProps { resolved: Record<string, unknown> }

/** Table-driven component registry guarded by `Object.hasOwn` so prototype keys degrade safely. */
const SPEC_IMPLS: Readonly<Record<string, ComponentType<SpecImplProps>>> = {
  Stack: StackImpl, Card: CardImpl, Text: TextImpl, Badge: BadgeImpl, Markdown: MarkdownImpl,
  MetricGrid: MetricGridImpl, MetricCard: MetricCardImpl, KeyValueList: KeyValueListImpl,
  Callout: CalloutImpl, Steps: StepsImpl, BarList: BarListImpl, Table: TableImpl, Accordion: AccordionImpl,
  TextInput: TextInputImpl, Select: SelectImpl, Switch: SwitchImpl, CheckboxGroup: CheckboxGroupImpl,
  Button: ButtonImpl, ActionBar: ActionBarImpl, Tabs: TabsImpl, Slot: SlotImpl, SchemaForm: SchemaFormImpl,
  LineChart: LineChartImpl, BarChart: BarChartImpl, DonutChart: DonutChartImpl, Sparkline: SparklineImpl,
  Progress: ProgressImpl, Heatmap: HeatmapImpl, Trend: TrendImpl,
}

/** Resolve props inside the per-node error boundary so a throwing computed expression degrades only this node. */
function SpecResolvedNode({ Impl, node, ctx }: { Impl: ComponentType<SpecImplProps>; node: NormalizedSpecNode; ctx: SpecRenderContext }): ReactNode {
  // Evaluation may clone arrays. Keep unaffected props stable so tables only reset row state on a dataset change.
  const previous = useRef<{ component: string; scope: SpecRenderContext['scope']; raw: NormalizedSpecNode['props']; resolved: Record<string, unknown> } | null>(null)
  const cached = node.component === 'Table' && previous.current?.component === node.component && previous.current.scope === ctx.scope
    ? previous.current
    : undefined
  const resolved = cached?.raw === node.props ? cached.resolved : resolveComponentProps(node.component, node.props, ctx.scope, cached)
  previous.current = { component: node.component, scope: ctx.scope, raw: node.props, resolved }
  return <Impl node={node} ctx={ctx} resolved={resolved} />
}


function PrimitiveCrashDiagnostic({ locale, message }: { locale: SpecRenderContext['locale']; message: string }): ReactNode {
  return (
    <Callout tone="err" title={jrTr(locale, 'Component failed to render', '组件渲染失败')}>
      <span className="selectable">{message}</span>
    </Callout>
  )
}

/**
 * Per-node error boundary: a throwing component degrades to a local diagnostic and keeps its siblings
 * alive (local diagnostics instead of taking the whole card down).
 */
class SpecNodeBoundary extends Component<{ locale: SpecRenderContext['locale']; children: ReactNode }, { error: string | undefined }> {
  override state = { error: undefined as string | undefined }
  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('[json-render] primitive crashed', error, info.componentStack)
  }
  override render(): ReactNode {
    if (this.state.error !== undefined) {
      return <PrimitiveCrashDiagnostic locale={this.props.locale} message={this.state.error} />
    }
    return this.props.children
  }
}

function SpecNodeView({ node, ctx }: SpecNodeProps): ReactNode {
  // A predicate that throws degrades the node to a local diagnostic (#176): it must not be shown (it may be an
  // action meant to stay hidden) and must not vanish silently. Rendered in place — never `notify` — so a broken
  // predicate cannot fan out a notification on every render.
  const visibleResult = useVisibleResult(node, ctx)
  if (visibleResult.error !== undefined) {
    return (
      <div role="status">
        <Callout tone="warn">
          <strong>{jrTr(ctx.locale, 'Invalid visible condition', 'visible 条件无效')}</strong>
          <span className="selectable"> {visibleResult.error}</span>
        </Callout>
      </div>
    )
  }
  if (!visibleResult.visible) return null
  // Local degradation (#118): the normalizer already localized `props.reason` to ctx.locale, so render it
  // verbatim. This is a sentinel node, never a registry component, hence its own branch before the lookup.
  if (isDegradedNode(node)) {
    const reason = typeof node.props['reason'] === 'string' ? node.props['reason'] : jrTr(ctx.locale, 'This part of the card is invalid', '卡片的此部分无效')
    return <div role="status"><Callout tone="warn"><span className="selectable">{reason}</span></Callout></div>
  }
  if (!Object.hasOwn(SPEC_IMPLS, node.component)) {
    return <Callout tone="warn"><span>{jsonRenderUnknownComponent(node.component, ctx.locale)}</span></Callout>
  }
  const Impl = SPEC_IMPLS[node.component]!
  return <SpecNodeBoundary locale={ctx.locale}><SpecResolvedNode Impl={Impl} node={node} ctx={ctx} /></SpecNodeBoundary>
}

export function SpecNodeList({ nodes, ctx }: { nodes: NormalizedSpecNode[]; ctx: SpecRenderContext }): ReactNode {
  return <>{nodes.map((child, i) => <SpecNodeView key={i} node={child} ctx={ctx} />)}</>
}
