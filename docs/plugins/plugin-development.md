# 插件开发实战

本文是外部插件的全栈开发指南，面向准备为 Helmx 编写插件的开发者：从 `helmx plugins init` 脚手架起步，完成后端 `definePlugin(ctx)` 与前端 `client.tsx`，经 `doctor` 静态自检、`rescan` 发现、`enable` 启用、`reload` 热重载完成闭环。读完你应当能独立交付一个可安装、可诊断、可热更新的插件。契约总览见[插件系统设计与契约](overview.md)，Hook 与 UI 扩展点逐项契约见[扩展点详解](../architecture/extension-points.md)。

## 当前状态

外部插件加载与生命周期由内核 `PluginHost` 提供（`packages/kernel/src/plugins/`），产品组合根注入 `@helmx/plugin-build` 构建实现（client.tsx 编译 + 后端 TS 转译）；未注入构建端口的宿主对 TS 源与 client UI 显式拒绝。插件是**可信进程内代码，没有沙箱**——安装启用即在 Hub 进程内以宿主权限执行，仅安装可信来源。

## 能力和入口：开发闭环四步曲

### ① 脚手架：`helmx plugins init`

本地命令（不访问 Hub），三档模板：

```bash
helmx plugins init my-plugin                          # 生成到 ~/.helmx/installed-plugins/my-plugin/（默认 full）
helmx plugins init my-plugin --dir ~/code             # 生成到 ~/code/my-plugin/
helmx plugins init my-plugin --template minimal       # 仅后端探针动作（无前端文件）
helmx plugins init my-app --template app              # 全栈微应用骨架（带 ctx.ui.screen，可直接 doctor 与 install）
helmx plugins types ~/code/my-plugin                  # 离线写入/刷新 .helmx/types/ 声明快照（不修改既有 tsconfig.json）
```

full 模板产出 `plugin.json`（含 `clientRoot: "./client"`）、`index.ts`（doc 与 `increment` 动作）、`tsconfig.json`（含指向 `.helmx/types/` 的 `paths`）、`.helmx/types/`（离线 `@helmx/protocol` / `@helmx/protocol/browser` / `@helmx/ui` / `@helmx/plugin-client` 类型声明快照，仓外无需 `node_modules` 即可 `tsc --noEmit`）、`client/index.tsx`（`@helmx/ui` 原语 + `@helmx/plugin-client` Hooks 示例面板）与 `README.md`；minimal 仅后端 ping 探针；app 模板产出 public doc + 双 Schema 动作 + `ctx.ui.screen` 主视图 + 可选侧栏直达入口，生成目录可直接通过 `helmx plugins doctor`（回报 `screens: ["main"]`），再经 `helmx plugins install <dir> --enable` 安装并在插件中心「应用视图」筛选与一键打开。已有插件目录可随时执行 `helmx plugins types [dir]` 刷新 `.helmx/types/`（只读检测 `tsconfig.json` 并在未配置 `paths` 时打印建议配置片段，绝不改写用户文件）。目标目录非空默认拒绝，`--force` 继续（同名文件被覆盖，不删除现有文件）。

### ② 插件目录与清单

外部插件代码统一存放在 `~/.helmx/installed-plugins/<pluginId>/`（`HELMX_DATA_DIR` 覆盖时随数据目录；与运行期数据目录 `ctx.dataDir = <dataDir>/plugins/<id>/` 物理分离）。推荐结构：

```text
~/.helmx/installed-plugins/sample-plugin/
├── plugin.json        # 插件清单
├── index.ts           # 后端入口（export default PluginDefinition）
├── tsconfig.json      # 本地类型检查（编辑器与 CI 用，运行时不依赖）
├── package.json       # 可选：npm 依赖声明
└── client/            # 前端组件源码目录（clientRoot）
    └── index.tsx      # 默认零私有样式表；确需自定义样式时才增加 styles.css（限定自有类名 + 宿主 CSS 变量）
```

