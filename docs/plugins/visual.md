# 可视化卡片（`builtin:visual`）

在聊天里用 `visual` 围栏展示由 HTML 片段、CSS 和内联 SVG 组成的静态卡片，用 `svg` 围栏画可缩放的独立矢量图，用 `html-preview` 围栏展示小型离线交互演示。可以在一条消息里用正文串起多张卡。每张卡有独立的版面和样式。`html`、`css`、`xml` 围栏仍显示源码。

`validate` 和 `present` 都支持只读查询。`present_visual` 调用同一个 `present` 动作，只检查提交的源码并返回校验回执。校验期间不会运行页面脚本、读取会话历史或创建独立资源。停用插件会撤下校验动作、工具、技能和渲染入口。

## 从聊天到工作台

在 Web 对话中，助手可以用 `present_visual` 一次提交 `language`（`visual`、`svg` 或 `html-preview`）和不带围栏的 `code`。检查通过后，回答区直接读取该次调用的原文。工具只返回简短的校验结果。失败时助手会收到诊断和修正建议，失败的尝试留在过程区。重开对话或分叉时沿用工具历史，超过消息摘要上限的输入在展示时按原条目取回。脱离对话调用 `present` 动作只会拿到校验结果。

直接交付时，回执中的 SHA-256 摘要绑定语言和完整源码。源码含已登记机密时会被拒绝。回放时，如果源码被修改、截断或无法核对，卡片会提示不可用。ACP 会优先保留带回执的原文，超过会话记录预算时可能无法恢复。

围栏适合在段落之间插图。生成时显示占位，闭合后才交给沙箱。中断、校验失败或隔离预览加载失败时，默认收起源码。可以查看和复制诊断，或在当前会话明确请求助手修正。

静态卡片与正文左右对齐。桌面端将鼠标移入卡片或用键盘聚焦时，右上角显示更多菜单。触屏设备在卡片下方靠右显示菜单。菜单提供放大、查看或复制源码、导出和固定。放大独立 SVG 后可以拖动画布、双指缩放，或聚焦画布后用 `+`、`-` 和 `0` 调整与复位。导出保存净化后的单文件 HTML 或 SVG，保留导出时的主题，文件不含测高脚本。复制得到的是原始围栏内容。只读预览保留查看、复制和放大。

选择“固定到工作台”会在当前浏览器按会话保存源码快照，并打开 `visual-cards` 面板。用顶部选择器切换，点移除按钮并确认可取消固定，原消息保持不变。相同格式和源码共享一条记录。每个会话最多 20 张，序列化总量约 192 KiB，超限会提示先取消其他固定。受浏览器存储配额和宿主最近会话缓存限制，删除会话或登出会清理本地记录。长期留存请导出文件。

## 运行 HTML 演示

显式使用 `html-preview`，提交一个 UTF-8 最多 48 KiB 的完整 HTML 文档。解析器检查体积、显式的 `<html>` 与 `</html>` 以及非空的正文。它不执行 JavaScript，也不验证程序逻辑。把样式、脚本和数据放在同一个文件里，为小屏保留可换行的布局。下面的滑杆在运行后才启用。

```html-preview
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>每小时用电量</title>
  <style>
    :root { color-scheme: light dark; font: 1rem/1.6 system-ui }
    body { margin: 1rem } input { display: block; width: 100% }
    output { font-size: 1.5rem; font-variant-numeric: tabular-nums }
  </style>
</head>
<body>
  <label>功率（瓦）<input id="power" type="range" min="0" max="2000" step="100" value="800" disabled></label>
  <output for="power">800 瓦 × 1 小时 = 0.8 度电</output>
  <script>
    const power = document.querySelector('#power')
    power.disabled = false
    power.addEventListener('input', () => {
      document.querySelector('output').value = `${power.value} 瓦 × 1 小时 = ${power.value / 1000} 度电`
    })
  </script>
</body>
</html>
```

