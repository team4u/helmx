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
pnpm install --prefer-offline # 新建 worktree 后安装依赖，dev 直接运行源码
pnpm build                    # 生成生产构建产物
pnpm verify                    # 日常合入验收，完整构建与静态检查，按 Git 变更范围和跨工作树缓存选测
HELMX_TEST_CAS=0 pnpm verify   # 需要实跑全部测试时仍可复用构建和类型检查
pnpm verify --force            # 排查构建缓存异常时清空 dist、重建并实跑全部测试
```

## 2. 架构边界与设计原则

**设计原则**：第一性原理最简实现（笨重先怀疑设计，不打补丁）；KISS / YAGNI；命名自解释、注释只写 Why；单一职责；**机制与策略分离**。

1. **单向包依赖，内核只做机制**：`@helmx/kernel`（机制）、`@helmx/plugins`（内置插件与契约）、`@helmx/hub`（组合根）单向依赖，内核不得依赖插件或组合根。平台服务（Profile/模板/技能/模型/凭据/账户）、执行环境（`@helmx/envfabric`）、HTTP/SSE 传输（`@helmx/hub-http`）、CLI 包装器安装等机制一律经**内核窄端口 + 组合根注入**接入：端口缺失即显式失败（`platform_unavailable` / `env_fabric_unavailable`），**禁自建回退、service locator、可选依赖或双实例**；内核不出现 `Request`/`Response`/Web Stream。各包职责、端口清单与依赖图见 `docs/architecture/overview.md` §3。
2. **零角色枚举，机制不出内核、策略不进内核**：内核禁硬编码角色枚举（身份用 `profileId`、运行态用 `tags`）；编排/worktree/渲染等策略全在插件，绝不退回内核。`state.sqlite` 的 `pi_*` 表是持久真相、`helmx_*` 镜像与 FTS5 是派生索引，**业务路径严禁读写 `pi_*` 表语义**，唯一例外是启动期单点模块 `store/pi-gc.ts` 对无引用墓碑的物理回收（边界与校验见 `docs/architecture/pi-durable.md`）。
3. **扩展面契约（零 `if/else` 插件 ID 特判）**：后端 4 Hook（`input`、`before_turn`、`agent_spawn`、`turn_settled`，`block` 仅 `input`）；前端 10 种 `ctx.ui` 贡献统一走 `client.tsx` React 单轨（详情见 `docs/architecture/extension-points.md`）。
4. **插件铁律**（仅 Hub 组合根可标记 `required`，目前仅 `builtin:projects` 必需，禁止停用、强制停用或卸载，其他内置插件可停用，详见 `docs/plugins/overview.md`、`plugin-development.md`）：① 停用后工具、动作、CLI、受管技能与 UI 贡献**即时消失，不留幻影提示词**；② **存储即生命周期**——单会话私有持久态用 `ctx.sessionDoc`（随会话删除同事务级联清零，停用期亦零残留），跨会话聚合/落盘资源（如 `swarm` 协作组、`workflow/runs`、`worktree`、`acp` 执行）必须实现 `conversation.deleted` 增量回收 + `service.reconcile()`（锁内二次复核）全量兜底的双轨幂等对账，禁塞全局 `ctx.doc` 或无作用域 `ctx.kv`；③ 生命周期顺序固定：全体 `prepare()` → 全体 `start()` → 按 `reconcileAfter` 软序 `reconcile()`；④ 在途 `liveTasks` 硬阻断停用/重载（`409 plugin_has_live_tasks`，不可 force），持久占用或被依赖报 `409 plugin_in_use`（可 `--force`）。

## 3. 诚实性红线与安全不变量（禁止造假）

- **边界强校验 & 禁静默降级**：外部输入在入口做类型/Schema 校验，非法即拒；能力不支持、节点离线（`409 node_offline`）、排空拒新（`node_draining`）或校验失败必须显式报错附诊断，**绝不回退本机或编造 fallback/mock**。
- **全平权协作与诚实边界**：`ownedBy: 'human' | 'helmx'` 仅用于 Web 前后台降噪分类与后台 GC 例程（`triggers`/`workflow`/`swarm`/`spawn` 等 `*Guarded` 端口）的防误删核验，**绝非 Agent 与人类之间的通信或写权限墙**——Agent（`run_action`）、`process` Token（CLI / HTTP）、插件与人类可自由操作任意 `human` / `helmx` 会话。真正保留的硬不变量只有三条：① **来源诚实**——Agent / `process` Token 的 `send` 锁定 `origin: 'agent'`，只有经 `ctx.humanChannel` 注册的人类渠道能投递 `origin: 'human'` 并由宿主盖章不可伪造的 `input.channel`；② **防自毁自批**——`run_action` / `process` Token 对自身会话的破坏性操作或自批自身 `AskDoc` 一律 `409 self_mutation_forbidden`；③ 只读 Plan Mode 照常拦截非幂等写动作。分叉血缘（`forkedFrom`）与各入口的 `ownedBy` 缺省见 `docs/architecture/overview.md` §6。
- **CAS 乐观锁**：`AskDoc` 带 `expectedStateSeq`；会话 `stateChangeSeq` 已推进时迟到审批转 `superseded` 或报 `409 ask_state_conflict`，绝不重复提交。
- **机密边界如实**：`SecretStash` 保证已登记凭据与受管令牌不落库、不进模型上下文与 SSE（`credentials.*` 维持 `action: false` 以防明文密钥进入 LLM 工具上下文，CLI 仍正常可用）；但不承诺对 shell 与进程内可信插件零泄漏。
- **会话与路由不变量**：`#1` 无删除豁免（凭 tombstone 不复活）；受管会话经 `ctx.host.manageConversation` 保护（`409 conversation_managed_by_plugin`）；忙时策略仅 `steer | followUp | reject`，`origin: human | agent | trigger` 透传至 `turn_settled`。触发投递与工作流运行的目标选择规则归各插件文档（`docs/plugins/`），此处不复述。

