# Helmx 全仓代码减半（不破功能）总体架构设计

> 日期：2026-12-08  
> 策略：方案 C（保留现有 16 包单向依赖外壳 + 务实换高杠杆库 + 6 大子项目分阶段绞杀重构）  
> 目标：在不破坏任何最终用户可见功能、不给内置插件开后门特权的前提下，将源码从 **452.1k 行** 压缩至 **~248k~265k 行（-41%~-45%）**，测试从 **428.3k 行** 收薄至 **~170k~190k 行（-55%~-60%）**，全仓总量从 **880.3k 行** 压缩至 **~420k~450k 行（约 -50%）**。

---

## 1. 现状基线与膨胀根因

### 1.1 代码体量基线（2026-12-08 实测）

全仓共 **2,162 个代码文件 / 880,336 行**（不含 `node_modules`、`dist`、文档与配置）：

| 分区 | 源码行数 | 测试行数 | 核心热点 |
| --- | ---: | ---: | --- |
| `packages/plugins` | 156,851 | 106,147 | `terminal` 37.7k、`workflow` 27.9k、`notes` 27.5k、`swarm` 11.5k，其余 17 插件 ~52k（前端 77.3k / 服务端 79.6k） |
| `packages/web` | 105,789 | 140,426 | `conversation` 33.2k、`lib` 17.3k、`shell` 13.2k、`styles` 10.1k、`omnibox` 5.6k、5 管理中心 ~15k |
| `packages/kernel` | 58,112 | 79,123 | `runtime` 42.8k（含 2.5k 内嵌 `core-skills`）、`plugins` 12.1k |
| `packages/ui` | 30,044 | 16,130 | `primitives/` 25.9k（含 ~6k Milkdown 封装、~3.5k TabStrip、8.4k 手写 CSS） |
| `packages/protocol` | 16,854 | 5,818 | 大量重复 DTO、手写 JSON Schema 与 UI/操作契约 |
| `packages/cli` | 14,791 | 20,751 | `commands/` 8.8k 含大量客户端镜像校验与手写帮助表 |
| `scripts` | 10,724 | 0 | ~6k 自研 `node --test` 四池分片、监督器、AST 纯度缓存与卫生扫描 |
| `packages/plugin-build` | 9,969 | 5,606 | 792 行手写 CSS 解析作用域器、1,179 行重复 UI 卫生扫描器、standalone 打包器 |
| `packages/env-io` / `node` / `envfabric` | 25,160 | 18,537 | 三包间并行的 local/remote pipe、tunnel、RPC 适配与升级脚本 |
| `packages/plugin-client` / `hub-http` / `platform` / `hub` / `payload` / `test-kit` | 23,250 | 35,717 | 手写 Web Standard 路由/CORS/gzip/SSE、重复 Picker/SchemaForm 组件 |
| **合计** | **452,081** | **428,255** | `.ts` 321.8k / `.tsx` 87.2k / `.css` 26.7k / `.mjs+.js` 16.3k |

### 1.2 五类结构性膨胀根因

1. **契约多处重复表达**：虽已引入 `typebox`，全仓仅 8 个文件使用，仍残留 **403 份手写原始 JSON Schema**、**3,288 个导出 `interface/type`**、**643 处手写 `typeof` 守卫**，并在 `protocol` / `kernel` / `cli` / `web/api.ts` / `plugins` 间多层镜像。
2. **重型自研基础设施轮子**：自研 6k 测试分片调度框架、26.7k 手写 CSS + 792 行手写 CSS AST 作用域器、1,179 行 + 342 行双份 UI 卫生扫描器、6.1k 手写 HTTP/SSE 路由与 933 行手写前端 `api.ts`、15k 手写 Web 状态机与 Tabs/Stage 控制器、6k 行 Milkdown 封装。
3. **三个巨型插件高度膨胀**：`terminal`（37.7k，单 `actor.ts` 4,553 行）、`workflow`（27.9k / 76 文件）、`notes`（27.5k / 63 文件）合计占插件层 60%。
4. **过度微拆分与高防御样板**：单个功能普遍拆为 `model + controller + view + helpers + parsers + contracts + copy + css` 多个文件，且大量 CRUD/Drawer/表单逻辑在 21 个插件和 5 个管理中心重复编写。
5. **白盒测试 1:1 膨胀（428k 行）**：大量测试紧耦合内部辅助函数与巨型 mock fixture（如单 `terminal-client.test.tsx` 达 8,721 行），缺乏紧凑的行为/契约级抽象。

