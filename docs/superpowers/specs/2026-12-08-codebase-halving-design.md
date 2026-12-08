# Helmx 全仓代码系统性瘦身（不破功能、保 16 包架构）总体架构设计（v3）

> 日期：2026-12-08（经 SP-1 落地实测、SP-2 逐文件核算与全仓目录算术校准版 v4）  
> 策略：路线 1（守住 16 包单向依赖外壳与内外插件同轨铁律 + 全仓仅新增 `vitest` + `zustand` + **5 个实干阶段**，精准去除重复样板、对称镜像与过度拆层“纯脂肪”，不为凑 50% 数字自毁架构护栏）  
> 诚实目标（不靠搬移文件、不破坏包边界、不牺牲外部插件独立隔离）：生产源码由 **452.1k 行** 实砍至 **~375k~395k 行（-13%~-17%，净减 ~57k~77k 纯冗余逻辑）**，测试由 **428.3k 行** 收薄至 **~280k~320k 行（-26%~-35%，净减 ~110k~150k）**，全仓总计由 **880.3k 行** 降至 **~655k~715k 行（-19%~-25%，净减 ~170k~225k）**。

---

## 1. 现状基线与膨胀根因（2026-12-08 起点实测）

起点全仓共 **2,162 个代码文件 / 880,336 行**（不含 `node_modules`、`dist`、文档与配置）：

| 分区 | 起点源码 | 起点测试 | 核心膨胀点 |
| --- | ---: | ---: | --- |
| `packages/plugins` | 156,851 | 106,147 | `terminal` 37.7k、`workflow` 27.9k、`notes` 27.5k、`swarm` 11.5k，其余 17 插件 ~52k（前端 77.3k / 服务端 79.6k；含 400+ 手写原始 JSON Schema 与 7.9k 插件 CSS） |
| `packages/web` | 105,789 | 140,426 | `conversation` 33.2k、`lib` 17.3k（含 932L `api.ts` 与手写 Store/Tabs/Stage 状态机）、`shell` 13.2k、`styles` 10.5k、`omnibox` 5.6k、5 管理中心 ~15k |
| `packages/kernel` | 58,112 | 79,123 | 拆碎为 199 个文件；含 5 大手工校验器与多层 `runtime-*`/`conversation-*` 转发胶水 |
| `packages/ui` | 30,044 | 16,130 | `primitives/` 拆碎为 106 个文件（含 ~6k Milkdown 封装、~3.5k TabStrip、8.4k CSS） |
| `packages/protocol` | 16,854 | 5,818 | 路由与契约分散、缺少浏览器安全零依赖 Schema 构造器与强类型 RPC 客户端 |
| `packages/cli` | 14,791 | 20,751 | 已有 `from-operations.ts`，但残留客户端镜像 `validateInput` 与重复 `formatHuman` 表格样板 |
| `scripts` | 10,724 | 0 | ~4.6k 自研 `node --test` 四池分片/进程监督/AST 纯度缓存（**已在 SP-1 删除**） |
| `packages/plugin-build` | 9,969 | 5,606 | 1,180L 手写 TSX/JSX 词法状态机（`plugin-ui-hygiene.ts`）、四处重复的路径逃逸与原子落盘代码 |
| `packages/env-io` / `node` / `envfabric` | 25,160 | 18,537 | 三包间对称重复的双向 pipe 帧协议、路径沙箱、目录扫描与升级状态机 |
| `packages/plugin-client` / `hub-http` / `platform` / `hub` / `payload` / `test-kit` | 23,250 | 35,717 | `plugin-client` 与 `ui` 重复的 Picker/SchemaForm、`hub-http` 残留手工响应/参数包装 |
| **合计** | **452,081** | **428,255** | `.ts` 321.8k / `.tsx` 87.2k / `.css` 26.7k / `.mjs+.js` 16.3k |

---

## 2. 硬边界与极简技术栈（经三轮源码复盘定案）

### 2.1 五条绝不突破的架构红线

