# 伴生技能套件（`builtin:skill-kits`）

`builtin:skill-kits` 负责伴生技能套件（Skill 目录内的 `helmx/kit.json`，打包便携角色 `helmx/profiles/<id>/`、全局提示词模板 `helmx/templates/templates.json` 与外部插件依赖 `helmx/plugins/<id>/` 或远端 `source`）的全生命周期策略：发现与清单校验、`<dataDir>/kits-state.json` 基线对账、以及带两级密钥门禁的脱敏导出。三个 `internal` 动作（`status` / `record` / `export`）是唯一实现；对外公开的身份仍是原有的 `core:skills.kits_status | kits_record | kits_export`（`run_action`、Workflow、`/api/skills/kits*` 路由、`helmx skills kits*` 静态命令全部不变），protocol `SKILL_CORE_OPERATIONS` 以 `delegate` 把这些身份委托到插件动作，内核不写任何套件策略；停用插件后身份从所有目录消失、每个入口显式 `409 plugin_disabled`，受管技能 `skill-kits` 同步消失。

## 为什么好用 / 适用场景

- **团队分发角色 / 模板 / 插件依赖只需一个 Skill 目录**：`npx skills add/update` 拉取的技能自带 `helmx/kit.json`，接收方在会话里 `/skill:<id>` 即可让助手按确定性差异同步依赖，不覆盖本机路径、具体模型与 `MEMORY.md`。
- **导出即净身**：本机 `nodeId`、`cwd`、具体 `provider/model`、`MEMORY.md` 永不进入导出包；已登记的 `SecretStash` 凭据命中即拒绝（不可绕过）。
- **机制与策略分离**：内核只经 `ctx.host.kitSync` 暴露坐标与既有服务的窄代理，伴生套件规则（清单校验、五态对账、账本格式、脱敏导出）全部属于插件，可整体停用；`CoreOperationSpec.delegate` 让实现迁入插件而外部契约（动作 id、HTTP 路径、CLI 命令）零变化，内核零插件 ID 特判。

## 快速上手

### 1. 对话中同步或更新套件

在顶层人类会话输入 `/skill:<技能ID> 请同步该套件`（或在「技能中心 -> 技能详情抽屉」点击**「交由助手同步」**，会预填指令草稿等待你确认），助理加载受管技能 **`skill-kits`** 后按 SOP 执行：

1. `run_action({ actionId: "core:skills.kits_status", input: { nodeId?, cwd? } })` 读取五态差异；`invalid_manifest` 如实报告，绝不部分应用。
2. 插件依赖 `missing` / `source_changed` **必须先 `ask_user`** 再执行 `helmx plugins install/update`（插件在 Hub 进程内以受信 Node/UI 代码运行，无沙箱）；远端节点上的内嵌 `path` 插件如实报告 `remote_plugin_path_unsupported`。
3. 角色 / 模板按状态处理：`owned_by_other_kit` 硬阻断、`deleted_locally` 默认跳过、`unmanaged_collision` 需确认、`clean_update` 静默快进 L1 字段、`conflict` 基于 `(base, local, upstream)` 三方拟定合并稿并经确认后写入；**绝不覆盖 L2 本机字段与 L3 `MEMORY.md`**。
4. `run_action({ actionId: "core:skills.kits_record", input: { id } })` 推进基线水位；`remove: true` 取消跟踪。

### 2. CLI 命令（原有静态命令表不变）

```bash
# 列出可见套件与对账差异（--current 或 --node <id> [--cwd <dir>] 作用域到会话 / 节点 / 工作区）
helmx skills kits --current
helmx skills kits --node gpu-01 --cwd /srv/app

# 记录已同步基线（--remove 清除；--profile / --template / --plugin 可重复，只记录指定资产）
helmx skills kits-record review-kit --profile code-reviewer --template diff-checklist

# 脱敏导出并在本机原子落盘：<outDir> 为位置参数，--skill-id 默认取目录名
helmx skills export-kit ./my-review-kit \
  --plugin review-panel:bundle \
  --plugin helper-plugin:source \
  --plugin remote-tool:reference=npm:remote-tool@1.0.0 \
  --with-skills
```

