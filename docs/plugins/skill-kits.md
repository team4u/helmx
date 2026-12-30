# 伴生技能套件（`builtin:skill-kits`）

技能目录中的 `helmx/kit.json` 可以声明便携角色、全局提示词模板和外部插件依赖。`builtin:skill-kits` 提供三个公开动作，分别用于查看差异、记录已同步的基线和导出可分享的文件。插件负责清单、对账、账本和脱敏规则。

## 资源授权

[本机策略](../guides/resource-access.md)中，三个动作的提供方均为 `builtin:skill-kits`。

| 动作 | 主资源 `kind / id` | 权限与范围 |
| --- | --- | --- |
| `status` | `catalog / all` | 需要 `read`。套件或其关联资产不可读时，列表隐藏整个套件，避免泄露差异、基线或归属。 |
| `record` | `kit / 技能 ID` | 继承 `catalog / all`，需要 `manage`。记录基线前检查来源，锁内复核后写入。`remove` 仅取消跟踪，允许清理已不存在的上游套件。 |
| `export` | `export / all` | 需要 `manage`。输出名称由调用者指定，不能授予来源访问权。导出前及返回文件时检查所选资产和要打包的引用技能。 |

资产按 ID 单独核对 `read`，对应的 `provider / kind` 为 `core:profiles / profile`、`core:templates / template`、`core:plugins / plugin`、`core:skills / skill`。检查上游档位可用性还需要[档位](tiers.md)读取权。套件声明的插件及三种插件导出模式都受检查。原有两级密钥检查继续生效。

指定节点时需要 `core:nodes / node` 对应节点的读取权。指定会话还要有该会话及其实际节点的读取权。扫描、写入及交付期间若会话归属代次、节点、目录或角色改变，原请求失效。

## 快速上手

### 1. 对话中同步或更新套件

在顶层人类会话输入 `/skill:<技能ID> 请同步该套件`（或在「技能中心 -> 技能详情弹窗」点击**「交由助手同步」**，会预填指令草稿等待你确认），助理加载受管技能 **`skill-kits`** 后按 SOP 执行：

1. `run_action({ actionId: "builtin:skill-kits.status", input: {} })` 读取五态差异；`invalid_manifest` 如实报告，绝不部分应用。
2. 插件依赖 `missing` / `source_changed` **必须先 `ask_user`** 再执行 `helmx plugins install/update`（插件在 Hub 进程内以受信 Node/UI 代码运行，无沙箱）；远端节点上的内嵌 `path` 插件如实报告 `remote_plugin_path_unsupported`。
3. 角色 / 模板按状态处理：`owned_by_other_kit` 硬阻断、`deleted_locally` 默认跳过、`unmanaged_collision` 需确认、`clean_update` 静默快进 L1 字段、`conflict` 基于 `(base, local, upstream)` 三方拟定合并稿并经确认后写入；**绝不覆盖 L2 本机字段与 L3 `MEMORY.md`**。
4. `run_action({ actionId: "builtin:skill-kits.record", input: { id: "review-kit" } })` 推进基线水位；`remove: true` 取消跟踪。

### 2. 终端中查看差异、记录基线和导出

```bash
helmx skill-kits status --current
helmx skill-kits status --node-id gpu-01 --cwd /srv/app

# 完成同步后，在同一范围内记录指定资产。空数组跳过该类资产
helmx skill-kits record review-kit --current \
  --profiles '["code-reviewer"]' --templates '["diff-checklist"]' --plugins '[]'

# 仅打印脱敏文件树和警告
helmx skill-kits export --skill-id review-kit --profiles '["code-reviewer"]' --json

# 显式写入调用 CLI 的机器
helmx skill-kits export --skill-id review-kit \
  --name "Review Kit" --description "代码审查伴生套件" \
  --profiles '["code-reviewer"]' --templates '["diff-checklist"]' \
  --plugins '[{"id":"review-panel","mode":"bundle"},{"id":"helper-plugin","mode":"source"},{"id":"remote-tool","mode":"reference","source":"npm:remote-tool@1.0.0"}]' \
  --include-referenced-skills --write-files ./my-review-kit
```

