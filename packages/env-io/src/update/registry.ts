/**
 * npm registry access primitives: allowlisting, bounded metadata fetch, and SHA-512 SRI verified download.
 */
import fs from 'node:fs/promises';
import { errorMessageOf } from '@helmx/protocol';
import { createHash } from 'node:crypto';
import process from 'node:process';
import { UpgradeRejectedError } from './errors.js';
import { assertDistTag } from './semver.js';

export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
export const METADATA_TIMEOUT_MS = 30_000;
export const TARBALL_TIMEOUT_MS = 180_000;

export interface RegistryManifest {
  integrity: string;
  tarball: string;
}

export interface DownloadTarballOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const normalizeRegistry = (url: string | undefined): string => (url ?? '').trim().replace(/\/+$/, '');

export function filterRpcRegistryUrl(registryUrl?: string): string | undefined {
  const requested = normalizeRegistry(registryUrl);
  if (!requested) return undefined;
  if (requested === DEFAULT_REGISTRY) return requested;
  const envRegistry = normalizeRegistry(process.env.HELMX_NPM_REGISTRY);
  if (envRegistry && requested === envRegistry) return requested;
  throw new UpgradeRejectedError(
    `untrusted npm registry rejected: ${requested} (only ${DEFAULT_REGISTRY} or HELMX_NPM_REGISTRY is permitted)`,
  );
}

export const resolveRegistryUrl = (explicit?: string): string =>
  normalizeRegistry(explicit || process.env.HELMX_NPM_REGISTRY || DEFAULT_REGISTRY);

/** The deadline includes body consumption. A stalled transfer must also release the output file. */
async function fetchRegistry<T>(url: string, fetchImpl: typeof fetch, kind: 'request' | 'download', timeoutMs: number, consume: (res: Response) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init: RequestInit = { signal: controller.signal };
    if (kind === 'request') init.headers = { Accept: 'application/json' };
    const res = await fetchImpl(url, init);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await consume(res);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(`${kind} timed out (${timeoutMs}ms)`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const metadata = (url: string, fetchImpl: typeof fetch): Promise<unknown> =>
  fetchRegistry(url, fetchImpl, 'request', METADATA_TIMEOUT_MS, res => res.json());

export async function fetchExactManifest(
  registryUrl: string,
  pkgName: string,
  version: string,
  fetchImpl: typeof fetch,
): Promise<RegistryManifest> {
  const url = `${registryUrl}/${pkgName}/${version}`;
  let data: { name?: unknown; version?: unknown; dist?: { integrity?: unknown; tarball?: unknown } };
  try {
    data = (await metadata(url, fetchImpl)) as typeof data;
  } catch (error) {
    throw new Error(`failed to fetch ${pkgName}@${version} metadata (${url}): ${errorMessageOf(error)}`);
  }
  if (data.name !== pkgName) throw new Error(`registry metadata package name mismatch: expected ${pkgName}, got ${JSON.stringify(data.name)}`);
  if (data.version !== version) throw new Error(`registry metadata version mismatch: expected ${version}, got ${JSON.stringify(data.version)}`);
  const integrity = data.dist?.integrity;
  const tarball = data.dist?.tarball;
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) {
    throw new Error(`${pkgName}@${version} metadata missing valid sha512 dist.integrity`);
  }
  if (typeof tarball !== 'string' || !/^https?:\/\//.test(tarball)) {
    throw new Error(`${pkgName}@${version} metadata missing valid dist.tarball`);
  }
  return { integrity, tarball };
}

export async function fetchLatestVersion(
  registryUrl: string,
  pkgName: string,
  fetchImpl: typeof fetch,
  tag = 'latest',
): Promise<string> {
  assertDistTag(tag);
  const url = `${registryUrl}/${pkgName}/${tag}`;
  try {
    const data = (await metadata(url, fetchImpl)) as { version?: unknown };
    if (typeof data.version !== 'string') throw new Error(`response missing version field: ${JSON.stringify(data).slice(0, 200)}`);
    return data.version;
  } catch (error) {
    throw new Error(`failed to query latest version for dist-tag ${tag} at ${url}: ${errorMessageOf(error)}`);
  }
}

async function saveTarball(res: Response, destPath: string) {
  const hash = createHash('sha512');
  const handle = await fs.open(destPath, 'w', 0o600);
  try {
    if (process.platform !== 'win32') await handle.chmod(0o600);
    await res.body?.pipeTo(new WritableStream<Uint8Array>({
      async write(chunk) {
        if (chunk.byteLength === 0) return;
        hash.update(chunk);
        await handle.writeFile(chunk);
      },
    }));
    return `sha512-${hash.digest('base64')}`;
  } finally {
    await handle.close();
  }
}

export async function downloadVerifiedTarball(
  registryUrl: string,
  pkgName: string,
  version: string,
  destPath: string,
  fetchFn?: typeof fetch,
): Promise<void> {
  const manifest = await fetchExactManifest(registryUrl, pkgName, version, fetchFn ?? fetch);
  let actual: string;
  try {
    actual = await fetchRegistry(manifest.tarball, fetchFn ?? fetch, 'download', TARBALL_TIMEOUT_MS, res => saveTarball(res, destPath));
  } catch (error) {
    await fs.rm(destPath, { force: true }).catch(() => undefined);
    throw new Error(`failed to download ${pkgName}@${version} tarball (${manifest.tarball}): ${errorMessageOf(error)}`);
  }
  if (actual !== manifest.integrity) {
    await fs.rm(destPath, { force: true }).catch(() => undefined);
    throw new Error(`${pkgName}@${version} tarball sha512 integrity check failed: expected ${manifest.integrity}, got ${actual}`);
  }
}
