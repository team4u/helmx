# Canonical JSX Patterns (Helmx UI HIG)

All recipes compile against `@helmx/ui` and `@helmx/plugin-client` with zero private CSS, zero `variant="default"`, zero retired legacy classes, zero Emoji, and full SSR/Fast Refresh safety.

## 1. Management Screen with Hairline Roster List

Use for rules, port mappings, triggers, workflow libraries, run logs, templates, and tiers; persist filters (`'local'`) and per-tab queries (`'session'`) via `usePersistedState`.

```tsx
import { useMemo, useState, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  Badge, Button, ConfirmDialog, EmptyState, IconButton, List, ListRow, LoadingState,
  Screen, ScreenToolbar, SearchBox, SegmentedControl, StatusLight, TabCount, Tabs,
  TabsList, TabsTrigger, usePersistedState,
} from '@helmx/ui'
import { usePluginAction, usePluginContext, usePluginDoc, useScreenDrawer } from '@helmx/plugin-client'

type RuleKindFilter = 'all' | 'cron' | 'webhook'
const parseRuleKind = (raw: unknown): RuleKindFilter | undefined =>
  raw === 'all' || raw === 'cron' || raw === 'webhook' ? raw : undefined
const parseSearchQuery = (raw: unknown): string | undefined =>
  typeof raw === 'string' ? raw : undefined

interface RuleItem {
  id: string; name: string; kind: 'cron' | 'webhook'; schedule: string; description?: string; enabled: boolean
}

export function RulesManagerScreen(props: Partial<ScreenProps>): ReactNode {
  const ctx = usePluginContext()
  const doc = usePluginDoc<{ rules: RuleItem[] }>('state')
  const actions = usePluginAction()
  const drawer = useScreenDrawer({ param: 'edit', createParam: 'create', scope: props })

  const [view, setView] = useState<'rules' | 'history'>('rules')
  const [kind, setKind] = usePersistedState<RuleKindFilter>('rules-kind', 'all', { tier: 'local', parse: parseRuleKind })
  const [query, setQuery, clearQuery] = usePersistedState<string>('rules-query', '', { tier: 'session', parse: parseSearchQuery })
  const [pendingDelete, setPendingDelete] = useState<RuleItem | null>(null)

  const rules = doc?.rules ?? []
  const filtered = useMemo(
    () => rules.filter((item) => {
      if (kind !== 'all' && item.kind !== kind) return false
      if (query.trim() === '') return true
      const q = query.trim().toLowerCase()
      return item.name.toLowerCase().includes(q) || item.schedule.toLowerCase().includes(q)
    }),
    [rules, kind, query],
  )

  const resetFilters = (): void => { setKind('all'); clearQuery() }
  const handleDeleteOpenChange = (open: boolean): void => { if (!open) setPendingDelete(null) }
  const handleConfirmDelete = (): void => {
    if (pendingDelete === null) return
    const target = pendingDelete
    setPendingDelete(null)
    void actions.run('delete_rule', { id: target.id }, {
      key: `delete:${target.id}`,
      onSuccess: () => ctx.notify(`Deleted ${target.name}`),
    })
  }

  return (
    <Screen
      layout="contained"
      title="Automation Rules"
      actions={
        <>
          <Button variant="secondary" size="sm" icon="refresh-cw" pending={actions.pendingKey === 'refresh'} onClick={() => void actions.run('refresh', {}, { key: 'refresh' })}>
            <span className="pane-action-label">Refresh</span>
          </Button>
          <Button variant="primary" size="sm" icon="plus" disabled={actions.pending} onClick={() => drawer.openCreate()}>
            <span className="pane-action-label">New Rule</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label="Rule filters"
          actions={<SearchBox variant="toolbar" size="sm" value={query} onChange={setQuery} placeholder="Filter rules..." ariaLabel="Filter rules" />}
        >
          <SegmentedControl
            size="sm"
            aria-label="View mode"
            value={view}
            onValueChange={(next) => setView(next === 'history' ? 'history' : 'rules')}
            items={[{ value: 'rules', label: 'Rules' }, { value: 'history', label: 'History' }]}
          />
          {view === 'rules' && (
            <Tabs value={kind} onValueChange={(next) => setKind(parseRuleKind(next) ?? 'all')} variant="pills" size="sm">
              <TabsList aria-label="Rule kind">
                <TabsTrigger value="all"><span>All</span><TabCount>{rules.length}</TabCount></TabsTrigger>
                <TabsTrigger value="cron"><span>Cron</span><TabCount>{rules.filter((r) => r.kind === 'cron').length}</TabCount></TabsTrigger>
                <TabsTrigger value="webhook"><span>Webhook</span><TabCount>{rules.filter((r) => r.kind === 'webhook').length}</TabCount></TabsTrigger>
              </TabsList>
            </Tabs>
          )}
        </ScreenToolbar>
      }
    >
      {doc === undefined ? (
        <LoadingState label="Loading rules..." />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={rules.length === 0 ? 'zap' : 'search'}
          title={rules.length === 0 ? 'No rules yet' : 'No matching rules'}
          hint={rules.length === 0 ? 'Create a cron or webhook rule to get started.' : undefined}
          hintSubtle
          action={
            rules.length === 0 ? (
              <Button variant="primary" size="sm" icon="plus" onClick={() => drawer.openCreate()}>New Rule</Button>
            ) : (
              <Button variant="secondary" size="sm" icon="rotate-ccw" onClick={resetFilters}>Reset Filters</Button>
            )
          }
        />
      ) : (
        <List label="Automation rules">
          {filtered.map((item) => (
            <ListRow
              key={item.id}
              selected={drawer.itemId === item.id}
              tone={item.enabled ? 'default' : 'warn'}
              title={<span className="mono">{item.name}</span>}
              meta={<code className="mono">{item.schedule}</code>}
              description={item.description}
              trailing={<Badge tone={item.enabled ? 'ok' : 'neutral'}>{item.kind}</Badge>}
              status={<StatusLight tone={item.enabled ? 'done' : 'blocked'} label={item.enabled ? 'Active' : 'Paused'} />}
              actions={
                <IconButton
                  icon="trash-2"
                  size="xs"
                  variant="ghost"
                  label={`Delete ${item.name}`}
                  pending={actions.pendingKey === `delete:${item.id}`}
                  onClick={() => setPendingDelete(item)}
                />
              }
              onSelect={() => drawer.openItem(item.id)}
            />
          ))}
        </List>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={handleDeleteOpenChange}
        title="Delete rule"
        description={pendingDelete ? `Delete "${pendingDelete.name}"? This cannot be undone.` : ''}
        confirmText="Delete"
        cancelText="Cancel"
        danger
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </Screen>
  )
}
```

