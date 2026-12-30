# CLI 命令参考

> [!NOTE]
> **Quick Overview / 使用须知**
> - `helmx` CLI 与 Hub Web API 完全对等，所有命令均支持 `--json`（成功输出 JSON 至 stdout，失败输出结构化错误至 stderr 并以非零码退出）。
> - 运行在受管子代理进程内时，系统注入 `HELMX_ENV=1`、`HELMX_CONVERSATION_ID` 与受管 `process` Token：CLI 拥有与人工同等的跨会话与宿主管理能力（`send` 自动标注诚实来源 `origin: 'agent'`），`--current` 自动定位当前会话，且 CLI 与服务端主动拒绝作用于自身的破坏性操作（`continue` / `abort` / `reset` / `delete` 及自批 `asks answer` 报 `409 self_mutation_forbidden`）与 `conversations watch` 自等死锁。
> - `helmx-node` 为运行在受管计算节点上的独立守护进程，负责接入 Hub 与跨节点执行；发布模式下所有 CLI 命令自动委托给 `current.json` 指向的活跃版本，仅诊断与恢复命令保留启动器故障隔离兜底。

---

## 高频命令速查

| 场景 | 高频命令 |
| --- | --- |
| 本地 Hub 启停、服务与升级 | `helmx start -d` · `helmx stop` · `helmx restart` · `helmx service install` · `helmx update --check` · `helmx update` · `helmx status` · `helmx doctor` |
| 单次问答与会话续跑 | `helmx ask "总结仓库结构" --project <id> --workspace <id>` · `helmx send <id> "继续" --model provider/model --thinking high --wait` · `helmx conversations continue <id> --wait` |
| 会话排查、文件与审批 | `helmx conversations list` · `helmx conversations get <id> --view compact` · `helmx conversations file <id> README.md` · `helmx conversations watch <id>` · `helmx asks list` |
| 节点配对、浏览、升级与隧道 | `helmx nodes issue <nodeId>` · `helmx nodes list` · `helmx nodes dirs <nodeId> --path /srv` · `helmx nodes upgrade <nodeId>` · `helmx nodes retry-upgrade <nodeId>` · `helmx nodes forward <nodeId> 8080 3000` |
| 节点守护进程运维（远端） | `helmx-node service install --hub <url> --token <tok>` · `helmx-node start -d` · `helmx-node stop` · `helmx-node status` · `helmx-node doctor` · `helmx-node upgrade` |
| 跨节点命令执行 | `helmx env exec --node <nodeId> --cwd /repo -- pnpm test` |
| 工作流、工作树与代码变更 | `helmx workflows run ./flow.js --wait --result-only` · `helmx workflows inspect <runId>` · `helmx workflows resume-failed --standalone` · `helmx worktrees attach --current` · `helmx worktrees detach --current --cleanup` · `helmx worktrees list` · `helmx worktrees cleanup --worktree-id <id> --delete-branch` · `helmx changes inspect --current` |
| 全局搜索与插件管理 | `helmx omnibox search "deploy"` · `helmx omnibox suggest --surface models` · `helmx search "error"` · `helmx plugins doctor ./my-plugin` · `helmx plugins install ./my-plugin --enable` · `helmx plugins config <id> --set key=val` |

---

## 一、全局约定、鉴权与诊断

### 全局选项与凭据文件

- **全局选项**：
  - `--json`：输出机器可读 JSON（SSE 监控类命令切换为每帧一行 NDJSON；失败以 `{ "error": { "code", "message", "details?" } }` 写 stderr）。
  - `--help` / `-h`：查看命令组或单个命令的完整用法与参数列表。
- **凭据存储与同源绑定**：`helmx setup` / `helmx login` 将 `{ hubUrl, token }` 写入 `<dataDir>/cli-token`（权限 `0600`，跨进程文件锁保护）。客户端仅当当前目标 `baseUrl` 与记录的 `hubUrl` 精确匹配时才自动附带该 token，绝不把旧 Hub 的 token 发往另一个 `HELMX_HUB_URL`。

| 环境变量 | 作用与默认值 |
| --- | --- |
| `HELMX_HUB_URL` | 目标 Hub 地址（默认取 `<dataDir>/cli-token` 中记录的地址，否则 `http://127.0.0.1:3202`） |
| `HELMX_TOKEN` | 显式覆盖请求 Bearer Token（优先级高于磁盘 `cli-token`） |
| `HELMX_DATA_DIR` | 数据目录（CLI 默认 `~/.helmx`，Hub / Node 同用） |
| `HELMX_CONVERSATION_ID` | `--current` 标志自动读取的目标会话 ID |
| `HELMX_NODE_ID` | `helmx nodes upgrade --current` 与 `helmx nodes forward --current` 读取的目标节点 ID |
| `HELMX_ENV` | 受管进程内为 `1`，开启防误伤校验（CLI 侧拒绝 `conversations delete` / `conversations watch` 作用于自身；服务端同步对 `process` Token 拦截自身 `continue`/`abort`/`reset`/`delete` 与自批 `asks answer`，报 `409 self_mutation_forbidden`） |
| `HELMX_NPM_REGISTRY` | 覆盖 `start`/`restart`/`update` 与 `helmx-node upgrade` 使用的 npm registry URL |
| `HELMX_HUB_UPDATE_TAG` | 覆盖 Hub 默认更新/安装 dist-tag（默认 `latest`） |

### 认证与诊断命令

| 命令 | 说明与可选参数 |
| --- | --- |
| `helmx setup [--password <pw>]` | 初始化管理员密码并登录（省略 `--password` 在 TTY 掩码提示输入或从 stdin 读取一行） |
| `helmx login [--password <pw>]` | 登录已有 Hub 并保存凭据至 `<dataDir>/cli-token` |
| `helmx status` | 查看 Hub 认证状态，本机有 Hub 安装目录时还会显示本地运行态。`core:auth.status` 返回账户配置状态及本次请求的认证状态，原生工具调用不携带 HTTP 令牌 |
| `helmx doctor` | 只读全面体检：检查 `data_dir` 权限、`local_hub` 安装状态、`hub` 连通性/鉴权、`models` 与 `nodes`（无修改副作用） |

---

## 二、本地 Hub 生命周期、服务与更新

`start` / `restart` / `update` 共享以下启动配置参数（`LAUNCH_FLAGS`，会持久化到安装根目录供下次重启沿用）：

- `--port <n>`（监听端口，1..65535）
- `--host <addr>`（监听地址）
- `--data-dir <dir>`（Hub 数据目录）
- `--model <ref>`（Hub 默认模型）
- `--web-dist-dir <dir|false>`（静态 Web 资源目录，传 `false` 关闭托管）
- `--health-timeout <ms>`（健康探针等待超时，毫秒）

| 命令 | 参数与行为说明 |
| --- | --- |
| `helmx start` | `-d` / `--detached`（后台守护启动；默认前台运行并流式打印日志，Ctrl+C 优雅停止，**前台不支持 `--json`**）、`--channel <tag>`、`--registry <url>`、以及全部 `LAUNCH_FLAGS`。若尚无已提交版本会先自动安装 |
| `helmx stop` | 优雅停止本机启动器托管的本地 Hub（优先通过受控 IPC 通道验证身份后停机，绝不接管或误杀外部未知进程） |
| `helmx restart` | `--channel <tag>`、`--registry <url>`、以及全部 `LAUNCH_FLAGS`。优雅停机后按粘性启动参数以后台模式拉起 |
| `helmx service <install\|uninstall\|status>` | `--data-dir <dir>`。将本地 Hub 注册为 OS 用户级自启服务（macOS `launchd` / Linux `systemd --user` / Windows `schtasks`，服务进程以后台托管的 `helmx start` 前台模式运行） |
| `helmx update` | `--check`（仅检查远端更新，**禁与除 `--channel`/`--registry`/`--json`/`--help` 外的标志同用**）、`--channel <tag>`（与 `--version` 互斥）、`--version <semver>`、`--tarball <path>`（必须配合 `--version`）、`--force`（允许重装、降级或忽略 Hub 繁忙门控）、`--registry <url>`、及全部 `LAUNCH_FLAGS`。若 Hub 当前存在进行中运行/压缩任务且未传 `--force`，新版本仅暂存而不打断现有任务（输出 deferred） |

---

## 三、会话、消息、问答审批与搜索

### 会话管理与文件读取

