# Plugin Frontend SDK & Extension Surfaces Reference

> **Before writing or modifying any `client/*.tsx`**, read `references/ui-hig.md` (design rules) and `references/ui-patterns.md` (canonical JSX recipes). Find `helmx plugins types [dir]` declarations at `<pluginDir>/.helmx/types/{ui,plugin-client,protocol}/index.d.ts`.

## Client compilation, imports & CSS boundary

- The host builds `clientRoot` with esbuild and shares `react`, `react-dom`, `lucide-react`, `@helmx/ui`, and `@helmx/plugin-client`. Never bundle a second React, and never import `@helmx/ui/pure` or `@helmx/plugin-client/pure`.
- **Third-party frontend npm dependencies**: undeclared bare imports are rejected explicitly by `doctor` and the compiler. Declare each exact bare specifier (including subpaths like `lodash/map`) in `plugin.json.clientDependencies` or `package.json.helmx.clientDependencies`, plus its semver range in `package.json.dependencies` (external plugins resolve from their own directory; `npmDependencies` custom roots are not permitted for external plugins):

```json
{
  "dependencies": { "dayjs": "^1.11.0" },
  "helmx": { "clientDependencies": ["dayjs", "katex"] }
}
```

- **Plugin CSS**: default to zero private stylesheets by composing `@helmx/ui` primitives and host tokens (`--space-*`, `--bg-*`, `--border`, ...). When custom CSS is needed, import a local `./styles.css` inside `clientRoot` — esbuild bundles it into `__helmxClientCss`, scoped by the host via zero-specificity `:where([data-plugin-id="<pluginId>"])` (propagated through `<PluginScope>` and SDK portals) and reclaimed on disable/reload. Every `:hover` MUST sit inside `@media (hover: hover)`. Never write host `packages/web/src/styles.css`.
- **Client UI state**: never read or write raw `window.localStorage` / `window.sessionStorage`; use `usePersistedState` (and optional `<UiStateScope scopeKey="...">`) from `@helmx/ui` so automatic `plugin:<id>` sandboxing, logout `clearAll()`, and `conv:<id>` deletion GC apply automatically.
- **Zero Emoji & Fast Refresh**: no Emoji anywhere in UI copy or icons (use lucide names via `<HelmxIcon>`); `.tsx` files may export only React components and TS types.

Minimal HIG-compliant `client/index.tsx` example:

```tsx
import { useState, type ReactNode } from 'react'
import { Button, Card, Screen, Stack } from '@helmx/ui'
import { usePluginContext, usePluginDoc } from '@helmx/plugin-client'

export function CounterScreen(): ReactNode {
  const { callAction } = usePluginContext()
  const state = usePluginDoc<{ count: number }>('state')
  const [pending, setPending] = useState(false)

  const handleIncrement = async (): Promise<void> => {
    setPending(true)
    try {
      await callAction('increment', {})
    } finally {
      setPending(false)
    }
  }

  return (
    <Screen layout="contained" title="Counter">
      <Card title="Counter">
        <Stack direction="horizontal" align="center" justify="between" gap="md">
          <span className="tabular-nums">Count: {state?.count ?? 0}</span>
          <Button variant="primary" size="sm" icon="plus" pending={pending} onClick={() => void handleIncrement()}>
            Increment
          </Button>
        </Stack>
      </Card>
    </Screen>
  )
}
```

Open a document with `ctx.openArtifact(id, { conversationId, mode })` (omit options for the current conversation) or `ctx.openWorkspaceFile({ path })`. The host selects a dialog from conversations and the preview tab from Workbench. Pass `mode` to override the default (`'modal'`, `'preview'`, or `'pinned'`). Use `useWorkbenchNavigation(panelId)` for `active`, `toggle()` on user intent, and `openIfEmpty()` to request an empty right pane without moving focus. It returns true only when it opens the panel. For conversation links, call `const jump = useConversationLink()` and `jump('conversation:42?entry=7')`. The host checks layout, locks and drafts at click time. `useConversationComparison()` reports whether a side-by-side view is available. Neither hook needs a panel.

## Frontend 10 ctx.ui registration methods

`ctx.ui` exposes 10 single-track React contribution methods:
`sidebarItem`, `screen`, `timelineRenderer`, `markdownCodeBlock`, `toolView`, `workbenchPanel`, `command`, `settingsPanel`, `slot`, and `composerCompleter`.

