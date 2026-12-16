# helmx 开发约定

**helmx** 是极简持久微内核个人助理与多智能体确定性编排系统。适用于参与开发的智能体与人类；文档索引见第 7 节。

## 1. 环境、隔离与破坏性变更授权（最高优先级）

- **工作目录与 Worktree**：主仓位于 `/root/code/helm`。开工先显式 `cd` 至当前工作树；除纯文档例外（见第 6 节）外，**严禁在 `/root/code/helm` 直接改代码，禁用 `/tmp`**。
- **历史仓只读**：`/root/code/botx`、`/root/code/botd`、`/root/code/herdr` 仅可参考，**绝不修改**。
- **数据隔离**：仅限 `~/.helmx`（或 `HELMX_DATA_DIR`），严禁读写 `~/.botx`、`~/.botd`。
- **端口铁律**：Web dev `3201`（`strictPort: true`，代理 `/api`、`/ws`），Hub `3202`（`HELMX_PORT=3202`）；**永不占用 `3000`、`3001/3002`、`3101/3102`**。
- **开发阶段：不兼容、不迁移**：允许对代码、公共接口、配置、数据库与开发数据**直接破坏性修改/删除/重建**；**严禁向后兼容层、旧格式读取、迁移脚本、双写或兼容适配**，测试同步采用新契约。

```bash
HELMX_PORT=3202 pnpm dev        # 前后端一起（Web 3201 -> Hub 3202）
HELMX_PORT=3202 pnpm dev:kernel # 只起内核（pnpm dev:web 只起前端）
pnpm install --prefer-offline && pnpm build   # 新建 worktree 后首次必跑（node_modules/ 与 dist/ 均被 gitignore）
pnpm verify                    # 日常合入验收，按内容跨 worktree 复用构建、类型检查和已通过的测试
HELMX_TEST_CAS=0 pnpm verify   # 需要实跑全部测试时仍可复用构建和类型检查
pnpm verify --force            # 排查构建缓存异常时清空 dist、重建并实跑全部测试
```

## 2. 架构边界与设计原则

**设计原则**：第一性原理最简实现（笨重先怀疑设计，不打补丁）；KISS / YAGNI；命名自解释、注释只写 Why；单一职责；**机制与策略分离**。