## 2. Catalog Screen with Object Card Grid

Use for asset catalogs (Profiles, Models, Plugins, Skills, Nodes): static tags in `badges`, right-aligned `<StatusLight>` in `status`, capability `<Badge>` in `children`, and single-line `size="xs"` `footer`.

```tsx
import { useMemo, useState, type ReactNode } from 'react'
import {
  Badge, Button, CardGrid, EmptyState, Screen, ScreenToolbar, SearchBox,
  Select, SelectCard, Stack, StatusLight, TabCount, Tabs, TabsList, TabsTrigger,
} from '@helmx/ui'

interface CatalogEntry {
  id: string; name: string; category: 'core' | 'community'; scope: string
  icon: string; description: string; capabilities: ReadonlyArray<string>; enabled: boolean
}

interface CatalogScreenProps {
  entries: ReadonlyArray<CatalogEntry>; selectedId?: string
  onSelect: (id: string) => void; onOpenView: (id: string) => void; onInstall: () => void
}

export function CatalogScreen({ entries, selectedId, onSelect, onOpenView, onInstall }: CatalogScreenProps): ReactNode {
  const [category, setCategory] = useState<'all' | 'core' | 'community'>('all')
  const [scope, setScope] = useState('all')
  const [query, setQuery] = useState('')

  const visible = useMemo(
    () => entries.filter((e) => {
      if (category !== 'all' && e.category !== category) return false
      if (scope !== 'all' && e.scope !== scope) return false
      if (query.trim() === '') return true
      const q = query.trim().toLowerCase()
      return e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q)
    }),
    [entries, category, scope, query],
  )

  return (
    <Screen
      layout="contained"
      title="Extensions"
      actions={
        <Button variant="primary" size="sm" icon="plus" onClick={onInstall}>
          <span className="pane-action-label">Install</span>
        </Button>
      }
      toolbar={
        <ScreenToolbar
          label="Extension filters"
          actions={<SearchBox variant="toolbar" size="sm" value={query} onChange={setQuery} placeholder="Search extensions..." ariaLabel="Search extensions" />}
        >
          <Tabs value={category} onValueChange={(next) => setCategory(next as 'all' | 'core' | 'community')} variant="pills" size="sm">
            <TabsList aria-label="Category">
              <TabsTrigger value="all"><span>All</span><TabCount>{entries.length}</TabCount></TabsTrigger>
              <TabsTrigger value="core"><span>Core</span><TabCount>{entries.filter((e) => e.category === 'core').length}</TabCount></TabsTrigger>
              <TabsTrigger value="community"><span>Community</span><TabCount>{entries.filter((e) => e.category === 'community').length}</TabCount></TabsTrigger>
            </TabsList>
          </Tabs>
          <Select
            size="sm"
            aria-label="Scope"
            value={scope}
            onChange={(e) => setScope(e.target.value)}
            options={[{ value: 'all', label: 'All scopes' }, { value: 'global', label: 'Global' }, { value: 'workspace', label: 'Workspace' }]}
          />
        </ScreenToolbar>
      }
    >
      {visible.length === 0 ? (
        <EmptyState icon="package" title="No matching extensions" prominent />
      ) : (
        <CardGrid minWidth="md" gap="md">
          {visible.map((entry) => (
            <SelectCard
              key={entry.id}
              icon={entry.icon}
              title={entry.name}
              subtitle={entry.id}
              badges={<Badge tone="neutral">{entry.category}</Badge>}
              status={<StatusLight tone={entry.enabled ? 'done' : 'idle'} label={entry.enabled ? 'Active' : 'Disabled'} />}
              description={entry.description}
              selected={selectedId === entry.id}
              onSelect={() => onSelect(entry.id)}
              footer={
                <Stack direction="horizontal" align="center" justify="between" gap="sm">
                  <span className="text-muted mono">{entry.scope}</span>
                  <Button variant="secondary" size="xs" icon="external-link" onClick={() => onOpenView(entry.id)}>Open</Button>
                </Stack>
              }
            >
              {entry.capabilities.length > 0 && (
                <Stack direction="horizontal" gap="xs" wrap>
                  {entry.capabilities.map((cap) => <Badge key={cap} tone="neutral">{cap}</Badge>)}
                </Stack>
              )}
            </SelectCard>
          ))}
        </CardGrid>
      )}
    </Screen>
  )
}
```

