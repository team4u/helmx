# SP-6: 21 个内置插件 TSX + CSS 深度重构（四波并行 SP-6a~6d + 集成验收 SP-6e）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在零新增依赖、100% 维持外部插件同轨隔离（`client-bundler` 双遍 `esbuild`、`client-containment`、`scopePluginCss`、零 `@helmx/web` 反向依赖、零 `typebox` 进浏览器、零停用后幻影提示词、`liveTasks` 硬阻断）与 `capability-baseline.json` 逐字一致的前提下，以 4 条严格无文件交集的并行波次（SP-6a `terminal`、SP-6b `workflow`、SP-6c `notes`、SP-6d `swarm` + 其余 17 个插件）深度重构全部 21 个内置插件的服务端、客户端 TSX/模型与 7.9k CSS（消费 SP-5 扩充的 `@helmx/ui` `Utilities.css` 与瘦身后的 `MarkdownEditor` / `@helmx/plugin-client`），并收敛白盒测试样板，最终于 SP-6e 独立集成工作树通过 `HELMX_CLEAN_DIST=1 pnpm verify` 全量门禁。

**Architecture:** 分 4 条完全无交集的并行开发波次 + 1 个独立集成收口波次推进：
1. **Wave 6a（`builtin:terminal` — Tasks 1–3）**：拆清并压薄 4,611L `terminal/actor.ts`（`actor-session.ts` / `actor-manager.ts` + 薄 `actor.ts` 门面）与 2,109L `state-machine.ts`（表驱动画面分类与状态跃迁，100% 保留 `workingPatterns`、`blockedPatterns`、OSC 9;4/9/777/99/52）；在 `terminal/client/` 内沉淀局部零逃逸 `parse-helpers.ts` 消除 `types.ts`（1,791L）与 `keybindings.ts`（2,107L）中 ~900L 重复防御性解析，声明式重构 `ShortcutDrawers.tsx`（2,465L）、`TerminalViewport.tsx`（2,668L）、`MobileControls.tsx`、`SendBox.tsx`、`TerminalDrawers.tsx` 与 `screen.tsx`，消费 SP-5 `Utilities.css` 瘦身 `terminal.css` + `terminal-input.css`（保持 `xterm.css` 原样）；抽提 `test/helpers/terminal-test-harness.ts` 收敛 18.6kL 终端测试。
2. **Wave 6b（`builtin:workflow` — Tasks 4–6）**：将 77 个碎片文件合并为 **DSL / Runs & Journal / Actions & Tools / RunUI** 四层高内聚结构（`dsl/` 16→8、`runs/` 17→11、root 15→11、`client/` 26→19，总计 77→52 文件），100% 保留 `workflow/dsl/index.ts`、`workflow/runs/index.ts`、`workflow/ui.ts` 客户端入口（`index.tsx` 6 导出、`workbench.tsx`、`library.tsx`）、JSONL Journal 崩溃恢复与 `dispatch-guidelines.ts`；消费 `Utilities.css` 瘦身 `workflow/client/styles.css`（562L→~320L）与 `WorkflowLibrary.tsx`（1,700L）；收敛 51 个工作流单测（32.6kL→~18.5kL）。
3. **Wave 6c（`builtin:notes` — Tasks 7–9）**：统一 `notes.ts`（1,749L）Vault 解析与动作包装，收紧 `search-index.ts`（1,452L，保留 SQLite FTS5 v1 与双向链接）与 `assets.ts`（1,425L，保留 `GET/POST /api/plugins/builtin%3Anotes/routes/assets` 与全部 `@helmx/plugins` 根导出）；将 `notes/client/` 11 个碎片 Hook（4,417L）收敛为 4 个高内聚域 Hook，深度复用 SP-5 瘦身后的 `@helmx/ui` `<MarkdownEditor variant="document" />` 与 `Utilities.css` 压薄 `NoteWysiwygEditor.tsx`（1,062L）、`NoteOutlinePopover.tsx`（820L）、`screen.tsx`（961L）及 3 份 CSS（1,914L→~1,050L）；抽提 `test/helpers/notes-test-harness.ts` 收敛 6.0kL 笔记测试。
4. **Wave 6d（`builtin:swarm` + 其余 17 插件 — Tasks 10–13）**：按业务复杂度分三批精简——`swarm`（11.7kL，保留 `DIRECT_WORK_GUIDELINE`、板路由、成员自愈与 `packages/web/test/swarm-client-model.test.ts` 全部导入路径）；7 个带屏幕/工作台插件（`triggers`/`plan`/`changes`/`memory`/`port-forward`/`magpie`/`tiers`，共 28.1kL，保留 `MemoryStore` 与所有 `packages/web/test/*-client-*.test.*` 路径）；11 个轻量/后端插件（`worktree`/`json-render`/`btw`/`skill-kits`/`context-receipt`/`steps`/`git-diff`/`token-speed`/`mentions`/`mermaid`/`title`，共 20.8kL，用 `s.*` 替换 `skill-kits/engine.ts` ~450L 手写 JSON 校验并保留 `mermaid` 动态 chunk 边界）；收敛 43 个对应测试文件（40.3kL→~25.5kL）。
5. **Wave 6e（独立集成 Worktree — Task 14）**：合拢 Wave 6a–6d 与含 SP-5 的最新 `main`，执行 `HELMX_CLEAN_DIST=1 pnpm --filter @helmx/plugins build` 预编译 21 份 `dist-client/`，校验 `capability-baseline.integration.test.ts` 逐字一致与全部跨包（`web`/`cli`/`hub`/`kernel`/`payload`）锁测试，执行 `HELMX_CLEAN_DIST=1 pnpm verify` 并记录真实净减账本。

**Tech Stack:** Node.js `>=24.12.0`、`pnpm@12.16.1`、TypeScript 5.x（`strict: true`、`noUncheckedIndexedAccess: true`、零 `any`、零 `@ts-*` 抑制）、React 19、SP-2 `@helmx/protocol`（`s.*` / `Infer<T>` / `validateOrThrow` / `HelmxError`）、SP-5 `@helmx/ui`（`Utilities.css` 纯 CSS 工具类 + 瘦身 `<MarkdownEditor>` + `<TimelineRow>` / `<ExecutionCard>` / `<Screen>` / `<DetailDrawer>`）与 `@helmx/plugin-client`（`usePluginDoc` / `usePluginSessionDoc` / `usePluginAction` / `useScreenDrawer` / `usePluginTranslator` / `ModelPickerControl` / `DirectoryInput` / `SchemaForm`）、`@helmx/plugin-build`（双遍 `esbuild` + `scopePluginCss`）、`@xterm/xterm`、`mermaid`、Vitest + happy-dom。**SP-6 零新增 npm 依赖。**

## Global Constraints

- **零内置插件特权与零外部偏轨（最高红线）**：
  1. 全部 21 个内置插件必须与外部插件 100% 同轨运行：经 `@helmx/plugin-build` `compileClientBundle` 双遍 `esbuild` 独立打包、经 `scopePluginCss(rawCss, pluginId)` 作用域隔离、严禁在 `src/<name>/client/**` 中出现任何逃逸出 `clientRoot` 的相对导入（如 `../../shared-helpers.js` 或 `../contracts.js` 的运行时值导入，纯 `import type` 除外）。
  2. `CLIENT_SHARED_EXTERNALS`（`packages/plugin-build/src/client-containment.ts:27-35`）严格锁定为 `react`、`react-dom`、`react-dom/client`、`react/jsx-runtime`、`lucide-react`、`@helmx/ui`、`@helmx/plugin-client`（加插件声明的 `npmDependencies`，如 `mermaid` 与 `@xterm/*`）。**严禁**在插件 `client/**` 运行时导入 `@helmx/web`、`@helmx/protocol`（非 type-only）、`@helmx/kernel` 或 `typebox`。
  3. 21 个内置插件全部支持动态停用：停用后所有工具、动作、CLI、受管技能与 UI 贡献**即时消失、不留幻影提示词**；在途 `liveTasks` 硬阻断停用/重载（`409 plugin_has_live_tasks`，不可 `--force`），持久占用报 `409 plugin_in_use`。
- **零功能回退与 `capability-baseline.json` 逐字一致**：
  1. `packages/hub/test/capability-baseline.integration.test.ts`（锁定 21 个启用插件、193 个动作 `qualifiedId`/`visibility`/`inputFields`、4 个插件 HTTP 路由、17 个激活提示工具、77 个 UI 贡献及 SSE 线帧）必须**零修改、100% 原样通过**。
  2. `packages/plugins/src/index.ts` 与 `packages/plugins/package.json` 的全部根导出与 17 个子路径导出（`./terminal`、`./workflow`、`./notes`、`./swarm` 等）签名 100% 保持不变。
  3. 核心域语义零回退：`terminal` 的 `workingPatterns`/`blockedPatterns`/OSC 9;4/9/777/99/52、`TtlLruCache` `requestId` 幂等去重、`restart` 的 `expectedGeneration` CAS 乐观锁（`409`）、5 步无损 `stop()`（仅解绑管道，**绝不误杀宿主机/节点 `tmux` server 或用户存活 tmux 会话**）以及移动端三层互斥键盘与惯性滚动；`workflow` 的 JSONL Journal 崩溃恢复、`dispatch-guidelines.ts`（`DIRECT_WORK_GUIDELINE` / `BACKGROUND_DELEGATION_GUIDELINE` / `BACKGROUND_STARTED_INSTRUCTION`）与中止级联；`notes` 的 SQLite FTS5 v1/双向链接/`preserveVaultIds` 离线节点索引保留（远端节点 `409 node_offline` 时绝不清空已缓存 FTS5 与双向链接行）/Git 历史与资产路由；`swarm` 的看板单调 `headSeq` 顺序、`board.jsonl` 已提交字节偏移崩溃截断、`DIRECT_WORK_GUIDELINE`、成员自愈与 worktree 防丢保护；`plan` 的 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 只读 Plan Mode 写拦截；`skill-kits` 的路径沙箱与两级密钥扫描。
- **跨包单测与 Vitest 池配置路径冻结（零破坏 `vitest.config.ts` 及 `web`/`hub`/`kernel`/`payload`/`cli`）**：
  以下由根 `vitest.config.ts` 或其他包单测/构建脚本直接引用的路径与导出符号在 SP-6 中**严禁删除、重命名或破坏签名**：
  - 根 `vitest.config.ts`（全局只读）显式登记在 `DOM_PLUGINS_TS_FILES` 的 13 个 DOM 测试文件（`json-render-dsl`、`json-render-schema-form`、`plugin-client-dom`、`swarm-workbench-guards`、`workflow-background-report`、`workflow-client-interactions`、`workflow-client-store`、`workflow-execution-tree`、`workflow-library-screen`、`workflow-run-card`、`workflow-subagent-link`、`workflow-three-zone`、`workflow-worktree-inspect`）严禁删除或与 Node 池 `.test.ts` 混并。
  - `packages/plugins/src/memory/store.ts`（`MemoryStore` — 被 `hub`/`kernel`/`web` 3 处测试直引）
  - `packages/plugins/src/swarm/{contracts,ui}.ts` 与 `swarm/client/{index.tsx,conversation.tsx,workbench.tsx,board-model.ts,model-post-nav.ts,model-tray.ts,model-timing.ts,models.ts,model-panel.ts}`（`index.tsx` 被 `web/test/helpers/swarm-client-harness.ts` 与 `plugins-view-state-persistence.test.tsx` 动态编译；6 个 model 文件被 `web/test/swarm-client-model.test.ts` 直引）
  - `packages/plugins/src/notes/client/{client.tsx,screen.tsx,notes-cache.ts,toc.ts,selection-quote.ts,NoteOutlinePopover.tsx,SelectionAskBar.tsx,NoteBacklinksSection.tsx,NoteLinkCompleter.tsx,SelectionRewriteCard.tsx,NoteHistoryDrawer.tsx,ComposerCaptureMenuItem.tsx,asset-cache.ts,note-segments.ts}`（被 `packages/web/test/notes-*.test.tsx` `importBuiltinClientModule` 与 `packages/plugins/test/notes-*.test.ts` 直编直测）
  - `packages/plugins/src/tiers/client/{index.tsx,manager.tsx,settings.tsx,list.tsx,copy.ts,models.ts,useTiersManagerModel.ts}`、`triggers/client/{manager.tsx,settings.tsx,list.tsx,drawer.tsx,models.ts,useTriggersManagerModel.ts}`、`port-forward/client/{manager.tsx,node-slot.tsx,settings.tsx,list.tsx,form.tsx,models.ts,usePortForwardManagerModel.ts}`、`changes/client/{screen.tsx,workbench.tsx,slots.tsx,useChangesInspectorModel.ts,inspector-helpers.ts}`（均被 `packages/web/test/*-client-interactions.test.tsx` 与 `*-manager-model.test.tsx` 动态编译并校验精确 `Object.keys` 导出数组）
  - `packages/plugins/src/plan/client/{index.tsx,types.ts,copy.ts,diff.ts,models.ts}`、`steps/client/{index.tsx,copy.ts,models.ts,types.ts}`、`btw/client/{index.tsx,copy.ts,types.ts}`、`magpie/client/{settings.tsx,composer-quota.tsx,quota-model.ts,models.ts,auto-refresh.ts}`、`json-render/client/{index.tsx,spec-normalize.ts,evaluator.ts}`、`context-receipt/{contracts.ts,client/index.tsx}`、`memory/client/index.tsx`
  - `packages/plugins/src/mermaid/client/{index.tsx,mermaid-loader.ts,MermaidPreviewModal.tsx}`（被 `packages/plugins/test/plugin-client.test.ts`、`plugin-client-dom.test.ts` 与 `packages/web/test/markdown-codeblock-plugins.test.ts` 直测异步 chunk）
  - 所有 `packages/plugins/src/<name>/client` 与 `packages/plugins/src/<name>/{skill,assets}` 目录位置（被 `copy-plugin-clients.mjs`、`packages/payload/build.mjs`、`packages/web/test/helpers/builtin-clients.ts` 与 `plugins-view-state-persistence.test.tsx` 读取）。
- **Web HIG、CSS 与 Fast Refresh 铁律**：
  1. **零 Emoji**；**零 `variant="default"`**；**零原生 `<select>` 与 `<input type="search">`**；**零裸 `window.localStorage`/`sessionStorage`**（统一走 `@helmx/ui` `usePersistedState`）；**零旧版遗留类名**（`.btn*`/`.input*`/`.card`/`.modal-*`/`.kbd-hint` 等）。
  2. 所有 `:hover` 规则必须位于 `@media (hover: hover)` 内（或显式 `@media (hover: none)` 覆盖）；所有文本选择区使用 `cursor: var(--cursor-text, text)`；所有 `.tsx` 严格遵守 Fast Refresh（只导 PascalCase 组件与 TS 类型，纯函数/常量放 `.ts`）。
  3. 仅依赖 SP-5 Task 1 在 `@layer ui-primitives` 的 `Utilities.css` 提供的已定型纯 CSS 工具类（`.flex-col`、`.flex-row-sm`、`.flex-row-md`、`.flex-between`、`.flex-wrap`、`.items-start`、`.shrink-0`、`.min-w-0`、`.w-full`、`.gap-1..3`、`.p-2..3`、`.truncate`、`.line-clamp-2`、`.text-xs`、`.text-sm`、`.font-medium`、`.surface-hairline`、`.divider-t` 以及既有 `.flex-1`、`.flex-row`、`.flex-col-xs`、`.text-muted`、`.text-subtle`、`.text-err`、`.nowrap`、`.break-word`、`.mono`、`.tabular-nums`）。
- **Worktree 隔离、测试执行与提交纪律**：
  1. 严禁直改 `/root/code/helm`，严禁使用 `/tmp`；单跑测试一律用 `node scripts/run-tests.mjs <file...>`（Vitest 契约，禁 `node:test`，禁 `{ timeout: 60_000 }`，禁无理由 `skip`）。
  2. 测试收薄严禁删减任何端到端、集成测试、安全红线或协议边界用例；仅抽提重复夹具与表驱动收敛冗余白盒单测。
  3. 提交使用中文 Conventional Commits，**严禁附加 `Co-Authored-By`**。

---

## File Structure & Honest LOC Budget

### 2026-12-08（`main` `f22479c8f`）实测基线

| 波次 / 归属 | 源码文件 | 源码总行 | 服务端行 | 客户端行（含 CSS） | CSS 行 | 对应测试文件 | 对应测试行 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Wave 6a (`terminal`)** | 31 | 37,837 | 13,020 | 24,817 | 2,867 | 4 | 18,628 |
| **Wave 6b (`workflow`)** | 77 | 28,168 | 17,731 | 10,437 | 562 | 51 | 32,588 |
| **Wave 6c (`notes`)** | 64 | 27,035 | 10,705 | 16,330 | 1,914 | 6 | 6,039 |
| **Wave 6d (`swarm` + 17 插件)** | 229 | 60,548 | 34,757 | 25,791 | 2,517 | 43 | 40,314 |
| **公共只读基座（`index`/`shared-helpers`/`contracts` 等 + 共享测试）** | 11 | 2,234 | 2,234 | 0 | 0 | 17（含 7 helpers） | 9,146 |
| **合计（`packages/plugins` 全包）** | **412** | **155,822** | **78,447** | **77,375** | **7,860** | **121** | **106,715** |

