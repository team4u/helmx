/**
 * Bilingual (`en` + `zh-CN`) domain display copy for the `builtin:notes` editor wrapper.
 * Zero Emoji; pure `.ts` module so `NoteWysiwygEditor.tsx` remains Fast Refresh compliant.
 */
import type { LocalizedText } from '@helmx/protocol/browser'

export const NOTES_EDITOR_COPY = {
  titleLabel: { en: 'Title', 'zh-CN': '标题' },
  titlePlaceholder: { en: 'Note title...', 'zh-CN': '输入笔记标题...' },
  uploadingAttachment: { en: 'Uploading attachment...', 'zh-CN': '正在上传附件...' },
  unclosedFrontmatterTitle: {
    en: 'Unclosed YAML frontmatter',
    'zh-CN': 'YAML 元数据未闭合',
  },
  unclosedFrontmatterBody: {
    en: 'This note starts with `---` without a matching closing `---` line. Close the frontmatter block in Source mode before switching to WYSIWYG.',
    'zh-CN': '当前笔记以 `---` 开头但缺少闭合的 `---` 行。请先在源码模式下补齐闭合分隔线，再切换到所见即所得模式。',
  },
  rawRecordHeading: { en: 'Original record', 'zh-CN': '原始记录' },
  rawRecordReadOnly: { en: 'Read-only · preserved on save', 'zh-CN': '只读 · 保存时原样保留' },
  shortcutSaveHint: { en: 'to save', 'zh-CN': '保存' },
  modClickLinkHint: { en: 'Cmd/Ctrl+Click opens links', 'zh-CN': 'Cmd/Ctrl+点击打开链接' },
  unsavedChanges: { en: 'Unsaved changes', 'zh-CN': '有未保存修改' },
} as const satisfies Record<string, LocalizedText>