## 3. Right-Side `DetailDrawer` Form

Pair with `useScreenDrawer` for URL-hash and Back-stack integration. Headers are icon-free; create shows `"New <Entity>"`, edit shows title + status `<Badge>` + `<MonoId>`. Fields use `md (32px)` parity, `Input` `prefix`/`suffix`, `ModelPickerControl variant="field"`, `Mod+Enter` submit, dirty-state gating, and left-danger / right-cancel / rightmost-primary footer.

```tsx
import type { KeyboardEvent, ReactNode } from 'react'
import { Badge, Button, Callout, DetailDrawer, Field, Input, MonoId, SegmentedControl, Stack, Textarea } from '@helmx/ui'
import { ModelPickerControl } from '@helmx/plugin-client'

interface TierDraft {
  id: string; scope: 'global' | 'workspace'; model: string; thinkingLevel: string; timeoutSec: string; description: string
}

interface TierFormDrawerProps {
  open: boolean; mode: 'create' | 'edit'; draft: TierDraft; dirty: boolean; saving: boolean; error: string | null
  onChange: (patch: Partial<TierDraft>) => void; onSave: () => void; onRequestDelete?: () => void; onClose: () => void
}

export function TierFormDrawer({
  open, mode, draft, dirty, saving, error, onChange, onSave, onRequestDelete, onClose,
}: TierFormDrawerProps): ReactNode {
  const canSave = !saving && (mode === 'create' || dirty)
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSave) { e.preventDefault(); onSave() }
  }

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      title={mode === 'create' ? 'New Tier' : `tier/${draft.id}`}
      titleExtra={mode === 'edit' ? <Badge tone="ok">Active</Badge> : undefined}
      meta={mode === 'edit' ? <MonoId value={draft.id} /> : undefined}
      footer={
        <>
          {mode === 'edit' && onRequestDelete !== undefined && (
            <Button variant="danger" size="sm" icon="trash-2" disabled={saving} onClick={onRequestDelete}>Delete</Button>
          )}
          <div className="flex-1" />
          <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" size="sm" icon="check" pending={saving} disabled={!canSave} onClick={onSave}>
            {mode === 'create' ? 'Create' : 'Save'}
          </Button>
        </>
      }
    >
      <div onKeyDown={handleKeyDown}>
        <Stack gap="md">
          {error !== null && <Callout tone="err">{error}</Callout>}
          {mode === 'create' && (
            <Field label="Tier ID" required hint="Lowercase letters, digits, hyphens.">
              <Input prefix="tier/" mono value={draft.id} disabled={saving} placeholder="fast" onChange={(e) => onChange({ id: e.target.value })} />
            </Field>
          )}
          <Field label="Scope" htmlFor={false}>
            <SegmentedControl
              size="sm"
              aria-label="Tier scope"
              value={draft.scope}
              disabled={saving}
              onValueChange={(next) => onChange({ scope: next === 'workspace' ? 'workspace' : 'global' })}
              items={[{ value: 'global', label: 'Global' }, { value: 'workspace', label: 'Workspace' }]}
            />
          </Field>
          <Field label="Target Model" required>
            <ModelPickerControl
              variant="field"
              size="md"
              buttonAriaLabel="Target model"
              effectiveModel={draft.model || undefined}
              activeThinkingLevel={draft.thinkingLevel}
              allowTiers={false}
              enableShortcut={false}
              disabled={saving}
              onApply={(model, level) => onChange({ model, thinkingLevel: level ?? '' })}
              onResetDefault={() => onChange({ model: '', thinkingLevel: '' })}
            />
          </Field>
          <Field label="Timeout">
            <Input type="number" mono suffix="s" min={5} max={600} value={draft.timeoutSec} disabled={saving} onChange={(e) => onChange({ timeoutSec: e.target.value })} />
          </Field>
          <Field label="Description">
            <Textarea rows={2} value={draft.description} disabled={saving} placeholder="When should agents choose this tier?" onChange={(e) => onChange({ description: e.target.value })} />
          </Field>
        </Stack>
      </div>
    </DetailDrawer>
  )
}
```

