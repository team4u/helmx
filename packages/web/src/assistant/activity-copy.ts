import { useWebLocale } from '../i18n/use-web-locale.js'

const zh = {
  attention: '需要处理', changes: '关联', here: '本会话关联', projectScope: '整个项目', all: '全局', preview: '预览会话',
  changesSummary: (pending: number, count: number) => `${pending} 条待答，共 ${count} 条变化`,
  unavailable: '执行会话不可用', interrupted: '工作中断',
  quiet: '暂无关联会话或待办。',
  global: '关联 · 全局', project: '关联 · 整个项目', related: '关联 · 本会话',
  phases: { active: '未完成', waiting: '等待中', review: '待验收', blocked: '受阻', paused: '已暂停', uncertain: '待核实' } as Record<string, string>,
  labels: { question: '等你决定', blocked: '待处理', error: '执行出错', done: '已完成', running: '进行中', following: '跟进中' },
  answer: '去回答', review: '去确认', handle: '去处理', original: '回到原文', open: '进入会话',
  read: '标为已读', recommended: '建议', directoryError: '无法加载项目目录',
}
const en: typeof zh = {
  attention: 'Needs attention', changes: 'Related', here: 'This conversation', projectScope: 'Project', all: 'Global', preview: 'Preview conversation',
  changesSummary: (pending, count) => `${pending} pending, ${count} ${count === 1 ? 'change' : 'changes'} in total`,
  unavailable: 'Execution conversation unavailable', interrupted: 'Work interrupted',
  quiet: 'No related conversations or requests.',
  global: 'Related · Global', project: 'Related · Project', related: 'Related · This conversation',
  phases: { active: 'Open', waiting: 'Waiting', review: 'Awaiting review', blocked: 'Blocked', paused: 'Paused', uncertain: 'Needs verification' },
  labels: { question: 'Decision', blocked: 'Needs attention', error: 'Failed', done: 'Completed', running: 'In progress', following: 'Following' },
  answer: 'Answer', review: 'Review', handle: 'Review', original: 'View original', open: 'Open conversation',
  read: 'Mark as read', recommended: 'Recommended', directoryError: 'Could not load the project directory',
}

export function useActivityCopy() {
  const { locale } = useWebLocale()
  return locale === 'zh-CN' ? zh : en
}