- **Priority & multi-panel rules**: `timelineRenderer`, `markdownCodeBlock`, `toolView`, and `composerCompleter` adjudicate by descending `priority` (default `0`; ties keep registration order). A plugin may declare multiple `settingsPanel` blocks ordered by `order`. `markdownCodeBlock` claims Markdown fences by `languages` and falls back to plain code blocks when unmatched.
- **`toolView` & `ToolViewProps`**: bounded UI replay metadata arrives on `props.presentationMeta` (`undefined` when absent; no `structuredOutput` or `siblingCalls`). Read `props.presentationMeta` directly and fall back to `ToolCallDetails` or plain error `props.result` instead of parsing model text as JSON. Set `actionId` to the local action ID to match `run_action` and Helmx MCP calls. Read structured arguments from `props.input` (direct) or `props.input.input` (wrapped). Subscribe via `useTimelineToolCalls(toolName)` (returns `TimelineToolCallSummary[]`) when sibling calls are needed for folding or deduplication.
- **`toolView.placement`** defaults to `'process'`. Use `'answer'` for a chart or interactive card that belongs between paragraphs in generation order. Use `'after-answer'` for follow-up actions such as discussion suggestions. The host places these actions after all reply text and cards, preserving the order of the actions. Both placements require `client`, `replaceRow: true` and an omitted or false `foldable`. Only successful calls move out of the process. Keep pending and failed states inspectable via `props.detail`.
- **Timeline headers** use `<TimelineRow>` from `@helmx/ui`. Keep the host header for inline `toolView` content. With `replaceRow: true`, render the shared row with `detail={props.detail}` to open the host dialog with step navigation, raw input and output, truncation, errors and artifacts. Declare `detailClient: { module, export }` to render business content using `ToolDetailProps` and `onClose()` for navigation. Use `ToolDetailSection` for headings and actions, `ToolDetailText` for plain text and `MarkdownView` for Markdown. Avoid private `.trace-row*` or `trace-group-summary` markup and custom chevron, icon or badge CSS.

Minimal `toolView` registration and row (real `builtin:steps` shape):

```ts
ctx.ui.toolView({
  id: 'steps-tool-row',
  toolNames: ['update_steps'],
  replaceRow: true,
  client: { module: 'index.tsx', export: 'StepsToolRow' },
  detailClient: { module: 'index.tsx', export: 'StepsToolDetail' },
})
```

```tsx
import type { ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { Badge, StatusLight, TimelineRow, formatDurationMs } from '@helmx/ui'

export function StepsToolRow(props: ToolViewProps): ReactNode {
  const running = props.status === 'running'
  const failed = props.status === 'error' || props.isError === true
  const failedLabel = failed ? 'Failed' : undefined
  return (
    <TimelineRow
      title="Update steps"
      icon={running ? 'loader' : failed ? 'x' : 'check-square'}
      spinning={running}
      error={failed}
      errorLabel={failedLabel}
      summary={failed ? String(props.result ?? '').split(/\r?\n/, 1)[0] : '2 of 3 done'}
      detail={props.detail}
      status={failed ? undefined : <Badge tone="accent" mono>2/3</Badge>}
      statusLight={failed ? undefined : <StatusLight tone={running ? 'working' : 'done'} label={running ? 'Running' : 'Done'} />}
      trailing={props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined}
    />
  )
}
```

Use `TimelineDetailRow` for reports and `navigation` for actions. Pass `disclosure` on `TimelineRow` when expanding a group of items inline.

```tsx
import type { ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { usePluginContext } from '@helmx/plugin-client'
import { TimelineDetailRow } from '@helmx/ui'

export function BoardReceiptCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const navigation = { label: 'Open swarm workbench', onClick: () => ctx.openWorkbench('groups') }
  return (
    <TimelineDetailRow title="Board message" icon="network" summary="Ready for review"
      navigation={navigation}>
      <p>{String(props.entry.data.text ?? '')}</p>
    </TimelineDetailRow>
  )
}
```

`TimelineRow` owns the chevron and layout. Supply `icon` (12px, optionally `spinning`), required `title`, `badges`, `secondary` and `summary`. Only `summary` ellipsizes. At 450px or less, `secondary` hides unless `stacked` keeps it on a separate line. Keep elapsed `trailing` and outcome `status` visible. Wrap each named control in `actions` with `<TimelineRowAction>`. The 6px `statusLight` stays at the far right. For a failed call, set `error` and `errorLabel` to show a red leading x with an accessible tooltip. Avoid failure badges, failed lights or `data-error` on parent groups.