## 4. Narrow `settingsPanel`, `workbenchPanel`, or Drawer `slot`

In narrow containers (`360–520px`), lock controls to `sm (28px)` / `xs (22px)`, omit redundant headers, and compose with `Card(variant="subtle")`, `KvGrid`, and `List(density="compact")` (never `CardGrid` or `> 3`-column `DataTable`). Use `Tabs(variant="underline")` + `<TabsList scrollable>` for static dividers.

```tsx
import type { ReactNode } from 'react'
import { Badge, Button, Card, EmptyState, IconButton, KvGrid, List, ListRow, Stack, StatusLight, Switch } from '@helmx/ui'

interface TunnelEntry { id: string; listen: string; target: string; active: boolean; connections: number }
interface NodeTunnelsSlotProps {
  nodeId: string; isOnline: boolean; tunnels: ReadonlyArray<TunnelEntry>
  onToggle: (id: string, next: boolean) => void; onOpenFullScreen: () => void; onStop: (id: string) => void
}

export function NodeTunnelsSlot({ nodeId, isOnline, tunnels, onToggle, onOpenFullScreen, onStop }: NodeTunnelsSlotProps): ReactNode {
  return (
    <Stack gap="md">
      <Card
        variant="subtle"
        title="Port Forwards"
        actions={<Button variant="secondary" size="sm" icon="external-link" onClick={onOpenFullScreen}>Manage</Button>}
      >
        <KvGrid
          items={[
            { key: 'Node', value: <span className="mono">{nodeId}</span> },
            { key: 'Status', value: <Badge tone={isOnline ? 'ok' : 'warn'}>{isOnline ? 'Online' : 'Offline'}</Badge> },
            { key: 'Active rules', value: <span className="tabular-nums">{tunnels.filter((t) => t.active).length}</span> },
          ]}
        />
      </Card>

      {tunnels.length === 0 ? (
        <EmptyState compact icon="network" title="No port forwards on this node" />
      ) : (
        <List density="compact" label="Node port forwards">
          {tunnels.map((tunnel) => (
            <ListRow
              key={tunnel.id}
              interactive={false}
              title={<span className="mono">{tunnel.listen}</span>}
              meta={<span className="mono">-{'>'} {tunnel.target}</span>}
              trailing={
                <Stack direction="horizontal" align="center" gap="sm">
                  <Badge tone="neutral" mono>{tunnel.connections}</Badge>
                  <Switch checked={tunnel.active} disabled={!isOnline} aria-label={`Toggle ${tunnel.listen}`} onChange={(checked) => onToggle(tunnel.id, checked)} />
                </Stack>
              }
              status={<StatusLight tone={tunnel.active ? 'done' : 'blocked'} label={tunnel.active ? 'Active' : 'Stopped'} />}
              actions={<IconButton icon="x" size="xs" variant="ghost" label={`Remove ${tunnel.listen}`} onClick={() => onStop(tunnel.id)} />}
            />
          ))}
        </List>
      )}
    </Stack>
  )
}
```

