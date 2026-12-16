/** DOM scroll helpers shared by conversation-timeline widgets. */

const PIN_EPSILON_PX = 1

function pinWithin(scroller: HTMLElement, el: HTMLElement, targetTop: number): boolean {
  const delta = el.getBoundingClientRect().top - targetTop
  if (Math.abs(delta) <= PIN_EPSILON_PX) return true
  scroller.scrollTop += delta
  return false
}

/** 把 `el` 的视口 top 钉回 `targetTop`：按由内到外逐层修正可滚动祖先的 `scrollTop`，最后兜底窗口滚动。
 *  用于「DOM 替换把原生 overflow-anchor 锚点一起删掉」的场景（如代码块折叠换掉整个正文）：
 *  浏览器不会补偿这种高度变化，视口会停在原本位于下方的内容上；在 layout effect 里同步调用可赶在绘制前修正。 */
export function pinElementViewportTop(el: HTMLElement, targetTop: number): void {
  const doc = el.ownerDocument
  const win = doc.defaultView
  if (win === null) return
  const root = doc.scrollingElement
  for (let node = el.parentElement; node !== null && node !== root; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue
    const { overflowY } = win.getComputedStyle(node)
    if (overflowY !== 'auto' && overflowY !== 'scroll') continue
    // 内层滚到头时元素没动到位，交给外层继续补齐。
    if (pinWithin(node, el, targetTop)) return
  }
  if (root instanceof HTMLElement && root.scrollHeight > root.clientHeight) pinWithin(root, el, targetTop)
}
