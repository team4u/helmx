/**
 * Dialog for extracted terminal URLs with search,
 * focus-preserving copy, safe external open, and optional `builtin:port-forward` integration.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Badge, Button, Callout, ModalDialog, EmptyState, HelmxIcon, IconButton, List, ListRow, MonoId, SearchBox, Stack } from '@helmx/ui'
import { usePluginContext, usePluginTranslator, usePlugins } from '@helmx/plugin-client'
import { TERMINAL_COPY, formatErrorMessage, isPluginActive, type TerminalListItem } from './types.ts'
import { openSafeExternalUrl, type ExtractedTerminalUrl } from './clipboard-links.ts'
import { useCopyFeedback } from './live-docs.ts'
import { TerminalDialogFooter } from './terminal-actions.tsx'

const PORT_FORWARD_PLUGIN_ID = 'builtin:port-forward'
const PORT_FORWARD_MAIN_SCREEN = 'screen:builtin:port-forward/main'

export interface UrlExtractorDialogProps {
  open: boolean; inline?: boolean; terminal: TerminalListItem
  urls: readonly ExtractedTerminalUrl[]; onClose: () => void; onRefresh?: () => void
}

export function UrlExtractorDialog({ open, inline, terminal, urls, onClose, onRefresh }: UrlExtractorDialogProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const { plugins } = usePlugins()
  const [query, setQuery] = useState('')
  const [forwardingUrl, setForwardingUrl] = useState<string | null>(null)
  const [forwardedPorts, setForwardedPorts] = useState<ReadonlySet<number>>(() => new Set())
  const [forwardSuccess, setForwardSuccess] = useState<string | null>(null)
  const oneCopy = useCopyFeedback<string>(1800)
  const allCopy = useCopyFeedback<'all'>(1800)
  const { clear: clearOne } = oneCopy
  const { clear: clearAll } = allCopy

  useEffect(() => {
    if (!open) return
    setQuery(''); setForwardingUrl(null); setForwardSuccess(null); clearOne(); clearAll()
  }, [open, clearOne, clearAll])

  const portForwardActive = useMemo(() => isPluginActive(plugins, PORT_FORWARD_PLUGIN_ID), [plugins])
  const isRemoteNode = terminal.nodeId !== 'local'
  const filteredUrls = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q === '' ? urls : urls.filter((i) => i.url.toLowerCase().includes(q) || i.host.toLowerCase().includes(q))
  }, [urls, query])

  const handlePortForward = async (item: ExtractedTerminalUrl): Promise<void> => {
    if (!isRemoteNode || !portForwardActive || item.port === undefined) return
    setForwardingUrl(item.url)
    setForwardSuccess(null)
    try {
      await ctx.callAction('create', {
        nodeId: terminal.nodeId, listenPort: item.port, targetPort: item.port, name: `${terminal.title} :${item.port}`.slice(0, 64),
      }, { pluginId: PORT_FORWARD_PLUGIN_ID })
      setForwardedPorts((prev) => new Set(prev).add(item.port!))
      setForwardSuccess(`${t(TERMINAL_COPY.portForwardCreated)}:${item.port}`)
    } catch (err) {
      ctx.notify(`${t(TERMINAL_COPY.portForwardConflict)} (${formatErrorMessage(err)})`, 'warning')
      onClose()
      ctx.openScreen(PORT_FORWARD_MAIN_SCREEN)
    } finally {
      setForwardingUrl(null)
    }
  }

  return (
    <ModalDialog size="md" fullscreenOnMobile
      open={open} onClose={onClose} inline={inline}
      title={t(TERMINAL_COPY.extractedLinksTitle)}
      titleExtra={urls.length > 0 ? <Badge tone="neutral">{urls.length}</Badge> : undefined}
      meta={<MonoId value={terminal.nodeId} />}
      footer={
        <TerminalDialogFooter
          onCancel={onClose}
          secondary={filteredUrls.length > 0 ? (
            <Button
              variant="secondary" size="sm" icon={allCopy.copiedKey === 'all' ? 'check' : 'copy'}
              onClick={() => void allCopy.copy('all', filteredUrls.map((i) => i.url).join('\n'))}
            >
              {allCopy.copiedKey === 'all' ? t(TERMINAL_COPY.copiedAllLinks) : t(TERMINAL_COPY.copyAllLinks)}
            </Button>
          ) : null}
        />
      }
    >
      <div className="term-url-drawer" data-testid="terminal-url-drawer">
        <Stack gap="md">
          {forwardSuccess && <Callout tone="ok"><span role="status">{forwardSuccess}</span></Callout>}
          <div className="term-url-dialog-toolbar">
            <div className="term-url-dialog-search">
              <SearchBox size="sm" surface="default" value={query} placeholder={t(TERMINAL_COPY.filterLinksPlaceholder)} onChange={setQuery} />
            </div>
            {onRefresh ? <IconButton variant="secondary" size="sm" icon="refresh-cw" label={t(TERMINAL_COPY.refreshLinks)} onClick={onRefresh} /> : null}
          </div>

          {urls.length === 0 ? (
            <EmptyState compact icon="globe" title={t(TERMINAL_COPY.noLinksTitle)} hint={t(TERMINAL_COPY.noLinksDesc)} />
          ) : filteredUrls.length === 0 ? (
            <EmptyState compact icon="search" title={t(TERMINAL_COPY.noMatchingLinks)} />
          ) : (
            <List density="compact" label={t(TERMINAL_COPY.extractedLinksTitle)}>
              {filteredUrls.map((item) => {
                const isCopied = oneCopy.copiedKey === item.url
                const canForward = isRemoteNode && portForwardActive && item.isLocalhost && item.port !== undefined
                const isForwarded = item.port !== undefined && forwardedPorts.has(item.port)
                const isHttp = item.protocol === 'http:' || item.protocol === 'https:'
                return (
                  <ListRow
                    key={item.url}
                    leading={<HelmxIcon name="globe" size={14} />}
                    title={
                      <span className="term-url-row-head">
                        <span className="term-url-row-host">{item.host}</span>
                        {item.isLocalhost && item.port !== undefined ? <Badge tone={isForwarded ? 'ok' : 'accent'} mono>:{item.port}</Badge> : null}
                      </span>
                    }
                    meta={<span className="term-url-row-url mono" title={item.url}>{item.url}</span>}
                    trailing={
                      <div className="term-url-row-actions">
                        {canForward ? (
                          <Button
                            variant="secondary" size="xs" icon={isForwarded ? 'check' : 'network'}
                            pending={forwardingUrl === item.url} disabled={forwardingUrl !== null}
                            onClick={() => void handlePortForward(item)}
                          >
                            {t(TERMINAL_COPY.portForward)}
                          </Button>
                        ) : null}
                        <Button variant="secondary" size="xs" icon={isCopied ? 'check' : 'copy'} onClick={() => void oneCopy.copy(item.url, item.url)}>
                          {isCopied ? t(TERMINAL_COPY.copied) : t(TERMINAL_COPY.copy)}
                        </Button>
                        {isHttp ? (
                          <Button variant="secondary" size="xs" icon="external-link" onClick={() => openSafeExternalUrl(item.url)}>
                            {t(TERMINAL_COPY.openLink)}
                          </Button>
                        ) : null}
                      </div>
                    }
                  />
                )
              })}
            </List>
          )}
        </Stack>
      </div>
    </ModalDialog>
  )
}