## 5. Centered `ModalDialog`, Structured `DropdownMenuItem`, Subtle `SearchBox`, and `Kbd`

Use `<ModalDialog size="sm|md|lg|fullscreen">` (never legacy `.modal-*`), structured `<DropdownMenuItem>`, `<SearchBox surface="subtle">`, `<Tabs variant="underline"><TabsList scrollable>`, and `<Kbd>`.

```tsx
import { useState, type ReactNode } from 'react'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuTrigger, Field, IconButton, Input, Kbd, ModalDialog, SearchBox, Stack,
  TabCount, Tabs, TabsList, TabsTrigger,
} from '@helmx/ui'

interface SavePresetModalProps {
  open: boolean; saving: boolean; activeMode: 'compact' | 'detailed'
  onModeChange: (next: 'compact' | 'detailed') => void; onSave: (name: string) => void; onReset: () => void; onClose: () => void
}

export function SavePresetModal({ open, saving, activeMode, onModeChange, onSave, onReset, onClose }: SavePresetModalProps): ReactNode {
  const [tab, setTab] = useState<'save' | 'browse'>('save')
  const [name, setName] = useState('')
  const [filter, setFilter] = useState('')

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      size="sm"
      icon="bookmark-plus"
      title="Save Preset"
      description="Store the current filter set for quick reuse."
      closeDisabled={saving}
      headerActions={
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton icon="more-horizontal" size="sm" variant="ghost" label="Preset options" />
          </DropdownMenuTrigger>
          <DropdownMenuContent portalled align="end">
            <DropdownMenuItem icon="layout-list" description="Dense single-line rows" shortcut={<Kbd size="sm" desktopOnly>1</Kbd>} checked={activeMode === 'compact'} onSelect={() => onModeChange('compact')}>Compact density</DropdownMenuItem>
            <DropdownMenuItem icon="rows-3" description="Show descriptions and tags" shortcut={<Kbd size="sm" desktopOnly>2</Kbd>} checked={activeMode === 'detailed'} onSelect={() => onModeChange('detailed')}>Detailed density</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem icon="rotate-ccw" danger onSelect={onReset}>Reset to defaults</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      }
      footer={<><span className="text-muted">Press <Kbd size="sm" desktopOnly>Esc</Kbd> to close</span><div className="flex-1" /><Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>Cancel</Button><Button variant="primary" size="sm" icon="check" pending={saving} disabled={name.trim() === ''} onClick={() => onSave(name.trim())}>Save</Button></>}
    >
      <Stack gap="md">
        <Tabs value={tab} onValueChange={(next) => setTab(next === 'browse' ? 'browse' : 'save')} variant="underline">
          <TabsList scrollable aria-label="Preset sections">
            <TabsTrigger value="save"><span>New</span></TabsTrigger>
            <TabsTrigger value="browse"><span>Existing</span><TabCount>3</TabCount></TabsTrigger>
          </TabsList>
        </Tabs>
        {tab === 'save' ? (
          <Field label="Preset Name" required><Input value={name} disabled={saving} placeholder="e.g. active-errors" onChange={(e) => setName(e.target.value)} /></Field>
        ) : (
          <SearchBox size="sm" surface="subtle" value={filter} onChange={setFilter} placeholder="Filter saved presets..." ariaLabel="Filter saved presets" />
        )}
      </Stack>
    </ModalDialog>
  )
}
```

