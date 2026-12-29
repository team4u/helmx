# SP-5: UI、Plugin-Client 与 Web 状态/组件/CSS 同批重构实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在全阶段仅新增 1 个生产依赖（`@helmx/web` 引入 `zustand`）、100% 守住 16 包单向依赖 DAG、`UI_SHARED_EXPORTS` / `PLUGIN_CLIENT_SHARED_EXPORTS` / `sharedShimPlugin` 零漂移、URL Hash 单真源导航与 `UiStateStore` 持久化契约的前提下，完成 `@helmx/ui` 碎片原语与编辑器/标签栏收薄 + `Utilities.css` 扩充、用 SP-2 `createCoreRpcClient` 重写 932L `api.ts`、`@helmx/plugin-client` 选择器/表单去重、`@helmx/web` 状态层迁移 Zustand、5 大管理中心收敛至泛型 `<ResourceCenter>`、`conversation`/`omnibox`/`shell` 与宿主 CSS 同批减重，以及三包前端高 ROI 测试表驱动收敛，确保 `HELMX_CLEAN_DIST=1 pnpm verify` 全绿。

**Architecture:** 分三波推进并严格锁定各波并行轨道的文件所有权零重叠（$\emptyset$ 交集，可直接 Swarm 并行）：
1. **Wave 1（两条无交集并行底座）**：
   - **Task 1（`@helmx/ui` 底座 + `Utilities.css` 扩充）**：仅在 `@layer ui-primitives` 的 `Utilities.css` 补约 42 行高频纯 CSS 布局/截断工具类（绝不新增冗余 `<Row>`/`<Surface>` React 组件，保持 `UI_SHARED_EXPORTS + UI_HOST_EXPORTS` 1:1 严格锁死），将 `primitives/` 105 个碎片文件合并为 ~66 个高内聚模块，收薄 `MarkdownEditor`（工具栏配置表驱动 + 命令派发收敛）与 `TabStrip`/`TabSwitcherDialog`（提取共享指示器与分组模型），同步去重 `ui` CSS（保留 ≥ 20 个 CSS 分片及测试直读文件路径）。
   - **Task 2（`@helmx/web` Core RPC 客户端切换）**：用 SP-2 `@helmx/protocol/browser` 导出的 `createCoreRpcClient` + `CoreRpcError` 全面替换 932L `packages/web/src/lib/api.ts` 手工 fetch/URL/错误处理样板，仅保留鉴权 token snapshot、`preloadAuthStatus` 预热、模型目录规范化及 4 个非核心二进制/动作直连路由（`/api/conversations/:id/artifacts` POST、`/api/conversations/:id/files/content` GET、`/api/artifacts/:id/content` GET、`/api/actions` GET）。
2. **Wave 2（Wave 1 合并构建后，5 条完全无交集并行轨道）**：
   - **Task 3（Track A：`@helmx/plugin-client`）**：收敛 `model-picker/` 6 文件碎片、`DirectoryPickerModal` 路径探测/视口监听样板、`SchemaFieldControl`/`schema-form-model` 选项与校验重复分支，保持 `PLUGIN_CLIENT_SHARED_EXPORTS` 零漂移。
   - **Task 4（Track B：`@helmx/web` Zustand 状态层）**：仅在 `packages/web/package.json` 新增 `zustand`；用 `createStore`（`zustand/vanilla`）+ `subscribeWithSelector` + `useStore` + `useShallow` 替换 113L 手写 10-Map `StoreSubscriptionBus`、`NotifyPlan`/`StoreDomainKey`（30+ 域桶）、`batchDepth`/`fullSnapshotCache` 与 6 个样板控制器，收薄 `helmx-store.ts` / `store-context.ts` / `workspace-tabs-controller.ts` / `nav-actions.ts` / `requests-actions.ts`；100% 保留 `HelmxExternalStore` 公开门面、全部 Hook 签名、URL Hash 单真源导航与 `UiStateStore`（`helmx:state:v1:`、`local`/`session`/`hybrid`、`conv:<id>` 自动 GC）。
   - **Task 5（Track C：泛型 `<ResourceCenter>` + 5 大管理中心 + 中心 CSS）**：新建纯 TSX 泛型 `<ResourceCenter<TItem, TCategory>>`（Fast Refresh 合规、零 Emoji），收敛 `profiles`/`skills`/`models`/`nodes`/`plugins` 五大中心 `<Screen toolbar>` + `SearchBox` + `Tabs(variant="pills")` + `CardGrid` + `EmptyState` + `540px DetailDrawer` 公共骨架与 `centers`/`model-center`/`plugin-center` CSS。
   - **Task 6（Track D：`conversation` 时间线/Composer/预览 + 9 份对话 CSS）**：收敛 `MarkdownView` / `timeline-model` / `ToolExpandedBody` / `standby-model` / `RightStageShell` / `ComposerInputShell` / `Composer` / `AskDockFields` 重复状态与渲染胶水，复用 `Utilities.css` 瘦身 9 份对话样式分片。
   - **Task 7（Track E：`omnibox` + `shell` + 6 份外壳 CSS）**：统一 `omnibox/ranker.ts` 同步/异步配额与分组管线，收薄 `shell/workspace-tabs-model.ts`、`SidebarConversationList.tsx`、`Sidebar.tsx` 及 6 份外壳样式分片（严格保持 `workspace-tabs-model.ts` 全部导出函数签名不变以零冲突对接 Task 4）。
3. **Wave 3（独立集成 Worktree — 合拢 + 测试收薄 + 全量验收）**：
   - **Task 8**：合拢 Wave 2 五条轨道，在绝不削弱 E2E/DOM 交互与双基线锁的前提下，以共享夹具和 `test.each` 表驱动收敛 `packages/{web,ui,plugin-client}/test/**` 冗余测试样板，执行 `HELMX_CLEAN_DIST=1 pnpm verify` 全量验收。

**Tech Stack:** Node.js `>=24.12.0`、`pnpm@12.16.1`、TypeScript 5.x（`strict: true`、`noUncheckedIndexedAccess: true`、零 `any` 与零 `@ts-*` 抑制）、React 19、Radix UI、Milkdown 7、SP-2 `@helmx/protocol/browser`（`createCoreRpcClient` / `CoreRpcError` / `CORE_HTTP_ROUTES`）、**`zustand@^5.0.3`（SP-5 唯一新增依赖，仅限 `packages/web/package.json`）**、既有 Quiet Surface 4 层纯 CSS `@layer ui-base, ui-primitives, host-components, plugin-ui`、Vitest + happy-dom。

## Global Constraints

- **依赖红线（全阶段仅增 `zustand`）**：SP-5 仅允许在 `packages/web/package.json` `dependencies` 新增 `zustand`（`^5.0.3`）；**严禁引入 Tailwind v4、Hono、LightningCSS 或任何 `.node` 原生依赖**；`@helmx/ui` 与 `@helmx/plugin-client` 零新增依赖。
- **Worktree 隔离铁律**：严禁在主仓 `/root/code/helm` 直接改代码，严禁使用 `/tmp`；宿主分配共享隔离 worktree 时直接使用，未分配时于 `/root/code/helm-worktrees/feat-sp5-<track>` 实施并在独立集成 worktree 合拢后一步合回 `main`。
- **16 包单向依赖与零插件耦合硬锁**：
  1. `@helmx/ui` 零插件依赖（禁引 `@helmx/plugin-client`、禁引用 `PluginClientContext`/`PluginClientHostContext`、禁引 `react-markdown`/`remark-*`、TS/TSX 禁直接 `import '*.css'`），受 `packages/kernel/test/package-boundaries.test.ts` 与 `packages/ui/test/ui-styles-boundary.test.ts` 硬锁定。
  2. `@helmx/ui` 运行时导出集合 `Object.keys(HelmxUi)` 必须与 `[...UI_SHARED_EXPORTS, ...UI_HOST_EXPORTS]` **严格 1:1 相等**（零多出、零缺失，绝不新增 `<Row>`/`<Surface>` 膨胀导出面）；`packages/ui/src/icons.tsx` 仅导出 `HelmxIcon`。
  3. `@helmx/plugin-client` 运行时导出必须 100% 覆盖 `PLUGIN_CLIENT_SHARED_EXPORTS` 且与 `UI_SHARED_EXPORTS` 严格无交集，绝不重新导出 `@helmx/ui` 原语；外部插件离线 `.d.ts` 类型锁 `packages/cli/test/scripts/cli-plugin-sdk-types.test.ts` 必须 100% 原样通过。
- **CSS 4 层级联与卫生硬锁**：
  1. 严格维持 `@layer ui-base, ui-primitives, host-components, plugin-ui;`（`packages/web/src/styles.css`）与 `packages/ui/src/styles.css` 的 `layer(ui-primitives)` 导入顺序；`packages/ui/src/` 保持 ≥ 20 个 `.css` 文件，且 `packages/ui/src/primitives/*.css` 全部被 `packages/ui/src/styles.css` 显式导入；保留被单测直读的 `TimelineRow.css`、`ExecutionCard.css`、`Button.css`、`Badge.css`、`tokens.css`、`packages/web/src/styles/composer.css` 路径。
  2. 所有 `:hover` 规则必须位于 `@media (hover: hover)` 内（或配对 `@media (hover: none)` 覆盖）；`tokens.css` 明暗主题令牌保持完全对称；`@helmx/ui` 与 `@helmx/plugin-client` 渲染的全部字面 `className` 词元与 `var(--token)` 必须闭合（`ui-styles-boundary.test.ts` & `host-styles-boundary.test.ts`）。
  3. 宿主与 `@helmx/ui` CSS 严禁出现内置插件私有类前缀（`.workflow-`、`.subagent-`、`.execution-`、`.wf-`、`.tg-`、`.magpie-`、`.tiers-`、`.plan-`）。
- **Web HIG 与 Fast Refresh 铁律**：
  1. **零 Emoji**（仅用 `lucide-react` `<HelmxIcon>` 或纯文本）；**零 `variant="default"`**；**零原生 `<select>` 与 `<input type="search">`**；**零裸 `window.localStorage` / `window.sessionStorage`**（统一走 `@helmx/ui` `usePersistedState` / `UiStateStore`）。
  2. 所有 `.tsx` 文件遵守 Fast Refresh 规范（仅导出 React 组件与 TS 类型，纯模型函数与常量放 `.ts`）。
  3. 保留 URL Hash 单真源导航与 `UiStateStore` 契约：`packages/web/test/protocol-persistence-baseline.test.ts` 与 `packages/hub/test/capability-baseline.integration.test.ts` 100% 原样通过，严禁弱化或修改基线快照。
- **测试执行与提交规范**：单跑文件一律用 `node scripts/run-tests.mjs <file...>`（Vitest 契约，禁 `node:test`，禁 `{ timeout: 60_000 }`）；提交使用中文 Conventional Commits，**严禁附加 `Co-Authored-By`**。

---

## File Structure & Honest LOC Budget

### 2026-12-08（`main` `b12cbf616`）实测基线

| 包 / 目录 | 当前文件数 | 当前源码行 | 当前测试行 | SP-5 核心动作 |
| --- | ---: | ---: | ---: | --- |
| `@helmx/ui` (`packages/ui`) | 127 | 29,913 | 16,090 | 扩充 `Utilities.css`（+42L）、合并 `primitives/` 105→~66 文件、收薄 `MarkdownEditor` / `TabStrip` / `TabSwitcherDialog` 与 `ui` CSS |
| `@helmx/plugin-client` | 36 | 7,800 | 5,575 | 收敛 `model-picker/` 6 文件、`DirectoryPickerModal`、`SchemaFieldControl`/`schema-form-model` 重复逻辑 |
| `@helmx/web` (`lib/api.ts`) | 1 | 932 | — | 用 SP-2 `createCoreRpcClient` 替换 932L 手工 fetch/URL/错误处理样板 |
| `@helmx/web` (`lib/helmx-store` + `store-context` + `store/*`) | 17 | 6,540 | — | 迁移至 `zustand`（`createStore` + `subscribeWithSelector` + `useShallow`），删除手写 10-Map 订阅总线与 `NotifyPlan` |
| `@helmx/web` (5 大中心 + 3 份中心 CSS) | 72 | 16,098 | — | 抽泛型 `<ResourceCenter>` 统一 5 中心骨架并收敛中心模型/抽屉/CSS |
| `@helmx/web` (`conversation` + 9 份对话 CSS) | 153 | 38,157 | — | 瘦身 `MarkdownView`/`timeline-model`/`ToolExpandedBody`/`standby-model`/`Composer`/`AskDockFields` 及 9 份对话 CSS |
| `@helmx/web` (`omnibox` + `shell` + 6 份外壳 CSS) | 69 | 22,368 | — | 瘦身 `ranker`/`matcher`/`workspace-tabs-model`/`Sidebar` 及 6 份外壳 CSS |
| `@helmx/web` 其余（`App`/`i18n`/`modals`/`overview`/`screens`/`ui`/`lib` 其他） | 80 | 20,678 | 140,605 | 保持稳定接口，仅按需清理消费侧冗余 |
| **合计（3 前端包）** | **555** | **142,486** | **162,270** | **仅增 `zustand`，零破壁，零功能回退** |

### 诚实减重预算（逐目录源码核验）

| 波次 / 轨道 | 任务 | 文件所有权范围（严格无交集） | 生产源码净变化 | 测试净变化 | 关键交付 |
| --- | --- | --- | ---: | ---: | --- |
| Wave 1 / B1 | Task 1 | `packages/ui/**` | **~-3,520L** | +120L | `Utilities.css` +42L；`primitives/` 105→~66 文件；`MarkdownEditor`/`TabStrip`/`TabSwitcherDialog` 与 CSS 减重 |
| Wave 1 / B2 | Task 2 | `packages/web/src/lib/api.ts`、`packages/web/test/{conversation.test.ts,plugin-disable-api.test.ts,compaction-ui.test.tsx}`（线格式断言行） | **~-280L** | 0L | 用 `createCoreRpcClient` 替换 932L `api.ts` 手工 fetch/URL/错误处理（932L→~655L，完整保留 8 组门面签名、`normalizeModelCatalogInfo` 与 4 个非核心二进制/动作端点） |
| Wave 2 / A | Task 3 | `packages/plugin-client/**` | **~-1,550L** | +80L | `model-picker/` 6 文件收拢；`DirectoryPickerModal` 与 `SchemaFieldControl`/`schema-form-model` 去重 |
| Wave 2 / B | Task 4 | `packages/web/package.json`、`pnpm-lock.yaml`、`packages/web/src/lib/{helmx-store.ts,store-context.ts,store/**}`、`packages/web/test/helpers/store.ts`、`packages/web/test/helmx-store-zustand.test.ts` | **~-2,650L** | +140L | 仅增 `zustand`；删 `StoreSubscriptionBus`/`NotifyPlan`/`StoreDomainKey`；3 Slice + 薄门面；`protocol-persistence-baseline` 全绿 |
| Wave 2 / C | Task 5 | `packages/web/src/ui/ResourceCenter.tsx`、`packages/web/src/{profiles,skills,models,nodes,plugins}/**`、`packages/web/src/styles/{centers,model-center,plugin-center}.css`、`packages/web/test/resource-center.test.tsx` | **~-3,100L** | +120L | 泛型 `<ResourceCenter>` 统一 5 管理中心、收薄抽屉与 3 份中心 CSS |
| Wave 2 / D | Task 6 | `packages/web/src/conversation/**`、`packages/web/src/styles/{conversation,timeline,tool-trace,composer,composer-widgets,standby,outline,markdown,preview-surface}.css`、`packages/web/test/conversation-slim.test.tsx` | **~-5,150L** | +90L | 收薄时间线/Composer/MarkdownView/ToolExpandedBody/Standby 与 9 份对话 CSS |
| Wave 2 / E | Task 7 | `packages/web/src/omnibox/**`、`packages/web/src/shell/**`、`packages/web/src/styles/{shell,navigation,modals,overlays,forms,overview}.css`、`packages/web/test/omnibox-shell-slim.test.ts` | **~-4,250L** | +90L | 统一 `omnibox` 排名/配额管线、收薄 `workspace-tabs-model`/`Sidebar` 与 6 份外壳 CSS |
| Wave 3 | Task 8 | 合拢 Wave 2 分支 + `packages/{web,ui,plugin-client}/test/**` 收薄 + 全量验收 | 0L | **~-38,000L ~ -50,200L** | 共享测试夹具 + `test.each` 表驱动化 + 双基线锁零漂移 + `HELMX_CLEAN_DIST=1 pnpm verify` 全绿 |
| **合计** | **Tasks 1–8** | **SP-5 实测诚实减重** | **~-20,500L**（**-19k ~ -24k**） | **~-37.4k ~ -49.6k** | **仅增 `zustand`，零破壁，零回归** |

### Swarm Wave & Parallel Ownership Matrix（零文件冲突证明）

```text
Wave 1 (两项并行底座，零重叠):
  ├── Task 1: packages/ui/** (+ pnpm --filter @helmx/cli build 刷新离线 SDK 类型快照)
  └── Task 2: packages/web/src/lib/api.ts (+ test/{conversation.test.ts,plugin-disable-api.test.ts,compaction-ui.test.tsx} 线格式对齐)
         │  (合并并 pnpm build 完成后，Wave 2 五条轨道可完全并行，零文件交集!)
         ├──► Task 3 (Track A): packages/plugin-client/**
         ├──► Task 4 (Track B): packages/web/package.json + pnpm-lock.yaml + packages/web/src/lib/{helmx-store.ts,store-context.ts,store/**} + test/helpers/store.ts
         ├──► Task 5 (Track C): packages/web/src/ui/ResourceCenter.tsx + packages/web/src/{profiles,skills,models,nodes,plugins}/** + styles/{centers,model-center,plugin-center}.css
         ├──► Task 6 (Track D): packages/web/src/conversation/** + styles/{conversation,timeline,tool-trace,composer,composer-widgets,standby,outline,markdown,preview-surface}.css
         └──► Task 7 (Track E): packages/web/src/omnibox/** + packages/web/src/shell/** + styles/{shell,navigation,modals,overlays,forms,overview}.css
                 │
Wave 3 (独立集成 worktree):
                 └──► Task 8: 合拢 Wave 2 五条分支 + 3 包 test/** 表驱动收敛 + HELMX_CLEAN_DIST=1 pnpm verify
```

> **零冲突数学校验**：
> - `packages/web/src/styles/` 共 18 个 CSS 分片被精确三划分为 Track C（3 份）∪ Track D（9 份）∪ Track E（6 份），交集为空且覆盖全集；`packages/web/src/styles.css` 与 `responsive.css` 在 Wave 2 中保持只读。
> - Track B 只改 `lib/{helmx-store,store-context,store/**}` 且不触碰 `lib/api.ts`（Wave 1 已定型）或 `shell/workspace-tabs-model.ts`（Track E 严格保留其全部导出函数签名）。
> - Track C/D/E 各自保留 `omnibox-contributor.ts` 既有导出函数签名，不改动 `packages/web/src/App.tsx` 或共享 `test/helpers/*`。

---

## Wave 1: 共享 UI 底座与 Core RPC 客户端切换（可并行）

### Task 1: `@helmx/ui` 原语收敛、`Utilities.css` 扩充与编辑器/标签栏瘦身

