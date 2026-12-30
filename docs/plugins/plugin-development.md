# 插件与微应用开发实战

本文是 Helmx 外部插件与全栈微应用的端到端开发手册，覆盖两条交付形态：面向自动化、工具扩展、工作台面板或外部聊天终端的**通用外部插件**，以及至少声明一个 `ctx.ui.screen`、可安装并在插件中心一键打开的**全栈微应用**。

读完本文，你将能独立完成从 `helmx plugins init` 脚手架起步，编写后端 `definePlugin(ctx)` 与前端 `client.tsx`，接入宿主插槽、快捷键或人类交互渠道，并通过 `doctor`、`types`、`build`、`install` / `reload` 交付与排障。架构总览与契约边界见[插件系统设计与契约](overview.md)，Hook 与 10 个 UI 扩展点的逐项规范见[生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)。

**只安装和检查可信源码。** 外部插件通过静态清单检查后，Hub 会在进程内导入入口。扫描停用插件或运行 `doctor` 时也会执行模块顶层代码，SDK 检查不提供权限沙箱。同时，CLI 中的 `doctor`、`install <本地路径>` 等路径参数均在 **Hub 所在主机文件系统**解析，不读取远端计算节点磁盘。

## 快速起步：技能自包含与 `helmx plugins init`

### 让 Agent 直接用 `plugin-dev` 受管技能开工

Helmx 内置受管技能 `plugin-dev`（归属 `core:plugins`）。从 v0.8.0 起，原独立技能 `app-builder` 已移除并合并进自包含的 `plugin-dev` 技能中——无论开发全栈微应用还是通用后端/面板插件，只需这一个技能即可按需加载全部 SOP、后端 API、前端 SDK、UI HIG 规范、JSX 配方与代码分割指南。

在触发词或任务里要求创建插件或微应用时，先明确交付形态：

- **L1 会话内临时卡片**：展示图解和原型用 `builtin:visual` 的 `visual`、`svg` 围栏，筛选表格、填写表单或调用已注册动作时用 `builtin:openui` 的 `ui` 围栏。
- **L2 全栈微应用**：用户希望“保存/安装/以后随时打开”，或需要跨会话持久化与独立主视图——实现为至少声明一个 `ctx.ui.screen` 的外部插件（默认不必塞入 `ctx.ui.sidebarItem`，安装后自动出现在插件中心「应用视图」筛选与一键打开入口）。
- **通用外部插件**：纯后端连接器/动作（`minimal`）、侧栏/工作台/插槽扩展（`full`），或接入微信/飞书等终端的人类交互渠道。

> 编写任何 `client/*.tsx` 前，Agent 必须先通过 `load_skill({ skillId: "plugin-dev", path: "references/ui-hig.md" })` 读取统一 UI HIG 约束。

### 使用 `helmx plugins init` 脚手架与 `types`

`helmx plugins init` 是纯本地离线命令（不连接 Hub），提供三档模板：

```bash
helmx plugins init my-plugin                        # 默认 --template full，生成到 ~/.helmx/installed-plugins/my-plugin/
helmx plugins init my-plugin --dir ~/code           # 生成到 ~/code/my-plugin/（推荐工作区源码开发）
helmx plugins init my-plugin --template minimal     # 纯后端 ping 探针动作（无 client/ 目录）
helmx plugins init my-app --template app            # 全栈微应用骨架（双 Schema 动作 + ctx.ui.screen + 侧栏入口）
helmx plugins types ~/code/my-app                   # 仅写入或刷新 .helmx/types/ 离线声明快照（不修改既有 tsconfig.json）
```

三档模板产出差异：

| 模板 | 生成内容 | 适用场景 |
| :--- | :--- | :--- |
| `minimal` | `plugin.json`、`index.ts`（幂等 `ping` 动作）、`tsconfig.json`、`README.md`、`.helmx/types/` | 纯后端动作、触发器、服务或渠道原型 |
| `full`（默认） | 以上全部 + `client/index.tsx`（`ctx.doc` + `increment` 动作 + `workbenchPanel`） | 挂载在会话右侧工作台、插槽或命令面板的插件 |
| `app` | 以上全部 + `add_item` / `set_done` 双 Schema 动作（含 `await flush()`）+ `ctx.ui.screen`（`main`）+ `sidebarItem` | 开箱通过 `helmx plugins doctor`（回报 `screens: ["main"]`）并可直接安装的全栈微应用 |

目录非空时 `init` 默认拒绝，传 `--force` 仅覆盖同名模板文件而不删除已有文件。`helmx plugins types [dir]` 会原子刷新 `.helmx/types/` 下的 `@helmx/protocol`、`@helmx/protocol/browser`、`@helmx/ui`、`@helmx/plugin-client` 及独立 React 类型垫片，并只读检测 `tsconfig.json`（状态为 `configured` / `missing` / `needs_paths` / `unreadable`），绝不改写你的既有配置文件。

## 目录结构与清单规范

外部插件代码统一存放于 `<dataDir>/installed-plugins/<dir>/`（默认 `~/.helmx/installed-plugins/`，受 `HELMX_DATA_DIR` 控制），与运行期数据目录 `ctx.dataDir = <dataDir>/plugins/<id>/` 物理隔离：

```text
my-plugin/
├── plugin.json        # 显式清单（与 package.json#helmx 二选一，建议保留 plugin.json）
├── index.ts           # 后端入口（export default PluginDefinition）
├── tsconfig.json      # 本地 IDE 与 tsc --noEmit 检查用（运行期加载器不读取 paths）
├── package.json       # 可选：标准 npm dependencies 或 helmx 字段
├── .helmx/types/      # helmx plugins init / types 同步的离线 SDK 类型快照
└── client/            # 前端源码目录（对应 clientRoot: "./client"）
    ├── index.tsx      # 组件导出（默认零私有 CSS）
    └── styles.css     # 仅在原子组件无法满足特定域结构时按需引入
```

`plugin.json` 示例：

```json
{
  "id": "my-plugin",
  "name": { "en": "My Plugin", "zh-CN": "我的插件" },
  "version": "0.1.0",
  "sdk": { "min": 1, "max": 1 },
  "main": "index.ts",
  "clientRoot": "./client",
  "clientDependencies": ["dayjs"],
  "dependencies": ["builtin:workflow"]
}
```

### SDK 版本与加载条件

宿主当前提供 **SDK v1**。`@helmx/protocol` 导出 `PLUGIN_SDK_VERSION` 和 `PluginSdkRange`。SDK 版本独立于 Helmx 发行版本、插件自身 `version` 和预编译清单版本。

在声明 `main` 的静态清单里填写 `sdk`。`min` 和 `max` 必须是正安全整数，且 `min <= max`，两端都包含在兼容范围内。`sdk` 只允许这两个字段。缺少声明、声明非法或范围不包含宿主版本时，宿主拒绝导入入口。它不会从插件代码、包版本或依赖中推断兼容范围。

也可以只使用 `package.json` 的 `helmx` 字段。

```json
{
  "name": "my-plugin",
  "helmx": { "id": "my-plugin", "main": "index.js", "sdk": { "min": 1, "max": 1 } }
}
```

启动扫描拒绝插件时，插件列表保留 `failed` 状态和诊断，插件无法启用。安装和更新在暂存目录里先检查 SDK，再安装运行时依赖。新包未通过检查时，旧实例、安装目录、安装记录和持久数据保留。热重载跳过 `doctor` 也会检查 SDK。只有 Hub 组合根可以把内置插件标记为必需，必需插件初始化失败会阻止 Hub 就绪。外部清单不能授予必需身份。

### 清单解析与边界规则

1. **显式清单**。提供 `plugin.json` 或 `package.json#helmx`，其中 `main` 是非空字符串。若两份文件共存，`plugin.json` 必须同时提供 `main` 和 `sdk`，`package.json#helmx` 可以补充依赖等字段，不能再次声明 `sdk`。
2. **TS 入口映射**：`package.json` 的 `helmx.main` 若声明编译产物后缀（`.js` / `.mjs` / `.cjs`），加载器会优先探测同目录同名 `.ts` / `.mts` / `.cts` 源码。`main` 路径越出插件目录（含符号链接逃逸）立即拒绝（`plugin_manifest_invalid`）。
3. **ID 字符集**：外部插件 `id` 仅允许 `[A-Za-z0-9_-]`，**禁止冒号 `:`** 及 `builtin:` / `core:` 前缀。
4. **`clientRoot` 与 `clientDist`**：`plugin.json` 优先级高于 `package.json#helmx`。若代码或清单均未声明 `clientRoot` 且不存在预编译目录，`clientRoot` 默认为插件根目录本身；若前端文件放在 `./client/` 下，务必同时在 `plugin.json` 和 `index.ts` 声明 `clientRoot: './client'`。预编译产物目录按代码 `prebuiltClientDir` > 清单 `clientDist` > 默认 `dist-client/` 解析，存在时直接校验并读取，不再触发运行期编译。
5. **`clientDependencies`**：声明前端 `client.tsx` 允许导入的第三方裸包名或子路径（如 `"dayjs"` 或 `"lodash/map"`，禁止相对路径或 `..`），宿主会映射为以插件目录为根的受控 `npmDependencies`（代码内手写 `npmDependencies` 对外部插件会被剥离）。请同步在 `package.json` 的 `dependencies` 中写明 SemVer 版本范围以便受管安装自动安装。
6. **`dependencies`**：声明插件间依赖的插件 ID 列表（如 `["builtin:workflow"]`），会在代码、 `plugin.json` 与 `package.json#helmx` 之间合并去重；与 `package.json` 顶层的 npm `dependencies` 语义完全分离。

## 后端开发：免构建 TypeScript 与核心能力

### 免构建 TypeScript 加载规则

外部加载器只接受 `export default`（或具名 `plugin`）的对象形式 `PluginDefinition`，不接受工厂函数：

- **转译机制**：宿主通过 Node `module.registerHooks` + 构建端口 `transformBackendTs` 按依赖闭包同步转译 `.ts` / `.tsx` / `.mts` / `.cts`；`import.meta.url` 指向插件目录内真实源文件路径。
- **相对导入兼容**：支持 TypeScript `NodeNext` 习惯写法（`.js` 自动映射 `.ts`/`.tsx`、无后缀映射 `.ts`/`.tsx`/`index.ts`）及带 `with { type: 'json' }` 的本地 JSON 导入；拒绝越出插件目录的 TS 符号链接逃逸。
- **包导入白名单**：允许导入插件自身 `node_modules` 中的 npm 包；对于 `@helmx/*` 仅放行公开契约包 `@helmx/protocol` 与 `@helmx/protocol/browser`（与宿主共享单例以保持 `HelmxError` 等原型一致），禁止导入 `@helmx/kernel`、`@helmx/hub`、`@helmx/env-io`、`@helmx/envfabric`、`@helmx/plugin-build`、`@helmx/plugins`、`@helmx/node` 等宿主内部包。
- **运行时不读 `tsconfig` `paths`**：`tsconfig.json` 中的 `paths` 仅服务编辑器与 `tsc --noEmit`；运行时代码内请勿使用自定义路径别名。
- **`definePlugin` 顶层禁调运行时宿主端口**：`helmx plugins doctor` 会在沙盒后端执行 `definePlugin(ctx)`，此时调用运行时 `ctx.host.*` 端口会直接报 `501 unsupported`。所有宿主查询或变更必须放进 `ctx.action`、`ctx.tool`、`ctx.route`、`ctx.service` 或 `ctx.hook` 回调中。

### 完整后端骨架示例

