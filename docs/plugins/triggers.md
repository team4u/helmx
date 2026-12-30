# 触发器（`builtin:triggers`）

`builtin:triggers` 提供 Cron 定时任务与防重放签名校验的入站 Webhook 端点，将事件投递到会话，或直接运行已保存的工作流预设。适用于定时巡检、CI/CD 回调和按结果提醒的后台任务。

## 为什么好用 / 适用场景

- **直接运行工作流**。纯脚本或 Action 工作流可以在没有会话和模型调用的情况下运行，包含 Agent 步骤的工作流按其定义调用模型。
- **自动化任务不污染日常聊天**：默认每次触发都运行在独立标有 `ownedBy: 'helmx'` 的隔离会话中，主侧栏保持清爽，且会按保留上限自动清理旧记录。
- **支持"单次隔离"与"长期专用"两种工作方式**：一次性巡检（`mode: 'isolated'`）每次干净起步、互不干扰；持续监控（`mode: 'dedicated'`）固定复用同一条后台会话，让助理记住历次检查上下文。
- **Webhook 签名验证**使用 HMAC-SHA256 签名、5 分钟时间戳窗口和投递 ID 去重。密钥单独存入 `credentials.json`，保存后受全局脱敏保护。会话中提交的文本由现有隐私掩码规则处理。

## 快速上手

### 1. Web 界面管理（触发器管理）

1. 点击左侧栏「**触发器管理**」（路由 `#/views/builtin:triggers/manager`），或通过 `Mod+K` 搜索单个 Cron 任务 / Webhook 端点及「打开 Webhook 端点管理」。
2. 在「Cron 定时任务」或「Webhook 端点」标签页选择工作流预设创建触发器。点击任一行可查看目标、运行记录与最近的跳过或失败原因。Cron 支持「立即触发」。

### 2. CLI 创建定时任务与 Webhook

```bash
# 创建一个每天 09:30（Asia/Shanghai）巡检仓库状态的隔离模式 Cron 任务
helmx cron create \
  --id morning-check \
  --schedule "30 9 * * *" \
  --timezone Asia/Shanghai \
  --mode isolated \
  --profile-id assistant \
  --keep-last 10 \
  --text "检查昨日构建告警并总结今日待办"

# 调整已有 Cron 任务的计划或投递目标（保留运行历史）
helmx cron update --id morning-check --schedule "0 10 * * 1-5"

# 创建一个专用会话模式的 Webhook 端点，请在可信终端中提供密钥
helmx webhook create \
  --id ci-failed \
  --mode dedicated \
  --profile-id assistant \
  --description "CI 失败自动分析" \
  --secret "replace-with-strong-random-secret"
```

### 3. 直接运行工作流预设

先在工作流库保存工作流和快捷预设。选择已指定绝对工作目录且无需启动确认的预设。省略节点和角色时，分别使用 Hub 的 `local` 节点和 `assistant` 角色。预设可保存运行参数和相对日期规则。

```bash
helmx cron create --id daily-ci --schedule '0 9 * * *' --timezone Asia/Shanghai \
  --workflow-preset-id ci-check
helmx webhook create --id ci-finished --secret "$CI_WEBHOOK_SECRET" \
  --workflow-preset-id ci-check --notify auto
helmx workflows runs --trigger-kind cron --trigger-id daily-ci --json
```