---

## 2. 已确认的边界、约束与技术选型

### 2.1 硬约束（绝不突破）

1. **最终用户功能 100% 保留**：Web、CLI、Hub、Node、21 个内置插件及外部插件的全部对外行为、接口与交互能力不得回退。
2. **保留 16 包架构外壳**：`AGENTS.md` 定义的 16 个 workspace 包及其单向依赖规则保持不变，避免跨包大爆炸重构。
3. **内置与外部插件严格同轨（零特权）**：21 个内置插件继续走与外部第三方插件完全相同的隔离契约、独立客户端构建、CSS 作用域隔离、包管理与生命周期（`prepare` / `start` / `reconcile` / `liveTasks` 阻断 / 运行时启停与卸载）。
4. **安全与诚实性红线不动**：`AskDoc` CAS 乐观锁、`SecretStash` 脱敏边界、来源诚实（`origin` / `humanChannel`）、`409 self_mutation_forbidden`、Plan Mode 写拦截、显式报错禁静默回退全部保留回归验证。

### 2.2 务实依赖替换清单（仅替换自研成本 >3k 行的重轮子）

| 领域 | 替换目标 | 新选型 | 选型理由 |
| --- | --- | --- | --- |
| 测试运行器 | `scripts/` ~6k 自研四池调度/监督/DOM preload | **Vitest**（Workspace Projects） | 原生支持 `node` / `happy-dom` / `forks` 隔离池与 `node:assert`，可无损承接现有 677 个测试文件 |
| 单真源 Schema | 403 份手写 JSON Schema + 重复 TS 类型 + 手写校验 | **TypeBox**（沿用现有依赖） | 零新依赖；Schema 本身即标准 JSON Schema（直通 LLM Tool / CLI / SchemaForm），`Static<T>` 推导类型、`Compile(T)` 高性能校验 |
| 样式体系 | 26.7k 手写 CSS + 792 行 CSS AST 作用域器 | **Tailwind v4** + **LightningCSS** | `@theme` 映射现有设计 token；`hover:*` 天然带 `@media (hover: hover)`；~50 行 LightningCSS visitor 替代手写 CSS 解析器并保持 `@layer plugin-ui` + `:where([data-plugin-id])` + `@keyframes` 隔离 |
| HTTP/SSE 与 API 客户端 | `hub-http` 6.1k 手写路由/CORS/gzip/SSE + `web/api.ts` 933 行 | **Hono** + `@hono/node-server` + `hc<AppType>()` | 与 `hub-http` 现有 Web Standard `Request/Response` 边界零阻抗；自动产出类型安全前端 RPC 客户端；`ws` 仍挂底层 `http.Server` |
| Web 状态管理 | `web/lib` ~15k 手写 Context/Store/Tabs/Stage/Persistence | **Zustand**（含 `persist` 中间件） | 模块化切片、`local`/`session`/`hybrid` 持久化清晰映射、零样板订阅 |
| CLI 解析器 | `cli/src/commands` 8.8k 手写命令与镜像校验 | **Commander** | 直接读取 `@helmx/protocol` 操作表与 TypeBox Schema 自动派生命令、参数与帮助文本 |

---

## 3. 六大子项目详细设计与减重预算

### 依赖拓扑

```text
[SP-1: Vitest 基座 + 对外能力基线快照]
   ├──► [SP-2: TypeBox 单真源 + 声明式 CLI] ──► [SP-4: Hono + Kernel + Env/Node 后端收薄] ──┐
   └──► [SP-3: Tailwind v4 + plugin-build 瘦身] ────────────────────────────────────────────┴──► [SP-5: UI + Web(Zustand) 重构]
                                                                                                       │
                                                                    ┌──────────────┬──────────────┬────┴──────────┐
                                                                    ▼              ▼              ▼               ▼
                                                              [6a: terminal] [6b: workflow] [6c: notes] [6d: swarm+17插件]
```