1. **最终用户功能 100% 保留**：Web、CLI、Hub、Node、21 个内置插件及外部插件的全部对外能力、URL 深链与视图态持久化体验零回退。
2. **保留 16 包架构外壳与单向依赖**：严格遵守 `AGENTS.md` 第 2.1 节的包边界（`@helmx/web` 绝不反向依赖 `@helmx/hub-http` 或服务端包）。
3. **内置与外部插件严格同轨（零特权）**：21 个内置插件继续走双遍 `esbuild` 独立客户端编译（`client-bundler.ts`）、零依赖 `plugin-css-scope.ts` 样式隔离、离线 `.d.ts` 快照（`generate-sdk-types.mjs`）与完整生命周期治理。
4. **零原生二进制污染与零 `typebox` 进浏览器**：不向 `@helmx/plugin-build` / `@helmx/hub` 生产依赖引入新 `.node` 原生库；`@helmx/protocol/browser` 传递闭合集与公开 `.d.ts` 严禁引用 `typebox`（确保外部插件零 `node_modules` 类型检查 `cli-plugin-sdk-types.test.ts` 100% 通过）。
5. **安全、诚实与并发门禁不动**：`AskDoc` CAS、`SecretStash` 脱敏、来源诚实、`409 self_mutation_forbidden`、Plan Mode 写拦截、`pnpm verify` `t=0` 阶段零 `dist/` 依赖（`scripts/check-test-hygiene.mjs` 不得依赖 `@helmx/plugin-build` 编译产物）全部坚守。

### 2.2 最终依赖清单（全仓仅新增 2 个核心依赖）

经源码复盘，明确**否决** 4 项负/伪 ROI 依赖——**Hono**（与现有 `CORE_OPERATIONS` 表驱动路由重叠且 `hc<AppType>()` 破包边界）、**Commander**（CLI 已有 669 行 `from-operations.ts`）、**LightningCSS**（引入跨平台原生二进制换 792 行稳定纯 JS 为负 ROI）、**Tailwind v4**（无法覆盖 ProseMirror/Markdown 2.3k CSS 与外部插件 7.9k CSS，会造成宿主 Tailwind / 插件原生 CSS 永久双轨分裂）。最终全仓仅新增 **2 个**高杠杆依赖 + 沿用既有 **TypeBox**：

| 领域 | 选型 | 状态与定位 |
| --- | --- | --- |
| 测试运行器 | **Vitest**（新增 root devDep） | **已落地（SP-1）**：三池配置（`isolated`/`dom`/`node`）+ 全局 60s 超时，替换 4.6k 自研调度脚本 |
| 单真源 Schema | **纯 TS `s.*` + `Infer<T>`**（`@helmx/protocol/browser` 零依赖）+ 既有服务端 **TypeBox** 缓存 | **进行中（SP-2）**：零 `typebox` 入浏览器/离线 `.d.ts`，统一 400+ 插件原始 Schema 与 `kernel` 校验器 |
| 样式体系 | **既有 Quiet Surface 纯 CSS 4 层 `@layer`** + 按需扩充 `Utilities.css` | **零新依赖**：宿主与 21 插件/外部插件始终一套 CSS 心智；大头 CSS 随 SP-5/SP-6 组件重写同批删除 |
| Web 状态管理 | **Zustand**（SP-5 新增 `@helmx/web` dep） | 替代 `web/lib` + `web/shell` ~15k 手写 Context/Store/Tabs/Stage 编排，保留 `local`/`session`/`hybrid` 持久化与 `conv:<id>` GC |

---

## 3. 五阶段路线图与诚实减重账本（取消独立 SP-3）

> 为与已落盘的 SP-1 / SP-2 计划文档保持编号一致，原 **SP-3（独立样式阶段）明确取消并拆并至 SP-4 / SP-5 / SP-6**，执行顺序为：**SP-1 → SP-2 → SP-4 → SP-5 → SP-6a~6d**。

```text
[SP-1: Vitest 基座 + 多维基线锁 ✅ 已合入 main (8ed52c2fc)]
   └──► [SP-2: 零依赖 s.* + Protocol RPC Client + Kernel 校验 & 21 插件 Schema + CLI 去镜像 🔄 进行中]
           └──► [SP-4: 后端与构建基座收薄（含原 SP-3 的 plugin-build 卫生解析器瘦身）]
                   └──► [SP-5: UI & Web 状态(Zustand)/组件/宿主 CSS 同批重构]
                           ├──► [SP-6a: terminal 插件 TSX+CSS 重写]
                           ├──► [SP-6b: workflow 插件 TSX+CSS 重写]
                           ├──► [SP-6c: notes 插件 TSX+CSS 重写]
                           └──► [SP-6d: swarm + 其余 17 插件 TSX+CSS 瘦身]
```

### 各阶段实测 / 诚实减重总账

