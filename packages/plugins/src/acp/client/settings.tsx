/**
 * Settings page summary card for `builtin:acp` (`AcpSettingsPanel`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useMemo, type ReactNode } from 'react'
import './styles.css'
import {
  Button,
  HelperText,
  HelmxIcon,
  KvGrid,
  LoadingState,
  ScreenSection,
  Stack,
} from '@helmx/ui'
import { usePluginContext, usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import {
  ACP_AGENTS_DOC,
  ACP_STATUS_DOC,
  buildScreenTarget,
  parseAgentsDoc,
  parseStatusDoc,
} from './models.ts'
import {
  ACP_KV_ACTIVE,
  ACP_KV_CONFIGURED,
  ACP_KV_ENABLED,
  ACP_KV_IDLE,
  ACP_LOADING,
  ACP_OPEN_MANAGER,
  ACP_SETTINGS_NOTE,
  ACP_TITLE,
} from './copy.ts'

export function AcpSettingsPanel(): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const rawAgents = usePluginDoc(ACP_AGENTS_DOC)
  const rawStatus = usePluginDoc(ACP_STATUS_DOC)

  const agents = useMemo(() => parseAgentsDoc(rawAgents), [rawAgents])
  const statusByAgent = useMemo(() => parseStatusDoc(rawStatus), [rawStatus])

  const enabledCount = agents.filter((a) => a.enabled).length
  const activeCount = Object.values(statusByAgent).reduce((sum, s) => sum + s.active, 0)
  const idleCount = Object.values(statusByAgent).reduce((sum, s) => sum + s.idle, 0)

  return (
    <ScreenSection
      title={
        <span className="acp-settings-header">
          <HelmxIcon name="cpu" size={13} />
          <span>{t(ACP_TITLE)}</span>
        </span>
      }
    >
      <Stack gap="md">
        {rawAgents === undefined ? (
          <LoadingState label={t(ACP_LOADING)} />
        ) : (
          <KvGrid
            items={[
              { key: t(ACP_KV_CONFIGURED), value: agents.length },
              { key: t(ACP_KV_ENABLED), value: enabledCount },
              { key: t(ACP_KV_ACTIVE), value: activeCount },
              { key: t(ACP_KV_IDLE), value: idleCount },
            ]}
          />
        )}
        <HelperText>{t(ACP_SETTINGS_NOTE)}</HelperText>
        <div>
          <Button
            size="sm"
            variant="secondary"
            icon="external-link"
            onClick={() => ctx.openScreen(buildScreenTarget())}
          >
            {t(ACP_OPEN_MANAGER)}
          </Button>
        </div>
      </Stack>
    </ScreenSection>
  )
}