```typescript
import { s, type PluginDefinition } from '@helmx/protocol';

export default {
  id: 'release-notifier',
  name: { en: 'Release Notifier', 'zh-CN': '发布通知器' },
  version: '0.1.0',
  clientRoot: './client',
  definePlugin(ctx) {
    ctx.configSchema(s.object({
      webhookSecret: s.optional(s.string({
        'x-helmx': { secret: true, title: { en: 'Webhook Secret', 'zh-CN': '回调签名密钥' } },
      })),
      targetNode: s.string({
        format: 'node',
        default: 'local',
        'x-helmx': { title: { en: 'Target Node', 'zh-CN': '目标计算节点' } },
      }),
      delivery: s.optional(s.object({
        timeoutMs: s.integer({ minimum: 100, default: 5000, 'x-helmx': { widget: 'duration', unit: 'ms' } }),
        channels: s.array(s.string(), { default: [] }),
      })),
    }));

    // 2. 紧凑公开文档 + 高频按键 KV
    const summaryDoc = ctx.doc('summary', { totalRuns: 0 }, { public: true });
    const historyKv = ctx.kv<{ at: number; ok: boolean }>('release-logs');

    // 3. 五端复用动作
    ctx.action<{ tag: string }, { ok: boolean; recordedAt: number }>({
      id: 'record_release',
      description: 'Record a release tag and update dashboard stats',
      promptGuidelines: ['调用前确认 tag 非空，写入后向用户汇报精确时间戳。'],
      inputSchema: {
        type: 'object',
        properties: { tag: { type: 'string', minLength: 1 } },
        required: ['tag'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, recordedAt: { type: 'number' } },
        required: ['ok', 'recordedAt'],
        additionalProperties: false,
      },
      exposeAsTool: { name: 'record_release', replay: 'unsafe' },
      async handler(input) {
        const at = Date.now();
        historyKv.set(input.tag, { at, ok: true });
        summaryDoc.update((cur) => ({ totalRuns: cur.totalRuns + 1 }));
        await Promise.all([historyKv.flush(), summaryDoc.flush()]);
        return { ok: true, recordedAt: at };
      },
    });

    // 4. 后台服务与在途任务跟踪
    let activeSyncs = 0;
    ctx.service({
      id: 'sync-worker',
      async start() {},
      async stop() {},
      liveTasks: () => (activeSyncs > 0 ? [`sync:${activeSyncs}`] : []),
    });
  },
} satisfies PluginDefinition;
```

### `ctx.action`：五端复用、可见性与目录发现

一份 `ctx.action(spec)` 同步驱动 HTTP（`POST /api/actions/:pluginId/:actionId`）、CLI（`helmx <plugin> <action>`）、Agent Tool、Workflow DSL（`action('pluginId.actionId', input)`）与 Web UI（`callAction`）：

- **三种可见性（`visibility`，缺省 `'public'`）**：
  - `'public'`：五端全开放；未开启 `exposeAsTool` 且 `exposeToPrompt !== false` 时自动进入 `<available_actions>` 目录，模型按需通过 `run_action({ discover: true, query?, pluginId? })` 检索、`run_action({ actionId, describe: true })` 查看完整 Schema，再 `run_action({ actionId, input })` 调用。
  - `'ui'`：仅供 Web 界面 / HTTP（`callAction` 与 `GET /api/actions` 清单校验）及 `ctx.host.invokeAction` 使用；隐藏出 CLI 与 `<available_actions>`，拒绝 `run_action`、Workflow DSL 与 `exposeAsTool`。
  - `'internal'`：仅供插件间 `ctx.host.invokeAction`（宿主写入不可伪造的 `context.callerPluginId`）；不进入 `GET /api/actions`，拒绝 HTTP、`run_action`、Workflow DSL、`exposeAsTool` 与 `composer.completer`。
- **随动作提交文件**。声明 `acceptsFiles: true` 后，Web 可用 `callAction(id, input, { files })` 提交 `File[]`。HTTP 使用 `multipart/form-data`，一个 `action` 字段存放原 JSON 请求体，按顺序重复 `file` 字段。单文件上限 15 MiB，整次请求上限 61 MiB，其中 JSON 上限 1 MiB。宿主按原 Schema 校验输入，将文件交给处理函数的 `context.files`，由插件决定保存位置。未声明的动作拒收文件。
- **`exposeAsTool` 派生直投工具**：可设为 `true` 或 `{ name?, description?, replay?, formatOutput? }`。`handler` 仍返回符合 `outputSchema` 的原始结构化对象（保证 HTTP/CLI/Web/Workflow 契约一致），同时可通过 `formatOutput(input, output)` 为模型生成精简文本，通过 `presentationMetaSchema` + `projectPresentationMeta(input, output)` 为时间线卡片生成有界展示元数据。
- **`cli` 微调**：支持 `cli.command` 覆写命令段、`cli.hidden: true` 隐藏 CLI 入口、`cli.positional`（支持 `readFileInto` 自动把本地文件路径读取为 UTF-8 文本填入目标字段）、`cli.timeoutMs: 0` 禁用超时。
- **`idempotent: true` 与 `scope`**：只读或可安全重跑动作务必标 `idempotent: true`，工作流据此做前缀缓存与 `resume` 重跑；`scope` 同时约束模型目录、自省与执行（人工 HTTP/CLI 不受 `scope` 限制）。

### 资源操作与历史回执

在 `ctx.action` 的 `resource` 中声明 `kind`、`tick` 和同步 `resolve(input, context)`。返回从目标到所有者的非空 `ResourceRef[]`，首项的 `provider` 必须等于本插件 ID。定位器不做写入。处理器在异步预检后、实际提交前用 `context.assertResourceAccess` 复核。集合操作还需要在分页前逐项过滤，批量修改需要在首笔写入前核实受影响的全部对象。

操作只涉及宿主会话时，用 `const check = ctx.host.guardConversationAccess(id, tick)` 立即检查并固定项目归属，在异步等待后调用 `check()`。后台任务在入口捕获 `ctx.host.captureDelegation()`，只将委托写入私有存储。排队或重启后用 `ctx.host.withDelegation(delegation, operation)` 执行。原委托和当前请求的主体、动作白名单、会话限制、只读要求同时生效。存在多个发起会话时，无法按单一身份执行自操作保护的 Core 写操作会被拒绝。

公开 `ctx.doc` 和 `ctx.sessionDoc` 可提供同步 `project(value, conversationId?)`，返回当前订阅者有权读取的同类型视图。私有字段、委托以及需要异步计算的内容留在私有文档，必要时仅公开修订号，通过受控 Action 查询。公开文档的过滤应覆盖列表、角标和统计。跨资源的历史结果需要在产生数据时逐项调用宿主授权端口，挂载身份可变化的提供方还应实现 `RECEIPT_GUARD_CAPABILITY_ID`。同一批复核内可以按完整挂载身份复用 `verified` 集合，不能省略每个条目的读取检查。

用 `ctx.resourceInterface({ id, version, methods })` 把必需方法映射到本插件的 Action ID。在操作的 `resource.interface` 中声明 `id`、`version`、`method`。外部接口名以插件 ID 加点开头。其他实现方显式依赖声明者，注册时按同一限定名和类型核对方法的 Schema、操作权限、可见性、只读和幂等声明。