| 命令 | 说明与参数 |
| --- | --- |
| `helmx events watch` | 订阅全局 SSE 事件流（`/api/events`，快照与增量事件，`--json` 按帧输出 NDJSON） |
| `helmx conversations list` | 默认列出所有层级与归属的会话，每页 50 条，按更新时间降序排列。`--level <top\|all>`、`--owned-by <human\|helmx\|all>`、`--parent <id>` 与 `--pinned=true\|false` 独立取交集。支持 `--profile <id>`、`--status <working\|idle\|done\|blocked\|error>`、`--tag <tag>`、`--q <keywords>`、`--node <nodeId>`、`--cwd <dir>`、`--conversation-ids '[1,2]'`（最多 500 个正整数，去重后与其他条件取交集，空数组无结果）、`--sort <updatedAt\|createdAt\|id>`（降序，同值按 ID 降序）、`--limit <1-500>`。用上一页的 `nextCursor` 作为 `--cursor` 继续读取。可加 `--with-revision` 返回会话列表版本。指定 `--conversation-ids` 时可加 `--with-watermark`，返回读取当页时的 SSE 水位 `watermark`（含 `bootId`、`seq`） |
| `helmx conversations query` | 读取会话总览的准确计数和单组卡片页。支持 `--q '#42'`、`--source human\|automated\|all`、`--bucket <bucket>`、`--profile <id>`、`--node <id>`、`--project <path>`、`--scope <key>`、`--group-by <dimension>`、`--group-key <key>`、`--limit <1-100>`。用 `--groups-only` 仅读取目录，用 `--group-key <key> --selection-only` 读取批选页。用 `--after` 或 `--before` 续页，用 `--anchor-row-id <id>` 或 `--current` 定位。用 `--recent-idle --scope <key> --limit 8` 按最近交流时间 `touchedAt` 读取一页未置顶的空闲人类根会话，包含所有个人标记。`--json` 返回完整查询结果，详见下文 |
| `helmx conversations get [id]` | 支持 `--current` 和 `--json`。`--view summary` 只读摘要。默认 `compact` 每页 30 条，省略思考和供应商元数据。`full` 返回展示条目。两者支持 `--limit <1-500>` 或 `--turns <1-50>`。`--view dialogue` 按问答读取正文、卡片和过程摘要，`--view outline` 返回问题与回答首句，可加 `--q <文本>` 跨历史检索。两者按 `--turns <1-50>` 翻页。`--view process` 必须提供 `--from-entry-id <id> --through-entry-id <id>` 两个包含端点，支持 `--limit <1-500>`。各历史视图用 `--around-entry-id <id>` 定位，或用 `--cursor` 传入 `nextCursor` 向前翻、`newerCursor` 向后翻 |
| `helmx conversations entry [id] <entryId>` | `--current`。按条目 ID 读取单条完整未截断记录 |
| `helmx conversations grep [id...]` | `--current`、`--pattern <text>`、`--roles <json>`、`--tool-name <name>`、`--tool-phase <call\|result>`、`--tool-call-id <id>`、`--is-error`、`--after-reset-only`、`--limit <1-100>`、`--cursor <str>`。`--current` 默认只查最近一次 `/clear` 之后的记录，传 `--after-reset-only=false` 可查更早记录。显式传入会话 ID 时默认搜索全部可见历史。在最多 20 个会话中查找脱敏的可见条目。文本按字面匹配，支持单独筛选工具调用或结果 |
| `helmx conversations file [id] <path>` | `--current`、`--output <path>`、`--expected-workspace <binding>`、`--expected-resolved-path <absolute-path>`。读取和监听均可指定原工作区绑定。节点或目录变化时拒绝读取。指定预期路径时，节点上的实际绝对路径必须与其一致，否则在打开前返回 `409 file_changed`。读取会话绑定工作区文件（二进制文件未带 `--output` 会拒绝输出提示传 `--output`） |
| `helmx conversations file-watch [id] <path>` | `--current`、`--expected-workspace <binding>`。订阅会话文件变化，按行输出 `ready`、`change`、`overflow` 或 `error`。建立订阅或收到变化后用 `conversations file` 重读当前文件，Ctrl+C 结束订阅。 |
| `helmx conversations create` | `--request-id <uuid>`、`--title <t>`、`--profile-id <id>`、`--project <id> [--workspace <id>]`、`--node <nodeId>`、`--cwd <dir>`、`--model <provider/model>`、`--tags <csv\|json>`、`--parent-conversation-id <id>`、`--owned-by <human\|helmx>` |
| `helmx conversations update [id]` | `--current`、`--expected-scope <scope>`、`--title <t>`、`--model <m\|null>`、`--thinking <level\|null>`、`--profile-id <id>`、`--node <nodeId>`、`--cwd <dir>`、`--tags <csv\|json>`、`--pinned[=bool]`、`--unread[=bool]`、`--clear-error[=bool]`（至少需提供一项更新字段；`--clear-error` 确认已知晓该会话最近一次回合失败，侧栏状态灯与待关注摘要不再报错，下次失败重新出现，`=false` 恢复报错） |
| `helmx conversations runtime-model [id]` | `--current`、`--model <provider/model\|tier/<id>\|null>`、`--thinking <level>`、`--reset-on-run-end`。设置临时模型覆写，`--model null` 恢复持久配置。存在待回答问题时，设置覆写会返回 `409 ask_pending` |
| `helmx conversations delete [id...]` | `--current`、`--expected-archived=true\|false`、`--json`。`true` 只删除已归档目标，`false` 只删除未归档目标，省略时两种状态均可删除。删除会级联清理衍生子会话。插件托管保护和受管进程自删拦截（CLI `self_delete_forbidden`、服务端 `409 self_mutation_forbidden`）仍生效。 |
| `helmx conversations reset [id]` | `--current`、`--handoff <text>`（保留可选交接文本开启全新上下文；受管进程内对自身调用报 `409 self_mutation_forbidden`） |
| `helmx conversations compact [id]` | `--current`、`--instructions <text>`（触发上下文后台摘要压缩） |
| `helmx conversations fork [id]` | `--current`、`--entry-id <entryId>`（默认从最新 clean anchor 分叉）、`--title <title>`、`--owned-by <human\|helmx>`。在提交时来源根会话所属的项目创建顶层会话，摘要记录只读 `forkedFrom: { conversationId, entryId? }` 分叉血缘；人类凭据（`authKind === 'user'`）缺省生成 `'human'` 会话，`process` Token 缺省继承源会话 `ownedBy`（均支持显式指定 `ownedBy`） |
| `helmx conversations continue [id]` | `--current`、`--wait`。在不回退历史、不新增用户消息的前提下继续执行处于空闲状态（`idle`）的会话（传 `--wait` 等待本轮回复文本；受管进程内对自身调用报 `409 self_mutation_forbidden`） |
| `helmx conversations withdraw [id]` | `--current`、`--submission-id <n>`（必填）、`--require-direct-human`。撤回尚在队列中未执行的提交 |
| `helmx conversations promote [id]` | `--current`、`--submission-id <n>`（必填）、`--require-direct-human`。将排队中的 `followUp` 提交转为插话，在下一步骤边界投递 |
| `helmx conversations queued-input [id]` | `--current`、`--submission-id <n>`（必填）。读取一条仍在队列中的输入的完整未截断正文与元数据（实时预览超限时会裁剪）；提交已离开队列时输出提示，改用 `conversations entry` 读取已落地条目 |
| `helmx conversations watch <id>` | `--timeout <ms>`（超时以退出码 `124` 退出）、`--quiet`。监听指定会话直至 `done` / `idle` / `error` 终态（**不支持 `--current`**，防止死锁） |