1. **单向包依赖**：`@helmx/kernel`（机制）、`@helmx/plugins`（内置插件与契约）、`@helmx/hub`（组合根）单向依赖；内核不得依赖插件或组合根。平台目录服务（Profile/模板/技能/模型网关/凭据/单用户账户/节点凭据）实现在 `@helmx/platform`，内核只经消费侧窄端口（`packages/kernel/src/platform-ports.ts`，会话运行时仅读取端，禁 service locator）消费并由 Hub 注入 `KernelRuntimeOptions.platform`（缺失即 `platform_unavailable`，禁自建回退）。EnvFabric 执行环境机制独立为 `@helmx/envfabric`（仅依赖 `@helmx/protocol` 与 `@helmx/env-io`，`packages/kernel/src/env` 不得复现）；内核**禁止**直接 import/调用 `createEnvFabric`，只经必填的 `KernelRuntimeOptions.execution` factory 创建唯一一份 fabric 并只持窄 `ExecutionTargetPort`（会话运行时）与 `NodeControlPort`（NodeManager / Hub 节点网关 `attach`），`registry` 不出包（缺失即 `env_fabric_unavailable`，禁可选回退 / 双实例 / LateBound setter）；Hub 的 HTTP/SSE 传输边界整体独立为 `@helmx/hub-http`（Web 标准 `createHubHandler`：鉴权门禁/CORS/核心与插件路由/JSON gzip，`startHub` node:http 监听与静态托管；仅依赖 `@helmx/kernel`、`@helmx/envfabric`、`@helmx/env-io` 与 `@helmx/protocol`），经 `CoreRoutesTarget` 等结构端口消费内核且只用内核公开入口（请求校验 `shared/request-validation.ts` 与 `core:*` 动作同源、EventHub 状态留内核；SSE 帧编码、响应头、keepalive、abort、流字节预算与背压归 `@helmx/hub-http` 的 `sse.ts`，内核 `EventHub` / `SessionDocEventHub` 只经传输中立流端口 `openStream(sink, resume?)`（`runtime/events/event-stream-port.ts`）交出序列化帧与 handshake/replay/goLive，`?afterSeq`/`?bootId` 查询校验在 hub-http，内核不得出现 `Request`/`Response`/Web Stream）；`packages/kernel/src/http` 不得复现，内核生产代码禁依赖 `@helmx/hub-http`。`@helmx/ui` 零插件依赖；`@helmx/plugin-client` 依赖 `@helmx/ui` 与 `@helmx/protocol`，禁反向依赖 `@helmx/web`；`helmx` CLI 包装器目录（`<dataDir>/bin`）的安装策略归 Hub（`installCliBinDir`），内核只持窄 `CliBinDirectoryPort`（`KernelRuntimeOptions.cliBin`）并消费返回目录，不得复现入口解析/shim 格式；`@helmx/protocol` 仅放通用跨包契约且零重依赖（各块内部详见 `docs/architecture/overview.md`）。
2. **零角色枚举与机制外置**：内核禁硬编码 `'router' | 'worker' | 'watchdog'`（身份用 `profileId`、运行态用 `tags`）；`state.sqlite` 的 `helmx_*` 镜像与 FTS5 为派生索引，**严禁业务路径读写 `pi_*` 表语义**——唯一受控例外是单点模块 `packages/kernel/src/runtime/store/pi-gc.ts` 在启动期 `Harness.open()` 之前、通过 `pi_durable_schema` 版本与 `pi_%` 表白名单校验后，对**无存活可达引用**的墓碑会话执行整会话物理删除（禁 INSERT / UPDATE、禁触碰 `pi_durable_metadata`）；编排/worktree/渲染等策略全在插件，绝不退回内核。
3. **扩展面契约（零 `if/else` 插件 ID 特判）**：后端 4 Hook（`input`、`before_turn`、`agent_spawn`、`turn_settled`，`block` 仅 `input`）；前端 10 种 `ctx.ui` 贡献统一走 `client.tsx` React 单轨（详情见 `docs/architecture/extension-points.md`）。
4. **插件铁律**（22 个默认启用内置插件均可停用，详见 `docs/plugins/overview.md`）：① 停用后工具、动作、CLI、受管技能与 UI 贡献**即时消失，不留幻影提示词**；② **存储即生命周期**——高频会话态与单会话私有持久状态（如 `plan`、`steps`、`workflow/depth`）统一用 `ctx.sessionDoc`（私有持久化 `{ public: false, durable: true }`，内核删会话同事务级联清零、停用期亦零残留），禁塞全局 `ctx.doc`（上限 2 MiB，超限 `413`）或无作用域 `ctx.kv`；跨会话聚合/落盘资源（如 `swarm` 协作组、`workflow/runs`、`btw`、`worktree`、`acp` 执行与成员态）必须实现 `conversation.deleted` 增量回收 + `service.reconcile()`（锁内二次复核）全量兜底双轨幂等对账；③ 启动先拓扑全体 `prepare()` 再 `start()`，随后依 `reconcileAfter` 软序 `reconcile()`；④ 在途 `liveTasks` 硬阻断停用/重载（`409 plugin_has_live_tasks`，不可 force），持久占用或被依赖报 `409 plugin_in_use`（可 `--force`）。

## 3. 诚实性红线与安全不变量（禁止造假）

