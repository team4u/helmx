# Helmx 全仓代码大幅瘦身（不破功能、保 16 包架构）总体架构设计

> 日期：2026-12-08（经源码复盘修订版 v2）  
> 策略：方案 C 修订版（保留现有 16 包单向依赖外壳 + 仅引入 3 个高杠杆依赖 + 6 大子项目独立 Worktree 渐进交付）  
> 诚实目标：在不破坏任何最终用户可见功能、不给内置插件开后门特权、不靠“挪文件后缀”凑数的前提下，将生产源码从 **452.1k 行** 实打实压缩至 **~280k~300k 行（净砍 150k~172k，-33%~-38%）**，测试从 **428.3k 行** 收薄至 **~180k~210k 行（-51%~-58%）**，全仓总量从 **880.3k 行** 压缩至 **~460k~510k 行（-42%~-48%）**。

---

## 1. 现状基线与膨胀根因

### 1.1 代码体量基线（2026-12-08 实测）

全仓共 **2,162 个代码文件 / 880,336 行**（不含 `node_modules`、`dist`、文档与配置）：

| 分区 | 源码行数 | 测试行数 | 核心热点 |
| --- | ---: | ---: | --- |
| `packages/plugins` | 156,851 | 106,147 | `terminal` 37.7k、`workflow` 27.9k、`notes` 27.5k、`swarm` 11.5k，其余 17 插件 ~52k（前端 77.3k / 服务端 79.6k） |
| `packages/web` | 105,789 | 140,426 | `conversation` 33.2k、`lib` 17.3k、`shell` 13.2k、`styles` 10.1k、`omnibox` 5.6k、5 管理中心 ~15k |
| `packages/kernel` | 58,112 | 79,123 | `runtime` 42.8k、`plugins` 12.1k |
| `packages/ui` | 30,044 | 16,130 | `primitives/` 25.9k（含 ~6k Milkdown 封装、~3.5k TabStrip、8.4k 手写 CSS） |
| `packages/protocol` | 16,854 | 5,818 | `core-ops` 操作表、大量重复 DTO、手写 JSON Schema 与 UI 契约 |
| `packages/cli` | 14,791 | 20,751 | `commands/` 8.8k（虽已有 `from-operations.ts`，仍存大量客户端镜像 `validateInput`、手写 `formatHuman` 与 1.3k SDK 类型生成器） |
| `scripts` | 10,724 | 0 | ~6k 自研 `node --test` 四池分片、进程监督器、AST 纯度缓存与双份卫生扫描 |
| `packages/plugin-build` | 9,969 | 5,606 | 792 行零依赖 CSS 作用域器、1,179 行重复 UI 卫生扫描器、双遍 esbuild 打包器 |
| `packages/env-io` / `node` / `envfabric` | 25,160 | 18,537 | 三包间并行的 local/remote pipe、tunnel、RPC 适配与升级脚本 |
| `packages/plugin-client` / `hub-http` / `platform` / `hub` / `payload` / `test-kit` | 23,250 | 35,717 | `hub-http`（含表驱动 `core-operation-router.ts`）、重复的 Picker/SchemaForm 组件 |
| **合计** | **452,081** | **428,255** | `.ts` 321.8k / `.tsx` 87.2k / `.css` 26.7k / `.mjs+.js` 16.3k |

### 1.2 五类结构性膨胀根因