三条命令来自 `SKILL_CORE_OPERATIONS` 的 `cli` 元数据，路径、flags（`--current`、重复选择器、默认 `skill-id`）、输出与离线帮助与原来完全一致；解析与本地原子落盘仍由 CLI 负责，请求发往原有 `/api/skills/kits*` 路径。插件停用时 Hub 对实际请求显式返回 `409 plugin_disabled`，CLI 原样呈现（不伪造成功，也不留可用的幽灵入口）。静态帮助按 CLI 设计不做网络查询；运行入口的可使用性由 Hub 侧动作目录按插件启停门控。

## 核心能力与工作机制

### 1. 清单校验与路径 containment

- `helmx/kit.json` 只允许 `schemaVersion`（必须为 `1`）、`version`、`plugins`、`profiles`、`templates` 五个字段；未知字段、重复资产 ID、保留角色 `assistant`、`builtin:` / `core:` 命名空间插件 ID、非法远端 `source` 均报 `400 kit_manifest_invalid` / `kit_duplicate_asset_id`。
- 所有资产路径必须位于 `helmx/` 子树；角色 `profile.json` 禁止 `nodeId` / `cwd` / `managedByPlugin` / `system` 等 L2 字段。读取技能目录时逐段 `lstat` 拒绝软链（含伪造的 `helmx` / `helmx/kit.json` 软链）、`realpath` 必须落在技能目录内（否则 `403 skill_path_escape`），单文件上限 256 KiB（`413 skill_file_too_large`）。
- 单个套件损坏只隔离自身（`status: "invalid_manifest"` + `errorCode`），不影响同批其它套件。

### 2. 基线账本 `<dataDir>/kits-state.json`

- 格式固定为 `{ schemaVersion: 1, kits: { <skillId>: { skillId, syncedAt, profiles, templates, plugins } } }`；任何结构损坏显式报 `500 config_corrupt`，绝不重置为空账本。
- 读写经 `ctx.host.withFileLock`（按 realpath 的进程内文件锁）+ `ctx.host.atomicWriteFile`（临时文件 + fsync + `0600` + 原子 rename），写入前经 `ctx.host.kitSync.assertWritable()` 复核存储可用（`503 runtime_closed` / 致命存储故障）。
- 显式资产过滤（`profiles` / `templates` / `plugins`）下，已被其它套件占用的资产报 `409 kit_asset_owned_by_other`，未安装资产报 `409 kit_asset_not_installed` / `kit_plugin_not_installed`，插件托管角色报 `403 profile_managed_by_plugin`；`deleted_locally` 基线跨 `record` 保留，防止复活用户已删除的资产。

### 3. 脱敏导出与两级密钥门禁

- 自动剥离 L2（`nodeId`、`cwd`、具体 `provider/model` → 只读 `modelHint`）与 L3（`MEMORY.md` 永不读取），`tier/*` 语义档位原样保留；可选 `includeReferencedSkills` 一并打包角色引用的非托管自定义技能。
- 插件三模式：`bundle`（经 `ctx.host.kitSync.buildPluginStandaloneBundle` 构建单产物，再经 `doctorPluginDir` 4 阶段自检；宿主未接线时分别显式 `501 unsupported_plugin_bundle` / 跳过自检）、`source`（排除 `node_modules` / `.git` / `.helmx` / `dist` / `dist-client`）、`reference`（仅记录远端 `npm:` / `git:`，无远端来源报 `400 plugin_missing_remote_source`）。
- 总大小上限 4 MiB（`413 kit_export_too_large`）；第一级硬红线：`ctx.host.kitSync.containsSecret` 命中已登记 `SecretStash` 凭据即 `422 kit_export_secret_detected`（**不可绕过**，错误信息经 `ctx.host.redact` 脱敏）；第二级启发式（PEM 私钥头、`sk-` / `ghp_` / `xoxb-` 等前缀）默认 `422 kit_export_secret_suspected`，人工核实后可传 `allowSuspectedSecrets: true` 放行并记录警告。

### 4. `ctx.host.kitSync` 窄端口（内核机制，插件零策略）

