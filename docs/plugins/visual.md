# 可视化卡片（`builtin:visual`）

在聊天里用 `visual` 围栏展示由 HTML 片段、CSS 和内联 SVG 组成的静态卡片，用 `svg` 围栏画可缩放的独立矢量图。可以在一条消息里用正文串起多张卡。每张卡有独立的版面和样式。`html`、`css`、`xml` 围栏仍显示源码。

## 从聊天到工作台

生成时只显示占位。围栏闭合就可以阅读该卡，无须等待整条回复完成。若生成中断且围栏未闭合，或片段未通过校验，原位置显示诊断与可复制的源码。

卡片与正文左右对齐。桌面端将鼠标移入卡片或用键盘聚焦时，右上角显示更多菜单。触屏设备在卡片下方靠右显示菜单。菜单提供放大、查看或复制源码、导出和固定。放大独立 SVG 后可以拖动画布、双指缩放，或聚焦画布后用 `+`、`-` 和 `0` 调整与复位。导出保存净化后的单文件 HTML 或 SVG，保留导出时的主题，文件不含测高脚本。复制得到的是原始围栏内容。只读预览保留查看、复制和放大。

选择“固定到工作台”会在当前浏览器按会话保存源码快照，并打开 `visual-cards` 面板。用顶部选择器切换，点移除按钮并确认可取消固定，原消息保持不变。相同格式和源码共享一条记录。每个会话最多 20 张，序列化总量约 192 KiB，超限会提示先取消其他固定。受浏览器存储配额和宿主最近会话缓存限制，删除会话或登出会清理本地记录。长期留存请导出文件。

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

## 编写与安全边界

- 把结论留在正文，图里标出数字、单位和比较基准。使用 Grid、Flex、简单选择器、内联样式或 `<style>`。可用 `@media(max-width:440px)` 按卡片实际宽度重排。使用 `rem` 跟随阅读字号。SVG 设置正尺寸 `viewBox`，保留文本边距并提供可读标签。更多完整示例见 [visual-cards 技能](../../packages/plugins/src/visual/skill/SKILL.md)。
- 可用变量为 `--bg`、`--surface`、`--surface-2`、`--surface-3`、`--text`、`--muted`、`--border`、`--accent`、`--success`、`--warning`、`--danger`、`--font-sans`、`--font-mono`。例如 `color:var(--text)`。浅色、深色和阅读字号改变时重新应用。
- 片段必须显式闭合。解析先在纯数据结构中完成，按元素、属性和 CSS 语法树白名单重建。拒绝事件、脚本、表单、链接、图片、嵌入页面、外部引用、CSS 转义、自定义动画、滤镜、SVG `use` 与 `foreignObject` 等。可以用 `fill="url(#wash)"` 指向同图渐变。遇到诊断请简化图形、样式或拆分卡片。
- 每张最多 48 KiB、1200 个节点、24 层、5000 个几何数值。正文高度限制在 32 至 760 像素，超出时在卡内滚动。靠近视口时才挂载沙箱，远离时释放资源。复杂度限制降低异常输入的开销，无法保证所有浏览器的绘制成本。
- 独立 `sandbox` iframe 使用不透明来源，CSP 禁止网络、嵌入和表单提交。仅行内预览用脚本哈希放行固定测高逻辑，通过专属 `MessageChannel` 报告整数高度。放大预览不运行脚本。宿主页不解析卡片标记，源码只显示为纯文本。

可用原生 `<details><summary>标题</summary>内容</details>` 展开说明。允许单个主题变量别名，如 `--ink:var(--accent)`。如需短暂入场效果，用 `animation:fade-in 200ms` 或 `animation:rise-in 240ms ease-out`，只播放一次，并尊重减少动态效果的系统设置。