1. **契约多处重复表达**：虽已引入 `typebox`，全仓仅 8 个文件使用，仍残留 **403 份手写原始 JSON Schema**、**3,288 个导出 `interface/type`**、**643 处手写 `typeof` 守卫**，且在 `protocol` / `kernel` / `cli` / `web/api.ts` / `plugins` 间多层镜像。
2. **高成本自研前端/测试基础设施**：自研 ~6k 测试分片与监督框架、26.7k 手写 CSS、1,179 行 + 342 行双份 UI 卫生扫描器、933 行手写前端 `api.ts`、~15k 手写 Web 状态机与 Tabs/Stage 控制器、~6k 行 Milkdown 重型封装。
3. **三个巨型插件高度膨胀**：`terminal`（37.7k，单 `actor.ts` 4,553 行）、`workflow`（27.9k / 76 文件）、`notes`（27.5k / 63 文件）合计占插件层 60%。
4. **过度微拆分与高防御样板**：单个功能普遍拆为 `model + controller + view + helpers + parsers + contracts + copy + css` 多个文件，大量 CRUD/Drawer/表单/表格输出逻辑在 21 个插件、5 个管理中心和 CLI 命令间重复编写。
5. **白盒测试 1:1 膨胀（428k 行）**：635 个 `node:test` 文件中不仅包含数千处强制 `{ timeout: 60_000 }` 噪音，还有大量紧耦合内部辅助函数的巨型白盒单测（如单 `terminal-client.test.tsx` 达 8,721 行）。

---

## 2. 已确认的边界、约束与精简技术栈

### 2.1 硬约束（绝不突破）

1. **最终用户功能 100% 保留**：Web、CLI、Hub、Node、21 个内置插件及外部插件的全部对外行为、接口、深链与持久化体验不得回退。
2. **保留 16 包架构外壳与单向依赖**：`AGENTS.md` 第 2.1 节定义的 16 个 workspace 包与单向依赖边界严格不变（包括 `@helmx/web` 绝不反向依赖 `@helmx/hub-http` 或服务端包）。
3. **内置与外部插件严格同轨（零特权）**：21 个内置插件继续走与外部第三方插件完全一致的隔离契约、双遍 `esbuild` 客户端独立编译（`client-bundler.ts`）、零依赖 CSS 作用域隔离（`plugin-css-scope.ts`）与生命周期治理。
4. **跨平台轻量分发红线不动**：不在 `@helmx/plugin-build` / `@helmx/hub` 生产运行时依赖中新增任何平台相关原生 `.node` 二进制（维持 `standalone-bundle.ts` 纯文本与现有单一 `esbuild` 边界）。
5. **安全与诚实性红线不动**：`AskDoc` CAS、`SecretStash` 脱敏、来源诚实（`origin` / `humanChannel`）、`409 self_mutation_forbidden`、Plan Mode 写拦截、显式报错禁静默回退全部保留回归锁。

### 2.2 精简依赖选型（全仓仅新增 3 个核心依赖 + 沿用既有 TypeBox）

经源码复盘，**明确否决** `Hono`（与现有 `CORE_OPERATIONS` 表驱动路由重叠且 `hc<AppType>()` 违反前后端包依赖边界）、`Commander`（CLI 已有 669 行的 `from-operations.ts` + `schema-flags.ts`）、`LightningCSS`（会向运行时注入原生 Rust 二进制且替换 792 行稳定纯 JS 为负 ROI），仅保留真正高 ROI 的 4 项基座：

| 领域 | 替换目标 | 选型 | 架构契合理由 |
| --- | --- | --- | --- |
| 测试运行器 | `scripts/` ~6k 自研四池分片/监督/DOM preload | **Vitest**（新增 devDep） | Workspace Projects 原生承接 `node` / `happy-dom` / `forks` 进程隔离与 `node:assert`，全局 `testTimeout` 一次消除数千处 `{ timeout: 60_000 }` |
| 单真源 Schema | 403 份手写 JSON Schema + 重复 TS 类型 + 手写校验 + 手写 `web/api.ts` | **TypeBox**（沿用既有依赖） | 零新依赖；原生 JSON Schema 直通 LLM Tool / `CORE_OPERATIONS` / CLI / SchemaForm；`Static<T>` 推导 TS 类型，并直接在 `@helmx/protocol/browser` 派生 ~80 行强类型前端 RPC 客户端 |
| 宿主样式与插件布局 | `@helmx/ui` + `@helmx/web` 18.9k CSS；插件 7.9k 手写布局 CSS | **Tailwind v4（仅限宿主 Vite 构建）** + **`@helmx/ui` 布局原语** | Tailwind 仅在 `ui`/`web` Vite 构建期运行并归入既有 `@layer ui-primitives, host-components`，不污染 `plugin-build` 运行时也不破坏 `@layer plugin-ui` 级联优先级；插件侧通过 `<Stack>`/`<Row>`/`<Grid>`/`<Surface>` 布局原语消灭 70%~80% 手写 CSS |
| Web 状态管理 | `web/lib` + `web/shell` ~15k 手写 Store/Tabs/Stage 状态机 | **Zustand**（新增 `@helmx/web` dep） | 模块化 store 切片 + `persist` 中间件精准承接 `'local' | 'session' | 'hybrid'` 与会话级 `scopeKey` GC |

