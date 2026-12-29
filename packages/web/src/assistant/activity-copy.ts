import { useWebLocale } from '../i18n/use-web-locale.js'

const zh = {
  changes: '关联', here: '本会话关联', projectScope: '整个项目', all: '全局', preview: '预览会话',
  changesSummary: (pending: number, count: number) => `${pending} 条待答，共 ${count} 条变化`,
  quiet: '暂无关联会话',
  global: '关联 · 全局', project: '关联 · 整个项目', related: '关联 · 本会话',
  handle: '去处理', original: '回到原文', open: '进入会话',
  directoryError: '无法加载项目目录',
}
const en: typeof zh = {
  changes: 'Related', here: 'This conversation', projectScope: 'Project', all: 'Global', preview: 'Preview conversation',
  changesSummary: (pending, count) => `${pending} pending, ${count} ${count === 1 ? 'change' : 'changes'} in total`,
  quiet: 'No related conversations',
  global: 'Related · Global', project: 'Related · Project', related: 'Related · This conversation',
  handle: 'Review', original: 'View original', open: 'Open conversation',
  directoryError: 'Could not load the project directory',
}

export function useActivityCopy() {
  const { locale } = useWebLocale()
  return locale === 'zh-CN' ? zh : en
}
