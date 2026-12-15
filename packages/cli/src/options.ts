import process from 'node:process'
import { CliError } from './errors.js'

export interface StdinSource {
  isTTY: boolean
  readAll(): Promise<string>
  readSecret?(prompt: string): Promise<string>
  readLine?(prompt: string): Promise<string>
}

export interface RunCliOptions {
  env?: NodeJS.ProcessEnv
  cwd?: string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  fetch?: typeof fetch
  stdin?: StdinSource
}

export interface Io {
  env: NodeJS.ProcessEnv
  out: (text: string) => void
  err: (text: string) => void
  fetchImpl: typeof fetch
  stdin: StdinSource
}

async function readSecretFromProcessTty(prompt: string): Promise<string> {
  if (process.stdin.isTTY !== true || typeof process.stdin.setRawMode !== 'function') {
    throw new CliError('interactive secret prompt requires a TTY', 'not_a_tty')
  }
  const stdin = process.stdin
  const wasRaw = stdin.isRaw === true
  process.stderr.write(prompt)
  return new Promise<string>((resolve, reject) => {
    const chars: string[] = []
    const cleanup = (): void => {
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('error', onError)
      try { stdin.setRawMode(wasRaw) } catch { /* stream closed */ }
      stdin.pause()
      process.stderr.write('\n')
    }
    const finish = (v: string): void => { cleanup(); resolve(v) }
    const fail = (err: Error): void => { cleanup(); reject(err) }
    const onData = (chunk: Buffer | string): void => {
      for (const ch of typeof chunk === 'string' ? chunk : chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\x04') return finish(chars.join(''))
        if (ch === '\x03') return fail(new CliError('cancelled', 'aborted', 130))
        if (ch === '\x7f' || ch === '\x08') chars.pop()
        else if (ch >= ' ') chars.push(ch)
      }
    }
    const onEnd = (): void => finish(chars.join(''))
    const onError = (err: Error): void => fail(err)
    try {
      stdin.setRawMode(true)
    } catch (err) {
      return fail(err instanceof Error ? err : new Error(String(err)))
    }
    stdin.resume()
    stdin.on('data', onData)
    stdin.on('end', onEnd)
    stdin.on('error', onError)
  })
}

function processStdin(): StdinSource {
  return {
    get isTTY() { return process.stdin.isTTY === true },
    async readAll() {
      const chunks: Buffer[] = []
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
      return Buffer.concat(chunks).toString('utf8')
    },
    readSecret: readSecretFromProcessTty,
    async readLine(prompt: string) {
      const { createInterface } = await import('node:readline/promises')
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try { return await rl.question(prompt) } finally { rl.close() }
    },
  }
}

export function buildIo(options: RunCliOptions = {}): Io {
  return {
    env: options.env ?? process.env,
    out: options.stdout ?? ((text) => process.stdout.write(text)),
    err: options.stderr ?? ((text) => process.stderr.write(text)),
    fetchImpl: options.fetch ?? ((input, init) => fetch(input, init)),
    stdin: options.stdin ?? processStdin(),
  }
}
