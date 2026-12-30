import { lookup as dnsLookup, lookupService as dnsLookupService } from 'node:dns/promises'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { hostname as getOsHostname, networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { HelmxError, type HubAccessEndpoint, type HubAccessInfo, type HubEndpointKind } from '@helmx/protocol'

export interface HubListenInfo { host: string; resolvedAddress?: string; port: number }
export interface ResolveHostFqdnDeps {
  osHostname?: () => string
  lookup?: (host: string) => Promise<Array<{ address: string; family: number }>>
  lookupService?: (address: string, port: number) => Promise<{ hostname: string; service: string }>
  readHostsFile?: () => Promise<string>
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  timeoutMs?: number
}
export interface BuildHubAccessOptions {
  listen?: HubListenInfo; hubUrl?: string; publicUrl?: string
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>; osHostname?: string; hostFqdn?: string
}

const KIND_RANK: Readonly<Record<HubEndpointKind, number>> = { lan: 0, vpn: 1, public: 2, hostname: 3, ipv6: 4, virtual: 5, loopback: 6 }
const VIRTUAL_IFACE_RE = /^(docker|br-|veth|virbr|cni|flannel|cali|kube-ipvs|podman|lxcbr|vmnet|vboxnet|bridge|awdl|llw|anpi|ap\d|vmenet)|(vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback)/i
const VPN_IFACE_RE = /^(tailscale|wg|utun|tun|tap|zt|nebula|nordlynx|mullvad)|(Tailscale|WireGuard|ZeroTier)/i

const stripBrackets = (h: string): string => (h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h)
const stripZone = (h: string): string => { const i = h.indexOf('%'); return i === -1 ? h : h.slice(0, i) }
const bareLower = (h: string): string => stripZone(stripBrackets(h.trim())).toLowerCase()
const normalizeHostname = (n: string): string => n.trim().replace(/\.+$/, '')

/** A wildcard binds a socket but is not a destination for local clients. */
export function localCallbackUrl(url: string): string {
  const parsed = new URL(url)
  if (!isWildcardHost(parsed.hostname)) return url
  parsed.hostname = parsed.hostname.includes(':') ? '[::1]' : '127.0.0.1'
  return parsed.href.replace(/\/$/, '')
}

export function formatUrlHost(host: string): string {
  const t = host.trim()
  return (t.startsWith('[') && t.endsWith(']')) || !t.includes(':') ? t : `[${t}]`
}

const isWildcardHost = (h: string): boolean => { const b = bareLower(h); return b === '' || b === '0.0.0.0' || b === '::' || b === '0:0:0:0:0:0:0:0' }
const isLoopbackHost = (h: string): boolean => {
  const b = bareLower(h)
  return b === 'localhost' || b === '::1' || b === '0:0:0:0:0:0:0:1' || b.startsWith('127.') || b.startsWith('::ffff:127.')
}
const isLoopbackStub = (l: string): boolean =>
  l === 'localhost' || l === 'localhost.localdomain' || l === 'ip6-localhost' || l === 'ip6-loopback' || l.endsWith('.localdomain')
const isUsableHostname = (n: string): boolean => {
  const t = normalizeHostname(n)
  return t !== '' && !isLoopbackStub(t.toLowerCase()) && !/\s/.test(t) && isIP(t) === 0
}
export function isUsableFqdn(name: string): boolean { const t = normalizeHostname(name); return isUsableHostname(t) && t.includes('.') }

function classifyIpv4(ip: string, ifaceName?: string): HubEndpointKind | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const o = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1))
  if (o.some((n) => n < 0 || n > 255)) return null
  const [o1, o2] = o as [number, number]
  if (o1 === 127) return 'loopback'
  if (o1 === 169 && o2 === 254) return null
  if (ifaceName && VIRTUAL_IFACE_RE.test(ifaceName)) return 'virtual'
  if ((o1 === 100 && o2 >= 64 && o2 <= 127) || (ifaceName && VPN_IFACE_RE.test(ifaceName))) return 'vpn'
  if (o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168)) return 'lan'
  return 'public'
}

function classifyIpv6(rawIp: string, ifaceName?: string): HubEndpointKind | null {
  const ip = bareLower(rawIp)
  if (ip === '' || isWildcardHost(ip)) return null
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return 'loopback'
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
  if (mapped) return classifyIpv4(mapped[1]!, ifaceName)
  if (/^fe[89ab][0-9a-f]?:/i.test(ip) || ip.startsWith('ff')) return null
  if (ifaceName && VIRTUAL_IFACE_RE.test(ifaceName)) return 'virtual'
  if (ifaceName && VPN_IFACE_RE.test(ifaceName)) return 'vpn'
  return 'ipv6'
}