## 6. Interactive List Popover (`CompletionPopoverShell`), Collapsible Sections, `BatchBar`, and `MasterDetail`

Compose `<MasterDetail>` inside `<Screen layout="full-bleed">`, collapsible `<ScreenSection collapsible persistKey="changed-files" persistTier="local" rule count>` + `<BatchBar>`, and `<CompletionPopoverShell header search triggerRef>` + `<PopoverItem>` + `.helmx-completion-row` + `useListKeyboardNav` (mandatory for all composer/input list popovers; never hand-roll raw `<PopoverRoot>`/`<PopoverContent>`).

```tsx
import { useRef, useState, type ReactNode } from 'react'
import { BatchBar, Button, CompletionPopoverShell, EmptyState, IconButton, Kbd, List, ListRow, MasterDetail, PopoverHeader, PopoverItem, Screen, ScreenSection, ScreenToolbar, useListKeyboardNav } from '@helmx/ui'

interface WorkspaceItem { id: string; name: string; path: string }

export function WorkspaceInspectorStage({ items }: { items: WorkspaceItem[] }): ReactNode {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [activeId, setActiveId] = useState<string | null>(items[0]?.id ?? null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [query, setQuery] = useState('')
  const filtered = items.filter((item) => item.name.toLowerCase().includes(query.toLowerCase()))
  const closePicker = (): void => { setQuery(''); setPickerOpen(false) }
  const pickItem = (id: string): void => { setActiveId(id); closePicker() }
  const nav = useListKeyboardNav({ count: filtered.length, initialIndex: 0, enabled: pickerOpen, onSelect: (i) => { const hit = filtered[i]; if (hit) pickItem(hit.id) } })
  const selectedItem = items.find((item) => item.id === activeId)
  const search = { value: query, onChange: setQuery, placeholder: 'Filter files...', onKeyDown: nav.onKeyDown }

  return (
    <Screen layout="full-bleed" title="Workspace Files" toolbar={
      <ScreenToolbar actions={<>
        <Button ref={triggerRef} size="sm" data-state={pickerOpen ? 'open' : 'closed'} aria-expanded={pickerOpen} onClick={() => setPickerOpen((v) => !v)}>Quick jump</Button>
        <CompletionPopoverShell open={pickerOpen} anchor={triggerRef.current} triggerRef={triggerRef} align="end" preserveFocus={false} ariaLabel="Jump to file" header={<PopoverHeader trailing={<Kbd size="sm" desktopOnly>Enter</Kbd>}>Jump to file</PopoverHeader>} search={search} onClose={closePicker}>
          <div className="helmx-completion-list" role="listbox" aria-label="Jump to file">
            {filtered.map((item, idx) => {
              const isActive = idx === nav.activeIndex
              return (
                <div key={item.id} className="helmx-completion-row">
                  <PopoverItem ref={nav.getItemRef(idx)} role="option" tabIndex={-1} icon="file-text" meta={item.path} active={isActive} selected={item.id === activeId} onMouseEnter={() => nav.setActiveIndex(idx)} onClick={() => pickItem(item.id)}>
                    <span className="popover-item-label">{item.name}</span>
                  </PopoverItem>
                  <div className="helmx-completion-row-actions">
                    <IconButton size="xs" variant="ghost" icon="plus" tabIndex={isActive ? 0 : -1} label="Select file" onClick={() => setSelectedIds((p) => (p.includes(item.id) ? p : [...p, item.id]))} />
                  </div>
                </div>
              )
            })}
          </div>
        </CompletionPopoverShell>
      </>}>
        {selectedIds.length > 0 && <BatchBar selectedCount={selectedIds.length} selectedLabel={`${selectedIds.length} selected`} onExit={() => setSelectedIds([])} actions={<Button size="sm" onClick={() => setSelectedIds([])}>Clear</Button>} />}
      </ScreenToolbar>
    }>
      <MasterDetail masterWidth={300} masterLabel="File list" detailLabel="File details" mobilePane={selectedItem ? 'detail' : 'master'}
        master={
          <ScreenSection collapsible persistKey="changed-files" persistTier="local" rule title="Changed files" count={filtered.length}>
            <List density="compact">{filtered.map((item) => <ListRow key={item.id} title={item.name} meta={item.path} selected={item.id === activeId} onSelect={() => setActiveId(item.id)} />)}</List>
          </ScreenSection>
        }
        detail={selectedItem ? <ScreenSection title={selectedItem.name}><div className="mono text-muted">{selectedItem.path}</div></ScreenSection> : <EmptyState compact title="Select a file" />}
      />
    </Screen>
  )
}
```