### SP-1：Vitest 测试基座与对外能力基线快照
- **涉及范围**：`scripts/`、`packages/test-kit`、根目录 `vitest.config.ts`、`package.json`、全仓测试适配层。
- **目标**：源码/脚本 `11.9k → ~2.5k`（**-9.4k**）；现有 677 个测试文件 100% 跑绿（本阶段不删测试，先立铁网）。
- **核心设计**：
  1. 在根 `vitest.config.ts` 定义 3 个 Workspace Projects 1:1 替代 `scripts/lib/test-sharding.mjs` 的四池逻辑：
     - `node`：`environment: 'node'`、`pool: 'forks'`、共享 setup 负责 env/console/fetch 复位（承接 `pure` + `node-shared`）。
     - `dom`：`environment: 'happy-dom'`、共享 setup 负责 DOM/Notification 复位（承接 `dom-shared`）。
     - `isolated`：`environment: 'node'`、`pool: 'forks'`、`isolate: true`（承接标记 `// @test-isolation: process` 的文件）。
  2. 提供轻量 `node:test` → Vitest 迁移层或一次性机械迁移，保留 `node:assert` 断言，消除 `scripts/lib/{test-sharding,shard-worker,process-supervisor,safe-test-assert,dom-shard-preload}.mjs` 与 `scripts/test-suites.mjs`。
  3. **建立对外能力基线快照测试**（`scripts/baseline/` + 专属契约测试）：自动采集并锁定 ① 全部核心 HTTP 路由表 ② `helmx` CLI 完整命令与 flag 树 ③ 21 个内置插件注册的 Action ID、Tool 名称、UI Surfaces 清单。后续每个 SP 合并前必须通过零缺失比对。
- **验收门禁**：`pnpm verify` 切换为 Vitest 执行链且全部 677 个测试文件通过；能力基线快照生成并校验通过。

### SP-2：TypeBox 单真源与声明式 CLI
- **涉及范围**：`packages/protocol`、`packages/kernel/src/plugins`、`packages/cli`、21 个插件的 `contracts.ts` / action schema。
- **目标**：相关契约/校验/CLI 源码 `~38k → ~13k`（**-25k**）；同步收薄重复校验单测 **~20k**。
- **核心设计**：
  1. 在 `@helmx/protocol` 新增 ~150 行统一 TypeBox 运行时模块：提供 `defineSchema` / `compileValidator`（LRU 编译缓存）与统一的错误路径→`HelmxError` 诊断格式化器。
  2. 替换 `packages/kernel/src/plugins/ui-spec-validators.ts`（813 行）、`action-validation.ts`（767 行）、`event-validation.ts`（803 行）中的手工错误优先级分支与 `typeof` 守卫。
  3. 全仓将 **403 份手写原始 JSON Schema**（尤其是 `terminal/contracts.ts` 1,687 行、`notes/contracts.ts` 1,303 行、`workflow/actions.ts` 841 行等）迁移为 TypeBox 定义，对应 TS 类型全部改为 `Static<typeof Schema>`，删除重复 `interface` 与手动 parser。
  4. `packages/cli` 改用 `commander` 直接消费 `@helmx/protocol` 的操作表与 TypeBox Schema 自动注册子命令、flags 与帮助文本，移除客户端重复的镜像输入校验（如 `conversations-crud.ts` 中的镜像规则），仅保留 `chat`/流式监听/二进制文件下载等交互特例。
- **验收门禁**：SP-1 能力基线快照中的 CLI 命令树与 Action Schema 列表零缺失；全量 Vitest 通过。

### SP-3：Tailwind v4 与 `plugin-build` 样式/卫生管线重构
- **涉及范围**：`packages/plugin-build`、`packages/ui`（CSS 与设计 token）、`scripts/lib/{ui,css}-hygiene.mjs`，并为 `web` 与 `plugins` 建立 Tailwind v4 构建管线。
- **目标**：全仓 CSS 与构建扫描器累计净砍 **~23k**（其中 `plugin-build` + `@helmx/ui` CSS 在 SP-3 立即兑现，`web` 与 `plugins` CSS 分别在 SP-5/SP-6 迁完兑现）；同步收薄对应单测 **~10k**。
- **核心设计**：
  1. 将 `packages/ui/src/tokens.css` 映射为 **Tailwind v4 `@theme`** 共享样式入口，保留浅色/深色主题变量与 32/28/22px 三档尺寸规范。
  2. 将 `packages/plugin-build/src/plugin-css-scope.ts`（792 行手写 CSS 解析器）替换为基于 **LightningCSS** 的 ~50 行转换插件，**100% 保留**现有外部插件样式隔离契约：`@layer plugin-ui` 包装、`:where([data-plugin-id="<id>"])` 零权重作用域、`@keyframes` 与 `animation-name` 自动前缀化。
  3. 合并 `packages/plugin-build/src/plugin-ui-hygiene.ts`（1,179 行）与 `scripts/lib/ui-hygiene.mjs`（342 行）的双份重复实现，收敛为单一轻扫描器（~200 行）+ `oxlint` 规则；利用 Tailwind v4 `hover:*` 原生 `@media (hover: hover)` 特性。
  4. 先行将 `@helmx/ui` 的 8.4k 手写 CSS 迁移到 Tailwind v4 utilities，验证组件视觉一致。
