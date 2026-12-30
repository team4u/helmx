/**
 * Unit & real local-tmux integration tests for `builtin:terminal` backend domain & engine core:
 * contracts, tmux-protocol, tmux-commands, ring-buffer, 3-axis state-machine, presets/security,
 * actor/manager engine, real tmux integration, hydration/bg-process invariants, review hardening, and attachments.
 */
import assert from 'node:assert/strict'
import { toPublicPreset } from '../src/terminal/public-presets.js'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, vi } from 'vitest'
import { HelmxError, validateOrThrow, type ScopedFsTarget, type ScopedNodeFs } from '@helmx/protocol'
import {
  barrier, FakeChannelClient,
  FakePipeHandle,
  createLocalPosixProvider,
  createMemoryDoc,
  createTestTerminalManager, isHelmxErr, withManager,
  killTestTmuxServer,
  makeFakeTmuxProvider, type FakeTmuxProviderOptions,
  makeProbeStdout,
  makeTerminalSession,
  tmuxCmdReply,
  tmuxPaneMetaLine,
  waitForCondition,
} from './helpers/terminal-test-harness.js'
import {
  MAX_STORED_ATTACHMENT_FILENAME_BYTES,
  MAX_TERMINAL_ATTACHMENT_BYTES,
  TerminalAttachmentStore,
  generateAttachmentFilename,
  joinTargetAbsolutePath,
  readAttachmentUploadStreamWithLimit,
  sanitizeAttachmentBasename,
  sanitizeTerminalDirSegment,
  sniffTerminalImageMagic,
} from '../src/terminal/attachments.js'
import {
  TerminalActor,
  buildHydrationSnapshotPayload,
  isPassiveTerminalInput,
  mergePresetModelItems,
  parseAgyModelsOutput,
  type TerminalEnvExecResult,
  type TerminalExecResult,
  type TerminalPipeProvider,
} from '../src/terminal/actor.js'
import {
  ALLOWED_NAMED_KEYS,
  CLOSE_INPUT_SCHEMA, CLOSE_OUTPUT_SCHEMA,
  COMPLETE_TERMINALS_INPUT_SCHEMA, COMPLETE_TERMINALS_OUTPUT_SCHEMA,
  CREATE_INPUT_SCHEMA, CREATE_OUTPUT_SCHEMA,
  DEFAULT_BRACKETED_ENTER_DELAY_MS, DEFAULT_MOBILE_TOOLBAR_IDS,
  DEFAULT_TERMINAL_KEYBINDINGS, DEFAULT_TERMINAL_PREFERENCES_DOC,
  DEFAULT_TMUX_HISTORY_LIMIT, DEFAULT_WAIT_TIMEOUT_MS,
  LIST_INPUT_SCHEMA, LIST_OUTPUT_SCHEMA,
  LIST_WORKSPACE_FILES_INPUT_SCHEMA, LIST_WORKSPACE_FILES_OUTPUT_SCHEMA,
  MAX_CLIENT_BUFFERED_BYTES, MAX_ENTER_DELAY_MS, MAX_HYDRATION_SNAPSHOT_BYTES,
  MAX_KEYBINDINGS, MAX_KEYBINDING_STEPS, MAX_MOBILE_TOOLBAR_IDS, MAX_PRESETS,
  MAX_READ_CONTEXT_LINES, MAX_READ_GREP_LENGTH, MAX_READ_LINES, MAX_READ_OFFSET,
  MAX_SEND_KEYS, MAX_SEND_STEPS, MAX_SEND_STEPS_TOTAL_DELAY_MS,
  MAX_SEND_STEP_TEXT_BYTES, MAX_SEND_TEXT_BYTES, MAX_STEP_DELAY_MS,
  MAX_STEP_TEXT_LENGTH, MAX_TERMINALS, MAX_WAIT_MATCHED_LINE_LENGTH,
  MAX_WAIT_MATCH_TEXT_LENGTH, MAX_WAIT_TIMEOUT_MS, MODEL_ID_PATTERN,
  PREFERENCES_GET_INPUT_SCHEMA, PREFERENCES_OUTPUT_SCHEMA, PREFERENCES_SAVE_INPUT_SCHEMA,
  PRESETS_LIST_INPUT_SCHEMA, PRESETS_LIST_OUTPUT_SCHEMA,
  PRESET_DELETE_INPUT_SCHEMA, PRESET_DELETE_OUTPUT_SCHEMA,
  PRESET_MODELS_INPUT_SCHEMA, PRESET_MODELS_OUTPUT_SCHEMA,
  PRESET_SAVE_INPUT_SCHEMA, PRESET_SAVE_OUTPUT_SCHEMA,
  PROBE_NODE_INPUT_SCHEMA, PROBE_NODE_OUTPUT_SCHEMA,
  READ_INPUT_SCHEMA, READ_OUTPUT_SCHEMA, RENAME_INPUT_SCHEMA, RENAME_OUTPUT_SCHEMA,
  RESERVED_ENV_KEYS, RESTART_INPUT_SCHEMA, RESTART_OUTPUT_SCHEMA,
  SEND_INPUT_SCHEMA, SEND_OUTPUT_SCHEMA,
  TERMINAL_CHANNEL_ID, TERMINAL_IDENTITY_DOC, TERMINAL_LAUNCH_DOC, TERMINAL_PANEL_ID,
  TERMINAL_PLUGIN_ID, TERMINAL_PREFERENCES_DOC, TERMINAL_PRESET_SCHEMA,
  TERMINAL_PRESETS_DOC, TERMINAL_SCREEN_ID, TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC, TERMINAL_VIEW_ITEM_SCHEMA,
  WAIT_INPUT_SCHEMA, WAIT_OUTPUT_SCHEMA,
  isAllowedNamedKey,
  type TerminalServerControlMessage, type TerminalSession,
  type TerminalSessionsDoc, type TerminalWaitResult,
} from '../src/terminal/contracts.js'
import {
  BUILTIN_TERMINAL_PRESETS,
  allocateUniqueAutoTerminalTitle, applyPreferencesSave,
  assertCreateAllowedByScope, assertTerminalAccessAllowedByScope,
  deletePresetFromDoc, extractTerminalFolderName, filterTerminalsByScope,
  formatAutoTerminalTitle, injectModelFlagArgs, mergePresets,
  normalizePreferencesDoc, normalizeWorkspaceCwd, pruneSessionLaunch,
  savePresetInDoc, validateCommandAndArgs, validateEnvMap,
  validateKeybindingsList, validateMobileToolbarIds, validatePresetSaveInput,
  validateTerminalModel,
} from '../src/terminal/presets.js'
import { TerminalRingBuffer, stripAnsiAndControl } from '../src/terminal/ring-buffer.js'
import {
  OscBellParser, TerminalStateMachine, areTerminalSummariesEqual,
  classifyAgentScreen, detectAgentKindFromCommand,
  detectAgentKindFromProcessArgs, extractDirectChildProcessInfo,
  findEphemeralDescendantPids, isInteractiveShellCommand,
  matchBlockedTailHeuristic, matchWorkingTailHeuristic,
  parseDescendantProcessPids, parseHookStatePayload,
  projectTerminalSummary, sanitizeSignalSummary,
} from '../src/terminal/state-machine.js'
import { createHostTerminalPipeProvider } from '../src/terminal.js'
import {
  buildControlCapturePaneCommand, buildControlSendLiteralCommands,
  buildControlSendNamedKeyCommand, buildHookStateSetArgs,
  buildProbeCommandArgs, hasProbeOutputMarker, parseProbeOutput,
  parseTmuxVersion, sanitizeBracketedPasteText, tmuxSocketName, wrapBracketedPaste,
} from '../src/terminal/tmux-commands.js'
import { ByteLineFramer, TmuxCommandError, TmuxControlParser, decodeTmuxOctalBytes } from '../src/terminal/tmux-protocol.js'

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8')
const decodeHexSends = (cmds: string[]): string => {
  const bytes: number[] = []
  for (const cmd of cmds) {
    if (!cmd.startsWith('send-keys -t %0 -H ')) continue
    for (const tok of cmd.slice('send-keys -t %0 -H '.length).split(' ')) bytes.push(parseInt(tok, 16))
  }
  return dec.decode(new Uint8Array(bytes))
}

const REAL_TMUX_AVAILABLE = process.platform !== 'win32' && spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0
const REAL_AGY_AVAILABLE = process.platform !== 'win32' && spawnSync('sh', ['-c', 'command -v agy'], { stdio: 'ignore' }).status === 0

// ===========================================================================
// 1. Contracts & JSON Schemas
// ===========================================================================

describe('builtin:terminal contracts & schemas', () => {
  it('exposes spec constants, allowlists, reserved env keys, and plain-English JSON Schemas for all 17 actions', () => {
    assert.deepEqual(
      [TERMINAL_PLUGIN_ID, TERMINAL_SCREEN_ID, TERMINAL_PANEL_ID, TERMINAL_CHANNEL_ID, TERMINAL_IDENTITY_DOC, TERMINAL_SESSIONS_DOC, TERMINAL_PRESETS_DOC, TERMINAL_SUMMARY_DOC, TERMINAL_PREFERENCES_DOC, TERMINAL_LAUNCH_DOC],
      ['builtin:terminal', 'workspace', 'terminal', 'attach', 'identity', 'sessions', 'presets', 'summary', 'preferences', 'launch'],
    )
    assert.deepEqual(
      [MAX_TERMINALS, MAX_PRESETS, MAX_SEND_TEXT_BYTES, MAX_SEND_STEPS, MAX_SEND_STEP_TEXT_BYTES, MAX_SEND_STEPS_TOTAL_DELAY_MS, MAX_ENTER_DELAY_MS, DEFAULT_BRACKETED_ENTER_DELAY_MS, DEFAULT_TMUX_HISTORY_LIMIT, MAX_READ_LINES, MAX_READ_OFFSET, MAX_READ_GREP_LENGTH, MAX_READ_CONTEXT_LINES, DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS, MAX_WAIT_MATCH_TEXT_LENGTH, MAX_WAIT_MATCHED_LINE_LENGTH, MAX_KEYBINDINGS, MAX_KEYBINDING_STEPS, MAX_MOBILE_TOOLBAR_IDS, MAX_STEP_DELAY_MS, MAX_STEP_TEXT_LENGTH],
      [100, 50, 65_536, 32, 4096, 30_000, 5_000, 40, 10_000, 500, 50_000, 256, 10, 60_000, 300_000, 256, 240, 64, 32, 32, 5_000, 4000],
    )
    assert.deepEqual(DEFAULT_TERMINAL_KEYBINDINGS.map((k) => k.id), ['kb-shift-tab', 'kb-yes-enter', 'kb-down-enter', 'kb-esc', 'kb-compact', 'kb-enter'])
    assert.deepEqual(DEFAULT_MOBILE_TOOLBAR_IDS, ['shortcuts', 'sendbox', 'esc', 'tab', 'ctrl', 'alt', 'shift', 'arrow-left', 'arrow-down', 'arrow-up', 'arrow-right', 'enter', 'shift-tab', 'ctrl-c'])
    assert.equal(DEFAULT_TERMINAL_PREFERENCES_DOC.keybindings.length, 6)
    assert.equal(MODEL_ID_PATTERN.test('gemini-4-neon-high'), true)
    assert.equal(MODEL_ID_PATTERN.test('bad;rm -rf /'), false)

    for (const ok of ['Enter', 'Escape', 'Tab', 'BTab', 'BSpace', 'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown', 'C-a', 'C-c', 'C-z', 'M-a', 'M-z', 'F1', 'F12']) assert.equal(isAllowedNamedKey(ok), true, ok)
    for (const bad of ['Enter; kill-server', 'C-1', 'C-A', 'F0', 'F13', 'Space', '$(whoami)', '']) assert.equal(isAllowedNamedKey(bad), false, bad)
    assert.equal(ALLOWED_NAMED_KEYS.size, 77)

    const allSchemas = [
      LIST_INPUT_SCHEMA, LIST_OUTPUT_SCHEMA, PROBE_NODE_INPUT_SCHEMA, PROBE_NODE_OUTPUT_SCHEMA,
      CREATE_INPUT_SCHEMA, CREATE_OUTPUT_SCHEMA, READ_INPUT_SCHEMA, READ_OUTPUT_SCHEMA,
      SEND_INPUT_SCHEMA, SEND_OUTPUT_SCHEMA, WAIT_INPUT_SCHEMA, WAIT_OUTPUT_SCHEMA,
      RESTART_INPUT_SCHEMA, RESTART_OUTPUT_SCHEMA, RENAME_INPUT_SCHEMA, RENAME_OUTPUT_SCHEMA,
      CLOSE_INPUT_SCHEMA, CLOSE_OUTPUT_SCHEMA, PRESETS_LIST_INPUT_SCHEMA, PRESETS_LIST_OUTPUT_SCHEMA,
      PRESET_SAVE_INPUT_SCHEMA, PRESET_SAVE_OUTPUT_SCHEMA, PRESET_DELETE_INPUT_SCHEMA, PRESET_DELETE_OUTPUT_SCHEMA,
      COMPLETE_TERMINALS_INPUT_SCHEMA, COMPLETE_TERMINALS_OUTPUT_SCHEMA, PRESET_MODELS_INPUT_SCHEMA, PRESET_MODELS_OUTPUT_SCHEMA,
      LIST_WORKSPACE_FILES_INPUT_SCHEMA, LIST_WORKSPACE_FILES_OUTPUT_SCHEMA, PREFERENCES_GET_INPUT_SCHEMA, PREFERENCES_SAVE_INPUT_SCHEMA, PREFERENCES_OUTPUT_SCHEMA,
    ]
    for (const s of allSchemas) assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(s)), false)
    for (const key of ['HELMX_TOKEN', 'HELMX_EXECUTION_SCOPE', 'HELMX_TERMINAL_ID', 'HELMX_TMUX_SOCKET', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES']) {
      assert.equal(RESERVED_ENV_KEYS.has(key), true)
    }
  })
})

// ===========================================================================
// 2. Byte-level tmux -C Protocol Parser
// ===========================================================================

