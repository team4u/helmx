/**
 * Settings panel summary entrypoint for `builtin:port-forward` (`PortForwardSettingsPanel`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import { useMemo, type ReactNode } from 'react'
import './styles.css'
import { Button, HelperText, HelmxIcon, KvGrid, LoadingState, ScreenSection, Stack } from '@helmx/ui'
import { usePluginConfig, usePluginContext, usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import { PF_RULES_DOC, PF_RUNTIME_DOC, buildScreenTarget, parseRulesDoc, parseRuntimeDoc } from './models.ts'
import { PF_COPY as C } from './copy.ts'

export function PortForwardSettingsPanel(): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const rawRules = usePluginDoc(PF_RULES_DOC)
  const rawRuntime = usePluginDoc(PF_RUNTIME_DOC)
  const allowPublicBind = usePluginConfig<{ allowPublicBind?: boolean }>().allowPublicBind === true

  const rules = useMemo(() => parseRulesDoc(rawRules), [rawRules])
  const runtimeById = useMemo(() => parseRuntimeDoc(rawRuntime), [rawRuntime])
  const listeningCount = rules.filter((r) => runtimeById[r.id]?.listenerState === 'listening').length
  const activeConns = rules.reduce((sum, r) => sum + (runtimeById[r.id]?.activeConnections ?? 0), 0)

  return (
    <ScreenSection
      title={<span className="pf-status-cell"><HelmxIcon name="network" size={13} /><span>{t(C.screenTitle)}</span></span>}
    >
      <Stack gap="md">
        {rawRules === undefined ? (
          <LoadingState label={t(C.loading)} />
        ) : (
          <KvGrid
            items={[
              { key: t(C.kvTotalRules), value: rules.length },
              { key: t(C.kvListening), value: listeningCount },
              { key: t(C.kvActiveConns), value: activeConns },
              { key: t(C.settingsAllowPublic), value: allowPublicBind ? t(C.settingsAllowed) : t(C.settingsDenied) },
            ]}
          />
        )}
        <HelperText>{t(C.settingsNote)}</HelperText>
        <div>
          <Button size="sm" variant="secondary" icon="external-link" onClick={() => ctx.openScreen(buildScreenTarget({}))}>
            {t(C.openManager)}
          </Button>
        </div>
      </Stack>
    </ScreenSection>
  )
}