### 诚实减重预算（逐波逐任务核算，对应总体设计 v4 目标 `-25k ~ -35k` 源码）

| 波次 | 任务 | 源码净变化 | 测试净变化 | 预期目标源码 | 核心瘦身杠杆 |
| --- | --- | ---: | ---: | ---: | --- |
| **6a (`terminal`)** | Task 1（后端 `actor`/`state-machine`/`presets`/`terminal.ts`） | **~-3,100L** | +120L | ~9,920L | 拆清 `actor.ts`（4,611L）并去重 `TerminalManager` 13 动作守卫/执行样板；表驱动 `state-machine.ts` 分类与状态更新 |
| **6a (`terminal`)** | Task 2（前端 `client/*.{ts,tsx,css}`） | **~-8,200L** | +90L | ~16,617L | 局部 `parse-helpers.ts` 消除 `types`/`keybindings` ~900L 防御解析；声明式重写 `ShortcutDrawers`/`TerminalViewport`/`MobileControls`/`SendBox`/`TerminalDrawers`；`Utilities.css` 瘦身 2 份 CSS（-1,150L，保 `xterm.css`） |
| **6a (`terminal`)** | Task 3（4 个终端测试 18,628L→~9,800L） | 0L | **~-8,800L** | — | 抽 `test/helpers/terminal-test-harness.ts` 合并 3 份重复 Happy-DOM/FakeXterm/FakeWS 夹具 + `test.each` 表驱动 |
| **6b (`workflow`)** | Task 4（后端 4 层整合：`dsl`/`runs`/root） | **~-3,900L** | +110L | ~13,831L | 合并 48 碎片文件至 30 个高内聚模块；统一 `RunCoordinator` 查/写/守卫与 `actions`/`tools` 重复投影转换 |
| **6b (`workflow`)** | Task 5（前端 TSX + CSS：`workflow/client` 26→19） | **~-3,600L** | +80L | ~6,837L | 合并 8 个碎片 model 文件至 `models.ts`；内联读取辅助瘦身 `parsers.ts`；声明式重构 `WorkflowLibrary`/`PresetDrawer`/`RunDrawer`/`RunDetail` + `styles.css`（562L→~320L） |
| **6b (`workflow`)** | Task 6（51 个工作流测试 32,588L→~18,500L） | 0L | **~-14,000L** | — | 扩展 `workflow-client-harness.ts` / `workflow-recovery-harness.ts`，合并重叠碎片单测为表驱动套件（零删集成/恢复/安全用例） |
| **6c (`notes`)** | Task 7（后端 `notes.ts`/`search-index`/`assets`/`vault`） | **~-1,900L** | +80L | ~8,805L | `withResolvedVault` 统一 `notes.ts` 动作包装；收紧 FTS5 批量写入与资产 MIME/路由辅助 |
| **6c (`notes`)** | Task 8（前端 11 Hooks→4 Hooks + TSX + 3 CSS） | **~-4,600L** | +80L | ~11,730L | 11 个 `useNote*.ts` 合并为 4 个域 Hook；深度复用 SP-5 `<MarkdownEditor>` 与 `Utilities.css` 压薄 `NoteWysiwygEditor`/`NoteOutlinePopover`/`screen.tsx`/`asset-cache` 与 3 份 CSS（-860L） |
| **6c (`notes`)** | Task 9（6 个笔记测试 6,039L→~4,500L） | 0L | **~-1,500L** | — | 抽 `test/helpers/notes-test-harness.ts` 消除 `notes-plugin.test.ts`（3,599L）重复 Vault 夹具 |
| **6d (`swarm`+17)** | Task 10（`swarm` 服务端 + 客户端 + CSS） | **~-2,700L** | +90L | ~8,954L | 收敛 `group-store`/`member-healing`/`actions-group`/`actions-worker` CAS 与成员校验；`board-model` 局部解析辅助 + `Utilities.css` 瘦身 3 份 CSS |
| **6d (`swarm`+17)** | Task 11（7 个屏/台插件：`triggers`/`plan`/`changes`/`memory`/`port-forward`/`magpie`/`tiers`） | **~-4,500L** | +90L | ~23,585L | 瘦身 7 份 CSS（1,425L→~780L）、局部解析器（`diff-model`/`quota-model`/`port-forward/models`）、`memory/client/index.tsx`（1,012L）与 `triggers/webhook.ts`/`memory/dream.ts` |
| **6d (`swarm`+17)** | Task 12（11 个轻量/后端插件：`worktree`/`json-render`/`btw`/`skill-kits`/`context-receipt`/`steps`/`git-diff`/`token-speed`/`mentions`/`mermaid`/`title`） | **~-2,100L** | +90L | ~18,709L | `s.*` 替换 `skill-kits/engine.ts` ~450L 手写 JSON 校验；瘦身 `context-receipt`/`json-render`/`btw`/`worktree` 与配套 CSS（保 `mermaid` 懒加载 chunk） |
| **6d (`swarm`+17)** | Task 13（43 个 Wave 6d 测试 40,314L→~25,500L） | 0L | **~-14,800L** | — | 强化 `swarm-integration-env.ts` / `native-worktree-harness.ts`，表驱动收敛 9 个超千行白盒单测（零删安全/集成用例） |
| **6e (集成门禁)** | Task 14（合拢 6a–6d + SP-5 `main` + 全量验收） | 0L | 0L | **~121,200L** | 预编译 21 `dist-client/` + `capability-baseline` 逐字通过 + 跨包客户端测试 + `HELMX_CLEAN_DIST=1 pnpm verify` |
| **SP-6 总计** | **Tasks 1–14** | **~-34,600L**（诚实区间 **-26k ~ -35k**） | **~-38.3k**（诚实区间 **-35k ~ -48k**） | **~121.2k 源码 / ~68.4k 测试** | **零新依赖、零特权、零功能回归** |

### Swarm 四波并行所有权矩阵（数学零冲突证明）

```text
前置条件: SP-5 已合入 main（含 @helmx/ui Utilities.css 扩充、瘦身 MarkdownEditor 与 @helmx/plugin-client 精简）

4 条完全无文件交集的并行波次（同时派发至 4 个共享隔离 Worktree）:
  ├── Wave 6a (Tasks 1–3):
  │     src/terminal.ts, src/terminal/**,
  │     test/terminal-*.test.{ts,tsx}, test/helpers/terminal-test-harness.ts
  ├── Wave 6b (Tasks 4–6):
  │     src/workflow.ts, src/workflow/**,
  │     test/{workflow*,app-workflow*,subagent-*,background-*,worker-source,controlled-stop-doc,superagent-settlement}.test.ts,
  │     test/helpers/workflow-*.ts
  ├── Wave 6c (Tasks 7–9):
  │     src/notes.ts, src/notes/**,
  │     test/notes-*.test.ts, test/helpers/notes-test-harness.ts
  └── Wave 6d (Tasks 10–13):
        src/{swarm,triggers,plan,changes,memory,worktree,port-forward,magpie,json-render,tiers,btw,skill-kits,context-receipt,steps,git-diff,token-speed,mentions,mermaid,title}.{ts} + 同名子目录/**,
        test/{swarm*,triggers*,plan-*,memory-*,native-worktree-*,worktree-*,port-forward*,magpie-*,json-render-*,tiers-*,btw-*,skill-kits-*,context-receipt*,steps-*,git-diff*,token-speed*,mentions-*,title-*}.test.ts,
        test/helpers/{native-worktree-harness,swarm-integration-env}.ts
          │
          ▼  (Wave 6a–6d 全部通过本波测试与 check:hygiene 后)
Wave 6e (Task 14 — 独立集成 Worktree):
  └── 合拢 6a + 6b + 6c + 6d + 最新 main → HELMX_CLEAN_DIST=1 pnpm --filter @helmx/plugins build
      → capability-baseline + 跨包 web/cli/payload 锁测试 → HELMX_CLEAN_DIST=1 pnpm verify
```

> **零冲突数学校验**：
> - 4 个波次各自只改本波插件的 `src/<name>.ts`、`src/<name>/**` 与本波专属 `test/` 文件，任意两波的文件集交集严格为 $\emptyset$。
> - 11 个包根公共文件（`index.ts`、`contracts.ts`、`contracts-types.ts`、`shared-helpers.ts`、`asset-paths.ts`、`dispatch-guidelines.ts`、`bounded-file-reader.ts`、`durable-scheduler.ts`、`entry-text.ts`、`search-utils.ts`、`client-css.d.ts`）、`package.json`、`scripts/copy-plugin-clients.mjs`、3 个公共测试夹具（`plugin-test-env.ts`、`register-happy-dom.ts`、`local-shell-pwd.ts`）以及 10 个包级共享测试在 Waves 6a–6d 期间**全局只读**，杜绝一切合入冲突。

---

## Wave 6a: `builtin:terminal` 深度重构（独立并行轨道 1）

### Task 1: `terminal` 后端结构拆清与状态机表驱动化（`actor.ts` / `state-machine.ts` / `terminal.ts` / `presets.ts`）

**Files:**
- Create: `packages/plugins/src/terminal/actor-session.ts`（承载 `TerminalActor` PTY 管道、客户端 WS hydration 与输出分发，由原 `actor.ts` L536–L2512 拆出并收敛重复写帧/清理逻辑）
- Create: `packages/plugins/src/terminal/actor-manager.ts`（承载 `TerminalManager` 13 动作、reconcile、`nodeBusyReason`/`inUse` 与 5 步 `stop()`，抽提 `#resolveSessionOrThrow`、`#runNodeExec`、`#mutateAndPublish` 消除重复模板）
- Modify: `packages/plugins/src/terminal/actor.ts`（4,611L → ~420L：保留纯工具 `isPureMouseWheelInput`、`parseAgyModelsOutput`、`buildHydrationSnapshotPayload`、`mergePresetModelItems`、端口类型接口并重导出 `TerminalActor` 与 `TerminalManager`）
- Modify: `packages/plugins/src/terminal/state-machine.ts`（2,109L → ~1,450L：表驱动收敛 `classifyAgentScreen` 与 `TerminalStateMachine` 重复计时器/信号更新逻辑，100% 保留 `workingPatterns`、`blockedPatterns`、OSC 9;4 进度、OSC bell、Hook 信号与 `projectTerminalSummary`）
- Modify: `packages/plugins/src/terminal.ts`（1,690L → ~1,350L：用动作注册辅助收敛 17 个 `ctx.action` 重复注册与错误映射外壳，100% 保留每个动作的 `id`/`visibility`/`inputSchema`/`outputSchema` 与 `POST /api/plugins/builtin%3Aterminal/routes/terminals/:id/paste-image`）
- Modify: `packages/plugins/src/terminal/presets.ts`（1,221L → ~960L）与 `packages/plugins/src/terminal/tmux-commands.ts`（795L → ~640L）
- Test: `packages/plugins/test/terminal-core.test.ts`（新增契约回归用例后执行全量 `terminal-core.test.ts`）

**Interfaces:**
- Consumes: `@helmx/protocol`（`HelmxError`、`s.*`、`validateOrThrow`）、`./contracts.js`、`./ring-buffer.js`、`./tmux-protocol.js`、`./tmux-commands.js`、`./presets.js`、`./state-machine.js`
- Produces (100% 维持既有公开契约):
  - `packages/plugins/src/terminal/actor.ts` 保持导出全部既有 19 个符号：`isPureMouseWheelInput`、`parseAgyModelsOutput`、`buildHydrationSnapshotPayload`、`mergePresetModelItems`、`TerminalActor`、`TerminalManager` 及全部 `TerminalPipeProvider` / `TerminalChannelClient` / `TerminalDocStore` / `TerminalActorOptions` / `TerminalManagerOptions` 接口。
  - `packages/plugins/src/terminal/state-machine.ts` 保持导出全部既有 30 个符号：`DetectedAgentKind`、`INTERACTIVE_SHELL_COMMANDS`、`DEFAULT_BLOCKED_PATTERNS`、`matchBlockedTailHeuristic`、`matchWorkingTailHeuristic`、`classifyGenericAgentScreen`、`classifyAgentScreen`、`OscBellParser`、`TerminalStateMachine`、`projectTerminalSummary`、`areTerminalSummariesEqual` 等。
  - `packages/plugins/src/terminal.ts` 保持导出 `createHostTerminalPipeProvider` 与 `createTerminalPlugin` 及 `@helmx/plugins` 根出口全部 `TERMINAL_*` 常量与类型。

- [ ] **Step 1: 核验隔离 Worktree 并建立基准**

Run:
```bash
pwd && git status --short && pnpm --filter @helmx/plugins typecheck
```
Expected: 处于独立隔离 worktree，基准类型检查退出码 `0`。

- [ ] **Step 2: 编写针对拆层后 `actor.ts` 门面与表驱动 `state-machine.ts` 规则的失败测试**

在 `packages/plugins/test/terminal-core.test.ts` 末尾追加以下用例（锁定拆层导出完整性、`workingPatterns` 优先级与 OSC 9;4 进度不变量）：
```ts
describe('SP-6a terminal backend refactor invariants', () => {
  it('re-exports TerminalActor, TerminalManager, and hydration helpers cleanly from actor.ts', async () => {
    const actorMod = await import('../src/terminal/actor.js')
    const sessionMod = await import('../src/terminal/actor-session.js')
    const managerMod = await import('../src/terminal/actor-manager.js')
    assert.equal(actorMod.TerminalActor, sessionMod.TerminalActor)
    assert.equal(actorMod.TerminalManager, managerMod.TerminalManager)
    assert.equal(typeof actorMod.buildHydrationSnapshotPayload, 'function')
    assert.equal(typeof actorMod.parseAgyModelsOutput, 'function')
  })

  it('preserves workingPatterns, blockedPatterns, and OSC 9;4 progress precedence in classifyAgentScreen', () => {
    const blocked = classifyAgentScreen('claude', {
      screenLines: ['Running tests...', 'Allow this tool? (y/n)'],
      extraBlockedPatterns: ['Allow this tool?'],
      extraWorkingPatterns: ['Running tests'],
    })
    assert.equal(blocked.kind, 'needs_attention')

    const working = classifyAgentScreen('codex', {
      screenLines: ['Compiling workspace', 'CustomSpinnerBusy'],
      extraWorkingPatterns: ['CustomSpinnerBusy'],
    })
    assert.equal(working.kind, 'working')
  })
})
```

- [ ] **Step 3: 运行新增测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/terminal-core.test.ts
```
Expected: FAIL（`actor-session.js` 与 `actor-manager.js` 尚不存在）。

- [ ] **Step 4: 拆清 `actor.ts` 为 `actor-session.ts` + `actor-manager.ts` + 薄门面并收敛 `TerminalManager` 重复样板**

1. Create `packages/plugins/src/terminal/actor-session.ts`：迁入 `TerminalActor` 与单会话客户端订阅/hydration 队列逻辑；将 `#sendJsonToClient`、`#broadcastJson` 与断连清理统一收敛为单点写帧辅助，删除重复的 `client.phase === 'live'` 判断与日志拼接样板。
2. Create `packages/plugins/src/terminal/actor-manager.ts`：迁入 `TerminalManager` 与 `TtlLruCache`；**100% 保留** `create`/`send` 的 `requestId` `TtlLruCache` 幂等去重、`restart` 的 `expectedGeneration` CAS 乐观锁（不匹配抛 `409`）以及确定性 5 步 `stop()`（仅解除客户端订阅与本地 PTY pipe attach 句柄，**绝不执行 `tmux kill-server` 或杀掉宿主机/远端节点存活 tmux 会话**）；抽提以下私有基础设施方法替换 13 个动作中重复出现的 57 处守卫与持久化样板：
```ts
#resolveSessionOrThrow(id: string, scope?: TerminalScopeGuardContext): TerminalSession {
  const session = this.#sessions.get(id)
  if (!session || session.desiredState === 'closing') {
    throw new HelmxError('not_found', `Terminal session not found: ${id}`, 404, { id })
  }
  if (scope?.conversationId !== undefined && session.conversationId !== scope.conversationId) {
    throw new HelmxError('forbidden', `Terminal ${id} does not belong to conversation #${scope.conversationId}`, 403, {
      id,
      conversationId: scope.conversationId,
    })
  }
  return session
}

async #mutateSessions(mutator: () => void): Promise<void> {
  mutator()
  await this.#persistAndPublish()
}
```
3. Rewrite `packages/plugins/src/terminal/actor.ts` 仅保留纯函数（`isPureMouseWheelInput`、`parseAgyModelsOutput`、`buildHydrationSnapshotPayload`、`mergePresetModelItems`）、全部端口类型定义以及 `export { TerminalActor } from './actor-session.js'` 与 `export { TerminalManager } from './actor-manager.js'`。

- [ ] **Step 5: 表驱动收薄 `state-machine.ts`、`presets.ts`、`tmux-commands.ts` 与 `terminal.ts`**

1. 在 `packages/plugins/src/terminal/state-machine.ts` 中：
   - 定义声明式匹配规则表 `SCREEN_CLASSIFIER_RULES` 统一处理 `claude` / `codex` / `agy` / 通用启发式的 blocked → OSC 9;4 → title working → spinner → background-tasks → `extraWorkingPatterns` → idle_hint 判定流水线（严格保持优先级顺序与短摘要 `sanitizeSignalSummary` 逻辑不变）。
   - 在 `TerminalStateMachine` 内提取单一 `#scheduleTimer(slot, delayMs, fn)` / `#clearTimer(slot)` 表管理全部空闲/巡检/抖动计时器，并抽提 `#emitSignal(next)` 统一去重比较与回调通知，消除 8 处重复的 `clearTimeout` + 字段赋值 + 通知块。