export function parseHostsFileForFqdn(content: string, shortHost: string): string | undefined {
  const target = normalizeHostname(shortHost).toLowerCase()
  if (!target) return undefined
  const prefix = `${target}.`
  let fallback: string | undefined
  for (const rawLine of content.split(/\r?\n/)) {
    const tokens = rawLine.replace(/#.*$/, '').trim().split(/\s+/)
    if (tokens.length < 2) continue
    const aliases = tokens.slice(1)
    if (!aliases.some((a) => normalizeHostname(a).toLowerCase() === target)) continue
    for (const raw of aliases) {
      const alias = normalizeHostname(raw)
      if (!isUsableFqdn(alias)) continue
      if (alias.toLowerCase().startsWith(prefix)) return alias
      fallback ??= alias
    }
  }
  return fallback
}

export async function resolveHostFqdn(deps: ResolveHostFqdnDeps = {}): Promise<string | undefined> {
  const shortHost = normalizeHostname((deps.osHostname ?? getOsHostname)())
  if (!isUsableHostname(shortHost)) return undefined
  if (shortHost.includes('.')) return isUsableFqdn(shortHost) ? shortHost : undefined

  const platform = deps.platform ?? process.platform
  if (platform !== 'win32' || deps.readHostsFile !== undefined) {
    const content = await (deps.readHostsFile ?? (() => readFile('/etc/hosts', 'utf8')))().catch(() => undefined)
    const fromHosts = content !== undefined ? parseHostsFileForFqdn(content, shortHost) : undefined
    if (fromHosts !== undefined) return fromHosts
  }

  const timeoutMs = deps.timeoutMs ?? 1_500
  const lookup = deps.lookup ?? ((h: string) => dnsLookup(h, { all: true }))
  const lookupService = deps.lookupService ?? dnsLookupService
  const resolveViaDns = async (): Promise<string | undefined> => {
    const entries = await lookup(shortHost).catch(() => [])
    const prefix = `${shortHost.toLowerCase()}.`
    let fallback: string | undefined
    for (const entry of entries) {
      const rev = await lookupService(entry.address, 0).catch(() => undefined)
      const cand = rev?.hostname ? normalizeHostname(rev.hostname) : ''
      if (!isUsableFqdn(cand)) continue
      if (cand.toLowerCase().startsWith(prefix)) return cand
      fallback ??= cand
    }
    return fallback
  }
  let timer: NodeJS.Timeout | undefined
  const dnsFqdn = await (timeoutMs > 0
    ? Promise.race([
        resolveViaDns(),
        new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), timeoutMs); timer.unref?.() }),
      ]).finally(() => { if (timer) clearTimeout(timer) })
    : resolveViaDns()
  ).catch(() => undefined)
  if (dnsFqdn !== undefined) return dnsFqdn

  if (platform === 'win32') {
    const rawDomain = (deps.env ?? process.env)['USERDNSDOMAIN']?.trim().replace(/^\.+|\.+$/g, '') ?? ''
    if (rawDomain !== '') {
      const combined = normalizeHostname(`${shortHost}.${rawDomain.toLowerCase()}`)
      if (isUsableFqdn(combined)) return combined
    }
  }
  return undefined
}

export function normalizePublicHubUrl(raw: string | undefined): HubAccessEndpoint | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try { parsed = new URL(trimmed) } catch {
    throw new HelmxError('validation_error', `Invalid HELMX_PUBLIC_URL "${raw}": must be a valid http(s) origin URL`, 400)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HelmxError('validation_error', `Invalid HELMX_PUBLIC_URL "${raw}": protocol must be http or https`, 400)
  }
  if (parsed.username || parsed.password) {
    throw new HelmxError('validation_error', 'Invalid HELMX_PUBLIC_URL: credentials (user:pass@) are not allowed', 400)
  }
  if (parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new HelmxError('validation_error', `Invalid HELMX_PUBLIC_URL "${raw}": must not contain path, query, or hash`, 400)
  }
  const host = stripBrackets(parsed.hostname)
  if (!host) throw new HelmxError('validation_error', `Invalid HELMX_PUBLIC_URL "${raw}": missing hostname`, 400)
  const ipFamily = isIP(host)
  const kind: HubEndpointKind = isLoopbackHost(host) ? 'loopback' : ipFamily === 4 ? (classifyIpv4(host) ?? 'public') : ipFamily === 6 ? 'ipv6' : 'hostname'
  return { url: parsed.origin, host, kind }
}

