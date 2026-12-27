import { useWebLocale } from '../i18n/use-web-locale.js'

const zh = {
  changes: '变化', here: '本会话关联', projectScope: '整个项目', all: '全局', preview: '预览会话',
  changesSummary: (pending: number, count: number) => `${pending} 条待答，共 ${count} 条变化`,
  unavailable: '执行会话不可用', interrupted: '工作中断',
  quiet: '暂时没有新变化。',
  global: '全局变化', project: '项目变化', related: '相关变化',
  phases: { active: '未完成', waiting: '等待中', review: '待验收', blocked: '受阻', paused: '已暂停', uncertain: '待核实' } as Record<string, string>,
  labels: { question: '等你决定', blocked: '待处理', error: '执行出错', done: '已完成', running: '进行中', following: '跟进中' },
  answer: '去回答', review: '去确认', handle: '去处理', original: '回到原文', open: '进入会话',
  read: '标为已读', recommended: '建议', directoryError: '无法加载项目目录',
}
const en: typeof zh = {
  changes: 'Changes', here: 'Related', projectScope: 'Project', all: 'Global', preview: 'Preview conversation',
  changesSummary: (pending, count) => `${pending} pending, ${count} ${count === 1 ? 'change' : 'changes'} in total`,
  unavailable: 'Execution conversation unavailable', interrupted: 'Work interrupted',
  quiet: 'No new updates.',
  global: 'Global changes', project: 'Project changes', related: 'Related changes',
  phases: { active: 'Open', waiting: 'Waiting', review: 'Awaiting review', blocked: 'Blocked', paused: 'Paused', uncertain: 'Needs verification' },
  labels: { question: 'Decision', blocked: 'Needs attention', error: 'Failed', done: 'Completed', running: 'In progress', following: 'Following' },
  answer: 'Answer', review: 'Review', handle: 'Review', original: 'View original', open: 'Open conversation',
  read: 'Mark as read', recommended: 'Recommended', directoryError: 'Could not load the project directory',
}

export function useActivityCopy() {
  const { locale } = useWebLocale()
  return locale === 'zh-CN' ? zh : en
}
