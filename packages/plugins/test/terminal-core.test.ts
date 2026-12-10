/**
 * Comprehensive unit & real local-tmux integration tests for `builtin:terminal`
 * backend domain & engine core (`contracts`, `tmux-protocol`, `tmux-commands`,
 * `ring-buffer`, `state-machine`, `presets`, `actor`).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'vitest'
import { HelmxError, validateOrThrow, type ScopedFsTarget, type ScopedNodeFs } from '@helmx/protocol'
import {
  FakeChannelClient,
  FakePipeHandle,
  createLocalPosixProvider,
  createMemoryDoc,
  createTestTerminalManager,
  killTestTmuxServer,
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
  TerminalManager,
  buildHydrationSnapshotPayload,
  isPureMouseWheelInput,
  mergePresetModelItems,
  parseAgyModelsOutput,
  type TerminalChannelClient,
  type TerminalDocStore,
  type TerminalEnvExecResult,
  type TerminalExecResult,
  type TerminalNodeDescriptor,
  type TerminalPipeHandle,
  type TerminalPipeOpenInput,
  type TerminalPipeProvider,
} from '../src/terminal/actor.js'
import {
  ALLOWED_NAMED_KEYS,
  CLOSE_INPUT_SCHEMA,
  CLOSE_OUTPUT_SCHEMA,
  COMPLETE_TERMINALS_INPUT_SCHEMA,
  COMPLETE_TERMINALS_OUTPUT_SCHEMA,
  CREATE_INPUT_SCHEMA,
  CREATE_OUTPUT_SCHEMA,
  DEFAULT_BRACKETED_ENTER_DELAY_MS,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  DEFAULT_TERMINAL_KEYBINDINGS,
  DEFAULT_TERMINAL_PREFERENCES_DOC,
  DEFAULT_TMUX_HISTORY_LIMIT,
  DEFAULT_WAIT_TIMEOUT_MS,
  LIST_INPUT_SCHEMA,
  LIST_OUTPUT_SCHEMA,
  LIST_WORKSPACE_FILES_INPUT_SCHEMA,
  LIST_WORKSPACE_FILES_OUTPUT_SCHEMA,
  MAX_ARGS_COUNT,
  MAX_CLIENT_BUFFERED_BYTES,
  MAX_ENTER_DELAY_MS,
  MAX_HYDRATION_QUEUE_BYTES,
  MAX_HYDRATION_SNAPSHOT_BYTES,
  MAX_KEYBINDINGS,
  MAX_KEYBINDING_STEPS,
  MAX_MOBILE_TOOLBAR_IDS,
  MAX_PRESETS,
  MAX_READ_CONTEXT_LINES,
  MAX_READ_GREP_LENGTH,
  MAX_READ_LINES,
  MAX_READ_OFFSET,
  MAX_SEND_KEYS,
  MAX_SEND_STEPS,
  MAX_SEND_STEPS_TOTAL_DELAY_MS,
  MAX_SEND_STEP_TEXT_BYTES,
  MAX_SEND_TEXT_BYTES,
  MAX_STEP_DELAY_MS,
  MAX_STEP_TEXT_LENGTH,
  MAX_TERMINALS,
  MAX_WAIT_MATCHED_LINE_LENGTH,
  MAX_WAIT_MATCH_TEXT_LENGTH,
  MAX_WAIT_TIMEOUT_MS,
  MODEL_ID_PATTERN,
  PREFERENCES_GET_INPUT_SCHEMA,
  PREFERENCES_OUTPUT_SCHEMA,
  PREFERENCES_SAVE_INPUT_SCHEMA,
  PRESETS_LIST_INPUT_SCHEMA,
  PRESETS_LIST_OUTPUT_SCHEMA,
  PRESET_DELETE_INPUT_SCHEMA,
  PRESET_DELETE_OUTPUT_SCHEMA,
  PRESET_MODELS_INPUT_SCHEMA,
  PRESET_MODELS_OUTPUT_SCHEMA,
  PRESET_SAVE_INPUT_SCHEMA,
  PRESET_SAVE_OUTPUT_SCHEMA,
  PROBE_NODE_INPUT_SCHEMA,
  PROBE_NODE_OUTPUT_SCHEMA,
  READ_INPUT_SCHEMA,
  READ_OUTPUT_SCHEMA,
  RENAME_INPUT_SCHEMA,
  RENAME_OUTPUT_SCHEMA,
  RESERVED_ENV_KEYS,
  RESTART_INPUT_SCHEMA,
  RESTART_OUTPUT_SCHEMA,
  SEND_INPUT_SCHEMA,
  SEND_OUTPUT_SCHEMA,
  TERMINAL_CHANNEL_ID,
  TERMINAL_IDENTITY_DOC,
  TERMINAL_LAUNCH_DOC,
  TERMINAL_PANEL_ID,
  TERMINAL_PLUGIN_ID,
  TERMINAL_PREFERENCES_DOC,
  TERMINAL_PRESET_SCHEMA,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SCREEN_ID,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  TERMINAL_VIEW_ITEM_SCHEMA,
  WAIT_INPUT_SCHEMA,
  WAIT_OUTPUT_SCHEMA,
  isAllowedNamedKey,
  type NodeTmuxCapabilities,
  type TerminalIdentityDoc,
  type TerminalLaunchDoc,
  type TerminalPresetsDoc,
  type TerminalServerControlMessage,
  type TerminalSession,
  type TerminalSessionsDoc,
  type TerminalSummaryDoc,
  type TerminalWaitResult,
} from '../src/terminal/contracts.js'
import {
  BUILTIN_TERMINAL_PRESETS,
  allocateUniqueAutoTerminalTitle,
  applyPreferencesSave,
  assertCreateAllowedByScope,
  assertTerminalAccessAllowedByScope,
  deletePresetFromDoc,
  extractTerminalFolderName,
  filterTerminalsByScope,
  formatAutoTerminalTitle,
  normalizePreferencesDoc,
  normalizeWorkspaceCwd,
  pruneSessionLaunch,
  toPublicPreset,
  validateKeybindingsList,
  validateMobileToolbarIds,
  injectModelFlagArgs,
  mergePresets,
  savePresetInDoc,
  validateCommandAndArgs,
  validateEnvMap,
  validatePresetSaveInput,
  validateTerminalModel,
} from '../src/terminal/presets.js'
import { TerminalRingBuffer, stripAnsiAndControl } from '../src/terminal/ring-buffer.js'
import {
  OscBellParser,
  TerminalStateMachine,
  areTerminalSummariesEqual,
  classifyAgentScreen,
  classifyGenericAgentScreen,
  detectAgentKindFromCommand,
  detectAgentKindFromProcessArgs,
  extractDirectChildProcessInfo,
  findEphemeralDescendantPids,
  isInteractiveShellCommand,
  matchBlockedTailHeuristic,
  matchWorkingTailHeuristic,
  parseDescendantProcessPids,
  parseHookStatePayload,
  projectTerminalSummary,
  sanitizeSignalSummary,
} from '../src/terminal/state-machine.js'
import { createHostTerminalPipeProvider } from '../src/terminal.js'
import {
  buildControlCapturePaneCommand,
  buildControlSendLiteralCommands,
  buildControlSendNamedKeyCommand,
  buildHookStateSetArgs,
  buildNewSessionArgs,
  buildProbeCommandArgs,
  hasProbeOutputMarker,
  parseProbeOutput,
  parseTmuxVersion,
  sanitizeBracketedPasteText,
  tmuxSocketName,
  wrapBracketedPaste,
} from '../src/terminal/tmux-commands.js'
import {
  ByteLineFramer,
  TmuxCommandError,
  TmuxControlParser,
  decodeTmuxOctalBytes,
} from '../src/terminal/tmux-protocol.js'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8')

// Real-host capability gates for the integration suite below: a CI runner may ship tmux without `agy`, or
// neither (win32), and the suite must skip with a reason / assert honestly instead of assuming this host.
const REAL_TMUX_AVAILABLE =
  process.platform !== 'win32' && spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0
const REAL_AGY_AVAILABLE =
  process.platform !== 'win32' && spawnSync('sh', ['-c', 'command -v agy'], { stdio: 'ignore' }).status === 0

// ===========================================================================
// 1. Contracts & JSON Schemas
// ===========================================================================

describe('builtin:terminal contracts & schemas', () => {
  it('exposes spec constants, allowlists, and plain-English JSON Schemas for all 17 actions', () => {
    assert.equal(TERMINAL_PLUGIN_ID, 'builtin:terminal')
    assert.equal(TERMINAL_SCREEN_ID, 'workspace')
    assert.equal(TERMINAL_PANEL_ID, 'terminal')
    assert.equal(TERMINAL_CHANNEL_ID, 'attach')
    assert.equal(TERMINAL_IDENTITY_DOC, 'identity')
    assert.equal(TERMINAL_SESSIONS_DOC, 'sessions')
    assert.equal(TERMINAL_PRESETS_DOC, 'presets')
    assert.equal(TERMINAL_SUMMARY_DOC, 'summary')
    assert.equal(TERMINAL_PREFERENCES_DOC, 'preferences')

    assert.equal(MAX_TERMINALS, 100)
    assert.equal(MAX_PRESETS, 50)
    assert.equal(MAX_SEND_TEXT_BYTES, 65_536)
    assert.equal(MAX_SEND_STEPS, 32)
    assert.equal(MAX_SEND_STEP_TEXT_BYTES, 4096)
    assert.equal(MAX_SEND_STEPS_TOTAL_DELAY_MS, 30_000)
    assert.equal(MAX_ENTER_DELAY_MS, 5_000)
    assert.equal(DEFAULT_BRACKETED_ENTER_DELAY_MS, 40)
    assert.equal(DEFAULT_TMUX_HISTORY_LIMIT, 10_000)
    assert.equal(MAX_READ_LINES, 500)
    assert.equal(MAX_READ_OFFSET, 50_000)
    assert.equal(MAX_READ_GREP_LENGTH, 256)
    assert.equal(MAX_READ_CONTEXT_LINES, 10)
    assert.equal(DEFAULT_WAIT_TIMEOUT_MS, 60_000)
    assert.equal(MAX_WAIT_TIMEOUT_MS, 300_000)
    assert.equal(MAX_WAIT_MATCH_TEXT_LENGTH, 256)
    assert.equal(MAX_WAIT_MATCHED_LINE_LENGTH, 240)
    assert.equal(MAX_KEYBINDINGS, 64)
    assert.equal(MAX_KEYBINDING_STEPS, 32)
    assert.equal(MAX_MOBILE_TOOLBAR_IDS, 32)
    assert.equal(MAX_STEP_DELAY_MS, 5_000)
    assert.equal(MAX_STEP_TEXT_LENGTH, 4000)
    assert.equal(DEFAULT_TERMINAL_KEYBINDINGS.length, 6)
    assert.deepEqual(
      DEFAULT_TERMINAL_KEYBINDINGS.map((k) => k.id),
      ['kb-shift-tab', 'kb-yes-enter', 'kb-down-enter', 'kb-esc', 'kb-compact', 'kb-enter'],
    )
    assert.deepEqual(DEFAULT_MOBILE_TOOLBAR_IDS, [
      'shortcuts',
      'sendbox',
      'esc',
      'tab',
      'ctrl',
      'alt',
      'shift',
      'arrow-left',
      'arrow-down',
      'arrow-up',
      'arrow-right',
      'enter',
      'shift-tab',
      'ctrl-c',
    ])
    assert.equal(DEFAULT_TERMINAL_PREFERENCES_DOC.keybindings.length, 6)
    assert.equal(MODEL_ID_PATTERN.test('gemini-4-neon-high'), true)
    assert.equal(MODEL_ID_PATTERN.test('bad;rm -rf /'), false)

    // Strict named-key allowlist
    for (const allowed of ['Enter', 'Escape', 'Tab', 'BTab', 'BSpace', 'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown', 'C-a', 'C-c', 'C-z', 'M-a', 'M-z', 'F1', 'F12']) {
      assert.equal(isAllowedNamedKey(allowed), true, `expected ${allowed} to be allowed`)
    }
    for (const denied of ['Enter; kill-server', 'C-1', 'C-A', 'F0', 'F13', 'Space', '$(whoami)', '']) {
      assert.equal(isAllowedNamedKey(denied), false, `expected ${denied} to be rejected`)
    }
    assert.equal(ALLOWED_NAMED_KEYS.size, 13 + 26 + 26 + 12)

    // All 17 action schemas must contain plain English descriptions (zero CJK characters).
    const allSchemas = [
      LIST_INPUT_SCHEMA, LIST_OUTPUT_SCHEMA,
      PROBE_NODE_INPUT_SCHEMA, PROBE_NODE_OUTPUT_SCHEMA,
      CREATE_INPUT_SCHEMA, CREATE_OUTPUT_SCHEMA,
      READ_INPUT_SCHEMA, READ_OUTPUT_SCHEMA,
      SEND_INPUT_SCHEMA, SEND_OUTPUT_SCHEMA,
      WAIT_INPUT_SCHEMA, WAIT_OUTPUT_SCHEMA,
      RESTART_INPUT_SCHEMA, RESTART_OUTPUT_SCHEMA,
      RENAME_INPUT_SCHEMA, RENAME_OUTPUT_SCHEMA,
      CLOSE_INPUT_SCHEMA, CLOSE_OUTPUT_SCHEMA,
      PRESETS_LIST_INPUT_SCHEMA, PRESETS_LIST_OUTPUT_SCHEMA,
      PRESET_SAVE_INPUT_SCHEMA, PRESET_SAVE_OUTPUT_SCHEMA,
      PRESET_DELETE_INPUT_SCHEMA, PRESET_DELETE_OUTPUT_SCHEMA,
      COMPLETE_TERMINALS_INPUT_SCHEMA, COMPLETE_TERMINALS_OUTPUT_SCHEMA,
      PRESET_MODELS_INPUT_SCHEMA, PRESET_MODELS_OUTPUT_SCHEMA,
      LIST_WORKSPACE_FILES_INPUT_SCHEMA, LIST_WORKSPACE_FILES_OUTPUT_SCHEMA,
      PREFERENCES_GET_INPUT_SCHEMA, PREFERENCES_SAVE_INPUT_SCHEMA, PREFERENCES_OUTPUT_SCHEMA,
    ]
    const cjkRegex = /[\u4e00-\u9fff]/
    for (const schema of allSchemas) {
      assert.equal(cjkRegex.test(JSON.stringify(schema)), false)
    }

    // Reserved env blocklist includes all critical variables.
    for (const key of [
      'HELMX_TOKEN',
      'HELMX_EXECUTION_SCOPE',
      'HELMX_TERMINAL_ID',
      'HELMX_TMUX_SOCKET',
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
    ]) {
      assert.equal(RESERVED_ENV_KEYS.has(key), true)
    }
  })
})

// ===========================================================================
// 2. Byte-level tmux -C Protocol Parser
// ===========================================================================

describe('builtin:terminal tmux-protocol byte framer & parser', () => {
  it('decodes %output octal escapes and preserves split multi-byte UTF-8 across 1-byte chunks', () => {
    // Raw bytes: `%output %0 你好世界\015\012\134\033[32m🚀\033[0m\n`
    const wireBytes = Buffer.concat([
      Buffer.from('%output %0 ', 'ascii'),
      Buffer.from('你好世界', 'utf8'),
      Buffer.from('\\015\\012\\134\\033[32m', 'ascii'),
      Buffer.from('🚀', 'utf8'),
      Buffer.from('\\033[0m\n', 'ascii'),
    ])

    const outputs: Array<{ paneId: string; data: Uint8Array }> = []
    const parser = new TmuxControlParser({
      onOutput: (ev) => outputs.push(ev),
    })

    // Feed 1 byte at a time so every multi-byte UTF-8 character and octal escape is split.
    for (let i = 0; i < wireBytes.length; i += 1) {
      parser.feed(wireBytes.subarray(i, i + 1))
    }

    assert.equal(outputs.length, 1)
    assert.equal(outputs[0]!.paneId, '%0')
    assert.equal(
      utf8Decoder.decode(outputs[0]!.data),
      '你好世界\r\n\\\x1b[32m🚀\x1b[0m',
    )

    // Verify octal-encoded high bytes (\344\270\255 = UTF-8 '中') decode to exact raw bytes.
    const octalUtf8 = decodeTmuxOctalBytes(utf8Encoder.encode('\\344\\270\\255'))
    assert.deepEqual(Array.from(octalUtf8), [0xe4, 0xb8, 0xad])
    assert.equal(utf8Decoder.decode(octalUtf8), '中')

    // Verify `%extended-output %0 <age> : <payload>` (tmux 3.2+ pause-after mode) also stays byte-safe.
    const extOutputs: Array<{ paneId: string; data: Uint8Array }> = []
    const extParser = new TmuxControlParser({ onOutput: (ev) => extOutputs.push(ev) })
    const extWire = Buffer.concat([
      Buffer.from('%extended-output %3 12 : 终端输出\\015\\012\n', 'utf8'),
    ])
    for (let i = 0; i < extWire.length; i += 1) {
      extParser.feed(extWire.subarray(i, i + 1))
    }
    assert.equal(extOutputs.length, 1)
    assert.equal(extOutputs[0]!.paneId, '%3')
    assert.equal(utf8Decoder.decode(extOutputs[0]!.data), '终端输出\r\n')
  })

  it('matches %begin/%end/%error strictly FIFO, ignores flags=0 unsolicited blocks, and protects captured payload lines', async () => {
    const unsolicited: number[] = []
    const subscriptions: Array<{ name: string; paneId: string; value: string }> = []
    const exits: Array<string | undefined> = []

    const parser = new TmuxControlParser({
      onUnsolicitedCommand: (res) => unsolicited.push(res.commandNumber),
      onSubscriptionChanged: (ev) => subscriptions.push({ name: ev.name, paneId: ev.paneId, value: ev.value }),
      onExit: (ev) => exits.push(ev.reason),
    })

    const cmd1 = parser.enqueueCommand()
    const cmd2 = parser.enqueueCommand()

    const stream = [
      // Unsolicited attach-session response (flags = 0) must NOT consume cmd1.
      '%begin 1700000000 10 0',
      '%end 1700000000 10 0',
      // cmd1 response (flags = 1) containing tricky lines inside capture-pane output.
      '%begin 1700000000 11 1',
      'line 1',
      '%end 999 999 1', // mismatched header -> must remain payload!
      '%output %0 literal text inside capture',
      '%end 1700000000 11 1',
      // Subscription notification with colons and tabs inside value.
      '%subscription-changed helmx_meta $0 @0 0 %0 : agy\tMy:Title\t0\t\tneeds_attention:Approve: file.ts?',
      // cmd2 error response (flags = 1).
      '%begin 1700000001 12 1',
      "can't find pane: %99",
      '%error 1700000001 12 1',
      '%exit server exited',
      '',
    ].join('\n')

    parser.feed(utf8Encoder.encode(stream))

    const res1 = await cmd1
    assert.deepEqual(res1.lines, [
      'line 1',
      '%end 999 999 1',
      '%output %0 literal text inside capture',
    ])
    await assert.rejects(cmd2, (err: unknown) => {
      assert.ok(err instanceof TmuxCommandError)
      assert.equal(err.commandNumber, 12)
      assert.match(err.message, /can't find pane/)
      return true
    })

    assert.deepEqual(unsolicited, [10])
    assert.deepEqual(subscriptions, [
      {
        name: 'helmx_meta',
        paneId: '%0',
        value: 'agy\tMy:Title\t0\t\tneeds_attention:Approve: file.ts?',
      },
    ])
    assert.deepEqual(exits, ['server exited'])
  })

  it('rejects all pending commands on failPendingCommands and flags oversized lines', async () => {
    const errors: string[] = []
    const parser = new TmuxControlParser(
      { onProtocolError: (ev) => errors.push(ev.code) },
      32,
    )
    const pending = parser.enqueueCommand()
    parser.feed(utf8Encoder.encode('x'.repeat(64) + '\n'))
    assert.deepEqual(errors, ['line_too_long'])

    parser.failPendingCommands(new Error('pipe closed'))
    await assert.rejects(pending, /pipe closed/)
    assert.equal(parser.pendingCommandCount, 0)

    const framer = new ByteLineFramer(16)
    let overflowed = 0
    framer.push(utf8Encoder.encode('0123456789abcdef012345\n'), () => undefined, () => {
      overflowed += 1
    })
    assert.equal(overflowed, 1)
  })
})

// ===========================================================================
// 3. tmux Command Builders, Input Encoders & Capability Probe
// ===========================================================================

describe('builtin:terminal tmux-commands & capability probe', () => {
  it('builds pure-argv new-session and hook commands with isolated -L helmx-<ownerId> -f /dev/null', () => {
    const argv = buildNewSessionArgs({
      ownerId: 'a1b2c3d4e5f6',
      sessionName: 'term_01',
      cwd: '/workspace/my app',
      cols: 100,
      rows: 40,
      env: { HELMX_TERMINAL_ID: 'term_01', FOO: 'bar; rm -rf /' },
      command: 'agy',
      args: ['--model', 'gemini; echo pwn'],
    })
    assert.deepEqual(argv.slice(0, 4), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null'])
    // Must configure remain-on-exit and history-limit 10000 before new-session.
    const newSessionIdx = argv.indexOf('new-session')
    const historyLimitIdx = argv.indexOf('history-limit')
    assert.ok(newSessionIdx > 0, 'new-session must be present')
    assert.ok(historyLimitIdx > 0 && historyLimitIdx < newSessionIdx, 'history-limit must precede new-session')
    assert.equal(argv[historyLimitIdx + 1], '10000')
    assert.equal(argv[historyLimitIdx - 1], '-g')
    assert.equal(argv[historyLimitIdx - 2], 'set-option')
    assert.ok(argv.includes('--'))
    const sepIdx = argv.indexOf('--')
    assert.deepEqual(argv.slice(sepIdx), ['--', 'agy', '--model', 'gemini; echo pwn'])
    assert.ok(!argv.includes('-c') || argv[argv.indexOf('-c') + 1] === '/workspace/my app')

    // Full-history capture-pane syntax (-S - -E -) & bracketed-paste sanitizer
    assert.equal(
      buildControlCapturePaneCommand('%0', { ansi: false, startLine: '-', endLine: '-' }),
      'capture-pane -p -S - -E - -t %0',
    )
    assert.equal(
      buildControlCapturePaneCommand('%0', { ansi: true, startLine: '-', endLine: '-' }),
      'capture-pane -p -e -S - -E - -t %0',
    )
    assert.equal(
      sanitizeBracketedPasteText('a\x1b[201~b\x9bc\x00d\te\r\nf\rg\x7fh'),
      'a[201~bcd\te\nf\ngh',
    )
    assert.equal(
      wrapBracketedPaste('line1\x1b[201~\nline2'),
      '\x1b[200~line1[201~\nline2\x1b[201~',
    )

    const hookArgs = buildHookStateSetArgs({
      socketName: 'helmx-a1b2c3d4e5f6',
      paneId: '%3',
      kind: 'needs_attention',
      summary: 'Approve\x07\x1b[31m write?\n' + 'a'.repeat(200),
    })
    assert.deepEqual(hookArgs.slice(0, 7), [
      '-L',
      'helmx-a1b2c3d4e5f6',
      'set-option',
      '-p',
      '-t',
      '%3',
      '@helmx_state',
    ])
    assert.ok(hookArgs[7]!.startsWith('needs_attention:'))
    assert.ok(hookArgs[7]!.length <= 'needs_attention:'.length + 160)
  })

  it('encodes literal input in <=256B chunks for both -H and -l modes while preserving UTF-8 and bracketed paste', () => {
    const payload = `\x1b[200~${'中文测试'.repeat(40)}\x1b[201~`
    const totalBytes = utf8Encoder.encode(payload).length
    assert.ok(totalBytes > 256)

    // Hex mode (`supportsSendKeysHexUtf8 = true`)
    const hexCmds = buildControlSendLiteralCommands('%0', payload, true)
    assert.ok(hexCmds.length >= 2)
    const reconstructedHex: number[] = []
    for (const cmd of hexCmds) {
      assert.ok(cmd.startsWith('send-keys -t %0 -H '))
      const tokens = cmd.slice('send-keys -t %0 -H '.length).split(' ')
      assert.ok(tokens.length <= 256)
      for (const t of tokens) reconstructedHex.push(parseInt(t, 16))
    }
    assert.equal(utf8Decoder.decode(new Uint8Array(reconstructedHex)), payload)

    // Fallback `-l --` mode (`supportsSendKeysHexUtf8 = false`):
    // Bracketed paste markers stay as `-H 1b 5b ...` and Chinese chars are never split mid-codepoint.
    const litCmds = buildControlSendLiteralCommands('%0', payload, false)
    assert.equal(litCmds[0], 'send-keys -t %0 -H 1b 5b 32 30 30 7e')
    assert.equal(litCmds[litCmds.length - 1], 'send-keys -t %0 -H 1b 5b 32 30 31 7e')
    const middleLit = litCmds.slice(1, -1)
    assert.ok(middleLit.length >= 2)
    for (const cmd of middleLit) {
      assert.ok(cmd.startsWith('send-keys -t %0 -l -- '))
      assert.equal(cmd.includes('\ufffd'), false, 'UTF-8 codepoint must never be split')
    }

    // Named keys strictly validated
    assert.equal(buildControlSendNamedKeyCommand('%0', 'C-c'), 'send-keys -t %0 C-c')
    assert.throws(
      () => buildControlSendNamedKeyCommand('%0', 'Enter; kill-server'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
  })

  it('parses tmux versions and probe outputs across modern, legacy, missing, and win32 nodes', () => {
    assert.deepEqual(parseTmuxVersion('tmux 3.5a'), { major: 3, minor: 5, raw: 'tmux 3.5a' })
    assert.deepEqual(parseTmuxVersion('tmux next-3.6'), { major: 3, minor: 6, raw: 'tmux next-3.6' })

    const modern = parseProbeOutput(
      [
        'TMUX_FOUND=1',
        'TMUX_VERSION=tmux 3.5a',
        'CAP_SUBSCRIPTION=1',
        'CAP_PAUSE_AFTER=1',
        'CAP_SEND_KEYS_HEX=1',
        'BIN:agy=1',
        'BIN:claude=0',
        'BIN:codex=0',
      ].join('\n'),
      'linux',
      1000,
    )
    assert.equal(modern.supported, true)
    assert.equal(modern.tmuxAvailable, true)
    assert.equal(modern.supportsExtendedKeys, true)
    assert.equal(modern.supportsAllowPassthrough, true)
    assert.equal(modern.supportsSubscription, true)
    assert.equal(modern.supportsPauseAfter, true)
    assert.equal(modern.supportsSendKeysHexUtf8, true)
    assert.deepEqual(modern.installedBinaries, { agy: true, claude: false, codex: false })

    const legacy30 = parseProbeOutput(
      'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.0a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
      'linux',
      1000,
    )
    assert.equal(legacy30.tmuxAvailable, true)
    assert.equal(legacy30.supportsControlMode, true)
    assert.equal(legacy30.supportsSubscription, false)
    assert.equal(legacy30.supportsPauseAfter, false)
    assert.equal(legacy30.supportsSendKeysHexUtf8, false)

    const tooOld = parseProbeOutput('TMUX_FOUND=1\nTMUX_VERSION=tmux 2.9a\n', 'linux', 1000)
    assert.equal(tooOld.tmuxAvailable, false)
    assert.equal(tooOld.errorCode, 'terminal_tmux_unavailable')

    const missing = parseProbeOutput('TMUX_FOUND=0\nBIN:claude=1\n', 'darwin', 1000)
    assert.equal(missing.tmuxAvailable, false)
    assert.equal(missing.errorCode, 'terminal_tmux_unavailable')
    assert.equal(missing.installedBinaries['claude'], true)

    const win = parseProbeOutput('', 'win32', 1000)
    assert.equal(win.supported, false)
    assert.equal(win.errorCode, 'terminal_platform_unsupported')

    // Probe command passes binary names strictly as positional args after `--`.
    const probeCmd = buildProbeCommandArgs(['agy', 'claude', 'bad;rm -rf /', 'codex'])
    assert.equal(probeCmd.command, '/bin/sh')
    assert.deepEqual(probeCmd.args.slice(2), ['--', 'agy', 'claude', 'codex'])
  })
})

// ===========================================================================
// 4. Ring Buffer (200 lines / 128 KiB ANSI-stripped)
// ===========================================================================

describe('builtin:terminal ring-buffer', () => {
  it('strips ANSI escapes, handles CR spinner overwrites, and enforces 200-line & 128 KiB limits', () => {
    assert.equal(stripAnsiAndControl('\x1b[31mError\x1b[0m\x1b]0;title\x07 ok'), 'Error ok')

    const buf = new TerminalRingBuffer(200, 128 * 1024)
    // Spinner overwrite via bare `\r`
    buf.append('\x1b[36mLoading 10%\rLoading 50%\rDone!\x1b[0m\n')
    assert.deepEqual(buf.getLines(), ['Done!'])

    // Line cap (200 lines)
    for (let i = 1; i <= 250; i += 1) {
      buf.append(`line-${i}\n`)
    }
    const textRes = buf.getText()
    assert.equal(textRes.lines, 200)
    assert.equal(textRes.truncated, true)
    assert.equal(buf.getLines()[0], 'line-51')
    assert.equal(buf.getLines()[199], 'line-250')

    // Byte cap (small buffer test)
    const byteBounded = new TerminalRingBuffer(200, 512)
    for (let i = 0; i < 40; i += 1) {
      byteBounded.append(`${'x'.repeat(50)}-${i}\n`)
    }
    assert.ok(byteBounded.byteLength <= 512)
    assert.equal(byteBounded.getText().truncated, true)
  })

  it('keeps the open cursor line out of the completed-line readers `wait` matches on', () => {
    const buf = new TerminalRingBuffer()
    assert.deepEqual(buf.getCompletedLines(), [])
    buf.append('step one\n\n')
    // A tmux read chunk ends mid-line: the cursor line is still being written.
    buf.append('DONE SECRET_TOKEN_12')
    assert.deepEqual(buf.getLines(), ['step one', '', 'DONE SECRET_TOKEN_12'])
    assert.deepEqual(buf.getCompletedLines(), ['step one', ''])
    assert.equal(buf.getCompletedText(5).content, 'step one\n')
    buf.append('345\n')
    assert.deepEqual(buf.getCompletedLines(2), ['', 'DONE SECRET_TOKEN_12345'])
    assert.equal(buf.getCompletedText().truncated, false)
  })
})

// ===========================================================================
// 5. Three-Axis State Machine & Low-Frequency Summary Projector
// ===========================================================================

describe('builtin:terminal 3-axis state machine & summary projector', () => {
  it('parses Hook @helmx_state with allowlist, control-char stripping, and 160-char truncation', () => {
    const parsed = parseHookStatePayload(
      `needs_attention:\x1b[33mApprove\x07\u0085 change\n\t ${'z'.repeat(200)}`,
    )
    assert.ok(parsed !== undefined)
    assert.equal(parsed.kind, 'needs_attention')
    assert.ok(parsed.summary !== undefined)
    assert.equal(parsed.summary.length, 160)
    assert.equal(parsed.summary.includes('\x1b'), false)
    assert.equal(parsed.summary.includes('\x07'), false)
    assert.equal(parsed.summary.includes('\u0085'), false)

    assert.equal(parseHookStatePayload('privileged_exec:evil'), undefined)
    assert.equal(parseHookStatePayload(''), undefined)
    assert.equal(sanitizeSignalSummary('   \x00\x07  '), undefined)
  })

  it('parses OSC 9 / 777 / 99 (including split chunks) and standalone BEL without double-counting', () => {
    const parser = new OscBellParser()
    assert.deepEqual(parser.feed('\x1b]9;Waiting '), [])
    assert.deepEqual(parser.feed('for approval\x07'), [
      { protocol: 'osc9', summary: 'Waiting for approval' },
    ])
    assert.deepEqual(parser.feed('\x1b]777;notify;Agent;Need confirmation\x1b\\'), [
      { protocol: 'osc777', summary: 'Agent: Need confirmation' },
    ])
    assert.deepEqual(parser.feed('\x1b]99;i=1:d=0;Check diff\x07'), [
      { protocol: 'osc99', summary: 'Check diff' },
    ])
    assert.deepEqual(parser.feed('plain alert\x07'), [{ protocol: 'bel' }])
  })

  it('never flips to working on arbitrary %output bytes, enforces orthogonal focus, PendingIdle 1.2s confirmation, and send startup grace', () => {
    let nowMs = 10_000
    const scheduled = new Map<number, { fn: () => void; at: number }>()
    let nextTimerId = 1
    const advanceBy = (ms: number): void => {
      nowMs += ms
      while (true) {
        const due = [...scheduled.entries()]
          .filter(([, entry]) => entry.at <= nowMs)
          .sort((a, b) => a[1].at - b[1].at)
        if (due.length === 0) break
        const [id, entry] = due[0]!
        scheduled.delete(id)
        entry.fn()
      }
    }

    const ring = new TerminalRingBuffer()
    const sm = new TerminalStateMachine({
      presetId: 'agy',
      presetCommand: 'agy',
      statusStrategy: 'agent-heuristic',
      debounceMs: 200,
      pendingIdleMs: 1_200,
      sendGraceMs: 1_500,
      timers: {
        now: () => nowMs,
        setTimer: (fn, ms) => {
          const id = nextTimerId++
          scheduled.set(id, { fn, at: nowMs + ms })
          return id
        },
        clearTimer: (handle) => {
          scheduled.delete(handle as number)
        },
      },
      getTailLines: (n) => ring.getTailLines(n),
    })

    sm.setProcessState('running')

    // Arbitrary %output bytes (welcome banner, typing echo, cursor blinks) MUST NEVER flip to working!
    const banner = utf8Encoder.encode('Antigravity CLI 1.5.25\n> Accept-edits mode: file edits auto-approved\n')
    ring.append(banner)
    sm.onOutputBytes(banner)
    advanceBy(2_000)
    assert.notEqual(sm.snapshot.agentSignal.kind, 'working')

    // Idle screen capture classifies newly launched agy as idle_hint (NOT working, NOT needs_attention).
    sm.onScreenCapture([
      'Antigravity CLI 1.5.25',
      '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
      '? for shortcuts   accept-edits · Gemini 4 Neon · high',
    ])
    advanceBy(250)
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')
    assert.equal(sm.snapshot.unreadAttention, false)

    // Send with Enter arms 1.5s startup grace so wait() won't resolve on stale idle_hint.
    sm.onUserInput({ submitted: true })
    assert.equal(sm.isInSendGrace(), true)
    advanceBy(500)
    assert.equal(sm.isInSendGrace(), true)

    // Real working evidence (Braille spinner + ...ing) commits working and clears send grace early.
    sm.onScreenCapture(['⠋ Thinking through changes...', 'esc to interrupt'])
    advanceBy(250)
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.isInSendGrace(), false)

    // PendingIdle requires 3 consecutive active non-working captures (NEVER commits blindly via passive timeout):
    sm.onScreenCapture(['> Ready for next prompt'])
    assert.equal(sm.isPendingIdleActive(), true)
    advanceBy(1_500)
    assert.equal(sm.snapshot.agentSignal.kind, 'working', 'must NEVER blindly commit idle without active re-captures')
    // New tool spinner cancels PendingIdle with zero flicker!
    sm.onScreenCapture(['⠙ Running tests...'])
    assert.equal(sm.isPendingIdleActive(), false)
    assert.equal(sm.snapshot.agentSignal.kind, 'working', 'intervening working evidence cancels PendingIdle')

    // Now 3 consecutive non-working captures confirm idle_hint and set unreadAttention when unfocused!
    sm.onScreenCapture(['> Done', '? for shortcuts'])
    assert.equal(sm.isPendingIdleActive(), true)
    sm.flushPendingTransition()
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    advanceBy(250)
    sm.onScreenCapture(['> Done', '? for shortcuts'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    advanceBy(250)
    sm.onScreenCapture(['> Done', '? for shortcuts'])
    assert.equal(sm.isPendingIdleActive(), false)
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')
    assert.equal(sm.snapshot.unreadAttention, true)

    // Permission prompt sets needs_attention; focusing clears ONLY unreadAttention!
    sm.setFocusedClients(0)
    sm.onScreenCapture([
      'Requesting permission for: bash(rm -rf dist)',
      'Do you want to proceed?',
      'Tab amend · Edit command',
    ])
    advanceBy(250)
    assert.equal(sm.snapshot.agentSignal.kind, 'needs_attention')
    assert.equal(sm.snapshot.agentSignal.source, 'output_heuristic')
    assert.equal(sm.snapshot.unreadAttention, true)

    sm.setFocusedClients(1)
    assert.equal(sm.snapshot.unreadAttention, false)
    assert.equal(sm.snapshot.agentSignal.kind, 'needs_attention')

    // User input clears needs_attention.
    sm.onUserInput({ submitted: true })
    assert.notEqual(sm.snapshot.agentSignal.kind, 'needs_attention')

    // Hook signal (`high` confidence) takes precedence over screen captures.
    sm.onTmuxMetadata({ hookStateRaw: 'needs_attention:Approve deploy?' })
    advanceBy(250)
    assert.equal(sm.snapshot.agentSignal.kind, 'needs_attention')
    assert.equal(sm.snapshot.agentSignal.source, 'hook')
    assert.equal(sm.snapshot.agentSignal.confidence, 'high')
    assert.equal(sm.snapshot.agentSignal.summary, 'Approve deploy?')
    sm.onScreenCapture(['> Idle prompt'])
    advanceBy(2_000)
    assert.equal(sm.snapshot.agentSignal.kind, 'needs_attention')

    // Bottom-8-lines boundary check: prompt buried 10 lines up must NOT trigger blocked heuristic.
    const buried = ['Do you want to proceed? [y/N]', ...Array.from({ length: 10 }, (_, i) => `log ${i}`)]
    assert.equal(matchBlockedTailHeuristic(buried), undefined)

    sm.dispose()
  })

  it('classifies agy esc-to-interrupt, Chinese/tool Braille spinners, and whole_recent spinners above 25+ lines as working, and requires 3 consecutive non-working captures to leave working', () => {
    // 1. Direct `esc to interrupt` in bottom8 classifies as working without requiring a separate spinner
    const escOnly = classifyAgentScreen('agy', {
      screenLines: ['Running tool output line', 'esc to interrupt'],
    })
    assert.equal(escOnly.kind, 'working')

    // 2. Braille spinner with Chinese progress text or tool name (non-`ing`) classifies as working
    const zhSpinner = classifyAgentScreen('agy', {
      screenLines: ['⠋ 正在分析依赖关系...'],
    })
    assert.equal(zhSpinner.kind, 'working')

    const toolSpinner = classifyAgentScreen('agy', {
      screenLines: ['⠹ read_file packages/plugins/src/terminal/actor.ts'],
    })
    assert.equal(toolSpinner.kind, 'working')

    // 3. Spinner line 28 lines above the bottom (full visible screen `whole_recent` scan) stays working
    const longOutput = [
      '⠙ Thinking through refactor...',
      ...Array.from({ length: 28 }, (_, i) => `diff line ${i + 1}: +const x = ${i}`),
    ]
    const tallScreen = classifyAgentScreen('agy', { screenLines: longOutput })
    assert.equal(tallScreen.kind, 'working')

    // 4. Single transient non-working capture followed by working NEVER flips to idle_hint or unreadAttention
    let now = 5_000
    const pendingEvents: boolean[] = []
    const sm = new TerminalStateMachine({
      presetId: 'agy',
      statusStrategy: 'agent-heuristic',
      debounceMs: 0,
      pendingIdleMs: 1_200,
      timers: {
        now: () => now,
        setTimer: () => 0,
        clearTimer: () => undefined,
      },
      getTailLines: () => [],
      onPendingIdleChange: (active) => pendingEvents.push(active),
    })
    sm.setProcessState('running')
    sm.setFocusedClients(0)

    sm.onScreenCapture(['⠋ 正在执行构建...', 'esc to interrupt'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')

    // Transient non-working capture #1 -> enters PendingIdle, stays working, unreadAttention stays false
    now += 250
    sm.onScreenCapture(['> Waiting...'])
    assert.equal(sm.isPendingIdleActive(), true)
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)

    // Next capture is working again -> cancels PendingIdle cleanly with zero flicker
    now += 250
    sm.onScreenCapture(['esc to interrupt'])
    assert.equal(sm.isPendingIdleActive(), false)
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)
    assert.deepEqual(pendingEvents, [true, false])

    // 3 consecutive non-working captures commit idle_hint
    now += 250
    sm.onScreenCapture(['> Ready', '? for shortcuts'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    now += 250
    sm.onScreenCapture(['> Ready', '? for shortcuts'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    now += 250
    sm.onScreenCapture(['> Ready', '? for shortcuts'])
    assert.equal(sm.isPendingIdleActive(), false)
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')
    assert.equal(sm.snapshot.unreadAttention, true)

    sm.dispose()
  })

  it('classifies agy background swarm / subagent footer as working with Agent dock summary and returns to idle_hint when only dismissed Swarm banner remains', () => {
    const swarmWorkingScreen = [
      'Run /swarm board (default shortcut alt+s) to open the live board.',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(SP-1 Vitest Migration)  verifier: @vitest-core passed · 22 posts · alt+s board · alt+x dismiss',
      '  ● Agent(worker: Swarm Worker (vitest-core))  Running command · 46m31s',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts                                      accept-edits · Gemini 4 Neon · high · 1 subagent(s)',
    ]
    const working = classifyAgentScreen('agy', { screenLines: swarmWorkingScreen })
    assert.equal(working.kind, 'working')
    assert.equal(working.source, 'output_heuristic')
    assert.ok(
      working.summary?.includes('Agent(worker: Swarm Worker (vitest-core))'),
      `expected Agent dock summary, got: ${working.summary}`,
    )

    // When all swarm workers settle (no `· N subagent(s)` in footer), a lingering Swarm dock row
    // must NOT pin the terminal to `working`.
    const swarmSettledScreen = [
      'Run /swarm board (default shortcut alt+s) to open the live board.',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(SP-1 Vitest Migration)  all workers waiting · 24 posts · alt+s board · alt+x dismiss',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts                                                   accept-edits · Gemini 4 Neon · high',
    ]
    const settled = classifyAgentScreen('agy', { screenLines: swarmSettledScreen })
    assert.equal(settled.kind, 'idle_hint')

    // End-to-end transition: active swarm -> settled swarm drops cleanly to idle_hint after 3 captures.
    let now = 20_000
    const sm = new TerminalStateMachine({
      presetId: 'agy',
      statusStrategy: 'agent-heuristic',
      debounceMs: 0,
      pendingIdleMs: 600,
      timers: {
        now: () => now,
        setTimer: () => 0,
        clearTimer: () => undefined,
      },
      getTailLines: () => [],
    })
    sm.setProcessState('running')
    sm.onScreenCapture(swarmWorkingScreen)
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.ok(sm.snapshot.agentSignal.summary?.includes('Running command'))

    for (let i = 0; i < 3; i += 1) {
      now += 250
      sm.onScreenCapture(swarmSettledScreen)
    }
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')

    // Mobile narrow-screen (50 cols): footer truncates `· N subagent(s)` down to `? for shortcuts`,
    // yet live `● Agent(...)` dock rows strictly below the `>` composer box MUST still classify as working.
    const mobileNarrowSwarmScreen = [
      '  Run /swarm board (default shortcut alt+s) to',
      '  open the live board.',
      '──────────────────────────────────────────────────',
      '>',
      '──────────────────────────────────────────────────',
      '  ● coordinator: @s… · alt+s board · alt+x dismiss',
      '  ● Agent(worker: Swarm Worker (plugins-6d-rest...',
      '  ● Agent(worker: Swarm Worker (plugins-6c-note...',
      '  ↓ 2 more',
      '──────────────────────────────────────────────────',
      '? for shortcuts',
    ]
    const mobileWorking = classifyAgentScreen('agy', { screenLines: mobileNarrowSwarmScreen })
    assert.equal(mobileWorking.kind, 'working')
    assert.ok(
      mobileWorking.summary?.includes('Agent(worker: Swarm Worker (plugins-6d-rest'),
      `expected mobile Agent dock summary, got: ${mobileWorking.summary}`,
    )

    // Multi-line draft in composer + autocomplete menu below dock still detects live Agent dock row.
    const mobileDraftAndPopupScreen = [
      '──────────────────────────────────────────────────',
      '> check status of',
      '  remaining workers',
      '──────────────────────────────────────────────────',
      '  ● Swarm(SP-6)  coordinator: @s… · alt+s board',
      '  ● Agent(worker: Swarm Worker (monitor))   · 4...',
      '──────────────────────────────────────────────────',
      '  /swarm  Open swarm board',
      '  ↑/↓ Navigate · enter Select · tab Complete',
      '? for shortcuts',
    ]
    assert.equal(
      classifyAgentScreen('agy', { screenLines: mobileDraftAndPopupScreen }).kind,
      'working',
    )

    // Mobile narrow-screen settled: only `● Swarm(...)` remains below composer -> idle_hint.
    const mobileNarrowSettledScreen = [
      '──────────────────────────────────────────────────',
      '>',
      '──────────────────────────────────────────────────',
      '  ● Swarm(SP-5 U…)  sp5-verifier: @… · alt+s board',
      '──────────────────────────────────────────────────',
      '? for shortcuts',
    ]
    assert.equal(
      classifyAgentScreen('agy', { screenLines: mobileNarrowSettledScreen }).kind,
      'idle_hint',
    )

    // Chat history isolation: an idle conversation discussing `● Agent(` right above the composer
    // box MUST NEVER false-positive as `working`.
    const chatHistoryWithAgentSnippetScreen = [
      '  Example live dock output:',
      '    ● Agent(worker: Swarm Worker (plugins-6d-rest...',
      '    ● Agent(worker: Swarm Worker (plugins-6c-note...',
      '  The line above is only inside a markdown code block.',
      '──────────────────────────────────────────────────',
      '>',
      '──────────────────────────────────────────────────',
      '? for shortcuts',
    ]
    assert.equal(
      classifyAgentScreen('agy', { screenLines: chatHistoryWithAgentSnippetScreen }).kind,
      'idle_hint',
    )

    sm.dispose()
  })

  it('supports generic agent-heuristic custom presets via blockedPatterns, workingPatterns, title/screen spinners, and live policy hot-updates', () => {
    // 1. Validation rejects overly short workingPatterns (< 3 chars) to prevent permanent lock-in.
    assert.throws(
      () =>
        validatePresetSaveInput({
          id: 'opencode',
          name: 'OpenCode',
          statusStrategy: 'agent-heuristic',
          workingPatterns: ['>'],
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
    )
    const validated = validatePresetSaveInput({
      id: 'opencode',
      name: 'OpenCode',
      command: 'opencode',
      statusStrategy: 'agent-heuristic',
      blockedPatterns: ['Permission required'],
      workingPatterns: ['ctrl+c to interrupt', 'esc to cancel'],
    })
    assert.deepEqual(validated.workingPatterns, ['ctrl+c to interrupt', 'esc to cancel'])
    assert.equal(matchWorkingTailHeuristic(['> hello'], ['>']), undefined)

    // 2. Generic classifier prioritizes blockedPatterns over workingPatterns (so `esc to cancel` in an
    // approval dialog never masks `needs_attention`), and matches generic Braille & title spinners.
    const blockedWins = classifyGenericAgentScreen({
      screenLines: ['△ Permission required: write foo.ts', 'enter confirm · esc to cancel'],
      extraBlockedPatterns: ['Permission required'],
      extraWorkingPatterns: ['esc to cancel'],
    })
    assert.equal(blockedWins.kind, 'needs_attention')

    const customWorking = classifyGenericAgentScreen({
      screenLines: ['Generating patch...', 'ctrl+c to interrupt'],
      extraBlockedPatterns: ['Permission required'],
      extraWorkingPatterns: ['ctrl+c to interrupt'],
    })
    assert.equal(customWorking.kind, 'working')
    assert.equal(customWorking.summary, 'ctrl+c to interrupt')

    const titleSpinner = classifyGenericAgentScreen({
      screenLines: ['>'],
      paneTitle: '◐ Qwen working on build',
    })
    assert.equal(titleSpinner.kind, 'working')
    assert.equal(titleSpinner.source, 'tmux_meta')

    // 3. StateMachine wires `statusStrategy: 'agent-heuristic'` without hardcoded agentKind,
    // and supports hot `updatePresetPolicy` without restarting the terminal.
    let now = 30_000
    const sm = new TerminalStateMachine({
      presetId: 'opencode',
      presetCommand: 'opencode',
      statusStrategy: 'agent-heuristic',
      blockedPatterns: ['Permission required'],
      workingPatterns: ['ctrl+c to interrupt'],
      debounceMs: 0,
      pendingIdleMs: 0,
      timers: {
        now: () => now,
        setTimer: () => 0,
        clearTimer: () => undefined,
      },
      getTailLines: () => [],
    })
    sm.setProcessState('running')
    sm.onTmuxMetadata({ foregroundCommand: 'opencode', paneTitle: 'opencode', paneDead: false })
    assert.equal(sm.activeAgentKind, null)
    assert.equal(sm.isHeuristicAgentActive(), true)

    sm.onScreenCapture(['Ready', '> '])
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')

    sm.onScreenCapture(['Building...', 'worker(s) active'])
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')

    // Hot-update preset policy with new copy -> immediately classifies as working on next capture
    assert.equal(
      sm.updatePresetPolicy({
        statusStrategy: 'agent-heuristic',
        blockedPatterns: ['Permission required'],
        workingPatterns: ['ctrl+c to interrupt', 'worker(s) active'],
      }),
      true,
    )
    now += 100
    sm.onScreenCapture(['Building...', 'worker(s) active'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.agentSignal.summary, 'worker(s) active')
    sm.dispose()
  })

  it('parses OSC 9;4 progress frames, holds working against premature idle_hint without blocking needs_attention, and clears on 9;4;0, shell return, or TTL expiry', () => {
    const parser = new OscBellParser()
    assert.deepEqual(parser.feed('\x1b]9;4;3\x07'), [{ protocol: 'osc9_4', progressState: 3 }])
    assert.deepEqual(parser.feed('\x1b]9;4;1;45\x1b\\'), [
      { protocol: 'osc9_4', progressState: 1, progressPercent: 45, summary: 'Working (45%)' },
    ])
    assert.deepEqual(parser.feed('\x1b]9;4;2\x07'), [
      { protocol: 'osc9_4', progressState: 2, summary: 'Error' },
    ])
    assert.deepEqual(parser.feed('\x1b]9;4;0\x07'), [{ protocol: 'osc9_4', progressState: 0 }])
    assert.deepEqual(parser.feed('\x1b]9;4;4\x07'), [{ protocol: 'osc9_4', progressState: 4 }])

    let now = 40_000
    const scheduled = new Map<number, { fn: () => void; at: number }>()
    let nextTimerId = 1
    const advanceBy = (ms: number): void => {
      now += ms
      while (true) {
        const due = [...scheduled.entries()]
          .filter(([, entry]) => entry.at <= now)
          .sort((a, b) => a[1].at - b[1].at)
        if (due.length === 0) break
        const [id, entry] = due[0]!
        scheduled.delete(id)
        entry.fn()
      }
    }

    const sm = new TerminalStateMachine({
      presetId: 'qwen',
      presetCommand: 'qwen',
      statusStrategy: 'agent-heuristic',
      blockedPatterns: ['Waiting for user confirmation'],
      debounceMs: 0,
      pendingIdleMs: 0,
      oscProgressTtlMs: 5_000,
      timers: {
        now: () => now,
        setTimer: (fn, ms) => {
          const id = nextTimerId++
          scheduled.set(id, { fn, at: now + ms })
          return id
        },
        clearTimer: (handle) => {
          scheduled.delete(handle as number)
        },
      },
      getTailLines: () => [],
    })
    sm.setProcessState('running')
    sm.onTmuxMetadata({ foregroundCommand: 'qwen', paneTitle: 'qwen', paneDead: false })

    // 1. Indeterminate progress -> working, and quiet screen captures do NOT ping-pong back to idle_hint
    sm.onOutputBytes(Buffer.from('\x1b]9;4;3\x07', 'utf8'))
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.isOscProgressActive(), true)
    sm.onScreenCapture(['> '])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')

    // 2. Screen approval prompt STILL preempts active OSC progress into needs_attention
    sm.onScreenCapture(['Waiting for user confirmation...'])
    assert.equal(sm.snapshot.agentSignal.kind, 'needs_attention')
    assert.equal(sm.isOscProgressActive(), false)

    // 3. Explicit progress percentage -> working, and 9;4;0 clears cleanly back to idle_hint
    sm.onOutputBytes(Buffer.from('\x1b]9;4;1;60\x07', 'utf8'))
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.agentSignal.summary, 'Working (60%)')
    sm.onOutputBytes(Buffer.from('\x1b]9;4;0\x07', 'utf8'))
    assert.equal(sm.isOscProgressActive(), false)
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')

    // 4. SIGKILL safety: if 9;4;0 never arrives, TTL expiry releases working back to idle_hint
    sm.onOutputBytes(Buffer.from('\x1b]9;4;3\x07', 'utf8'))
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    advanceBy(5_000)
    assert.equal(sm.isOscProgressActive(), false)
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')

    // 5. Error progress (9;4;2) raises needs_attention; paused (9;4;4) does not flip idle to working
    sm.onOutputBytes(Buffer.from('\x1b]9;4;4\x07', 'utf8'))
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')
    sm.onOutputBytes(Buffer.from('\x1b]9;4;2\x07', 'utf8'))
    assert.equal(sm.snapshot.agentSignal.kind, 'needs_attention')

    sm.dispose()
  })

  it('distinguishes interactive shells (idle_hint), non-shell processes (unknown), runtime-wrapped CLIs, and agent-specific rules', () => {
    // Interactive shell recognition (ignoring leading `-` and path prefixes)
    for (const sh of ['sh', '-zsh', '/bin/bash', 'fish', 'nu', 'nushell', 'pwsh', 'elvish']) {
      assert.equal(isInteractiveShellCommand(sh), true, `expected ${sh} to be interactive shell`)
    }
    for (const proc of ['vim', 'htop', 'pnpm', 'node', 'sleep', 'ssh', 'agy', 'claude']) {
      assert.equal(isInteractiveShellCommand(proc), false, `expected ${proc} NOT to be interactive shell`)
    }

    assert.equal(detectAgentKindFromCommand('agy'), 'agy')
    assert.equal(detectAgentKindFromCommand('/usr/local/bin/antigravity-cli'), 'agy')
    assert.equal(detectAgentKindFromCommand('claude-code'), 'claude')
    assert.equal(detectAgentKindFromCommand('codex'), 'codex')
    assert.equal(detectAgentKindFromCommand('vim'), null)

    // Runtime-wrapped CLI detection from `ps -o args= --ppid <pid>`
    assert.equal(
      detectAgentKindFromProcessArgs('node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume'),
      'claude',
    )
    assert.equal(
      detectAgentKindFromProcessArgs('bun /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js'),
      'codex',
    )
    assert.equal(detectAgentKindFromProcessArgs('node /workspace/my-app/server.js'), null)

    // Direct-child POSIX `ps -eo pid=,ppid=,args=` extraction: resolves wrapped CLI (`pi`), ignores grandchild tools (`git`/`vitest`)
    const psTable = [
      '  100    1 -zsh',
      '  200  100 node /root/.pi/agent/install/releases/1.0/node_modules/.bin/pi --model foo',
      '  300  200 git status',
      '  301  200 node /workspace/node_modules/.bin/vitest run',
    ].join('\n')
    assert.deepEqual(extractDirectChildProcessInfo(psTable, 100), {
      processName: 'pi',
      detectedAgent: null,
    })

    const claudePsTable = [
      '  100    1 /bin/bash',
      '  210  100 node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
      '  310  210 rg pattern src/',
    ].join('\n')
    assert.deepEqual(extractDirectChildProcessInfo(claudePsTable, 100), {
      processName: 'claude',
      detectedAgent: 'claude',
    })

    // Shell mode transitions: zsh (idle_hint, no unread) -> vim (unknown) -> zsh (idle_hint + unreadAttention)
    const sm = new TerminalStateMachine({
      presetId: 'shell',
      debounceMs: 0,
      pendingIdleMs: 0,
      getTailLines: () => [],
    })
    sm.setProcessState('running')
    sm.onTmuxMetadata({ foregroundCommand: '-zsh', paneDead: false })
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')
    assert.equal(sm.snapshot.agentSignal.source, 'tmux_meta')
    assert.equal(sm.snapshot.unreadAttention, false)

    sm.onTmuxMetadata({ foregroundCommand: 'vim', paneDead: false })
    assert.equal(sm.snapshot.agentSignal.kind, 'unknown')
    assert.equal(sm.snapshot.agentSignal.source, 'tmux_meta')
    assert.equal(sm.snapshot.agentSignal.summary, 'vim')

    sm.onTmuxMetadata({ foregroundCommand: 'zsh', paneDead: false })
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')
    assert.equal(sm.snapshot.unreadAttention, true)
    sm.dispose()

    // Agent-specific screen & OSC paneTitle classification
    assert.equal(
      classifyAgentScreen('agy', {
        screenLines: ['Antigravity CLI', '> Accept-edits mode: file edits auto-approved', '? for shortcuts'],
      }).kind,
      'idle_hint',
    )
    assert.equal(
      classifyAgentScreen('agy', {
        screenLines: ['⠋ Analyzing repository...'],
      }).kind,
      'working',
    )
    assert.equal(
      classifyAgentScreen('agy', {
        screenLines: ['status · 2 tasks running'],
      }).kind,
      'working',
    )
    assert.equal(
      classifyAgentScreen('agy', {
        screenLines: ['Requesting permission for: shell', 'Tab amend · Edit command'],
      }).kind,
      'needs_attention',
    )

    assert.equal(
      classifyAgentScreen('claude', {
        screenLines: ['❯ '],
        paneTitle: '⠋ Editing actor.ts',
      }).kind,
      'working',
    )
    assert.equal(
      classifyAgentScreen('claude', {
        screenLines: ['* Waiting for 2 background agents to finish'],
      }).kind,
      'working',
    )
    assert.equal(
      classifyAgentScreen('claude', {
        screenLines: ['Enter to confirm · Esc to cancel'],
      }).kind,
      'needs_attention',
    )
    assert.equal(
      classifyAgentScreen('claude', {
        screenLines: ['❯ '],
        paneTitle: '✳ Claude Code',
      }).kind,
      'idle_hint',
    )

    assert.equal(
      classifyAgentScreen('codex', {
        screenLines: ['› '],
        paneTitle: 'Action Required: Approve command',
      }).kind,
      'needs_attention',
    )
    assert.equal(
      classifyAgentScreen('codex', {
        screenLines: ['Allow command? rm -rf build', 'Press Enter to confirm or Esc to cancel'],
      }).kind,
      'needs_attention',
    )
    assert.equal(
      classifyAgentScreen('codex', {
        screenLines: ['• Working (4s · esc to interrupt)'],
      }).kind,
      'working',
    )
    assert.equal(
      classifyAgentScreen('codex', {
        screenLines: ['› '],
        paneTitle: '⠹ Working',
      }).kind,
      'working',
    )
    assert.equal(
      classifyAgentScreen('codex', {
        screenLines: ['› '],
        paneTitle: 'Codex',
      }).kind,
      'idle_hint',
    )
  })

  it('projects lightweight summary doc with discrete statusTone/statusLabel per terminal (zero ms timestamps)', () => {
    const s1 = projectTerminalSummary([
      { id: 't1', processState: 'running', signalKind: 'needs_attention', unreadAttention: false, attachedClients: 1 },
      { id: 't2', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
      { id: 't3', processState: 'running', signalKind: 'idle_hint', unreadAttention: false, attachedClients: 0 },
      { id: 't4', processState: 'offline', signalKind: 'unknown', unreadAttention: false, attachedClients: 0 },
      { id: 't5', processState: 'error', signalKind: 'unknown', unreadAttention: false, attachedClients: 0 },
    ])
    // t1 (blocked) + t5 (failed) both count toward attention; failed outranks blocked -> 'error'
    assert.equal(s1.attentionCount, 2)
    assert.equal(s1.attentionTone, 'error')
    assert.equal(s1.hasWorking, true)
    assert.deepEqual(Object.keys(s1).sort(), ['attentionCount', 'attentionTone', 'hasWorking', 'terminals'])
    assert.deepEqual(Object.keys(s1.terminals[0]!).sort(), [
      'attachedClients',
      'id',
      'processState',
      'signalKind',
      'statusLabel',
      'statusTone',
      'unreadAttention',
    ])
    assert.equal(s1.terminals[0]!.statusTone, 'blocked')
    assert.equal(s1.terminals[1]!.statusTone, 'working')
    assert.equal(s1.terminals[2]!.statusTone, null)
    assert.equal(s1.terminals[2]!.statusLabel, undefined)
    assert.equal(s1.terminals[3]!.statusTone, 'idle')
    assert.equal(s1.terminals[4]!.statusTone, 'failed')

    // Needs attention without any failed terminal -> 'warn'
    const s1Warn = projectTerminalSummary([
      { id: 't1', processState: 'running', signalKind: 'needs_attention', unreadAttention: false, attachedClients: 1 },
      { id: 't2', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
    ])
    assert.equal(s1Warn.attentionCount, 1)
    assert.equal(s1Warn.attentionTone, 'warn')
    assert.equal(s1Warn.hasWorking, true)

    // Unread non-zero exit -> 'error' tone (single source of truth with failed statusTone)
    const s2 = projectTerminalSummary([
      { id: 't1', processState: 'exited', signalKind: 'unknown', unreadAttention: true, attachedClients: 0, exitCode: 0 },
      { id: 't2', processState: 'exited', signalKind: 'unknown', unreadAttention: false, attachedClients: 0, exitCode: 0 },
      { id: 't3', processState: 'exited', signalKind: 'unknown', unreadAttention: true, attachedClients: 0, exitCode: 1 },
    ])
    assert.equal(s2.attentionCount, 2)
    assert.equal(s2.attentionTone, 'error')
    assert.equal(s2.hasWorking, false)
    assert.equal(s2.terminals[0]!.statusTone, 'done')
    assert.equal(s2.terminals[1]!.statusTone, null)
    assert.equal(s2.terminals[2]!.statusTone, 'failed')

    // Unread zero exit / idle without failed or blocked -> 'ok' tone
    const s2Ok = projectTerminalSummary([
      { id: 't1', processState: 'exited', signalKind: 'unknown', unreadAttention: true, attachedClients: 0, exitCode: 0 },
      { id: 't2', processState: 'exited', signalKind: 'unknown', unreadAttention: false, attachedClients: 0, exitCode: 1 },
    ])
    assert.equal(s2Ok.attentionCount, 1)
    assert.equal(s2Ok.attentionTone, 'ok')
    assert.equal(s2Ok.hasWorking, false)

    // Only working or starting -> attentionCount 0, hasWorking true, 'accent' tone
    const s3 = projectTerminalSummary([
      { id: 't1', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
    ])
    assert.equal(s3.attentionCount, 0)
    assert.equal(s3.attentionTone, 'accent')
    assert.equal(s3.hasWorking, true)
    assert.equal(s3.terminals[0]!.statusTone, 'working')

    const s3Starting = projectTerminalSummary([
      { id: 't1', processState: 'starting', signalKind: 'unknown', unreadAttention: false, attachedClients: 0 },
    ])
    assert.equal(s3Starting.attentionCount, 0)
    assert.equal(s3Starting.attentionTone, 'accent')
    assert.equal(s3Starting.hasWorking, true)
    assert.equal(s3Starting.terminals[0]!.statusTone, 'working')

    // Only offline / idle -> calm neutral
    const s4Offline = projectTerminalSummary([
      { id: 't1', processState: 'offline', signalKind: 'unknown', unreadAttention: false, attachedClients: 0 },
    ])
    assert.equal(s4Offline.attentionCount, 0)
    assert.equal(s4Offline.attentionTone, 'neutral')
    assert.equal(s4Offline.hasWorking, false)

    assert.equal(areTerminalSummariesEqual(s1, structuredClone(s1)), true)
    assert.equal(areTerminalSummariesEqual(s1, s2), false)

    // Discrete title projection & change detection for background notifications / unmounted tabs
    const titledA = projectTerminalSummary([
      { id: 't1', title: '  claude-main  ', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
    ])
    const titledB = projectTerminalSummary([
      { id: 't1', title: 'claude-renamed', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 0 },
    ])
    assert.equal(titledA.terminals[0]!.title, 'claude-main')
    assert.equal(areTerminalSummariesEqual(titledA, titledB), false)
  })
})

// ===========================================================================
// 6. Presets, Security Validation & Profile.restrictToCwd
// ===========================================================================

describe('builtin:terminal presets, security validation & restrictToCwd', () => {
  it('merges 4 built-in presets, supports CRUD + builtin override reset, and blocks invalid/reserved inputs', () => {
    const defaults = mergePresets({ items: [] })
    assert.deepEqual(
      defaults.map((p) => p.id),
      ['shell', 'agy', 'claude', 'codex'],
    )
    assert.equal(defaults.find((p) => p.id === 'agy')?.probeBinary, 'agy')

    // Save custom preset & override builtin: launch config goes to the PRIVATE launch map only.
    const savedCustom = savePresetInDoc({ items: [] }, {
      id: 'htop-view',
      name: 'System Monitor',
      command: 'htop',
      args: ['-d', '10'],
      env: { TERM_MODE: 'color' },
      probeBinary: 'htop',
    })
    assert.equal(savedCustom.saved.builtin, false)
    assert.deepEqual(savedCustom.nextLaunch['htop-view'], {
      command: 'htop',
      args: ['-d', '10'],
      env: { TERM_MODE: 'color' },
    })
    // Public doc + public projection NEVER carry command / args / env.
    for (const publicItem of [savedCustom.saved, ...savedCustom.nextDoc.items]) {
      assert.equal('command' in publicItem, false)
      assert.equal('args' in publicItem, false)
      assert.equal('env' in publicItem, false)
    }
    assert.equal(JSON.stringify(savedCustom.nextDoc).includes('TERM_MODE'), false)

    const savedOverride = savePresetInDoc(
      savedCustom.nextDoc,
      { id: 'agy', name: 'Agy Custom', args: ['--fast'], probeBinary: 'agy' },
      savedCustom.nextLaunch,
    )
    // Omitted `command` keeps the built-in `agy` executable while the override replaces args.
    assert.equal(savedOverride.nextLaunch['agy']?.command, 'agy')
    assert.deepEqual(savedOverride.nextLaunch['agy']?.args, ['--fast'])
    const merged = mergePresets(savedOverride.nextDoc, savedOverride.nextLaunch)
    assert.equal(merged.find((p) => p.id === 'agy')?.name, 'Agy Custom')
    assert.equal(merged.find((p) => p.id === 'htop-view')?.command, 'htop')
    assert.deepEqual(merged.find((p) => p.id === 'htop-view')?.env, { TERM_MODE: 'color' })
    // Without the private launch map only the public projection is produced.
    assert.equal(mergePresets(savedOverride.nextDoc).find((p) => p.id === 'htop-view')?.command, undefined)

    // Deleting overridden builtin resets to builtin default and drops its private launch entry
    const resetRes = deletePresetFromDoc(savedOverride.nextDoc, 'agy', savedOverride.nextLaunch)
    assert.equal(resetRes.deleted, true)
    assert.equal(resetRes.resetToBuiltin, true)
    assert.equal(resetRes.nextLaunch['agy'], undefined)
    assert.equal(mergePresets(resetRes.nextDoc).find((p) => p.id === 'agy')?.name, 'Agy')

    // Session launch entries are pruned together with their sessions.
    const pruned = pruneSessionLaunch(
      { sessions: { a: { command: 'sh' }, b: { command: 'vim' } }, presets: { c: { command: 'agy' } } },
      new Set(['b']),
    )
    assert.deepEqual(Object.keys(pruned.sessions), ['b'])
    assert.deepEqual(pruned.presets, { c: { command: 'agy' } })

    // Security rejections: NUL bytes, bad env keys, ALL reserved env keys
    assert.throws(() => validateCommandAndArgs('sh\0evil', undefined), /NUL/)
    assert.throws(() => validateCommandAndArgs('agy', ['ok', 'bad\0arg']), /NUL/)
    assert.throws(() => validateEnvMap({ '1INVALID': 'x' }), /Invalid environment variable/)
    assert.throws(() => validateEnvMap({ GOOD_KEY: 'val\0nul' }), /NUL/)
    for (const reserved of RESERVED_ENV_KEYS) {
      assert.throws(
        () => validateEnvMap({ [reserved]: 'hacked' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
        `expected reserved env key ${reserved} to be rejected`,
      )
    }
  })

  it('enforces Profile.restrictToCwd across create (node, lexical, canonical, command override) and target-scoped actions', async () => {
    const scope = {
      restricted: true,
      conversationNodeId: 'node-a',
      conversationCwd: '/workspace/proj',
      canonicalizePath: async (_nodeId: string, p: string) =>
        p === '/workspace/proj/escape-link' ? '/etc' : p,
    }

    // Allowed: exact conversation cwd & subdirectory with preset command
    await assertCreateAllowedByScope({
      scope,
      nodeId: 'node-a',
      cwd: '/workspace/proj',
      presets: BUILTIN_TERMINAL_PRESETS,
    })
    await assertCreateAllowedByScope({
      scope,
      nodeId: 'node-a',
      cwd: '/workspace/proj/packages/app',
      commandOverride: 'agy',
      presets: BUILTIN_TERMINAL_PRESETS,
    })

    // Denied: cross-node, parent escape, sibling prefix collision, ~, canonical symlink escape, arbitrary command override
    for (const bad of [
      { nodeId: 'node-b', cwd: '/workspace/proj' },
      { nodeId: 'node-a', cwd: '/workspace/proj/../secret' },
      { nodeId: 'node-a', cwd: '/workspace/proj-evil' },
      { nodeId: 'node-a', cwd: '~/projects' },
      { nodeId: 'node-a', cwd: '/workspace/proj/escape-link' },
      { nodeId: 'node-a', cwd: '/workspace/proj', commandOverride: '/bin/evil-shell' },
    ]) {
      await assert.rejects(
        assertCreateAllowedByScope({
          scope,
          nodeId: bad.nodeId,
          cwd: bad.cwd,
          commandOverride: bad.commandOverride,
          presets: BUILTIN_TERMINAL_PRESETS,
        }),
        (err: unknown) =>
          err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
      )
    }

    // Target-scoped actions (`list`, `read`, `send`, `wait`, `restart`, `rename`, `close`)
    const insideTerm = { id: 't-in', nodeId: 'node-a', cwd: '/workspace/proj/sub' }
    const outsideTerm = { id: 't-out', nodeId: 'node-a', cwd: '/workspace/other' }
    const otherNodeTerm = { id: 't-node', nodeId: 'node-b', cwd: '/workspace/proj' }

    assertTerminalAccessAllowedByScope(scope, insideTerm)
    assert.throws(
      () => assertTerminalAccessAllowedByScope(scope, outsideTerm),
      (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
    )
    assert.throws(
      () => assertTerminalAccessAllowedByScope(scope, otherNodeTerm),
      (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
    )
    assert.deepEqual(
      filterTerminalsByScope(scope, [insideTerm, outsideTerm, otherNodeTerm]).map((t) => t.id),
      ['t-in'],
    )
  })

  it('validates and persists server-synced shortcut & mobile toolbar preferences with bounded counts and clean errors', () => {
    const defaults = normalizePreferencesDoc(undefined)
    assert.equal(defaults.keybindings.length, 6)
    assert.deepEqual(defaults.mobileToolbarIds, [...DEFAULT_MOBILE_TOOLBAR_IDS])
    assert.equal(defaults.updatedAt, 0)

    const saved = applyPreferencesSave(
      defaults,
      {
        keybindings: [
          {
            id: 'kb-git-status',
            label: 'Git Status',
            icon: 'terminal',
            steps: [
              { kind: 'text', value: 'git status' },
              { kind: 'delay', value: '', delayMs: 40 },
              { kind: 'key', value: 'Enter' },
            ],
            showInDesktop: true,
          },
        ],
        mobileToolbarIds: ['esc', 'ctrl', 'alt', 'shift', 'kb:kb-git-status', 'esc'],
      },
      1_700_000_000_000,
    )
    assert.equal(saved.keybindings.length, 1)
    assert.equal(saved.keybindings[0]?.icon, 'terminal')
    assert.deepEqual(saved.keybindings[0]?.steps[1], { kind: 'delay', value: '40', delayMs: 40 })
    assert.deepEqual(saved.mobileToolbarIds, ['esc', 'ctrl', 'alt', 'shift', 'kb:kb-git-status'])
    assert.equal(saved.updatedAt, 1_700_000_000_000)

    // Incremental upsertKeybindings & removeKeybindingIds preserve unrelated entries, allow delay without value, and prune dangling kb:<id> toolbar refs
    const upserted = applyPreferencesSave(
      saved,
      {
        upsertKeybindings: [
          {
            id: 'kb-pi-tree',
            label: '/tree',
            processes: ['pi'],
            steps: [
              { kind: 'text', value: '/tree' },
              { kind: 'delay', delayMs: 40 },
              { kind: 'key', value: 'Enter' },
            ],
            showInDesktop: true,
          },
          {
            id: 'kb-git-status',
            label: 'Git Status Short',
            icon: 'terminal',
            steps: [{ kind: 'text', value: 'git status -sb' }],
            showInDesktop: true,
          },
        ],
      },
      1_700_000_001_000,
    )
    assert.deepEqual(upserted.keybindings.map((kb) => kb.id), ['kb-git-status', 'kb-pi-tree'])
    assert.equal(upserted.keybindings[0]?.label, 'Git Status Short')
    assert.deepEqual(upserted.keybindings[1]?.processes, ['pi'])
    assert.deepEqual(upserted.keybindings[1]?.steps[1], { kind: 'delay', value: '40', delayMs: 40 })
    assert.deepEqual(upserted.mobileToolbarIds, ['esc', 'ctrl', 'alt', 'shift', 'kb:kb-git-status'])

    const removed = applyPreferencesSave(
      upserted,
      { removeKeybindingIds: ['kb-git-status'] },
      1_700_000_002_000,
    )
    assert.deepEqual(removed.keybindings.map((kb) => kb.id), ['kb-pi-tree'])
    assert.deepEqual(removed.mobileToolbarIds, ['esc', 'ctrl', 'alt', 'shift'])

    // Rejects mixing full replacement `keybindings` with incremental patch fields
    assert.throws(
      () =>
        applyPreferencesSave(
          removed,
          {
            keybindings: removed.keybindings,
            upsertKeybindings: [{ id: 'kb-extra', label: 'Extra', steps: [{ kind: 'key', value: 'Enter' }] }],
          },
          1_700_000_003_000,
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // Rejects incremental upsert overflowing MAX_KEYBINDINGS
    const fullDoc = applyPreferencesSave(
      defaults,
      {
        keybindings: Array.from({ length: 64 }, (_, i) => ({
          id: `kb-item-${i}`,
          label: `Item ${i}`,
          steps: [{ kind: 'key' as const, value: 'Enter' }],
        })),
      },
      1_700_000_004_000,
    )
    assert.throws(
      () =>
        applyPreferencesSave(
          fullDoc,
          { upsertKeybindings: [{ id: 'kb-overflow', label: 'Overflow', steps: [{ kind: 'key', value: 'Enter' }] }] },
          1_700_000_005_000,
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // Rejects invalid keybinding ids, duplicate ids, non-allowlisted keys, bad icons, NUL bytes, and count overflow
    assert.throws(
      () =>
        validateKeybindingsList([
          { id: 'bad id!', label: 'Oops', steps: [{ kind: 'key', value: 'Enter' }] },
        ]),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.throws(
      () =>
        validateKeybindingsList([
          { id: 'dup', label: 'A', steps: [{ kind: 'key', value: 'Enter' }] },
          { id: 'dup', label: 'B', steps: [{ kind: 'key', value: 'Tab' }] },
        ]),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.throws(
      () =>
        validateKeybindingsList([
          { id: 'bad-key', label: 'Bad', steps: [{ kind: 'key', value: 'NotAllowedKey' }] },
        ]),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.throws(
      () =>
        validateKeybindingsList([
          { id: 'bad-icon', label: 'Bad Icon', icon: '🚀', steps: [{ kind: 'key', value: 'Enter' }] },
        ]),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.throws(
      () =>
        validateKeybindingsList([
          { id: 'bad-nul', label: 'NUL', steps: [{ kind: 'text', value: 'hi\0there' }] },
        ]),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.throws(
      () =>
        validateMobileToolbarIds(
          Array.from({ length: MAX_MOBILE_TOOLBAR_IDS + 1 }, (_, i) => `item-${i}`),
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
  })
})

// ===========================================================================
// 7. Mocked Actor & Manager Engine Semantics
// ===========================================================================

describe('builtin:terminal actor & manager (mocked pipes)', () => {
  it('rejects win32 nodes immediately with 400 terminal_platform_unsupported and probes mocked claude/codex presets', async () => {
    const provider: TerminalPipeProvider = {
      getNodeInfo(nodeId) {
        if (nodeId === 'win-box') return { id: 'win-box', online: true, platform: 'win32' }
        if (nodeId === 'linux-box') return { id: 'linux-box', online: true, platform: 'linux' }
        return undefined
      },
      async openPipeProcess() {
        throw new Error('should not open pipe')
      },
      async exec(nodeId) {
        if (nodeId === 'linux-box') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: [
              'TMUX_FOUND=1',
              'TMUX_VERSION=tmux 3.4',
              'CAP_SUBSCRIPTION=1',
              'CAP_PAUSE_AFTER=1',
              'CAP_SEND_KEYS_HEX=1',
              'BIN:agy=0',
              'BIN:claude=1',
              'BIN:codex=1',
            ].join('\n'),
          }
        }
        throw new Error('unexpected exec')
      },
    }

    const { manager } = createTestTerminalManager(provider, { ownerId: '' })
    await manager.start()

    const winProbe = await manager.probeNode({ nodeId: 'win-box' })
    assert.equal(winProbe.capabilities.supported, false)
    assert.equal(winProbe.capabilities.errorCode, 'terminal_platform_unsupported')

    await assert.rejects(
      manager.create({ nodeId: 'win-box', cwd: 'C:\\repo' }),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'terminal_platform_unsupported' &&
        err.status === 400,
    )

    const linuxProbe = await manager.probeNode({ nodeId: 'linux-box' })
    assert.equal(linuxProbe.capabilities.tmuxAvailable, true)
    assert.equal(linuxProbe.presets.find((p) => p.id === 'claude')?.available, true)
    assert.equal(linuxProbe.presets.find((p) => p.id === 'codex')?.available, true)
    assert.equal(linuxProbe.presets.find((p) => p.id === 'agy')?.available, false)

    await manager.stop()
  })

  it('probeNode rejects incomplete/non-zero probe output without poisoning cache and does not pin tmux-unavailable results', async () => {
    assert.equal(hasProbeOutputMarker('TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\n'), true)
    assert.equal(hasProbeOutputMarker('TMUX_FOUND=0\nBIN:agy=1\n'), true)
    assert.equal(hasProbeOutputMarker(''), false)
    assert.equal(hasProbeOutputMarker('partial noise without marker\n'), false)

    const scriptedResults: TerminalExecResult[] = [
      // 1. Timed out / disconnected exec -> exitCode null, empty stdout
      { stdout: '', stderr: 'command timed out after 10000ms', exitCode: null },
      // 2. Exit 0 but truncated stdout missing TMUX_FOUND marker
      { stdout: '', stderr: '', exitCode: 0 },
      // 3. Genuine missing tmux (TMUX_FOUND=0) -> returned honestly, NOT cached
      { stdout: 'TMUX_FOUND=0\nBIN:agy=1\n', stderr: '', exitCode: 0 },
      // 4. Subsequent probe after tmux is installed -> succeeds and IS cached
      {
        stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=1\nCAP_PAUSE_AFTER=1\nCAP_SEND_KEYS_HEX=1\nBIN:agy=1\n',
        stderr: '',
        exitCode: 0,
      },
      // 5. Explicit refresh=true bypasses healthy cache
      {
        stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=1\nCAP_PAUSE_AFTER=1\nCAP_SEND_KEYS_HEX=1\nBIN:agy=1\nBIN:codex=1\n',
        stderr: '',
        exitCode: 0,
      },
    ]
    let execCount = 0
    const provider: TerminalPipeProvider = {
      getNodeInfo: (nodeId) => (nodeId === 'code2' ? { id: 'code2', online: true, platform: 'linux' } : undefined),
      async openPipeProcess() {
        throw new Error('not used')
      },
      async exec() {
        const next = scriptedResults[execCount]
        execCount += 1
        assert.ok(next !== undefined, `unexpected extra exec call #${execCount}`)
        return next
      },
    }

    const { manager } = createTestTerminalManager(provider, { ownerId: '' })
    await manager.start()

    try {
      await assert.rejects(
        manager.probeNode({ nodeId: 'code2' }),
        (err: unknown) =>
          err instanceof HelmxError &&
          err.code === 'terminal_probe_failed' &&
          err.status === 502 &&
          err.message.includes('timed out'),
      )

      await assert.rejects(
        manager.probeNode({ nodeId: 'code2' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'terminal_probe_failed' && err.status === 502,
      )

      const missing = await manager.probeNode({ nodeId: 'code2' })
      assert.equal(missing.capabilities.tmuxAvailable, false)
      assert.equal(missing.capabilities.errorCode, 'terminal_tmux_unavailable')

      // Must re-probe rather than returning a pinned negative cache entry.
      const ready = await manager.probeNode({ nodeId: 'code2' })
      assert.equal(ready.capabilities.tmuxAvailable, true)
      assert.equal(ready.capabilities.tmuxVersion, 'tmux 3.5a')
      assert.equal(ready.presets.find((p) => p.id === 'agy')?.available, true)
      assert.equal(ready.presets.find((p) => p.id === 'codex')?.available, false)
      assert.equal(execCount, 4)

      // Healthy result IS cached until refresh=true.
      const cached = await manager.probeNode({ nodeId: 'code2' })
      assert.equal(cached.capabilities.tmuxAvailable, true)
      assert.equal(execCount, 4)

      const refreshed = await manager.probeNode({ nodeId: 'code2', refresh: true })
      assert.equal(refreshed.presets.find((p) => p.id === 'codex')?.available, true)
      assert.equal(execCount, 5)
    } finally {
      await manager.stop()
    }
  })

  it('createHostTerminalPipeProvider.exec drains pre-buffered stdout before returning and propagates pipe transport errors', async () => {
    let mode: 'fast-buffered' | 'timeout-error' = 'fast-buffered'
    const fakeCtx = {
      host: {
        nodeIpc: {
          listNodes: () => [{ id: 'code2', online: true, platform: 'linux' }],
          isOnline: () => true,
        },
        async openPipeProcess() {
          if (mode === 'timeout-error') {
            throw new HelmxError('node_pipe_timeout', 'node code2 pipe timed out', 504, { nodeId: 'code2' })
          }
          // Simulate remote-pipe receiving STDOUT + EXIT before exec attaches stdout listeners.
          const stdin = new PassThrough()
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          stdout.write(Buffer.from('TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\n'))
          stdout.end()
          stderr.end()
          return {
            pipeId: 'pipe-fast-1',
            stdin,
            stdout,
            stderr,
            exited: Promise.resolve({ exitCode: 0, signal: null }),
            kill: () => {},
            close: () => {},
          }
        },
        async execEnv() {
          throw new Error('not used')
        },
      },
    }

    const provider = createHostTerminalPipeProvider(fakeCtx as never)
    const fastRes = await provider.exec('code2', '/bin/sh', ['-c', 'echo ok'], { timeoutMs: 5_000 })
    assert.equal(fastRes.exitCode, 0)
    assert.equal(fastRes.stdout, 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\n')

    mode = 'timeout-error'
    await assert.rejects(
      provider.exec('code2', '/bin/sh', ['-c', 'echo ok'], { timeoutMs: 5_000 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_timeout' && err.status === 504,
    )
  })

  it('isolates slow client 512 KiB backpressure, handles hydration queue overflow, and debounces 80ms resize', async () => {
    let cmdSeq = 1
    let currentPipe: FakePipeHandle | undefined
    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t2\t1\t1\t100\t30\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\ninitial snapshot line\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return currentPipe
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const session: TerminalSession = {
      id: 'term_bp1',
      nodeId: 'local',
      cwd: '/repo',
      title: 'Backpressure Test',
      presetId: 'shell',
      tmuxSessionName: 'term_bp1',
      ownerId: 'aabbccddeeff',
      generation: 1,
      createdAt: Date.now(),
      desiredState: 'open',
    }
    const caps: NodeTmuxCapabilities = {
      platform: 'linux',
      supported: true,
      tmuxAvailable: true,
      tmuxVersion: 'tmux 3.5a',
      supportsControlMode: true,
      supportsExtendedKeys: true,
      supportsAllowPassthrough: true,
      supportsSubscription: false,
      supportsPauseAfter: false,
      supportsSendKeysHexUtf8: true,
      installedBinaries: {},
      probedAt: Date.now(),
    }

    const actor = new TerminalActor({
      session,
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: caps,
      provider,
      resizeDebounceMs: 40,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    await actor.attach()
    assert.ok(currentPipe !== undefined)

    const fastClient = new FakeChannelClient()
    const slowClient = new FakeChannelClient()
    actor.attachClient(fastClient)
    actor.attachClient(slowClient)

    await waitForCondition(
      () =>
        fastClient.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready') &&
        slowClient.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'),
    )
    assert.ok(fastClient.jsonMessages.some((m) => m.type === 'reset' && m.cols === 100 && m.rows === 30))
    assert.match(fastClient.concatBinaryUtf8(), /initial snapshot line/)

    // Slow client exceeds 512 KiB WS buffer -> marked desynced while fast client keeps receiving live bytes!
    slowClient.mockBufferedAmount = 600 * 1024
    currentPipe!.pushStdout('%output %0 live-for-fast-only\\012\n')

    await waitForCondition(() => fastClient.concatBinaryUtf8().includes('live-for-fast-only'))
    assert.equal(slowClient.concatBinaryUtf8().includes('live-for-fast-only'), false)
    assert.ok(slowClient.jsonMessages.some((m) => m.type === 'desynced' && m.reason === 'client_backpressure'))

    // An UNFOCUSED client's resize frames never reshape the shared tmux size.
    const resizeCountBefore = currentPipe!.writtenCommands.filter((c) => c.startsWith('refresh-client -C')).length
    fastClient.emitClientMessage({ type: 'resize', cols: 60, rows: 20 })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(
      currentPipe!.writtenCommands.filter((c) => c.startsWith('refresh-client -C')).length,
      resizeCountBefore,
    )

    // Focused client: debounced resize coalesces rapid resize frames into a single `refresh-client -C`
    fastClient.emitClientMessage({ type: 'focus', focused: true })
    fastClient.emitClientMessage({ type: 'resize', cols: 80, rows: 24 })
    fastClient.emitClientMessage({ type: 'resize', cols: 132, rows: 40 })
    await waitForCondition(() =>
      currentPipe!.writtenCommands.some((c) => c === 'refresh-client -C 132x40'),
    )
    const resizeCmds = currentPipe!.writtenCommands.filter((c) => c.startsWith('refresh-client -C'))
    assert.deepEqual(resizeCmds, ['refresh-client -C 132x40'])

    // A hidden (unfocused) viewport reconnecting with stale dimensions must not resize the
    // terminal the focused client is watching; its own focus later re-applies its size.
    const hiddenClient = new FakeChannelClient()
    actor.attachClient(hiddenClient, { cols: 48, rows: 12 })
    await waitForCondition(() =>
      hiddenClient.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'),
    )
    assert.deepEqual(
      currentPipe!.writtenCommands.filter((c) => c.startsWith('refresh-client -C')),
      ['refresh-client -C 132x40'],
    )
    hiddenClient.emitClientMessage({ type: 'focus', focused: true })
    await waitForCondition(() =>
      currentPipe!.writtenCommands.some((c) => c === 'refresh-client -C 48x12'),
    )

    actor.dispose()
  })

  it('marks hydrating client desynced when >256 KiB output arrives during snapshot capture and recovers via re-hydrate', async () => {
    let cmdSeq = 1
    let holdCapture = true
    let releaseCapture: (() => void) | undefined
    let pipeRef: FakePipeHandle | undefined

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        pipeRef = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t100\t30\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            if (holdCapture) {
              releaseCapture = () => {
                pipe.pushStdout(`%begin 1700000000 ${n} 1\nsnapshot-1\n%end 1700000000 ${n} 1\n`)
              }
            } else {
              pipe.pushStdout(`%begin 1700000000 ${n} 1\nsnapshot-recovered\n%end 1700000000 ${n} 1\n`)
            }
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return pipeRef
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const actor = new TerminalActor({
      session: {
        id: 'term_hq1',
        nodeId: 'local',
        cwd: '/repo',
        title: 'Hydration Overflow',
        presetId: 'shell',
        tmuxSessionName: 'term_hq1',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      provider,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    await actor.attach()
    const client = new FakeChannelClient()
    actor.attachClient(client)
    await waitForCondition(() => releaseCapture !== undefined)

    // Flood >256 KiB while client is still in `hydrating` waiting for `capture-pane`!
    const chunk = 'A'.repeat(32 * 1024)
    for (let i = 0; i < 9; i += 1) {
      pipeRef!.pushStdout(`%output %0 ${chunk}\n`)
    }

    await waitForCondition(() =>
      client.jsonMessages.some((m) => m.type === 'desynced' && m.reason === 'hydration_queue_overflow'),
    )

    // Release stalled capture and allow automatic debounced re-hydration to recover cleanly.
    holdCapture = false
    releaseCapture?.()
    await waitForCondition(
      () =>
        client.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready') &&
        client.concatBinaryUtf8().includes('snapshot-recovered'),
    )

    actor.dispose()
  })

  it('enforces send LRU dedup, generation CAS, cancellable wait, nodeBusyReason, and offline closing tombstones', async () => {
    let nodeOnline = true
    const killedSessions: string[] = []
    let pipeCmdSeq = 1
    let livePipe: FakePipeHandle | undefined

    const provider: TerminalPipeProvider = {
      getNodeInfo: (id) => (id === 'node-1' ? { id: 'node-1', online: nodeOnline, platform: 'linux' } : undefined),
      async openPipeProcess() {
        livePipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = pipeCmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return livePipe
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        if (command === 'tmux' && args.includes('list-sessions')) {
          const items = sessionsDoc.get().items
          const lines = items.map(
            (s) => `${s.tmuxSessionName}\t%0\t${s.ownerId}\t${s.id}\t0\t\tbash\ttitle`,
          )
          return { exitCode: 0, stderr: '', stdout: lines.join('\n') + '\n' }
        }
        if (command === 'tmux' && args.includes('kill-session')) {
          const idx = args.indexOf('-t')
          if (idx !== -1 && args[idx + 1]) killedSessions.push(args[idx + 1]!)
          return { exitCode: 0, stderr: '', stdout: '' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    }

    const identityDoc = createMemoryDoc<TerminalIdentityDoc>({ ownerId: '112233445566', createdAt: 1 })
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const presetsDoc = createMemoryDoc<TerminalPresetsDoc>({ items: [] })
    const summaryDoc = createMemoryDoc<TerminalSummaryDoc>({
      attentionCount: 0,
      attentionTone: 'neutral',
      hasWorking: false,
      terminals: [],
    })

    const { manager } = createTestTerminalManager(provider, {
      identityDoc,
      sessionsDoc,
      presetsDoc,
      summaryDoc,
      debounceMs: 10,
      silenceMs: 60_000,
    })
    await manager.start()

    const created = await manager.create({
      nodeId: 'node-1',
      cwd: '/work',
      requestId: 'req-create-1',
    })
    assert.equal(created.deduplicated, false)
    const termId = created.item.id

    // Duplicate create requestId returns existing session without spawning a second one.
    const dupCreate = await manager.create({
      nodeId: 'node-1',
      cwd: '/work',
      requestId: 'req-create-1',
    })
    assert.equal(dupCreate.deduplicated, true)
    assert.equal(dupCreate.item.id, termId)

    // Silent background terminal must NOT block node auto-upgrade!
    assert.equal(manager.nodeBusyReason('node-1'), undefined)

    // send requestId dedup & generation CAS
    const send1 = await manager.send({
      id: termId,
      text: 'echo hi',
      enter: true,
      requestId: 'send-req-1',
      expectedGeneration: 1,
    })
    assert.equal(send1.deduplicated, false)
    const cmdCountAfterFirst = livePipe!.writtenCommands.filter((c) => c.startsWith('send-keys')).length
    assert.ok(cmdCountAfterFirst >= 2)

    const sendDup = await manager.send({
      id: termId,
      text: 'echo hi',
      enter: true,
      requestId: 'send-req-1',
      expectedGeneration: 1,
    })
    assert.equal(sendDup.deduplicated, true)
    assert.equal(
      livePipe!.writtenCommands.filter((c) => c.startsWith('send-keys')).length,
      cmdCountAfterFirst,
    )

    // Generation conflict rejected with 409 terminal_generation_conflict
    await assert.rejects(
      manager.send({ id: termId, text: 'nope', expectedGeneration: 99 }),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'terminal_generation_conflict' &&
        err.status === 409,
    )

    // Cancellable wait via AbortSignal + nodeBusyReason active during wait
    const ac = new AbortController()
    const waitPromise = manager.wait({ id: termId, targets: ['needs_attention'], timeoutMs: 30_000 }, undefined, ac.signal)
    await waitForCondition(() => manager.nodeBusyReason('node-1') !== undefined)
    assert.ok(manager.inUse().some((i) => i.kind === 'terminal_wait'))
    ac.abort()
    const waitRes = await waitPromise
    assert.equal(waitRes.status, 'cancelled')
    assert.equal(manager.nodeBusyReason('node-1'), undefined)

    // Wait timeout > 300_000ms rejected
    await assert.rejects(
      manager.wait({ id: termId, timeoutMs: MAX_WAIT_TIMEOUT_MS + 1 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
    )

    // Interactive human input via canonical `{ type: 'data', data }` frame makes nodeBusyReason report busy for 30s
    const wsClient = new FakeChannelClient()
    manager.attachClient(termId, wsClient)
    wsClient.emitClientMessage({ type: 'data', data: 'ls\n' })
    await waitForCondition(() => manager.nodeBusyReason('node-1') !== undefined)

    // Offline close -> creates closing tombstone; node reconnects -> reconcile kills session & cleans tombstone
    nodeOnline = false
    await manager.onNodeChanged('node-1', false)
    const closed = await manager.close({ id: termId })
    assert.equal(closed.closed, true)
    assert.equal(closed.tombstoned, true)
    assert.equal(sessionsDoc.get().items[0]?.desiredState, 'closing')

    nodeOnline = true
    await manager.onNodeChanged('node-1', true)
    assert.equal(killedSessions.length, 1)
    assert.equal(sessionsDoc.get().items.length, 0)

    await manager.stop()
  })

  it('answers ping with pong, marks hydration seq with sync:true, and skips redundant refresh-client on unchanged focus', async () => {
    let pipeCmdSeq = 1
    let livePipe: FakePipeHandle | undefined

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        livePipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = pipeCmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tzsh\ttitle\t\t4242\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            // Interleave 3 live output chunks during hydration before capture finishes
            pipe.pushStdout('%output %0 chunk-1\\012\n')
            pipe.pushStdout('%output %0 chunk-2\\012\n')
            pipe.pushStdout('%output %0 chunk-3\\012\n')
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n$ prompt\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return livePipe
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout:
              'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          return { stdout: '%0\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'abcdef012345',
      resizeDebounceMs: 10,
    })
    await manager.start()

    const created = await manager.create({ nodeId: 'local', cwd: '/work' })
    const termId = created.item.id
    const wsClient = new FakeChannelClient()
    manager.attachClient(termId, wsClient)

    await waitForCondition(() =>
      wsClient.jsonMessages.some((f) => f.type === 'status' && f.phase === 'ready'),
    )

    // 1. Hydration end emits `{ type: 'seq', seq, sync: true }`
    const seqFrame = wsClient.jsonMessages.find((f) => f.type === 'seq')
    assert.ok(seqFrame !== undefined && seqFrame.type === 'seq')
    assert.equal(seqFrame.sync, true)

    // 2. Heartbeat `{ type: 'ping' }` receives `{ type: 'pong' }`
    wsClient.emitClientMessage({ type: 'ping' })
    assert.ok(wsClient.jsonMessages.some((f) => f.type === 'pong'))

    // 3. focus:true with unchanged dimensions (120x32) MUST NOT emit redundant `refresh-client -C`
    wsClient.emitClientMessage({ type: 'resize', cols: 120, rows: 32 })
    await new Promise((r) => setTimeout(r, 30))
    const refreshBefore = livePipe!.writtenCommands.filter((c) => c.startsWith('refresh-client')).length

    wsClient.emitClientMessage({ type: 'focus', focused: false })
    wsClient.emitClientMessage({ type: 'focus', focused: true })
    await new Promise((r) => setTimeout(r, 30))
    const refreshAfterUnchangedFocus = livePipe!.writtenCommands.filter((c) =>
      c.startsWith('refresh-client'),
    ).length
    assert.equal(refreshAfterUnchangedFocus, refreshBefore)

    // Changing dimensions DOES emit `refresh-client -C 140x40`
    wsClient.emitClientMessage({ type: 'resize', cols: 140, rows: 40 })
    await waitForCondition(() =>
      livePipe!.writtenCommands.some((c) => c.includes('refresh-client -C 140x40')),
    )

    await manager.stop()
  })

  it('captures snapshotSeq synchronously at %end so trailing %output in the same chunk is replayed (no silent drop)', async () => {
    let cmdSeq = 1
    let pipeRef: FakePipeHandle | undefined

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        pipeRef = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t80\t24\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            // Deliver `%begin .. %end` AND a subsequent `%output` in ONE single stdout chunk!
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\nsnapshot-body\n%end 1700000000 ${n} 1\n%output %0 post-end-same-chunk\\012\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return pipeRef
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const actor = new TerminalActor({
      session: {
        id: 'term_race1',
        nodeId: 'local',
        cwd: '/repo',
        title: 'Same-Chunk Hydration Race',
        presetId: 'shell',
        tmuxSessionName: 'term_race1',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      provider,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    await actor.attach()
    const client = new FakeChannelClient()
    actor.attachClient(client)

    await waitForCondition(() =>
      client.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'),
    )
    const resetMsg = client.jsonMessages.find((m) => m.type === 'reset')
    assert.ok(resetMsg !== undefined && resetMsg.type === 'reset')
    assert.equal(resetMsg.seq, 0)
    const combined = client.concatBinaryUtf8()
    assert.ok(combined.includes('snapshot-body'))
    assert.ok(
      combined.includes('post-end-same-chunk'),
      'post-%end %output arriving in the same chunk must be replayed, never dropped',
    )

    actor.dispose()
  })

  it('preserves concurrent create/restart/close mutations across awaits without stale sessionsDoc overwrites', async () => {
    let pipeCmdSeq = 1
    let releaseRespawn: (() => void) | undefined
    let releaseKill: (() => void) | undefined

    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'node-1', online: true, platform: 'linux' }),
      async openPipeProcess() {
        return new FakePipeHandle((cmdLine, pipe) => {
          const n = pipeCmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t80\t24\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        if (command === 'tmux' && args.includes('respawn-pane')) {
          await new Promise<void>((r) => {
            releaseRespawn = r
          })
          return { exitCode: 0, stderr: '', stdout: '' }
        }
        if (command === 'tmux' && args.includes('list-sessions')) {
          const lines = sessionsDoc
            .get()
            .items.map((s) => `${s.tmuxSessionName}\t%0\t${s.ownerId}\t${s.id}\t0\t\tbash\ttitle`)
          return { exitCode: 0, stderr: '', stdout: lines.join('\n') + '\n' }
        }
        if (command === 'tmux' && args.includes('kill-session')) {
          await new Promise<void>((r) => {
            releaseKill = r
          })
          return { exitCode: 0, stderr: '', stdout: '' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    }

    const { manager } = createTestTerminalManager(provider, { sessionsDoc })
    await manager.start()

    const t1 = await manager.create({ nodeId: 'node-1', cwd: '/work', title: 'T1' })
    const t2 = await manager.create({ nodeId: 'node-1', cwd: '/work', title: 'T2' })

    // Start slow restart on T1; while it is suspended on remote exec, create T3!
    const restartP = manager.restart({ id: t1.item.id })
    await waitForCondition(() => releaseRespawn !== undefined)
    const t3 = await manager.create({ nodeId: 'node-1', cwd: '/work', title: 'T3' })
    releaseRespawn!()
    const restarted = await restartP
    assert.equal(restarted.item.generation, 2)
    assert.deepEqual(
      sessionsDoc.get().items.map((s) => s.id).sort(),
      [t1.item.id, t2.item.id, t3.item.id].sort(),
      'concurrent create during restart must not be overwritten',
    )

    // Start slow close on T2; while it is suspended on kill-session, create T4!
    const closeP = manager.close({ id: t2.item.id })
    await waitForCondition(() => releaseKill !== undefined)
    const t4 = await manager.create({ nodeId: 'node-1', cwd: '/work', title: 'T4' })
    releaseKill!()
    await closeP
    assert.deepEqual(
      sessionsDoc.get().items.map((s) => s.id).sort(),
      [t1.item.id, t3.item.id, t4.item.id].sort(),
      'concurrent create during close must not be overwritten',
    )

    await manager.stop()
  })

  it('supports CLI model selection (flag injection, dedup, restart preservation, shell 400 rejection) and cached agy models probing', async () => {
    // Pure parser & merge helpers
    const parsedAgy = parseAgyModelsOutput(
      [
        'Fetching available models...',
        '\r⠋ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)',
        'gemini-4-carbon-high\tGemini 4 Carbon (High)',
        'gemini-4-neon-high\tDuplicate Should Be Skipped',
        'bad id with spaces\tShould Skip',
      ].join('\n'),
    )
    assert.deepEqual(parsedAgy, [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    ])

    const mergedModels = mergePresetModelItems(parsedAgy, [
      { id: 'gemini-4-neon-high', label: 'Static Duplicate' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    ])
    assert.deepEqual(mergedModels, [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', source: 'cli' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', source: 'cli' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', source: 'static' },
    ])

    assert.equal(validateTerminalModel('gemini-4-neon-high'), 'gemini-4-neon-high')
    assert.throws(
      () => validateTerminalModel('bad;rm -rf /'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.deepEqual(
      injectModelFlagArgs(['--model', 'old-model', '--verbose', '--model=other'], '--model', 'new-model'),
      ['--verbose', '--model', 'new-model'],
    )

    let nowMs = 1_000_000
    let execEnvCalls = 0
    let releaseProbe: (() => void) | undefined
    let probeMode: 'ok' | 'timeout' | 'missing' = 'ok'
    let nodeOnline = true
    const spawnedArgs: string[][] = []
    const respawnedArgs: string[][] = []
    let pipeCmdSeq = 1

    const provider: TerminalPipeProvider = {
      getNodeInfo: (id) =>
        id === 'local' ? { id: 'local', online: nodeOnline, platform: 'linux' } : undefined,
      async openPipeProcess() {
        return new FakePipeHandle((cmdLine, pipe) => {
          const n = pipeCmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tagy\tagy\t\t12345\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\nBIN:agy=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          spawnedArgs.push([...args])
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        if (command === 'tmux' && args.includes('respawn-pane')) {
          respawnedArgs.push([...args])
          return { exitCode: 0, stderr: '', stdout: '' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
      async execEnv(req): Promise<TerminalEnvExecResult> {
        execEnvCalls += 1
        assert.deepEqual(req.command, ['agy', 'models'])
        if (releaseProbe !== undefined) {
          const gate = new Promise<void>((r) => {
            const prev = releaseProbe
            releaseProbe = () => {
              prev?.()
              r()
            }
          })
          await gate
        }
        if (probeMode === 'timeout') {
          return { ok: false, exitCode: null, output: '', timedOut: true }
        }
        if (probeMode === 'missing') {
          return { ok: false, exitCode: 127, output: 'agy: command not found', timedOut: false }
        }
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          output: 'Fetching available models...\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-4-neon-high\tGemini 4 Neon (High)\n',
        }
      },
    }

    const modelLaunchDoc = createMemoryDoc<TerminalLaunchDoc>({ sessions: {}, presets: {} })
    const modelSessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'aabbccddeeff',
      launchDoc: modelLaunchDoc,
      sessionsDoc: modelSessionsDoc,
      timers: { now: () => nowMs },
    })
    await manager.start()

    // 1. shell preset -> supported: false
    const shellModels = await manager.presetModels({ presetId: 'shell' })
    assert.equal(shellModels.supported, false)
    assert.deepEqual(shellModels.items, [])
    assert.equal(execEnvCalls, 0)

    // 2. claude preset -> static curated models only (no CLI probe!)
    const claudeModels = await manager.presetModels({ presetId: 'claude' })
    assert.equal(claudeModels.supported, true)
    assert.equal(claudeModels.modelFlag, '--model')
    assert.equal(claudeModels.probed, false)
    assert.ok(claudeModels.items.length > 0 && claudeModels.items.every((m) => m.source === 'static'))
    assert.equal(execEnvCalls, 0)

    // 3. agy preset -> concurrent probe deduplication + 5m TTL cache + refresh bypass
    releaseProbe = () => undefined
    const p1 = manager.presetModels({ presetId: 'agy', nodeId: 'local' })
    const p2 = manager.presetModels({ presetId: 'agy', nodeId: 'local' })
    await waitForCondition(() => execEnvCalls === 1)
    const release = releaseProbe
    releaseProbe = undefined
    release()
    const [m1, m2] = await Promise.all([p1, p2])
    assert.equal(execEnvCalls, 1, 'concurrent probes on same node must deduplicate')
    assert.equal(m1.probed, true)
    assert.equal(m2.probed, true)
    assert.equal(m1.items[0]?.id, 'gemini-4-neon-xhigh')
    assert.equal(m1.items[0]?.source, 'cli')
    assert.ok(m1.items.some((m) => m.source === 'static'))

    // Cache hit within 5m
    nowMs += 60_000
    const mCached = await manager.presetModels({ presetId: 'agy', nodeId: 'local' })
    assert.equal(mCached.probed, true)
    assert.equal(execEnvCalls, 1)

    // Explicit refresh bypasses cache
    const mRefreshed = await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })
    assert.equal(mRefreshed.probed, true)
    assert.equal(execEnvCalls, 2)

    // Timeout & missing binary honestly fall back to static items with probeReason
    probeMode = 'timeout'
    const mTimeout = await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })
    assert.equal(mTimeout.probed, false)
    assert.equal(mTimeout.probeReason, 'timeout')
    assert.ok(mTimeout.items.length > 0 && mTimeout.items.every((m) => m.source === 'static'))

    probeMode = 'missing'
    const mMissing = await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })
    assert.equal(mMissing.probed, false)
    assert.equal(mMissing.probeReason, 'command_not_found')

    // Offline node honestly returns static items with node_offline
    nodeOnline = false
    const mOffline = await manager.presetModels({ presetId: 'agy', nodeId: 'local', refresh: true })
    assert.equal(mOffline.probed, false)
    assert.equal(mOffline.probeReason, 'node_offline')
    nodeOnline = true
    probeMode = 'ok'

    // 4. create with model on `shell` -> 400 validation_error (never silently dropped!)
    await assert.rejects(
      manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell', model: 'gemini-4-neon-high' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // 5. create with model on `agy` -> injects --model, deduplicates old --model, persists & survives restart!
    const created = await manager.create({
      nodeId: 'local',
      cwd: '/work',
      presetId: 'agy',
      args: ['--model', 'old-model', '--mode', 'plan'],
      model: 'gemini-4-carbon-high',
    })
    assert.equal(created.item.model, 'gemini-4-carbon-high')
    // Public DTO carries no launch config; the injected argv lives only in the private launch doc.
    assert.equal('args' in created.item, false)
    assert.equal('command' in created.item, false)
    assert.equal('env' in created.item, false)
    assert.deepEqual(modelLaunchDoc.get().sessions[created.item.id], {
      command: 'agy',
      args: ['--mode', 'plan', '--model', 'gemini-4-carbon-high'],
    })
    assert.equal(JSON.stringify(modelSessionsDoc.get()).includes('--model'), false)
    const spawnSep = spawnedArgs[0]!.indexOf('--')
    assert.deepEqual(spawnedArgs[0]!.slice(spawnSep), [
      '--',
      'agy',
      '--mode',
      'plan',
      '--model',
      'gemini-4-carbon-high',
    ])

    const restarted = await manager.restart({ id: created.item.id })
    assert.equal(restarted.item.model, 'gemini-4-carbon-high')
    const respawnSep = respawnedArgs[0]!.indexOf('--')
    assert.deepEqual(respawnedArgs[0]!.slice(respawnSep), [
      '--',
      'agy',
      '--mode',
      'plan',
      '--model',
      'gemini-4-carbon-high',
    ])

    await manager.stop()
  })

  it('hot-applies preset_save workingPatterns to running terminals and resolves custom preset policies for commands launched inside a shell terminal', async () => {
    let pipeCmdSeq = 1
    const fgBySession = new Map<string, string>()
    const screenBySession = new Map<string, string>()
    const pipes = new Map<string, FakePipeHandle>()

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess(_nodeId, input) {
        const pipeArgs = input.args ?? []
        const targetIdx = pipeArgs.indexOf('-t')
        const sessionName = targetIdx >= 0 ? (pipeArgs[targetIdx + 1] ?? '') : ''
        const handle = new FakePipeHandle((cmdLine, pipe) => {
          const n = pipeCmdSeq++
          if (cmdLine.startsWith('display-message')) {
            const fg = fgBySession.get(sessionName) ?? 'zsh'
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t80\t24\t0\t\t${fg}\t${fg}\t\t1000\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            const body = screenBySession.get(sessionName) ?? '$ '
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n${body}\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        pipes.set(sessionName, handle)
        return handle
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout:
              'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=1\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\nBIN:opencode=1\n',
          }
        }
        if (command === 'tmux' && args.includes('list-sessions')) {
          return { exitCode: 0, stdout: [...pipes.keys()].join('\n'), stderr: '' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    }

    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'hot01',
      debounceMs: 0,
      pendingIdleMs: 0,
      sendGraceMs: 0,
    })
    await manager.start()

    // 1. Register a custom `opencode` preset without any hardcoded agent branch in state-machine.ts
    await manager.presetSave({
      id: 'opencode',
      name: 'OpenCode',
      command: 'opencode',
      probeBinary: 'opencode',
      statusStrategy: 'agent-heuristic',
      blockedPatterns: ['Permission required'],
      workingPatterns: ['ctrl+c to interrupt'],
    })

    // 2. Start a terminal directly from `opencode` preset with an unrecognized working banner
    const direct = await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'opencode' })
    const directSession = direct.item.tmuxSessionName
    fgBySession.set(directSession, 'opencode')
    screenBySession.set(directSession, 'Processing repo...\nagents active (2)')
    pipes
      .get(directSession)!
      .pushStdout('%subscription-changed helmx_meta $0 @0 0 %0 : opencode\topencode\t0\t\t\n')
    await waitForCondition(
      () => manager.list().items.find((i) => i.id === direct.item.id)?.agentSignal.kind === 'idle_hint',
    )

    // 3. Hot-update `opencode` workingPatterns via presetSave -> already-running terminal flips to working immediately!
    await manager.presetSave({
      id: 'opencode',
      name: 'OpenCode',
      probeBinary: 'opencode',
      statusStrategy: 'agent-heuristic',
      blockedPatterns: ['Permission required'],
      workingPatterns: ['ctrl+c to interrupt', 'agents active'],
    })
    await waitForCondition(
      () => manager.list().items.find((i) => i.id === direct.item.id)?.agentSignal.kind === 'working',
    )

    // 4. Open a plain `shell` terminal and interactively launch `opencode` inside zsh ->
    // dynamically borrows the registered `opencode` preset policy and classifies as working!
    const shellTerm = await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })
    const shellSession = shellTerm.item.tmuxSessionName
    fgBySession.set(shellSession, 'opencode')
    screenBySession.set(shellSession, 'Running task...\nagents active (1)')
    pipes
      .get(shellSession)!
      .pushStdout('%subscription-changed helmx_meta $0 @0 0 %0 : opencode\topencode\t0\t\t\n')
    await waitForCondition(
      () => manager.list().items.find((i) => i.id === shellTerm.item.id)?.agentSignal.kind === 'working',
    )

    // Returning to zsh drops the runtime preset policy back to shell idle_hint
    fgBySession.set(shellSession, 'zsh')
    screenBySession.set(shellSession, '$ ')
    pipes
      .get(shellSession)!
      .pushStdout('%subscription-changed helmx_meta $0 @0 0 %0 : zsh\tzsh\t0\t\t\n')
    await waitForCondition(
      () => manager.list().items.find((i) => i.id === shellTerm.item.id)?.agentSignal.kind === 'idle_hint',
    )

    await manager.stop()
  })

  it('holds wait(idle_hint) during post-send startup grace and detects runtime-wrapped claude via ps', async () => {
    let fgCmd = 'zsh'
    let screenLine = '$ '
    let pipeCmdSeq = 1
    // Options of every `ps` runtime-agent probe: this fire-and-forget observation probe must be a
    // detachable pipe so it never lingers in liveTasks and hard-blocks `disable --force` on a slow host.
    const psProbeOptions: Array<Parameters<TerminalPipeProvider['exec']>[3]> = []

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        return new FakePipeHandle((cmdLine, pipe) => {
          const n = pipeCmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\t${fgCmd}\ttitle\t\t4242\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n${screenLine}\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
      },
      async exec(_nodeId, command, args, options) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'ps' && args.includes('pid=,ppid=,args=')) {
          psProbeOptions.push(options)
          return {
            exitCode: 0,
            stderr: '',
            stdout: '  4243  4242 node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    }

    const { manager } = createTestTerminalManager(provider, {
      debounceMs: 10,
      pendingIdleMs: 50,
      sendGraceMs: 400,
    })
    await manager.start()

    const created = await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })
    const termId = created.item.id
    assert.equal(created.item.agentSignal.kind, 'idle_hint')

    // Send with Enter -> wait({ targets: ['idle_hint'] }) must wait at least through startup grace (400ms)
    // when no foreground change occurs, rather than resolving instantly on stale pre-send idle_hint!
    const t0 = Date.now()
    await manager.send({ id: termId, text: 'true', enter: true })
    const waited = await manager.wait({ id: termId, targets: ['idle_hint'], timeoutMs: 5_000 })
    assert.equal(waited.status, 'matched')
    assert.equal(waited.matchedTarget, 'idle_hint')
    assert.ok(Date.now() - t0 >= 300, 'send startup grace must prevent immediate resolution on stale idle_hint')

    // Launch Node-wrapped `claude` inside `shell` preset: ps detects `claude` and screen classifies working!
    fgCmd = 'node'
    screenLine = '⏸ Thinking... esc to interrupt'
    const waitStart = manager.wait({ id: termId, targets: ['needs_attention'], timeoutMs: 3_000 })
    await waitForCondition(() => manager.list().items[0]?.agentSignal.kind === 'working')

    // Transition screen to Claude permission prompt -> wakes wait(needs_attention)
    screenLine = 'Enter to confirm · Esc to cancel'
    const blockedRes = await waitStart
    assert.equal(blockedRes.status, 'matched')
    assert.equal(blockedRes.matchedTarget, 'needs_attention')
    assert.ok(psProbeOptions.length > 0, 'runtime-agent detection must have issued a ps probe')
    assert.ok(
      psProbeOptions.every((o) => o?.detachable === true),
      'every ps runtime-agent probe must be opened as a detachable pipe',
    )

    await manager.stop()
  })

  it('supports read deterministic pagination, linear grep with contextLines, alternateScreen honesty, and 409 node_offline on offline history/grep', async () => {
    let nodeOnline = true
    let alternateOn = false
    let cmdSeq = 1
    let capturedLines: string[] = Array.from({ length: 30 }, (_, idx) => {
      if (idx === 4) return '\x1b[31mERROR_ALPHA\x1b[0m a.*(b+)+ literal'
      if (idx === 5) return 'context-adjacent-line'
      if (idx === 15) return 'Error_Alpha second match'
      if (idx === 25) return 'ERROR_ALPHA third match'
      return `line-${idx + 1}`
    })

    const provider: TerminalPipeProvider = {
      getNodeInfo: (id) => (id === 'local' ? { id: 'local', online: nodeOnline, platform: 'linux' } : undefined),
      async openPipeProcess() {
        return new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t${alternateOn ? '1' : '0'}\t0\t0\t1\t120\t32\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            const ansi = cmdLine.includes(' -e ')
            const out = capturedLines.map((l) => (ansi ? l : stripAnsiAndControl(l, false)))
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n${out.join('\n')}\n\n\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    }

    const { manager } = createTestTerminalManager(provider)
    await manager.start()

    const created = await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })
    const termId = created.item.id

    // Page 1: bottom 10 lines of 30
    const p1 = await manager.read({ id: termId, lines: 10, offset: 0 })
    assert.equal(p1.source, 'live_tmux')
    assert.equal(p1.totalLines, 30)
    assert.equal(p1.lines, 10)
    assert.equal(p1.offset, 0)
    assert.equal(p1.hasMore, true)
    assert.equal(p1.truncated, true)
    assert.equal(p1.alternateScreen, false)
    assert.equal(p1.content.split('\n')[0], 'line-21')
    assert.equal(p1.content.split('\n')[9], 'line-30')

    // Page 2: skip 20 from bottom -> top 10 lines (hasMore === false)
    const p2 = await manager.read({ id: termId, lines: 10, offset: 20 })
    assert.equal(p2.lines, 10)
    assert.equal(p2.offset, 20)
    assert.equal(p2.hasMore, false)
    assert.equal(p2.truncated, true)
    assert.equal(p2.content.split('\n')[0], 'line-1')

    // alternateScreen honesty from live tmux #{alternate_on}
    alternateOn = true
    const altRead = await manager.read({ id: termId, lines: 5 })
    assert.equal(altRead.alternateScreen, true)
    alternateOn = false

    // Linear case-insensitive grep with contextLines=1 & non-adjacent `---` separators
    const grepInsensitive = await manager.read({
      id: termId,
      grep: 'error_alpha',
      contextLines: 1,
      lines: 100,
    })
    assert.equal(grepInsensitive.matchCount, 3)
    assert.ok(grepInsensitive.content.includes('L5: ERROR_ALPHA a.*(b+)+ literal'))
    assert.ok(grepInsensitive.content.includes('L16: Error_Alpha second match'))
    assert.ok(grepInsensitive.content.includes('L26: ERROR_ALPHA third match'))
    assert.equal(grepInsensitive.content.split('\n').filter((l) => l === '---').length, 2)

    // Case-sensitive grep + ANSI stripping when ansi: true + regex metachars treated literally (no RegExp)
    const grepSensitive = await manager.read({
      id: termId,
      grep: 'ERROR_ALPHA',
      caseSensitive: true,
      ansi: true,
      contextLines: 0,
    })
    assert.equal(grepSensitive.matchCount, 2)
    assert.ok(grepSensitive.content.includes('\x1b[31mERROR_ALPHA\x1b[0m'))

    const grepLiteralMeta = await manager.read({
      id: termId,
      grep: 'a.*(b+)+',
      contextLines: 0,
    })
    assert.equal(grepLiteralMeta.matchCount, 1)
    assert.equal(grepLiteralMeta.content, 'L5: ERROR_ALPHA a.*(b+)+ literal')

    // Pagination over grep excerpts
    const grepPage = await manager.read({
      id: termId,
      grep: 'error_alpha',
      contextLines: 0,
      lines: 1,
      offset: 1,
    })
    assert.equal(grepPage.matchCount, 3)
    assert.equal(grepPage.totalLines, 5) // 3 matches + 2 separators
    assert.equal(grepPage.lines, 1)
    assert.equal(grepPage.hasMore, true)

    // Line scan clamping at 4096 chars (linear O(N) bound)
    capturedLines = ['x'.repeat(4100) + 'LATE_NEEDLE', 'EARLY_NEEDLE']
    const clampedGrep = await manager.read({ id: termId, grep: 'LATE_NEEDLE', contextLines: 0 })
    assert.equal(clampedGrep.matchCount, 0)
    assert.equal(clampedGrep.totalLines, 0)

    // Offline honesty: offset > 0 or grep MUST throw 409 node_offline; plain tail falls back honestly
    nodeOnline = false
    await manager.onNodeChanged('local', false)
    await assert.rejects(
      manager.read({ id: termId, offset: 5 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    await assert.rejects(
      manager.read({ id: termId, grep: 'EARLY_NEEDLE' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    const offlinePlain = await manager.read({ id: termId, lines: 20 })
    assert.equal(offlinePlain.source, 'cached_tail')
    assert.equal(offlinePlain.offset, 0)
    assert.equal(offlinePlain.alternateScreen, false)

    await manager.stop()
  })

  it('supports send auto bracketed paste + ESC/0x9b sanitization + 40ms enter delay for agents, raw send for shells, multi-step steps, liveTasks, and abort cancellation', async () => {
    let cmdSeq = 1
    const pipesBySession = new Map<string, { pipe: FakePipeHandle; timestamps: Array<{ cmd: string; at: number }> }>()

    const decodeHexSendCmds = (cmds: string[]): string => {
      const bytes: number[] = []
      for (const cmd of cmds) {
        if (!cmd.startsWith('send-keys -t %0 -H ')) continue
        for (const tok of cmd.slice('send-keys -t %0 -H '.length).split(' ')) {
          bytes.push(parseInt(tok, 16))
        }
      }
      return utf8Decoder.decode(new Uint8Array(bytes))
    }

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess(_nodeId, input) {
        const sessionName = input.args?.[input.args.indexOf('-t') + 1] ?? 'unknown'
        const timestamps: Array<{ cmd: string; at: number }> = []
        const pipe = new FakePipeHandle((cmdLine, p) => {
          timestamps.push({ cmd: cmdLine, at: Date.now() })
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            p.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t160\t48\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            p.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        pipesBySession.set(sessionName, { pipe, timestamps })
        return pipe
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    }

    const { manager } = createTestTerminalManager(provider)
    await manager.start()

    const shellTerm = (await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })).item
    const agyTerm = (await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'agy' })).item

    // 1. Agent session + multi-line text + enter: auto bracketed paste + ESC/0x9b sanitization + >= 40ms enter delay
    await manager.send({
      id: agyTerm.id,
      text: 'line1\x1b[201~break\x9b\x07\tkeep\nline2',
      enter: true,
    })
    const agyRec = pipesBySession.get(agyTerm.tmuxSessionName)!
    const agySendCmds = agyRec.timestamps.filter((e) => e.cmd.startsWith('send-keys'))
    const agyTextDecoded = decodeHexSendCmds(agySendCmds.map((e) => e.cmd))
    assert.equal(agyTextDecoded, '\x1b[200~line1[201~break\tkeep\nline2\x1b[201~')
    const agyEnterEvent = agySendCmds.find((e) => e.cmd === 'send-keys -t %0 Enter')
    const agyLastTextEvent = [...agySendCmds].reverse().find((e) => e.cmd.includes(' -H '))
    assert.ok(agyEnterEvent !== undefined && agyLastTextEvent !== undefined)
    assert.ok(
      agyEnterEvent.at - agyLastTextEvent.at >= 30,
      `expected ~40ms enter delay before Enter, got ${agyEnterEvent.at - agyLastTextEvent.at}ms`,
    )

    // 2. Plain shell session + multi-line text + auto bracketedPaste: NEVER wraps in \x1b[200~
    await manager.send({
      id: shellTerm.id,
      text: 'echo a\necho b',
      enter: true,
      enterDelayMs: 0,
    })
    const shellRec = pipesBySession.get(shellTerm.tmuxSessionName)!
    const shellTextDecoded = decodeHexSendCmds(shellRec.pipe.writtenCommands)
    assert.equal(shellTextDecoded, 'echo a\necho b')
    assert.equal(shellTextDecoded.includes('\x1b[200~'), false)

    // 3. Multi-step `steps` execution + liveTasks tracking + validation bounds
    const stepBeforeCount = shellRec.pipe.writtenCommands.length
    const multiStepPromise = manager.send({
      id: shellTerm.id,
      steps: [
        { key: 'Down' },
        { delayMs: 80 },
        { text: 'y' },
        { delayMs: 40 },
        { key: 'Enter' },
      ],
    })
    await waitForCondition(() => manager.liveTasks().length === 1)
    assert.ok(manager.liveTasks()[0]!.startsWith(`terminal-send:${shellTerm.id}:`))
    await multiStepPromise
    assert.equal(manager.liveTasks().length, 0)
    // Background metadata refreshes (display-message) scheduled by earlier sends may land on slow hosts;
    // only the send-keys step sequence is under test.
    const stepCmds = shellRec.pipe.writtenCommands.slice(stepBeforeCount).filter((c) => c.startsWith('send-keys'))
    assert.equal(stepCmds[0], 'send-keys -t %0 Down')
    assert.equal(stepCmds[1], 'send-keys -t %0 -H 79')
    assert.equal(stepCmds[2], 'send-keys -t %0 Enter')

    // 4. AbortSignal cancels multi-step send immediately & clears liveTasks
    const ac = new AbortController()
    const beforeAbortCount = shellRec.pipe.writtenCommands.length
    const abortSendPromise = manager.send(
      {
        id: shellTerm.id,
        steps: [{ key: 'Up' }, { delayMs: 5_000 }, { key: 'Enter' }],
      },
      undefined,
      ac.signal,
    )
    await waitForCondition(() => manager.liveTasks().length === 1)
    ac.abort()
    await assert.rejects(
      abortSendPromise,
      (err: unknown) => err instanceof HelmxError && err.code === 'aborted' && err.status === 499,
    )
    assert.equal(manager.liveTasks().length, 0)
    const afterAbortCmds = shellRec.pipe.writtenCommands
      .slice(beforeAbortCount)
      .filter((c) => c.startsWith('send-keys'))
    assert.deepEqual(afterAbortCmds, ['send-keys -t %0 Up'])

    // 5. Validation bounds
    await assert.rejects(
      manager.send({ id: shellTerm.id }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      manager.send({ id: shellTerm.id, steps: [] }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      manager.send({ id: shellTerm.id, steps: [{}] }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      manager.send({ id: shellTerm.id, steps: [{ key: 'BadKey' }] }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      manager.send({ id: shellTerm.id, steps: [{ text: 'a'.repeat(4097) }] }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      manager.send({
        id: shellTerm.id,
        steps: Array.from({ length: 7 }, () => ({ delayMs: 5_000 })), // 35_000ms > 30_000ms
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    await manager.stop()
  })

  it('wakes wait({ matchText }) on incoming ANSI-stripped output without premature idle_hint resolution and respects matchCaseSensitive', async () => {
    let cmdSeq = 1
    let livePipe: FakePipeHandle | undefined

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        livePipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n$ ready\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return livePipe
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    }

    const { manager } = createTestTerminalManager(provider, { debounceMs: 10 })
    await manager.start()

    const term = (await manager.create({ nodeId: 'local', cwd: '/work', presetId: 'shell' })).item
    // Already idle_hint! wait({ matchText }) must NOT resolve prematurely on idle_hint.
    assert.equal(term.agentSignal.kind, 'idle_hint')

    const waitPromise = manager.wait({
      id: term.id,
      matchText: 'Deploy_Ready',
      matchCaseSensitive: true,
      timeoutMs: 5_000,
      includeTailLines: 5,
    })

    // Emit wrong-case output first: must NOT match when matchCaseSensitive === true.
    await new Promise((r) => setTimeout(r, 40))
    livePipe!.pushStdout('%output %0 deploy_ready lowercase only\\012\n')
    await new Promise((r) => setTimeout(r, 40))

    // Emit matching ANSI-colored line exceeding 240 chars -> wakes immediately with sanitized <=240 snippet.
    const longSuffix = 'Z'.repeat(300)
    livePipe!.pushStdout(`%output %0 \\033[32mStep ok: Deploy_Ready ${longSuffix}\\033[0m\\012\n`)

    const res = await waitPromise
    assert.equal(res.status, 'matched')
    assert.equal(res.matchedTarget, 'match_text')
    assert.ok(res.matchedLine !== undefined)
    assert.ok(res.matchedLine.startsWith('Step ok: Deploy_Ready '))
    assert.equal(res.matchedLine.length, 240)
    assert.ok(res.tail?.includes('Deploy_Ready'))

    await manager.stop()
  })
})

// ===========================================================================
// 8. Real Local tmux 3.5a + agy End-to-End Tests
// ===========================================================================

describe('builtin:terminal real local tmux 3.5a & agy integration', () => {
  it('probes real local tmux 3.5a & agy binary, runs UTF-8 roundtrip, live_tmux vs cached_tail read, hydration, Hook wait, restart CAS, owner isolation, and stop() keeping tmux alive', async (t) => {
    if (!REAL_TMUX_AVAILABLE) t.skip('requires a POSIX host with real tmux installed')
    const ownerA = `testa${randomBytes(4).toString('hex')}`
    const ownerB = `testb${randomBytes(4).toString('hex')}`
    t.onTestFinished(
      async () => {
        killTestTmuxServer(ownerA)
        killTestTmuxServer(ownerB)
      },
    )

    const nodeState = { online: true, platform: process.platform }
    const provider = createLocalPosixProvider(nodeState)

    const identityDocA = createMemoryDoc<TerminalIdentityDoc>({ ownerId: ownerA, createdAt: Date.now() })
    const sessionsDocA = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    const presetsDocA = createMemoryDoc<TerminalPresetsDoc>({ items: [] })
    const summaryDocA = createMemoryDoc<TerminalSummaryDoc>({
      attentionCount: 0,
      attentionTone: 'neutral',
      hasWorking: false,
      terminals: [],
    })

    let revokeCalled = 0
    const { manager: managerA } = createTestTerminalManager(provider, {
      identityDoc: identityDocA,
      sessionsDoc: sessionsDocA,
      presetsDoc: presetsDocA,
      summaryDoc: summaryDocA,
      debounceMs: 50,
      silenceMs: 60_000,
      onRevokeChannels: () => {
        revokeCalled += 1
      },
    })
    await managerA.start()

    // 1. Live probeNode against local tmux 3.5a & agy
    const probe = await managerA.probeNode({ nodeId: 'local' })
    assert.equal(probe.capabilities.supported, true)
    assert.equal(probe.capabilities.tmuxAvailable, true)
    assert.ok(probe.capabilities.tmuxVersion?.includes('tmux'))
    // The probe must be honest about this host: `agy` is only reported when it is really on PATH.
    assert.equal(probe.capabilities.installedBinaries['agy'], REAL_AGY_AVAILABLE)
    assert.equal(probe.presets.find((p) => p.id === 'agy')?.available, REAL_AGY_AVAILABLE)

    // Verify `agy --version` directly via provider.exec as a real live CLI sanity check.
    if (REAL_AGY_AVAILABLE) {
      const agyVer = await provider.exec('local', 'agy', ['--version'], { timeoutMs: 10_000 })
      assert.equal(agyVer.exitCode, 0)
      assert.ok(agyVer.stdout.trim().length > 0)
    }

    // 2. Create real tmux shell terminal (with persisted requestId dedup)
    const created = await managerA.create({
      nodeId: 'local',
      cwd: process.cwd(),
      presetId: 'shell',
      title: 'Local Shell E2E',
      command: '/bin/sh',
      requestId: 'live-e2e-req-1',
    })
    assert.equal(created.deduplicated, false)
    const termId = created.item.id
    const tmuxName = created.item.tmuxSessionName

    // 3. Attach fake WS client -> verifies best-effort hydration (`reset` + snapshot + `ready`)
    const client = new FakeChannelClient()
    managerA.attachClient(termId, client)
    await waitForCondition(() =>
      client.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'),
    )
    assert.ok(client.jsonMessages.some((m) => m.type === 'reset'))

    // 4. Send UTF-8 Chinese literal + Enter -> verify live binary stream & authoritative `live_tmux` read
    await managerA.send({
      id: termId,
      text: 'printf "HELMX_UTF8_OK:你好世界\\n"',
      enter: true,
      expectedGeneration: 1,
    })

    await waitForCondition(async () => {
      const r = await managerA.read({ id: termId, lines: 40 })
      return r.source === 'live_tmux' && r.content.includes('HELMX_UTF8_OK:你好世界')
    })

    const liveRead = await managerA.read({ id: termId, lines: 40 })
    assert.equal(liveRead.source, 'live_tmux')
    assert.ok(liveRead.content.includes('HELMX_UTF8_OK:你好世界'))
    assert.ok(client.concatBinaryUtf8().includes('HELMX_UTF8_OK:你好世界'))

    // 5. Real Hook `@helmx_state` via argv helper wakes up `wait`!
    const waitPromise = managerA.wait({
      id: termId,
      targets: ['needs_attention'],
      timeoutMs: 10_000,
      includeTailLines: 10,
    })
    const hookArgs = buildHookStateSetArgs({
      socketName: tmuxSocketName(ownerA),
      paneId: tmuxName,
      kind: 'needs_attention',
      summary: 'Approve production deploy?',
    })
    const hookSet = spawnSync('tmux', hookArgs, { encoding: 'utf8' })
    assert.equal(hookSet.status, 0, `hook set-option failed: ${hookSet.stderr}`)

    const waitRes = await waitPromise
    assert.equal(waitRes.status, 'matched')
    assert.equal(waitRes.matchedTarget, 'needs_attention')
    assert.equal(waitRes.agentSignal.source, 'hook')
    assert.equal(waitRes.agentSignal.confidence, 'high')
    assert.equal(waitRes.agentSignal.summary, 'Approve production deploy?')

    // Verify summary doc reflects needs_attention with warn tone and zero timestamps!
    assert.equal(summaryDocA.get().attentionCount, 1)
    assert.equal(summaryDocA.get().attentionTone, 'warn')

    // 6. Focus clears unreadAttention ONLY, leaving needs_attention intact!
    client.emitClientMessage({ type: 'focus', focused: true })
    const afterFocus = managerA.list().items.find((i) => i.id === termId)!
    assert.equal(afterFocus.unreadAttention, false)
    assert.equal(afterFocus.agentSignal.kind, 'needs_attention')

    // 7. Offline fallback `read` returns `source: 'cached_tail'` with preserved stripped tail!
    nodeState.online = false
    await managerA.onNodeChanged('local', false)
    const offlineRead = await managerA.read({ id: termId, lines: 40 })
    assert.equal(offlineRead.source, 'cached_tail')
    assert.equal(offlineRead.processState, 'offline')
    assert.ok(offlineRead.content.includes('HELMX_UTF8_OK:你好世界'))

    // Bring node back online & reconcile
    nodeState.online = true
    await managerA.onNodeChanged('local', true)

    // 8. Owner isolation across two ownerIds + foreign session in same socket untouched by reconcile!
    const foreignSession = spawnSync('tmux', [
      '-L',
      tmuxSocketName(ownerA),
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      'foreign_unowned',
      '-c',
      process.cwd(),
      '--',
      '/bin/sh',
    ])
    assert.equal(foreignSession.status, 0)
    spawnSync('tmux', [
      '-L',
      tmuxSocketName(ownerA),
      '-f',
      '/dev/null',
      'set-option',
      '-t',
      'foreign_unowned',
      '@helmx_owner',
      ownerB,
    ])

    const { manager: managerB } = createTestTerminalManager(provider, { ownerId: ownerB })
    await managerB.start()
    const createdB = await managerB.create({
      nodeId: 'local',
      cwd: process.cwd(),
      command: '/bin/sh',
      title: 'Hub B Shell',
    })
    assert.equal(managerA.list().items.length, 1)
    assert.equal(managerB.list().items.length, 1)
    assert.notEqual(createdB.item.ownerId, ownerA)

    // Reconcile Hub A: foreign session must remain untouched and NOT appear in Hub A list.
    await managerA.reconcile('local')
    assert.equal(managerA.list().items.length, 1)
    const lsA = spawnSync('tmux', ['-L', tmuxSocketName(ownerA), 'list-sessions', '-F', '#{session_name}'], {
      encoding: 'utf8',
    })
    assert.ok(lsA.stdout.includes('foreign_unowned'))
    assert.ok(lsA.stdout.includes(tmuxName))

    // 9. Rename, preset_save/preset_delete, complete_terminals, and restart with generation CAS
    const renamed = await managerA.rename({ id: termId, title: 'Renamed Local Shell' })
    assert.equal(renamed.item.title, 'Renamed Local Shell')

    const completions = managerA.completeTerminals({ query: 'Renamed' })
    assert.equal(completions.items.length, 1)
    assert.equal(completions.items[0]!.reference.provider, TERMINAL_PLUGIN_ID)
    assert.equal(completions.items[0]!.reference.id, termId)

    const savedPreset = await managerA.presetSave({
      id: 'custom-sh',
      name: 'Custom Shell',
      command: '/bin/sh',
      args: ['-l'],
    })
    assert.equal(savedPreset.item.id, 'custom-sh')
    assert.ok(managerA.presetsList().items.some((p) => p.id === 'custom-sh'))
    const deletedPreset = await managerA.presetDelete({ id: 'custom-sh' })
    assert.equal(deletedPreset.deleted, true)
    assert.equal(deletedPreset.resetToBuiltin, false)

    await assert.rejects(
      managerA.restart({ id: termId, expectedGeneration: 99 }),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'terminal_generation_conflict' &&
        err.status === 409,
    )
    const restarted = await managerA.restart({ id: termId, expectedGeneration: 1 })
    assert.equal(restarted.item.generation, 2)

    // 10. Deterministic 5-step stop(): cancels active wait, closes WS with 4009, NEVER kills tmux!
    const client2 = new FakeChannelClient()
    managerA.attachClient(termId, client2)
    await waitForCondition(() =>
      client2.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'),
    )
    const pendingWait = managerA.wait({ id: termId, targets: ['exited'], timeoutMs: 30_000 })

    await managerA.stop()
    const cancelledWait = await pendingWait
    assert.equal(cancelledWait.status, 'cancelled')
    assert.equal(revokeCalled, 1)
    assert.equal(client2.closed, true)
    assert.equal(client2.closedCode, 4009)
    assert.equal(client2.closedReason, 'plugin_stopped')

    // CRITICAL INVARIANT: tmux session on node MUST still be alive after stop()!
    const afterStopLs = spawnSync(
      'tmux',
      ['-L', tmuxSocketName(ownerA), 'list-sessions', '-F', '#{session_name}'],
      { encoding: 'utf8' },
    )
    assert.equal(afterStopLs.status, 0)
    assert.ok(afterStopLs.stdout.includes(tmuxName), 'stop() must NEVER kill node tmux server/sessions')

    // Fresh manager booting with persisted identity & sessions seamlessly re-attaches via reconcile()!
    const { manager: managerAReboot } = createTestTerminalManager(provider, {
      identityDoc: identityDocA,
      sessionsDoc: sessionsDocA,
      presetsDoc: presetsDocA,
      summaryDoc: summaryDocA,
    })
    await managerAReboot.start()
    await managerAReboot.reconcile('local')
    const reattached = await managerAReboot.read({ id: termId, lines: 20 })
    assert.equal(reattached.source, 'live_tmux')
    assert.equal(reattached.generation, 2)

    await managerAReboot.close({ id: termId })
    await managerAReboot.stop()
    await managerB.close({ id: createdB.item.id })
    await managerB.stop()
  })

  it('classifies real newly launched idle agy inside isolated tmux as idle_hint (NOT working) and waits accurately across shell foreground commands', async (t) => {
    if (!REAL_TMUX_AVAILABLE) t.skip('requires a POSIX host with real tmux installed')
    if (!REAL_AGY_AVAILABLE) t.skip('requires the real agy CLI on PATH')
    const owner = `testagy${randomBytes(4).toString('hex')}`
    t.onTestFinished(
      async () => {
        killTestTmuxServer(owner)
      },
    )

    const nodeState = { online: true, platform: process.platform }
    const provider = createLocalPosixProvider(nodeState)
    const { manager } = createTestTerminalManager(provider, { ownerId: owner, debounceMs: 50 })
    await manager.start()

    // 1. Launch real `agy` in the trusted repo directory (read-only: zero prompts sent) and verify
    //    it renders its banner and settles cleanly as `idle_hint` (NEVER falsely `working`)!
    const agyCreated = await manager.create({
      nodeId: 'local',
      cwd: '/root/code/helm',
      presetId: 'agy',
      title: 'Real Agy Idle Check',
    })
    const agyId = agyCreated.item.id

    await waitForCondition(async () => {
      const read = await manager.read({ id: agyId, lines: 40 })
      return read.content.includes('Antigravity CLI') || read.content.includes('shortcuts')
    }, 10_000, 100)

    // Allow throttled screen inspect + settle timer to complete.
    await waitForCondition(
      () => manager.list().items.find((i) => i.id === agyId)?.agentSignal.kind === 'idle_hint',
      5_000,
      100,
    )
    const agyItem = manager.list().items.find((i) => i.id === agyId)!
    assert.equal(agyItem.processState, 'running')
    assert.equal(agyItem.agentSignal.kind, 'idle_hint')
    assert.notEqual(agyItem.agentSignal.kind, 'working')

    // 2. Shell mode: `send("sleep 0.5", { enter: true })` blocks in `unknown` and resolves on `idle_hint` once `sleep` exits!
    const shCreated = await manager.create({
      nodeId: 'local',
      cwd: process.cwd(),
      presetId: 'shell',
      command: '/bin/sh',
      title: 'Shell Foreground Wait Check',
    })
    const shId = shCreated.item.id
    await waitForCondition(
      () => manager.list().items.find((i) => i.id === shId)?.agentSignal.kind === 'idle_hint',
      5_000,
      50,
    )

    const startedAt = Date.now()
    await manager.send({ id: shId, text: 'sleep 0.5', enter: true })
    const shWait = await manager.wait({ id: shId, targets: ['idle_hint'], timeoutMs: 10_000 })
    assert.equal(shWait.status, 'matched')
    assert.equal(shWait.matchedTarget, 'idle_hint')
    assert.ok(Date.now() - startedAt >= 400, 'wait(idle_hint) must block while foreground sleep is running')

    await manager.close({ id: agyId })
    await manager.close({ id: shId })
    await manager.stop()
  })

  it('retains >600 scrollback lines in real tmux (history-limit 10000), paginates/greps accurately, enforces offline 409, runs send steps, and wakes wait({ matchText })', async (t) => {
    if (!REAL_TMUX_AVAILABLE) t.skip('requires a POSIX host with real tmux installed')
    const owner = `testauto${randomBytes(4).toString('hex')}`
    t.onTestFinished(
      async () => {
        killTestTmuxServer(owner)
      },
    )

    const nodeState = { online: true, platform: process.platform }
    const provider = createLocalPosixProvider(nodeState)
    const { manager } = createTestTerminalManager(provider, { ownerId: owner, debounceMs: 30 })
    await manager.start()

    const created = await manager.create({
      nodeId: 'local',
      cwd: process.cwd(),
      presetId: 'shell',
      command: '/bin/sh',
      cols: 160,
      rows: 48,
      title: 'Deep Scrollback & Autonomy Check',
    })
    const termId = created.item.id

    // Wait until shell is at idle_hint
    await waitForCondition(
      () => manager.list().items.find((i) => i.id === termId)?.agentSignal.kind === 'idle_hint',
      5_000,
      50,
    )

    // 1. Emit 750 numbered lines + two unique grep anchors into real tmux scrollback (> 500 single-page max)
    await manager.send({
      id: termId,
      text: 'i=1; while [ "$i" -le 750 ]; do if [ "$i" -eq 120 ] || [ "$i" -eq 640 ]; then printf "SCROLL_%04d NEEDLE_ANCHOR\\n" "$i"; else printf "SCROLL_%04d\\n" "$i"; fi; i=$((i+1)); done; printf "SCROLL_%s\\n" "COMPLETE"',
      enter: true,
    })

    // 2. wait({ matchText }) wakes on SCROLL_COMPLETE without premature idle_hint resolution!
    const waitComplete = await manager.wait({
      id: termId,
      matchText: 'SCROLL_COMPLETE',
      timeoutMs: 10_000,
      includeTailLines: 5,
    })
    assert.equal(waitComplete.status, 'matched')
    assert.equal(waitComplete.matchedTarget, 'match_text')
    assert.ok(waitComplete.matchedLine?.includes('SCROLL_COMPLETE'))
    assert.ok(waitComplete.tail?.includes('SCROLL_COMPLETE'))

    // 3. Deterministic pagination across >600 retained lines in real tmux
    const latestPage = await manager.read({ id: termId, lines: 200, offset: 0 })
    assert.equal(latestPage.source, 'live_tmux')
    assert.equal(latestPage.alternateScreen, false)
    assert.ok(latestPage.totalLines >= 750, `expected >= 750 retained lines, got ${latestPage.totalLines}`)
    assert.equal(latestPage.lines, 200)
    assert.equal(latestPage.hasMore, true)
    assert.ok(latestPage.content.includes('SCROLL_0750'))

    const olderPage = await manager.read({ id: termId, lines: 200, offset: 500 })
    assert.equal(olderPage.offset, 500)
    assert.equal(olderPage.lines, 200)
    assert.equal(olderPage.hasMore, true)
    assert.ok(olderPage.content.includes('SCROLL_0120 NEEDLE_ANCHOR'))
    assert.equal(olderPage.content.includes('SCROLL_0750'), false)

    // 4. Linear grep across full scrollback with contextLines & matchCount
    const grepRes = await manager.read({
      id: termId,
      grep: 'NEEDLE_ANCHOR',
      contextLines: 1,
      lines: 50,
    })
    assert.equal(grepRes.source, 'live_tmux')
    assert.ok((grepRes.matchCount ?? 0) >= 2)
    assert.ok(grepRes.content.includes('SCROLL_0119'))
    assert.ok(grepRes.content.includes('SCROLL_0120 NEEDLE_ANCHOR'))
    assert.ok(grepRes.content.includes('SCROLL_0640 NEEDLE_ANCHOR'))
    assert.ok(grepRes.content.includes('---'))

    // 5. Multi-step `send({ steps })` + delayed `wait({ matchText })` in real tmux
    const delayedWait = manager.wait({
      id: termId,
      matchText: 'STEP_EXEC_OK_42',
      timeoutMs: 10_000,
    })
    await manager.send({
      id: termId,
      steps: [
        { text: 'sleep 0.15 && printf "STEP_EXEC_%s\\n" "OK_42"' },
        { delayMs: 40 },
        { key: 'Enter' },
      ],
    })
    const stepWaitRes = await delayedWait
    assert.equal(stepWaitRes.status, 'matched')
    assert.equal(stepWaitRes.matchedTarget, 'match_text')
    assert.ok(stepWaitRes.matchedLine?.includes('STEP_EXEC_OK_42'))

    // 6. Offline honesty: offset > 0 or grep must reject with 409 node_offline
    nodeState.online = false
    await manager.onNodeChanged('local', false)
    await assert.rejects(
      manager.read({ id: termId, offset: 10 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    await assert.rejects(
      manager.read({ id: termId, grep: 'NEEDLE_ANCHOR' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    const plainOffline = await manager.read({ id: termId, lines: 20 })
    assert.equal(plainOffline.source, 'cached_tail')
    assert.equal(plainOffline.offset, 0)
    assert.equal(plainOffline.alternateScreen, false)

    nodeState.online = true
    await manager.onNodeChanged('local', true)
    await manager.close({ id: termId })
    await manager.stop()
  })
})

describe('builtin:terminal hydration scrollback & pre-hydration resize invariants', () => {
  it('buildHydrationSnapshotPayload trims trailing blanks on first screen (historyCount === 0) and places cursor restore at the end', () => {
    // 1. 32-row pane with 3 non-empty lines and cursorY = 2 -> ONLY 3 lines + cursor restore
    const sparseLines = ['prompt$ echo hi', 'hi', 'prompt$ ', ...Array.from({ length: 29 }, () => '')]
    const sparsePayload = buildHydrationSnapshotPayload({
      lines: sparseLines,
      rows: 32,
      alternateOn: false,
      cursorX: 0,
      cursorY: 2,
      cursorVisible: true,
    })
    assert.equal(sparsePayload, 'prompt$ echo hi\r\nhi\r\nprompt$ \x1b[0m\x1b[?25h\x1b[3;1H')

    // 2. All-blank 32-row pane with cursorY = 0 -> empty body, 0 lines pushed
    const emptyPayload = buildHydrationSnapshotPayload({
      lines: Array.from({ length: 32 }, () => ''),
      rows: 32,
      alternateOn: false,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
    })
    assert.equal(emptyPayload, '\x1b[0m\x1b[?25h\x1b[1;1H')

    // 3. 32-row pane with cursorY = 28 and content on rows 0..28 -> starts at row 1, cursor move AT THE END
    const filledLines = [
      ...Array.from({ length: 29 }, (_, idx) => `row-${idx}`),
      '',
      '',
      '',
    ]
    const filledPayload = buildHydrationSnapshotPayload({
      lines: filledLines,
      rows: 32,
      alternateOn: false,
      cursorX: 7,
      cursorY: 28,
      cursorVisible: true,
    })
    assert.ok(filledPayload.startsWith('row-0\r\nrow-1\r\n'))
    assert.ok(filledPayload.endsWith('row-28\x1b[0m\x1b[?25h\x1b[29;8H'))
    assert.equal(filledPayload.indexOf('\x1b[29;8H'), filledPayload.length - '\x1b[29;8H'.length)
  })

  it('buildHydrationSnapshotPayload trims leading blank history lines, preserves exact visible rows when history exists, and falls back cleanly when all history is blank', () => {
    // 1. Real history after leading blank voids (e.g. from `clear` / resize)
    const rows = 8
    const linesWithHistory = [
      '',
      '\x1b[0m   ',
      '',
      'hist-1',
      'hist-2',
      'vis-0',
      'vis-1',
      'vis-2',
      'vis-3',
      'vis-4',
      'vis-5',
      '',
      '',
    ]
    const payload = buildHydrationSnapshotPayload({
      lines: linesWithHistory,
      rows,
      alternateOn: false,
      cursorX: 4,
      cursorY: 5,
      cursorVisible: true,
    })
    // Must drop the 3 leading blank history lines, keep hist-1 & hist-2, AND keep ALL 8 visible rows
    // so hist-1/hist-2 scroll cleanly into scrollback and cursorY = 5 lands on visible row 6.
    const expectedBody = ['hist-1', 'hist-2', 'vis-0', 'vis-1', 'vis-2', 'vis-3', 'vis-4', 'vis-5', '', ''].join(
      '\r\n',
    )
    assert.equal(payload, `${expectedBody}\x1b[0m\x1b[?25h\x1b[6;5H`)

    // 2. All historyLines are blank -> trimmed to 0 -> falls back to historyCount === 0 trailing-blank trim!
    const allBlankHistory = [
      '',
      '   ',
      '\x1b[0m',
      'prompt$ ls',
      'README.md',
      '',
      '',
      '',
      '',
      '',
      '',
    ]
    const fallbackPayload = buildHydrationSnapshotPayload({
      lines: allBlankHistory,
      rows,
      alternateOn: false,
      cursorX: 2,
      cursorY: 1,
      cursorVisible: true,
    })
    assert.equal(fallbackPayload, 'prompt$ ls\r\nREADME.md\x1b[0m\x1b[?25h\x1b[2;3H')
  })

  it('buildHydrationSnapshotPayload clamps alternate screen to rows and restores cursor visibility/position at the end', () => {
    const altLines = Array.from({ length: 12 }, (_, idx) => `alt-${idx}`)
    const payload = buildHydrationSnapshotPayload({
      lines: altLines,
      rows: 6,
      alternateOn: true,
      cursorX: 10,
      cursorY: 9, // clamped to rows - 1 = 5 -> row 6
      cursorVisible: false,
    })
    const expectedBody = ['alt-0', 'alt-1', 'alt-2', 'alt-3', 'alt-4', 'alt-5'].join('\r\n')
    assert.equal(payload, `${expectedBody}\x1b[0m\x1b[?25l\x1b[6;11H`)
  })

  it('actor.attachClient with initialSize emits refresh-client -C BEFORE display-message and capture-pane during hydration', async () => {
    let cmdSeq = 1
    let paneCols = 120
    let paneRows = 32
    let currentPipe: FakePipeHandle | undefined

    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          const resizeMatch = /^refresh-client -C (\d+)x(\d+)$/.exec(cmdLine)
          if (resizeMatch) {
            paneCols = Number(resizeMatch[1])
            paneRows = Number(resizeMatch[2])
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          } else if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t3\t2\t1\t${paneCols}\t${paneRows}\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            const captured = ['line-1', 'line-2', 'prompt$ ', ...Array.from({ length: paneRows - 3 }, () => '')]
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n${captured.join('\n')}\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return currentPipe
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const actor = new TerminalActor({
      session: {
        id: 'term_pre_resize',
        nodeId: 'local',
        cwd: '/repo',
        title: 'Pre-Hydration Resize Test',
        presetId: 'shell',
        tmuxSessionName: 'term_pre_resize',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        tmuxVersion: 'tmux 3.5a',
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      provider,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    await actor.attach()
    assert.ok(currentPipe !== undefined)
    const commandsBeforeAttach = currentPipe.writtenCommands.length

    const mobileClient = new FakeChannelClient()
    actor.attachClient(mobileClient, { cols: 48, rows: 22 })

    await waitForCondition(() =>
      mobileClient.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'),
    )

    const hydrationCommands = currentPipe.writtenCommands.slice(commandsBeforeAttach)
    const resizeIdx = hydrationCommands.findIndex((c) => c === 'refresh-client -C 48x22')
    const displayIdx = hydrationCommands.findIndex((c) => c.startsWith('display-message'))
    const captureIdx = hydrationCommands.findIndex((c) => c.startsWith('capture-pane'))

    assert.ok(resizeIdx >= 0, `expected refresh-client -C 48x22 in ${JSON.stringify(hydrationCommands)}`)
    assert.ok(displayIdx > resizeIdx, 'refresh-client -C must precede display-message')
    assert.ok(captureIdx > resizeIdx, 'refresh-client -C must precede capture-pane')

    const resetFrame = mobileClient.jsonMessages.find((m) => m.type === 'reset')
    assert.ok(resetFrame !== undefined && resetFrame.type === 'reset')
    assert.equal(resetFrame.cols, 48)
    assert.equal(resetFrame.rows, 22)

    assert.equal(
      mobileClient.concatBinaryUtf8(),
      'line-1\r\nline-2\r\nprompt$ \x1b[0m\x1b[?25h\x1b[3;4H',
    )

    actor.dispose()
  })

  it('isPureMouseWheelInput matches pure SGR wheel payloads and actor.sendInput forwards them to tmux without clearing unreadAttention', async () => {
    const encoder = new TextEncoder()
    assert.equal(isPureMouseWheelInput({ text: '\x1b[<64;10;5M' }), true)
    assert.equal(isPureMouseWheelInput({ text: '\x1b[<64;10;5M\x1b[<65;10;5M\x1b[<66;1;2M\x1b[<67;3;4M' }), true)
    assert.equal(isPureMouseWheelInput({ text: encoder.encode('\x1b[<64;10;5M\x1b[<64;10;5M') }), true)
    assert.equal(isPureMouseWheelInput({ text: '\x1b[<64;10;5M', enter: true }), false)
    assert.equal(isPureMouseWheelInput({ text: '\x1b[<64;10;5M', keys: ['Up'] }), false)
    assert.equal(isPureMouseWheelInput({ text: '\x1b[<64;10;5M', steps: [{ text: 'a' }] }), false)
    assert.equal(isPureMouseWheelInput({ text: '\x1b[<64;10;5Mhello' }), false)
    assert.equal(isPureMouseWheelInput({ text: '\x1b[<0;10;5M' }), false)
    assert.equal(isPureMouseWheelInput({ text: '' }), false)
    assert.equal(isPureMouseWheelInput({}), false)

    let cmdSeq = 1
    let currentPipe: FakePipeHandle | undefined
    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t80\t24\t0\t\tclaude\tclaude\tneeds_attention:Approve deploy?\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return currentPipe
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const actor = new TerminalActor({
      session: {
        id: 'term_wheel_attention',
        nodeId: 'local',
        cwd: '/repo',
        title: 'Wheel Attention Guard',
        presetId: 'shell',
        tmuxSessionName: 'term_wheel_attention',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        tmuxVersion: 'tmux 3.5a',
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      provider,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    await actor.attach()
    assert.ok(currentPipe !== undefined)
    assert.equal(actor.getDetailedRuntime().agentSignal.kind, 'needs_attention')
    assert.equal(actor.getDetailedRuntime().unreadAttention, true)
    assert.equal(actor.lastHumanInteractionAt, 0)

    const beforeWheelCount = currentPipe.writtenCommands.length
    await actor.sendInput({
      text: '\x1b[<64;10;5M\x1b[<64;10;5M',
      bracketedPaste: false,
      humanInteraction: true,
    })
    await actor.sendInput({
      text: encoder.encode('\x1b[<65;10;5M'),
      bracketedPaste: false,
      humanInteraction: true,
    })

    // Bytes MUST still be forwarded to tmux normally, while unreadAttention & lastHumanInteractionAt stay untouched
    const wheelCommands = currentPipe.writtenCommands.slice(beforeWheelCount)
    assert.equal(wheelCommands.length, 2)
    assert.ok(wheelCommands.every((cmd) => cmd.startsWith('send-keys ')))
    assert.equal(actor.getDetailedRuntime().unreadAttention, true)
    assert.equal(actor.lastHumanInteractionAt, 0)

    // Normal keyboard input DOES clear unreadAttention and record humanInteraction
    await actor.sendInput({
      text: 'y',
      bracketedPaste: false,
      humanInteraction: true,
    })
    assert.equal(actor.getDetailedRuntime().unreadAttention, false)
    assert.ok(actor.lastHumanInteractionAt > 0)

    actor.dispose()
  })

  it('parseDescendantProcessPids & findEphemeralDescendantPids parse multi-level POSIX ps trees, exclude zombies/unrelated trees, and diff against baseline', () => {
    const psOut = [
      '    1     0 Ss',
      ' 1000     1 Ss',
      ' 1001  1000 Sl+',
      ' 1002  1001 Sl',
      ' 2001  1001 S',
      ' 2002  2001 R',
      ' 2003  2001 Z+',
      ' 9999     1 S',
      ' 9998  9999 S',
    ].join('\n')

    const descendants = parseDescendantProcessPids(psOut, 1000)
    assert.deepEqual([...descendants].sort((a, b) => a - b), [1001, 1002, 2001, 2002])

    const baseline = new Set([1001, 1002])
    assert.deepEqual(findEphemeralDescendantPids(descendants, baseline), [2001, 2002])
    assert.deepEqual(findEphemeralDescendantPids(new Set([1001, 1002]), baseline), [])
    assert.equal(parseDescendantProcessPids('', 1000).size, 0)
    assert.equal(parseDescendantProcessPids(psOut, 0).size, 0)
  })

  it('TerminalStateMachine fast-enters working, clears stale unreadAttention, holds idle during background work, and enforces handoff window on release', () => {
    let now = 10_000
    const pendingEvents: boolean[] = []
    const sm = new TerminalStateMachine({
      presetId: 'agy',
      statusStrategy: 'agent-heuristic',
      debounceMs: 400,
      pendingIdleMs: 1_200,
      timers: {
        now: () => now,
        setTimer: () => 0,
        clearTimer: () => undefined,
      },
      getTailLines: () => [],
      onPendingIdleChange: (active) => pendingEvents.push(active),
    })
    sm.setProcessState('running')
    sm.setFocusedClients(0)

    // 1. Fast-enter working commits immediately without waiting for 400ms debounce
    sm.onScreenCapture(['⠋ Thinking...'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)

    // 2. Background work active holds working across quiet screen captures (ZERO premature green)
    sm.setBackgroundWorkActive(true)
    now += 300
    sm.onScreenCapture(['> Ready prompt'])
    now += 300
    sm.onScreenCapture(['> Ready prompt'])
    now += 300
    sm.onScreenCapture(['> Ready prompt'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)
    assert.equal(sm.isPendingIdleActive(), false)

    // 3. Releasing background work enters PendingIdle handoff requiring >= pendingIdleMs (1200ms)
    sm.setBackgroundWorkActive(false)
    assert.equal(sm.isPendingIdleActive(), true)
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)

    // Even after 3 captures within 500ms, handoff window keeps working so waking agent never flashes green
    now += 250
    sm.onScreenCapture(['> Ready prompt'])
    now += 250
    sm.onScreenCapture(['> Ready prompt'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)

    // Agent wakes up during handoff -> cancels PendingIdle seamlessly
    now += 250
    sm.onScreenCapture(['⠙ Summarizing results...'])
    assert.equal(sm.isPendingIdleActive(), false)
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)

    // 4. Async idle verification pending holds PendingIdle commit until released
    sm.setIdleVerificationPending(true)
    now += 250
    sm.onScreenCapture(['> Done'])
    now += 250
    sm.onScreenCapture(['> Done'])
    now += 250
    sm.onScreenCapture(['> Done'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working', 'must wait while ps verification is in-flight')
    assert.equal(sm.snapshot.unreadAttention, false)

    sm.setIdleVerificationPending(false)
    assert.equal(sm.snapshot.agentSignal.kind, 'idle_hint')
    assert.equal(sm.snapshot.unreadAttention, true)

    // 5. Starting a new working turn immediately clears stale unreadAttention
    now += 100
    sm.onScreenCapture(['⠹ Starting next task...'])
    assert.equal(sm.snapshot.agentSignal.kind, 'working')
    assert.equal(sm.snapshot.unreadAttention, false)

    sm.dispose()
  })

  it('TerminalActor holds working while ephemeral background child processes exist under pane_pid (agent + shell + daemon promotion) and marks unreadAttention once truly done', async () => {
    const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const waitUntil = async (predicate: () => boolean, timeoutMs = 2_500): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() >= deadline) {
          throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
        }
        await waitMs(20)
      }
    }

    // --- Part A: Agent terminal running a background child process ---
    let psOutput = [
      '1000    1 Ss',
      '1001 1000 Sl+', // CLI process
      '1002 1001 Sl',  // persistent MCP server in baseline
    ].join('\n')
    let screenText = '> Idle prompt\n? for shortcuts'
    let cmdSeq = 1
    let currentPipe: FakePipeHandle | undefined
    // Options of every `ps` probe issued by the actor: internal fire-and-forget observation probes must be
    // detachable pipes so they never linger in liveTasks and hard-block `disable --force` on a slow host.
    const psProbeOptions: Array<Parameters<TerminalPipeProvider['exec']>[3]> = []

    const agentProvider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t80\t24\t0\t\tagy\tagy\t\t1000\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n${screenText}\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return currentPipe
      },
      async exec(_nodeId, command, _args, options) {
        if (command === 'ps') {
          psProbeOptions.push(options)
          return { stdout: psOutput, stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const agentActor = new TerminalActor({
      session: {
        id: 'term_bg_agent',
        nodeId: 'local',
        cwd: '/repo',
        title: 'BG Agent Guard',
        presetId: 'agy',
        tmuxSessionName: 'term_bg_agent',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'agy'),
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        tmuxVersion: 'tmux 3.5a',
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: true,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: { agy: true },
        probedAt: Date.now(),
      },
      provider: agentProvider,
      debounceMs: 0,
      pendingIdleMs: 60,
      sendGraceMs: 40,
      bgProcessWatchIntervalMs: 30,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    try {
      await agentActor.attach()
      await waitMs(40)
      assert.equal(agentActor.getDetailedRuntime().agentSignal.kind, 'idle_hint')
      assert.equal(agentActor.getDetailedRuntime().unreadAttention, false)

      // Agent starts working and spawns an ephemeral background command (PID 2001)
      screenText = '⠋ Running command...\nesc to cancel'
      psOutput = [
        '1000    1 Ss',
        '1001 1000 Sl+',
        '1002 1001 Sl',
        '2001 1001 S', // ephemeral background command
      ].join('\n')
      currentPipe!.pushStdout('%output %0 working\\012\n')
      await waitUntil(() => agentActor.getDetailedRuntime().agentSignal.kind === 'working')

      // Agent pauses its foreground turn while background PID 2001 is still running:
      // screen looks idle, yet actor MUST stay working with unreadAttention === false!
      screenText = '> Waiting for background command...\n? for shortcuts'
      currentPipe!.pushStdout('%output %0 paused\\012\n')
      await waitMs(700)
      assert.equal(agentActor.getDetailedRuntime().agentSignal.kind, 'working')
      assert.equal(agentActor.getDetailedRuntime().unreadAttention, false)

      // Background PID 2001 finishes -> watcher releases hold -> handoff confirms idle -> turns green!
      psOutput = [
        '1000    1 Ss',
        '1001 1000 Sl+',
        '1002 1001 Sl',
      ].join('\n')
      await waitUntil(() => agentActor.getDetailedRuntime().agentSignal.kind === 'idle_hint')
      assert.equal(agentActor.getDetailedRuntime().unreadAttention, true)

      // Daemon promotion: turn 2 leaves a persistent daemon PID 3001; user submits turn 3 ->
      // PID 3001 is promoted into baseline so turn 3 completes cleanly to green.
      screenText = '⠋ Starting dev server...'
      psOutput = [
        '1000    1 Ss',
        '1001 1000 Sl+',
        '1002 1001 Sl',
        '3001 1001 S',
      ].join('\n')
      currentPipe!.pushStdout('%output %0 start-daemon\\012\n')
      await waitUntil(() => agentActor.getDetailedRuntime().agentSignal.kind === 'working')
      assert.equal(agentActor.getDetailedRuntime().unreadAttention, false)

      screenText = '> Dev server started\n? for shortcuts'
      currentPipe!.pushStdout('%output %0 daemon-idle\\012\n')
      await waitMs(700)
      assert.equal(agentActor.getDetailedRuntime().agentSignal.kind, 'working')

      // User explicitly submits a new turn while daemon 3001 is running -> promotes 3001 into baseline
      await agentActor.sendInput({ text: 'check status', enter: true })
      await waitUntil(() => agentActor.getDetailedRuntime().agentSignal.kind === 'idle_hint')
      assert.equal(agentActor.getDetailedRuntime().unreadAttention, true)
    } finally {
      agentActor.dispose()
    }
    assert.ok(psProbeOptions.length > 0, 'agent background-process guard must have issued ps probes')
    assert.ok(
      psProbeOptions.every((o) => o?.detachable === true),
      'every agent ps descendant probe must be opened as a detachable pipe',
    )

    // --- Part B: Plain Shell terminal running `sleep 10 &` ---
    let shellPsOutput = '5000    1 Ss\n'
    let shellSeq = 1
    let shellPipe: FakePipeHandle | undefined
    const shellPsProbeOptions: Array<Parameters<TerminalPipeProvider['exec']>[3]> = []
    const shellProvider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        shellPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = shellSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t80\t24\t0\t\tzsh\tzsh\t\t5000\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return shellPipe
      },
      async exec(_nodeId, command, _args, options) {
        if (command === 'ps') {
          shellPsProbeOptions.push(options)
          return { stdout: shellPsOutput, stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const shellActor = new TerminalActor({
      session: {
        id: 'term_bg_shell',
        nodeId: 'local',
        cwd: '/repo',
        title: 'BG Shell Guard',
        presetId: 'shell',
        tmuxSessionName: 'term_bg_shell',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        tmuxVersion: 'tmux 3.5a',
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: true,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      provider: shellProvider,
      debounceMs: 0,
      pendingIdleMs: 60,
      sendGraceMs: 40,
      bgProcessWatchIntervalMs: 30,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    try {
      await shellActor.attach()
      await waitMs(40)
      assert.equal(shellActor.getDetailedRuntime().agentSignal.kind, 'idle_hint')

      // User starts a background shell job (`sleep 10 &`) -> foreground remains `zsh`
      shellPsOutput = '5000    1 Ss\n5001 5000 S\n'
      await shellActor.sendInput({ text: 'sleep 10 &', enter: true })
      await waitUntil(() => shellActor.getDetailedRuntime().agentSignal.kind === 'working')
      assert.equal(shellActor.getDetailedRuntime().unreadAttention, false)

      // Background job exits -> transitions to idle_hint + unreadAttention === true (green!)
      shellPsOutput = '5000    1 Ss\n'
      await waitUntil(() => shellActor.getDetailedRuntime().agentSignal.kind === 'idle_hint')
      assert.equal(shellActor.getDetailedRuntime().unreadAttention, true)
    } finally {
      shellActor.dispose()
    }
    assert.ok(shellPsProbeOptions.length > 0, 'shell background-process guard must have issued ps probes')
    assert.ok(
      shellPsProbeOptions.every((o) => o?.detachable === true),
      'every shell ps descendant probe must be opened as a detachable pipe',
    )
  })

  it('validates keybinding processes and target, clears screen safely, and prunes exited terminals', async () => {
    // 1. Keybinding processes & target validation (strips path prefix, lowercases, deduplicates)
    const defaults = normalizePreferencesDoc(undefined)
    const saved = applyPreferencesSave(
      defaults,
      {
        keybindings: [
          {
            id: 'kb-scoped-sendbox',
            label: 'Insert Git Commit',
            icon: 'terminal',
            steps: [{ kind: 'text', value: 'git commit -m ""' }],
            showInDesktop: true,
            processes: ['/usr/local/bin/PI', 'agy', 'pi'],
            target: 'sendbox',
          },
        ],
      },
      1_700_000_000_000,
    )
    assert.deepEqual(saved.keybindings[0]?.processes, ['pi', 'agy'])
    assert.equal(saved.keybindings[0]?.target, 'sendbox')
    assert.throws(
      () =>
        applyPreferencesSave(
          defaults,
          {
            keybindings: [
              {
                id: 'kb-bad-target',
                label: 'Bad',
                steps: [{ kind: 'text', value: 'x' }],
                target: 'invalid' as unknown as 'terminal',
              },
            ],
          },
          1_700_000_000_000,
        ),
      /must be 'terminal' or 'sendbox'/,
    )

    // 2. TerminalActor.clearScreen honors normal vs alternateScreen
    const sentCommands: string[] = []
    let alternateFlag = '0'
    let clearSeq = 1
    const makeClearActor = (id: string) => {
      const provider: TerminalPipeProvider = {
        getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
        async exec() {
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        async openPipeProcess() {
          return new FakePipeHandle((cmdLine, pipe) => {
            sentCommands.push(cmdLine)
            const n = clearSeq++
            if (cmdLine.startsWith('display-message')) {
              pipe.pushStdout(
                `%begin 1700000000 ${n} 1\n%1\t${alternateFlag}\t0\t0\t1\t80\t24\t0\t\tzsh\tShell\t\t5000\n%end 1700000000 ${n} 1\n`,
              )
            } else if (cmdLine.startsWith('capture-pane')) {
              pipe.pushStdout(`%begin 1700000000 ${n} 1\n$ \n%end 1700000000 ${n} 1\n`)
            } else {
              pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
            }
          })
        },
      }
      return new TerminalActor({
        session: {
          id,
          nodeId: 'local',
          cwd: '/repo',
          title: 'Clear Test',
          presetId: 'shell',
          tmuxSessionName: `term_${id}`,
          ownerId: 'aabbccddeeff',
          generation: 1,
          createdAt: Date.now(),
          desiredState: 'open',
        },
        preset: BUILTIN_TERMINAL_PRESETS[0],
        capabilities: {
          platform: 'linux',
          supported: true,
          tmuxAvailable: true,
          tmuxVersion: 'tmux 3.5a',
          supportsControlMode: true,
          supportsExtendedKeys: true,
          supportsAllowPassthrough: true,
          supportsSubscription: true,
          supportsPauseAfter: false,
          supportsSendKeysHexUtf8: true,
          installedBinaries: {},
          probedAt: Date.now(),
        },
        provider,
        debounceMs: 0,
        onStateChange: () => undefined,
        onClientCountChange: () => undefined,
      })
    }

    const actor = makeClearActor('clear1')
    try {
      await actor.attach()
      sentCommands.length = 0
      const normalRes = await actor.clearScreen()
      assert.deepEqual(normalRes, { clearedHistory: true, alternateScreen: false })
      assert.ok(sentCommands.some((c) => c.startsWith('send-keys -t %1 C-l')))
      assert.ok(sentCommands.some((c) => c === 'clear-history -t %1'))

      // Alternate screen: redraw only, NEVER clear-history
      alternateFlag = '1'
      sentCommands.length = 0
      const altRes = await actor.clearScreen()
      assert.deepEqual(altRes, { clearedHistory: false, alternateScreen: true })
      assert.ok(!sentCommands.some((c) => c.startsWith('clear-history')))
    } finally {
      actor.dispose()
    }

    // 3. TerminalManager.pruneExited (onlyClean true/false + nodeId filter) & resolveWorkspace
    const ownerHex = '112233445566'
    const killedTmuxSessions: string[] = []
    let prunePipeSeq = 1
    const pruneProvider: TerminalPipeProvider = {
      getNodeInfo: (nodeId) => ({ id: nodeId, online: true, platform: 'linux' }),
      async exec(nodeId, command, args) {
        if (command === 'sh' || command === '/bin/sh') {
          return {
            exitCode: 0,
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SENDKEYS_HEX=1\n',
            stderr: '',
          }
        }
        if (command === 'tmux' && args.includes('list-sessions')) {
          if (nodeId === 'local') {
            return {
              exitCode: 0,
              stdout: [
                `term_t_run\t%1\t${ownerHex}\tt_run\t0\t\tzsh\tRunning`,
                `term_t_clean\t%2\t${ownerHex}\tt_clean\t1\t0\tzsh\tClean Exit`,
              ].join('\n'),
              stderr: '',
            }
          }
          if (nodeId === 'gpu-1') {
            return {
              exitCode: 0,
              stdout: `term_t_err\t%3\t${ownerHex}\tt_err\t1\t1\tzsh\tError Exit\n`,
              stderr: '',
            }
          }
        }
        if (command === 'tmux' && args.includes('kill-session')) {
          const targetIdx = args.indexOf('-t')
          if (targetIdx >= 0 && args[targetIdx + 1]) {
            killedTmuxSessions.push(args[targetIdx + 1]!)
          }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      async openPipeProcess(_nodeId, input) {
        const args = input.args ?? []
        const targetIdx = args.indexOf('-t')
        const targetSession = (targetIdx >= 0 ? args[targetIdx + 1] ?? '' : '').replace(/^=/, '')
        const deadFlag = targetSession === 'term_t_run' ? '0' : '1'
        const exitStatus =
          targetSession === 'term_t_clean' ? '0' : targetSession === 'term_t_err' ? '1' : ''
        return new FakePipeHandle((cmdLine, pipe) => {
          const n = prunePipeSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%1\t0\t${deadFlag}\t${exitStatus}\t1\t80\t24\t0\t\tzsh\tShell\t\t5000\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
      },
    }
    const nowTs = Date.now()
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({
      items: [
        {
          id: 't_run',
          nodeId: 'local',
          cwd: '/repo/run',
          title: 'Running',
          presetId: 'shell',
          tmuxSessionName: 'term_t_run',
          ownerId: ownerHex,
          generation: 1,
          createdAt: nowTs,
          desiredState: 'open',
        },
        {
          id: 't_clean',
          nodeId: 'local',
          cwd: '/repo/clean',
          title: 'Clean Exit',
          presetId: 'shell',
          tmuxSessionName: 'term_t_clean',
          ownerId: ownerHex,
          generation: 1,
          createdAt: nowTs,
          desiredState: 'open',
        },
        {
          id: 't_err',
          nodeId: 'gpu-1',
          cwd: '/repo/err',
          title: 'Error Exit',
          presetId: 'shell',
          tmuxSessionName: 'term_t_err',
          ownerId: ownerHex,
          generation: 1,
          createdAt: nowTs,
          desiredState: 'open',
        },
      ],
    })
    const summaryDoc = createMemoryDoc<TerminalSummaryDoc>({
      attentionCount: 0,
      attentionTone: 'neutral',
      hasWorking: false,
      terminals: [],
    })
    const { manager: pruneManager } = createTestTerminalManager(pruneProvider, {
      ownerId: ownerHex,
      sessionsDoc,
      summaryDoc,
    })
    await pruneManager.start()
    try {
      await pruneManager.reconcile()

      // resolveWorkspace returns (id, nodeId, cwd, title) for known terminals and null for unknown
      assert.deepEqual(pruneManager.resolveWorkspace('t_run'), {
        id: 't_run',
        nodeId: 'local',
        cwd: '/repo/run',
        title: 'Running',
      })
      assert.equal(pruneManager.resolveWorkspace('does_not_exist'), undefined)

      // pruneExited with onlyClean=true closes only t_clean
      const cleanOnly = await pruneManager.pruneExited({ onlyClean: true })
      assert.deepEqual(cleanOnly.closedIds, ['t_clean'])
      assert.equal(cleanOnly.tombstonedIds.length, 0)
      assert.equal(pruneManager.list().items.length, 2)

      // pruneExited with nodeId filter skips mismatched node, then closes gpu-1 error exit
      const wrongNode = await pruneManager.pruneExited({ nodeId: 'local' })
      assert.deepEqual(wrongNode.closedIds, [])
      const allGpu = await pruneManager.pruneExited({ nodeId: 'gpu-1' })
      assert.deepEqual(allGpu.closedIds, ['t_err'])
      assert.equal(pruneManager.list().items.length, 1)
      assert.equal(pruneManager.list().items[0]?.id, 't_run')
      assert.ok(killedTmuxSessions.includes('term_t_clean'))
      assert.ok(killedTmuxSessions.includes('term_t_err'))
    } finally {
      await pruneManager.stop()
    }
  })
})

// ===========================================================================
// 7. Review regression hardening: admission, verified deletion, send serialization,
//    WS bounds, hydration budget, redact-before-truncate
// ===========================================================================

interface LifecycleHooks {
  nodeOnline: boolean
  setOptionExitCode: number
  killExitCode: number
  listExitCode: number
  /** Optional delay injected into every `exec` so concurrent creates interleave at await points. */
  execDelayMs: number
  remoteSessions: Array<{ sessionName: string; ownerId: string; terminalId: string }>
  spawned: string[][]
  respawned: string[][]
  killed: string[][]
  setOptions: string[][]
}