`helmx conversations create --project <id> [--workspace <id>]` 和 `helmx ask [text] --project <id> [--workspace <id>]` 都在指定项目创建顶层会话。未指定项目时进入个人空间（`personal`）。工作区须属于目标项目，`--workspace` 与 `--node`、`--cwd` 互斥。角色和环境按[项目默认规则](../plugins/projects.md#新建项目和会话)解析。

`conversations create` 的 `--project <id>` 与 `--scope <json>` 互斥。HTTP 和 `core:conversations.create` 使用 `scope: { pluginId: "builtin:projects", id: "<项目 ID>" }` 和可选的 `workspaceId`。指定 `parentConversationId` 时，子会话跟随根会话的归属，不传 `scope` 或 `workspaceId`。

`helmx conversations list --q <keywords> --fuzzy` 在字面匹配之外查找标题、角色和标签中的拼音与首字母。单个检索词也可以匹配标题中的紧凑子序列。使用 `--fuzzy` 时，`--q` 最多 512 字符。

`POST /api/conversations/query` 与 `core:conversations.query` 接受同一份 JSON。比如 `{"q":"#42","bucket":"archived","anchorRowId":42,"limit":20}` 在归档中定位会话 42。子会话命中时，`rowId` 等于子会话 ID，范围和状态取自 `root`，日期分组使用命中行自身的 `touchedAt`。`ancestorPath` 描述打开目标的祖先路径，从较远的祖先到直接父会话，最多保留最近 32 层。`targetStateChangeSeq` 对应 `targetConversationId`，可作为修改操作的 `expectedStateSeq`。

- `groupsOnly: true` 读取有序分组和筛选选项目录，`page` 为 `null`。仅需分组时传 `includeOptions: false`。存在 `nextMetadataOffset` 时，保持筛选条件和 `includeOptions`，同时传回 `metadataOffset` 与 `metadataRevision`。目录内容变化时返回 `409 conversation_query_metadata_changed`，从目录首片重读。跨片的 `groups`、筛选选项和不可用目录按返回顺序合并，同键目录的子分组合并到同一目录。
- 显式传 `groupKey` 时返回指定组的卡片和组计数。省略 `groupKey` 时返回目录首片和首组卡片，传 `anchorRowId` 则返回锚点所在组的卡片。锚点必须匹配当前条件，否则返回 `404 not_found`。`counts` 忽略当前标签选择，按其余条件统计各标签，`all` 统计未归档行。归档只收录人类归属的顶层树，归档计数忽略 `source`。
- `options` 以当前目录范围内的根为基数，包含活跃和归档的 Profile、节点、工作目录及来源数量，供切换筛选。工作目录分组用 `groupBy: "project"`，未指定工作目录的组键为 `project`。插件目录分组用公开注册的 `groupBy: "groups:<pluginId>/<doc>"`。`query --project <path>` 按工作目录筛选。按项目筛选用 `--scope groups:builtin:projects/directory/<项目 ID>`，省略范围可跨项目查询。所需公开目录不可读时返回 `409 conversation_directory_unavailable`。
- 批选时传 `selectionOnly: true` 和 `groupKey`。可配合 `after`、`before`、`limit`、`rowsRevision`，不能同时传 `groupsOnly`、`recentIdle` 或 `anchorRowId`（含 CLI `--current`）。`page.rows` 为空数组，`page.selection` 按卡片顺序保留每个命中位置，返回 `rowId`、`bucket`、`descendantCount` 和可用的 `subtreeRevision`。仅直接命中且没有父会话的根含 `root`，其中有 `id`、`ownedBy`、`status`、`pinned`、`unread`、`tags` 和 `stateChangeSeq`。子会话命中仍占一个位置，批量写入时只取含 `root` 的项。全程使用 `rootsOnly: true` 可排除子命中。
- 同组根会话按状态排列，同状态下置顶优先，再按 `touchedAt`、`createdAt`、`id` 依次降序排列。归档忽略置顶标记。搜索命中的子会话按根会话聚集，同一根下活动中的子会话优先，再按最近交流时间排序。
- 卡片与批选页共用 `startIndex` 和不透明游标。保持 `groupKey` 和筛选条件，将 `page.nextCursor` 传给 `after`，或将 `page.previousCursor` 传给 `before`。游标自动校验全局 `rowsRevision`。读取各组首屏或批量校验时可显式传 `rowsRevision`（CLI `--rows-revision`）。任何组的成员、排序键或 Hub 启动代次变化都会返回 `409 conversation_query_rows_changed`，请重新读取目录和所需页。仅卡片内容变化时可继续翻页。日期分组请传浏览器的 `timeZone`，默认使用 UTC，跨日时重新读取。读取期间 Profile 或插件目录持续变更会返回 `409 conversation_query_catalog_changed`，客户端可重试。
- `coverage.activity` 为 `native`，按 `needs_attention`、`unread_done`、`running`、`idle` 的顺序聚合整棵执行树。`running` 包含静默运行、原生压缩和公开工作台徽标声明的后台活动。`archived` 单独查询。只可标记已完成的结果为已读，执行树已变化且无法标记时返回 `409 conversation_result_not_ready`。`viewedConversationIds` 可传当前打开的会话 ID。`coverage.unavailableDirectories` 列出不可用的目录。
- 首次查询遍历候选并计算分组计数。会话总览查询在预算内复用分组索引，滚动续页只读取当前页涉及的摘要。会话、角色和声明的公开文档发生相关变化时重新计算。`bootId` 与 `seq` 标记返回时的事件水位。

`POST /api/conversations/bulk-delete` 和 `core:conversations.bulk_delete` 每次接受 1 至 1000 个 ID。例如 `{"ids":[12,15],"expectedArchived":true}` 会在各目标的变更锁内检查 `helmx:archived` 标签。已恢复的目标及其子树保留，冲突记入 `failures`（`archive_state_conflict`），其他目标继续处理。条件只检查直接删除的目标，级联清理不检查子会话的标签。`--expected-subtrees <json>` 可以为每个直接目标传入 `{ "id": 12, "revision": "…" }`，其中 `revision` 取自 `conversations query` 的 `subtreeRevision`。子会话集合变化时，该目标返回 `conversation_subtree_changed`。

`--expected-scope <scope>` 使用 `conversations query` 的范围复核根会话归属。范围键格式为 `groups:<plugin>/<doc>/<group>`，`expectedScope` 不接受 `null`。删除时逐个复核目标。`conversations update` 仅在修改标签、置顶、已读、错误状态、模型或思考等级时支持此选项，也可传入含两个范围的 JSON 数组，要求两者同时匹配。归属不匹配时返回 `409 conversation_scope_changed`。

例如，`helmx conversations update 42 --model tier/deep --thinking high --expected-scope groups:builtin:projects/directory/personal` 只在根会话仍属个人空间时设置模型和思考等级。使用 `--model null` 或 `--thinking null` 可按同一条件清除对应覆写。

CLI 去重后按上限顺序分批，每批独立执行。存在单项失败时仍汇总 `deleted` 和 `failures`，退出码为 1。请求中断后停止发送，`--json` 的标准错误输出在 `error.details` 中保留已确认的结果，并列出结果未知的 `unknownIds` 和尚未发送的 `skippedIds`。重试前请先核实状态。

队列操作传 `--require-direct-human` 时，内核只处理用户直接发送的提交。其他来源返回 `409 submission_source_mismatch`。

### 对话提交、中止与搜索

| 命令 | 说明与参数 |
| --- | --- |
| `helmx ask [text]` | 一次性问答（建会话 -> 提交并等待回复；支持与非 TTY stdin 拼接）。标志：`--profile <id>`、`--project <id> [--workspace <id>]`、`--node <nodeId>`、`--title <t>`、`--cwd <dir>`、`--model <m>`、`--tags <csv\|json>`、`--timeout <ms>`、`--delete-on-success`（失败始终保留会话供排查） |
| `helmx send [id] [text]` | 可加 `--request-id <uuid>`。向已有会话发送消息（支持 `human` 与 `helmx` 会话；使用受管 `process` Token 时服务端锁定 `origin: 'agent'`；传入 `--references`/`--references-file` 或 `--attach` 时可省略 `[text]`）。标志：`--current`、`--model <provider/model\|tier/<id>>`（要求会话空闲）、`--thinking <off\|minimal\|low\|medium\|high\|xhigh\|max\|''>`（要求会话空闲）、`--when-busy <steer\|followUp\|reject>`、`--when-pending-ask <supersede\|reject>`、`--meta <json>`、`--attach <id1,id2>`、`--references <json>`、`--references-file <path\|->`（与 `--references` 互斥）、`--wait`（阻塞等待结果并打印答复） |
| `helmx conversations rewrite [id]` | `--current`、`--entry-id <n>`、`--expected-state-seq <n>`、`--text <text>`、`--wait`。在空闲会话中替换本会话直接收到的用户输入并重新执行。版本来自最近读取的 `stateChangeSeq`。进程凭据与智能体操作自身会话返回 `409 self_mutation_forbidden` |
| `helmx abort [id]` | `--current`。中止正在运行中的会话当前轮次（受管进程内对自身调用报 `409 self_mutation_forbidden`） |
| `helmx search <query>` | 会话全文搜索（FTS5，覆盖标题与消息正文）。标志：`--profile <id>`、`--owned-by <human\|helmx>`、`--top-level`、`--conversation <id>` 或 `--conversation-ids '[3,7]'`（互斥，JSON 数组最多 1000 个正整数，自动去重，`[]` 返回空页）、`--tag <tag>`、`--updated-after <ms>`、`--updated-before <ms>`（会话更新时间窗，epoch 毫秒）、`--limit <1-100>`、`--offset <0-10000>`、`--max-per-conversation <1-20>`（默认每个会话 2 条，`--conversation` 默认不限）。`GET /api/search` 的 `conversationIds` 查询参数使用 URL 编码的 JSON 数组。返回 `{ hits, hasMore }`，每条命中含 `conversationId`、`entryId?`、`title?`、`profileId?`、`ownedBy?`、`updatedAt?`、`snippet` 与 `highlights`；人类表格在还有下一页时提示下一次的 `--offset` |
| `helmx omnibox search <query>` | `core:omnibox.search` 用 `q` 传入关键词，`surfaceParams` 传 JSON 字符串。上下文感知联合搜索（`GET /api/omnibox/search`，融合会话全文搜索与活跃 `helmx.search` 插件提供方）。标志：`--surface <conversation\|agent\|assistant\|overview\|screen\|profiles\|models\|skills\|nodes\|plugins>`、`--plugin <id>`、`--screen <id>`、`--profile <id>`、`--entity <id>`、`--surface-params <json>`（纯字符串键值对 JSON 对象，最多 8 键、每键/值上限 128 字符，拒绝原型键）、`--context-only`（仅查当前界面亲和提供方及界面作用域 FTS）、`--limit <1-100>`、`--locale <en\|zh-CN>`、`--conversation <id>`、`--current`（`--conversation` 与 `--current` 互斥） |
| `helmx omnibox suggest` | `core:omnibox.suggest` 要求传入 `surface`，获取当前界面的 Omnibox 空态上下文推荐（`GET /api/omnibox/suggest`，仅调用匹配当前界面亲和度且实现 `suggest()` 的激活插件）。必填：`--surface <conversation\|agent\|assistant\|overview\|screen\|profiles\|models\|skills\|nodes\|plugins>`；可选：`--plugin <id>`、`--screen <id>`、`--profile <id>`、`--entity <id>`、`--surface-params <json>`、`--limit <1-100>`、`--locale <en\|zh-CN>`、`--conversation <id>`、`--current`（`--conversation` 与 `--current` 互斥） |

### 创建和发送时丢失响应

`helmx conversations create` 和 `helmx send` 各自支持 `--request-id`。HTTP 请求体和 `core:conversations.create`、`core:conversations.send` 用可选字段 `requestId`。客户端在调用前生成并保存 UUID，创建和发送各用一个。省略时每次调用都会独立执行。发送时加 `--verify-only`（HTTP 和 Action 为 `verifyOnly: true`），可用原请求 ID 和原始参数只查回执。未登记过的键返回 `404 request_id_missing`，已登记且无法核实的键返回 `409 request_id_uncertain`。两种情况都不会提交新消息。

响应丢失或等待中断后，向同一个 Hub 重放原请求。创建指纹包含 `scope` 与 `workspaceId`。发送时保留目标会话、来源、文本、附件 ID、引用、`meta`、模型和 `expectedStateSeq` 等原参数。创建返回当时的摘要，发送返回原 `submissionId` 或 `handled`。可增减 `--wait` 以等待同一份答复。要读最新状态，请用 `helmx conversations get <id> --view summary`。

- 同一操作复用键却改变载荷或人类／智能体来源，会收到 `409 request_id_conflict`。会话已删除时，原请求返回 `404`。
- `409 request_id_uncertain` 表示服务端已保留该键，但无法确认结果。先核对会话和消息记录，禁止自动换键重发。已收到明确拒绝时，核实未执行并修正原因后，用新键发起新请求。
- 首发时用 `--meta '{"builtin:projects":{"scopeId":"personal"}}'` 校验草稿预期的项目（示例为个人空间）。会话已移动时，过期草稿被拒绝。成功请求重放不重复创建、发送或改变归属。

### 审批（Asks）

| 命令 | 说明与参数 |
| --- | --- |
| `helmx asks list` | `--conversation <id>`、`--current`（与 `--conversation` 互斥）、`--status <pending\|answered\|cancelled\|superseded>` |
| `helmx asks answer <id>` | `--answers <json>` 传原生 JSON 对象。请求含 `decisions` 时，通过 `--decision <value>` 选择稳定值。`--expected-state-seq <n>` 可选。支持人工及跨会话 Agent / `process` Token 答复。答复自身会话会收到 `409 self_mutation_forbidden`。CAS 导致卡片结算为 `superseded` 时，命令以 `ask_state_conflict` 失败退出 |
| `helmx asks cancel <id>` | 取消挂起的交互式提问（支持人工及跨会话 Agent / `process` Token 调用） |

---

## 四、Profile 与插件管理

### Profile 管理

| 命令 | 说明与参数 |
| --- | --- |
| `helmx profiles list` | 列出所有 Profile 摘要 |
| `helmx profiles get <id>` | 查看单个 Profile 完整配置及系统提示词 |
| `helmx profiles read-resource <id> <resourceId>` | 读取角色文件或插件引用。`--conversation <id>` 与 `--current` 互斥，会话外读取引用时需指定会话。`--offset <行号>` 从 1 开始，`--limit <1–500>` 默认 200。`--json` 返回 `content`、`totalLines`、`truncated` 和可选的 `nextOffset`、`readMoreHint` |
| `helmx profiles create [id]` | `--name <n>`、`--model <m>`、`--thinking <level>`、`--tags <csv\|json>`、`--system <text>`、`--system-file <path>`、`--skills <jsonArray>`、`--all-skills`（与 `--skills` 互斥）、`--starters <jsonArray>`（最多 20 条）、`--resources <jsonArray>`（最多 64 个[文件或引用](../guides/profiles-skills-memory.md#profile-resources)）、`--restrict-to-cwd`、`--input <json>` |
| `helmx profiles update <id>` | 同 `create` 全部语义参数。使用语义参数时先 GET 再合并，`--resources` 替换整组资源，`--resources '[]'` 清空，`--restrict-to-cwd=false` 关闭目录限制。单传 `--input` 执行全量替换 |
| `helmx profiles delete <id>` | 删除 Profile（受管或在用 Profile 受服务端保护） |
| `helmx preferences ui` | 读取或更新服务端持久化的侧栏视图偏好（`GET/PUT /api/preferences/ui`）。选项式编辑会核对原设置，`--input` 可用 `expected` 传入上一次完整快照，冲突返回 `409 ui_preferences_conflict`。支持 `--input <json>`、`--pin <pluginId/screenId>`（可重复）、`--unpin <pluginId/screenId>`（可重复）、`--order <a,b,...>`（空串清空自定义排序）、`--reset`（恢复插件默认） |

### 插件与动作管理

| 命令 | 说明与参数 |
| --- | --- |
| `helmx plugins list` | 列出全部内置及外部插件、启用状态与渠道信息 |
| `helmx plugins config-catalog` | 查看所有声明了 `configSchema` 的插件配置 Schema（自动剥离机密值） |
| `helmx plugins manifest <id>` | 查看插件声明的只读扩展契约清单（tools / actions / docs / hooks / ui） |
| `helmx plugins doc <pluginId> <name>` | 读取公开插件文档；传 `--conversation <id>` 或 `--current` 读会话级文档；传 `--watch`（需配合 `--conversation` 或 `--current`）订阅 SSE 实时文档变更流 |
| `helmx plugins group-memberships <pluginId> <directory> --conversation-ids '[12,18]'` | 批读已声明逐会话归属的目录，每批最多 100 个 ID。可用 `--current` 代替 ID 列表。`missing` 表示会话不存在，`child` 表示子会话，查项目时取根会话的归属。 |
| `helmx plugins client <id>` | 下载已编译的插件前端模块。支持 `--module <path>`（默认 `client.tsx`）、`--chunk <file>`、`--output <path>`（加 `--json` 时仍会写盘并打印 `{ pluginId, module, contentHash, bytes, outputPath? }` 元数据） |
| `helmx plugins config <id>` | 不传写标志为只读；写配置支持 `--input <json>`、`--set <k=v>`（可重复，自动解析合法 JSON 布尔与数值）、`--unset <k>`（可重复，传 `null` 恢复默认值；`--set` 与 `--unset` 禁指同一键） |
| `helmx plugins enable <id>` | 启用已注册插件 |
| `helmx plugins disable <id>` | 系统必需的 `builtin:projects` 禁止停用或卸载。其他插件可用 `--force`（跳过持久资源占用 `409 plugin_in_use` 告警；**运行中 `liveTasks` 触发的 `409 plugin_has_live_tasks` 始终不可强制跳过**） |
| `helmx plugins reload <id>` | 对外部插件先执行 doctor 预检后再原地热重载（保留启用状态） |
| `helmx plugins rescan` | 增量扫描外部插件目录，将新发现插件注册为默认禁用状态 |
| `helmx plugins doctor [<id>\|<dir>]` | `--id <id>`、`--path <dir>`（互斥）。对外部插件源码执行静态 dry-run 加载、注册与前端编译体检 |
| `helmx plugins init [name]` | **本地离线命令**：生成外部插件脚手架（默认目录 `<dataDir>/installed-plugins`）。参数：`--name <name>`、`--dir <parentDir>`、`--template <minimal\|full\|app>`（默认 `full`；`app` 含独立 `Screen` 与侧边栏入口）、`--force` |
| `helmx plugins types [dir]` | **本地离线命令**：传 `--dir <dir>` 或位置参数 `[dir]`，写入/刷新 `.helmx/types/` 下的 SDK 类型声明（`@helmx/protocol` / `browser` / `@helmx/ui` / `@helmx/plugin-client`）而不改写用户现有 `tsconfig.json` |
| `helmx plugins build [dir]` | **本地离线命令**：默认将插件前端源码预编译至静态 `dist-client/`（支持 `--dir <dir>`、`--out <outDir>`、`--module <relPath>` 可重复）；传 `--bundle <outDir>`（与 `--out`、`--module` 互斥）时打包免依赖独立单产物（`plugin.json` + 单文件 `index.mjs` + 无 `.gz` 纯文本 `dist-client/`）并强制通过 4 阶段 `doctor` 校验 |
| `helmx plugins install <source>` | `core:plugins.install` 接收 `{ source, enable? }`。Hub 解析 `npm:` / `git:` / HTTPS Git URL / 本地路径。首次安装默认禁用，CLI 用 `--enable` 请求启用。检查返回的 `enableError` 判断启用是否失败 |
| `helmx plugins update [<id>\|--all]` | `core:plugins.update` 每次接收一个 `{ id, source? }`。CLI 用 `--all` 顺序更新全部托管外部插件，用 `--source <source>` 切换单个插件的安装源并保留插件数据 |
| `helmx plugins remove <id>` | `core:plugins.remove` 接收 `{ id }`，卸载受管外部插件并删除 Hub 安装目录。CLI 在非 TTY 环境下要求 `--yes` 或 `--json` |
| `helmx actions list` | 查看全部插件动作及其自动映射的 CLI 命令路径 |

---

## 五、产物与技能

| 命令 | 说明与参数 |
| --- | --- |
| `helmx artifacts list [id]` | `--current`。列出指定会话下的产物元数据 |
| `helmx artifacts put <filePath> [id]` | `--current`、`--name <name>`、`--mime-type <mime>`、`--expected-scope <scope>`。相对路径按 CLI 当前工作目录解析。可指定单个范围 `groups:<plugin>/<doc>/<group>`。写入前或登记前归属不匹配时，服务端返回 `409 conversation_scope_changed` 并清理本次上传的文件。 |
| `helmx artifacts get <id>` | `--output <path>`。下载产物文本内容，或写入本地文件（二进制产物必须传 `--output`） |
| `helmx skills list` | 无作用域标志时读取 Hub 全局技能目录；传 `--current`（读取当前会话 `nodeId` 与绑定 `cwd`）或 `--node <nodeId> [--cwd <dir>]` 查看目标节点及项目 `.helmx/skills`、`.agents/skills`，Git 工作区内包含父目录技能。同名时依次选择托管、项目、执行节点和 Hub 全局技能（`--current` 与 `--node`/`--cwd` 互斥，`--cwd` 须配 `--node`）；两种模式均支持 `--q <keywords>` 关键词过滤（大小写不敏感、分词 AND，匹配 `id`、名称、描述、来源与托管插件） |
| `helmx skills read <id>` | `--path <rel>`（读取技能包内指定相对文件，默认 `SKILL.md`）、`--current`、`--node <nodeId>`、`--cwd <dir>` |
| `helmx skills save <id>` | `--skill-md <text>` / `--skill-md-file <path>`（二选一）、`--references <json>`、`--reference-file <rel=localPath>`（可重复）、`--input <json>`。原子写入 Hub 自定义技能 `<dataDir>/skills/<id>`（禁止伪造或覆盖 `managedByPlugin` 托管技能） |
| `helmx skills delete <id>` | 删除 Hub 自定义技能 `<dataDir>/skills/<id>`（托管技能、共享技能与项目技能为只读） |

---

## 六、模型、网关、凭据与原始 HTTP

| 命令 | 说明与参数 |
| --- | --- |
| `helmx models list` | 列出模型目录，显示名与 ID 不同时附带 `label`。`--q <keywords>` 按 `label`、`provider`、`modelId` 或 `provider/modelId` 过滤（`thinkingLevels` 同步只保留命中模型） |
| `helmx models override-counts` | 统计未归档会话的持久模型覆写数和运行期模型覆写数。用 `--profile <id>` 限定角色 |
| `helmx models default` | 无写标志为读取当前全局默认配置；写入支持 `--set <provider/model\|''>`、`--thinking <level\|''>`、`--model-thinking <provider/model=level>`、`--compaction <provider/model\|''>`、`--compaction-thinking <level\|''>`（传空字符串清空对应覆写） |
| `helmx models providers` | 列出模型网关 Provider 摘要（认证方式、是否动态目录） |
| `helmx models refresh` | `--provider <id>`、`--providers <csv\|json>`（二者互斥）、`--force`（跳过缓存 TTL） |
| `helmx models test <provider>` | 对已配置供应商执行只读测连（核验目录可达性、认证状态与模型可用性，不触发付费推理或改写配置） |
| `helmx models filter` | 不传写标志列出禁用模型；传入 `--provider <id>` 配合可重复 `--disable <modelId>` 替换禁用列表，或传 `--clear`（配 `--provider` 清空该网关，省略 `--provider` 清空全部） |
| `helmx providers list` | `core:providers.list` 读取已配置的自定义网关列表（不包含密钥） |
| `helmx providers set` | CLI 用 `--input <jsonArray>`，`core:providers.set` 接收 `{ providers: [...] }`。完整替换自定义网关列表并重载模型，严禁含明文密钥 |
| `helmx credentials list` | 查看服务端加密凭据 ID 列表（不暴露明文；`credentials.*` 维持 `action: false` 不进入 LLM 工具上下文，CLI 正常可用） |
| `helmx credentials set <id>` | 只写。省略 `--value` 时从终端掩码输入或标准输入读取。会话内可用隐私插件已授权的原值引用作为双引号包裹的 `--value` 参数。未解析的占位符不能覆盖原凭据 |
| `helmx credentials delete <id>` | 删除指定服务端凭据（支持人类与 `process` Token 调用） |
| `helmx api <method> <path>` | 原始 HTTP 逃生舱：`method` 支持 `GET\|POST\|PUT\|PATCH\|DELETE`，支持 `--input <json>` 与可重复 `--field <k=v>`（`GET` 禁传请求体） |

全局压缩模型留空时使用当前会话模型。指定的压缩模型额度耗尽或遭遇上游故障时，Helmx 可在同一已配置供应商内尝试一次当前会话模型。短期限流沿用请求退避。实际使用的备用模型及结果记录在 `models.compaction` 诊断中。

自动压缩使用 Pi 的默认触发阈值。以 500,000 Token 窗口为例，估算用量超过 450,848 时触发后台压缩，超过 483,616 时触发阻塞压缩。供应商按模型输出上限与请求上下文决定摘要输出预算。

---

## 七、节点与跨节点执行

### Hub 侧节点管理（`helmx nodes`）

| 命令 | 说明与参数 |
| --- | --- |
| `helmx nodes list` | 列出全部受管节点、在线状态、版本、系统及 CPU/内存/磁盘健康指标 |
| `helmx nodes endpoints` | 列出 Hub 监听地址及可接入节点注册地址列表 |
| `helmx nodes dirs <nodeId>` | `[--path <dir>] [--include-files]`。列出计算节点指定目录下的一级子目录（传 `--include-files` 一并列出常规文件；省略 `--path` 默认列出节点家目录；同时作为 `core:nodes.dirs` 对无 `restrictToCwd` 限制的智能体开放跨节点浏览平权，显式开启 `restrictToCwd` 时严格限制在会话节点与 `cwd` 内） |
| `helmx nodes issue <nodeId>` | `[--hub <hubUrl>]`。签发一次性节点 JOIN Token 并输出接入命令指引 |
| `helmx nodes remove <nodeId>` | 移除已注册远端节点并立即断开连接 |
| `helmx nodes upgrade [<nodeId>]` | 支持 `--current`（读 `HELMX_NODE_ID`）、`--check`（只读查询可用升级，与 `--version`/`--force` 互斥）、`--version <semver>`、`--registry <url>`、`--force` |
| `helmx nodes retry-upgrade <nodeId>` | 立即重试 Hub 托管的节点自动版本跟随升级 |
| `helmx nodes forward [<nodeId>] <[listenHost:]listenPort> <[targetHost:]targetPort>` | `--current`。在前台建立从 Hub 宿主机到目标节点的 TCP 端口转发（监听关闭或 Ctrl+C 时自动清理） |
| `helmx nodes forwards` | 列出当前活跃的前台端口转发会话 |
| `helmx nodes forward-inspect <forwardId>` | 查看指定 `fwd-<uuid>` 转发会话详情与连接数 |
| `helmx nodes forward-stop <forwardId>` | 停止活跃的 TCP 端口转发会话 |

### 跨节点命令执行（`helmx env exec`）

```bash
helmx env exec --node gpu-1 --cwd /srv/project --timeout 300000 --stream -- pnpm test
```

- `--node <id>`：目标计算节点 ID（默认跟随当前会话节点或 `'local'`）。
- `--cwd <dir>`：目标节点工作目录绝对路径。
- `--timeout <ms>`：命令执行超时毫秒数，正整数，**默认 `120_000` ms（2 分钟），上限 `1_800_000` ms（30 分钟）**。
- `--stream`：按 NDJSON / 实时 stdout & stderr 流式输出并在终帧返回进程真实退出码。
- `--current`：绑定 `HELMX_CONVERSATION_ID` 上下文解析节点与目录。

---

## 八、动态插件命令（`GET /api/actions`）

除上述核心命令外，任何**已启用**且未标注 `visibility: 'ui' | 'internal'` 或 `cli.hidden: true` 的插件 `ctx.action`，均会在调用非静态核心命令时动态拉取 `/api/actions` 并映射为 `helmx <组> <子命令>`。所有顶层 `inputSchema.properties` 自动转换为 `--kebab-case` 标志，也可使用通用参数 `--input '<json>'` 与 `--current`。单个坏清单触发边界校验失败时仅隔离自身输出警告，不影响核心与其余插件命令。

### Action 契约 v1

`helmx actions list --json` 返回当前身份可见的目录。`contract` 含 `pluginId`、`actionId`、`version` 和 `fingerprint`。`stable: true` 表示调用时必须绑定契约。动态 CLI 在同一客户端上发现并调用动作，按所选清单重新计算指纹，给已公布契约的动作发送版本和指纹。契约校验失败时命令退出，`--json` 在 stderr 保留错误码，不会去掉请求头重试。

v1 适用于 `POST /api/actions/:pluginId/:actionId`，包括通过该路径调用的 `core:*`。专用 Core HTTP 路由、静态 CLI 和 `CoreRpcClient.call` 尚未声明稳定契约。专用 Core 操作收到 Action 契约头会拒绝请求。需要绑定时，请使用目录中提供的通用 Action 入口。

- 直接使用 HTTP 时，先用 `@helmx/protocol/browser` 导出的 `ACTION_CATALOG_HEADERS` 请求 `GET /api/actions`，核对响应中同名的两个头。该引导契约固定为版本 `1`、指纹 `c4a614f705e6babfbc2d1745f15979dacdb22be82fb08dbf9edd5b1a69229dd6`。
- 调用时用目标动作的 `contract` 设置 `X-Helmx-Action-Version` 和 `X-Helmx-Action-Fingerprint`。动作版本为目录声明的正安全整数，独立于目录版本。指纹为 64 位小写十六进制字符串。JSON、multipart 和 `?intent=query` 都使用这两个头。开发期未标为稳定的动作仍可省略两个头。
- 只传一个头、重复传头或格式错误返回 `400 validation_error`。稳定动作缺少绑定返回 `409 contract_required`。版本或指纹不匹配返回 `409 contract_mismatch`。受限进程转调白名单外的动作返回 `403 process_token_action_forbidden`。

SDK 用 `listActions()` 核对引导契约，在客户端实例中固定目录公布的契约。后续刷新不能覆盖已有指纹。已有独立保存的 `ActionPin` 时，可在 `invokeAction` 第五个参数传 `{ expectedContract: pin }`。以下示例使用同一个实例发现并调用动作。

```ts
const rpc = createCoreRpcClient({ baseUrl, getToken })
const actions = await rpc.listActions()
const target = actions.find(a => a.pluginId === 'core:nodes' && a.id === 'list')
if (!target?.contract) throw new Error('core:nodes.list 未公布契约')
const nodes = await rpc.invokeAction(target.pluginId, target.id, {})
```

### 动态命令参数

`--current` 把 `HELMX_CONVERSATION_ID` 作为调用上下文传给 Hub。声明 `cli.currentConversation: true` 的动作还会把该值填入 `input.conversationId`，此时不能再显式传 `conversationId`。

插件可通过 `cli.summaryFields` 声明普通终端展示的字段路径。路径按点分隔，遇到数组逐项投影。`--json` 保留完整结果。

当输出 schema 声明 `files` 为路径到字符串的映射且输入没有同名标志时，CLI 提供 `--write-files <dir>`。默认只打印响应。显式指定目录后，CLI 预检路径和文件内容，逐文件原子替换，保留目录中的其他文件。JSON 摘要包含 `outDir`、`files` 路径列表、`fileCount`、`totalBytes` 和动作返回的其他字段。`--write-files` 与 `--result-only` 互斥。

| 插件 | 动态 CLI 命令（与对应标志说明） |
| --- | --- |
| `builtin:skill-kits` | `skill-kits status` 与 `skill-kits record <id> [--remove]` 可选 `--current`、`--conversation-id <n>` 或 `--node-id <id> [--cwd <dir>]`。`skill-kits export --skill-id <id> [--include-referenced-skills] [--write-files <dir>]` 导出脱敏文件树。`record`、`export` 使用 `--profiles`、`--templates`、`--plugins` 传 JSON 数组。详见[套件示例](../plugins/skill-kits.md) |
| `builtin:workflow` | `workflows list` · `workflows get <name>` · `workflows save [name] --script/--overwrite` · `workflows delete <name>` · `workflows presets` · `workflows preset-save --name <str> [--id <id>] [--workflow-name <name>] [--node-id <id>] [--cwd <dir>] [--profile-id <id>] [--args <json> \| --args-file <path\|->] [--date-rules <json>] [--notify always\|auto\|never] [--confirm-before-run] [--overwrite] [--from-run-id <runId>]` · `workflows preset-delete <id>` · `workflows runs [--conversation-id <n> \| --standalone] [--saved-name <s>] [--preset-id <id>] [--trigger-kind cron\|webhook] [--trigger-id <id>] [--status <s>] [--q <keywords>] [--limit <n>] [--offset <n> \| --before <cursor>] [--order display]` · `workflows task-page [--current \| --conversation-id <n>] [--before <cursor>] [--focus-run-id <id>]` · `workflows child-links [--current \| --conversation-id <n>] --pairs <json>` · `workflows inspect <runId>` · `workflows abort <runId>` · `workflows run [file\|name] [--preset <id>] [--rerun-from-run-id <id>] [--node-id <id>] [--cwd <dir>] [--profile-id <id>] [--current \| --conversation-id <n>] [--wait] [--result-only] [--args <json> \| --args-file <path\|->] [--date-rules <json>] [--notify always\|auto\|never] [--label <str>] [--resume-from-run-id <id>] [--reference <name>]` · `workflows steer <runId> --text <str>` · `workflows switch-model <runId> --model <ref> [--effort <level>] [--restart] [--node-id <id>]` · `workflows resume-failed [--current \| --conversation-id <n> \| --standalone \| --all]` · `workflows mark-read [<runId> \| --all]` |
| `builtin:worktree` | `worktrees attach [--current]`（当前会话原地取得受管工作树并切换执行目录） · `worktrees detach [--current] [--cleanup] [--delete-branch] [--merged-into <b>] [--force] [--allow-unverified-usage]`（恢复原目录并解绑，可选按 cleanup 门禁清理） · `worktrees list` · `worktrees inspect <worktreeId> [--scope all\|committed\|uncommitted] [--commit <sha>]` · `worktrees file <worktreeId> --file-path <p> [--old-path <p>] [--scope ...] [--commit <sha>] [--context-lines <0-20>]` · `worktrees cleanup [--worktree-id <id> \| --conversation-id <n> \| --path <p>] [--node-id <n>] [--delete-branch] [--merged-into <b>] [--force] [--allow-unverified-usage] [--current]` |
| `builtin:changes` | `changes inspect [--conversation-id <n>] [--scope working\|unpushed\|commit\|since] [--commit <sha>] [--base-commit <sha>] [--current]` · `changes file --file-path <p> [--old-path <p>] [--scope ...] [--commit <sha>] [--base-commit <sha>] [--context-lines <0-20>] [--current]` |
| `builtin:swarm` | `swarm list-groups` · `swarm create-group` · `swarm update-group` · `swarm dispatch-worker` · `swarm board-post` · `swarm board-read`（消息和引用） · `swarm board-status`（状态、告警与游标） · `swarm abort-worker` · `swarm switch-model [--restart]` · `swarm inspect-worker` · `swarm archive-worker` · `swarm close-group` |
| `builtin:acp` | `acp list` · `acp probe [--id <id>] [--node-id <id>] [--cwd <dir>] [--command <cmd>] [--args <json>] [--env <json>] [--secret-env <json>]` · `acp save --id <id> --name <name> --command <cmd> --selected-models <json> [--enabled[=false]] [--default-node-id <id>] [--default-cwd <dir>] [--args <json>] [--env <json>] [--secret-env <json>] [--approval-mode <auto\|ask>] [--idle-timeout-sec <n>] [--max-concurrent-sessions <n>] [--default-model-id <id>] [--default-thinking-level <l>]` · `acp remove --id <id>` · `acp park [--agent-id <id>] [--node-id <id>]` |
| `builtin:triggers` | `cron list` · `cron create` · `cron update [--expected-rev <rev>]` · `cron delete` · `cron trigger` · `webhook list` · `webhook create` · `webhook update [--expected-rev <rev>]` · `webhook delete`。创建或更新时可用 `--workflow-preset-id <id> --notify inherit\|auto\|always\|never` 绑定工作流。Webhook 可用 `--pass-payload` 传入签名 JSON。详见[触发器手册](../plugins/triggers.md) |
| `builtin:tiers` | `tiers list` · `tiers set --id <id> --model <ref> [--thinking-level <l>]` · `tiers remove --id <id> [--force]` · `tiers save-template --id <id> --name <name>` · `tiers apply-template --id <id> [--force]` · `tiers delete-template --id <id>` |
| `builtin:collaboration` | `collaboration send` · `messages` · `relations` · `retry` · `withdraw` · `stop_waiting` · `handoff_candidates` · `handoff` · `takeover` · `publish_reply` · `wait` · `waits` · `wait_cancel` · `effect` · `effects` · `effect_cancel` · `effect_check` · `suggest_discussion` · `activity` · `artifacts` · `consult` · `consult_status` · `consult_cancel` · `brief_assistant` · `topics` · `bring_back` · `discussion_source`。参见[会话协作示例](../plugins/collaboration.md#cli-示例) |
| `builtin:projects` | `projects create --name <name>` · `list` · `get` · `update` · `archive` · `restore` · `delete` · `current` · `move_candidates --project-id <id> [--q <词>]` · `move --conversation-id <n> --from-project-id <id> --project-id <id>` · `activity` · `conversations` · `search` · `read_resource`（笔记库和目录可传 `--query` 检索或 `--path` 读取）· `file_conversation` · `artifacts`（可传 `--q`、`--limit`、`--offset`）。项目内的委托和回报使用 `collaboration` 命令。参见[项目操作示例](../plugins/projects.md#cli-示例) |
| `builtin:memory` | 项目记忆使用 `--project-id <id>`，也可以通过 `--current --scope project` 选择当前项目。`dream_configure` 使用 `--project-id <id> --enabled <true\|false>` 切换项目自动整理。`memory get [--profile-id <id> \| --current] [--topic <slug>]` · `memory set [--topic <slug>] [--description <str>] --text <str> [--mode append\|replace]` · `memory delete --topic <slug>` · `memory search --query <str> [--profile-id <id> \| --current] [--all-profiles] [--limit <1-200>]` · `memory configure --enabled <bool> [--text <str>]` · `memory dream [--profile-id <id> \| --current]` · `memory dream_status` · `memory dream_configure [--enabled <bool>] [--hour <0-23>] [--timezone <iana>]` |
| `builtin:port-forward` | `port-forward list` · `port-forward create --node-id <id> --listen-port <p> --target-port <p>` · `port-forward update --id <id>` · `port-forward delete --id <id>` · `port-forward start --id <id>` · `port-forward stop --id <id>` · `port-forward stop-all` · `port-forward pause-runtime` |
| `builtin:terminal` | `terminal list [--node-id <id>] [--conversation-id <n>]` · `terminal mark-read [--id <id>] [--all]` · `terminal probe --node-id <id> [--refresh]`（按目标节点平台探测后端：POSIX `tmux >= 3.0` / 原生 Windows `psmux >= 3.4.1` 或白名单 `3.4.0` 构建；返回 `backend`/`status`/`version`/`buildCommit`/`defaultShell`/`managedBinDir`/`installHint`） · `terminal create --node-id <id> --cwd <dir> [--preset-id <id>] [--model <id>] [--title <str>] [--command <cmd>] [--args <json>] [--env <json>] [--cols <n>] [--rows <n>] [--request-id <id>] [--conversation-id <n>]` · `terminal duplicate --id <id> [--title <str>] [--cols <n>] [--rows <n>] [--request-id <id>]` · `terminal workspaces [--node-id <id>] [--limit <n>]` · `terminal read --id <id> [--lines <n>] [--ansi] [--offset <n>] [--grep <str>] [--case-sensitive] [--context-lines <n>]` · `terminal send --id <id> [--text <str>] [--enter] [--keys <json>] [--bracketed-paste <auto\|true\|false>] [--enter-delay-ms <n>] [--steps <json>] [--request-id <id>] [--expected-generation <n>]` · `terminal wait --id <id> [--targets <json>] [--timeout-ms <n>] [--include-tail-lines <n>] [--match-text <str>] [--match-case-sensitive]` · `terminal restart --id <id> [--expected-generation <n>]` · `terminal rename --id <id> --title <str>` · `terminal clear --id <id>` · `terminal close --id <id>` · `terminal prune-exited [--node-id <id>] [--only-clean]` · `terminal presets` · `terminal preset-save --id <id> --name <name> [--icon <name>] [--command <cmd>] [--args <json>] [--env <json>] [--probe-binary <name>] [--status-strategy <shell\|agent-hook\|agent-heuristic>] [--blocked-patterns <json>] [--model-flag <flag>] [--default-model <id>] [--models <json>]` · `terminal preset-delete --id <id>` · `terminal preset-models --preset-id <id> [--node-id <id>] [--refresh]` · `terminal workspace-files --id <id> [--query <q>] [--limit <n>]` · `terminal complete [--query <q>] [--limit <n>] [--node-id <id>] [--conversation-id <n>]` |
| `builtin:steps` | `steps get [--conversation-id <n> \| --current]` · `steps clear [--conversation-id <n> \| --current]` |
| `builtin:plan` | `plan get` · `plan toggle` · `plan set_mode --mode <normal\|planning>` · `plan update_draft --title <t> --markdown <md>` · `plan handoff_draft [--profile-id <id>] [--goal <text>] [--args <str>] [--conversation-id <n> \| --current]` · `plan handoff [--profile-id <id>] [--goal <text>] [--args <str>] [--draft <text> \| --draft-file <path\|->] [--title <t>] [--expected-scope <json>] [--expected-node-id <id> --expected-cwd <dir>] [--conversation-id <n> \| --current] [--model <ref>] [--thinking-level <level>]` |
| `builtin:follow-up` | 通过 `plugins config builtin:follow-up --set enabled=true --set model=<ref>` 开启回复预测。会话页按需预测用户下一条消息。 |
| `builtin:title` | `title generate [--conversation-id <n> \| --current]` |
| `builtin:btw` | `btw ask <question> [--conversation-id <n> \| --current] [--profile-id <id>] [--model <m>] [--timeout-ms <n>] [--wait=false] [--keep-open]` · `btw turns [--conversation-id <n> \| --current]` · `btw join [--conversation-id <n> \| --current] [--note <text>] [--turn-ids <json>] [--dismiss]` · `btw stop [--conversation-id <n> \| --current]` · `btw keep [--conversation-id <n> \| --current]` · `btw dismiss [--conversation-id <n> \| --current]` |
| `builtin:mentions` | `mentions list_mentionable [--query <q>] [--conversation-id <n> \| --profile-id <id> \| --current]` · `mentions list_workspace_files [--query <q>] [--conversation-id <n> \| --current]` |
| `builtin:magpie` | `magpie status` · `magpie refresh [--only-if-changed]` · `magpie quota [--model <m>]` |
| `builtin:privacy`（按需启用） | `privacy get` · `privacy save --config <json> --revision <revision>` · `privacy preview --text <text> [--config <json>]` · `privacy history [--conversation-id <n> \| --current]` |
| `builtin:notes` | `notes vaults` · `notes add-vault <path> [--node-id <nodeId>] [--id <id>] [--label <label>]` · `notes update-vault <id> --label <label>` · `notes remove-vault <id>` · `notes index [--vault <id>] [--folder <dir>]` · `notes search <query> [--vault <id>] [--folder <dir>] [--limit <n>] [--offset <n>]` · `notes read <path> [--vault <id>] [--offset <n>] [--limit <n>] [--editable]` · `notes read-text <path> [--vault <id>] [--offset <n>] [--limit <n>] [--editable]` · `notes grep <path> [query] [--vault <id>] [--queries <json>] [--ignore-case] [--context-lines <n>] [--max-matches <n>]` · `notes edit <path> [--vault <id>] [--revision <rev>] [--start <line>] [--end <line>] [--before <line>] [--after <line>] [--text <text>] [--old-text <text>] [--new-text <text>] [--edits <json>] [--append <text>] [--expected-sha256 <sha>]` · `notes create [--vault <id>] [--folder <dir>] [--title <title>] [--content <md>]` · `notes import [sourcePath] [--artifact-id <id>] [--conversation-id <id>] [--node-id <id>] [--vault <id>] [--folder <dir>] [--title <title>]` · `notes save <path> --content <md> [--vault <id>] [--expected-sha256 <sha>]` · `notes rename <path> [--title <title>] [--new-path <relPath>] [--vault <id>]` · `notes delete <path> [--vault <id>] [--delete-orphan-assets] [--exclude-assets <json>]` · `notes create-folder <path> [--vault <id>]` · `notes rename-folder <path> --new-path <newPath> [--vault <id>]` · `notes delete-folder <path> [--vault <id>] [--recursive] [--delete-orphan-assets]` · `notes capture [--conversation-id <id> \| --current] [--vault <id>] [--hint <text>] [--model <ref>]` · `notes history <path> [--vault <id>] [--limit <n>]` · `notes revision <path> --rev <sha> [--vault <id>]` · `notes init-git [--vault <id>]` · `notes assets [--vault <id>] [--note-path <path>] [--include-references]` · `notes import-asset <sourcePath> [--vault <id>] [--filename <name>] [--note-path <path>]` · `notes delete-asset <path> [--vault <id>] [--force]` · `notes complete_notes [--query <q>] [--limit <n>]` |
| `builtin:context-receipt` | `context-receipt get [--conversation-id <n> \| --current]` · `context-receipt history [--conversation-id <n> \| --current] [--limit <1-10>]` |
| `builtin:openui` | `openui validate <code> --json` 校验 OpenUI Lang 源码，默认按当前动作目录检查。`--check-actions false` 只跳过普通动作目录核对。`openui present` 始终检查目录 |
| `builtin:visual` | `visual validate <code> --language svg --json` 校验 SVG，`--language visual` 校验 HTML 片段。`visual present` 检查并返回交付结果 |

> 提示：任意动态命令的完整选项列表与必填校验可通过 `helmx <组> <子命令> --help`（需 Hub 在线）实时查看。

---

## 九、独立节点守护进程：`helmx-node`

`helmx-node`（`@helmx/node`）运行在计算节点主机上，使用 `<dataDir>/node.json`（权限 `0600`，保存 JOIN Token 与 Hub URL）及 `<dataDir>/node.pid`（记录 `pid + instanceId + endpoint`）。

### Release 模式委托与启动器故障隔离

- **全命令动态委托（`release` 安装模式）**：除源码检出模式（`source`）及已注入 `HELMX_NODE_INSTANCE_ID` + `HELMX_NODE_CONTROL_ENDPOINT` 的受控子进程外，`runNodeCliEntry` 会优先读取 `<dataDir>/current.json` 中活跃版本的 `entryPath`，通过进程内动态 `import()` **把全部 CLI 命令直接委托给当前已升级的活跃版本执行**（同时仅在内存传递 `launcherEntry` 与 `launcherVersion`）。
- **启动器自留故障隔离（`classifyFaultIsolation`）**：若 `current.json` 损坏或其指向的 `entryPath` 在磁盘上缺失，以下启动器自留命令仍由全局启动器兜底运行以便排查和止损，其余命令一律以 `corrupt_release` 报错退出：
  - `--help` / `-h`：输出可用提示并展示启动器帮助
  - `doctor`：直接由启动器执行只读体检
  - `stop`、`service status`、`service uninstall`：向 stderr 打印 `warn [corrupt_release]` 警告后由启动器本地接管执行停机、查状态或卸载服务。

### `helmx-node` 命令参考

全局环境：`HELMX_DATA_DIR`（默认 `~/.helmx`）、`HELMX_HUB_URL`；所有命令均支持 `--data-dir <dir>`、`--json`、`--help` / `-h`。

| 命令 | 支持参数与行为说明 |
| --- | --- |
| `helmx-node prepare <nodeId>` | `--hub <url>`，可选 `--data-dir <dir>`。在设备上准备身份，输出 `core:nodes.issue` 所需的 `nodeId` 和 `tokenDigest`。登记后用 `helmx-node start -d` 启动，详见[节点接入](../getting-started/installation.md#接入远端节点) |
| `helmx-node connect <hubUrl>` | `--token <token>`（必填 JOIN Token `nodeId:secret`）、`--hub <url>`、`--once`（完成首轮注册探测后退出）、`--data-dir <dir>`、`--json`。绑定身份并在前台运行节点 |
| `helmx-node start` | `[-d \| --daemon]`（后台脱离启动，通过 Node stdio IPC `helmx-node.ready` 等待就绪并写 `node.pid`，Token 绝不进 argv）、`[--token <token>]`、`[--hub <url>]`、`--data-dir <dir>`、`--json`。不加 `-d` 时作为稳定前台启动器（供 `systemd` / `launchd` 主进程追踪升级交接，收到 SIGTERM/SIGINT 后转发控制通道优雅停机） |
| `helmx-node stop` | `--data-dir <dir>`、`--json`。通过已验证 `instanceId` 的控制通道优雅停止后台守护进程，拒绝盲目给未验证 PID 发信号 |
| `helmx-node restart` | `[--hub <url>]`、`[--token <token>]`、`--data-dir <dir>`、`--json`。可选重新绑定 Token/Hub 后安全停旧拉新 |
| `helmx-node status` | `--data-dir <dir>`、`--json`。展示身份绑定、`node.pid` 与控制通道真实状态、运行版本及 `installMode`（`release` / `source`） |
| `helmx-node upgrade` | `--check`（只读查新版本，**互斥 `--version`/`--force`**）、`--version <ver>`、`--registry <url>`、`--force`（绕过降级保护、冷却期与同版本跳过）、`--data-dir <dir>`、`--json`。执行升级需运行在 `release` 模式且后台守护进程处于运行状态（源码模式报 `source_mode` 拒绝） |
| `helmx-node doctor` | `[--hub <url>]`、`--data-dir <dir>`、`--json`。只读检查身份文件 `0600` 权限、节点进程环境与 Hub 可达性 |
| `helmx-node service <install\|uninstall\|status>` | `--data-dir <dir>`、`--json`；仅 **`service install`** 允许传 `--hub <url>` 与 `--token <token>`（安装前探测注册并在 Linux 尝试自动开启 `linger`）。将守护进程安装/卸载为系统自启服务或查询运行状态 |
