import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ToastNotice } from './types.js'

export interface BatchResultCounts {
  fulfilled: number
  rejected: number
  firstError?: string
}

export function batchResultNotice(
  t: WebMessageTranslator,
  { fulfilled, rejected, firstError }: BatchResultCounts,
  titles: { success: string; partial: string; failure: string },
): Omit<ToastNotice, 'id' | 'createdAt'> {
  if (rejected === 0) return { type: 'notification', level: 'success', title: titles.success }

  const partial = fulfilled > 0
  const counts = partial ? t('shell.batch.resultPartial', { fulfilled, rejected }) : t('shell.batch.resultFailed', { count: rejected })
  return {
    type: 'notification',
    level: partial ? 'warning' : 'error',
    title: partial ? titles.partial : titles.failure,
    body: firstError ? `${counts}\n${firstError}` : counts,
  }
}
