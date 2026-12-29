/**
 * Node identity & Hub URL persistence (`<dataDir>/node.json`):
 * strict JOIN token parsing (`nodeId:secret`), `http(s)` Hub URL validation,
 * and `0600` atomic persistence serialized by in-process + cross-process locks.
 */
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_NODE_ID, NODE_ID_REGEX, errorMessageOf, isJsonObject, isValidNodeId, type NodeConnectInput } from '@helmx/protocol';
import { atomicWriteJson, FileParseError, readJsonFileOptional, withCrossProcessFileLock, withFileLock } from '@helmx/env-io';

export interface NodeIdentity {
  nodeId: string;
  token: string;
  hubUrl?: string;
}

const JOIN_SECRET_PATTERN = /^[^\s\x00-\x1f\x7f]+$/;

export function resolveNodeDataDir(explicit?: string): string {
  if (explicit !== undefined && explicit !== '') return explicit;
  const fromEnv = process.env['HELMX_DATA_DIR'];
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : path.join(os.homedir(), '.helmx');
}

export function parseJoinToken(token: string): { nodeId: string; secret: string } | null {
  if (typeof token !== 'string' || token !== token.trim()) return null;
  const index = token.indexOf(':');
  if (index <= 0 || index === token.length - 1) return null;
  const nodeId = token.slice(0, index);
  const secret = token.slice(index + 1);
  if (!isValidNodeId(nodeId) || nodeId === DEFAULT_NODE_ID || !JOIN_SECRET_PATTERN.test(secret)) return null;
  return { nodeId, secret };
}

