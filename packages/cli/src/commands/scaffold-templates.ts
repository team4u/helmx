/** Scaffold templates for `plugins init` (pure data module): minimal / full / app. */
export type ScaffoldTemplate = 'minimal' | 'full' | 'app'
export const SCAFFOLD_TEMPLATES: readonly ScaffoldTemplate[] = ['minimal', 'full', 'app']

export const SCAFFOLD_PLUGIN_JSON = (id: string, template: ScaffoldTemplate) =>
  `${JSON.stringify({ id, name: template === 'app' ? `${id} App` : `${id} Plugin`, version: '0.1.0', main: 'index.ts', ...(template !== 'minimal' ? { clientRoot: './client' } : {}) }, null, 2)}\n`

export const HELMX_SDK_TSCONFIG_PATHS: Readonly<Record<string, readonly string[]>> = {
  '@helmx/protocol': ['./.helmx/types/protocol/index.d.ts'],
  '@helmx/protocol/browser': ['./.helmx/types/protocol/browser.d.ts'],
  '@helmx/ui': ['./.helmx/types/ui/index.d.ts'],
  '@helmx/plugin-client': ['./.helmx/types/plugin-client/index.d.ts'],
  react: ['./node_modules/@types/react/index.d.ts', './.helmx/types/shims/react.d.ts'],
  'react/jsx-runtime': ['./node_modules/@types/react/jsx-runtime.d.ts', './.helmx/types/shims/react-jsx-runtime.d.ts'],
}

export const SCAFFOLD_TSCONFIG = `${JSON.stringify({
  compilerOptions: {
    target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, skipLibCheck: true,
    noEmit: true, allowImportingTsExtensions: true, jsx: 'react-jsx', baseUrl: '.', paths: HELMX_SDK_TSCONFIG_PATHS,
  },
  include: ['index.ts', 'client/**/*.ts', 'client/**/*.tsx'],
}, null, 2)}\n`

export const SCAFFOLD_INDEX_TS_MINIMAL = (id: string) => `import type { PluginDefinition } from '@helmx/protocol'

export default {
  id: '${id}',
  version: '0.1.0',
  description: 'External plugin (helmx plugins init --template minimal)',
  definePlugin(ctx) {
    ctx.action({
      id: 'ping',
      description: 'Connectivity probe',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false },
      idempotent: true,
      handler: () => ({ pong: true }),
    })
  },
} satisfies PluginDefinition
`

export const SCAFFOLD_INDEX_TS_FULL = (id: string) => `import type { PluginDefinition } from '@helmx/protocol'

export default {
  id: '${id}',
  version: '0.1.0',
  description: 'Sample external plugin (helmx plugins init)',
  clientRoot: './client',
  definePlugin(ctx) {
    const state = ctx.doc('state', { count: 0 }, { public: true })
    ctx.action({
      id: 'increment',
      description: 'Increment counter by one',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false },
      idempotent: false,
      handler() {
        state.update((cur) => ({ count: cur.count + 1 }))
        return { count: state.get().count }
      },
    })
    ctx.ui.workbenchPanel({ id: 'sample-panel', label: 'Sample Panel', client: { module: 'index.tsx', export: 'SamplePanel' } })
  },
} satisfies PluginDefinition
`

export const SCAFFOLD_CLIENT_INDEX_TSX = `import type { ReactNode } from 'react'
import { Badge, Button, Card, KvGrid, List, ListRow, LoadingState, Stack } from '@helmx/ui'
import { usePluginAction, usePluginDoc } from '@helmx/plugin-client'

export function SamplePanel(): ReactNode {
  const state = usePluginDoc<{ count: number }>('state')
  const actions = usePluginAction({ notifyError: true })
  if (state === undefined) return <LoadingState label="Loading count..." />
  return (
    <Stack gap="md">
      <Card variant="subtle" title="Sample Panel" actions={<Button variant="secondary" size="sm" icon="plus" pending={actions.pending} onClick={() => void actions.run('increment', {})}>Increment</Button>}>
        <KvGrid items={[
          { key: 'Current count', value: <span className="tabular-nums">{state.count}</span> },
          { key: 'Status', value: <Badge tone={state.count > 0 ? 'ok' : 'neutral'}>{state.count > 0 ? 'Active' : 'Idle'}</Badge> },
        ]} />
      </Card>
      <List density="compact" label="Counter activity">
        <ListRow interactive={false} title="Latest value" meta={<code className="mono">count = {state.count}</code>} trailing={<Badge tone="neutral" mono>{state.count}</Badge>} />
      </List>
    </Stack>
  )
}
`