describe('builtin:terminal tmux-protocol byte framer & parser', () => {
  it('decodes %output/%extended-output octal escapes & split UTF-8 byte-by-byte', () => {
    for (const [prefix, paneId, body, expected] of [
      ['%output %0 ', '%0', '你好世界\\015\\012\\134\\033[32m🚀\\033[0m', '你好世界\r\n\\\x1b[32m🚀\x1b[0m'],
      ['%extended-output %3 12 : ', '%3', '终端输出\\015\\012', '终端输出\r\n'],
    ] as const) {
      const outputs: string[][] = []
      const parser = new TmuxControlParser({ onOutput: ev => outputs.push([ev.paneId, dec.decode(ev.data)]) })
      for (const byte of enc.encode(`${prefix}${body}\n`)) parser.feed(Uint8Array.of(byte))
      assert.deepEqual(outputs, [[paneId, expected]])
    }

    const octalUtf8 = decodeTmuxOctalBytes(enc.encode('\\344\\270\\255'))
    assert.deepEqual(Array.from(octalUtf8), [0xe4, 0xb8, 0xad])
    assert.equal(dec.decode(octalUtf8), '中')
  })

  it.each(['\n', '\r\n'])('matches FIFO replies, literal payload and notifications with %j framing', async eol => {
    const unsolicited: number[] = [], notifications: string[] = [], errors: string[] = []
    const subs: Array<{ name: string; paneId: string; value: string }> = []
    const exits: Array<string | undefined> = []
    const parser = new TmuxControlParser({
      onUnsolicitedCommand: res => unsolicited.push(res.commandNumber),
      onSubscriptionChanged: ev => subs.push({ name: ev.name, paneId: ev.paneId, value: ev.value }),
      onNotification: ev => notifications.push(ev.raw),
      onProtocolError: ev => errors.push(`${ev.code}: ${ev.message}`),
      onExit: ev => exits.push(ev.reason),
    })
    const ok = parser.enqueueCommand(), fail = parser.enqueueCommand()
    const windows = eol === '\r\n'
    const capture = windows ? parser.enqueueCommand() : undefined
    const lines = ['line 1', ...(windows ? [] : ['%end 999 999 1']), '%output %0 literal text inside capture']
    const subscription = '%subscription-changed helmx_meta $0 @0 0 %0 : agy\t'
    parser.feed(enc.encode([
      '%begin 1700000000 10 0', '%end 1700000000 10 0', '%begin 1700000000 11 1', ...lines, '%end 1700000000 11 1',
      ...(windows ? [] : [subscription + 'My:Title\t0\t\tneeds_attention:Approve: file.ts?']),
      '%begin 1700000001 12 1', "can't find pane: %99", '%error 1700000001 12 1',
      ...(windows ? [subscription + 'Title', '%layout-change layout1 @0 80x24,0x0,1', '%begin 1 13 1', 'line with\\015 escape', '%end 1 13 1'] : []),
      '%exit server exited', '',
    ].join(eol)))
    const result = await ok
    assert.deepEqual(result.lines, lines)
    assert.equal(result.rawLines[0]!.length, 'line 1'.length)
    await assert.rejects(fail, (e: unknown) => e instanceof TmuxCommandError && e.commandNumber === 12 && /can't find pane/.test(e.message))
    assert.deepEqual(errors, [])
    assert.deepEqual(unsolicited, [10])
    assert.deepEqual(exits, ['server exited'])
    if (capture) {
      assert.deepEqual((await capture).lines, ['line with\\015 escape'])
      assert.ok(notifications.includes('%layout-change layout1 @0 80x24,0x0,1'))
      assert.ok(notifications.every(n => !n.endsWith('\r')))
    } else assert.deepEqual(subs, [{ name: 'helmx_meta', paneId: '%0', value: 'agy\tMy:Title\t0\t\tneeds_attention:Approve: file.ts?' }])
  })

  it('rejects pending commands on failure and bounds line buffers', async () => {
    const errs: string[] = []
    const pSmall = new TmuxControlParser({ onProtocolError: (ev) => errs.push(ev.code) }, 32)
    const pending = pSmall.enqueueCommand()
    pSmall.feed(enc.encode('x'.repeat(64) + '\n'))
    assert.deepEqual(errs, ['line_too_long'])
    pSmall.failPendingCommands(new Error('pipe closed'))
    await assert.rejects(pending, /pipe closed/)
    assert.equal(pSmall.pendingCommandCount, 0)

    let overflowed = 0
    new ByteLineFramer(16).push(enc.encode('0123456789abcdef012345\n'), () => undefined, () => { overflowed += 1 })
    assert.equal(overflowed, 1)

    const lines: string[] = []
    const framer = new ByteLineFramer(3)
    const accept = (line: Uint8Array) => lines.push(new TextDecoder().decode(line))
    const prefix = enc.encode('ab')
    framer.push(prefix, accept)
    prefix.fill(0)
    framer.push(enc.encode('c\nlong\nok\n'), accept, (bytes) => lines.push(`overflow:${bytes}`))
    assert.deepEqual(lines, ['abc', 'overflow:4', 'ok'])
  })
})

// ===========================================================================
// 3. tmux Command Builders, Input Encoders & Capability Probe
// ===========================================================================

describe('builtin:terminal tmux-commands & capability probe', () => {
  it('builds capture, bracketed paste, hook, and <=256B -H/-l send commands', () => {
    assert.equal(buildControlCapturePaneCommand('%0', { ansi: false, startLine: '-', endLine: '-' }), 'capture-pane -p -S - -E - -t %0')
    assert.equal(buildControlCapturePaneCommand('%0', { ansi: true, startLine: '-', endLine: '-' }), 'capture-pane -p -e -S - -E - -t %0')
    assert.equal(sanitizeBracketedPasteText('a\x1b[201~b\x9bc\x00d\te\r\nf\rg\x7fh'), 'a[201~bcd\te\nf\ngh')
    assert.equal(wrapBracketedPaste('line1\x1b[201~\nline2'), '\x1b[200~line1[201~\nline2\x1b[201~')

    const hookArgs = buildHookStateSetArgs({ socketName: 'helmx-a1b2c3d4e5f6', paneId: '%3', kind: 'needs_attention', summary: 'Approve\x07\x1b[31m write?\n' + 'a'.repeat(200) })
    assert.deepEqual(hookArgs.slice(0, 7), ['-L', 'helmx-a1b2c3d4e5f6', 'set-option', '-p', '-t', '%3', '@helmx_state'])
    assert.ok(hookArgs[7]!.startsWith('needs_attention:') && hookArgs[7]!.length <= 'needs_attention:'.length + 160)

    const payload = `\x1b[200~${'中文测试'.repeat(40)}\x1b[201~`
    const hexCmds = buildControlSendLiteralCommands('%0', payload, true)
    assert.ok(hexCmds.length >= 2 && hexCmds.every((c) => c.startsWith('send-keys -t %0 -H ') && c.slice('send-keys -t %0 -H '.length).split(' ').length <= 256))
    assert.equal(decodeHexSends(hexCmds), payload)

    const litCmds = buildControlSendLiteralCommands('%0', payload, false)
    assert.equal(litCmds[0], 'send-keys -t %0 -H 1b 5b 32 30 30 7e')
    assert.equal(litCmds.at(-1), 'send-keys -t %0 -H 1b 5b 32 30 31 7e')
    assert.ok(litCmds.slice(1, -1).length >= 2 && litCmds.slice(1, -1).every((c) => c.startsWith('send-keys -t %0 -l -- ') && !c.includes('\ufffd')))

    assert.equal(buildControlSendNamedKeyCommand('%0', 'C-c'), 'send-keys -t %0 C-c')
    assert.throws(() => buildControlSendNamedKeyCommand('%0', 'Enter; kill-server'), isHelmxErr('validation_error', 400))
  })

  it('parses tmux versions & probe outputs across modern, legacy 3.0, old 2.9, missing, and probe argv sanitization', () => {
    assert.deepEqual(parseTmuxVersion('tmux 3.5a'), { major: 3, minor: 5, raw: 'tmux 3.5a' })
    assert.deepEqual(parseTmuxVersion('tmux next-3.6'), { major: 3, minor: 6, raw: 'tmux next-3.6' })

    const modern = parseProbeOutput('TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=1\nCAP_PAUSE_AFTER=1\nCAP_SEND_KEYS_HEX=1\nBIN:agy=1\nBIN:claude=0\nBIN:codex=0\n', 'linux', 1000)
    assert.deepEqual(
      [modern.supported, modern.backend, modern.status, modern.available, modern.version, modern.supportsExtendedKeys, modern.supportsAllowPassthrough, modern.supportsSubscription, modern.supportsPauseAfter, modern.supportsSendKeysHexUtf8],
      [true, 'tmux', 'ready', true, 'tmux 3.5a', true, true, true, true, true],
    )
    assert.deepEqual(modern.installedBinaries, { agy: true, claude: false, codex: false })

    const legacy30 = parseProbeOutput('TMUX_FOUND=1\nTMUX_VERSION=tmux 3.0a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n', 'linux', 1000)
    assert.deepEqual([legacy30.status, legacy30.available, legacy30.supportsControlMode, legacy30.supportsSubscription, legacy30.supportsPauseAfter, legacy30.supportsSendKeysHexUtf8], ['ready', true, true, false, false, false])

    const tooOld = parseProbeOutput('TMUX_FOUND=1\nTMUX_VERSION=tmux 2.9a\n', 'linux', 1000)
    assert.deepEqual([tooOld.status, tooOld.available, tooOld.version, tooOld.errorCode], ['incompatible', false, 'tmux 2.9a', 'terminal_tmux_unavailable'])

    const missing = parseProbeOutput('TMUX_FOUND=0\nBIN:claude=1\n', 'darwin', 1000)
    assert.deepEqual([missing.status, missing.available, missing.errorCode, missing.installedBinaries['claude']], ['missing', false, 'terminal_tmux_unavailable', true])

    const probeCmd = buildProbeCommandArgs(['agy', 'claude', 'bad;rm -rf /', 'codex'])
    assert.equal(probeCmd.command, '/bin/sh')
    assert.deepEqual(probeCmd.args.slice(2), ['--', 'agy', 'claude', 'codex'])
  })
})

// ===========================================================================
// 4. Ring Buffer (200 lines / 128 KiB ANSI-stripped)
// ===========================================================================

describe('builtin:terminal ring-buffer', () => {
  it('strips ANSI/CR spinners, enforces line & byte caps, separates open cursor line, and swallows chunk-split OSC 52 / DCS', () => {
    assert.equal(stripAnsiAndControl('\x1b[31mError\x1b[0m\x1b]0;title\x07 ok'), 'Error ok')
    const buf = new TerminalRingBuffer(200, 128 * 1024)
    buf.append('\x1b[36mLoading 10%\rLoading 50%\rDone!\x1b[0m\n')
    assert.deepEqual(buf.getLines(), ['Done!'])
    for (let i = 1; i <= 250; i += 1) buf.append(`line-${i}\n`)
    assert.deepEqual([buf.getText().lines, buf.getText().truncated, buf.getLines()[0], buf.getLines()[199]], [200, true, 'line-51', 'line-250'])

    const bounded = new TerminalRingBuffer(200, 512)
    for (let i = 0; i < 40; i += 1) bounded.append(`${'x'.repeat(50)}-${i}\n`)
    assert.ok(bounded.byteLength <= 512 && bounded.getText().truncated)

    const cur = new TerminalRingBuffer()
    assert.deepEqual(cur.getCompletedLines(), [])
    cur.append('step one\n\nDONE SECRET_TOKEN_12')
    assert.deepEqual(cur.getLines(), ['step one', '', 'DONE SECRET_TOKEN_12'])
    assert.deepEqual(cur.getCompletedLines(), ['step one', ''])
    assert.equal(cur.getCompletedText(5).content, 'step one\n')
    cur.append('345\n')
    assert.deepEqual(cur.getCompletedLines(2), ['', 'DONE SECRET_TOKEN_12345'])
    assert.equal(cur.getCompletedText().truncated, false)

    // Multi-KiB chunk-split OSC 52 + tmux DCS passthrough + interrupted OSC
    const oscBuf = new TerminalRingBuffer()
    const big = Buffer.alloc(6_000, 'x').toString('base64')
    const osc52 = `\x1b]52;c;${big}\x07`
    assert.deepEqual(oscBuf.append(`> /copy\n${osc52.slice(0, 4096)}`), ['> /copy'])
    assert.deepEqual(oscBuf.append(osc52.slice(4096, 6500)), [])
    assert.deepEqual(oscBuf.append(`${osc52.slice(6500)}Copied last response to clipboard.\n`), ['Copied last response to clipboard.'])
    assert.deepEqual(oscBuf.getCompletedLines(), ['> /copy', 'Copied last response to clipboard.'])

    const tmuxBel = `\x1bPtmux;\x1b\x1b]52;c;${big}\x07\x1b\\`
    const tmuxSt = `\x1bPtmux;\x1b\x1b]52;c;${big}\x1b\x1b\\\x1b\\`
    assert.deepEqual(oscBuf.append(tmuxBel.slice(0, 10)), [])
    assert.deepEqual(oscBuf.append(`${tmuxBel.slice(10)}after-bel\n`), ['after-bel'])
    assert.deepEqual(oscBuf.append(tmuxSt.slice(0, 3000)), [])
    assert.deepEqual(oscBuf.append(`${tmuxSt.slice(3000)}after-st\n`), ['after-st'])
    assert.deepEqual(oscBuf.append('\x1b]unclosed-title\x1b[32m\x1b(BVisible line\x1b[0m\n'), ['Visible line'])
    assert.deepEqual(oscBuf.getCompletedLines(3), ['after-bel', 'after-st', 'Visible line'])
  })
})

// ===========================================================================
// 5. Three-Axis State Machine & Summary Projector
// ===========================================================================

describe('builtin:terminal 3-axis state machine & summary projector', () => {
  it('parses hook @helmx_state and OscBellParser (OSC 9/777/99/9;4, BEL, >2KiB OSC 52, DCS/APC, CAN/SUB recovery)', () => {
    const parsed = parseHookStatePayload(`needs_attention:\x1b[33mApprove\x07\u0085 change\n\t ${'z'.repeat(200)}`)
    assert.ok(parsed !== undefined && parsed.kind === 'needs_attention' && parsed.summary?.length === 160)
    assert.equal(/[\x1b\x07\u0085]/.test(parsed.summary!), false)
    assert.equal(parseHookStatePayload('privileged_exec:evil'), undefined)
    assert.equal(parseHookStatePayload(''), undefined)
    assert.equal(sanitizeSignalSummary('   \x00\x07  '), undefined)

    const p = new OscBellParser()
    assert.deepEqual(p.feed('\x1b]9;Waiting '), [])
    assert.deepEqual(p.feed('for approval\x07'), [{ protocol: 'osc9', summary: 'Waiting for approval' }])
    assert.deepEqual(p.feed('\x1b]777;notify;Agent;Need confirmation\x1b\\'), [{ protocol: 'osc777', summary: 'Agent: Need confirmation' }])
    assert.deepEqual(p.feed('\x1b]99;i=1:d=0;Check diff\x07'), [{ protocol: 'osc99', summary: 'Check diff' }])
    assert.deepEqual(p.feed('plain alert\x07'), [{ protocol: 'bel' }])

    const big = Buffer.alloc(6_000, 'A').toString('base64')
    const osc52 = `\x1b]52;c;${big}\x07`
    for (const seq of [osc52, osc52.slice(0, 4096), osc52.slice(4096), `\x1b]9;${'z'.repeat(3_000)}\x07`, `\x1bPtmux;\x1b\x1b]52;c;${big}\x07\x1b\\`, `\x1bPtmux;\x1b\x1b]52;c;${big}\x1b\x1b\\\x1b\\`, '\x1b_Ga=T,f=100;payload\x07rest\x1b\\']) {
      assert.deepEqual(p.feed(seq), [])
    }
    assert.deepEqual(p.feed('\x1bPtmux;\x1b\x1b]9;Need approval\x1b\x1b\\\x1b\\'), [{ protocol: 'osc9', summary: 'Need approval' }])
    assert.deepEqual(p.feed('\x1b]unclosed-by-csi\x1b[31mRed\x07'), [{ protocol: 'bel' }])
    assert.deepEqual(p.feed('\x1b]broken\x1b]9;Recovered\x07'), [{ protocol: 'osc9', summary: 'Recovered' }])
    assert.deepEqual(p.feed('\x1b]aborted-can\x18\x1b]9;After CAN\x9c'), [{ protocol: 'osc9', summary: 'After CAN' }])
    assert.deepEqual(p.feed('\x1b]aborted-sub\x1a\x9d9;C1 OSC\x9c'), [{ protocol: 'osc9', summary: 'C1 OSC' }])
    assert.deepEqual(p.feed('\x1b]9;4;3\x07'), [{ protocol: 'osc9_4', progressState: 3 }])
    assert.deepEqual(p.feed('\x1b]9;4;1;45\x1b\\'), [{ protocol: 'osc9_4', progressState: 1, progressPercent: 45, summary: 'Working (45%)' }])
    assert.deepEqual(p.feed('\x1b]9;4;2\x07'), [{ protocol: 'osc9_4', progressState: 2, summary: 'Error' }])
    assert.deepEqual(p.feed('\x1b]9;4;0\x07'), [{ protocol: 'osc9_4', progressState: 0 }])
    assert.deepEqual(p.feed('\x1b]9;4;4\x07'), [{ protocol: 'osc9_4', progressState: 4 }])
  })

  it('enforces state machine invariants: OSC 52/BEL echo suppression, no raw-%output working, PendingIdle 3-capture, focus/hook precedence, OSC 9;4 TTL, bgWork handoff, clearUnreadAttention, lastActivityAt', ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const advance = (ms: number) => vi.advanceTimersByTime(ms)
    // 1. /copy OSC 52 + BEL echo suppression vs real BEL/OSC9
    vi.setSystemTime(20_000)
    const sm1 = new TerminalStateMachine({ presetId: 'agy', presetCommand: 'agy', statusStrategy: 'agent-heuristic', debounceMs: 0, pendingIdleMs: 0, belEchoSuppressMs: 400 })
    sm1.setProcessState('running')
    sm1.setFocusedClients(1)
    sm1.onScreenCapture(['> ', '? for shortcuts'])
    assert.equal(sm1.snapshot.agentSignal.kind, 'idle_hint')
    sm1.onUserInput({ submitted: true })
    sm1.onOutputBytes(enc.encode(`> /copy\r\n\x1b]52;c;${Buffer.alloc(4_000, 'R').toString('base64')}\x07Copied.\r\n`))
    assert.notEqual(sm1.snapshot.agentSignal.kind, 'needs_attention')
    const bellAfterInput = (submitted: boolean, delay: number) => {
      sm1.onUserInput({ submitted })
      advance(delay)
      sm1.onOutputBytes(enc.encode('\x07'))
      return sm1.snapshot.agentSignal
    }
    assert.notEqual(bellAfterInput(false, 50).kind, 'needs_attention')
    sm1.onOutputBytes(enc.encode('\x1b]9;Approval required\x07'))
    assert.partialDeepStrictEqual(sm1.snapshot.agentSignal, { kind: 'needs_attention', summary: 'Approval required' })
    assert.partialDeepStrictEqual(bellAfterInput(false, 500), { kind: 'needs_attention', source: 'osc_bell' })
    sm1.onScreenCapture(['⠋ Working...', 'esc to interrupt'])
    assert.equal(bellAfterInput(false, 20).kind, 'needs_attention')
    sm1.onScreenCapture(['> ', '? for shortcuts'])
    assert.equal(bellAfterInput(true, 20).kind, 'needs_attention')
    sm1.dispose()

    // 2. Arbitrary %output never flips working, send grace, 3-capture PendingIdle, focus/unreadAttention, hook precedence, buried-tail boundary
    vi.setSystemTime(10_000)
    let discreteEvents = 0
    const sm2 = new TerminalStateMachine({
      presetId: 'agy', presetCommand: 'agy', statusStrategy: 'agent-heuristic',
      debounceMs: 200, pendingIdleMs: 1_200, sendGraceMs: 1_500,
      onChange: (_snapshot, discrete) => { if (discrete) discreteEvents += 1 },
    })
    sm2.setProcessState('running')
    const banner = enc.encode('Antigravity CLI 1.5.25\n> Accept-edits mode\n')
    sm2.onOutputBytes(banner)
    advance(2_000)
    assert.notEqual(sm2.snapshot.agentSignal.kind, 'working')

    sm2.onScreenCapture(['Antigravity CLI 1.5.25', '> Accept-edits mode', '? for shortcuts   accept-edits'])
    advance(250)
    assert.deepEqual([sm2.snapshot.agentSignal.kind, sm2.snapshot.unreadAttention], ['idle_hint', false])

    sm2.onUserInput({ submitted: true })
    assert.equal(sm2.isInSendGrace(), true)
    advance(500)
    assert.equal(sm2.isInSendGrace(), true)
    sm2.onScreenCapture(['⠋ Thinking through changes...', 'esc to interrupt'])
    advance(250)
    assert.deepEqual([sm2.snapshot.agentSignal.kind, sm2.isInSendGrace()], ['working', false])

    sm2.onScreenCapture(['> Ready for next prompt'])
    assert.equal(sm2.isPendingIdleActive(), true)
    advance(1_500)
    assert.equal(sm2.snapshot.agentSignal.kind, 'working')
    sm2.onScreenCapture(['⠙ Running tests...'])
    assert.deepEqual([sm2.isPendingIdleActive(), sm2.snapshot.agentSignal.kind], [false, 'working'])

    sm2.onScreenCapture(['> Done', '? for shortcuts'])
    sm2.flushPendingTransition()
    assert.equal(sm2.snapshot.agentSignal.kind, 'working')
    advance(250); sm2.onScreenCapture(['> Done', '? for shortcuts'])
    assert.equal(sm2.snapshot.agentSignal.kind, 'working')
    advance(250); sm2.onScreenCapture(['> Done', '? for shortcuts'])
    assert.deepEqual([sm2.isPendingIdleActive(), sm2.snapshot.agentSignal.kind, sm2.snapshot.unreadAttention], [false, 'idle_hint', true])

    sm2.setFocusedClients(0)
    sm2.onScreenCapture(['Requesting permission for: bash(rm -rf dist)', 'Do you want to proceed?', 'Tab amend · Edit command'])
    advance(250)
    assert.deepEqual([sm2.snapshot.agentSignal.kind, sm2.snapshot.agentSignal.source, sm2.snapshot.unreadAttention], ['needs_attention', 'output_heuristic', true])
    const evBeforeClear = discreteEvents
    assert.equal(sm2.clearUnreadAttention(), true)
    assert.equal(sm2.clearUnreadAttention(), false)
    assert.ok(discreteEvents > evBeforeClear && sm2.snapshot.unreadAttention === false)
    assert.equal(sm2.snapshot.agentSignal.kind, 'needs_attention')

    sm2.setFocusedClients(1)
    assert.equal(sm2.snapshot.agentSignal.kind, 'needs_attention')
    sm2.onUserInput({ submitted: true })
    assert.notEqual(sm2.snapshot.agentSignal.kind, 'needs_attention')

    sm2.onTmuxMetadata({ hookStateRaw: 'needs_attention:Approve deploy?' })
    advance(250)
    assert.deepEqual([sm2.snapshot.agentSignal.kind, sm2.snapshot.agentSignal.source, sm2.snapshot.agentSignal.confidence, sm2.snapshot.agentSignal.summary], ['needs_attention', 'hook', 'high', 'Approve deploy?'])
    sm2.onScreenCapture(['> Idle prompt'])
    advance(2_000)
    assert.equal(sm2.snapshot.agentSignal.kind, 'needs_attention')
    assert.equal(matchBlockedTailHeuristic(['Do you want to proceed? [y/N]', ...Array.from({ length: 10 }, (_, i) => `log ${i}`)]), undefined)
    sm2.dispose()

    // 3. OSC 9;4 progress hold, approval preemption, 9;4;0 clear, TTL expiry, error/paused
    vi.setSystemTime(40_000)
    const sm3 = new TerminalStateMachine({ presetId: 'qwen', presetCommand: 'qwen', statusStrategy: 'agent-heuristic', blockedPatterns: ['Waiting for user confirmation'], debounceMs: 0, pendingIdleMs: 0, oscProgressTtlMs: 5_000 })
    sm3.setProcessState('running')
    sm3.onTmuxMetadata({ foregroundCommand: 'qwen', paneTitle: 'qwen', paneDead: false })
    const progress = (state: string) => sm3.onOutputBytes(Buffer.from(`\x1b]9;4;${state}\x07`))
    for (const [step, kind, active, summary] of [
      [() => progress('3'), 'working', true],
      [() => sm3.onScreenCapture(['> ']), 'working', true],
      [() => sm3.onScreenCapture(['Waiting for user confirmation...']), 'needs_attention', false],
      [() => progress('1;60'), 'working', true, 'Working (60%)'],
      [() => progress('0'), 'idle_hint', false],
      [() => progress('3'), 'working', true],
      [() => advance(5_000), 'idle_hint', false],
      [() => progress('4'), 'idle_hint', false],
      [() => progress('2'), 'needs_attention', false],
    ] as const) {
      step()
      assert.deepEqual([sm3.snapshot.agentSignal.kind, sm3.isOscProgressActive()], [kind, active])
      if (summary) assert.equal(sm3.snapshot.agentSignal.summary, summary)
    }
    sm3.dispose()

    // 4. Fast-enter working, bgWorkActive + handoff window, idleVerificationPending, stale unread clear
    let now4 = 10_000
    const sm4 = new TerminalStateMachine({ presetId: 'agy', statusStrategy: 'agent-heuristic', debounceMs: 400, pendingIdleMs: 1_200, now: () => now4 })
    const captureAfter = (delay: number, line: string, count = 1) => {
      for (let i = 0; i < count; i++) {
        now4 += delay
        sm4.onScreenCapture([line])
      }
    }
    sm4.setProcessState('running'); sm4.setFocusedClients(0)
    sm4.onScreenCapture(['⠋ Thinking...'])
    assert.deepEqual([sm4.snapshot.agentSignal.kind, sm4.snapshot.unreadAttention], ['working', false])
    sm4.setBackgroundWorkActive(true)
    captureAfter(300, '> Ready prompt', 3)
    assert.deepEqual([sm4.snapshot.agentSignal.kind, sm4.isPendingIdleActive()], ['working', false])
    sm4.setBackgroundWorkActive(false)
    assert.equal(sm4.isPendingIdleActive(), true)
    captureAfter(250, '> Ready prompt', 2)
    assert.equal(sm4.snapshot.agentSignal.kind, 'working')
    captureAfter(250, '⠙ Summarizing results...')
    assert.deepEqual([sm4.isPendingIdleActive(), sm4.snapshot.agentSignal.kind], [false, 'working'])
    sm4.setIdleVerificationPending(true)
    captureAfter(250, '> Done', 3)
    assert.equal(sm4.snapshot.agentSignal.kind, 'working')
    sm4.setIdleVerificationPending(false)
    assert.deepEqual([sm4.snapshot.agentSignal.kind, sm4.snapshot.unreadAttention], ['idle_hint', true])
    captureAfter(100, '⠹ Starting next task...')
    assert.deepEqual([sm4.snapshot.agentSignal.kind, sm4.snapshot.unreadAttention], ['working', false])
    sm4.dispose()

    // 5. lastActivityAt ignores idle hydration/PTY redraws and advances only on real transitions/input/exit
    vi.setSystemTime(100_000)
    const sm5 = new TerminalStateMachine({ presetId: 'agy', presetCommand: 'agy', statusStrategy: 'agent-heuristic', debounceMs: 0, pendingIdleMs: 0, sendGraceMs: 0 })
    sm5.setProcessState('running')
    sm5.onTmuxMetadata({ foregroundCommand: 'agy', paneTitle: 'Agy' })
    sm5.onScreenCapture(['> Ready for prompt'])
    sm5.onOutputBytes(enc.encode('\x1b[?25l\x1b[?25h'))
    assert.equal(sm5.snapshot.lastActivityAt, undefined)
    advance(5_000); sm5.onScreenCapture(['Thinking… (esc to interrupt)']); assert.equal(sm5.snapshot.lastActivityAt, 105_000)
    advance(2_000); sm5.onOutputBytes(enc.encode('stream chunk')); assert.equal(sm5.snapshot.lastActivityAt, 105_000)
    advance(3_000); sm5.onScreenCapture(['Done.\n> ']); assert.equal(sm5.snapshot.lastActivityAt, 110_000)
    advance(4_000); sm5.onTmuxMetadata({ foregroundCommand: 'zsh', paneTitle: 'zsh' }); assert.equal(sm5.snapshot.lastActivityAt, 114_000)
    advance(6_000); sm5.onUserInput({ submitted: true }); assert.equal(sm5.snapshot.lastActivityAt, 120_000)
    advance(5_000); sm5.setProcessState('exited', { exitCode: 0 }); assert.equal(sm5.snapshot.lastActivityAt, 125_000)
    sm5.dispose()
  })

  it('keeps hook and OSC precedence across metadata refresh, debounce and process exit', () => {
    const events: string[] = []
    const sm = new TerminalStateMachine({ presetId: 'codex', debounceMs: 500, now: () => 123,
      onChange: (s, discrete) => events.push(`${s.processState}/${s.agentSignal.kind}/${discrete}`),
    })
    try {
      sm.onTmuxMetadata({ paneDead: false, paneTitle: '⠋ Thinking', hookStateRaw: 'needs_attention:Confirm' })
      sm.onOutputBytes(enc.encode('\x1b]9;4;1;25\x07'))
      sm.onTmuxMetadata({ paneTitle: 'Task', hookStateRaw: 'invalid' })
      sm.onScreenCapture(['• Working (esc to interrupt)'])
      sm.flushPendingTransition()
      assert.deepEqual(events, ['running/unknown/true', 'running/unknown/false', 'running/needs_attention/true'])
      assert.equal(sm.snapshot.agentSignal.source, 'hook')
      assert.equal(sm.isOscProgressActive(), false)

      sm.onTmuxMetadata({ hookStateRaw: '' })
      sm.onOutputBytes(enc.encode('\x07'))
      sm.onTmuxMetadata({ paneTitle: '⠙ Thinking' })
      sm.flushPendingTransition()
      assert.equal(sm.snapshot.agentSignal.source, 'osc_bell')
      sm.onTmuxMetadata({ paneTitle: '⠙ Thinking' })
      sm.onTmuxMetadata({ paneTitle: 'Done' })
      sm.onScreenCapture(['> Ready'])
      assert.ok(sm.isPendingIdleActive())
      sm.onTmuxMetadata({ paneDead: true, exitCode: 7, hookStateRaw: 'working' })
      sm.onTmuxMetadata({ paneDead: false, paneTitle: 'Task' })
      sm.flushPendingTransition()
      assert.equal(sm.isPendingIdleActive(), false)
      assert.deepEqual(events.slice(-4), ['running/working/true', 'running/working/false', 'exited/unknown/true', 'exited/unknown/false'])
      assert.equal(sm.snapshot.exitCode, 7)
    } finally { sm.dispose() }
  })

  it('classifies agy/claude/codex/generic screens (incl. swarm dock, mobile narrow, chat-history isolation, hot policy) and shells/ps trees', () => {
    // 1. agy spinners, tall screen, swarm dock & mobile narrow vs settled & chat-history isolation
    const HR = '─'.repeat(50)
    const screenCases: Array<[Parameters<typeof classifyAgentScreen>[0], Parameters<typeof classifyAgentScreen>[1], string]> = [
      ['agy', { screenLines: ['Antigravity CLI', '> Accept-edits mode', '? for shortcuts'] }, 'idle_hint'],
      ['agy', { screenLines: ['Running tool output line', 'esc to interrupt'] }, 'working'],
      ['agy', { screenLines: ['⠋ 正在分析依赖关系...'] }, 'working'],
      ['agy', { screenLines: ['⠹ read_file packages/plugins/src/terminal/actor.ts'] }, 'working'],
      ['agy', { screenLines: ['⠙ Thinking through refactor...', ...Array.from({ length: 28 }, (_, i) => `diff ${i}`)] }, 'working'],
      ['agy', { screenLines: ['status · 2 tasks running'] }, 'working'],
      ['agy', { screenLines: ['Requesting permission for: shell', 'Tab amend · Edit command'] }, 'needs_attention'],
      ['agy', { screenLines: [HR, '>', HR, '  ● Swarm(SP-1)  22 posts · alt+s board', '  ● Agent(worker: Swarm Worker (vitest-core))  Running command · 46m31s', HR, '? for shortcuts  accept-edits · 1 subagent(s)'] }, 'working'],
      ['agy', { screenLines: [HR, '>', HR, '  ● Swarm(SP-1)  all workers waiting · alt+s board', HR, '? for shortcuts  accept-edits · high'] }, 'idle_hint'],
      ['agy', { screenLines: [HR, '>', HR, '  ● coordinator: @s… · alt+s board', '  ● Agent(worker: Swarm Worker (plugins-6d-rest...', '  ↓ 2 more', HR, '? for shortcuts'] }, 'working'],
      ['agy', { screenLines: [HR, '> check status of', '  remaining workers', HR, '  ● Swarm(SP-6)  alt+s board', '  ● Agent(worker: Swarm Worker (monitor)) · 4...', HR, '  /swarm Open', '? for shortcuts'] }, 'working'],
      ['agy', { screenLines: [HR, '>', HR, '  ● Swarm(SP-5 U…)  alt+s board', HR, '? for shortcuts'] }, 'idle_hint'],
      ['agy', { screenLines: ['  Example live dock output:', '    ● Agent(worker: Swarm Worker (plugins-6d-rest...', '  only inside markdown', HR, '>', HR, '? for shortcuts'] }, 'idle_hint'],
      ['claude', { screenLines: ['❯ '], paneTitle: '⠋ Editing actor.ts' }, 'working'],
      ['claude', { screenLines: ['* Waiting for 2 background agents to finish'] }, 'working'],
      ['claude', { screenLines: ['Enter to confirm · Esc to cancel'] }, 'needs_attention'],
      ['claude', { screenLines: ['❯ '], paneTitle: '✳ Claude Code' }, 'idle_hint'],
      ['claude', { screenLines: ['Running tests...', 'Allow this tool? (y/n)'], extraBlockedPatterns: ['Allow this tool?'], extraWorkingPatterns: ['Running tests'] }, 'needs_attention'],
      ['codex', { screenLines: ['› '], paneTitle: 'Action Required: Approve command' }, 'needs_attention'],
      ['codex', { screenLines: ['Allow command? rm -rf build', 'Press Enter to confirm or Esc to cancel'] }, 'needs_attention'],
      ['codex', { screenLines: ['• Working (4s · esc to interrupt)'] }, 'working'],
      ['codex', { screenLines: ['› '], paneTitle: '⠹ Working' }, 'working'],
      ['codex', { screenLines: ['› '], paneTitle: 'Codex' }, 'idle_hint'],
      ['codex', { screenLines: ['Compiling workspace', 'CustomSpinnerBusy'], extraWorkingPatterns: ['CustomSpinnerBusy'] }, 'working'],
    ]
    for (const [kind, input, exp] of screenCases) assert.equal(classifyAgentScreen(kind, input).kind, exp)

    // 2. Generic custom preset validation, blocked > working precedence, title spinner, hot policy update
    assert.throws(() => validatePresetSaveInput({ id: 'opencode', name: 'OpenCode', statusStrategy: 'agent-heuristic', workingPatterns: ['>'] }), isHelmxErr('validation_error'))
    assert.deepEqual(validatePresetSaveInput({ id: 'opencode', name: 'OpenCode', command: 'opencode', statusStrategy: 'agent-heuristic', blockedPatterns: ['Permission required'], workingPatterns: ['ctrl+c to interrupt', 'esc to cancel'] }).workingPatterns, ['ctrl+c to interrupt', 'esc to cancel'])
    assert.equal(matchWorkingTailHeuristic(['> hello'], ['>']), undefined)
    assert.equal(classifyAgentScreen(null, { screenLines: ['△ Permission required: write foo.ts', 'enter confirm · esc to cancel'], extraBlockedPatterns: ['Permission required'], extraWorkingPatterns: ['esc to cancel'] }).kind, 'needs_attention')
    const genW = classifyAgentScreen(null, { screenLines: ['Generating patch...', 'ctrl+c to interrupt'], extraBlockedPatterns: ['Permission required'], extraWorkingPatterns: ['ctrl+c to interrupt'] })
    assert.deepEqual([genW.kind, genW.summary], ['working', 'ctrl+c to interrupt'])
    const titleW = classifyAgentScreen(null, { screenLines: ['>'], paneTitle: '◐ Qwen working on build' })
    assert.deepEqual([titleW.kind, titleW.source], ['working', 'tmux_meta'])

    let now = 30_000
    const smGen = new TerminalStateMachine({
      presetId: 'opencode', presetCommand: 'opencode', statusStrategy: 'agent-heuristic',
      blockedPatterns: ['Permission required'], workingPatterns: ['ctrl+c to interrupt'],
      debounceMs: 0, pendingIdleMs: 0, now: () => now,
    })
    smGen.setProcessState('running')
    smGen.onTmuxMetadata({ foregroundCommand: 'opencode', paneTitle: 'opencode', paneDead: false })
    assert.deepEqual([smGen.activeAgentKind, smGen.isHeuristicAgentActive()], [null, true])
    smGen.onScreenCapture(['Building...', 'worker(s) active'])
    assert.equal(smGen.snapshot.agentSignal.kind, 'idle_hint')
    assert.equal(smGen.updatePresetPolicy({ statusStrategy: 'agent-heuristic', blockedPatterns: ['Permission required'], workingPatterns: ['ctrl+c to interrupt', 'worker(s) active'] }), true)
    now += 100
    smGen.onScreenCapture(['Building...', 'worker(s) active'])
    assert.deepEqual([smGen.snapshot.agentSignal.kind, smGen.snapshot.agentSignal.summary], ['working', 'worker(s) active'])
    smGen.dispose()

    // 3. Shells, runtime-wrapped CLIs & ps direct-child extraction
    for (const sh of ['sh', '-zsh', '/bin/bash', 'fish', 'nu', 'nushell', 'pwsh', 'elvish']) assert.equal(isInteractiveShellCommand(sh), true, sh)
    for (const proc of ['vim', 'htop', 'pnpm', 'node', 'sleep', 'ssh', 'agy', 'claude']) assert.equal(isInteractiveShellCommand(proc), false, proc)
    for (const [cmd, exp] of [['agy', 'agy'], ['/usr/local/bin/antigravity-cli', 'agy'], ['claude-code', 'claude'], ['codex', 'codex'], ['vim', null]] as const) assert.equal(detectAgentKindFromCommand(cmd), exp)
    assert.equal(detectAgentKindFromProcessArgs('node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume'), 'claude')
    assert.equal(detectAgentKindFromProcessArgs('bun /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js'), 'codex')
    assert.equal(detectAgentKindFromProcessArgs('node /workspace/my-app/server.js'), null)
    assert.deepEqual(extractDirectChildProcessInfo('  100 1 -zsh\n  200 100 node /root/.pi/node_modules/.bin/pi --model foo\n  300 200 git status\n', 100), { processName: 'pi', detectedAgent: null })
    assert.deepEqual(extractDirectChildProcessInfo('  100 1 /bin/bash\n  210 100 node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js\n  310 210 rg x\n', 100), { processName: 'claude', detectedAgent: 'claude' })

    assert.deepEqual(extractDirectChildProcessInfo('200 100 git status\n201 200 agy\n202 100 codex\n203 100 claude', 100), { processName: 'codex', detectedAgent: 'codex' })

    // Shell mode transitions: zsh -> vim -> zsh
    const smSh = new TerminalStateMachine({ presetId: 'shell', debounceMs: 0, pendingIdleMs: 0 })
    smSh.setProcessState('running')
    smSh.onTmuxMetadata({ foregroundCommand: '-zsh', paneDead: false })
    assert.deepEqual([smSh.snapshot.agentSignal.kind, smSh.snapshot.unreadAttention], ['idle_hint', false])
    smSh.onTmuxMetadata({ foregroundCommand: 'vim', paneDead: false })
    assert.deepEqual([smSh.snapshot.agentSignal.kind, smSh.snapshot.agentSignal.summary], ['unknown', 'vim'])
    smSh.onTmuxMetadata({ foregroundCommand: 'zsh', paneDead: false })
    assert.deepEqual([smSh.snapshot.agentSignal.kind, smSh.snapshot.unreadAttention], ['idle_hint', true])
    smSh.dispose()
  })

  it('projects lightweight summary doc with discrete tones/labels and zero timestamps', () => {
    type Row = Parameters<typeof projectTerminalSummary>[0][number]
    const row = (id: string, changes: Partial<Row>): Row => ({
      id, processState: 'running', signalKind: 'unknown', unreadAttention: false, attachedClients: 0, ...changes,
    })
    const exited = (id: string, exitCode: number, unreadAttention: boolean) => row(id, { processState: 'exited', unreadAttention, exitCode })
    const blocked = row('t1', { signalKind: 'needs_attention', attachedClients: 1 })
    const working = row('t1', { signalKind: 'working' })
    const pair = [blocked, { ...working, id: 't2' }]
    const s1 = projectTerminalSummary([
      ...pair, row('t3', { signalKind: 'idle_hint' }), row('t4', { processState: 'offline' }), row('t5', { processState: 'error' }),
    ])
    assert.deepEqual([s1.attentionCount, s1.attentionTone, s1.hasWorking], [2, 'error', true])
    assert.deepEqual(Object.keys(s1).sort(), ['attentionCount', 'attentionTone', 'hasWorking', 'terminals'])
    assert.deepEqual(Object.keys(s1.terminals[0]!).sort(), ['attachedClients', 'id', 'processState', 'signalKind', 'statusLabel', 'statusTone', 'unreadAttention'])
    assert.deepEqual(s1.terminals.map((t) => t.statusTone), ['blocked', 'working', null, 'idle', 'failed'])
    assert.equal(s1.terminals[2]!.statusLabel, undefined)

    const toneCases: Array<[Parameters<typeof projectTerminalSummary>[0], number, string, boolean]> = [
      [pair, 1, 'warn', true],
      [[exited('t1', 0, true), exited('t2', 0, false), exited('t3', 1, true)], 2, 'error', false],
      [[exited('t1', 0, true), exited('t2', 1, false)], 1, 'ok', false],
      [[working], 0, 'accent', true],
      [[row('t1', { processState: 'starting' })], 0, 'accent', true],
      [[row('t1', { processState: 'offline' })], 0, 'neutral', false],
    ]
    for (const [rows, count, tone, working] of toneCases) {
      const proj = projectTerminalSummary(rows)
      assert.deepEqual([proj.attentionCount, proj.attentionTone, proj.hasWorking], [count, tone, working])
    }
    assert.equal(areTerminalSummariesEqual(s1, structuredClone(s1)), true)
    assert.equal(areTerminalSummariesEqual(s1, projectTerminalSummary([])), false)

    const titledA = projectTerminalSummary([{ ...working, title: '  claude-main  ', subtitle: '  gpu-1  ' }])
    assert.deepEqual([titledA.terminals[0]!.title, titledA.terminals[0]!.subtitle], ['claude-main', 'gpu-1'])
    assert.equal(areTerminalSummariesEqual(titledA, projectTerminalSummary([{ ...working, title: 'claude-renamed', subtitle: 'gpu-1' }])), false)
    assert.equal(areTerminalSummariesEqual(titledA, projectTerminalSummary([{ ...working, title: 'claude-main', subtitle: 'Allow?' }])), false)
  })
})