```json
{
  "id": "sample-plugin",
  "name": "示例业务插件",
  "version": "1.0.0",
  "main": "index.ts",
  "clientRoot": "./client",
  "clientDependencies": ["chart.js"],
  "dependencies": ["builtin:workflow"]
}
```

清单约束与入口发现：

- `id` 仅允许字母、数字、下划线与连字符，**禁止冒号**（冒号保留给 `builtin:` 命名空间）与 `builtin:` 前缀；
- `main` 缺省时按约定顺序探测 `index.ts / index.tsx / index.mjs / index.mts / index.js`（TypeScript 优先），也支持 `package.json` 的 `helmx.main` / `main` 回落（`.js` 后缀自动重写同名 TS 源）；`main` 越出插件目录（含符号链接）显式拒绝；
- `clientRoot` 缺省为插件目录本身，必须是插件目录内的非空相对路径；未声明时一切 `client` 组件引用在注册边界拒绝（不允许无法编译的悬空引用）；
- `clientDependencies: string[]` 是前端受控 npm 依赖说明符（裸包名或子路径）：宿主映射为「解析根 = 插件自身目录」的受控依赖，client.tsx 中同名裸导入解析进 `<插件目录>/node_modules` 并逐文件 containment 校验后打进 bundle；未声明的裸依赖编译期显式拒绝。版本建议同时声明在 `package.json` 的 `dependencies`（受管安装优先取该 range）。在代码内声明 `npmDependencies` 自指解析根对外部插件无效；
- `dependencies: string[]` 是插件间依赖（仅插件 ID）：启用前依赖必须已注册且已启用（缺失/未启用分别 `409 plugin_dependency_missing` / `plugin_dependency_not_enabled`）；依赖图成环在注册时拒绝；`package.json` 顶层 `dependencies` 保持 npm 运行时依赖语义，不会被误读。

首次注册默认停用，经 `helmx plugins enable <id>` 显式激活。

### ③ 后端：TypeScript 源码免构建直接加载

后端入口导出定义对象（外部加载器只接受对象形式默认导出，不接受工厂函数）：

```typescript
import { type PluginDefinition } from '@helmx/protocol';

export default {
  id: 'sample-plugin',
  name: '示例业务插件',
  version: '1.0.0',
  definePlugin(ctx) {
    // 1. 配置 Schema（secret: true 自动分离至 credentials.json 并入 SecretStash；
    //    string 字段可用 format 声明宿主标准选择控件：model / node / profile）
    ctx.configSchema({
      apiKey: { type: 'string', secret: true, description: '远端服务认证密钥' },
      retryCount: { type: 'number', default: 3 },
      model: { type: 'string', format: 'model', label: '执行模型' },
      nodeId: { type: 'string', format: 'node', label: '目标计算节点' },
    });

    // 2. 持久状态文档（紧凑状态；单文档 JSON 上限 2 MiB）
    const statsDoc = ctx.doc('stats', { totalCalls: 0 }, { public: true });

    // 3. 单点 Schema 动作（五端复用 + 会话动作目录自动发现）
    ctx.action({
      id: 'send_notice',
      description: '发送业务通知消息',
      promptGuidelines: ['发送前核对目标与内容；失败时如实报告，不自动重复发送'],
      inputSchema: {
        type: 'object',
        properties: { target: { type: 'string' }, content: { type: 'string' } },
        required: ['target', 'content'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { success: { type: 'boolean' } },
        required: ['success'],
        additionalProperties: false,
      },
      exposeAsTool: true,
      async handler(input) {
        statsDoc.update((s) => ({ ...s, totalCalls: s.totalCalls + 1 }));
        return { success: true };
      },
    });

    // 4. 后台服务与在途任务声明（停用预检消费）
    let activeJobs = 0;
    ctx.service({
      id: 'worker-service',
      async start() {},
      async stop() {},
      liveTasks() {
        return activeJobs > 0 ? [`job-count:${activeJobs}`] : [];
      },
    });
  },
} satisfies PluginDefinition;
```

