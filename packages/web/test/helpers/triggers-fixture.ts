export const CRONS_DOC = {
  version: 1,
  jobs: [
    { id: 'daily-report', schedule: '0 9 * * *', text: '生成日报', mode: 'isolated', profileId: 'assistant', keepLast: 10, enabled: true, timezone: 'UTC', catchUp: false, lastRunAt: 1_800_000_000_000, nextRunAt: 1_800_086_400_000 },
    { id: 'broken', schedule: '0 * * * *', text: '失败任务', mode: 'isolated', profileId: 'assistant', keepLast: 5, enabled: false, timezone: 'UTC', catchUp: false, lastError: '投递失败：目标会话不存在' },
  ],
}
export const WEBHOOKS_DOC = { webhooks: [{ id: 'ci', hasSecret: true, description: 'CI 构建', mode: 'isolated', profileId: 'assistant', keepLast: 10, createdAt: 1_800_000_000_000 }] }