**Files:**
- Modify: `packages/ui/src/primitives/Utilities.css`
- Create: `packages/ui/src/primitives/InlineTags.tsx`（合并 `Badge.tsx` + `MonoId.tsx` + `ModelBadge.tsx` + `Kbd.tsx`）
- Create: `packages/ui/src/primitives/FeedbackPrimitives.tsx`（合并 `EmptyState.tsx` + `LoadingState.tsx` + `ViewBoundary.tsx`）
- Create: `packages/ui/src/primitives/LayoutPrimitives.tsx`（合并 `Stack.tsx` + `BatchBar.tsx` + `MasterDetail.tsx`）
- Create: `packages/ui/src/primitives/ToggleControls.tsx`（合并 `Switch.tsx` + `Checkbox.tsx` + `toggle-control.ts` 的 UI 装配）
- Create: `packages/ui/src/primitives/primitive-helpers.ts`（合并 `overlay-stack.ts` + `dialog-focus-return.ts` + `interactive-surface.ts` + `screen-toolbar-context.ts` + `tabs-model.ts` + `select-model.ts`）
- Create: `packages/ui/src/primitives/TabIndicatorSlot.tsx`（提取 `TabStrip` 与 `TabSwitcherDialog` 共享的右侧状态点/脏点指示槽与分组构建辅助）
- Create: `packages/ui/src/primitives/tab-group-model.ts`（纯 TS：共享 MRU 排序与语义分组构建，供 `TabStrip` 与 `TabSwitcherDialog` 复用）
- Create: `packages/ui/src/primitives/markdown-editor/config.ts`（合并 `copy.ts` + `code-languages.ts` + `presets.ts` + 数据驱动工具栏项定义表）
- Modify: `packages/ui/src/primitives.tsx`、`packages/ui/src/primitives/{Tooltip,Popover,ModalDialog,Select,Dialog,AlertDialog,DropdownMenu,SearchBox,List,Card,Tabs,DetailDrawer,CodeLanguagePicker,TemplateSlotInserter}.tsx`（同步切换内部相对导入至 `InlineTags.js` / `FeedbackPrimitives.js` / `LayoutPrimitives.js` / `ToggleControls.js` / `primitive-helpers.js` / `markdown-editor/config.js`；保留 `DetailDrawer.tsx` 的 `primary-drawer-id` 与 `Select.tsx` 的 `helmx-select-multi` 语义锚点类不动）
- Modify: `packages/ui/src/primitives/MarkdownEditor.tsx`、`packages/ui/src/primitives/markdown-editor/runtime.ts`、`packages/ui/src/primitives/MarkdownEditor.css`
- Modify: `packages/ui/src/primitives/TabStrip.tsx`、`packages/ui/src/primitives/TabSwitcherDialog.tsx`、`packages/ui/src/primitives/TabStrip.css`、`packages/ui/src/primitives/TabSwitcherDialog.css`
- Modify: `packages/ui/src/primitives/Feedback.css`（吸收 `Callout.css` 38L）与 `packages/ui/src/primitives/Screen.css`（吸收 `MonoId.css` 30L、`BatchBar.css` 32L、`Kbd.css` 41L、`Stack.css` 48L、`MasterDetail.css` 54L；合并后 `packages/ui/src` 仍保留 27 个 `.css` 分片 ≥ 20 下限；**严禁触碰** `TimelineRow.css`、`ExecutionCard.css`、`Button.css`、`Badge.css`、`tokens.css`、`base.css`）
- Modify: `packages/ui/src/styles.css`、`packages/ui/src/index.ts`
- Delete: `packages/ui/src/primitives/{Badge,MonoId,ModelBadge,Kbd,EmptyState,LoadingState,ViewBoundary,Stack,BatchBar,MasterDetail,Switch,Checkbox}.tsx`、`packages/ui/src/primitives/{overlay-stack,dialog-focus-return,interactive-surface,screen-toolbar-context,tabs-model,select-model,toggle-control}.ts`、`packages/ui/src/primitives/markdown-editor/{copy,code-languages,presets}.ts`、`packages/ui/src/primitives/{MonoId,BatchBar,Callout,Kbd,Stack,MasterDetail}.css`
- Test: `packages/ui/test/utilities-and-consolidation.test.tsx`（Create）+ 同步更新 `packages/ui/test/{primitives,radix-dialog-ssr,markdown-editor,switch-checkbox}.test.*` 中直连已删内部子路径的 import 至 `../src/index.js` 或新合并路径

**Interfaces:**
- Consumes: `@helmx/protocol/browser`（`formatShortcutDisplay`、`HelmxLocale`、`LocalizedText`、`resolveLocalizedText`）、`@milkdown/*`、`@radix-ui/*`、`lucide-react`
- Produces:
  - `packages/ui/src/index.ts` **100% 保持既有运行期导出集合与类型签名零变更**（严格通过 `ui-styles-boundary.test.ts` 的 `Object.keys(HelmxUi) === [...UI_SHARED_EXPORTS, ...UI_HOST_EXPORTS]` 双向锁）
  - `packages/ui/src/primitives/Utilities.css`（位于 `@layer ui-primitives` 末尾）新增并稳定提供以下纯 CSS 工具类供 Wave 2 全部宿主与插件复用（注：`.tabular-nums` 与 `.mono` 已在 `packages/ui/src/base.css` `layer(ui-base)` 定义，严禁在 `Utilities.css` 重复声明）：
    - 布局类：`.flex-col`、`.flex-row-sm`、`.flex-row-md`、`.flex-between`、`.flex-wrap`、`.items-start`、`.shrink-0`、`.min-w-0`、`.w-full`
    - 文本与截断类：`.truncate`、`.line-clamp-2`、`.text-xs`、`.text-sm`、`.font-medium`
    - 间距与分隔类：`.gap-1`、`.gap-2`、`.gap-3`、`.p-2`、`.p-3`、`.surface-hairline`、`.divider-t`

- [ ] **Step 1: 核验隔离 Worktree 并完成首轮构建**

Run:
```bash
pwd && git worktree list --porcelain && git status --short
```
若尚未安装依赖或未构建（新建 worktree），先执行：
```bash
pnpm install --prefer-offline && pnpm build
```
Expected: `pnpm build` 退出码 `0`。

- [ ] **Step 2: 编写失败测试 `packages/ui/test/utilities-and-consolidation.test.tsx`**

Create `packages/ui/test/utilities-and-consolidation.test.tsx`:
```tsx
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import { buildTabDisplayGroups, orderTabsByMru } from '../src/primitives/tab-group-model.js'

describe('@helmx/ui SP-5 Utilities.css expansion and primitive consolidation', () => {
  test('Utilities.css defines the SP-5 pure CSS layout/truncation utilities without adding React Row/Surface exports', () => {
    const css = readFileSync(new URL('../src/primitives/Utilities.css', import.meta.url), 'utf8')
    for (const cls of [
      '.flex-col',
      '.flex-row-sm',
      '.flex-row-md',
      '.flex-between',
      '.flex-wrap',
      '.shrink-0',
      '.min-w-0',
      '.truncate',
      '.line-clamp-2',
      '.surface-hairline',
    ]) {
      assert.ok(css.includes(cls), `Utilities.css must define ${cls}`)
    }
    assert.equal('Row' in HelmxUi, false, '@helmx/ui must not add redundant <Row> export')
    assert.equal('Surface' in HelmxUi, false, '@helmx/ui must not add redundant <Surface> export')
    for (const sym of UI_SHARED_EXPORTS) {
      assert.ok(sym in HelmxUi, `UI_SHARED_EXPORTS symbol ${sym} missing after consolidation`)
    }
  })

  test('tab-group-model orders tabs by MRU and groups cross-domain tabs when threshold is met', () => {
    const items = [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
      { key: 'c', label: 'C' },
      { key: 'd', label: 'D' },
    ]
    const ordered = orderTabsByMru(items, ['c', 'a'])
    assert.deepEqual(ordered.map((x) => x.key), ['c', 'a', 'b', 'd'])

    const grouped = buildTabDisplayGroups(
      items,
      [
        { id: 'g1', label: 'Chats', itemKeys: ['a', 'b'] },
        { id: 'g2', label: 'Screens', itemKeys: ['c', 'd'] },
      ],
      4,
    )
    assert.equal(grouped.length, 2)
    assert.deepEqual(grouped[0]!.items.map((x) => x.key), ['a', 'b'])
    assert.deepEqual(grouped[1]!.items.map((x) => x.key), ['c', 'd'])

    const belowThreshold = buildTabDisplayGroups(
      items.slice(0, 3),
      [
        { id: 'g1', label: 'Chats', itemKeys: ['a', 'b'] },
        { id: 'g2', label: 'Screens', itemKeys: ['c'] },
      ],
      4,
    )
    assert.equal(belowThreshold.length, 0)
  })

  test('consolidated InlineTags, FeedbackPrimitives, LayoutPrimitives, and ToggleControls render cleanly in SSR', () => {
    const html = renderToString(
      React.createElement(
        HelmxUi.Stack,
        { gap: 'sm' },
        React.createElement(HelmxUi.Badge, { tone: 'accent' }, 'ok'),
        React.createElement(HelmxUi.MonoId, { value: 'id-1' }),
        React.createElement(HelmxUi.Kbd, null, 'Esc'),
        React.createElement(HelmxUi.LoadingState, { label: 'Loading' }),
        React.createElement(HelmxUi.Switch, { checked: true, onChange: () => {}, 'aria-label': 'Flag' }),
      ),
    )
    assert.match(html, /helmx-stack/)
    assert.match(html, /helmx-badge/)
    assert.match(html, /id-1/)
    assert.match(html, /Esc/)
  })
})
```

- [ ] **Step 3: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/ui/test/utilities-and-consolidation.test.tsx
```
Expected: FAIL（`tab-group-model.ts` 尚不存在，`Utilities.css` 缺少 `.flex-col`/`.truncate` 等新工具类）。

- [ ] **Step 4: 扩充 `packages/ui/src/primitives/Utilities.css`（@layer ui-primitives 纯 CSS 工具类）**

在 `packages/ui/src/primitives/Utilities.css` 的 `.flex-col-xs` 之后追加以下高频布局、截断与表面边框工具类（零 `:hover` 违规、100% 使用既有 `tokens.css` 令牌，且所有类名均被宿主/插件直接复用）：
```css
.flex-col { display: flex; flex-direction: column; min-width: 0; }
.flex-row-sm { display: flex; align-items: center; gap: var(--space-1); min-width: 0; }
.flex-row-md { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.flex-between { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; }
.flex-wrap { flex-wrap: wrap; }
.items-start { align-items: flex-start; }
.shrink-0 { flex-shrink: 0; }
.min-w-0 { min-width: 0; }
.w-full { width: 100%; }

.gap-1 { gap: var(--space-1); }
.gap-2 { gap: var(--space-2); }
.gap-3 { gap: var(--space-3); }
.p-2 { padding: var(--space-2); }
.p-3 { padding: var(--space-3); }

.truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.line-clamp-2 {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.text-xs { font-size: 11px; }
.text-sm { font-size: 12px; }
.font-medium { font-weight: 500; }

.surface-hairline { border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-elevated); }
.divider-t { border-top: 1px solid var(--border); }
```
（注意：`.tabular-nums` 与 `.mono` 保持在 `packages/ui/src/base.css` 单点定义，不在 `Utilities.css` 重复声明。）

- [ ] **Step 5: 合并碎片原语模块并抽提 `tab-group-model.ts` 与 `TabIndicatorSlot.tsx`**

1. Create `packages/ui/src/primitives/tab-group-model.ts`：
```ts
import type { TabStripItem } from './tab-strip-model.js'

export interface TabGroupDescriptor {
  readonly id: string
  readonly label: string
  readonly itemKeys: ReadonlyArray<string>
}

export interface ResolvedTabDisplayGroup<G extends TabGroupDescriptor> {
  readonly group: G
  readonly items: TabStripItem[]
}

/** Order tabs with MRU keys surfaced first while preserving original relative order for remaining keys. */
export function orderTabsByMru(
  items: ReadonlyArray<TabStripItem>,
  mruKeys?: ReadonlyArray<string>,
): TabStripItem[] {
  if (mruKeys === undefined || mruKeys.length === 0) return [...items]
  const rank = new Map<string, number>()
  for (let i = 0; i < mruKeys.length; i += 1) {
    const key = mruKeys[i]!
    if (!rank.has(key)) rank.set(key, i)
  }
  return [...items].sort((a, b) => {
    const ra = rank.get(a.key)
    const rb = rank.get(b.key)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return 0
  })
}

/** Partition `items` into semantic groups only when `items.length >= threshold` and >= 2 groups are non-empty. */
export function buildTabDisplayGroups<G extends TabGroupDescriptor>(
  items: ReadonlyArray<TabStripItem>,
  groups: ReadonlyArray<G> | undefined,
  threshold = 4,
): Array<ResolvedTabDisplayGroup<G>> {
  if (groups === undefined || groups.length < 2 || items.length < threshold) return []
  const byKey = new Map<string, TabStripItem>()
  for (const item of items) byKey.set(item.key, item)
  const resolved: Array<ResolvedTabDisplayGroup<G>> = []
  for (const group of groups) {
    const matched: TabStripItem[] = []
    for (const key of group.itemKeys) {
      const item = byKey.get(key)
      if (item !== undefined) matched.push(item)
    }
    if (matched.length > 0) resolved.push({ group, items: matched })
  }
  return resolved.length >= 2 ? resolved : []
}
```
2. Create `packages/ui/src/primitives/TabIndicatorSlot.tsx`（仅使用既有 `<StatusLight>` 与 `TabStrip.css` 已定义类名，100% 通过 `ui-styles-boundary.test.ts` CSS 闭合检查且满足 Fast Refresh）：
```tsx
import type { ReactNode } from 'react'
import { StatusLight } from './StatusLight.js'
import type { StatusLightTone } from './status-light-model.js'

export interface TabIndicatorSlotProps {
  readonly statusTone?: StatusLightTone
  readonly statusLabel?: string
  readonly dirty?: boolean
  readonly dirtyClassName: string
}

/** Single-dot right-edge tab status indicator (`statusTone` takes precedence over `dirty`; never renders two dots). */
export function TabIndicatorSlot({
  statusTone,
  statusLabel,
  dirty,
  dirtyClassName,
}: TabIndicatorSlotProps): ReactNode {
  if (statusTone !== undefined) {
    return statusLabel !== undefined && statusLabel.trim() !== '' ? (
      <StatusLight tone={statusTone} label={statusLabel} />
    ) : (
      <StatusLight tone={statusTone} decorative />
    )
  }
  if (dirty === true) {
    return <span className={dirtyClassName} aria-hidden="true" />
  }
  return null
}
```
3. 合并 19 个碎片原语/纯辅助文件为 5 个高内聚模块（完整保留原有每个组件与辅助函数的导出签名、ARIA 属性与 DOM className；**严格遵守 Fast Refresh：4 个 `.tsx` 文件只导出 PascalCase 组件与 TS 类型，所有 Context/Hook/纯函数均放入 `primitive-helpers.ts`**）：
   - `InlineTags.tsx` ← 合并 `Badge.tsx` + `MonoId.tsx` + `ModelBadge.tsx` + `Kbd.tsx`
   - `FeedbackPrimitives.tsx` ← 合并 `EmptyState.tsx` + `LoadingState.tsx` + `ViewBoundary.tsx`
   - `LayoutPrimitives.tsx` ← 合并 `Stack.tsx` + `BatchBar.tsx` + `MasterDetail.tsx`
   - `ToggleControls.tsx` ← 合并 `Switch.tsx` + `Checkbox.tsx`（调用 `./primitive-helpers.js` 中的 `useToggleControl`）
   - `primitive-helpers.ts` ← 合并 `overlay-stack.ts` + `dialog-focus-return.ts` + `interactive-surface.ts` + `screen-toolbar-context.ts` + `tabs-model.ts` + `select-model.ts` + `toggle-control.ts`
   - 同步更新内部消费方导入：`packages/ui/src/primitives.tsx`、`Tooltip.tsx`、`Popover.tsx`、`ModalDialog.tsx`、`Select.tsx`、`Dialog.tsx`、`AlertDialog.tsx`、`DropdownMenu.tsx`、`SearchBox.tsx`、`List.tsx`、`Card.tsx`、`Tabs.tsx`、`CodeLanguagePicker.tsx`、`TemplateSlotInserter.tsx`（**严禁删除** `DetailDrawer.tsx` 的 `primary-drawer-id` 与 `Select.tsx` 的 `helmx-select-multi` 语义类）。
4. 合并 6 个 ≤ 55L 碎片 CSS 文件（`Callout.css` 迁入 `Feedback.css`；`MonoId.css`、`BatchBar.css`、`Kbd.css`、`Stack.css`、`MasterDetail.css` 迁入 `Screen.css`），同步从 `packages/ui/src/styles.css` 移除这 6 条 `@import`（剩余 27 个 CSS 分片 ≥ 20，且绝不触碰 `TimelineRow.css` / `ExecutionCard.css` / `Button.css` / `Badge.css` / `tokens.css` / `base.css`）。

- [ ] **Step 6: 数据驱动收薄 `MarkdownEditor` 与 `TabStrip`/`TabSwitcherDialog`**

1. Create `packages/ui/src/primitives/markdown-editor/config.ts`：
   - 合并 `markdown-editor/{copy,code-languages,presets}.ts`，并新增声明式工具栏项配置表 `MARKDOWN_TOOLBAR_ITEMS`（将 `MarkdownEditor.tsx` 中 14 组重复的 `<IconButton>` + `aria-pressed` + `onMouseDown(preventDefault)` + `disabled` + `tooltip` JSX 块折叠为单一数组映射渲染，消减 ~420L 重复 JSX）。
   - 保持 100% 既有 `MarkdownEditorHandle` 方法（`focus`/`getCursorContext`/`replaceBeforeCursor`/`insertText`/`replaceAllPlainText`/`applyMarkdownEdit`/`setCodeBlockLanguage`/`getActiveState`/`getMode`/`setMode`/`getMarkdown`）、`promptSafe`、`hardBreakStyle`、`TemplateSlotInserter` 与 `CodeLanguagePicker` 交互行为不变。
2. 在 `packages/ui/src/primitives/markdown-editor/runtime.ts` 中：
   - 用表驱动 `MARK_COMMAND_SPEC`（`bold`/`italic`/`strike`/`inlineCode`）与 `LIST_WRAP_COMMAND_SPEC`（`bulletList`/`orderedList`/`taskList`/`blockquote`）替换手写重复的 ProseMirror 命令包装与 active-state 检测分支（保留 `inspectRoundTripMarkdownForTest`、`roundTripMarkdownForTest`、`EMPTY_ACTIVE_STATE`、`EMPTY_CURSOR_CONTEXT` 导出签名）。
3. 在 `packages/ui/src/primitives/TabStrip.tsx` 与 `TabSwitcherDialog.tsx` 中消费 `tab-group-model.ts` 与 `<TabIndicatorSlot />`，收薄重复的分组排序与状态点渲染逻辑；同步合并 `MarkdownEditor.css`、`TabStrip.css`、`TabSwitcherDialog.css` 中被 `Utilities.css` 覆盖的重复 flex/truncation 声明（确保所有 `:hover` 仍位于 `@media (hover: hover)` 内）。
4. 更新 `packages/ui/src/index.ts` 与 `packages/ui/test/*.test.*` 中指向已合并源文件的相对路径导入（`packages/ui/src/index.ts` 对外导出符号清单与类型签名零变化）。

- [ ] **Step 7: 重建 CLI 离线 SDK 类型快照并运行 `@helmx/ui` 全量测试、边界锁与卫生检查**

（注：`packages/cli/scripts/generate-sdk-types.mjs` 会对 `packages/ui/src` 全量 `.ts/.tsx` 计算 SHA-256 指纹并产出离线 `.d.ts` 快照，故合并/重命名 `ui/src` 文件后必须先执行 `pnpm --filter @helmx/cli build` 刷新快照再跑 `cli-plugin-sdk-types.test.ts`。）

Run:
```bash
pnpm --filter @helmx/ui typecheck && pnpm --filter @helmx/cli build && node scripts/run-tests.mjs packages/ui/test/utilities-and-consolidation.test.tsx packages/ui/test/ui-styles-boundary.test.ts packages/ui/test/primitives.test.ts packages/ui/test/markdown-editor.test.tsx packages/ui/test/tab-strip.test.tsx packages/ui/test/tab-switcher.test.tsx packages/cli/test/scripts/cli-plugin-sdk-types.test.ts && pnpm check:hygiene
```
Expected: 全部测试 PASS，`ui-styles-boundary.test.ts`、`cli-plugin-sdk-types.test.ts` 与 `check:hygiene` 0 违规。

- [ ] **Step 8: 提交 Task 1**

```bash
git add packages/ui/
git commit -m "refactor(ui): 扩充 Utilities.css、合并原语碎片并瘦身 MarkdownEditor 与 TabStrip"
```

---

### Task 2: 用 SP-2 `createCoreRpcClient` 全面重写 932L `packages/web/src/lib/api.ts`

**Files:**
- Modify: `packages/web/src/lib/api.ts`（932L → ~655L，净减 ~280L；保留全部 8 组对外 API 门面与 `normalizeModelCatalogInfo` 零破坏调用侧）
- Modify: `packages/web/test/conversation.test.ts`（L813-815 `fork(7)` 无参 `bodyMode: 'optional'` 对齐为 `undefined`；L984-1018 对齐 `all=true`/`topLevelOnly=true` 与无参 `refreshModels()` `undefined` body，保留 L1017 `force: false` 断言）
- Modify: `packages/web/test/plugin-disable-api.test.ts:54-65`（对齐 `CORE_HTTP_ROUTES['plugins.disable']` `queryParams: ['force']` 单真源契约：`/api/plugins/builtin%3Aherdr/disable?force=true` 且 `body === undefined`）
- Modify: `packages/web/test/compaction-ui.test.tsx:379-381`（对齐 `CORE_HTTP_ROUTES['conversations.compact']` `bodyMode: 'optional'` 空指令 `body === undefined`）

**Interfaces:**
- Consumes: `createCoreRpcClient`, `CoreRpcError`, `type CoreHttpRouteMethod`, `type CoreRpcClient` from `@helmx/protocol/browser`
- Produces (100% 保持既有导出名与调用签名零破坏):
  - `export const ApiClientError = CoreRpcError; export type ApiClientError = CoreRpcError`
  - `export { getAuthTokenEpoch, captureAuthTokenSnapshot, isCurrentAuthSnapshot, getStoredToken, setStoredToken, notifyUnauthorizedResponse, preloadAuthStatus }`
  - `export const coreRpc: CoreRpcClient`
  - `export async function apiRequest<T>(method: CoreHttpRouteMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T>`
  - `export const authApi`, `conversationsApi`, `artifactsApi`, `nodesApi`, `asksApi`, `assetsApi`, `pluginsApi`, `omniboxApi`
  - `export { normalizeModelCatalogInfo, type ModelDescriptor, type ModelCatalogDefaults, type ModelCatalogInfo, type SubmitInputPayload, type ConversationListFilter, type PluginConfigResponse, type OmniboxSearchOptions, type OmniboxSuggestOptions, type AuthTokenSnapshot }`

- [ ] **Step 1: 对齐 3 处旧手工 fetch 线格式断言至 `CORE_HTTP_ROUTES` 单真源契约（并核验失败）**

1. 在 `packages/web/test/conversation.test.ts`：
   - 第 814 行无参 `await conversationsApi.fork(7)`（`bodyMode: 'optional'`）更新为 `assert.equal(captured[3]!.body, undefined)`；
   - 第 984-1018 行更新为 `createCoreRpcClient` 规范线格式（`hub-http` `route-context.ts:41` 与 `core-operation-router.ts:440` 原生接受 `'true'`/`'false'` 与可选空体；完整保留第 1016-1017 行 `force: false` 用例）：
```ts
test('Web API 契约平权：conversationsApi.list(ownedBy/all/parent) / assetsApi.refreshModels(force)', async (t) => {
  const captured = stubFetchOnce(t, () => [])

  await conversationsApi.list({ profileId: 'assistant', status: 'working', ownedBy: 'helmx', all: true })
  assert.equal(captured[0]!.path, '/api/conversations?profileId=assistant&status=working&ownedBy=helmx&all=true')
  await conversationsApi.list({ parent: 7, tag: 'review', ownedBy: 'human' })
  assert.equal(captured[1]!.path, '/api/conversations?tag=review&ownedBy=human&parent=7')
  await conversationsApi.list({ all: false })
  assert.equal(captured[2]!.path, '/api/conversations?all=false')
  await conversationsApi.list()
  assert.equal(captured[3]!.path, '/api/conversations')
  await conversationsApi.list({ topLevelOnly: true })
  assert.equal(captured[4]!.path, '/api/conversations?topLevelOnly=true')
  await conversationsApi.list({ topLevelOnly: false })
  assert.equal(captured[5]!.path, '/api/conversations?topLevelOnly=false')

  await conversationsApi.submitInput(7, { text: '询问策略', whenPendingAsk: 'reject' })
  assert.equal(captured[6]!.path, '/api/conversations/7/input')
  assert.deepEqual(captured[6]!.body, { text: '询问策略', whenPendingAsk: 'reject' })

  await assetsApi.refreshModels()
  assert.equal(captured[7]!.path, '/api/models/refresh')
  assert.equal(captured[7]!.body, undefined)
  await assetsApi.refreshModels(['magpie'])
  assert.deepEqual(captured[8]!.body, { providers: ['magpie'] })
  await assetsApi.refreshModels(undefined, { force: true })
  assert.deepEqual(captured[9]!.body, { force: true })
  await assetsApi.refreshModels(['magpie', 'openrouter'], { force: true })
  assert.deepEqual(captured[10]!.body, { providers: ['magpie', 'openrouter'], force: true })
  await assetsApi.refreshModels(['magpie'], { force: false })
  assert.deepEqual(captured[11]!.body, { providers: ['magpie'], force: false })
})
```
2. 在 `packages/web/test/plugin-disable-api.test.ts` 第 54-65 行（对齐 `CORE_HTTP_ROUTES['plugins.disable']` 的 `queryParams: ['force']` + `bodyMode: 'optional'`，`packages/hub-http/src/plugin-routes.ts:161` 原生从 `query` 读取 `force`）：
```ts
test('pluginsApi.disable：force === true 时经 CORE_HTTP_ROUTES queryParams 携带 ?force=true', async () => {
  const { requests, restore } = installFetchCapture()
  try {
    await pluginsApi.disable('builtin:herdr', { force: true })
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.path, '/api/plugins/builtin%3Aherdr/disable?force=true')
    assert.equal(requests[0]?.method, 'POST')
    assert.equal(requests[0]?.body, undefined)
  } finally {
    restore()
  }
})
```
3. 在 `packages/web/test/compaction-ui.test.tsx` 第 380 行（空指令 `/compact   ` 对应 `CORE_HTTP_ROUTES['conversations.compact']` 的 `bodyMode: 'optional'`）：将 `assert.deepEqual(captured[1]!.body, {})` 更新为 `assert.equal(captured[1]!.body, undefined)`。

Run:
```bash
node scripts/run-tests.mjs packages/web/test/conversation.test.ts packages/web/test/plugin-disable-api.test.ts packages/web/test/compaction-ui.test.tsx
```
Expected: FAIL（旧 `api.ts` 尚未切换至 `createCoreRpcClient`）。

- [ ] **Step 2: 用 `createCoreRpcClient` 完整重写 `packages/web/src/lib/api.ts`**

Overwrite `packages/web/src/lib/api.ts`:
```ts
import {
  CoreRpcError,
  createCoreRpcClient,
  type ActionManifest,
  type ArtifactMetadata,
  type AskAnswers,
  type AuthStatus,
  type ContextReference,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationInit,
  type ConversationInputResult,
  type ConversationOwnership,
  type ConversationPatch,
  type ConversationStatus,
  type CoreHttpRouteMethod,
  type CoreRpcInput,
  type HelmxLocale,
  type HostModelEntry,
  type InputOrigin,
  type ModelCatalogEntry,
  type ModelTierCatalogEntry,
  type NodeAutoUpgradeStatus,
  type OmniboxSurfaceContext,
  type OmniboxSurfaceKind,
  type PluginConfigFieldSchema,
  type PluginConfigFieldSource,
  type PluginSummary,
  type Profile,
  type PromptModelScope,
  type PromptTemplate,
  type ProviderConfig,
  type PublicPluginDoc,
  type PublicPluginSessionDoc,
  type SetModelFilterBody,
  type WhenBusy,
  type WhenPendingAsk,
} from '@helmx/protocol/browser'
import { readStorageItem, setOrRemoveStorageItem } from './storage.js'

export const ApiClientError = CoreRpcError
export type ApiClientError = CoreRpcError

export interface SubmitInputPayload {
  text: string
  origin?: InputOrigin
  whenBusy?: WhenBusy
  whenPendingAsk?: WhenPendingAsk
  meta?: Record<string, unknown>
  attachments?: string[]
  references?: ContextReference[]
  replaceFromEntryId?: number
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

const TOKEN_STORAGE_KEY = 'helmx:token'
let memoryToken: string | null | undefined
let authTokenEpoch = 0

export interface AuthTokenSnapshot {
  token: string | null
  epoch: number
}

export function getAuthTokenEpoch(): number {
  return authTokenEpoch
}

export function captureAuthTokenSnapshot(): AuthTokenSnapshot {
  return { token: getStoredToken(), epoch: authTokenEpoch }
}

export function isCurrentAuthSnapshot(snapshot: AuthTokenSnapshot): boolean {
  return getStoredToken() === snapshot.token && authTokenEpoch === snapshot.epoch
}

export function getStoredToken(): string | null {
  if (memoryToken !== undefined) return memoryToken
  return readStorageItem(TOKEN_STORAGE_KEY)
}

export function setStoredToken(token: string | null): void {
  memoryToken = token || null
  authTokenEpoch += 1
  setOrRemoveStorageItem(TOKEN_STORAGE_KEY, memoryToken)
}

/** Notify the host auth listener on 401 responses from non-auth endpoints so logout/cleanup runs uniformly. */
export function notifyUnauthorizedResponse(
  res: Pick<Response, 'status'>,
  path?: string,
  expectedAuth?: AuthTokenSnapshot,
): void {
  if (res.status !== 401) return
  if (expectedAuth !== undefined && !isCurrentAuthSnapshot(expectedAuth)) return
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    (path === undefined || !path.startsWith('/api/auth/'))
  ) {
    window.dispatchEvent(new Event('helmx:unauthorized'))
  }
}