export const SCAFFOLD_INDEX_TS_APP = (id: string, label: string) => `import { randomUUID } from 'node:crypto'
import type { PluginDefinition } from '@helmx/protocol'

interface Item { id: string; title: string; done: boolean; createdAt: number }

export default {
  id: '${id}',
  name: '${label}',
  description: 'Minimal full-stack micro-app: persistent items + add/toggle actions + main screen.',
  version: '0.1.0',
  clientRoot: './client',
  definePlugin(ctx) {
    const items = ctx.doc<{ list: Item[] }>('items', { list: [] }, { public: true })
    const okSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } as const
    ctx.action<{ title: string }, { ok: boolean }>({
      id: 'add_item',
      description: 'Add a new item',
      inputSchema: { type: 'object', properties: { title: { type: 'string', minLength: 1 } }, required: ['title'], additionalProperties: false },
      outputSchema: okSchema,
      exposeAsTool: true,
      async handler(input) {
        items.update((cur) => ({ list: [{ id: randomUUID(), title: input.title, done: false, createdAt: Date.now() }, ...cur.list] }))
        await items.flush()
        return { ok: true }
      },
    })
    ctx.action<{ id: string; done: boolean }, { ok: boolean }>({
      id: 'set_done',
      description: 'Check or uncheck an item',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, done: { type: 'boolean' } }, required: ['id', 'done'], additionalProperties: false },
      outputSchema: okSchema,
      exposeAsTool: true,
      async handler(input) {
        items.update((cur) => ({ list: cur.list.map((it) => (it.id === input.id ? { ...it, done: input.done } : it)) }))
        await items.flush()
        return { ok: true }
      },
    })
    ctx.ui.screen({ id: 'main', label: '${label}', client: { module: 'index.tsx', export: 'MainScreen' } })
    ctx.ui.sidebarItem({ id: 'open-main', label: '${label}', icon: 'layout-grid', target: 'screen:${id}/main' })
  },
} satisfies PluginDefinition
`