- **边界强校验 & 禁静默降级**：外部输入在入口做类型/Schema 校验，非法即拒；能力不支持、节点离线（`409 node_offline`）、排空拒新（`node_draining`）或校验失败必须显式报错附诊断，**绝不回退本机或编造 fallback/mock**。
- **全平权协作与诚实边界**：`ownedBy: 'human' | 'helmx'`（存 `helmx_conversations.owned_by`，缺省 `'human'`）仅用于 Web 前台/后台降噪分类及内部后台 GC 例程（`triggers` `keepLast`、`workflow` 恢复、`swarm` 清理、`spawn` 中止桥等 `*Guarded` 端口）的防误删核验，**绝非 Agent 与人类之间的通信或写权限墙**。Agent（`run_action`）、`process` Token（`helmx` CLI / HTTP）与插件（内置及外部）均可自由操作 `human` 与 `helmx` 会话（涵盖 `send`、`fork`、`create`、`abort`、`continue`、`update`、`reset`、`compact`、`delete`、宿主治理写操作与跨会话 `asks.answer` / `asks.cancel`），人类亦可在 Web 端无缝介入任意 `helmx` / 子代理会话。`conversations.fork` 保持同级（`parentConversationId: undefined`）并暴露只读 `forkedFrom?: ConversationForkSource`（`{ conversationId, entryId? }`）分叉血缘（`core:conversations.fork` / `ctx.host.forkConversation` / HTTP `process` Token 缺省继承源会话 `ownedBy`，人类 HTTP `authKind === 'user'` 缺省 `'human'`，均支持显式传入 `ownedBy`）。真正保留的硬不变量：① 来源诚实——Agent / `process` Token 的 `send` 锁定 `origin: 'agent'`，经 `ctx.humanChannel(spec)` 注册的外部人类交互渠道向 `human` 会话投递 `origin: 'human'` 并由宿主盖章不可伪造的 `input.channel`；② 防自毁自批——`run_action` 与 HTTP `process` Token 对当前自身会话执行破坏性操作（`abort`/`continue`/`reset`/`delete`/`bulk_delete`）或自批自身会话的 `AskDoc`（`asks.answer`）一律返回 **`409 self_mutation_forbidden`**；③ 用户主动开启的只读 Plan Mode（`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`）照常拦截非幂等写动作。
- **CAS 乐观锁**：`AskDoc` 带 `expectedStateSeq`；会话 `stateChangeSeq` 已推进时迟到审批转 `superseded` 或报 `409 ask_state_conflict`，绝不重复提交。
- **机密边界如实**：`SecretStash` 保证已登记凭据与受管令牌不落库、不进模型上下文与 SSE（`credentials.*` 维持 `action: false` 以防明文密钥进入 LLM 工具上下文，CLI 仍正常可用）；但不承诺对 shell 与进程内可信插件零泄漏。
- **会话与路由不变量**：`#1` 无删除豁免（凭 tombstone 不复活）；受管会话经 `ctx.host.manageConversation` 保护（`409 conversation_managed_by_plugin`）。无显式目标的 `dispatchTrigger` 选最新无父链 human-owned assistant；工作流新 run 须指定会话或 `--current`，resume 沿用原目标。忙时策略仅 `steer | followUp | reject`（默认 `steer`，批处理 `followUp`）；`origin: human | agent | trigger` 透传至 `turn_settled`。

## 4. 高频改动联动检查单（改 X 同步 Y）

- **跨包类型/导出**：先改所属包（通用 `@helmx/protocol`，插件业务 `@helmx/plugins`），`rg` 同步全仓；生产源码禁相对路径跨包或导他包 `src`；新增依赖须声明且无环。
- **HTTP 接口**：同步 `helmx` CLI（`packages/cli/src/commands/`，含 `--json`/`--current`）、`@helmx/protocol` `CORE_CLI_COMMAND_PATHS` 与 `packages/kernel/src/runtime/core-skills/helmx-cli.ts`（`services.test.ts` 双向锁定）。
- **插件业务能力**：用 `ctx.action({ id, inputSchema, outputSchema })` 单点声明获 HTTP / CLI / Tool / Workflow / Web 五端映射。
- **能力平权与单真源**：服务端 Action `inputSchema`（含 `CORE_OPERATIONS`）为唯一能力真源，严禁在 CLI 或 Web 独占后端不具备的核心入参语义；新增业务动作默认 `visibility: 'public'`，滥用 `visibility: 'ui'` / `action: false` 由契约测试白名单硬拦截。
- **门面与索引**：新增面向用户的头条能力（新插件、全局入口、编排形态等）须同步中英文 `README.md`（按任务写、短）与 `docs/README.md` 索引；新增内置插件补 `docs/plugins/<name>.md`、`plugins/overview.md` 表格与 CLI 参考的动态命令表。
- **Web 与插件 `client.tsx`**（先读 [`.helmx/skills/helmx-ui/SKILL.md`](.helmx/skills/helmx-ui/SKILL.md)，工程约束见 `docs/conventions/web-frontend.md`、`web-navigation.md`）：① **零 Emoji**（统一 `lucide-react` `HelmxIcon` 或纯文本）；② **唯一 `<Screen toolbar>` + 右侧 `520~560px` `DetailDrawer`**，按业务选形态，禁把管理目录塞居中弹窗；③ **32/28/22px 三档高度**、5 变体 `Button`（默认 `secondary`），共享原语用 `@helmx/ui` Radix / `@helmx/plugin-client`（**全仓禁原生 `<select>`、禁 `<input type="search">` 与手写浮层**）；④ **唯一 Hash 导航**（`url-hash-model.ts` + `HelmxStoreProvider`，新建对话进待命页首发落库，禁平行路由或直调 `history.*`）；⑤ **Fast Refresh**（`.tsx` 只导组件与 TS 类型）；⑥ **统一客户端视图态持久化**（经 `@helmx/ui` `usePersistedState` / `<ScreenSection persistKey>`，`'local'` 持久 / `'session'` 每标签瞬态，`'hybrid'` 专供宿主 `WorkspaceScene`，`scopeKey: 'conv:<id>'` 随会话删除自动 GC，**禁直读写裸 `window.localStorage`/`sessionStorage`**）。

