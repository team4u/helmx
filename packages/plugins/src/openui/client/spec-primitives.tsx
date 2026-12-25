import { isElementNode, type ElementNode } from '@openuidev/lang-core'
import { type ComponentType, type ReactNode } from 'react'
import { Callout, ViewBoundary } from '@helmx/ui'
import { contentSchemas } from '../content-contract.js'
import { createClientCatalog } from './spec-action.ts'
import { checkAction, controlProps, singleStep } from '../program.js'
import type { ComponentName } from '../library.js'
import { Content } from './content.tsx'
import { eventValues } from './events.ts'
import type { ControlNode, SpecRenderContext } from './primitive-context.ts'
import { BarListImpl, CalloutImpl, KeyValueListImpl, MarkdownImpl, MetricCardImpl, StepsImpl } from './primitives-display.tsx'
import { ButtonImpl, CheckboxGroupImpl, SelectImpl, SwitchImpl, TextInputImpl } from './primitives-interactive.tsx'
import { SchemaFormImpl } from './primitive-schema-form.tsx'
import { TableImpl } from './table.tsx'
import { BarChartImpl, DonutChartImpl, HeatmapImpl, LineChartImpl, ProgressImpl, SparklineImpl, TrendImpl } from './charts.tsx'

export interface SpecImplProps {
  node: ControlNode
  ctx: SpecRenderContext
  resolved: Record<string, unknown>
}
type ContentName = keyof typeof contentSchemas
type BusinessName = Exclude<ComponentName, ContentName>
const components: Record<BusinessName, ComponentType<SpecImplProps>> = {
  Markdown: MarkdownImpl,
  Metric: MetricCardImpl,
  KeyValue: KeyValueListImpl,
  Callout: CalloutImpl,
  Steps: StepsImpl,
  BarList: BarListImpl,
  TextInput: TextInputImpl,
  Select: SelectImpl,
  Switch: SwitchImpl,
  CheckboxGroup: CheckboxGroupImpl,
  Button: ButtonImpl,
  Table: TableImpl,
  SchemaForm: SchemaFormImpl,
  LineChart: LineChartImpl,
  BarChart: BarChartImpl,
  DonutChart: DonutChartImpl,
  Sparkline: SparklineImpl,
  Progress: ProgressImpl,
  Heatmap: HeatmapImpl,
  Trend: TrendImpl,
}

function ElementView({ node, ctx, headerActions }: { node: ElementNode; ctx: SpecRenderContext; headerActions?: ReactNode }): ReactNode {
  const name = node.typeName
  const control = controlProps(node, key => ctx.getState?.(key))
  const props = ctx.scope['$row'] ? (eventValues(control.props, ctx.scope) as Record<string, unknown>) : control.props
  const bind = control.bind
  if (Object.hasOwn(contentSchemas, name))
    return (
      <Content
        name={name as ContentName}
        props={props}
        headerActions={headerActions}
        render={nodes => ctx.renderChildren(nodes)}
        readOnly={!!ctx.readOnly}
        setValue={value => {
          if (bind && !ctx.readOnly) ctx.setState?.(bind, value)
        }}
      />
    )
  if (!Object.hasOwn(components, name)) return <Callout tone="err">{name}</Callout>
  const Impl = components[name as BusinessName]
  const resolved: Record<string, unknown> = { ...props, ...(props['config'] as Record<string, unknown>), ...(bind ? { bind } : {}) }
  let identity = name
  if (name === 'TextInput' && resolved['secret'] === true) {
    const step = singleStep(resolved['action'])
    const id = step.type === 'custom_action' ? String(step.params['actionId']) : ''
    try {
      if (!ctx.getActionManifest) throw new Error('Action catalog unavailable')
      checkAction(step, {}, createClientCatalog(ctx.getActionManifest), true)
    } catch (error) {
      return <Callout tone="err">{String(error)}</Callout>
    }
    identity = `secret:${id}`
  }
  return <Impl key={identity} node={{ props: resolved }} ctx={ctx} resolved={resolved} />
}

export function SpecNodeList({ nodes, ctx, headerActions }: { nodes: unknown; ctx: SpecRenderContext; headerActions?: ReactNode }): ReactNode {
  const list = Array.isArray(nodes) ? nodes.flat() : [nodes]
  return list.map((node, index) => {
    if (!isElementNode(node)) return null
    const path = `${ctx.controlId ?? ''}/${node.componentId ?? node.typeName}:${index}`
    const child: SpecRenderContext = {
      ...ctx,
      controlId: path,
      renderChildren: (children, scope) => {
        if (scope) return ctx.renderChildren(children, scope)
        const tabs = node.props['tabs'] as { children: unknown }[] | undefined
        const parent = tabs ? { ...child, controlId: `${path}/tab:${tabs.findIndex(tab => tab.children === children)}` } : child
        return <SpecNodeList nodes={children} ctx={parent} />
      },
    }
    return (
      <ViewBoundary label={node.typeName} key={path}>
        <ElementView node={node} ctx={child} headerActions={headerActions} />
      </ViewBoundary>
    )
  })
}