// ===========================================================================
// 6. Presets, Security Validation, Preferences & Profile.restrictToCwd
// ===========================================================================

describe('builtin:terminal presets, security validation & restrictToCwd', () => {
  it('merges built-in presets, keeps launch private, resets overrides, prunes launch, and rejects reserved/NUL inputs', () => {
    const defaults = mergePresets({ items: [] })
    assert.deepEqual(defaults.map((p) => p.id), ['shell', 'agy', 'claude', 'codex'])
    assert.equal(defaults.find((p) => p.id === 'agy')?.probeBinary, 'agy')

    const saved = savePresetInDoc({ items: [] }, { id: 'htop-view', name: 'System Monitor', command: 'htop', args: ['-d', '10'], env: { TERM_MODE: 'color' }, probeBinary: 'htop' })
    assert.equal(saved.saved.builtin, false)
    assert.deepEqual(saved.nextLaunch['htop-view'], { command: 'htop', args: ['-d', '10'], env: { TERM_MODE: 'color' } })
    for (const pub of [saved.saved, ...saved.nextDoc.items]) assert.equal('command' in pub || 'args' in pub || 'env' in pub, false)
    assert.equal(JSON.stringify(saved.nextDoc).includes('TERM_MODE'), false)

    const over = savePresetInDoc(saved.nextDoc, { id: 'agy', name: 'Agy Custom', args: ['--fast'], probeBinary: 'agy' }, saved.nextLaunch)
    assert.deepEqual([over.nextLaunch['agy']?.command, over.nextLaunch['agy']?.args], ['agy', ['--fast']])
    const merged = mergePresets(over.nextDoc, over.nextLaunch)
    assert.deepEqual([merged.find((p) => p.id === 'agy')?.name, merged.find((p) => p.id === 'htop-view')?.command, merged.find((p) => p.id === 'htop-view')?.env], ['Agy Custom', 'htop', { TERM_MODE: 'color' }])
    assert.equal(mergePresets(over.nextDoc).find((p) => p.id === 'htop-view')?.command, undefined)

    const reset = deletePresetFromDoc(over.nextDoc, 'agy', over.nextLaunch)
    assert.deepEqual([reset.deleted, reset.resetToBuiltin, reset.nextLaunch['agy'], mergePresets(reset.nextDoc).find((p) => p.id === 'agy')?.name], [true, true, undefined, 'Agy'])

    const pruned = pruneSessionLaunch({ sessions: { a: { command: 'sh' }, b: { command: 'vim' } }, presets: { c: { command: 'agy' } } }, new Set(['b']))
    assert.deepEqual(pruned, { sessions: { b: { command: 'vim' } }, presets: { c: { command: 'agy' } } })

    assert.throws(() => validateCommandAndArgs('sh\0evil', undefined), /NUL/)
    assert.throws(() => validateCommandAndArgs('agy', ['ok', 'bad\0arg']), /NUL/)
    assert.throws(() => validateEnvMap({ '1INVALID': 'x' }), /Invalid environment variable/)
    assert.throws(() => validateEnvMap({ GOOD_KEY: 'val\0nul' }), /NUL/)
    for (const reserved of RESERVED_ENV_KEYS) assert.throws(() => validateEnvMap({ [reserved]: 'hacked' }), isHelmxErr('validation_error', 400), reserved)
  })

  it('enforces Profile.restrictToCwd across create and target-scoped actions', async () => {
    const scope = {
      restricted: true, conversationNodeId: 'node-a', conversationCwd: '/workspace/proj',
      canonicalizePath: async (_nid: string, p: string) => (p === '/workspace/proj/escape-link' ? '/etc' : p),
    }
    await assertCreateAllowedByScope({ scope, nodeId: 'node-a', cwd: '/workspace/proj', presets: BUILTIN_TERMINAL_PRESETS })
    await assertCreateAllowedByScope({ scope, nodeId: 'node-a', cwd: '/workspace/proj/packages/app', commandOverride: 'agy', presets: BUILTIN_TERMINAL_PRESETS })

    for (const bad of [
      { nodeId: 'node-b', cwd: '/workspace/proj' }, { nodeId: 'node-a', cwd: '/workspace/proj/../secret' },
      { nodeId: 'node-a', cwd: '/workspace/proj-evil' }, { nodeId: 'node-a', cwd: '~/projects' },
      { nodeId: 'node-a', cwd: '/workspace/proj/escape-link' }, { nodeId: 'node-a', cwd: '/workspace/proj', commandOverride: '/bin/evil-shell' },
    ]) await assert.rejects(assertCreateAllowedByScope({ scope, ...bad, presets: BUILTIN_TERMINAL_PRESETS }), isHelmxErr('path_outside_workspace', 403))

    const inside = { id: 't-in', nodeId: 'node-a', cwd: '/workspace/proj/sub' }
    const outside = { id: 't-out', nodeId: 'node-a', cwd: '/workspace/other' }
    const otherNode = { id: 't-node', nodeId: 'node-b', cwd: '/workspace/proj' }
    assertTerminalAccessAllowedByScope(scope, inside)
    for (const d of [outside, otherNode]) assert.throws(() => assertTerminalAccessAllowedByScope(scope, d), isHelmxErr('path_outside_workspace', 403))
    assert.deepEqual(filterTerminalsByScope(scope, [inside, outside, otherNode]).map((t) => t.id), ['t-in'])
  })

  it('validates & persists shortcut/mobile toolbar preferences (full, incremental upsert/remove, processes/target, bounds)', () => {
    const defaults = normalizePreferencesDoc(undefined)
    assert.deepEqual([defaults.keybindings.length, defaults.mobileToolbarIds, defaults.updatedAt], [6, [...DEFAULT_MOBILE_TOOLBAR_IDS], 0])

    const saved = applyPreferencesSave(defaults, {
      keybindings: [{ id: 'kb-git-status', label: 'Git Status', icon: 'terminal', steps: [{ kind: 'text', value: 'git status' }, { kind: 'delay', value: '', delayMs: 40 }, { kind: 'key', value: 'Enter' }], showInDesktop: true }],
      mobileToolbarIds: ['esc', 'ctrl', 'alt', 'shift', 'kb:kb-git-status', 'esc'],
    }, 1_700_000_000_000)
    assert.deepEqual(saved.keybindings[0]?.steps[1], { kind: 'delay', value: '40', delayMs: 40 })
    assert.deepEqual(saved.mobileToolbarIds, ['esc', 'ctrl', 'alt', 'shift', 'kb:kb-git-status'])

    const upserted = applyPreferencesSave(saved, {
      upsertKeybindings: [
        { id: 'kb-pi-tree', label: '/tree', processes: ['/usr/local/bin/PI', 'agy', 'pi'], target: 'sendbox', steps: [{ kind: 'text', value: '/tree' }, { kind: 'delay', delayMs: 40 }, { kind: 'key', value: 'Enter' }], showInDesktop: true },
        { id: 'kb-git-status', label: 'Git Status Short', icon: 'terminal', steps: [{ kind: 'text', value: 'git status -sb' }], showInDesktop: true },
      ],
    }, 1_700_000_001_000)
    assert.deepEqual(upserted.keybindings.map((kb) => kb.id), ['kb-git-status', 'kb-pi-tree'])
    assert.deepEqual([upserted.keybindings[0]?.label, upserted.keybindings[1]?.processes, upserted.keybindings[1]?.target], ['Git Status Short', ['pi', 'agy'], 'sendbox'])

    const replacement = { ...upserted.keybindings[0]!, label: 'Replacement' }
    const patch = { removeKeybindingIds: [replacement.id], upsertKeybindings: [replacement] }
    const replaced = applyPreferencesSave(upserted, patch, 1_700_000_001_500)
    assert.deepEqual(replaced.keybindings, [replacement, upserted.keybindings[1]])
    assert.deepEqual(replaced.mobileToolbarIds, saved.mobileToolbarIds)

    const removed = applyPreferencesSave(upserted, { removeKeybindingIds: ['kb-git-status'] }, 1_700_000_002_000)
    assert.deepEqual([removed.keybindings.map((k) => k.id), removed.mobileToolbarIds], [['kb-pi-tree'], ['esc', 'ctrl', 'alt', 'shift']])

    assert.throws(() => applyPreferencesSave(removed, { keybindings: removed.keybindings, upsertKeybindings: [{ id: 'kb-x', label: 'X', steps: [{ kind: 'key', value: 'Enter' }] }] }, 1), isHelmxErr('validation_error', 400))
    const full = applyPreferencesSave(defaults, { keybindings: Array.from({ length: 64 }, (_, i) => ({ id: `kb-${i}`, label: `I${i}`, steps: [{ kind: 'key' as const, value: 'Enter' }] })) }, 1)
    assert.throws(() => applyPreferencesSave(full, { upsertKeybindings: [{ id: 'kb-ov', label: 'Ov', steps: [{ kind: 'key', value: 'Enter' }] }] }, 2), isHelmxErr('validation_error', 400))
    assert.throws(() => applyPreferencesSave(defaults, { keybindings: [{ id: 'kb-bt', label: 'Bad', steps: [{ kind: 'text', value: 'x' }], target: 'invalid' as unknown as 'terminal' }] }, 1), /must be 'terminal' or 'sendbox'/)

    for (const badList of [
      [{ id: 'bad id!', label: 'Oops', steps: [{ kind: 'key', value: 'Enter' }] }],
      [{ id: 'dup', label: 'A', steps: [{ kind: 'key', value: 'Enter' }] }, { id: 'dup', label: 'B', steps: [{ kind: 'key', value: 'Tab' }] }],
      [{ id: 'bad-key', label: 'Bad', steps: [{ kind: 'key', value: 'NotAllowedKey' }] }],
      [{ id: 'bad-icon', label: 'Bad Icon', icon: '🚀', steps: [{ kind: 'key', value: 'Enter' }] }],
      [{ id: 'bad-nul', label: 'NUL', steps: [{ kind: 'text', value: 'hi\0there' }] }],
    ] as Array<Parameters<typeof validateKeybindingsList>[0]>) {
      assert.throws(() => validateKeybindingsList(badList), isHelmxErr('validation_error', 400))
    }
    assert.throws(() => validateMobileToolbarIds(Array.from({ length: MAX_MOBILE_TOOLBAR_IDS + 1 }, (_, i) => `item-${i}`)), isHelmxErr('validation_error', 400))
  })
})

// ===========================================================================
// 7. Mocked Actor & Manager Engine Semantics
// ===========================================================================