## 5. 测试分层与执行规范

- **命令与分档**：`pnpm test:unit` / `test:integration` / `test:all`（`TEST_CONCURRENCY` 上限 16）；快速反馈用 `pnpm test:unit` 或 `pnpm check:changed`；单跑指定文件用 **`node scripts/run-tests.mjs <file...>`**（禁裸跑 `node --test` 或未经包装的裸 `vitest`、禁管道吞失败日志、不依赖 Unix `timeout`）；改进程 env/信号的隔离测试文件头标 `// @test-isolation: process` 并登记于 `vitest.config.ts` `isolated` 项目池。分档定义见 `scripts/test-suites.mjs` 与 `scripts/lib/workspace-meta.mjs`，跨档两档都跑，合并前跑 `test:all`/`verify`。DOM 用例默认跑在共享 worker 线程池里并与 Node fork 池并行，`--force-process-isolation` 时全部回到独立进程，依赖进程级副作用的用例仍登记 `isolated` 项目池。
- **前台执行与 CI 等待**：长耗时构建/测试一律**前台设 `timeoutMs`** 运行，**严禁 `nohup`/`setsid`/`&` 丢后台后跨调用 `sleep`/`tail` 轮询或手动拆批并行丢后台**；并行分支/子代理迭代跑 **`pnpm check:changed`** 或目标包测试，全量 `pnpm verify` 留到集成合入 worktree 跑一次（避免多 worktree 并发踩踏）。等 GitHub Actions 先按目标 `headSha` 定位新 `runId`，再单次前台 `gh run watch <id> --exit-status`（超 600s 仍在跑则对同 ID 续调一次；顶层需并行干活时派后台 `subagent` 去 watch），禁反复 `sleep` + `gh run view/list` 轮询。
- **`pnpm check:hygiene` 六红线**：① **禁引 `node:test`**（统一用 `vitest`，全局超时由 `vitest.config.ts` `60_000ms` 托管，无需每处手写 `{ timeout: 60_000 }`）；② `skip` 必经 `t.skip('理由')` 附非空理由（禁无理由 `test.skip`/`it.skip`/`describe.skip`/`*.skipIf`/`{ skip: true }`/`t.skip()`）；③ **禁设 `HELMX_TEST_SUITE_TIMEOUT_MS`**；④ **禁对 DOM/`Window` 调 `assert.equal`/`deepEqual`**（用 `assert.ok(a === b)`）；⑤ **禁跨包相对导入他包 `test/helpers`**；⑥ **CSS `:hover` 必位于 `@media (hover: hover)` 内**（或显式 `@media (hover: none)` 覆盖）。
- **共享基座与三禁**：复用 `@helmx/test-kit`（仅 `devDependencies`/`test/`）与现有 harness，DOM 首行 `import './helpers/register-happy-dom.js'` + `ensureHappyDom()/resetHappyDom()`（禁裸 `GlobalRegistrator.register()`）；等待用 `deferred`/`waitFor`/可注入计时，禁长 `sleep`。**三禁**：禁已删功能墓碑测试、禁正则扫 CSS/TSX 脆弱断言、禁一两行碎片测试文件。
- **缺陷沉淀阶梯**（修重复缺陷或重要故障时判断一次，由高到低命中即停）：① 消除设计成因（统一抽象 / 共享原语 / 单一真源，前端反复问题先改 `@helmx/ui` 与导航模型而非逐页打补丁）→ ② 类型 → ③ 回归测试 → ④ hygiene 静态检查 → ⑤ 架构契约测试 → ⑥ 专项技能（依赖判断的经验）→ ⑦ 本规约（长期全局原则）。前五层能根治的不写文档（技能中对应条目删除或缩成指针），⑥⑦ 只收判断型经验且已有规则不重复；**禁止每次修完自动向 `AGENTS.md` 或审查清单追加规则**。
- **进程 `kill` 纪律**：只杀**自己 spawn 且持有 PID/句柄**的进程（POSIX `kill(-pid)`；Windows `taskkill /PID <pid> /T /F`）；按端口清理前核验 cwd 与归属。**严禁 `pkill -f`、`pgrep | xargs kill`、`taskkill /IM` 与猜 PID**。