A `timelineRenderer` manages its own expansion via `disclosure`. Pass `navigation` for jumps. When both are present, the chevron and icon control expansion and the title starts a separate navigation button. Their `label` fields provide hover titles. Content, status, light and time supply the accessible name. Reserve `aria-describedby` for `tooltip`.
- **`screen` & URL-hash navigation**: `sp.<key>` (main pane) and `ssp.<key>` (split pane) namespaces keep multiple instances isolated. `setParams` replaces by default; pass `{ push: true }` to push history. Never build parallel routing or call `history.*` directly. For routed detail dialog navigation, use `useScreenDialog`.
- **`command` slash trigger**: declaring `slash` derives a `/` completion item; reserved words (new/clear/compact) and the `skill:` prefix cannot be claimed; names must not collide across active plugins and must bind to this plugin's `actionId` (or `actionPluginId` cross-plugin).
- **`composerCompleter`**: declares completion groups for `@`, `#`, or `:`. A source is an idempotent action (`{ kind: 'action', actionId, actionPluginId? }`, input `{ query, conversationId?, profileId? }` with context keys included only when declared by the schema, output `{ items: [{ id, label, insertText, hint?, icon?, reference? }] }`) or a public `{ kind: 'doc' | 'sessionDoc', name, itemsField }`. An item with a `ContextReference` stages it in the draft. Provide `helmx.context-resolver` to supply bounded context for references owned by your plugin.
- **Conversation header**. In `CONVERSATION_HEADER_SLOT`, call `registerMenuItems(items)` in an effect while `menuOpen` and return its disposer. For row menus set `Component.supportsMenuOnly = true`. In `menuOnly` omit title UI, respect `isSplit`, call `onNavigate?.()` after navigation and retain dialogs with `useLayoutEffect(() => active ? retainMenu?.() : undefined, [active, retainMenu])`.
- **Standby drafts**. `openAgentStandby(profileId, { draftScope, references, appendText, onlyIfEmpty: true })` leaves existing drafts and attachments untouched. Opening a draft never submits it.
- **Slots & cross-plugin composition**: `ctx.ui.slot` injects components into named host/plugin slots; host-reserved detail slots include `NODE_DETAIL_SECTION_SLOT` (`builtin:node/detail-section`, Props: `{ nodeId, isLocal, isOnline, isNew: false }` — no join tokens/commands, omit on new-node forms) and `MODEL_PROVIDER_DETAIL_SECTION_SLOT` (`builtin:model/provider-detail-section`, Props: `{ providerId, pluginId?, isDynamic, isNew: false }` — no API keys/secrets, omit on new-custom forms). Read other plugins' public docs with `usePluginDoc(name, pluginId)` and invoke cross-plugin actions with `callAction(actionId, input, { pluginId })`.

## `@helmx/ui` shared exports (`UI_SHARED_EXPORTS`)

Standalone Quiet Surface design system with zero plugin runtime dependency. Prefer these primitives over native `<select>`, `<input type="search">`, hand-rolled overlays/modals/kbd badges, or legacy `.btn*` / `.card` / `.modal*` classes:

| Category | Exported symbols | Key usage rules |
| :--- | :--- | :--- |
| **Scope & Locale** | `UiScope`, `useUiScopeId`, `UiLocaleProvider`, `useUiLocale`, `useUiTranslator`, `HELMX_LOCALES`, `DEFAULT_HELMX_LOCALE`, `isHelmxLocale`, `normalizeLocaleTag`, `parseLocalizedText`, `resolveLocalizedText`, `createLocaleTranslator` | `UiScope` stamps `data-plugin-id` via `display: contents` for portals/subtrees. |
| **Client UI State** | `UiStateScope`, `usePersistedState`, `useReadingPosition` | Use `usePersistedState<T>(key, initial, options?)` (returns `[value, setValue, clear]`) instead of raw `window.localStorage` / `window.sessionStorage`. Host wraps plugins in `<UiStateScope owner="plugin:<id>" lockOwner>` (unforgeable per-plugin sandbox; nested `<UiStateScope scopeKey="...">` only narrows `scopeKey`). Supports `tier: 'session' \| 'local' \| 'hybrid'` (default `'local'`), `scopeKey` (pass `conv:<id>` for automatic GC on conversation delete), `parse` runtime validator, `serialize`, `debounceMs` (with synchronous anti-zombie `clear()` and unload flush), `maxBytes` (default 32 KiB UTF-8; oversized stays memory-only and clears stale disk), `maxScopes` (default 30 LRU), and `enabled`; cleared automatically on host logout. Collapsible `<ScreenSection persistKey persistTier?>` opts into the same store. Use `useReadingPosition` for an opt-in content reader with its own capture and restore functions. |
| **Keep-Alive Lifecycle** | `KeepAliveBoundary`, `useKeepAliveBoundary`, `useKeepAliveCleanup` | Wraps keep-alive subtrees in React 19 `<Activity mode={active ? 'visible' : 'hidden'}>` and exposes a `KeepAliveBoundaryHandle` (`isHidden()`, `registerCleanup()`) so imperative resources (editors, Blob URL caches, custom subscriptions) survive hide/show transitions while tearing down deterministically on true unmount or hidden-child wake sweep. |
| **Visible subscriptions** | `useVisibleSubscription` | Pass `{ active, subscribe }`. A stable `subscribe(signal)` opens the resource, then reconciles the current snapshot. Release handles and cancel any pending work when the signal aborts. Hiding a tab or page aborts the scope. Showing it again creates a fresh scope. |
| **Radix Controls & Tabs** | `Switch`, `Checkbox`, `Select`, `MultiSelect`, `TreeSelect`, `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent`, `TabCount`, `SegmentedControl`, `TabStrip`, `openTab`, `pinTab`, `activateTab`, `reorderTab`, `closeTab`, `closeOtherTabs`, `closeTabsToRight`, `closeAllClosableTabs`, `pruneTabs`, `updateTabMeta`, `computeKeptAliveKeys` | Zero native `<select>`; `TabsVariant` is `'underline' \| 'segmented' \| 'pills'` (no `'default'`); use `<TabsList scrollable>` + `underline` only in container/drawer dividers; use `<TabStrip>` + pure `tab-strip-model` helpers for dynamic closable multi-tab strips. |
| **Overlays & Modals** | `Dialog`, `DialogPortal`, `DialogOverlay`, `DialogContent`, `DialogTitle`, `DialogDescription`, `DialogClose`, `DialogTrigger`, `ModalDialog`, `MobileSheet`, `Popover`, `PopoverRoot`, `PopoverTrigger`, `PopoverAnchor`, `PopoverPortal`, `PopoverClose`, `PopoverContent`, `PopoverHeader`, `PopoverItem`, `CompletionPopoverShell`, `useListKeyboardNav`, `Tooltip`, `TooltipProvider`, `TooltipRoot`, `TooltipTrigger`, `TooltipContent`, `DropdownMenu`, `DropdownMenuRoot`, `DropdownMenuTrigger`, `DropdownMenuPortal`, `DropdownMenuContent`, `DropdownMenuItem`, `DropdownMenuSeparator`, `DropdownMenuLabel`, `DropdownMenuGroup`, `PointDropdownMenu`, `useContextMenuTrigger`, `resolveContextMenuPoint`, `shouldBypassContextMenu`, `isEditableContextMenuTarget`, `isKeyboardContextMenuEvent`, `resolveKeyboardContextMenuPoint`, `AlertDialog`, `AlertDialogPortal`, `AlertDialogOverlay`, `AlertDialogContent`, `AlertDialogTitle`, `AlertDialogDescription`, `AlertDialogAction`, `AlertDialogCancel`, `AlertDialogTrigger`, `ConfirmDialog` | Use `<ModalDialog size="sm\|md\|lg\|fullscreen">` (replaces retired `.modal-*`); `<DropdownMenuItem>` supports `icon`/`description`/`shortcut`/`trailing`/`checked`/`danger`; pair `useContextMenuTrigger` + `<PointDropdownMenu {...menuProps}>` (with built-in editable/selection/Shift+click/keyboard `Shift+F10` guardrails and `data-context-menu-open="true"`) so left-click `...` menus and right-click context menus share one JSX tree; use `<CompletionPopoverShell>` + `<PopoverHeader>` + `<PopoverItem icon? badge? meta? trailing?>` + `useListKeyboardNav` for ALL input/composer-attached list popovers—both non-focus-stealing inline completion/slash menus and searchable pickers via declarative `header`/`search`/`triggerRef`/`onReturnFocus` (never hand-roll parallel `<PopoverRoot>`/`<PopoverContent>` shells); `<ConfirmDialog danger>` for irreversible deletes. |
| **Windowing** | `VirtualRows`, `VirtualGrid` | Use stable keys and measure rows. Selection spans all expanded items. |
| **Form, Card & List** | `ViewBoundary`, `Callout`, `StatusLight`, `TimelineRow`, `ToolDetailSection`, `ToolDetailText`, `ExecutionCard`, `ModelBadge`, `useModelDisplay`, `STATUS_LIGHT_TONES`, `STATUS_LIGHT_PRIORITY`, `normalizeStatusLightTone`, `isKnownStatusLightStatus`, `Button`, `IconButton`, `SplitButton`, `Badge`, `ToggleChip`, `ToggleChipGroup`, `Kbd`, `Stack`, `Input`, `Textarea`, `Field`, `HelperText`, `ErrorText`, `Card`, `CardSurface`, `ActionCard`, `SelectCard`, `CardGrid`, `TriageCard`, `TriageCardGrid`, `TriageProjectPill`, `TRIAGE_CARD_SELECTOR`, `TRIAGE_CARD_TRIGGER_SELECTOR`, `TRIAGE_CARD_ACTION_SELECTOR`, `List`, `ListRow`, `WorkingSetActionBar`, `WorkingSetControlRow`, `WorkingSetGroupTrigger`, `WorkingSetSection`, `WorkingSetList`, `WorkingSetRow`, `WORKING_SET_SECTION_HEAD_SELECTOR`, `WORKING_SET_SECTION_TOGGLE_SELECTOR`, `WORKING_SET_ROW_SELECTOR`, `WORKING_SET_ROW_TRIGGER_SELECTOR`, `WORKING_SET_ROW_ACTION_SELECTOR`, `MonoId`, `SearchBox`, `EmptyState`, `LoadingState`, `useArrowItemNavigation` | `Button` supports `secondary` (default), `primary`, `ghost` (`IconButton` default), `danger`, `inline`. Sizes are `md` 32px, `sm` 28px, `xs` 22px. `SplitButton` joins a primary action and `DropdownMenu` with a 1px divider (`variant="secondary\|primary\|contrast"`, `size="sm\|md"`, `pill`, `pending`, optional `label` or icon-only >2:1, `preventFocusOnPress`). `ToggleChip` and `ToggleChipGroup` support single/multiple selection, `mono` and the same sizes (default `sm`). Selection adds only an accent and preserves `icon`. Checkbox, radio and switch roles use `aria-checked`, others use `aria-pressed`. `Input` supports `prefix`/`suffix`/`mono`/`invalid`. Use `SearchBox` with `surface="default\|subtle\|frameless"`. `Card` places `actions` beside its title. `ActionCard` pairs `title` with inline `actions`. Add `icon`, `description` or `detail` as needed. For untitled content, `CardSurface` shows actions at top right on hover or focus, below on touch. `CardGrid` moves focus between `SelectCard` triggers with arrow keys. `ExecutionCard` and `ModelBadge` group workbench subagent/worker/workflow content into Header/Meta/Live/Body with one left `disclosure`, reflow at <=420px and 32px touch targets. Keep Abort out of the header. Grouped triage cards (Archetype 3) omit the icon box and heavy footer divider. Actions overlay on hover/focus. Disable 4-way navigation in multi-section stages with `keyboardNav={false}`. Pass `TRIAGE_CARD_TRIGGER_SELECTOR` to `useContextMenuTrigger`. `WorkingSet*` sidebar components use collapsible icon-free headers, two-line rows and vertical roving focus (`WORKING_SET_ROW_TRIGGER_SELECTOR`). Pick one light by `STATUS_LIGHT_PRIORITY` (failed > blocked > done > working > background). Exclude aborted/pending/idle. For custom lists/grids use `useArrowItemNavigation({ itemSelector, orientation, roving })` with roving for a single Tab entry. |
| **Outline Tree** | `OutlineTreeRow`, `getOutlineHeadingParents`, `useOutlineTree`, `getOutlineReadingLine`, `findOutlineReadingIndex`, `listenForOutlineScrollInput` | Use `getOutlineHeadingParents` to resolve Markdown heading ancestry. Pass ordered nodes, the current content anchor, and the outline list ref to `useOutlineTree`. Render each visible item with `OutlineTreeRow` inside a labelled `role="tree"` container with class `helmx-outline-tree`. The caller owns search, selection, and navigation targets. |
| **Markdown Editor** | `MarkdownEditor`, `MarkdownFrontmatterCard`, `extractMarkdownFrontmatter`, `composeMarkdownWithFrontmatter`, `TemplateSlotBuilderPopover`, `preloadMarkdownEditorRuntime`, `createMarkdownEditorLoader` | Shared WYSIWYG (Milkdown/ProseMirror) + Source Markdown editor with `variant="document\|field\|composer"`, optional `enableTemplateSlotInserter` & `templateSlotFormats`; `MarkdownFrontmatterCard` + `extractMarkdownFrontmatter` / `composeMarkdownWithFrontmatter` parse, render (aligned with Skills & File Preview), and losslessly re-compose leading YAML frontmatter blocks; `TemplateSlotBuilderPopover` provides the standalone template-slot variable builder popover for plain textareas; use `preloadMarkdownEditorRuntime` / `createMarkdownEditorLoader` for lazy runtime loading without duplicating ProseMirror/Milkdown setup. |
| **Page Layout Shells** | `Screen`, `useScreenSidebarHosted`, `useScreenTabHost`, `ScreenSection`, `ScreenToolbar`, `PaneToolbar`, `SelectionAskBar`, `useSelectionAsk`, `MasterDetail`, `BatchBar`, `DataTable`, `KvGrid`, `DockTray`, `DockTrayRow`, `ZoomPanStage`, `DiffView`, `buildTextDiffHunks`, `computeWordDiffSegments`, `decorateDiffHunks` | Single `<Screen toolbar={<ScreenToolbar ...>} sidebar={...} sidebarTitle={...} tabTitle={...} tabIcon={...} tabTooltip={...} tabDirty={...} onBeforeTabClose={...}>` shell (`sidebar` portals into host left sidebar on primary screens; read `useScreenSidebarHosted()` for split-pane fallback and mark mobile nav items with `data-sidebar-nav-close="true"`; multi-doc screens declaring `ScreenSpec.workspaceTabs` read `useScreenTabHost()` (`{ hosted, mergedNavigation, multiDocHosted, active, pinTab, closeTab }`) to coordinate peer host tabs. In a split, keep the screen title when `mergedNavigation` is true. Otherwise `<Screen headerLeading={...}>` can replace a repeated title with document navigation); use `<ScreenToolbar>` only for full-screen `<Screen toolbar>` and `<PaneToolbar start meta actions surface? border? density? label? />` for secondary/reader/modal/workbench compact toolbars (`@container (max-width: 680px)` P0–P3 shrink priority, zero-chrome inside `<ModalDialog toolbar>`); use `<SelectionAskBar>` + `useSelectionAsk` for unified floating/bottom-dock text-selection Ask AI across read-only prose, previews, and diffs (never in-flow top banners); `<ModalDialog fullscreenOnMobile>` for business details (icon-free header, `size="lg"` for complex forms); `<DataTable>` <= 3 columns in `< 560px` panels; use `<DiffView>` + `buildTextDiffHunks` / `decorateDiffHunks` / `computeWordDiffSegments` for unified read-only text and Git diffs (adaptive dual/single line numbers, hunk headers, word-level highlights, line-wrap toggle, and folding). |
| **Clipboard, Icons & Formatters** | `CopyButton`, `copyToClipboard`, `HelmxIcon`, `formatTime`, `formatCompactTimestamp`, `formatDurationMs`, `formatStopwatchMs`, `formatOffsetMs`, `resolveConversationTiming`, `formatBytes`, `normalizeProjectPathKey`, `formatProjectPathLabel`, `formatShortcutDisplay`, `isPinnedOpenClick`, `isSplitOpenClick`, `isSplitOpenKey`, `createNavigableItemHandlers`, `useHorizontalSwipe`, `useTabSwipe`, `isImeComposingEvent` | Reuse host formatters & `HelmxIcon` (zero Emoji, no duplicate time/byte/path/shortcut formatters); use `normalizeProjectPathKey` / `formatProjectPathLabel` for consistent project-directory grouping and collision disambiguation across host and plugins; pass `responsiveLabel` on `<CopyButton label="..." responsiveLabel />` inside compact toolbars so `<= 680px` auto-collapses to `28×28` icon buttons via `.pane-action-label`; use `createNavigableItemHandlers({ onOpen, onOpenSplit, shouldIgnoreRowEvent })` (backed by `isPinnedOpenClick` / `isSplitOpenClick` / IME-guarded `isSplitOpenKey`) for navigable sidebar/tree/list rows so `Mod+Click`/dblclick/middle-click pin and `Shift+Click`/`Mod+Enter` open in right split uniformly across host and plugins; use `useHorizontalSwipe` / `useTabSwipe(target, { items, value, onValueChange })` for passive touch horizontal tab/mode switching on mobile panels (with built-in system-edge, vertical-scroll, text-selection, and horizontal-scroll guards); use `isImeComposingEvent` for shared IME composition guards across native and React keyboard events. |