默认输出只显示套件与资产状态、记录结果或导出大小和警告。加 `--json` 可获取完整的冲突快照、基线或文件内容。引用技能按调用者可见范围导出，跳过不可用的技能并附警告。仅 `reference` 模式接受 `source`。

`--skill-id` 必填。数组参数使用 JSON，也可把整个动作输入传给 `--input`，此时不要再传位置参数或属性标志。CLI 只在收到 `--write-files <dir>` 时创建目录、逐文件原子替换。它拒绝文件系统根目录、目标目录自身或目录内的符号链接、越界路径和文件与目录冲突。预检在每条路径最近的已有目录中探测大小写和 Unicode 等价文件名冲突，全部通过后才写入文件。目录中的其他文件保持不变。

## 核心能力与工作机制

### 1. 清单校验与路径边界

- `helmx/kit.json` 只允许 `schemaVersion`（必须为 `1`）、`version`、`plugins`、`profiles`、`templates` 五个字段；未知字段、重复资产 ID、保留角色 `assistant`、`builtin:` / `core:` 命名空间插件 ID、非法远端 `source` 均报 `400 kit_manifest_invalid` / `kit_duplicate_asset_id`。
- 所有资产路径必须位于 `helmx/` 子树；便携角色 `profile.json` 不含 `resources`、`managedByPlugin`、`system`。读取技能目录时逐段 `lstat` 拒绝软链（含伪造的 `helmx` / `helmx/kit.json` 软链）、`realpath` 必须落在技能目录内（否则 `403 skill_path_escape`），单文件上限 256 KiB（`413 skill_file_too_large`）。
- 单个套件损坏只隔离自身（`status: "invalid_manifest"` + `errorCode`），不影响同批其它套件。

### 2. 基线账本 `<dataDir>/kits-state.json`

- 格式固定为 `{ schemaVersion: 1, kits: { <skillId>: { skillId, syncedAt, profiles, templates, plugins } } }`；任何结构损坏显式报 `500 config_corrupt`，绝不重置为空账本。
- 读写经 `ctx.host.withFileLock`（按 realpath 的进程内文件锁）+ `ctx.host.atomicWriteFile`（临时文件 + fsync + `0600` + 原子 rename），写入前经 `ctx.host.assetSources.assertWritable()` 复核存储可用（`503 runtime_closed` / 致命存储故障）。
- 显式资产过滤（`profiles` / `templates` / `plugins`）下，已被其它套件占用的资产报 `409 kit_asset_owned_by_other`，未安装资产报 `409 kit_asset_not_installed` / `kit_plugin_not_installed`，插件托管角色报 `403 profile_managed_by_plugin`；`deleted_locally` 基线跨 `record` 保留，防止复活用户已删除的资产。

### 3. 脱敏导出与两级密钥门禁

- 导出时排除角色资料和记忆，具体 `provider/model` 转为只读 `modelHint`，`tier/*` 语义档位原样保留；可选 `includeReferencedSkills` 一并打包角色引用的非托管自定义技能。
- 插件三模式：`bundle`（经 `ctx.host.assetSources.buildPluginStandaloneBundle` 构建单产物，再经 `doctorPluginDir` 4 阶段自检；宿主未接线时分别显式 `501 unsupported_plugin_bundle` / 跳过自检）、`source`（排除 `node_modules` / `.git` / `.helmx` / `dist` / `dist-client`）、`reference`（仅记录远端 `npm:` / `git:`，无远端来源报 `400 plugin_missing_remote_source`）。
- 总大小上限 4 MiB（`413 kit_export_too_large`）；第一级硬红线：`ctx.host.assetSources.containsSecret` 命中已登记 `SecretStash` 凭据即 `422 kit_export_secret_detected`（**不可绕过**，错误信息经 `ctx.host.redact` 脱敏）；第二级启发式（PEM 私钥头、`sk-` / `ghp_` / `xoxb-` 等前缀）默认 `422 kit_export_secret_suspected`，人工核实后可传 `allowSuspectedSecrets: true` 放行并记录警告。

