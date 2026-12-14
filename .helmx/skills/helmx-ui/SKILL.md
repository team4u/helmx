---
name: helmx-ui
description: Use when designing, implementing, or refactoring any Helmx Web UI—core @helmx/web pages, built-in plugins, or external micro-apps (client/*.tsx). Defines the single Helmx UI HIG (Quiet Surface, 32/28/22px scale, @helmx/ui Radix primitives, Screen/DetailDrawer shell, density rules, and delivery checklist).
---

# Helmx UI Human Interface Guidelines (HIG)

## Core Principle: Diverse Domain Patterns, One Unified Shell and Atom Kit

> **Diverse list and stage patterns by domain; single unified shell, atoms, and interaction grammar across core and plugins.**
> （模式随业务多元，外壳与原子零件全站唯一。）

Core `@helmx/web` views (Five System Centers, Conversation Overview, workbench, modals) and all plugins share **100% of `@helmx/ui` primitives, tokens, and interaction grammar** (plugin hooks, slots, and host-coupled widgets `ModelPickerControl`, `DirectoryInput`, `DirectoryPickerModal`, `SchemaFieldControl`, and `SchemaForm` live in `@helmx/plugin-client`). Never create parallel page shells, legacy aliases, or per-page form/button restyles.

## 1. Quiet Surface Visual Principles

- **Paper-neutral surfaces & hairlines**: Build hierarchy with semantic surface tokens (`--bg`, `--bg-elevated`, `--bg-subtle`, `--bg-muted`) and `1px` hairlines (`--border`, `--line-2`), not heavy shadows or saturated fills.
- **Unified 2-token subtle focus ring**: Every focusable element uses the two focus tokens in `tokens.css` (`--border-focus` subtle `1px` hairline and `--focus-ring-soft` soft `2px` outer halo; legacy `--focus-ring` is retired; `@media (forced-colors: active)` enforces `outline: 2px solid CanvasText !important`). Four focus tiers: (1) flat/ghost controls and delegated rows use `1px` hairline (`0 0 0 1px var(--border-focus)`, or `inset` inside clipped/list containers; custom `<button>` must set `border-radius`); (2) bordered inputs/buttons/cards use `border-color: var(--border-focus)` + `box-shadow: 0 0 0 2px var(--focus-ring-soft)`; (3) solid `primary`/`danger` buttons use `0 0 0 1.5px var(--bg-elevated), 0 0 0 2.5px var(--border-focus | --err-border)`; (4) full-pane scroll regions use a `2px` left-edge bar only. Composite rows (`div > button.main + trailing actions`) MUST delegate `:focus-visible` to the outer rounded container via exact-selector `:has()` (`.row:has(.row-main:focus-visible) { box-shadow: inset 0 0 0 1px var(--border-focus); }` + `.row-main:focus-visible { outline: none; box-shadow: none; }`, no ancestor prefixes), and nested `<input>`/`<textarea>` inside `:focus-within` frames MUST set `box-shadow: none`. Never erase both `outline` (`none`/`0`) and `box-shadow: none` on `:focus-visible` without an explicit focus border/ring or same-stylesheet `:has(<selector>)` / `<selector>::after` delegation.
- **Restrained color semantics**: Reserve `--accent`, `--ok`, `--warn`, `--err` (and `*-bg` / `*-border`) for focal actions and honest status signals. Never hardcode hex colors.
- **Numeric & technical typography**: Use `tabular-nums` for counts, durations, quotas, timestamps; `mono` (`--font-mono`) for IDs, model keys, paths, ports, cron expressions.
- **Zero Emoji iron rule**: Never put Emoji in UI copy, titles, navigation, buttons, badges, or cards. Use plain text and `lucide-react` icons via `<HelmxIcon>`.
- **Right-side `StatusLight` alignment (6px)**: Every `<StatusLight>` sits at a constant distance from the container's right edge: **Execution rows** (`ExecutionCard`, `TimelineRow`) pin it rightmost after `actions` (`[Telemetry/Badges] → [Navigation] → [Actions] → [StatusLight]`); **Rosters/catalogs/sidebars/dialogs** lock trailing width (`ListRow` uniform `actions` + `<Switch>` in `trailing`; `SelectCard`/sidebars max 1 `...` menu; `TabSwitcherDialog` `[Pin?] → dot → [fixed ×]`; `OmniboxRow` fixed `14px` slot). Exceptions: KV prose, `ScreenSection`, `TabStrip` `dot / ×`.

## 2. Control Scale (32 / 28 / 22px Parity)

Side-by-side controls in the same row MUST share the same height tier (`tokens.css`).

| Tier | Height Token | Radius Token | Font / Icon | Primary Placement | Exact Height-Parity Controls |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`md`** | `--control-h-md: 32px` | `--control-radius-md` (`--radius-sm`, 7px) | `--control-font-md: 13px` / 14px | Drawer/modal form fields, standalone input rows, dialog footers | `Button`, `IconButton`, `Input`, `Select`, `MultiSelect`, `SearchBox`, `SegmentedControl`, `ToggleChip`, `ModelPickerControl(variant="field")`, `DirectoryInput` |
| **`sm`** | `--control-h-sm: 28px` | `--control-radius-sm` (`--radius-xs`, 5px) | `--control-font-sm: 12px` / 13px | **Topbar actions, `ScreenToolbar`, `PaneToolbar`, narrow panels, list/card inline controls** | All controls above + `Tabs(variant="pills")` (radius `999px`) |
| **`xs`** | `--control-h-xs: 22px` | `--control-radius-xs` (`--radius-xs`, 5px) | `--control-font-xs: 11px` / 12px | List/table trailing micro-buttons, `SelectCard` single-line footers, composer pills, tool trace actions | `Button`, `IconButton`, `ToggleChip`, `.helmx-toolbar-pill` (`Badge` `20px` sharp `5px` tag; `Kbd` `20px` `md` / `18px` `sm`) |

## 3. Base Controls Contract

### 5-Variant `Button` and `IconButton`

`'default'` is **removed** from `Button`, `IconButton`, and `Tabs`—never write `variant="default"`. `Button` defaults to `variant="secondary"`, `size="md"`; `IconButton` defaults to `variant="ghost"`, `size="md"`.

| Variant | Role | Hard Rules |
| :--- | :--- | :--- |
| **`secondary`** | Standard actions (Refresh, Export, Import, Cancel) | Default `Button` variant; white surface + `1px` border. |
| **`primary`** | Single primary create or submit action | **At most 1 `primary` per focus zone** (topbar, empty state, drawer/modal footer); always rightmost (before split toggle in topbars). |
| **`ghost`** | Row-trailing icons, close buttons, subtle cancel | Default `IconButton` variant; borderless transparent. |
| **`danger`** | Destructive delete/remove/reset actions | Irreversible actions MUST be gated by `<ConfirmDialog danger ... />`. |
| **`inline`** | Inline expand, retry, jump micro-actions | Borderless compact text action. |

- **Async & icon-only**: Pass `pending` (pairs with `usePluginAction`). Icon-only buttons use `<IconButton>` with non-empty `label`/`aria-label`.
- **Split actions**: Use `<SplitButton variant="secondary|primary|contrast" size="sm|md" pill? ...>` instead of hand-rolled split capsules; omit `label` for compact icon-only splits (>2:1 ratio) and pass `preventFocusOnPress` beside text inputs.
- **Responsive toolbar & topbar labels (`.pane-action-label` / `<CopyButton responsiveLabel />`)**: Wrap collapsible `size="sm"` button labels in `<span className="pane-action-label">` (keep `aria-label`/`title` on the button) and pass `responsiveLabel` on `<CopyButton label="..." responsiveLabel />` (direct and multi-option menu modes). At `@container (max-width: 680px)` / `@media (max-width: 680px)`, `@helmx/ui` hides `.pane-action-label` and auto-collapses single-icon `sm` buttons to `28×28` square icon buttons while preserving width for buttons with sibling `<Badge>`, dual-icon dropdown triggers, or `.helmx-copy-menu-trigger`. Never duplicate per-view icon-collapse CSS.

### `SearchBox`, `Input`, and Host Field Widgets

- **`SearchBox`**: `variant?: 'default' | 'toolbar'`, `surface?: 'default' | 'subtle' | 'frameless'` (default `'default'`), `size?: 'sm' | 'md'` (default `'md'`). `surface="default"` for toolbars (`<SearchBox variant="toolbar" size="sm" />`: `28px`, `200–260px` right-aligned, expands `100%` at `<= 680px`, single clear, `Esc` clear-then-blur in `ScreenToolbar`); `surface="subtle"` for sidebars/popovers/searchable selects; `surface="frameless"` for command palettes/modal header search. **Never hand-roll search inputs or use `<input type="search">`**.
- **`Input`**: Supports `size?: 'sm' | 'md'`, `prefix`, `suffix`, `inputClassName`, `mono`, `invalid` (`.helmx-input-wrap` owns border + `:focus-within` + `FieldContext`).
- **`ModelPickerControl`** (`@helmx/plugin-client`): Use `variant="field"` (`size="sm|md"`) in forms/drawers (`32px`/`28px` parity with `Select`, auto-connects `<Field>`). Never restyle `.composer-model-button`.
- **`DirectoryInput` & `DirectoryPickerModal`** (`@helmx/plugin-client`): Use `<DirectoryInput mode="directory|file" nodeId={...} size="md|sm" />` (or `<DirectoryPickerModal mode="directory|file" />` with a custom trigger). Never hand-roll filesystem browsers.
- **`SchemaFieldControl` & `SchemaForm`** (`@helmx/plugin-client`): Reuse for schema-driven fields (`boolean|select|multi-select|string-list|number|model|node|profile|directory|file|text`) and JSON Schema `object` forms (`extractSchemaFormFields` / `buildSchemaFormInitialValues` / `validateAndBuildSchemaFormPayload`).

### Selector & Physical-Location Tab Rules

Choose strictly by placement and cardinality. `TabsVariant` is `'underline' | 'segmented' | 'pills'`—**zero `variant="default"`**.

| Scenario / Placement | Required Primitive | Hard Rules |
| :--- | :--- | :--- |
| **Dynamic closable multi-tab working sets** | `<TabStrip variant="workspace\|panel">`, `<TabCountButton>`, `<TabSwitcherDialog>` + `tab-strip-model` | `36px` workspace (`--tab-rail-bg`, `afterList` `+`, `sm` actions) / `36px+` panel strip with overflow popover, active `...` menu, and per-tab desktop right-click / keyboard (`ContextMenu` / `Shift+F10`) `<PointDropdownMenu>` alias (supports inactive background tabs while omitting active-tab shortcuts). Closable tabs show one dot (`statusTone` > `dirty`) transitioning to `×` on hover/focus-within (`@media (hover: hover)`); fixed/popover/`TabSwitcherDialog` right-align the dot. Collapses at `<= 680px` viewport / `<= 420px` container (`<= 860px` mobile uses `<TabCountButton>`); `ScreenSpec.workspaceTabs` flattens into peer host tabs. |
| **Container or drawer divider tab bars** | `Tabs(variant="underline")` + `<TabsList scrollable>` + `<TabCount>` | **Use `underline` ONLY for static container/drawer dividers** (`36px`, `2px` indicator, SSR-safe overflow fades via `scrollable`). Never stack above `ScreenToolbar`. |
| **2–5 mutually exclusive views or modes** | `SegmentedControl(size="sm")` or `Tabs(variant="segmented", size="sm")` | Carries `flex-shrink: 0; max-width: 100%` by default (P0 non-crush invariant). Keep labels short; place left in `ScreenToolbar`, in `<PaneToolbar start={...}>`, or inline in forms. |
| **Multi-filter status/category bars with counts** | `Tabs(variant="pills", size="sm")` + `<TabCount>` | Soft `--bg-muted` active fill + inline `tabular-nums` count; never nest bordered `<Badge>` inside triggers. |
| **5+ options or dynamic resources** | Radix `Select` / `MultiSelect` (`searchable` for long lists) | **Native `<select>` is strictly forbidden repo-wide.** |
| **Boolean state** | `Switch` (immediate) or `Checkbox` (deferred/batch) | Pair with `<Field htmlFor={false}>` for self-labeled or multi-control groups. |
| **Inline multi/single-select tag chips** | `ToggleChip` + `ToggleChipGroup` (`size="sm\|xs\|md"`, `mono`, `icon?`) | Accent highlight only (`--accent` border/text + `--accent-bg`, `font-weight: 500`)—**never render checkmarks or `+` icons**; keep semantic `icon` unchanged. Auto-binds `aria-checked` (`checkbox\|radio\|switch`) else `aria-pressed`. |

### Overlays, Modals, Shortcuts, Composer Pills, and Empty / Loading States

- **Unified Overlay Surface**: `Popover`, `DropdownMenu`, `Select`, `ModelPicker` share one surface (`var(--pop-bg)`, `1px solid var(--border)`, `--radius-md`, `--shadow-lg`). Use `<DropdownMenuItem icon description shortcut trailing checked danger>`, `<PopoverHeader title subtitle trailing divider>` + `<PopoverItem active selected danger icon meta trailing>`, and `useListKeyboardNav`.
- **Desktop Context Menu Alias (`<PointDropdownMenu>` + `useContextMenuTrigger`)**: For tabs, conversation rows/cards, and collection items that expose a visible `...` menu, desktop right-click and keyboard `ContextMenu` / `Shift+F10` act as a unified shortcut alias sharing the **exact same menu JSX and business state** (import `PointDropdownMenu` and `useContextMenuTrigger` directly from `@helmx/ui`; zero extra DOM when closed, stamps `data-context-menu-open="true"` on the active surface without relying on `:hover`, restores focus to the primary focusable trigger on `Esc` while yielding automatically to follow-up `<Dialog>` / `<ConfirmDialog>`, and disables interception in batch-selection mode or when zero menu items render). Built-in passthrough guardrails MUST stay intact: (1) editable targets (`<input>`, `<textarea>`, `[contenteditable]`) pass through to the browser native menu; (2) non-empty text selections (`window.getSelection()`) inside the surface pass through; (3) pointer `Shift+Right-click` always escapes to the native menu (while keyboard `Shift+F10` / `ContextMenu` anchors to `getBoundingClientRect()` bottom-left instead of `(0, 0)`); (4) nested rows/trees stop propagation on interception so child right-click never triggers a parent menu, and React synthetic events bubbling from portalled overlays (`!currentTarget.contains(target)`) are bypassed automatically.
- **Focus hand-off**: `DialogContent` / `ModalDialog` restores prior focus on close; call `preventDefault()` in `onCloseAutoFocus` when moving focus elsewhere, never leaving focus on `<body>`.
- **Roving lists, card grids & zoomable canvases**: `<List>`, `<CardGrid>`, `<TriageCardGrid>`, and `<WorkingSetList>` enable single-stop WAI-ARIA roving by default (`keyboardNav = true`): Tab lands once, `ArrowUp`/`ArrowDown` (4-way in `CardGrid`/`TriageCardGrid`) move across triggers, `ArrowRight`/`ArrowLeft` step into/back from trailing actions (`tabIndex={-1}`). Never nest interactive elements, set positive `tabIndex > 0`, or unconditionally call `e.stopPropagation()` in `onKeyDown`. `<ZoomPanStage>` exposes `tabIndex={0}` + `role="region"` for arrow-key panning and `+`/`-`/`0` zoom.
- **Plugin keyboard commands**: Register via `ctx.ui.command({ id, title, shortcut, screenIds?, target: 'command:<id>' })` and consume with `usePluginCommand(commandId, handler, { enabled?, containerRef? })` (auto-gated on `useScreenTabHost().active` and `[data-helmx-panel]`), or use container `onKeyDown`. Raw `window`/`document`/`globalThis.addEventListener('keydown'|'keyup', ...)` is forbidden in plugins (sole narrow opt-out `// helmx-hygiene-allow(no-raw-global-keydown-in-plugin): <reason>` for capture recorders / non-focusable overlays gating `screenActive`, visibility, and IME).
- **`<ModalDialog>` & `<Kbd>`**: Use `<ModalDialog size="sm|md|lg|fullscreen">` (never retired `.modal-*`: `.modal-backdrop`, `.modal-confirm`, `.modal-header`, `.modal-title`, `.modal-body`, `.modal-footer`, `.modal-fullscreen`); pass `dockable` on read-only previews, omit on forms/confirmations. Use `<Kbd size="sm|md" desktopOnly?>` instead of `.kbd-hint`.
- **Composer Status Row & Toolbar Pills**: In `.composer-status-row` (`COMPOSER_STATUS_SLOT`), read-only telemetry stays plain text; clickable indicators use `22px` `.helmx-toolbar-pill` (`--accent|--warn|--err`, `-main`, `-clear`; `--accent` for active mode toggles in `COMPOSER_TOOLBAR_SLOT`).
- **Empty, Loading & View-State Persistence**: Always use `<EmptyState compact|prominent>` and `<LoadingState>`. Raw `localStorage`/`sessionStorage` is forbidden—use `usePersistedState<T>(key, initialValue, { tier, scopeKey, parse, debounceMs })` (`'local'` durable, `'session'` per-tab, `'hybrid'` host `WorkspaceScene` only; `scopeKey: 'conv:<id>'` for auto-GC) or `<ScreenSection collapsible persistKey="..." persistTier?="local|session">`.

## 4. Stage and List Archetypes (5 First-Class + Domain-Extensible)

Choose the layout fitting the domain's information model (**Hairline Roster List is NOT the only layout**; custom domain stages like Kanban/calendar/waterfall are welcome when built from `<Screen>`, `32/28/22px` controls, and tokens).

| Archetype | Shared SDK / Shell Primitive | Best Fit | Structure & Guardrails |
| :--- | :--- | :--- | :--- |
| **1. Hairline Roster List** | `<List density="default\|compact">` + `<ListRow>` | Rules, configs, port mappings, triggers, workflows, runs, templates, narrow lists | `1px` hairline; `<button aria-pressed>` (identity `leading`) → `trailing` (facts + `<Switch>`) → `status` (`<StatusLight>`) → uniform-width hover/focus `actions` (`@media (hover: hover)`, visible on touch; use `disabled`, never omit); single column at `<= 680px`. |
| **2. Object Card Grid** | `<CardGrid minWidth="sm\|md\|lg">` + `<SelectCard>` | Asset/marketplace catalogs (Profiles, Models, Plugins, Skills, Nodes) | `32x32` `icon`, header `badges`, right-aligned `status` (`<StatusLight>`, never in `badges`), 2-line `description`, max 1 `...` menu in `actions`, sharp `5px` `<Badge>` in `children`, single-line `xs` `footer`. |
| **3. Grouped Triage Stage** | `<Screen toolbar>` + `<ScreenSection collapsible rule leading count>` + `<TriageCardGrid>` + `<TriageCard>` + `<TriageProjectPill>` + `<BatchBar>` (paired with `<WorkingSetActionBar>` / `<WorkingSetControlRow>` / `<WorkingSetGroupTrigger>` / `<WorkingSetSection>` / `<WorkingSetList>` / `<WorkingSetRow>` in sidebars) | Multi-dimension boards (`ConversationOverview`, `TerminalOverviewStage`) and quiet sidebar working sets | Lightweight triage cards (no 32x32 icon box or heavy footer divider, `tone`, `quiet`, hover/focus right actions hiding `22x20` status slot, `TRIAGE_CARD_TRIGGER_SELECTOR`); collapsible icon-free sidebar sections and 2-line quiet rows (`WORKING_SET_ROW_TRIGGER_SELECTOR`, single-stop roving nav, `sm (28px)` filters, `sp.*` URL params). |
| **4. Structured Data Table** | `<DataTable loading empty columns label>` | **Only** multi-column horizontal numeric comparison (quotas, ledgers, billing) | `--bg-subtle` header, `tabular-nums`, built-in `<LoadingState>`/`<EmptyState compact>`. **Hard rule**: `< 560px` panels/drawers MUST NOT exceed 3 columns—use `<List>`. |
| **5. Master-Detail / Full-Bleed Canvas** | `<Screen layout="full-bleed">` + `<MasterDetail master detail mobilePane masterWidth>` | Diff inspectors (`builtin:changes`), DAGs, zoomable diagrams (`builtin:mermaid`), multi-pane workbenches | Edge-to-edge stage below 46px topbar and optional sticky `toolbar`; collapses to `mobilePane` (`master`/`detail`) at `@container (max-width: 680px)`. |

## 5. Single Unified Page Shell and 4 Container Densities

Core System Centers, Conversation Overview, and Plugin Screens share ONE `<Screen>` shell:

```text
+------------------------------------------------------------------------------+
| 1. 46px Topbar (.pane-topbar): [Icon] Title [Secondary(sm)] [+ Primary(sm)]  |
| 2. Sticky Single-Layer <ScreenToolbar>: Left Filter/Switch | Right SearchBox |
| 3. Single Scroll Stage: contained (centered max-width) | full-bleed (canvas) |
+------------------------------------------------------------------------------+
```

- **Locked `<ScreenToolbar>` vs compact `<PaneToolbar>`**:
  - **`<ScreenToolbar>`** is strictly for the single sticky full-screen `<Screen toolbar={<ScreenToolbar />}>` filter/search bar (left switch/filter, right `SearchBox`; never stack underline tabs above it or place Create/Primary actions inside—view actions belong in `<Screen actions>`).
  - **`<PaneToolbar start meta actions surface? border? density? label? />`** is the unified compact toolbar for secondary panes, readers, preview surfaces, modals (`<ModalDialog toolbar={<PaneToolbar surface="transparent" border="none" ... />} />`, zero-chrome integration without double borders), and workbench panels. Pure CSS `@container (max-width: 680px)`, zero JS `ResizeObserver` (container contexts on `.helmx-pane-toolbar`, `.helmx-pane`, `.helmx-right-pane`, `.helmx-workbench-view`, `.helmx-modal-docked`, `.helmx-modal-fullscreen`, `.primary-drawer-content`), with 4-tier shrink priority:
    1. **P0 (`start`)**: Mode switches (`SegmentedControl` `flex-shrink: 0`), outline triggers, file pickers—never crushed, Row 1 left.
    2. **P1 (`actions`)**: Right-pinned action buttons & `PluginSlot` (`margin-left: auto; flex-shrink: 0`); `sm (28px)` buttons with `<span className="pane-action-label">` and `<CopyButton responsiveLabel />` auto-collapse to `28×28` icon buttons at `<= 680px` (wrapping as a group at ultra-narrow widths without clipping `start`).
    3. **P2 (`.helmx-pane-toolbar-title` in `meta`)**: Single-line truncated path/title (`text-overflow: ellipsis`, `min-width: 0`).
    4. **P3 (`meta` read-only badges & stats)**: Drops onto Row 2 full-width at `<= 680px` **only when `start` is non-empty**; stays Row 1 left when `start` is absent; emits zero Row 2 markup when `meta` is omitted. Recipe: `references/patterns.md` §8.
- **Host bridge & `ScreenFrame`**: `<Screen>` provides `toolbar`, `topbar`, `icon`, `topbarEnd`, `banner`, `overlays`, `dataView`, `contentClassName`, `bodyId`, `bodyRole`, plus `tabTitle`/`tabIcon`/`tabTooltip`/`tabDirty`/`onBeforeTabClose` (preserved across `<Activity mode="hidden">`). Multi-doc screens read `useScreenTabHost()` (`{ multiDocHosted, active, pinTab, closeTab }`) to omit nested tab strips, gate shortcuts, pin on edit, and close on delete. Extend host-only `ScreenFrame` instead of re-rolling `.helmx-pane.screen-pane` (not in `UI_SHARED_EXPORTS`).

### 4 Container Density Boundaries

1. **Full-Screen Stage (`Screen`)**: `sm (28px)` topbar/toolbar; `46px` unified single-line header baseline (`.pane-topbar`, `.right-stage-tab-bar`, `<DetailDrawer>`) over `--shadow-drawer`. Create/edit opens right-side `<DetailDrawer>` (`520–560px` desktop, `100vw` at `<= 680px`) with `useScreenDrawer`:
   - **Header & mode parity**: Minimal icon-free header (`title`, optional `titleExtra` status `<Badge>`, optional `<MonoId>` `meta`, `belowTitle`, right close; no left icon box). Create shows only `"New <Entity>"`; edit shows entity `title`, status `<Badge>`, and `<MonoId>`.
   - **Focus, submit & footer**: Read-only drawers keep `initialFocus="container"`; form drawers pass `initialFocus="first-field"` and `onSubmit` (`Mod+Enter` + `Esc`, both IME-guarded via `isImeComposingEvent`). Stack `<= 6` fields in `<Stack gap="md">`, group larger forms in `<Card variant="subtle">`; `md (32px)` fields, dirty-state gating on edit, sticky `size="sm"` footer (`variant="danger" size="sm"` delete on edit + `<div className="flex-1" />` + `ghost` cancel + rightmost `primary` create/save).
2. **Side & Right-Stage Panels (`workbenchPanel`, `settingsPanel`, drawer `slot`, `>= 1024px` `.helmx-right-pane`)**: Compact panels (`360–540px`, `preferredWidth: 'compact'`) use `sm (28px)` / `xs (22px)` controls, `<PaneToolbar>` for compact headers, `<KvGrid>`, `<List density="compact">`, single-column `<Card variant="subtle">`, and `<ExecutionCard>` + `<ModelBadge>` (left `disclosure`, rightmost `status`, `32px` touch targets, zero header/tray Abort buttons—stop lives in child drawer or `<ConfirmDialog danger>` expanded footer). Forbid multi-column `<CardGrid>` and `> 3`-column `<DataTable>`. Use `<TabStrip variant="panel">` for right-stage tabs and `Tabs(variant="underline")` + `<TabsList scrollable>` for static sub-pane dividers. Rich `workbenchPanel`s opt into `layout: 'full-bleed'` + `preferredWidth: 'wide'` and adapt via `@container` (no duplicate split-open buttons).
3. **Timeline Inline Blocks (`toolView`, `timelineRenderer`, `json-render`)**: Every single-line card uses `<TimelineRow>` (never `.trace-row*` markup; `26px` desktop, `32px` touch targets, `--timeline-row-gap`). `title`, `trailing` (elapsed), `status` (left of `navigation`/`actions`), and rightmost `statusLight` stay complete; `summary` ellipsizes; `secondary` hides at `<= 450px` unless `stacked`. `replaceRow` forwards `disclosure={props.disclosure}`; jumps use `navigation`; buttons wrap in `<TimelineRowAction>` inside `actions`. Recipe: `references/patterns.md` §7.
4. **Centered Modals (`<ModalDialog>` / `<ConfirmDialog>`)**: `<ModalDialog size="sm|md|lg|fullscreen">` (`sm`/`md` `440–560px`; `lg`/`fullscreen` for previews/diffs/diagrams; `46px` header, `--shadow-modal`, `--radius-lg`; pass `<PaneToolbar surface="transparent" border="none" />` in `toolbar`). Restrict to confirmations, short forms (`<= 4` fields), single credentials, shortcuts, and media previews—never management lists.

## 6. Creative Zone Boundaries and CSS Hygiene

- **Domain craft vs zero private CSS**: Express craft inside `<Screen layout="full-bleed">` canvases and card/`ListRow` slots. Compose from SDK primitives and host tokens; add local `styles.css` only for uncovered domain structures—never copy host component CSS or edit `packages/web/src/styles.css` from a plugin.
- **Retired legacy classes (statically enforced)**: Raw `.btn`, `.btn-*`, `.input`, `.input-sm`, `.section-flat`, `.form-grid`, `.kv-list`, `.card`, `.tabs-bar`, `.tab-btn`, standalone `modal`/`modal-*` (`.modal-backdrop`, `.modal-confirm`, `.modal-header`, `.modal-title`, `.modal-body`, `.modal-footer`, `.modal-fullscreen`), `.dropdown-panel`, and `.kbd-hint` are forbidden on intrinsic JSX elements (`pnpm check:hygiene` / `helmx plugins doctor`).
- **Mandatory `:hover` & static keyboard/a11y hygiene gates**: Every `:hover` MUST sit inside `@media (hover: hover)` (`hover-media-gate`), with hover-revealed controls visible under `@media (hover: none)` or `:focus-within`. Static 1:1 gates: `focus-ring-erasure`, `no-positive-tabindex`, `no-nested-interactive`, `no-unconditional-keydown-stop`, `no-raw-global-keydown-in-plugin`. Avoid bulk inline `style` objects except dynamic coordinates/dimensions.

## 7. Pre-Delivery Checklist

- [ ] **Zero Emoji** in all UI copy, titles, icons, badges, and empty states.
- [ ] **Buttons & Tabs**: zero `variant="default"`; max 1 `primary` per focus zone (rightmost); `<TabStrip variant="workspace|panel">` for closable tabs (`useScreenTabHost()` on `workspaceTabs`); `underline` + `<TabsList scrollable>` ONLY for static dividers; `segmented` (`flex-shrink: 0`) for 2–5 modes; `pills` + `<TabCount>` for filters.
- [ ] **Compact toolbars (`<PaneToolbar>`) & `<Screen>` shell**: `<ScreenToolbar>` ONLY for full-screen `<Screen toolbar>` (left filter, right `SearchBox`; view actions in `<Screen actions>`); reader/preview/modal (`<ModalDialog toolbar>`)/workbench toolbars use `<PaneToolbar start meta actions />` (zero bespoke CSS / `ResizeObserver`), enforcing `@container (max-width: 680px)` P0–P3 priority (`start` `SegmentedControl` `flex-shrink: 0`, P1 `actions` `.pane-action-label` / `<CopyButton responsiveLabel />` `28×28` collapse, P2 `.helmx-pane-toolbar-title`, P3 `meta` Row 2 drop only when `start` exists).
- [ ] **Timeline & Execution Cards**: single-line timeline cards use `<TimelineRow>` (`disclosure={props.disclosure}`, jumps via `navigation`, `<TimelineRowAction>` in `actions`, no `.trace-row*`); workbench units use `<ExecutionCard>` + `<ModelBadge>` (zero header/tray Abort buttons).
- [ ] **SDK primitives & zero retired classes**: zero native `<select>`, `<input type="search">`, or hand-rolled overlays; zero legacy `.btn*`, `.input*`, `.section-flat`, `.form-grid`, `.kv-list`, `.card`, `.tabs-bar`, `.tab-btn`, `modal`/`modal-*`, `.dropdown-panel`, `.kbd-hint`, `.primary-drawer-icon-wrap`; use `<EmptyState compact|prominent>` and `<LoadingState>`.
- [ ] **Height parity, status & `DetailDrawer`**: `md (32px)` forms, `sm (28px)` topbars/toolbars/narrow panels, `xs (22px)` row micro-actions / `SelectCard` footers / `.helmx-toolbar-pill`; constant right-side `StatusLight` (6px); `DetailDrawer` + `useScreenDrawer` (`46px` icon-free header, `initialFocus="first-field"` + `onSubmit` on forms, `size="sm"` footer with `danger` + `<ConfirmDialog danger>`); `< 560px` panels forbid `CardGrid` and `> 3` `DataTable` columns.
- [ ] **Keyboard, persistence & CSS hygiene**: 2-token subtle focus rings (zero `focus-ring-erasure`), zero `tabIndex > 0` / nested interactive / unconditional `stopPropagation()` in `onKeyDown` / raw global plugin `keydown`; `ctx.ui.command` + `usePluginCommand`; zero raw `localStorage`/`sessionStorage` (use `usePersistedState` / `<ScreenSection persistKey>`); `:hover` inside `@media (hover: hover)`; semantic tokens, Fast Refresh, SSR safe.
- [ ] **Verification**: `helmx plugins doctor <dir> --json` (external) or `pnpm verify` (in-repo).

> Canonical copy-pasteable JSX recipes: see `references/patterns.md` (when reading `.helmx/skills/helmx-ui`) or `load_skill({ skillId: "plugin-dev", path: "references/ui-patterns.md" })` (when reading `plugin-dev` `references/ui-hig.md`).
