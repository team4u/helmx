import { isElementNode, type ElementNode } from '@openuidev/lang-core'
import { type ComponentType, type ReactNode } from 'react'
import { Callout, ViewBoundary } from '@helmx/ui'
import { contentSchemas } from '../content-contract.js'
import { checkAction, controlProps, singleStep } from '../program.js'
import type { ComponentName, ComponentProps } from '../library.js'
import { Content } from './content.tsx'
import { eventValues } from './events.ts'
import type { SpecRenderContext } from './primitive-context.ts'
import * as display from './primitives-display.tsx'
import * as charts from './charts.tsx'
import * as controls from './primitives-interactive.tsx'
import { SchemaFormImpl } from './primitive-schema-form.tsx'
import { TableImpl } from './table.tsx'

type ContentName = keyof typeof contentSchemas
type BusinessName = Exclude<ComponentName, ContentName>
type FlatProps<P> = P extends { config?: infer C } ? P & C : P
// The action plan is opaque to controls. Only the dispatcher interprets it.
type Values<K extends BusinessName> = Omit<FlatProps<ComponentProps<K>>, 'action'> & { bind?: string }
export interface SpecImplProps<K extends BusinessName = BusinessName> {
  node: { props: Record<string, unknown> & Values<K> }
  ctx: SpecRenderContext
}

const components = {
  ...display, ...charts, Table: TableImpl, SchemaForm: SchemaFormImpl,
  Button: controls.ButtonImpl,
  TextInput: controls.TextInputImpl,
  Switch: controls.SwitchImpl,
  Select: controls.SelectImpl,
  CheckboxGroup: controls.CheckboxGroupImpl,
} satisfies { [K in BusinessName]: ComponentType<SpecImplProps<K>> }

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
  const Impl = components[name as BusinessName] as ComponentType<SpecImplProps>
  const resolved: Record<string, unknown> = { ...props, ...(props['config'] as Record<string, unknown>), ...(bind ? { bind } : {}) }
  let identity = name
  if (name === 'TextInput' && resolved['secret'] === true) {
    const step = singleStep(resolved['action'])
    const id = step.type === 'custom_action' ? String(step.params['actionId']) : ''
    try {
      if (!ctx.catalog) throw new Error('Action catalog unavailable')
      checkAction(step, {}, ctx.catalog, true)
    } catch (error) {
      return <Callout tone="err">{String(error)}</Callout>
    }
    identity = `secret:${id}`
  }
  return <Impl key={identity} node={{ props: resolved }} ctx={ctx} />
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
