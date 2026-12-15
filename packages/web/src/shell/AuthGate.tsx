import { useState, type FormEvent } from 'react'
import { coreRpc } from '../lib/api.js'
import { Button, Card, Field, HelmxIcon, IconButton, Input, Stack } from '@helmx/ui'
import { useAuthConnection, useStoreActions, useThemePreferencesState } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { LocaleMenuButton } from '../ui/LocaleMenuButton.js'

export function AuthGate() {
  const { authConfigured } = useAuthConnection()
  const { theme, themePreference } = useThemePreferencesState()
  const { onAuthenticated, toggleTheme } = useStoreActions()
  const { t } = useWebLocale()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isSetup = !authConfigured
  const themeLabel =
    themePreference === 'system'
      ? t('shell.auth.themeSystem', { current: t(theme === 'dark' ? 'shell.theme.currentDark' : 'shell.theme.currentLight') })
      : t(themePreference === 'light' ? 'shell.auth.themeLight' : 'shell.auth.themeDark')
  const themeIcon = themePreference === 'system' ? 'monitor' : themePreference === 'light' ? 'sun' : 'moon'

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    if (isSetup && password.length < 8) return setError(t('shell.auth.passwordMin'))
    if (isSetup && password !== confirm) return setError(t('shell.auth.passwordMismatch'))
    setSubmitting(true)
    try {
      const res = await coreRpc.call(isSetup ? 'auth.setup' : 'auth.login', { password })
      await onAuthenticated(res.token)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('shell.auth.failed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="auth-gate">
      <Card className="auth-gate-card">
        <form onSubmit={(e) => void handleSubmit(e)}>
          <Stack direction="vertical" gap="lg">
            <div className="auth-gate-header">
              <div className="auth-gate-brand">
                <HelmxIcon name="sparkles" size={18} />
                <span className="auth-gate-title">{t('shell.auth.consoleTitle')}</span>
              </div>
              <Stack direction="horizontal" gap="xs" align="center">
                <LocaleMenuButton className="sidebar-locale-toggle" iconSize={14} tooltipSide="top" menuSide="bottom" menuAlign="end" />
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon={<HelmxIcon name={themeIcon} size={14} />}
                  label={themeLabel}
                  onClick={toggleTheme}
                />
              </Stack>
            </div>
            <div className="auth-gate-desc">{t(isSetup ? 'shell.auth.setupDesc' : 'shell.auth.unlockDesc')}</div>
            {error && (
              <div className="callout callout-error" role="alert">
                <HelmxIcon name="alert-circle" size={14} />
                <span>{error}</span>
              </div>
            )}
            <Field label={t(isSetup ? 'shell.auth.setPasswordLabel' : 'shell.auth.passwordLabel')} required>
              <Input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t(isSetup ? 'shell.auth.setPasswordPlaceholder' : 'shell.auth.passwordPlaceholder')}
                autoComplete={isSetup ? 'new-password' : 'current-password'}
                autoFocus
              />
            </Field>
            {isSetup && (
              <Field label={t('shell.auth.confirmLabel')} required>
                <Input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder={t('shell.auth.confirmPlaceholder')}
                  autoComplete="new-password"
                />
              </Field>
            )}
            <Button type="submit" variant="primary" icon={<HelmxIcon name="lock" size={13} />} pending={submitting}>
              {t(submitting ? 'shell.auth.verifying' : isSetup ? 'shell.auth.initialize' : 'shell.auth.unlock')}
            </Button>
          </Stack>
        </form>
      </Card>
    </div>
  )
}
