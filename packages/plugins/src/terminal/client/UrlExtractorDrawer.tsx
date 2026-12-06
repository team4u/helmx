/**
 * Right-side `<DetailDrawer>` (`520~560px`) for extracted terminal URLs:
 * - Lists soft-wrapped multi-line HTTP/HTTPS/WS/WSS URLs newest-first with `<SearchBox>` filter;
 * - Provides Copy (focus-preserving) and Open (`rel="noopener noreferrer"` via `openSafeExternalUrl`);
 * - Integrates loosely with `builtin:port-forward`: checks `usePlugins()` (`isPluginActive`) before
 *   rendering a one-click "Port Forward" button for remote `localhost`/`127.0.0.1` URLs with a port.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  DetailDrawer,
  EmptyState,
  HelmxIcon,
  IconButton,
  List,
  ListRow,
  MonoId,
  SearchBox,
  Stack,
} from '@helmx/ui'
import {
  usePluginContext,
  usePluginTranslator,
  usePlugins,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  formatErrorMessage,
  isPluginActive,
  type TerminalListItem,
} from './types.ts'
import {
  copyTextPreservingFocus,
  openSafeExternalUrl,
  type ExtractedTerminalUrl,
} from './clipboard-links.ts'

const PORT_FORWARD_PLUGIN_ID = 'builtin:port-forward'
const PORT_FORWARD_MAIN_SCREEN = 'screen:builtin:port-forward/main'

export interface UrlExtractorDrawerProps {
  open: boolean
  inline?: boolean
  terminal: TerminalListItem
  urls: readonly ExtractedTerminalUrl[]
  onClose: () => void
  onRefresh?: () => void
}

export function UrlExtractorDrawer({
  open,
  inline,
  terminal,
  urls,
  onClose,
  onRefresh,
}: UrlExtractorDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const { plugins } = usePlugins()

  const [query, setQuery] = useState('')
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null)
  const [copiedAll, setCopiedAll] = useState(false)
  const [forwardingUrl, setForwardingUrl] = useState<string | null>(null)
  const [forwardedPorts, setForwardedPorts] = useState<ReadonlySet<number>>(() => new Set())

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copiedAllTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
      if (copiedAllTimerRef.current !== null) clearTimeout(copiedAllTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setCopiedUrl(null)
    setCopiedAll(false)
    setForwardingUrl(null)
  }, [open])

  const portForwardActive = useMemo(
    () => isPluginActive(plugins, PORT_FORWARD_PLUGIN_ID),
    [plugins],
  )
  const isRemoteNode = terminal.nodeId !== 'local'

  const filteredUrls = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q === '') return urls
    return urls.filter(
      (item) =>
        item.url.toLowerCase().includes(q) ||
        item.host.toLowerCase().includes(q),
    )
  }, [urls, query])

  const handleCopyOne = async (url: string): Promise<void> => {
    const ok = await copyTextPreservingFocus(url)
    if (!ok) return
    setCopiedUrl(url)
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null
      setCopiedUrl(null)
    }, 1800)
  }

  const handleCopyAll = async (): Promise<void> => {
    if (filteredUrls.length === 0) return
    const ok = await copyTextPreservingFocus(filteredUrls.map((item) => item.url).join('\n'))
    if (!ok) return
    setCopiedAll(true)
    if (copiedAllTimerRef.current !== null) clearTimeout(copiedAllTimerRef.current)
    copiedAllTimerRef.current = setTimeout(() => {
      copiedAllTimerRef.current = null
      setCopiedAll(false)
    }, 1800)
  }

  const handlePortForward = async (item: ExtractedTerminalUrl): Promise<void> => {
    if (!isRemoteNode || !portForwardActive || item.port === undefined) return
    setForwardingUrl(item.url)
    try {
      const ruleName = `${terminal.title} :${item.port}`.slice(0, 64)
      await ctx.callAction(
        'create',
        {
          nodeId: terminal.nodeId,
          listenPort: item.port,
          targetPort: item.port,
          name: ruleName,
        },
        { pluginId: PORT_FORWARD_PLUGIN_ID },
      )
      setForwardedPorts((prev) => {
        const next = new Set(prev)
        next.add(item.port!)
        return next
      })
      ctx.notify(`${t(TERMINAL_COPY.portForwardCreated)}:${item.port}`, 'info')
    } catch (err) {
      ctx.notify(`${t(TERMINAL_COPY.portForwardConflict)} (${formatErrorMessage(err)})`, 'warning')
      ctx.openScreen(PORT_FORWARD_MAIN_SCREEN)
    } finally {
      setForwardingUrl(null)
    }
  }

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      title={t(TERMINAL_COPY.extractedLinksTitle)}
      titleExtra={urls.length > 0 ? <Badge tone="neutral">{urls.length}</Badge> : undefined}
      meta={<MonoId value={terminal.nodeId} />}
      footer={
        <>
          <div className="flex-1" />
          {filteredUrls.length > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              icon={copiedAll ? 'check' : 'copy'}
              onClick={() => void handleCopyAll()}
            >
              {copiedAll ? t(TERMINAL_COPY.copiedAllLinks) : t(TERMINAL_COPY.copyAllLinks)}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t(TERMINAL_COPY.cancel)}
          </Button>
        </>
      }
    >
      <div className="term-url-drawer" data-testid="terminal-url-drawer">
        <Stack gap="md">
          <div className="term-url-drawer-toolbar">
            <div className="term-url-drawer-search">
              <SearchBox
                size="sm"
                surface="default"
                value={query}
                placeholder={t(TERMINAL_COPY.filterLinksPlaceholder)}
                onChange={setQuery}
              />
            </div>
            {onRefresh ? (
              <IconButton
                variant="secondary"
                size="sm"
                icon="refresh-cw"
                label={t(TERMINAL_COPY.refreshLinks)}
                onClick={onRefresh}
              />
            ) : null}
          </div>

          {urls.length === 0 ? (
            <EmptyState
              compact
              icon="globe"
              title={t(TERMINAL_COPY.noLinksTitle)}
              hint={t(TERMINAL_COPY.noLinksDesc)}
            />
          ) : filteredUrls.length === 0 ? (
            <EmptyState
              compact
              icon="search"
              title={t(TERMINAL_COPY.noMatchingLinks)}
            />
          ) : (
            <List density="compact" label={t(TERMINAL_COPY.extractedLinksTitle)}>
              {filteredUrls.map((item) => {
                const isCopied = copiedUrl === item.url
                const canForward =
                  isRemoteNode &&
                  portForwardActive &&
                  item.isLocalhost &&
                  item.port !== undefined
                const isForwarded = item.port !== undefined && forwardedPorts.has(item.port)
                const isHttp = item.protocol === 'http:' || item.protocol === 'https:'

                return (
                  <ListRow
                    key={item.url}
                    leading={<HelmxIcon name="globe" size={14} />}
                    title={
                      <span className="term-url-row-head">
                        <span className="term-url-row-host">{item.host}</span>
                        {item.isLocalhost && item.port !== undefined ? (
                          <Badge tone={isForwarded ? 'ok' : 'accent'} mono>
                            :{item.port}
                          </Badge>
                        ) : null}
                      </span>
                    }
                    meta={
                      <span className="term-url-row-url mono" title={item.url}>
                        {item.url}
                      </span>
                    }
                    trailing={
                      <div className="term-url-row-actions">
                        {canForward ? (
                          <Button
                            variant="secondary"
                            size="xs"
                            icon={isForwarded ? 'check' : 'network'}
                            pending={forwardingUrl === item.url}
                            disabled={forwardingUrl !== null}
                            onClick={() => void handlePortForward(item)}
                          >
                            {t(TERMINAL_COPY.portForward)}
                          </Button>
                        ) : null}
                        <Button
                          variant="secondary"
                          size="xs"
                          icon={isCopied ? 'check' : 'copy'}
                          onClick={() => void handleCopyOne(item.url)}
                        >
                          {isCopied ? t(TERMINAL_COPY.copied) : t(TERMINAL_COPY.copy)}
                        </Button>
                        {isHttp ? (
                          <Button
                            variant="secondary"
                            size="xs"
                            icon="external-link"
                            onClick={() => {
                              openSafeExternalUrl(item.url)
                            }}
                          >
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
    </DetailDrawer>
  )
}