`ModelBadge` displays the catalog name automatically. For custom text, call `const displayModel = useModelDisplay()` in a component and use `displayModel(ref).name` for compact text or `.title` for the name and full reference. Keep the original reference for actions and settings.

For routed detail dialogs, pass `fullscreenOnMobile` and `closeWatcher={false}`. Use `initialFocus="first-field"` and `onSubmit` for forms. Dockable previews can use `allowDock={false}` to keep minimize and fullscreen controls while disabling docking.

## `@helmx/plugin-client` shared exports (`PLUGIN_CLIENT_SHARED_EXPORTS`)

Strictly disjoint from `@helmx/ui`; carries plugin runtime hooks, host-port subscriptions, slots, and host-coupled widgets:

| Category | Exported symbols | Key usage rules |
| :--- | :--- | :--- |
| **Context, Actions & Locale** | `usePluginContext`, `usePluginAction`, `usePluginQuery`, `PluginQueryState`, `usePluginLocale`, `usePluginTranslator`, `useSharedNowMs` | `usePluginContext()` gives `callAction`, `fetchRoute` (Bearer-injected for `/api/plugins/:id/routes<path>`), `submitInput`, `openScreen(target, options?)`, `closeScreen?(target, options?)`, `openSplitScreen(target, options?)`, `openAgentStandby`, `openConversationInSplit`, `openArtifact`, `openWorkbench(panelId?, params?)`, `notify`. `usePluginAction()` adds re-entrancy mutex + `pending`/`pendingKey`/`error`. |
| **Docs & SessionDocs** | `usePluginDoc`, `usePluginDocState`, `usePluginSessionDoc`, `usePluginSessionDocState` | `*State` hooks expose honest 3-state `{ data, status: 'loading' \| 'ready' \| 'error', error?, retry }`; `usePluginSessionDoc*` takes `conversationId` or `{ conversationId?, pluginId? }` with per-conversation SSE. |
| **Host Port Slices** | `useConversations`, `useConversation`, `isConversationArchived`, `useEnvironmentCheck`, `nodeIssue`, `questionLabel`, `usePlugins`, `usePluginConfig`, `useHostModels`, `useHostNodes`, `useHostProfiles` | `useHostModels` / `useHostNodes` / `useHostProfiles` strictly distinguish `undefined` (not injected / initial load incomplete) from `[]` (loaded & empty); `usePluginConfig<T>()` excludes `secret: true` fields. |
| **Screen, Timeline & Composer** | `useScreenParams`, `useScreenDialog`, `usePluginCommand`, `usePanelShortcut`, `useComposerCommand`, `useToolActivity`, `useTimelineToolCalls` | `useScreenParams()` returns `null` outside a plugin screen; `useScreenDialog()` exposes `dialogProps` for a `ModalDialog` driven by its Screen’s Hash params; `usePluginCommand(commandId, handler, { enabled?, containerRef? })` subscribes to declared `ctx.ui.command` (`target: 'command:<id>'`, gated by `useScreenTabHost().active` and the host-provided `PaneShortcutContext`, including through React portals); `useTimelineToolCalls(toolName)` yields sharded `TimelineToolCallSummary[]`. |
| **Document Position & Navigation** | `captureMarkdownViewport`, `collectMarkdownBlocks`, `parseMarkdownViewport`, `restoreMarkdownViewport`, `readMarkdownDocumentHeadings`, `slugifyMarkdownHeading`, `parseNavigationTarget`, `formatNavigationTargetHash` | Use `readMarkdownDocumentHeadings(text, lineOffset?)` to produce the same heading IDs as `MarkdownView`. Set `sourcePositions` on the standalone Markdown view to attach source line ranges. Use the navigation helpers for explicit targets, including `conversation:<id>?entry=<id>`. |
| **Pure Decode, Text & Cache Utils** | `isRecord`, `asRecord`, `isPosInt`, `isNonNegInt`, `readString`, `readNonEmptyString`, `readTrimmedString`, `readTrimmedStrings`, `readEnumValue`, `formatErrorMessage`, `utf8ByteLength`, `truncateText`, `pad2`, `getBoundedCacheEntry`, `putBoundedCacheEntry` | Browser-safe decoders, text utilities and bounded LRU caches. Also exported by `@helmx/plugin-client/pure`. |
| **Answer cards** | `PresentedCard`, `CardLayoutPreview` | Verify the input receipt before rendering. Measure an isolated read-only preview at 280 or 900 px. |
| **Host Widgets & Slots** | `ModelPickerControl`, `SchemaFieldControl`, `SchemaForm`, `GroupComposer`, `GroupActivity`, `TemplateSlotComposer`, `resolveTemplateSlotComposerCopy`, `mergeTemplateSlotComposerCopy`, `parsePromptTemplate`, `hasTemplateSlots`, `createTemplateSession`, `updateTemplateSessionValue`, `renderTemplateText`, `findFirstMissingRequiredSlot`, `isTemplateUntouched`, `findTemplateSlotOccurrences`, `formatTemplateSlotToken`, `DirectoryPickerModal`, `DirectoryInput`, `formatModelShortName`, `resolveEffectiveThinkingLevel`, `resolveDefaultChainThinkingLevel`, `resolveModelPickerCopy`, `modelCatalogRefreshNotice`, `resolveSchemaFieldCopy`, `resolveSchemaFormCopy`, `mergeSchemaFormCopy`, `SCHEMA_FORM_ENUM_UNSET_VALUE`, `allowsUnsetChoice`, `toSchemaFieldSpec`, `resolveSchemaFieldPlaceholder`, `extractSchemaFormFields`, `buildSchemaFormInitialState`, `buildSchemaFormInitialValues`, `validateAndBuildSchemaFormPayload`, `serializeSchemaFormValuesToJson`, `hydrateSchemaFormValuesFromJson`, `schemaFormErrorsFrom`, `isSchemaTimezoneValue`, `readSchemaValuePath`, `schemaValuePath`, `resolveBrowseNodeTarget`, `resolveDirectoryPickerCopy`, `cleanStringListValues`, `PluginSlot`, `PluginScope`, `MarkdownView`, `MarkdownText`, `CodeBlockView`, `ToolCallDetails` | Pass `variant="field"` on `ModelPickerControl` in forms/drawers; use `<DirectoryInput mode="directory\|file" nodeId={...} />` (or `<DirectoryPickerModal mode="directory\|file" />` for custom triggers) instead of hand-rolling directory/file inputs; use `<SchemaFieldControl>` for individual schema-driven fields, `<SchemaForm>` + `extractSchemaFormFields` / `buildSchemaFormInitialValues` / `validateAndBuildSchemaFormPayload` for full JSON Schema `type: 'object'` forms (`boolean \| select \| multi-select \| string-list \| number \| model \| node \| profile \| directory \| file \| text`), and `<TemplateSlotComposer>` + `createTemplateSession` / `updateTemplateSessionValue` / `renderTemplateText` / `parsePromptTemplate` / `hasTemplateSlots` for parameterized double-brace slot inline fill-in-the-blank inputs (pass `allowedFormats` and `browseNodeId` as needed); wrap custom subtrees/portals in `<PluginScope>`; `<ToolCallDetails>` opens artifacts via `ctx.openArtifact`. Pass `schemaFormErrorsFrom(error)` to `SchemaForm.fieldErrors` to display server validation at the matching fields. Use `<ConversationActivityLine conversationId={id} status="working" />` for a single line of live conversation activity. Pass `status="blocked"` for a task waiting for approval. |