`contractVersion` 默认 1。`stable: true` 仅用于公开动作，HTTP 客户端按[目录引导契约](../cli/reference.md#action-契约-v1)调用。单个限定名同时提供一个执行版本。历史写处理器退出后，原提供方可用 `ctx.resourceReceipt({ contract, kind, resolve, assertCurrent })` 保留只读定位。位置型资源实现同步 `assertCurrent(resources)`，绑定或归属改变时抛错。宿主只给内置账本消费者返回规范链并允许其登记回执。详见[工作流恢复](../workflows/journaling-recovery.md)。

### `ctx.tool`：模型专用工具与三通道分离

对于无需五端映射的纯粹会话内模型机制，使用 `ctx.tool(spec)`：

- **三通道结果信封（`PluginToolResultEnvelope`）**：除直接返回纯字符串外，可返回 `{ output?, structuredOutput?, presentationMeta?, isError?, control? }`（禁止返回裸 `details` 键）：
  - `output`：字符串或文本块数组，进入模型上下文（超过 32 KiB 自动落盘为产物供 `read_artifact` 检索）。
  - `structuredOutput`：程序化机器消费结果，须声明 `structuredOutputSchema`，不自动镜像到持久化 `details` 或模型提示词。
  - `presentationMeta`：有界纯 JSON UI 重放元数据，须声明 `presentationMetaSchema`，持久化至 `pi.tool-result.model[0].details` 供 `toolView` 与时间线回放使用，**绝不进入模型上下文**。硬限制：**64 KiB UTF-8、深度 12、2000 节点**（拒绝原型键、循环引用、稀疏数组、`undefined`、非有限数字、函数与 BigInt）。
  - `control`：`{ handoff?, terminate? }`（不可与 `isError: true` 同用），供控制型工具交接或结束回合。
- **流式进度与中止补偿**：每次调用 `context.onUpdate({ output })` 只追加本次新增的进度文本。宿主按调用跨块脱敏，合并密集更新。运行中的 `ConversationLive.tools[].result` 是最近的文本快照，单次调用最多 4 KiB、64 行，同一会话并发调用合计最多 32 KiB。`execute` 单独返回最终结果。`ctx.tool` 的文本超过运行时窗口时保留尾部，大结果仍按原有规则转存附件。调用 `context.setAbortFallback({ output?, presentationMeta? })` 可登记用户主动中止时的兜底展示载荷。

### `ctx.route`：挂载 Web Standard HTTP 路由

`ctx.route({ method, path, public?, handler })` 挂载在 `/api/plugins/<encodeURIComponent(pluginId)>/routes<path>`：

- 支持 `GET | POST | PUT | PATCH | DELETE | HEAD`；`path` 必须以 `/` 开头且至少包含一段（禁止 `/` 或 `/api/*`、禁止 `?` 与 `#`）。
- 动态参数如 `/items/:id` 经解码后传入第二参数 `ctx.params.id`；静态路径优先匹配，同签名路由在注册期以 `400 validation_error` 拒绝。
- 默认校验 `HELMX_TOKEN`，仅对第三方 Webhook 回调等场景设置 `public: true`。
- **流式追踪与自动脱敏**：未闭合的流式响应体计入 `liveTasks`（阻塞停用直至 EOF/cancel）；当 `SecretStash` 激活时，响应自动脱敏（`text/*` / `text/event-stream` / `application/x-ndjson` 流式脱敏；JSON 在 4 MiB 内逐值脱敏、超限转流式；`gzip` / `deflate` / `br` 在 16 MiB 解压上限内先解压脱敏，未知编码报 `502`；二进制流零缓冲透传）。
- 前端统一通过 `usePluginContext().fetchRoute('/items/123')` 发起带鉴权头的请求（自动注入 Bearer Token 且不暴露给插件 JS）。

### 存储选型：`ctx.doc`、`ctx.sessionDoc` 与 `ctx.kv`

| 场景需求 | 选用接口 | 关键注意 |
| :--- | :--- | :--- |
| 全局配置视图、应用列表（< 2 MiB，需自动推到前端） | `ctx.doc(name, initial, { public: true })` | 写后如需向用户确认已持久化，必须 `await doc.flush()`；非持久化缓存传 `durable: false` |
| 单会话私有持久状态（1:1 绑定 `conversationId`，不推前端） | `ctx.sessionDoc(name, initial, { public: false, durable: true })` | **首选方案**：落盘 `helmx_plugin_session_docs`，内核删会话同事务原子级联清零（**即使插件停用也零残留**），写入时自动校验会话存在；禁止把单会话态塞入 `ctx.kv` / `ctx.doc` |
| 按会话隔离的面板数据、实时进度 | `ctx.sessionDoc(name, initial, { public: true, durable: false })` | 不进全局首帧，仅按 `(pluginId, name, conversationId)` 走专用 SSE；会话删除自动清理；禁与 `ctx.doc` 重名 |
| 跨会话聚合索引、聊天频道绑定、增量游标或全局大条目读写 | `ctx.kv<T>(namespace)` | 落盘 `helmx_plugin_kv`；单条上限 256 KiB UTF-8 JSON（`413 plugin_kv_too_large`）；支持 `list({ prefix, limit, cursor })`（`limit <= 1000`）；写入自动过 `SecretStash` 脱敏；停用保留、卸载清除；**若条目关联多个会话或落盘目录，必须同时实现 `conversation.deleted` 增量回收与 `service.reconcile()`（锁内二次复核）兜底对账** |

### 跨插件解耦协作

绝不直接 `import` 另一个插件的文件（每个插件拥有独立模块代数与热重载生命周期）。请选用以下四种受控通道之一：

1. **声明依赖 + 动作互调**：在清单与定义中声明 `dependencies: ['other-plugin']`，运行时调用 `await ctx.host.invokeAction('other-plugin', 'do_work', input)`（`other-plugin` 可将此类动作设为 `visibility: 'internal'`）。
2. **类型化能力共享**：提供方 `const release = ctx.provide<MyCap>('my.capability', impl)`；消费方 `ctx.consume<MyCap>('my.capability')` 或 `ctx.onCapabilityChanged('my.capability', listener)`（停用或回滚时自动释放）。
3. **宿主事件总线**：`await ctx.host.emitEvent('my-plugin:updated', payload, { broadcast: false })` 与 `ctx.host.onEvent('my-plugin:updated', handler)`（停用自动退订）。
4. **UI 子插槽**：使用 `PluginSlot` 与 `ctx.ui.slot`（见下文）。

### 接入 Omnibox 上下文搜索与空态推荐（`helmx.search`）

插件可通过能力总线注册 `HELMX_SEARCH_CAPABILITY_ID`（`'helmx.search'`），将业务资源接入 `Mod+K` 全局搜索与界面空态推荐（内核按声明式规则聚合，零插件 ID 硬编码）：

```typescript
import { HELMX_SEARCH_CAPABILITY_ID, type PluginSearchProvider } from '@helmx/protocol';

ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
  meta: {
    label: { en: 'My Resources', 'zh-CN': '我的资源' },
    icon: 'layers',
    // 可选：声明除自身 screen/plugins 外的领域界面亲和度（如 ['models'] 或 ['nodes']）
    surfaces: ['models'],
  },
  search(input, signal) {
    if (signal.aborted) return [];
    // input 携带 query / limit / locale? / conversationId? / surface?: OmniboxSurfaceContext
    // 可读取 input.surface?.entityId 或 input.surface?.params 对当前上下文适度加权，并在摘要输出前调用 ctx.host.redact
    return [];
  },
  suggest(input, signal) {
    if (signal.aborted) return [];
    // 仅在当前激活界面命中 primary（自身 screen/plugins）或 domain（meta.surfaces）亲和度时由 GET /api/omnibox/suggest 触发
    // input 含必填 surface: OmniboxSurfaceContext 与 limit / locale? / conversationId?
    return [];
  },
});
```

- **界面亲和度与限额**：当用户位于本插件的 `screen` 或 `plugins` 详情界面时自动命中 `'primary'` 亲和度（默认单插件返回上限提升至 12，正常为 8；`contextOnly` 模式下上限最高 24）；声明了 `meta.surfaces` 且命中当前 `surface.kind` 时获得 `'domain'` 亲和度。
- **超时、脱敏与停用净身**：提供方每次调用受超时信号 `signal` 保护（默认 `200ms`），务必检查 `signal.aborted` 并在返回前对敏感文本调用 `ctx.host.redact`（内核亦会执行响应校验与 `SecretStash` 兜底脱敏）；插件停用后能力自动释放，Web 侧 SWR 推荐缓存即时失效。

## 前端开发：`client.tsx` 单轨、UI HIG 与宿主插槽

### 双共享模块与编译边界

所有前端 UI 扩展点统一走 `client.tsx` React 组件单轨。编译时 `@helmx/plugin-build` 将以下模块虚拟化为宿主全局变量（与宿主共享唯一一份 React 与上下文，**严禁导入 `/pure` 子路径或自打包 React**）：

| 包 | 角色 | 典型导出（完整签名见 `.helmx/types/`） |
| :--- | :--- | :--- |
| `@helmx/ui`（`UI_SHARED_EXPORTS`） | 独立 Quiet Surface 设计系统，零插件运行时依赖 | **外壳与布局**：`Screen`、`useScreenSidebarHosted`、`ScreenSection`（支持 `persistKey` / `persistTier`）、`ScreenToolbar`、`MasterDetail`、`BatchBar`、`DataTable`、`KvGrid`、`DockTray`、`DockTrayRow`、`ZoomPanStage`<br>**控件与表单**：`EditorActions`、`Button`、`IconButton`、`Input`、`Textarea`、`MarkdownEditor` / `preloadMarkdownEditorRuntime` / `createMarkdownEditorLoader`、`Field`、`HelperText`、`ErrorText`、`Switch`、`Checkbox`、`Select`、`MultiSelect`、`SearchBox`、`Tabs` / `TabsList` / `TabsTrigger` / `TabsContent` / `TabCount`、`SegmentedControl`、`TabStrip`（含 `tab-strip-model` 辅助函数）、`Badge`、`Kbd`、`MonoId`、`StatusLight`<br>**浮层与状态**：`Dialog` / `ModalDialog`、`Popover`（含 `PopoverHeader` / `PopoverItem` / `useListKeyboardNav`）、`Tooltip`、`DropdownMenu`、`AlertDialog` / `ConfirmDialog`、`ViewBoundary`、`Callout`、`EmptyState`、`LoadingState`<br>**客户端 UI 状态持久化**：`UiStateScope`、`usePersistedState`<br>**工具与多语言**：`HelmxIcon`、`CopyButton`、`copyToClipboard`、`UiScope`、`UiLocaleProvider` / `useUiLocale` / `useUiTranslator`、`formatTime` / `formatCompactTimestamp` / `formatDurationMs` / `formatStopwatchMs` / `formatOffsetMs` / `resolveConversationTiming` / `formatBytes` |
| `@helmx/plugin-client`（`PLUGIN_CLIENT_SHARED_EXPORTS`） | 插件运行时 Hooks、插槽与宿主耦合组件（与 `@helmx/ui` 严格不相交） | **上下文与动作**：`usePluginContext`（`callAction / fetchRoute / submitInput / openScreen / openSplitScreen / openAgentStandby / openConversationInSplit / openArtifact / openWorkspaceFile / openWorkbench / closeWorkbench / notify / getPluginDoc / getPluginSessionDoc / theme / locale / translate / composer`）、`usePluginAction`、`usePluginLocale` / `usePluginTranslator`、`useSharedNowMs`<br>**文档与宿主切片**：`usePluginDoc` / `usePluginDocState`、`usePluginSessionDoc` / `usePluginSessionDocState`、`useConversationWorkingSet` / `useConversationSummaries` / `useConversation` / `useConversationQuery`、`usePlugins`、`usePluginConfig`（不含 `secret: true` 字段）、`useHostModels` / `useHostNodes` / `useHostProfiles`（严格区分 `undefined` 与 `[]`）<br>**视图、时间线与输入区**：`useScreenParams`、`useScreenDialog`、`useTimelineToolCalls`、`usePanelShortcut`、`useComposerCommand`<br>**宿主组件与插槽**：`ModelPickerControl`、`formatModelShortName`、`resolveEffectiveThinkingLevel`、`resolveDefaultChainThinkingLevel`、`MarkdownView`、`MarkdownText`、`CodeBlockView`、`ToolCallDetails`、`PluginSlot`、`PluginScope` |

`useConversationWorkingSet()` 订阅宿主当前保留的实时工作集。会话可能因为空闲而被移出工作集，不能据此判断会话已删除。宿主端口使用 `getConversationWorkingSet()` 和 `subscribeConversationWorkingSet(listener)`。

需要按条件查找历史会话时，使用 `useConversationQuery(query, revision?)`。例如 `useConversationQuery({ scope: 'groups:builtin:projects/directory/personal' })` 查询个人空间。省略 `scope` 查询全部项目。默认每次读取 50 条顶层会话，覆盖人类和自动化来源。传 `undefined` 暂停查询，目录归属变化时传入新的 `revision`。宿主处理游标、跨组续读、重连和失效重试。组件可使用 `rows`、`pending`、`error`、`retry()` 和可选的 `previous()`、`next()`。本地过滤后即使本页没有可选项，仍应允许翻页。

已知会话 ID 时，使用 `useConversationSummaries([sourceId, targetId])`。通过 `byId.get(id)` 读取 `summary`、请求错误 `loadError` 或已确认缺失的 `missing`。`byId` 没有该 ID 表示结果尚未确定。重复 ID 共用订阅，空数组无需请求。宿主先读取 SSE 摘要，再按需合批，每批最多 32 个 ID。明确删除事件、完整快照或同一 `bootId` 下 `seq` 至少达到快照水位的完整按 ID 响应可以确认缺失。稀疏快照、分页结果和读取失败均不能确认删除。最后一个订阅释放时，宿主回收按需读取的结果。单个 ID 可使用 `useConversation(id, { includeDetail: false })`，调用 `reload()` 可重试摘要请求。

`usePluginSessionDocState` 在订阅中断时返回 `status: 'error'`，正常切换订阅流时返回 `status: 'loading'`。两种情况下都保留上次确认的 `data`，收到当前流的有效文档后恢复 `ready`。`usePluginSessionDoc` 直接返回快照数据。需要依据当前文档执行操作时，检查 `status === 'ready'`。服务端删除文档时返回初始值。插件停用、会话删除或文档访问被明确拒绝时，宿主清除对应快照。

`ctx.openArtifact(artifactId)` 与 `ctx.openWorkspaceFile({ path })` 共享宿主的预览策略。会话里默认弹窗，工作台里默认使用可替换的预览标签。需要明确指定时传 `mode`，可选 `'modal'`、`'preview'` 和 `'pinned'`。普通会话链接用 `useConversationLink()`，临时查看用 `useConversationPreview()`。两者在会话预览中沿同一弹窗逐级打开，支持返回。需要在预览外默认分屏时，用 `useConversationPreview(ctx.openConversationInSplit)`。操作会删除来源并创建替代会话时，调用 `useConversationReplacement(预览外的打开回调)` 返回的函数，直接传入解析为新会话编号的 Promise。宿主在请求期间保留当前预览，成功后原位替换该层。明确离开预览时调用 `ctx.openScreen`、`ctx.openSplitScreen`、`ctx.openConversationInSplit`、`ctx.openWorkbench` 或 `ctx.openAgentStandby`，宿主统一处理预览的关闭。插件只需管理自己创建的局部弹窗。

### UI HIG 核心守则

外部微应用与内置页面遵守同一套 Quiet Surface Human Interface Guidelines（详细示例见 `plugin-dev` 技能的 `references/ui-hig.md` 与 `references/ui-patterns.md`）：

1. **零 Emoji 与 Fast Refresh**：界面文案、空状态、标题与图标严禁出现 Emoji，图标统一用 `<HelmxIcon name="..." />`（lucide 线性图标名）；`.tsx` 文件只导出 React 组件与 TypeScript 类型。
2. **三档控件高度齐平**：同一行并排控件必须使用同一档位——`md`（32px，弹窗表单）、`sm`（28px，顶栏、`ScreenToolbar`、窄面板）、`xs`（22px，列表行尾微操作、输入区交互胶囊 `.helmx-toolbar-pill`）。
3. **5 变体 `Button` 与唯一主按钮**：`secondary`（`Button` 默认） / `primary`（每个视觉焦点区至多 1 个，放最右） / `ghost`（`IconButton` 默认） / `danger`（不可逆操作必须套 `<ConfirmDialog danger />`） / `inline`。**禁止写 `variant="default"`**。
4. **物理位置驱动的选型**：
   - `Tabs(variant="underline")` + `<TabsList scrollable>` **仅用于**容器内的固定分隔标签栏；
   - 2-5 个互斥模式用 `SegmentedControl(size="sm")` 或 `Tabs(variant="segmented")`；
   - 多状态过滤带计数用 `Tabs(variant="pills", size="sm")` + `<TabCount>`；
   - 5+ 选项用 Radix `Select` / `MultiSelect`；**全仓严禁原生 `<select>` 与 `<input type="search">`**（搜索框一律用 `SearchBox`）。
5. **单层 `<Screen toolbar>` 与响应式详情弹窗**。筛选和搜索放到 `<ScreenToolbar>`，创建按钮放到 `<Screen actions>`。业务详情与表单使用 `<ModalDialog>`，桌面居中，手机端自动从底部打开。复杂表单选 `size="lg"`。阅读预览用 `allowFullscreen` 支持原位全屏与还原，用 `mobilePreview` 支持手机上快速收起和恢复。文件、产物等可独立打开的内容可提供「在工作台打开」。通过 `useScreenDialog` 同步 Hash。管理目录留在 `<Screen>`。
6. **5 种舞台原型与工作台自适应**：`List` + `ListRow`（规则/触发器/窄面板列表）、`CardGrid` + `SelectCard`（目录网格，标签放 `children` 内用锐角 `<Badge>`）、`ScreenSection(collapsible)` + `BatchBar`（分组治理面板）、`DataTable`（窄面板 `< 560px` 内不超过 3 列）、`Screen(layout="full-bleed")` + `MasterDetail`（Diff/画布/双栏）。右侧工作台 `workbenchPanel` 可按信息密度声明 `layout: 'padded' | 'full-bleed'`、`preferredWidth: 'compact' | 'wide'`（宽面板默认 50% 分栏，配合 `@container` 随容器宽度自适应布局，无需另建独立弹窗），并可通过可选 `purpose: 'workspace-changes'` 显式声明宿主可发现的语义能力。

外部插件可直接从 `@helmx/ui` 导入 `EditorActions`。`<EditorActions onSave={save} />` 默认只显示本地化的「保存」。传 `saving` 表示提交中，传 `saveDisabled` 表示当前内容不可提交。需要取消、删除时再传 `onCancel`、`remove`。只读对象可省略 `onSave`，用 `leading` 放「恢复」等操作。当前对象明确时只写动词，确认框正文写清具体对象和影响。核对影响期间可给 `ConfirmDialog` 传 `confirmDisabled`，仍允许取消。普通表单用 `onSave="submit"` 交给表单的 `onSubmit`。独立设置页在 `Screen` 末尾放置带 `sticky` 的操作栏。只保存某个分区时就近放置，可用 `saveLabel` 标明范围。插件负责校验、删除确认和写入。未修改时禁用保存。有草稿的弹窗传 `dirty` 并在 `onClose` 中确认放弃。提交中通过 `closeDisabled` 防止误关。保存失败时保留输入。外部刷新只更新未编辑字段。需要明确分隔的配置组用 `Card variant="subtle"`。表单和列表混排时用同级 `ScreenSection`，通过 `count` 和 `actions` 展示数量及分区操作。短表单直接用 `Stack gap="md"` 和 `Field`，标签在控件上方。

### 完整微应用前端示例（`Screen` + `ModalDialog`）

```tsx
import { useMemo, useState, type ReactNode } from 'react';
import type { ScreenProps } from '@helmx/protocol/browser';
import {
  Badge,
  Button,
  EditorActions,
  ModalDialog,
  EmptyState,
  Field,
  Input,
  List,
  ListRow,
  LoadingState,
  Screen,
  ScreenToolbar,
  SearchBox,
  Stack,
} from '@helmx/ui';
import {
  usePluginAction,
  usePluginContext,
  usePluginDocState,
  useScreenDialog,
} from '@helmx/plugin-client';

interface Item {
  id: string;
  title: string;
  done: boolean;
}

export function MainScreen(props: Partial<ScreenProps>): ReactNode {
  const ctx = usePluginContext();
  const docState = usePluginDocState<{ list: Item[] }>('items');
  const actions = usePluginAction({ notifyError: true });
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState('');

  const list = docState.data?.list ?? [];
  const dialog = useScreenDialog({
    param: 'item',
    createParam: 'create',
    hasItem: (id) => docState.status === 'loading' || list.some((it) => it.id === id),
    scope: props,
  });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q === '' ? list : list.filter((it) => it.title.toLowerCase().includes(q));
  }, [list, query]);

  const selected = dialog.itemId !== undefined ? list.find((it) => it.id === dialog.itemId) : undefined;

  const handleCreate = async (): Promise<void> => {
    const title = draft.trim();
    if (title === '') return;
    const ok = await actions.run('add_item', { title }, { key: 'add_item' });
    if (ok !== undefined) {
      setDraft('');
      ctx.notify('已添加条目');
      dialog.close();
    }
  };

  return (
    <Screen
      layout="contained"
      title="Task Desk"
      actions={
        <Button variant="primary" size="sm" icon="plus" onClick={() => dialog.openCreate()}>
          <span className="pane-action-label">新建</span>
        </Button>
      }
      toolbar={
        <ScreenToolbar
          label="搜索过滤"
          actions={
            <SearchBox
              variant="toolbar"
              size="sm"
              value={query}
              onChange={setQuery}
              placeholder="搜索条目..."
              ariaLabel="搜索条目"
            />
          }
        />
      }
    >
      {docState.status === 'loading' ? (
        <LoadingState label="加载中..." />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon="list-checks"
          title={list.length === 0 ? '暂无条目' : '没有匹配条目'}
          action={
            list.length === 0 ? (
              <Button variant="primary" size="sm" icon="plus" onClick={() => dialog.openCreate()}>
                新建条目
              </Button>
            ) : undefined
          }
        />
      ) : (
        <List label="条目列表">
          {filtered.map((item) => (
            <ListRow
              key={item.id}
              selected={dialog.itemId === item.id}
              title={item.title}
              trailing={<Badge tone={item.done ? 'ok' : 'neutral'}>{item.done ? '已完成' : '待办'}</Badge>}
              onSelect={() => dialog.openItem(item.id)}
            />
          ))}
        </List>
      )}

      <ModalDialog
        {...dialog.dialogProps}
        closeWatcher={false}
        initialFocus={dialog.creating ? 'first-field' : 'container'}
        closeDisabled={actions.pending}
        onSubmit={dialog.creating && !actions.pending ? () => void handleCreate() : undefined}
        title={dialog.creating ? '新建条目' : (selected?.title ?? '条目详情')}
        footer={
          dialog.creating ? (
            <EditorActions onCancel={() => dialog.close()} onSave={handleCreate} saveLabel="创建"
              saving={actions.pendingKey === 'add_item'} busy={actions.pending} saveDisabled={!draft.trim()} />
          ) : undefined
        }
      >
        {dialog.creating ? (
          <Stack gap="md">
            <Field label="标题" required>
              <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="输入任务标题" />
            </Field>
          </Stack>
        ) : selected !== undefined ? (
          <Stack gap="md">
            <Badge tone={selected.done ? 'ok' : 'neutral'}>{selected.done ? '已完成' : '待办'}</Badge>
          </Stack>
        ) : null}
      </ModalDialog>
    </Screen>
  );
}
```

### 客户端 UI 状态持久化（`usePersistedState` 与 `<UiStateScope>`）

插件 `client.tsx` **严禁直接读写裸 `window.localStorage` 或 `window.sessionStorage`**。浏览器端视图偏好、筛选/搜索状态、折叠态与工作台选中项等交互态统一使用 `@helmx/ui` 导出的 `usePersistedState` 与 `<UiStateScope>`（需跨设备共享或由后端消费的业务数据仍使用 `ctx.doc` / `ctx.sessionDoc` / `ctx.kv`）：

```tsx
import { type ReactNode } from 'react';
import { Button, SearchBox, SegmentedControl, Stack, UiStateScope, usePersistedState } from '@helmx/ui';

type ViewMode = 'preview' | 'diff';

export function MyWorkbenchPanel({ conversationId }: { conversationId: number }): ReactNode {
  return (
    <UiStateScope scopeKey={`conv:${conversationId}`}>
      <PanelBody />
    </UiStateScope>
  );
}

function PanelBody(): ReactNode {
  const [viewMode, setViewMode] = usePersistedState<ViewMode>('view-mode', 'preview', {
    tier: 'local',
    parse: (raw): ViewMode | undefined => (raw === 'preview' || raw === 'diff' ? raw : undefined),
  });
  const [query, setQuery, clearQuery] = usePersistedState<string>('search-query', '', {
    tier: 'session',
    debounceMs: 250,
    parse: (raw): string | undefined => (typeof raw === 'string' ? raw : undefined),
  });

  return (
    <Stack gap="sm">
      <SegmentedControl
        size="sm"
        value={viewMode}
        onValueChange={setViewMode}
        items={[
          { value: 'preview', label: '预览' },
          { value: 'diff', label: '差异' },
        ]}
      />
      <SearchBox size="sm" value={query} onChange={setQuery} placeholder="过滤当前会话条目..." ariaLabel="过滤条目" />
      {/* 主动重置时同步调用 clearQuery()，立即取消防抖定时器并删除存储键 */}
      <Button variant="ghost" size="sm" onClick={clearQuery}>重置筛选</Button>
    </Stack>
  );
}
```

关键契约与不变量：

1. **宿主自动沙箱隔离（`lockOwner`）**：宿主挂载插件组件时会自动包一层 `<UiStateScope owner="plugin:<pluginId>" lockOwner>`。`lockOwner` 是单向锁——插件内部无法通过 `options.owner` 或嵌套 `<UiStateScope owner="...">` 篡改命名空间，仅可向下细分 `scopeKey`，保证各插件之间及插件与宿主之间零键冲突。
2. **三档持久化层级（`tier`）**：
   - `'session'`：仅写当前浏览器标签页 `sessionStorage`（适用于搜索词、临时树展开态、单窗口工作台选中项，刷新保留、关闭标签页自动归零）；
   - `'local'`（默认）：仅写跨标签页 `localStorage`（适用于筛选偏好、分组折叠、固定标签、显示模式等持久视图状态）；
   - `'hybrid'`：双写 `sessionStorage` + `localStorage`，读取优先 `sessionStorage`、缺失回落 `localStorage`（仅在需要多标签独立分叉且新标签继承基线时选用；常规插件视图优先使用 `'session'` 或 `'local'`）。
3. **会话删除自动 GC（`scopeKey: 'conv:<id>'`）与登出全清**：绑定单个会话的状态将 `scopeKey` 设为 `` `conv:${conversationId}` ``（可直接在 `usePersistedState` 选项传入，也可由外层 `<UiStateScope>` 统一注入）。该会话被删除时，宿主自动调用 `evictScope('conv:<id>')` 级联回收全部关联条目；用户登出时，宿主自动调用 `clearAll()` 清空所有客户端 UI 状态。
4. **`parse` 运行时守卫**：每次反序列化都会经 `parse(raw)` 校验；返回 `undefined` 或抛错时安全回落至 `initialValue`，防止版本结构变化或脏数据导致组件崩溃。
5. **32 KiB 上限与 LRU 淘汰**：单条序列化值默认上限 **32 KiB UTF-8**（`maxBytes`）；超限时值仅保留在内存态且同步清除磁盘旧副本（既不触发存储配额错误，也不在刷新后复活旧数据）。带 `scopeKey` 的条目按 `(owner, key)` 维度执行 `maxScopes`（默认 30）LRU 淘汰。
6. **防僵尸 `clear()` 与降级行为**：`debounceMs` 防抖写入会在 `pagehide` / `visibilitychange(hidden)` 时自动刷盘；重置或清空状态时调用返回的第三个函数 `clear()`，会**同步取消在途防抖定时器并立即删除存储键**，彻底避免清空后立即刷新导致旧值复活。支持 `enabled: false` 按条件关闭持久化（如分屏预览态）；在无 `<UiStateProvider>` 的单测或 SSR 环境中自动退化为普通 React `useState`。可折叠区块可直接通过 `<ScreenSection collapsible persistKey="..." persistTier="local">` 复用同一基座。

### 会话创建与项目归属

`ctx.host.createConversation` 使用通用 `ConversationInit`。在指定项目创建顶层会话时传 `scope: { pluginId: 'builtin:projects', id: projectId }`。可用 `workspaceId` 选择该项目的工作区，与显式 `nodeId` 或 `cwd` 互斥。沿用来源项目时显式传递其范围。没有项目上下文时进入个人空间。角色仅提供身份、能力、文件和引用，执行位置由会话保存。

会话分组通过 `conversationGroups.membershipDoc` 和 `membershipField` 指明持久 `sessionDoc` 及组 ID 字段。项目归属在登记根会话时写入，子会话沿父链解析。项目页「移入会话」用 `builtin:projects.move_candidates` 查询候选。确认后调用 `builtin:projects.move`，传 `{ conversationId, fromProjectId, projectId }`。禁止通过首发补写归属。`core:plugins.group_memberships` 每次读取最多 100 个 ID。目录不可读时报 `conversation_directory_unavailable`。按范围删除时，宿主保护校验所用的根归属，冲突写入报 `conversation_scope_reserved`。

首发时携带草稿预期项目，仅用于校验。选择模型、设置思考等级、上传附件或按范围删除时，`expectedScope` 使用查询范围 `groups:<plugin>/<doc>/<group>`，不得传 `null`。子会话按根会话当前归属校验。归属不匹配时返回 `409 conversation_scope_changed`。

- `PATCH /api/conversations/:id`（`core:conversations.update`）在请求体中接收 `expectedScope`。设置或清除 `model`、`thinkingLevel` 中的任一项或两项时，宿主在提交前复核归属。修改标签、置顶、已读、错误状态以及删除会话时也可指定范围。
- `POST /api/conversations/:id/artifacts?expectedScope=<scope>` 接收单个 URL 编码的范围，二进制和 JSON 上传共用此参数。空值、格式错误或重复参数返回 `400 validation_error`。宿主在写文件前和异步写入完成后、登记元数据前各复核一次。第二次复核失败时，宿主删除本次写入的文件，保留已有产物。

### 宿主保留插槽（`HOST_SLOT_CATALOG`）

通过 `ctx.ui.slot({ id, target, order?, priority?, client })` 可把组件精确注入宿主的保留扩展区（定义于 `packages/protocol/src/ui.ts`；这些虚拟目标名不对应同名内置插件）：

| 协议常量 | 目标标识 | 会话上下文 | 组件接收 Props 与使用纪律 |
| :--- | :--- | :--- | :--- |
| `PROFILE_DETAIL_SECTION_SLOT` | `builtin:profile/detail-section` | `none` | `ProfileDetailSlotProps` (`{ profileId, isNew, disabled, registerEditSection? }`) |
| `MODEL_PROVIDER_DETAIL_SECTION_SLOT` | `builtin:model/provider-detail-section` | `none` | `ModelProviderDetailSlotProps` (`{ providerId, pluginId?, isDynamic, isNew, registerEditSection? }`)；新建自定义供应商或含密钥字段时保持克制，不直接回显 API Key |
| `NODE_DETAIL_SECTION_SLOT` | `builtin:node/detail-section` | `none` | `NodeDetailSlotProps` (`{ nodeId, isLocal, isOnline, isNew }`)；不接收或泄露节点接入令牌，新建节点表单应跳过 |
| `SKILL_CATALOG_SLOT` | `builtin:skill/catalog` | `none` | `SkillCatalogSlotProps` 在 `center` 模式接收未过滤的 `skills`、`scope` 和 `revision`，在 `preview` 模式只接收当前技能。两种模式都能在布局效果中调用 `registerFiles` 登记按技能 ID 和相对路径索引的文件分组，返回注销函数。已分组的文件单独计数。 |
| `SKILL_BADGE_SLOT` | `builtin:skill/badge` | `none` | `SkillBadgeSlotProps` 接收 `scope`、`skill` 和 `placement`（`card` 或 `detail`）。只展示徽标，复用目录查询结果。 |
| `SKILL_DETAIL_SECTION_SLOT` | `builtin:skill/detail-section` | `none` | `SkillDetailSlotProps` 接收 `scope` 和 `skill`，在详情弹窗展示附加信息和操作。 |
| `COMPOSER_STATUS_SLOT` | `builtin:composer/status` | `optional` | `ComposerStatusSlotProps`（已持久化会话传 `conversation` + `composer`，待命页草稿传 `effectiveModel` + `profileId`）；只读指标用纯文本。可点击指标用 `.helmx-toolbar-pill` 直接显示读数，详情放在 Popover。容量告警和异常使用对应的状态色或状态点 |
| `COMPOSER_SCOPE_SLOT` | `builtin:composer/scope` | `none` | `ComposerScopePickerSlotProps`，新话题角色左侧的范围选择器，单项，支持 `toggle-scope-picker` |
| `COMPOSER_TOOLBAR_SLOT` | `builtin:composer/toolbar` | `optional` | `ComposerToolbarSlotProps`（含 `draftMeta`、`setDraftMeta`、`disabled`）；仅放紧凑激活态胶囊或微控件 |
| `COMPOSER_MENU_SLOT` | `builtin:composer/menu` | `optional` | `ComposerMenuSlotProps`（在 `ComposerToolbarSlotProps` 基础上增加 `onCloseMenu`）；挂载进输入框 `+` 菜单，优先用 `<DropdownMenuItem>` |
| `COMPOSER_ENV_SLOT` | `builtin:composer/environment` | `required` | `ComposerEnvSlotProps` 提供 `conversationId`、`nodeId`、`cwd` 和 `offline`。环境锁定后可返回只读 `<Badge>`，宿主同时显示目录。无内容时返回 `null`。 |
| `COMPOSER_DOCK_SLOT` | `builtin:composer/dock` | `required` | `ComposerScopeProps` (`{ conversation, composer }`)；显示在输入框上方、AskDock 之上，无内容时返回 `null` 归零高度 |
| `CONVERSATION_HEADER_SLOT` | `builtin:conversation/header` | `required` | `ConversationHeaderSlotProps` 接收当前会话、`isSplit`、`mobile` 和 `menuOpen`。在菜单打开期间通过副作用调用 `registerMenuItems(items)`，将返回值用作清理函数。后续确认弹窗放在标题组件内，菜单关闭时仍可操作。 |
| `CONVERSATION_THREADS_SLOT` | `builtin:conversation/threads` | `required` | `ConversationThreadsSlotProps` 在 `header` 模式用 `registerAnchors` 登记来源，在 `inline` 按条目或调用 ID 显示关联内容，`header` 与 `changes` 用 `registerChanges` 登记关联会话、来源和已展示结果的完成序号。跨范围或归属未确认的关系标记 `restricted`。宿主从总览执行树计算会话状态和分组。宿主提供面板标题旁的 `actionsOutlet`、各会话卡片的 `outlets` 和卡片标题旁的 `cardActions`。后两者按会话编号索引，仅在卡片挂载时可用。插件可用 portal 展示面板操作和事项，预览和编辑器留在插槽内。`representedAsks` 以请求 ID 映射到来源会话 ID，两者都匹配时由宿主显示请求摘要和跳转入口。两个模式登记相同的关系。角标只统计本会话关联中未查看的完成结果，状态灯提示异常、待处理和进行中的工作。`ConversationRelation` 可传入同范围的 `activity`（`needs_attention`、`running` 或 `idle`）、`requestCount` 和 `failed`。宿主根据会话本身的未读状态和当前查看范围判断是否显示「已完成」。所有注册效果返回注销函数。 |
| `CONVERSATION_SELECTION_SLOT` | `builtin:conversation/selection` | `required` | `ConversationSelectionSlotProps` 提供选中文字和可确定的来源条目。用 `registerActions` 登记选区操作，清理时注销。 |
| `OVERVIEW_CARD_META_SLOT` | `builtin:overview/card-meta` | `required` | `OverviewCardMetaSlotProps` (`{ rootConversation, memberIds }`)；与目录和子会话数量同行，仅放只读徽章/跳转胶囊 |
| `OVERVIEW_CARD_PROGRESS_SLOT` | `builtin:overview/card-progress` | `required` | `OverviewCardProgressSlotProps` 提供卡片正在展示执行动态的 `conversation`。独占一行，取首个启用且适用的贡献。无可展示进度时返回 `null`。 |
| `PREVIEW_TOOLBAR_SLOT` | `builtin:preview/toolbar` | `optional` | `PreviewToolbarSlotProps` (`{ source, name, mime, markdown, loaded, textExceeded?, surface, onFeedback? }`)。挂载在产物与工作区文件预览工具栏，仅放 `sm (28px)` 动作按钮。弹窗提供 `onFeedback(message, tone, body?)`，调用它可就地显示操作结果或错误。内联预览可使用 `ctx.notify` |
| `REFERENCE_PREVIEW_SLOT` | `builtin:preview/reference` | `optional` | `ReferencePreviewSlotProps` (`{ reference, onClose, onOpenInWorkbench? }`)。由引用的 `provider` 挂载内容，宿主管理弹窗。用 `onClose(navigate?)` 交接导航和焦点。回调 `onOpenInWorkbench` 可用时，调用它关闭预览并打开 `reference.target`。 |

输入框「＋」只放常用操作。`ctx.ui.command` 声明 `slash` 即可通过「全部命令」搜索，普通命令不会自动出现在「＋」。需要单独显示开关时使用 `COMPOSER_MENU_SLOT`。需要弹窗编辑已有正文或划词内容时，使用 `CONVERSATION_SELECTION_SLOT` 并按 `surface` 区分 `draft` 与 `selection`。会话管理动作使用 `CONVERSATION_HEADER_SLOT` 的 `registerMenuItems`。

需要在「＋」直接提交当前问题的命令可声明 `composerDraft: true`，同时声明 `requiresClient: true`、`slash`、`acceptsArgs: true` 和 `argField`。通过 `useComposerCommand` 处理，返回真实请求的 Promise。`meta.args` 是正文或显式命令的参数。`meta.draft` 提供角色、原始归属、附件 ID、引用和模型参数。只有显式输入命令时才解释参数中的角色语法。处理器应在请求被接受后才完成，失败时抛错。宿主在等待期间阻止重复提交，成功后清理已提交内容。空参数仍按恢复或预填规则处理。

同一技能中心的三个挂点共享 `scope` 对象，主屏、分屏和不同节点各自隔离。插件在目录挂点用 `scope.target` 发起一次批量查询，`revision` 变化时刷新。切换筛选条件或打开详情复用本次结果。插件停用时，挂点卸载并撤销文件分组。

### `settingsPanel` 只放真正的设置，不重复导航

角色详情、模型供应商详情与插件设置面板共享 `@helmx/protocol/browser` 的 `EditorSectionProps`。独立保存的分区通过 `useEffect(() => state ? registerEditSection?.(state) : undefined, [state, registerEditSection])` 登记状态。`state` 为 `dirty` 时关闭需要确认，`busy` 时禁止关闭。其余时间设为 `null`，React 在状态切换和卸载时释放登记。宿主的「保存」只提交主表单。

`ctx.ui.settingsPanel` 渲染在插件中心详情弹窗的配置区。插件详情顶部已有「打开视图 / 右屏打开」直达 `ctx.ui.screen`，因此**不要注册只含计数概览 + 「打开管理页」按钮的设置面板**（同屏重复导航）；管理页本身就是入口，模型档位、端口映射、触发器与外部 ACP 代理均只保留管理页。`settingsPanel` 仅用于真正落在插件详情里的设置，例如终端的本地偏好（字号、主题、按键栏）。与模型网关相关的状态 / 配额面板只挂在 `MODEL_PROVIDER_DETAIL_SECTION_SLOT`（模型中心供应商抽屉）一处，插件详情由宿主按清单 `providers` 自动提供「模型中心：<供应商>」链接：内核清单只投影当前激活注册（停用时 providers 为空），因此宿主在插件激活态翻转时重新读取清单并丢弃在途旧响应，初始停用的插件在同一抽屉内启用后入口即出现、停用即时消失；跳转经所属中心的 `navigate` 传递，右侧分屏内保持同面板，不替换主屏。

### 插件命令、快捷键（`Ctrl+.` 等）与待命页对齐（Standby Parity）

通过 `ctx.ui.command` 注册的命令可同时进入 `Mod+K` 命令面板、`/` 斜杠菜单与快捷键总览（`Mod+/`）：

```typescript
ctx.ui.command({
  id: 'toggle-feature',
  title: { en: 'Toggle Feature', 'zh-CN': '切换功能模式' },
  slash: 'myfeature',
  shortcut: 'Ctrl+.',
  actionId: 'toggle',
  scope: { ownedBy: 'human', topLevelOnly: true },
});
```

- **快捷键格式与校验**：必须为单个组合键 `<Mod|Ctrl>[+Alt][+Shift]+<Key>`（上限 32 字符；`<Key>` 支持 `A-Z`、`0-9` 及标点 `` . , / ; [ ] ' ` - = \ ``）。
- **宿主保留组合禁占**：`RESERVED_PLUGIN_COMMAND_SHORTCUTS`（`Mod+K`、`Mod+/`、`Mod+J`、`Mod+I`、`Mod+B`、`Mod+G`、`Mod+Shift+O`、`Ctrl+;`、`Ctrl+Shift+;`、`Ctrl+L`、`Ctrl+O`）不可占用，注册期按冲突桶拦截（由于在 Linux/Windows 上 `Mod` 解析为 `Ctrl`，同修饰键与物理键的 `Mod+*` 与 `Ctrl+*` 视为冲突）。
- **IME 防误触**：全局派发使用 `matchesPluginCommandShortcut`，在 `event.isComposing` 期间抑制触发，并兼容中文输入法下按 `event.code`（如 `Period`、`KeyP`）精确匹配。
- **待命页（Standby）完全对齐**：在新建话题未发送首条消息的待命页（`#/a/<profileId>`），宿主构造 `standbyScopeTarget`（`{ profileId, tags: [], ownedBy: 'human', model? }`）过滤指令与 `+` 菜单项，并通过 `draftMeta` / `setDraftMeta` 将模式状态随首条消息写入 `inputMeta`。输入区插槽组件可使用 `useComposerCommand(commandId, handler)` 接管命令在当前面板（含待命页）的本地切换，或用 `usePanelShortcut` 按 `[data-helmx-panel]` 面板隔离响应快捷键（左右分屏互不串台）。
- **Omnibox 界面亲和（`surfaces` / `screenIds`）**：`ctx.ui.command` 支持声明可选 `surfaces?: OmniboxSurfaceKind[]`（非空去重）与 `screenIds?: string[]`（非空去重，匹配本插件 `ctx.ui.screen` ID）。匹配当前激活界面时命令提升到 Omnibox 上下文分组；仅针对特定界面声明的命令不会出现在无关页面的空态快捷操作中，但输入关键词时仍可全局 0ms 搜出。
- **客户端实现的命令（`requiresClient: true`）**：由插件客户端接管的命令（如经 `useComposerCommand` 弹确认窗后再提交写动作）应声明 `requiresClient: true`。宿主照常列出与路由，但本地处理器未注册（客户端未加载、失败或无 client 资产）时**不回退到 `actionId`**，而是显式报「命令不可用、未执行任何操作」并保留输入草稿；全局快捷键与 Omnibox 同样只经本地处理器分发。此类命令的 `actionId` 只应绑定只读动作作为纵深防御。

### 样式隔离、静态卫生门禁与代码分割

1. **CSS 作用域隔离**：默认不引入自定义样式表；确需自定义样式时在 `clientRoot` 内写 `import './styles.css'`。`@helmx/plugin-build` 在编译期将样式包裹进 `@layer plugin-ui { ... }`（主应用级联顺序为 `ui-base < ui-primitives < host-components < plugin-ui`，无需 `!important`），并将全部选择器重写在零优先级属性选择器 `:where([data-plugin-id="<id>"])` 下（与 `<PluginScope>`、`<Screen>` 及 Radix 浮层联动）。`@keyframes` 会自动加插件唯一前缀，`:root` / `:host` / `html` / `body` 被重映射至 `[data-plugin-id]` 根元素，前导兄弟组合器会被收敛，从而确保样式绝不泄漏到插件子树之外。远端 `@import` 与本地相对资源 `url()` 均会被编译器拒绝（仅支持 `data:` 与 `https?://`）。作用域化契约：样式表经 PostCSS 解析，合法 CSS 的原始文本逐字节保留（只改写选择器、`@keyframes` 名称与 `animation` 引用）；选择器列表仅在顶层逗号切分（引号、括号与 CSS 转义感知，`.foo\,bar` 是一个类名）；`--x: { ... }` 这类带块的自定义属性始终作为声明原样保留；漏分号、未闭合块/字符串等语法错误使编译显式失败（`client_compile_failed`，附行列诊断），绝不输出半作用域化的样式表。
2. **静态 UI/CSS 卫生门禁（`doctor` 自动执行 5 条规则）**：
   - `no-native-select`：禁止原生 `<select>`；
   - `no-search-input`：禁止 `<input type="search">`；
   - `no-ui-emoji`：禁止界面文本或字面量中的 Emoji；
   - `no-raw-control-class`：禁止在原生小写 JSX 标签上使用已废弃类名（`.btn*`、`.input` / `.input-sm`、`.section-flat`、`.form-grid`、`.kv-list`、`.tabs-bar`、`.tab-btn`、`modal` / `modal-*`、`.dropdown-panel`、`.kbd-hint`、`.card`）；
   - `hover-media-gate`：任何 `:hover` CSS 规则必须置于 `@media (hover: hover)` 或 `@media (hover: none)` 内。
3. **代码分割**：重型图表、编辑器或解析库请用标准 ESM 动态导入 `const mod = await import('./heavy.ts')`（切勿手写 `globalThis.__helmx_import_chunk` 或拼接 `/api/plugins/:id/client.mjs` URL）。构建器自动生成带 `contentHash` 与 `.gz` 的独立 chunk 并经 Bearer 鉴权按需下发；可用 `helmx plugins client <id> --module index.tsx --chunk <name> --json` 查看产物体积。内置 Mermaid 的沙箱渲染入口通过 `PluginDefinition.clientEntries` 以 `{ module, export }` 声明，随同 UI 入口预编译和校验，由宿主代取模块资源。
4. **工具卡片与输入补全**：`ctx.ui.toolView` 直接读取 `props.presentationMeta` 或结构化 `props.input`（严禁 `JSON.parse(props.result)`）。设置插件内的 `actionId` 后，宿主按完整动作名匹配 `run_action`、`helmx_action` 和 `mcp__helmx__helmx_action` 的执行调用，并识别 `toolNames` 的 `mcp__helmx__` 前缀。查询和描述动作不会触发匹配。宿主保留原始入参，包装调用的动作参数在 `props.input.input` 中。需关联同时间线同类工具调用时使用 `useTimelineToolCalls(toolName)`。可选的 `detailClient: { module, export }` 注册详情正文组件。它接收 `ToolDetailProps`，用共享 UI 组件展示业务内容，跳转前调用 `onClose()`。移动端面板、连续切换、原始输入输出、错误和截断诊断由宿主提供。`ctx.ui.composerCompleter` 支持触发符 `@` / `#` / `:`（`/` 保留给指令与技能），数据源为 `{ kind: 'doc' | 'sessionDoc', name, itemsField }` 或 `{ kind: 'action', actionId }`（目标动作必须标 `idempotent: true`，接收 `{ query, conversationId?, profileId? }` 并返回 `{ items: [{ id, label, insertText, hint?, icon? }] }`）。

   **弹窗内对话**。使用 `@helmx/plugin-client` 的 `ConversationPreview`。传入 `conversationId`、`title`、`mobile`、`view`、`onViewChange` 和 `onClose`。`view` 取 `chat` 或 `artifacts`，`entryId` 可定位原文。宿主直接嵌入现有会话窗格和输入框。调用方通过 `artifacts` 提供产物页，通过 `actions` 放置导航按钮。发起新会话时，可用 `usePluginClientHost().conversationDraft` 管理临时首条消息，将其渲染函数中的编辑器传给 `draft` 并在发送期间设置 `closeDisabled`。`onAccepted` 返回会话编号后，给同一弹窗传入 `conversationId` 即可继续对话。关闭时卸载组件。

   **会话实时动态**。从 `@helmx/plugin-client` 使用 `<ConversationActivityLine conversationId={id} status="working" />`，只显示指定会话的活动。紧凑横幅默认单行，空间充足时可设 `maxLines={2}`、`{3}` 或 `{4}` 跟随近期工具、耗时和命令的简短进度输出。组件只读取已订阅的活动和已有历史，审批优先。主会话的执行过程使用同一套动态行，独立展示后台任务时将其会话 ID 传给任务横幅。

   **时间线按内容用途选择展示方式**。宿主保留每次调用的身份，折叠过程、复制、打开详情和大纲定位共用同一份展示顺序。新插件按下表声明行为。

   | 内容 | 声明 | 展示方式 |
   | --- | --- | --- |
   | 执行步骤 | `placement: 'step'`（默认） | 普通步骤参与动态预览。提供短 `title`、`line` 和可选的 `detailClient` 即可使用宿主行。 |
   | 文档创建与编辑 | `step` 声明 `change: 'create'` 或 `change: 'edit'` | 普通步骤按调用显示，成功写入的文档归入本轮变更。不可同时声明 `outcome`。 |
   | 过程日志 | `placement: 'log'` | 适合已在输入框上方显示进度的更新。展开过程可查看每次调用，失败仍参与动态预览。 |
   | 审批决定 | `step` 的 `meta` 来源中声明 `outcome` | 仅在实际作出决定时返回简短的 `LocalizedText`。成功结算后，决定替代标题并独立显示一次。计划名称等文字放在摘要里。 |
   | 异步派工 | `step` 的 `line` 声明摘要、模型和思考强度 | 每次派工按工具返回结算。点开详情可进入对应会话或工作台，持续进度由输入框上方的任务横幅显示。 |
   | 常显操作 | `placement: 'record'` | 按调用顺序常显。 |
   | 回答图文 | `toolView`，`placement: 'answer'` | 成功后与回答段落按生成顺序排列。 |
   | 后续操作 | `toolView`，`placement: 'after-answer'` | 成功后按调用顺序放在本段回答末尾、变更文件之前，例如讨论建议。 |
   | 插话、排队消息和后台汇报 | `timelineRenderer`，用 `kinds` 和 `matchMeta` 匹配 | 保持独立消息身份和时间线位置。记录用 `TimelineDetailRow`，单行显示任务名、已知模型与耗时，正文、复制和跳转放入详情。宿主统一一级行的左沿、排队状态和操作，并负责详情的前后切换与回焦。普通智能体消息和触发器输入使用相同的行布局。输入打断当前分组，回答和操作都不会越过插话。 |

   文档变更使用 `@helmx/protocol` 的 `TOOL_CREATE_CHANGE_SCHEMA` 或 `TOOL_EDIT_CHANGE_SCHEMA` 作为 `presentationMetaSchema`，由 `projectPresentationMeta` 从实际结果投影 `path` 和本插件的整篇 `reference`。引用的 `provider / kind / id` 共同决定身份，`hint` 可区分同名来源。提供 `REFERENCE_PREVIEW_SLOT` 供就地预览，`target` 只能指向本插件的页面。创建回执的 `openInWorkbench` 仅在用户明确要求时设为 `true`。编辑回执提供 `replaced`、有界 `diff` 和可选 `hints`。失败、无变化或无有效回执时不产生变更项。

   `useTurnChanges(detail)` 返回当前会话窗口内按轮分组的变更。使用 `file.key` 选择条目。带 `reference` 的文件通过引用打开，禁止将其路径作为工作区地址。`file.workbenchTarget` 保留页面地址和来源会话，`file.reference` 用于引用。调用 `useTurnEditDiff(detail.id, file, edit)` 读取选中项的差异、提示、错误和重试方法。真实截断的差异只显示已返回的内容。

   `line` 按优先级列出 1 到 8 组顶层字段名。`input` 读取直接调用参数或匹配本插件 `actionId` 的动作参数，`meta` 读取 `presentationMeta`。宿主分别取首个有效的摘要、模型和决定，思考强度始终与模型同源。摘要接受 `LocalizedText` 或正整数编号（显示为 `#42`）。只声明适合在跨会话预览中公开的字段。宿主统一脱敏、裁剪与本地化。

   ```ts
   ctx.ui.toolView({
     id: 'dispatch', toolNames: ['dispatch_job'], actionId: 'dispatch',
     title: { en: 'Dispatch', 'zh-CN': '派工' },
     line: [
       { source: 'meta', summary: 'task', model: 'resolvedModel', thinkingLevel: 'effort' },
       { source: 'input', summary: 'label', model: 'model', thinkingLevel: 'effort' },
     ],
     detailClient: { module: 'index.tsx', export: 'JobDetail' },
   })
   ```

   两种回答位置都要求 `client`，自动替代普通行，禁止指定 `replaceRow`。运行中和失败的调用留在执行记录里。其他位置可用 `client` 在宿主行下补充内容，或同时设置 `replaceRow: true` 自行渲染整行。所有替代行通过 `props.detail` 保留查看原始数据的入口。

### 人类交互渠道插件（`ctx.humanChannel`：微信 / 飞书 / Telegram / Discord）

需要将外部聊天软件接入 Helmx 作为一等人类交互终端时，在 `definePlugin(ctx)` 内调用 `ctx.humanChannel(spec)`（每插件至多一次）获取 `HumanChannelHandle`：

```typescript
import { s, type PluginDefinition } from '@helmx/protocol';

export default {
  id: 'wechat-channel',
  name: { en: 'WeChat Channel', 'zh-CN': '微信渠道' },
  version: '0.1.0',
  definePlugin(ctx) {
    ctx.configSchema(s.object({
      botToken: s.optional(s.string({
        'x-helmx': { secret: true, title: { en: 'Bot Token', 'zh-CN': '机器人令牌' } },
      })),
      defaultProfileId: s.string({
        format: 'profile',
        default: 'assistant',
        'x-helmx': { title: { en: 'Default Profile', 'zh-CN': '默认助手角色' } },
      }),
    }));

    // 1. 声明人类交互渠道：停用态也向插件中心/manifest 公开声明；启用即激活句柄
    const channel = ctx.humanChannel({
      label: { en: 'WeChat', 'zh-CN': '微信' },
      icon: 'message-circle',
      description: { en: 'Bridge WeChat chats to human-owned conversations', 'zh-CN': '将微信会话桥接至人类归属会话' },
    });

    // 2. 用 ctx.kv 存储「外部聊天线程 -> Helmx 会话 ID」映射（避免放进 configSchema）
    const bindings = ctx.kv<{ conversationId: number }>('chat-bindings');

    // 3. 模型回合结算后回传：核对 origin 来源标与 outcome === 'completed'
    ctx.hook.onTurnSettled(async (payload) => {
      const fromMe = payload.inputs.findLast((item) => item.channel?.pluginId === ctx.pluginId);
      if (!fromMe?.channel?.externalThreadId) return;
      if (payload.outcome === 'completed' && payload.assistantText) {
        // 调用外部 IM SDK 把 payload.assistantText 发回 fromMe.channel.externalThreadId
      }
    });

    // 4. 入站消息与斜杠命令：通过 Webhook 路由或后台长轮询服务接收外部事件
    ctx.route({
      method: 'POST',
      path: '/webhook',
      public: true,
      async handler(req) {
        // 先验证外部平台请求签名，再解析 threadId / messageId / senderName / text
        const body = (await req.json()) as {
          threadId: string;
          messageId: string;
          senderName?: string;
          text: string;
        };
        let binding = bindings.get(body.threadId);
        if (!binding || body.text.trim() === '/new') {
          const defaultProfileId = String(ctx.getConfig().defaultProfileId || 'assistant');
          const conv = await channel.createConversation({ profileId: defaultProfileId });
          binding = { conversationId: conv.id };
          bindings.set(body.threadId, binding);
          await bindings.flush();
          if (body.text.trim() === '/new') {
            return Response.json({ ok: true, conversationId: conv.id });
          }
        }

        // 斜杠命令映射示例：/stop、/clear、/compact、/retry
        const cmd = body.text.trim();
        if (cmd === '/stop') {
          await channel.abortConversation(binding.conversationId);
          return Response.json({ ok: true });
        }
        if (cmd === '/clear') {
          await channel.resetConversation(binding.conversationId);
          return Response.json({ ok: true });
        }
        if (cmd === '/compact') {
          await channel.compactConversation(binding.conversationId);
          return Response.json({ ok: true });
        }
        if (cmd === '/retry') {
          await channel.continueConversation(binding.conversationId);
          return Response.json({ ok: true });
        }

        // 普通文本入站：requestId 用于外部平台重试去重；宿主盖章写入不可伪造来源
        const { submissionId } = await channel.submitInput(binding.conversationId, body.text, {
          requestId: `wechat:${body.messageId}`,
          externalMessageId: body.messageId,
          externalThreadId: body.threadId,
          senderName: body.senderName,
          whenBusy: 'followUp',
          whenPendingAsk: 'supersede',
        });
        return Response.json({ ok: true, submissionId });
      },
    });
  },
} satisfies PluginDefinition;
```

`HumanChannelHandle` 能力与安全边界：

| 类别 | 方法 / 机制 | 边界与说明 |
| :--- | :--- | :--- |
| 消息收发与排队 | `submitInput`、`waitForInput`、`withdrawQueuedInput` | `submitInput` 支持 `whenBusy`、`whenPendingAsk`、`attachments`（配合 `ctx.host.createArtifact`）、`requestId` 幂等去重、单回合 `model` / `thinkingLevel`、`externalMessageId` / `externalThreadId` / `senderName`；提交成功返回 `status: 'accepted'` 和整数 `submissionId`，可传给 `waitForInput` 或 `withdrawQueuedInput`。输入钩子已处理时返回 `status: 'handled'`。宿主写入 `origin: 'human'` 与 `input.channel`（经 `SecretStash` 脱敏），`onInput` 钩子不得伪造或篡改 `input.channel`（违规抛 `500 invalid_hook_result`） |
| 会话控制与命令 | `createConversation`（`/new`）、`forkConversation`（`/fork`）、`continueConversation`（`/retry`）、`abortConversation`（`/stop`）、`resetConversation`（`/clear`）、`compactConversation`（`/compact`）、`updateConversation` | 创建与分叉强制锁定 `ownedBy: 'human'`（拒绝传 `ownedBy`）；所有操作均在入口及提交点复核目标会话属于 `'human'`（操作 `'helmx'` 会话一律 `409 ownership_conflict`）；刻意不开放 `deleteConversation` 与 `replaceFromEntryId` |
| 提问交互 | `listAsks`、`answerAsk` | `listAsks` 缺省仅返回目标 `'human'` 会话自身的 Ask；传 `{ includeDescendants: true }` 可递归聚合其名下 `'helmx'` 子孙会话的 Ask（最多 32 层且不跨越中间 `'human'` 会话）。`answerAsk` 同步校验归属范围（跨无关或跨人类分支报 `403 ask_conversation_mismatch`），并在提问所在会话维度上强制 `expectedStateSeq` 乐观锁 |
| 生命周期隔离 | 启用授权 / 停用吊销 | 停用或重载后句柄立即失效（`409 plugin_context_expired`）；在途调用计入 `liveTasks` 硬阻断停用 |
| 与 `ctx.host` 对比 | 定位分工 | `ctx.humanChannel` 专用于外部真实人类聊天终端，由宿主盖章不可伪造的 `origin: 'human'` 与 `input.channel`；常规插件协作、汇报与自动化可直接通过 `ctx.host` 操作 `'human'` 与 `'helmx'` 会话（含 `createConversation`、`forkConversation`、`updateConversation`、`setConversationRuntimeModel`、`deliverAgentReport`、`markConversationOwnership`）及通过 `ctx.host.invokeAction` 调用 `core:*` 动作；后台 GC 清理例程建议使用 `*Guarded` 端口附加 `expectedOwnership: 'helmx'` 避免误删人类对话 |

## 自举受管技能与配置 / 凭据管理

### `ensureSkill` 受管技能自举

需要向模型提供完整领域 SOP（而不把长篇说明书塞进 `promptGuidelines`）时，在 `ctx.service.start()` 中调用 `ctx.host.skills.ensureSkill`：

```typescript
ctx.service({
  id: 'skill-bootstrap',
  async start() {
    await ctx.host.skills.ensureSkill({
      id: 'deploy-guide',
      skillMd: '---\nname: deploy-guide\ndescription: 部署与回滚操作规程\nmanagedByPlugin: my-plugin\n---\n\n# 部署规程\n遇到故障先读取 references/rollback.md。\n',
      references: {
        'rollback.md': '# 回滚步骤\n...',
      },
    });
  },
  async stop() {},
});
```

生效条件：frontmatter 中的 `managedByPlugin` 必须严格等于本插件 ID；受管技能会阻塞常规技能修改接口（`403`），随插件启用/停用自动进出 `<available_skills>`，并受 Profile 的 `skills` 白名单过滤。

### 插件配置与机密管理

- `ctx.configSchema` 接受以 `additionalProperties: false` 闭合的 JSON Schema 根对象。可用 `s.object(...)` 声明固定字段，以 `s.optional(...)` 标记可省略的属性。支持字符串、数字、整数、布尔、数组、固定对象以及值为标量的字典。使用标准关键字声明 `enum`、`pattern`、数值范围和 `required`。
- `x-helmx.title`、`description` 和 `placeholder` 可用字符串或 `LocalizedText`。`widget`、`unit`、`nodeRef` 和 `collapsed` 用于表单展示。字符串可用标准 `date`、`date-time`、`time`、`uri` 格式，也可用 `model`、`node`、`profile`、`directory`、`file` 调用宿主选择器。月份可用 `pattern` 限制 `YYYY-MM`。整数可用 `format: 'conversation'` 提供会话选择提示。
- 固定对象按字段逐层补丁。用 `null` 重置字段或整个对象组，数组和字典整值替换。缺省的固定对象仅在配置了该组或声明了显式对象 `default` 时存在。宿主在落盘前校验合并后的生效值，`ctx.getConfig()` 读取该生效值。
- 条件必填使用标准 `if` / `then` / `else`。`if` 用同一对象内的布尔字段或枚举字段和 `const` 匹配，并将该字段列入 `if.required`。`then` 和 `else` 可声明各自的 `required`。插件配置保留已保存的可选值，分支切换无需重新填写。
- `x-helmx` 只接受受支持的控件与展示提示。`date-range`、`time-range` 和 `date-time-range` 用于包含 `start`、`end` 且两端格式一致的对象。日期仍以原有 JSON 字符串保存。
- 给 `format: 'model'` 的字段添加 `x-helmx.thinkingLevelField`，指向同组中的可选思考等级字段。标准模型选择器会在支持思考的模型旁显示等级。点模型名称会清除等级覆盖，保存仍会写入独立的模型与等级字段。
- `x-helmx: { secret: true }` 只可声明在顶层字符串字段，且该字段不能有默认值。配置密钥保存到 `credentials.json`。管理端读取掩码和配置来源，公开配置及清单不携带密钥值。动态凭据可通过 `ctx.host.secrets.get`、`set`、`delete` 管理，并用 `addRedaction` 注册需额外脱敏的值。

下列命令读取 `release-notifier` 的配置，将 `delivery` 的两个叶子写入同一个补丁，再重置 `timeoutMs`。`--set` 和 `--unset` 用于顶层叶子。

```bash
helmx plugins config release-notifier --json
helmx plugins config release-notifier --input '{"delivery":{"timeoutMs":8000,"channels":["webhook"]}}'
helmx plugins config release-notifier --input '{"delivery":{"timeoutMs":null}}'
helmx plugins config release-notifier --set targetNode=local
```

Web 插件中心、CLI 和 `core:plugins.config_set` 使用同一套补丁规则。运行期产生的聊天线程绑定或用户偏好可通过 `ctx.kv`、`ctx.doc` 或 `ctx.sessionDoc` 保存。

## 完整 DX 闭环：自检、发现、热重载、升级与预编译

### 1. 静态自检：`helmx plugins doctor`（4 阶段流水线）

```bash
helmx plugins doctor ~/code/my-plugin --json   # 按绝对路径（在 Hub 主机上执行）
helmx plugins doctor my-plugin                 # 按已注册插件 ID
```

`doctor` 按顺序真实执行四阶段校验（非近似语法扫描）：

1. **`manifest`** 检查 `plugin.json` 或 `package.json#helmx` 的 SDK 范围，确认 `main` 存在且未越根或符号链接逃逸。失败后立即返回，后续阶段不执行。
2. **`backend`**：注册临时 TS 钩子并用递增代数 `?helmxgen=N` 隔离导入入口，校验 `PluginDefinition` 结构。
3. **`register`**：通过内核提供的干跑宿主工厂（`createPluginDoctorHost`：临时目录上的沙盒 `PluginHost`，配备内存临时 `DoctorDocStore` / `DoctorSessionDocStore` / `DoctorKvStore` 与 `doctorBackend`）真实执行 `definePlugin` 并捕获 `screens` 与 `manifest`（`PluginManifestProjection`）；`doctorBackend` 仅放行结构性接口（`isClosing`、`redact`、`onEvent`、`emitEvent`、`withFileLock`、`listActiveSpawnExecutions`），顶层误调运行时 `ctx.host.*` 端口会如实失败（`501 unsupported`）。
4. **`client`**：逐一编译所有声明的 `clientRoot` 模块（或验证 `prebuiltClientDir`）、核对具名 `export` 真实存在（杜绝运行期空白组件），并对 `clientRoot` 执行 5 条 UI/CSS 静态卫生扫描（`plugin_client_ui_hygiene_failed`）。

### 2. 发现、启停、热重载与受管包

只有 Hub 注册内置插件时可指定 `required`。当前仅 `builtin:projects` 为系统必需，无法停用、强制停用或卸载。外部插件和清单不能声明该标记。

```bash
# 手工开发闭环（代码置于 ~/.helmx/installed-plugins/<dir>/）
helmx plugins rescan            # 增量发现新目录（默认停用，不影响已注册插件）
helmx plugins enable my-plugin  # 激活（校验依赖、编译前端、挂载 Provider、启动服务）
helmx plugins reload my-plugin  # 热重载：liveTasks 预检 -> 完整 doctor -> 新代数切换（失败自动回滚）
helmx plugins disable my-plugin # 停用（遇持久资源占用时可加 --force；遇在途任务不可强制）

# 受管包安装与分发闭环（npm: / git: / HTTPS Git / Hub 本地路径）
helmx plugins install ~/code/my-plugin --enable   # 首次拷贝并启用；同一规范本地目录重复 install 会原地热更新并保留 ctx.doc/ctx.kv
helmx plugins update my-plugin                    # 拉取更新并按需重载（内容未变回报 changed: false）
helmx plugins update --all                        # 顺序更新全部受管外部插件
helmx plugins update my-plugin --source <newSrc>  # 保留数据换源升版
helmx plugins remove my-plugin --yes              # 停用、删除目录、安装记录与持久化 doc/sessionDoc/kv

# 只读契约、文档与产物自省
helmx plugins manifest my-plugin
helmx plugins doc my-plugin summary
helmx plugins doc my-plugin session-state --current --watch
```

### 3. Helmx 升级后的契约对齐检查

`plugins init` 的三个模板均声明当前 SDK 版本。`plugins types --json` 报告离线快照的 `sdkVersion`（当前为 `"1"`），只刷新类型文件，保留作者声明的范围。升级后请用目标宿主对应的 CLI 刷新类型，核对插件实际调用的接口，运行类型检查和 `doctor`。

```bash
helmx plugins types ~/code/my-plugin
cd ~/code/my-plugin && npx tsc --noEmit
helmx plugins doctor ~/code/my-plugin --json
```

若外部插件自行封装了窄宿主端口接口，可在源码中加入编译期断言 `type _Check = keyof LocalHostPort extends keyof HelmxHostApi ? true : never`，配合 `helmx plugins types` 刷新即可在上线前暴露宿主签名变化。

### 4. 预编译前端产物与独立单产物打包：`helmx plugins build`

目标环境不希望在运行期执行 esbuild 编译或安装依赖时，可使用本地离线命令预编译前端，或直接打成前后端一体化的零依赖独立产物：

```bash
# 1) 默认模式：仅预编译前端至 <pluginDir>/dist-client/（含 .mjs/.js 与 .gz 压缩副本）
helmx plugins build ~/code/my-plugin
helmx plugins build ~/code/my-plugin --out ./dist-client --module index.tsx

# 2) 独立单产物模式：输出免 npm install 的纯 UTF-8 文本插件目录（含 4 阶段 doctor 自检）
helmx plugins build ~/code/my-plugin --bundle ~/dist/my-plugin-bundle
```

- **默认前端预编译模式**：产物包含 `manifest.json`、带内容哈希的入口 `.mjs` + `.mjs.gz` 及分割异步 chunk（`.js` + `.js.gz`）。
  - **嵌套 `clientRoot` 安全校验**：允许输出目录严格嵌套在 `clientRoot` 内部（例如 `clientRoot: "."` 搭配默认的 `dist-client/`，构建器自动跳过输出目录不把它当作源码入口）；同时严格拒绝与 `pluginDir` 或 `clientRoot` 相等或包住它们的输出路径、符号链接输出目录及文件系统根目录，避免清空源码或 `plugin.json`。
  - **非产物目录保护（Non-artifact Guard）**：当目标输出目录已存在且非空时，原子替换前会校验目录内每一项都是合法预编译产物文件（`manifest.json` 或匹配哈希规则的 `.mjs(.gz)` / `.chunk.*.js(.gz)`）。一旦发现任意子目录或非产物文件，构建立即中止并报错（`invalid_plugin_definition`），绝不误删用户资产。
  - **生产加载不静默回退**：Hub 检测到 `clientDist` 或 `dist-client/` 后直接按预编译模式校验与服务；若预编译产物损坏或过期会显式拒绝，不会静默退回 `clientRoot` 编译。因此修改前端源码后请及时重新运行 `helmx plugins build`。
- **独立单产物模式（`--bundle <outDir>`，与 `--out` / `--module` 互斥）**：
  - 将插件后端入口及纯 JS 第三方 ESM/CJS 依赖内联打包为单文件 `index.mjs`（仅保留 `node:*`、Node 内置模块及宿主共享契约 `@helmx/protocol` 为外部依赖），前端编译为无 `.gz` 二进制副产物、体积更小的纯文本 `dist-client/`，并生成保留原始 `sdk` 范围的精简 `plugin.json`（自动剥离 `clientRoot`、`npmDependencies`、`package.json` 与 `node_modules`），接收方执行 `helmx plugins install <outDir>` 时零 `npm` 子进程瞬时完成安装。
  - 若后端依赖包含 `.node` 原生二进制模块、动态 native 加载器或私有 `@helmx/*` 内部包，构建立即显式拒绝（`422 plugin_bundle_unsupported`）。
  - 产物在临时 staging 目录生成后强制执行完整 4 阶段 `doctor` 自检；任一阶段失败报 `422 plugin_bundle_doctor_failed` 并保持原 `<outDir>` 不动。若目标目录已存在非独立产物文件则拒绝覆盖；单插件总产物超过 512 KiB 时会附带体积提示。

## 常见故障排查速查

| 错误码 / 现象 | 常见原因 | 排查与修复 |
| :--- | :--- | :--- |
| `plugin_manifest_missing` | 缺少显式清单 | 在 `plugin.json` 或 `package.json#helmx` 中声明 `main` 和 `sdk` |
| `plugin_manifest_invalid`，字段为 `sdk` | SDK 范围缺失、重复或格式错误 | 核对入口清单中的 `min`、`max` 和声明位置 |
| `plugin_sdk_incompatible` | 插件支持范围未覆盖宿主 SDK | 查看 `doctor --json` 中首项错误的 `details.hostSdkVersion` 与 `details.sdk`。安装匹配的插件或宿主版本，核验后再重载 |
| `doctor` 在 `register` 阶段报 `501 unsupported` | 在 `definePlugin(ctx)` 顶层直接调用了 `ctx.host.*` 运行时端口 | 将 `ctx.host.*` 调用移入 `action.handler`、`tool.execute`、`service.start` 或 `hook` 回调中 |
| `invalid_client_export` / `client_compile_failed` | `clientRoot` 未设为 `./client`、`client/index.tsx` 缺少具名导出，或未在 `clientDependencies` 声明第三方包 | 检查 `plugin.json` 与 `index.ts` 的 `clientRoot`、导出名及 `clientDependencies` 列表 |
| `plugin_client_ui_hygiene_failed` | 使用了 `<select>`、`<input type="search">`、Emoji、废弃类名（如 `.btn` / `.modal-*` / `.card`）或未包裹在 `@media (hover: hover)` 内的 `:hover` | 改用 `@helmx/ui` 原语、`HelmxIcon`，并将 `:hover` 放入 `@media (hover: hover)` |
| `409 plugin_has_live_tasks` | 存在执行中的动作/工具/子代理、开放的 `openTunnel` / SSE 流式响应，或 `service.liveTasks()` 非空 | 等待在途任务结束或主动关闭流式连接后再停用/重载（不可 `--force`） |
| `409 plugin_in_use` | 存在活跃依赖插件、持久 Cron/Webhook 规则或 Profile/会话模型引用 | 先停用占用资源或依赖方，或使用 `helmx plugins disable <id> --force` |
| `409 ownership_conflict` / `409 self_mutation_forbidden` | `ctx.humanChannel` 句柄误操作 `'helmx'` 会话、`*Guarded` 端口核验 `expectedOwnership` 失配，或会话内尝试破坏性自操作/自批自身 `AskDoc` | 确保 `HumanChannelHandle` 仅面向 `'human'` 会话、`*Guarded` 目标归属与 CAS 水位一致，且不对自身会话调用 `continue`/`abort`/`reset`/`delete` 或自批 `asks.answer` |
| `413 plugin_doc_too_large` / `plugin_kv_too_large` | 单文档超过 2 MiB 或单条 KV 超过 256 KiB | 拆分大状态为 `ctx.kv` 分条存储或 `ctx.sessionDoc`，二进制与大文本写入产物/文件资产 |
| `outDir already exists and contains non-prebuilt entry` | `helmx plugins build` 目标目录内混入了非构建产物的自定义文件或子目录 | 清理或更换 `--out` 指向干净输出目录，避免覆盖自有文件 |
| `409 plugin_package_already_installed` | 从不同来源路径安装了已存在 ID 的插件 | 原路径热更新请使用同一规范本地路径；切换来源请用 `helmx plugins update <id> --source <src>` |

## 源码与测试入口

| 内容 | 位置 |
| :--- | :--- |
| 脚手架模板与 CLI 命令 | `packages/cli/src/commands/scaffold-templates.ts`、`plugins*.ts` |
| 通用宿主（注册 / 生命周期 / Hook / Capability / KV / 渠道 / `managementHost()` 端口） | `packages/kernel/src/plugins/` |
| 内置插件自包含开发技能（`plugin-dev`） | `packages/kernel/src/runtime/core-skills/plugin-dev.ts`、`ui-hig.ts` |
| 外部插件管理（清单解析、扫描加载、热重载、doctor、受管包安装）与前端编译、CSS 作用域隔离、预编译 | `packages/plugin-build/src/` |
| 共享后端 TS 模块钩子与预编译 `dist-client/` 读取器 | `packages/env-io/src/plugin-ts-loader.ts`、`prebuilt-client-dir.ts` |
| 共享设计系统与插件运行时 SDK | `packages/ui/src/`、`packages/plugin-client/src/` |
| 相关测试 | `packages/kernel/test/plugins.test.ts`、`plugin-*.test.ts`；`packages/cli/test/`；`packages/plugin-build/test/`；`packages/ui/test/`；`packages/plugin-client/test/` |

## 相关文档

- [插件系统设计与契约](overview.md)：内置插件分组总览、`definePlugin(ctx)` 全契约、8 大 `ctx.host` 切片与两段式停用守卫
- [生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)：4 个后端 Hook 与 10 个前端 extension surface
- [Web 前端设计系统](../conventions/web-frontend.md)：Quiet Surface 设计体系、视图形态与组件规范
- [Web 导航与状态管理](../conventions/web-navigation.md)：Hash 路由、待命页与 `ModalDialog` 导航约定
- [CLI 参考手册](../cli/reference.md)：`helmx plugins *` 与动态插件命令详解
