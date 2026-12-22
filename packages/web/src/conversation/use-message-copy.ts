import { useCallback } from 'react'
import { copyToClipboard } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'

/** Copy from a message menu item: the menu closes on select, so the result is reported as a notice rather than a button state. */
export function useMessageCopyNotice(): (text: string) => void {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  return useCallback((text: string) => {
    void copyToClipboard(text).then((ok) =>
      pushNotice({ type: 'notification', level: ok ? 'info' : 'error', success: ok, title: t(ok ? 'common.copied' : 'conv.message.copyFailed') }),
    )
  }, [pushNotice, t])
}