describe('builtin:terminal actor & manager (mocked pipes)', () => {
  it('probes win32 x86 error, linux presets, negative/incomplete probe cache guards, and host exec stdout drain', async () => {
    const { provider } = makeFakeTmuxProvider({
      nodes: { 'win-x86': { id: 'win-x86', online: true, platform: 'win32' }, 'linux-box': { id: 'linux-box', online: true, platform: 'linux' } },
      beforeOpen: () => { throw new Error('should not open pipe') },
      onExec: (nid, cmd) => (nid === 'win-x86' && cmd === 'powershell.exe' ? { exitCode: 0, stderr: '', stdout: JSON.stringify({ arch: 'x86', binDir: 'C:\\b', dataDir: 'C:\\d', configPath: 'C:\\c', defaultShell: 'powershell.exe', candidates: [], installedBinaries: {}, resolvedBinaries: {} }) } : undefined),
      probeStdout: (nid) => (nid === 'linux-box' ? makeProbeStdout({ version: 'tmux 3.4', subscription: true, pauseAfter: true, sendKeysHex: true, bins: { agy: false, claude: true, codex: true } }) : ''),
    })
    await withManager(provider, { ownerId: '' }, async ({ manager }) => {
      const wp = await manager.probeNode({ nodeId: 'win-x86' })
      assert.deepEqual([wp.capabilities.backend, wp.capabilities.supported, wp.capabilities.status, wp.capabilities.errorCode], ['psmux', false, 'error', 'terminal_platform_unsupported'])
      await assert.rejects(manager.create({ nodeId: 'win-x86', cwd: 'C:\\repo' }), isHelmxErr('terminal_platform_unsupported', 400))
      const lp = await manager.probeNode({ nodeId: 'linux-box' })
      assert.deepEqual([lp.capabilities.backend, lp.capabilities.status, lp.presets.find((p) => p.id === 'claude')?.available, lp.presets.find((p) => p.id === 'codex')?.available, lp.presets.find((p) => p.id === 'agy')?.available], ['tmux', 'ready', true, true, false])
    })

    // Probe marker & negative cache guard
    assert.deepEqual([hasProbeOutputMarker('TMUX_FOUND=1\n'), hasProbeOutputMarker('TMUX_FOUND=0\n'), hasProbeOutputMarker(''), hasProbeOutputMarker('noise\n')], [true, true, false, false])
    const scripted: TerminalExecResult[] = [
      { stdout: '', stderr: 'command timed out after 10000ms', exitCode: null },
      { stdout: '', stderr: '', exitCode: 0 },
      { stdout: makeProbeStdout({ found: false, bins: { agy: true } }), stderr: '', exitCode: 0 },
      { stdout: makeProbeStdout({ subscription: true, pauseAfter: true, sendKeysHex: true, bins: { agy: true } }), stderr: '', exitCode: 0 },
      { stdout: makeProbeStdout({ subscription: true, pauseAfter: true, sendKeysHex: true, bins: { agy: true, codex: true } }), stderr: '', exitCode: 0 },
    ]
    let execCount = 0
    const { provider: p2 } = makeFakeTmuxProvider({ nodes: { code2: { id: 'code2', online: true, platform: 'linux' } }, beforeOpen: () => { throw new Error('unused') }, onExec: () => scripted[execCount++]! })
    await withManager(p2, { ownerId: '' }, async ({ manager }) => {
      await assert.rejects(manager.probeNode({ nodeId: 'code2' }), isHelmxErr('terminal_probe_failed', 502, 'timed out'))
      await assert.rejects(manager.probeNode({ nodeId: 'code2' }), isHelmxErr('terminal_probe_failed', 502))
      assert.equal((await manager.probeNode({ nodeId: 'code2' })).capabilities.status, 'missing')
      const ready = await manager.probeNode({ nodeId: 'code2' })
      assert.deepEqual([ready.capabilities.status, ready.presets.find((p) => p.id === 'codex')?.available, execCount], ['ready', false, 4])
      assert.equal((await manager.probeNode({ nodeId: 'code2' })).capabilities.available, true)
      assert.equal(execCount, 4)
      assert.equal((await manager.probeNode({ nodeId: 'code2', refresh: true })).presets.find((p) => p.id === 'codex')?.available, true)
      assert.equal(execCount, 5)
    })

    // createHostTerminalPipeProvider.exec drains pre-buffered stdout & propagates transport error
    let mode: 'fast' | 'timeout' = 'fast'
    const hostProv = createHostTerminalPipeProvider({
      host: {
        nodeIpc: { listNodes: () => [{ id: 'code2', online: true, platform: 'linux' }], isOnline: () => true },
        async openPipeProcess() {
          if (mode === 'timeout') throw new HelmxError('node_pipe_timeout', 'timed out', 504)
          return FakePipeHandle.completed('TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\n')
        },
        async execEnv() { throw new Error('unused') },
      },
    } as never)
    const fast = await hostProv.exec('code2', '/bin/sh', ['-c', 'echo ok'], { timeoutMs: 5_000 })
    assert.deepEqual([fast.exitCode, fast.stdout], [0, 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\n'])
    mode = 'timeout'
    await assert.rejects(hostProv.exec('code2', '/bin/sh', ['-c', 'echo ok'], { timeoutMs: 5_000 }), isHelmxErr('node_pipe_timeout', 504))
  })

  it('handles slow-client 512KiB backpressure, hydration queue overflow, same-chunk %end replay, ping/pong, and focus resize debounce', async () => {
    // 1. Backpressure + unfocused/focused resize debounce + hidden client reconnect
    const backpressure = makeFakeTmuxProvider({ paneMeta: tmuxPaneMetaLine({ cursorX: 2, cursorY: 1, width: 100, height: 30 }) })
    await backpressure.withActor({ session: { id: 'term_bp1' }, resizeDebounceMs: 40 }, async (actor, pipe) => {
      const [fast, slow] = [new FakeChannelClient(), new FakeChannelClient()]
      actor.attachClient(fast); actor.attachClient(slow)
      await waitForCondition(() => fast.ready && slow.ready)
      assert.ok(fast.jsonMessages.some((m) => m.type === 'reset' && m.cols === 100 && m.rows === 30) && /initial snapshot line/.test(fast.concatBinaryUtf8()))

      slow.mockBufferedAmount = 600 * 1024
      pipe.pushStdout('%output %0 live-for-fast-only\\012\n')
      await waitForCondition(() => fast.concatBinaryUtf8().includes('live-for-fast-only'))
      assert.equal(slow.concatBinaryUtf8().includes('live-for-fast-only'), false)
      assert.ok(slow.desynced('client_backpressure'))

      // Unfocused resize ignored; focused rapid resizes coalesce; hidden client reconnect doesn't resize until focused
      const rBefore = pipe.commands('refresh-client -C').length
      fast.emitClientMessage({ type: 'resize', cols: 60, rows: 20 })
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(pipe.commands('refresh-client -C').length, rBefore)

      fast.emitClientMessage({ type: 'focus', focused: true })
      fast.emitClientMessage({ type: 'resize', cols: 80, rows: 24 })
      fast.emitClientMessage({ type: 'resize', cols: 132, rows: 40 })
      await waitForCondition(() => pipe.writtenCommands.includes('refresh-client -C 132x40'))
      assert.deepEqual(pipe.commands('refresh-client -C'), ['refresh-client -C 132x40'])

      const hidden = await FakeChannelClient.connect((hidden) => actor.attachClient(hidden, { cols: 48, rows: 12 }))
      assert.deepEqual(pipe.commands('refresh-client -C'), ['refresh-client -C 132x40'])
      hidden.emitClientMessage({ type: 'focus', focused: true })
      await waitForCondition(() => pipe.writtenCommands.includes('refresh-client -C 48x12'))
    })

    // 2. Hydration >256KiB overflow -> desynced -> re-hydrate recovery
    const capture = barrier()
    let holdCap = true
    const hq = makeFakeTmuxProvider({
      onCommand(cmd, _s, _p, reply) {
        if (!cmd.startsWith('capture-pane')) return false
        if (holdCap) void capture.block().then(() => reply('snapshot-1'))
        else reply('snapshot-recovered')
        return true
      },
    })
    await hq.withActor({ session: { id: 'term_hq1' } }, async (hqActor, pipe) => {
      const c = new FakeChannelClient()
      hqActor.attachClient(c)
      await capture.wait()
      const chunk = 'A'.repeat(32 * 1024)
      for (let i = 0; i < 9; i += 1) pipe.pushStdout(`%output %0 ${chunk}\n`)
      await waitForCondition(() => c.desynced('hydration_queue_overflow'))
      holdCap = false
      capture.resume()
      await waitForCondition(() => c.ready && c.concatBinaryUtf8().includes('snapshot-recovered'))
    })

    // Each in-flight capture applies only to the hydration that started it.
    const captures: Array<(body: string) => void> = []
    const superseded = makeFakeTmuxProvider({
      onCommand(command, _seq, _pipe, reply) {
        if (!command.startsWith('capture-pane')) return false
        captures.push(reply)
        return true
      },
    })
    await superseded.withActor({}, async (replaying, pipe) => {
      const client = new FakeChannelClient()
      replaying.attachClient(client)
      await waitForCondition(() => captures.length === 1)
      client.emitClientMessage({ type: 'resync' })
      await waitForCondition(() => pipe.commands('display-message').length >= 3)
      captures[0]!('superseded snapshot')
      await waitForCondition(() => captures.length === 2)
      captures[1]!('current snapshot')
      await waitForCondition(() => client.ready)
      assert.equal(client.jsonMessages.filter((frame) => frame.type === 'reset').length, 1)
      assert.match(client.concatBinaryUtf8(), /current snapshot/)
      assert.doesNotMatch(client.concatBinaryUtf8(), /superseded snapshot/)
    })

    // 3. Same-chunk %output after %end is replayed; ping->pong, seq sync:true, unchanged focus skips refresh-client
    const sameChunk = makeFakeTmuxProvider({
      paneMeta: tmuxPaneMetaLine({ width: 120, height: 32, fgCmd: 'zsh', panePid: 4242 }),
      onCommand(cmd, seq, pipe) {
        if (!cmd.startsWith('capture-pane')) return false
        pipe.pushStdout(`${tmuxCmdReply(seq, 'snapshot-body')}%output %0 post-end-same-chunk\\012\n`)
        return true
      },
    })
    await withManager(sameChunk.provider, { ownerId: 'abcdef012345', resizeDebounceMs: 10 }, async ({ manager }) => {
      const term = (await manager.create({ nodeId: 'local', cwd: '/work' })).item
      const ws = await FakeChannelClient.connect((ws) => manager.attachClient(term.id, ws))
      const seqMsg = ws.jsonMessages.find((f) => f.type === 'seq')
      assert.ok(seqMsg?.type === 'seq' && seqMsg.sync === true)
      const combined = ws.concatBinaryUtf8()
      assert.ok(combined.includes('snapshot-body') && combined.includes('post-end-same-chunk'))
      ws.emitClientMessage({ type: 'ping' })
      assert.ok(ws.jsonMessages.some((f) => f.type === 'pong'))

      const pipe = sameChunk.lastPipe()!
      ws.emitClientMessage({ type: 'resize', cols: 120, rows: 32 })
      await new Promise((r) => setTimeout(r, 30))
      const before = pipe.commands('refresh-client').length
      ws.emitClientMessage({ type: 'focus', focused: false })
      ws.emitClientMessage({ type: 'focus', focused: true })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(pipe.commands('refresh-client').length, before)
      ws.emitClientMessage({ type: 'resize', cols: 140, rows: 40 })
      await waitForCondition(() => pipe.writtenCommands.some((c) => c.includes('refresh-client -C 140x40')))
    })
  })

  it('enforces create/send dedup, generation CAS, cancellable wait, nodeBusyReason, offline tombstones, and concurrent sessionsDoc safety', async () => {
    const respawn = barrier(), kill = barrier()
    const node = lifecycleNode(0, { 'respawn-pane': respawn.block, 'kill-session': kill.block })
    await withManager(node.provider, node.options, async ({ manager, sessionsDoc }) => {
      const c1 = await manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'req-create-1' })
      const dup = await manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'req-create-1' })
      assert.deepEqual([c1.deduplicated, dup.deduplicated, dup.item.id], [false, true, c1.item.id])
      assert.equal(manager.nodeBusyReason('node-1'), undefined)

      const send = (expectedGeneration: number) => manager.send({ id: c1.item.id, text: 'echo hi', enter: true, requestId: 'send-req-1', expectedGeneration })
      const s1 = await send(1)
      const pipe = node.lastPipe()!
      const cnt = pipe.commands('send-keys').length
      const sDup = await send(1)
      assert.deepEqual([s1.deduplicated, sDup.deduplicated, pipe.commands('send-keys').length], [false, true, cnt])
      await assert.rejects(manager.send({ id: c1.item.id, text: 'nope', expectedGeneration: 99 }), isHelmxErr('terminal_generation_conflict', 409))

      const ac = new AbortController()
      const wp = manager.wait({ id: c1.item.id, targets: ['needs_attention'], timeoutMs: 30_000 }, undefined, ac.signal)
      await waitForCondition(() => manager.nodeBusyReason('node-1') !== undefined)
      assert.ok(manager.inUse().some((i) => i.kind === 'terminal_wait'))
      ac.abort()
      assert.equal((await wp).status, 'cancelled')
      assert.equal(manager.nodeBusyReason('node-1'), undefined)
      await assert.rejects(manager.wait({ id: c1.item.id, timeoutMs: MAX_WAIT_TIMEOUT_MS + 1 }), isHelmxErr('validation_error'))

      const ws = new FakeChannelClient()
      manager.attachClient(c1.item.id, ws)
      ws.emitClientMessage({ type: 'data', data: 'ls\n' })
      await waitForCondition(() => manager.nodeBusyReason('node-1') !== undefined)

      // Concurrent create during slow restart & slow close must never overwrite sessionsDoc
      const t2 = await manager.create({ nodeId: 'node-1', cwd: '/work', title: 'T2' })
      const rp = manager.restart({ id: c1.item.id })
      await respawn.wait()
      const retry = send(2)
      const stale = assert.rejects(send(1), isHelmxErr('terminal_generation_conflict', 409))
      const t3 = await manager.create({ nodeId: 'node-1', cwd: '/work', title: 'T3' })
      respawn.resume()
      assert.equal((await rp).item.generation, 2)
      assert.equal((await retry).deduplicated, false)
      await stale
      assert.equal((await send(2)).deduplicated, true)
      assert.deepEqual(manager.liveTasks(), [])
      assert.deepEqual(sessionsDoc.get().items.map((s) => s.id).sort(), [c1.item.id, t2.item.id, t3.item.id].sort())

      const cp = manager.close({ id: t2.item.id })
      let t4
      try {
        await kill.wait()
        assert.equal(sessionsDoc.get().items.find(s => s.id === t2.item.id)?.desiredState, 'closing')
        assert.throws(() => manager.authorizeTerminalChannel(t2.item.id), isHelmxErr('not_found', 404))
        await assert.rejects(manager.read({ id: t2.item.id }), isHelmxErr('not_found', 404))
        t4 = await manager.create({ nodeId: 'node-1', cwd: '/work', title: 'T4' })
      } finally { kill.resume() }
      await cp
      assert.deepEqual(sessionsDoc.get().items.map((s) => s.id).sort(), [c1.item.id, t3.item.id, t4.item.id].sort())
      await manager.close({ id: t3.item.id })
      await manager.close({ id: t4.item.id })

      // Offline close tombstone -> reconcile kills & cleans on reconnect
      const beforeKills = node.count('kill-session')
      node.descriptor.online = false
      await manager.onNodeChanged('node-1', false)
      const closed = await manager.close({ id: c1.item.id })
      assert.deepEqual([closed.closed, closed.tombstoned, sessionsDoc.get().items[0]?.desiredState], [true, true, 'closing'])
      node.descriptor.online = true
      await manager.onNodeChanged('node-1', true)
      assert.equal(node.count('kill-session'), beforeKills + 1)
      assert.equal(sessionsDoc.get().items.length, 0)
    })
  })

  it('supports CLI model selection, cached/deduped agy model probing, hot presetSave workingPatterns, and runtime-wrapped ps detection', async () => {
    const parsedAgy = parseAgyModelsOutput('Fetching...\n\r⠋ Fetching...\rgemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-carbon-high\tGemini 4 Carbon (High)\ngemini-4-neon-high\tDup\nbad id\tSkip\n')
    assert.deepEqual(parsedAgy, [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' }])
    assert.deepEqual(mergePresetModelItems(parsedAgy, [{ id: 'gemini-4-neon-high', label: 'Static' }, { id: 'claude-opus-5-5-high', label: 'Claude' }]), [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', source: 'cli' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', source: 'cli' },
      { id: 'claude-opus-5-5-high', label: 'Claude', source: 'static' },
    ])
    assert.equal(validateTerminalModel('gemini-4-neon-high'), 'gemini-4-neon-high')
    assert.throws(() => validateTerminalModel('bad;rm -rf /'), isHelmxErr('validation_error', 400))
    assert.deepEqual(injectModelFlagArgs(['--model', 'old', '--verbose', '--model=other'], '--model', 'new'), ['--verbose', '--model', 'new'])

    let nowMs = 1_000_000
    let execEnvCalls = 0
    let releaseProbe: (() => void) | undefined
    let probeMode: 'ok' | 'timeout' | 'missing' = 'ok'
    let nodeOnline = true
    const { provider, executions } = makeFakeTmuxProvider({
      getNodeInfo: (id) => (id === 'local' ? { id: 'local', online: nodeOnline, platform: 'linux' } : undefined),
      paneMeta: tmuxPaneMetaLine({ width: 120, height: 32, fgCmd: 'agy', title: 'agy', panePid: 12345 }),
      probeStdout: makeProbeStdout({ subscription: false, pauseAfter: false, sendKeysHex: true, bins: { agy: true } }),
      async execEnv(req): Promise<TerminalEnvExecResult> {
        execEnvCalls += 1
        assert.deepEqual(req.command, ['agy', 'models'])
        if (releaseProbe !== undefined) await new Promise<void>((r) => { const prev = releaseProbe; releaseProbe = () => { prev?.(); r() } })
        if (probeMode === 'timeout') return { ok: false, exitCode: null, output: '', timedOut: true }
        if (probeMode === 'missing') return { ok: false, exitCode: 127, output: 'agy: command not found', timedOut: false }
        return { ok: true, exitCode: 0, timedOut: false, output: 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-4-neon-high\tGemini 4 Neon (High)\n' }
      },
    })
    await withManager(provider, { ownerId: 'aabbccddeeff', now: () => nowMs }, async ({ manager, launchDoc, sessionsDoc }) => {
      const checkModelArgs = (command: string) => {
        const { args } = executions('tmux', command)[0]!
        assert.deepEqual(args.slice(args.indexOf('--')), ['--', 'agy', '--mode', 'plan', '--model', 'gemini-4-carbon-high'])
      }
      assert.deepEqual((await manager.presetModels({ presetId: 'shell' })).supported, false)
      const cm = await manager.presetModels({ presetId: 'claude' })
      assert.ok(cm.supported && !cm.probed && cm.items.every((m) => m.source === 'static') && execEnvCalls === 0)

      releaseProbe = () => undefined
      const [p1, p2] = [manager.presetModels({ presetId: 'agy', nodeId: 'local' }), manager.presetModels({ presetId: 'agy', nodeId: 'local' })]
      await waitForCondition(() => execEnvCalls === 1)
      const rel = releaseProbe; releaseProbe = undefined; rel()
      const [m1, m2] = await Promise.all([p1, p2])
      assert.equal(execEnvCalls, 1)
      assert.ok(m1.probed && m2.probed && m1.items[0]?.id === 'gemini-4-neon-xhigh' && m1.items[0]?.source === 'cli' && m1.items.some((m) => m.source === 'static'))
      nowMs += 60_000
      assert.equal((await manager.presetModels({ presetId: 'agy', nodeId: 'local' })).probed, true)
      assert.equal(execEnvCalls, 1)
      await manager.presetSave({ id: 'agy', name: 'Custom Agy', modelFlag: '--model', models: [{ id: 'custom-static', label: 'Custom Static' }] })
      const overridden = await manager.presetModels({ presetId: 'agy', nodeId: 'local' })
      assert.deepEqual(overridden.items.filter((item) => item.source === 'static').map((item) => item.id), ['custom-static'])
      assert.deepEqual(overridden.items.filter((item) => item.source === 'cli'), m1.items.filter((item) => item.source === 'cli'))
      await manager.presetDelete({ id: 'agy' })
      assert.deepEqual(await manager.presetModels({ presetId: 'agy', nodeId: 'local' }), m1)
      assert.equal(execEnvCalls, 1)
      assert.equal((await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })).probed, true)
      assert.equal(execEnvCalls, 2)

      probeMode = 'timeout'
      assert.equal((await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })).probeReason, 'timeout')
      probeMode = 'missing'
      assert.equal((await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })).probeReason, 'command_not_found')
      nodeOnline = false
      assert.equal((await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })).probeReason, 'node_offline')
      nodeOnline = true; probeMode = 'ok'

      await assert.rejects(manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell', model: 'gemini-4-neon-high' }), isHelmxErr('validation_error', 400))
      const created = await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'agy', args: ['--model', 'old-model', '--mode', 'plan'], model: 'gemini-4-carbon-high' })
      assert.equal(created.item.model, 'gemini-4-carbon-high')
      assert.equal('args' in created.item || 'command' in created.item || 'env' in created.item, false)
      assert.deepEqual(launchDoc.get().sessions[created.item.id], { command: 'agy', args: ['--mode', 'plan', '--model', 'gemini-4-carbon-high'] })
      assert.equal(JSON.stringify(sessionsDoc.get()).includes('--model'), false)
      checkModelArgs('new-session')
      assert.equal((await manager.restart({ id: created.item.id })).item.model, 'gemini-4-carbon-high')
      checkModelArgs('respawn-pane')
    })

    // Hot presetSave + shell dynamic borrow + post-send grace + detachable ps probe
    const fgBySession = new Map<string, string>()
    const scrBySession = new Map<string, string>()
    const psOpts: Array<Parameters<TerminalPipeProvider['exec']>[3]> = []
    const probeClaude: FakeTmuxProviderOptions['onExec'] = (_nid, cmd, args, opts) => {
      if (cmd !== 'ps' || !args.includes('pid=,ppid=,args=')) return undefined
      psOpts.push(opts)
      return { exitCode: 0, stderr: '', stdout: '  4243  4242 node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js\n' }
    }
    const hot = makeFakeTmuxProvider({
      probeStdout: makeProbeStdout({ subscription: true, pauseAfter: false, sendKeysHex: true, bins: { opencode: true } }),
      paneMeta: (s) => tmuxPaneMetaLine({ width: 120, height: 32, fgCmd: fgBySession.get(s) ?? 'zsh', title: fgBySession.get(s) ?? 'zsh', panePid: 4242 }),
      captureBody: (_c, s) => scrBySession.get(s) ?? '$ ',
      onExec: probeClaude,
    })
    await withManager(hot.provider, { ownerId: 'hot01', debounceMs: 0, pendingIdleMs: 0, sendGraceMs: 0 }, async ({ manager }) => {
      await manager.presetSave({ id: 'opencode', name: 'OpenCode', command: 'opencode', probeBinary: 'opencode', statusStrategy: 'agent-heuristic', blockedPatterns: ['Permission required'], workingPatterns: ['ctrl+c to interrupt'] })
      const showScreen = async (item: TerminalSession, command: string, screen: string, expected: string) => {
        const session = item.tmuxSessionName
        fgBySession.set(session, command)
        scrBySession.set(session, screen)
        hot.pipesBySession.get(session)!.pushStdout(`%subscription-changed helmx_meta $0 @0 0 %0 : ${command}\t${command}\t0\t\t\n`)
        await waitForCondition(() => manager.list().items.find((i) => i.id === item.id)?.agentSignal.kind === expected)
      }
      const direct = await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'opencode' })
      await showScreen(direct.item, 'opencode', 'Processing...\nagents active (2)', 'idle_hint')

      await manager.presetSave({ id: 'opencode', name: 'OpenCode', probeBinary: 'opencode', statusStrategy: 'agent-heuristic', blockedPatterns: ['Permission required'], workingPatterns: ['ctrl+c to interrupt', 'agents active'] })
      await waitForCondition(() => manager.list().items.find((i) => i.id === direct.item.id)?.agentSignal.kind === 'working')

      const sh = await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })
      await showScreen(sh.item, 'opencode', 'Running...\nagents active (1)', 'working')
      await showScreen(sh.item, 'zsh', '$ ', 'idle_hint')
    })

    // Post-send startup grace + runtime-wrapped claude ps detection
    let fg2 = 'zsh'; let scr2 = '$ '
    const grace = makeFakeTmuxProvider({
      paneMeta: () => tmuxPaneMetaLine({ width: 120, height: 32, fgCmd: fg2, title: 'title', panePid: 4242 }),
      captureBody: () => scr2,
      onExec: probeClaude,
    })
    await withManager(grace.provider, { debounceMs: 10, pendingIdleMs: 50, sendGraceMs: 400 }, async ({ manager }) => {
      const sh = (await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })).item
      const t0 = Date.now()
      await manager.send({ id: sh.id, text: 'true', enter: true })
      const waited = await manager.wait({ id: sh.id, targets: ['idle_hint'], timeoutMs: 5_000 })
      assert.ok(waited.status === 'matched' && waited.matchedTarget === 'idle_hint' && Date.now() - t0 >= 300)

      fg2 = 'node'; scr2 = '⏸ Thinking... esc to interrupt'
      const wp = manager.wait({ id: sh.id, targets: ['needs_attention'], timeoutMs: 3_000 })
      await waitForCondition(() => manager.list().items[0]?.agentSignal.kind === 'working')
      scr2 = 'Enter to confirm · Esc to cancel'
      const res = await wp
      assert.deepEqual([res.status, res.matchedTarget], ['matched', 'needs_attention'])
      assert.ok(psOpts.length > 0 && psOpts.every((o) => o?.detachable === true))
    })
  })

  it('supports read pagination/grep/alternateScreen/offline 409, send paste/steps/liveTasks/abort, and wait(matchText)', async () => {
    // 1. Read pagination, linear grep, line-clamp, alternateScreen, offline 409
    let nodeOnline = true; let altOn = false
    let lines: string[] = Array.from({ length: 30 }, (_, i) =>
      i === 4 ? '\x1b[31mERROR_ALPHA\x1b[0m a.*(b+)+ literal' : i === 5 ? 'context-adjacent-line' : i === 15 ? 'Error_Alpha second match' : i === 25 ? 'ERROR_ALPHA third match' : `line-${i + 1}`,
    )
    const { provider: rp } = makeFakeTmuxProvider({
      getNodeInfo: (id) => (id === 'local' ? { id: 'local', online: nodeOnline, platform: 'linux' } : undefined),
      paneMeta: () => tmuxPaneMetaLine({ alt: altOn ? 1 : 0, width: 120, height: 32 }),
      captureBody: (cmd) => lines.map((l) => (cmd.includes(' -e ') ? l : stripAnsiAndControl(l, false))).join('\n') + '\n\n',
    })
    await withManager(rp, undefined, async ({ manager }) => {
      const id = (await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })).item.id
      const p1 = await manager.read({ id, lines: 10, offset: 0 })
      assert.deepEqual([p1.source, p1.totalLines, p1.lines, p1.offset, p1.hasMore, p1.truncated, p1.alternateScreen], ['live_tmux', 30, 10, 0, true, true, false])
      assert.deepEqual([p1.content.split('\n')[0], p1.content.split('\n')[9]], ['line-21', 'line-30'])
      const p2 = await manager.read({ id, lines: 10, offset: 20 })
      assert.deepEqual([p2.lines, p2.offset, p2.hasMore, p2.content.split('\n')[0]], [10, 20, false, 'line-1'])

      altOn = true; assert.equal((await manager.read({ id, lines: 5 })).alternateScreen, true); altOn = false
      const gi = await manager.read({ id, grep: 'error_alpha', contextLines: 1, lines: 100 })
      assert.equal(gi.matchCount, 3)
      assert.equal(gi.content.split('\n').filter((l) => l === '---').length, 2)
      const gs = await manager.read({ id, grep: 'ERROR_ALPHA', caseSensitive: true, ansi: true, contextLines: 0 })
      assert.ok(gs.matchCount === 2 && gs.content.includes('\x1b[31mERROR_ALPHA\x1b[0m'))
      const gm = await manager.read({ id, grep: 'a.*(b+)+', contextLines: 0 })
      assert.deepEqual([gm.matchCount, gm.content], [1, 'L5: ERROR_ALPHA a.*(b+)+ literal'])
      const gp = await manager.read({ id, grep: 'error_alpha', contextLines: 0, lines: 1, offset: 1 })
      assert.deepEqual([gp.matchCount, gp.totalLines, gp.lines, gp.hasMore], [3, 5, 1, true])

      lines = ['x'.repeat(4100) + 'LATE_NEEDLE', 'EARLY_NEEDLE']
      assert.equal((await manager.read({ id, grep: 'LATE_NEEDLE', contextLines: 0 })).matchCount, 0)

      nodeOnline = false; await manager.onNodeChanged('local', false)
      await assert.rejects(manager.read({ id, offset: 5 }), isHelmxErr('node_offline', 409))
      await assert.rejects(manager.read({ id, grep: 'EARLY_NEEDLE' }), isHelmxErr('node_offline', 409))
      const off = await manager.read({ id, lines: 20 })
      assert.deepEqual([off.source, off.offset, off.alternateScreen], ['cached_tail', 0, false])
    })

    // 2. Send auto bracketed paste, enter delay, raw shell, multi-step liveTasks/abort, validation, wait(matchText)
    const tsBySess = new Map<string, Array<{ cmd: string; at: number }>>()
    const sp = makeFakeTmuxProvider({
      paneMeta: tmuxPaneMetaLine({ width: 160, height: 48 }),
      captureBody: '$ ready',
      onCommand(cmd, _s, _p, _r, sess) { const l = tsBySess.get(sess) ?? []; l.push({ cmd, at: Date.now() }); tsBySess.set(sess, l); return false },
    })
    await withManager(sp.provider, { debounceMs: 10 }, async ({ manager }) => {
      const sh = (await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })).item
      const agy = (await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'agy' })).item

      await manager.send({ id: agy.id, text: 'line1\x1b[201~break\x9b\x07\tkeep\nline2', enter: true })
      const agyCmds = tsBySess.get(agy.tmuxSessionName)!.filter((e) => e.cmd.startsWith('send-keys'))
      assert.equal(decodeHexSends(agyCmds.map((e) => e.cmd)), '\x1b[200~line1[201~break\tkeep\nline2\x1b[201~')
      const enterEv = agyCmds.find((e) => e.cmd === 'send-keys -t %0 Enter')!
      const lastTxt = [...agyCmds].reverse().find((e) => e.cmd.includes(' -H '))!
      assert.ok(enterEv.at - lastTxt.at >= 30)

      await manager.send({ id: sh.id, text: 'echo a\necho b', enter: true, enterDelayMs: 0 })
      const shPipe = sp.pipesBySession.get(sh.tmuxSessionName)!
      assert.equal(decodeHexSends(shPipe.writtenCommands), 'echo a\necho b')

      const beforeSteps = shPipe.writtenCommands.length
      const mp = manager.send({ id: sh.id, steps: [{ key: 'Down' }, { delayMs: 80 }, { text: 'y' }, { delayMs: 40 }, { key: 'Enter' }] })
      await waitForCondition(() => manager.liveTasks().length === 1)
      assert.ok(manager.liveTasks()[0]!.startsWith(`terminal-send:${sh.id}:`))
      await mp
      assert.equal(manager.liveTasks().length, 0)
      assert.deepEqual(shPipe.commands('send-keys', beforeSteps), ['send-keys -t %0 Down', 'send-keys -t %0 -H 79', 'send-keys -t %0 Enter'])

      const ac = new AbortController()
      const beforeAbort = shPipe.writtenCommands.length
      const ap = manager.send({ id: sh.id, steps: [{ key: 'Up' }, { delayMs: 5_000 }, { key: 'Enter' }] }, undefined, ac.signal)
      await waitForCondition(() => manager.liveTasks().length === 1)
      ac.abort()
      await assert.rejects(ap, isHelmxErr('aborted', 499))
      assert.equal(manager.liveTasks().length, 0)
      assert.deepEqual(shPipe.commands('send-keys', beforeAbort), ['send-keys -t %0 Up'])

      for (const bad of [{ id: sh.id }, { id: sh.id, steps: [] }, { id: sh.id, steps: [{}] }, { id: sh.id, steps: [{ key: 'BadKey' }] }, { id: sh.id, steps: [{ text: 'a'.repeat(4097) }] }, { id: sh.id, steps: Array.from({ length: 7 }, () => ({ delayMs: 5_000 })) }]) {
        await assert.rejects(manager.send(bad), isHelmxErr('validation_error', 400))
      }

      // wait({ matchText, matchCaseSensitive }) ignores idle_hint & wrong case, wakes on ANSI match <=240 chars
      const wp = manager.wait({ id: sh.id, matchText: 'Deploy_Ready', matchCaseSensitive: true, timeoutMs: 5_000, includeTailLines: 5 })
      await new Promise((r) => setTimeout(r, 40))
      shPipe.pushStdout('%output %0 deploy_ready lowercase only\\012\n')
      await new Promise((r) => setTimeout(r, 40))
      shPipe.pushStdout(`%output %0 \\033[32mStep ok: Deploy_Ready ${'Z'.repeat(300)}\\033[0m\\012\n`)
      const wRes = await wp
      assert.ok(wRes.status === 'matched' && wRes.matchedTarget === 'match_text' && wRes.matchedLine?.startsWith('Step ok: Deploy_Ready ') && wRes.matchedLine.length === 240 && wRes.tail?.includes('Deploy_Ready'))
    })
  })
})

