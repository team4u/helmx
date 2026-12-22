/** 文件链接的打开意图：Shift 或 Ctrl/Meta 单击固定为右侧标签页（`mode: 'pinned'`）；普通点击不传 mode，由宿主默认打开文件弹窗。 */
export interface OpenIntentModifiers {
  readonly shiftKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
}

export function wantsPinnedOpen(mods: OpenIntentModifiers): boolean {
  return mods.shiftKey || mods.ctrlKey || mods.metaKey
}