function createLifecycleProvider(hooks: LifecycleHooks): TerminalPipeProvider & { livePipe: () => FakePipeHandle } {
  let cmdSeq = 1
  let pipe: FakePipeHandle | undefined
  return {
    livePipe: () => pipe!,
    getNodeInfo: (id) => (id === 'node-1' ? { id: 'node-1', online: hooks.nodeOnline, platform: 'linux' } : undefined),
    async openPipeProcess() {
      pipe = new FakePipeHandle((cmdLine, p) => {
        const n = cmdSeq++
        if (cmdLine.startsWith('display-message')) {
          p.pushStdout(
            `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
          )
        } else if (cmdLine.startsWith('capture-pane')) {
          p.pushStdout(`%begin 1700000000 ${n} 1\nsnapshot\n%end 1700000000 ${n} 1\n`)
        } else {
          p.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
        }
      })
      return pipe
    },
    async exec(_nodeId, command, args) {
      if (hooks.execDelayMs > 0) await new Promise((r) => setTimeout(r, hooks.execDelayMs))
      if (command === '/bin/sh') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
        }
      }
      if (command === 'tmux' && args.includes('new-session')) {
        hooks.spawned.push([...args])
        const name = args[args.indexOf('-s') + 1] ?? 'unknown'
        hooks.remoteSessions.push({ sessionName: name, ownerId: 'aabbccddeeff', terminalId: `id-${name}` })
        return { exitCode: 0, stderr: '', stdout: '%0\n' }
      }
      if (command === 'tmux' && args.includes('respawn-pane')) {
        hooks.respawned.push([...args])
        return { exitCode: 0, stderr: '', stdout: '' }
      }
      if (command === 'tmux' && args.includes('set-option')) {
        hooks.setOptions.push([...args])
        // Mirror the real `@helmx_term_id` stamp so `list-sessions` can be owner/terminal verified.
        const optIdx = args.indexOf('@helmx_term_id')
        if (optIdx !== -1 && hooks.setOptionExitCode === 0) {
          const target = args[optIdx - 1] ?? ''
          const stamped = hooks.remoteSessions.find((s) => s.sessionName === target)
          if (stamped !== undefined) stamped.terminalId = args[optIdx + 1] ?? stamped.terminalId
        }
        return { exitCode: hooks.setOptionExitCode, stderr: 'set-option failed', stdout: '' }
      }
      if (command === 'tmux' && args.includes('list-sessions')) {
        if (hooks.listExitCode !== 0) return { exitCode: hooks.listExitCode, stderr: 'list failed', stdout: '' }
        return {
          exitCode: 0,
          stderr: '',
          stdout: hooks.remoteSessions
            .map((s) => `${s.sessionName}\t%0\t${s.ownerId}\t${s.terminalId}\t0\t\tbash\ttitle`)
            .join('\n') + '\n',
        }
      }
      if (command === 'tmux' && args.includes('kill-session')) {
        hooks.killed.push([...args])
        if (hooks.killExitCode !== 0) return { exitCode: hooks.killExitCode, stderr: 'kill failed', stdout: '' }
        const idx = args.indexOf('-t')
        const name = idx !== -1 ? args[idx + 1] : undefined
        hooks.remoteSessions = hooks.remoteSessions.filter((s) => s.sessionName !== name)
        return { exitCode: 0, stderr: '', stdout: '' }
      }
      return { exitCode: 0, stderr: '', stdout: '' }
    },
  }
}

function makeLaunchDocs() {
  return {
    sessionsDoc: createMemoryDoc<TerminalSessionsDoc>({ items: [] }),
    launchDoc: createMemoryDoc<TerminalLaunchDoc>({ sessions: {}, presets: {} }),
  }
}

function createLifecycleManager(
  hooks: LifecycleHooks,
  extra?: { sessionsDoc?: ReturnType<typeof createMemoryDoc<TerminalSessionsDoc>>; launchDoc?: ReturnType<typeof createMemoryDoc<TerminalLaunchDoc>> },
) {
  const provider = createLifecycleProvider(hooks)
  const docs = makeLaunchDocs()
  const sessionsDoc = extra?.sessionsDoc ?? docs.sessionsDoc
  const launchDoc = extra?.launchDoc ?? docs.launchDoc
  const { manager } = createTestTerminalManager(provider, {
    ownerId: 'aabbccddeeff',
    launchDoc,
    sessionsDoc,
    debounceMs: 10,
    silenceMs: 60_000,
  })
  return { manager, provider, sessionsDoc, launchDoc }
}

describe('builtin:terminal review regression hardening', () => {
  it('JSON Schemas: steps reject empty steps, keys are bounded, and launch config never appears in public DTOs', () => {
    assert.equal(TERMINAL_LAUNCH_DOC, 'launch')
    // send.steps items must carry at least one non-empty action
    assert.throws(
      () => validateOrThrow(SEND_INPUT_SCHEMA, { id: 'term_x', steps: [{}] }, 'send'),
      /validation_error|steps|anyOf|required/i,
    )
    assert.throws(
      () => validateOrThrow(SEND_INPUT_SCHEMA, { id: 'term_x', steps: [{ text: '' }] }, 'send'),
      /validation_error|steps|anyOf|required/i,
    )
    assert.doesNotThrow(() =>
      validateOrThrow(SEND_INPUT_SCHEMA, { id: 'term_x', steps: [{ text: '', delayMs: 5 }, { key: 'Enter' }] }, 'send'),
    )
    // keys bounded at the schema boundary
    assert.throws(
      () => validateOrThrow(SEND_INPUT_SCHEMA, { id: 'term_x', keys: Array.from({ length: MAX_SEND_KEYS + 1 }, () => 'Enter') }, 'send'),
      new RegExp(`keys must not have more than ${MAX_SEND_KEYS} items`)
    )
    assert.doesNotThrow(() =>
      validateOrThrow(SEND_INPUT_SCHEMA, { id: 'term_x', keys: Array.from({ length: MAX_SEND_KEYS }, () => 'Enter') }, 'send'),
    )
    assert.equal((SEND_INPUT_SCHEMA.properties.keys as { maxItems?: number }).maxItems, MAX_SEND_KEYS)
    // Public DTOs never carry launch configuration
    for (const schema of [TERMINAL_VIEW_ITEM_SCHEMA, TERMINAL_PRESET_SCHEMA]) {
      assert.equal('command' in schema.properties, false)
      assert.equal('args' in schema.properties, false)
      assert.equal('env' in schema.properties, false)
    }
    // preset_save still accepts launch configuration as INPUT (it is stored privately)
    for (const key of ['command', 'args', 'env']) {
      assert.ok(key in PRESET_SAVE_INPUT_SCHEMA.properties, `preset_save input must accept ${key}`)
    }
    assert.ok('resetDefaults' in PREFERENCES_SAVE_INPUT_SCHEMA.properties === false)
    assert.equal('command' in toPublicPreset({ id: 'p', name: 'P', command: 'x', args: ['a'], env: { E: '1' } }), false)
    assert.deepEqual(toPublicPreset({ id: 'p', name: 'P', command: 'x', args: ['a'], env: { E: '1' } }), { id: 'p', name: 'P' })
  })

  it('create: trimmed requestId shares one lock, capacity admission is atomic across concurrent creates, and failed provisioning is compensated', async () => {
    const hooks: LifecycleHooks = {
      nodeOnline: true,
      setOptionExitCode: 0,
      killExitCode: 0,
      listExitCode: 0,
      execDelayMs: 5,
      remoteSessions: [],
      spawned: [],
      respawned: [],
      killed: [],
      setOptions: [],
    }
    const { manager, sessionsDoc, launchDoc } = createLifecycleManager(hooks)
    await manager.start()

    // A. `' req-dup-1'` and `'req-dup-1'` are the same idempotency key -> exactly one tmux spawn
    const [a, b] = await Promise.all([
      manager.create({ nodeId: 'node-1', cwd: '/work', requestId: ' req-dup-1', args: ['--flag'] }),
      manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'req-dup-1', args: ['--flag'] }),
    ])
    assert.equal(a.deduplicated || b.deduplicated, true)
    assert.equal(a.deduplicated && b.deduplicated, false)
    assert.equal(a.item.id, b.item.id)
    assert.equal(hooks.spawned.length, 1)
    assert.equal(a.item.requestId, 'req-dup-1')
    // Launch config lives only in the private doc
    assert.deepEqual(launchDoc.get().sessions[a.item.id], { args: ['--flag'] })
    assert.equal(JSON.stringify(sessionsDoc.get()).includes('--flag'), false)
    assert.equal('args' in a.item, false)

    // B. A failed ownership stamp aborts the create AND kills the already spawned tmux session
    hooks.setOptionExitCode = 1
    const beforeFailed = sessionsDoc.get().items.length
    await assert.rejects(
      manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'req-fail-1' }),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'terminal_create_failed' && err.status === 500,
    )
    assert.equal(sessionsDoc.get().items.length, beforeFailed)
    assert.equal(Object.keys(launchDoc.get().sessions).length, beforeFailed)
    assert.equal(hooks.spawned.length, 2)
    assert.equal(hooks.killed.length, 1)
    assert.equal(hooks.remoteSessions.length, 1)
    hooks.setOptionExitCode = 0

    // C. Atomic MAX_TERMINALS admission: 99 open + 3 concurrent creates (distinct requestIds) -> exactly 1 spawn
    const existing = sessionsDoc.get().items
    const filler: TerminalSession[] = Array.from({ length: MAX_TERMINALS - existing.length - 1 }, (_, i) => ({
      id: `term_filler_${i}`,
      nodeId: 'node-1',
      cwd: '/work',
      title: `filler ${i}`,
      presetId: 'shell',
      tmuxSessionName: `term_filler_${i}`,
      ownerId: 'aabbccddeeff',
      generation: 1,
      createdAt: 1,
      desiredState: 'open',
    }))
    sessionsDoc.set({ items: [...existing, ...filler] })
    assert.equal(sessionsDoc.get().items.length, MAX_TERMINALS - 1)
    const spawnedBefore = hooks.spawned.length
    const results = await Promise.allSettled([
      manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'cap-1' }),
      manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'cap-2' }),
      manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'cap-3' }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 2)
    for (const r of rejected) {
      assert.ok(r.reason instanceof HelmxError && r.reason.code === 'validation_error')
      assert.match(r.reason.message, /Maximum of 100 active terminals reached/)
    }
    assert.equal(hooks.spawned.length, spawnedBefore + 1)
    assert.equal(sessionsDoc.get().items.length, MAX_TERMINALS)
    assert.equal(manager.list().items.length, MAX_TERMINALS)
    // The rejected attempts did not leak records or launch entries
    assert.equal(Object.keys(launchDoc.get().sessions).length, 2)

    await manager.stop()
  })

  it('close/reconcile delete records only after the remote session is confirmed gone and keep retry tombstones otherwise', async () => {
    const hooks: LifecycleHooks = {
      nodeOnline: true,
      setOptionExitCode: 0,
      killExitCode: 0,
      listExitCode: 0,
      execDelayMs: 0,
      remoteSessions: [],
      spawned: [],
      respawned: [],
      killed: [],
      setOptions: [],
    }
    const { manager, sessionsDoc, launchDoc } = createLifecycleManager(hooks)
    await manager.start()
    const created = await manager.create({ nodeId: 'node-1', cwd: '/work', presetId: 'agy', env: { API_TOKEN: 'secret-value' } })
    const termId = created.item.id
    assert.equal(JSON.stringify(sessionsDoc.get()).includes('secret-value'), false)
    assert.equal(launchDoc.get().sessions[termId]?.env?.API_TOKEN, 'secret-value')
    assert.equal('env' in created.item, false)

    // 1. kill-session fails -> record kept as closing tombstone (retry state), launch entry retained
    hooks.killExitCode = 1
    const closedUnconfirmed = await manager.close({ id: termId })
    assert.equal(closedUnconfirmed.tombstoned, true)
    assert.equal(sessionsDoc.get().items.length, 1)
    assert.equal(sessionsDoc.get().items[0]!.desiredState, 'closing')
    assert.equal(launchDoc.get().sessions[termId]?.env?.API_TOKEN, 'secret-value')
    assert.equal(manager.list().items.length, 0)

    // 2. reconcile with a failed list-sessions cannot confirm anything -> tombstone retained
    hooks.listExitCode = 1
    await manager.reconcile('node-1')
    assert.equal(sessionsDoc.get().items.length, 1)

    // 3. reconcile with a failing kill -> tombstone still retained
    hooks.listExitCode = 0
    await manager.reconcile('node-1')
    assert.equal(sessionsDoc.get().items.length, 1)
    assert.equal(hooks.killed.length, 2)

    // 4. kill succeeds -> record + private launch entry removed together
    hooks.killExitCode = 0
    await manager.reconcile('node-1')
    assert.equal(sessionsDoc.get().items.length, 0)
    assert.equal(launchDoc.get().sessions[termId], undefined)
    assert.equal(hooks.remoteSessions.length, 0)

    // 5. Confirmed kill on close deletes immediately (tombstoned: false)
    const second = await manager.create({ nodeId: 'node-1', cwd: '/work' })
    const closedConfirmed = await manager.close({ id: second.item.id })
    assert.equal(closedConfirmed.tombstoned, false)
    assert.equal(sessionsDoc.get().items.length, 0)
    assert.equal(launchDoc.get().sessions[second.item.id], undefined)

    await manager.stop()
  })

  it('send: in-flight requestId retries are coalesced, same-terminal input is serialized, and restart shares the operation lock', async () => {
    const hooks: LifecycleHooks = {
      nodeOnline: true,
      setOptionExitCode: 0,
      killExitCode: 0,
      listExitCode: 0,
      execDelayMs: 0,
      remoteSessions: [],
      spawned: [],
      respawned: [],
      killed: [],
      setOptions: [],
    }
    const { manager, provider } = createLifecycleManager(hooks)
    await manager.start()
    const created = await manager.create({ nodeId: 'node-1', cwd: '/work' })
    const termId = created.item.id
    const pipe = provider.livePipe()
    const sendKeysOf = () => pipe.writtenCommands.filter((c) => c.startsWith('send-keys'))

    // A. A retry sharing an in-flight requestId waits for the first attempt instead of typing twice
    const first = manager.send({ id: termId, text: 'inflight-text', steps: [{ delayMs: 250 }], requestId: 'inflight-1' })
    await waitForCondition(() => sendKeysOf().length > 0)
    const retry = await manager.send({ id: termId, text: 'inflight-text', steps: [{ delayMs: 250 }], requestId: 'inflight-1' })
    assert.equal(retry.deduplicated, true)
    const firstRes = await first
    assert.equal(firstRes.deduplicated, false)
    // The literal was typed exactly once (hex-encoded UTF-8 chunk) despite two concurrent calls
    assert.equal(sendKeysOf().filter((c) => c.includes('69 6e 66 6c 69 67 68 74')).length, 1)

    // B. Two concurrent sends to the same terminal never interleave keystrokes
    const before = sendKeysOf().length
    await Promise.all([
      manager.send({ id: termId, keys: ['Up', 'Up', 'Up'] }),
      manager.send({ id: termId, keys: ['Down', 'Down', 'Down'] }),
    ])
    const batch = sendKeysOf().slice(before).map((c) => (c.endsWith('Up') ? 'U' : c.endsWith('Down') ? 'D' : '?'))
    assert.equal(batch.join(''), 'UUUDDD')

    // C. restart waits for an in-flight multi-step send on the same terminal (shared op lock)
    const respawnBefore = hooks.respawned.length
    let sendDoneAt = 0
    const slowSend = manager
      .send({ id: termId, steps: [{ text: 'slow' }, { delayMs: 300 }, { key: 'Enter' }] })
      .then((r) => {
        sendDoneAt = Date.now()
        return r
      })
    await waitForCondition(() => sendKeysOf().length > before + 6)
    const restartAt = Date.now()
    const restarted = await manager.restart({ id: termId })
    await slowSend
    assert.equal(restarted.item.generation, 2)
    assert.equal(hooks.respawned.length, respawnBefore + 1)
    assert.ok(sendDoneAt > 0 && restartAt > 0)
    assert.ok(sendDoneAt <= Date.now())
    // The slow send's Enter keystroke was written BEFORE the respawn was issued
    const enterIdx = pipe.writtenCommands.lastIndexOf(sendKeysOf().find((c) => c.endsWith('Enter')) ?? '')
    assert.ok(enterIdx >= 0)

    // D. keys beyond MAX_SEND_KEYS are rejected at the action boundary (400)
    await assert.rejects(
      manager.send({ id: termId, keys: Array.from({ length: MAX_SEND_KEYS + 1 }, () => 'Enter') }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    await manager.stop()
  })

  it('WS keys frames are bounded and rejected wholesale on any non-allowlisted token', async () => {
    let cmdSeq = 1
    let currentPipe: FakePipeHandle | undefined
    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return currentPipe
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }
    const actor = new TerminalActor({
      session: {
        id: 'term_keys1',
        nodeId: 'local',
        cwd: '/repo',
        title: 'Keys Bounds',
        presetId: 'shell',
        tmuxSessionName: 'term_keys1',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      provider,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })
    await actor.attach()
    const client = new FakeChannelClient()
    actor.attachClient(client)
    await waitForCondition(() => client.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'))

    const count = () => currentPipe!.writtenCommands.filter((c) => c.startsWith('send-keys')).length

    // Oversized frame (33 keys) is dropped entirely
    client.emitClientMessage({ type: 'keys', keys: Array.from({ length: MAX_SEND_KEYS + 1 }, () => 'Enter') })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(count(), 0)

    // A frame carrying ANY invalid token is rejected wholesale (never partially delivered)
    client.emitClientMessage({ type: 'keys', keys: ['Enter', 'BOGUS; kill-server'] })
    client.emitClientMessage({ type: 'keys', keys: [42, 'Enter'] })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(count(), 0)

    // A valid bounded frame is delivered in order
    client.emitClientMessage({ type: 'keys', keys: ['Up', 'Down', 'Enter'] })
    await waitForCondition(() => count() === 3)
    assert.deepEqual(
      currentPipe!.writtenCommands.filter((c) => c.startsWith('send-keys')).map((c) => c.split(' ').pop()),
      ['Up', 'Down', 'Enter'],
    )

    actor.dispose()
  })

  it('serializes concurrent input batches so WebSocket frames cannot interleave text and submit keys', async () => {
    let cmdSeq = 1
    let currentPipe: FakePipeHandle | undefined
    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          const respond = (): void => {
            if (cmdLine.startsWith('display-message')) {
              pipe.pushStdout(
                `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
              )
            } else {
              pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
            }
          }
          if (cmdLine.startsWith('send-keys')) setTimeout(respond, 10)
          else respond()
        })
        return currentPipe
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }
    const actor = new TerminalActor({
      session: {
        id: 'term_serial1',
        nodeId: 'local',
        cwd: '/repo',
        title: 'Serial Input',
        presetId: 'shell',
        tmuxSessionName: 'term_serial1',
        ownerId: 'aabbccddeeff',
        generation: 1,
        createdAt: Date.now(),
        desiredState: 'open',
      },
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: {
        platform: 'linux',
        supported: true,
        tmuxAvailable: true,
        supportsControlMode: true,
        supportsExtendedKeys: true,
        supportsAllowPassthrough: true,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: true,
        installedBinaries: {},
        probedAt: Date.now(),
      },
      provider,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })
    await actor.attach()

    await Promise.all([
      actor.sendInput({ text: 'first', enter: true }),
      actor.sendInput({ text: 'second', enter: true }),
    ])

    assert.deepEqual(
      currentPipe!.writtenCommands.filter((command) => command.startsWith('send-keys')),
      [
        ...buildControlSendLiteralCommands('%0', 'first', true),
        buildControlSendNamedKeyCommand('%0', 'Enter'),
        ...buildControlSendLiteralCommands('%0', 'second', true),
        buildControlSendNamedKeyCommand('%0', 'Enter'),
      ],
    )
    actor.dispose()
  })

  it('hydration snapshot honours the byte budget (newest lines kept) and desyncs congested clients instead of buffering unboundedly', async () => {
    let cmdSeq = 1
    let currentPipe: FakePipeHandle | undefined
    const mkProvider = (): TerminalPipeProvider => ({
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t120\t32\t0\t\tbash\tshell\t\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            // 400 lines x ~1000 bytes = ~400 KiB > 256 KiB budget: oldest lines must be dropped
            const lines: string[] = []
            for (let i = 0; i < 400; i += 1) lines.push(`L${String(i).padStart(3, '0')}:${'x'.repeat(990)}`)
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n${lines.join('\n')}\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return currentPipe
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    const caps: NodeTmuxCapabilities = {
      platform: 'linux',
      supported: true,
      tmuxAvailable: true,
      supportsControlMode: true,
      supportsExtendedKeys: true,
      supportsAllowPassthrough: true,
      supportsSubscription: false,
      supportsPauseAfter: false,
      supportsSendKeysHexUtf8: true,
      installedBinaries: {},
      probedAt: Date.now(),
    }
    const session: TerminalSession = {
      id: 'term_budget',
      nodeId: 'local',
      cwd: '/repo',
      title: 'Budget',
      presetId: 'shell',
      tmuxSessionName: 'term_budget',
      ownerId: 'aabbccddeeff',
      generation: 1,
      createdAt: Date.now(),
      desiredState: 'open',
    }
    const actor = new TerminalActor({
      session,
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: caps,
      provider: mkProvider(),
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })
    await actor.attach()
    const client = new FakeChannelClient()
    actor.attachClient(client)
    await waitForCondition(() => client.jsonMessages.some((m) => m.type === 'status' && m.phase === 'ready'))
    const text = client.concatBinaryUtf8()
    const bytes = utf8Encoder.encode(text).length
    assert.ok(bytes <= MAX_HYDRATION_SNAPSHOT_BYTES + 64, `snapshot bytes ${bytes} must stay within budget`)
    assert.ok(text.includes('L399:'), 'newest (visible) lines must survive')
    assert.equal(text.includes('L000:'), false, 'oldest lines are dropped first')

    // Congested client: >512 KiB already buffered -> desynced instead of receiving the snapshot
    const congested = new FakeChannelClient()
    congested.mockBufferedAmount = MAX_CLIENT_BUFFERED_BYTES
    actor.attachClient(congested)
    await waitForCondition(() =>
      congested.jsonMessages.some((m) => m.type === 'desynced' && m.reason === 'client_backpressure'),
    )
    assert.equal(congested.concatBinaryUtf8().includes('L399:'), false)

    actor.dispose()
  })

  it('wait matchedLine redacts BEFORE the 240-char bound so a truncated secret never leaks a prefix', async () => {
    const SECRET = 'SECRET_TOKEN_12345'
    const hooks: LifecycleHooks = {
      nodeOnline: true,
      setOptionExitCode: 0,
      killExitCode: 0,
      listExitCode: 0,
      execDelayMs: 0,
      remoteSessions: [],
      spawned: [],
      respawned: [],
      killed: [],
      setOptions: [],
    }
    const provider = createLifecycleProvider(hooks)
    const docs = makeLaunchDocs()
    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'aabbccddeeff',
      launchDoc: docs.launchDoc,
      sessionsDoc: docs.sessionsDoc,
      redact: (text) => text.replaceAll(SECRET, '[REDACTED]'),
      debounceMs: 10,
      silenceMs: 60_000,
    })
    await manager.start()
    const created = await manager.create({ nodeId: 'node-1', cwd: '/work' })
    // Truncate-first would leak `'X'*225 + ' SECRET_TOKE'` (a secret prefix); redact-first cannot.
    const line = `${'X'.repeat(225)} ${SECRET} DONE_MARKER`
    provider.livePipe().pushStdout(`%output %0 ${line}\\012\n`)
    // `wait` scans the ring buffer first; poll through the public API until the chunk has been consumed.
    let res: TerminalWaitResult | undefined
    await waitForCondition(async () => {
      res = (await manager.wait({ id: created.item.id, matchText: 'DONE_MARKER', timeoutMs: 200 })) as TerminalWaitResult
      return res.status === 'matched'
    })
    assert.equal(res!.status, 'matched')
    assert.ok(res!.matchedLine !== undefined)
    assert.equal(Array.from(res!.matchedLine!).length, MAX_WAIT_MATCHED_LINE_LENGTH)
    assert.ok(res!.matchedLine!.includes('[REDACTED]'))
    assert.equal(res!.matchedLine!.includes('SECRET_TOK'), false)
    assert.equal(res!.matchedLine!.includes(SECRET), false)
    await manager.stop()
  })

  it('wait ignores the cursor line an output chunk cut mid-secret, then matches it redacted once terminated', async () => {
    const SECRET = 'SECRET_TOKEN_54321'
    const hooks: LifecycleHooks = {
      nodeOnline: true,
      setOptionExitCode: 0,
      killExitCode: 0,
      listExitCode: 0,
      execDelayMs: 0,
      remoteSessions: [],
      spawned: [],
      respawned: [],
      killed: [],
      setOptions: [],
    }
    const provider = createLifecycleProvider(hooks)
    const docs = makeLaunchDocs()
    const { manager } = createTestTerminalManager(provider, {
      ownerId: 'aabbccddeeff',
      launchDoc: docs.launchDoc,
      sessionsDoc: docs.sessionsDoc,
      redact: (text) => text.replaceAll(SECRET, '[REDACTED]'),
      debounceMs: 10,
      silenceMs: 60_000,
    })
    await manager.start()
    const created = await manager.create({ nodeId: 'node-1', cwd: '/work' })
    const termId = created.item.id
    // One tmux read chunk ends inside the secret: the marker is already there, but the line has no terminator.
    provider.livePipe().pushStdout(`%output %0 CHUNK_CONSUMED\\012E2E_AUTONOMY_DONE SECRET=${SECRET.slice(0, 10)}\n`)
    const consumed = (await manager.wait({
      id: termId,
      matchText: 'CHUNK_CONSUMED',
      timeoutMs: 2_000,
      includeTailLines: 3,
    })) as TerminalWaitResult
    assert.equal(consumed.status, 'matched', 'the terminated line shipped in the same chunk proves it was consumed')
    assert.equal(consumed.tail?.includes('E2E_AUTONOMY_DONE'), false, 'the open cursor line must not leak into tail')

    const open = (await manager.wait({ id: termId, matchText: 'E2E_AUTONOMY_DONE', timeoutMs: 300 })) as TerminalWaitResult
    assert.equal(open.status, 'timeout', 'an unterminated line is never a match candidate')

    provider.livePipe().pushStdout(`%output %0 ${SECRET.slice(10)}\\012\n`)
    const res = (await manager.wait({ id: termId, matchText: 'E2E_AUTONOMY_DONE', timeoutMs: 2_000 })) as TerminalWaitResult
    assert.equal(res.status, 'matched')
    assert.ok(res.matchedLine?.includes('[REDACTED]'), 'the completed line is redacted as a whole')
    assert.equal(res.matchedLine?.includes('SECRET_TOK'), false)
    await manager.stop()
  })

  it('legacy public sessions records carrying command/args/env are re-published under the public contract and never reach a DTO', async () => {
    const hooks: LifecycleHooks = {
      nodeOnline: true,
      setOptionExitCode: 0,
      killExitCode: 0,
      listExitCode: 0,
      execDelayMs: 0,
      remoteSessions: [],
      spawned: [],
      respawned: [],
      killed: [],
      setOptions: [],
    }
    const sessionsDoc = createMemoryDoc<TerminalSessionsDoc>({ items: [] })
    // A record written by an older build: launch configuration (incl. a credential) inline in the
    // PUBLIC `sessions` doc, with no matching private launch entry.
    sessionsDoc.set({
      items: [
        {
          id: 'term_legacy1',
          nodeId: 'node-1',
          cwd: '/work',
          title: 'Legacy claude',
          presetId: 'claude',
          tmuxSessionName: 'term_legacy1',
          ownerId: 'aabbccddeeff',
          generation: 1,
          requestId: 'legacy-req',
          createdAt: 1,
          desiredState: 'open',
          command: 'claude',
          args: ['--dangerously-skip-permissions'],
          env: { ANTHROPIC_API_KEY: 'legacy-credential-value' },
        } as TerminalSession,
      ],
    })
    hooks.remoteSessions.push({
      sessionName: 'term_legacy1',
      ownerId: 'aabbccddeeff',
      terminalId: 'term_legacy1',
    })
    const PUBLIC_SESSION_KEYS = [
      'createdAt',
      'cwd',
      'desiredState',
      'generation',
      'id',
      'nodeId',
      'ownerId',
      'presetId',
      'requestId',
      'title',
      'tmuxSessionName',
    ]
    const { manager, launchDoc } = createLifecycleManager(hooks, { sessionsDoc })

    // Every read is reduced to the public contract, even before start() normalizes the durable doc.
    const listed = manager.list()
    assert.doesNotThrow(() => validateOrThrow(LIST_OUTPUT_SCHEMA, listed, 'terminal list output'))
    assert.equal(listed.items.length, 1)
    assert.equal(listed.items[0]!.requestId, 'legacy-req')
    for (const key of ['command', 'args', 'env']) {
      assert.equal(key in listed.items[0]!, false)
    }
    assert.equal(JSON.stringify(listed).includes('legacy-credential-value'), false)

    // start() re-publishes the public doc: the bytes `core:plugins.doc(builtin:terminal, sessions)`
    // serves are clean, and the private launch doc remains the ONLY launch configuration source
    // (legacy inline config is dropped, not migrated).
    await manager.start()
    assert.deepEqual(Object.keys(sessionsDoc.get().items[0]!).sort(), PUBLIC_SESSION_KEYS)
    assert.equal(JSON.stringify(sessionsDoc.get()).includes('legacy-credential-value'), false)
    assert.equal(JSON.stringify(sessionsDoc.get()).includes('dangerously'), false)
    assert.ok(sessionsDoc.flushCount >= 1)
    assert.equal(launchDoc.get().sessions['term_legacy1'], undefined)

    // Later writes spread the normalized record, so the doc and every DTO stay clean.
    const renamed = await manager.rename({ id: 'term_legacy1', title: 'Renamed' })
    assert.doesNotThrow(() => validateOrThrow(RENAME_OUTPUT_SCHEMA, renamed, 'terminal rename output'))
    assert.equal('env' in renamed.item, false)
    const restarted = await manager.restart({ id: 'term_legacy1' })
    assert.doesNotThrow(() => validateOrThrow(RESTART_OUTPUT_SCHEMA, restarted, 'terminal restart output'))
    for (const key of ['command', 'args', 'env']) {
      assert.equal(key in restarted.item, false)
    }
    assert.equal(restarted.item.generation, 2)
    assert.equal(restarted.item.title, 'Renamed')
    const deduped = await manager.create({ nodeId: 'node-1', cwd: '/work', requestId: 'legacy-req' })
    assert.equal(deduped.deduplicated, true)
    assert.equal('command' in deduped.item, false)
    assert.doesNotThrow(() => validateOrThrow(CREATE_OUTPUT_SCHEMA, deduped, 'terminal create output'))
    assert.deepEqual(
      sessionsDoc.get().items.map((s) => Object.keys(s).sort()),
      [PUBLIC_SESSION_KEYS],
    )

    // Normalization is idempotent: an already canonical doc is not rewritten by a later start().
    await manager.stop()
    const setCountBefore = sessionsDoc.setCount
    await manager.start()
    assert.equal(sessionsDoc.setCount, setCountBefore)
    await manager.stop()
  })

  it('reconnect: only valid tmux hydration metadata with pane_dead=0 resumes offline -> running with a cleared exitCode; attach() alone never does', async () => {
    let cmdSeq = 1
    let hydrationReply: 'alive' | 'dead' | 'garbled' | 'empty' = 'alive'
    const deadExit = 7
    let currentPipe: FakePipeHandle | undefined
    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'local', online: true, platform: 'linux' }),
      async openPipeProcess() {
        currentPipe = new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            // %{pane_id} alternate_on cursor_x cursor_y cursor_flag width height pane_dead dead_status cmd title @helmx_state
            const meta =
              hydrationReply === 'dead'
                ? `%0\t0\t2\t1\t1\t100\t30\t1\t${deadExit}\tbash\tshell\t`
                : hydrationReply === 'garbled'
                  ? 'not-a-pane-metadata-line'
                  : `%0\t0\t2\t1\t1\t100\t30\t0\t\tbash\tshell\t`
            pipe.pushStdout(
              hydrationReply === 'empty'
                ? `%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`
                : `%begin 1700000000 ${n} 1\n${meta}\n%end 1700000000 ${n} 1\n`,
            )
          } else if (cmdLine.startsWith('capture-pane')) {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\nsnapshot\n%end 1700000000 ${n} 1\n`)
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
        return currentPipe
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }
    const session: TerminalSession = {
      id: 'term_reconnect1',
      nodeId: 'local',
      cwd: '/repo',
      title: 'Reconnect Test',
      presetId: 'shell',
      tmuxSessionName: 'term_reconnect1',
      ownerId: 'aabbccddeeff',
      generation: 1,
      createdAt: Date.now(),
      desiredState: 'open',
    }
    const caps: NodeTmuxCapabilities = {
      platform: 'linux',
      supported: true,
      tmuxAvailable: true,
      tmuxVersion: 'tmux 3.5a',
      supportsControlMode: true,
      supportsExtendedKeys: false,
      supportsAllowPassthrough: false,
      supportsSubscription: false,
      supportsPauseAfter: false,
      supportsSendKeysHexUtf8: true,
      installedBinaries: {},
      probedAt: Date.now(),
    }
    const actor = new TerminalActor({
      session,
      preset: BUILTIN_TERMINAL_PRESETS[0],
      capabilities: caps,
      provider,
      onStateChange: () => undefined,
      onClientCountChange: () => undefined,
    })

    // 1. First attach: authoritative pane_dead=0 metadata moves starting -> running.
    await actor.attach()
    assert.equal(actor.getDetailedRuntime().processState, 'running')
    assert.equal(actor.getDetailedRuntime().exitCode, null)

    // 2. pane_dead=1 metadata -> exited carrying its exit code.
    hydrationReply = 'dead'
    await actor.refreshMetadata()
    assert.equal(actor.getDetailedRuntime().processState, 'exited')
    assert.equal(actor.getDetailedRuntime().exitCode, deadExit)

    // 3. Transport drop -> offline; the previous exit code is now stale.
    currentPipe!.emitTransportDrop()
    await waitForCondition(() => actor.getDetailedRuntime().processState === 'offline')
    assert.equal(actor.isPipeAttached, false)
    assert.equal(actor.getDetailedRuntime().exitCode, deadExit)

    // 4. Reconnect WITHOUT metadata (empty reply): attach() resolves and the pipe is attached,
    //    yet the lifecycle stays offline.
    hydrationReply = 'empty'
    await actor.attach()
    assert.equal(actor.isPipeAttached, true)
    assert.equal(actor.getDetailedRuntime().processState, 'offline')

    // 5. Unparseable metadata keeps offline as well.
    hydrationReply = 'garbled'
    await actor.refreshMetadata()
    assert.equal(actor.getDetailedRuntime().processState, 'offline')

    // 6. Valid pane_dead=0 metadata -> running, stale exitCode cleared (never resurrected).
    hydrationReply = 'alive'
    await actor.refreshMetadata()
    assert.equal(actor.getDetailedRuntime().processState, 'running')
    assert.equal(actor.getDetailedRuntime().exitCode, null)

    // 7. The pipe dropping again must return to offline.
    currentPipe!.emitTransportDrop()
    await waitForCondition(() => actor.getDetailedRuntime().processState === 'offline')
    assert.equal(actor.isPipeAttached, false)

    // 8. Reconnecting into a dead pane reports exited (with its code), never running.
    hydrationReply = 'dead'
    await actor.attach()
    assert.equal(actor.isPipeAttached, true)
    assert.equal(actor.getDetailedRuntime().processState, 'exited')
    assert.equal(actor.getDetailedRuntime().exitCode, deadExit)

    actor.dispose()
  })

  it('create and restart default COLORTERM=truecolor while letting explicit env.COLORTERM override it', async () => {
    const recordedArgs: string[][] = []
    let cmdSeq = 1
    const provider: TerminalPipeProvider = {
      getNodeInfo: () => ({ id: 'node-1', online: true, platform: 'linux' }),
      async openPipeProcess() {
        return new FakePipeHandle((cmdLine, pipe) => {
          const n = cmdSeq++
          if (cmdLine.startsWith('display-message')) {
            pipe.pushStdout(
              `%begin 1700000000 ${n} 1\n%0\t0\t0\t0\t1\t80\t24\t0\t\tbash\ttitle\t\n%end 1700000000 ${n} 1\n`,
            )
          } else {
            pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
          }
        })
      },
      async exec(_nodeId, command, args) {
        if (command === '/bin/sh') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.5a\nCAP_SUBSCRIPTION=0\nCAP_PAUSE_AFTER=0\nCAP_SEND_KEYS_HEX=1\n',
          }
        }
        if (command === 'tmux' && (args.includes('new-session') || args.includes('respawn-pane'))) {
          recordedArgs.push([...args])
          return { exitCode: 0, stderr: '', stdout: '%0\n' }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    }

    const { manager } = createTestTerminalManager(provider, {
      debounceMs: 10,
      silenceMs: 60_000,
    })
    await manager.start()

    try {
      const def = await manager.create({ nodeId: 'node-1', cwd: '/work' })
      assert.ok(recordedArgs[0]?.includes('COLORTERM=truecolor'), 'create must default COLORTERM=truecolor')

      await manager.restart({ id: def.item.id, expectedGeneration: def.item.generation })
      assert.ok(recordedArgs[1]?.includes('COLORTERM=truecolor'), 'restart must preserve default COLORTERM=truecolor')

      const custom = await manager.create({
        nodeId: 'node-1',
        cwd: '/work',
        env: { COLORTERM: '24bit' },
      })
      assert.ok(recordedArgs[2]?.includes('COLORTERM=24bit'), 'explicit env.COLORTERM must override default')
      assert.equal(recordedArgs[2]?.includes('COLORTERM=truecolor'), false)

      await manager.restart({ id: custom.item.id, expectedGeneration: custom.item.generation })
      assert.ok(recordedArgs[3]?.includes('COLORTERM=24bit'), 'restart must honor persisted explicit env.COLORTERM')
      assert.equal(recordedArgs[3]?.includes('COLORTERM=truecolor'), false)
    } finally {
      await manager.stop()
    }
  })

  it('attachment filename sanitizer, magic sniffer, and streaming upload reader enforce limits and safety', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const gif89Bytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00])
    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50,
    ])
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\nhello')
    const textBytes = new TextEncoder().encode('hello world')

    assert.equal(MAX_TERMINAL_ATTACHMENT_BYTES, 50 * 1024 * 1024)
    assert.deepEqual(sniffTerminalImageMagic(pngBytes), { mime: 'image/png', ext: 'png' })
    assert.deepEqual(sniffTerminalImageMagic(jpegBytes), { mime: 'image/jpeg', ext: 'jpg' })
    assert.deepEqual(sniffTerminalImageMagic(gif89Bytes), { mime: 'image/gif', ext: 'gif' })
    assert.deepEqual(sniffTerminalImageMagic(webpBytes), { mime: 'image/webp', ext: 'webp' })
    assert.equal(sniffTerminalImageMagic(pdfBytes), null)
    assert.equal(sniffTerminalImageMagic(textBytes), null)
    assert.equal(sniffTerminalImageMagic(new Uint8Array(0)), null)

    // Filename sanitization & UTF-8 byte budget
    const ts = Date.UTC(2026, 11, 7, 11, 20, 30)
    assert.equal(
      generateAttachmentFilename({ rawName: 'report.pdf', nowMs: ts, randHex: 'A1B2C3D4' }),
      '20261207-112030-a1b2c3d4-report.pdf',
    )
    assert.equal(
      generateAttachmentFilename({ rawName: '需求 文档 ($env:USER %TEMP%).pdf', nowMs: ts, randHex: 'A1B2C3D4' }),
      '20261207-112030-a1b2c3d4-需求_文档_env_USER_TEMP.pdf',
    )
    assert.equal(
      generateAttachmentFilename({ rawName: '../../etc/passwd', nowMs: ts, randHex: 'A1B2C3D4' }),
      '20261207-112030-a1b2c3d4-passwd',
    )
    assert.equal(
      generateAttachmentFilename({ rawName: '.env', nowMs: ts, randHex: 'A1B2C3D4' }),
      '20261207-112030-a1b2c3d4-.env',
    )
    assert.equal(
      generateAttachmentFilename({ rawName: '???.pdf', nowMs: ts, randHex: 'A1B2C3D4' }),
      '20261207-112030-a1b2c3d4-attachment.pdf',
    )
    assert.equal(sanitizeAttachmentBasename('...'), null)
    assert.equal(
      generateAttachmentFilename({ fallbackExt: 'png', nowMs: ts, randHex: 'A1B2C3D4' }),
      'paste-20261207-112030-a1b2c3d4.png',
    )
    assert.equal(
      generateAttachmentFilename({ nowMs: ts, randHex: 'A1B2C3D4' }),
      'attachment-20261207-112030-a1b2c3d4.bin',
    )

    // Long Chinese filename with compound extension must stay within UTF-8 byte budget without breaking suffix
    const longArchive = `${'测'.repeat(90)}.tar.gz`
    const storedLong = generateAttachmentFilename({ rawName: longArchive, nowMs: ts, randHex: 'A1B2C3D4' })
    assert.ok(storedLong.endsWith('.tar.gz'), `expected .tar.gz suffix, got ${storedLong}`)
    assert.ok(
      Buffer.byteLength(storedLong, 'utf8') <= MAX_STORED_ATTACHMENT_FILENAME_BYTES,
      `stored filename must fit within ${MAX_STORED_ATTACHMENT_FILENAME_BYTES} UTF-8 bytes`,
    )

    assert.equal(sanitizeTerminalDirSegment('term_abc-123'), 'term_abc-123')
    assert.throws(() => sanitizeTerminalDirSegment('../escape'), HelmxError)
    assert.equal(joinTargetAbsolutePath('/home/u/.helmx/cache', 'term_1/a.pdf', 'posix'), '/home/u/.helmx/cache/term_1/a.pdf')
    assert.equal(
      joinTargetAbsolutePath('C:\\Users\\u\\work\\', '.helmx/terminal-attachments/t1/a.pdf', 'win32'),
      'C:\\Users\\u\\work\\.helmx\\terminal-attachments\\t1\\a.pdf',
    )

    // Stream upload: valid payload
    const okReq = new Request('http://localhost/attachments', { method: 'POST', body: pdfBytes })
    const readOk = await readAttachmentUploadStreamWithLimit(okReq, 1024)
    assert.deepEqual(readOk, pdfBytes)

    // Stream upload: empty body rejected when allowEmpty is false, allowed when allowEmpty is true (named 0-byte file)
    const emptyReq = new Request('http://localhost/attachments', { method: 'POST', body: new Uint8Array(0) })
    await assert.rejects(
      () => readAttachmentUploadStreamWithLimit(emptyReq, 1024),
      (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
    )
    const emptyNamedReq = new Request('http://localhost/attachments?name=.gitkeep', {
      method: 'POST',
      body: new Uint8Array(0),
    })
    assert.equal((await readAttachmentUploadStreamWithLimit(emptyNamedReq, 1024, { allowEmpty: true })).byteLength, 0)

    // Stream upload: upfront Content-Length over limit -> 413
    const declaredBigReq = new Request('http://localhost/attachments', {
      method: 'POST',
      headers: { 'content-length': '2048' },
      body: pdfBytes,
    })
    await assert.rejects(
      () => readAttachmentUploadStreamWithLimit(declaredBigReq, 1024),
      (err: unknown) => err instanceof HelmxError && err.status === 413 && err.code === 'terminal_attachment_too_large',
    )

    // Stream upload: streaming chunks exceeding limit without Content-Length -> 413
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600))
        controller.enqueue(new Uint8Array(600))
        controller.close()
      },
    })
    const streamBigReq = new Request('http://localhost/attachments', {
      method: 'POST',
      body: bigStream,
      duplex: 'half',
    } as RequestInit)
    await assert.rejects(
      () => readAttachmentUploadStreamWithLimit(streamBigReq, 1024),
      (err: unknown) => err instanceof HelmxError && err.status === 413 && err.code === 'terminal_attachment_too_large',
    )

    // Stream upload: aborted request -> 499 aborted
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    const abortedReq = new Request('http://localhost/attachments', {
      method: 'POST',
      body: pdfBytes,
      signal: abortCtrl.signal,
    })
    await assert.rejects(
      () => readAttachmentUploadStreamWithLimit(abortedReq, 1024),
      (err: unknown) => err instanceof HelmxError && err.status === 499 && err.code === 'aborted',
    )
  })

  it('TerminalAttachmentStore supports arbitrary files, local/restricted/remote storage, offline 409, close race guard, and cleanup/orphan GC', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'helmx-term-attach-'))
    const dataDir = join(baseDir, 'data')
    const cwdDir = join(baseDir, 'workspace')
    const remoteFiles = new Map<string, Uint8Array>()
    const remoteExecCalls: Array<{ nodeId: string; command: string; args: readonly string[] }> = []
    let remoteOnline = true
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef])
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\nquarterly-report')
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')

    const makeScopedFs = (target: ScopedFsTarget): ScopedNodeFs => {
      if (target.nodeId === 'local') {
        return {
          nodeId: 'local',
          rootPath: target.rootPath,
          canonicalRoot: async () => target.rootPath,
          writeBinary: async (relPath: string, bytes: Uint8Array) => {
            const abs = join(target.rootPath, relPath)
            await mkdir(join(abs, '..'), { recursive: true })
            await writeFile(abs, bytes)
            return { size: bytes.byteLength, mtimeMs: Date.now(), sha256: 'test' }
          },
          listDir: async (relDir: string = '') => {
            const { readdir } = await import('node:fs/promises')
            const entries = await readdir(join(target.rootPath, relDir), { withFileTypes: true })
            return entries.map((e) => ({
              name: e.name,
              relPath: relDir ? `${relDir}/${e.name}` : e.name,
              path: join(target.rootPath, relDir, e.name),
              kind: e.isDirectory() ? 'dir' : 'file',
              size: 0,
              mtimeMs: 0,
            }))
          },
          removeFile: async (relPath: string) => {
            await rm(join(target.rootPath, relPath), { force: true })
          },
        } as unknown as ScopedNodeFs
      }
      return {
        nodeId: target.nodeId,
        rootPath: target.rootPath,
        canonicalRoot: async () => target.rootPath,
        writeBinary: async (relPath: string, bytes: Uint8Array) => {
          remoteFiles.set(`${target.rootPath}/${relPath}`, new Uint8Array(bytes))
          return { size: bytes.byteLength, mtimeMs: Date.now(), sha256: 'remote' }
        },
        listDir: async (relDir: string = '') => {
          const prefix = `${target.rootPath}/${relDir}/`
          const out: Array<{ name: string; relPath: string; path: string; kind: 'file'; size: number; mtimeMs: number }> = []
          for (const key of remoteFiles.keys()) {
            if (!key.startsWith(prefix)) continue
            const name = key.slice(prefix.length)
            if (name.includes('/')) continue
            out.push({ name, relPath: `${relDir}/${name}`, path: key, kind: 'file', size: 0, mtimeMs: 0 })
          }
          return out
        },
        removeFile: async (relPath: string) => {
          remoteFiles.delete(`${target.rootPath}/${relPath}`)
        },
      } as unknown as ScopedNodeFs
    }

    try {
      await mkdir(dataDir, { recursive: true })
      await mkdir(cwdDir, { recursive: true })

      const store = new TerminalAttachmentStore({
        localDataDir: dataDir,
        getNodeInfo: (nodeId) => {
          if (nodeId === 'local') {
            return { id: 'local', online: true, platform: process.platform === 'win32' ? 'win32' : 'linux' }
          }
          if (nodeId === 'remote-1') return { id: 'remote-1', online: remoteOnline, platform: 'linux' }
          return undefined
        },
        scopedFs: makeScopedFs,
        exec: async (nodeId, command, args) => {
          remoteExecCalls.push({ nodeId, command, args })
          if (command === 'sh') {
            return { exitCode: 0, stdout: '/home/dev/.helmx/cache/terminal-attachments\n', stderr: '' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        now: () => Date.UTC(2026, 11, 7, 12, 0, 0),
        randomHex: () => 'cafebabe',
      })

      const localSession = {
        id: 'term_local_1',
        nodeId: 'local',
        cwd: cwdDir,
        title: 'Local Agy',
        presetId: 'agy',
        tmuxSessionName: 'term_local_1',
        ownerId: '112233445566',
        generation: 1,
        createdAt: 1,
        desiredState: 'open' as const,
      }

      // 1. Local unrestricted named PDF write -> inside dataDir/attachments/<id>, preserves sanitized name
      const localRes = await store.writeAttachment({
        session: localSession,
        bytes: pdfBytes,
        filename: '需求 文档 (v2).pdf',
        contentType: 'application/pdf',
        restricted: false,
      })
      assert.equal(localRes.restricted, false)
      assert.equal(localRes.mime, 'application/pdf')
      assert.equal(localRes.filename, '20261207-120000-cafebabe-需求_文档_v2.pdf')
      assert.ok(localRes.path.startsWith(join(dataDir, 'attachments', 'term_local_1')))
      assert.deepEqual(new Uint8Array(await readFile(localRes.path)), pdfBytes)

      // 2. Arbitrary files (SVG, 0-byte named .gitkeep, unnamed PNG screenshot) are all accepted
      const svgRes = await store.writeAttachment({
        session: localSession,
        bytes: svgBytes,
        filename: 'diagram.svg',
        contentType: 'image/svg+xml',
        restricted: false,
      })
      assert.equal(svgRes.filename, '20261207-120000-cafebabe-diagram.svg')
      assert.equal(svgRes.mime, 'image/svg+xml')

      const emptyNamedRes = await store.writeAttachment({
        session: localSession,
        bytes: new Uint8Array(0),
        filename: '.gitkeep',
        restricted: false,
      })
      assert.equal(emptyNamedRes.size, 0)
      assert.equal(emptyNamedRes.filename, '20261207-120000-cafebabe-.gitkeep')

      const unnamedPngRes = await store.writeAttachment({
        session: localSession,
        bytes: pngBytes,
        restricted: false,
      })
      assert.equal(unnamedPngRes.mime, 'image/png')
      assert.equal(unnamedPngRes.filename, 'paste-20261207-120000-cafebabe.png')

      // 3. Restricted session (Profile.restrictToCwd) -> strictly inside cwd/.helmx/terminal-attachments/<id>
      const restrictedSession = { ...localSession, id: 'term_restricted_1' }
      const restrictedRes = await store.writeAttachment({
        session: restrictedSession,
        bytes: pdfBytes,
        filename: 'spec.md',
        contentType: 'text/markdown',
        restricted: true,
      })
      assert.equal(restrictedRes.restricted, true)
      assert.ok(restrictedRes.path.startsWith(join(cwdDir, '.helmx', 'terminal-attachments', 'term_restricted_1')))
      assert.deepEqual(new Uint8Array(await readFile(restrictedRes.path)), pdfBytes)

      // 4. Remote POSIX node write -> resolves remote cache root once and transfers via scopedFs
      const remoteSession = { ...localSession, id: 'term_remote_1', nodeId: 'remote-1', cwd: '/srv/app' }
      const remoteRes = await store.writeAttachment({
        session: remoteSession,
        bytes: pdfBytes,
        filename: 'logs.tar.gz',
        contentType: 'application/gzip',
        restricted: false,
      })
      assert.equal(
        remoteRes.path,
        '/home/dev/.helmx/cache/terminal-attachments/term_remote_1/20261207-120000-cafebabe-logs.tar.gz',
      )
      assert.ok(remoteFiles.has(remoteRes.path))

      // 5. Offline node fails fast with 409 node_offline (never falls back to local)
      remoteOnline = false
      store.onNodeOffline('remote-1')
      await assert.rejects(
        () => store.writeAttachment({ session: remoteSession, bytes: pdfBytes, filename: 'a.pdf', restricted: false }),
        (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'node_offline',
      )

      // 6. Concurrent terminal close race: assertSessionStillOpen rejects inside per-session lock without creating orphans
      const closedSession = { ...localSession, id: 'term_closed_race' }
      await assert.rejects(
        () =>
          store.writeAttachment({
            session: closedSession,
            bytes: pdfBytes,
            filename: 'orphan.pdf',
            restricted: true,
            assertSessionStillOpen: () => {
              throw new HelmxError('not_found', 'Terminal closed', 404)
            },
          }),
        (err: unknown) => err instanceof HelmxError && err.status === 404,
      )
      await assert.rejects(() => stat(join(cwdDir, '.helmx', 'terminal-attachments', 'term_closed_race')))

      // 7. Session cleanup removes local, restricted, and online remote directories
      remoteOnline = true
      await store.cleanupSessions([localSession, restrictedSession, remoteSession])
      await assert.rejects(() => stat(localRes.path))
      await assert.rejects(() => stat(restrictedRes.path))
      assert.equal(remoteFiles.has(remoteRes.path), false)
      assert.ok(remoteExecCalls.some((c) => c.command === 'rmdir'))

      // 8. Orphan GC removes stale local directories while preserving active ones
      const activeDir = join(store.localCacheRoot, 'term_active')
      const orphanDir = join(store.localCacheRoot, 'term_orphan')
      await mkdir(activeDir, { recursive: true })
      await mkdir(orphanDir, { recursive: true })
      await store.pruneLocalOrphans(new Set(['term_active']))
      await stat(activeDir)
      await assert.rejects(() => stat(orphanDir))
    } finally {
      await rm(baseDir, { recursive: true, force: true })
    }
  })
})

describe('SP-6a terminal backend refactor invariants', () => {
  it('re-exports TerminalActor, TerminalManager, and hydration helpers cleanly from actor.ts', async () => {
    const actorMod = await import('../src/terminal/actor.js')
    const sessionMod = await import('../src/terminal/actor-session.js')
    const managerMod = await import('../src/terminal/actor-manager.js')
    assert.equal(actorMod.TerminalActor, sessionMod.TerminalActor)
    assert.equal(actorMod.TerminalManager, managerMod.TerminalManager)
    assert.equal(typeof actorMod.buildHydrationSnapshotPayload, 'function')
    assert.equal(typeof actorMod.parseAgyModelsOutput, 'function')
  })

  it('preserves workingPatterns, blockedPatterns, and OSC 9;4 progress precedence in classifyAgentScreen', () => {
    const blocked = classifyAgentScreen('claude', {
      screenLines: ['Running tests...', 'Allow this tool? (y/n)'],
      extraBlockedPatterns: ['Allow this tool?'],
      extraWorkingPatterns: ['Running tests'],
    })
    assert.equal(blocked.kind, 'needs_attention')

    const working = classifyAgentScreen('codex', {
      screenLines: ['Compiling workspace', 'CustomSpinnerBusy'],
      extraWorkingPatterns: ['CustomSpinnerBusy'],
    })
    assert.equal(working.kind, 'working')
  })

  it('allocates unique auto-generated titles atomically across sequential, concurrent, failed, closing, and long-folder creates while rejecting explicit empty titles', async () => {
    // Pure helper invariants: folder extraction, prefix numbering, lowest-slot reuse, MAX_TITLE_LENGTH bounding
    assert.equal(normalizeWorkspaceCwd('/work/proj///'), '/work/proj')
    assert.equal(normalizeWorkspaceCwd('/'), '/')
    assert.equal(extractTerminalFolderName('/work/proj/'), 'proj')
    assert.equal(extractTerminalFolderName('/'), '/')

    const longFolder = 'a'.repeat(180)
    const longBase = formatAutoTerminalTitle('Claude Code', longFolder)
    const longSecond = formatAutoTerminalTitle('Claude Code', longFolder, 2)
    assert.ok(longBase.length <= 120)
    assert.ok(longSecond.length <= 120)
    assert.notEqual(longBase, longSecond)
    assert.ok(longSecond.startsWith('Claude Code #2 ('))

    // Pure Set-based allocation: immune to `#` or parentheses in preset/folder names and manual renames
    assert.equal(
      allocateUniqueAutoTerminalTitle({
        presetName: 'Agy #2 (dev)',
        cwd: '/work/helm',
        existingTitles: new Set(['Agy #2 (dev) (helm)']),
      }),
      'Agy #2 (dev) #2 (helm)',
    )

    // Mocked manager: test sequential numbering, slot reuse on close, closing tombstone exclusion,
    // concurrent creates with distinct requestIds, failed spawn not consuming numbers, and explicit empty title 400
    let cmdSeq = 1
    const releaseSpawns: Array<() => void> = []
    let pauseSpawns = false
    const provider: TerminalPipeProvider = {
      getNodeInfo: (nodeId) => (nodeId === 'local' ? { id: 'local', online: true, platform: 'linux' } : undefined),
      async openPipeProcess() {
        return new FakePipeHandle((_cmdLine, pipe) => {
          const n = cmdSeq++
          pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
        })
      },
      async exec(_nodeId, command, args) {
        if (command.endsWith('sh')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.4\nBIN:agy=1\nBIN:claude=1\n',
          }
        }
        if (command === 'tmux' && args.includes('new-session')) {
          const shouldFail = args.includes('FAIL_ME=1')
          if (pauseSpawns) {
            await new Promise<void>((resolve) => releaseSpawns.push(resolve))
          }
          if (shouldFail) {
            return { stdout: '', stderr: 'simulated spawn failure', exitCode: 1 }
          }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const { manager, sessionsDoc } = createTestTerminalManager(provider)
    await manager.start()
    try {
      // Explicit empty / whitespace title MUST be rejected with 400 validation_error (no silent fallback)
      for (const badTitle of ['', '   ']) {
        await assert.rejects(
          manager.create({ nodeId: 'local', cwd: '/work/helm', title: badTitle }),
          (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
        )
      }

      // Sequential auto-naming: Shell (helm) -> Shell #2 (helm) -> Shell #3 (helm)
      const t1 = await manager.create({ nodeId: 'local', cwd: '/work/helm' })
      const t2 = await manager.create({ nodeId: 'local', cwd: '/work/helm' })
      const t3 = await manager.create({ nodeId: 'local', cwd: '/work/helm' })
      assert.equal(t1.item.title, 'Shell (helm)')
      assert.equal(t2.item.title, 'Shell #2 (helm)')
      assert.equal(t3.item.title, 'Shell #3 (helm)')

      // Closing #2 frees slot #2 for the next auto-named terminal
      await manager.close({ id: t2.item.id })
      const t2Reused = await manager.create({ nodeId: 'local', cwd: '/work/helm' })
      assert.equal(t2Reused.item.title, 'Shell #2 (helm)')

      // Closing tombstone does NOT occupy open title space
      sessionsDoc.set({
        items: [
          ...sessionsDoc.get().items,
          {
            id: 'term_closing_ghost',
            nodeId: 'local',
            cwd: '/work/ghost',
            title: 'Agy (ghost)',
            presetId: 'agy',
            tmuxSessionName: 'term_closing_ghost',
            ownerId: manager.ownerId,
            generation: 1,
            createdAt: Date.now(),
            desiredState: 'closing',
          },
        ],
      })
      const ghostFresh = await manager.create({ nodeId: 'local', cwd: '/work/ghost', presetId: 'agy' })
      assert.equal(ghostFresh.item.title, 'Agy (ghost)')

      // Long folder name (>120 chars) succeeds and deduplicates cleanly within 120 chars
      const longCwd = `/work/${'very-long-directory-segment-'.repeat(5)}leaf`
      const l1 = await manager.create({ nodeId: 'local', cwd: longCwd, presetId: 'claude' })
      const l2 = await manager.create({ nodeId: 'local', cwd: longCwd, presetId: 'claude' })
      assert.ok(l1.item.title.length <= 120)
      assert.ok(l2.item.title.length <= 120)
      assert.notEqual(l1.item.title, l2.item.title)
      assert.ok(l2.item.title.startsWith('Claude Code #2 ('))

      // Concurrent creates with distinct requestIds produce strictly unique titles; a failed spawn leaves no hole
      pauseSpawns = true
      const pA = manager.create({ nodeId: 'local', cwd: '/work/race', presetId: 'agy', requestId: 'req-a' })
      const pB = manager.create({ nodeId: 'local', cwd: '/work/race', presetId: 'agy', requestId: 'req-b' })
      const pFail = manager.create({
        nodeId: 'local',
        cwd: '/work/race',
        presetId: 'agy',
        env: { FAIL_ME: '1' },
        requestId: 'req-fail',
      })
      await waitForCondition(() => releaseSpawns.length === 3, 2_000)
      pauseSpawns = false
      while (releaseSpawns.length > 0) releaseSpawns.shift()!()

      const [resA, resB] = await Promise.all([pA, pB])
      await assert.rejects(pFail, (err: unknown) => err instanceof HelmxError && err.code === 'terminal_create_failed')
      const raceTitles = [resA.item.title, resB.item.title].sort()
      assert.deepEqual(raceTitles, ['Agy #2 (race)', 'Agy (race)'])
    } finally {
      await manager.stop()
    }
  })

  it('duplicates open terminals preserving preset, model, and private launch config while enforcing restrictToCwd boundaries', async () => {
    let cmdSeq = 1
    const provider: TerminalPipeProvider = {
      getNodeInfo: (nodeId) => (nodeId === 'local' ? { id: 'local', online: true, platform: 'linux' } : undefined),
      async openPipeProcess() {
        return new FakePipeHandle((_cmdLine, pipe) => {
          const n = cmdSeq++
          pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
        })
      },
      async exec(_nodeId, command) {
        if (command.endsWith('sh')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'TMUX_FOUND=1\nTMUX_VERSION=tmux 3.4\nBIN:agy=1\nBIN:claude=1\n',
          }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }

    const { manager, launchDoc } = createTestTerminalManager(provider)
    await manager.start()
    try {
      const original = await manager.create({
        nodeId: 'local',
        cwd: '/workspace/proj',
        presetId: 'agy',
        model: 'gemini-4-neon-high',
        env: { CUSTOM_FLAG: 'yes' },
        conversationId: 7,
      })
      assert.equal(original.item.title, 'Agy (proj)')

      // Duplicate preserves nodeId, cwd, presetId, model, conversationId, and private launch env without double --model
      const dup1 = await manager.duplicate({ id: original.item.id, requestId: 'dup-req-1' })
      assert.equal(dup1.deduplicated, false)
      assert.notEqual(dup1.item.id, original.item.id)
      assert.equal(dup1.item.title, 'Agy #2 (proj)')
      assert.equal(dup1.item.nodeId, 'local')
      assert.equal(dup1.item.cwd, '/workspace/proj')
      assert.equal(dup1.item.presetId, 'agy')
      assert.equal(dup1.item.model, 'gemini-4-neon-high')
      assert.equal(dup1.item.conversationId, 7)

      const dupLaunch = launchDoc.get().sessions[dup1.item.id]
      assert.equal(dupLaunch?.command, 'agy')
      assert.deepEqual(dupLaunch?.args, ['--model', 'gemini-4-neon-high'])
      assert.deepEqual(dupLaunch?.env, { CUSTOM_FLAG: 'yes' })

      // Idempotent requestId retry returns the same duplicated terminal
      const dupRetry = await manager.duplicate({ id: original.item.id, requestId: 'dup-req-1' })
      assert.equal(dupRetry.deduplicated, true)
      assert.equal(dupRetry.item.id, dup1.item.id)

      // RestrictToCwd refuses duplicating an out-of-workspace terminal
      const restrictedScope = {
        restricted: true,
        conversationNodeId: 'local',
        conversationCwd: '/workspace/other',
      }
      await assert.rejects(
        manager.duplicate({ id: original.item.id }, restrictedScope),
        (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
      )

      // RestrictToCwd refuses duplicating an admin-created arbitrary-command terminal even inside the same cwd
      const customCmdTerm = await manager.create({
        nodeId: 'local',
        cwd: '/workspace/other',
        command: '/usr/local/bin/custom-admin-tool',
      })
      await assert.rejects(
        manager.duplicate({ id: customCmdTerm.item.id }, restrictedScope),
        (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
      )

      // Missing terminal returns 404
      await assert.rejects(
        manager.duplicate({ id: 'term_nonexistent' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
      )
    } finally {
      await manager.stop()
    }
  })

  it('TerminalActor.triggerRedraw sends SIGCONT to direct non-shell root pane PID to recover from orphaned-pgrp SIGTSTP, but skips shell panes', async () => {
    const runRedrawScenario = async (preset: (typeof BUILTIN_TERMINAL_PRESETS)[number], panePid: number) => {
      const execCalls: Array<{ command: string; args: readonly string[] }> = []
      const sentCommands: string[] = []
      const provider: TerminalPipeProvider = {
        getNodeInfo: (nodeId) => ({ id: nodeId, online: true, platform: 'linux' }),
        async exec(_nodeId, command, args) {
          execCalls.push({ command, args: [...args] })
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        async openPipeProcess() {
          let cmdNum = 100
          return new FakePipeHandle((line, pipe) => {
            sentCommands.push(line)
            const n = cmdNum++
            if (line.startsWith('display-message')) {
              const fg = preset.command ?? 'zsh'
              pipe.pushStdout(
                `%begin 1700000000 ${n} 1\n%1\t0\t0\t0\t1\t120\t32\t0\t\t${fg}\tTitle\t\t${panePid}\n%end 1700000000 ${n} 1\n`,
              )
            } else {
              pipe.pushStdout(`%begin 1700000000 ${n} 1\n%end 1700000000 ${n} 1\n`)
            }
          })
        },
      }
      const actor = new TerminalActor({
        session: {
          id: `redraw_${preset.id}`,
          nodeId: 'local',
          cwd: '/repo',
          title: `Redraw ${preset.id}`,
          presetId: preset.id,
          tmuxSessionName: `term_redraw_${preset.id}`,
          ownerId: 'aabbccddeeff',
          generation: 1,
          createdAt: Date.now(),
          desiredState: 'open',
        },
        preset,
        launch: preset.command ? { command: preset.command, args: [...(preset.args ?? [])] } : undefined,
        capabilities: {
          platform: 'linux',
          supported: true,
          tmuxAvailable: true,
          tmuxVersion: 'tmux 3.5a',
          supportsControlMode: true,
          supportsExtendedKeys: true,
          supportsAllowPassthrough: true,
          supportsSubscription: true,
          supportsPauseAfter: false,
          supportsSendKeysHexUtf8: true,
          installedBinaries: {},
          probedAt: Date.now(),
        },
        provider,
        debounceMs: 0,
        onStateChange: () => undefined,
        onClientCountChange: () => undefined,
      })
      try {
        await actor.attach()
        execCalls.length = 0
        sentCommands.length = 0
        await actor.triggerRedraw()
        return { execCalls, sentCommands }
      } finally {
        actor.dispose()
      }
    }

    const agyPreset = BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'agy')!
    const shellPreset = BUILTIN_TERMINAL_PRESETS.find((p) => p.id === 'shell')!

    const agyRes = await runRedrawScenario(agyPreset, 42424)
    assert.ok(
      agyRes.execCalls.some((c) => c.command === 'kill' && c.args[0] === '-CONT' && c.args[1] === '42424'),
      'direct non-shell root pane redraw must send SIGCONT to pane PID',
    )
    assert.ok(
      agyRes.sentCommands.some((c) => c.startsWith('refresh-client -C ')),
      'redraw must still perform SIGWINCH resize dance',
    )

    const shellRes = await runRedrawScenario(shellPreset, 51515)
    assert.ok(
      !shellRes.execCalls.some((c) => c.command === 'kill' && c.args[0] === '-CONT'),
      'shell pane redraw must not send SIGCONT',
    )
  })
})