export const coreRpc = createCoreRpcClient<AuthTokenSnapshot>({
  captureAuthSnapshot: captureAuthTokenSnapshot,
  onUnauthorized: (res, path, snapshot) => notifyUnauthorizedResponse(res, path, snapshot),
})

export async function apiRequest<T>(
  method: CoreHttpRouteMethod,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return coreRpc.request<T>(method, path, body, signal !== undefined ? { signal } : undefined)
}

function parsePositiveSafeIntParam(fieldName: string, rawInput: string | number): number {
  const raw = String(rawInput)
  const numeric = typeof rawInput === 'number' ? rawInput : /^[0-9]+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isInteger(numeric) || !Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new CoreRpcError(
      'validation_error',
      `${fieldName} must be a safe positive integer (got ${String(rawInput)})`,
      400,
      { [fieldName]: rawInput },
    )
  }
  return numeric
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  } finally {
    const timer = setTimeout(() => URL.revokeObjectURL(url), 5_000)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

let preloadedAuthStatus: Promise<AuthStatus> | null = null

export function preloadAuthStatus(): void {
  if (preloadedAuthStatus !== null || typeof fetch !== 'function') return
  const pending = coreRpc.call('auth.status')
  pending.catch(() => {})
  preloadedAuthStatus = pending
}

export const authApi = {
  status: (opts?: { signal?: AbortSignal }) => {
    if (preloadedAuthStatus !== null) {
      const pending = preloadedAuthStatus
      preloadedAuthStatus = null
      return pending
    }
    return coreRpc.call('auth.status', undefined, opts)
  },
  setup: (password: string) => coreRpc.call('auth.setup', { password }),
  login: (password: string) => coreRpc.call('auth.login', { password }),
}

// ---------------------------------------------------------------------------
// Conversations & Artifacts
// ---------------------------------------------------------------------------

export interface ConversationListFilter {
  profileId?: string
  tag?: string
  status?: ConversationStatus
  ownedBy?: ConversationOwnership
  topLevelOnly?: boolean
  all?: boolean
  parent?: number
}

export const conversationsApi = {
  list(filter?: ConversationListFilter, opts?: { signal?: AbortSignal }) {
    return coreRpc.call(
      'conversations.list',
      {
        ...(filter?.profileId ? { profileId: filter.profileId } : {}),
        ...(filter?.tag ? { tag: filter.tag } : {}),
        ...(filter?.status ? { status: filter.status } : {}),
        ...(filter?.ownedBy !== undefined ? { ownedBy: filter.ownedBy } : {}),
        ...(filter?.topLevelOnly !== undefined ? { topLevelOnly: filter.topLevelOnly } : {}),
        ...(filter?.all !== undefined ? { all: filter.all } : {}),
        ...(filter?.parent !== undefined ? { parentConversationId: filter.parent } : {}),
      },
      opts,
    )
  },
  getDetail(
    id: number,
    opts?: { limit?: number; turns?: number; cursor?: string; signal?: AbortSignal },
  ): Promise<ConversationDetail> {
    return coreRpc.call(
      'conversations.get',
      {
        conversationId: id,
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.turns !== undefined ? { turns: opts.turns } : {}),
        ...(opts?.cursor ? { cursor: opts.cursor } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    )
  },
  getEntry(id: number, entryId: string | number, opts?: { signal?: AbortSignal }): Promise<ConversationEntry> {
    return coreRpc.call(
      'conversations.entry',
      { conversationId: id, entryId: parsePositiveSafeIntParam('entryId', entryId) },
      opts,
    )
  },
  create: (init?: ConversationInit) => coreRpc.call('conversations.create', init ?? {}),
  patch: (id: number, patch: ConversationPatch & { expectedStateSeq?: number }) =>
    coreRpc.call('conversations.update', { conversationId: id, ...patch }),
  remove: (id: number) => coreRpc.call('conversations.delete', { conversationId: id }),
  bulkRemove: (ids: readonly number[]) => coreRpc.call('conversations.bulk_delete', { ids: [...ids] }),
  submitInput(
    id: number,
    input: SubmitInputPayload,
    opts?: { wait?: boolean },
  ): Promise<{ submissionId: string } | ConversationInputResult> {
    return coreRpc.call('conversations.send', {
      conversationId: id,
      ...(opts?.wait ? { wait: true } : {}),
      ...input,
    } as Parameters<typeof coreRpc.call<'conversations.send'>>[1]) as Promise<
      { submissionId: string } | ConversationInputResult
    >
  },
  continue(
    id: number,
    opts?: { wait?: boolean },
  ): Promise<{ submissionId: string } | ConversationInputResult> {
    return coreRpc.call('conversations.continue', {
      conversationId: id,
      ...(opts?.wait ? { wait: true } : {}),
    }) as Promise<{ submissionId: string } | ConversationInputResult>
  },
  abort: (id: number) => coreRpc.call('conversations.abort', { conversationId: id }),
  reset: (id: number, handoff?: string) =>
    coreRpc.call('conversations.reset', {
      conversationId: id,
      ...(handoff !== undefined && handoff.trim() !== '' ? { handoff } : {}),
    }),
  compact: (id: number, instructions?: string) =>
    coreRpc.call('conversations.compact', {
      conversationId: id,
      ...(instructions !== undefined && instructions.trim() !== '' ? { instructions } : {}),
    }),
  fork(id: number, entryId?: string | number, title?: string) {
    return coreRpc.call('conversations.fork', {
      conversationId: id,
      ...(title !== undefined && title.trim() !== '' ? { title } : {}),
      ...(entryId !== undefined ? { entryId: parsePositiveSafeIntParam('entryId', entryId) } : {}),
    })
  },
  withdraw: (id: number, submissionId: string | number) =>
    coreRpc.call('conversations.withdraw', {
      conversationId: id,
      submissionId: parsePositiveSafeIntParam('submissionId', submissionId),
    }),
  promote: (id: number, submissionId: string | number) =>
    coreRpc.call('conversations.promote', {
      conversationId: id,
      submissionId: parsePositiveSafeIntParam('submissionId', submissionId),
    }),
  listArtifacts: (id: number, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('conversations.artifacts_list', { conversationId: id }, opts),
  async uploadArtifact(id: number, file: File): Promise<ArtifactMetadata> {
    const res = await coreRpc.requestRaw('POST', `/api/conversations/${id}/artifacts`, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Artifact-Filename': encodeURIComponent(file.name || 'attachment.bin'),
        ...(file.type ? { 'X-Artifact-Mime-Type': file.type } : {}),
      },
      body: await file.arrayBuffer(),
    })
    return (await res.json()) as ArtifactMetadata
  },
  async fetchWorkspaceFileBlob(
    conversationId: number,
    path: string,
    inline = true,
    signal?: AbortSignal,
  ): Promise<Blob> {
    const res = await coreRpc.requestRaw(
      'GET',
      `/api/conversations/${conversationId}/files/content?path=${encodeURIComponent(path)}${inline ? '&inline=1' : ''}`,
      signal !== undefined ? { signal } : undefined,
    )
    return await res.blob()
  },
  async downloadWorkspaceFileToBrowser(conversationId: number, path: string, filename: string): Promise<void> {
    triggerBlobDownload(await this.fetchWorkspaceFileBlob(conversationId, path, false), filename)
  },
}

export const artifactsApi = {
  async fetchBlob(artifactId: string, inline = true, signal?: AbortSignal): Promise<Blob> {
    const res = await coreRpc.requestRaw(
      'GET',
      `/api/artifacts/${encodeURIComponent(artifactId)}/content${inline ? '?inline=1' : ''}`,
      signal !== undefined ? { signal } : undefined,
    )
    return await res.blob()
  },
  async downloadToBrowser(artifactId: string, filename: string): Promise<void> {
    triggerBlobDownload(await this.fetchBlob(artifactId, false), filename)
  },
}

// ---------------------------------------------------------------------------
// Nodes & Asks
// ---------------------------------------------------------------------------

export const nodesApi = {
  list: (opts?: { signal?: AbortSignal }) => coreRpc.call('nodes.list', undefined, opts),
  issueToken: (nodeId: string, hubUrl?: string) =>
    coreRpc.call('nodes.issue', hubUrl !== undefined ? { nodeId, hubUrl } : { nodeId }),
  remove: (nodeId: string) => coreRpc.call('nodes.remove', { id: nodeId }),
  checkUpgrade: (nodeId: string, registryUrl?: string) =>
    coreRpc.call('nodes.upgrade_check', { id: nodeId, ...(registryUrl ? { registryUrl } : {}) }),
  retryAutoUpgrade: (nodeId: string) =>
    coreRpc.call('nodes.auto_upgrade_retry', { id: nodeId }) as unknown as Promise<{
      ok: boolean
      autoUpgrade: NodeAutoUpgradeStatus
    }>,
  listDirs: (nodeId: string, opts?: { path?: string; includeFiles?: boolean; signal?: AbortSignal }) =>
    coreRpc.call(
      'nodes.dirs',
      {
        id: nodeId,
        ...(opts?.path !== undefined && opts.path.trim() !== '' ? { path: opts.path.trim() } : {}),
        ...(opts?.includeFiles === true ? { includeFiles: true } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
}

export const asksApi = {
  answer: (askId: string, answers: AskAnswers, expectedStateSeq?: number) =>
    coreRpc.call('asks.answer', {
      id: askId,
      answers,
      ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}),
    }),
  cancel: (askId: string) => coreRpc.call('asks.cancel', { id: askId }),
}

// ---------------------------------------------------------------------------
// Profiles / Providers / Credentials / Models / Skills
// ---------------------------------------------------------------------------

export type ModelDescriptor = HostModelEntry

export interface ModelCatalogDefaults {
  defaultModel?: string
  defaultThinkingLevel?: string
  modelThinkingLevels?: Record<string, string>
  defaultCompactionModel?: string
  defaultCompactionThinkingLevel?: string
  modelTiers?: ModelTierCatalogEntry[]
}

export interface ModelCatalogInfo extends ModelCatalogDefaults {
  models: ModelDescriptor[]
}

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

export function normalizeModelCatalogInfo(raw: unknown): ModelCatalogInfo {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray((raw as { models?: unknown }).models)) {
    throw new Error('Invalid model catalog format')
  }
  const body = raw as Record<string, unknown> & { models: unknown[] }
  const modelThinkingLevels: Record<string, string> = {}
  if (body.modelThinkingLevels && typeof body.modelThinkingLevels === 'object' && !Array.isArray(body.modelThinkingLevels)) {
    for (const [key, level] of Object.entries(body.modelThinkingLevels as Record<string, unknown>)) {
      if (typeof level === 'string' && level !== '') modelThinkingLevels[key] = level
    }
  }
  const levelsRaw =
    body.thinkingLevels && typeof body.thinkingLevels === 'object' && !Array.isArray(body.thinkingLevels)
      ? (body.thinkingLevels as Record<string, unknown>)
      : {}
  const models = body.models.map((item): ModelDescriptor => {
    if (item === null || typeof item !== 'object') throw new Error('Invalid model catalog entry format')
    const entry = item as Partial<ModelCatalogEntry>
    if (typeof entry.provider !== 'string' || typeof entry.modelId !== 'string' || typeof entry.available !== 'boolean') {
      throw new Error('Invalid model catalog entry format')
    }
    if (
      entry.contextWindow !== undefined &&
      (typeof entry.contextWindow !== 'number' || !Number.isFinite(entry.contextWindow) || entry.contextWindow <= 0)
    ) {
      throw new Error('Invalid model catalog entry format')
    }
    const id = `${entry.provider}/${entry.modelId}`
    const levels = levelsRaw[id]
    return {
      id,
      provider: entry.provider,
      modelId: entry.modelId,
      available: entry.available,
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      thinkingLevels:
        Array.isArray(levels) && levels.every((l) => typeof l === 'string') && levels.length > 0
          ? (levels as string[])
          : ['off'],
    }
  })
  const modelTiers: ModelTierCatalogEntry[] = []
  if (Array.isArray(body.modelTiers)) {
    for (const item of body.modelTiers) {
      if (item === null || typeof item !== 'object') throw new Error('Invalid model tier entry format')
      const entry = item as Partial<ModelTierCatalogEntry>
      if (!nonEmptyStr(entry.id) || !nonEmptyStr(entry.model) || typeof entry.available !== 'boolean') {
        throw new Error('Invalid model tier entry format')
      }
      modelTiers.push({
        id: entry.id!,
        model: entry.model!,
        available: entry.available,
        ...(entry.disabled === true ? { disabled: true } : {}),
        ...(nonEmptyStr(entry.thinkingLevel) ? { thinkingLevel: entry.thinkingLevel } : {}),
        ...(nonEmptyStr(entry.description) ? { description: entry.description } : {}),
        ...(Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.every((l) => typeof l === 'string')
          ? { thinkingLevels: entry.thinkingLevels }
          : {}),
      })
    }
  }
  const defaultModel = nonEmptyStr(body.defaultModel)
  const defaultThinkingLevel = nonEmptyStr(body.defaultThinkingLevel)
  const defaultCompactionModel = nonEmptyStr(body.defaultCompactionModel)
  const defaultCompactionThinkingLevel = nonEmptyStr(body.defaultCompactionThinkingLevel)
  return {
    models,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
    ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels } : {}),
    ...(defaultCompactionModel !== undefined ? { defaultCompactionModel } : {}),
    ...(defaultCompactionThinkingLevel !== undefined ? { defaultCompactionThinkingLevel } : {}),
    ...(modelTiers.length > 0 ? { modelTiers } : {}),
  }
}