// ===========================================================================
// 8. Real Local tmux 3.5a + agy End-to-End Tests
// ===========================================================================

describe('builtin:terminal real local tmux 3.5a & agy integration', () => {
  it('probes real tmux & agy, runs UTF-8 roundtrip, read/hydration/Hook wait, owner isolation, restart CAS, and stop() keeping tmux alive', async (t) => {
    if (!REAL_TMUX_AVAILABLE) t.skip('requires a POSIX host with real tmux installed')
    const nodeState = { online: true, platform: process.platform }
    const provider = createLocalPosixProvider(nodeState)
    let revokeCalled = 0
    const { manager: managerA, identityDoc: identityDocA, sessionsDoc, presetsDoc, summaryDoc } = createTestTerminalManager(provider, {
      ownerId: '', debounceMs: 50, onRevokeChannels: () => { revokeCalled += 1 },
    })
    const { manager: managerB } = createTestTerminalManager(provider, { ownerId: '' })
    await Promise.all([managerA.start(), managerB.start()])
    const [ownerA, ownerB] = [managerA.ownerId, managerB.ownerId]
    assert.notEqual(ownerA, ownerB)
    t.onTestFinished(() => killTestTmuxServer(ownerA, ownerB))

    const probe = await managerA.probeNode({ nodeId: 'local' })
    assert.ok(probe.capabilities.supported && probe.capabilities.backend === 'tmux' && probe.capabilities.status === 'ready' && probe.capabilities.available && probe.capabilities.version?.includes('tmux'))
    assert.equal(probe.capabilities.installedBinaries['agy'], REAL_AGY_AVAILABLE)
    assert.equal(probe.presets.find((p) => p.id === 'agy')?.available, REAL_AGY_AVAILABLE)
    if (REAL_AGY_AVAILABLE) {
      const agyVer = await provider.exec('local', 'agy', ['--version'], { timeoutMs: 10_000 })
      assert.ok(agyVer.exitCode === 0 && agyVer.stdout.trim().length > 0)
    }

    const created = await managerA.create({ nodeId: 'local', cwd: process.cwd(), presetId: 'shell', title: 'Local Shell E2E', command: '/bin/sh', requestId: 'live-e2e-req-1' })
    const [termId, tmuxName] = [created.item.id, created.item.tmuxSessionName]
    const client = await FakeChannelClient.connect((client) => managerA.attachClient(termId, client))
    assert.ok(client.jsonMessages.some((m) => m.type === 'reset'))

    await managerA.send({ id: termId, text: 'printf "HELMX_UTF8_OK:你好世界\\n"', enter: true, expectedGeneration: 1 })
    await waitForCondition(async () => { const r = await managerA.read({ id: termId, lines: 40 }); return r.source === 'live_tmux' && r.content.includes('HELMX_UTF8_OK:你好世界') })
    assert.ok(client.concatBinaryUtf8().includes('HELMX_UTF8_OK:你好世界'))

    // Hook @helmx_state wakes wait + summary doc + focus clears unreadAttention only
    const waitP = managerA.wait({ id: termId, targets: ['needs_attention'], timeoutMs: 10_000, includeTailLines: 10 })
    const hookSet = spawnSync('tmux', buildHookStateSetArgs({ socketName: tmuxSocketName(ownerA), paneId: tmuxName, kind: 'needs_attention', summary: 'Approve production deploy?' }), { encoding: 'utf8' })
    assert.equal(hookSet.status, 0, hookSet.stderr)
    const wRes = await waitP
    assert.deepEqual([wRes.status, wRes.matchedTarget, wRes.agentSignal.source, wRes.agentSignal.confidence, wRes.agentSignal.summary], ['matched', 'needs_attention', 'hook', 'high', 'Approve production deploy?'])
    assert.deepEqual([summaryDoc.get().attentionCount, summaryDoc.get().attentionTone], [1, 'warn'])

    client.emitClientMessage({ type: 'focus', focused: true })
    const afterFocus = managerA.list().items.find((i) => i.id === termId)!
    assert.deepEqual([afterFocus.unreadAttention, afterFocus.agentSignal.kind], [false, 'needs_attention'])

    // Offline cached_tail & reconnect
    nodeState.online = false; await managerA.onNodeChanged('local', false)
    const offRead = await managerA.read({ id: termId, lines: 40 })
    assert.ok(offRead.source === 'cached_tail' && offRead.processState === 'offline' && offRead.content.includes('HELMX_UTF8_OK:你好世界'))
    nodeState.online = true; await managerA.onNodeChanged('local', true)

    // Owner isolation & foreign session untouched by reconcile
    assert.equal(spawnSync('tmux', ['-L', tmuxSocketName(ownerA), '-f', '/dev/null', 'new-session', '-d', '-s', 'foreign_unowned', '-c', process.cwd(), '--', '/bin/sh']).status, 0)
    spawnSync('tmux', ['-L', tmuxSocketName(ownerA), '-f', '/dev/null', 'set-option', '-t', 'foreign_unowned', '@helmx_owner', ownerB])
    const createdB = await managerB.create({ nodeId: 'local', cwd: process.cwd(), command: '/bin/sh', title: 'Hub B Shell', requestId: 'live-e2e-req-1' })
    assert.equal(createdB.deduplicated, false)
    assert.ok(managerA.list().items.length === 1 && managerB.list().items.length === 1 && createdB.item.ownerId !== ownerA)
    await managerA.reconcile('local')
    assert.equal(managerA.list().items.length, 1)
    const lsA = spawnSync('tmux', ['-L', tmuxSocketName(ownerA), 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' })
    assert.ok(lsA.stdout.includes('foreign_unowned') && lsA.stdout.includes(tmuxName))

    // Rename, completeTerminals, preset CRUD, restart CAS
    assert.equal((await managerA.rename({ id: termId, title: 'Renamed Local Shell' })).item.title, 'Renamed Local Shell')
    const comp = managerA.completeTerminals({ query: 'Renamed' })
    assert.deepEqual([comp.items.length, comp.items[0]!.reference.provider, comp.items[0]!.reference.id], [1, TERMINAL_PLUGIN_ID, termId])
    assert.equal((await managerA.presetSave({ id: 'custom-sh', name: 'Custom Shell', command: '/bin/sh', args: ['-l'] })).item.id, 'custom-sh')
    assert.ok(managerA.presetsList().items.some((p) => p.id === 'custom-sh'))
    assert.deepEqual(await managerA.presetDelete({ id: 'custom-sh' }), { id: 'custom-sh', deleted: true, resetToBuiltin: false })
    await assert.rejects(managerA.restart({ id: termId, expectedGeneration: 99 }), isHelmxErr('terminal_generation_conflict', 409))
    assert.equal((await managerA.restart({ id: termId, expectedGeneration: 1 })).item.generation, 2)

    // 5-step stop(): cancels wait, closes WS 4009, keeps tmux alive, fresh reboot reattaches
    const client2 = await FakeChannelClient.connect((client2) => managerA.attachClient(termId, client2))
    const pendingWait = managerA.wait({ id: termId, targets: ['exited'], timeoutMs: 30_000 })
    await managerA.stop()
    assert.equal((await pendingWait).status, 'cancelled')
    assert.deepEqual([revokeCalled, client2.closed, client2.closedCode, client2.closedReason], [1, true, 4009, 'plugin_stopped'])
    const afterStop = spawnSync('tmux', ['-L', tmuxSocketName(ownerA), 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' })
    assert.ok(afterStop.status === 0 && afterStop.stdout.includes(tmuxName))

    await withManager(provider, { identityDoc: identityDocA, sessionsDoc, presetsDoc, summaryDoc }, async ({ manager: reboot }) => {
      await reboot.reconcile('local')
      const reatt = await reboot.read({ id: termId, lines: 20 })
      assert.deepEqual([reatt.source, reatt.generation], ['live_tmux', 2])
      nodeState.online = false
      await reboot.onNodeChanged('local', false)
      assert.ok((await reboot.close({ id: termId })).tombstoned)
      const renamed = spawnSync('tmux', ['-L', tmuxSocketName(ownerA), 'rename-session', '-t', tmuxName, 'operator renamed'], { encoding: 'utf8' })
      assert.equal(renamed.status, 0, renamed.stderr)
      nodeState.online = true
      await reboot.onNodeChanged('local', true)
      const remaining = spawnSync('tmux', ['-L', tmuxSocketName(ownerA), 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' })
      assert.equal(remaining.stdout.trim(), 'foreign_unowned')
      assert.equal(sessionsDoc.get().items.length, 0)
    })
    assert.equal((await managerB.read({ id: createdB.item.id })).source, 'live_tmux')
    await managerB.close({ id: createdB.item.id })
    await managerB.stop()
  })

  it('classifies real idle agy inside tmux as idle_hint and waits accurately across shell foreground commands', async (t) => {
    if (!REAL_TMUX_AVAILABLE) t.skip('requires a POSIX host with real tmux installed')
    if (!REAL_AGY_AVAILABLE) t.skip('requires the real agy CLI on PATH')
    const owner = `testagy${randomBytes(4).toString('hex')}`
    t.onTestFinished(() => killTestTmuxServer(owner))

    const provider = createLocalPosixProvider({ online: true, platform: process.platform })
    await withManager(provider, { ownerId: owner, debounceMs: 50 }, async ({ manager }) => {
      const agyId = (await manager.create({ nodeId: 'local', cwd: '/root/code/helm', presetId: 'agy', title: 'Real Agy Idle Check' })).item.id
      await waitForCondition(async () => { const r = await manager.read({ id: agyId, lines: 40 }); return r.content.includes('Antigravity CLI') || r.content.includes('shortcuts') }, 10_000, 100)
      await waitForCondition(() => manager.list().items.find((i) => i.id === agyId)?.agentSignal.kind === 'idle_hint', 5_000, 100)
      const agyItem = manager.list().items.find((i) => i.id === agyId)!
      assert.deepEqual([agyItem.processState, agyItem.agentSignal.kind], ['running', 'idle_hint'])

      const shId = (await manager.create({ nodeId: 'local', cwd: process.cwd(), presetId: 'shell', command: '/bin/sh', title: 'Shell Foreground' })).item.id
      await waitForCondition(() => manager.list().items.find((i) => i.id === shId)?.agentSignal.kind === 'idle_hint', 5_000, 50)
      const t0 = Date.now()
      await manager.send({ id: shId, text: 'sleep 0.5', enter: true })
      const shWait = await manager.wait({ id: shId, targets: ['idle_hint'], timeoutMs: 10_000 })
      assert.ok(shWait.status === 'matched' && shWait.matchedTarget === 'idle_hint' && Date.now() - t0 >= 400)
      await manager.close({ id: agyId }); await manager.close({ id: shId })
    })
  })

  it('retains >600 scrollback lines in real tmux, paginates/greps, enforces offline 409, runs send steps, and wakes wait(matchText)', async (t) => {
    if (!REAL_TMUX_AVAILABLE) t.skip('requires a POSIX host with real tmux installed')
    const owner = `testauto${randomBytes(4).toString('hex')}`
    t.onTestFinished(() => killTestTmuxServer(owner))

    const nodeState = { online: true, platform: process.platform }
    const provider = createLocalPosixProvider(nodeState)
    await withManager(provider, { ownerId: owner, debounceMs: 30 }, async ({ manager }) => {
      const id = (await manager.create({ nodeId: 'local', cwd: process.cwd(), presetId: 'shell', command: '/bin/sh', cols: 160, rows: 48, title: 'Deep Scrollback' })).item.id
      await waitForCondition(() => manager.list().items.find((i) => i.id === id)?.agentSignal.kind === 'idle_hint', 5_000, 50)

      await manager.send({ id, text: 'i=1; while [ "$i" -le 750 ]; do if [ "$i" -eq 120 ] || [ "$i" -eq 640 ]; then printf "SCROLL_%04d NEEDLE_ANCHOR\\n" "$i"; else printf "SCROLL_%04d\\n" "$i"; fi; i=$((i+1)); done; printf "SCROLL_%s\\n" "COMPLETE"', enter: true })
      const wc = await manager.wait({ id, matchText: 'SCROLL_COMPLETE', timeoutMs: 10_000, includeTailLines: 5 })
      assert.ok(wc.status === 'matched' && wc.matchedTarget === 'match_text' && wc.matchedLine?.includes('SCROLL_COMPLETE') && wc.tail?.includes('SCROLL_COMPLETE'))

      const p1 = await manager.read({ id, lines: 200, offset: 0 })
      assert.ok(p1.source === 'live_tmux' && !p1.alternateScreen && p1.totalLines >= 750 && p1.lines === 200 && p1.hasMore && p1.content.includes('SCROLL_0750'))
      const p2 = await manager.read({ id, lines: 200, offset: 500 })
      assert.ok(p2.offset === 500 && p2.hasMore && p2.content.includes('SCROLL_0120 NEEDLE_ANCHOR') && !p2.content.includes('SCROLL_0750'))

      const gr = await manager.read({ id, grep: 'NEEDLE_ANCHOR', contextLines: 1, lines: 50 })
      assert.ok((gr.matchCount ?? 0) >= 2 && gr.content.includes('SCROLL_0119') && gr.content.includes('SCROLL_0120 NEEDLE_ANCHOR') && gr.content.includes('SCROLL_0640 NEEDLE_ANCHOR') && gr.content.includes('---'))

      const dw = manager.wait({ id, matchText: 'STEP_EXEC_OK_42', timeoutMs: 10_000 })
      await manager.send({ id, steps: [{ text: 'sleep 0.15 && printf "STEP_EXEC_%s\\n" "OK_42"' }, { delayMs: 40 }, { key: 'Enter' }] })
      const sr = await dw
      assert.ok(sr.status === 'matched' && sr.matchedTarget === 'match_text' && sr.matchedLine?.includes('STEP_EXEC_OK_42'))

      nodeState.online = false; await manager.onNodeChanged('local', false)
      await assert.rejects(manager.read({ id, offset: 10 }), isHelmxErr('node_offline', 409))
      await assert.rejects(manager.read({ id, grep: 'NEEDLE_ANCHOR' }), isHelmxErr('node_offline', 409))
      assert.equal((await manager.read({ id, lines: 20 })).source, 'cached_tail')
      nodeState.online = true; await manager.onNodeChanged('local', true)
      const client = await FakeChannelClient.connect(c => manager.attachClient(id, c, { cols: 104, rows: 27 }))
      assert.match(client.concatBinaryUtf8(), /SCROLL_0120 NEEDLE_ANCHOR/)
      await waitForCondition(async () => {
        await manager.read({ id, lines: 1 })
        const item = manager.list().items[0]!
        return item.cols === 104 && item.rows === 27
      })
      assert.deepEqual(await manager.clear({ id }), { id, clearedHistory: true, alternateScreen: false })
      assert.doesNotMatch((await manager.read({ id, lines: 500 })).content, /NEEDLE_ANCHOR/)
      await manager.send({ id, steps: [{ key: 'C-u' }, { text: 'exit 7' }, { key: 'Enter' }] })
      assert.equal((await manager.wait({ id, targets: ['exited'], timeoutMs: 5_000 })).status, 'matched')
      // tmux may publish pane_dead before the child status is collected.
      await waitForCondition(async () => {
        await manager.wait({ id, targets: ['exited'], timeoutMs: 500 })
        return manager.list().items[0]?.exitCode === 7
      })
      await manager.close({ id })
    })
  })
})

// ===========================================================================
// 9. Hydration Scrollback, Mouse Wheel, Background Process Guard & Prune
// ===========================================================================

describe('builtin:terminal hydration scrollback & pre-hydration resize invariants', () => {
  const blank = (rows: number) => Array<string>(rows).fill('')
  const numbered = (prefix: string, rows: number) => Array.from({ length: rows }, (_, i) => `${prefix}-${i}`)
  const history = ['hist-1', 'hist-2', ...numbered('vis', 6), '', '']
  it.each([
    ['sparse', ['prompt$ echo hi', 'hi', 'prompt$ ', ...blank(29)], 32, 0, 2, 'prompt$ echo hi\r\nhi\r\nprompt$ ', '3;1'],
    ['blank', blank(32), 32, 0, 0, '', '1;1'],
    ['filled', [...numbered('row', 29), '', '', ''], 32, 7, 28, numbered('row', 29).join('\r\n'), '29;8'],
    ['leading blanks', ['', '\x1b[0m   ', '', ...history], 8, 4, 5, history.join('\r\n'), '6;5'],
    ['blank history', ['', '   ', '\x1b[0m', 'prompt$ ls', 'README.md', ...blank(6)], 8, 2, 1, 'prompt$ ls\r\nREADME.md', '2;3'],
    ['alternate', numbered('alt', 12), 6, 10, 9, numbered('alt', 6).join('\r\n'), '6;11'],
  ] as const)('buildHydrationSnapshotPayload preserves %s layout', (layout, lines, rows, cursorX, cursorY, body, cursor) => {
    const alternateOn = layout === 'alternate'
    const snapshot = buildHydrationSnapshotPayload({ lines, rows, alternateOn, cursorX, cursorY, cursorVisible: !alternateOn })
    assert.equal(snapshot, `${body}\x1b[0m\x1b[?25${alternateOn ? 'l' : 'h'}\x1b[${cursor}H`)
  })

  it('pre-hydrates with initialSize resize before capture, preserves unreadAttention on mouse wheel, and parses ps descendant trees', async () => {
    // 1. Pre-hydration resize ordering
    let [cols, rows] = [120, 32]
    const pre = makeFakeTmuxProvider({
      paneMeta: () => tmuxPaneMetaLine({ cursorX: 3, cursorY: 2, width: cols, height: rows }),
      captureBody: () => ['line-1', 'line-2', 'prompt$ ', ...Array.from({ length: rows - 3 }, () => '')].join('\n'),
      onCommand(cmd, _s, _p, reply) {
        const m = /^refresh-client -C (\d+)x(\d+)$/.exec(cmd)
        if (!m) return false
        cols = Number(m[1]); rows = Number(m[2]); reply(); return true
      },
    })
    await pre.withActor({ session: { id: 'term_pre_resize' } }, async (preActor, pipe) => {
      const before = pipe.writtenCommands.length
      const mob = await FakeChannelClient.connect((mob) => preActor.attachClient(mob, { cols: 48, rows: 22 }))
      const cmds = pipe.writtenCommands.slice(before)
      const [rIdx, dIdx, cIdx] = [cmds.indexOf('refresh-client -C 48x22'), cmds.findIndex((c) => c.startsWith('display-message')), cmds.findIndex((c) => c.startsWith('capture-pane'))]
      assert.ok(rIdx >= 0 && dIdx > rIdx && cIdx > rIdx)
      const reset = mob.jsonMessages.find((m) => m.type === 'reset')
      assert.ok(reset?.type === 'reset' && reset.cols === 48 && reset.rows === 22)
      assert.equal(mob.concatBinaryUtf8(), 'line-1\r\nline-2\r\nprompt$ \x1b[0m\x1b[?25h\x1b[3;4H')
    })

    // 2. wheel attention guard
    const wh = makeFakeTmuxProvider({ paneMeta: tmuxPaneMetaLine({ width: 80, height: 24, fgCmd: 'claude', title: 'claude', hook: 'needs_attention:Approve deploy?' }) })
    await wh.withActor({ session: { id: 'term_wheel_attention' } }, async (whActor, pipe) => {
      assert.deepEqual([whActor.getDetailedRuntime().agentSignal.kind, whActor.getDetailedRuntime().unreadAttention, whActor.lastHumanInteractionAt], ['needs_attention', true, 0])
      const before = pipe.writtenCommands.length
      await whActor.sendInput({ text: '\x1b[<64;10;5M\x1b[<64;10;5M', bracketedPaste: false, humanInteraction: true })
      await whActor.sendInput({ text: enc.encode('\x1b[<65;10;5M'), bracketedPaste: false, humanInteraction: true })
      assert.equal(pipe.commands('send-keys ', before).length, 2)
      assert.deepEqual([whActor.getDetailedRuntime().unreadAttention, whActor.lastHumanInteractionAt], [true, 0])
      await whActor.sendInput({ text: 'y', bracketedPaste: false, humanInteraction: true })
      assert.ok(whActor.getDetailedRuntime().unreadAttention === false && whActor.lastHumanInteractionAt > 0)
    })

    // 3. ps descendant PID tree diff
    const psOut = '1 0 Ss\n1000 1 Ss\n1001 1000 Sl+\n1002 1001 Sl\n2001 1001 S\n2002 2001 R\n2003 2001 Z+\n9999 1 S\n9998 9999 S\n'
    const desc = parseDescendantProcessPids(psOut, 1000)
    assert.deepEqual([...desc].sort((a, b) => a - b), [1001, 1002, 2001, 2002])
    assert.deepEqual(findEphemeralDescendantPids(desc, new Set([1001, 1002])), [2001, 2002])
    assert.deepEqual(findEphemeralDescendantPids(new Set([1001, 1002]), new Set([1001, 1002])), [])
    assert.deepEqual([parseDescendantProcessPids('', 1000).size, parseDescendantProcessPids(psOut, 0).size], [0, 0])
  })

  it('TerminalActor holds working while ephemeral background child processes exist (agent + daemon promotion + shell) with detachable ps probes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const untilSignal = async (actor: TerminalActor, kind: 'working' | 'idle_hint') => {
      for (let elapsed = 0; elapsed < 2_500; elapsed += 20) {
        if (actor.getDetailedRuntime().agentSignal.kind === kind) return
        await vi.advanceTimersByTimeAsync(20)
      }
      assert.equal(actor.getDetailedRuntime().agentSignal.kind, kind)
    }
    let psOut = '1000 1 Ss\n1001 1000 Sl+\n1002 1001 Sl'
    let scr = '> Idle prompt\n? for shortcuts'
    const psOpts: Array<Parameters<TerminalPipeProvider['exec']>[3]> = []
    const agentTmux = makeFakeTmuxProvider({
      paneMeta: tmuxPaneMetaLine({ width: 80, height: 24, fgCmd: 'agy', title: 'agy', panePid: 1000 }),
      captureBody: () => scr,
      onExec: (_n, cmd, _a, opts) => (cmd === 'ps' ? (psOpts.push(opts), { stdout: psOut, stderr: '', exitCode: 0 }) : undefined),
    })
    await agentTmux.withActor({
      session: { id: 'term_bg_agent', presetId: 'agy' }, preset: BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'agy'),
      capabilities: { supportsSubscription: true, installedBinaries: { agy: true } },
      debounceMs: 0, pendingIdleMs: 60, sendGraceMs: 40, bgProcessWatchIntervalMs: 30,
    }, async (agentActor, pipe) => {
      await vi.advanceTimersByTimeAsync(40)
      assert.equal(agentActor.getDetailedRuntime().agentSignal.kind, 'idle_hint')

      scr = '⠋ Running command...\nesc to cancel'; psOut = '1000 1 Ss\n1001 1000 Sl+\n1002 1001 Sl\n2001 1001 S'
      pipe.pushStdout('%output %0 working\\012\n')
      await untilSignal(agentActor, 'working')

      scr = '> Waiting...\n? for shortcuts'; pipe.pushStdout('%output %0 paused\\012\n')
      await vi.advanceTimersByTimeAsync(700)
      assert.deepEqual([agentActor.getDetailedRuntime().agentSignal.kind, agentActor.getDetailedRuntime().unreadAttention], ['working', false])

      psOut = '1000 1 Ss\n1001 1000 Sl+\n1002 1001 Sl'
      await untilSignal(agentActor, 'idle_hint')
      assert.equal(agentActor.getDetailedRuntime().unreadAttention, true)

      // Daemon promotion on new turn
      scr = '⠋ Starting dev server...'; psOut = '1000 1 Ss\n1001 1000 Sl+\n1002 1001 Sl\n3001 1001 S'
      pipe.pushStdout('%output %0 start-daemon\\012\n')
      await untilSignal(agentActor, 'working')
      scr = '> Dev server started\n? for shortcuts'; pipe.pushStdout('%output %0 daemon-idle\\012\n')
      await vi.advanceTimersByTimeAsync(700)
      assert.equal(agentActor.getDetailedRuntime().agentSignal.kind, 'working')
      await agentActor.sendInput({ text: 'check status', enter: true })
      await untilSignal(agentActor, 'idle_hint')
      assert.equal(agentActor.getDetailedRuntime().unreadAttention, true)
    })
    assert.ok(psOpts.length > 0 && psOpts.every((o) => o?.detachable === true))

    // Plain shell `sleep 10 &`
    let shPs = '5000 1 Ss\n'
    const shOpts: Array<Parameters<TerminalPipeProvider['exec']>[3]> = []
    const shTmux = makeFakeTmuxProvider({
      paneMeta: tmuxPaneMetaLine({ width: 80, height: 24, fgCmd: 'zsh', title: 'zsh', panePid: 5000 }),
      onExec: (_n, cmd, _a, opts) => (cmd === 'ps' ? (shOpts.push(opts), { stdout: shPs, stderr: '', exitCode: 0 }) : undefined),
    })
    await shTmux.withActor({
      session: { id: 'term_bg_shell' }, capabilities: { supportsSubscription: true },
      debounceMs: 0, pendingIdleMs: 60, sendGraceMs: 40, bgProcessWatchIntervalMs: 30,
    }, async (shActor) => {
      await vi.advanceTimersByTimeAsync(40)
      shPs = '5000 1 Ss\n5001 5000 S\n'
      await shActor.sendInput({ text: 'sleep 10 &', enter: true })
      await untilSignal(shActor, 'working')
      shPs = '5000 1 Ss\n'
      await untilSignal(shActor, 'idle_hint')
      assert.equal(shActor.getDetailedRuntime().unreadAttention, true)
    })
    assert.ok(shOpts.length > 0 && shOpts.every((o) => o?.detachable === true))
  })

  it('resumes background process polling after an online control client exits before the first poll', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const shell = '5000 1 Ss\n'
    let psOut = shell
    const tmux = makeFakeTmuxProvider({
      paneMeta: tmuxPaneMetaLine({ fgCmd: 'bash', panePid: 5000 }),
      onExec: (_node, cmd) => cmd === 'ps' ? { stdout: psOut, stderr: '', exitCode: 0 } : undefined,
    })
    await tmux.withActor({
      debounceMs: 0, pendingIdleMs: 60, sendGraceMs: 40, bgProcessWatchIntervalMs: 500, reconnectBackoffMs: [10],
    }, async (actor, pipe) => {
      await vi.advanceTimersByTimeAsync(40)
      psOut += '5001 5000 S\n'
      await actor.sendInput({ text: 'sleep 10 &', enter: true })
      await vi.advanceTimersByTimeAsync(200)
      assert.equal(actor.getDetailedRuntime().agentSignal.kind, 'working')
      pipe.emitExited()
      await vi.advanceTimersByTimeAsync(20)
      assert.equal(tmux.pipes.length, 2)
      const probes = () => tmux.executions('ps', 'pid=,ppid=,stat=').length
      const beforePoll = probes()
      await vi.advanceTimersByTimeAsync(500)
      assert.equal(probes(), beforePoll + 1)
      assert.equal(actor.getDetailedRuntime().agentSignal.kind, 'working')
      psOut = shell
      await vi.advanceTimersByTimeAsync(1_000)
      assert.equal(actor.getDetailedRuntime().agentSignal.kind, 'idle_hint')
      assert.equal(actor.getDetailedRuntime().unreadAttention, true)
    })
  })

  it('clears screen safely (normal vs alt) and prunes exited terminals with onlyClean / nodeId filters + resolveWorkspace', async () => {
    const sent: string[] = []
    let alt = 0
    const cp = makeFakeTmuxProvider({
      paneMeta: () => tmuxPaneMetaLine({ paneId: '%1', alt, width: 80, height: 24, fgCmd: 'zsh', title: 'Shell', panePid: 5000 }),
      captureBody: '$ ',
      onCommand(c) { sent.push(c); return false },
    })
    await cp.withActor({ session: { id: 'clear1', tmuxSessionName: 'term_clear1' }, capabilities: { supportsSubscription: true }, debounceMs: 0 }, async (actor) => {
      sent.length = 0
      assert.deepEqual(await actor.clearScreen(), { clearedHistory: true, alternateScreen: false })
      assert.ok(sent.some((c) => c.startsWith('send-keys -t %1 C-l')) && sent.includes('clear-history -t %1'))
      alt = 1; sent.length = 0
      assert.deepEqual(await actor.clearScreen(), { clearedHistory: false, alternateScreen: true })
      assert.equal(sent.some((c) => c.startsWith('clear-history')), false)
    })

    const ownerHex = '112233445566'
    const killed: string[] = []
    const { provider } = makeFakeTmuxProvider({
      getNodeInfo: (nodeId) => ({ id: nodeId, online: true, platform: 'linux' }),
      probeStdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SENDKEYS_HEX=1\n',
      paneMeta: (s) => tmuxPaneMetaLine({ paneId: '%1', cursorX: s === 'term_t_run' ? 0 : 1, cursorY: s === 'term_t_err' ? 1 : 0, width: 80, height: 24, fgCmd: 'zsh', title: 'Shell', panePid: 5000 }),
      onExec(nid, cmd, args) {
        if (cmd === 'tmux' && args.includes('list-sessions')) {
          if (nid === 'local') return { exitCode: 0, stdout: `term_t_run\t$0\t${ownerHex}\tt_run\t0\t\tEND\nterm_t_clean\t$1\t${ownerHex}\tt_clean\t1\t0\tEND`, stderr: '' }
          if (nid === 'gpu-1') return { exitCode: 0, stdout: `term_t_err\t$2\t${ownerHex}\tt_err\t1\t1\tEND\n`, stderr: '' }
        }
        if (cmd === 'tmux' && args.includes('kill-session')) { const i = args.indexOf('-t'); if (i >= 0 && args[i + 1]) killed.push(args[i + 1]!) }
        return undefined
      },
    })
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({
      items: [
        makeTerminalSession({ id: 't_run', cwd: '/repo/run', title: 'Running', tmuxSessionName: 'term_t_run', ownerId: ownerHex }),
        makeTerminalSession({ id: 't_clean', cwd: '/repo/clean', title: 'Clean Exit', tmuxSessionName: 'term_t_clean', ownerId: ownerHex }),
        makeTerminalSession({ id: 't_err', nodeId: 'gpu-1', cwd: '/repo/err', title: 'Error Exit', tmuxSessionName: 'term_t_err', ownerId: ownerHex }),
      ],
    })
    await withManager(provider, { ownerId: ownerHex, sessionsDoc }, async ({ manager }) => {
      await manager.reconcile()
      assert.deepEqual(manager.resolveWorkspace('t_run'), { id: 't_run', nodeId: 'local', cwd: '/repo/run', title: 'Running' })
      assert.equal(manager.resolveWorkspace('does_not_exist'), undefined)
      const c1 = await manager.pruneExited({ onlyClean: true })
      assert.deepEqual([c1.closedIds, c1.tombstonedIds.length, manager.list().items.length], [['t_clean'], 0, 2])
      assert.deepEqual((await manager.pruneExited({ nodeId: 'local' })).closedIds, [])
      assert.deepEqual((await manager.pruneExited({ nodeId: 'gpu-1' })).closedIds, ['t_err'])
      assert.deepEqual(manager.list().items.map((i) => i.id), ['t_run'])
      assert.deepEqual(killed, ['$1', '$2'])
    })
  })
})

// ===========================================================================
// 10. Review Regression Hardening & Attachments
// ===========================================================================

function lifecycleNode(execDelayMs = 0, gates: Record<string, () => Promise<void>> = {}) {
  const descriptor = { id: 'node-1', online: true, platform: 'linux' }
  const faults = { setOptionExitCode: 0, killExitCode: 0, listExitCode: 0 }
  const sessions = new Map<string, string>()
  const owners = new Map<string, string>()
  const ownerId = 'aabbccddeeff'
  const { provider, lastPipe, executions } = makeFakeTmuxProvider({
    nodes: { 'node-1': descriptor },
    paneMeta: tmuxPaneMetaLine({ width: 120, height: 32 }),
    captureBody: 'snapshot',
    async onExec(_nid, cmd, args) {
      if (execDelayMs > 0) await new Promise((r) => setTimeout(r, execDelayMs))
      if (cmd !== 'tmux') return
      for (const [operation, gate] of Object.entries(gates)) if (args.includes(operation)) await gate()
      if (args.includes('new-session')) {
        const name = args[args.indexOf('-s') + 1] ?? 'unknown'
        sessions.set(name, `id-${name}`)
      } else if (args.includes('set-option')) {
        const i = args.indexOf('@helmx_term_id')
        const name = args[i - 1]
        if (i !== -1 && !faults.setOptionExitCode && name && sessions.has(name)) sessions.set(name, args[i + 1]!)
        return { exitCode: faults.setOptionExitCode, stderr: 'set-option failed', stdout: '' }
      } else if (args.includes('list-sessions')) {
        if (faults.listExitCode) return { exitCode: faults.listExitCode, stderr: 'list failed', stdout: '' }
        const lines = [...sessions].map(([name, id], index) => `${name}\t$${index}\t${owners.get(name) ?? ownerId}\t${id}\t0\t\tEND`)
        return { exitCode: 0, stderr: '', stdout: lines.join('\n') + '\n' }
      } else if (args.includes('kill-session')) {
        if (faults.killExitCode) return { exitCode: faults.killExitCode, stderr: 'kill failed', stdout: '' }
        const target = args[args.indexOf('-t') + 1]!
        sessions.delete(target.startsWith('$') ? [...sessions.keys()][Number(target.slice(1))]! : target)
      }
    },
  })
  return { descriptor, provider, lastPipe, sessions, owners, faults, options: { ownerId, debounceMs: 10 }, count: (cmd: string) => executions('tmux', cmd).length }
}

describe('builtin:terminal review regression hardening', () => {
  it('enforces schema bounds, private DTO stripping, atomic create admission/rollback, and verified close/reconcile deletion', async () => {
    assert.throws(() => validateOrThrow(SEND_INPUT_SCHEMA, { id: 't', steps: [{}] }, 'send'), /validation_error|steps|anyOf|required/i)
    assert.throws(() => validateOrThrow(SEND_INPUT_SCHEMA, { id: 't', steps: [{ text: '' }] }, 'send'), /validation_error|steps|anyOf|required/i)
    assert.doesNotThrow(() => validateOrThrow(SEND_INPUT_SCHEMA, { id: 't', steps: [{ text: '', delayMs: 5 }, { key: 'Enter' }] }, 'send'))
    assert.throws(() => validateOrThrow(SEND_INPUT_SCHEMA, { id: 't', keys: Array.from({ length: MAX_SEND_KEYS + 1 }, () => 'Enter') }, 'send'), new RegExp(`keys must not have more than ${MAX_SEND_KEYS} items`))
    assert.doesNotThrow(() => validateOrThrow(SEND_INPUT_SCHEMA, { id: 't', keys: Array.from({ length: MAX_SEND_KEYS }, () => 'Enter') }, 'send'))
    for (const s of [TERMINAL_VIEW_ITEM_SCHEMA, TERMINAL_PRESET_SCHEMA]) assert.equal('command' in s.properties || 'args' in s.properties || 'env' in s.properties, false)
    for (const k of ['command', 'args', 'env']) assert.ok(k in PRESET_SAVE_INPUT_SCHEMA.properties)
    assert.equal('resetDefaults' in PREFERENCES_SAVE_INPUT_SCHEMA.properties, false)
    const privatePreset = { id: 'p', name: 'P', command: 'x', args: ['a'], env: { E: '1' } }
    assert.deepEqual(toPublicPreset(privatePreset), { id: 'p', name: 'P' })

    // Create: trimmed requestId lock + stamp failure rollback + atomic MAX_TERMINALS admission
    const admission = lifecycleNode(5)
    await withManager(admission.provider, admission.options, async ({ manager, sessionsDoc, launchDoc }) => {
      const [a, b] = await Promise.all([
        manager.create({ nodeId: 'node-1', cwd: '/work', requestId: ' req-dup-1', args: ['--flag'] }),
        manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'req-dup-1', args: ['--flag'] }),
      ])
      assert.ok((a.deduplicated !== b.deduplicated) && a.item.id === b.item.id && admission.count('new-session') === 1 && a.item.requestId === 'req-dup-1')
      assert.deepEqual(launchDoc.get().sessions[a.item.id], { args: ['--flag'] })
      assert.equal(JSON.stringify(sessionsDoc.get()).includes('--flag') || 'args' in a.item, false)

      admission.faults.setOptionExitCode = 1
      await assert.rejects(manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'req-fail-1' }), isHelmxErr('terminal_create_failed', 500))
      assert.deepEqual([sessionsDoc.get().items.length, Object.keys(launchDoc.get().sessions).length, admission.count('new-session'), admission.count('kill-session'), admission.sessions.size], [1, 1, 2, 1, 1])
      admission.faults.setOptionExitCode = 0

      const filler = Array.from({ length: MAX_TERMINALS - 2 }, (_, i) => makeTerminalSession({ id: `term_filler_${i}`, nodeId: 'node-1', cwd: '/work', title: `f${i}`, tmuxSessionName: `term_filler_${i}`, ownerId: 'aabbccddeeff' }))
      sessionsDoc.set({ items: [...sessionsDoc.get().items, ...filler] })
      const spawnedBefore = admission.count('new-session')
      const res = await Promise.allSettled([1, 2, 3].map((n) => manager.create({ nodeId: 'node-1', cwd: '/work', requestId: `cap-${n}` })))
      const fulfilled = res.filter((r) => r.status === 'fulfilled')
      const rejected = res.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      assert.deepEqual([fulfilled.length, rejected.length, admission.count('new-session'), sessionsDoc.get().items.length, Object.keys(launchDoc.get().sessions).length], [1, 2, spawnedBefore + 1, MAX_TERMINALS, 2])
      for (const r of rejected) assert.ok(r.reason instanceof HelmxError && /Maximum of 100 active terminals reached/.test(r.reason.message))
    })

    // Close/reconcile verified deletion + closing tombstone retry
    const closing = lifecycleNode()
    await withManager(closing.provider, closing.options, async ({ manager, sessionsDoc, launchDoc }) => {
      const c = await manager.create({ nodeId: 'node-1', cwd: '/work', presetId: 'agy', env: { API_TOKEN: 'secret-value' } })
      assert.equal(JSON.stringify(sessionsDoc.get()).includes('secret-value') || 'env' in c.item, false)
      assert.equal(launchDoc.get().sessions[c.item.id]?.env?.API_TOKEN, 'secret-value')
      closing.faults.killExitCode = 1
      assert.equal((await manager.close({ id: c.item.id })).tombstoned, true)
      assert.deepEqual([sessionsDoc.get().items.length, sessionsDoc.get().items[0]!.desiredState, manager.list().items.length], [1, 'closing', 0])
      closing.faults.listExitCode = 1; await manager.reconcile('node-1'); assert.equal(sessionsDoc.get().items.length, 1)
      closing.faults.listExitCode = 0; await manager.reconcile('node-1'); assert.deepEqual([sessionsDoc.get().items.length, closing.count('kill-session')], [1, 2])
      closing.faults.killExitCode = 0; await manager.reconcile('node-1'); assert.deepEqual([sessionsDoc.get().items.length, launchDoc.get().sessions[c.item.id], closing.sessions.size], [0, undefined, 0])
      const s2 = await manager.create({ nodeId: 'node-1', cwd: '/work' })
      assert.equal((await manager.close({ id: s2.item.id })).tombstoned, false)
      assert.deepEqual([sessionsDoc.get().items.length, launchDoc.get().sessions[s2.item.id]], [0, undefined])
    })
  })

  it.each([
    ['stale generation', 99, undefined, 'terminal_generation_conflict', 409],
    ['outside caller scope', 1, { restricted: true, conversationNodeId: 'local', conversationCwd: '/elsewhere' }, 'path_outside_workspace', 403],
  ] as const)('checks %s before sharing a pending send', async (_, expectedGeneration, scope, code, status) => {
    const send = barrier()
    const node = makeFakeTmuxProvider({ onCommand(cmd, _seq, _pipe, reply) {
      if (!cmd.startsWith('send-keys')) return
      void send.block().then(() => reply())
      return true
    } })
    await withManager(node.provider, {}, async ({ manager }) => {
      const { item: { id } } = await manager.create({ nodeId: 'local', cwd: '/work' })
      const request = { id, requestId: 'shared', text: 'echo' }
      const first = manager.send(request)
      await send.wait()
      const retry = manager.send({ ...request, expectedGeneration }, scope)
      send.resume()
      await Promise.all([first, assert.rejects(retry, isHelmxErr(code, status))])
      assert.equal(node.lastPipe()!.commands('send-keys').length, 1)
      assert.deepEqual(manager.liveTasks(), [])
    })
  })

  it('publishes offline before reconnecting, retires pending commands and cancels retries on detach', async () => {
    const node = makeFakeTmuxProvider({ onCommand: cmd => cmd.startsWith('capture-pane') })
    await node.withActor({ reconnectBackoffMs: [100] }, async (actor, pipe) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const client = new FakeChannelClient()
        actor.attachClient(client)
        const capture = actor.captureVisibleScreenLines()
        pipe.emitTransportDrop()
        await assert.rejects(capture, isHelmxErr('node_pipe_closed', 503))
        assert.partialDeepStrictEqual(client.jsonMessages.at(-2), { type: 'runtime', detail: { processState: 'offline' } })
        assert.deepEqual(client.jsonMessages.at(-1), { type: 'status', phase: 'reconnecting', reason: 'node_restarting' })
        assert.equal(pipe.stdout.listenerCount('data'), 0)
        actor.detach()
        await vi.advanceTimersByTimeAsync(500)
        assert.equal(node.openCalls.length, 1)
      } finally { vi.useRealTimers() }
    })
  })

  it('reconnects while an earlier attach is stalled and retires the late pipe', async () => {
    const stale = barrier()
    let attempt = 0
    const node = makeFakeTmuxProvider({ beforeOpen: () => ++attempt === 2 ? stale.block() : undefined })
    await node.withActor({}, async actor => {
      actor.detach()
      const late = actor.attach()
      await stale.wait()
      actor.detach()
      const current = actor.attach()
      stale.resume()
      await Promise.all([late, current])
      assert.equal(attempt, 3)
      assert.equal(node.pipes.filter(p => !p.closed).length, 1)
      assert.ok(actor.isPipeAttached)
      for (const pipe of node.pipes) assert.equal(pipe.stdout.listenerCount('data'), pipe.closed ? 0 : 1)
    })
  })

  it.each(['timeout', 'cancelled'] as const)('ends a wait on %s even during the initial metadata read', async status => {
    const query = barrier()
    let stall = false
    const node = makeFakeTmuxProvider({ onCommand(command, _seq, _pipe, reply) {
      if (!stall || !command.startsWith('display-message')) return
      void query.block().then(() => reply(tmuxPaneMetaLine()))
      return true
    } })
    await withManager(node.provider, {}, async ({ manager }) => {
      const { item: { id } } = await manager.create({ nodeId: 'local', cwd: '/work' })
      const caller = new AbortController()
      stall = true
      try {
        const wait = manager.wait({ id, timeoutMs: 100, matchText: 'never' }, undefined, caller.signal)
        await query.wait()
        assert.ok(manager.nodeBusyReason('local'))
        if (status === 'cancelled') caller.abort()
        assert.equal((await wait).status, status)
        assert.equal(manager.nodeBusyReason('local'), undefined)
        assert.ok(!manager.inUse().some(item => item.kind === 'terminal_wait'))
      } finally { query.resume() }
    })
  })

  it('hides a closing session before remote I/O without reserving its title or request ID', async () => {
    const listing = barrier()
    const node = lifecycleNode(0, { 'list-sessions': listing.block })
    await withManager(node.provider, node.options, async ({ manager, summaryDoc, launchDoc }) => {
      const input = { nodeId: 'node-1', cwd: '/work', requestId: 'reuse' }
      const { item } = await manager.create(input)
      const wait = manager.wait({ id: item.id, matchText: 'never' })
      const close = manager.close({ id: item.id })
      try {
        await listing.wait()
        assert.equal((await wait).status, 'cancelled')
        assert.deepEqual(manager.list().items, [])
        assert.deepEqual(summaryDoc.get().terminals, [])
        assert.deepEqual(manager.inUse(), [])
        assert.equal(manager.resolveWorkspace(item.id), undefined)
        assert.throws(() => manager.authorizeTerminalChannel(item.id), isHelmxErr('not_found', 404))
        assert.ok(manager.getSessionIds().has(item.id))
        const replacement = await manager.create(input)
        assert.equal(replacement.deduplicated, false)
        assert.equal(replacement.item.title, item.title)
      } finally { listing.resume() }
      assert.equal((await close).tombstoned, false)
      assert.deepEqual(Object.keys(launchDoc.get().sessions), manager.list().items.map(s => s.id))
    })
  })

  it('rechecks ownership after reconcile waits for a concurrent close to release the terminal lock', async () => {
    const firstList = barrier()
    let lists = 0
    const node = lifecycleNode(0, { 'list-sessions': async () => { if (++lists === 1) await firstList.block() } })
    await withManager(node.provider, node.options, async ({ manager, sessionsDoc, launchDoc }) => {
      const { item } = await manager.create({ nodeId: 'node-1', cwd: '/work', command: 'bash' })
      const closing = manager.close({ id: item.id })
      await firstList.wait()
      assert.equal(sessionsDoc.get().items[0]?.desiredState, 'closing')
      const reconciling = manager.reconcile()
      // Drain the unblocked listing and let reconcile queue behind close.
      await new Promise<void>(resolve => setImmediate(resolve))
      const listsBeforeReplacement = lists
      node.owners.set(item.tmuxSessionName, 'foreign-owner')
      firstList.resume()
      assert.equal(listsBeforeReplacement, 2)
      assert.ok((await closing).tombstoned)
      await reconciling
      assert.equal(node.count('kill-session'), 0)
      assert.equal(node.sessions.get(item.tmuxSessionName), item.id)
      assert.equal(sessionsDoc.get().items[0]?.desiredState, 'closing')
      assert.ok(launchDoc.get().sessions[item.id])
    })
  })

  it.each(['unique', 'duplicate', 'foreign owner', 'old name reused'])('reconciles a renamed offline tombstone with %s stamps', async scenario => {
    const node = lifecycleNode()
    await withManager(node.provider, node.options, async ({ manager, sessionsDoc, launchDoc }) => {
      const { item } = await manager.create({ nodeId: 'node-1', cwd: '/work', command: 'bash' })
      node.descriptor.online = false
      await manager.onNodeChanged(item.nodeId, false)
      assert.ok((await manager.close({ id: item.id })).tombstoned)
      node.sessions.delete(item.tmuxSessionName)
      node.sessions.set('renamed', item.id)
      if (scenario === 'duplicate') node.sessions.set('another', item.id)
      if (scenario === 'foreign owner') node.owners.set('renamed', 'foreign-owner')
      if (scenario === 'old name reused') node.sessions.set(item.tmuxSessionName, 'other')
      node.descriptor.online = true
      await manager.onNodeChanged(item.nodeId, true)
      if (scenario === 'unique') {
        assert.equal(node.sessions.size, 0)
        assert.equal(node.count('kill-session'), 1)
        assert.deepEqual(sessionsDoc.get().items, [])
        assert.equal(launchDoc.get().sessions[item.id], undefined)
      } else {
        assert.equal(node.count('kill-session'), 0)
        assert.equal(sessionsDoc.get().items[0]?.desiredState, 'closing')
        assert.ok(launchDoc.get().sessions[item.id])
      }
    })
  })

  it('retains a tombstone when a same-name remote has a different terminal stamp', async () => {
    const node = lifecycleNode()
    await withManager(node.provider, node.options, async ({ manager, sessionsDoc }) => {
      const { item } = await manager.create({ nodeId: 'node-1', cwd: '/work' })
      node.sessions.set(item.tmuxSessionName, 'other')
      assert.ok((await manager.close({ id: item.id })).tombstoned)
      await manager.reconcile()
      assert.equal(node.count('kill-session'), 0)
      assert.equal(sessionsDoc.get().items[0]?.desiredState, 'closing')
      node.sessions.set(item.tmuxSessionName, item.id)
      await Promise.all([manager.reconcile(), manager.reconcile()])
      assert.equal(node.count('kill-session'), 1)
      assert.deepEqual(sessionsDoc.get().items, [])
    })
  })

  it('serializes sends/WS keys/restart op lock, enforces hydration budget, redacts wait lines safely, sanitizes legacy docs, gates reconnect, and defaults COLORTERM', async () => {
    // 1. In-flight send dedup, send serialization, shared restart lock, MAX_SEND_KEYS
    const node = lifecycleNode()
    await withManager(node.provider, node.options, async ({ manager }) => {
      const id = (await manager.create({ nodeId: 'node-1', cwd: '/work' })).item.id
      const pipe = node.lastPipe()!
      const sends = () => pipe.commands('send-keys')
      const first = manager.send({ id, text: 'inflight-text', steps: [{ delayMs: 250 }], requestId: 'inflight-1' })
      await waitForCondition(() => sends().length > 0)
      const retry = await manager.send({ id, text: 'inflight-text', steps: [{ delayMs: 250 }], requestId: 'inflight-1' })
      assert.deepEqual([retry.deduplicated, (await first).deduplicated, sends().filter((c) => c.includes('69 6e 66 6c 69 67 68 74')).length], [true, false, 1])

      const before = sends().length
      await Promise.all([manager.send({ id, keys: ['Up', 'Up', 'Up'] }), manager.send({ id, keys: ['Down', 'Down', 'Down'] })])
      assert.equal(sends().slice(before).map((c) => (c.endsWith('Up') ? 'U' : c.endsWith('Down') ? 'D' : '?')).join(''), 'UUUDDD')

      const slowSend = manager.send({ id, steps: [{ text: 'slow' }, { delayMs: 300 }, { key: 'Enter' }] })
      await waitForCondition(() => sends().length > before + 6)
      const restarted = await manager.restart({ id })
      await slowSend
      assert.ok(restarted.item.generation === 2 && node.count('respawn-pane') === 1 && pipe.writtenCommands.some((c) => c.endsWith('Enter')))
      await assert.rejects(manager.send({ id, keys: Array.from({ length: MAX_SEND_KEYS + 1 }, () => 'Enter') }), isHelmxErr('validation_error', 400))
    })

    // 2. WS keys bounds + concurrent sendInput batch serialization + hydration byte budget
    const kp = makeFakeTmuxProvider({
      paneMeta: tmuxPaneMetaLine({ width: 120, height: 32 }),
      captureBody: () => Array.from({ length: 400 }, (_, i) => `L${String(i).padStart(3, '0')}:${'x'.repeat(990)}`).join('\n'),
      onCommand(cmd, _s, _p, reply) { if (!cmd.startsWith('send-keys')) return false; setTimeout(() => reply(), 10); return true },
    })
    await kp.withActor({ session: { id: 'term_keys1' } }, async (ka, pipe) => {
      const c = await FakeChannelClient.connect((c) => ka.attachClient(c))
      const snap = c.concatBinaryUtf8()
      assert.ok(enc.encode(snap).length <= MAX_HYDRATION_SNAPSHOT_BYTES + 64 && snap.includes('L399:') && !snap.includes('L000:'))

      const congested = new FakeChannelClient()
      congested.mockBufferedAmount = MAX_CLIENT_BUFFERED_BYTES
      ka.attachClient(congested)
      await waitForCondition(() => congested.desynced('client_backpressure'))
      assert.equal(congested.concatBinaryUtf8().includes('L399:'), false)

      const cnt = () => pipe.commands('send-keys').length
      c.emitClientMessage({ type: 'keys', keys: Array.from({ length: MAX_SEND_KEYS + 1 }, () => 'Enter') })
      c.emitClientMessage({ type: 'keys', keys: ['Enter', 'BOGUS; kill-server'] })
      c.emitClientMessage({ type: 'keys', keys: [42, 'Enter'] })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(cnt(), 0)
      c.emitClientMessage({ type: 'keys', keys: ['Up', 'Down', 'Enter'] })
      await waitForCondition(() => cnt() === 3)
      pipe.writtenCommands.length = 0

      await Promise.all([ka.sendInput({ text: 'first', enter: true }), ka.sendInput({ text: 'second', enter: true })])
      assert.deepEqual(pipe.commands('send-keys'), [
        ...buildControlSendLiteralCommands('%0', 'first', true), buildControlSendNamedKeyCommand('%0', 'Enter'),
        ...buildControlSendLiteralCommands('%0', 'second', true), buildControlSendNamedKeyCommand('%0', 'Enter'),
      ])
    })

    // 3. wait redact-before-truncate & open cursor line mid-secret
    const SECRET = 'SECRET_TOKEN_12345'
    const redacted = lifecycleNode()
    await withManager(redacted.provider, { ...redacted.options, redact: (t) => t.replaceAll(SECRET, '[REDACTED]') }, async ({ manager: rm }) => {
      const id = (await rm.create({ nodeId: 'node-1', cwd: '/work' })).item.id
      redacted.lastPipe()!.pushStdout(`%output %0 ${'X'.repeat(225)} ${SECRET} DONE_MARKER\\012\n`)
      let res: TerminalWaitResult | undefined
      await waitForCondition(async () => { res = (await rm.wait({ id, matchText: 'DONE_MARKER', timeoutMs: 200 })) as TerminalWaitResult; return res.status === 'matched' })
      assert.ok(Array.from(res!.matchedLine!).length === MAX_WAIT_MATCHED_LINE_LENGTH && res!.matchedLine!.includes('[REDACTED]') && !res!.matchedLine!.includes('SECRET_TOK'))

      redacted.lastPipe()!.pushStdout(`%output %0 CHUNK_CONSUMED\\012E2E_AUTONOMY_DONE SECRET=${SECRET.slice(0, 10)}\n`)
      const consumed = (await rm.wait({ id, matchText: 'CHUNK_CONSUMED', timeoutMs: 2_000, includeTailLines: 3 })) as TerminalWaitResult
      assert.ok(consumed.status === 'matched' && !consumed.tail?.includes('E2E_AUTONOMY_DONE'))
      assert.equal((await rm.wait({ id, matchText: 'E2E_AUTONOMY_DONE', timeoutMs: 300 })).status, 'timeout')
      redacted.lastPipe()!.pushStdout(`%output %0 ${SECRET.slice(10)}\\012\n`)
      const done = (await rm.wait({ id, matchText: 'E2E_AUTONOMY_DONE', timeoutMs: 2_000 })) as TerminalWaitResult
      assert.ok(done.status === 'matched' && done.matchedLine?.includes('[REDACTED]') && !done.matchedLine?.includes('SECRET_TOK'))
    })

    // 4. Legacy public sessions doc sanitization & idempotent start()
    const legacy = lifecycleNode()
    const lDoc = createMemoryDoc<TerminalSessionsDoc>({
      items: [{
        id: 'term_legacy1', nodeId: 'node-1', cwd: '/work', title: 'Legacy claude', presetId: 'claude',
        tmuxSessionName: 'term_legacy1', ownerId: 'aabbccddeeff', generation: 1, requestId: 'legacy-req', createdAt: 1, desiredState: 'open',
        command: 'claude', args: ['--dangerously-skip-permissions'], env: { ANTHROPIC_API_KEY: 'legacy-credential-value' },
      } as TerminalSession],
    })
    legacy.sessions.set('term_legacy1', 'term_legacy1')
    const PUB_KEYS = ['createdAt', 'cwd', 'desiredState', 'generation', 'id', 'nodeId', 'ownerId', 'presetId', 'requestId', 'title', 'tmuxSessionName']
    const { manager: lm, launchDoc: lLaunch } = createTestTerminalManager(legacy.provider, { ...legacy.options, sessionsDoc: lDoc })
    const preListed = lm.list()
    assert.doesNotThrow(() => validateOrThrow(LIST_OUTPUT_SCHEMA, preListed, 'list'))
    assert.equal(JSON.stringify(preListed).includes('legacy-credential-value'), false)
    await lm.start()
    assert.deepEqual(Object.keys(lDoc.get().items[0]!).sort(), PUB_KEYS)
    assert.equal(lLaunch.get().sessions['term_legacy1'], undefined)
    const lRen = await lm.rename({ id: 'term_legacy1', title: 'Renamed' })
    assert.doesNotThrow(() => validateOrThrow(RENAME_OUTPUT_SCHEMA, lRen, 'rename'))
    const lRest = await lm.restart({ id: 'term_legacy1' })
    assert.doesNotThrow(() => validateOrThrow(RESTART_OUTPUT_SCHEMA, lRest, 'restart'))
    const lCre = await lm.create({ nodeId: 'node-1', cwd: '/work', requestId: 'legacy-req' })
    assert.doesNotThrow(() => validateOrThrow(CREATE_OUTPUT_SCHEMA, lCre, 'create'))
    await lm.stop()
    const setsBefore = lDoc.setCount
    await lm.start()
    assert.equal(lDoc.setCount, setsBefore)
    await lm.stop()

    // 5. Reconnect pane_dead metadata gating
    let rep: 'alive' | 'dead' | 'garbled' | 'empty' = 'alive'
    const rc = makeFakeTmuxProvider({
      captureBody: 'snapshot',
      onCommand(cmd, _s, _p, reply) {
        if (!cmd.startsWith('display-message')) return false
        if (rep === 'empty') reply()
        else if (rep === 'garbled') reply('not-a-pane-metadata-line')
        else reply(tmuxPaneMetaLine({ cursorX: 2, cursorY: 1, width: 100, height: 30, dead: rep === 'dead' ? 1 : 0, deadStatus: rep === 'dead' ? '7' : '' }))
        return true
      },
    })
    await rc.withActor({ session: { id: 'term_reconnect1' }, capabilities: { supportsExtendedKeys: false, supportsAllowPassthrough: false } }, async (ra) => {
      assert.deepEqual([ra.getDetailedRuntime().processState, ra.getDetailedRuntime().exitCode], ['running', null])
      rep = 'dead'; await ra.refreshMetadata(); assert.deepEqual([ra.getDetailedRuntime().processState, ra.getDetailedRuntime().exitCode], ['exited', 7])
      rc.lastPipe()!.emitTransportDrop(); await waitForCondition(() => ra.getDetailedRuntime().processState === 'offline')
      rep = 'empty'; await ra.attach(); assert.deepEqual([ra.isPipeAttached, ra.getDetailedRuntime().processState], [true, 'offline'])
      rep = 'garbled'; await ra.refreshMetadata(); assert.equal(ra.getDetailedRuntime().processState, 'offline')
      rep = 'alive'; await ra.refreshMetadata(); assert.deepEqual([ra.getDetailedRuntime().processState, ra.getDetailedRuntime().exitCode], ['running', null])
      rc.lastPipe()!.emitTransportDrop(); await waitForCondition(() => ra.getDetailedRuntime().processState === 'offline')
      rep = 'dead'; await ra.attach(); assert.deepEqual([ra.getDetailedRuntime().processState, ra.getDetailedRuntime().exitCode], ['exited', 7])
    })

    // 6. COLORTERM=truecolor default & explicit override across create & restart
    const colorArgs: string[][] = []
    const cp = makeFakeTmuxProvider({
      nodes: { 'node-1': { id: 'node-1', online: true, platform: 'linux' } },
      paneMeta: tmuxPaneMetaLine({ width: 80, height: 24 }),
      onExec: (_n, cmd, args) => (cmd === 'tmux' && (args.includes('new-session') || args.includes('respawn-pane')) ? (colorArgs.push([...args]), { exitCode: 0, stderr: '', stdout: '%0\n' }) : undefined),
    })
    await withManager(cp.provider, { debounceMs: 10 }, async ({ manager: cm }) => {
      const d = await cm.create({ nodeId: 'node-1', cwd: '/work' })
      await cm.restart({ id: d.item.id, expectedGeneration: d.item.generation })
      const c = await cm.create({ nodeId: 'node-1', cwd: '/work', env: { COLORTERM: '24bit' } })
      await cm.restart({ id: c.item.id, expectedGeneration: c.item.generation })
      assert.ok(colorArgs[0]?.includes('COLORTERM=truecolor') && colorArgs[1]?.includes('COLORTERM=truecolor'))
      assert.ok(colorArgs[2]?.includes('COLORTERM=24bit') && !colorArgs[2]?.includes('COLORTERM=truecolor'))
      assert.ok(colorArgs[3]?.includes('COLORTERM=24bit') && !colorArgs[3]?.includes('COLORTERM=truecolor'))
    })
  })

  it('enforces attachment sanitization, magic sniffing, streaming upload bounds, and TerminalAttachmentStore lifecycle/GC', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef])
    const pdf = enc.encode('%PDF-1.7\nquarterly-report')
    assert.equal(MAX_TERMINAL_ATTACHMENT_BYTES, 50 * 1024 * 1024)
    assert.deepEqual(sniffTerminalImageMagic(png), { mime: 'image/png', ext: 'png' })
    assert.deepEqual(sniffTerminalImageMagic(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])), { mime: 'image/jpeg', ext: 'jpg' })
    assert.deepEqual(sniffTerminalImageMagic(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0])), { mime: 'image/gif', ext: 'gif' })
    assert.deepEqual(sniffTerminalImageMagic(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50])), { mime: 'image/webp', ext: 'webp' })
    for (const nonImg of [pdf, enc.encode('hello'), new Uint8Array(0)]) assert.equal(sniffTerminalImageMagic(nonImg), null)

    const ts = Date.UTC(2026, 11, 7, 11, 20, 30)
    for (const [opts, exp] of [
      [{ rawName: 'report.pdf' }, '20261207-112030-a1b2c3d4-report.pdf'],
      [{ rawName: '需求 文档 ($env:USER %TEMP%).pdf' }, '20261207-112030-a1b2c3d4-需求_文档_env_USER_TEMP.pdf'],
      [{ rawName: '../../etc/passwd' }, '20261207-112030-a1b2c3d4-passwd'],
      [{ rawName: '.env' }, '20261207-112030-a1b2c3d4-.env'],
      [{ rawName: '???.pdf' }, '20261207-112030-a1b2c3d4-attachment.pdf'],
      [{ fallbackExt: 'png' }, 'paste-20261207-112030-a1b2c3d4.png'],
      [{}, 'attachment-20261207-112030-a1b2c3d4.bin'],
    ] as const) assert.equal(generateAttachmentFilename({ ...opts, nowMs: ts, randHex: 'A1B2C3D4' }), exp)
    assert.equal(sanitizeAttachmentBasename('...'), null)
    const storedLong = generateAttachmentFilename({ rawName: `${'测'.repeat(90)}.tar.gz`, nowMs: ts, randHex: 'A1B2C3D4' })
    assert.ok(storedLong.endsWith('.tar.gz') && Buffer.byteLength(storedLong, 'utf8') <= MAX_STORED_ATTACHMENT_FILENAME_BYTES)
    assert.equal(sanitizeTerminalDirSegment('term_abc-123'), 'term_abc-123')
    assert.throws(() => sanitizeTerminalDirSegment('../escape'), HelmxError)
    assert.equal(joinTargetAbsolutePath('/home/u/.helmx/cache', 'term_1/a.pdf', 'posix'), '/home/u/.helmx/cache/term_1/a.pdf')
    assert.equal(joinTargetAbsolutePath('C:\\Users\\u\\work\\', '.helmx/terminal-attachments/t1/a.pdf', 'win32'), 'C:\\Users\\u\\work\\.helmx\\terminal-attachments\\t1\\a.pdf')

    // Upload stream limits
    assert.deepEqual(await readAttachmentUploadStreamWithLimit(new Request('http://l/a', { method: 'POST', body: pdf }), 1024), pdf)
    await assert.rejects(() => readAttachmentUploadStreamWithLimit(new Request('http://l/a', { method: 'POST', body: new Uint8Array(0) }), 1024), isHelmxErr('validation_error', 400))
    assert.equal((await readAttachmentUploadStreamWithLimit(new Request('http://l/a?name=.gitkeep', { method: 'POST', body: new Uint8Array(0) }), 1024, { allowEmpty: true })).byteLength, 0)
    await assert.rejects(() => readAttachmentUploadStreamWithLimit(new Request('http://l/a', { method: 'POST', headers: { 'content-length': '2048' }, body: pdf }), 1024), isHelmxErr('terminal_attachment_too_large', 413))
    const bigStream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(600)); c.enqueue(new Uint8Array(600)); c.close() } })
    await assert.rejects(() => readAttachmentUploadStreamWithLimit(new Request('http://l/a', { method: 'POST', body: bigStream, duplex: 'half' } as RequestInit), 1024), isHelmxErr('terminal_attachment_too_large', 413))
    const ac = new AbortController(); ac.abort()
    await assert.rejects(() => readAttachmentUploadStreamWithLimit(new Request('http://l/a', { method: 'POST', body: pdf, signal: ac.signal }), 1024), isHelmxErr('aborted', 499))

    // TerminalAttachmentStore
    const baseDir = await mkdtemp(join(tmpdir(), 'helmx-term-attach-'))
    const [dataDir, cwdDir] = [join(baseDir, 'data'), join(baseDir, 'workspace')]
    const remoteFiles = new Map<string, Uint8Array>()
    const remoteExecs: Array<{ command: string }> = []
    let remoteOnline = true
    const makeFs = (target: ScopedFsTarget): ScopedNodeFs => (target.nodeId === 'local'
      ? {
          nodeId: 'local', rootPath: target.rootPath, canonicalRoot: async () => target.rootPath,
          writeBinary: async (rel: string, b: Uint8Array) => { const a = join(target.rootPath, rel); await mkdir(join(a, '..'), { recursive: true }); await writeFile(a, b); return { size: b.byteLength, mtimeMs: Date.now(), sha256: 't' } },
          listDir: async (rel = '') => (await readdir(join(target.rootPath, rel), { withFileTypes: true })).map((e) => ({ name: e.name, relPath: rel ? `${rel}/${e.name}` : e.name, path: join(target.rootPath, rel, e.name), kind: e.isDirectory() ? 'dir' : 'file', size: 0, mtimeMs: 0 })),
          removeFile: async (rel: string) => { await rm(join(target.rootPath, rel), { force: true }) },
        }
      : {
          nodeId: target.nodeId, rootPath: target.rootPath, canonicalRoot: async () => target.rootPath,
          writeBinary: async (rel: string, b: Uint8Array) => { remoteFiles.set(`${target.rootPath}/${rel}`, new Uint8Array(b)); return { size: b.byteLength, mtimeMs: Date.now(), sha256: 'r' } },
          listDir: async (rel = '') => [...remoteFiles.keys()].filter((k) => k.startsWith(`${target.rootPath}/${rel}/`) && !k.slice(`${target.rootPath}/${rel}/`.length).includes('/')).map((k) => ({ name: k.slice(`${target.rootPath}/${rel}/`.length), relPath: `${rel}/${k.slice(`${target.rootPath}/${rel}/`.length)}`, path: k, kind: 'file', size: 0, mtimeMs: 0 })),
          removeFile: async (rel: string) => { remoteFiles.delete(`${target.rootPath}/${rel}`) },
        }) as unknown as ScopedNodeFs

    try {
      await mkdir(dataDir, { recursive: true }); await mkdir(cwdDir, { recursive: true })
      const makeStore = (localDataDir: string) => new TerminalAttachmentStore({
        localDataDir,
        getNodeInfo: (nid) => (nid === 'local' ? { id: 'local', online: true, platform: process.platform === 'win32' ? 'win32' : 'linux' } : nid === 'remote-1' ? { id: 'remote-1', online: remoteOnline, platform: 'linux' } : undefined),
        scopedFs: makeFs,
        exec: async (_n, command) => { remoteExecs.push({ command }); return { exitCode: 0, stdout: command === 'sh' ? '/home/dev/.helmx/cache/terminal-attachments\n' : '', stderr: '' } },
        now: () => Date.UTC(2026, 11, 7, 12, 0, 0), randomHex: () => 'cafebabe',
      })
      const store = makeStore(dataDir)
      const localSess = makeTerminalSession({ id: 'term_local_1', cwd: cwdDir, presetId: 'agy', tmuxSessionName: 'term_local_1', ownerId: '112233445566' })
      const lr = await store.writeAttachment({ session: localSess, bytes: pdf, filename: '需求 文档 (v2).pdf', contentType: 'application/pdf', restricted: false })
      assert.ok(!lr.restricted && lr.mime === 'application/pdf' && lr.filename === '20261207-120000-cafebabe-需求_文档_v2.pdf' && lr.path.startsWith(join(dataDir, 'attachments', 'term_local_1')))
      assert.deepEqual(new Uint8Array(await readFile(lr.path)), pdf)
      assert.equal((await store.writeAttachment({ session: localSess, bytes: enc.encode('<svg/>'), filename: 'diagram.svg', contentType: 'image/svg+xml', restricted: false })).filename, '20261207-120000-cafebabe-diagram.svg')
      assert.equal((await store.writeAttachment({ session: localSess, bytes: new Uint8Array(0), filename: '.gitkeep', restricted: false })).size, 0)
      assert.equal((await store.writeAttachment({ session: localSess, bytes: png, restricted: false })).filename, 'paste-20261207-120000-cafebabe.png')

      const restrSess = { ...localSess, id: 'term_restricted_1' }
      const rr = await store.writeAttachment({ session: restrSess, bytes: pdf, filename: 'spec.md', contentType: 'text/markdown', restricted: true })
      assert.ok(rr.restricted && rr.path.startsWith(join(cwdDir, '.helmx', 'terminal-attachments', 'term_restricted_1.112233445566')))

      const remSess = { ...localSess, id: 'term_remote_1', nodeId: 'remote-1', cwd: '/srv/app' }
      const remR = await store.writeAttachment({ session: remSess, bytes: pdf, filename: 'logs.tar.gz', contentType: 'application/gzip', restricted: false })
      assert.ok(remR.path === '/home/dev/.helmx/cache/terminal-attachments/term_remote_1.112233445566/20261207-120000-cafebabe-logs.tar.gz' && remoteFiles.has(remR.path))

      remoteOnline = false; store.onNodeOffline('remote-1')
      await assert.rejects(() => store.writeAttachment({ session: remSess, bytes: pdf, filename: 'a.pdf', restricted: false }), isHelmxErr('node_offline', 409))
      await assert.rejects(() => store.writeAttachment({ session: { ...localSess, id: 'term_closed_race' }, bytes: pdf, filename: 'o.pdf', restricted: true, assertSessionStillOpen: () => { throw new HelmxError('not_found', 'Closed', 404) } }), isHelmxErr('not_found', 404))
      await assert.rejects(() => stat(join(cwdDir, '.helmx', 'terminal-attachments', 'term_closed_race')))

      remoteOnline = true
      const other = makeStore(join(baseDir, 'second'))
      const otherRestricted = { ...restrSess, ownerId: '665544332211' }
      const otherRemote = { ...remSess, ownerId: otherRestricted.ownerId }
      const peerFile = await other.writeAttachment({ session: otherRestricted, bytes: png, filename: 'spec.md', restricted: true })
      const peerRemote = await other.writeAttachment({ session: otherRemote, bytes: png, filename: 'logs.tar.gz', restricted: false })
      await store.cleanupSessions([localSess, restrSess, remSess])
      assert.deepEqual(new Uint8Array(await readFile(peerFile.path)), png)
      assert.deepEqual(remoteFiles.get(peerRemote.path), png)
      await other.cleanupSessions([otherRestricted, otherRemote])
      await assert.rejects(() => stat(lr.path))
      await assert.rejects(() => stat(rr.path))
      assert.ok(!remoteFiles.has(remR.path) && remoteExecs.some((c) => c.command === 'rmdir'))

      const [actDir, orphDir] = [join(store.localCacheRoot, 'term_active'), join(store.localCacheRoot, 'term_orphan')]
      await mkdir(actDir, { recursive: true }); await mkdir(orphDir, { recursive: true })
      await store.pruneLocalOrphans(new Set(['term_active']))
      await stat(actDir)
      await assert.rejects(() => stat(orphDir))
    } finally { await rm(baseDir, { recursive: true, force: true }) }
  })
})