export const SCAFFOLD_CLIENT_APP_TSX = `import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Checkbox, DetailDrawer, EmptyState, Field, Input, KvGrid,
  List, ListRow, LoadingState, Screen, ScreenToolbar, SearchBox, Stack, StatusLight,
  TabCount, Tabs, TabsList, TabsTrigger, formatTime,
} from '@helmx/ui'
import { usePluginAction, usePluginContext, usePluginDoc, useScreenDrawer } from '@helmx/plugin-client'

interface Item { id: string; title: string; done: boolean; createdAt: number }

export function MainScreen(props: Partial<ScreenProps>): ReactNode {
  const ctx = usePluginContext()
  const doc = usePluginDoc<{ list: Item[] }>('items')
  const actions = usePluginAction({ notifyError: true })
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | 'done'>('all')
  const [query, setQuery] = useState('')
  const [draft, setDraft] = useState('')
  const list = doc?.list ?? []
  const doneCount = list.filter((it) => it.done).length
  const drawer = useScreenDrawer({ param: 'item', createParam: 'create', hasItem: (id) => doc === undefined || list.some((it) => it.id === id), scope: props })
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return list.filter((it) => (statusFilter !== 'open' || !it.done) && (statusFilter !== 'done' || it.done) && (!q || it.title.toLowerCase().includes(q)))
  }, [list, statusFilter, query])
  const selected = drawer.itemId !== undefined ? list.find((it) => it.id === drawer.itemId) : undefined
  const openCreate = (): void => { setDraft(''); actions.clearError(); drawer.openCreate() }
  const handleCreate = async (): Promise<void> => {
    const title = draft.trim()
    if (!title) return
    if ((await actions.run('add_item', { title }, { key: 'add_item' })) !== undefined) { setDraft(''); ctx.notify('Added item'); drawer.close() }
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && draft.trim() && !actions.pending) { e.preventDefault(); void handleCreate() }
  }
  return (
    <Screen
      layout="contained"
      title="Items Workbench"
      subtitle={\`\${doneCount} / \${list.length} completed\`}
      actions={<Button variant="primary" size="sm" icon="plus" disabled={actions.pending} onClick={openCreate}><span className="pane-action-label">New Item</span></Button>}
      toolbar={
        <ScreenToolbar label="Item filters" actions={<SearchBox variant="toolbar" size="sm" value={query} onChange={setQuery} placeholder="Filter items..." ariaLabel="Filter items" />}>
          <Tabs value={statusFilter} onValueChange={(next: string) => setStatusFilter(next === 'open' || next === 'done' ? next : 'all')} variant="pills" size="sm">
            <TabsList aria-label="Item status">
              <TabsTrigger value="all"><span>All</span><TabCount>{list.length}</TabCount></TabsTrigger>
              <TabsTrigger value="open"><span>Open</span><TabCount>{list.length - doneCount}</TabCount></TabsTrigger>
              <TabsTrigger value="done"><span>Done</span><TabCount>{doneCount}</TabCount></TabsTrigger>
            </TabsList>
          </Tabs>
        </ScreenToolbar>
      }
    >
      {doc === undefined ? <LoadingState label="Loading items..." /> : filtered.length === 0 ? (
        <EmptyState
          icon={list.length === 0 ? 'inbox' : 'search'}
          title={list.length === 0 ? 'No items yet' : 'No matching items'}
          hint={list.length === 0 ? 'Create your first item to get started.' : undefined}
          hintSubtle
          action={list.length === 0
            ? <Button variant="primary" size="sm" icon="plus" onClick={openCreate}>New Item</Button>
            : <Button variant="secondary" size="sm" icon="rotate-ccw" onClick={() => { setStatusFilter('all'); setQuery('') }}>Reset Filters</Button>}
        />
      ) : (
        <List label="Item list">
          {filtered.map((item) => (
            <ListRow
              key={item.id}
              selected={drawer.itemId === item.id}
              title={item.title}
              meta={<span className="mono tabular-nums">{formatTime(item.createdAt)}</span>}
              trailing={<Checkbox checked={item.done} disabled={actions.pendingKey === \`toggle:\${item.id}\`} aria-label={\`Mark \${item.title} as \${item.done ? 'open' : 'completed'}\`} onChange={(checked) => void actions.run('set_done', { id: item.id, done: checked }, { key: \`toggle:\${item.id}\` })} />}
              status={<StatusLight tone={item.done ? 'done' : 'idle'} label={item.done ? 'Completed' : 'Open'} />}
              onSelect={() => drawer.openItem(item.id)}
            />
          ))}
        </List>
      )}
      <DetailDrawer open={drawer.creating} onClose={() => drawer.close()} title="New Item" footer={<><div className="flex-1" /><Button variant="ghost" size="sm" disabled={actions.pending} onClick={() => drawer.close()}>Cancel</Button><Button variant="primary" size="sm" icon="check" pending={actions.pendingKey === 'add_item'} disabled={!draft.trim()} onClick={() => void handleCreate()}>Create</Button></>}>
        <div onKeyDown={onKeyDown}>
          <Stack gap="md">
            {actions.error !== undefined && <Callout tone="err">{actions.error}</Callout>}
            <Field label="Item title" required>
              <Input value={draft} placeholder="Enter item title..." disabled={actions.pending} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && draft.trim() && !actions.pending) { e.preventDefault(); void handleCreate() } }} />
            </Field>
          </Stack>
        </div>
      </DetailDrawer>
      <DetailDrawer
        open={!drawer.creating && selected !== undefined}
        onClose={() => drawer.close()}
        title={selected?.title ?? ''}
        titleExtra={selected && <Badge tone={selected.done ? 'ok' : 'neutral'}>{selected.done ? 'Completed' : 'Open'}</Badge>}
        meta={selected?.id}
        footer={selected && <><div className="flex-1" /><Button variant="secondary" size="sm" pending={actions.pendingKey === \`toggle:\${selected.id}\`} onClick={() => void actions.run('set_done', { id: selected.id, done: !selected.done }, { key: \`toggle:\${selected.id}\` })}>{selected.done ? 'Mark Open' : 'Mark Completed'}</Button><Button variant="ghost" size="sm" onClick={() => drawer.close()}>Close</Button></>}
      >
        {selected && <KvGrid items={[{ key: 'Status', value: <Badge tone={selected.done ? 'ok' : 'neutral'}>{selected.done ? 'Completed' : 'Open'}</Badge> }, { key: 'Created', value: <span className="mono tabular-nums">{formatTime(selected.createdAt)}</span> }, { key: 'Data source', value: "public doc 'items' (live usePluginDoc subscription)" }]} />}
      </DetailDrawer>
    </Screen>
  )
}
`

export const SCAFFOLD_README = (template: ScaffoldTemplate) =>
  template === 'app'
    ? '# Full-Stack Micro-App\n\n- `index.ts` (public doc `items`, `add_item`/`set_done`, `ctx.ui.screen`, `ctx.ui.sidebarItem`)\n- `client/index.tsx` (`@helmx/ui` + `@helmx/plugin-client`)\n- Verify: `helmx plugins doctor <dir>` · Install: `helmx plugins install <dir> --enable`\n'
    : `# External Plugin\n\n- \`index.ts\` (export default PluginDefinition)${template === 'full' ? '\n- `client/index.tsx` (`@helmx/ui` + `@helmx/plugin-client`)' : ''}\n- Verify: \`helmx plugins doctor <dir>\` · Rescan: \`helmx plugins rescan\`\n`