export const assetsApi = {
  listProfiles: (opts?: { signal?: AbortSignal }) => coreRpc.call('profiles.list', undefined, opts),
  getProfile: (id: string, opts?: { signal?: AbortSignal }) => coreRpc.call('profiles.get', { id }, opts),
  createProfile: (profile: Profile) =>
    coreRpc.call('profiles.create', profile as CoreRpcInput<'profiles.create'>),
  updateProfile: (id: string, profile: Omit<Profile, 'id'> & { id?: string }) =>
    coreRpc.call('profiles.update', { profileId: id, ...profile } as CoreRpcInput<'profiles.update'>),
  deleteProfile: (id: string) => coreRpc.call('profiles.delete', { id }),

  listTemplates: (opts?: { signal?: AbortSignal }) => coreRpc.call('templates.list', undefined, opts),
  saveTemplate: (id: string, template: Omit<PromptTemplate, 'id'> & { id?: string }) =>
    coreRpc.call('templates.save', { ...template, id } as CoreRpcInput<'templates.save'>),
  deleteTemplate: (id: string) => coreRpc.call('templates.delete', { id }),

  listProviders: (opts?: { signal?: AbortSignal }) => coreRpc.call('providers.list', undefined, opts),
  saveProviders: (providers: ProviderConfig[]) => coreRpc.call('providers.set', { providers }),

  listCredentials: (opts?: { signal?: AbortSignal }) => coreRpc.call('credentials.list', undefined, opts),
  setCredential: (id: string, value: string) => coreRpc.call('credentials.set', { id, value }),
  deleteCredential: (id: string) => coreRpc.call('credentials.delete', { id }),

  listModels: async (opts?: { signal?: AbortSignal }) =>
    normalizeModelCatalogInfo(await coreRpc.call('models.list', undefined, opts)),
  setDefaultModel: (
    model?: string,
    thinkingLevel?: string,
    compactionModel?: string,
    compactionThinkingLevel?: string,
    modelThinking?: { model: string; level: string },
    modelThinkingLevels?: Record<string, string>,
  ) =>
    coreRpc.call('models.default', {
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(compactionModel !== undefined ? { compactionModel } : {}),
      ...(compactionThinkingLevel !== undefined ? { compactionThinkingLevel } : {}),
      ...(modelThinking !== undefined ? { modelThinking: modelThinking.model, modelThinkingLevel: modelThinking.level } : {}),
      ...(modelThinkingLevels !== undefined ? { modelThinkingLevels } : {}),
    }) as Promise<{
      ok: boolean
      defaultModel: string
      defaultThinkingLevel: string
      modelThinkingLevels: Record<string, string>
      defaultCompactionModel?: string
      defaultCompactionThinkingLevel?: string
    }>,
  listModelProviders: (opts?: { signal?: AbortSignal }) => coreRpc.call('models.providers', undefined, opts),
  refreshModels: (providers?: string[], opts?: { force?: boolean }) =>
    coreRpc.call('models.refresh', {
      ...(providers && providers.length > 0 ? { providers } : {}),
      ...(opts?.force !== undefined ? { force: opts.force } : {}),
    }),
  setModelFilter: async (body: SetModelFilterBody): Promise<{ ok: boolean; catalog: ModelCatalogInfo }> => {
    const res = (await coreRpc.call('models.filter', body)) as { ok: boolean; catalog: unknown }
    if (res === null || typeof res !== 'object' || Array.isArray(res) || typeof res.ok !== 'boolean') {
      throw new Error('Invalid model filter response')
    }
    return { ok: res.ok, catalog: normalizeModelCatalogInfo(res.catalog) }
  },

  listSkills: (opts?: { signal?: AbortSignal }) => coreRpc.call('skills.list', undefined, opts),
  listSkillKits: (scope?: { nodeId?: string; cwd?: string }, opts?: { signal?: AbortSignal }) =>
    coreRpc.call(
      'skills.kits_status',
      {
        ...(nonEmptyStr(scope?.nodeId) ? { nodeId: scope!.nodeId } : {}),
        ...(nonEmptyStr(scope?.cwd) ? { cwd: scope!.cwd } : {}),
      },
      opts,
    ) as Promise<unknown>,
  getScopedSkillCatalog: (scope: { nodeId: string; cwd?: string }, opts?: { signal?: AbortSignal }) =>
    coreRpc.call(
      'skills.catalog',
      { nodeId: scope.nodeId, ...(nonEmptyStr(scope.cwd) ? { cwd: scope.cwd } : {}) },
      opts,
    ),
  readSkill: (id: string, path?: string, opts?: { nodeId?: string; cwd?: string; signal?: AbortSignal }) =>
    coreRpc.call(
      'skills.read',
      {
        id,
        ...(nonEmptyStr(path) ? { path } : {}),
        ...(nonEmptyStr(opts?.nodeId) ? { nodeId: opts!.nodeId } : {}),
        ...(nonEmptyStr(opts?.cwd) ? { cwd: opts!.cwd } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
}

// ---------------------------------------------------------------------------
// Plugins / Actions / Public Docs / Omnibox
// ---------------------------------------------------------------------------

export interface PluginConfigResponse {
  values: Record<string, unknown>
  schema: Record<string, PluginConfigFieldSchema>
  sources?: Record<string, PluginConfigFieldSource>
}

export const pluginsApi = {
  list: (opts?: { signal?: AbortSignal }) => coreRpc.call('plugins.list', undefined, opts),
  enable: (id: string) => coreRpc.call('plugins.enable', { id }),
  disable: (id: string, opts?: { force?: boolean }) =>
    coreRpc.call('plugins.disable', { id, ...(opts?.force === true ? { force: true } : {}) }),
  getConfig: (id: string, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('plugins.config_get', { id }, opts) as Promise<PluginConfigResponse>,
  setConfig: (id: string, values: Record<string, unknown>) =>
    coreRpc.call('plugins.config_set', { id, values: values as CoreRpcInput<'plugins.config_set'>['values'] }),
  install: (source: string, enable?: boolean) =>
    coreRpc.call('plugins.install', { source, ...(enable ? { enable: true } : {}) }),
  update: (id: string, opts?: { source?: string }) =>
    coreRpc.call('plugins.update', { id, ...(opts?.source !== undefined ? { source: opts.source } : {}) }),
  remove: (id: string) => coreRpc.call('plugins.remove', { id }),
  getPublicDoc: (pluginId: string, name: string, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('plugins.doc', { pluginId, name }, opts) as Promise<PublicPluginDoc>,
  getPublicSessionDoc: (pluginId: string, name: string, conversationId: number, opts?: { signal?: AbortSignal }) =>
    coreRpc.call('plugins.doc', { pluginId, name, conversationId }, opts) as Promise<PublicPluginSessionDoc>,
  listActions: (opts?: { signal?: AbortSignal }) =>
    coreRpc.request<ActionManifest[]>('GET', '/api/actions', undefined, opts),
  configCatalog: (opts?: { signal?: AbortSignal }) => coreRpc.call('plugins.config_catalog', undefined, opts),
  invokeAction: <T = unknown>(pluginId: string, actionId: string, input: unknown, conversationId?: number) =>
    coreRpc.invokeAction<T>(pluginId, actionId, input, conversationId),
}

export interface OmniboxSearchOptions {
  limit?: number
  locale?: HelmxLocale
  conversationId?: number
  surface?: OmniboxSurfaceKind | OmniboxSurfaceContext
  pluginId?: string
  screenId?: string
  profileId?: string
  entityId?: string
  surfaceParams?: Record<string, string> | string
  contextOnly?: boolean
  signal?: AbortSignal
}

export interface OmniboxSuggestOptions {
  limit?: number
  locale?: HelmxLocale
  conversationId?: number
  signal?: AbortSignal
}

function flattenOmniboxSurface(
  surface: OmniboxSurfaceKind | OmniboxSurfaceContext | undefined,
  overrides?: Pick<OmniboxSearchOptions, 'pluginId' | 'screenId' | 'profileId' | 'entityId' | 'surfaceParams'>,
) {
  const obj = typeof surface === 'object' ? surface : undefined
  const surfaceKind = typeof surface === 'string' ? surface : obj?.kind
  const pluginId = nonEmptyStr(overrides?.pluginId ?? obj?.pluginId)
  const screenId = nonEmptyStr(overrides?.screenId ?? obj?.screenId)
  const profileId = nonEmptyStr(overrides?.profileId ?? obj?.profileId)
  const entityId = nonEmptyStr(overrides?.entityId ?? obj?.entityId)
  const rawParams = overrides?.surfaceParams ?? obj?.params
  const serializedParams =
    typeof rawParams === 'string'
      ? rawParams.trim()
      : rawParams !== undefined && Object.keys(rawParams).length > 0
        ? JSON.stringify(rawParams)
        : ''
  return {
    ...(surfaceKind !== undefined ? { surface: surfaceKind } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(screenId !== undefined ? { screenId } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(entityId !== undefined ? { entityId } : {}),
    ...(serializedParams !== '' ? { surfaceParams: serializedParams } : {}),
  }
}

export const omniboxApi = {
  search: (q: string, opts?: OmniboxSearchOptions) => {
    const conversationId =
      opts?.conversationId ?? (typeof opts?.surface === 'object' ? opts.surface.conversationId : undefined)
    return coreRpc.call(
      'omnibox.search',
      {
        q,
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.locale !== undefined ? { locale: opts.locale } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...flattenOmniboxSurface(opts?.surface, opts),
        ...(opts?.contextOnly === true ? { contextOnly: true } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    )
  },
  suggest: (surface: OmniboxSurfaceContext, opts?: OmniboxSuggestOptions) => {
    const conversationId = opts?.conversationId ?? surface.conversationId
    return coreRpc.call(
      'omnibox.suggest',
      {
        ...flattenOmniboxSurface(surface),
        surface: surface.kind,
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.locale !== undefined ? { locale: opts.locale } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
      },
      opts?.signal ? { signal: opts.signal } : undefined,
    )
  },
}
```

- [ ] **Step 3: 运行 API 关联单测与类型检查**

Run:
```bash
pnpm --filter @helmx/web typecheck && node scripts/run-tests.mjs packages/web/test/conversation.test.ts packages/web/test/plugin-disable-api.test.ts packages/web/test/compaction-ui.test.tsx packages/web/test/omnibox-modal.test.tsx packages/web/test/tool-result-truncation-model.test.ts packages/web/test/node-center.test.ts
```
Expected: 全部 PASS，0 类型错误。

- [ ] **Step 4: 提交 Task 2**

```bash
git add packages/web/src/lib/api.ts packages/web/test/conversation.test.ts packages/web/test/plugin-disable-api.test.ts packages/web/test/compaction-ui.test.tsx
git commit -m "refactor(web): 以 createCoreRpcClient 全面替换 932L api.ts"
```

---

## Wave 2: 五条完全无交集并行轨道（Wave 1 合拢并 `pnpm build` 后并行派发）

### Task 3 (Track A): `@helmx/plugin-client` 选择器与表单去重瘦身

**Files:**
- Modify: `packages/plugin-client/src/ui/ModelPicker.tsx`（吸收 `model-picker/ModelPickerHeader.tsx`、`ModelPickerFooter.tsx`、`ModelPickerTrigger.tsx`、`ModelPickerRows.tsx`、`types.ts` 碎片为 `ModelPicker.tsx` + `model-picker-model.ts` 两文件架构，消除 ~650L 跨文件 props 转发与类型镜像）
- Modify: `packages/plugin-client/src/ui/model-picker-model.ts`（吸收 `model-picker/use-model-picker-state.ts` 中的纯筛选/分组/快捷键计算，组件仅留最小 React Hook 壳）
- Delete: `packages/plugin-client/src/ui/model-picker/{ModelPickerHeader,ModelPickerFooter,ModelPickerTrigger,ModelPickerRows}.tsx`、`packages/plugin-client/src/ui/model-picker/{use-model-picker-state,types}.ts`
- Modify: `packages/plugin-client/src/ui/DirectoryPickerModal.tsx`、`packages/plugin-client/src/ui/directory-picker-model.ts`、`packages/plugin-client/src/ui/DirectoryInput.tsx`
- Modify: `packages/plugin-client/src/ui/SchemaFieldControl.tsx`、`packages/plugin-client/src/ui/schema-field-model.ts`、`packages/plugin-client/src/ui/schema-form-model.ts`、`packages/plugin-client/src/ui/SchemaForm.tsx`
- Test: `packages/plugin-client/test/sdk-contract.test.ts`、`packages/plugin-client/test/model-picker.test.ts`、`packages/plugin-client/test/directory-picker.test.ts`、`packages/plugin-client/test/schema-field-control.test.ts`、`packages/plugin-client/test/schema-form.test.ts`

**Interfaces:**
- Consumes: `@helmx/ui`（含 Task 1 `Utilities.css` 类名与全部原语）、`@helmx/protocol/browser`
- Produces:
  - `packages/plugin-client/src/index.ts` 与 `packages/plugin-client/src/pure.ts` 导出集合 100% 保持不变（锁定 `PLUGIN_CLIENT_SHARED_EXPORTS` 与 `cli-plugin-sdk-types.test.ts`）
  - `packages/plugin-client/src/ui/directory-picker-model.ts` 导出统一路径探测状态机 `resolveInitialDirectoryProbe`（封装最多 4 级父目录 + node home 探测逻辑，消除 `DirectoryPickerModal.tsx` 内联异步分支）
  - `packages/plugin-client/src/ui/schema-field-model.ts` 导出泛型 `buildResourceSelectOptions<T>`（统一 `node`/`profile`/`enum` 选项构建与缺失当前值保底逻辑）

- [ ] **Step 1: 为 `resolveInitialDirectoryProbe` 与 `buildResourceSelectOptions` 编写失败单测**

在 `packages/plugin-client/test/directory-picker.test.ts` 与 `packages/plugin-client/test/schema-field-control.test.ts` 末尾分别追加：
```ts
// packages/plugin-client/test/directory-picker.test.ts
test('resolveInitialDirectoryProbe walks up at most 4 missing parents and falls back to node home honestly', async () => {
  const visited: Array<string | undefined> = []
  const result = await resolveInitialDirectoryProbe('/a/b/c/d/e/f', {
    isFileMode: false,
    list: async (path) => {
      visited.push(path)
      if (path === undefined) {
        return { nodeId: 'local', path: '/home/dev', parent: '/home', entries: [] }
      }
      throw Object.assign(new Error('missing'), { code: 'not_found', status: 404 })
    },
  })
  assert.equal(result.listing.path, '/home/dev')
  assert.equal(result.fellBackFrom, '/a/b/c/d/e/f')
  // Initial path + up to 4 ancestors + final undefined (home) probe
  assert.equal(visited.length, 6)
  assert.equal(visited.at(-1), undefined)
})
```
```ts
// packages/plugin-client/test/schema-field-control.test.ts
test('buildResourceSelectOptions preserves unset option and unknown current value across node/profile catalogs', () => {
  const options = buildResourceSelectOptions(
    [{ id: 'n1', label: 'Node 1' }],
    'stale-node',
    { allowUnset: true, unsetLabel: 'Default', missingLabel: (id) => `${id} (missing)` },
  )
  assert.deepEqual(
    options.map((o) => ({ value: o.value, label: o.label })),
    [
      { value: '', label: 'Default' },
      { value: 'stale-node', label: 'stale-node (missing)' },
      { value: 'n1', label: 'Node 1' },
    ],
  )
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/plugin-client/test/directory-picker.test.ts packages/plugin-client/test/schema-field-control.test.ts
```
Expected: FAIL（`resolveInitialDirectoryProbe` 与 `buildResourceSelectOptions` 尚未导出）。

- [ ] **Step 3: 实现 `resolveInitialDirectoryProbe` 与 `buildResourceSelectOptions` 并收薄三大组件簇**

1. 在 `packages/plugin-client/src/ui/directory-picker-model.ts` 追加：
```ts
export interface InitialDirectoryProbeResult {
  readonly listing: NodeDirectoryListing
  readonly fellBackFrom?: string
  readonly matchedFilePath?: string
}

export async function resolveInitialDirectoryProbe(
  initialPath: string | undefined,
  opts: {
    readonly isFileMode: boolean
    readonly list: (path?: string) => Promise<NodeDirectoryListing>
  },
): Promise<InitialDirectoryProbeResult> {
  const trimmed = initialPath?.trim()
  if (!trimmed) {
    return { listing: await opts.list(undefined) }
  }
  const candidates = [trimmed, ...ancestorPathsOf(trimmed).slice(0, 4)]
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    try {
      const listing = await opts.list(candidate)
      if (i === 0) return { listing }
      const matched = opts.isFileMode ? findMatchingFileEntry(listing.entries, trimmed) : undefined
      return {
        listing,
        ...(matched !== undefined ? { matchedFilePath: matched.path } : { fellBackFrom: trimmed }),
      }
    } catch (error) {
      const isSoftMiss = isMissingDirectoryError(error) || (i === 0 && opts.isFileMode && isNotDirectoryError(error))
      if (!isSoftMiss) throw error
    }
  }
  return { listing: await opts.list(undefined), fellBackFrom: trimmed }
}
```
2. 在 `packages/plugin-client/src/ui/schema-field-model.ts` 新增泛型 `buildResourceSelectOptions` 并让 `buildNodeSelectOptions`、`buildProfileSelectOptions`、`buildEnumSelectOptions` 全部委托到同一函数：
```ts
export function buildResourceSelectOptions<T extends { readonly id: string; readonly label: string; readonly description?: string; readonly disabled?: boolean }>(
  items: ReadonlyArray<T>,
  currentValue: string,
  opts: {
    readonly allowUnset?: boolean
    readonly unsetLabel?: string
    readonly missingLabel?: (id: string) => string
  } = {},
): Array<SelectOption<string>> {
  const out: Array<SelectOption<string>> = []
  if (opts.allowUnset === true && opts.unsetLabel !== undefined) {
    out.push({ value: '', label: opts.unsetLabel })
  }
  const trimmed = currentValue.trim()
  if (trimmed !== '' && !items.some((item) => item.id === trimmed)) {
    out.push({
      value: trimmed,
      label: opts.missingLabel ? opts.missingLabel(trimmed) : trimmed,
    })
  }
  for (const item of items) {
    out.push({
      value: item.id,
      label: item.label,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.disabled === true ? { disabled: true } : {}),
    })
  }
  return out
}
```
3. 收敛 `packages/plugin-client/src/ui/ModelPicker.tsx` + `model-picker-model.ts`：删除 `ui/model-picker/` 目录内 6 个过度拆分的薄壳子文件；**严格遵守 Fast Refresh**——非组件常量/Hook/辅助（`EMPTY_TIERS`、`EMPTY_MODELS`、`useModelPickerState`）迁入 `model-picker-model.ts`（或作为 `ModelPicker.tsx` 文件内非导出私有函数），确保 `ModelPicker.tsx` 仅导出 `ModelPickerControl` 组件与 TS 类型，且严格保留 `composer-model-refresh-btn` / `composer-model-level-chip` 等 `SDK_SEMANTIC_CLASS_ALLOWLIST` 语义类。
4. 收薄 `DirectoryPickerModal.tsx`（改用 `resolveInitialDirectoryProbe` 并统一窄屏/触控判定）、`SchemaFieldControl.tsx`（用 `CatalogSelectField` 合并 `NodeFieldControl`/`ProfileFieldControl` 两份几乎完全相同的组件实现）及 `schema-form-model.ts`（将类型分支校验收口为声明式 `FIELD_VALIDATORS` 映射表）。

- [ ] **Step 4: 重建 CLI 离线 SDK 类型快照并运行 `@helmx/plugin-client` 全量测试与边界锁**

（注：`packages/cli/scripts/generate-sdk-types.mjs` 会对 `packages/plugin-client/src` 全量 `.ts/.tsx` 计算 SHA-256 指纹并生成离线 `.d.ts` 快照，故删除 `ui/model-picker/*` 后必须先执行 `pnpm --filter @helmx/cli build` 刷新快照再跑 `cli-plugin-sdk-types.test.ts`。）

Run:
```bash
pnpm --filter @helmx/plugin-client typecheck && pnpm --filter @helmx/cli build && node scripts/run-tests.mjs packages/plugin-client/test/sdk-contract.test.ts packages/plugin-client/test/model-picker.test.ts packages/plugin-client/test/directory-picker.test.ts packages/plugin-client/test/schema-field-control.test.ts packages/plugin-client/test/schema-form.test.ts packages/web/test/host-styles-boundary.test.ts packages/cli/test/scripts/cli-plugin-sdk-types.test.ts && pnpm check:hygiene
```
Expected: 全部 PASS，离线 SDK 类型锁、宿主样式边界锁与 `check:hygiene` 0 违规。

- [ ] **Step 5: 提交 Task 3**

```bash
git add packages/plugin-client/
git commit -m "refactor(plugin-client): 收拢 ModelPicker/DirectoryPicker/SchemaForm 重复样板"
```

---

### Task 4 (Track B): `@helmx/web` 状态层迁移 Zustand（SP-5 唯一新增依赖）

**Files:**
- Modify: `packages/web/package.json`（仅在 `dependencies` 新增 `"zustand": "^5.0.3"`）+ `pnpm-lock.yaml`
- Create: `packages/web/src/lib/store/zustand-state.ts`（定义 `HelmxZustandState` 与 `createHelmxZustandStore`：`createStore<HelmxZustandState>()(subscribeWithSelector(...))`，统一 Auth / Prefs / Catalog / Live / Nav / Notices / WorkspaceTabs / Artifacts / LoadErrors 全部响应式切片与派生投影）
- Delete: `packages/web/src/lib/store/subscriptions.ts`（113L 手写 10-Map 订阅总线彻底删除）、`packages/web/src/lib/store/auth-controller.ts`、`packages/web/src/lib/store/prefs-controller.ts`、`packages/web/src/lib/store/catalog-controller.ts`、`packages/web/src/lib/store/nav-state-controller.ts`、`packages/web/src/lib/store/live-index.ts`、`packages/web/src/lib/store/notice-timers.ts`
- Modify: `packages/web/src/lib/helmx-store.ts`（755L → ~265L：薄 Zustand 门面，100% 保留既有公开方法签名、批量提交事务 `runInBatch`、`UiStateStore` 与 `workspaceTabs.reconcile`）
- Modify: `packages/web/src/lib/store-context.ts`（545L → ~215L：所有 `use*` Hook 全面改由 Zustand `useStore` + `useShallow` 驱动，零手写 `useDomainSlice` / `useKeyedSlice` 样板；保留 `conversationDetails` / `conversationArtifacts` 空闲引用计数回调触发 `cache.scheduleIdleConversationPrune`）
- Modify: `packages/web/src/lib/store/{types,helpers,cache-retention,workspace-tabs-controller,nav-actions,requests-actions}.ts`（删除全部 `NotifyPlan` / `StoreDomainKey` / `emptyPlan` / `mergeNotifyPlan` / `deferEmit` 样板，直写 Zustand `setState`）
- Modify: `packages/web/test/helpers/store.ts`（保持 `makeTestStore(overrides)` 零破坏，直接通过 Zustand `setState` 水合测试切片）
- Test: `packages/web/test/helmx-store-zustand.test.ts`（Create）+ `packages/web/test/protocol-persistence-baseline.test.ts` + `packages/web/test/workspace-tabs.test.tsx` + `packages/web/test/workspace-scene.test.tsx`

**Interfaces:**
- Consumes: `createStore` (`zustand/vanilla`), `subscribeWithSelector` (`zustand/middleware`), `useStore` (`zustand`), `useShallow` (`zustand/react/shallow`), `UiStateStore` (`@helmx/ui`), `workspace-tabs-model.ts`, `right-stage-model.ts`, `url-hash-model.ts`, `workspace-scene-model.ts`, `api.ts` (Wave 1 Task 2)
- Produces:
  - `HelmxExternalStore` 新增 `readonly zustand: StoreApi<HelmxZustandState>`，并 **100% 保留全部既有公开 getter/action/subscribe 方法签名**（含 `subscribeDomain` 薄兼容桥供 `plugin-client-host.ts` / `plugin-host-bridge.tsx` 复用，底层直接委托 `zustand.subscribe(selector, listener)`，零自建 `Map<K, Set<Listener>>`）
  - `packages/web/src/lib/store-context.ts` **100% 保留全部既有导出 Hook 名称与返回类型**（`useHelmxStore`、`useStoreActions`、`useOptionalStoreActions`、`useHelmxExternalStore`、`useAuthConnection`、`useAuthenticated`、`useSseConnected`、`useThemePreferencesState`、`useOptionalLocale`、`useProfilesSlice`、`useModels`、`useModelDefaults`、`useOptionalModels`、`useProviders`、`useCredentials`、`useSkills`、`useOptionalSkills`、`usePluginConfigCatalog`、`useTemplates`、`useCatalogActions`、`useConversationWorkingSet`、`useOptionalConversationWorkingSet`、`usePendingAsks`、`usePlugins`、`useOptionalPlugins`、`useGroupedUi`、`useOptionalGroupedUi`、`usePluginsUi`、`useNodes`、`useOptionalNodes`、`usePluginDocsSubset`、`useLoadErrorsSubset`、`useLocationTargets`、`useFocusedPanel`、`usePrimaryTarget`、`useWorkspaceTabs`、`useRightTarget`、`useSidebarCollapsed`、`useRightStage`、`useRightMaximized`、`useWorkbenchState`、`useActiveModal`、`useLocationState`、`useHighlightedEntry`、`useOptionalSearchFocusAnchor`、`useHomeLandingPending`、`useNotices`、`useConversationBackgroundSlice`、`useConversationLive`、`useConversationDetail`、`useConversationSummary`、`useConversationTreeWorkspaces`、`useConversationArtifacts`、`useHighlightedEntryForConversation`、`useLoadError`、`usePluginClientHash`）

- [ ] **Step 1: 在 `packages/web/package.json` 安装 `zustand@^5.0.3`**

Run:
```bash
pnpm --filter @helmx/web add zustand@^5.0.3
```
核验仅 `packages/web/package.json` 与 `pnpm-lock.yaml` 变更，其他 15 个包 `package.json` 零改动。

- [ ] **Step 2: 编写失败测试 `packages/web/test/helmx-store-zustand.test.ts`**

Create `packages/web/test/helmx-store-zustand.test.ts`:
```ts
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { UI_STATE_STORAGE_PREFIX, UiStateStore } from '@helmx/ui'
import { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  HelmxExternalStoreContext,
  useConversationLive,
  useLocationTargets,
  useModels,
} from '../src/lib/store-context.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { createMemoryUiStateStorage, makeTestStore } from './helpers/store.js'

describe('HelmxExternalStore Zustand backend contract', () => {
  test('exposes vanilla zustand StoreApi and isolates per-conversation live updates from unrelated selectors', async () => {
    const store = makeTestStore({
      conversations: [
        { id: 1, title: 'A', profileId: 'assistant', status: 'idle', ownedBy: 'human', createdAt: 1, updatedAt: 1 } as never,
        { id: 2, title: 'B', profileId: 'assistant', status: 'idle', ownedBy: 'human', createdAt: 2, updatedAt: 2 } as never,
      ],
    })
    assert.equal(typeof store.zustand.getState, 'function')
    assert.equal(typeof store.zustand.subscribe, 'function')

    let conv1Renders = 0
    let modelsRenders = 0
    let targetsRenders = 0

    function Probe() {
      const live1 = useConversationLive(1)
      const models = useModels()
      const targets = useLocationTargets()
      return React.createElement(
        'div',
        null,
        React.createElement(Conv1Probe, {
          onRender: () => { conv1Renders += 1 },
          status: live1?.streamingText ?? '',
        }),
        React.createElement(SimpleProbe, { onRender: () => { modelsRenders += 1 }, value: models.length }),
        React.createElement(SimpleProbe, { onRender: () => { targetsRenders += 1 }, value: targets.focusedPanel }),
      )
    }
    const Conv1Probe = React.memo(({ onRender, status }: { onRender: () => void; status: string }) => {
      onRender()
      return React.createElement('span', null, status)
    })
    const SimpleProbe = React.memo(({ onRender, value }: { onRender: () => void; value: string | number }) => {
      onRender()
      return React.createElement('span', null, String(value))
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe)))
    })

    const baseModels = modelsRenders
    const baseTargets = targetsRenders
    const baseConv1 = conv1Renders

    // Streaming token update on conversation 2 MUST NOT re-render conv 1, models, or locationTargets
    await act(async () => {
      store.updateLive((s) => ({
        ...s,
        conversationLives: {
          ...s.conversationLives,
          2: { streamingText: 'hello' } as never,
        },
      }))
    })
    assert.equal(conv1Renders, baseConv1)
    assert.equal(modelsRenders, baseModels)
    assert.equal(targetsRenders, baseTargets)

    await act(async () => {
      root.unmount()
    })
    container.remove()
    store.dispose()
  })

  test('preserves UiStateStore helmx:state:v1: persistence and conv:<id> GC on pruneDeletedConversation', () => {
    const session = createMemoryUiStateStorage()
    const local = createMemoryUiStateStorage()
    const uiState = new UiStateStore({ sessionStorage: session, localStorage: local, autoBindUnload: false })
    uiState.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:42' }, 'keep-until-delete', { tier: 'local' })
    uiState.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:99' }, 'stay', { tier: 'local' })

    const store = new HelmxExternalStore(parseLocationHash('#/c/42'), { uiState })
    store.pruneDeletedConversation(42)

    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}composer:draft@conv%3A42`), null)
    assert.notEqual(local.getItem(`${UI_STATE_STORAGE_PREFIX}composer:draft@conv%3A99`), null)
    store.dispose()
  })
})
```

- [ ] **Step 3: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/web/test/helmx-store-zustand.test.ts
```
Expected: FAIL（`store.zustand` 尚未存在）。

- [ ] **Step 4: 实现 `packages/web/src/lib/store/zustand-state.ts`（统一 Zustand 状态与派生投影）**

Create `packages/web/src/lib/store/zustand-state.ts`:
```ts
/**
 * Single Zustand vanilla store backing `HelmxExternalStore`:
 * - Uses `subscribeWithSelector` so domain hooks, keyed per-conversation hooks,
 *   and `PluginClientHostPort` all share one atomic state commit engine with zero
 *   hand-rolled `StoreSubscriptionBus` / `NotifyPlan` / `StoreDomainKey` boilerplate;
 * - Keeps all derived slices (`profilesSlice`, `hostModelsSlice`, `hostNodesSlice`,
 *   `hostProfilesSlice`, `locationTargetsSlice`, `workbenchSlice`, `locationState`,
 *   `pluginsUiSlice`, `pluginsSnapshot`, `conversationBackground`, `summaryById`,
 *   `pluginById`, `pendingAsksByConv`, `treeWorkspacesByConv`) referentially stable
 *   so `useStore` + `Object.is` never triggers spurious re-renders.
 */
import { createStore, type StoreApi } from 'zustand/vanilla'
import { subscribeWithSelector } from 'zustand/middleware'
import type {
  ArtifactMetadata,
  AskSpec,
  ConversationSummary,
  HostModelsSlice,
  HostNodesSlice,
  HostProfilesSlice,
  PluginSummary,
  UsePluginsResult,
} from '@helmx/protocol/browser'
import { buildSameTreeWorkspacesMap, type WorkspaceConversationNode } from '../../conversation/workspace-file-url.js'
import { getStoredSidebarCollapsed } from '../../shell/shortcuts-model.js'
import {
  createEmptyWorkspaceTabsState,
  type WorkspaceTabsControllerState,
} from '../../shell/workspace-tabs-model.js'
import { emptyLiveState, type LiveState } from '../live-state.js'
import {
  activeRightStageFrame,
  activeRightWorkbenchTab,
  DEFAULT_WORKBENCH_TAB,
  EMPTY_RIGHT_STAGE,
  isActiveRightWorkbench,
  isSameRightStageFrame,
  isSameRightStageState,
  openRightStageTab,
  rightStageActiveAsResolvedTarget,
  type RightStageState,
} from '../right-stage-model.js'
import {
  getStoredLocalePreference,
  getStoredPreference,
  getStoredQuietNotify,
  resolveLocale,
  resolveTheme,
} from '../theme-preferences.js'
import { groupUiContributions, isSameResolvedTarget, type GroupedUiSpecs, type ToastNotice } from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import { recomputeConversationBackgroundSlice } from './background-slice.js'
import {
  EMPTY_BACKGROUND_INDEX,
  EMPTY_BADGE_DOCS,
  EMPTY_PENDING_ASKS,
  EMPTY_PENDING_BADGE_DOCS,
  isSameAskArray,
} from './helpers.js'
import type {
  AuthSlice,
  CatalogSlice,
  ConversationBackgroundSlice,
  LocationTargetsSlice,
  NavSlice,
  PluginsUiSlice,
  PrefsSlice,
  ProfilesSlice,
  WorkbenchSlice,
} from './types.js'

const EMPTY_TREE_WORKSPACES: ReadonlyArray<WorkspaceConversationNode> = Object.freeze([])

export interface HelmxZustandState {
  // Primary slices
  auth: AuthSlice
  prefs: PrefsSlice
  catalog: CatalogSlice
  modelsLoaded: boolean
  live: LiveState
  nav: NavSlice
  workspaceTabs: WorkspaceTabsControllerState
  conversationArtifacts: Record<number, ArtifactMetadata[]>
  loadErrors: Record<string, string>
  notices: ToastNotice[]
  homeLandingSettled: boolean

  // Referentially-stable derived projections
  profilesSlice: ProfilesSlice
  hostProfilesSlice: HostProfilesSlice | undefined
  hostModelsSlice: HostModelsSlice | undefined
  hostNodesSlice: HostNodesSlice | undefined
  groupedUi: GroupedUiSpecs
  pluginsUiSlice: PluginsUiSlice
  pluginsSnapshot: UsePluginsResult
  summaryById: ReadonlyMap<number, ConversationSummary>
  workspaceNodesById: ReadonlyMap<number, WorkspaceConversationNode>
  treeWorkspacesByConv: ReadonlyMap<number, ReadonlyArray<WorkspaceConversationNode>>
  pluginById: ReadonlyMap<string, PluginSummary>
  pendingAsksByConv: ReadonlyMap<number, AskSpec[]>
  backgroundBadgeDocKeys: ReadonlySet<string>
  conversationBackground: ConversationBackgroundSlice
  locationTargets: LocationTargetsSlice
  workbench: WorkbenchSlice
  locationState: WorkspaceLocationState
  homeLandingPending: boolean
}

export type HelmxZustandStore = StoreApi<HelmxZustandState> & {
  subscribe: {
    (listener: (state: HelmxZustandState, prevState: HelmxZustandState) => void): () => void
    <U>(
      selector: (state: HelmxZustandState) => U,
      listener: (selectedState: U, previousSelectedState: U) => void,
      options?: { equalityFn?: (a: U, b: U) => boolean; fireImmediately?: boolean },
    ): () => void
  }
}

export function createInitialZustandState(options: {
  readonly bootLocation: WorkspaceLocationState
  readonly needsHomeLanding: boolean
  readonly initialRightStage?: RightStageState
  readonly initialRightCollapsed?: boolean
  readonly initialRightMaximized?: boolean
}): HelmxZustandState {
  const themePreference = getStoredPreference()
  const localePreference = getStoredLocalePreference()
  const locale = resolveLocale(localePreference)
  const initialRightStage =
    options.initialRightStage ??
    (options.bootLocation.rightFrame !== null
      ? openRightStageTab(EMPTY_RIGHT_STAGE, options.bootLocation.rightFrame, { mode: 'pinned' })
      : EMPTY_RIGHT_STAGE)
  const initialRightCollapsed = initialRightStage.tabs.length > 0 && options.initialRightCollapsed === true
  const initialRightOpen = initialRightStage.tabs.length > 0 && !initialRightCollapsed
  const initialRightMaximized = initialRightOpen && options.initialRightMaximized === true
  const initialRightTarget = initialRightOpen ? rightStageActiveAsResolvedTarget(initialRightStage) : null
  const initialWbOpen = initialRightOpen && isActiveRightWorkbench(initialRightStage)
  const initialWbTab = (initialRightOpen ? activeRightWorkbenchTab(initialRightStage) : undefined) ?? DEFAULT_WORKBENCH_TAB

  const live = emptyLiveState()
  const groupedUi = groupUiContributions([])
  const nav: NavSlice = {
    primaryTarget: options.bootLocation.primaryTarget,
    rightStage: initialRightStage,
    rightTarget: initialRightTarget,
    rightOpen: initialRightOpen,
    rightCollapsed: initialRightCollapsed,
    rightMaximized: initialRightMaximized,
    focusedPanel: initialRightMaximized ? 'split' : 'primary',
    sidebarCollapsed: getStoredSidebarCollapsed(),
    pendingEscAbortConversationId: null,
    workbenchOpen: initialWbOpen,
    workbenchTab: initialWbTab,
    workbenchParams: null,
    activeModal: options.bootLocation.activeModal,
    highlightedEntry: null,
    searchFocusAnchor: null,
  }
  const locationState: WorkspaceLocationState = {
    primaryTarget: nav.primaryTarget,
    rightFrame: initialRightOpen ? (activeRightStageFrame(nav.rightStage) ?? null) : null,
    activeModal: nav.activeModal,
  }

  return {
    auth: {
      authReady: false,
      authConfigured: false,
      authenticated: false,
      authError: null,
      sseConnected: false,
      connectionError: null,
      kernelBootId: null,
    },
    prefs: {
      themePreference,
      theme: resolveTheme(themePreference),
      localePreference,
      locale,
      quietNotifyEnabled: getStoredQuietNotify(),
    },
    catalog: {
      profiles: [],
      profilesLoaded: false,
      assetsLoaded: false,
      models: [],
      modelDefaults: {},
      providers: [],
      credentials: [],
      skills: [],
      actions: [],
      pluginConfigCatalog: [],
      templates: [],
    },
    modelsLoaded: false,
    live,
    nav,
    workspaceTabs: createEmptyWorkspaceTabsState(),
    conversationArtifacts: {},
    loadErrors: {},
    notices: [],
    homeLandingSettled: !options.needsHomeLanding,
    profilesSlice: { profiles: [], profilesLoaded: false, assetsLoaded: false },
    hostProfilesSlice: undefined,
    hostModelsSlice: undefined,
    hostNodesSlice: undefined,
    groupedUi,
    pluginsUiSlice: { plugins: live.plugins, uiContributions: live.uiContributions, groupedUi },
    pluginsSnapshot: { plugins: live.plugins, screens: groupedUi.screens },
    summaryById: new Map(),
    workspaceNodesById: new Map(),
    treeWorkspacesByConv: new Map(),
    pluginById: new Map(),
    pendingAsksByConv: new Map(),
    backgroundBadgeDocKeys: new Set(),
    conversationBackground: {
      badgeDocs: EMPTY_BADGE_DOCS,
      pendingBadgeDocs: EMPTY_PENDING_BADGE_DOCS,
      snapshot: { unknown: false, byConversation: EMPTY_BACKGROUND_INDEX },
    },
    locationTargets: {
      primaryTarget: nav.primaryTarget,
      rightTarget: nav.rightTarget,
      rightOpen: nav.rightOpen,
      rightCollapsed: nav.rightCollapsed,
      rightMaximized: nav.rightMaximized,
      focusedPanel: nav.focusedPanel,
    },
    workbench: {
      workbenchOpen: nav.workbenchOpen,
      workbenchTab: nav.workbenchTab,
      workbenchParams: null,
    },
    locationState,
    homeLandingPending: options.needsHomeLanding,
  }
}

export function createHelmxZustandStore(options: {
  readonly bootLocation: WorkspaceLocationState
  readonly needsHomeLanding: boolean
  readonly initialRightStage?: RightStageState
  readonly initialRightCollapsed?: boolean
  readonly initialRightMaximized?: boolean
}): HelmxZustandStore {
  return createStore<HelmxZustandState>()(
    subscribeWithSelector(() => createInitialZustandState(options)),
  ) as HelmxZustandStore
}

/** Pure helper computing derived `CatalogSlice` + three-state `HostProfilesSlice` / `HostModelsSlice` projections for Zustand `setState`. */
export function deriveNextCatalogPatch(
  prev: HelmxZustandState,
  patch: Partial<CatalogSlice>,
): Partial<HelmxZustandState> | null {
  const prevCat = prev.catalog
  const next: CatalogSlice = { ...prevCat, ...patch }
  const out: Partial<HelmxZustandState> = {}
  let changed = false

  if (
    next.profiles !== prevCat.profiles ||
    next.profilesLoaded !== prevCat.profilesLoaded ||
    next.assetsLoaded !== prevCat.assetsLoaded
  ) {
    out.profilesSlice = {
      profiles: next.profiles,
      profilesLoaded: next.profilesLoaded,
      assetsLoaded: next.assetsLoaded,
    }
    changed = true
  }
  if (next.profilesLoaded !== prevCat.profilesLoaded || (next.profilesLoaded && next.profiles !== prevCat.profiles)) {
    out.hostProfilesSlice = next.profilesLoaded ? next.profiles : undefined
    changed = true
  }
  const nextModelsLoaded =
    patch.assetsLoaded === false ? false : patch.models !== undefined ? true : prev.modelsLoaded
  if (nextModelsLoaded !== prev.modelsLoaded) {
    out.modelsLoaded = nextModelsLoaded
    changed = true
  }
  const prevReady = prevCat.assetsLoaded && prev.modelsLoaded
  const nextReady = next.assetsLoaded && nextModelsLoaded
  if (
    nextReady !== prevReady ||
    (nextReady && (next.models !== prevCat.models || next.modelDefaults !== prevCat.modelDefaults))
  ) {
    out.hostModelsSlice = nextReady ? { models: next.models, ...next.modelDefaults } : undefined
    changed = true
  }
  if (
    next.models !== prevCat.models ||
    next.modelDefaults !== prevCat.modelDefaults ||
    next.providers !== prevCat.providers ||
    next.credentials !== prevCat.credentials ||
    next.skills !== prevCat.skills ||
    next.actions !== prevCat.actions ||
    next.pluginConfigCatalog !== prevCat.pluginConfigCatalog ||
    next.templates !== prevCat.templates
  ) {
    changed = true
  }
  if (!changed) return null
  out.catalog = next
  return out
}

function isSameWorkspaceNodeList(
  prev: ReadonlyArray<WorkspaceConversationNode>,
  next: ReadonlyArray<WorkspaceConversationNode>,
): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (a.id !== b.id || a.nodeId !== b.nodeId || a.cwd !== b.cwd) return false
  }
  return true
}

/** Pure helper computing normalized NavSlice + derived location/workbench projections for Zustand `setState`. */
export function deriveNextNavPatch(
  prev: HelmxZustandState,
  patch: Partial<NavSlice>,
  bootLocation: WorkspaceLocationState,
  bootNeedsHomeLanding: boolean,
): Partial<HelmxZustandState> | null {
  const prevNav = prev.nav
  const next: NavSlice = { ...prevNav, ...patch }
  const rightStageChanged = !isSameRightStageState(prevNav.rightStage, next.rightStage)
  if (!rightStageChanged) next.rightStage = prevNav.rightStage
  if (next.rightStage.tabs.length === 0) next.rightCollapsed = false
  next.rightOpen = next.rightStage.tabs.length > 0 && !next.rightCollapsed
  if (!next.rightOpen) {
    if (next.focusedPanel !== 'primary') next.focusedPanel = 'primary'
    if (next.rightMaximized) next.rightMaximized = false
  } else if (next.rightMaximized && next.focusedPanel !== 'split') {
    next.focusedPanel = 'split'
  }
  const derivedRightTarget = next.rightOpen ? rightStageActiveAsResolvedTarget(next.rightStage) : null
  const rightTargetChanged = !isSameResolvedTarget(prevNav.rightTarget, derivedRightTarget)
  next.rightTarget = rightTargetChanged ? derivedRightTarget : prevNav.rightTarget
  const activeWbTab = next.rightOpen ? activeRightWorkbenchTab(next.rightStage) : undefined
  next.workbenchOpen = activeWbTab !== undefined
  if (activeWbTab !== undefined) next.workbenchTab = activeWbTab
  if (!next.workbenchOpen || (next.workbenchParams !== null && next.workbenchParams.tab !== next.workbenchTab)) {
    next.workbenchParams = null
  }
  const changed =
    next.primaryTarget !== prevNav.primaryTarget ||
    rightStageChanged ||
    rightTargetChanged ||
    next.rightOpen !== prevNav.rightOpen ||
    next.rightCollapsed !== prevNav.rightCollapsed ||
    next.rightMaximized !== prevNav.rightMaximized ||
    next.focusedPanel !== prevNav.focusedPanel ||
    next.sidebarCollapsed !== prevNav.sidebarCollapsed ||
    next.pendingEscAbortConversationId !== prevNav.pendingEscAbortConversationId ||
    next.workbenchOpen !== prevNav.workbenchOpen ||
    next.workbenchTab !== prevNav.workbenchTab ||
    next.workbenchParams !== prevNav.workbenchParams ||
    next.activeModal !== prevNav.activeModal ||
    next.highlightedEntry !== prevNav.highlightedEntry ||
    next.searchFocusAnchor !== prevNav.searchFocusAnchor
  if (!changed) return null

  const out: Partial<HelmxZustandState> = { nav: next }
  if (
    next.primaryTarget !== prevNav.primaryTarget ||
    rightTargetChanged ||
    next.rightOpen !== prevNav.rightOpen ||
    next.rightCollapsed !== prevNav.rightCollapsed ||
    next.rightMaximized !== prevNav.rightMaximized ||
    next.focusedPanel !== prevNav.focusedPanel
  ) {
    out.locationTargets = {
      primaryTarget: next.primaryTarget,
      rightTarget: next.rightTarget,
      rightOpen: next.rightOpen,
      rightCollapsed: next.rightCollapsed,
      rightMaximized: next.rightMaximized,
      focusedPanel: next.focusedPanel,
    }
  }
  if (
    next.workbenchOpen !== prevNav.workbenchOpen ||
    next.workbenchTab !== prevNav.workbenchTab ||
    next.workbenchParams !== prevNav.workbenchParams
  ) {
    out.workbench = {
      workbenchOpen: next.workbenchOpen,
      workbenchTab: next.workbenchTab,
      workbenchParams: next.workbenchParams,
    }
  }
  const prevRightFrame = prev.locationState.rightFrame
  const nextRightFrame = next.rightOpen ? (activeRightStageFrame(next.rightStage) ?? null) : null
  const rightFrameChanged =
    (prevRightFrame === null) !== (nextRightFrame === null) ||
    (prevRightFrame !== null && nextRightFrame !== null && !isSameRightStageFrame(prevRightFrame, nextRightFrame))
  if (next.primaryTarget !== prevNav.primaryTarget || rightFrameChanged || next.activeModal !== prevNav.activeModal) {
    const locationState: WorkspaceLocationState = {
      primaryTarget: next.primaryTarget,
      rightFrame: nextRightFrame,
      activeModal: next.activeModal,
    }
    out.locationState = locationState
    out.homeLandingPending =
      !prev.homeLandingSettled && bootNeedsHomeLanding && isSameLocationState(locationState, bootLocation)
  }
  return out
}

/** Pure helper computing derived live indexes + plugin UI + background activity for Zustand `setState`. */
export function deriveNextLivePatch(prev: HelmxZustandState, nextLive: LiveState): Partial<HelmxZustandState> | null {
  if (nextLive === prev.live) return null
  const out: Partial<HelmxZustandState> = { live: nextLive }
  const conversationsChanged = nextLive.conversations !== prev.live.conversations
  if (conversationsChanged) {
    const summaryById = new Map<number, ConversationSummary>()
    for (const c of nextLive.conversations) summaryById.set(c.id, c)
    out.summaryById = summaryById

    let topologyChanged = nextLive.conversations.length !== prev.workspaceNodesById.size
    if (!topologyChanged) {
      for (const c of nextLive.conversations) {
        const old = prev.workspaceNodesById.get(c.id)
        if (
          old === undefined ||
          old.nodeId !== (c.nodeId ?? 'local') ||
          old.cwd !== (typeof c.cwd === 'string' ? c.cwd : '') ||
          old.parentConversationId !== c.parentConversationId
        ) {
          topologyChanged = true
          break
        }
      }
    }
    if (topologyChanged) {
      const nextNodesById = new Map<number, WorkspaceConversationNode>()
      const nextNodes: WorkspaceConversationNode[] = []
      for (const c of nextLive.conversations) {
        const node: WorkspaceConversationNode = {
          id: c.id,
          nodeId: c.nodeId ?? 'local',
          cwd: typeof c.cwd === 'string' ? c.cwd : '',
          ...(c.parentConversationId !== undefined ? { parentConversationId: c.parentConversationId } : {}),
        }
        nextNodesById.set(c.id, node)
        nextNodes.push(node)
      }
      const nextTreeMap = buildSameTreeWorkspacesMap(nextNodes)
      const groupCache = new Map<
        ReadonlyArray<WorkspaceConversationNode>,
        ReadonlyArray<WorkspaceConversationNode>
      >()
      for (const [id, list] of nextTreeMap) {
        if (list.length === 0) {
          nextTreeMap.set(id, EMPTY_TREE_WORKSPACES)
          continue
        }
        let stable = groupCache.get(list)
        if (stable === undefined) {
          const prevList = prev.treeWorkspacesByConv.get(id)
          stable = prevList !== undefined && isSameWorkspaceNodeList(prevList, list) ? prevList : list
          groupCache.set(list, stable)
        }
        if (stable !== list) nextTreeMap.set(id, stable)
      }
      out.workspaceNodesById = nextNodesById
      out.treeWorkspacesByConv = nextTreeMap
    }
  }
  if (nextLive.pendingAsks !== prev.live.pendingAsks) {
    const byConv = new Map<number, AskSpec[]>()
    for (const ask of nextLive.pendingAsks) {
      const arr = byConv.get(ask.conversationId)
      if (arr === undefined) byConv.set(ask.conversationId, [ask])
      else arr.push(ask)
    }
    for (const [convId, prevArr] of prev.pendingAsksByConv) {
      const nextArr = byConv.get(convId)
      if (nextArr !== undefined && isSameAskArray(prevArr, nextArr)) byConv.set(convId, prevArr)
    }
    out.pendingAsksByConv = byConv
  }
  if (nextLive.plugins !== prev.live.plugins) {
    const pluginById = new Map<string, PluginSummary>()
    for (const p of nextLive.plugins) pluginById.set(p.id, p)
    out.pluginById = pluginById
  }
  const uiChanged = nextLive.uiContributions !== prev.live.uiContributions
  const groupedUi = uiChanged ? groupUiContributions(nextLive.uiContributions) : prev.groupedUi
  if (uiChanged) out.groupedUi = groupedUi
  if (nextLive.plugins !== prev.live.plugins || uiChanged) {
    out.pluginsUiSlice = { plugins: nextLive.plugins, uiContributions: nextLive.uiContributions, groupedUi }
    out.pluginsSnapshot = { plugins: nextLive.plugins, screens: groupedUi.screens }
  }
  if (conversationsChanged || uiChanged || nextLive.pluginDocs !== prev.live.pluginDocs) {
    const changedDocKeys = new Set<string>()
    if (nextLive.pluginDocs !== prev.live.pluginDocs) {
      for (const k of Object.keys(prev.live.pluginDocs)) {
        if (prev.live.pluginDocs[k] !== nextLive.pluginDocs[k]) changedDocKeys.add(k)
      }
      for (const k of Object.keys(nextLive.pluginDocs)) {
        if (prev.live.pluginDocs[k] !== nextLive.pluginDocs[k]) changedDocKeys.add(k)
      }
    }
    const bg = recomputeConversationBackgroundSlice({
      prevSlice: prev.conversationBackground,
      prevBadgeDocKeys: prev.backgroundBadgeDocKeys,
      workbenchPanels: groupedUi.workbenchPanels,
      conversations: nextLive.conversations,
      pluginDocs: nextLive.pluginDocs,
      locale: prev.prefs.locale,
      triggers: { panelsOrConversations: conversationsChanged || uiChanged, locale: false, changedDocKeys },
    })
    out.backgroundBadgeDocKeys = bg.badgeDocKeys
    if (bg.changed) out.conversationBackground = bg.slice
  }
  if (
    nextLive.nodesLoaded !== prev.live.nodesLoaded ||
    (nextLive.nodesLoaded && nextLive.nodes !== prev.live.nodes)
  ) {
    out.hostNodesSlice = nextLive.nodesLoaded ? nextLive.nodes : undefined
  }
  return out
}

export { EMPTY_PENDING_ASKS, EMPTY_TREE_WORKSPACES }
```

- [ ] **Step 5: 重写 `helmx-store.ts`、`store-context.ts` 与瘦身 `store/*` 控制器**

1. 在 `packages/web/src/lib/helmx-store.ts`：
   - 以 `readonly zustand = createHelmxZustandStore(...)` 替代 `StoreSubscriptionBus` 与 6 个切片控制器，100% 保留 `HelmxStoreProvider.tsx`、`use-sse-events.ts`、`use-global-shortcuts.ts`、`plugin-client-host.ts`、`plugin-host-bridge.tsx`、`ScreenWindowStage.tsx` 所依赖的全部公开属性与方法（`uiState`、`requests`、`requestActions`、`navActions`、`actions`、`sseCursor`、`lastSyncedLocation`、`pendingHistoryMode`、`prepareLogoutHistoryReset`、`finishLogoutStateReset`、`settleHomeLanding`、`attachWindowStage`/`detachWindowStage`/`syncRetainedConversationWindows`、`setWorkspaceTabDynamicMeta`/`registerWorkspaceTabCloseGuard`/`pruneDeletedConversation` 等，`HelmxStoreProvider.tsx` 的 `SYMMETRIC_BACK_FALLBACK_MS` 与 `shouldPushLocationHistory` URL Hash 同步回路保持零改动）；
   - **React 19 `getSnapshot()` 引用缓存铁律**：`getSnapshot()` 必须按当前 `const state = this.zustand.getState()` 做单槽引用记忆化（`if (this.snapshotSourceState === state && this.snapshotCache !== null) return this.snapshotCache`），严禁每次调用新建对象字面量导致 React 19 `useSyncExternalStore` 报无限重渲染错误；
   - `runInBatch(fn)` 使用局部 `batchDepth` 延迟副作用对账，最外层退出时对账 `reconcileEscAbort` 与 `this.workspaceTabs.reconcileFromState(prev, next)`（最多 4 轮安全上限，与旧 `flushPlan` 完全等价）；
   - `subscribeDomain` 与按 ID 订阅方法（`subscribeConversationLive`/`Detail`/`Summary`/`Artifacts`/`PendingAsks`/`Highlight`、`subscribeLoadError`、`subscribePluginDoc`、`subscribePlugin`）直接委托 `this.zustand.subscribe(selector, () => listener())`；其中 `subscribeConversationDetail` 与 `subscribeConversationArtifacts` 维护每会话引用计数 `Map<number, number>`，计数归零时调用 `this.cache.scheduleIdleConversationPrune(id)`；
   - 删除 `store/subscriptions.ts`、`store/auth-controller.ts`、`store/prefs-controller.ts`、`store/catalog-controller.ts`、`store/nav-state-controller.ts`、`store/live-index.ts`、`store/notice-timers.ts`；
   - 删除 `store/workspace-tabs-controller.ts`、`store/nav-actions.ts`、`store/requests-actions.ts`、`store/cache-retention.ts`、`store/helpers.ts`、`store/types.ts` 中全部 `NotifyPlan` / `deferEmit` / `emptyPlan()` 参数与传递胶水。
2. 在 `packages/web/src/lib/store-context.ts`：
   - 以统一 `useHelmxSelector<T>(selector, fallback?)` 封装 Zustand `useStore(external.zustand, selector)`，将 545L 手写 `useSyncExternalStore` 模板收薄至 ~215L，**100% 保持全部导出 Hook 签名与行为不变**；
   - **60fps SSE 流式帧零分配 O(1) 选择器铁律**：所有窄域与按 key Hook 的 selector 必须直接读取 `HelmxZustandState` 已预计算的稳定引用字段（例如 `(s) => s.locationTargets`、`(s) => s.profilesSlice`、`(s) => s.pluginsUiSlice`、`(s) => s.workbench`、`(s) => s.summaryById.get(id)`、`(s) => s.treeWorkspacesByConv.get(id) ?? EMPTY_TREE_WORKSPACES`、`(s) => s.pendingAsksByConv.get(id) ?? EMPTY_PENDING_ASKS`），严禁在普通 selector 内每次新建对象/数组；仅 `usePluginDocsSubset` / `useLoadErrorsSubset` 在 `keys.length > 0` 时配合 `useShallow` 构造子集映射（`keys.length === 0` 直接返回冻结空常量 `EMPTY_PLUGIN_DOCS_SUBSET` / `EMPTY_LOAD_ERRORS_SUBSET`），`useConversationLive(id, active)` 在 `active === false` 时返回 `frozenRef.current.live`。
3. 在 `packages/web/test/helpers/store.ts`：
   - 保持 `makeTestStore(overrides)` 与 `TestStoreOverrides` 签名零变动，水合逻辑继续经 `store.runInBatch(() => ...)` 调用 `patchAuth`/`patchPrefs`/`patchCatalog`/`patchNav`/`updateLive`。

- [ ] **Step 6: 运行 Zustand 与持久化基线全套测试**

Run:
```bash
pnpm --filter @helmx/web typecheck && node scripts/run-tests.mjs packages/web/test/helmx-store-zustand.test.ts packages/web/test/protocol-persistence-baseline.test.ts packages/web/test/workspace-tabs.test.tsx packages/web/test/workspace-scene.test.tsx packages/web/test/helmx-store-shortcuts.test.tsx packages/web/test/sse-resume.test.tsx
```
Expected: 全部 PASS，`protocol-persistence-baseline.test.ts` 零漂移。

- [ ] **Step 7: 提交 Task 4**

```bash
git add packages/web/package.json pnpm-lock.yaml packages/web/src/lib/helmx-store.ts packages/web/src/lib/store-context.ts packages/web/src/lib/store/ packages/web/test/helpers/store.ts packages/web/test/helmx-store-zustand.test.ts
git commit -m "refactor(web): 状态层迁移至 Zustand 并删除手写订阅总线与 NotifyPlan"
```

---

### Task 5 (Track C): 泛型 `<ResourceCenter>` 收敛 5 大管理中心与中心 CSS

**Files:**
- Create: `packages/web/src/ui/ResourceCenter.tsx`（纯 TSX 只导组件与 TS 类型，Fast Refresh 合规；封装 `<Screen topbar>` + `<ScreenToolbar>` + `SearchBox(variant="toolbar", size="sm")` + `Tabs(variant="pills", size="sm")` + `TabCount` + `CardGrid`/`EmptyState` + `overlays` 抽屉槽 + 重置筛选按钮）
- Create: `packages/web/src/ui/resource-center-model.ts`（纯 TS：`createCategoryTabParser<T>`、`buildCategoryPills<T>`、通用子串多字段匹配器 `matchesNormalizedQuery`）
- Modify: `packages/web/src/nodes/{NodeCenter.tsx,NodeDetailDrawer.tsx,node-center-model.ts}`
- Modify: `packages/web/src/skills/{SkillCenter.tsx,SkillDetailDrawer.tsx,skill-center-model.ts}`
- Modify: `packages/web/src/profiles/{ProfileCenter.tsx,ProfileDetailDrawer.tsx,TemplateDetailDrawer.tsx,profile-center-model.ts}`
- Modify: `packages/web/src/models/{ModelCenter.tsx,ModelDetailDrawer.tsx,GlobalDefaultsPanel.tsx,ProviderCredentialsSection.tsx,model-center-model.ts}`
- Modify: `packages/web/src/plugins/{PluginCenter.tsx,PluginDetailDrawer.tsx,CoreCapabilityDetailDrawer.tsx,plugin-center-model.ts,core-capability-model.ts}`
- Modify: `packages/web/src/styles/{centers.css,model-center.css,plugin-center.css}`（复用 Wave 1 `Utilities.css` 去重重复 flex/truncation/hairline 规则；**严禁触碰** `packages/web/src/styles.css`；所有 `:hover` 必位于 `@media (hover: hover)` 内）
- Test: `packages/web/test/resource-center.test.tsx`（Create）+ 回归 `packages/web/test/{node-center,skill-center,profile-center,model-center,plugin-detail-drawer,plugin-package-ui}.test.*`

**Interfaces:**
- Consumes: `@helmx/ui`（`Screen`, `ScreenToolbar`, `SearchBox`, `Tabs`, `TabsList`, `TabsTrigger`, `TabCount`, `CardGrid`, `EmptyState`, `Button`, `HelmxIconName`, `Utilities.css` 类）、`useCenterDrawerNavigation`（`packages/web/src/ui/use-center-drawer-navigation.ts`）
- Produces:
  - From `packages/web/src/ui/resource-center-model.ts`:
    - `export interface ResourceCategoryPill<TKey extends string = string> { readonly key: TKey; readonly label: string; readonly count: number }`
    - `export function createCategoryTabParser<TKey extends string>(allowed: ReadonlyArray<TKey>): (raw: unknown) => TKey | undefined`
    - `export function matchesNormalizedQuery(query: string, fields: ReadonlyArray<string | undefined | null>): boolean`
  - From `packages/web/src/ui/ResourceCenter.tsx`:
    - `export interface ResourceCenterProps<TItem, TCategory extends string = string>`
    - `export function ResourceCenter<TItem, TCategory extends string = string>(props: ResourceCenterProps<TItem, TCategory>): React.JSX.Element`
  - 5 个中心对外组件名与 Props（`NodeCenter`、`SkillCenter`、`ProfileCenter`、`ModelCenter`、`PluginCenter`）及各自的 `omnibox-contributor.ts` 导出签名 **100% 保持不变**

- [ ] **Step 1: 编写失败测试 `packages/web/test/resource-center.test.tsx`**

Create `packages/web/test/resource-center.test.tsx`:
```tsx
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { ResourceCenter } from '../src/ui/ResourceCenter.js'
import { createCategoryTabParser, matchesNormalizedQuery } from '../src/ui/resource-center-model.js'

describe('Generic <ResourceCenter> shell and category helpers', () => {
  test('createCategoryTabParser validates allowed keys and matchesNormalizedQuery performs case-insensitive multi-field search', () => {
    const parse = createCategoryTabParser(['all', 'online', 'offline'] as const)
    assert.equal(parse('online'), 'online')
    assert.equal(parse('bogus'), undefined)
    assert.equal(parse(123), undefined)

    assert.equal(matchesNormalizedQuery('', ['anything']), true)
    assert.equal(matchesNormalizedQuery('  gpu  ', ['Node Alpha', 'NVIDIA GPU']), true)
    assert.equal(matchesNormalizedQuery('arm64', ['x86_64', null, undefined]), false)
  })

  test('renders unified <Screen topbar>, <ScreenToolbar>, pills + TabCount, CardGrid, and prominent EmptyState with reset', () => {
    const htmlWithItems = renderToString(
      React.createElement(ResourceCenter<{ id: string; name: string }, 'all' | 'custom'>, {
        dataView: 'test-center',
        icon: 'cpu',
        title: 'Test Center',
        toolbarLabel: 'Filter items',
        searchValue: '',
        onSearchChange: () => {},
        searchPlaceholder: 'Search...',
        searchAriaLabel: 'Search items',
        clearSearchLabel: 'Clear',
        activeCategory: 'all',
        onCategoryChange: () => {},
        categories: [
          { key: 'all', label: 'All', count: 2 },
          { key: 'custom', label: 'Custom', count: 1 },
        ],
        items: [{ id: 'a', name: 'Alpha' }],
        getItemKey: (item) => item.id,
        renderItem: (item) => React.createElement('div', { 'data-item': item.id }, item.name),
        emptyTitle: 'Empty',
        emptyHint: 'No match',
      }),
    )
    assert.match(htmlWithItems, /data-view="test-center"/)
    assert.match(htmlWithItems, /data-item="a"/)
    assert.match(htmlWithItems, /Alpha/)

    const htmlEmpty = renderToString(
      React.createElement(ResourceCenter<{ id: string }, 'all' | 'custom'>, {
        dataView: 'test-center',
        icon: 'cpu',
        title: 'Test Center',
        toolbarLabel: 'Filter items',
        searchValue: 'zzz',
        onSearchChange: () => {},
        searchPlaceholder: 'Search...',
        searchAriaLabel: 'Search items',
        clearSearchLabel: 'Clear',
        activeCategory: 'custom',
        onCategoryChange: () => {},
        categories: [
          { key: 'all', label: 'All', count: 1 },
          { key: 'custom', label: 'Custom', count: 0 },
        ],
        items: [],
        getItemKey: (item) => item.id,
        renderItem: () => null,
        emptyTitle: 'Nothing found',
        emptyHint: 'Try clearing filters',
        canResetFilters: true,
        resetFiltersLabel: 'Reset filters',
        onResetFilters: () => {},
      }),
    )
    assert.match(htmlEmpty, /Nothing found/)
    assert.match(htmlEmpty, /Reset filters/)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/web/test/resource-center.test.tsx
```
Expected: FAIL（`ResourceCenter.tsx` 与 `resource-center-model.ts` 尚不存在）。

- [ ] **Step 3: 实现 `packages/web/src/ui/resource-center-model.ts` 与 `packages/web/src/ui/ResourceCenter.tsx`**

Create `packages/web/src/ui/resource-center-model.ts`:
```ts
export interface ResourceCategoryPill<TKey extends string = string> {
  readonly key: TKey
  readonly label: string
  readonly count: number
}

export function createCategoryTabParser<TKey extends string>(
  allowed: ReadonlyArray<TKey>,
): (raw: unknown) => TKey | undefined {
  const set = new Set<string>(allowed)
  return (raw: unknown): TKey | undefined =>
    typeof raw === 'string' && set.has(raw) ? (raw as TKey) : undefined
}

export function matchesNormalizedQuery(
  query: string,
  fields: ReadonlyArray<string | undefined | null>,
): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  for (const field of fields) {
    if (typeof field === 'string' && field.toLowerCase().includes(needle)) return true
  }
  return false
}
```

Create `packages/web/src/ui/ResourceCenter.tsx`:
```tsx
import type * as React from 'react'
import { useId } from 'react'
import {
  Button,
  CardGrid,
  EmptyState,
  Screen,
  ScreenToolbar,
  SearchBox,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  type CardGridGap,
  type CardGridMinWidth,
  type HelmxIconName,
} from '@helmx/ui'
import type { ResourceCategoryPill } from './resource-center-model.js'

export interface ResourceCenterProps<TItem, TCategory extends string = string> {
  dataView: string
  className?: string
  icon: HelmxIconName
  title: React.ReactNode
  actions?: React.ReactNode
  banner?: React.ReactNode
  overlays?: React.ReactNode
  toolbarLabel: string
  /** Optional leading controls in `ScreenToolbar` before category pills (e.g. SegmentedControl or Scope Select). */
  toolbarLeading?: React.ReactNode
  /** Optional custom search node; omit to render standard `<SearchBox variant="toolbar" size="sm" />`. */
  toolbarRight?: React.ReactNode
  searchValue?: string
  onSearchChange?: (next: string) => void
  searchPlaceholder?: string
  searchAriaLabel?: string
  clearSearchLabel?: string
  activeCategory?: TCategory
  onCategoryChange?: (next: TCategory) => void
  categories?: ReadonlyArray<ResourceCategoryPill<TCategory>>
  /** Optional custom stage body replacing the default `CardGrid` + `EmptyState` (e.g. Global Defaults or Templates List). */
  customBody?: React.ReactNode
  /** Optional diagnostics/header block rendered above the `CardGrid` inside `<Screen>`. */
  beforeGrid?: React.ReactNode
  items?: ReadonlyArray<TItem>
  getItemKey?: (item: TItem) => string
  renderItem?: (item: TItem) => React.ReactNode
  gridMinWidth?: CardGridMinWidth
  gridGap?: CardGridGap
  emptyTitle?: React.ReactNode
  emptyHint?: React.ReactNode
  emptyIcon?: HelmxIconName
  canResetFilters?: boolean
  resetFiltersLabel?: string
  onResetFilters?: () => void
  isTabPanel?: boolean
}

export function ResourceCenter<TItem, TCategory extends string = string>({
  dataView,
  className,
  icon,
  title,
  actions,
  banner,
  overlays,
  toolbarLabel,
  toolbarLeading,
  toolbarRight,
  searchValue,
  onSearchChange,
  searchPlaceholder,
  searchAriaLabel,
  clearSearchLabel,
  activeCategory,
  onCategoryChange,
  categories,
  customBody,
  beforeGrid,
  items = [],
  getItemKey,
  renderItem,
  gridMinWidth = 'md',
  gridGap = 'md',
  emptyTitle,
  emptyHint,
  emptyIcon = 'search',
  canResetFilters = false,
  resetFiltersLabel,
  onResetFilters,
  isTabPanel = true,
}: ResourceCenterProps<TItem, TCategory>): React.JSX.Element {
  const panelId = useId()
  const hasCategories = categories !== undefined && categories.length > 0 && activeCategory !== undefined && onCategoryChange !== undefined
  const showTabPanel = isTabPanel && hasCategories

  const searchNode =
    toolbarRight !== undefined
      ? toolbarRight
      : searchValue !== undefined && onSearchChange !== undefined
        ? (
            <SearchBox
              variant="toolbar"
              size="sm"
              value={searchValue}
              onChange={onSearchChange}
              placeholder={searchPlaceholder}
              ariaLabel={searchAriaLabel}
              clearLabel={clearSearchLabel}
            />
          )
        : undefined

  return (
    <Screen
      topbar
      dataView={dataView}
      className={className}
      icon={icon}
      title={title}
      bodyId={showTabPanel ? panelId : undefined}
      bodyRole={showTabPanel ? 'tabpanel' : undefined}
      actions={actions}
      banner={banner}
      overlays={overlays}
      toolbar={
        <ScreenToolbar label={toolbarLabel} actions={searchNode}>
          {toolbarLeading}
          {hasCategories ? (
            <Tabs
              value={activeCategory}
              onValueChange={(nextValue) => onCategoryChange(nextValue as TCategory)}
              variant="pills"
              size="sm"
            >
              <TabsList aria-label={toolbarLabel}>
                {categories.map((pill) => (
                  <TabsTrigger key={pill.key} value={pill.key} aria-controls={panelId}>
                    <span>{pill.label}</span>
                    <TabCount>{pill.count}</TabCount>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          ) : null}
        </ScreenToolbar>
      }
    >
      {customBody !== undefined ? (
        customBody
      ) : (
        <>
          {beforeGrid}
          {items.length > 0 && getItemKey !== undefined && renderItem !== undefined ? (
            <CardGrid minWidth={gridMinWidth} gap={gridGap}>
              {items.map((item) => (
                <React.Fragment key={getItemKey(item)}>{renderItem(item)}</React.Fragment>
              ))}
            </CardGrid>
          ) : (
            <EmptyState
              prominent
              icon={emptyIcon}
              title={emptyTitle}
              hint={emptyHint}
              hintSubtle
              action={
                canResetFilters && onResetFilters !== undefined && resetFiltersLabel !== undefined ? (
                  <Button size="sm" icon="rotate-ccw" onClick={onResetFilters}>
                    {resetFiltersLabel}
                  </Button>
                ) : undefined
              }
            />
          )}
        </>
      )}
    </Screen>
  )
}
```

- [ ] **Step 4: 将 5 大管理中心迁至 `<ResourceCenter>` 并瘦身抽屉与中心 CSS**

1. **5 中心主视图全部切至 `<ResourceCenter>`**：
   - `NodeCenter.tsx`（197L → ~105L）：直接使用 `<ResourceCenter>` + `createCategoryTabParser`；
   - `SkillCenter.tsx`（367L → ~235L）：通过 `toolbarLeading` 注入节点 `<Select>`、`beforeGrid` 注入作用域诊断与 Skill Kits 状态条；
   - `ProfileCenter.tsx`（426L → ~260L）：通过 `toolbarLeading` 注入 `SegmentedControl`（Profiles | Templates），`templates` 标签经 `customBody` 渲染 `<List>`；
   - `ModelCenter.tsx`（511L → ~335L）：通过 `toolbarLeading` 注入 `SegmentedControl`（Providers | Global Defaults），`defaults` 标签经 `customBody` 渲染 `<GlobalDefaultsPanel>`；
   - `PluginCenter.tsx`（645L → ~420L）：通过 `toolbarLeading` 注入 `SegmentedControl`（Plugins | Core Capabilities），统一两套标签页的过滤与空态复位。
2. **收薄 5 中心模型与大抽屉**：
   - 用 `matchesNormalizedQuery` 替换 `node-center-model.ts`、`skill-center-model.ts`、`profile-center-model.ts`、`model-center-model.ts`、`plugin-center-model.ts`、`core-capability-model.ts` 六处手写 `q.trim().toLowerCase()` 多字段包含检查；
   - 收薄 `NodeDetailDrawer.tsx`（844L → ~580L，将连接命令块与状态徽章抽象为数据驱动段）、`ModelDetailDrawer.tsx`（595L → ~420L）、`CoreCapabilityDetailDrawer.tsx`（375L → ~265L）、`TemplateDetailDrawer.tsx`（363L → ~255L）。
3. **收敛 3 份中心 CSS（`centers.css` 586L、`model-center.css` 111L、`plugin-center.css` 282L）**：
   - 将重复的 `display: flex; align-items: center; gap: ...`、`overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;`、`border: 1px solid var(--border); border-radius: var(--radius-sm);` 替换为 Wave 1 `Utilities.css` 类名（`.flex-row-sm`/`.flex-row-md`/`.flex-col`/`.truncate`/`.surface-hairline`），确保全部 `:hover` 规则位于 `@media (hover: hover)` 内且零插件私有类前缀。

- [ ] **Step 5: 运行 5 大管理中心全套单测与 CSS 边界锁**

Run:
```bash
pnpm --filter @helmx/web typecheck && node scripts/run-tests.mjs packages/web/test/resource-center.test.tsx packages/web/test/node-center.test.ts packages/web/test/skill-center.test.ts packages/web/test/profile-center.test.ts packages/web/test/model-center.test.ts packages/web/test/plugin-detail-drawer.test.ts packages/web/test/plugin-package-ui.test.tsx packages/web/test/host-styles-boundary.test.ts && pnpm check:hygiene
```
Expected: 全部 PASS，0 违规。

- [ ] **Step 6: 提交 Task 5**

```bash
git add packages/web/src/ui/ResourceCenter.tsx packages/web/src/ui/resource-center-model.ts packages/web/src/profiles/ packages/web/src/skills/ packages/web/src/models/ packages/web/src/nodes/ packages/web/src/plugins/ packages/web/src/styles/centers.css packages/web/src/styles/model-center.css packages/web/src/styles/plugin-center.css packages/web/test/resource-center.test.tsx
git commit -m "refactor(web): 抽提泛型 ResourceCenter 收敛五大管理中心与中心 CSS"
```

---

### Task 6 (Track D): `conversation` 时间线/Composer/预览与 9 份对话 CSS 瘦身

**Files:**
- Create: `packages/web/src/conversation/preview-modal/use-blob-resource.ts`（统一 `use-preview-blob-load.ts` 与 `use-workspace-file-preview.ts` 重复的 AbortController + ObjectURL 生命周期 + 错误态管理）
- Modify: `packages/web/src/conversation/preview-modal/{use-preview-blob-load.ts,use-workspace-file-preview.ts}`
- Modify: `packages/web/src/conversation/{MarkdownView.tsx,timeline-model.ts,timeline-helpers.ts,ToolExpandedBody.tsx,standby-model.ts,RightStageShell.tsx,ComposerInputShell.tsx,Composer.tsx,AskDockFields.tsx,ConversationTimeline.tsx,outline-model.ts,TemplateSlotComposer.tsx}`
- Modify: `packages/web/src/styles/{conversation.css,timeline.css,tool-trace.css,composer.css,composer-widgets.css,standby.css,outline.css,markdown.css,preview-surface.css}`（复用 Wave 1 `Utilities.css`；**保留全部 9 个文件路径与 `composer.css` 被 `composer-context-usage.test.tsx` 校验的选择器**；全部 `:hover` 必在 `@media (hover: hover)` 内）
- Test: `packages/web/test/conversation-slim.test.tsx`（Create）+ 回归 `packages/web/test/{tool-expanded-body,ask-dock,template-slot-composer,timeline-workbench-ux,conversation-ux-improvements,composer-context-usage,composer-keybindings,composer-completion,markdown-streaming,standby-pane,workspace-file-preview}.test.*`

**Interfaces:**
- Consumes: `@helmx/ui`（含 `TimelineRow`、`ExecutionCard`、`MarkdownEditor`、`Utilities.css` 类）、`api.ts`（Wave 1 Task 2）、`store-context.ts`（既有 Hook 签名，零耦合 Task 4 内部实现）
- Produces:
  - From `packages/web/src/conversation/preview-modal/use-blob-resource.ts`:
    - `export type BlobResourceState = { status: 'idle' | 'loading' } | { status: 'ready'; blob: Blob; objectUrl: string } | { status: 'error'; error: string }`
    - `export function useBlobResource(enabled: boolean, key: string, fetcher: (signal: AbortSignal) => Promise<Blob>): BlobResourceState`
  - 保留 `conversation/` 中所有被 `shell/`、`lib/`、`App.tsx` 与 `plugin-client-host.ts` 导入的公开符号（`MarkdownView`、`CodeBlockView`、`CodeBlockRenderer`、`matchMarkdownCodeBlock`、`buildSameTreeWorkspacesMap`、`WorkspaceConversationNode`、`getComposerDirtySummary`、`subscribeComposerDirty`、`resetStandbyDrafts`、`resetRecoverableDrafts`、`isConversationArchived`、`DEFAULT_CONVERSATION_WINDOW_LIMIT`、`openStandbyWithFocus`、`mergeContextReferences`、`omnibox-contributor.ts`）100% 签名不变

- [ ] **Step 1: 编写失败测试 `packages/web/test/conversation-slim.test.tsx`**

Create `packages/web/test/conversation-slim.test.tsx`:
```tsx
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { useBlobResource, type BlobResourceState } from '../src/conversation/preview-modal/use-blob-resource.js'

describe('conversation shared useBlobResource lifecycle', () => {
  test('loads blob, creates object URL, aborts in-flight requests on key change, and revokes URL on unmount', async () => {
    const revoked: string[] = []
    let urlCounter = 0
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = () => `blob:test-${++urlCounter}`
    URL.revokeObjectURL = (u: string) => { revoked.push(u) }

    const signals: AbortSignal[] = []
    let latest: BlobResourceState = { status: 'idle' }

    function Probe({ enabled, resourceKey }: { enabled: boolean; resourceKey: string }) {
      latest = useBlobResource(enabled, resourceKey, async (signal) => {
        signals.push(signal)
        return new Blob([resourceKey], { type: 'text/plain' })
      })
      return React.createElement('span', null, latest.status)
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(Probe, { enabled: true, resourceKey: 'a.txt' }))
      })
      assert.equal(latest.status, 'ready')
      if (latest.status === 'ready') assert.equal(latest.objectUrl, 'blob:test-1')

      await act(async () => {
        root.render(React.createElement(Probe, { enabled: true, resourceKey: 'b.txt' }))
      })
      assert.equal(signals[0]?.aborted, true)
      assert.deepEqual(revoked, ['blob:test-1'])

      await act(async () => {
        root.unmount()
      })
      assert.deepEqual(revoked, ['blob:test-1', 'blob:test-2'])
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      container.remove()
    }
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/web/test/conversation-slim.test.tsx
```
Expected: FAIL（`use-blob-resource.ts` 尚不存在）。

- [ ] **Step 3: 实现 `use-blob-resource.ts` 并收薄 `conversation/` 核心大文件与 9 份对话 CSS**

1. Create `packages/web/src/conversation/preview-modal/use-blob-resource.ts`:
```ts
import { useEffect, useRef, useState } from 'react'
import { errorText } from '../../lib/error-text.js'

export type BlobResourceState =
  | { readonly status: 'idle' | 'loading' }
  | { readonly status: 'ready'; readonly blob: Blob; readonly objectUrl: string }
  | { readonly status: 'error'; readonly error: string }

export function useBlobResource(
  enabled: boolean,
  key: string,
  fetcher: (signal: AbortSignal) => Promise<Blob>,
): BlobResourceState {
  const [state, setState] = useState<BlobResourceState>({ status: 'idle' })
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  useEffect(() => {
    if (!enabled) {
      setState({ status: 'idle' })
      return
    }
    const controller = new AbortController()
    let activeUrl: string | null = null
    setState({ status: 'loading' })

    void fetcherRef.current(controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return
        activeUrl = URL.createObjectURL(blob)
        setState({ status: 'ready', blob, objectUrl: activeUrl })
      },
      (err: unknown) => {
        if (controller.signal.aborted) return
        setState({ status: 'error', error: errorText(err) })
      },
    )

    return () => {
      controller.abort()
      if (activeUrl !== null) URL.revokeObjectURL(activeUrl)
    }
  }, [enabled, key])

  return state
}
```
2. 让 `use-preview-blob-load.ts` 与 `use-workspace-file-preview.ts` 直接复用 `useBlobResource`（消除两处 ~260L 重复的 AbortController / URL.revokeObjectURL / 竞态守卫代码）。
3. 收薄高行数核心模块（100% 保持外部导出与渲染语义）：
   - `MarkdownView.tsx`（1,196L → ~840L）：将产物链接/工作区文件链接/技能胶囊三类内联链接解析收敛为统一 `resolveInlineLinkDescriptor` 表驱动解析；
   - `timeline-model.ts`（1,120L → ~780L）+ `timeline-helpers.ts`（600L → ~420L）：合并重复的 `ConversationEntry` 块提取与时间线条目归并循环；
   - `ToolExpandedBody.tsx`（903L → ~620L）：用声明式 `SectionBlock` 组件统一参数/标准输出/标准错误/产物截断展开与全文回填样板；
   - `standby-model.ts`（900L → ~630L）：收敛重复的草稿序列化、规范化与字段对比辅助；
   - `ComposerInputShell.tsx`（790L → ~560L）+ `Composer.tsx`（738L → ~520L）+ `RightStageShell.tsx`（796L → ~570L）+ `AskDockFields.tsx`（706L → ~480L）：将重复的字段/控件/工具栏 pill 分支收口为声明式渲染数组；
   - `outline-model.ts`（718L → ~500L）+ `TemplateSlotComposer.tsx`（593L → ~420L）：去重标题/槽位解析辅助。
4. 同步收薄 9 份对话 CSS（`composer.css` 1,480L、`markdown.css` 1,082L、`timeline.css` 1,017L、`conversation.css` 487L、`composer-widgets.css` 459L、`tool-trace.css` 390L、`standby.css` 255L、`outline.css` 236L、`preview-surface.css` 94L，共 4,954L → ~4,000L）：将重复布局/截断/边框规则迁移至 Wave 1 `Utilities.css` 类名，确保所有 `:hover` 均在 `@media (hover: hover)` 内。

- [ ] **Step 4: 运行对话与 Composer 关联测试及样式边界检查**

Run:
```bash
pnpm --filter @helmx/web typecheck && node scripts/run-tests.mjs packages/web/test/conversation-slim.test.tsx packages/web/test/tool-expanded-body.test.tsx packages/web/test/ask-dock.test.tsx packages/web/test/template-slot-composer.test.tsx packages/web/test/timeline-workbench-ux.test.tsx packages/web/test/conversation-ux-improvements.test.tsx packages/web/test/composer-context-usage.test.tsx packages/web/test/composer-keybindings.test.tsx packages/web/test/standby-pane.test.tsx packages/web/test/workspace-file-preview.test.tsx packages/web/test/host-styles-boundary.test.ts && pnpm check:hygiene
```
Expected: 全部 PASS，0 违规。

- [ ] **Step 5: 提交 Task 6**

```bash
git add packages/web/src/conversation/ packages/web/src/styles/conversation.css packages/web/src/styles/timeline.css packages/web/src/styles/tool-trace.css packages/web/src/styles/composer.css packages/web/src/styles/composer-widgets.css packages/web/src/styles/standby.css packages/web/src/styles/outline.css packages/web/src/styles/markdown.css packages/web/src/styles/preview-surface.css packages/web/test/conversation-slim.test.tsx
git commit -m "refactor(web): 收薄 conversation 时间线/Composer/预览与 9 份对话 CSS"
```

---

### Task 7 (Track E): `omnibox`、`shell` 与 6 份外壳 CSS 瘦身

**Files:**
- Modify: `packages/web/src/omnibox/{ranker.ts,matcher.ts,use-omnibox-catalog.ts,OmniboxModal.tsx,use-omnibox-search.ts}`
- Create: `packages/web/src/omnibox/OmniboxChrome.tsx`（合并 `OmniboxHeader.tsx` 106L + `OmniboxScopeBar.tsx` 74L + `OmniboxFooter.tsx` 71L + `OmniboxPreview.tsx` 59L，消除 4 个碎片小文件的重复 props 定义；仅导 PascalCase 组件与 TS 类型以符合 Fast Refresh）
- Delete: `packages/web/src/omnibox/{OmniboxHeader,OmniboxScopeBar,OmniboxFooter,OmniboxPreview}.tsx`
- Modify: `packages/web/src/shell/{workspace-tabs-model.ts,SidebarConversationList.tsx,Sidebar.tsx,sidebar-model.ts,shortcuts-model.ts,use-version-watcher.ts}`
- Modify: `packages/web/src/styles/{shell.css,navigation.css,modals.css,overlays.css,forms.css,overview.css}`（复用 Wave 1 `Utilities.css`；**严禁触碰** `packages/web/src/styles.css` 与 `responsive.css`）
- Test: `packages/web/test/omnibox-shell-slim.test.ts`（Create）+ 回归 `packages/web/test/{omnibox-model,omnibox-modal,workspace-tabs,sidebar-spaces,use-version-watcher,attention-model,mobile-drawer,shell-modals}.test.*`

**Interfaces:**
- Consumes: `@helmx/ui`（含 `Utilities.css` 类）、`store-context.ts`（既有 Hook 签名）、`api.ts`（Wave 1 Task 2）
- Produces:
  - `packages/web/src/omnibox/ranker.ts` 新增内部/导出辅助 `buildQuotaSection(spec)` 统一 Sync/Async 分段裁切与去重逻辑，保持 `buildOmniboxView`、`ALL_SCOPE_QUOTAS`、`DEDICATED_SCOPE_SYNC_LIMIT`、`DEDICATED_SCOPE_ASYNC_LIMIT` 等全部导出签名 100% 不变
  - `packages/web/src/shell/workspace-tabs-model.ts` **100% 保持 Task 4 消费的全部 22 个导出函数与类型签名不变**（`activateWorkspaceTab`、`applyWorkspaceTabDynamicMeta`、`closeWorkspaceTabSet`、`collectMissingWorkspaceTabStatusDocs`、`collectScreenItemStatusDocKeys`、`createEmptyWorkspaceTabsState`、`demotePreCatalogMultiDocBaseTabs`、`hasPersistedWorkspaceTabsChanged`、`isPluginRightStageFramePruned`、`isRightStageFramePruned`、`isWorkspaceTabKeyPruned`、`isWorkspaceTargetPruned`、`pinWorkspaceTab`、`reconcileWorkspaceTabsCatalog`、`rekeyPreCatalogScreenTabs`、`reopenClosedWorkspaceTab`、`reorderWorkspaceTab`、`resolvePrimaryNewTopicProfileId`、`resolveWorkspaceTabGroup`、`resolveWorkspaceTabTarget`、`seedSinglePreviewWorkspaceTab`、`syncWorkspacePrimaryTarget`、`targetToWorkspaceTabKey`、`WorkspaceTabsCatalog`、`WorkspaceTabsControllerState`）

- [ ] **Step 1: 编写失败测试 `packages/web/test/omnibox-shell-slim.test.ts`**

Create `packages/web/test/omnibox-shell-slim.test.ts`:
```ts
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { buildQuotaSection } from '../src/omnibox/ranker.js'
import type { OmniboxItem } from '../src/omnibox/types.js'

function makeItem(id: string): OmniboxItem {
  return {
    id,
    kind: 'page',
    scope: 'pages',
    group: 'pages',
    title: id,
    searchTerms: { primary: [id] },
    intent: { type: 'navigate', target: { kind: 'overview' } },
  }
}

describe('Omnibox buildQuotaSection shared quota & dedup pipeline', () => {
  test('deduplicates against seenIds, records totalCount before Top-K truncation, enforces quota cap, and omits empty sections', () => {
    const seen = new Set<string>(['already'])
    const section = buildQuotaSection({
      key: 'pages',
      zone: 'sync',
      items: [makeItem('already'), makeItem('p1'), makeItem('p2'), makeItem('p3')],
      quota: 2,
      seenIds: seen,
      viewAllScope: 'pages',
    })
    assert.ok(section !== null)
    assert.deepEqual(section.items.map((x) => x.id), ['p1', 'p2'])
    assert.equal(section.totalCount, 3)
    assert.equal(section.viewAllScope, 'pages')
    assert.equal(seen.has('p1'), true)
    assert.equal(seen.has('p2'), true)
    assert.equal(seen.has('p3'), false)

    const empty = buildQuotaSection({
      key: 'commands',
      zone: 'sync',
      items: [makeItem('p1')],
      quota: 4,
      seenIds: seen,
    })
    assert.equal(empty, null)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/web/test/omnibox-shell-slim.test.ts
```
Expected: FAIL（`buildQuotaSection` 尚未导出）。

- [ ] **Step 3: 实现 `buildQuotaSection` 并收薄 `omnibox/`、`shell/` 与 6 份外壳 CSS**

1. 在 `packages/web/src/omnibox/ranker.ts` 导出并全面采用 `buildQuotaSection` 替换 7 处重复的配额截断 + `seenIds` 去重 + `totalCount` 统计 + 非空压入块：
```ts
export function buildQuotaSection(input: {
  readonly key: OmniboxSection['key']
  readonly zone: OmniboxSection['zone']
  readonly items: ReadonlyArray<OmniboxItem>
  readonly quota: number
  readonly seenIds: Set<string>
  readonly sectionId?: string
  readonly title?: string
  readonly icon?: string
  readonly count?: number
  readonly viewAllScope?: OmniboxSection['viewAllScope']
  readonly filterToSurfaceAction?: OmniboxSection['filterToSurfaceAction']
  readonly directoryAction?: OmniboxSection['directoryAction']
}): OmniboxSection | null {
  if (input.quota <= 0 || input.items.length === 0) return null
  const eligible = input.items.filter((item) => !input.seenIds.has(item.id))
  if (eligible.length === 0) return null
  const picked = eligible.slice(0, input.quota)
  for (const item of picked) input.seenIds.add(item.id)
  return {
    key: input.key,
    zone: input.zone,
    items: picked,
    totalCount: eligible.length,
    ...(input.sectionId !== undefined ? { sectionId: input.sectionId } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
    ...(input.count !== undefined ? { count: input.count } : {}),
    ...(input.viewAllScope !== undefined ? { viewAllScope: input.viewAllScope } : {}),
    ...(input.filterToSurfaceAction !== undefined ? { filterToSurfaceAction: input.filterToSurfaceAction } : {}),
    ...(input.directoryAction !== undefined ? { directoryAction: input.directoryAction } : {}),
  }
}
```
2. 收薄 `omnibox/ranker.ts`（1,369L → ~860L）、`matcher.ts`（769L → ~520L，合并重复的词元匹配与权重累加辅助）、`use-omnibox-catalog.ts`（569L → ~380L），并合并 `OmniboxHeader`/`OmniboxScopeBar`/`OmniboxFooter`/`OmniboxPreview` 4 个碎片小组件至 `OmniboxChrome.tsx`（Fast Refresh 合规，仅导组件与类型）。
3. 收薄 `shell/workspace-tabs-model.ts`（2,413L → ~1,750L，在不改变任何导出函数名/签名与状态转移语义的前提下，合并 5 种 primaryTarget 的重复元数据构建表、prune 断言辅助与持久化序列化样板）、`SidebarConversationList.tsx`（1,116L → ~820L）、`Sidebar.tsx`（1,034L → ~760L）、`sidebar-model.ts`（648L → ~480L）、`shortcuts-model.ts`（590L → ~440L）、`use-version-watcher.ts`（552L → ~410L）。
4. 收薄 6 份外壳 CSS（`navigation.css` 1,081L、`shell.css` 830L、`modals.css` 780L、`overview.css` 565L、`overlays.css` 227L、`forms.css` 116L，共 3,599L → ~2,950L），用 Wave 1 `Utilities.css` 类替代重复布局/截断规则，所有 `:hover` 严格位于 `@media (hover: hover)` 内。

- [ ] **Step 4: 运行 Omnibox 与 Shell 关联单测与样式边界检查**

Run:
```bash
pnpm --filter @helmx/web typecheck && node scripts/run-tests.mjs packages/web/test/omnibox-shell-slim.test.ts packages/web/test/omnibox-model.test.ts packages/web/test/omnibox-modal.test.tsx packages/web/test/workspace-tabs.test.tsx packages/web/test/sidebar-spaces.test.tsx packages/web/test/use-version-watcher.test.tsx packages/web/test/attention-model.test.ts packages/web/test/mobile-drawer.test.tsx packages/web/test/shell-modals.test.ts packages/web/test/host-styles-boundary.test.ts && pnpm check:hygiene
```
Expected: 全部 PASS，0 违规。

- [ ] **Step 5: 提交 Task 7**

```bash
git add packages/web/src/omnibox/ packages/web/src/shell/ packages/web/src/styles/shell.css packages/web/src/styles/navigation.css packages/web/src/styles/modals.css packages/web/src/styles/overlays.css packages/web/src/styles/forms.css packages/web/src/styles/overview.css packages/web/test/omnibox-shell-slim.test.ts
git commit -m "refactor(web): 收薄 omnibox/shell 视图与 6 份外壳 CSS"
```

---

## Wave 3: 独立集成合拢、高 ROI 前端测试表驱动收敛与全量验收

### Task 8: 合拢 Wave 2 五条轨道、前端测试高 ROI 收薄与 `HELMX_CLEAN_DIST=1 pnpm verify`

**Files:**
- Create: `packages/web/test/helpers/center-harness.ts`（统一 5 大管理中心测试的 `renderCenterWithStore` / `clickCategoryTab` / `fillToolbarSearch` 共享夹具，消除 5 个中心测试文件中重复的 `makeTestStore` + `HelmxStoreProvider` + DOM 挂载/清理样板）
- Modify (高 ROI 测试表驱动与共享夹具收薄 — **零删减 E2E/DOM 交互与安全/基线断言**):
  - `packages/web/test/{workspace-tabs.test.tsx,sse-resume.test.tsx,skill-center.test.ts,ask-dock.test.tsx,tool-expanded-body.test.tsx,template-slot-composer.test.tsx,omnibox-model.test.ts,plugin-detail-drawer.test.ts,node-center.test.ts,profile-center.test.ts,model-center.test.ts,attention-model.test.ts,url-hash.test.ts,conversation-ux-improvements.test.tsx,timeline-workbench-ux.test.tsx,notes-client-vault-attachments.test.tsx,notes-client-editor.test.tsx,notes-client-interactions.test.tsx,swarm-client-panel-interactions.test.tsx,swarm-client-interactions.test.tsx}`
  - `packages/ui/test/{tab-strip.test.tsx,light-primitives.test.ts,markdown-editor.test.tsx,ui-state.test.tsx,primitives.test.ts,radix-tabs.test.ts,tab-switcher.test.tsx}`
  - `packages/plugin-client/test/{sdk-contract.test.ts,model-picker.test.ts,directory-picker.test.ts,schema-field-control.test.ts}`
- **硬锁定只读文件（严禁修改或削弱）**：
  - `packages/web/test/protocol-persistence-baseline.test.ts`
  - `packages/hub/test/capability-baseline.integration.test.ts` 及 `packages/hub/test/fixtures/capability-baseline.json`
  - `packages/cli/test/scripts/cli-plugin-sdk-types.test.ts`
  - `packages/kernel/test/package-boundaries.test.ts`
  - `packages/ui/test/ui-styles-boundary.test.ts`
  - `packages/web/test/host-styles-boundary.test.ts`

**Interfaces:**
- Consumes: Wave 1（Task 1 + Task 2）与 Wave 2（Tasks 3–7）全部交付成果
- Produces:
  - `packages/web/test/helpers/center-harness.ts` 导出：
    - `export interface MountedCenterHandle { readonly container: HTMLDivElement; readonly store: HelmxExternalStore; rerender(element: React.ReactElement): Promise<void>; unmount(): Promise<void> }`
    - `export async function mountWithTestStore(element: React.ReactElement, overrides?: TestStoreOverrides): Promise<MountedCenterHandle>`
  - SP-5 完整集成提交，且全量 `HELMX_CLEAN_DIST=1 pnpm verify` 全绿

- [ ] **Step 1: 在独立集成 Worktree 合拢最新 `main` 与 Wave 2 五条轨道分支**

Run:
```bash
git status --short
git merge --no-ff <track-a-branch> <track-b-branch> <track-c-branch> <track-d-branch> <track-e-branch>
pnpm install --prefer-offline && pnpm build
```
Expected: 因 Wave 2 文件所有权严格无交集，合并零冲突，`pnpm build` 退出码 `0`。

- [ ] **Step 2: 抽取 `packages/web/test/helpers/center-harness.ts` 共享夹具**

Create `packages/web/test/helpers/center-harness.ts`（注意：消费方测试文件首行须照例 `import './helpers/register-happy-dom.js'`，本模块直接复用 `HostStoreProviders({ value: store })` 真实宿主端口栈）：
```ts
import './register-happy-dom.js'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { HostStoreProviders } from './host-store.js'
import { makeTestStore, type TestStoreOverrides } from './store.js'

export interface MountedCenterHandle {
  readonly container: HTMLDivElement
  readonly store: HelmxExternalStore
  rerender: (element: React.ReactElement) => Promise<void>
  unmount: () => Promise<void>
}

export async function mountWithTestStore(
  element: React.ReactElement,
  overrides: TestStoreOverrides = {},
): Promise<MountedCenterHandle> {
  const store = makeTestStore(overrides)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  const render = async (next: React.ReactElement) => {
    await act(async () => {
      root.render(React.createElement(HostStoreProviders, { value: store }, next))
    })
  }
  await render(element)
  return {
    container,
    store,
    rerender: render,
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      store.dispose()
    },
  }
}
```

- [ ] **Step 3: 执行高 ROI 前端测试表驱动收敛（保全部真实交互与安全断言）**

按三组收敛重复样板（**绝不删除** 任何端到端交互路径、焦点归还、ARIA 键盘导航、401/409 错误处理或持久化断言；且严格遵守 `check:hygiene` 六红线：禁 `node:test`、禁无理由 `skip`、DOM 比较用 `assert.ok(a === b)`）：
1. **`packages/web/test/`（目标净减 ~32k~42kL）**：
   - 将 5 大中心测试（`skill-center` 2,271L、`plugin-detail-drawer` 1,718L、`node-center` 1,642L、`profile-center` 1,313L、`model-center` 1,201L）迁至 `mountWithTestStore` 共享夹具，并用 `test.each` 表驱动分类筛选、搜索空态、重置筛选与 URL Hash 双向同步用例；
   - 将 `workspace-tabs.test.tsx`（3,605L）、`sse-resume.test.tsx`（2,496L）、`ask-dock.test.tsx`（2,091L）、`tool-expanded-body.test.tsx`（1,873L）、`omnibox-model.test.ts`（1,797L）、`attention-model.test.ts`（1,422L）、`url-hash.test.ts`（1,148L）中逐条复制粘贴的边界输入矩阵收敛为 `test.each` 表驱动用例；
   - 将 `notes-client-*.test.tsx`（3 份共 5,117L）与 `swarm-client-*.test.tsx`（2 份共 3,100L）中重复的面板挂载与事件触发样板收拢到各自 `test/helpers/{notes,swarm}-client-harness.ts`。
2. **`packages/ui/test/`（目标净减 ~4.5k~6.0kL）**：
   - 用 `test.each` 表驱动 `tab-strip.test.tsx`（1,880L）、`light-primitives.test.ts`（1,880L）、`markdown-editor.test.tsx`（1,361L）、`ui-state.test.tsx`（1,162L）、`primitives.test.ts`（1,030L）、`radix-tabs.test.ts`（981L）、`tab-switcher.test.tsx`（920L）中的变体/尺寸/快捷键矩阵用例。
3. **`packages/plugin-client/test/`（目标净减 ~1.5k~2.2kL）**：
   - 将 `sdk-contract.test.ts`（2,451L）中重复的端口转发校验与缺省端口显式抛错断言表驱动化，收薄 `model-picker.test.ts`（964L）、`directory-picker.test.ts`（664L）、`schema-field-control.test.ts`（499L）中重复的测试数据构造。

- [ ] **Step 4: 运行全量双基线锁 + 离线 SDK 类型锁 + `HELMX_CLEAN_DIST=1 pnpm verify`**

Run:
```bash
node scripts/run-tests.mjs \
  packages/web/test/protocol-persistence-baseline.test.ts \
  packages/hub/test/capability-baseline.integration.test.ts \
  packages/cli/test/scripts/cli-plugin-sdk-types.test.ts \
  packages/kernel/test/package-boundaries.test.ts \
  packages/ui/test/ui-styles-boundary.test.ts \
  packages/web/test/host-styles-boundary.test.ts
```
随后在集成 worktree 运行全量一键验收（前台执行，不丢后台）：
```bash
HELMX_CLEAN_DIST=1 pnpm verify
```
Expected:
- 全部 6 个核心基线/边界/离线类型测试 PASS；
- `HELMX_CLEAN_DIST=1 pnpm verify`（`build` + `typecheck:only` + `lint` + `check:hygiene` + `test:all:run`）退出码 `0`；
- 核实三包实测净减行数并记录在提交说明中。

- [ ] **Step 5: 提交 Task 8 并核算 SP-5 实测减重**

```bash
git add packages/web/test/ packages/ui/test/ packages/plugin-client/test/
git commit -m "test(frontend): 抽取共享夹具并表驱动收敛三包高冗余测试"
```

---

## Self-Review Checklist

1. **Spec Coverage（对照 `docs/superpowers/specs/2026-12-08-codebase-halving-design.md` v4 §2、§3、§4.2）**：
   - 唯一新增依赖仅 `zustand`（`@helmx/web`），零 Tailwind v4 / Hono / LightningCSS / `.node` 原生二进制 → ✅ Task 4 显式锁定。
   - Web 状态迁至 Zustand，100% 保留 `workspace-tabs-model` / `right-stage-model` / `url-hash-model` 业务转移规则、`helmx:state:v1:` 存储键、`local`/`session`/`hybrid` 三层、`conv:<id>` 自动 GC 与 `protocol-persistence-baseline.test.ts` → ✅ Task 4 + Task 8 显式锁定。
   - 用 SP-2 `createCoreRpcClient` 替换 932L `packages/web/src/lib/api.ts`，保全部 4 个非核心二进制/动作端点与 `ApiClientError` → ✅ Task 2 完整给出实现代码与线格式测试对齐。
   - 5 大管理中心（`profiles`/`skills`/`models`/`nodes`/`plugins`）抽泛型 `<ResourceCenter>`（`<Screen toolbar>` + `540px DetailDrawer`、零 Emoji、Fast Refresh 合规）并瘦身 `conversation` 与 `omnibox`/`shell` → ✅ Tasks 5、6、7 全覆盖。
   - `@helmx/ui` 与 `@helmx/plugin-client` 去重瘦身（`MarkdownEditor`、`TabStrip`/`TabSwitcherDialog`、`primitives/` 碎片合并、`ModelPicker`/`DirectoryPickerModal`/`SchemaFieldControl`），100% 锁死 `@helmx/ui` 零插件依赖、`UI_SHARED_EXPORTS + UI_HOST_EXPORTS` 1:1 双向锁、`PLUGIN_CLIENT_SHARED_EXPORTS` 与 `cli-plugin-sdk-types.test.ts` → ✅ Tasks 1、3、8 全覆盖。
   - 纯 CSS 同批瘦身：不加 `<Row>`/`<Surface>` React 组件，仅扩充 `@layer ui-primitives` 的 `Utilities.css`，保留 4 层 `@layer`、`≥ 20` 个 `ui` CSS 文件、测试直读路径与 `@media (hover: hover)` 卫生 → ✅ Tasks 1、5、6、7 全覆盖。
   - 高 ROI 前端测试收敛（不削弱 E2E/DOM 与双基线锁）→ ✅ Task 8 全覆盖。
2. **Placeholder Scan**：全文零 `TBD`/`TODO`/`implement later`/`Similar to Task N` 占位符，所有核心接口、失败测试、实现代码与验收命令均直接落地可执行。
3. **Type & Ownership Consistency**：
   - `CoreRpcError` / `ApiClientError`、`HelmxZustandStore` / `HelmxExternalStore.zustand`、`ResourceCenter` / `ResourceCategoryPill` / `createCategoryTabParser`、`useBlobResource`、`buildQuotaSection`、`resolveInitialDirectoryProbe`、`buildResourceSelectOptions`、`orderTabsByMru` / `buildTabDisplayGroups`、`mountWithTestStore` 前后签名 100% 一致；
   - Wave 1（2 轨）与 Wave 2（5 轨，含 `packages/web/src/styles/` 18 份 CSS 精确 3/9/6 划分）文件所有权两两交集为空（$\emptyset$）。