---

## 3. 六大子项目详细设计与诚实减重预算

### 依赖拓扑

```text
[SP-1: Vitest 迁移(含 AST Codemod) + 能力与协议基线锁]
   ├──► [SP-2: TypeBox 单真源 + Protocol 强类型前端 Client + CLI 去镜像] ──► [SP-4: Kernel / Hub-HTTP / Env-Node 内部去重收薄] ──┐
   └──► [SP-3: 宿主 Tailwind v4 + UI 布局原语 + 卫生扫描合一] ───────────────────────────────────────────────────────────────────┴──► [SP-5: UI + Web(Zustand) 重构]
                                                                                                                                             │
                                                                                                          ┌──────────────┬──────────────┬────┴──────────┐
                                                                                                          ▼              ▼              ▼               ▼
                                                                                                    [6a: terminal] [6b: workflow] [6c: notes] [6d: swarm+17插件]
```

### SP-1：Vitest 测试基座迁移与多维防回退基线锁
- **涉及范围**：`scripts/`、`packages/test-kit`、根 `vitest.config.ts`、全仓 635 个 `node:test` 文件的机械转换、`AGENTS.md` 测试规范条款更新。
- **目标**：`scripts/` + 测试基座源码 **净砍 ~7.5k**；测试文件去掉 `{ timeout: 60_000 }` 样板顺手净减 **~3k~5k**；现有全部 677 个测试文件在 Vitest 下 100% 跑绿。
- **核心设计**：
  1. **三项目池配置（`vitest.config.ts`）**：
     - `node`（`environment: 'node'`, `pool: 'forks'`, 全局 `testTimeout: 60_000`, `hookTimeout: 60_000`）：共享 setup 处理 env/console/fetch 复位，验证 Node 24 内置 `node:sqlite` 原生加载。
     - `dom`（`environment: 'happy-dom'`, `pool: 'forks'`）：共享 setup 统一处理 `ensureHappyDom()/resetHappyDom()` 与 Notification 复位。
     - `isolated`（`environment: 'node'`, `pool: 'forks'`, `isolate: true`）：精准匹配带 `// @test-isolation: process` 头注释的测试文件。
  2. **AST Codemod 机械迁移（解决 `node:test` 专有语法）**：
     - 自动将 `import { test, describe, before, after, beforeEach, afterEach, mock } from 'node:test'` 转换为 `vitest` 对应 API（`before` → `beforeAll`、`after` → `afterAll`）；
     - 自动转换 **553 处 `t.after(fn)` → `onTestFinished(fn)`**；
     - 展平或改写 **41 处嵌套 `await t.test(...)`**；
     - 迁移 **41 处 `mock.method` 与 50 处 `mock.timers`** 至 `vi.spyOn` / `vi.useFakeTimers`；
     - 批量剥离与全局默认一致的 `{ timeout: 60_000 }` 冗余参数，并同步更新 `AGENTS.md` 第 5 节与 `check-test-hygiene.mjs`（保留 `skip` 理由、DOM `assert.ok(a === b)`、CSS `:hover` 媒体查询检查，删除过时的 `node --test` 专属 AST 分片/timeout 校验）。
  3. **多维防回退基线锁（`packages/hub/test/capability-baseline.test.ts` 等）**：
     - **对外接口签名快照**：锁定全部 `CORE_OPERATIONS` HTTP 路由表、`helmx` CLI 完整命令与 flag 树、21 个内置插件注册的 Action/Tool/UI Surface 清单；
     - **状态与协议契约锁**：显式核验并锁定现有 URL Hash 深链解析/序列化用例、SSE `handshake/replay/goLive` 帧协议用例、以及前端 Storage 持久化 key 命名与 `conv:<id>` GC 契约用例，作为后续 SP-4/SP-5 的硬门槛。