加载机制：宿主经 Node `module.registerHooks` 钩子加载源码，`.ts` / `.tsx` 经插件构建端口同步转译（不打包）按依赖闭包逐文件处理；`import.meta.url` 始终指向插件目录内真实源文件；裸 npm 说明符从插件自身目录解析（可自带 `node_modules`），`@helmx/*` 协议包与宿主共享同一实例。加载器不承诺解析 `tsconfig` `paths` 别名。插件根注册成功后常驻宿主进程；停用不卸载已加载模块，完全重载代码走 `helmx plugins reload`。**`definePlugin` 顶层不要调用 `ctx.host.*`**（doctor 的 register 检查会如实失败）——宿主调用应放入动作处理器、服务生命周期或钩子内。

#### `ctx.action` 五端映射与暴露方式

一次 Schema 声明自动映射：HTTP（`POST /api/actions/<pluginId>/<actionId>`）、CLI（`helmx <plugin> <action>`，`cli.command` 可覆写路径、`cli.positional` 按序消费位置参数、`readFileInto` 读本地文件入字段、`cli.timeoutMs: 0` 表示无超时）、Agent Tool（`exposeAsTool: true` 直接入工具列表）、Workflow（`action('pluginId.actionId', input)`）与 Web UI（`ctx.callAction`）。三种暴露方式的边界：

| 方式 | 会话内形态 | 适用场景 |
| :--- | :--- | :--- |
| 自动发现（缺省） | `<available_actions>` 目录摘要，经 `run_action` 按需调用 | 大多数动作；目录成本最低 |
| `exposeAsTool: true` | 独立模型工具（schema 即 inputSchema），不重复列目录 | 高频/需模型主动选用 |
| `ctx.tool(spec)` | 不进五端映射与目录，仅模型可见 | 非业务能力的会话内机制 |

目录随插件启停自动增删，无需修改 SYSTEM.md。完整契约获取：`run_action({ actionId, describe: true })` 只读自省，或 `helmx actions list --json`。`scope`（conversationIds / tags / profileIds / modelProviders）同时约束目录可见性、describe 与调用；人工 HTTP/CLI 不受 scope 限制。`idempotent: true` 声明是安全重试承诺，工作流账本据此做前缀缓存复用与恢复重跑。

### ④ 前端：client.tsx 单轨与双共享包（`@helmx/ui` + `@helmx/plugin-client`）

视图类扩展点统一 React 组件单轨（`UiSpecBase` 只接受 `client: ClientComponentRef`）。宿主通过 `@helmx/plugin-build` 将两个正交的共享浏览器包虚拟化为全局命名空间，与宿主共享同一份 React 与实例（外部插件严禁导入 `/pure` 子路径）：

1. **`@helmx/ui`**（唯一真源 `UI_SHARED_EXPORTS`，虚拟化至 `globalThis.__helmx_shared_ui`）：独立 Quiet Surface 设计系统，零插件运行时依赖——提供全部通用 UI 原语、布局外壳、图标、作用域/语言上下文、剪贴板与纯格式化函数；
2. **`@helmx/plugin-client`**（唯一真源 `PLUGIN_CLIENT_SHARED_EXPORTS`，与 `UI_SHARED_EXPORTS` 严格不相交，虚拟化至 `globalThis.__helmx_shared_plugin_client`）：纯插件运行时 Hooks、插件间插槽与宿主耦合组件（`ModelPickerControl`、`Markdown*`、`ToolCallDetails`）。

