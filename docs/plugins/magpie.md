# Magpie 网关（`builtin:magpie`）

`builtin:magpie` 把本地或远端 Magpie 多协议模型网关动态接入 Helmx：自动同步 `magpie/<model>` 模型目录、按模型原生协议路由请求，并在模型供应商详情弹窗与聊天输入框状态栏实时展示各账号配额与连通诊断。

## 为什么好用 / 适用场景

- **本地网关零配置即用**：只要本机运行着默认端口（`http://127.0.0.1:3425`）的 Magpie 网关，启用插件即可发现全部模型，无需手工填写模型清单或逐条粘贴 Key。
- **按模型原生协议精确分发**：自动识别模型暴露的 `native_endpoints`，将 Anthropic Messages、OpenAI Responses 与 OpenAI Chat Completions 请求发往对应原生端点（包括为 Claude 4.6+ 自动启用自适应思考）。
- **直接显示配额**。输入框状态行显示当前 Magpie 模型的配额读数和可用的重置倒计时，点击可查看各账号明细。剩余额度 `<20%` 时显示警告色，`<5%` 时显示耗尽色。网关断连且仍有同地址的缓存读数时，胶囊显示警告色与异常点，悬停提示和可访问名称包含过期提示及最近错误。

## 快速上手

### 1. 在「模型与凭据」或插件设置中查看与配置

1. **查看与刷新**：在「**模型与凭据**」点击 `magpie` 供应商进入详情弹窗，插件通过 `MODEL_PROVIDER_DETAIL_SECTION_SLOT` 在详情内嵌入网关连通状态、不可用诊断、各供应商实时配额及「**刷新模型目录**」按钮；这是网关状态的唯一入口（插件中心详情弹窗不再重复挂同一面板，状态卡提供「模型中心：Magpie」直达链接，配置项仍在插件详情）。
2. **连接远端网关**：如需连接非本机回环的 Magpie 服务，在插件详情配置表单中填写 `gatewayUrl`（如 `http://host:3425`）和 `apiKey`（也可在环境变量设置 `MAGPIE_GW_URL` / `MAGPIE_ADDR`）。
3. **随时刷新**：使用 `Mod+K` 调出命令面板执行「**刷新 Magpie 模型目录**」，或在聊天框选中 `magpie/*` 模型后点击底部额度胶囊右上角的刷新按钮。

### 2. CLI 快捷诊断

```bash
# 查看当前网关连接状态、缓存/实时模型数与配额摘要
helmx magpie status --json

# 强制刷新网关模型目录与实时配额
helmx magpie refresh --json

# 按指定模型过滤查询实时配额
helmx magpie quota --model magpie/anthropic/claude-sonnet-4-6 --json
```

## 核心能力与工作机制

### 1. 动态目录同步与原生协议路由

- **按需拉取与缓存隔离**：通过 `ctx.provider` 注册 `magpie` Provider，调用 `GET /v1/models` 获取目录并原子写入内核持久缓存（`models-store.json`）；离线/仅缓存恢复（`allowNetwork: false`）只读本地缓存且按当前网关 root（`servedByRoot`）过滤，切换网关后旧目录绝不会冒充新网关缓存。
- **原生端点分发**：根据目录项 `native_endpoints` 实时计算协议族与 `baseUrl`：
  - `/v1/responses` -> OpenAI Responses（挂载 `{root}/v1`）；
  - `/v1/messages` -> Anthropic Messages（挂载 `{root}`；对 Claude 4.6+ 自动设置 `forceAdaptiveThinking: true`）；
  - 其他回退为 OpenAI Chat Completions（挂载 `{root}/v1`）。
- **推理档位与上下文窗口诚实性**：将网关 `supported_reasoning_levels` 映射到内部 `thinkingLevelMap`；仅当上游明确返回正数窗口大小时才标记 `helmxContextWindowKnown: true`，否则使用保守默认值 `128,000` 但不展示误导性的百分比。