## 7. Single-Line Timeline Cards with `TimelineRow`

For every `toolView` row and `timelineRenderer` header. With `replaceRow: true`, forward `props.disclosure` verbatim—host still owns raw input/output/truncation diagnostics.

```tsx
import type { ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { Badge, StatusLight, TimelineRow, formatDurationMs } from '@helmx/ui'

export function StepsToolRow(props: ToolViewProps): ReactNode {
  const running = props.status === 'running'
  const failed = props.status === 'error' || props.isError === true
  const failedLabel = failed ? 'Failed' : undefined
  return (
    <TimelineRow title="Update steps" icon={running ? 'loader' : failed ? 'x' : 'check-square'} spinning={running}
      error={failed} errorLabel={failedLabel}
      summary={failed ? String(props.result ?? '').split(/\r?\n/, 1)[0] : '2 of 3 done'} disclosure={props.disclosure}
      status={failed ? undefined : <Badge tone="accent" mono>2/3</Badge>}
      statusLight={failed ? undefined : <StatusLight tone={running ? 'working' : 'done'} label={running ? 'Running' : 'Done'} />}
      trailing={props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined} />
  )
}
```

- **Zone order**: Leading (chevron + `icon`) → Content (`title`, `badges`, `secondary`, `summary`) → Result (`trailing`, `status`) → `navigation` → Actions (`<TimelineRowAction>`) → rightmost `statusLight`. `timelineRenderer` cards own `open` + local `disclosure` and render body in `<div id={bodyId} hidden={!open}>`.
- **Failure**: a failed call renders only the leading `x` icon with `error` + `errorLabel` (tooltip + accessible name via `aria-labelledby`); omit the failure badge and the `statusLight`, keep summary / elapsed neutral, and never propagate `data-error` to parent groups—the host keeps raw IO diagnostics in the expanded body.
- **Jumps & space**: Express jumps strictly via `navigation` (`{ label, onClick }`, never nested with `disclosure`). Single-line across desktop and narrow panes (`title`/`status`/`trailing` complete, `summary` ellipsizes, `secondary` hides at `<= 450px` unless `stacked`).

## 8. Compact Reader, Modal, and Workbench Toolbar (`PaneToolbar` + `CopyButton responsiveLabel`)

Use `<PaneToolbar start meta actions />` for secondary, reader, preview, modal (`<ModalDialog toolbar>`), and workbench toolbars—never `<ScreenToolbar>` or bespoke toolbar CSS. Driven purely by `@container (max-width: 680px)` with zero JS `ResizeObserver`.