| 包 | 分类 | 符号 |
| :--- | :--- | :--- |
| `@helmx/ui` | 作用域与多语言 | `UiScope` / `useUiScopeId`、`UiLocaleProvider` / `useUiLocale` / `useUiTranslator` 与协议语言纯函数（`HELMX_LOCALES`、`DEFAULT_HELMX_LOCALE`、`isHelmxLocale`、`normalizeLocaleTag`、`parseLocalizedText`、`resolveLocalizedText`、`createLocaleTranslator`） |
| `@helmx/ui` | 基础控件与表单 | `Button` / `IconButton`（5 变体 `secondary \| primary \| ghost \| danger \| inline`，禁 `default`；`md/sm/xs` 三档、`pending` 忙态、`forwardRef` 兼容 Radix `asChild`）、`Input` / `Textarea`（`size`/`prefix`/`suffix`/`mono`/`invalid` + `FieldContext` 自动接线）、`Field` / `HelperText` / `ErrorText`、`Switch`、`Select` / `MultiSelect`、`Checkbox`、`Tabs` / `TabsList` / `TabsTrigger` / `TabsContent` / `TabCount` / `SegmentedControl`、`Dialog` 系列 / `ModalDialog`、`Popover` 系列、`Tooltip` / `TooltipProvider` 系列、`DropdownMenu` 系列、`AlertDialog` 系列 / `ConfirmDialog`、`SearchBox`、`EmptyState`、`LoadingState`、`StatusLight`（`STATUS_LIGHT_TONES`、`normalizeStatusLightTone`、`isKnownStatusLightStatus`）、`Badge`、`Kbd`、`MonoId`、`ViewBoundary`、`Callout` |
| `@helmx/ui` | 布局、卡片与工具 | `Screen`、`ScreenSection`、`ScreenToolbar`、`Stack`、`Card`、`SelectCard` + `CardGrid`、`List` + `ListRow`、`DataTable`、`KvGrid`、`DetailDrawer`、`DockTray` / `DockTrayRow`、`ZoomPanStage`、`HelmxIcon`、`CopyButton` / `copyToClipboard`、`formatTime` / `formatCompactTimestamp` / `formatDurationMs` / `formatStopwatchMs` / `formatOffsetMs` / `resolveConversationTiming` / `formatBytes` |
| `@helmx/plugin-client` | 插件运行时 Hooks | `usePluginContext`（`callAction / fetchRoute / submitInput / openScreen / openSplitScreen / openConversationDrawer / openArtifact / openWorkbench / notify / theme / locale / translate / composer`）、`usePluginDoc` / `usePluginDocState`、`usePluginSessionDoc` / `usePluginSessionDocState`、`useConversations`、`useConversation`、`useHostModels` / `useHostNodes` / `useHostProfiles`（稳定句柄只读切片，严格区分 `undefined` 与空集合）、`usePlugins`、`usePluginConfig`、`usePluginAction`、`usePluginLocale` / `usePluginTranslator`、`useScreenParams`、`useScreenDrawer`、`useToolActivity`、`useTimelineToolCalls`、`useSharedNowMs`、`usePanelShortcut`、`useComposerCommand` |
| `@helmx/plugin-client` | 宿主耦合组件与插槽 | `ModelPickerControl`（`variant="composer \| field"`，配套 `formatModelShortName`、`resolveEffectiveThinkingLevel`、`resolveDefaultChainThinkingLevel`）、`MarkdownView`、`MarkdownText`、`CodeBlockView`、`ToolCallDetails`、`PluginSlot`、`PluginScope` |

```tsx
import { HelmxIcon, KvGrid, Screen, ScreenSection } from '@helmx/ui';
import { usePluginDoc } from '@helmx/plugin-client';

export function SampleWidget() {
  const stats = usePluginDoc<{ totalCalls: number; failedCalls: number }>('stats');
  return (
    <Screen title={<><HelmxIcon name="activity" size={14} />业务运行状态</>}>
      <ScreenSection title="概览">
        <KvGrid items={[{ key: '累计调用', value: stats?.totalCalls ?? 0 }]} />
      </ScreenSection>
    </Screen>
  );
}
```

后端注册组件引用（module 为相对 clientRoot 的路径、export 为具名导出名）：

