---
name: helmx-ui
description: Use when designing, implementing, or refactoring any Helmx Web UI—core @helmx/web pages, built-in plugins, or external micro-apps (client/*.tsx). Defines the single Helmx UI HIG (Quiet Surface, 32/28/22px scale, @helmx/ui Radix primitives, Screen/DetailDrawer shell, density rules, and delivery checklist).
---

# Helmx UI Human Interface Guidelines (HIG)

## Core Principle: Diverse Domain Patterns, One Unified Shell and Atom Kit

> **Diverse list and stage patterns by domain; single unified shell, atoms, and interaction grammar across core and plugins.**
> （模式随业务多元，外壳与原子零件全站唯一。）

Core `@helmx/web` views (Five System Centers, Conversation Overview, workbench, modals) and all plugins (built-in and external micro-apps) share **100% of the same `@helmx/ui` primitives, geometry tokens, and interaction grammar** (with plugin runtime hooks, slots, and host-coupled widgets such as `ModelPickerControl`, `DirectoryInput`, `DirectoryPickerModal`, `SchemaFieldControl`, and `SchemaForm` provided by `@helmx/plugin-client`). Never create parallel page shells, legacy aliases, or per-page form/button restyles.

## 1. Quiet Surface Visual Principles

- **Paper-neutral surfaces and hairline structure**: Build hierarchy with semantic surface tokens (`--bg`, `--bg-elevated`, `--bg-subtle`, `--bg-muted`) and `1px` hairlines (`--border`, `--line-2`), not heavy drop shadows or saturated fills.
- **Unified 2-token WCAG >= 3:1 focus ring contract**: Every keyboard-focusable element relies on the two focus tokens in `tokens.css` (`--border-focus` for crisp `1px` hairlines and `--focus-ring-soft` for `2px` outer halos; legacy `--focus-ring` is retired; `@media (forced-colors: active)` enforces `outline: 2px solid CanvasText !important`). Follow the 4 focus tiers: (1) flat/ghost controls and delegated rows use `1px` hairline (`0 0 0 1px var(--border-focus)`, or `inset 0 0 0 1px var(--border-focus)` inside clipped/list containers; custom bare `<button>` must set `border-radius`); (2) bordered inputs/buttons/cards use `border-color: var(--border-focus)` + `box-shadow: 0 0 0 2px var(--focus-ring-soft)`; (3) solid `primary`/`danger` buttons use `0 0 0 1.5px var(--bg-elevated), 0 0 0 2.5px <color>`; (4) full-pane scroll regions use a `2px` left-edge bar only (never a full-perimeter box). Composite rows/cards (`div > button.main + trailing actions`) MUST delegate `:focus-visible` to the outer rounded container via exact-selector `:has()` (`.row:has(.row-main:focus-visible) { box-shadow: inset 0 0 0 1px var(--border-focus); }` paired with `.row-main:focus-visible { outline: none; box-shadow: none; }`, without ancestor prefixes), and nested `<input>`/`<textarea>` inside `:focus-within` frames MUST set `box-shadow: none`. Never erase both `outline` (`none`/`0`) and `box-shadow: none` on `:focus-visible` without an explicit focus border/ring or same-stylesheet `:has(<selector>)` / `<selector>::after` delegation.
- **Restrained color semantics**: Reserve `--accent`, `--ok`, `--warn`, and `--err` (plus their `*-bg` / `*-border` pairs) for focal actions and honest status signals. Always style via host CSS tokens so light and dark themes stay balanced—never hardcode hex colors.
- **Numeric and technical typography**: Use `tabular-nums` on counts, durations, quotas, and timestamps; use monospace (`mono` / `--font-mono`) for IDs, model keys, paths, ports, and cron expressions.
- **Zero Emoji iron rule**: Never put Emoji anywhere in UI copy, titles, navigation, buttons, badges, or cards. Use plain text and `lucide-react` vector icons via `<HelmxIcon>`.
- **Right-side `StatusLight` alignment invariant (6px)**: Every `<StatusLight>` sits at a constant distance from the right edge per container (no variable-width controls after it): **Execution rows** (`ExecutionCard`, `TimelineRow`) pin it rightmost after `actions` (`[Telemetry/Badges] → [Navigation] → [Actions] → [StatusLight]`); **Rosters/catalogs/sidebars/dialogs** lock trailing width (`ListRow` uniform `actions` + `<Switch>` in `trailing`; `SelectCard`/sidebars max 1 `...` menu; `TabSwitcherDialog` `[Pin?] → dot → [fixed ×]`; `OmniboxRow` fixed `14px` slot). Exceptions: KV prose, `ScreenSection`, `TabStrip` `dot / ×`.

## 2. Control Scale (32 / 28 / 22px Parity)

All interactive controls share three locked height tiers defined in `tokens.css`. Controls placed side-by-side in the same row MUST use the same tier for exact pixel-height alignment.

| Tier | Height Token | Radius Token | Font / Icon | Primary Placement | Exact Height-Parity Controls |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`md`** | `--control-h-md: 32px` | `--control-radius-md` (`--radius-sm`, 7px) | `--control-font-md: 13px` / 14px | Drawer and modal form fields, standalone input rows, dialog footers | `Button`, `IconButton`, `Input`, `Select`, `MultiSelect`, `SearchBox`, `SegmentedControl`, `ToggleChip`, `ModelPickerControl(variant="field")`, `DirectoryInput` |
| **`sm`** | `--control-h-sm: 28px` | `--control-radius-sm` (`--radius-xs`, 5px) | `--control-font-sm: 12px` / 13px | **Topbar actions, `ScreenToolbar`, narrow panels, list/card inline controls** | All controls above + `Tabs(variant="pills")` (radius `999px`) |
| **`xs`** | `--control-h-xs: 22px` | `--control-radius-xs` (`--radius-xs`, 5px) | `--control-font-xs: 11px` / 12px | List/table trailing micro-buttons, `SelectCard` single-line footer actions, composer toolbar pills, tool trace actions | `Button`, `IconButton`, `ToggleChip`, `.helmx-toolbar-pill` (`Badge` is a fixed `20px` sharp `5px` tag; `Kbd` is `20px` `md` / `18px` `sm`) |

## 3. Base Controls Contract

### 5-Variant `Button` and `IconButton`

The ambiguous `'default'` variant is **removed** from `Button`, `IconButton`, and `Tabs`—never write `variant="default"`. `Button` defaults to `variant="secondary"`, `size="md"`; `IconButton` defaults to `variant="ghost"`, `size="md"`.

| Variant | Role | Hard Rules |
| :--- | :--- | :--- |
| **`secondary`** | Standard actions (Refresh, Export, Import, Save template, Cancel) | Default `Button` variant; white surface + `1px` border. |
| **`primary`** | Single primary create or submit action | **At most 1 `primary` per visual focus zone** (topbar actions, empty state, drawer footer, modal footer); always rightmost (immediately before the split toggle in topbars). |
| **`ghost`** | Row-trailing icons, close buttons, subtle cancel | Default `IconButton` variant; borderless transparent. |
| **`danger`** | Destructive delete/remove/reset actions | Irreversible actions MUST be gated by `<ConfirmDialog danger ... />`. |
| **`inline`** | Inline expand, retry, jump micro-actions | Borderless compact text action. |

- **Async actions**: Always pass `pending` (pairs cleanly with `usePluginAction`).
- **Icon-only buttons**: Always use `<IconButton>` with a non-empty `label` (or `aria-label`)—never an unlabeled `<Button>`.
- **Split primary + dropdown actions**: Always use `<SplitButton variant="secondary|primary|contrast" size="sm|md" pill? ...>` instead of hand-rolling split send/dispatch capsules; omit `label` for compact icon-only split buttons (built-in >2:1 main-to-chevron ratio), and pass `preventFocusOnPress` alongside adjacent text inputs.
- **Responsive topbar labels**: Wrap topbar action labels in `<span className="pane-action-label">` so narrow panes collapse cleanly to centered icons with zero ghost gap.

### `SearchBox`, `Input`, and `ModelPickerControl`

- **`SearchBox`**: Accepts `variant?: 'default' | 'toolbar'`, `surface?: 'default' | 'subtle' | 'frameless'` (default `'default'`), and `size?: 'sm' | 'md'` (default `'md'`).
  - `surface="default"`: elevated bordered input for toolbars (`<SearchBox variant="toolbar" size="sm" />`: `28px` height, `200–260px` adaptive on the right, auto-expands to `100%` at `<= 680px` `@container`/`@media`, single clear button, built-in `Esc` clear-then-blur inside `ScreenToolbar`).
  - `surface="subtle"`: muted fill for sidebars, popovers, and searchable selects (also used internally by `MultiSelect`).
  - `surface="frameless"`: borderless transparent input for command palettes and modal header search rows.
  - **Never hand-roll search inputs in sidebars, popovers, or modals, and never use `<input type="search">`**.
- **`Input`**: Supports `size?: 'sm' | 'md'`, `prefix?: ReactNode` (e.g. `prefix="tier/"`), `suffix?: ReactNode` (e.g. `suffix="s"`), `inputClassName?: string`, `mono`, and `invalid`. The outer `.helmx-input-wrap` carries the border and `:focus-within` ring with full `FieldContext` wiring—never build ad-hoc prefix wrapper divs.
- **`ModelPickerControl`**: Supports `variant?: 'composer' | 'field'` (default `'composer'`), `size?: 'sm' | 'md'` (default `'md'`), `invalid?: boolean`, and `className?: string`. Use `variant="field"` inside all forms and drawers (`32px`/`28px` bordered trigger matching `Select`, defaults `popoverSide="bottom"`, auto-connects to enclosing `<Field>`). Never restyle `.composer-model-button` locally.
- **`DirectoryInput` & `DirectoryPickerModal`** (`@helmx/plugin-client`): Use `<DirectoryInput mode="directory|file" nodeId={...} size="md|sm" />` for working-directory or file-path form inputs (32/28px parity `<Input mono>` + browse `<Button>` + integrated `<DirectoryPickerModal />` with host node-status honesty), or `<DirectoryPickerModal mode="directory|file" />` directly when pairing a custom trigger button. Never hand-roll filesystem directory/file browsers or shell commands in UI.
- **`SchemaFieldControl` & `SchemaForm`** (`@helmx/plugin-client`): Shared schema-driven field control (`boolean | select | multi-select | string-list | number | model | node | profile | directory | file | text`) and full JSON Schema `type: 'object'` form renderer + validator (`extractSchemaFormFields` / `buildSchemaFormInitialValues` / `validateAndBuildSchemaFormPayload`); reuse them instead of duplicating form field switches or JSON Schema validation.

### Selector & Physical-Location Tab Rules

Choose the selector strictly by physical placement and cardinality. `TabsVariant` is `'underline' | 'segmented' | 'pills'`—**zero `variant="default"`**.

| Scenario / Physical Placement | Required Primitive | Hard Rules |
| :--- | :--- | :--- |
| **Dynamic closable multi-tab working sets** (workspace tabs, right-stage tabs, split-pane multi-doc screens) | `<TabStrip variant="workspace\|panel">`, `<TabCountButton>`, `<TabSwitcherDialog>` + `tab-strip-model` | `36px` workspace (`--tab-rail-bg` rail, elastic tabs, `afterList` `+`, `sm (28px)` actions) / `36px+` panel strip with overflow popover and active-tab `...` menu (no right-click menus). Closable tabs put one dot (`statusTone` > `dirty`) in the close slot transitioning to `×` on hover/focus-within (`@media (hover: hover)`); fixed/popover/`TabSwitcherDialog` rows right-align that dot. Collapses at `<= 680px` viewport / `<= 420px` container to `<TabSwitcherDialog>` (mobile `<= 860px` uses `<TabCountButton>`); `ScreenSpec.workspaceTabs` flattens into peer host tabs. |
| **Container or drawer divider tab bars** (e.g. inspector/drawer sub-panes, embedded spec views) | `Tabs(variant="underline")` + `<TabsList scrollable>` + `<TabCount>` | **Use `underline` ONLY for container/drawer divider tab bars** (`36px` Quiet Surface bar with crisp `2px` bottom indicator and built-in SSR-safe overflow fade masks via `scrollable`). Never stack an underline bar above `ScreenToolbar`. |
| **2–5 mutually exclusive views or modes** | `SegmentedControl(size="sm")` or `Tabs(variant="segmented", size="sm")` | Keep labels short; place on the left of `ScreenToolbar` or inline in form fields. |
| **Multi-filter status/category bars with live counts** | `Tabs(variant="pills", size="sm")` + `<TabCount>` (or `Tabs.Count`) | Uses borderless soft `--bg-muted` active fill + inline `tabular-nums` count; never nest bordered `<Badge>` inside triggers. |
| **5+ options or dynamic resources (nodes, profiles, scopes)** | Radix `Select` / `MultiSelect` (`searchable` for long lists) | **Native `<select>` is strictly forbidden repo-wide.** |
| **Boolean state** | `Switch` (immediate effect) or `Checkbox` (deferred submit / batch selection) | Pair with `<Field htmlFor={false}>` when rendering a self-labeled control or multi-control group. |
| **Inline multi-select / single-select tag chips** (model routing catalogs, endpoint/preset/keybar pools, recent dirs) | `ToggleChip` + `ToggleChipGroup` (`size="sm\|xs\|md"`, `mono`, optional semantic `icon`) | Selection is expressed purely via accent highlight (`--accent` border/text + `--accent-bg` fill, `font-weight: 500`) — **never render redundant checkmarks or `+` icons**, and keep semantic leading icons unchanged when selected. Auto-binds `aria-checked` when `role="checkbox\|radio\|switch"`, otherwise `aria-pressed`. |

### Overlays, Modals, Shortcuts, Composer Pills, and Empty / Loading States

- **Unified Overlay Surface**: `Popover`, `DropdownMenu`, `Select`, and `ModelPicker` share one overlay surface (`var(--pop-bg)`, `1px solid var(--border)`, `--radius-md`, `--shadow-lg`). Use `<DropdownMenuItem icon description shortcut trailing checked danger>`, `<PopoverHeader title subtitle trailing divider>` + `<PopoverItem active selected danger icon meta trailing>`, and `useListKeyboardNav`.
- **Focus hand-off on close**: `DialogContent` / `ModalDialog` restores prior focus on close; call `preventDefault()` in `onCloseAutoFocus` when moving focus elsewhere, never leaving focus on `<body>`.
- **Roving lists, card grids, and zoomable canvases**:
  - `<List>` and `<CardGrid>` enable single-stop WAI-ARIA roving by default (`keyboardNav = true` via `useArrowItemNavigation({ roving: true })`): Tab lands once on the active row/card trigger, `ArrowUp`/`ArrowDown` (and 4-way arrows in `<CardGrid>`) move across triggers, and `ArrowRight`/`ArrowLeft` step into/back from row/card trailing actions (`tabIndex={-1}`). Never nest interactive elements (`button`, `a`, `Button`, `IconButton`), never set positive `tabIndex` (`> 0`), and never unconditionally call `e.stopPropagation()` in `onKeyDown`.
  - `<ZoomPanStage>` exposes `tabIndex={0}` + `role="region"` for container focus and supports arrow-key panning (`ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`) alongside zoom (`+`/`-`/`0`) when focused.
- **Plugin keyboard commands (zero raw global listeners)**: Declare plugin shortcuts via `ctx.ui.command({ id, title, shortcut, screenIds?, target: 'command:<id>' })` and consume them in client components with `usePluginCommand(commandId, handler, { enabled?, containerRef? })` (auto-gated on `useScreenTabHost().active` and owning `[data-helmx-panel]`), or attach container-level `onKeyDown` handlers. Raw `window`/`document`/`globalThis.addEventListener('keydown'|'keyup', ...)` is forbidden in plugin client code (statically rejected by `pnpm check:hygiene` and `helmx plugins doctor`; the sole narrow opt-out `// helmx-hygiene-allow(no-raw-global-keydown-in-plugin): <reason>` is reserved for capture-phase key recorders or non-focusable floating overlays that explicitly gate `screenActive`, DOM visibility, and IME).
- **`<ModalDialog>` & `<Kbd>`**:
  - Use `<ModalDialog size="sm|md|lg|fullscreen">` instead of retired `.modal-*` classes (`.modal-backdrop`, `.modal-confirm`, `.modal-header`, `.modal-title`, `.modal-body`, `.modal-footer`, `.modal-fullscreen`). Pass `dockable` on read-only previews (files, artifacts, diagrams, media); omit on forms/confirmations.
  - Use `<Kbd size="sm|md" desktopOnly?>` (`20px`/`18px`) instead of raw `.kbd-hint`.
- **Composer Status Row & Toolbar Pills**: Inside `.composer-status-row` (`COMPOSER_STATUS_SLOT`), read-only telemetry (`tok/s`, stopwatch) stays plain text; clickable indicators use `22px` neutral `.helmx-toolbar-pill` (`.helmx-toolbar-pill--accent|--warn|--err`, `-main`, `-clear`; reserve `--warn`/`--err` for warnings/errors and `--accent` for active mode toggles in `COMPOSER_TOOLBAR_SLOT`).
- **Empty & Loading States**: Always use `<EmptyState compact|prominent>` and `<LoadingState>` (`DataTable` renders `<EmptyState compact>` automatically).
- **Client View-State Persistence**: Raw `localStorage`/`sessionStorage` is forbidden. Use `usePersistedState<T>(key, initialValue, { tier, scopeKey, parse, debounceMs })` (`'local'` durable, `'session'` per-tab, `'hybrid'` host `WorkspaceScene` only) with a `parse` validator and `scopeKey: 'conv:<id>'` for auto-GC, or `<ScreenSection collapsible persistKey="..." persistTier?="local|session">`.

## 4. Stage and List Archetypes (5 First-Class + Domain-Extensible)

Choose the stage/list layout that best serves the domain's information model. **Hairline Roster List is NOT the only permitted list layout.**

| Archetype | Shared SDK / Shell Primitive | Best Fit | Structure & Guardrails |
| :--- | :--- | :--- | :--- |
| **1. Hairline Roster List** | `<List density="default\|compact">` + `<ListRow>` | Rules, configs, port mappings, triggers, workflow libraries, run histories, templates, narrow lists | `1px` hairline container; `<button aria-pressed>` trigger (identity-only `leading`) → `trailing` (facts + `<Switch>`) → `status` (`<StatusLight>`) → uniform-width hover/focus `actions` (`@media (hover: hover)`, visible on touch; use `disabled`, never omit); collapses to single column at `<= 680px`. |
| **2. Object Card Grid** | `<CardGrid minWidth="sm\|md\|lg">` + `<SelectCard>` | Asset & marketplace catalogs (Profiles, Models, Plugins, Skills, Nodes) | `32x32` `icon` box, static header `badges`, right-aligned `status` (`<StatusLight>`, never in `badges`), 2-line `description`, optional single `...` menu in `actions`, body `children` (sharp `5px` `<Badge>`), and single-line `size="xs"` `footer`. |
| **3. Grouped Triage Stage** | `<Screen toolbar>` + collapsible `<ScreenSection collapsible rule leading count>` + `<BatchBar>` + SDK controls | Multi-dimension operational boards (exemplar: `ConversationOverview`) with status/dimension groups, bulk governance, and aggregate cards with sub-chips | Uses the unified `<Screen toolbar>` shell, collapsible `<ScreenSection>` headers, `<BatchBar>` for multi-item batch actions, `sm (28px)` filter controls, `sp.*` URL params, and SDK buttons/menus/badges. |
| **4. Structured Data Table** | `<DataTable loading empty columns label>` | **Only** multi-column horizontal numeric comparison and aligned scanning (quota matrices, ledgers, billing reports) | `--bg-subtle` header, `tabular-nums` numbers, automatic `<LoadingState>` and `<EmptyState compact>` rows. **Hard rule**: narrow panels/drawers (`< 560px`) MUST NEVER exceed 3 columns—use `<List>` instead. |
| **5. Master-Detail / Full-Bleed Canvas** | `<Screen layout="full-bleed">` + `<MasterDetail master detail mobilePane masterWidth>` | Side-by-side Diff inspectors (`builtin:changes`), DAG/topology canvases, zoomable diagrams (`builtin:mermaid`), custom multi-pane workbenches | Edge-to-edge stage below the unified 46px topbar and optional sticky `toolbar`; `<MasterDetail>` automatically collapses to single-pane `mobilePane` switching (`master` / `detail`) at `@container (max-width: 680px)`. |

**New domain-specific patterns are explicitly welcome**: when none of the 5 archetypes fits (e.g., Kanban lanes, calendar matrix, waterfall trace), design a domain-native stage while composing exclusively from the unified `<Screen>` topbar/toolbar/drawer shell, `32/28/22px` SDK controls, semantic tokens, and standard interaction grammar.

## 5. Single Unified Page Shell and 4 Container Densities

Core System Centers, Conversation Overview, and Plugin Screens share ONE `<Screen>` shell:

```text
+------------------------------------------------------------------------------+
| 1. 46px Topbar (.pane-topbar — shared by Core Views & ScreenHost)            |
|    [Icon] Title              [Secondary(sm)] [+ Primary(sm)] [Split Toggle]  |
+------------------------------------------------------------------------------+
| 2. Sticky Single-Layer Toolbar (<Screen toolbar={<ScreenToolbar />}>)        |
|    Left:  View Switch (Segmented) / Scope (Select) / Category (Pills+Count)  |
|    Right: Auxiliary Filters + SearchBox(variant="toolbar", size="sm")        |
+------------------------------------------------------------------------------+
| 3. Single Scroll Stage (.screen-host-body -> .screen-container)              |
|    contained (default centered max-width) | full-bleed (edge-to-edge canvas) |
+------------------------------------------------------------------------------+
```

- **Locked single-layer toolbar**: Always **switch/filter on the left, search on the right** (`<ScreenToolbar actions={<SearchBox ... />}>` or flex-aligned right cluster). Never stack an underline tab row above a second toolbar, or put Create/Primary actions inside `ScreenToolbar`—view-level actions belong in `<Screen actions={...}>`.
- **Host bridge props & multi-doc tab hooks**: `<Screen>` provides `toolbar`, `topbar`, `icon`, `topbarEnd`, `banner`, `overlays`, `dataView`, `contentClassName`, `bodyId`, and `bodyRole`, plus `tabTitle`, `tabIcon`, `tabTooltip`, `tabDirty`, and `onBeforeTabClose` (preserved across `<Activity mode="hidden">`). Multi-doc screens read `useScreenTabHost()` (`{ multiDocHosted, active, pinTab, closeTab }`) to omit nested tab strips when hosted, gate shortcuts on `active`, pin on edit, and close on delete.
- **Single pane skeleton (`ScreenFrame`)**: `.helmx-pane.screen-pane` > 46px `.pane-topbar` > toolbar > `.screen-host-body` is one host-only `@helmx/ui` building block shared by `<Screen topbar>` and `ScreenHost`; extend `ScreenFrame` props instead of re-rolling it (not in `UI_SHARED_EXPORTS`).

### 4 Container Density Boundaries

1. **Full-Screen Stage (`Screen`)**: Topbar and toolbar locked to `sm (28px)`. All primary header bars (`.pane-topbar`, `.right-stage-tab-bar`, and `<DetailDrawer>`) share a unified `46px` single-line header baseline (`8px` top + `28px` title row / `btn-icon-sm` close button + `9px` bottom + `1px` border) with theme-aware `--shadow-drawer` elevation. Selecting or creating an item opens a right-side `<DetailDrawer>` (`520–560px` desktop, `100vw` at `<= 680px`) paired with `useScreenDrawer` for URL-hash and browser/mobile Back sync:
   - **Minimal icon-free header**: `DetailDrawer` renders `title` + optional `titleExtra` status `<Badge>` + optional `<MonoId>` `meta` + optional `belowTitle` + right close button — never render a left `36x36` square icon box (`DetailDrawer` intentionally has no `icon` prop).
   - **Create vs Edit parity**: Create drawers show only `"New <Entity>"` (no `meta` ID, no status badge); edit drawers show the entity name as `title`, status `<Badge>` in `titleExtra`, and `<MonoId>` in `meta`.
   - **Initial focus & form submit**: Read-only detail drawers keep container focus (`initialFocus="container"`, title announced); create / edit form drawers pass `initialFocus="first-field"` so the first enabled control is focused on open, and wire `onSubmit` so `Mod+Enter` submits the form with built-in IME composition guard (`isImeComposingEvent`) while `Esc` closes (also IME-guarded; layered consumers hook `onEscapeKeyDown`).
   - **Form grouping & footer**: Single-group forms (`<= 6` fields) stack `<Field>` in `<Stack gap="md">`; multi-section forms group sections in `<Card variant="subtle">`; all fields use `md (32px)` parity, dirty-state gating on edit, and a `size="sm"` sticky footer (`variant="danger" size="sm"` delete on edit—never `ghost` + `.text-err` or retired `.btn-danger-sm`—plus `<div className="flex-1" />`, `ghost` cancel, and rightmost `primary` create/save).
2. **Side & Right-Stage Panels (`workbenchPanel`, `settingsPanel`, drawer `slot`, `>= 1024px` inline `.helmx-right-pane`)**: Compact panels (`360–540px`, `settingsPanel`, drawer `slot`, `preferredWidth: 'compact'`) lock controls to `sm (28px)` / `xs (22px)`, forbid multi-column `<CardGrid>` and `> 3`-column `<DataTable>`, and compose with `<KvGrid>`, `<List density="compact">`, single-column `<Card variant="subtle">`, and `<ExecutionCard>` + `<ModelBadge>` (4-layer Header/Meta/Live/Body, left `disclosure`, rightmost `status` pinned after `timing` → `link` → `actions` including `<= 420px` reflow, `32px` touch targets, zero header/tray Abort buttons—stop lives inside child drawer or `<ConfirmDialog danger>`-gated expanded footer). Use `<TabStrip variant="panel">` for top-level right-stage tabs and `Tabs(variant="underline")` + `<TabsList scrollable>` for static sub-pane dividers; never repeat the screen title. Rich `workbenchPanel` plugins (Diffs, DAGs, canvases) opt into `layout: 'full-bleed'` + `preferredWidth: 'wide'` (50% right stage) and adapt via `@container`—no duplicate split-open buttons inside workbench headers.
3. **Timeline Inline Blocks (`toolView`, `timelineRenderer`, `json-render`)**: Every single-line card uses `@helmx/ui` `<TimelineRow>`—never hand-assemble `.trace-row*` markup or private row CSS (rejected by hygiene). `<TimelineRow>` owns single-line geometry (`26px` desktop, `32px` touch targets, muted leading icon, uniform `--timeline-row-gap`). Slots supply semantic content: `title`, `trailing` (elapsed), `status` (badges/diff stats left of `navigation`/`actions`), and `statusLight` (pinned far right after `actions`) stay complete; `summary` ellipsizes; `secondary` hides at `<= 450px` unless `stacked` (stacks title + metadata + summary lines at `<= 450px`, single-line on desktop). On `replaceRow` cards pass `disclosure={props.disclosure}`; use `navigation` for jumps (no bare external-link buttons); wrap copy/slot buttons in `<TimelineRowAction>` inside `actions` (never nested inside the main button). Recipe: `references/patterns.md` §7.
4. **Centered Modals (`<ModalDialog>` / `<ConfirmDialog>`)**: Use `<ModalDialog size="sm|md|lg|fullscreen">` (`sm`/`md` `440–560px`; `lg`/`fullscreen` for rich previews/diffs/diagrams). Headers share the `46px` single-line baseline over `--shadow-modal` and `--radius-lg`. Limit to destructive confirmation, short forms (`<= 4` fields), single-credential entry, shortcuts modal, and media preview—never cram catalogs or management lists into a modal.

## 6. Creative Zone Boundaries and CSS Hygiene

- **Where to express domain craft**: Inside `<Screen layout="full-bleed">` canvases (Diff viewers, DAGs, zoomable diagrams, charts) and domain micro-visuals inside cards or `ListRow` slots (`meta`, `leading`, `trailing`, `status`).
- **Zero private CSS by default**: Compose with SDK primitives and host tokens (`--space-1..6`, `--bg-*`, `--fg-*`, `--border`, `--radius-*`). Add a local `styles.css` only when host primitives do not cover a domain structure. Never copy host button/input/table/card/popover/modal CSS or edit `packages/web/src/styles.css` from a plugin.
- **Legacy container & control class retirement (statically enforced)**: Raw `.btn`, `.btn-*`, `.input`, `.input-sm`, `.section-flat`, `.form-grid`, `.kv-list`, `.card`, `.tabs-bar`, `.tab-btn`, legacy `modal` / `modal-*` (`.modal-backdrop`, `.modal-confirm`, `.modal-header`, `.modal-title`, `.modal-body`, `.modal-footer`, `.modal-fullscreen`), `.dropdown-panel`, and `.kbd-hint` are forbidden on intrinsic JSX elements (enforced by `pnpm check:hygiene` and `helmx plugins doctor`). Use `<Button>`, `<IconButton>`, `<Input>`, `<Card variant="subtle">`, `<Field>`, `<KvGrid>`, `<List>`, `<ModalDialog>`, `<Tabs>`, `<DropdownMenu>`, and `<Kbd>`.
- **Mandatory `:hover` & focus-ring CSS hygiene**: Every `:hover` rule MUST sit inside `@media (hover: hover)` (`hover-media-gate`), and every `:focus-visible` rule erasing both `outline` (`none`/`0`) and `box-shadow: none` MUST provide an explicit focus border/ring (`border-color`, `border`, `--border-focus`, `--accent`, or `--focus-ring-soft`) or delegate it in the same stylesheet via exact-selector `:has(<selector>)` / `::after` (`focus-ring-erasure`). Any hover-revealed control MUST remain visible under `@media (hover: none)` or via `:focus-within`.
- **Static keyboard & a11y hygiene gates** (enforced 1:1 by `pnpm check:hygiene` and `helmx plugins doctor`): `focus-ring-erasure`, `no-positive-tabindex` (forbids `tabIndex > 0`), `no-nested-interactive` (forbids nesting `button`/`a`/`Button`/`IconButton`), `no-unconditional-keydown-stop` (forbids unguarded `*.stopPropagation()` in `onKeyDown`), and `no-raw-global-keydown-in-plugin` (forbids raw `window`/`document` `keydown`/`keyup` listeners in plugin client code).
- **No bulk inline styles**: Avoid `style` objects except dynamic coordinates/dimensions; use SDK primitives (`Stack`, `Card`, `List`, `KvGrid`, `Field`) and tokens.

## 7. Pre-Delivery Checklist

- [ ] **Zero Emoji** across all UI copy, titles, icons, badges, and empty states.
- [ ] **Zero `variant="default"`** on `Button`, `IconButton`, or `Tabs`; at most **1 `primary`** per focus zone (rightmost).
- [ ] **Physical-location Tabs**: `<TabStrip variant="workspace|panel">` (+ `<TabCountButton>` / `<TabSwitcherDialog>`) for dynamic closable tabs (`workspaceTabs` screens use `useScreenTabHost()`, no nested `<TabStrip>`); `underline` + `<TabsList scrollable>` ONLY for static container/drawer dividers; `segmented` for 2–5 modes; `pills` + `<TabCount>` for filter bars.
- [ ] **Timeline & Execution Cards**: single-line timeline cards use `<TimelineRow>` (`replaceRow` passes `disclosure={props.disclosure}`, jumps via `navigation`, buttons in `<TimelineRowAction>` inside `actions`; no `.trace-row*` markup); workbench units use `<ExecutionCard>` + `<ModelBadge>` with zero header/tray Abort buttons.
- [ ] **Zero native `<select>` / `<input type="search">` / hand-rolled overlays**: use `<Select>`/`<MultiSelect>`, `<SearchBox surface="default|subtle|frameless">`, `<PopoverHeader>`/`<PopoverItem>`/`useListKeyboardNav`, `<DropdownMenuItem>`, `<ModalDialog>`, `<MasterDetail>`, `<ScreenSection collapsible>`, `<BatchBar>`, and `<Kbd>`.
- [ ] **Zero retired legacy classes on intrinsic tags**: no `.btn*`, `.input*`, `.section-flat`, `.form-grid`, `.kv-list`, `.card`, `.tabs-bar`, `.tab-btn`, standalone `modal`/`modal-*`, `.dropdown-panel`, `.kbd-hint`, or `.primary-drawer-icon-wrap`.
- [ ] **Height parity, status pills & right-side `StatusLight` (6px)**: `md (32px)` forms, `sm (28px)` topbars/toolbars/narrow panels, `xs (22px)` row micro-actions / `SelectCard` footers / `.helmx-toolbar-pill` clickable status pills (read-only telemetry plain text); constant `StatusLight` right-edge alignment per container.
- [ ] **`SelectCard`, Empty/Loading & `<Screen>` shell**: sharp `5px` `<Badge>` inside card `children`, single-line `xs` `footer`, `<EmptyState compact|prominent>` + `<LoadingState>`; single-layer `<Screen toolbar={<ScreenToolbar />}>` (left filter, right `SearchBox`), view actions in `<Screen actions>` with `<span className="pane-action-label">`.
- [ ] **`DetailDrawer` + `useScreenDrawer`**: `46px` icon-free header, Create vs Edit parity, `initialFocus="first-field"` + `onSubmit` (`Mod+Enter`, IME-guarded) on form drawers, `size="sm"` footer with `variant="danger" size="sm"` + `<ConfirmDialog danger>`; `< 560px` panels forbid `CardGrid` and `> 3` `DataTable` columns.
- [ ] **Full-keyboard & static hygiene**: 2-token WCAG >= 3:1 focus rings (`--border-focus` `1px` hairline / `--focus-ring-soft` `2px` halo, composite rows delegate whole-row `:has()` ring, nested `:focus-within` inputs set `box-shadow: none`, zero `focus-ring-erasure`), zero `tabIndex > 0`, zero nested interactive elements, zero unconditional `stopPropagation()` in `onKeyDown`; `:focus-within` reveal on hover actions; `<List>`/`<CardGrid>` single-stop roving (`ArrowRight`/`ArrowLeft` into actions); `<ZoomPanStage>` and long scroll regions `tabIndex={0}`; plugins use `ctx.ui.command` + `usePluginCommand` (zero raw global `keydown`/`keyup`); accessible names on icon buttons/switches; dialog/drawer close restores trigger focus.
- [ ] **Client view-state persistence**: zero raw `localStorage`/`sessionStorage`; use `usePersistedState` or `<ScreenSection persistKey>` with `parse`, `'local'`/`'session'` tier, and `scopeKey: 'conv:<id>'`.
- [ ] **CSS & runtime hygiene**: `:hover` inside `@media (hover: hover)`, semantic tokens only, Fast Refresh compliant, SSR safe, `cursor: var(--cursor-text, text)` on text-selection surfaces.
- [ ] **Verification**: `helmx plugins doctor <dir> --json` (external) or `pnpm verify` (in-repo).

> Canonical copy-pasteable JSX recipes: see `references/patterns.md` (when reading `.helmx/skills/helmx-ui`) or `load_skill({ skillId: "plugin-dev", path: "references/ui-patterns.md" })` (when reading `plugin-dev` `references/ui-hig.md`).