## 6. Worktree 隔离、多智能体合入与 Git 纪律

- **原生隔离优先、禁手工绕过**：写代码或集成合入必须在独立 Git worktree 完成（禁直改 `/root/code/helm`，禁 `/tmp`）。宿主提供原生隔离时**必须直接使用，禁先手工 `git worktree add` 绕过托管分配**；派工不猜写未分配的绝对路径。
- **归属确认与分类回收**：未获显式分配时，写前核实 `pwd`、`git rev-parse --path-format=absolute --git-common-dir` 与 `git worktree list --porcelain`，归属不明即停写询问。
  - **宿主受管树**（如 `.helmx-worktrees/<repo>-<shortId>` + `helmx/spawn-*`）：**仅按宿主受管接口/结单回收，严禁裸 `rm -rf` 或 `git worktree remove`**；
  - **手工 / 兜底树**（仅人工或无原生隔离时使用：`/root/code/helm-worktrees/<name>`，`feat/*` / `fix/*`，**禁 `helmx/spawn-*` / `helmx/wf-*`**）：合入后 `git worktree remove` + `git branch -d`。
- **合入主干**：单分支在 worktree 内合入最新 `main` 并过验证后合回 `main`；多并行分支**严禁逐个盲合进 `main`**，须在独立集成 worktree 合并全部分支与最新 `main`、过全量验证后再一步合回 `main`（跨节点在各自节点合入）。合后停本轮自启服务、回收 worktree、清临时 `HELMX_DATA_DIR`、确认主仓干净。
- **文档例外 & 所有权 & 提交**：仅改独立文档（`AGENTS.md`、`docs/`、`README.md`、`.helmx/skills/`）可直改主仓免构建跑批；已有未提交改动默认归属他人，禁覆盖；禁从移动中 `HEAD` 盲目恢复；提交用中文 Conventional Commits，**不加 `Co-Authored-By`**。

## 7. 文档中心速查（按需阅读）

- **总览 / CLI / 发布**：`docs/README.md` · `docs/getting-started/` · `docs/cli/reference.md` · `docs/releasing.md`
- **架构与编排**：`docs/architecture/{overview,extension-points,envfabric,pi-durable}.md` · `docs/workflows/{dsl-guide,worktree-and-gate,journaling-recovery}.md`
- **插件生态**：`docs/plugins/overview.md` · `docs/plugins/plugin-development.md` · `docs/plugins/<plugin>.md`（22 个插件同名文档）
- **Web 与排障技能**：`.helmx/skills/helmx-ui/SKILL.md`（+ `docs/conventions/web-{frontend,navigation}.md`）· `.helmx/skills/helmx-troubleshooting/SKILL.md`