- **验收门禁**：外部插件独立打包/CSS 隔离/UI 卫生检查测试全绿；`@helmx/ui` 渲染测试与视觉冒烟无退化。

### SP-4：后端基础设施收薄（Hono + Kernel + Env/Node）
- **涉及范围**：`packages/hub-http`、`packages/kernel`、`packages/platform`、`packages/hub`、`packages/env-io`、`packages/envfabric`、`packages/node`、`packages/payload`。
- **目标**：后端核心源码 `99.6k → ~62k`（**-37.6k**）；同步收薄内部白盒测试 **~45k**。
- **核心设计**：
  1. **`@helmx/hub-http` 迁移至 Hono**：用 Hono 中间件承接鉴权门禁、CORS、JSON gzip、`streamSSE`（仍消费内核传输中立 `openStream(sink, resume?)` 端口，内核继续零 `Request`/`Response` 依赖）、统一错误映射，并导出强类型 `AppType` 供 SP-5 前端 `hc<AppType>()` 使用；`ws-plugin-gateway.ts` 保留挂载在 `@hono/node-server` 底层 `http.Server` 上。
  2. **`@helmx/kernel` 去碎片与外置资产**：将 `runtime/core-skills/*.ts`（2,535 行内嵌 TS 字符串）外置为纯 `.md` 资产文件；合并过度拆碎的 `conversation-*` / `runtime-*` 编排胶水；基于 SP-2 统一 TypeBox 校验器精简 `PluginHost` 与 `host-api`。
  3. **`@helmx/env-io` / `@helmx/envfabric` / `@helmx/node` 去三包镜像**：在 `@helmx/env-io` 提炼统一的 pipe/tunnel/RPC framing 与受管进程原语，消除 `envfabric` 与 `node` 之间重复的 `local-pipe`/`remote-pipe`/`pipe-client`/`env-rpc-*` 适配层与升级维护脚本冗余。
- **验收门禁**：SP-1 HTTP 路由基线快照零缺失；SSE 断线重连、WS 通道、远程 Node RPC 与自动升级集成测试全绿。

### SP-5：UI、Plugin-Client 与 Web 状态/页面重构
- **涉及范围**：`packages/ui`（非 CSS）、`packages/plugin-client`、`packages/web`。
- **目标**：前端核心源码 `124.7k → ~72k`（**-52.7k**），另兑现 `web` 10.5k CSS 迁移；同步将 `packages/web/test`（140k）收薄至 ~55k（**-85k~95k**）。
- **核心设计**：
  1. **Web 状态迁至 Zustand**：用按领域切分的 Zustand stores + `persist` 中间件（保持 `'local'` / `'session'` / `'hybrid'` 及 `scopeKey: 'conv:<id>'` 删除自动 GC 语义）替代 `web/lib` 与 `web/shell` 中 ~15k 行手写状态机（`workspace-tabs-model.ts` 2,414 行、`workspace-tabs-controller.ts` 1,219 行、`nav-actions.ts` 1,205 行、`right-stage-model.ts` 959 行、`helmx-store.ts` 756 行等）；唯一 Hash 导航契约保持不变。
  2. **Typed RPC 与泛型管理中心**：用 Hono `hc<AppType>()` 替换 933 行手写 `web/src/lib/api.ts`；将 `profiles` / `skills` / `models` / `nodes` / `plugins` 五个管理中心抽成统一 `<ResourceCenter>` 泛型页（~15k → ~5k）；重构 `conversation` 时间线（33.2k → ~18k）与 `omnibox`（5.6k → ~2.5k）。
  3. **`@helmx/ui` 与 `@helmx/plugin-client` 重构**：
     - 重构 `MarkdownEditor`（当前封装 Milkdown 共 ~6k 行）：默认先以「精简 Milkdown 封装」为基线，砍掉过度定制的 node-view/round-trip 胶水压至 ~1.5k 行（仅当 SP-5 验证 Milkdown 在 `document`/`field`/`composer` 三形态下无法进一步收薄时，再切换为 Tiptap/CodeMirror）。
     - 精简 `TabStrip` + `TabSwitcherDialog`（3.5k → ~1k），将 `primitives/` 106 个细碎文件合并为 ~30 个高内聚组件文件（保持 Fast Refresh 仅导组件与类型）。
     - `plugin-client` 直接复用 `@helmx/ui` 的 `ModelPicker` / `DirectoryPicker` / `SchemaForm` 原语，消除双份重复实现。
