import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { test } from 'vitest'
import { compilePrivacy, type PrivacyAction, type PrivacyConfig, type PrivacyKind } from '../src/privacy/engine.js'

function config(overrides: Partial<PrivacyConfig> = {}): PrivacyConfig {
  return { actions: {}, words: [], prefixes: [], patterns: [], allow: [], skipProviders: [], maskProviders: [], ...overrides }
}

type Expected = [value: string, kind: PrivacyKind, action?: PrivacyAction]
const scan = compilePrivacy(config())

function assertMatches(text: string, expected: Expected[], detector = scan) {
  let next = 0
  const spans = expected.map(([value, kind, action = 'mask']) => {
    const start = text.indexOf(value, next)
    assert.ok(start >= next, `missing synthetic fixture for ${kind}`)
    const end = start + value.length
    next = end
    return { start, end, kind, action }
  })
  assert.deepEqual(detector(text), spans)
}

const fakeGitHub = `ghp_${'DemoOnly'.repeat(4)}fake`
const fakeOpenAI = `sk-proj-${'fake-fixture-'.repeat(3)}demo`
const fakeStripe = `sk_test_${'DemoOnly'.repeat(3)}`
const fakeJwt = 'eyJmaXh0dXJlIjp0cnVlfQ.eyJkZW1vIjp0cnVlfQ.fixture-signature'
const fakePem = '-----BEGIN OPENSSH PRIVATE KEY-----\nU1lOVEhFVElDLVBFTS1CSVRFUw==\n-----END OPENSSH PRIVATE KEY-----'

test('detects standalone synthetic credential formats with exact UTF-16 offsets', () => {
  const credentials: Expected[] = [
    [fakeOpenAI, 'API_KEY'], [fakeStripe, 'API_KEY'], [`AIza${'A'.repeat(35)}`, 'API_KEY'],
    ['AKIADEMO0000DEMO0000', 'API_KEY'], [fakeGitHub, 'TOKEN'], [`github_pat_${'fixture_'.repeat(8)}demo`, 'TOKEN'],
    [`glpat-${'demo-'.repeat(5)}fixture`, 'TOKEN'], ['xoxb-00000000-00000000-demo-only', 'TOKEN'],
    [fakeJwt, 'TOKEN'], [fakePem, 'PRIVATE_KEY'],
  ]
  const text = `🧪合成凭据：${credentials.map(([value]) => `(${value})`).join('，')}`
  assertMatches(text, credentials)
  assertMatches(JSON.stringify({ certificate: fakePem }), [[fakePem.replaceAll('\n', '\\n'), 'PRIVATE_KEY']])
  assertMatches('sk-short ghp_fake AKIADEMO0000DEMO00000 -----BEGIN CERTIFICATE-----\nDEMO\n-----END CERTIFICATE-----', [])
})