- **验收门禁**：`pnpm verify` 全绿，旧 `scripts/test-suites.mjs` 与 `scripts/lib/{test-sharding,shard-worker,process-supervisor,dom-shard-preload,safe-test-assert}.mjs` 彻底删除。

### SP-2：TypeBox 单真源、Protocol 强类型客户端与 CLI 去镜像
- **涉及范围**：`packages/protocol`、`packages/kernel/src/plugins`、`packages/cli`、`packages/plugins` 中的 `contracts.ts` 与 action schemas。
- **目标**：生产源码 **净砍 ~18k~22k**；冗余 schema/validator 单测收薄 **~18k**。
- **核心设计**：
  1. 在 `@helmx/protocol` 建立 ~150 行统一 TypeBox 编译缓存与结构化错误诊断辅助，替换 `ui-spec-validators.ts`（813 行）、`action-validation.ts`（767 行）、`event-validation.ts`（803 行）中的手工路径匹配与 `typeof` 守卫。
  2. 将 `CORE_OPERATIONS` 与全仓 **403 份手写原始 JSON Schema**（如 `terminal/contracts.ts` 1,687 行、`notes/contracts.ts` 1,303 行、`workflow/actions.ts` 841 行）统一改写为 TypeBox Schema，用 `Static<typeof Schema>` 替代手写重复 `interface`。
  3. **零依赖强类型前端 RPC 客户端**：基于 TypeBox 化的 `CORE_OPERATIONS`（含 `inputSchema` 与 `outputSchema` 类型），在 `@helmx/protocol/browser` 提供 ~80 行的 `createCoreRpcClient`，供 SP-5 直接替掉 `packages/web/src/lib/api.ts`（933 行），完全遵守 `@helmx/web → @helmx/protocol` 单向依赖。
  4. **CLI 保持既有 `from-operations.ts`，聚焦真减重**：将跨字段互斥规则下沉至 `@helmx/protocol` 共享校验以删除 `packages/cli/src/commands/*` 的客户端镜像 `validateInput`；抽声明式列定义表格渲染器简化各命令 `formatHuman`；借 TypeBox 单真源大幅精简 `generate-sdk-types.mjs`（1,294 行）。
- **验收门禁**：CLI 命令树与 Action Schema 基线快照零缺失；`pnpm verify` 全绿。

### SP-3：宿主 Tailwind v4、`@helmx/ui` 布局原语与 UI 卫生扫描合一
- **涉及范围**：`packages/ui`、`packages/plugin-build`、`scripts/lib/{ui,css}-hygiene.mjs`、`packages/web/src/styles.css`。
- **目标**：扣除 `.tsx` 新增类名行数后，全仓样式与卫生扫描源码累计 **净砍 ~14k~17k**（SP-3 先兑现 `ui` + `plugin-build` 约 -8k，余下在 SP-5/SP-6 兑现）；测试收薄 **~8k**。
- **核心设计**：
  1. **严格对齐级联层契约**：宿主保持 `@layer ui-base, ui-primitives, host-components, plugin-ui;` 顺序不变；Tailwind v4 仅接入宿主 Vite 构建（`@helmx/ui` 与 `@helmx/web`），将 `tokens.css` 映射至 `@theme`，生成的工具类约束在宿主层内，确保插件 `@layer plugin-ui` 覆盖优先级与现状 100% 一致。
  2. **保留零依赖 `plugin-css-scope.ts`**：`plugin-build` 不引入任何原生 CSS 二进制依赖，外部与内置插件继续走双遍 `esbuild` + `scopePluginCss` 独立打包。
  3. **面向插件的 `@helmx/ui` 布局原语**：在 `@helmx/ui` 提供基于设计 token 的轻量布局原语（`<Stack>`、`<Row>`、`<Grid>`、`<Surface>` 等），让插件无需 Tailwind 编译器即可在 SP-6 删掉 70%~80% 的手写布局 CSS，仅保留少量专属组件 CSS（如 xterm 画布）。
  4. **UI 卫生扫描去重**：消除 `packages/plugin-build/src/plugin-ui-hygiene.ts`（1,179 行）与 `scripts/lib/ui-hygiene.mjs`（342 行）+ `css-hygiene.mjs` 的双份镜像实现，让仓内 `check:hygiene` 直接复用 `@helmx/plugin-build` 导出的单一精简扫描器。
  5. 先行将 `@helmx/ui` 的 8.4k 手写 CSS 迁移至宿主 Tailwind v4 与 token 变量。