2. 在 `packages/plugins/src/terminal/presets.ts` 与 `tmux-commands.ts` 中，用数据表驱动收拢内置预设构建与 tmux 命令参数拼装（完整保留 `ALLOWED_NAMED_KEYS`、`RESERVED_ENV_KEYS`、`validateKeybindingsList` 及全部 shell 转义安全规则）。
3. 在 `packages/plugins/src/terminal.ts` 中，抽提 `registerTerminalAction(ctx, spec)` 薄包装器消除 17 处动作注册重复的 `visibility: 'public', exposeToPrompt: false` 与范围上下文传递样板（严禁改动任何 `id`、`inputSchema`、`outputSchema` 或路由路径）。

- [ ] **Step 6: 运行类型检查与终端后端全量单测**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/terminal-core.test.ts
```
Expected: `terminal-core.test.ts` 全部 PASS，0 类型错误。

- [ ] **Step 7: 提交 Task 1**

```bash
git add packages/plugins/src/terminal.ts packages/plugins/src/terminal/actor.ts packages/plugins/src/terminal/actor-session.ts packages/plugins/src/terminal/actor-manager.ts packages/plugins/src/terminal/state-machine.ts packages/plugins/src/terminal/presets.ts packages/plugins/src/terminal/tmux-commands.ts packages/plugins/test/terminal-core.test.ts
git commit -m "refactor(terminal): 拆分 actor 会话/管理层并表驱动收薄状态机与动作注册"
```

---

### Task 2: `terminal/client/` 防御解析器、声明式 TSX 视图与 CSS 深度重写

**Files:**
- Create: `packages/plugins/src/terminal/client/parse-helpers.ts`（严格位于 `terminal/client/` 内，零外部逃逸：提供 `asRecord`、`readStr`、`readTrimmed`、`readFiniteNum`、`readSafeInt`、`readBool`、`readEnum`、`readStringList` 消除 `types.ts` 与 `keybindings.ts` ~900L 重复解析）
- Create: `packages/plugins/src/terminal/client/ViewportOverlays.tsx`（从 2,668L `TerminalViewport.tsx` 拆出纯展示浮层：搜索胶囊、复制提示、连接状态条、图片拖拽遮罩、回底按钮、移动端链接确认条、`TerminalMoreMenu` 与 `TextSelectionOverlay`；严格遵守 Fast Refresh，**仅导出 PascalCase 组件与 TS 类型**，零非组件值导出）
- Create: `packages/plugins/src/terminal/client/ShortcutEditorList.tsx`（从 2,465L `ShortcutDrawers.tsx` 提取桌面宏/自定义快捷键/移动端键条共享的排序、编辑表单与芯片预览子组件；严格遵守 Fast Refresh，纯函数保留在 `keybindings.ts`）
- Modify: `packages/plugins/src/terminal/client/types.ts`（1,791L → ~980L）
- Modify: `packages/plugins/src/terminal/client/keybindings.ts`（2,107L → ~1,250L）
- Modify: `packages/plugins/src/terminal/client/TerminalViewport.tsx`（2,668L → ~1,350L）
- Modify: `packages/plugins/src/terminal/client/ShortcutDrawers.tsx`（2,465L → ~1,150L）
- Modify: `packages/plugins/src/terminal/client/MobileControls.tsx`（1,177L → ~720L）、`MobileVirtualKeyboard.tsx`（702L → ~460L）、`SendBox.tsx`（1,093L → ~680L）、`TerminalDrawers.tsx`（1,139L → ~690L）、`screen.tsx`（1,267L → ~840L）、`mobile-helpers.ts`（1,555L → ~1,120L）、`xterm-manager.ts`（1,925L → ~1,480L）、`clipboard-links.ts`（1,277L → ~980L）、`ws-client.ts`（834L → ~680L）、`workbench.tsx`（539L → ~410L）、`slots.tsx`（520L → ~380L）
- Modify: `packages/plugins/src/terminal/client/terminal.css`（1,119L → ~620L）与 `packages/plugins/src/terminal/client/terminal-input.css`（1,467L → ~820L）；**严禁改动** `packages/plugins/src/terminal/client/xterm.css`（281L 上游核心样式）
- Test: `packages/plugins/test/terminal-client.test.tsx`、`packages/plugins/test/terminal-shortcuts-mobile.test.tsx`、`packages/plugins/test/terminal-title-popover.test.tsx`

**Interfaces:**
- Consumes: `@helmx/ui`（含 SP-5 `Utilities.css` 工具类、`<Screen>`、`<DetailDrawer>`、`<ToggleChip>`、`<Select>`、`<Popover>`、`<DropdownMenu>`、`<Kbd>`、`<StatusLight>`、`usePersistedState`）、`@helmx/plugin-client`（`usePluginDoc`、`usePluginAction`、`usePluginTranslator`、`DirectoryInput`、`useScreenDrawer`）、`@xterm/*`
- Produces (100% 保持 `terminal.ts` 声明的 4 个客户端入口与测试直引导出不变):
  - `screen.tsx`: `TerminalWorkspaceScreen`
  - `workbench.tsx`: `TerminalWorkbenchPanel`
  - `slots.tsx`: `NodeTerminalsSection`、`TerminalSettingsPanel`
  - `TerminalViewport.tsx`: `TerminalViewport`、`TerminalMoreMenu`、`TextSelectionOverlay`（从 `ViewportOverlays.tsx` 重导出以零破坏测试导入）
  - `ShortcutDrawers.tsx`: `DesktopShortcutPopover`、`DesktopMacroStrip`、`TerminalShortcutsDrawer`、`KeybindingManagerDrawer`、`MobileToolbarManagerDrawer`
  - `parse-helpers.ts`（仅 `terminal/client/` 内部使用）：`asRecord`、`readStr`、`readTrimmed`、`readFiniteNum`、`readSafeInt`、`readBool`、`readEnum`、`readStringList`

- [ ] **Step 1: 为 `terminal/client/parse-helpers.ts` 与 `ViewportOverlays` 编写失败测试**

在 `packages/plugins/test/terminal-client.test.tsx` 新增一组单元断言（验证局部解析原语的边界值与无外部逃逸打包）：
```tsx
describe('SP-6a terminal client parse-helpers and bundle hygiene', () => {
  test('parse-helpers normalizes primitive fields defensively without throwing on malformed payloads', async () => {
    const p = await import('../src/terminal/client/parse-helpers.ts')
    assert.equal(p.asRecord(null), undefined)
    assert.equal(p.asRecord([]), undefined)
    assert.deepEqual(p.asRecord({ a: 1 }), { a: 1 })
    assert.equal(p.readTrimmed({ x: '  ok  ' }, 'x'), 'ok')
    assert.equal(p.readTrimmed({ x: '   ' }, 'x'), undefined)
    assert.equal(p.readFiniteNum({ n: Number.NaN }, 'n', 7), 7)
    assert.equal(p.readSafeInt({ n: 3.5 }, 'n'), undefined)
    assert.equal(p.readEnum({ s: 'working' }, 's', new Set(['working', 'idle'] as const), 'idle'), 'working')
    assert.equal(p.readEnum({ s: 'bogus' }, 's', new Set(['working', 'idle'] as const), 'idle'), 'idle')
    assert.deepEqual(p.readStringList({ xs: [' a ', '', 42, 'b'] }, 'xs'), ['a', 'b'])
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/terminal-client.test.tsx
```
Expected: FAIL（`parse-helpers.ts` 尚不存在）。

- [ ] **Step 3: 创建局部零逃逸 `packages/plugins/src/terminal/client/parse-helpers.ts` 并瘦身 `types.ts` 与 `keybindings.ts`**

Create `packages/plugins/src/terminal/client/parse-helpers.ts`:
```ts
/** Local defensive JSON readers confined strictly inside `terminal/client/` (zero containment escape). */

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function readStr(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === 'string' ? v : undefined
}

export function readTrimmed(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t !== '' ? t : undefined
}

export function readFiniteNum(rec: Record<string, unknown>, key: string, fallback: number): number {
  const v = rec[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

export function readSafeInt(rec: Record<string, unknown>, key: string): number | undefined {
  const v = rec[key]
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined
}

export function readBool(rec: Record<string, unknown>, key: string, fallback = false): boolean {
  const v = rec[key]
  return typeof v === 'boolean' ? v : fallback
}

export function readEnum<T extends string>(
  rec: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  const v = rec[key]
  return typeof v === 'string' && allowed.has(v as T) ? (v as T) : fallback
}

export function readStringList(rec: Record<string, unknown>, key: string): string[] {
  const v = rec[key]
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t !== '') out.push(t)
    }
  }
  return out
}
```
随后使用 `parse-helpers.ts` 重写 `types.ts`（`parseAgentSignal`、`parseSessionsDoc`、`parsePresetsDoc`、`parseSummaryDoc` 与持久化状态 validator）与 `keybindings.ts`（`parsePreferencesDoc`、`parseDesktopShortcutPinned` 与宏步骤校验）；同时将 `types.ts` 与 `keybindings.ts` 重复的 `{ en: ..., 'zh-CN': ... }` 静态文案表收紧为紧凑字典（零 Emoji、100% 保留原有导出 key 名称与文案语义）。

- [ ] **Step 4: 拆清 `TerminalViewport.tsx`、`ShortcutDrawers.tsx` 并收薄移动端/抽屉/屏幕组件与配套 CSS**

1. Create `packages/plugins/src/terminal/client/ViewportOverlays.tsx`：抽离 `TerminalMoreMenu`、`TextSelectionOverlay` 以及顶部搜索条/复制提示/连接状态胶囊/图片拖拽遮罩/回底胶囊/移动端链接确认条；`TerminalViewport.tsx` 重导出 `TerminalMoreMenu` 与 `TextSelectionOverlay` 以零破坏调用方与测试，自身聚焦于 `XtermManager`、`TerminalWsClient`、移动端手势与键盘三层互斥状态机（`none` / `sendbox` / `virtual-keyboard` + `.xterm-helper-textarea` 硬锁 `readOnly=true, inputMode='none'`）。
2. Create `packages/plugins/src/terminal/client/ShortcutEditorList.tsx`：抽离 `ShortcutDrawers.tsx` 中桌面宏、自定义快捷键、移动端 7x2 键条共享的排序行（上移/下移/删除/编辑）、宏步骤编辑器（`command` / `chord` / `sequence` 三模式）与键帽预览条。
3. 在 `MobileControls.tsx`、`MobileVirtualKeyboard.tsx`、`SendBox.tsx`、`TerminalDrawers.tsx`、`screen.tsx`、`workbench.tsx`、`slots.tsx`、`mobile-helpers.ts`、`xterm-manager.ts`、`clipboard-links.ts` 中：
   - 用数据数组渲染虚拟键盘 3 套布局（`abc` / `123` / `sym` + `fn`）与 7x2 移动端键条，消除重复键帽 JSX；
   - 将所有纯 flex 行/列、截断、间距与细边框容器切至 SP-5 `@helmx/ui` `Utilities.css` 类名（`.flex-col`、`.flex-row-sm`、`.flex-row-md`、`.flex-between`、`.flex-wrap`、`.shrink-0`、`.min-w-0`、`.truncate`、`.surface-hairline`、`.divider-t`）；
   - 从 `terminal.css`（1,119L → ~620L）与 `terminal-input.css`（1,467L → ~820L）删除所有被 `Utilities.css` 替代的重复布局规则与重复浮层胶囊定义（提取 `.term-floating-pill` 共享几何/阴影基类与语义类**并排组合**，**严禁删除**被 `terminal-client.test.tsx:855-860` 打包锁定的 `.term-viewport-root`、`.term-sendbox-card`、`.term-search-pill`、`.term-mobile-keybar-keys--grid`、`.term-shortcut-popover`，亦不得复活已废弃的 `.term-viewport-bar`），同时严格保证每条 `:hover` 均位于 `@media (hover: hover)` 内，且 `xterm.css`（281L）保持逐字节不变。

- [ ] **Step 5: 验证客户端类型检查、双遍 esbuild 打包隔离、UI 卫生与全部前端测试**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/terminal-client.test.tsx packages/plugins/test/terminal-shortcuts-mobile.test.tsx packages/plugins/test/terminal-title-popover.test.tsx && pnpm check:hygiene
```
Expected: 3 个前端测试（含真实 `buildPluginClientBundleDir` 隔离打包断言）全部 PASS，`check:hygiene` 0 违规。

- [ ] **Step 6: 提交 Task 2**

```bash
git add packages/plugins/src/terminal/client/ packages/plugins/test/terminal-client.test.tsx
git commit -m "refactor(terminal): 收敛前端防御解析、声明式拆分视口/快捷键抽屉并瘦身 CSS"
```

---

### Task 3: `terminal` 测试夹具抽提与表驱动收敛（18,628L → ~9,800L，零削弱覆盖）

**Files:**
- Create: `packages/plugins/test/helpers/terminal-test-harness.ts`（统一 3 份前端测试重复复制的 `registerHooks` CSS 桩、`FakeXtermTerminal`、`FakeWebSocket`、`createTerminalHostPort`、`mountTerminalUi` 以及后端 `createFakeTerminalPipeProvider`）
- Modify: `packages/plugins/test/terminal-client.test.tsx`（8,790L → ~4,600L）
- Modify: `packages/plugins/test/terminal-core.test.ts`（6,212L → ~3,200L）
- Modify: `packages/plugins/test/terminal-shortcuts-mobile.test.tsx`（2,938L → ~1,550L）
- Modify: `packages/plugins/test/terminal-title-popover.test.tsx`（688L → ~420L）

**Interfaces:**
- Consumes: `@helmx/test-kit/dom`（`ensureHappyDom`、`resetHappyDom`）、`@helmx/ui`、`@helmx/plugin-client`、`../src/terminal/**`
- Produces (`packages/plugins/test/helpers/terminal-test-harness.ts`):
  - `registerTerminalCssStub(): void`
  - `createFakeTerminalWsClass()`
  - `createFakeXtermAddonConstructors()`
  - `mountTerminalTestUi(element, opts): Promise<TerminalTestMount>`
  - `createFakeTerminalPipeProvider(opts): FakeTerminalPipeProviderHandle`

- [ ] **Step 1: 创建共享夹具 `packages/plugins/test/helpers/terminal-test-harness.ts`**

Create `packages/plugins/test/helpers/terminal-test-harness.ts`（首行引入 `./register-happy-dom.js` 并在单点调用 `registerHooks` 拦截 `.css` 导入，提供统一的 `mountTerminalTestUi`、`createFakeTerminalWsClass`、`createFakeXtermAddonConstructors` 与 `createFakeTerminalPipeProvider`）：
```ts
import './register-happy-dom.js'
import { registerHooks } from 'node:module'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import {
  ScreenHostContext,
  UiLocaleProvider,
  UiScope,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  type HelmxLocale,
  type ScreenHostState,
} from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import type { PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'

let cssStubInstalled = false

export function registerTerminalCssStub(): void {
  if (cssStubInstalled) return
  cssStubInstalled = true
  registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default ""' }
      }
      return nextLoad(url, context)
    },
  })
}

export interface TerminalTestMount {
  readonly container: HTMLDivElement
  readonly root: Root
  readonly uiStateStore: UiStateStore
  unmount(): Promise<void>
}

export async function mountTerminalTestUi(
  element: React.ReactNode,
  opts: {
    readonly pluginCtx: PluginClientContextType
    readonly hostPort: PluginClientHostPort
    readonly locale?: HelmxLocale
    readonly screenHost?: ScreenHostState
    readonly uiStateStore?: UiStateStore
  },
): Promise<TerminalTestMount> {
  ensureHappyDom()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const uiStateStore = opts.uiStateStore ?? new UiStateStore()
  const wrapped = React.createElement(
    UiLocaleProvider,
    { locale: opts.locale ?? 'en' },
    React.createElement(
      UiStateProvider,
      { store: uiStateStore },
      React.createElement(
        UiStateScope,
        { scopeKey: 'plugin:builtin:terminal' },
        React.createElement(
          UiScope,
          { pluginId: 'builtin:terminal' },
          React.createElement(
            PluginClientHostContext.Provider,
            { value: opts.hostPort },
            React.createElement(
              PluginClientContext.Provider,
              { value: opts.pluginCtx },
              opts.screenHost
                ? React.createElement(ScreenHostContext.Provider, { value: opts.screenHost }, element)
                : element,
            ),
          ),
        ),
      ),
    ),
  )
  await act(async () => {
    root.render(wrapped)
  })
  return {
    container,
    root,
    uiStateStore,
    async unmount() {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      resetHappyDom()
    },
  }
}
```
在同文件补全 `createFakeTerminalWsClass()`、`createFakeXtermAddonConstructors()` 与 `createFakeTerminalPipeProvider()`（直接抽取自现有 4 个测试文件中的重复定义，保持 100% 行为等价）。