test('keeps query delimiters, userinfo, schemes, header names, flags, quotes and JSON escapes outside the spans', () => {
  const text = [
    'https://demo:p%40ss-fixture@example.invalid:8443/run?x-api-key=query-fixture&view=1#section',
    'Authorization: Bearer bearer-fixture.v1',
    'Proxy-Authorization: Basic ZGVtbzpwYXNz',
    'x-service-auth: Custom auth-fixture==',
    'X-Workspace-Access-Token: header-fixture',
    `curl -H 'X-Client-Secret: header-fixture2' --password="quote fixture" -u 'demo:cli fixture'`,
    'export TOOL_PASSWORD="env # fixture" # comment',
    'COOKIE="theme=dark; session_id=cookie-fixture; language=en"',
    String.raw`{"clientSecret":"json\"fixture","apiKey":"json-key","dbPwd":"json-pwd","enabled":true}`,
  ].join('\n')
  const matches: Expected[] = [
    ['p%40ss-fixture', 'PASSWORD'], ['query-fixture', 'API_KEY'],
    ['bearer-fixture.v1', 'TOKEN'], ['ZGVtbzpwYXNz', 'TOKEN'], ['auth-fixture==', 'TOKEN'], ['header-fixture', 'TOKEN'],
    ['header-fixture2', 'TOKEN'], ['quote fixture', 'PASSWORD'], ['cli fixture', 'PASSWORD'],
    ['env # fixture', 'PASSWORD'], ['cookie-fixture', 'TOKEN'],
    [String.raw`json\"fixture`, 'TOKEN'], ['json-key', 'API_KEY'], ['json-pwd', 'PASSWORD'],
  ]
  assertMatches(text, matches)
  const replaced = scan(text).reduceRight((source, span) => `${source.slice(0, span.start)}MASK${source.slice(span.end)}`, text)
  assert.equal(replaced, [
    'https://demo:MASK@example.invalid:8443/run?x-api-key=MASK&view=1#section',
    'Authorization: Bearer MASK',
    'Proxy-Authorization: Basic MASK',
    'x-service-auth: Custom MASK',
    'X-Workspace-Access-Token: MASK',
    `curl -H 'X-Client-Secret: MASK' --password="MASK" -u 'demo:MASK'`,
    'export TOOL_PASSWORD="MASK" # comment',
    'COOKIE="theme=dark; session_id=MASK; language=en"',
    '{"clientSecret":"MASK","apiKey":"MASK","dbPwd":"MASK","enabled":true}',
  ].join('\n'))
})

test('identifies sensitive authentication parameters without taking their labels or scope', () => {
  const digestResponse = 'fake-digest-fixture'
  const signingId = 'synthetic-signing-id'
  const signature = 'fake-signature-fixture'
  const text = [
    `Authorization: Digest username="", realm="fixture", response="${digestResponse}"`,
    `X-Gateway-Auth: AWS4-HMAC-SHA256 Credential=${signingId}/20990101/region/service/request, SignedHeaders=host, Signature=${signature}`,
    'http://example.invalid/?access_token=query-fragment-fixture#keep',
    JSON.stringify({ password: 'false' }),
  ].join('\n')
  assertMatches(text, [
    [digestResponse, 'TOKEN'], [signingId, 'API_KEY'], [signature, 'TOKEN'],
    ['query-fragment-fixture', 'TOKEN'], ['false', 'PASSWORD'],
  ])
})

test('preserves placeholders and variable references across built-in and custom matches', () => {
  const placeholders = ['{{HX_PRIVATE_KEY_0123abcd}}', '{{HX_CUSTOM_abcdef12}}', '{{HX_PASSWORD_abcdef1234}}']
  const text = [
    `password=${placeholders[0]}`, `Authorization: Bearer ${placeholders[1]}`,
    `password=${placeholders[2]}`, JSON.stringify({ password: placeholders[2] }),
    'password=[REDACTED]', JSON.stringify({ password: '[REDACTED]' }),
    'API_KEY=$API_KEY', 'token=${DEMO_TOKEN}', 'password="%PASSWORD%"',
    'apiKey: process.env.MY_KEY', 'CUSTOM_TOKEN=$env:MY_TOKEN',
    `password=os.environ['MY_PASSWORD']`, 'password="${{ secrets.MY_PASSWORD }}"',
    'Bearer ${TOKEN:-fixture}', 'API_KEY={{ secret.demo }}', 'password=<your_password>',
  ].join('\n')
  const detector = compilePrivacy(config({
    words: ['HX_PRIVATE_KEY', 'abcdef12', 'MY_PASSWORD', 'DEMO_TOKEN', 'REDACTED'],
    patterns: ['HX_[A-Z_]+', 'MY_KEY', '\\[REDACTED\\]'],
  }))
  assertMatches(text, [], detector)
  const value = 'actual-fixture'
  const source = `${text}\npassword=${value}\n${JSON.stringify({ password: value })}`
  assertMatches(source, [[value, 'PASSWORD'], [value, 'PASSWORD']], detector)
})