### 2. 状态栏配额与自适应刷新

- **按当前模型与账号聚合展示**。已建会话与新建待命页都通过 `COMPOSER_STATUS_SLOT` 展示 `magpie/*` 模型的配额，也支持解析 `tier/<id>` 档位。状态栏与 `quota --model` 共用额度归属规则。网关声明 `magpie_cards` 时使用声明的供应商。普通模型匹配最具体的供应商路径，例如 `office/codex`。串联路由组缺少成员信息时，状态栏显示「网关额度」，点击可查看所属网关返回的额度及其来源。确认供应商时，状态栏按模型池（`pool`）筛选窗口，优先展示仍有余量的账号，多账号时显示 `+N`。网关密钥限额在网关详情中查看。切换至非 Magpie 模型或关闭 `showQuotaStatus` 后隐藏。
- **增量轮询与回合结算刷新**：前台可见且使用 Magpie 模型时，按 `refreshIntervalSec`（默认 `5` 秒，多窗格共享单飞锁）静默轮询；当 `/v1/models` 指纹（`catalogFingerprint`）未变时跳过磁盘重写与 `models.changed` 广播，避免写放大。每次回合结算（`onTurnSettled`）后也会以 `?kept=1` 静默同步最新缓存配额，不额外打扰上游供应商。

### 3. 诚实性契约与快照代数守卫

- **网络失败一律显式**：通用目录刷新（`helmx models refresh`）会把 Magpie 网络错误直接呈现在 `errors['magpie']`；插件后台启动刷新失败时仅将 `status.reachable` 置为 `false` 并记录 `lastError`，不阻断内核启动；`reachable: false` 时 `modelCount` 仅为缓存计数，绝不冒充实时刷新成功。
- **配置快照守卫（`sameGateway`）**：每次读取都会冻结当前 `{ root, token }` 快照；如果在异步请求期间切换了网关地址或密钥，旧请求结果会被直接丢弃或返回 `409 magpie_gateway_changed`，绝不串写到新网关名下。

## 动作、工具与 CLI 速查

本插件不注册模型工具，共暴露 3 个 `ctx.action`（均 `exposeToPrompt: false`），通过 `run_action` 或 `helmx magpie <action>` 调用：

| 动作 | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `status` | `helmx magpie status` | 返回网关可达性、是否显式配置（`configuredRoot`）、是否本机回环（`local`）、模型数、`modelOwners`、`modelQuotaProviders`、`quotas` 与 `diagnostics`；配置刚切换且未刷新时如实返回新地址的空快照 |
| `refresh` | `helmx magpie refresh` | 强制刷新 `/v1/models` 与实时配额；支持可选 `{ onlyIfChanged: true }` 仅在目录变化时重写；不可达报 `502 magpie_gateway_unreachable`，配置中途变更报 `409 magpie_gateway_changed` |
| `quota` | `helmx magpie quota [--model <id>]` | 实时请求 `GET /v1/magpie/quotas` 并更新状态文档；可按模型（支持带或不带 `magpie/` 前缀）查询并返回 `scope`。`provider` 表示关联供应商额度，`gateway` 表示成员未知并附 `gateway` 路径，`unknown` 表示无可关联记录。远端网关另附 `note` |

### UI 扩展与受管技能

- **Web 界面扩展**：`MODEL_PROVIDER_DETAIL_SECTION_SLOT`（`MagpieProviderDetailSection`，挂载于「模型与凭据」中 `magpie` 供应商详情弹窗，网关状态 / 诊断 / 配额的唯一面板）、`COMPOSER_STATUS_SLOT`（`MagpieComposerQuotaStatus`：直接显示主要配额窗口、重置倒计时和其他账号数。网关 / 轮询 / 刷新失败叠加在缓存读数上时标记 `data-magpie-quota-stale="true"`，警告色 + `blocked` 异常点，`magpieQuotaStaleTitle` 把最近错误写进可访问名称）与全局命令 `magpie-refresh`；不再注册重复的 `settingsPanel`。
- **受管技能**：服务启动时通过 `ctx.host.skills.ensureSkill` 自举 `magpie` 技能（`managedByPlugin: builtin:magpie`），覆盖网关连通排查、缓存与实况边界及脱敏规范。