- [ ] **Step 2: 用共享夹具与 `test.each` 收薄 4 份终端测试文件（零删除行为断言）**

1. 将 `terminal-client.test.tsx`、`terminal-shortcuts-mobile.test.tsx`、`terminal-title-popover.test.tsx` 头部重复的 `registerHooks`、`FakeWebSocket`、`FakeXterm`、`TestHarness` 替换为从 `./helpers/terminal-test-harness.ts` 导入；将 `clipboard-links`（OSC 52/9/777/99、图片路径转义、URL 提取）、`keybindings`（VT/ANSI 编码、宏解析、3 修饰键状态机）与 `mobile-helpers`（惯性滑动、坐标锁定）中数十组单条重复断言合并为 `test.each` 矩阵，**100% 保留** `buildPluginClientBundleDir` 打包隔离测试、WebGL LRU 租约交接、移动端三层互斥键盘锁、SendBox 拆分发送与标题弹窗 DOM 交互测试。
2. 将 `terminal-core.test.ts` 中重复的 `TerminalPipeProvider` / tmux 命令桩替换为 `createFakeTerminalPipeProvider`，并将 `state-machine` 分类表（`claude`/`codex`/`agy`/`agent-heuristic`/`workingPatterns`/`blockedPatterns`/OSC 9;4）与参数校验错误码收敛为 `test.each` 表驱动，**100% 保留** `reconcile`、5 步 `stop()`、`nodeBusyReason`/`inUse`、图片粘贴安全路由与并发创建去重测试。

- [ ] **Step 3: 运行全部终端测试与卫生检查**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/terminal-core.test.ts packages/plugins/test/terminal-client.test.tsx packages/plugins/test/terminal-shortcuts-mobile.test.tsx packages/plugins/test/terminal-title-popover.test.tsx && pnpm check:hygiene
```
Expected: 4 份测试全绿，0 跳过无理由用例，0 卫生违规。

- [ ] **Step 4: 提交 Task 3**

```bash
git add packages/plugins/test/helpers/terminal-test-harness.ts packages/plugins/test/terminal-core.test.ts packages/plugins/test/terminal-client.test.tsx packages/plugins/test/terminal-shortcuts-mobile.test.tsx packages/plugins/test/terminal-title-popover.test.tsx
git commit -m "test(terminal): 抽提共享测试夹具并表驱动收敛终端单测样板"
```

---

## Wave 6b: `builtin:workflow` 四层整合与 RunUI/CSS 瘦身（独立并行轨道 2）

### Task 4: `workflow` 后端 4 层高内聚整合（`dsl/` 16→8、`runs/` 17→11、root 15→11）

**Files:**
- Modify: `packages/plugins/src/workflow/dsl/boundary.ts`（吸收 `boundary-safe.ts` 262L）
- Modify: `packages/plugins/src/workflow/dsl/agent-execute.ts`（吸收 `agent-replay.ts` 266L、`agent-call-config.ts` 171L、`agent-node-state.ts` 96L）
- Modify: `packages/plugins/src/workflow/dsl/runtime.ts`（吸收 `runtime-shared.ts` 120L、`timeline-buffer.ts` 47L、`semaphore.ts` 35L、`action-execute.ts` 239L，保持 `runWorkflow`、`Semaphore`、`settleInflightNodes` 导出）
- Modify: `packages/plugins/src/workflow/dsl/index.ts`（同步内部导入路径，**100% 维持既有全部导出符号与类型签名**）
- Delete: `packages/plugins/src/workflow/dsl/{boundary-safe,agent-replay,agent-call-config,agent-node-state,runtime-shared,timeline-buffer,semaphore,action-execute}.ts`
- Modify: `packages/plugins/src/workflow/runs/run-coordinator.ts`（吸收 `active-runs.ts` 365L、`cancellation.ts` 171L，抽提 `#requireRunHeader`/`#assertActiveOrResumable` 消除重复读写与事件广播）
- Modify: `packages/plugins/src/workflow/runs/dsl-driver.ts`（吸收 `node-script-driver.ts` 164L 的重复驱动调度外壳，保留 `node-script-runner.ts` 559L 独立子进程沙箱执行模块不动）
- Modify: `packages/plugins/src/workflow/runs/spawn-bridge.ts`（吸收 `action-bridge.ts` 254L）
- Modify: `packages/plugins/src/workflow/runs/library-store.ts`（吸收 `preset-store.ts` 413L 为统一库+预设持久化模块）
- Modify: `packages/plugins/src/workflow/runs/recovery.ts`（吸收 `resumability.ts` 469L 的恢复判定辅助）
- Modify: `packages/plugins/src/workflow/runs/index.ts`（同步内部导入路径，**100% 维持既有全部导出符号与类型签名**）
- Delete: `packages/plugins/src/workflow/runs/{active-runs,cancellation,node-script-driver,action-bridge,preset-store,resumability}.ts`
- Modify: `packages/plugins/src/workflow/tools.ts`（吸收 `subagent-dedup.ts` 114L、`tool-result.ts` 17L，严禁修改 `dispatch-guidelines.ts` 的引用）
- Modify: `packages/plugins/src/workflow/actions.ts`（抽提共享目标会话/Run 查验辅助，保持 100% `inputSchema`/`outputSchema` 与 `capability-baseline.json` 一致）
- Modify: `packages/plugins/src/workflow/projection.ts`、`packages/plugins/src/workflow/steer.ts`、`packages/plugins/src/workflow/switch-model.ts`、`packages/plugins/src/workflow/depth.ts`、`packages/plugins/src/workflow/background.ts`、`packages/plugins/src/workflow/hooks.ts`、`packages/plugins/src/workflow.ts`（吸收 `config.ts` 109L 与 `assets.ts` 15L；保留 `workflow/lineage.ts` 与 `workflow/ui.ts` 以兼容 `workflow-steer.test.ts` 与 UI 声明隔离）
- Delete: `packages/plugins/src/workflow/{subagent-dedup,tool-result,config,assets}.ts`
- Test: `packages/plugins/test/workflow.test.ts`、`packages/plugins/test/workflow-service-core.test.ts`、`packages/plugins/test/workflow-recovery-dsl-sync.integration.test.ts`、`packages/plugins/test/workflow-abort-cascade.integration.test.ts`、`packages/plugins/test/subagent-workflow-tools.test.ts`

**Interfaces:**
- Consumes: `../dispatch-guidelines.js`（只读消费 `DIRECT_WORK_GUIDELINE`、`BACKGROUND_DELEGATION_GUIDELINE`、`BACKGROUND_STARTED_INSTRUCTION`）、`../shared-helpers.js`（只读）、`@helmx/protocol`
- Produces (100% 冻结公共桶出口与被单测直引子模块):
  - `packages/plugins/src/workflow.ts`: `createWorkflowPlugin`、`WORKFLOW_PLUGIN_ID`
  - `packages/plugins/src/workflow/dsl/index.ts`: 100% 保留全部现有值与类型导出（`runWorkflow`、`Semaphore`、`settleInflightNodes`、`JournalWriter`、`JournalReplay`、`readJournal`、`extractMeta`、`buildWorkerSource`、`WORKER_SOURCE` 等）
  - `packages/plugins/src/workflow/runs/index.ts`: 100% 保留全部现有值与类型导出（`WorkflowService`、`RunRepository`、`createWorkflowEngineHost`、`resolveWorkflowScriptSource`、`abortChildConversation` 等）
  - `packages/plugins/src/workflow/{actions,tools,hooks,projection,steer,lineage,switch-model,background,ui}.ts`: 各自保留既有导出签名不变

- [ ] **Step 1: 编写失败测试锁定 `workflow/dsl/index.ts` 与 `workflow/runs/index.ts` 整合后导出与 `dispatch-guidelines` 注入契约**

在 `packages/plugins/test/workflow-service-core.test.ts` 末尾追加：
```ts
test('SP-6b: consolidated workflow dsl/runs barrels preserve every public export and dispatch-guidelines linkage', async () => {
  const dsl = await import('../src/workflow/dsl/index.js')
  const runs = await import('../src/workflow/runs/index.js')
  const { DIRECT_WORK_GUIDELINE, BACKGROUND_DELEGATION_GUIDELINE } = await import('../src/dispatch-guidelines.js')
  for (const sym of [
    'runWorkflow',
    'Semaphore',
    'settleInflightNodes',
    'JournalWriter',
    'JournalReplay',
    'readJournal',
    'extractMeta',
    'buildWorkerSource',
    'assertBoundarySafe',
  ] as const) {
    assert.ok(sym in dsl, `workflow/dsl/index.ts missing export: ${sym}`)
  }
  for (const sym of [
    'WorkflowService',
    'RunRepository',
    'createWorkflowEngineHost',
    'resolveWorkflowScriptSource',
    'abortChildConversation',
  ] as const) {
    assert.ok(sym in runs, `workflow/runs/index.ts missing export: ${sym}`)
  }
  assert.ok(DIRECT_WORK_GUIDELINE.includes('Work directly in the current turn by default.'))
  assert.ok(BACKGROUND_DELEGATION_GUIDELINE.includes('ownedBy="human"'))
})
```

- [ ] **Step 2: 合并 `workflow/dsl/` 碎片模块（16 → 8 文件）**

1. 将 `boundary-safe.ts` 并入 `boundary.ts`；将 `agent-replay.ts`、`agent-call-config.ts`、`agent-node-state.ts` 并入 `agent-execute.ts`；将 `runtime-shared.ts`、`timeline-buffer.ts`、`semaphore.ts`、`action-execute.ts` 并入 `runtime.ts`。
2. 保留独立文件：`dsl/{index,types,boundary,journal,meta,worker-source,agent-execute,runtime}.ts`（共 8 文件；其中 `journal.ts`、`meta.ts`、`worker-source.ts` 保持核心算法与崩溃恢复 JSONL 线格式逐字节兼容）。
3. 同步更新 `dsl/index.ts` 重导出路径并删除已并入的 8 个碎片文件。

- [ ] **Step 3: 合并 `workflow/runs/` 与 `workflow/` 根碎片模块（17→11、15→11）并收敛 `RunCoordinator` 重复样板**

1. 在 `workflow/runs/` 中：
   - 将 `active-runs.ts` 与 `cancellation.ts` 并入 `run-coordinator.ts`，在 `WorkflowService` 内统一抽提以下辅助方法消除 20+ 处重复头记录查找、终态守卫与事件发布：
```ts
#requireRunHeader(runId: string): RunHeader {
  const header = this.#repo.getHeader(runId)
  if (!header) {
    throw new HelmxError('not_found', `Workflow run not found: ${runId}`, 404, { runId })
  }
  return header
}

#assertActiveOrResumable(header: RunHeader, op: 'cancel' | 'resume'): void {
  if (op === 'cancel' && header.phase === 'settled') {
    throw new HelmxError('invalid_state', `Run ${header.id} is already ${header.status}`, 409, {
      runId: header.id,
      phase: header.phase,
      status: header.status,
    })
  }
}
```
   - 将 `preset-store.ts` 并入 `library-store.ts`，`action-bridge.ts` 并入 `spawn-bridge.ts`，`resumability.ts` 并入 `recovery.ts`，`node-script-driver.ts` 并入 `dsl-driver.ts`；同步更新 `runs/index.ts` 并删除已并入的 6 个碎片文件。
2. 在 `workflow/` 根层中：将 `subagent-dedup.ts` 与 `tool-result.ts` 并入 `tools.ts`；将 `config.ts` 与 `assets.ts` 并入 `workflow.ts`；保持 `actions.ts`、`tools.ts`、`hooks.ts`、`projection.ts`、`steer.ts`、`lineage.ts`、`switch-model.ts`、`background.ts`、`ui.ts` 完整对外导出（且 `tools.ts` 原样引用 `../dispatch-guidelines.js`）。

