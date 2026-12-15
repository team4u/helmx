/** @json-render standard primitive dispatcher (22 built-in components, Fast Refresh compliant). */
import type { ComponentType, ReactNode } from 'react'
import { Callout } from '@helmx/ui'
import { jsonRenderUnknownComponent } from './copy.ts'
import type { NormalizedSpecNode } from './spec-normalize.ts'
import type { SpecRenderContext } from './primitive-context.ts'
import {
  AccordionImpl, BadgeImpl, BarListImpl, CalloutImpl, CardImpl, KeyValueListImpl,
  MarkdownImpl, MetricCardImpl, MetricGridImpl, StackImpl, StepsImpl, TableImpl, TextImpl,
} from './primitives-display.tsx'
import {
  ActionBarImpl, ButtonImpl, CheckboxGroupImpl, SelectImpl, SlotImpl, SwitchImpl, TabsImpl, TextInputImpl,
} from './primitives-interactive.tsx'
import { SchemaFormImpl } from './primitive-schema-form.tsx'

export type { SpecRenderContext } from './primitive-context.ts'

interface SpecImplProps { node: NormalizedSpecNode; ctx: SpecRenderContext }

/** Table-driven component registry guarded by `Object.hasOwn` so prototype keys degrade safely. */
const SPEC_IMPLS: Readonly<Record<string, ComponentType<SpecImplProps>>> = {
  Stack: StackImpl, Card: CardImpl, Text: TextImpl, Badge: BadgeImpl, Markdown: MarkdownImpl,
  MetricGrid: MetricGridImpl, MetricCard: MetricCardImpl, KeyValueList: KeyValueListImpl,
  Callout: CalloutImpl, Steps: StepsImpl, BarList: BarListImpl, Table: TableImpl, Accordion: AccordionImpl,
  TextInput: TextInputImpl, Select: SelectImpl, Switch: SwitchImpl, CheckboxGroup: CheckboxGroupImpl,
  Button: ButtonImpl, ActionBar: ActionBarImpl, Tabs: TabsImpl, Slot: SlotImpl, SchemaForm: SchemaFormImpl,
}

function SpecNodeView({ node, ctx }: SpecImplProps): ReactNode {
  if (!Object.hasOwn(SPEC_IMPLS, node.component)) {
    return <Callout tone="warn"><span>{jsonRenderUnknownComponent(node.component, ctx.locale)}</span></Callout>
  }
  const Impl = SPEC_IMPLS[node.component]!
  return <Impl node={node} ctx={ctx} />
}

export function SpecNodeList({ nodes, ctx }: { nodes: NormalizedSpecNode[]; ctx: SpecRenderContext }): ReactNode {
  return <>{nodes.map((child, i) => <SpecNodeView key={i} node={child} ctx={ctx} />)}</>
}
