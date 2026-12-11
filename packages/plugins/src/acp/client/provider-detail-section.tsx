/**
 * Model Center provider detail drawer extension (`MODEL_PROVIDER_DETAIL_SECTION_SLOT`)
 * for `builtin:acp`. Renders enabled external ACP agent summary and a shortcut button
 * to `#/views/builtin:acp/acp` when inspecting the `acp` runtime provider.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { useMemo, type ReactNode } from 'react'
import type { ModelProviderDetailSlotProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  HelperText,
  HelmxIcon,
  List,
  ListRow,
  Stack,
  StatusLight,
  resolveLocalizedText,
  type LocalizedText,
} from '@helmx/ui'
import { usePluginContext, usePluginDoc, usePluginLocale } from '@helmx/plugin-client'
import {
  ACP_OPEN_MANAGER,
  ACP_PROVIDER_DRAWER_EMPTY,
  ACP_PROVIDER_DRAWER_NOTE,
  ACP_PROVIDER_DRAWER_TITLE,
  acpProviderAgentMeta,
} from './copy.ts'
import {
  ACP_AGENTS_DOC,
  ACP_STATUS_DOC,
  buildScreenTarget,
  parseAgentsDoc,
  parseStatusDoc,
  synthesizeAgentRows,
} from './models.ts'

export function AcpProviderDetailSection(props: ModelProviderDetailSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const rawAgents = usePluginDoc(ACP_AGENTS_DOC)
  const rawStatus = usePluginDoc(ACP_STATUS_DOC)

  const enabledRows = useMemo(() => {
    const agents = parseAgentsDoc(rawAgents)
    const statusByAgent = parseStatusDoc(rawStatus)
    return synthesizeAgentRows(agents, statusByAgent).filter((row) => row.enabled)
  }, [rawAgents, rawStatus])

  if (props.isNew || props.providerId !== 'acp') return null

  return (
    <Card
      variant="subtle"
      title={
        <Stack direction="horizontal" gap="xs" align="center" inline>
          <HelmxIcon name="cpu" size={13} />
          <span>{t(ACP_PROVIDER_DRAWER_TITLE)}</span>
          <Badge tone="neutral" className="tabular-nums">
            {enabledRows.length}
          </Badge>
        </Stack>
      }
    >
      <Stack gap="sm">
        <HelperText>{t(ACP_PROVIDER_DRAWER_NOTE)}</HelperText>
        {enabledRows.length > 0 ? (
          <List density="compact" keyboardNav={false}>
            {enabledRows.map((row) => (
              <ListRow
                key={row.id}
                title={row.name}
                meta={acpProviderAgentMeta(
                  row.defaultNodeId,
                  row.selectedModels.length,
                  row.activeExecutions,
                  row.warmIdleProcesses,
                  locale,
                )}
                status={<StatusLight tone={row.statusTone} decorative />}
                onSelect={() => ctx.openScreen(buildScreenTarget({ edit: row.id }))}
              />
            ))}
          </List>
        ) : (
          <EmptyState compact title={t(ACP_PROVIDER_DRAWER_EMPTY)} />
        )}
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
    </Card>
  )
}