```typescript
ctx.ui.workbenchPanel({ id: 'sample-widget-panel', label: '业务监控', client: { module: 'index.tsx', export: 'SampleWidget' } });
```

- **样式托管链**：插件样式以 clientRoot 内本地 `.css` 导入（`import './styles.css'`），不得写进宿主样式表。编译器按依赖顺序合并 CSS（根内本地 `@import` 允许；根外、符号链接逃逸与远程 `@import` 拒绝），经保留导出 `__helmxClientCss` 内联进插件 JS；宿主注入 `<style data-helmx-plugin-css>`，停用/卸载或登出时回收。`url()` 支持 `data:` 内联与 HTTP(S) 绝对地址，本地相对与片段资源 URL 显式拒绝。可复用宿主设计变量（`var(--fg-muted)`）与通用类（`.badge`、`.btn`）。插件私有样式表同样受 `:hover` 门禁约束（`:hover` 规则必须在 `@media (hover: hover)` 内，`pnpm check:hygiene` 对插件 CSS 一并检查）。
- **两条硬纪律**：界面文案与状态徽标**严禁 Emoji**，图标统一 lucide 线性名；`client.tsx` 是可信代码而非沙箱——展示不可信 HTML 必须用 `<iframe sandbox srcDoc>` 且默认不授予脚本、同源、表单或导航权限，不得直接注入宿主 DOM。

### 自检、发现、启用与热重载

```bash
# 静态自检（真实执行，不是近似检查）
helmx plugins doctor /root/code/my-plugin     # 按目录
helmx plugins doctor my-plugin                # 按已注册插件 id

# 增量发现：放入新插件目录后无需重启 Hub（只注册未注册的，默认停用）
helmx plugins rescan
helmx plugins enable my-plugin

# 受控热重载：不重启 Hub 重载插件代码
helmx plugins reload my-plugin
```

- **doctor 四层检查**逐项真实执行：manifest 合法性与入口越根 → backend TS 转译与代际导入 → register 临时 PluginHost 真实执行 `definePlugin`（与生产同一校验链：action/tool/ui/doc/sessionDoc/kv/service/provider 形状、重复、scope，内置临时内存 `doc` / `sessionDoc` 存储并放行顶层 `ctx.host.onEvent` 注册）→ client 编译并校验具名导出真实存在（悬空 `export` 在此暴露，不留到运行期渲染空白）。检查使用独立代际号（`?helmxgen=N`），不影响已注册实例；doctor 专用后端对运行期 `ctx.host.*` 读写调用一律 501 显式拒绝——`definePlugin` 顶层依赖运行期宿主查询/变更的插件在此如实失败，这是设计而非缺陷。
- **reload 安全链**：在途任务预检（`409 plugin_has_live_tasks`）→ dry-run 完整 doctor 预检（失败则旧实例保持不动，`422 plugin_reload_preflight_failed` 附完整报告）→ 新代际切换（失败用旧代回滚）→ 启用状态保持。内置插件禁止热重载（403）。
- **受管包安装**（区别于手放置入目录）：`helmx plugins install npm:<spec>|git:<repo>[@<ref>]|<https-git-url>|<本地路径> [--enable]`、`helmx plugins update [<id>] [--all] [--source <source>]`（`--all` 顺序更新全部受管外部插件，`--source` 支持保留既有 `ctx.doc`/`ctx.kv` 数据换源升版；内容未变时跳过重载并回报 `changed: false`）、`helmx plugins remove <id> [--yes]`。同一规范本地目录重复执行 `helmx plugins install` 会原地幂等热更新（保留既有 `ctx.doc` 数据，未显式传 `enable: false` 时确保启用）；不同来源覆盖既有插件 ID 仍诚实拒绝 `409 plugin_package_already_installed`。安装启用即在 Hub 内执行可信插件代码，无沙箱；来源由 Hub 解析，本地路径相对 Hub 主机。