- 生成时仅显示占位。围栏未闭合就中断或文档检查失败时，可展开查看源码与诊断。检查通过后，`@helmx/ui` 的 `HtmlSandbox` 先展示静态 HTML，通过浏览器内容安全策略限制外部请求。请只运行可信演示。点“运行”才允许内联脚本，点“停止”恢复静态预览，“重载”按当前模式重新加载。
- 工具栏的卡片菜单支持放大、查看或复制原文、下载 `.html` 和固定到同一个视觉卡片工作台。手机上放大后全屏显示。只读预览只允许放大、查看和复制，放大后仍禁用脚本。**下载的是原始 HTML，独立打开时脚本可能执行，也不受预览沙箱限制。**
- 离屏、页面隐藏、打开源码或放大时，原预览释放资源。返回、放大和打开固定快照都从静态模式开始。固定仅保留源码，演示中的输入和运行进度不会保存。
- 大文件和正式交付使用 `.html` 产物或根目录含 `index.html` 的多页 ZIP。助手在回答中独立成段写 `[演示](artifact:<id> "html-preview")` 即可嵌入原型卡片。同一段的多个标记链接共用一张卡。普通 `[演示](artifact:<id>)` 保持为链接。产物卡片由 Web 提供，停用插件后仍可查看。详见[文件预览的用法和限制](../guides/daily-conversation.md#html-preview)。

## 静态卡片的校验和布局检查（`visual`、`svg`）

`builtin:visual.validate` 仅检查 `visual` 和 `svg`，与浏览器共用解析器。输入 `language` 和 `code`，返回 `ok`、`issues`、`stats`、`limits` 和 `capabilities`。错误位置从第 1 行第 1 列算起。支持的属性、函数和引用目标也可从技能的 `references/capabilities.md` 查到。以下命令只校验源码。

```sh
helmx visual validate '<svg viewBox="0 0 120 60"><circle cx="60" cy="30" r="24"/></svg>' --language svg --json
```

静态检查会提示固定宽度、缩放后的小字，以及部分水平条形图的比例偏差。它只比较位置和高度相同的两条矩形与同一行唯一的百分比标签，遇到变换或歧义时跳过。警告不阻止展示。数据来源、分母、关系方向及条件分支仍需人工或助手核对。

在更多菜单选“检查布局”，可以切换 280 和 900 像素宽的独立预览，查看实际尺寸、横向溢出、小于 10 像素的 SVG 文字数，以及前 160 个可见 SVG 文字框的疑似重叠数。测量结果可复制。发现溢出、小字、疑似重叠或条形比例偏差时，可以用“请求重新生成”预览原始源码和诊断。确认后才会发送到当前会话。普通预览按需为小字图解留出横向滚动空间。

## 示例 · 一张卡回答一个问题

下面是一组示例读数。前一张卡强调最近六次的变化，后一张图解释读数取自哪里。两段可以放在同一条消息中。

### 六次采样，升温 3 °C

```visual
<style>
.sample{display:grid;grid-template-columns:minmax(8rem,1fr) minmax(0,2fr);align-items:center;gap:1rem;padding:1rem;background:var(--surface);border:1px solid var(--border);border-radius:14px}
.sample strong{display:block;margin:.25rem 0;font-size:2rem;line-height:1.15;font-variant-numeric:tabular-nums}
.sample small{color:var(--muted);font-size:.85rem}
.sample svg{display:block;width:100%;height:auto}
.sample figcaption{display:flex;justify-content:space-between;color:var(--muted);font-size:.8rem}
@media(max-width:440px){.sample{grid-template-columns:1fr}}
</style>
<section class="sample" aria-label="温室 A 的气温变化">
  <div><small>温室 A · 12:00</small><strong>24 °C</strong><span style="color:var(--accent)">比 07:00 高 3 °C</span></div>
  <figure>
    <svg viewBox="0 0 300 96" role="img" aria-label="每小时气温依次为 21、21、22、23、22、24 摄氏度">
      <path d="M10 12H290M10 48H290M10 84H290" stroke="var(--border)" stroke-dasharray="4 4"/>
      <path d="M10 84H66L122 60L178 36L234 60L290 12" fill="none" stroke="var(--accent)" stroke-width="3" stroke-linejoin="round"/>
      <circle cx="290" cy="12" r="6" fill="var(--accent)"/>
    </svg>
    <figcaption><span>07:00 · 21 °C</span><span>12:00 · 24 °C</span></figcaption>
  </figure>
</section>
```

### 采样位置示意

```svg
<svg viewBox="0 0 360 195" role="img" aria-label="探头位于温室中央，离地一米五">
  <title>温室 A 的探头位置</title>
  <path d="M22 170V75L128 20L234 75V170Z" fill="var(--surface-2)" stroke="var(--muted)" stroke-width="2"/>
  <path d="M10 170H350M128 20V72" stroke="var(--muted)" stroke-width="2"/>
  <circle cx="128" cy="80" r="17" fill="var(--accent)" opacity=".15"/>
  <circle cx="128" cy="80" r="7" fill="var(--accent)"/>
  <path d="M140 80H268V170" fill="none" stroke="var(--accent)" stroke-dasharray="4 3"/>
  <g fill="var(--text)" font-size="16">
    <text x="145" y="70">探头</text><text x="278" y="130">1.5 m</text>
    <text x="38" y="155" fill="var(--muted)">温室 A</text>
  </g>
</svg>
```

## 静态卡片的编写与安全边界

- 把结论留在正文，图里标出数字、单位和比较基准。使用 Grid、Flex、简单选择器、内联样式或 `<style>`。可用 `@media(max-width:440px)` 按卡片实际宽度重排。使用 `rem` 跟随阅读字号。SVG 设置正尺寸 `viewBox`，保留文本边距并提供可读标签。更多完整示例见 [visual-cards 技能](../../packages/plugins/src/visual/skill/SKILL.md)。
- 可用变量为 `--bg`、`--surface`、`--surface-2`、`--surface-3`、`--text`、`--muted`、`--border`、`--accent`、`--success`、`--warning`、`--danger`、`--font-sans`、`--font-mono`。例如 `color:var(--text)`。浅色、深色和阅读字号改变时重新应用。
- 片段必须显式闭合。解析先在纯数据结构中完成，按元素、属性和 CSS 语法树白名单重建。拒绝事件、脚本、表单、链接、图片、嵌入页面、外部引用、CSS 转义、自定义动画、滤镜与 `foreignObject` 等。可以用 `fill="url(#wash)"` 指向同图渐变或图案，用 `marker-end="url(#arrow)"` 画箭头。支持 `clipPath`、`mask` 和 `use href="#id"`。引用仅限同图、类型匹配的单层目标，全卡 ID 唯一，禁止样式表 URL、外部引用、上下文绘制和递归展开。CSS 网格线使用 −64 到 64 之间的非零整数字面量，数学函数只支持加减运算。遇到诊断请简化图形、样式或拆分卡片。
- 每张最多 48 KiB、1200 个节点、24 层、5000 个几何数值。正文高度限制在 32 至 760 像素，超出时在卡内滚动。靠近视口时才挂载沙箱，远离时释放资源。复杂度限制降低异常输入的开销，无法保证所有浏览器的绘制成本。
- 独立 `sandbox` iframe 使用不透明来源，CSP 禁止网络、嵌入和表单提交。行内预览和布局检查只按哈希放行固定测量逻辑，通过专属 `MessageChannel` 报告整数高度或有上限的数值指标。放大预览不运行脚本。宿主页不解析卡片标记，源码只显示为纯文本。

可用原生 `<details><summary>标题</summary>内容</details>` 展开说明。允许单个主题变量别名，如 `--ink:var(--accent)`。如需短暂入场效果，用 `animation:fade-in 200ms` 或 `animation:rise-in 240ms ease-out`，只播放一次，并尊重减少动态效果的系统设置。
