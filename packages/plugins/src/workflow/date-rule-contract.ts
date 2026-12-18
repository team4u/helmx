export const WORKFLOW_DATE_RULE_PRESETS = ['today', 'yesterday', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth', 'lastNDays'] as const

/** 用同一个 IANA 时区的日历日期填充两个参数字段。 */
export interface WorkflowDateRule {
  preset: typeof WORKFLOW_DATE_RULE_PRESETS[number]
  timezone: string
  start: string
  end: string
  days?: number
}