- **验收门禁**：插件独立打包、`@layer plugin-ui` 级联覆盖测试、UI 卫生检查与 `@helmx/ui` 组件测试全绿。

### SP-4：后端核心包内部去重收薄（保 16 包端口边界）
- **涉及范围**：`packages/kernel`、`packages/hub-http`、`packages/platform`、`packages/hub`、`packages/env-io`、`packages/envfabric`、`packages/node`。
- **目标**：保留全部跨包窄端口（`platform-ports.ts`、`ExecutionTargetPort`、`CoreRoutesTarget`、`ScopedNodeFs` 等）不动、不搬移 `core-skills/*.ts` 到 `.md`（保持 `helmx-cli.ts` 与 `services.test.ts` 双向代码级防漂移锁定），靠包内实打实的去胶水与抽公共原语 **净砍 ~16k~20k 源码**；测试收薄 **~35k~45k**。
- **核心设计**：
  1. **`@helmx/kernel` 包内合并**：收敛过度拆碎的 `conversation-service` / `conversation-lifecycle` / `conversation-input` / `conversation-rewind` / `runtime-*` 中间转发胶水；复用 SP-2 TypeBox 校验器收薄 `PluginHost`、`host-api` 与工具入参校验。
  2. **`@helmx/hub-http` 精简**：保留表驱动 `core-operation-router.ts` 与 `sse.ts` 字节预算背压机制，清理与 `CORE_OPERATIONS` 尚未完全对齐的手工路由胶水与重复参数解析。
  3. **`@helmx/env-io` / `@helmx/envfabric` / `@helmx/node` 抽公共传输原语**：将 `envfabric` 与 `node` 之间对称重复的 pipe framing、流复用、文件传输分块与升级状态辅助下沉至 `@helmx/env-io`（两包本就均依赖 `@helmx/env-io`），消除双端镜像代码。
- **验收门禁**：HTTP 路由基线快照零缺失；`services.test.ts` 双向锁定、SSE 重连、WS 通道、远程 Node RPC 集成测试全绿。

### SP-5：UI、Plugin-Client 与 Web 状态/页面重构
- **涉及范围**：`packages/ui`（TSX 组件）、`packages/plugin-client`、`packages/web`。
- **目标**：前端核心源码 **净砍 ~42k~50k**（含宿主 `web` CSS 迁入 Tailwind v4 的净收益）；`packages/web/test` + `ui/test` + `plugin-client/test` 从 162k 收薄至 ~75k（**净砍 ~85k**）。
- **核心设计**：
  1. **Zustand 接管 Web 状态**：用领域切片 Zustand stores + 自定义 `persist` storage 适配器（严格保留 `'local' | 'session' | 'hybrid'`、`conv:<id>` 删除自动 GC、以及 URL Hash 单一导航真源）替换 `workspace-tabs-model.ts`（2,414 行）、`workspace-tabs-controller.ts`（1,219 行）、`nav-actions.ts`（1,205 行）、`right-stage-model.ts`（959 行）、`helmx-store.ts`（756 行）等 ~15k 手写状态编排。
  2. **接入 `@helmx/protocol/browser` 强类型客户端与泛型 `<ResourceCenter>`**：用 SP-2 的 `createCoreRpcClient` 替掉 933 行手写 `web/src/lib/api.ts`；将 `profiles` / `skills` / `models` / `nodes` / `plugins` 5 个管理中心收敛为统一的 `<ResourceCenter>`（`<Screen toolbar>` + 右侧 `DetailDrawer` 规范不变，~15k → ~5.5k）；精简 `conversation` 时间线（33.2k → ~19k）与 `omnibox`（5.6k → ~2.5k）。
  3. **`@helmx/ui` 与 `@helmx/plugin-client` 去重瘦身**：
     - 精简 `MarkdownEditor`（~6k → ~1.8k，去掉过度定制的 node-view/round-trip 冗余封装，保留 `document`/`field`/`composer` 三形态）与 `TabStrip`（3.5k → ~1.1k），合并 `primitives/` 106 个碎片文件为 ~30 个高内聚组件文件；
     - `plugin-client` 直接复用 `@helmx/ui` 原语，消除重复的 `ModelPicker` / `DirectoryPicker` / `SchemaForm` 逻辑。
