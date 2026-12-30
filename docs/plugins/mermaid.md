# Mermaid 图表渲染（`builtin:mermaid`）

`builtin:mermaid` 接管聊天回复中的 ```` ```mermaid ```` 代码块，将其即时渲染为适配当前明暗主题的矢量 SVG 图表，并支持一键全屏缩放、平移查看与源码切换。

## 为什么好用 / 适用场景

- **架构图、时序图直接在对话里看**：无需把模型输出的 Mermaid 语法复制到第三方网页工具，聊天消息内自动排版为清晰流程图、状态图或时序图。
- **大图不挤在一小块里**：点击图表右上角「**放大预览**」，即可进入支持滚轮/双指缩放（25%–800%）、拖拽平移与「图表 / 源码」切换的全屏视口，看清复杂调用链。
- **自适应明暗主题与语法容错**：切换系统明暗主题时自动重绘配色；遇到语法拼写错误时直接显示具体报错与可复制的原始源码，并保留重试按钮，绝不留一片空白。

## 快速上手

在对话中让助理用 Mermaid 绘制流程图或时序图即可（支持所有标准 Mermaid 语法）。若节点标签内包含括号、方括号或冒号等特殊字符，建议用双引号包裹标签文本以防止解析歧义：

````markdown
```mermaid
flowchart LR
  User["用户请求 (Enter / CLI)"] --> Hub["Helmx Hub"]
  Hub -->|"安全路由"| Worker["工作树隔离执行"]
  Worker --> Gate["验收门禁: build + test"]
```
````

渲染完成后，代码块顶栏提供两个快捷操作：

- **放大预览**：按需懒加载全屏交互预览弹窗（`MermaidPreviewModal`），支持放大、缩小、重置居中适配、切换源码视图及 `Esc` 关闭；
- **复制源码**：一键复制原始 Mermaid 定义文本。

## 核心能力与工作机制

### 1. 主题自适应、防抖与串行渲染队列

客户端组件 `MermaidCodeBlock` 通过 `ctx.ui.markdownCodeBlock` 注册接管 `languages: ['mermaid']`：

- **明暗主题与测量字体栈**：读取宿主主题（light 映射 `neutral`、dark 映射 `dark` 与暗色主题变量），启用 `securityLevel: 'strict'` 与 `suppressErrorRendering: true`。渲染配置显式注入具体字体栈 `MERMAID_FONT_FAMILY`（因 Mermaid 使用 Canvas 2D 测量文字边界框，无法解析 `var(--font-sans)` 等 CSS 变量），防止中文与英文节点宽度估算偏窄截断标签。
- **按代码块完成状态渲染**：流式输出时显示「正在生成图表…」。围栏闭合后即可出图，正文可以继续输出。生成中断且围栏未闭合时，显示中断提示并保留可复制的源码。
- **防抖与串行队列**：已有预览的源码变化时沿用 250ms 防抖。渲染队列合并相同请求并串行调用 Mermaid。组件卸载或输入变化后丢弃迟到的结果。
- **200 条 LRU SVG 缓存**：按 `${theme}:${code}` 键缓存已渲染 SVG（上限 `200` 条 LRU 淘汰），滚动消息列表或重新展开会话时秒开不重算。

### 2. 全屏交互预览（按需懒加载）

全屏弹窗 `MermaidPreviewModal` 仅在用户首次点击「**放大预览**」时动态 `import()` 加载，不增加日常对话初始包体积；内置 `ZoomPanStage`（缩放范围 `0.25x`–`8x`，步进 `0.2`，支持双击/键盘缩放与居中 fit-window 适配）以及「图表 / 源码」分段切换。

### 3. 受控 npm 依赖打包与零预加载

Mermaid 库体积较大且仅服务本插件，因此采用**受控 npm 依赖**机制：

- 预构建分发包（`prebuiltClientDir`）已将 `mermaid` 静态打包进独立 chunk；
- 源码编译模式下，插件定义通过 `npmDependencies: { 'mermaid/dist/mermaid.esm.min.mjs': resolvePluginsPackageRoot() }` 交由宿主编译器打包并执行逐文件 containment 校验（不越解析根），依赖哈希随缓存清单持久化，源码或依赖变更自动失效重编译；
- 宿主浏览器端**零预加载**：只有真正遇到 ```` ```mermaid ```` 代码块时才会按需拉取对应 chunk。外部插件的等价声明方式为在清单中配置 `clientDependencies`。

## 动作、工具与 CLI 速查

本插件不注册 `ctx.action`、模型工具、斜杠命令或 CLI 命令，仅注册单一前端扩展点 `ctx.ui.markdownCodeBlock`（`id: 'mermaid-diagram'`，`languages: ['mermaid']`）。

## 配置、数据边界与停用语义

会话内容由宿主在读取时授权。渲染器仅处理已经交付的代码块。放大、缩放和复制均在浏览器内完成，无需额外读取会话或注册图表资源。停用插件会撤下 Markdown 渲染入口。

- **无配置与无持久状态**：本插件不声明 `ctx.configSchema`、不持有 `ctx.doc` 或 `ctx.kv`，渲染与缓存完全在浏览器内存完成，错误诊断不回传服务端。
- **停用与故障语义**：停用后对话中的 ```` ```mermaid ```` 围栏平滑回退为带复制按钮的普通代码块，不影响宿主 Markdown 排版与其他代码围栏插件；重新启用即恢复。若源码模式下缺少 `mermaid` 运行时依赖，插件加载阶段显式抛出 `500 mermaid_dependency_missing`，不会静默失败。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（代码块注册与依赖声明） | `packages/plugins/src/mermaid.ts` |
| 前端组件、全屏弹窗、加载队列与主题配置 | `packages/plugins/src/mermaid/client/`（`index.tsx`、`MermaidPreviewModal.tsx`、`mermaid-loader.ts`、`mermaid-theme.ts`、`mermaid-svg.ts`、`copy.ts`、`styles.css`） |
| 测试 | `packages/web/test/markdown-codeblock-plugins.test.ts`、`packages/plugins/test/plugin-client.test.ts` |

## 相关文档

- [交互卡片](openui.md)：同属 `markdownCodeBlock` 扩展点的交互卡片插件
- [日常对话与工作台指南](../guides/daily-conversation.md)：图片与 Mermaid 全屏灯箱预览体验
- [插件开发实战](plugin-development.md)：外部插件 `clientDependencies` 受控依赖声明