- **验收门禁**：Web 核心交互集成测试（对话发送/SSE 恢复/Tabs 切换与持久化/5 管理中心/Omnibox/AskDock）全绿；人工浏览器冒烟验证零视觉与交互回退。

### SP-6：21 个内置插件内部深度重构（分 4 个独立波次）
- **涉及范围**：`packages/plugins`（全部 21 个内置插件，**严格保持外部同轨契约与独立打包**）。
- **目标**：插件源码（不含 SP-2 已计入 Schema）`~142k → ~86k`（**-56k**），另兑现 7.9k 插件 CSS 迁至 Tailwind v4；同步将 `packages/plugins/test`（106k）收薄至 ~40k（**-65k~78k**）。
- **前置抽象（SP-6 公共底座）**：在 `@helmx/plugin-client` 与 `packages/plugins/src/shared` 提供极简声明式 CRUD Drawer / 列表页 / i18n copy 助手，消除各插件重复样板。
- **四波独立交付（可并行或串行；以下各波减重含该插件在 SP-2 Schema 与 SP-3 CSS 已计入的 ~14.7k，扣除重叠后 SP-6 净增减重约 -56k）**：
  - **SP-6a `terminal`**（37.7k → ~16k，**-21k**）：拆平 4,553 行 `actor.ts` 与 1,723 行 `state-machine.ts` 为清晰的 `TmuxSessionManager` + `ControlModeStream`；将 `keybindings.ts`（2,107 行）、`ShortcutDrawers.tsx`（2,465 行）、`mobile-helpers.ts`（1,545 行）、`TerminalViewport.tsx`（2,668 行）改写为声明式快捷键配置表 + 紧凑终端视图与移动控制栏。
  - **SP-6b `workflow`**（27.9k → ~14k，**-14k**）：合并 76 个高度碎片化文件为 4 个清晰模块（DSL 引擎 / Journal & Coordinator / Actions & Tools / RunUI 面板），消除重复 parser 与执行树渲染器。
  - **SP-6c `notes`**（27.5k → ~14k，**-13.5k**）：直接复用 SP-5 瘦身后的 `@helmx/ui` `MarkdownEditor`；精简 SQLite FTS5 搜索索引、资产缓存与 Vault 抽屉。
  - **SP-6d `swarm` + 其余 17 个插件**（63.8k → ~42k，**-21.8k**）：统一切换至 SP-2 TypeBox 契约、SP-3 Tailwind v4 与公共 CRUD/Drawer 助手，移除冗余 `copy.ts`/手写 parser 与重复状态样板。
- **验收门禁**：每波独立通过对应插件集成测试、运行时启停/`liveTasks` 阻断、外部插件式独立打包与 SP-1 能力基线快照零缺失校验。

---

## 4. 全程防回退门禁与协作规则

1. **四道防回退门禁**：
   - **测试铁网先行**：SP-1 完成前不改业务代码；全过程禁止删除集成/端到端行为断言，仅在重构对应模块时将冗余内部白盒单测收敛为等价行为测试。
   - **能力基线快照门禁**：每个 SP 合并前自动比对 HTTP 路由、CLI 命令树、21 插件 Action/Tool/UI Surface 快照，出现任何意外缺失即阻断合入。
   - **独立 Worktree 逐一合入**：每个 SP（含 SP-6a~6d）在独立 Git worktree 完成 `spec → plan → implement → pnpm verify` 后单独合回 `main`，确保 `main` 随时可发布。
   - **核心红线回归锁**：外部插件独立加载/隔离、`AskDoc` CAS、`SecretStash`、权限与来源诚实、Plan Mode 写拦截在每次合入必跑。
2. **代码量可视化追踪**：每个 SP 合并提交时在 PR/提交说明记录当次净增减行数（源码 / 测试），持续追踪朝 `~250k 源码 / ~180k 测试` 目标的收敛进度。

---

## 5. 下一步启动

按本文档第 3 节依赖拓扑，**SP-1（Vitest 测试基座与对外能力基线快照）** 为第一启动子项目：
- 经审阅确认本总设计文档后，进入 **SP-1** 的详细实现计划编写（`writing-plans`）与独立 worktree 落地。
