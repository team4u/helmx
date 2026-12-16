/**
 * Single-source Helmx UI Human Interface Guidelines (HIG) embedded into the
 * kernel-owned `plugin-dev` managed skill (`references/ui-hig.md` and `references/ui-patterns.md`).
 *
 * Canonical source of truth lives in `.helmx/skills/helmx-ui/SKILL.md` (body)
 * and `.helmx/skills/helmx-ui/references/patterns.md`. Byte-for-byte parity
 * is enforced by `packages/kernel/test/services.test.ts`.
 *
 * Stored as a compiled TypeScript module inside `@helmx/kernel` so `tsc -b`,
 * incremental `pruneDist`, and `@helmx/payload` (`kernel.tgz`) ship the asset
 * uniformly across dev and dist with zero runtime repo-path lookups.
 */

export const HELMX_UI_HIG_BODY_MD = `# Helmx UI Human Interface Guidelines (HIG)

## Core Principle: Diverse Domain Patterns, One Unified Shell and Atom Kit

> **Diverse list and stage patterns by domain; single unified shell, atoms, and interaction grammar across core and plugins.**
> （模式随业务多元，外壳与原子零件全站唯一。）

Core \`@helmx/web\` views (Five System Centers, Conversation Overview, workbench, modals) and all plugins share **100% of \`@helmx/ui\` primitives, tokens, and interaction grammar** (plugin hooks, slots, and host-coupled widgets \`ModelPickerControl\`, \`DirectoryInput\`, \`DirectoryPickerModal\`, \`SchemaFieldControl\`, and \`SchemaForm\` live in \`@helmx/plugin-client\`). Never create parallel page shells, legacy aliases, or per-page form/button restyles.

## 1. Quiet Surface Visual Principles

- **Paper-neutral surfaces & hairlines**: Build hierarchy with semantic surface tokens (\`--bg\`, \`--bg-elevated\`, \`--bg-subtle\`, \`--bg-muted\`) and \`1px\` hairlines (\`--border\`, \`--line-2\`), not heavy shadows or saturated fills.
- **Unified 2-token subtle focus ring**: Every focusable element uses the two focus tokens in \`tokens.css\` (\`--border-focus\` subtle \`1px\` hairline and \`--focus-ring-soft\` soft \`2px\` outer halo; legacy \`--focus-ring\` is retired; \`@media (forced-colors: active)\` enforces \`outline: 2px solid CanvasText !important\`). Four focus tiers: (1) flat/ghost controls and delegated rows use \`1px\` hairline (\`0 0 0 1px var(--border-focus)\`, or \`inset\` inside clipped/list containers; custom \`<button>\` must set \`border-radius\`); (2) bordered inputs/buttons/cards use \`border-color: var(--border-focus)\` + \`box-shadow: 0 0 0 2px var(--focus-ring-soft)\`; (3) solid \`primary\`/\`danger\` buttons use \`0 0 0 1.5px var(--bg-elevated), 0 0 0 2.5px var(--border-focus | --err-border)\`; (4) full-pane scroll regions use a \`2px\` left-edge bar only. Composite rows (\`div > button.main + trailing actions\`) MUST delegate \`:focus-visible\` to the outer rounded container via exact-selector \`:has()\` (\`.row:has(.row-main:focus-visible) { box-shadow: inset 0 0 0 1px var(--border-focus); }\` + \`.row-main:focus-visible { outline: none; box-shadow: none; }\`, no ancestor prefixes), and nested \`<input>\`/\`<textarea>\` inside \`:focus-within\` frames MUST set \`box-shadow: none\`. Never erase both \`outline\` (\`none\`/\`0\`) and \`box-shadow: none\` on \`:focus-visible\` without an explicit focus border/ring or same-stylesheet \`:has(<selector>)\` / \`<selector>::after\` delegation.
- **Restrained color semantics**: Reserve \`--accent\`, \`--ok\`, \`--warn\`, \`--err\` (and \`*-bg\` / \`*-border\`) for focal actions and honest status signals. Never hardcode hex colors.
- **Numeric & technical typography**: Use \`tabular-nums\` for counts, durations, quotas, timestamps; \`mono\` (\`--font-mono\`) for IDs, model keys, paths, ports, cron expressions.
- **Zero Emoji iron rule**: Never put Emoji in UI copy, titles, navigation, buttons, badges, or cards. Use plain text and \`lucide-react\` icons via \`<HelmxIcon>\`.
- **Right-side \`StatusLight\` alignment (6px)**: Every \`<StatusLight>\` sits at a constant distance from the container's right edge: **Execution rows** (\`ExecutionCard\`, \`TimelineRow\`) pin it rightmost after \`actions\` (\`[Telemetry/Badges] → [Navigation] → [Actions] → [StatusLight]\`); **Rosters/catalogs/sidebars/dialogs** lock trailing width (\`ListRow\` uniform \`actions\` + \`<Switch>\` in \`trailing\`; \`SelectCard\`/sidebars max 1 \`...\` menu; \`TabSwitcherDialog\` \`[Pin?] → dot → [fixed ×]\`; \`OmniboxRow\` fixed \`14px\` slot). Exceptions: KV prose, \`ScreenSection\`, \`TabStrip\` \`dot / ×\`.

## 2. Control Scale (32 / 28 / 22px Parity)

Side-by-side controls in the same row MUST share the same height tier (\`tokens.css\`).

| Tier | Height Token | Radius Token | Font / Icon | Primary Placement | Exact Height-Parity Controls |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **\`md\`** | \`--control-h-md: 32px\` | \`--control-radius-md\` (\`--radius-sm\`, 7px) | \`--control-font-md: 13px\` / 14px | Drawer/modal form fields, standalone input rows, dialog footers | \`Button\`, \`IconButton\`, \`Input\`, \`Select\`, \`MultiSelect\`, \`SearchBox\`, \`SegmentedControl\`, \`ToggleChip\`, \`ModelPickerControl(variant="field")\`, \`DirectoryInput\` |
| **\`sm\`** | \`--control-h-sm: 28px\` | \`--control-radius-sm\` (\`--radius-xs\`, 5px) | \`--control-font-sm: 12px\` / 13px | **Topbar actions, \`ScreenToolbar\`, \`PaneToolbar\`, narrow panels, list/card inline controls** | All controls above + \`Tabs(variant="pills")\` (radius \`999px\`) |
| **\`xs\`** | \`--control-h-xs: 22px\` | \`--control-radius-xs\` (\`--radius-xs\`, 5px) | \`--control-font-xs: 11px\` / 12px | List/table trailing micro-buttons, \`SelectCard\` single-line footers, composer pills, tool trace actions | \`Button\`, \`IconButton\`, \`ToggleChip\`, \`.helmx-toolbar-pill\` (\`Badge\` \`20px\` sharp \`5px\` tag; \`Kbd\` \`20px\` \`md\` / \`18px\` \`sm\`) |

## 3. Base Controls Contract

### 5-Variant \`Button\` and \`IconButton\`

\`'default'\` is **removed** from \`Button\`, \`IconButton\`, and \`Tabs\`—never write \`variant="default"\`. \`Button\` defaults to \`variant="secondary"\`, \`size="md"\`; \`IconButton\` defaults to \`variant="ghost"\`, \`size="md"\`.

| Variant | Role | Hard Rules |
| :--- | :--- | :--- |
| **\`secondary\`** | Standard actions (Refresh, Export, Import, Cancel) | Default \`Button\` variant; white surface + \`1px\` border. |
| **\`primary\`** | Single primary create or submit action | **At most 1 \`primary\` per focus zone** (topbar, empty state, drawer/modal footer); always rightmost (before split toggle in topbars). |
| **\`ghost\`** | Row-trailing icons, close buttons, subtle cancel | Default \`IconButton\` variant; borderless transparent. |
| **\`danger\`** | Destructive delete/remove/reset actions | Irreversible actions MUST be gated by \`<ConfirmDialog danger ... />\`. |
| **\`inline\`** | Inline expand, retry, jump micro-actions | Borderless compact text action. |

- **Async & icon-only**: Pass \`pending\` (pairs with \`usePluginAction\`). Icon-only buttons use \`<IconButton>\` with non-empty \`label\`/\`aria-label\`.
- **Split actions**: Use \`<SplitButton variant="secondary|primary|contrast" size="sm|md" pill? ...>\` instead of hand-rolled split capsules; omit \`label\` for compact icon-only splits (>2:1 ratio) and pass \`preventFocusOnPress\` beside text inputs.
- **Responsive toolbar & topbar labels (\`.pane-action-label\` / \`<CopyButton responsiveLabel />\`)**: Wrap collapsible \`size="sm"\` button labels in \`<span className="pane-action-label">\` (keep \`aria-label\`/\`title\` on the button) and pass \`responsiveLabel\` on \`<CopyButton label="..." responsiveLabel />\` (direct and multi-option menu modes). At \`@container (max-width: 680px)\` / \`@media (max-width: 680px)\`, \`@helmx/ui\` hides \`.pane-action-label\` and auto-collapses single-icon \`sm\` buttons to \`28×28\` square icon buttons while preserving width for buttons with sibling \`<Badge>\`, dual-icon dropdown triggers, or \`.helmx-copy-menu-trigger\`. Never duplicate per-view icon-collapse CSS.

### \`SearchBox\`, \`Input\`, and Host Field Widgets

- **\`SearchBox\`**: \`variant?: 'default' | 'toolbar'\`, \`surface?: 'default' | 'subtle' | 'frameless'\` (default \`'default'\`), \`size?: 'sm' | 'md'\` (default \`'md'\`). \`surface="default"\` for toolbars (\`<SearchBox variant="toolbar" size="sm" />\`: \`28px\`, \`200–260px\` right-aligned, expands \`100%\` at \`<= 680px\`, single clear, \`Esc\` clear-then-blur in \`ScreenToolbar\`); \`surface="subtle"\` for sidebars/popovers/searchable selects; \`surface="frameless"\` for command palettes/modal header search. **Never hand-roll search inputs or use \`<input type="search">\`**.
- **\`Input\`**: Supports \`size?: 'sm' | 'md'\`, \`prefix\`, \`suffix\`, \`inputClassName\`, \`mono\`, \`invalid\` (\`.helmx-input-wrap\` owns border + \`:focus-within\` + \`FieldContext\`).
- **\`ModelPickerControl\`** (\`@helmx/plugin-client\`): Use \`variant="field"\` (\`size="sm|md"\`) in forms/drawers (\`32px\`/\`28px\` parity with \`Select\`, auto-connects \`<Field>\`). Never restyle \`.composer-model-button\`.
- **\`DirectoryInput\` & \`DirectoryPickerModal\`** (\`@helmx/plugin-client\`): Use \`<DirectoryInput mode="directory|file" nodeId={...} size="md|sm" />\` (or \`<DirectoryPickerModal mode="directory|file" />\` with a custom trigger). Never hand-roll filesystem browsers.
- **\`SchemaFieldControl\` & \`SchemaForm\`** (\`@helmx/plugin-client\`): Reuse for schema-driven fields (\`boolean|select|multi-select|string-list|number|model|node|profile|directory|file|text\`) and JSON Schema \`object\` forms (\`extractSchemaFormFields\` / \`buildSchemaFormInitialValues\` / \`validateAndBuildSchemaFormPayload\`).

### Selector & Physical-Location Tab Rules

Choose strictly by placement and cardinality. \`TabsVariant\` is \`'underline' | 'segmented' | 'pills'\`—**zero \`variant="default"\`**.

| Scenario / Placement | Required Primitive | Hard Rules |
| :--- | :--- | :--- |
| **Dynamic closable multi-tab working sets** | \`<TabStrip variant="workspace\\|panel">\`, \`<TabCountButton>\`, \`<TabSwitcherDialog>\` + \`tab-strip-model\` | Workspace 36px (\`--tab-rail-bg\`, \`afterList\` \`+\`, \`sm\` actions), panel 36px+. Use overflow popover and active \`...\` menu. Share it with \`<PointDropdownMenu>\` for desktop right-click and \`ContextMenu\` / \`Shift+F10\`, omitting active shortcuts on background tabs. One dot (\`statusTone\` > \`dirty\`) becomes \`×\` on hover/focus-within (\`@media (hover: hover)\`). Right-align dots in fixed tabs, popovers and switchers. Fold at viewport ≤680px or container ≤420px. Mobile ≤860px uses \`<TabCountButton>\`. For direct access in split panes use \`collapse="never"\` with horizontal scrolling. Flatten \`ScreenSpec.workspaceTabs\` into peer host tabs. |
| **Container or drawer divider tab bars** | \`Tabs(variant="underline")\` + \`<TabsList scrollable>\` + \`<TabCount>\` | **Use \`underline\` ONLY for static container/drawer dividers** (\`36px\`, \`2px\` indicator, SSR-safe overflow fades via \`scrollable\`). Never stack above \`ScreenToolbar\`. |
| **2–5 mutually exclusive views or modes** | \`SegmentedControl(size="sm")\` or \`Tabs(variant="segmented", size="sm")\` | Carries \`flex-shrink: 0; max-width: 100%\` by default (P0 non-crush invariant). Keep labels short; place left in \`ScreenToolbar\`, in \`<PaneToolbar start={...}>\`, or inline in forms. |
| **Multi-filter status/category bars with counts** | \`Tabs(variant="pills", size="sm")\` + \`<TabCount>\` | Soft \`--bg-muted\` active fill + inline \`tabular-nums\` count; never nest bordered \`<Badge>\` inside triggers. |
| **5+ options or dynamic resources** | Radix \`Select\` / \`MultiSelect\` (\`searchable\` for long lists) | **Native \`<select>\` is strictly forbidden repo-wide.** |
| **Boolean state** | \`Switch\` (immediate) or \`Checkbox\` (deferred/batch) | Pair with \`<Field htmlFor={false}>\` for self-labeled or multi-control groups. |
| **Inline multi/single-select tag chips** | \`ToggleChip\` + \`ToggleChipGroup\` (\`size="sm\\|xs\\|md"\`, \`mono\`, \`icon?\`) | Accent highlight only (\`--accent\` border/text + \`--accent-bg\`, \`font-weight: 500\`)—**never render checkmarks or \`+\` icons**; keep semantic \`icon\` unchanged. Auto-binds \`aria-checked\` (\`checkbox\\|radio\\|switch\`) else \`aria-pressed\`. |

### Overlays, Modals, Shortcuts, Composer Pills, and Empty / Loading States

- **Unified Overlay Surface & Input-Attached List Popovers**: \`Popover\`, \`CompletionPopoverShell\`, \`DropdownMenu\`, \`Select\`, \`ModelPicker\` share one surface (\`var(--pop-bg)\`, \`1px solid var(--border)\`, \`--radius-md\`, \`--shadow-lg\`). **Every input/composer-attached list popover**—both non-focus-stealing inline slash/mention/completion menus (chat composer \`/\` & \`@\`/\`#\`/\`:\`, Markdown editor \`/\`, Notes \`[[\`, terminal SendBox) AND interactive searchable pickers attached to an input (such as composer input history)—**MUST use \`@helmx/ui\` \`<CompletionPopoverShell>\`** + \`<PopoverHeader>\` + \`<PopoverItem active selected danger icon badge meta trailing>\` + \`useListKeyboardNav\` (never hand-roll parallel \`<PopoverRoot>\`/\`<PopoverContent>\` shells, private popover sizes, or custom focus/\`Esc\`/touch state machines). Anchor composer popovers uniformly to the input container (\`side="top" align="start"\`). For searchable pickers, pass declarative \`header\`, \`search\` (\`value\`, \`onChange\`, \`placeholder\`, \`onKeyDown\`; renders \`.helmx-completion-search\` + \`<SearchBox size="sm" surface="subtle" />\` and owns desktop vs coarse-touch auto-focus, IME-guarded two-stage \`Esc\`, trigger click-outside toggle, and focus return), \`triggerRef\`, and \`onReturnFocus\`. Use \`.helmx-completion-list\`, \`.helmx-completion-row\` + \`.helmx-completion-row-actions\` for rows with trailing \`xs\` micro-actions (\`tabIndex={-1}\` on \`role="option"\`, \`tabIndex={isActive ? 0 : -1}\` on row actions for single-stop Tab), and \`<DropdownMenuItem icon description shortcut trailing checked danger>\`. Recipe: \`references/patterns.md\` §6.
- **Desktop Context Menu Alias (\`<PointDropdownMenu>\` + \`useContextMenuTrigger\`)**: For tabs, conversation rows/cards, and collection items that expose a visible \`...\` menu, desktop right-click and keyboard \`ContextMenu\` / \`Shift+F10\` act as a unified shortcut alias sharing the **exact same menu JSX and business state** (import \`PointDropdownMenu\` and \`useContextMenuTrigger\` directly from \`@helmx/ui\`; zero extra DOM when closed, stamps \`data-context-menu-open="true"\` on the active surface without relying on \`:hover\`, restores focus to the primary focusable trigger on \`Esc\` while yielding automatically to follow-up \`<Dialog>\` / \`<ConfirmDialog>\`, and disables interception in batch-selection mode or when zero menu items render). Built-in passthrough guardrails MUST stay intact: (1) editable targets (\`<input>\`, \`<textarea>\`, \`[contenteditable]\`) pass through to the browser native menu; (2) non-empty text selections (\`window.getSelection()\`) inside the surface pass through; (3) pointer \`Shift+Right-click\` always escapes to the native menu (while keyboard \`Shift+F10\` / \`ContextMenu\` anchors to \`getBoundingClientRect()\` bottom-left instead of \`(0, 0)\`); (4) nested rows/trees stop propagation on interception so child right-click never triggers a parent menu, and React synthetic events bubbling from portalled overlays (\`!currentTarget.contains(target)\`) are bypassed automatically.
- **Text Selection Action Bar (\`<SelectionAskBar>\` + \`useSelectionAsk\`)**: Read-only prose, Markdown/file/artifact previews, and diff surfaces that support asking AI about highlighted text MUST use \`@helmx/ui\` \`<SelectionAskBar>\` + \`useSelectionAsk\`—**never inject in-flow top selection banners that shift document layout**. Renders a single minimal \`sm (28px)\` \`primary\` \`sparkles\` \`"Ask AI"\` / \`"问 AI"\` button inside a Quiet Surface floating bar (\`--pop-bg\`, \`blur(12px)\`, \`1px var(--border)\`, \`--shadow-md\`) anchored to the first visible \`Range.getClientRects()\` fragment above the selection (auto-flips below near top edge, measures actual width/height for viewport clamping, suppresses during mouse drag, auto-dismisses on ancestor scroll, preserves selection on \`pointerdown\`/\`mousedown\`, and clears DOM selection on action or stack-aware \`Esc\` that yields to higher overlays/popovers/foreign panels without closing an owning \`<ModalDialog>\`). On touch/pen or \`<= 680px\` viewports, switches automatically with 180ms debounce and a \`sm\` \`ghost\` \`×\` dismiss \`<IconButton>\` to \`'touch-floating'\` below the last visible line (clearing native OS selection handles with 40px gap, or 76px when the OS flips its callout menu below a top-edge selection), falling back to \`visualViewport\`-aware \`'bottom-dock'\` when the soft keyboard is open or an oversized selection leaves no room below. Recipe: \`references/patterns.md\` §9.
- **Focus hand-off**: \`DialogContent\` / \`ModalDialog\` restores prior focus on close; call \`preventDefault()\` in \`onCloseAutoFocus\` when moving focus elsewhere, never leaving focus on \`<body>\`.
- **Roving lists, card grids & zoomable canvases**: \`<List>\`, \`<CardGrid>\`, \`<TriageCardGrid>\`, and \`<WorkingSetList>\` enable single-stop WAI-ARIA roving by default (\`keyboardNav = true\`): Tab lands once, \`ArrowUp\`/\`ArrowDown\` (4-way in \`CardGrid\`/\`TriageCardGrid\`) move across triggers, \`ArrowRight\`/\`ArrowLeft\` step into/back from trailing actions (\`tabIndex={-1}\`). Never nest interactive elements, set positive \`tabIndex > 0\`, or unconditionally call \`e.stopPropagation()\` in \`onKeyDown\`. \`<ZoomPanStage>\` exposes \`tabIndex={0}\` + \`role="region"\` for arrow-key panning and \`+\`/\`-\`/\`0\` zoom.
- **Plugin keyboard commands**: Register via \`ctx.ui.command({ id, title, shortcut, screenIds?, target: 'command:<id>' })\` and consume with \`usePluginCommand(commandId, handler, { enabled?, containerRef? })\` (auto-gated on \`useScreenTabHost().active\` and \`[data-helmx-panel]\`), or use container \`onKeyDown\`. Raw \`window\`/\`document\`/\`globalThis.addEventListener('keydown'|'keyup', ...)\` is forbidden in plugins (sole narrow opt-out \`// helmx-hygiene-allow(no-raw-global-keydown-in-plugin): <reason>\` for capture recorders / non-focusable overlays gating \`screenActive\`, visibility, and IME).
- **\`<ModalDialog>\` & \`<Kbd>\`**: Use \`<ModalDialog size="sm|md|lg|fullscreen">\` (never retired \`.modal-*\`: \`.modal-backdrop\`, \`.modal-confirm\`, \`.modal-header\`, \`.modal-title\`, \`.modal-body\`, \`.modal-footer\`, \`.modal-fullscreen\`); pass \`dockable\` on read-only previews, omit on forms/confirmations. Use \`<Kbd size="sm|md" desktopOnly?>\` instead of \`.kbd-hint\`.
- **Composer Status Row, Quick Triggers & Toolbar Pills**: Side-by-side composer toolbar icon triggers (\`+\`, long-draft expand; \`@\` \`/\`, prompt templates and input history live inside the \`+\` menu on every screen, with the history popover anchored to \`+\`) MUST share \`size="sm"\` (\`28px\`) and use neutral \`data-state="open"\` (\`--bg-muted\` + \`--fg\`) while their menu/popover is open—never pass \`active\` (\`--accent\`) for transient popover open state. In \`.composer-status-row\` (\`COMPOSER_STATUS_SLOT\`), read-only telemetry stays plain text; clickable indicators use \`22px\` \`.helmx-toolbar-pill\` (\`--accent|--warn|--err\`, \`-main\`, \`-clear\`; \`--accent\` reserved for persistent active mode toggles in \`COMPOSER_TOOLBAR_SLOT\`). Normal readings collapse to a quiet icon entry (reading kept in \`aria-label\`/\`title\`, details on demand); show text and tone only while live (e.g. output speed), near limit, drifting, failed, or blocked.
- **Empty, Loading & View-State Persistence**: Always use \`<EmptyState compact|prominent>\` and \`<LoadingState>\`. Raw \`localStorage\`/\`sessionStorage\` is forbidden—use \`usePersistedState<T>(key, initialValue, { tier, scopeKey, parse, debounceMs })\` (\`'local'\` durable, \`'session'\` per-tab, \`'hybrid'\` host \`WorkspaceScene\` only; \`scopeKey: 'conv:<id>'\` for auto-GC) or \`<ScreenSection collapsible persistKey="..." persistTier?="local|session">\`.

## 4. Stage and List Archetypes (5 First-Class + Domain-Extensible)

Choose the layout fitting the domain's information model (**Hairline Roster List is NOT the only layout**; custom domain stages like Kanban/calendar/waterfall are welcome when built from \`<Screen>\`, \`32/28/22px\` controls, and tokens).

| Archetype | Shared SDK / Shell Primitive | Best Fit | Structure & Guardrails |
| :--- | :--- | :--- | :--- |
| **1. Hairline Roster List** | \`<List density="default\\|compact">\` + \`<ListRow>\` | Rules, configs, port mappings, triggers, workflows, runs, templates, narrow lists | \`1px\` hairline; \`<button aria-pressed>\` (identity \`leading\`) → \`trailing\` (facts + \`<Switch>\`) → \`status\` (\`<StatusLight>\`) → uniform-width hover/focus \`actions\` (\`@media (hover: hover)\`, visible on touch; use \`disabled\`, never omit); single column at \`<= 680px\`. |
| **2. Object Card Grid** | \`<CardGrid minWidth="sm\\|md\\|lg">\` + \`<SelectCard>\` | Asset/marketplace catalogs (Profiles, Models, Plugins, Skills, Nodes) | \`32x32\` \`icon\`, header \`badges\`, right-aligned \`status\` (\`<StatusLight>\`, never in \`badges\`), 2-line \`description\`, max 1 \`...\` menu in \`actions\`, sharp \`5px\` \`<Badge>\` in \`children\`, single-line \`xs\` \`footer\`. |
| **3. Grouped Triage Stage** | \`<Screen toolbar>\` + \`<ScreenSection collapsible rule leading count>\` + \`<TriageCardGrid>\` + \`<TriageCard>\` + \`<TriageProjectPill>\` + \`<BatchBar>\` (paired with \`<WorkingSetActionBar>\` / \`<WorkingSetControlRow>\` / \`<WorkingSetGroupTrigger>\` / \`<WorkingSetSection>\` / \`<WorkingSetList>\` / \`<WorkingSetRow>\` in sidebars) | Multi-dimension boards (\`ConversationOverview\`, \`TerminalOverviewStage\`) and quiet sidebar working sets | Lightweight triage cards (no 32x32 icon box or heavy footer divider, \`tone\`, \`quiet\`, hover/focus right actions hiding \`22x20\` status slot, \`TRIAGE_CARD_TRIGGER_SELECTOR\`); collapsible icon-free sidebar sections and single-line idle rows (a second meta line only when the row carries non-derivable info: ambiguous agent, remote node, waiting/error, or live progress; \`WORKING_SET_ROW_TRIGGER_SELECTOR\`, single-stop roving nav, \`sm (28px)\` filters, \`sp.*\` URL params). |
| **4. Structured Data Table** | \`<DataTable loading empty columns label>\` | **Only** multi-column horizontal numeric comparison (quotas, ledgers, billing) | \`--bg-subtle\` header, \`tabular-nums\`, built-in \`<LoadingState>\`/\`<EmptyState compact>\`. **Hard rule**: \`< 560px\` panels/drawers MUST NOT exceed 3 columns—use \`<List>\`. |
| **5. Master-Detail / Full-Bleed Canvas** | \`<Screen layout="full-bleed">\` + \`<MasterDetail master detail mobilePane masterWidth>\` | Diff inspectors (\`builtin:changes\`), DAGs, zoomable diagrams (\`builtin:mermaid\`), multi-pane workbenches | Edge-to-edge stage below 46px topbar and optional sticky \`toolbar\`; collapses to \`mobilePane\` (\`master\`/\`detail\`) at \`@container (max-width: 680px)\`. |

## 5. Single Unified Page Shell and 4 Container Densities

Core System Centers, Conversation Overview, and Plugin Screens share ONE \`<Screen>\` shell:

\`\`\`text
+------------------------------------------------------------------------------+
| 1. 46px Topbar (.pane-topbar): [Icon] Title [Secondary(sm)] [+ Primary(sm)]  |
| 2. Sticky Single-Layer <ScreenToolbar>: Left Filter/Switch | Right SearchBox |
| 3. Single Scroll Stage: contained (centered max-width) | full-bleed (canvas) |
+------------------------------------------------------------------------------+
\`\`\`

- **Locked \`<ScreenToolbar>\` vs compact \`<PaneToolbar>\`**:
  - **\`<ScreenToolbar>\`** is strictly for the single sticky full-screen \`<Screen toolbar={<ScreenToolbar />}>\` filter/search bar (left switch/filter, right \`SearchBox\`; never stack underline tabs above it or place Create/Primary actions inside—view actions belong in \`<Screen actions>\`).
  - **\`<PaneToolbar start meta actions surface? border? density? label? />\`** is the unified compact toolbar for secondary panes, readers, preview surfaces, modals (\`<ModalDialog toolbar={<PaneToolbar surface="transparent" border="none" ... />} />\`, zero-chrome integration without double borders), and workbench panels. Pure CSS \`@container (max-width: 680px)\`, zero JS \`ResizeObserver\` (container contexts on \`.helmx-pane-toolbar\`, \`.helmx-pane\`, \`.helmx-right-pane\`, \`.helmx-workbench-view\`, \`.helmx-modal-docked\`, \`.helmx-modal-fullscreen\`, \`.primary-drawer-content\`), with 4-tier shrink priority:
    1. **P0 (\`start\`)**: Mode switches (\`SegmentedControl\` \`flex-shrink: 0\`), outline triggers, file pickers—never crushed, Row 1 left.
    2. **P1 (\`actions\`)**: Right-pinned action buttons & \`PluginSlot\` (\`margin-left: auto; flex-shrink: 0\`); \`sm (28px)\` buttons with \`<span className="pane-action-label">\` and \`<CopyButton responsiveLabel />\` auto-collapse to \`28×28\` icon buttons at \`<= 680px\` (wrapping as a group at ultra-narrow widths without clipping \`start\`).
    3. **P2 (\`.helmx-pane-toolbar-title\` in \`meta\`)**: Single-line truncated path/title (\`text-overflow: ellipsis\`, \`min-width: 0\`).
    4. **P3 (\`meta\` read-only badges & stats)**: Drops onto Row 2 full-width at \`<= 680px\` **only when \`start\` is non-empty**; stays Row 1 left when \`start\` is absent; emits zero Row 2 markup when \`meta\` is omitted. Recipe: \`references/patterns.md\` §8.
- **Host bridge & \`ScreenFrame\`**. \`<Screen>\` accepts \`toolbar\`, \`topbar\`, \`icon\`, \`topbarEnd\`, \`banner\`, \`overlays\`, \`dataView\`, \`contentClassName\`, \`bodyId\`, \`bodyRole\`. \`tabTitle\`, \`tabIcon\`, \`tabTooltip\`, \`tabDirty\` and \`onBeforeTabClose\` survive hidden \`<Activity>\`. Read \`useScreenTabHost()\` for \`hosted\`, \`mergedNavigation\`, \`multiDocHosted\`, \`active\`, \`pinTab\`, \`closeTab\`. Omit nested strips, gate shortcuts, pin on edit and close on delete. Hosted pages can replace repeated titles with \`headerLeading\`. When navigation is merged, keep the title and move secondary actions to the menu. Use host-only \`ScreenFrame\` for \`.helmx-pane.screen-pane\`.

### 4 Container Density Boundaries

1. **Full-Screen Stage (\`Screen\`)**: \`sm (28px)\` topbar/toolbar; \`46px\` unified single-line header baseline (\`.pane-topbar\`, \`.right-stage-tab-bar\`, \`<DetailDrawer>\`) over \`--shadow-drawer\`. Create/edit opens right-side \`<DetailDrawer>\` (\`520–560px\` desktop, \`100vw\` at \`<= 680px\`) with \`useScreenDrawer\`:
   - **Header & mode parity**: Minimal icon-free header (\`title\`, optional \`titleExtra\` status \`<Badge>\`, optional \`<MonoId>\` \`meta\`, \`belowTitle\`, right close; no left icon box). Create shows only \`"New <Entity>"\`; edit shows entity \`title\`, status \`<Badge>\`, and \`<MonoId>\`.
   - **Focus, submit & footer**: Read-only drawers keep \`initialFocus="container"\`; form drawers pass \`initialFocus="first-field"\` and \`onSubmit\` (\`Mod+Enter\` + \`Esc\`, both IME-guarded via \`isImeComposingEvent\`). Stack \`<= 6\` fields in \`<Stack gap="md">\`, group larger forms in \`<Card variant="subtle">\`; \`md (32px)\` fields, dirty-state gating on edit, sticky \`size="sm"\` footer (\`variant="danger" size="sm"\` delete on edit + \`<div className="flex-1" />\` + \`ghost\` cancel + rightmost \`primary\` create/save).
2. **Side & Right-Stage Panels (\`workbenchPanel\`, \`settingsPanel\`, drawer \`slot\`, \`>= 1024px\` \`.helmx-right-pane\`)**: Compact panels (\`360–540px\`, \`preferredWidth: 'compact'\`) use \`sm (28px)\` / \`xs (22px)\` controls, \`<PaneToolbar>\` for compact headers (\`label\` carries the panel name for assistive tech only—the right-stage tab already shows it, so keep real-count badges and panel actions, never a repeated title), \`<KvGrid>\`, \`<List density="compact">\`, single-column \`<Card variant="subtle">\`, and \`<ExecutionCard>\` + \`<ModelBadge>\` (left \`disclosure\`, rightmost \`status\`, \`32px\` touch targets, zero header/tray Abort buttons—stop lives in child drawer or \`<ConfirmDialog danger>\` expanded footer). Forbid multi-column \`<CardGrid>\` and \`> 3\`-column \`<DataTable>\`. Use \`<TabStrip variant="panel">\` for right-stage tabs and \`Tabs(variant="underline")\` + \`<TabsList scrollable>\` for static sub-pane dividers. Rich \`workbenchPanel\`s opt into \`layout: 'full-bleed'\` + \`preferredWidth: 'wide'\` and adapt via \`@container\` (no duplicate split-open buttons).
3. **Timeline Inline Blocks (\`toolView\`, \`timelineRenderer\`, \`json-render\`)**: Every single-line card uses \`<TimelineRow>\` (never \`.trace-row*\` markup; \`26px\` desktop, \`32px\` touch targets, \`--timeline-row-gap\`). \`title\`, \`trailing\` (elapsed), \`status\` (left of \`navigation\`/\`actions\`), and rightmost \`statusLight\` stay complete; \`summary\` ellipsizes; \`secondary\` hides at \`<= 450px\` unless \`stacked\`. \`replaceRow\` forwards \`disclosure={props.disclosure}\`; a failed call shows only the leading \`x\` icon with \`error\` + \`errorLabel\` (tooltip + accessible name)—no failure badge, red summary, or failed \`statusLight\`, and parent groups never inherit \`data-error\`; jumps use \`navigation\`; buttons wrap in \`<TimelineRowAction>\` inside \`actions\`. Recipe: \`references/patterns.md\` §7.
4. **Centered Modals (\`<ModalDialog>\` / \`<ConfirmDialog>\`)**: \`<ModalDialog size="sm|md|lg|fullscreen">\` (\`sm\`/\`md\` \`440–560px\`; \`lg\`/\`fullscreen\` for previews/diffs/diagrams; \`46px\` header, \`--shadow-modal\`, \`--radius-lg\`; pass \`<PaneToolbar surface="transparent" border="none" />\` in \`toolbar\`). Restrict to confirmations, short forms (\`<= 4\` fields), single credentials, shortcuts, and media previews—never management lists.

## 6. Creative Zone Boundaries and CSS Hygiene

- **Domain craft vs zero private CSS**: Express craft inside \`<Screen layout="full-bleed">\` canvases and card/\`ListRow\` slots. Compose from SDK primitives and host tokens; add local \`styles.css\` only for uncovered domain structures—never copy host component CSS or edit \`packages/web/src/styles.css\` from a plugin.
- **Retired legacy classes (statically enforced)**: Raw \`.btn\`, \`.btn-*\`, \`.input\`, \`.input-sm\`, \`.section-flat\`, \`.form-grid\`, \`.kv-list\`, \`.card\`, \`.tabs-bar\`, \`.tab-btn\`, standalone \`modal\`/\`modal-*\` (\`.modal-backdrop\`, \`.modal-confirm\`, \`.modal-header\`, \`.modal-title\`, \`.modal-body\`, \`.modal-footer\`, \`.modal-fullscreen\`), \`.dropdown-panel\`, and \`.kbd-hint\` are forbidden on intrinsic JSX elements (\`pnpm check:hygiene\` / \`helmx plugins doctor\`).
- **Mandatory \`:hover\` & static keyboard/a11y/typography hygiene gates**: Every \`:hover\` MUST sit inside \`@media (hover: hover)\` (\`hover-media-gate\`), with hover-revealed controls visible under \`@media (hover: none)\` or \`:focus-within\`. Static 1:1 gates: \`focus-ring-erasure\`, \`ellipsis-vertical-clip\` (single-line \`text-overflow: ellipsis\` MUST use \`overflow-x: clip\` + \`min-width: 0\` and never \`overflow: hidden\` or tight unitless \`line-height < 1.35\`, preferring \`.truncate\` from \`@helmx/ui\`), \`no-positive-tabindex\`, \`no-nested-interactive\`, \`no-unconditional-keydown-stop\`, \`no-raw-global-keydown-in-plugin\`. Avoid bulk inline \`style\` objects except dynamic coordinates/dimensions.

## 7. Pre-Delivery Checklist

- [ ] **Zero Emoji** in all UI copy, titles, icons, badges, and empty states.
- [ ] **Buttons & Tabs**: zero \`variant="default"\`; max 1 \`primary\` per focus zone (rightmost); \`<TabStrip variant="workspace|panel">\` for closable tabs (\`useScreenTabHost()\` on \`workspaceTabs\`); \`underline\` + \`<TabsList scrollable>\` ONLY for static dividers; \`segmented\` (\`flex-shrink: 0\`) for 2–5 modes; \`pills\` + \`<TabCount>\` for filters.
- [ ] **Compact toolbars (\`<PaneToolbar>\`), selection bar (\`<SelectionAskBar>\`) & \`<Screen>\` shell**: \`<ScreenToolbar>\` ONLY for full-screen \`<Screen toolbar>\` (left filter, right \`SearchBox\`; view actions in \`<Screen actions>\`); reader/preview/modal (\`<ModalDialog toolbar>\`)/workbench toolbars use \`<PaneToolbar start meta actions />\` (zero bespoke CSS / \`ResizeObserver\`), enforcing \`@container (max-width: 680px)\` P0–P3 priority (\`start\` \`SegmentedControl\` \`flex-shrink: 0\`, P1 \`actions\` \`.pane-action-label\` / \`<CopyButton responsiveLabel />\` \`28×28\` collapse, P2 \`.helmx-pane-toolbar-title\`, P3 \`meta\` Row 2 drop only when \`start\` exists); read-only text-selection Ask AI uses \`<SelectionAskBar>\` + \`useSelectionAsk\` (floating above selection on desktop, \`'touch-floating'\` below selection / \`visualViewport\` \`'bottom-dock'\` on touch/\`<= 680px\`; never in-flow top banners).
- [ ] **Timeline & Execution Cards**: single-line timeline cards use \`<TimelineRow>\` (\`disclosure={props.disclosure}\`, jumps via \`navigation\`, \`<TimelineRowAction>\` in \`actions\`, no \`.trace-row*\`); workbench units use \`<ExecutionCard>\` + \`<ModelBadge>\` (zero header/tray Abort buttons).
- [ ] **SDK primitives, input popovers & zero retired classes**: zero native \`<select>\`, \`<input type="search">\`, or hand-rolled overlays; every input/composer-attached list popover (inline completion and searchable history/pickers) uses \`<CompletionPopoverShell>\` + \`<PopoverHeader>\` + \`<PopoverItem icon? badge? meta? trailing?>\` + \`useListKeyboardNav\` (never raw \`<PopoverRoot>/<PopoverContent>\` or private \`.composer-history-*\` layout CSS); composer toolbar icon triggers share \`size="sm"\` with neutral \`data-state="open"\`; zero legacy \`.btn*\`, \`.input*\`, \`.section-flat\`, \`.form-grid\`, \`.kv-list\`, \`.card\`, \`.tabs-bar\`, \`.tab-btn\`, \`modal\`/\`modal-*\`, \`.dropdown-panel\`, \`.kbd-hint\`, \`.primary-drawer-icon-wrap\`; use \`<EmptyState compact|prominent>\` and \`<LoadingState>\`.
- [ ] **Height parity, status & \`DetailDrawer\`**: \`md (32px)\` forms, \`sm (28px)\` topbars/toolbars/narrow panels, \`xs (22px)\` row micro-actions / \`SelectCard\` footers / \`.helmx-toolbar-pill\`; constant right-side \`StatusLight\` (6px); \`DetailDrawer\` + \`useScreenDrawer\` (\`46px\` icon-free header, \`initialFocus="first-field"\` + \`onSubmit\` on forms, \`size="sm"\` footer with \`danger\` + \`<ConfirmDialog danger>\`); \`< 560px\` panels forbid \`CardGrid\` and \`> 3\` \`DataTable\` columns.
- [ ] **Keyboard, persistence & CSS hygiene**: 2-token subtle focus rings (zero \`focus-ring-erasure\`), zero \`tabIndex > 0\` / nested interactive / unconditional \`stopPropagation()\` in \`onKeyDown\` / raw global plugin \`keydown\`; \`ctx.ui.command\` + \`usePluginCommand\`; zero raw \`localStorage\`/\`sessionStorage\` (use \`usePersistedState\` / \`<ScreenSection persistKey>\`); \`:hover\` inside \`@media (hover: hover)\`; semantic tokens, Fast Refresh, SSR safe.
- [ ] **Verification**: \`helmx plugins doctor <dir> --json\` (external) or \`pnpm verify\` (in-repo).

> Canonical copy-pasteable JSX recipes: see \`references/patterns.md\` (when reading \`.helmx/skills/helmx-ui\`) or \`load_skill({ skillId: "plugin-dev", path: "references/ui-patterns.md" })\` (when reading \`plugin-dev\` \`references/ui-hig.md\`).
`