## 配置、数据边界与停用语义

| 配置项 | 类型 | 缺省值 | 说明 |
| :--- | :--- | :--- | :--- |
| `gatewayUrl` | `string` | `http://127.0.0.1:3425` | 网关根地址（自动去除末尾 `/` 与 `/v1`）；可被 `MAGPIE_GW_URL` / `MAGPIE_ADDR` 覆盖；非法格式直接报 `400 magpie_invalid_gateway_url` |
| `apiKey` | `string` (`secret: true`) | 空（回环缺省 `magpie`） | 远端网关 Bearer 密钥；分离存储于 `credentials.json`，经 `Bearer ***` 剥离与 `ctx.host.redact` 双重脱敏，绝不进入状态文档、动作返回值或报错信息 |
| `showQuotaStatus` | `boolean` | `true` | 是否在输入框状态栏与供应商详情面板展示配额；关闭后立即隐藏并停止前台配额轮询 |
| `refreshIntervalSec` | `integer` (`0..3600`) | `5` | 前台使用 Magpie 模型时自动刷新间隔秒数；设为 `0` 关闭自动轮询，保存后即时生效 |

- **实时状态**。`status` 是私有内存文档。公开的 `meta` 只含修订号 `rev`。输入框和供应商详情收到更新后调用 `status` 重新获取有权查看的快照。
- **停用语义**：停用后 `magpie` Provider 注销（`magpie/*` 模型从目录移除），3 个动作、CLI 命令、受管技能 `magpie`、供应商抽屉面板与输入框配额入口即时消失；持久模型缓存保留，重新启用后按当前网关 root 恢复。`service.stop` 会中止所有在途网关 HTTP 请求并停止写入文档。

## 资源授权

[本机策略](../guides/resource-access.md)用 `provider=builtin:magpie`、`kind=gateway`、`id=all` 表示本插件当前配置的网关。`status` 和 `quota` 需要 `read`，按模型查询只改变配额匹配范围。`refresh` 包括 `onlyIfChanged` 轮询，需要 `manage` 才能更新共享模型目录。

启动探测和回合结束后的后台配额读取也受限。回合结束时会核对该会话 Agent 的网关读取权。网络请求返回后，插件在发布模型、更新状态和返回结果前重新核对相应权限及网关快照。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（配置/动作/事件/生命周期） | `packages/plugins/src/magpie.ts` |
| 网关配置解析与 HTTP 请求 | `packages/plugins/src/magpie/gateway.ts` |
| 模型目录与原生协议映射 | `packages/plugins/src/magpie/catalog.ts` |
| 配额行解析与 Provider 封装 | `packages/plugins/src/magpie/quota.ts`、`packages/plugins/src/magpie/provider.ts` |
| 受管技能与共享契约 | `packages/plugins/src/magpie/skill/SKILL.md`、`packages/plugins/src/magpie/contracts.ts` |
| 前端组件（抽屉/设置/状态栏） | `packages/plugins/src/magpie/client/` |
| 测试 | `packages/plugins/test/magpie-plugin.test.ts`、`packages/plugins/test/magpie-app.integration.test.ts`、`packages/web/test/magpie-client-interactions.test.tsx` |

## 相关文档

- [插件系统设计与契约](overview.md)：`ctx.provider`、Host 插槽与 `secret` 配置分离机制
- [安装与配置指南](../getting-started/installation.md)：模型供应商与凭据规划
- [CLI 命令参考](../cli/reference.md)：`helmx magpie` 与 `helmx models` 命令