test('applies configured actions, full-value allows, and deterministic custom rule priority', () => {
  const detector = compilePrivacy(config({
    actions: { CUSTOM: 'warn', TOKEN: 'block', API_KEY: 'ignore' },
    words: ['force-demo', 'force', 'shared'],
    prefixes: ['fixture_'], patterns: ['\\bfixture_[a-z]+', 'regex-[a-z]+', 'shared'],
    allow: ['demo', 'fixture_safe', 'force-demo', 'pass+qa@example.invalid', 'safe-as-one:child-demo'],
    skipProviders: ['synthetic-skip'], maskProviders: ['synthetic-mask'],
  }))
  assertMatches([
    `token=${fakeGitHub}`, fakeOpenAI, 'TOKEN=demo', 'TOKEN=demo-extended',
    'fixture_key-92.foo==', '(fixture_safe)', 'extra_fixture_hidden', 'fixture_',
    'TOKEN=force-demo', 'regex-value', 'shared', 'password=pass+qa@example.invalid',
    'password=safe-as-one:child-demo',
  ].join('\n'), [
    [fakeGitHub, 'TOKEN', 'block'], ['demo-extended', 'TOKEN', 'block'],
    ['fixture_key-92.foo==', 'CUSTOM', 'warn'], ['force-demo', 'CUSTOM', 'warn'],
    ['regex-value', 'CUSTOM', 'warn'], ['shared', 'CUSTOM', 'warn'],
  ], detector)
  const input = config({ actions: { CUSTOM: 'block' }, words: ['📎测试'], patterns: ['(🧪)[a-z]+'] })
  const compiled = compilePrivacy(input)
  input.actions.CUSTOM = 'ignore'
  input.words.length = 0
  assertMatches('前缀😀📎测试和🧪fixture。', [['📎测试', 'CUSTOM', 'block'], ['🧪fixture', 'CUSTOM', 'block']], compiled)
})

test('covers a complete sensitive value when a forced word overlaps part of it', () => {
  const detector = compilePrivacy(config({
    actions: { CUSTOM: 'warn', TOKEN: 'block' },
    words: ['forced', 'aba'],
    patterns: ['known-.+'],
    allow: ['allowed-forced-value'],
  }))
  assertMatches('token=left-forced-right token=allowed-forced-value ababa', [
    ['left-', 'TOKEN', 'block'], ['forced', 'CUSTOM', 'warn'], ['-right', 'TOKEN', 'block'],
    ['forced', 'CUSTOM', 'warn'], ['aba', 'CUSTOM', 'warn'], ['ba', 'CUSTOM', 'warn'],
  ], detector)
  const allowed = compilePrivacy(config({
    actions: { EMAIL: 'block' }, allow: ['sample@example.invalid'], patterns: ['sample', 'example\\.invalid'],
  }))
  assertMatches('password=sample@example.invalid', [], allowed)
})

test('personal data is opt-in and requires valid shapes or relevant context', () => {
  // Use the reserved North American fictional number range and an invented Chinese ID region code.
  const id = '110199200002290072'
  const oldId = '110199900101007'
  const defaults = 'email=qa+fixture@example.invalid phone: +1 (202) 555-0100 IP=[2001:db8::1]'
  assertMatches(defaults, [])
  const personal = compilePrivacy(config({ actions: { EMAIL: 'warn', PHONE: 'mask', ID_CARD: 'block', IP: 'mask' } }))
  const text = [
    defaults, `手机号：+86 139 0000 0000；身份证：${id}`, `证件号码: ${oldId}`,
    'http://192.0.2.44:3000/task ip=::ffff:192.0.2.33',
    'version=1.2.3.4 时间=12:34:56 ip=999.2.3.4 contact=invalid..local@example.invalid',
    `订单号：13900000000 request_id=${id} bare=${oldId} wrong-check=${id.slice(0, -1)}0`,
    'phone=12025550100 unrelated=+1-202-555-0100 sku=SKU13900000000 trace=1390000000000',
  ].join('\n')
  assertMatches(text, [
    ['qa+fixture@example.invalid', 'EMAIL', 'warn'], ['+1 (202) 555-0100', 'PHONE'], ['2001:db8::1', 'IP'],
    ['+86 139 0000 0000', 'PHONE'], [id, 'ID_CARD', 'block'], [oldId, 'ID_CARD', 'block'],
    ['192.0.2.44', 'IP'], ['::ffff:192.0.2.33', 'IP'],
  ], personal)
})