function parseListenInfoFromUrl(hubUrl: string): HubListenInfo | undefined {
  try {
    const u = new URL(hubUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
    const host = stripBrackets(u.hostname)
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80
    return host && Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : undefined
  } catch { return undefined }
}

function findIface(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>, ip: string): string | undefined {
  const target = bareLower(ip)
  for (const [name, entries] of Object.entries(interfaces)) {
    if (Array.isArray(entries) && entries.some((e) => bareLower(e.address) === target)) return name
  }
  return undefined
}

export function buildHubAccessInfo(options: BuildHubAccessOptions): HubAccessInfo | undefined {
  const publicEndpoint = normalizePublicHubUrl(options.publicUrl)
  const listen = options.listen ?? (options.hubUrl !== undefined ? parseListenInfoFromUrl(options.hubUrl) : undefined)
  if (!listen || !Number.isInteger(listen.port) || listen.port < 1 || listen.port > 65535) return undefined

  const listenHost = stripBrackets(listen.host.trim()) || '0.0.0.0'
  const { port } = listen
  const interfaces = options.interfaces ?? networkInterfaces()
  const rawFqdn = normalizeHostname(options.hostFqdn ?? '')
  const hostName = isUsableFqdn(rawFqdn) ? rawFqdn : normalizeHostname(options.osHostname ?? getOsHostname())
  const map = new Map<string, HubAccessEndpoint>()

  const pushAddress = (host: string, kind: HubEndpointKind, ifaceName?: string): void => {
    const cand: HubAccessEndpoint = { url: `http://${formatUrlHost(host)}:${port}`, host, kind, ...(ifaceName !== undefined ? { interface: ifaceName } : {}) }
    const key = cand.url.toLowerCase(), prev = map.get(key)
    if (!prev) { map.set(key, cand); return }
    if (KIND_RANK[cand.kind] < KIND_RANK[prev.kind]) {
      map.set(key, { ...cand, ...(cand.interface === undefined && prev.interface !== undefined ? { interface: prev.interface } : {}) })
    } else if (prev.interface === undefined && cand.interface !== undefined) {
      map.set(key, { ...prev, interface: cand.interface })
    }
  }
  const pushIp = (ip: string, fam: number): void => {
    const iface = findIface(interfaces, ip)
    pushAddress(ip, fam === 4 ? (classifyIpv4(ip, iface) ?? 'lan') : (classifyIpv6(ip, iface) ?? 'ipv6'), iface)
  }
  const lanRank = (h: string) => (h.startsWith('192.168.') || h.startsWith('10.') ? 0 : h.startsWith('172.') ? 1 : 2)
  const finalize = (listenHostOut: string, wildcard: boolean, baseLoopbackOnly: boolean): HubAccessInfo => {
    const sorted = [...map.values()].sort((a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      (a.kind === 'hostname' ? 0 : (a.kind === 'lan' ? lanRank(a.host) - lanRank(b.host) : 0) || (a.interface ?? '').localeCompare(b.interface ?? '') || a.host.localeCompare(b.host)),
    )
    if (!publicEndpoint) return { listenHost: listenHostOut, listenPort: port, wildcard, loopbackOnly: baseLoopbackOnly, endpoints: sorted }
    const existing = sorted.find((ep) => ep.url === publicEndpoint.url)
    const prioritized = existing?.interface !== undefined ? { ...publicEndpoint, interface: existing.interface } : publicEndpoint
    return {
      listenHost: listenHostOut, listenPort: port, wildcard,
      loopbackOnly: publicEndpoint.kind === 'loopback' ? baseLoopbackOnly : false,
      endpoints: [prioritized, ...sorted.filter((ep) => ep.url !== publicEndpoint.url)],
    }
  }

  if (isWildcardHost(listenHost)) {
    const ipv4Only = listenHost === '0.0.0.0'
    for (const [ifaceName, entries] of Object.entries(interfaces)) {
      if (!Array.isArray(entries)) continue
      for (const e of entries) {
        if (e.internal) continue
        const fam = String(e.family)
        if (fam === 'IPv4' || fam === '4') {
          const k = classifyIpv4(e.address, ifaceName)
          if (k) pushAddress(e.address, k, ifaceName)
        } else if ((fam === 'IPv6' || fam === '6') && !ipv4Only) {
          const bare = stripZone(e.address), k = classifyIpv6(bare, ifaceName)
          if (k) pushAddress(bare, k, ifaceName)
        }
      }
    }
    if (isUsableHostname(hostName)) pushAddress(hostName, 'hostname')
    pushAddress(ipv4Only || [...map.values()].some((ep) => isIP(ep.host) === 4) ? '127.0.0.1' : '::1', 'loopback')
    return finalize(listenHost, true, false)
  }

  const cleanHost = stripZone(listenHost)
  if (isLoopbackHost(listenHost)) { pushAddress(cleanHost, 'loopback'); return finalize(cleanHost, false, true) }

  const ipFamily = isIP(cleanHost)
  if (ipFamily !== 0) {
    pushIp(cleanHost, ipFamily)
    if (isUsableHostname(hostName) && hostName.toLowerCase() !== cleanHost.toLowerCase()) pushAddress(hostName, 'hostname')
    return finalize(cleanHost, false, false)
  }

  pushAddress(listenHost, 'hostname')
  const resolvedRaw = listen.resolvedAddress !== undefined ? stripZone(stripBrackets(listen.resolvedAddress.trim())) : ''
  if (resolvedRaw && !isWildcardHost(resolvedRaw) && !isLoopbackHost(resolvedRaw) && resolvedRaw.toLowerCase() !== listenHost.toLowerCase()) {
    const fam = isIP(resolvedRaw)
    if (fam !== 0) pushIp(resolvedRaw, fam)
  }
  if (isUsableHostname(hostName) && hostName.toLowerCase() !== listenHost.toLowerCase()) pushAddress(hostName, 'hostname')
  return finalize(listenHost, false, false)
}
