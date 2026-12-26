import { useId, useState, type ReactNode } from 'react'
import { Map as MapIcon } from 'lucide-react'
import type { z } from 'zod/v4'
import {
  Badge, Card, Checkbox, HelmxIcon, ScreenSection, Stack, Tabs, TabsContent, TabsList, TabsTrigger,
  useUiLocale, type HelmxIconName,
} from '@helmx/ui'
import { contentSchemas } from '../content-contract.js'
import './content.css'

type Schemas = typeof contentSchemas
type Props<K extends keyof Schemas> = z.infer<Schemas[K]>
type ContentNode = { [K in keyof Schemas]: { name: K; props: Props<K> } }[keyof Schemas]

export interface ContentProps {
  name: keyof Schemas
  props: Record<string, unknown>
  headerActions?: ReactNode
  render: (children: unknown) => ReactNode
  readOnly: boolean
  setValue: (value: unknown) => void
}

function ContentIcon({ name, tone = 'neutral' }: Props<'Icon'>) {
  const icon = contentSchemas.Icon.shape.name.parse(name)
  return (
    <span aria-hidden="true" className="openui-icon" data-tone={tone}>
      {icon === 'map'
        ? <MapIcon size={18} strokeWidth={1.75} />
        : <HelmxIcon name={icon satisfies HelmxIconName} size={18} />}
    </span>
  )
}

function ContentBadge({ text, tone }: Props<'Badge'>) {
  return <Badge tone={tone} className="openui-badge">{text}</Badge>
}

function ItemText({ title, description }: Pick<Props<'ListItem'>, 'title' | 'description'>) {
  return (
    <span className="openui-item-text">
      <span className="openui-heading">{title}</span>
      {description && <span className="openui-muted">{description}</span>}
    </span>
  )
}

function ChoiceGroup({ options, value, readOnly, setValue }: Props<'ChoiceGroup'> & Pick<ContentProps, 'readOnly' | 'setValue'>) {
  const group = useId()
  const zh = useUiLocale() === 'zh-CN'
  const multiple = Array.isArray(value)
  return (
    <Stack gap="md" role={multiple ? 'group' : 'radiogroup'}
      aria-label={multiple ? (zh ? '多选' : 'Select multiple') : (zh ? '单选' : 'Select one')}>
      {options.map(option => {
        const copy = (
          <>
            <ItemText title={option.label} description={option.description} />
            {option.badge && <ContentBadge text={option.badge} tone={option.tone} />}
          </>
        )
        if (multiple) {
          const checked = value.includes(option.value)
          return (
            <Checkbox key={option.value} className="openui-check" label={copy} disabled={readOnly} checked={checked}
              onChange={next => setValue(next ? [...value, option.value] : value.filter(item => item !== option.value))} />
          )
        }
        return (
          <label key={option.value} className="openui-radio">
            <input type="radio" name={group} value={option.value} checked={value === option.value}
              disabled={readOnly} onChange={() => setValue(option.value)} />
            {copy}
          </label>
        )
      })}
    </Stack>
  )
}

function ContentTabs({ tabs, render }: Props<'Tabs'> & Pick<ContentProps, 'render'>) {
  const zh = useUiLocale() === 'zh-CN'
  const [selected, setSelected] = useState('0')
  const current = tabs[Number(selected)] ? selected : '0'
  const [visited, setVisited] = useState(() => new Set(['0']))
  return (
    <Tabs variant="segmented" size="sm" value={current} onValueChange={next => { setVisited(prev => new Set([...prev,next])); setSelected(next) }} className="openui-tabs">
      <TabsList scrollable aria-label={zh ? '内容视图' : 'Content views'}>
        {tabs.map(({ label }, i) => <TabsTrigger key={i} value={String(i)}>{label}</TabsTrigger>)}
      </TabsList>
      {tabs.map(({ children }, i) => (
        <TabsContent key={i} value={String(i)} forceMount hidden={String(i) !== current} inert={String(i) !== current}>
          {visited.has(String(i)) && <Stack gap="md">{render(children)}</Stack>}
        </TabsContent>
      ))}
    </Tabs>
  )
}

export function Content(input: ContentProps): ReactNode {
  // The host validates evaluated props against the schema selected by name.
  const { name, props } = input as ContentProps & ContentNode
  const { render, readOnly, setValue } = input
  switch (name) {
    case 'Card':
      return <Card className="openui-card" title={props.title} actions={input.headerActions}>{render(props.children)}</Card>
    case 'Row':
    case 'Column': {
      const { grow, gap, align, justify, wrap } = props.config ?? {}
      const row = name === 'Row'
      return (
        <Stack direction={row ? 'horizontal' : 'vertical'} gap={gap ?? 'sm'} align={align ?? (row ? 'center' : 'stretch')}
          justify={justify} wrap={wrap} className={grow ? 'openui-grow' : undefined}>
          {render(props.children)}
        </Stack>
      )
    }
    case 'Grid':
      return <div className="openui-grid" data-columns={props.columns}>{render(props.children)}</div>
    case 'Box':
      return <Stack className="openui-box">{render(props.children)}</Stack>
    case 'Text':
      return <div className="openui-text" data-variant={props.variant ?? 'body'}>{props.text === undefined ? null : String(props.text)}</div>
    case 'Icon':
      return <ContentIcon {...props} />
    case 'Badge':
      return <ContentBadge {...props} />
    case 'Divider':
      return <div className="openui-divider" role="separator" />
    case 'ListItem':
      return (
        <Stack direction="horizontal" align="center" className="openui-item">
          {props.iconName && <ContentIcon name={props.iconName} />}
          <ItemText title={props.title} description={props.description} />
          {props.badgeText && <ContentBadge text={props.badgeText} tone={props.tone} />}
        </Stack>
      )
    case 'Tile':
      return (
        <Stack className="openui-box openui-tile">
          {props.iconName && <ContentIcon name={props.iconName} tone="accent" />}
          <ItemText title={props.title} description={props.description} />
        </Stack>
      )
    case 'ChoiceGroup':
      return <ChoiceGroup {...props} readOnly={readOnly} setValue={setValue} />
    case 'Accordion':
      return (
        <ScreenSection collapsible className="openui-accordion" title={props.title} defaultOpen={props.defaultOpen ?? false}>
          {render(props.children)}
        </ScreenSection>
      )
    case 'Tabs':
      return <ContentTabs tabs={props.tabs} render={render} />
  }
}