- **绑定与更新**。保存 `workflowPresetId` 会绑定当前预设的执行配置和工作流源码。影响执行的内容变更后，触发器会提示重新绑定。核对改动后在管理页重新保存绑定，或通过 `cron update` / `webhook update` 再次提交 `--workflow-preset-id`。仅修改通知设置无需重新绑定。
- **并发编辑**。管理页提交编辑时带上打开表单时的 `rev`。如果其他窗口先保存，旧表单会提示重新打开。通过 API 或 CLI 更新时，也可以将列表返回的 `rev` 传给 `expectedRev` 或 `--expected-rev`，版本不匹配会返回 `409 trigger_revision_conflict`。
- **Webhook 载荷**。默认使用预设参数，签名请求正文只用来触发。设置 `--pass-payload` 后，正文必须是有效 JSON，并按工作流显式声明的 `meta.inputSchema.properties.webhook` 校验后作为 `args.webhook` 传入。预设自身应省略 `webhook` 参数，并提供其余运行所需参数。若 Schema 把 `webhook` 声明为必填项，需提供合法默认值，让预设能独立校验。日期规则的起止字段应独立于 `webhook`。外部请求无需携带节点、目录和其他预设参数。
- **嵌套工作流**。自动运行时使用 `workflow({ script })` 将子脚本放入授权的定义。
- **运行通知**。新建时默认「跟随预设」(`inherit`)。如果预设也未指定，则按需通知 (`auto`)。可单独指定 `always`、`auto` 或 `never`，含义见[独立运行通知](workflow.md#独立运行通知)。自动触发均不发送启动通知。成功时可返回 `{ notify: true, message: '检测到异常' }` 请求按需提醒。审批请求始终提醒。静默策略也适用于已确定策略的启动失败。最近错误仍保留在触发器详情里，直接调用方仍收到错误响应。
- **恢复跟随**。更新触发器时省略 `notify` 会保留原设置。执行 `helmx cron update --id daily-ci --notify inherit` 可移除覆盖。修改预设或触发器的通知策略无需重新授权工作流。
- **运行追踪**。工作流 Webhook 返回 `202` 和 `{ accepted: true, runId }`，表示已启动或已接收过该投递。到工作流运行记录查看最终结果。有效窗口内，同一端点版本、同一投递 ID 返回原运行 ID，Hub 重启后也可查回。不同投递 ID 可以并发。Cron 上一次工作流在途时跳过计划触发并记录原因，「立即触发」会返回在途错误。

### 4. 发送防重放签名的 Webhook 请求

端点地址：`POST /api/plugins/builtin%3Atriggers/routes/webhook/<id>`（其中 `builtin%3Atriggers` 为 `builtin:triggers` 的 URL 编码，路径无需登录 Token，由插件自行验签）。签名原像为 `"<timestamp>.<delivery-id>.<raw-body>"`：

```bash
TS=$(date +%s)
DELIVERY_ID="evt-$(date +%s)-001"
BODY='{"repo":"helm","status":"failed","run":42}'
SIG=$(printf '%s.%s.%s' "$TS" "$DELIVERY_ID" "$BODY" | openssl dgst -sha256 -hmac "replace-with-strong-random-secret" -hex | sed 's/^.* //')

curl -X POST "http://127.0.0.1:3202/api/plugins/builtin%3Atriggers/routes/webhook/ci-failed" \
  -H "content-type: application/json" \
  -H "x-helmx-timestamp: $TS" \
  -H "x-helmx-delivery-id: $DELIVERY_ID" \
  -H "x-helmx-signature: sha256=$SIG" \
  --data-binary "$BODY"
```

## 资源授权与委托

[本机资源策略](../guides/resource-access.md)按 `provider: "builtin:triggers"`、`kind: "cron"` 或 `"webhook"` 和实际 `id` 精确匹配。同名 Cron 与 Webhook 分别授权。例如只允许对 `morning-check` 执行读取和手动触发，可给调用主体添加以下授权，并单独授权目标会话或工作流。

```json
{ "scope": { "provider": "builtin:triggers", "kind": "cron", "id": "morning-check" }, "role": "Participant" }
```

| 操作 | 触发器所需权限 | 其他检查 |
| --- | --- | --- |
| 清单、搜索、推荐、运行汇总 | 逐项 `read` | 过滤无权读取的目标、回报地址或预设。汇总只使用可读的会话计算最近运行和告警 |
| 创建、编辑 | `write` | 保存执行配置时核验 `run` 和投递目标，编辑和返回配置还需读取权 |
| 删除 | `manage` | 锁内再次核验。仅删除指定触发器及其相关配置 |
| 手动触发、定时触发、重启补跑、验签后的 Webhook | `run` | 恢复原委托，复核当前策略与实际目标。手动触发还要满足当前调用者的限制 |

创建时保存宿主提供的主体、来源会话、动作白名单等委托信息。修改目标、执行文本、保留上限、排程或重新启用时，原委托与本次授权同时生效，动作白名单取交集。只改描述、通知或暂停排程时保留原委托。签名只验证入站请求，不能替换委托。缺少有效委托时拒绝执行，不使用宿主权限补齐。

会话投递复核目标与回报地址的 `send` 和 `run`，包括项目归属和目标 Agent 权限。隔离或专用会话要在取得实际会话 ID 后再核验。工作流目标复核预设的 `run`，工作流插件继续校验定义、运行及内部动作。撤权后手动调用和有效签名请求会收到 `403 resource_forbidden`，被拒的投递不会写入成功去重记录。定时触发保留失败诊断，并继续下一次排程。策略变更在下次检查时生效，无法追回已经交付的内容。

## 核心能力与工作机制

### 1. 会话投递方式

选择会话目标时，Cron 与 Webhook 共用插件投递层（`delivery.ts`）。插件先根据投递方式确定一个具体会话，再调用 `ctx.host.dispatchTrigger`。宿主要求 `ExternalTriggerEnvelope.targetConversationId` 为正安全整数。缺失或格式非法时返回 `400 validation_error`，目标不存在或在提交时已删除则返回 `404 not_found`。宿主只尝试向指定 ID 投递一次，统一脱敏、转义并包裹一层 `<external_event>` 信封。

触发器新建的顶层会话也有项目归属。没有指定项目时进入个人空间（`personal`）。需要固定项目和工作区时，先在目标项目创建会话，再指定其 ID 接收事件。宿主不会按角色或最近活动推断收件人。以下三种投递方式互斥。

1. **单次隔离会话（`mode: 'isolated'`，默认）**：每次触发在目标 `profileId`（缺省 `assistant`）下创建全新的 `ownedBy: 'helmx'` 顶层会话（打标 `['trigger', 'cron:<id>' | 'webhook:<id>', 'trigger:isolated']`），以 `whenBusy: 'followUp'` 投递。当回合 `completed` 结算（`turn_settled`）或新触发到来时，通过 `deleteConversationGuarded` 自动清理超出 `keepLast`（默认 `10`，范围 `1..100`）的旧已结算会话——**正在运行（`working`）、等待审批（`blocked` / `pendingAskCount > 0`）、失败（`error`）及 `trigger:dedicated` 会话永不自动删除**。
2. **专用持续会话（`mode: 'dedicated'`）**：每个触发器固定绑定并复用 1 条专属 `ownedBy: 'helmx'` 会话（打标 `trigger:dedicated`，并发入站单飞创建，原会话被删除时下次自动重建，绝不误用 `trigger:isolated` 会话），以 `whenBusy: 'followUp'` 排队，适合需要跨次保留上下文的持续监控。
3. **显式注入已有会话（`targetConversationId: <id>`）**：与 `mode` / `profileId` / `keepLast` 互斥。直接向指定会话投递，普通回合忙时默认插话。目标不存在时报 `404 not_found`。

项目会话需要按约定向指定助手汇报时，创建或更新 Cron、Webhook 时可同时提供 `targetConversationId` 和 `replyToConversationId`。前者接收事件，后者明确指定个人空间内接收回报的 `@assistant` 顶层人类会话。仅重新提交 `targetConversationId` 即清除回报地址。外部请求正文不能指定或覆盖该地址。配置本身不会发送第二条消息，实际通知由[会话协作](collaboration.md)核对原始事件和收件人后投递。

当宿主处于关闭阶段（`isClosing`）时，新投递一律拒绝（`409 runtime_closing`）。

### 2. Cron 定时编排

基于标准五字段表达式（`分 时 日 月 周`）与 IANA 时区（默认 `UTC`），任务持久化于私有文档 `crons`：

- **Claim 先行（至多一次）**：触发前先推进 `nextRunAt`、`lastRunAt` 并 `await doc.flush()` 落盘，随后再投递；不承诺跨越磁盘崩溃的 exactly-once。
- **单飞保护与慢任务跳过**：同一任务并发 tick 单飞去重；自动化模式（`isolated` / `dedicated`）触发前会检查是否已有 `working` / `blocked` / 待审批运行，若仍在途则推进 `nextRunAt` 并跳过本次（记录 `lastSkippedAt` 与 `lastSkipReason`），防止慢任务雪崩。
- **停机补跑策略（`catchUp`）**：`true` 时重启后对错过时段合并补跑最近一次；`false` 直接跳至未来首个时点。
- **代次校验（`rev`）与长间隔分片**：每次创建或 `cron_update` 都会生成新 `rev` UUID，防止在途旧 tick 写回覆盖新配置；超过 32 位定时器上限（约 24.8 天）的调度自动分段续排。决策或写盘失败按退避地板重排；投递失败把经 `redact` 脱敏的错误写入 `lastError` 并发出通知，本计划点不重试。

### 3. Webhook 签名与防重放流水线

公开路由 `POST /api/plugins/builtin%3Atriggers/routes/webhook/:id` 依次执行以下校验链：

1. **前置头格式与 5 分钟防重放窗口**：在读取任何端点元数据或密钥之前，先校验 `x-helmx-signature`（`sha256=<64位十六进制>`）、`x-helmx-timestamp`（Unix 秒整数，允许当前时间 `±300s` 即 5 分钟内误差）与 `x-helmx-delivery-id`（`^[A-Za-z0-9._:-]{1,128}$`）。任一缺失、格式错误或超时立即返回统一 `401 unauthorized`。
2. **端点存在性（防枚举）**：ID 格式非法或端点不存在返回完全一致的 `401 unauthorized`，不泄露端点是否存在，也不触发密钥读取。
3. **256 KiB 体积上限与常时验签**：流式读取请求体（超过 `256 KiB` 报 `413 payload_too_large`），用原始字节拼接前像 `${timestamp}.${deliveryId}.${rawBody}` 计算 HMAC-SHA256 并经 `timingSafeEqual` 比对；失败返回同一 `401 unauthorized`。验签通过后再按严格 UTF-8 解码（非法字节报 `400 invalid_body`）。
4. **并发一致性复核**：读包期间若端点被删返回 `404 not_found`，若经 `webhook_update` 换代 `rev` 或更换密钥返回 `409 webhook_changed`。
5. **10 分钟持久化幂等去重与脱敏投递**：去重键 `${webhookId}:${rev}:${deliveryId}` 同时缓存在内存并持久化至 `ctx.kv<number>('webhook-dedup')`（TTL `10` 分钟、上限 `10,000` 条，并合并同键在途并发请求；`start()` 自动水合有效记录并清理过期项，删改端点按前缀清理与换代 `rev`）。在 ±300s 签名窗口内即使经历插件停用启用或 Hub 重启，重复投递仍幂等返回 `202 { accepted: true }` 不再重复触发；新请求先经 `host.redact(text)` 脱敏，并携带 `id: webhook:${id}:${deliveryId}` 与确定性 `requestId: trigger:webhook:${id}:${metaAtDispatch.rev}:${timestamp}:${deliveryId}` 投递（投递失败报 `500 webhook_dispatch_failed` 且不污染去重表）。

### 4. SecretStash 脱敏与持久化边界

- **入库前脱敏**：`cron_create` / `cron_update` 的 `text` 与 `description`、`webhook_create` / `webhook_update` 的 `description`，以及所有运行时错误信息在写入 `crons` / `webhooks` 文档前统一经过 `ctx.host.redact` 脱敏。
- **Webhook 密钥独立隔离**：HMAC 密钥通过 `ctx.host.secrets` 只写入 `credentials.json` 的 `pluginSecrets['builtin:triggers']['webhook:<id>']`（`0600` 权限），并在启动和创建时通过 `secrets.addRedaction(secret)` 注册全局脱敏，保证任何日志、报错、文档或入站消息回显都不会泄露密钥；`webhooks` 文档仅暴露 `hasSecret: true` 布尔标志。

### 5. Web 界面、Omnibox 与受管技能

- **管理主屏、详情弹窗与角色详情插槽**：提供左栏「触发器管理」（`TriggersManagerScreen`，唯一管理入口，插件详情「打开视图」直达；原仅含计数与跳转按钮的设置面板与之重复，已移除）、命令面板入口 `triggers-open-webhooks`，以及注入角色详情弹窗（`PROFILE_DETAIL_SECTION_SLOT` / `builtin:profile/detail-section`）的 `ProfileTriggersSection` 分节——按 `mode !== undefined && (item.profileId ?? 'assistant') === profileId` 聚合该角色绑定的 Cron 定时任务与 Webhook 端点（新建角色时不渲染），展示状态灯、表达式或端点路径、最近运行/错误与停用标记，支持行内一键触发或跳转至触发器管理页；详情弹窗直接关联实时会话列表展示最近运行记录。
- **Omnibox 搜索与空态推荐（`helmx.search`）**：提供 `meta`、`search` 与空态 `suggest`——按 ID、描述、Cron 表达式、Profile 或端点路径检索触发器，并在触发器管理界面自动获 `primary` 亲和度，空态按「异常 Cron（启用优先）> 正常启用 Cron > Webhook 端点 > 已停用 Cron」顺序推荐条目（所有索引摘要先过脱敏，绝不含密钥）。
- **受管技能 `triggers`**：随插件启动自举，指导 Agent 在对话中优先通过 `run_action` 安全管理 Cron 任务以及查询/更新/删除 Webhook。创建端点时请避免在对话中粘贴签名密钥。

## 动作、工具与 CLI 速查

9 个 Cron 与 Webhook 管理动作以及 `run_summaries` 均设 `exposeToPrompt: false`（Agent 回合内通过 `run_action` 调用；终端使用 `helmx cron` / `helmx webhook`）：

| 动作 | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `cron_list` | `helmx cron list` | 列出可见 Cron 任务及 `mode`、`nextRunAt`、`lastRunAt`、`lastError`、`lastSkippedAt`（`idempotent: true`） |
| `cron_create` | `helmx cron create` | 必填 `--id`（`1..64` 位 `[A-Za-z0-9_-]`）、`--schedule`，会话目标另需 `--text`，工作流目标用 `--workflow-preset-id`；可选 `--timezone`、`--description`、`--enabled`、`--catch-up`、`--mode isolated\|dedicated`、`--profile-id`、`--keep-last`（`1..100`）或互斥的 `--target-conversation-id` |
| `cron_update` | `helmx cron update` | 必填 `--id` 与至少一项可更新字段（`--description ""` 可清空）；换代 `rev`、重算 `nextRunAt` 并重排定时器，完整保留运行诊断历史 |
| `cron_delete` | `helmx cron delete --id <id>` | 删除定时任务；已发起的在途投递自然结束，不会复活 |
| `cron_trigger` | `helmx cron trigger --id <id>` | 立即触发一次。工作流目标返回 `{ triggered, runId }`，会话目标返回 `{ triggered, conversationId }`。失败时返回错误，后续调度不变 |
| `webhook_list` | `helmx webhook list` | 列出可见 Webhook 端点元数据（不含密钥，`idempotent: true`） |
| `webhook_create` | `helmx webhook create` | 必填 `--id`、`--secret`；可选 `--description` 与投递目标参数。工作流目标可传 `--workflow-preset-id`、`--notify` 和 `--pass-payload`。支持通过 `run_action` 和 Workflow 创建，返回值不含密钥。 |
| `webhook_update` | `helmx webhook update` | 必填 `--id` 与至少一项可更新字段（支持 `--description ""` 清空及切换投递模式/目标）；换代 `rev` 且不触碰已存密钥（禁止传入 `secret`），可在会话内 via `run_action` 安全调用 |
| `webhook_delete` | `helmx webhook delete --id <id>` | 先落盘移除端点元数据下线入口，再清理 `credentials.json` 中对应密钥 |
| `run_summaries` | 无专用命令 | 查询可见会话触发器的最近运行与告警，支持 `profileId` 过滤 |

## 配置、数据边界与停用语义

- **配置与存储**：插件无 `ctx.configSchema` 配置项；任务、端点元数据和执行委托存私有文档 `crons` 与 `webhooks`，密钥只存 `credentials.json`。公开文档 `crons_revision` 与 `webhooks_revision` 只发布刷新信号。Web 管理页和角色页收到信号后通过 `cron_list` 和 `webhook_list` 读取可见配置。动作结果不含委托或签名密钥。全局失败通知提示到管理页查看详情。若磁盘文档损坏，显式抛 `cron_doc_corrupt` / `triggers_doc_corrupt`，绝不静默重建清空。
- **停用与在用预检**：存在已启用的 Cron 任务或已配置的 Webhook 端点时，`inUse()` 会阻止直接停用（`409 plugin_in_use`，列出可见占用项，对隐藏项仅提示存在占用），使用 `--force` 可知情强制停用（磁盘配置保留，重新启用后恢复）。停用期间在途 Cron tick 与 Webhook 请求会经 `liveTasks` 与 `STOP_REQUEST_WAIT_MS`（`10s`）排空收敛，刷盘并保留 `ctx.kv('webhook-dedup')` 去重持久化条目，仅清理内存缓存与全局脱敏注册；动态命令、管理页、调度器、受管技能 `triggers` 与清理钩子即时下线。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（清理钩子 / Omnibox / 技能 / UI） | `packages/plugins/src/triggers.ts` |
| 授权、委托与可见性 | `packages/plugins/src/triggers/access.ts`、`packages/plugins/test/triggers-access.test.ts` |
| 契约、投递隔离与保留清理 | `packages/plugins/src/triggers/contracts.ts`、`packages/plugins/src/triggers/delivery.ts` |
| Webhook 路由、防重放验签与去重缓存 | `packages/plugins/src/triggers/webhook.ts` |
| Cron 调度器与动作实现 | `packages/plugins/src/triggers/cron.ts`、`packages/plugins/src/triggers/cron/`（`actions.ts`、`inputs.ts`、`parse.ts`、`scheduler.ts`、`store.ts`、`tick.ts`、`contracts.ts`） |
| 受管技能与前端管理页面 | `packages/plugins/src/triggers/skill/SKILL.md`、`packages/plugins/src/triggers/client/` |
| 测试 | `packages/plugins/test/triggers.test.ts`、`packages/plugins/test/triggers-cron.test.ts`、`packages/plugins/test/triggers-webhook.test.ts`、`packages/web/test/triggers-client-interactions.test.tsx`、`packages/web/test/triggers-manager-model.test.tsx` |

## 相关文档

- [插件系统设计与契约](overview.md)：`ctx.route` 公开路由、`ctx.host.secrets` 与 `inUse` 停用预检
- [微内核架构总览](../architecture/overview.md)：`dispatchTrigger` 与 `<external_event>` 防逃逸信封
- [CLI 命令参考](../cli/reference.md)：`helmx cron` 与 `helmx webhook` 命令