### 4. `ctx.host.assetSources` 资产端口

| 成员 | 用途 |
| :--- | :--- |
| `getHubDataDir` / `getStagingRoot` / `getInstalledPluginsDir` | Hub 数据目录、暂存目录和外部插件安装目录。插件在 Hub 数据目录下确定账本路径 |
| `resolveLocalSkillDir` / `listSkills` / `readRemoteSkillFile` | 本机技能目录解析、Hub 或节点 / 工作区技能目录、远端技能文件读取 |
| `listTemplates` / `getRegisteredTiers` / `isModelDisabled` | 模板目录、`tier/*` 档位与禁用模型事实（`missingTier` 判定） |
| `containsSecret` / `assertWritable` | `SecretStash` 布尔探针（仅返回是否命中）与存储写保护 |
| `getManagedPluginRecord` / `resolvePluginSourceDir` / `doctorPluginDir` / `buildPluginStandaloneBundle` | 外部插件管理端口与构建端口的窄代理（未接线时返回 `undefined`，由插件显式报错或按原语义跳过） |

宿主未接线该端口时每次调用显式 `501 not_supported`，绝不回退到其它端口。

## 动作、HTTP 与 CLI 速查

`GET /api/actions` 提供动作清单。调用 `POST /api/actions/builtin%3Askill-kits/<短 ID>` 时发送 `{"input":{...}}`。`run_action` 使用表中的完整动作 ID。Workflow 可调用 `await action("builtin:skill-kits.status", {})`。插件的 `ctx.action` 同时定义输入、输出、幂等性和动态 CLI 元数据。

| 动作 ID | 输入与输出 | 调用限制 |
| --- | --- | --- |
| `builtin:skill-kits.status` | 可选范围，返回 `kits` 和各资产的差异 | 幂等、只读，允许 `?intent=query` |
| `builtin:skill-kits.record` | `id`、可选范围、`profiles` / `templates` / `plugins` ID 数组或 `remove: true`，返回 `ok`、`skillId` 和 `state` 或 `removed` | 非幂等，Plan Mode 拦截写入 |
| `builtin:skill-kits.export` | `skillId`、可选的角色和模板 ID 数组、`plugins` 对象数组和导出选项，返回 `files`、`totalBytes`、`warnings` | 幂等。打包会使用临时目录，不能作为只读查询调用 |

`status` 和 `record` 省略范围时读取 Hub 技能。可传 `input.conversationId` 选择会话工作区，或传 `input.nodeId` 加可选的 `cwd`。两种范围互斥。检查与记录应使用相同范围。CLI 的 `--current` 同时传入目标会话与调用上下文，`--conversation-id` 只设置目标。进程令牌绑定的调用会话仍由 Hub 核验，受限会话不能借指定目标访问其他工作区。

### 受管技能

- `skill-kits`（`managedByPlugin: builtin:skill-kits`）：安装 / 同步 / 更新与导出 / 分享两套 SOP，记录上述三个动作的调用方式、插件依赖安全红线、L1 / L1.5 / L2 / L3 保护规则与两级密钥门禁语义。

## 停用行为

在途动作会阻止停用（`409 plugin_has_live_tasks`）。停用成功后，三个动作从 `/api/actions`、动态 CLI、`run_action` 发现结果和 Workflow 目录中消失。直接请求已停用的插件会收到 `409 plugin_disabled`。受管技能 `skill-kits` 不可加载（`skill_not_available`）。「技能中心」不再发起套件请求、不显示套件徽标与诊断。`<dataDir>/kits-state.json` 与技能目录内的 `helmx/` 资产原样保留，重新启用后立即恢复对账。