export function assertValidHubUrl(hubUrl: string): URL {
  if (typeof hubUrl !== 'string' || hubUrl === '' || hubUrl !== hubUrl.trim()) throw new Error('Hub URL must be a non-empty URL');
  let parsed: URL;
  try { parsed = new URL(hubUrl); } catch { throw new Error('Hub URL is malformed'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Hub URL protocol must be http or https: ${parsed.protocol}`);
  if (parsed.username !== '' || parsed.password !== '') throw new Error('Hub URL must not contain userinfo (user:pass@)');
  if (parsed.hash !== '' || parsed.search !== '') throw new Error('Hub URL must not contain a fragment or query string');
  return parsed;
}

export function assertValidIdentity(identity: unknown, context: string): asserts identity is NodeIdentity {
  const invalid = (detail: string): Error =>
    new Error(`${context}: ${detail} (expected { nodeId, token[, hubUrl] } with nodeId matching ${NODE_ID_REGEX})`);
  if (!isJsonObject(identity)) throw invalid('value is not an object');
  const { nodeId, token, hubUrl } = identity;
  if (!isValidNodeId(nodeId) || nodeId === DEFAULT_NODE_ID) throw invalid('nodeId is missing or invalid');
  if (typeof token !== 'string' || parseJoinToken(token)?.nodeId !== nodeId) throw invalid('token is invalid or does not match nodeId');
  if (hubUrl === undefined) return;
  if (typeof hubUrl !== 'string') throw invalid('hubUrl must be a string');
  try { assertValidHubUrl(hubUrl); } catch (error) { throw invalid(errorMessageOf(error)); }
}

export async function readNodeIdentity(dataDir: string): Promise<NodeIdentity | null> {
  const file = path.join(dataDir, 'node.json');
  const parsed = await readJsonFileOptional(file).catch((error: unknown) => {
    if (error instanceof FileParseError) throw new Error(`node identity file is corrupt (${file}): invalid JSON`);
    throw error;
  });
  if (parsed === undefined) return null;
  try { assertValidIdentity(parsed, `node identity file has invalid schema (${file})`); } catch (e) {
    throw new Error(`node identity file has invalid schema (${file}): ${errorMessageOf(e)}`);
  }
  return parsed;
}

export async function writeNodeIdentity(dataDir: string, identity: NodeIdentity): Promise<void> {
  assertValidIdentity(identity, 'invalid node identity');
  await atomicWriteJson(path.join(dataDir, 'node.json'), identity, { mode: 0o600 });
}

function withIdentityLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const identityPath = path.join(dataDir, 'node.json');
  const busyError = (file: string, ownerPid?: number): Error =>
    new Error(`concurrent identity bind conflict: ${file} already exists${ownerPid !== undefined ? ` (held by pid ${ownerPid})` : ''} (another helmx-node connect is writing, or a previous bind crashed); confirm no bind is active and remove the lock file before retrying`);
  return withFileLock(identityPath, () =>
    withCrossProcessFileLock(`${identityPath}.lock`, fn, {
      waitMs: 0,
      onBusy: busyError,
      onCorrupt: (file) => busyError(file),
      onRecovering: (_file, markers) =>
        new Error(`stale identity lock recovery is unresolved (${markers.join(', ')}): a recovery may still be in progress, or the marker was left behind by a crashed one; retry shortly; if no bind is active, remove the stale marker file(s)`),
    }),
  );
}

const describeToken = (token: string): string =>
  `token (${typeof token !== 'string' ? `type ${typeof token}` : `length ${token.length}`}) does not match expected format`;

function parseAndValidateBindInput(token: string, hubUrl: string): { nodeId: string; secret: string } {
  const parsed = parseJoinToken(token);
  if (parsed === null) {
    throw new Error(`invalid JOIN token format (expected nodeId:secret, nodeId without colons and not 'local'): ${describeToken(token)}`);
  }
  try { assertValidHubUrl(hubUrl); } catch (e) { throw new Error(`JOIN bind failed: ${errorMessageOf(e)}`); }
  return parsed;
}

function assertCompatibleNodeId(dataDir: string, existing: NodeIdentity | null, nextNodeId: string): void {
  if (existing !== null && existing.nodeId !== nextNodeId) {
    throw new Error(`dataDir is already bound to node ${existing.nodeId}, refusing to rebind to ${nextNodeId}; remove ${path.join(dataDir, 'node.json')} first if changing nodes`);
  }
}

// Keep the JOIN token on the device. A repeated preparation must not invalidate a working identity.
export async function prepareNodeIdentity(dataDir: string, nodeId: string, hubUrl: string) {
  const resolved = path.resolve(dataDir);
  assertValidHubUrl(hubUrl);
  if (!isValidNodeId(nodeId) || nodeId === DEFAULT_NODE_ID) throw new Error('Invalid remote node ID');
  return withIdentityLock(resolved, async () => {
    const existing = await readNodeIdentity(resolved);
    assertCompatibleNodeId(resolved, existing, nodeId);
    if (existing && existing.hubUrl !== hubUrl) throw new Error('The existing node identity uses a different Hub URL');
    const token = existing?.token ?? `${nodeId}:${randomBytes(24).toString('base64url')}`;
    if (!existing) await writeNodeIdentity(resolved, { nodeId, token, hubUrl });
    return { nodeId, tokenDigest: createHash('sha256').update(token).digest('hex') };
  });
}

export async function validateJoinTokenBind(dataDir: string, token: string, hubUrl: string): Promise<NodeIdentity> {
  const parsed = parseAndValidateBindInput(token, hubUrl);
  assertCompatibleNodeId(dataDir, await readNodeIdentity(path.resolve(dataDir)), parsed.nodeId);
  return { nodeId: parsed.nodeId, token, hubUrl };
}

export async function updateNodeIdentityHubUrl(dataDir: string, hubUrl: string): Promise<NodeIdentity> {
  assertValidHubUrl(hubUrl);
  const resolved = path.resolve(dataDir);
  return withIdentityLock(resolved, async () => {
    const existing = await readNodeIdentity(resolved);
    if (existing === null) throw new Error(`node identity not found (${path.join(dataDir, 'node.json')}); bind one first`);
    const updated: NodeIdentity = { ...existing, hubUrl };
    await writeNodeIdentity(resolved, updated);
    return updated;
  });
}

export async function bindIdentityFromJoinToken(dataDir: string, token: string, hubUrl: string): Promise<NodeIdentity> {
  const parsed = parseAndValidateBindInput(token, hubUrl);
  const resolved = path.resolve(dataDir);
  return withIdentityLock(resolved, async () => {
    assertCompatibleNodeId(dataDir, await readNodeIdentity(resolved), parsed.nodeId);
    const identity: NodeIdentity = { nodeId: parsed.nodeId, token, hubUrl };
    await writeNodeIdentity(resolved, identity);
    return identity;
  });
}

export async function resolveRunIdentity(dataDir: string, input: NodeConnectInput): Promise<NodeIdentity> {
  if (parseJoinToken(input.token) === null) {
    throw new Error(`invalid token, refusing to start (must be a Hub-issued JOIN token nodeId:secret without colons in nodeId, not 'local'): ${describeToken(input.token)}`);
  }
  return bindIdentityFromJoinToken(dataDir, input.token, input.hubUrl);
}