## 常见进阶模式

### 工具展示元数据与时间线分片订阅

- **三通道结果分离**：`ctx.tool` 返回纯字符串（入 `output`）或 `PluginToolResultEnvelope`（`{ output?, structuredOutput?, presentationMeta?, isError? }`），分别承载模型文本、程序化结果（配合 `structuredOutputSchema`）与有界 UI 重放元数据（配合 `presentationMetaSchema`，硬上限 64 KiB UTF-8 / 深度 12 / 2000 节点，落盘至 `details` 且不进模型上下文）；`ctx.action({ exposeAsTool: true })` 保持裸业务返回值不变，通过可选 `presentationMetaSchema` + `projectPresentationMeta(input, output)` 投影展示元数据。
- **`toolView` 组件契约**：接收 `ToolViewProps`，直接读取 `props.presentationMeta`（不再提供旧 `structuredOutput` 或 `siblingCalls`），严禁 `JSON.parse(props.result)` 兜底；需要关联同时间线同类工具调用时，调用 `@helmx/plugin-client` 的 `useTimelineToolCalls(toolName)` 读取按工具名分片的 `TimelineToolCallSummary[]`（无关工具与流式文本更新零重渲染）。
- **只读契约自省**：运行 `helmx plugins manifest <id>`（或 `GET /api/plugins/:id/manifest`）可随时查看任意插件经确定性排序与边界校验的 `PluginManifestProjection`（含 `tools[].structuredOutputSchema` / `presentationMetaSchema`、`actions`、`ui`、`routes`、公开 `docs` 与去默认密码的 `configFields`）；`helmx plugins doctor` 也会在 `register` dry-run 阶段捕获 `report.manifest`。

### 节点详情子插槽

```typescript
import { NODE_DETAIL_SECTION_SLOT } from '@helmx/protocol';
ctx.ui.slot({ id: 'node-inspection', target: NODE_DETAIL_SECTION_SLOT, client: { module: 'client.tsx', export: 'NodeInspectionSection' } });
```

组件接收 `{ nodeId, isLocal, isOnline, isNew: false }`，按 `nodeId` 调用插件自己的 Action 获取诊断。宿主保留插槽 `PROFILE_DETAIL_SECTION_SLOT`（虚拟命名空间 `builtin:profile/detail-section`，不对应同名插件）同理（Props `{ profileId, isNew, disabled }`）。

### 输入补全源

补全源三种数据源：`{ kind: 'doc', name, itemsField }`（公开文档顶层数组字段）、`{ kind: 'action', actionId }`（须声明 `idempotent: true`；输入 `{ query, conversationId }` 输出 `{ items: Array<{id, label, insertText, hint?, icon?}> }`）、`{ kind: 'sessionDoc', ... }`。补全只插入 `insertText`，不执行、不发送、不审批。

### 人类交互渠道插件（`ctx.humanChannel`：微信 / 飞书 / Telegram / Discord）

需要将外部聊天终端接为一等「人类交互渠道」时，在 `definePlugin(ctx)` 内声明 `ctx.humanChannel({ label, icon?, description? })` 获取专属 `HumanChannelHandle`（每插件至多声明一次）：

```typescript
import { type PluginDefinition } from '@helmx/protocol';

export default {
  id: 'wechat-channel',
  name: { en: 'WeChat Channel', 'zh-CN': '微信渠道' },
  definePlugin(ctx) {
    ctx.configSchema({
      botToken: { type: 'string', secret: true, label: 'Bot Token' },
      defaultProfileId: { type: 'string', format: 'profile', default: 'assistant', label: '默认角色' },
    });

    const channel = ctx.humanChannel({
      label: { en: 'WeChat', 'zh-CN': '微信' },
      icon: 'message-circle',
      description: '将微信私聊与命令转发至人类归属会话',
    });

    const bindings = ctx.kv<{ conversationId: number }>('chat-bindings');

    // 回复出站：turn_settled 自带本回合脱敏后的 assistantText（仅 outcome === 'completed' 且非空时提供）
    ctx.hook.onTurnSettled(async (payload) => {
      const channelInput = payload.inputs.findLast((i) => i.channel?.pluginId === ctx.pluginId);
      if (channelInput && payload.outcome === 'completed' && payload.assistantText) {
        // 将 payload.assistantText 发回 channelInput.channel.externalThreadId
      }
    });

    // 入站消息与斜杠命令：handle 严格限人类归属会话（ownedBy: 'human'），helmx 会话一律 409
    void channel;
    void bindings;
  },
} satisfies PluginDefinition;
```