test('avoids configuration keys, examples, descriptive authentication text and other false positives', () => {
  assertMatches([
    'max_tokens=100 token_count=5 token_type=Bearer token_endpoint=https://example.invalid/',
    'API_KEY_NAME=DEMO public_key=PUBLIC_DEMO password_reset_required=false',
    'Basic authentication and Bearer tokens are supported.',
    'authorization: Bearer\napi_key=YOUR_API_KEY_HERE\npassword=***',
    'password=null password= password: # unset',
    'curl https://demo@example.invalid/path',
  ].join('\n'), [])
})

test('rejects invalid or nullable configuration without disclosing values', () => {
  const invalid: ReadonlyArray<readonly [Partial<PrivacyConfig>, RegExp]> = [
    [{ actions: { TOKEN: 'sensitive-fake-mode' as PrivacyAction } }, /unknown kind or action/],
    [{ actions: JSON.parse('{"fixture-sensitive-kind":"mask"}') }, /unknown kind or action/],
    [{ words: [' '] }, /words\[0\]/],
    [{ allow: [null as unknown as string] }, /allow\[0\]/],
    [{ prefixes: ['fixture secret'] }, /prefixes\[0\]/],
    [{ skipProviders: 'fixture-sensitive-provider' as unknown as string[] }, /skipProviders/],
    [{ patterns: Array(17).fill('a') }, /patterns must be an array/],
    [{ patterns: [`${'a'.repeat(512)}Z`] }, /patterns\[0\]/],
    [{ patterns: ['[fixture-sensitive-pattern'] }, /valid RE2 syntax/],
    [{ patterns: ['(fixture)\\1'] }, /valid RE2 syntax/],
    [{ patterns: ['(?=fixture-sensitive-pattern)'] }, /valid RE2 syntax/],
    [{ patterns: ['a{1000}b{1000}'] }, /program size limit/],
    ...['a*', '(?:fixture|)', '\\b', '(?m:^$)', 'a?|b'].map((pattern): [Partial<PrivacyConfig>, RegExp] => (
      [{ patterns: [pattern] }, /must consume text/]
    )),
  ]
  for (const [override, expected] of invalid) {
    assert.throws(() => compilePrivacy(config(override)), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, /fixture.sensitive|fixture secret/)
      return true
    })
  }
})

test('keeps long scans responsive and rejects excess work without returning partial results', () => {
  const detector = compilePrivacy(config({ patterns: ['(?:a+)+b'] }))
  const prefix = 'a'.repeat(180_000)
  const text = `${prefix}\nTOKEN=synthetic-fixture`
  const start = performance.now()
  assertMatches(text, [['synthetic-fixture', 'TOKEN']], detector)
  assert.ok(performance.now() - start < 2000)
  assert.throws(() => detector('a'.repeat(256 * 1024 + 1)), /input exceeds the length limit/)
  assert.throws(() => compilePrivacy(config({ patterns: ['a{512}b'] }))(prefix), /input exceeds the work limit/)
  assert.throws(() => compilePrivacy(config({ words: ['a'] }))('a'.repeat(100_001)), /match limit/)
  assertMatches('ordinary.log: nothing to scan\n'.repeat(20_000), [])
  const value = 'token='.repeat(20_000)
  assert.deepEqual(scan(`token=${value}`), [{ start: 6, end: 6 + value.length, kind: 'TOKEN', action: 'mask' }])
})


test('leaves ordinary request headers and source declarations intact', () => {
  assertMatches('curl --header X-Trace:build-42 https://example.test/status', [])
  assertMatches('type Options = { token: number; password: string; apiKey: string }', [])
  assertMatches('const apiKey = config.key\nconst token = ctx.auth.current\nconst secret = getSecret()', [])
})