| 成员 | 用途 |
| :--- | :--- |
| `getKitsStatePath` / `getStagingRoot` / `getInstalledPluginsDir` | 账本、临时暂存与外部插件安装目录的内核坐标 |
| `resolveLocalSkillDir` / `listSkills` / `readRemoteSkillFile` | 本机技能目录解析、Hub 或节点 / 工作区技能目录、远端技能文件读取 |
| `listTemplates` / `getRegisteredTiers` / `isModelDisabled` | 模板目录、`tier/*` 档位与禁用模型事实（`missingTier` 判定） |
| `containsSecret` / `assertWritable` | `SecretStash` 布尔探针（仅返回是否命中）与存储写保护 |
| `getManagedPluginRecord` / `resolvePluginSourceDir` / `doctorPluginDir` / `buildPluginStandaloneBundle` | 外部插件管理端口与构建端口的窄代理（未接线时返回 `undefined`，由插件显式报错或按原语义跳过） |

宿主未接线该端口时每次调用显式 `501 not_supported`，绝不回退到其它端口。

## 动作、HTTP 与 CLI 速查

本插件不注册模型工具，共声明 3 个 `internal` 动作（唯一实现，不出现在 `/api/actions`、`run_action`、Workflow 或任何 CLI 入口）。对外公开的身份是原有 `core:skills.kits_*` 动作：内核以 protocol `SKILL_CORE_OPERATIONS` 的 schema / 鉴权 / CLI 元数据注册它们，并经 `delegate` 通道把执行转发到这里。

| 实现动作（internal） | 公开身份（原 `core:*` 动作） | 原 HTTP 路由 | 原 CLI 命令 |
| :--- | :--- | :--- | :--- |
| `status` | `core:skills.kits_status`（`idempotent: true`，`exposeToPrompt: false`） | `GET /api/skills/kits[?nodeId&cwd]` | `helmx skills kits [--current \| --node <id> [--cwd <dir>]]` |
| `record` | `core:skills.kits_record`（非幂等） | `POST /api/skills/kits/:id/record`（body 可选） | `helmx skills kits-record <id> [--remove] [--profile/--template/--plugin <id>] [--current \| --node/--cwd]` |
| `export` | `core:skills.kits_export`（`idempotent: true`） | `POST /api/skills/kits/export` | `helmx skills export-kit <outDir> [--skill-id <id>] [--profile/--template <id>] [--plugin <id[:mode][=source]>] [--with-skills] [--allow-suspected-secrets]` |

- HTTP 路由与 `POST /api/actions/core:skills/kits_*` 走同一条核心动作链路：路由层 process token 策略仍为 `allow`、入参按同一 `inputSchema` 校验（`400 validation_error`），错误码（`404 not_found`、`409 kit_asset_owned_by_other`、`413 kit_export_too_large`、`422 kit_export_secret_detected` 等）原样透出；Plan Mode 守卫与进程令牌语义只在核心身份处判定一次（与原行为一致）。
- `run_action` / Workflow：`run_action({ actionId: "core:skills.kits_status" })`、`action('core:skills.kits_export', input)`、`ctx.host.prepareAction('core:skills', 'kits_record', ...)` 全部按原 id 解析；`builtin:skill-kits.*` 不可被这些入口直接调用或发现。
- 委托调用在插件侧计入在途任务（`tracker`），导出进行中停用插件会被 `409 plugin_has_live_tasks` 阻断。

### 受管技能

- `skill-kits`（`managedByPlugin: builtin:skill-kits`）：安装 / 同步 / 更新与导出 / 分享两套 SOP，记录上述三个动作的调用方式、插件依赖安全红线、L1 / L1.5 / L2 / L3 保护规则与两级密钥门禁语义。

## 停用行为

停用 `builtin:skill-kits` 后：`core:skills.kits_*` 三个身份从 `/api/actions`、`run_action({ discover: true })` 与 Workflow 的 `listActions` 中即时消失。Workflow DSL 引用这些动作时会报告动作未注册；直接调用宿主 `prepareAction` 会显式返回 `409 plugin_disabled`；`/api/skills/kits*` 路由、`POST /api/actions/core:skills/kits_*` 与 `helmx skills kits*` 命令一律显式拒绝（`409 plugin_disabled`，CLI 原样呈现，不会伪造成功或留下可用入口）；受管技能 `skill-kits` 不可加载（`skill_not_available`）；「技能中心」不再发起套件请求、不显示套件徽标与诊断。`<dataDir>/kits-state.json` 与技能目录内的 `helmx/` 资产原样保留，重新启用后立即恢复对账。
