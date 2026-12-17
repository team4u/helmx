/**
 * runs/node-script-runner.ts — Target-native cross-platform Node.js script executor (`meta.runtime: "node"`).
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import {
  ENV_EXEC_MAX_TIMEOUT_MS,
  HelmxError,
  errorMessageOf,
  pathRulesForShape,
  redactJsonValue,
  targetPathShape,
} from '@helmx/protocol'
import { readFileBounded } from '@helmx/env-io'
import { checkJsonBudget, encodeBoundedJson, MAX_RUN_NODES_BYTES, MAX_WORKER_MESSAGE_BYTES, WorkflowBudgetError } from '../budgets.js'
import { assertBoundarySafe, redactPlainValue } from '../dsl/index.js'
import { compactObj } from './run-repository.js'
import type { WorkflowServiceHost } from './types.js'

export const DEFAULT_NODE_SCRIPT_TIMEOUT_MS = 600_000
export const MAX_LIVE_OUTPUT_CHARS = 65_536
const MAX_RESULT_JSON_BYTES = MAX_WORKER_MESSAGE_BYTES
const MAX_SCRIPT_OUTPUT_BYTES = MAX_RUN_NODES_BYTES
const STREAM_THROTTLE_MS = 250

export interface RunNodeScriptInput {
  name: string
  script: string
  args: unknown
  nodeId: string
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  host: WorkflowServiceHost
  redact: (text: string) => string
  onOutput?: (snapshot: string) => void
}

export interface RunNodeScriptOutput {
  result: unknown
  output: string
  nodeId: string
  effectiveCwd?: string
}

/** Pure helper mirroring the Windows `.cmd`/`.bat` spawn bridge embedded in the target-node bootstrap. */
export function resolveTargetExecSpawn(
  file: string,
  args: readonly string[],
  platform: string = process.platform,
  comspec?: string,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
    const quoteCmd = (token: string): string =>
      token === '' ? '""' : !/[\s"&|<>^()%!]/.test(token) ? token : `"${token.replace(/(["\\])/g, '\\$1')}"`
    const line = [quoteCmd(file), ...args.map(quoteCmd)].join(' ')
    return {
      command: comspec && comspec.trim() !== '' ? comspec : 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { command: file, args: [...args] }
}

function appendBoundedTail(current: string, chunk: string, maxChars = MAX_LIVE_OUTPUT_CHARS): string {
  if (chunk === '') return current
  const combined = current + chunk
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars)
}

/** Self-contained Node.js 22+ ESM bootstrap written to the target node's temp dir as `runner.mjs`. */
export const NODE_SCRIPT_BOOTSTRAP_SOURCE = `import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { format } from 'node:util';
import { pathToFileURL } from 'node:url';

const [scriptPath, inputPath, resultPath] = process.argv.slice(2);
const MAX_CAPTURE_CHARS = 512 * 1024;
const ac = new AbortController();
let emittedBytes = 0;
let outputBudgetError;
function countOutput(text) {
  if (outputBudgetError) return false;
  emittedBytes += Buffer.byteLength(text);
  if (emittedBytes <= ${MAX_SCRIPT_OUTPUT_BYTES}) return true;
  outputBudgetError = Object.assign(new Error('Node script output exceeds ${MAX_SCRIPT_OUTPUT_BYTES} bytes'), { code: 'workflow_budget_exceeded' });
  ac.abort(outputBudgetError);
  return false;
}
const triggerAbort = (reason) => { if (!ac.signal.aborted) ac.abort(new Error(reason)); };
process.on('SIGTERM', () => triggerAbort('Script aborted (SIGTERM)'));
process.on('SIGINT', () => triggerAbort('Script aborted (SIGINT)'));
if (process.platform !== 'win32') process.on('SIGHUP', () => triggerAbort('Script aborted (SIGHUP)'));

const appendBounded = (cur, chunk) => {
  const next = cur + chunk;
  return next.length <= MAX_CAPTURE_CHARS ? next : next.slice(next.length - MAX_CAPTURE_CHARS);
};

function killChildTree(child) {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); }
    catch { try { child.kill('SIGKILL'); } catch {} }
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
  setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch {} }, 1500).unref();
}

const quoteWinCmd = (token) =>
  token === '' ? '""' : !/[\\s"&|<>^()%!]/.test(token) ? token : '"' + token.replace(/(["\\\\])/g, '\\\\$1') + '"';

function runSpawn({ command, args, shell, windowsVerbatimArguments, displayCmd, opts }) {
  return new Promise((resolve, reject) => {
    const cwd = opts && typeof opts.cwd === 'string' && opts.cwd !== '' ? opts.cwd : process.cwd();
    const quiet = opts && opts.quiet === true;
    const allowFailure = opts && opts.allowFailure === true;
    const timeoutMs = opts && typeof opts.timeoutMs === 'number' ? opts.timeoutMs : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      reject(new Error('exec/sh opts.timeoutMs must be a positive number'));
      return;
    }
    const env = opts && opts.env && typeof opts.env === 'object' ? { ...process.env, ...opts.env } : process.env;
    const stdinText = opts && typeof opts.stdin === 'string' ? opts.stdin : undefined;
    if (ac.signal.aborted) { reject(new Error('Script aborted')); return; }

    let child;
    try {
      child = spawn(command, args, {
        cwd, env, shell: shell === true,
        detached: process.platform !== 'win32',
        windowsHide: true,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) { reject(err); return; }

    let stdout = '', stderr = '', output = '', timedOut = false, settled = false;
    const onAbort = () => killChildTree(child);
    const timer = timeoutMs !== undefined ? setTimeout(() => { timedOut = true; killChildTree(child); }, timeoutMs) : undefined;
    const cleanup = () => { if (timer !== undefined) clearTimeout(timer); ac.signal.removeEventListener('abort', onAbort); };
    ac.signal.addEventListener('abort', onAbort, { once: true });
    if (stdinText !== undefined && child.stdin) child.stdin.end(stdinText);

    child.stdout?.on('data', (buf) => {
      const text = buf.toString('utf8');
      if (!countOutput(text)) return;
      stdout = appendBounded(stdout, text);
      output = appendBounded(output, text);
      if (!quiet) process.stdout.write(text);
    });
    child.stderr?.on('data', (buf) => {
      const text = buf.toString('utf8');
      if (!countOutput(text)) return;
      stderr = appendBounded(stderr, text);
      output = appendBounded(output, text);
      if (!quiet) process.stderr.write(text);
    });
    child.on('error', (err) => { if (settled) return; settled = true; cleanup(); reject(err); });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const exitCode = typeof code === 'number' ? code : null;
      const ok = !timedOut && !ac.signal.aborted && exitCode === 0;
      const result = { ok, exitCode, stdout, stderr, output, timedOut };
      if (!ok && !allowFailure) {
        const why = ac.signal.aborted ? 'aborted' : timedOut ? 'timed out after ' + timeoutMs + 'ms' : 'exitCode=' + String(exitCode);
        const tail = output.trim().split('\\n').slice(-40).join('\\n');
        reject(new Error('Command failed (' + displayCmd + ', ' + why + ')' + (tail ? '\\n' + tail : '')));
        return;
      }
      resolve(result);
    });
  });
}

function exec(argv, opts) {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((s) => typeof s === 'string')) {
    return Promise.reject(new Error('exec(argv) requires a non-empty string[]'));
  }
  const [file, ...rest] = argv;
  if (process.platform === 'win32' && /\\.(?:cmd|bat)$/i.test(file)) {
    const line = [quoteWinCmd(file), ...rest.map(quoteWinCmd)].join(' ');
    const comspec = process.env.ComSpec && process.env.ComSpec.trim() !== '' ? process.env.ComSpec : 'cmd.exe';
    return runSpawn({ command: comspec, args: ['/d', '/s', '/c', '"' + line + '"'], shell: false, windowsVerbatimArguments: true, displayCmd: argv.join(' '), opts });
  }
  return runSpawn({ command: file, args: rest, shell: false, windowsVerbatimArguments: false, displayCmd: argv.join(' '), opts });
}

function sh(command, opts) {
  if (typeof command !== 'string' || command.trim() === '') {
    return Promise.reject(new Error('sh(command) requires a non-empty command string'));
  }
  return runSpawn({ command, args: [], shell: true, windowsVerbatimArguments: false, displayCmd: command.trim().slice(0, 80), opts });
}

async function sleepAbortable(ms) {
  if (ms <= 0 || ac.signal.aborted) return;
  await new Promise((resolve) => {
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { ac.signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    ac.signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function poll(fn, opts) {
  if (typeof fn !== 'function') throw new Error('poll(fn, opts) requires a function');
  const intervalMs = opts && typeof opts.intervalMs === 'number' ? opts.intervalMs : 2000;
  const timeoutMs = opts && typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 60000;
  const retryOnError = opts && opts.retryOnError === true;
  const label = opts && typeof opts.label === 'string' && opts.label.trim() !== '' ? opts.label.trim() : undefined;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let attempt = 0, lastError;
  while (true) {
    if (ac.signal.aborted) throw new Error('poll aborted');
    attempt += 1;
    try {
      const value = await fn({ attempt, signal: ac.signal });
      if (value !== false && value !== null && value !== undefined) return value;
    } catch (err) {
      if (!retryOnError || ac.signal.aborted) throw err;
      lastError = err instanceof Error ? err.message : String(err);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('poll' + (label ? ' (' + label + ')' : '') + ' timed out after ' + timeoutMs + 'ms (attempts=' + attempt + ')' + (lastError ? ': ' + lastError : ''));
    }
    await sleepAbortable(Math.min(Math.max(10, intervalMs), remaining));
  }
}

const log = (...items) => {
  const text = format(...items) + '\\n';
  if (!countOutput(text)) throw outputBudgetError;
  process.stdout.write(text);
};
const writeOutcome = (payload) => writeFile(resultPath, JSON.stringify(payload), 'utf8');
const resultTooLarge = () => Object.assign(new Error('Node script result exceeds ${MAX_RESULT_JSON_BYTES} bytes or maximum JSON depth'), { code: 'node_script_result_too_large' });

try {
  const parsedInput = JSON.parse(await readFile(inputPath, 'utf8'));
  const mod = await import(pathToFileURL(scriptPath).href);
  if (typeof mod.default !== 'function') {
    throw new Error('Node runtime script must export a default function: export default async function (ctx) { ... }');
  }
  const value = await mod.default({ args: parsedInput.args, cwd: process.cwd(), platform: process.platform, signal: ac.signal, log, exec, sh, poll });
  if (outputBudgetError) throw outputBudgetError;
  if (value === undefined) {
    await writeOutcome({ hasResult: false });
  } else {
    let encoded;
    try {
      (${checkJsonBudget.toString()})(value, ${MAX_RESULT_JSON_BYTES}, () => { throw resultTooLarge(); });
      encoded = JSON.stringify({ hasResult: true, result: value });
    } catch (serErr) {
      if (serErr?.code === 'node_script_result_too_large') throw serErr;
      throw new Error('Script return value must be JSON-serializable: ' + (serErr instanceof Error ? serErr.message : String(serErr)));
    }
    if (encoded === undefined) await writeOutcome({ hasResult: false });
    else {
      if (Buffer.byteLength(encoded) > ${MAX_RESULT_JSON_BYTES}) throw resultTooLarge();
      await writeFile(resultPath, encoded, 'utf8');
    }
  }
} catch (err) {
  const message = (err instanceof Error ? (err.message || err.name) : String(err)).slice(0, 8192);
  try { await writeOutcome({ hasError: true, error: message, code: outputBudgetError?.code ?? err?.code }); } catch {}
  process.stderr.write(message + '\\n');
  process.exitCode = 1;
}
`

export async function runTargetNodeScript(input: RunNodeScriptInput): Promise<RunNodeScriptOutput> {
  const { name, script, args, nodeId, cwd, timeoutMs, signal, host, redact, onOutput } = input
  if (host.executionEnv === undefined) {
    throw new HelmxError('not_supported', '当前工作流宿主未配置 executionEnv 跨节点执行端口', 501)
  }
  if (nodeId !== 'local' && host.isNodeOnline !== undefined && !host.isNodeOnline(nodeId)) {
    throw new HelmxError('node_offline', `目标节点 ${nodeId} 当前离线，无法执行脚本 "${name}"`, 409, { nodeId })
  }

  const effectiveTimeoutMs = Math.min(Math.max(1_000, timeoutMs ?? DEFAULT_NODE_SCRIPT_TIMEOUT_MS), ENV_EXEC_MAX_TIMEOUT_MS)
  const env = host.executionEnv(nodeId, cwd ?? (nodeId === 'local' ? process.cwd() : '.'))
  const outputAbort = new AbortController()
  const execSignal = signal === undefined ? outputAbort.signal : AbortSignal.any([signal, outputAbort.signal])
  const execCtx = withAbortSignal(execSignal, BACKGROUND_CONTEXT)

  const tempDirRes = await env.createTempDir('helmx-ns-', execCtx)
  if (!tempDirRes.ok) {
    const aborted = tempDirRes.error.code === 'aborted'
    throw new HelmxError(aborted ? 'aborted' : 'node_script_setup_failed', `无法在节点 ${nodeId} 上创建脚本临时目录：${tempDirRes.error.message}`, aborted ? 409 : 502, { nodeId })
  }

  const tempDir = tempDirRes.value
  const pathRules = pathRulesForShape(targetPathShape(tempDir))
  const [runnerPath, scriptPath, inputPath, resultPath] = ['runner.mjs', 'script.mjs', 'input.json', 'result.json'].map((f) =>
    pathRules.join(tempDir, f),
  ) as [string, string, string, string]

  let rawTail = ''
  let outputBytes = 0
  let lastEmitAt = 0
  let pendingEmitTimer: ReturnType<typeof setTimeout> | undefined
  const flushOutput = (): void => {
    if (pendingEmitTimer !== undefined) {
      clearTimeout(pendingEmitTimer)
      pendingEmitTimer = undefined
    }
    if (onOutput !== undefined) {
      lastEmitAt = Date.now()
      onOutput(redact(rawTail))
    }
  }
  const scheduleOutput = (chunk: string): void => {
    if (outputAbort.signal.aborted) return
    outputBytes += Buffer.byteLength(chunk)
    rawTail = appendBoundedTail(rawTail, chunk)
    if (outputBytes > MAX_SCRIPT_OUTPUT_BYTES) {
      outputAbort.abort(new WorkflowBudgetError(`node script output exceeds ${MAX_SCRIPT_OUTPUT_BYTES} bytes`))
      return
    }
    if (onOutput === undefined) return
    const elapsed = Date.now() - lastEmitAt
    if (elapsed >= STREAM_THROTTLE_MS) flushOutput()
    else if (pendingEmitTimer === undefined) pendingEmitTimer = setTimeout(flushOutput, STREAM_THROTTLE_MS - elapsed)
  }

  try {
    const writes = await Promise.all([
      env.writeFile(runnerPath, NODE_SCRIPT_BOOTSTRAP_SOURCE, execCtx),
      env.writeFile(scriptPath, script, execCtx),
      env.writeFile(inputPath, JSON.stringify({ args: args === undefined ? null : args }), execCtx),
    ])
    for (const w of writes) {
      if (!w.ok) {
        const aborted = w.error.code === 'aborted'
        throw new HelmxError(aborted ? 'aborted' : 'node_script_setup_failed', `无法在节点 ${nodeId} 写入脚本文件：${w.error.message}`, aborted ? 409 : 502, { nodeId })
      }
    }

    const execRes = await env.exec(
      ['node', runnerPath, scriptPath, inputPath, resultPath],
      {
        ...(cwd !== undefined ? { cwd } : {}),
        inheritEnv: true,
        timeout: Math.max(1, Math.ceil(effectiveTimeoutMs / 1000)),
        onOutput: scheduleOutput,
      },
      execCtx,
    )
    flushOutput()
    if (outputAbort.signal.aborted) throw outputAbort.signal.reason

    if (!execRes.ok) {
      const code = execRes.error.code as string
      const tail = redact(rawTail).trim().split('\n').slice(-20).join('\n')
      if (code === 'aborted' || signal?.aborted === true) throw new HelmxError('aborted', `节点脚本 "${name}" 已中止`, 409, { nodeId })
      if (code === 'node_draining') throw new HelmxError('node_draining', `节点 ${nodeId} 正在排空升级，拒绝执行脚本 "${name}"`, 503, { nodeId })
      if (code === 'timeout') {
        throw new HelmxError('timeout', `节点脚本 "${name}" 执行超时（${effectiveTimeoutMs}ms）${tail ? '\n' + tail : ''}`, 504, {
          nodeId,
          timeoutMs: effectiveTimeoutMs,
        })
      }
      throw new HelmxError('node_script_failed', redact(`节点脚本 "${name}" 执行失败（${code}）：${execRes.error.message}${tail ? '\n' + tail : ''}`), 502, {
        nodeId,
        code,
      })
    }

    const combinedOutput = redact(rawTail)
    let parsedOutcome: { hasResult?: boolean; result?: unknown; hasError?: boolean; error?: string; code?: string } | undefined
    const readRes = await readFileBounded(env, resultPath, {
      maxBytes: MAX_RESULT_JSON_BYTES,
      withinDir: tempDir,
      context: BACKGROUND_CONTEXT,
    })
    if (readRes.kind === 'content') {
      try {
        parsedOutcome = JSON.parse(readRes.text) as typeof parsedOutcome
      } catch (err) {
        throw new HelmxError('node_script_invalid_result', `节点脚本 "${name}" 返回的结果文件不是合法 JSON：${errorMessageOf(err)}`, 502, { nodeId })
      }
    } else if (readRes.kind === 'refused' && readRes.failure.stage === 'size_exceeded') {
      throw new WorkflowBudgetError(`node script result exceeds ${MAX_RESULT_JSON_BYTES} bytes`)
    }

    if (parsedOutcome?.code === 'workflow_budget_exceeded') throw new WorkflowBudgetError(`node script output exceeds ${MAX_SCRIPT_OUTPUT_BYTES} bytes`)
    if (parsedOutcome?.code === 'node_script_result_too_large') {
      throw new WorkflowBudgetError(`node script result exceeds ${MAX_RESULT_JSON_BYTES} bytes or maximum JSON depth`)
    }
    if (execRes.value.exitCode !== 0 || parsedOutcome?.hasError === true) {
      const errDetail =
        parsedOutcome?.error !== undefined && parsedOutcome.error !== ''
          ? redact(parsedOutcome.error)
          : combinedOutput.trim().split('\n').slice(-30).join('\n') || `exitCode=${String(execRes.value.exitCode)}`
      throw new HelmxError('node_script_failed', `节点脚本 "${name}" 执行失败：${errDetail}`, 502, {
        nodeId,
        exitCode: execRes.value.exitCode,
      })
    }

    const rawResult = parsedOutcome?.hasResult === true ? parsedOutcome.result : undefined
    encodeBoundedJson(rawResult, MAX_RESULT_JSON_BYTES, 'node script result')
    if (rawResult !== undefined) assertBoundarySafe(rawResult, `node script '${name}' result`, true)
    const safeResult =
      rawResult === undefined
        ? undefined
        : typeof rawResult === 'string'
          ? redact(rawResult)
          : redactPlainValue(redactJsonValue(rawResult, redact), redact)

    encodeBoundedJson(safeResult, MAX_RESULT_JSON_BYTES, 'redacted node script result')
    return compactObj({ result: safeResult, output: combinedOutput, nodeId, effectiveCwd: cwd })
  } finally {
    if (pendingEmitTimer !== undefined) {
      clearTimeout(pendingEmitTimer)
      pendingEmitTimer = undefined
    }
    await env.remove(tempDir, { recursive: true, force: true }, BACKGROUND_CONTEXT).catch(() => {})
  }
}