| 阶段 | 状态 | 核心范围 | 生产源码净变化 | 测试净变化 | 实施计划文档 |
| --- | --- | --- | ---: | ---: | --- |
| **SP-1** | ✅ 已合入 `main`（`8ed52c2fc`） | Vitest 三池迁移、删 10 个旧分片脚本、全仓 636 测试去 `node:test`/去默认 timeout、多维能力/SSE/URL Hash/Storage 基线锁 | **-4.9k**（实测，含脚本与超时样板净减） | 已含在左列（全量 636 文件 7,172 passed） | [SP-1 计划](../plans/2026-12-08-sp1-vitest-and-baseline-plan.md) |
| **SP-2** | 🔄 进行中 | `@helmx/protocol/browser` `s.*` + `Infer<T>` + `CORE_HTTP_ROUTES` + `createCoreRpcClient`；`kernel` 5 大校验器；21 插件清零手写 JSON Schema；`cli` 去镜像（不动 `generate-sdk-types.mjs`） | **~-6.4k**（逐文件实测，另解锁 SP-5 `-932L`） | **~-1.5k ~ -2.2k** | [SP-2 计划](../plans/2026-12-08-sp2-typebox-protocol-cli-plan.md) |
| ~~SP-3~~ | ⛔ 已取消并拍平 | 放弃 Tailwind v4；`plugin-ui-hygiene.ts` 瘦身并入 SP-4；`Utilities.css` 与宿主 CSS 并入 SP-5；插件 CSS 并入 SP-6 | — | — | — |
| **SP-4** | 待规划 | `env-io`/`envfabric`/`node` 去三包 pipe/fs/升级镜像；`plugin-build` 去路径/原子落盘四处重复（保留零依赖稳定 `plugin-ui-hygiene.ts` 与 `t=0` `scripts/`，不用无 AST 的 `esbuild` 硬改）；`kernel` 合并 199 文件过度转发层；`hub-http` 路由样板收口（保全部跨包窄端口，不搬移 `core-skills/*.ts`） | **~-7k ~ -10k** | **~-15k ~ -25k** | 待 SP-2 完成后编订 |
| **SP-5** | 待规划 | `web` 切 Zustand（替换容器与 controller 胶水，保留业务规则）+ 用 `createCoreRpcClient` 删 932L `api.ts` + 5 管理中心抽 `<ResourceCenter>` + 瘦身 `conversation`/`omnibox`；`ui` 瘦身 `MarkdownEditor`/`TabStrip` 并合并 106 碎片文件；`plugin-client` 去重；**同批**扩充 `Utilities.css` 并收敛 `ui`/`web` 纯 CSS 冗余 | **~-20k ~ -28k** | **~-50k ~ -65k** | 待 SP-4 完成后编订 |
| **SP-6a~6d** | 待规划 | 保持外部同轨契约，四波并行重写 TSX + 配套 CSS：`6a terminal`（37.7k→~22k~25k）、`6b workflow`（27.9k→~18k~20k）、`6c notes`（27.5k→~18k~20k）、`6d swarm` + 17 插件（63.8k→~50k~54k） | **~-25k ~ -35k** | **~-45k ~ -60k** | 待 SP-5 完成后编订 |
| **累计总计** | — | **保 16 包外壳、仅增 2 依赖、零搬家凑数** | **~-57k ~ -77k（-13% ~ -17%）** | **~-110k ~ -150k（-26% ~ -35%）** | 全仓 **-19% ~ -25%**（~170k~225k） |

---

## 4. 各后续阶段（SP-4 / SP-5 / SP-6）核心改动边界

### 4.1 SP-4：后端与构建基座收薄（零新依赖，~-7k~10k）
1. **`@helmx/plugin-build`（~-1.0k~1.5k）**：保留零依赖稳定的 `plugin-ui-hygiene.ts`（`esbuild` 无 AST API，不用文本转译硬改；也不让 `t=0` 的 `scripts/check-test-hygiene.mjs` 跨依赖 `dist/`）；聚焦收敛 `standalone-bundle.ts`、`client-containment.ts`、`prebuilt-client.ts`、`external-loader.ts` 四处重复的 realpath 逃逸检查与原子目录替换。
2. **`@helmx/env-io` / `@helmx/envfabric` / `@helmx/node`（~-2.0k~3.0k）**：将双端对称的 5-byte pipe 帧编解码（`encodePipeFrame` / `encodeNodePipeFrame`）、背压、路径沙箱与流式文件分块下沉至三包共用的 `@helmx/env-io`；精简升级状态机样板。
3. **`@helmx/kernel`（~-3.5k~5.0k）**：拍平 199 个文件中的多层会话生命周期/输入提交/运行时转发壳；复用 SP-2 `s.*` + `compileValidator` 精简 `tools/`（`edit-engine`/`artifact-tools`/`shell-exec`/`tool-result-contract`）入参与截断样板。保留全部跨包窄端口与 `core-skills/*.ts` 代码级双向锁。
4. **`@helmx/hub-http`（~-0.6k~1.0k）**：保持 `core-operation-router.ts` 与 `sse.ts` 字节背压，收敛 `plugin-routes`/`conversation-routes`/`node-routes`/`asset-routes` 重复的路径解码、查询解析与响应包装。