```tsx
import { useState, type ReactNode } from 'react'
import { Badge, Button, CopyButton, PaneToolbar, SegmentedControl, formatBytes } from '@helmx/ui'

interface DocumentReaderHeaderProps { filePath: string; content: string; byteLength: number; lineCount: number; onDownload: () => void }

export function DocumentReaderHeader({ filePath, content, byteLength, lineCount, onDownload }: DocumentReaderHeaderProps): ReactNode {
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered')
  return (
    <PaneToolbar label="Document actions" surface="subtle" border="bottom"
      start={<SegmentedControl size="sm" aria-label="View mode" value={mode} onValueChange={(n) => setMode(n === 'source' ? 'source' : 'rendered')} items={[{ value: 'rendered', label: 'Rendered' }, { value: 'source', label: 'Source' }]} />}
      meta={<><span className="helmx-pane-toolbar-title mono" title={filePath}>{filePath}</span><Badge tone="neutral" mono>{formatBytes(byteLength)}</Badge><Badge tone="neutral" mono>{lineCount} lines</Badge></>}
      actions={<><CopyButton text={content} label="Copy" responsiveLabel /><Button variant="secondary" size="sm" icon="download" aria-label="Download file" onClick={onDownload}><span className="pane-action-label">Download</span></Button></>} />
  )
}
```

- **Priority order at `@container (max-width: 680px)`**: P0 `start` (`SegmentedControl` `flex-shrink: 0`) stays Row 1 left; P1 `actions` pins Row 1 right while `.pane-action-label` buttons and `<CopyButton responsiveLabel />` auto-collapse to `28×28` square icons (buttons with sibling `<Badge>`, dual-icon dropdowns, or `.helmx-copy-menu-trigger` preserve readable width); P2 `.helmx-pane-toolbar-title` ellipsizes; P3 `meta` drops onto Row 2 full-width only when `start` is non-empty (stays Row 1 left without `start`; zero Row 2 markup when `meta` is omitted).
- **Modal integration**: Inside `<ModalDialog toolbar={<PaneToolbar surface="transparent" border="none" ... />} />`, `.helmx-modal-toolbar > .helmx-pane-toolbar` strips outer chrome automatically so there are zero double borders.

## 9. Text Selection Action Bar (`SelectionAskBar` + `useSelectionAsk`)

Use `<SelectionAskBar>` + `useSelectionAsk` on every read-only prose, Markdown/file preview, or diff surface that supports asking AI about highlighted text—never render an in-flow top selection banner.

```tsx
import { useEffect, useRef, type ReactNode } from 'react'
import { SelectionAskBar, useSelectionAsk } from '@helmx/ui'

interface ReaderSelectionSurfaceProps { docKey: string; active?: boolean; onAskSelection: (text: string) => void; children: ReactNode }

export function ReaderSelectionSurface({ docKey, active = true, onAskSelection, children }: ReaderSelectionSurfaceProps): ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const selectionAsk = useSelectionAsk({ containerRef, enabled: active })
  useEffect(() => { selectionAsk.clear(false) }, [docKey, selectionAsk.clear])
  const handleAsk = (selected: string): void => { selectionAsk.clear(true); onAskSelection(selected) }

  return (
    <>
      <div ref={containerRef} {...selectionAsk.containerProps}>{children}</div>
      <SelectionAskBar open={selectionAsk.open} selectionText={selectionAsk.text} placement={selectionAsk.placement} anchorRect={selectionAsk.anchorRect} active={active} onAskSelection={handleAsk} onDismiss={() => selectionAsk.clear(true)} />
    </>
  )
}
```

- **Domain metadata extraction**: Pass `extract: (container, selection, range) => ({ text, data }) | null` to `useSelectionAsk<TData>` when attaching line ranges or source metadata without adding extra chrome to the bar.
- **In-tree placement inside `<ModalDialog>`**: Render `<SelectionAskBar>` inside the dialog/surface tree (never portalled to `document.body` outside Radix `DialogContent`) so clicks bypass `onPointerDownOutside` and stack-aware `Esc` dismisses the selection bar before closing the modal.