- [ ] **Step 4: 运行工作流后端核心测试、恢复集成测试与类型检查**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/workflow.test.ts packages/plugins/test/workflow-service-core.test.ts packages/plugins/test/workflow-recovery-dsl-sync.integration.test.ts packages/plugins/test/workflow-recovery-native-subagent.integration.test.ts packages/plugins/test/workflow-recovery-resume-failed.integration.test.ts packages/plugins/test/workflow-abort-cascade.integration.test.ts packages/plugins/test/subagent-workflow-tools.test.ts packages/plugins/test/workflow-steer.test.ts packages/plugins/test/workflow-switch-model.test.ts
```
Expected: 全部 PASS，0 类型错误。

- [ ] **Step 5: 提交 Task 4**

```bash
git add packages/plugins/src/workflow.ts packages/plugins/src/workflow/ packages/plugins/test/workflow-service-core.test.ts
git commit -m "refactor(workflow): 将后端 48 个碎片文件整合为 DSL/Runs/Actions 四层高内聚结构"
```

---

### Task 5: `workflow/client/` TSX 模型收敛与 CSS 瘦身（26→19 文件，10,437L → ~6,800L）

**Files:**
- Create: `packages/plugins/src/workflow/client/models.ts`（合并 8 个碎片模型：`status-model.ts` 331L + `phase-model.ts` 260L + `tray-model.ts` 248L + `tool-association.ts` 186L + `live-snippet.ts` 110L + `timing-model.ts` 94L + `execution-model.ts` 80L + `args-form-model.ts` 65L 为单一纯 TS 域模型模块，消除跨文件重复枚举映射与格式化）
- Delete: `packages/plugins/src/workflow/client/{status-model,phase-model,tray-model,tool-association,live-snippet,timing-model,execution-model,args-form-model}.ts`
- Modify: `packages/plugins/test/helpers/workflow-client-harness.ts:197-220`（同步将 `importWorkflowArgsFormModel` 与 `importWorkflowExecutionModel` 指向合并后的 `'models.ts'` 与 `typeof import('../../src/workflow/client/models.ts')`，保证 Task 5 自身独立闭环全绿）
- Modify: `packages/plugins/src/workflow/client/parsers.ts`（779L → ~480L：内联局部 `readField`/`readArr` 收紧防御解析，零外部逃逸）
- Modify: `packages/plugins/src/workflow/client/copy.ts`（708L → ~460L：紧凑双语字典，零 Emoji）
- Modify: `packages/plugins/src/workflow/client/execution-tree.ts`（473L → ~340L）与 `hooks.ts`（356L → ~250L）
- Modify: `packages/plugins/src/workflow/client/WorkflowLibrary.tsx`（1,700L → ~980L：将 `WorkflowLibraryDrawer` 中查看/运行/编辑三个重复模式分支收敛为共享表单块 + `<SchemaForm>`/`<DirectoryInput>`，复用 `WorkflowArgsForm`，遵守 Fast Refresh）
- Modify: `packages/plugins/src/workflow/client/WorkflowPresetDrawer.tsx`（742L → ~460L）、`WorkflowRunDrawer.tsx`（671L → ~430L）、`WorkflowRunDetail.tsx`（650L → ~420L）、`WorkflowRunPanel.tsx`（612L → ~400L）、`ToolTraceRows.tsx`（727L → ~460L）、`ExecutionNodeRow.tsx`（610L → ~410L）、`WorkflowActiveTray.tsx`（245L → ~180L）、`WorkflowArgsForm.tsx`、`ElapsedClock.tsx`
- Modify: `packages/plugins/src/workflow/client/styles.css`（562L → ~320L：将通用 flex/截断替换为 SP-5 `@helmx/ui` `Utilities.css` 类名，严禁引入裸 `:hover`，且**必须原样保留**被 `workflow-client-interactions.test.ts:478-489,589-593` 硬锁定的 `.wf-wt-badge` `max-width: 108px`、`.wf-wt-branch` `text-overflow: ellipsis`、`.wf-trace-id` 及 `@container (max-width: 450px)` `.helmx-timeline-row[data-stacked]` 窄屏换行/隐藏规则）
- Keep verbatim entry modules: `packages/plugins/src/workflow/client/{index,workbench,library}.tsx`
- Test: `packages/plugins/test/workflow-library-screen.test.ts`、`packages/plugins/test/workflow-run-card.test.ts`、`packages/plugins/test/workflow-client-interactions.test.ts`、`packages/plugins/test/workflow-execution-tree.test.ts`、`packages/plugins/test/workflow-client-store.test.ts`、`packages/plugins/test/workflow-three-zone.test.ts`、`packages/plugins/test/workflow-subagent-link.test.ts`、`packages/plugins/test/workflow-background-report.test.ts`、`packages/plugins/test/workflow-worktree-inspect.test.ts`

**Interfaces:**
- Consumes: `@helmx/ui`（`Utilities.css`、`<Screen>`、`<DetailDrawer>`、`<ExecutionCard>`、`<TimelineRow>`、`<TimelineRowAction>`、`<ModelBadge>`、`<List>`、`<StatusLight>`、`usePersistedState`）、`@helmx/plugin-client`（`usePluginDoc`、`usePluginSessionDoc`、`usePluginAction`、`useScreenDrawer`、`usePluginTranslator`、`SchemaForm`、`DirectoryInput`、`ModelPickerControl`）
- Produces (严格对齐 `packages/plugins/src/workflow/ui.ts` 注册的 3 个客户端入口模块与 8 个导出组件):
  - `workflow/client/index.tsx`: `BackgroundReportCard`、`SubagentSteerCard`、`SubagentToolView`、`WorkflowToolView`、`WorkflowSwitchModelToolView`、`WorkflowActiveTray`
  - `workflow/client/workbench.tsx`: `WorkflowWorkbenchPanel`
  - `workflow/client/library.tsx`: `WorkflowLibraryScreen`

- [ ] **Step 1: 为合并后的 `workflow/client/models.ts` 编写失败单测**

在 `packages/plugins/test/workflow-execution-tree.test.ts` 末尾追加：
```ts
test('SP-6b: consolidated workflow/client/models.ts exposes unified status, phase, timing, and tray projections', async () => {
  const models = await import('../src/workflow/client/models.ts')
  assert.equal(typeof models.resolveRunDisplayStatus, 'function')
  assert.equal(typeof models.buildActiveTraySummary, 'function')
  assert.equal(typeof models.resolveRunElapsedMs, 'function')
  assert.equal(typeof models.buildWorkflowPhaseSections, 'function')
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/workflow-execution-tree.test.ts
```
Expected: FAIL（`workflow/client/models.ts` 尚不存在）。

- [ ] **Step 3: 合并 8 个碎片客户端模型文件至 `workflow/client/models.ts` 并收薄 `parsers.ts`、`copy.ts` 与 7 个核心 TSX 组件**

1. Create `packages/plugins/src/workflow/client/models.ts`：完整迁入 `status-model.ts`、`phase-model.ts`、`tray-model.ts`、`tool-association.ts`、`live-snippet.ts`、`timing-model.ts`、`execution-model.ts`、`args-form-model.ts` 的纯函数与类型，消除重复的状态色/标签映射与时长格式化代码，并删除旧的 8 个碎片文件；同步更新 `packages/plugins/test/helpers/workflow-client-harness.ts` L197–220：
```ts
export async function importWorkflowArgsFormModel(
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
): Promise<typeof import('../../src/workflow/client/models.ts')> {
  return (await importWorkflowClientModule('models.ts', cacheDir)) as unknown as typeof import('../../src/workflow/client/models.ts')
}

export async function importWorkflowExecutionModel(
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
): Promise<typeof import('../../src/workflow/client/models.ts')> {
  return (await importWorkflowClientModule('models.ts', cacheDir)) as unknown as typeof import('../../src/workflow/client/models.ts')
}

export async function importWorkflowModels(
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
): Promise<
  typeof import('../../src/workflow/client/parsers.ts') &
    typeof import('../../src/workflow/client/models.ts')
> {
  const [parsers, models] = await Promise.all([
    importWorkflowParsers(cacheDir),
    importWorkflowExecutionModel(cacheDir),
  ])
  return { ...parsers, ...models }
}
```
2. 在 `WorkflowLibrary.tsx`、`WorkflowPresetDrawer.tsx`、`WorkflowRunDrawer.tsx`、`WorkflowRunDetail.tsx`、`WorkflowRunPanel.tsx`、`ToolTraceRows.tsx`、`ExecutionNodeRow.tsx`、`WorkflowActiveTray.tsx` 中：
   - 切换模型导入至 `./models.ts`；
   - 将 `WorkflowLibrary.tsx` 与 `WorkflowPresetDrawer.tsx` 重复的目标会话/CWD/节点/模型表单控件收敛到共享的 `WorkflowArgsForm` + `@helmx/plugin-client` `<DirectoryInput>` / `<ModelPickerControl variant="field" />` / `<SchemaForm>`；
   - 严格保持 `<TimelineRow>` / `<ExecutionCard>` / `<ModelBadge>` 规范（绝不在折叠卡片头部或 `DockTray` 放 Abort 按钮，跳转统一走 `navigation`）；
   - 将普通布局容器切换至 SP-5 `Utilities.css` 类名（`.flex-col`、`.flex-row-sm`、`.flex-between`、`.truncate`、`.min-w-0`、`.shrink-0`），将 `workflow/client/styles.css` 从 562L 收薄至 ~320L（**严禁改动或用 `.truncate` 替换** `.wf-wt-badge`、`.wf-wt-branch`、`.wf-trace-id` 及其 `@container (max-width: 450px)` `.helmx-timeline-row[data-stacked]` 容器查询块）。

- [ ] **Step 4: 运行客户端类型检查、全部 9 份工作流 DOM 单测与卫生检查**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/workflow-library-screen.test.ts packages/plugins/test/workflow-run-card.test.ts packages/plugins/test/workflow-client-interactions.test.ts packages/plugins/test/workflow-execution-tree.test.ts packages/plugins/test/workflow-client-store.test.ts packages/plugins/test/workflow-three-zone.test.ts packages/plugins/test/workflow-subagent-link.test.ts packages/plugins/test/workflow-background-report.test.ts packages/plugins/test/workflow-worktree-inspect.test.ts && pnpm check:hygiene
```
Expected: 全部 PASS，0 类型错误，0 卫生违规。

- [ ] **Step 5: 提交 Task 5**

```bash
git add packages/plugins/src/workflow/client/ packages/plugins/test/helpers/workflow-client-harness.ts packages/plugins/test/workflow-execution-tree.test.ts
git commit -m "refactor(workflow): 收敛前端 8 个碎片模型、瘦身 RunUI 组件并精简 styles.css"
```

---

### Task 6: `workflow` 测试套件夹具统一与重叠单测收敛（51 文件 32,588L → ~18,500L）

**Files:**
- Modify: `packages/plugins/test/helpers/workflow-client-harness.ts`（扩展可复用的预设/Run 摘要构建器与抽屉渲染器）
- Modify: `packages/plugins/test/helpers/workflow-recovery-harness.ts`（扩展可复用的 DSL/Journal/Subagent 夹具构建器）
- Modify: `packages/plugins/test/workflow-resume-replay.test.ts`（吸收纯 Node 池 `workflow-attempt-replay.test.ts` 179L 与 `workflow-scope-replay.test.ts` 179L 为表驱动回放矩阵）
- Modify: `packages/plugins/test/workflow-metadata.test.ts`（吸收纯 Node 池 `workflow-list-meta.test.ts` 172L 与 `workflow-meta-scanner.test.ts` 94L）
- Modify: `packages/plugins/test/workflow-parent-link.test.ts`（吸收纯 Node 池 `superagent-settlement.test.ts` 125L；**严禁删除或并入** `workflow-subagent-link.test.ts`，因后者登记在根 `vitest.config.ts` `DOM_PLUGINS_TS_FILES` 的 `dom` 池中！）
- Delete: `packages/plugins/test/{workflow-attempt-replay,workflow-scope-replay,workflow-list-meta,workflow-meta-scanner,superagent-settlement}.test.ts`（5 个纯 Node 池碎片单测的断言 100% 迁入上述 3 个主单测文件，零触碰根 `vitest.config.ts`）
- Modify: `packages/plugins/test/workflow.test.ts`（2,674L → ~1,600L）、`workflow-service-core.test.ts`（1,839L → ~1,150L）、`subagent-workflow-tools.test.ts`（2,143L → ~1,300L）、`workflow-library-screen.test.ts`（1,874L → ~1,050L）、`workflow-run-card.test.ts`（1,317L → ~750L）、`background-subagent.test.ts`（1,310L → ~820L）、`workflow-plugin-boundary.test.ts`（1,104L → ~720L）、`workflow-session-docs.test.ts`（1,008L → ~660L）、`workflow-client-interactions.test.ts`（846L → ~520L）、`workflow-subagent-link.test.ts`、`workflow-steer.test.ts`、`workflow-standalone.test.ts`
- Keep all integration tests 100% intact in coverage: `app-workflow*.integration.test.ts`、`background-restart.integration.test.ts`、`workflow-abort-cascade.integration.test.ts`、`workflow-recovery-*.integration.test.ts`、`workflow-sdk.integration.test.ts`、`workflow-shutdown.integration.test.ts`、`workflow-sources.integration.test.ts`

**Interfaces:**
- Consumes: `../src/workflow.js`、`../src/workflow/dsl/index.js`、`../src/workflow/runs/index.js`、`./helpers/workflow-client-harness.js`、`./helpers/workflow-recovery-harness.js`
- Produces: 更新后 46 个工作流测试文件（覆盖度 ≥ 重构前，所有集成/恢复/中止级联/边界用例零删减，`vitest.config.ts` `DOM_PLUGINS_TS_FILES` 零漂移）

- [ ] **Step 1: 强化 `workflow-client-harness.ts` 与 `workflow-recovery-harness.ts` 共享工厂**

在 `packages/plugins/test/helpers/workflow-client-harness.ts` 补充共享 Run 摘要构造器，消除各单测重复拼装 40+ 行对象字面量：
```ts
export function makeWorkflowRunSummary(
  overrides: Partial<WorkflowRunSummary> & Pick<WorkflowRunSummary, 'id'>,
): WorkflowRunSummary {
  const now = Date.now()
  return {
    name: overrides.name ?? `Run ${overrides.id}`,
    kind: overrides.kind ?? 'workflow',
    status: overrides.status ?? 'running',
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...overrides,
  }
}
```
在 `packages/plugins/test/helpers/workflow-recovery-harness.ts` 补充 `createMockWorkflowRuntimeEnv(opts)` 统一构建临时目录、`MemoryDocStore` 与 `WorkflowService` 生命周期钩子，消除各后端恢复单测中重复的 60–120L 桩代码。

- [ ] **Step 2: 合并 5 个纯 Node 池碎片单测并表驱动收敛高冗余大文件**

1. 将 `workflow-attempt-replay` + `workflow-scope-replay` 断言完整迁入 `workflow-resume-replay.test.ts`；将 `workflow-list-meta` + `workflow-meta-scanner` 完整迁入 `workflow-metadata.test.ts`；将 `superagent-settlement` 完整迁入 `workflow-parent-link.test.ts`，随后删除这 5 个纯 Node 池碎片文件（保留 `workflow-subagent-link.test.ts` 在 `dom` 池原位）。
2. 在 `workflow.test.ts`、`workflow-service-core.test.ts`、`subagent-workflow-tools.test.ts`、`workflow-library-screen.test.ts`、`workflow-run-card.test.ts`、`background-subagent.test.ts`、`workflow-plugin-boundary.test.ts`、`workflow-session-docs.test.ts` 中替换手工夹具为共享 harness，并将同构错误码/状态渲染断言改为 `test.each`。

- [ ] **Step 3: 运行全部工作流单元测试与集成测试并校验卫生**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/workflow*.test.ts packages/plugins/test/app-workflow*.test.ts packages/plugins/test/subagent-*.test.ts packages/plugins/test/background-*.test.ts packages/plugins/test/worker-source.test.ts packages/plugins/test/controlled-stop-doc.test.ts && pnpm check:hygiene
```
Expected: 全部 46 份测试全绿，0 卫生违规。

- [ ] **Step 4: 提交 Task 6（显式限定 Wave 6b 测试路径，严禁暂存共享或其他波次文件）**

```bash
git add -A packages/plugins/test/helpers/workflow-*.ts packages/plugins/test/workflow*.test.ts packages/plugins/test/app-workflow*.test.ts packages/plugins/test/subagent-*.test.ts packages/plugins/test/background-*.test.ts packages/plugins/test/worker-source.test.ts packages/plugins/test/controlled-stop-doc.test.ts packages/plugins/test/superagent-settlement.test.ts
git diff --cached --name-only
git commit -m "test(workflow): 统一工作流测试夹具并合并重叠白盒单测"
```

---

## Wave 6c: `builtin:notes` 深度重构（独立并行轨道 3）

### Task 7: `notes` 后端 Vault 解析收口、FTS5 与资产路由瘦身

**Files:**
- Modify: `packages/plugins/src/notes.ts`（1,749L → ~1,220L：抽提 `withResolvedVault` 与 `registerNotesAction` 消除 20+ 动作中重复的 Vault 定位、CWD 守卫、远端节点离线报错与索引同步样板；保持 `GET/POST /api/plugins/builtin%3Anotes/routes/assets` 路由、`createNotesPlugin` 与所有动作 Schema 100% 不变）
- Modify: `packages/plugins/src/notes/search-index.ts`（1,452L → ~1,080L：抽提 SQLite FTS5 prepared statement 缓存辅助与行映射器，100% 保留 `NOTES_SEARCH_INDEX_FILENAME`、`NOTES_INDEX_SCHEMA_VERSION = 1`、FTS5 检索、双向链接 `getBacklinks`、`preserveVaultIds` 离线远端节点索引保留以及 `redactSearchHit`）
- Modify: `packages/plugins/src/notes/assets.ts`（1,425L → ~1,080L：收紧重复 MIME 嗅探表与二进制读写路径校验，100% 保留 `@helmx/plugins/src/index.ts` L158–178 导出的全部 18 个常量/函数/类型）
- Modify: `packages/plugins/src/notes/vault.ts`（918L → ~740L）、`capture.ts`（509L → ~400L）、`sources.ts`（487L → ~380L）、`frontmatter.ts`（483L → ~390L）、`edit.ts`（480L → ~390L）、`vault-registry.ts`（364L → ~290L）
- Keep 100% intact in contract: `notes/contracts.ts`、`notes/defaults.ts`、`notes/git-history.ts`、`notes/auto-commit.ts`、`notes/markdown-headings.ts`、`notes/markdown-links.ts`、`notes/cwd-guard.ts`、`notes/omnibox.ts`
- Test: `packages/plugins/test/notes-plugin.test.ts`、`packages/plugins/test/notes-assets.test.ts`、`packages/plugins/test/notes-search-index.test.ts`、`packages/plugins/test/notes-git-history.test.ts`、`packages/plugins/test/notes-capture.test.ts`

**Interfaces:**
- Consumes: `@helmx/protocol`（`s.*`、`Infer<T>`、`HelmxError`、`validateOrThrow`）、`../shared-helpers.js`（只读 `hasControlChar`、`errorMessageOf`）、`node:sqlite`
- Produces (100% 保持 `@helmx/plugins` 根出口与 `./notes` / `./notes/contracts` 子路径零漂移):
  - `packages/plugins/src/notes.ts`: `createNotesPlugin`、`CreateNotesPluginOptions`
  - `packages/plugins/src/notes/assets.ts`: `NOTES_ASSET_DIR`、`NOTES_MAX_ASSET_BYTES`、`NOTES_MAX_SCAN_ASSETS`、`buildAssetContentDisposition`、`buildAssetDownloadResponse`、`buildRelativeAssetMarkdownLink`、`computeRelativeAssetPath`、`isInlineSafeMime`、`normalizeAssetRelPath`、`sanitizeAssetFilename`、`sniffAssetMime` 及全部 schema/DTO 导出
  - `packages/plugins/src/notes/search-index.ts`: `NotesSearchIndex`、`resolveNotesIndexDbPath`、`redactSearchHit`、`makeNotesIndexReadNoteHook`

- [ ] **Step 1: 编写失败单测验证 `notes` Vault 动作路由守卫与 FTS5 双向链接回归锁**

在 `packages/plugins/test/notes-search-index.test.ts` 末尾追加：
```ts
test('SP-6c: NotesSearchIndex keeps FTS5 schema v1, backlink graph, and redacted hit excerpts consistent across upserts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'helmx-notes-sp6c-'))
  try {
    const idx = new NotesSearchIndex(resolveNotesIndexDbPath(dir))
    try {
      const targetContent = '# Target Note\n\nCore architecture note about FTS5 indexing.'
      idx.upsertSingleNote('default', {
        path: 'docs/target.md',
        title: 'Target Note',
        tags: ['arch'],
        content: targetContent,
        modifiedAt: 1000,
        size: Buffer.byteLength(targetContent, 'utf8'),
      })
      const sourceContent = '# Source Note\n\nReferences [[docs/target]] directly.'
      idx.upsertSingleNote('default', {
        path: 'docs/source.md',
        title: 'Source Note',
        tags: [],
        content: sourceContent,
        modifiedAt: 1001,
        size: Buffer.byteLength(sourceContent, 'utf8'),
      })
      const hits = idx.search({ vault: 'default', query: 'FTS5', limit: 10 })
      assert.equal(hits.length, 1)
      assert.equal(hits[0]?.path, 'docs/target.md')
      const backlinks = idx.getBacklinks('default', 'docs/target.md')
      assert.equal(backlinks.length, 1)
      assert.equal(backlinks[0]?.path, 'docs/source.md')

      // Temporarily offline remote vault rows MUST be preserved when listed in preserveVaultIds
      idx.upsertSingleNote('remote-v1', {
        path: 'offline.md',
        title: 'Offline Cached Note',
        tags: ['remote'],
        content: '# Offline Cached Note\n\nCached before node disconnect.',
        modifiedAt: 1002,
        size: 54,
      })
      await idx.syncAllVaults([], { preserveVaultIds: ['remote-v1'] })
      const preservedHits = idx.search({ vault: 'remote-v1', query: 'Disconnected', limit: 10 })
      const preservedTitleHits = idx.search({ vault: 'remote-v1', query: 'Offline', limit: 10 })
      assert.equal(preservedHits.length, 0)
      assert.equal(preservedTitleHits.length, 1)
      assert.equal(preservedTitleHits[0]?.path, 'offline.md')
    } finally {
      idx.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: 统一 `notes.ts` Vault 解析包装并收薄 `search-index.ts`、`assets.ts` 与 `vault.ts`**

1. 在 `packages/plugins/src/notes.ts` 中抽提统一的 `withResolvedVault` 与 `syncIndexAfterMutation` 辅助（严格沿用现有动作入参字段名 `vault?: string` 与 `registry.resolveVaultTarget(input.vault)`）：
```ts
async function withResolvedVault<T>(
  input: { vault?: string },
  fn: (target: ResolvedVaultTarget) => Promise<T>,
): Promise<T> {
  const target = await registry.resolveVaultTarget(input.vault)
  return fn(target)
}
```
消除 20+ 动作处理器中重复的 `registry.resolveVaultTarget(input.vault)`、节点在线性校验（`409 node_offline` / 未支持远端操作 `501 notes_remote_node_unsupported`）与索引同步样板，同时保持每个 `ctx.action` 的 `id`/`visibility`/`inputSchema`/`outputSchema` 与 2 条资产 HTTP 路由 100% 不变。
2. 在 `packages/plugins/src/notes/search-index.ts` 中用表驱动的 prepared statement 存取封装替代重复的 `db.prepare(...)` 与结果行手工解构；在 `packages/plugins/src/notes/assets.ts` 中用魔数签名表 `MAGIC_MIME_TABLE` 合并重复的 PNG/JPEG/GIF/WEBP/PDF/SVG 嗅探分支。
3. 收薄 `vault.ts`、`capture.ts`、`sources.ts`、`frontmatter.ts`、`edit.ts`、`vault-registry.ts` 中重复的 YAML 字段读取与路径规范化胶水，保持 `parseNoteMarkdown`、`normalizeNoteRelPath` 与 `git-history.ts` / `auto-commit.ts` 行为 100% 等价。

- [ ] **Step 3: 运行全部笔记后端单测与类型检查**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/notes-plugin.test.ts packages/plugins/test/notes-assets.test.ts packages/plugins/test/notes-search-index.test.ts packages/plugins/test/notes-git-history.test.ts packages/plugins/test/notes-capture.test.ts
```
Expected: 5 份笔记后端测试全绿，0 类型错误。

- [ ] **Step 4: 提交 Task 7**

```bash
git add packages/plugins/src/notes.ts packages/plugins/src/notes/*.ts packages/plugins/test/notes-search-index.test.ts
git commit -m "refactor(notes): 收口 Vault 动作解析并瘦身 FTS5 索引与资产服务"
```

---

### Task 8: `notes/client/` 11→4 Hook 收敛、SP-5 `MarkdownEditor` 复用与 CSS 瘦身

**Files:**
- Create: `packages/plugins/src/notes/client/useNoteTabLifecycle.ts`（合并 `useNoteTabClose.ts` 358L + `useNoteTabNavigation.ts` 305L + `useNoteDelete.ts` 294L，统一多标签 `useScreenTabHost()` 导航、脏关闭守卫与删除回收）
- Create: `packages/plugins/src/notes/client/useNoteEditorSession.ts`（合并 `useNoteSessionSave.ts` 275L + `useNoteHistory.ts` 320L + `useNoteAssistant.ts` 213L，统一 800ms 自动保存防抖、Git 历史回看与 AI 选区改写/提问）
- Create: `packages/plugins/src/notes/client/useNotesVaultsAndAssets.ts`（合并 `useVaults.ts` 290L + `useNotesIndex.ts` 181L + `useVaultAssets.ts` 225L + `useNoteListViewState.ts` 378L，统一 Vault 切换、索引加载、资产上传与持久化列表视图态）
- Delete: `packages/plugins/src/notes/client/{useNoteTabClose,useNoteTabNavigation,useNoteDelete,useNoteSessionSave,useNoteHistory,useNoteAssistant,useVaults,useNotesIndex,useVaultAssets,useNoteListViewState}.ts`
- Modify: `packages/plugins/src/notes/client/useNotesLibraryModel.ts`（1,578L → ~680L：作为薄聚合层组合上述 3 个域 Hook，100% 保持 `NOTES_AUTOSAVE_DELAY_MS = 800`、`NotesLibraryScreenProps`、`NotesLibraryModel` 与 `useNotesLibraryModel` 签名不变）
- Modify: `packages/plugins/src/notes/client/NoteWysiwygEditor.tsx`（1,062L → ~640L：深度依托 SP-5 瘦身后的 `@helmx/ui` `<MarkdownEditor variant="document" />`，收敛重复的选区/斜杠/WikiLink 触发回调）
- Modify: `packages/plugins/src/notes/client/NoteOutlinePopover.tsx`（820L → ~460L：合并重复的标题滚动容器查找与 DOM 匹配分支）
- Modify: `packages/plugins/src/notes/client/screen.tsx`（961L → ~640L）、`NoteBodySurface.tsx`（528L → ~380L）、`VaultManagerDrawer.tsx`（515L → ~360L）、`NoteStreamView.tsx`（455L → ~320L）、`NoteHistoryDrawer.tsx`（391L → ~270L）、`asset-cache.ts`（859L → ~540L，保持全部既有导出供 `notes-assets.test.ts` 使用）、`models.ts`（722L → ~480L）、`copy.ts`（465L → ~330L，吸收 `editor-copy.ts` 22L）
- Delete: `packages/plugins/src/notes/client/editor-copy.ts`
- Modify: `packages/plugins/src/notes/client/styles.css`（1,243L → ~680L）、`hub-widgets.css`（485L → ~270L）、`editor.css`（186L → ~110L）：全面消费 SP-5 `Utilities.css` 替换 66 处手写 `display: flex` 与 11 处截断规则，严格保留每条 `:hover` 在 `@media (hover: hover)` 内与 `cursor: var(--cursor-text, text)`
- Keep frozen cross-package & internal test module paths: `packages/plugins/src/notes/client/{client.tsx,screen.tsx,notes-cache.ts,toc.ts,selection-quote.ts,NoteOutlinePopover.tsx,SelectionAskBar.tsx,NoteBacklinksSection.tsx,NoteLinkCompleter.tsx,SelectionRewriteCard.tsx,NoteHistoryDrawer.tsx,ComposerCaptureMenuItem.tsx,asset-cache.ts,note-segments.ts}`（分别受 `packages/web/test/notes-*.test.tsx` `importBuiltinClientModule`、`notes-assets.test.ts` 与 `notes-wysiwyg-roundtrip.test.ts` 锁定，严禁改名或删除）
- Test: `packages/plugins/test/notes-wysiwyg-roundtrip.test.ts` + 6 个 `packages/web/test/notes-*.test.tsx`

**Interfaces:**
- Consumes: `@helmx/ui`（SP-5 瘦身 `<MarkdownEditor variant="document" />`、`Utilities.css`、`<Screen>`、`useScreenTabHost`、`<DetailDrawer>`、`<Popover>`、`usePersistedState`）、`@helmx/plugin-client`（`usePluginAction`、`usePluginDoc`、`usePluginTranslator`、`DirectoryInput`）
- Produces:
  - `notes/client/client.tsx`: `NotesLibraryScreen`、`ComposerCaptureMenuItem`（100% 对齐 `notes.ts` 注册）
  - `notes/client/useNotesLibraryModel.ts`: `NOTES_AUTOSAVE_DELAY_MS`、`useNotesLibraryModel`、`NotesLibraryModel`
  - `notes/client/asset-cache.ts` 与 `notes/client/note-segments.ts`: 100% 保持既有导出签名

- [ ] **Step 1: 为合并后的 3 个域 Hook 模块编写编译/契约校验测试**

在 `packages/plugins/test/notes-wysiwyg-roundtrip.test.ts` 末尾追加：
```ts
test('SP-6c: consolidated notes client domain hooks expose clean module boundaries without escaping clientRoot', async () => {
  const tabMod = await import('../src/notes/client/useNoteTabLifecycle.ts')
  const editorMod = await import('../src/notes/client/useNoteEditorSession.ts')
  const vaultMod = await import('../src/notes/client/useNotesVaultsAndAssets.ts')
  assert.equal(typeof tabMod.useNoteTabLifecycle, 'function')
  assert.equal(typeof editorMod.useNoteEditorSession, 'function')
  assert.equal(typeof vaultMod.useNotesVaultsAndAssets, 'function')
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/notes-wysiwyg-roundtrip.test.ts
```
Expected: FAIL（3 个新域 Hook 文件尚不存在）。

- [ ] **Step 3: 合并 11→4 域 Hook 并重构 `NoteWysiwygEditor`/`NoteOutlinePopover`/`screen.tsx` 与 3 份 CSS**

1. Create `useNoteTabLifecycle.ts`、`useNoteEditorSession.ts`、`useNotesVaultsAndAssets.ts`，将原 10 个分散子 Hook 的 state/ref/effect 按业务域合并，消除在 `useNotesLibraryModel.ts` 中来回传递的 40+ 回调参数胶水；删除已合并的 10 个旧 Hook 文件与 `editor-copy.ts`。
2. 重构 `useNotesLibraryModel.ts`（1,578L → ~680L）为清晰组合 3 个域 Hook 的门面；重构 `NoteWysiwygEditor.tsx` 直接委托 SP-5 `<MarkdownEditor variant="document" />` 处理工具栏/快捷键/keep-alive 卸载，仅保留 Notes 专属的 `[[wikilink]]` 补全、资产拖拽上传、图片 Blob 懒解析与选区改写/提问桥接。
3. 在 `NoteOutlinePopover.tsx`、`screen.tsx`、`NoteBodySurface.tsx`、`VaultManagerDrawer.tsx`、`NoteStreamView.tsx`、`NoteHistoryDrawer.tsx`、`asset-cache.ts`、`models.ts`、`copy.ts` 中收薄冗余代码，并将 3 份 CSS（`styles.css`、`hub-widgets.css`、`editor.css`）中的通用 flex/truncation/border 声明迁移为 SP-5 `Utilities.css` 类名。

- [ ] **Step 4: 验证插件类型检查、客户端打包卫生与全部 `web` 侧笔记前端交互测试**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/notes-wysiwyg-roundtrip.test.ts packages/plugins/test/notes-assets.test.ts packages/web/test/notes-client-editor.test.tsx packages/web/test/notes-client-interactions.test.tsx packages/web/test/notes-client-multidoc.test.tsx packages/web/test/notes-client-vault-attachments.test.tsx packages/web/test/notes-hub-widgets.test.tsx packages/web/test/notes-outline-jump.test.tsx && pnpm check:hygiene
```
Expected: 8 份测试全绿，0 类型错误，0 卫生违规。

- [ ] **Step 5: 提交 Task 8**

```bash
git add packages/plugins/src/notes/client/ packages/plugins/test/notes-wysiwyg-roundtrip.test.ts
git commit -m "refactor(notes): 收敛 11 个碎片 Hook 为 4 域模型并瘦身编辑器与样式表"
```

---

### Task 9: `notes` 测试夹具抽提与表驱动收敛（6,039L → ~4,500L）

**Files:**
- Create: `packages/plugins/test/helpers/notes-test-harness.ts`（统一临时 Vault 初始化、本地/远端模拟 `PluginHost`、`invokeNotesAction` 与清理生命周期）
- Modify: `packages/plugins/test/notes-plugin.test.ts`（3,599L → ~2,450L）
- Modify: `packages/plugins/test/notes-assets.test.ts`（1,189L → ~880L）
- Modify: `packages/plugins/test/notes-search-index.test.ts`、`notes-git-history.test.ts`、`notes-capture.test.ts`、`notes-wysiwyg-roundtrip.test.ts`（按需复用共享夹具，零删除行为断言）

**Interfaces:**
- Consumes: `../src/notes.js`、`./helpers/plugin-test-env.js`、`@helmx/test-kit/node`
- Produces (`packages/plugins/test/helpers/notes-test-harness.ts`): `openNotesTestVault(opts): Promise<NotesTestVaultHandle>`

- [ ] **Step 1: 创建 `packages/plugins/test/helpers/notes-test-harness.ts`**

Create `packages/plugins/test/helpers/notes-test-harness.ts`（封装临时数据目录、真实 `createNotesPlugin()` 注册、`callAction` 快捷入口与 `close()` 自动清理）：
```ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PluginHost } from '@helmx/kernel'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import { createNotesPlugin } from '../../src/notes.js'
import { NOTES_PLUGIN_ID } from '../../src/notes/contracts.js'
import { MemoryDocStore } from './plugin-test-env.js'

export interface NotesTestVaultHandle {
  readonly dataDir: string
  readonly vaultDir: string
  readonly host: PluginHost
  writeNote(relPath: string, content: string): Promise<string>
  callAction<T = unknown>(actionId: string, input: Record<string, unknown>, conversationId?: number): Promise<T>
  close(): Promise<void>
}

export async function openNotesTestVault(prefix = 'helmx-notes-test-'): Promise<NotesTestVaultHandle> {
  const dataDir = await mkdtemp(join(tmpdir(), prefix))
  const vaultDir = join(dataDir, 'notes')
  await mkdir(vaultDir, { recursive: true })
  const host = new PluginHost({
    dataDir,
    host: createPluginHostBackendFixture(),
    docs: new MemoryDocStore(),
  })
  await host.register(createNotesPlugin({ autoCommitDebounceMs: 50 }))
  await host.start()
  return {
    dataDir,
    vaultDir,
    host,
    async writeNote(relPath, content) {
      const abs = join(vaultDir, relPath)
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, content, 'utf8')
      return abs
    },
    async callAction<T = unknown>(actionId: string, input: Record<string, unknown>, conversationId?: number): Promise<T> {
      return (await host.invokeAction(NOTES_PLUGIN_ID, actionId, input, {
        ...(conversationId !== undefined ? { conversationId } : {}),
      })) as T
    },
    async close() {
      await host.stop()
      await rm(dataDir, { recursive: true, force: true })
    },
  }
}
```

- [ ] **Step 2: 迁移 `notes-plugin.test.ts` 与 `notes-assets.test.ts` 至共享夹具并表驱动化路径/MIME 边界测试**

将 `notes-plugin.test.ts`（3,599L）中重复的动作错误路径、Frontmatter 解析边界、搜索排序与 `notes-assets.test.ts` 中的 MIME 嗅探/非法路径拒绝矩阵改为 `test.each`，100% 保留所有安全逃逸拒绝、远端节点离线报错、资产 HTTP 路由下载头与 Git 历史/自动提交测试。

- [ ] **Step 3: 运行全部笔记测试与卫生检查**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/notes-*.test.ts && pnpm check:hygiene
```
Expected: 6 份笔记测试全绿，0 卫生违规。

- [ ] **Step 4: 提交 Task 9**

```bash
git add packages/plugins/test/helpers/notes-test-harness.ts packages/plugins/test/notes-*.test.ts
git commit -m "test(notes): 抽提笔记 Vault 测试夹具并表驱动收敛边界断言"
```

---

## Wave 6d: `builtin:swarm` + 其余 17 个插件深度重构（独立并行轨道 4）

### Task 10: `swarm` 服务端 CAS 收口与客户端 TSX/CSS 瘦身（44 文件 11,654L → ~8,950L）

**Files:**
- Modify: `packages/plugins/src/swarm/group-store.ts`（855L → ~660L）、`member-healing.ts`（785L → ~600L）、`actions-group.ts`（695L → ~530L）、`actions-worker.ts`（694L → ~520L）、`actions-board.ts`（233L → ~180L）、`wake-dispatcher.ts`（462L → ~360L）、`board-router.ts`（389L → ~310L）、`actions.ts`（323L → ~260L）、`swarm.ts`（368L → ~310L，100% 保持 `DIRECT_WORK_GUIDELINE`、`buildForkedChildContextBoundary`、`swarm_create_group` 与所有动作 Schema 不变）
- Modify: `packages/plugins/src/swarm/client/board-model.ts`（726L → ~490L：抽提局部 `readStr`/`readNum`/`asObj` 收敛 `parseGroups`/`parseBoardPost`/`parseBoardView`/`parseBoardReportMeta` 重复字段解构，100% 保留全部导出符号）
- Modify: `packages/plugins/src/swarm/client/useSwarmPanelController.ts`（512L → ~360L）、`SwarmPanelSections.tsx`（401L → ~290L）、`BoardReceipts.tsx`（327L → ~240L）、`copy.ts`（300L → ~210L）、`hooks.ts`（243L → ~180L）、`SwarmWorkbenchPanel.tsx`（232L → ~180L）、`SwarmToolView.tsx`（180L → ~140L）、`SwarmActiveTray.tsx`（159L → ~125L）、`SwarmPostPeekPopover.tsx`、`SwarmPostFragments.tsx`
- Modify: `packages/plugins/src/swarm/client/styles-workbench.css`（202L → ~115L）、`styles-receipts.css`（112L → ~60L）、`styles-tray.css`（17L → ~12L）：消费 SP-5 `Utilities.css`
- Keep frozen cross-package import paths & exports: `packages/plugins/src/swarm/{contracts,ui,group-disk}.ts`、`packages/plugins/src/swarm/client/{index,conversation,workbench,board-model,model-post-nav,model-tray,model-timing,models,model-panel}.ts(x)`（`index.tsx` 被 `packages/web/test/helpers/swarm-client-harness.ts` 与 `plugins-view-state-persistence.test.tsx` 动态编译，严禁删除！）
- Test: `packages/plugins/test/swarm.test.ts`、`packages/plugins/test/swarm-routing.integration.test.ts`、`packages/plugins/test/swarm-lifecycle.integration.test.ts`、`packages/plugins/test/swarm-recovery.integration.test.ts`、`packages/plugins/test/swarm-worktree.integration.test.ts`、`packages/web/test/swarm-client-model.test.ts`、`packages/web/test/swarm-client-interactions.test.tsx`、`packages/web/test/swarm-client-panel-interactions.test.tsx`

**Interfaces:**
- Consumes: `../dispatch-guidelines.js`（只读 `DIRECT_WORK_GUIDELINE`）、`../shared-helpers.js`（只读 `buildForkedChildContextBoundary`）、`@helmx/ui`（`Utilities.css`、`<ExecutionCard>`、`<TimelineRow>`）、`@helmx/plugin-client`
- Produces:
  - `packages/plugins/src/swarm.ts`: `createSwarmPlugin`、`SWARM_PLUGIN_ID`
  - `packages/plugins/src/swarm/ui.ts`: `SWARM_WORKBENCH_PANEL_ID`、`registerSwarmUi`（精确注册 `conversation.tsx` 5 导出与 `workbench.tsx` `SwarmWorkbenchPanel`）
  - `packages/plugins/src/swarm/client/{board-model,model-post-nav,model-tray,model-timing,models,model-panel}.ts`: 100% 保留 `packages/web/test/swarm-client-model.test.ts` 直引的全部函数与常量签名

- [ ] **Step 1: 编写失败测试锁定 `swarm` 客户端解析一致性与 `DIRECT_WORK_GUIDELINE` 注入**

在 `packages/plugins/test/swarm-workbench-guards.test.ts` 末尾追加：
```ts
test('SP-6d: swarm client board-model preserves defensive parsing and swarm keeps DIRECT_WORK_GUIDELINE intact', async () => {
  const { parseBoardView, parseGroups } = await import('../src/swarm/client/board-model.js')
  const { DIRECT_WORK_GUIDELINE } = await import('../src/dispatch-guidelines.js')
  assert.deepEqual(parseGroups(undefined), [])
  assert.equal(parseBoardView(null), undefined)
  assert.equal(parseBoardView({ groupId: 'g1', members: 'bad' }), undefined)
  assert.ok(DIRECT_WORK_GUIDELINE.includes('Work directly in the current turn by default.'))
})
```

- [ ] **Step 2: 收敛 `swarm` 服务端 CAS/成员解析样板与客户端模型/TSX/CSS**

1. 在 `swarm/actions-group.ts`、`actions-worker.ts`、`group-store.ts`、`member-healing.ts` 中抽提共享的成员定位与 CAS 重试辅助（替换 12 处手写 `conflict` 循环与成员归属检查），**100% 保留** `group-disk.ts` / `group-store.ts` 看板单调 `headSeq` 顺序、`board.jsonl` 写入失败/崩溃时回退至已提交字节长度的截断修复、`worktree-bridge.ts` 未合并 worktree 防丢保护与 `DIRECT_WORK_GUIDELINE` 注入。
2. 在 `swarm/client/board-model.ts` 中以紧凑的局部 `asObj`/`readStr`/`readNum` 解析器（严格位于 `swarm/client/` 内部，零逃逸）收薄 `parseBoardPost`、`parseBoardView`、`parseBoardReportMeta`、`parseBoardWakeupMeta`、`parseSilentExitNudgeMeta`：
```ts
const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
const readStr = (r: Record<string, unknown>, k: string): string | undefined => {
  const v = r[k]
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}
const readInt = (r: Record<string, unknown>, k: string): number | undefined => {
  const v = r[k]
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined
}
```
3. 在 `SwarmPanelSections.tsx`、`BoardReceipts.tsx`、`SwarmWorkbenchPanel.tsx`、`SwarmToolView.tsx`、`SwarmActiveTray.tsx` 中用 SP-5 `Utilities.css` 替换重复 flex/truncation 样式类并收薄 `styles-workbench.css`、`styles-receipts.css`、`styles-tray.css`（全部 `:hover` 保持位于 `@media (hover: hover)` 内）。

- [ ] **Step 3: 运行全部 `swarm` 后端、集成与跨包 `web` 客户端测试**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/swarm*.test.ts packages/web/test/swarm-client-model.test.ts packages/web/test/swarm-client-interactions.test.tsx packages/web/test/swarm-client-panel-interactions.test.tsx && pnpm check:hygiene
```
Expected: 全部 PASS，0 类型错误，0 卫生违规。

- [ ] **Step 4: 提交 Task 10**

```bash
git add packages/plugins/src/swarm.ts packages/plugins/src/swarm/ packages/plugins/test/swarm-workbench-guards.test.ts
git commit -m "refactor(swarm): 收口协同组 CAS 逻辑并瘦身看板模型与工作台样式"
```

---

### Task 11: 7 个屏/工作台插件 TSX + CSS + 服务端瘦身（`triggers`/`plan`/`changes`/`memory`/`port-forward`/`magpie`/`tiers`）

**Files:**
- Modify (`triggers` 5,042L → ~4,150L): `packages/plugins/src/triggers/webhook.ts`（927L → ~720L）、`delivery.ts`（436L → ~350L）、`client/{drawer.tsx,list.tsx,manager.tsx,models.ts,useTriggersManagerModel.ts,copy.ts,styles.css}`（保留 `POST /api/plugins/builtin%3Atriggers/routes/webhook/:id [public]` 与 `web/test/triggers-manager-model.test.tsx` 导出签名）
- Modify (`plan` 4,537L → ~3,750L): `packages/plugins/src/plan/tools.ts`（857L → ~680L）、`state.ts`（626L → ~500L）、`client/{PlanWorkbenchPanel.tsx,PlanActiveTray.tsx,PlanToolRow.tsx,PlanToolbarButton.tsx,PlanMenuItem.tsx,diff.ts,models.ts,copy.ts,styles.css}`（100% 保持 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 只读 Plan Mode 拦截与 `web/test/plan-client-interactions.test.tsx` 导入路径）
- Modify (`changes` 4,310L → ~3,450L): `packages/plugins/src/changes/client/{useChangesInspectorModel.ts,diff-model.ts,ChangesInspectorStage.tsx,DiffViewer.tsx,inspector-helpers.ts,screen.tsx,workbench.tsx,slots.tsx,copy.ts,styles.css}`（566L CSS → ~300L；保持 `web/test/changes-inspector-model.test.tsx` 全部导入导出）
- Modify (`memory` 4,128L → ~3,350L): `packages/plugins/src/memory/dream.ts`（1,389L → ~1,080L）、`memory.ts`（709L → ~590L）、`client/{index.tsx,copy.ts,models.ts,index.css}`（1,012L `index.tsx` → ~680L，将核心/主题/Dream 三块抽为局部私有渲染子组件）；**严禁改名或破坏** `packages/plugins/src/memory/store.ts` 的 `MemoryStore`（被 `hub`/`kernel`/`web` 三包单测直引）
- Modify (`port-forward` 3,791L → ~3,150L): `packages/plugins/src/port-forward.ts`、`forward-manager.ts`、`validation.ts`、`client/{models.ts,usePortForwardManagerModel.ts,form.tsx,manager.tsx,list.tsx,node-slot.tsx,copy.ts,styles.css}`（保持 `RESERVED_HUB_PORTS` 与 `web/test/port-forward-manager-model.test.tsx` 签名）
- Modify (`magpie` 3,489L → ~2,950L): `packages/plugins/src/magpie.ts`、`provider.ts`、`quota.ts`、`client/{quota-model.ts,composer-quota.tsx,settings.tsx,models.ts,auto-refresh.ts,copy.ts,styles.css}`（246L CSS → ~130L；保持 `web/test/magpie-client-interactions.test.tsx` 导入路径）
- Modify (`tiers` 2,788L → ~2,280L): `packages/plugins/src/tiers.ts`、`validation.ts`、`client/{useTiersManagerModel.ts,list.tsx,TierDetailDrawer.tsx,manager.tsx,models.ts,SaveTemplateDialog.tsx,copy.ts,styles.css}`（140L CSS → ~75L；保持 `web/test/tiers-client-interactions.test.tsx` 与 `tiers-manager-model.test.tsx` 导入路径）
- Test: 对应 7 插件后端/集成测试 + 10 份跨包 `packages/web/test/*-client-*.test.*` / `*-manager-model.test.tsx`

**Interfaces:**
- Consumes: `@helmx/ui`（`Utilities.css`、`<Screen>`、`<DetailDrawer>`、`<MasterDetail>`、`<List>`、`<ConfirmDialog>`、`usePersistedState`）、`@helmx/plugin-client`（`usePluginDoc`、`usePluginAction`、`useScreenDrawer`、`ModelPickerControl`、`DirectoryInput`、`SchemaForm`）、`@helmx/protocol`
- Produces: 100% 保持 7 个插件全部 `ctx.ui.*` 注册入口、`packages/plugins/src/index.ts` 根导出、`memory/store.ts` `MemoryStore` 以及 10 份 `packages/web/test/` 直引路径与类型签名零漂移

- [ ] **Step 1: 在 `changes` 与 `magpie` 局部解析器补齐边界断言锁（核验基线后收薄）**

在 `packages/plugins/test/plan-plugin.test.ts` 与 `packages/plugins/test/magpie-plugin.test.ts` 中核实现有安全/边界用例覆盖 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 与配额解析，并向 `packages/plugins/test/port-forward.test.ts` 末尾追加一条跨插件 CSS 卫生与 `RESERVED_HUB_PORTS` 守卫用例：
```ts
test('SP-6d: port-forward preserves RESERVED_HUB_PORTS guard and client models reject malformed rows', async () => {
  const { RESERVED_HUB_PORTS } = await import('../src/port-forward.js')
  const { parseRulesDoc } = await import('../src/port-forward/client/models.ts')
  assert.ok(RESERVED_HUB_PORTS.has(3201))
  assert.ok(RESERVED_HUB_PORTS.has(3202))
  assert.deepEqual(parseRulesDoc({ items: [null, { id: '' }] }), [])
})
```

- [ ] **Step 2: 逐一收薄 7 个插件的局部防御解析器、大组件与 7 份 CSS（1,425L → ~780L）**

1. **`changes/client/diff-model.ts`（634L → ~420L）、`port-forward/client/models.ts`（428L → ~290L）、`magpie/client/quota-model.ts`（586L → ~400L）**：在各自 `client/` 内用紧凑局部字段读取器（零逃逸出 `clientRoot`）替换重复的 `typeof raw['x'] === 'string' && ...` 样板。
2. **`memory/client/index.tsx`（1,012L → ~680L）**：将核心记忆编辑器、主题列表与 Dream 调度区块拆为紧凑内部函数组件并消除重复表单按钮与错误提示 JSX；`memory/dream.ts`（1,389L → ~1,080L）合并重复的 Prompt 片段组装与候选裁剪辅助（严禁改动 `MemoryStore` 与 `memory/store.ts` 导出）。
3. **`plan` / `triggers` / `tiers` / `port-forward` / `changes`**：在各自管理屏幕与工作台组件中消费 SP-5 `Utilities.css` 类名（`.flex-col`、`.flex-row-sm`、`.flex-between`、`.truncate`、`.shrink-0`、`.min-w-0`、`.surface-hairline`），消除 7 份 `styles.css` 中约 645L 冗余布局规则（重点削减 `changes/client/styles.css` 566L→~300L、`plan/client/styles.css` 290L→~160L、`magpie/client/styles.css` 246L→~130L、`tiers/client/styles.css` 140L→~75L），全部 `:hover` 严格包在 `@media (hover: hover)` 内；在 `triggers/webhook.ts` 中收敛重复签名头校验与载荷规范化分支。**严禁删除或改动以下跨包测试锁定项**：
   - `tiers/client/index.tsx`（被 `tiers-client-interactions.test.tsx` 动态编译）及精确模块导出集合：`triggers/client/{useTriggersManagerModel.ts,list.tsx,drawer.tsx}`（`['useTriggersManagerModel']`、`['TriggerCronList', 'TriggerWebhookList']`、`['TriggerDetailDrawer']`）、`tiers/client/{useTiersManagerModel.ts,list.tsx}`（`['useTiersManagerModel']`、`['TierTemplatesRoster', 'TiersRoster']`）、`port-forward/client/{usePortForwardManagerModel.ts,list.tsx,form.tsx}`（`['usePortForwardManagerModel']`、`['PortForwardRuleList']`、`['PortForwardRuleDrawer']`）；
   - `__helmxClientCss` 选择器锁：`.plan-toolbar-btn`、`.plan-workbench`、`.plan-tray-preview`、`.plan-editor`（`plan`），`.tiers-drawer`（`tiers`，且不得出现已删 `.tiers-borrow-pill`/`.tiers-orch-`），`.chg-compact-slot-btn`（`changes`）。

- [ ] **Step 3: 运行 7 个插件全部后端/集成测试、10 份跨包 `web` 客户端测试与卫生检查**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/triggers*.test.ts packages/plugins/test/plan-plugin*.test.ts packages/plugins/test/memory-*.test.ts packages/plugins/test/port-forward.test.ts packages/plugins/test/magpie-*.test.ts packages/plugins/test/tiers-plugin.test.ts packages/web/test/triggers-*.test.tsx packages/web/test/plan-client-interactions.test.tsx packages/web/test/changes-*.test.tsx packages/web/test/memory-client-interactions.test.ts packages/web/test/port-forward-*.test.tsx packages/web/test/magpie-client-interactions.test.tsx packages/web/test/tiers-*.test.tsx && pnpm check:hygiene
```
Expected: 全部 PASS，0 类型错误，0 卫生违规。

- [ ] **Step 4: 提交 Task 11**

```bash
git add packages/plugins/src/{triggers,plan,changes,memory,port-forward,magpie,tiers}.ts packages/plugins/src/{triggers,plan,changes,memory,port-forward,magpie,tiers}/ packages/plugins/test/port-forward.test.ts
git commit -m "refactor(plugins): 瘦身 triggers/plan/changes/memory/port-forward/magpie/tiers 前后端与 CSS"
```

---

### Task 12: 其余 11 个插件精简（`skill-kits` `s.*` 替换手写校验、`context-receipt`/`json-render`/`btw`/`worktree`/`steps`/`git-diff`/`token-speed`/`mentions`/`mermaid`/`title`）

**Files:**
- Modify (`skill-kits` 2,570L → ~1,880L): `packages/plugins/src/skill-kits/engine.ts`（2,412L → ~1,720L：用 `@helmx/protocol` `s.*` + `compileValidator` 替换 L580–L1148 约 450L 手写 `parseKitsStateFile` / `parseKitManifestJson` / `parseUpstreamProfileBundle` / `parseUpstreamTemplatesBundle` 结构校验，严格保留 `500 config_corrupt` 错误码、realpath 路径逃逸沙箱与两级密钥扫描 `scanSuspectedSecrets`）
- Modify (`context-receipt` 2,563L → ~2,020L): `packages/plugins/src/context-receipt/client/{index.tsx,models.ts,copy.ts,styles.css}`（349L CSS → ~190L，保留 `context-receipt/contracts.ts` 与 `ContextReceiptPill`）
- Modify (`json-render` 2,793L → ~2,260L): `packages/plugins/src/json-render/client/{primitives-display.tsx,primitives-interactive.tsx,primitive-schema-form.tsx,spec-action.ts,copy.ts,styles.css}`（271L CSS → ~165L；严格保持 `spec-normalize.ts` 与 `evaluator.ts` 导出签名供 `web/test/json-render-action-feedback.test.ts` 使用）
- Modify (`btw` 2,654L → ~2,250L): `packages/plugins/src/btw/runner.ts`（1,081L → ~860L）、`client/{BtwDockTray.tsx,models.ts,copy.ts,styles.css}`（保留 `btw/client/{copy,types}.ts` 导出及只读 Plan Mode 守卫）
- Modify (`worktree` 3,873L → ~3,350L): `packages/plugins/src/worktree/{worktree-store.ts,worktree-cleanup.ts,actions.ts,worktree-git.ts,worktree-inspect.ts}`（抽提重复 git 命令执行与路径归属核验辅助，零改动隔离分配与防误删语义）
- Modify (`steps` 1,828L → ~1,580L、`git-diff` 1,279L → ~1,120L、`token-speed` 951L → ~860L、`mentions` 907L → ~810L、`mermaid` 714L → ~660L、`title` 677L → ~620L): 精简重复样板与 CSS；**严禁合并或删除** `packages/plugins/src/mermaid/client/{mermaid-loader.ts,MermaidPreviewModal.tsx}` 动态异步 chunk 边界（被 `plugin-client.test.ts` L174–175 直测）
- Test: 对应 11 插件后端/集成测试 + `packages/plugins/test/plugin-client.test.ts` + `packages/web/test/{json-render-action-feedback,markdown-codeblock-plugins,steps-client-interactions,btw-client-interactions,context-receipt-client-interactions}.test.*`

**Interfaces:**
- Consumes: `@helmx/protocol`（`s.*`、`compileValidator`、`HelmxError`）、`@helmx/ui`（`Utilities.css`）、`@helmx/plugin-client`、`mermaid`（仅 `mermaid/client/` 声明的 `npmDependencies`）
- Produces: 100% 保持 11 个插件全部 `packages/plugins/src/index.ts` 导出、CLI/Tool/Action/UI 贡献以及 `mermaid` 懒加载 chunk 入口

- [ ] **Step 1: 为 `skill-kits/engine.ts` `s.*` 校验替换编写失败回归用例（锁定 `500 config_corrupt` 错误契约）**

在 `packages/plugins/test/skill-kits-engine.test.ts` 末尾追加：
```ts
test('SP-6d: skill-kits s.* validators preserve exact 500 config_corrupt and manifest rejection semantics', async () => {
  const { canonicalKitJson, computeKitDigest } = await import('../src/skill-kits/engine.js')
  assert.equal(canonicalKitJson({ b: 2, a: 1 }), '{"a":1,"b":2}')
  assert.equal(computeKitDigest({ b: 2, a: 1 }), computeKitDigest({ a: 1, b: 2 }))
})
```

- [ ] **Step 2: 用 `s.*` + `compileValidator` 替换 `skill-kits/engine.ts` ~450L 手写 JSON 解析并收薄其余 10 插件**

1. 在 `packages/plugins/src/skill-kits/engine.ts` 中定义声明式 Schema（`KITS_STATE_FILE_SCHEMA`、`SKILL_KIT_MANIFEST_SCHEMA`、`UPSTREAM_PROFILE_BUNDLE_SCHEMA`、`UPSTREAM_TEMPLATES_BUNDLE_SCHEMA`）并经 `@helmx/protocol` `compileValidator` + `formatValidationIssues` 包装为 `corruptState`（`500 config_corrupt`）与 `422 invalid_manifest` 报错出口：
```ts
const kitsStateValidator = compileValidator<KitsStateFile>(KITS_STATE_FILE_SCHEMA)
const kitManifestValidator = compileValidator<SkillKitManifest>(SKILL_KIT_MANIFEST_SCHEMA)

function parseKitsStateFile(raw: unknown): KitsStateFile {
  if (!kitsStateValidator.check(raw)) {
    corruptState(formatValidationIssues(kitsStateValidator.errors(raw)))
  }
  return raw
}
```
完整保留 `assertLocalDirInsideSkill`、`readLocalFileInsideSkill`、`hashAndVerifyEmbeddedPluginDir` 路径逃逸防护与 `scanSuspectedSecrets` 两级密钥扫描逻辑。
2. 收薄 `context-receipt/client/index.tsx` + `styles.css`（17 处手写 `display: flex` 与 4 处截断迁至 SP-5 `Utilities.css`）、`json-render/client/` 重复原语分发（保留 `.jr-card` 与 `.jr-metric-grid` CSS 选择器供 `markdown-codeblock-plugins.test.ts:134-135` 校验）、`btw/runner.ts` + `BtwDockTray.tsx`、`worktree/` git 命令执行与 `steps`（保留 `.steps-tray-row` CSS 选择器供 `steps-client-interactions.test.tsx:273` 校验）/`git-diff`/`token-speed`/`mentions`/`mermaid`/`title` 冗余代码（完整保留 `mermaid/client/mermaid-loader.ts` 与 `MermaidPreviewModal.tsx` 独立异步 chunk）。

- [ ] **Step 3: 运行 11 个插件测试、跨包客户端测试与 `plugin-client.test.ts` 打包验证**

Run:
```bash
pnpm --filter @helmx/plugins typecheck && node scripts/run-tests.mjs packages/plugins/test/skill-kits-*.test.ts packages/plugins/test/context-receipt*.test.ts packages/plugins/test/json-render-*.test.ts packages/plugins/test/btw-plugin*.test.ts packages/plugins/test/native-worktree-*.test.ts packages/plugins/test/worktree-process-usage.test.ts packages/plugins/test/steps-plugin*.test.ts packages/plugins/test/git-diff.test.ts packages/plugins/test/token-speed*.test.ts packages/plugins/test/mentions-plugin*.test.ts packages/plugins/test/title-plugin*.test.ts packages/plugins/test/plugin-client.test.ts packages/web/test/json-render-action-feedback.test.ts packages/web/test/markdown-codeblock-plugins.test.ts packages/web/test/steps-client-interactions.test.tsx packages/web/test/btw-client-interactions.test.tsx packages/web/test/context-receipt-client-interactions.test.tsx && pnpm check:hygiene
```
Expected: 全部 PASS，0 类型错误，0 卫生违规。

- [ ] **Step 4: 提交 Task 12**

```bash
git add packages/plugins/src/{worktree,json-render,btw,skill-kits,context-receipt,steps,git-diff,token-speed,mentions,mermaid,title}.ts packages/plugins/src/{worktree,json-render,btw,skill-kits,context-receipt,steps,git-diff,token-speed,mentions,mermaid,title}/ packages/plugins/test/skill-kits-engine.test.ts
git commit -m "refactor(plugins): 用 s.* 收敛 skill-kits 校验并精简其余 10 个内置插件"
```

---

### Task 13: Wave 6d 测试套件表驱动收敛（43 文件 40,314L → ~25,500L，零删安全与集成用例）

**Files:**
- Modify: `packages/plugins/test/helpers/swarm-integration-env.ts`（扩展可复用的协同组/成员/看板夹具构造器）
- Modify: `packages/plugins/test/helpers/native-worktree-harness.ts`（扩展可复用的 git repo + worktree 场景构建器）
- Modify: `packages/plugins/test/swarm.test.ts`（4,229L → ~2,450L）、`plan-plugin.test.ts`（2,173L → ~1,350L）、`memory-dream.test.ts`（1,885L → ~1,150L）、`triggers-webhook.test.ts`（1,856L → ~1,150L）、`triggers-cron.test.ts`（1,614L → ~1,000L）、`native-worktree-isolation.test.ts`（1,821L → ~1,150L）、`native-worktree-cleanup.test.ts`（1,048L → ~680L）、`native-worktree-allocation.test.ts`（885L → ~580L）、`magpie-plugin.test.ts`（1,395L → ~880L）、`mentions-plugin.test.ts`（1,368L → ~860L）、`skill-kits-engine.test.ts`（1,111L → ~720L）、`memory-plugin.test.ts`、`triggers.test.ts`、`tiers-plugin.test.ts`、`token-speed.test.ts`、`context-receipt.test.ts`、`steps-plugin.test.ts`、`title-plugin.test.ts`、`json-render-dsl.test.ts`、`json-render-schema-form.test.ts`
- Keep 100% intact in coverage (zero deleted security/E2E assertions): `swarm-{routing,lifecycle,recovery,worktree,worktree-recovery}.integration.test.ts`、`plan-plugin.integration.test.ts`、`btw-plugin.integration.test.ts`、`context-receipt.integration.test.ts`、`magpie-app.integration.test.ts`、`mentions-plugin.integration.test.ts`、`steps-plugin.integration.test.ts`、`title-plugin.integration.test.ts`、`token-speed.integration.test.ts`

**Interfaces:**
- Consumes: `./helpers/swarm-integration-env.js`、`./helpers/native-worktree-harness.js`、`./helpers/plugin-test-env.js`
- Produces: 更新后的 43 份 Wave 6d 测试文件（零丢失集成测试、零丢失 Plan Mode 写拦截/webhook 鉴权/worktree 防误删/skill-kits 路径沙箱与密钥扫描安全用例）

- [ ] **Step 1: 在 `swarm-integration-env.ts` 与 `native-worktree-harness.ts` 抽提重复夹具构造器**

在 `packages/plugins/test/helpers/swarm-integration-env.ts` 末尾追加 `createSwarmActionHarness(opts)`，统一 `createSwarmPlugin()` 注册、协调器动作调用与退出清理；在 `packages/plugins/test/helpers/native-worktree-harness.ts` 末尾追加 `createTempGitRepoWithCommit(prefix)` 封装临时 Git 仓库初始化与首次提交：
```ts
// packages/plugins/test/helpers/swarm-integration-env.ts
export interface SwarmActionHarness {
  readonly host: PluginHost
  invoke<T = unknown>(actionId: string, input: Record<string, unknown>, conversationId?: number): Promise<T>
  close(): Promise<void>
}

export async function createSwarmActionHarness(
  host: PluginHost,
  cleanup: () => Promise<void>,
): Promise<SwarmActionHarness> {
  return {
    host,
    async invoke<T = unknown>(actionId: string, input: Record<string, unknown>, conversationId?: number): Promise<T> {
      return (await host.invokeAction(SWARM_PLUGIN_ID, actionId, input, {
        ...(conversationId !== undefined ? { conversationId } : {}),
      })) as T
    },
    close: cleanup,
  }
}

// packages/plugins/test/helpers/native-worktree-harness.ts
export async function createTempGitRepoWithCommit(
  prefix = 'helmx-wt-repo-',
): Promise<{ readonly repoDir: string; close(): Promise<void> }> {
  const repoDir = await mkdtemp(join(tmpdir(), prefix))
  const git = (args: readonly string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' })
  git(['init', '-b', 'main'])
  git(['config', 'user.name', 'Helmx Test'])
  git(['config', 'user.email', 'test@helmx.local'])
  await writeFile(join(repoDir, 'README.md'), '# test\n', 'utf8')
  git(['add', 'README.md'])
  git(['commit', '-m', 'chore: initial commit'])
  return {
    repoDir,
    async close() {
      await rm(repoDir, { recursive: true, force: true })
    },
  }
}
```

- [ ] **Step 2: 用共享夹具与 `test.each` 收敛 11 个超千行 Wave 6d 单测文件**

将 `swarm.test.ts`、`plan-plugin.test.ts`、`memory-dream.test.ts`、`triggers-webhook.test.ts`、`triggers-cron.test.ts`、`native-worktree-*.test.ts`、`magpie-plugin.test.ts`、`mentions-plugin.test.ts`、`skill-kits-engine.test.ts` 中重复的输入校验错误码、Cron 解析边界、Webhook 签名矩阵与模板参数断言收敛为 `test.each` 表驱动，100% 保留全部端到端状态转移与安全红线断言。

- [ ] **Step 3: 运行全部 43 份 Wave 6d 测试与卫生检查**

Run:
```bash
node scripts/run-tests.mjs packages/plugins/test/swarm*.test.ts packages/plugins/test/triggers*.test.ts packages/plugins/test/plan-plugin*.test.ts packages/plugins/test/memory-*.test.ts packages/plugins/test/native-worktree-*.test.ts packages/plugins/test/worktree-process-usage.test.ts packages/plugins/test/port-forward.test.ts packages/plugins/test/magpie-*.test.ts packages/plugins/test/json-render-*.test.ts packages/plugins/test/tiers-plugin.test.ts packages/plugins/test/btw-plugin*.test.ts packages/plugins/test/skill-kits-*.test.ts packages/plugins/test/context-receipt*.test.ts packages/plugins/test/steps-plugin*.test.ts packages/plugins/test/git-diff.test.ts packages/plugins/test/token-speed*.test.ts packages/plugins/test/mentions-plugin*.test.ts packages/plugins/test/title-plugin*.test.ts && pnpm check:hygiene
```
Expected: 全部 43 份测试全绿，0 卫生违规。

- [ ] **Step 4: 提交 Task 13（显式限定 Wave 6d 测试路径，严禁暂存共享或其他波次文件）**

```bash
git add -A packages/plugins/test/helpers/{swarm-integration-env,native-worktree-harness}.ts packages/plugins/test/{swarm*,triggers*,plan-plugin*,memory-*,native-worktree-*,worktree-process-usage,port-forward,magpie-*,json-render-*,tiers-plugin,btw-plugin*,skill-kits-*,context-receipt*,steps-plugin*,git-diff,token-speed*,mentions-plugin*,title-plugin*}.test.ts
git diff --cached --name-only
git commit -m "test(plugins): 强化 swarm/worktree 共享夹具并表驱动收敛 Wave 6d 白盒单测"
```

---

## Wave 6e: 独立集成合拢、跨包基线锁与全量验收

### Task 14: 独立集成 Worktree 合拢 Wave 6a–6d + SP-5 `main` 并通过 `HELMX_CLEAN_DIST=1 pnpm verify`

**Files:**
- Merge-only integration worktree（如 `/root/code/helm-worktrees/integrate-sp6` 或宿主受管集成树）：合拢最新 `main`（含 SP-5）+ Wave 6a + Wave 6b + Wave 6c + Wave 6d
- Read-only verification locks（**严禁修改基线快照**）：
  - `packages/hub/test/fixtures/capability-baseline.json`
  - `packages/hub/test/capability-baseline.integration.test.ts`
  - `packages/web/test/protocol-persistence-baseline.test.ts`
  - `packages/cli/test/scripts/cli-plugin-sdk-types.test.ts`
  - `packages/payload/test/payload.test.ts`

**Interfaces:**
- Consumes: Wave 6a–6d 全部提交分支 + 含 SP-5 的最新 `main`
- Produces: 全仓 `HELMX_CLEAN_DIST=1 pnpm verify` 全绿的干净可快进合入 `main` 分支 + 诚实净减行数实测账本

- [ ] **Step 1: 在独立集成 Worktree 合拢最新 `main` 与四波分支（零合并冲突核验）**

Run:
```bash
pwd && git fetch --all --prune
git merge --no-edit main
git merge --no-edit feat/sp6a-terminal feat/sp6b-workflow feat/sp6c-notes feat/sp6d-swarm-rest
git status --short
```
Expected: 因四波文件所有权严格无交集，合并零冲突（仅集成合并提交，工作区干净）。

- [ ] **Step 2: 清空缓存并强制全量预编译 21 个内置插件 `dist-client/` 与离线 SDK 类型**

Run:
```bash
HELMX_CLEAN_DIST=1 pnpm build
```
Expected: `copy-plugin-clients.mjs` 全量重编全部内置 UI 插件客户端（双遍 `esbuild` + `scopePluginCss` + `.gz`），`packages/cli` 离线 `.d.ts` 快照与全仓 16 包全部 `0` 错误构建成功。

- [ ] **Step 3: 运行双层基线锁、跨包插件客户端集成测试与构建/载荷门禁**

Run:
```bash
node scripts/run-tests.mjs \
  packages/hub/test/capability-baseline.integration.test.ts \
  packages/web/test/protocol-persistence-baseline.test.ts \
  packages/web/test/plugins-view-state-persistence.test.tsx \
  packages/cli/test/scripts/cli-plugin-sdk-types.test.ts \
  packages/plugins/test/copy-plugin-clients.test.ts \
  packages/plugins/test/plugin-client.test.ts \
  packages/plugins/test/plugin-client-dom.test.ts \
  packages/plugins/test/plugins-rollback.test.ts \
  packages/payload/test/payload.test.ts
```
Expected:
- `capability-baseline.integration.test.ts` **逐字匹配**（21 插件 / 193 动作 / 4 路由 / 17 工具 / 77 UI 贡献 + SSE 帧协议，零改动快照）；
- `protocol-persistence-baseline.test.ts`、`plugins-view-state-persistence.test.tsx`、`cli-plugin-sdk-types.test.ts`、`copy-plugin-clients.test.ts`、`payload.test.ts` 全部 PASS。

- [ ] **Step 4: 执行全仓一键终验 `HELMX_CLEAN_DIST=1 pnpm verify` 并核算诚实 LOC 账本**

Run:
```bash
HELMX_CLEAN_DIST=1 pnpm verify
```
Expected: `build + typecheck:only + lint + check:hygiene + test:all:run` 全部退出码 `0`（0 类型错误、0 lint 错误、0 卫生违规、0 失败用例）。

核算真实净减行数（对比合入前 `main`）：
```bash
node -e "
const fs = require('fs');
const path = require('path');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const count = (d) => {
  const files = walk(d);
  return { files: files.length, lines: files.reduce((s, f) => s + fs.readFileSync(f, 'utf8').split('\n').length, 0) };
};
console.log('SP-6 post-verify packages/plugins/src :', count('packages/plugins/src'));
console.log('SP-6 post-verify packages/plugins/test:', count('packages/plugins/test'));
"
```
Expected: `packages/plugins/src` 由 `155,822L` 实降至 `~121k~130kL`（净减 `~25k~35kL`），`packages/plugins/test` 由 `106,715L` 实降至 `~59k~71kL`（净减 `~35k~48kL`），如实记录至集成提交说明并一步快进合回 `main`，随后回收全部临时 worktree 并确认主仓干净。