export const HELMX_UI_HIG_PATTERNS_MD = `# Canonical JSX Patterns (Helmx UI HIG)

All recipes compile against \`@helmx/ui\` and \`@helmx/plugin-client\` with zero private CSS, zero \`variant="default"\`, zero retired legacy classes, zero Emoji, and full SSR/Fast Refresh safety.

## 1. Management Screen with Hairline Roster List

Use for rules, port mappings, triggers, workflow libraries, run logs, templates, and tiers; persist filters (\`'local'\`) and per-tab queries (\`'session'\`) via \`usePersistedState\`.

\`\`\`tsx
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
      key: \`delete:\${target.id}\`,
      onSuccess: () => ctx.notify(\`Deleted \${target.name}\`),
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
                  label={\`Delete \${item.name}\`}
                  pending={actions.pendingKey === \`delete:\${item.id}\`}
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
        description={pendingDelete ? \`Delete "\${pendingDelete.name}"? This cannot be undone.\` : ''}
        confirmText="Delete"
        cancelText="Cancel"
        danger
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </Screen>
  )
}
\`\`\`

## 2. Catalog Screen with Object Card Grid

Use for asset catalogs (Profiles, Models, Plugins, Skills, Nodes): static tags in \`badges\`, right-aligned \`<StatusLight>\` in \`status\`, capability \`<Badge>\` in \`children\`, and single-line \`size="xs"\` \`footer\`.

\`\`\`tsx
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
\`\`\`

## 3. Right-Side \`DetailDrawer\` Form

Pair with \`useScreenDrawer\` for URL-hash and Back-stack integration. Headers are icon-free; create shows \`"New <Entity>"\`, edit shows title + status \`<Badge>\` + \`<MonoId>\`. Fields use \`md (32px)\` parity, \`Input\` \`prefix\`/\`suffix\`, \`ModelPickerControl variant="field"\`, \`Mod+Enter\` submit, dirty-state gating, and left-danger / right-cancel / rightmost-primary footer.

\`\`\`tsx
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
      title={mode === 'create' ? 'New Tier' : \`tier/\${draft.id}\`}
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
\`\`\`

## 4. Narrow \`settingsPanel\`, \`workbenchPanel\`, or Drawer \`slot\`

In narrow containers (\`360–520px\`), lock controls to \`sm (28px)\` / \`xs (22px)\`, omit redundant headers, and compose with \`Card(variant="subtle")\`, \`KvGrid\`, and \`List(density="compact")\` (never \`CardGrid\` or \`> 3\`-column \`DataTable\`). Use \`Tabs(variant="underline")\` + \`<TabsList scrollable>\` for static dividers.

\`\`\`tsx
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
                  <Switch checked={tunnel.active} disabled={!isOnline} aria-label={\`Toggle \${tunnel.listen}\`} onChange={(checked) => onToggle(tunnel.id, checked)} />
                </Stack>
              }
              status={<StatusLight tone={tunnel.active ? 'done' : 'blocked'} label={tunnel.active ? 'Active' : 'Stopped'} />}
              actions={<IconButton icon="x" size="xs" variant="ghost" label={\`Remove \${tunnel.listen}\`} onClick={() => onStop(tunnel.id)} />}
            />
          ))}
        </List>
      )}
    </Stack>
  )
}
\`\`\`

## 5. Centered \`ModalDialog\`, Structured \`DropdownMenuItem\`, Subtle \`SearchBox\`, and \`Kbd\`

Use \`<ModalDialog size="sm|md|lg|fullscreen">\` (never legacy \`.modal-*\`), structured \`<DropdownMenuItem>\`, \`<SearchBox surface="subtle">\`, \`<Tabs variant="underline"><TabsList scrollable>\`, and \`<Kbd>\`.

\`\`\`tsx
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
\`\`\`

## 6. Interactive List Popover (\`CompletionPopoverShell\`), Collapsible Sections, \`BatchBar\`, and \`MasterDetail\`

Compose \`<MasterDetail>\` inside \`<Screen layout="full-bleed">\`, collapsible \`<ScreenSection collapsible persistKey="changed-files" persistTier="local" rule count>\` + \`<BatchBar>\`, and \`<CompletionPopoverShell header search triggerRef>\` + \`<PopoverItem>\` + \`.helmx-completion-row\` + \`useListKeyboardNav\` (mandatory for all composer/input list popovers; never hand-roll raw \`<PopoverRoot>\`/\`<PopoverContent>\`).

\`\`\`tsx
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
        {selectedIds.length > 0 && <BatchBar selectedCount={selectedIds.length} selectedLabel={\`\${selectedIds.length} selected\`} onExit={() => setSelectedIds([])} actions={<Button size="sm" onClick={() => setSelectedIds([])}>Clear</Button>} />}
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
\`\`\`

## 7. Single-Line Timeline Cards with \`TimelineRow\`

For every \`toolView\` row and \`timelineRenderer\` header. With \`replaceRow: true\`, forward \`props.disclosure\` verbatim—host still owns raw input/output/truncation diagnostics.

\`\`\`tsx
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
      summary={failed ? String(props.result ?? '').split(/\\r?\\n/, 1)[0] : '2 of 3 done'} disclosure={props.disclosure}
      status={failed ? undefined : <Badge tone="accent" mono>2/3</Badge>}
      statusLight={failed ? undefined : <StatusLight tone={running ? 'working' : 'done'} label={running ? 'Running' : 'Done'} />}
      trailing={props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined} />
  )
}
\`\`\`

- **Zone order**: Leading (chevron + \`icon\`) → Content (\`title\`, \`badges\`, \`secondary\`, \`summary\`) → Result (\`trailing\`, \`status\`) → \`navigation\` → Actions (\`<TimelineRowAction>\`) → rightmost \`statusLight\`. \`timelineRenderer\` cards own \`open\` + local \`disclosure\` and render body in \`<div id={bodyId} hidden={!open}>\`.
- **Failure**: a failed call renders only the leading \`x\` icon with \`error\` + \`errorLabel\` (tooltip + accessible name via \`aria-labelledby\`); omit the failure badge and the \`statusLight\`, keep summary / elapsed neutral, and never propagate \`data-error\` to parent groups—the host keeps raw IO diagnostics in the expanded body.
- **Jumps & space**: Express jumps strictly via \`navigation\` (\`{ label, onClick }\`, never nested with \`disclosure\`). Single-line across desktop and narrow panes (\`title\`/\`status\`/\`trailing\` complete, \`summary\` ellipsizes, \`secondary\` hides at \`<= 450px\` unless \`stacked\`).

## 8. Compact Reader, Modal, and Workbench Toolbar (\`PaneToolbar\` + \`CopyButton responsiveLabel\`)

Use \`<PaneToolbar start meta actions />\` for secondary, reader, preview, modal (\`<ModalDialog toolbar>\`), and workbench toolbars—never \`<ScreenToolbar>\` or bespoke toolbar CSS. Driven purely by \`@container (max-width: 680px)\` with zero JS \`ResizeObserver\`.

\`\`\`tsx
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
\`\`\`

- **Priority order at \`@container (max-width: 680px)\`**: P0 \`start\` (\`SegmentedControl\` \`flex-shrink: 0\`) stays Row 1 left; P1 \`actions\` pins Row 1 right while \`.pane-action-label\` buttons and \`<CopyButton responsiveLabel />\` auto-collapse to \`28×28\` square icons (buttons with sibling \`<Badge>\`, dual-icon dropdowns, or \`.helmx-copy-menu-trigger\` preserve readable width); P2 \`.helmx-pane-toolbar-title\` ellipsizes; P3 \`meta\` drops onto Row 2 full-width only when \`start\` is non-empty (stays Row 1 left without \`start\`; zero Row 2 markup when \`meta\` is omitted).
- **Modal integration**: Inside \`<ModalDialog toolbar={<PaneToolbar surface="transparent" border="none" ... />} />\`, \`.helmx-modal-toolbar > .helmx-pane-toolbar\` strips outer chrome automatically so there are zero double borders.

## 9. Text Selection Action Bar (\`SelectionAskBar\` + \`useSelectionAsk\`)

Use \`<SelectionAskBar>\` + \`useSelectionAsk\` on every read-only prose, Markdown/file preview, or diff surface that supports asking AI about highlighted text—never render an in-flow top selection banner.

\`\`\`tsx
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
\`\`\`

- **Domain metadata extraction**: Pass \`extract: (container, selection, range) => ({ text, data }) | null\` to \`useSelectionAsk<TData>\` when attaching line ranges or source metadata without adding extra chrome to the bar.
- **In-tree placement inside \`<ModalDialog>\`**: Render \`<SelectionAskBar>\` inside the dialog/surface tree (never portalled to \`document.body\` outside Radix \`DialogContent\`) so clicks bypass \`onPointerDownOutside\` and stack-aware \`Esc\` dismisses the selection bar before closing the modal.
`