### 4.2 SP-5：UI、Plugin-Client 与 Web 状态/组件/CSS 同批重构（仅增 `zustand`，~-20k~28k）
1. **Web 状态迁至 Zustand（~-3k~4k）**：替换 `helmx-store.ts`、`store-context.ts` 与 controller/nav 容器胶水（完整保留 `workspace-tabs-model` / `right-stage-model` / `url-hash-model` 的业务状态转移规则）；通过自定义 storage 适配器 100% 维持 `helmx:state:v1:` 存储键、`local`/`session`/`hybrid` 三层语义、`conv:<id>` 自动 GC 与唯一 URL Hash 导航（受 SP-1 `protocol-persistence-baseline.test.ts` 硬锁定）。
2. **删掉 932L `web/src/lib/api.ts` + 抽 `<ResourceCenter>`（~-4.5k~6k）**：全面切至 SP-2 的 `createCoreRpcClient`；将 `profiles`/`skills`/`models`/`nodes`/`plugins`（共 15.2k）五个管理中心的列表+抽屉公共外壳收敛为泛型 `<ResourceCenter>`；精简 `conversation` 时间线（33.2k）与 `omnibox`（5.6k）（~-5k~7k）。
3. **`@helmx/ui` 与 `@helmx/plugin-client` 去重瘦身（~-7k~10k）**：精简 `MarkdownEditor`（TS 4.6k → ~2k，并在 SP-5 前评估高复杂度子模块是否有更轻实现）与 `TabStrip`（TS 2.6k → ~1.3k），合并 `primitives/` 106 个碎片文件为 ~30 个高内聚组件；`plugin-client` 直接复用 `@helmx/ui` 消除重复 Picker/SchemaForm。
4. **纯 CSS 同批合并瘦身（不加冗余 React 布局组件）**：不在 `@helmx/ui` 重复造 `<Row>`/`<Surface>`（已有 `<Stack>` 与 `<Card>`，避免膨胀 `UI_SHARED_EXPORTS` 与离线 SDK 快照）；只在 `Utilities.css`（`@layer ui-primitives`）补 ~40 行高频工具类，同步收敛 `ui` 与 `web` 重复 CSS。

### 4.3 SP-6a~6d：21 个内置插件 TSX + CSS 同步重写
严格维持外部插件同轨隔离契约，在 `@helmx/plugin-client` 沉淀轻量声明式列表/抽屉/表单辅助，按 4 个独立互不冲突的波次并行推进：
- **SP-6a `terminal`**：拍平 4,553L `actor.ts` + 1,723L `state-machine.ts`，将 `keybindings`/`ShortcutDrawers`/`mobile-helpers`/`TerminalViewport` 及 2.9k CSS 重构为声明式配置与紧凑视图。
- **SP-6b `workflow`**：将 76 个碎片文件合并为 DSL / Journal & Coordinator / Actions & Tools / RunUI 四层并压薄配套 CSS。
- **SP-6c `notes`**：复用 SP-5 瘦身后的 `@helmx/ui` `MarkdownEditor` 与 `Utilities.css`，精简 FTS5 索引、资产缓存、Vault 抽屉与 1.7k CSS。
- **SP-6d `swarm` + 其余 17 插件**：统一消除重复 `copy.ts`、手写状态与冗余布局 CSS。

---

## 5. 全程防回退门禁

1. **双层基线锁（SP-1 已生效）**：每次合入必跑 [capability-baseline.integration.test.ts](file:///root/code/helm/packages/hub/test/capability-baseline.integration.test.ts)（93 CLI 路径 / 78 CoreOps / 21 插件 / 193 Actions / 4 路由 / 17 Tools / 77 UI 贡献 + SSE 帧协议）与 [protocol-persistence-baseline.test.ts](file:///root/code/helm/packages/web/test/protocol-persistence-baseline.test.ts)（13 条 URL Hash 编解码 + `UiStateStore` 键格式与 `conv:<id>` GC）。
2. **独立 Worktree 集成合入**：每个阶段均在独立集成 worktree 合拢并行分支与最新 `main`、通过 `HELMX_CLEAN_DIST=1 pnpm verify` 后再一步快进合回 `main`，每阶段如实记录净减行数。
3. **测试收薄底线**：严禁删减端到端、集成测试与安全红线用例，仅将紧耦合已删内部中间层的冗余白盒单测收敛为等价表驱动/契约测试。