## 4. 高频改动联动检查单（改 X 同步 Y）

- **跨包类型/导出**：先改所属包（通用 `@helmx/protocol`，插件业务 `@helmx/plugins`），`rg` 同步全仓；生产源码禁相对路径跨包或导他包 `src`；新增依赖须声明且无环。
- **HTTP 接口**：同步 `helmx` CLI（`packages/cli/src/commands/`，含 `--json`/`--current`）、`@helmx/protocol` `CORE_CLI_COMMAND_PATHS` 与内核内置 `helmx-cli` 技能文档，三者由 `packages/kernel/test/services.test.ts` 双向锁定（见 `docs/architecture/overview.md` §5）。
- **插件业务能力**：用 `ctx.action({ id, inputSchema, outputSchema })` 单点声明获 HTTP / CLI / Tool / Workflow / Web 五端映射。
- **能力平权与单真源**：服务端 Action `inputSchema`（含 `CORE_OPERATIONS`）为唯一能力真源，严禁在 CLI 或 Web 独占后端不具备的核心入参语义；新增业务动作默认 `visibility: 'public'`，滥用 `visibility: 'ui'` / `action: false` 由契约测试白名单硬拦截。
- **门面与索引**：新增面向用户的头条能力（新插件、全局入口、编排形态等）须同步中英文 `README.md`（按任务写、短）与 `docs/README.md` 索引；新增内置插件补 `docs/plugins/<name>.md`、`plugins/overview.md` 表格与 CLI 参考的动态命令表。
- **Web 与插件 `client.tsx`**：动手前先读 [`.helmx/skills/helmx-ui/SKILL.md`](.helmx/skills/helmx-ui/SKILL.md) 与 `docs/conventions/web-frontend.md`、`web-navigation.md`，密度、原语、导航与持久化规则以它们为唯一真源，此处只列硬禁：① **零 Emoji**（`lucide-react` `HelmxIcon` 或纯文本）；② 禁原生 `<select>`、`<input type="search">` 与手写浮层，共享原语只用 `@helmx/ui` / `@helmx/plugin-client`；③ **唯一 Hash 导航**（`url-hash-model.ts` + `HelmxStoreProvider`，禁平行路由或直调 `history.*`）；④ `.tsx` 只导组件与 TS 类型（Fast Refresh）；⑤ 禁直读写裸 `window.localStorage`/`sessionStorage`（统一 `usePersistedState` / `<ScreenSection persistKey>`）。

## 5. 测试分层与执行规范

- **命令与分档**：`pnpm test:unit` / `test:integration` / `test:all`（`TEST_CONCURRENCY` 上限 16）；快速反馈用 `pnpm test:unit` 或 `pnpm check:changed`；单跑指定文件用 **`node scripts/run-tests.mjs <file...>`**（禁裸跑 `node --test` 或未经包装的裸 `vitest`、禁管道吞失败日志、不依赖 Unix `timeout`）。分档定义见 `scripts/test-suites.mjs` 与 `scripts/lib/workspace-meta.mjs`，跨档两档都跑，合并前跑 `test:all`/`verify`。改进程 env/信号的测试文件头标 `// @test-isolation: process` 并登记于 `vitest.config.ts` `isolated` 项目池。
- **前台执行与 CI 等待**：长耗时构建/测试一律**前台设 `timeoutMs`** 运行，**严禁 `nohup`/`setsid`/`&` 丢后台后跨调用 `sleep`/`tail` 轮询或手动拆批并行丢后台**；并行分支/子代理迭代跑 **`pnpm check:changed`** 或目标包测试，`pnpm verify` 留到集成合入 worktree 跑一次（避免多 worktree 并发踩踏）。等 GitHub Actions 先按目标 `headSha` 定位新 `runId`，再单次前台 `gh run watch <id> --exit-status`（超 600s 仍在跑则对同 ID 续调一次；顶层需并行干活时派后台 `subagent` 去 watch），禁反复 `sleep` + `gh run view/list` 轮询。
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
- **插件生态**：`docs/plugins/overview.md` · `docs/plugins/plugin-development.md` · `docs/plugins/<plugin>.md`（每个内置插件一篇同名文档）
- **Web 与排障技能**：`.helmx/skills/helmx-ui/SKILL.md`（+ `docs/conventions/web-{frontend,navigation}.md`）· `.helmx/skills/helmx-troubleshooting/SKILL.md`