设计边界与能力说明：

- **启用即授权，停用即吊销**：插件在 `enabled: false` 注册探测阶段仍会公开 `humanChannel` 宣言（插件中心与 CLI `plugins list / manifest` 可见），启用后立即激活；停用或重载后旧句柄立即抛 `409 plugin_context_expired`，在途通道调用计入 `liveTasks` 硬阻断停用；
- **完整交互原语**：`HumanChannelHandle` 提供 `createConversation`（`/new`，强制 `ownedBy: 'human'`）、`submitInput`（支持 `whenBusy` / `whenPendingAsk` / `attachments` / `requestId` 幂等 / 单回合 `model` 与 `thinkingLevel` / `externalMessageId` / `externalThreadId` / `senderName`）、`waitForInput`、`withdrawQueuedInput`、`continueConversation`（`/retry`）、`abortConversation`（`/stop`）、`resetConversation`（`/clear`）、`compactConversation`（`/compact`）、`forkConversation`（`/fork`，强制 `ownedBy: 'human'`）、`updateConversation`、`listAsks` 与 `answerAsk`（含 `403 ask_conversation_mismatch` 与 `expectedStateSeq` CAS 校验）；刻意不开放 `deleteConversation` 与 `replaceFromEntryId`；
- **不可伪造来源**：`channel.submitInput` 由宿主盖章写入 `origin: 'human'` 与 `input.channel = { pluginId, externalMessageId?, externalThreadId?, senderName? }`（经 `SecretStash` 脱敏），`onInput` 钩子不得伪造或篡改 `input.channel`（违规抛 `500 invalid_hook_result`）；Web 时间线与排队胶囊据此渲染来源标签；
- **宿主边界收敛**：无守卫 `ctx.host.abortConversation` / `resetConversation` / `compactConversation` 已从 `HelmxHostConversationApi` 移除（自动化操作须走 `*Guarded`）；非内置插件在 `ctx.host` 上禁止 `markConversationOwnership`（403），`createConversation` / `forkConversation` 默认锁定 `ownedBy: 'helmx'`（传 `'human'` 报 403），`updateConversation` 与 `setConversationRuntimeModel` 仅限操作 `helmx` 归属会话；同时非内置插件禁止经 `ctx.host.invokeAction` 调用非幂等 `core:*` 内核动作（返回 `403 forbidden`），避免绕过 `ctx.humanChannel` 或归属权守卫。

### 自举受管技能

动作目录指引适合简短要点；需要完整手册时用受管技能自举（内置与外部插件同一端口）：

```text
my-plugin/
├── index.ts
└── skill-assets/
    ├── SKILL.md          # frontmatter: name / description / managedByPlugin: my-plugin
    └── references/rollback.md
```

```typescript
ctx.service({
  id: 'skill-bootstrap',
  async start() {
    await ctx.host.skills.ensureSkill({
      id: 'deploy-guide',
      skillMd: readFileSync(join(skillDir, 'SKILL.md'), 'utf-8'),
      references: { 'rollback.md': readFileSync(join(skillDir, 'references/rollback.md'), 'utf-8') },
    });
  },
  async stop() {},
});
```