- **验收门禁**：SP-1 锁定的 URL Hash 深链、SSE 恢复、Storage key 契约与 Web 交互集成测试全绿；浏览器冒烟验证通过。

### SP-6：21 个内置插件内部深度重构（分 4 个独立波次）
- **涉及范围**：`packages/plugins`（严格保持外部插件同轨 SDK、`esbuild` 独立编译与 `scopePluginCss` 隔离）。
- **目标**：扣除 SP-2（Schema）与 SP-3（布局 CSS）部分后，插件逻辑源码额外 **净砍 ~48k~58k**；`packages/plugins/test` 从 106k 收薄至 ~42k（**净砍 ~64k**）。
- **四波独立交付（可串可并）**：
  - **SP-6a `terminal`**：拆平 4,553 行 `actor.ts` + 1,723 行 `state-machine.ts` 为高内聚会话流与 tmux 控制通道；将 `keybindings.ts`（2,107 行）、`ShortcutDrawers.tsx`（2,465 行）、`mobile-helpers.ts`（1,545 行）、`TerminalViewport.tsx`（2,668 行）重构为声明式快捷键表 + 紧凑视图（整体从 37.7k 压至 ~17k）。
  - **SP-6b `workflow`**：将 76 个碎片文件合并为 4 个清晰子层（DSL / Journal & Coordinator / Actions & Tools / RunUI），消除重复 parser 与执行树组件（整体从 27.9k 压至 ~14.5k）。
  - **SP-6c `notes`**：复用 SP-5 瘦身后的 `@helmx/ui` `MarkdownEditor` 与布局原语，精简 SQLite FTS5 同步、资产缓存与大纲/Vault 抽屉（整体从 27.5k 压至 ~14.5k）。
  - **SP-6d `swarm` + 其余 17 个插件**：复用 `@helmx/plugin-client` 通用列表/抽屉/表单辅助与 `@helmx/ui` 布局原语，清理各插件重复的 `copy.ts`、手写输入解析与 UI 样板（整体从 63.8k 压至 ~43k）。
- **验收门禁**：每波独立通过插件集成测试、启停/`liveTasks` 阻断、独立客户端编译与 SP-1 能力基线快照零缺失校验。

---

## 4. 全程防回退门禁汇总

1. **测试铁网先行（SP-1）**：业务重构前先让现有 677 个测试文件在 Vitest 全绿；后续只允许将耦合已删内部函数的白盒单测收敛为等价行为测试，**严禁删减集成测试与端到端行为覆盖**。
2. **双层基线锁**：每次合入自动校验 ① 对外签名快照（HTTP 路由、CLI 命令树、21 插件 Action/Tool/UI 清单）零缺失；② 核心协议契约（URL Hash 深链、SSE 重连帧、Storage 持久化 key、安全与权限红线）全绿。
3. **独立 Worktree 逐波交付**：所有子项目（`SP-1` ~ `SP-5`、`SP-6a` ~ `SP-6d`）均在独立 Git worktree 完成 `plan → implement → verify` 后再合回 `main`，每波记录源码与测试净减行数。

---

## 5. 当前推进节点

本修订版设计已定稿，下一步立即进入 **SP-1（Vitest 测试基座迁移与多维防回退基线锁）** 的详细实施计划。