- `TreeSelect` takes `aria-label`, `nodes`, `getId`, `value` and `onChange`. Give branches stable IDs and leaves values. Set `selectionMode="nodes"` and provide branch values to select a branch as one item, including empty branches. Mark nodes `included` when a selected ancestor is outside the rendered tree. With `multiple`, pass a matching subtree and `filterKey` to toggle matches while retaining all selections in `value`.
- Embed `builtin:notes/picker` with `PluginSlot` in single-slot mode. Pass `value`, `onChange`, `multiple` and `onValidityChange` in `slotProps`. Pass `includeScopes: true` to allow vault and folder selections alongside note references. Check validity before saving.
- `GroupComposer` shares scoped standby drafts. `GroupActivity` gives `directoryDoc`/`groupId` counts and `attentionLimit` root/target pairs. Pass `{ askId }` to `openScreen` or `openSplitScreen` to select a pending request in its conversation.
- `usePluginQuery(actionId, input, { revision, delay, enabled, retainData })` supports repeatable reads. Set `retainData` to keep the same result visible while disabled or on refresh errors. Gate edits on `result.ready`. Pass the result to `<PluginQueryState query={result} />` for loading, errors and retry.

### Action feedback

Use `ctx.notify(message, level, { body?, view?, tag? })` for an operation result. Use `success` for completed work and `info` for submitted requests. Add a diagnostic body to `warning` and `error` when the reason is available. Show errors beside the form or control when it can display them. Pass `view` for an explicit destination on a success notice.

Search actions can declare a localized `successNotice` and `noticeLevel: 'info'` for a submitted request. The default level is `success`. Use `modelCatalogRefreshNotice(result, resolveModelPickerCopy(locale))` to format a catalog refresh outcome consistently with the model picker.