三个生效条件：`managedByPlugin` 必须是本插件 ID（宿主校验防冒名，受管技能常规写入接口 403）；随插件启停进出可用目录（停用不留幻影提示词）；受 `Profile.skills` 白名单过滤（限定目录的 Profile 需显式勾选才可见）。

## 配置、数据与错误边界

- **配置**：`ctx.configSchema` 声明字段（`type: string/number/boolean` + `label` / `description` / `default`，`string` 字段支持 `format: 'model' | 'node' | 'profile'` 由宿主渲染标准选择控件——模型目录 / 计算节点 / Profile，渲染权永远在宿主，插件不自带表单组件；存储值仍是普通字符串 id）；`secret: true` 自动分离至 `credentials.json` `pluginSecrets.<pluginId>` 并入 SecretStash 脱敏。插件配置写入**仅走管理面**（Web 插件中心或 `helmx plugins config <id>`），`ctx.host` 不提供自写配置端口；插件运行期由用户命令或动作动态变更的状态（如聊天频道/会话级 Profile 绑定）应存入 `ctx.kv` / `ctx.doc`，以 `ctx.getConfig()` 作为静态默认兜底。
- **契约自查（升级后对齐）**：升级 Helmx 后，外部插件应先运行 `helmx plugins types [dir]` 刷新 `.helmx/types/` 离线类型快照，再执行 `tsc --noEmit`（建议配合 `keyof LocalHostPort extends keyof HelmxHostApi` 静态断言）与 `helmx plugins doctor [dir]`，在上线前暴露宿主端口签名漂移，避免运行期惰性触发 `TypeError`。
- **数据**：专属数据目录 `<dataDir>/plugins/<id>/`；`ctx.doc` / `ctx.sessionDoc` 与 `ctx.kv<T>(namespace)` 在 `state.sqlite` 按 `<id>` 严格隔离；单文档超 2 MiB 显式 `413 plugin_doc_too_large`，`ctx.kv` 按条目独立存储并自动 SecretStash 脱敏（单条上限 256 KiB，超限 `413 plugin_kv_too_large`），大体量内容落盘文件资产。
- **错误边界**：所有外部输入（HTTP body、动作入参、事件载荷）在入口边界 Schema 校验，非法显式拒绝；能力不支持、节点离线（`409 node_offline`）、交接失败必须显式报错附诊断，绝不静默降级、绝不编造 fallback 数据；错误信封统一 `{ error: { code, message, details? } }`。加载/启用失败置 `status: failed` 附结构化 `error`（`stage: scan | load | define | enable`），不拖垮内核。

## 源码与测试入口

| 内容 | 位置 |
| :--- | :--- |
| 外部加载器与入口探测 | `packages/kernel/src/plugins/external-loader.ts`、`scan-visitor.ts` |
| 清单解析（plugin.json / package.json helmx 字段） | `packages/kernel/src/plugins/plugin-manifest.ts` |
| doctor 四阶段 | `packages/kernel/src/plugins/plugin-doctor.ts` |
| 受管包安装 | `packages/kernel/src/plugins/package-manager.ts`、`package-store.ts` |
| client 编译实现 | `packages/plugin-build/` |
| 共享 UI 设计系统 | `packages/ui/` |
| 共享插件运行时 SDK | `packages/plugin-client/` |
| CLI 脚手架模板 | `packages/cli/src/commands/scaffold-templates.ts` |
| 测试 | `packages/kernel/test/plugins.test.ts` 与 `plugin-*.test.ts`（生命周期、依赖、doctor、受管包）、`packages/cli/test/`（init/doctor/reload 命令）、`packages/plugin-build/test/`、`packages/ui/test/`、`packages/plugin-client/test/` |

## 相关文档

- [插件系统设计与契约](overview.md)：`definePlugin(ctx)` 能力面、五端映射与停用预检
- [生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)：4 个 Hook 与 10 个 UI surface
- [Web 前端设计系统](../conventions/web-frontend.md)：视图形态、字号与零 Emoji 铁律