// ===========================================================================
// 11. SP-6a Refactor Invariants: Re-exports, Auto-Titles, Duplicate, Redraw, Passive Input
// ===========================================================================

describe('SP-6a terminal backend refactor invariants', () => {
  it('re-exports actor symbols, allocates unique auto-titles atomically, duplicates with restrictToCwd, triggers redraw SIGCONT, and filters passive input', async () => {
    // 1. Re-exports
    const [actorMod, sessionMod, managerMod] = await Promise.all([import('../src/terminal/actor.js'), import('../src/terminal/actor-session.js'), import('../src/terminal/actor-manager.js')])
    assert.ok(actorMod.TerminalActor === sessionMod.TerminalActor && actorMod.TerminalManager === managerMod.TerminalManager && typeof actorMod.buildHydrationSnapshotPayload === 'function' && typeof actorMod.parseAgyModelsOutput === 'function')

    // 2. Auto-titles (pure + sequential/reuse/tombstone/long/concurrent/empty 400)
    assert.deepEqual([normalizeWorkspaceCwd('/work/proj///'), normalizeWorkspaceCwd('/'), extractTerminalFolderName('/work/proj/'), extractTerminalFolderName('/')], ['/work/proj', '/', 'proj', '/'])
    const [lb, ls] = [formatAutoTerminalTitle('Claude Code', 'a'.repeat(180)), formatAutoTerminalTitle('Claude Code', 'a'.repeat(180), 2)]
    assert.ok(lb.length <= 120 && ls.length <= 120 && lb !== ls && ls.startsWith('Claude Code #2 ('))
    assert.equal(allocateUniqueAutoTerminalTitle({ presetName: 'Agy #2 (dev)', cwd: '/work/helm', existingTitles: new Set(['Agy #2 (dev) (helm)']) }), 'Agy #2 (dev) #2 (helm)')

    const spawns = barrier<void>(3)
    const tp = makeFakeTmuxProvider({
      probeStdout: makeProbeStdout({ version: 'tmux 3.4', bins: { agy: true, claude: true } }),
      onCommand: (_c, _s, _p, reply) => { reply(); return true },
      async onExec(_n, cmd, args) {
        if (cmd === 'tmux' && args.includes('new-session')) {
          if (args.includes('/work/race')) await spawns.block()
          return args.includes('FAIL_ME=1') ? { stdout: '', stderr: 'fail', exitCode: 1 } : { stdout: '', stderr: '', exitCode: 0 }
        }
        return undefined
      },
    })
    await withManager(tp.provider, undefined, async ({ manager, sessionsDoc, launchDoc }) => {
      for (const bad of ['', '   ']) await assert.rejects(manager.create({ nodeId: 'local', cwd: '/work/helm', title: bad }), isHelmxErr('validation_error', 400))
      const [t1, t2, t3] = [await manager.create({ nodeId: 'local', cwd: '/work/helm' }), await manager.create({ nodeId: 'local', cwd: '/work/helm' }), await manager.create({ nodeId: 'local', cwd: '/work/helm' })]
      assert.deepEqual([t1.item.title, t2.item.title, t3.item.title], ['Shell (helm)', 'Shell #2 (helm)', 'Shell #3 (helm)'])
      await manager.close({ id: t2.item.id })
      assert.equal((await manager.create({ nodeId: 'local', cwd: '/work/helm' })).item.title, 'Shell #2 (helm)')

      sessionsDoc.set({ items: [...sessionsDoc.get().items, makeTerminalSession({ id: 'term_closing_ghost', cwd: '/work/ghost', title: 'Agy (ghost)', presetId: 'agy', ownerId: manager.ownerId, desiredState: 'closing' })] })
      assert.equal((await manager.create({ nodeId: 'local', cwd: '/work/ghost', presetId: 'agy' })).item.title, 'Agy (ghost)')

      const longCwd = `/work/${'very-long-directory-segment-'.repeat(5)}leaf`
      const [l1, l2] = [await manager.create({ nodeId: 'local', cwd: longCwd, presetId: 'claude' }), await manager.create({ nodeId: 'local', cwd: longCwd, presetId: 'claude' })]
      assert.ok(l1.item.title.length <= 120 && l2.item.title.length <= 120 && l1.item.title !== l2.item.title && l2.item.title.startsWith('Claude Code #2 ('))

      const race = { nodeId: 'local', cwd: '/work/race', presetId: 'agy' }
      const pA = manager.create({ ...race, requestId: 'req-a' })
      const pB = manager.create({ ...race, requestId: 'req-b' })
      const pF = manager.create({ ...race, env: { FAIL_ME: '1' }, requestId: 'req-fail' })
      await spawns.wait()
      spawns.resume()
      const [rA, rB] = await Promise.all([pA, pB])
      await assert.rejects(pF, isHelmxErr('terminal_create_failed'))
      assert.deepEqual([rA.item.title, rB.item.title].sort(), ['Agy #2 (race)', 'Agy (race)'])

      // 3. duplicate() preserving preset/model/launch/conversationId + restrictToCwd + 404
      const orig = await manager.create({ nodeId: 'local', cwd: '/workspace/proj', presetId: 'agy', model: 'gemini-4-neon-high', env: { CUSTOM_FLAG: 'yes' }, conversationId: 7 })
      const dup1 = await manager.duplicate({ id: orig.item.id, requestId: 'dup-req-1' })
      assert.deepEqual([dup1.deduplicated, dup1.item.title, dup1.item.model, dup1.item.conversationId], [false, 'Agy #2 (proj)', 'gemini-4-neon-high', 7])
      assert.deepEqual(launchDoc.get().sessions[dup1.item.id], { command: 'agy', args: ['--model', 'gemini-4-neon-high'], env: { CUSTOM_FLAG: 'yes' } })
      const dupRetry = await manager.duplicate({ id: orig.item.id, requestId: 'dup-req-1' })
      assert.deepEqual([dupRetry.deduplicated, dupRetry.item.id], [true, dup1.item.id])
      const rScope = { restricted: true, conversationNodeId: 'local', conversationCwd: '/workspace/other' }
      await assert.rejects(manager.duplicate({ id: orig.item.id }, rScope), isHelmxErr('path_outside_workspace', 403))
      const customCmd = await manager.create({ nodeId: 'local', cwd: '/workspace/other', command: '/usr/local/bin/custom-admin-tool' })
      await assert.rejects(manager.duplicate({ id: customCmd.item.id }, rScope), isHelmxErr('path_outside_workspace', 403))
      await assert.rejects(manager.duplicate({ id: 'term_nonexistent' }), isHelmxErr('not_found', 404))
    })

    // 4. triggerRedraw sends SIGCONT for non-shell root pane PID only
    const runRedraw = async (presetId: string, panePid: number) => {
      const preset = BUILTIN_TERMINAL_PRESETS.find((p) => p.id === presetId)!
      const sent: string[] = []
      const { withActor, execCalls } = makeFakeTmuxProvider({
        getNodeInfo: (id) => ({ id, online: true, platform: 'linux' }),
        paneMeta: tmuxPaneMetaLine({ paneId: '%1', width: 120, height: 32, fgCmd: preset.command ?? 'zsh', panePid }),
        onCommand(line) { sent.push(line); return false },
      })
      return withActor({ session: { id: `redraw_${presetId}`, presetId }, preset, launch: preset.command ? { command: preset.command, args: [...(preset.args ?? [])] } : undefined, capabilities: { supportsSubscription: true }, debounceMs: 0 }, async (actor) => {
        execCalls.length = 0
        sent.length = 0
        await actor.triggerRedraw()
        return { execCalls, sent }
      })
    }
    const agyR = await runRedraw('agy', 42424)
    assert.ok(agyR.execCalls.some((c) => c.command === 'kill' && c.args[0] === '-CONT' && c.args[1] === '42424') && agyR.sent.some((c) => c.startsWith('refresh-client -C ')))
    assert.equal((await runRedraw('shell', 51515)).execCalls.some((c) => c.command === 'kill' && c.args[0] === '-CONT'), false)

    // 5. isPassiveTerminalInput + TerminalActor lastActivityAt / runtime broadcast
    for (const [inp, exp] of [
      [{ text: '\x1b[I' }, true], [{ text: '\x1b[O' }, true], [{ text: '\x1b[<64;10;5M' }, true],
      [{ text: '\x1b[<35;12;8M' }, true], [{ text: '\x1b[?1;2c' }, true], [{ text: '\x1b[1;1R' }, true],
      [{ text: 'ls\n' }, false], [{ text: '\x1b[I', enter: true }, false], [{ keys: ['Enter'] }, false],
    ] as Array<[Parameters<typeof isPassiveTerminalInput>[0], boolean]>) assert.equal(isPassiveTerminalInput(inp), exp)

    let nowMs = 1_700_000_010_000
    const pp = makeFakeTmuxProvider({
      getNodeInfo: (id) => ({ id, online: true, platform: 'linux' }),
      paneMeta: tmuxPaneMetaLine({ paneId: '%1', width: 80, height: 24, fgCmd: 'zsh', title: 'zsh', panePid: 4000 }),
      captureBody: () => '$ ',
    })
    const cl = new FakeChannelClient()
    const rFrames = () => cl.jsonMessages.filter((m): m is Extract<TerminalServerControlMessage, { type: 'runtime' }> => m.type === 'runtime')
    await pp.withActor({ session: { id: 't-shell-act' }, capabilities: { supportsSubscription: true, supportsPauseAfter: true }, now: () => nowMs }, async (pa, pipe) => {
      pa.attachClient(cl, { cols: 80, rows: 24 })
      await waitForCondition(() => rFrames().length >= 1, 1_000)
      const before = rFrames().length
      assert.equal(pa.getDetailedRuntime().lastActivityAt, undefined)
      nowMs += 5_000
      await pa.sendInput({ text: '\x1b[I', humanInteraction: true })
      pipe.stdout.write('%output %1 \x1b[?25h\n')
      assert.deepEqual([pa.getDetailedRuntime().lastActivityAt, rFrames().length], [undefined, before])
      nowMs += 5_000
      await pa.sendInput({ text: 'ls', enter: true, humanInteraction: true })
      assert.deepEqual([pa.getDetailedRuntime().lastActivityAt, rFrames().length, rFrames().at(-1)?.detail.lastActivityAt], [nowMs, before + 1, nowMs])
    })
  })
})
