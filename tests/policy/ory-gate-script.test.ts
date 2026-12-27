/**
 * @jest-environment node
 */
// Runs scripts/test-ory-session.mjs against stubbed executables. Excluded from
// generated projects together with the script (see scripts/templatize.sh).
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const script = resolve(__dirname, '../../scripts/test-ory-session.mjs')

let root: string
let project: string
let logPath: string
let fixturePath: string

// The marker the real route reports for each step when the device behaves.
const markers = {
  disabled: 'disabled_rejected',
  session: 'authorized_after_denial',
  restore_blocked: 'restore_blocked',
  rejected: 'session_ended',
  signed_out: 'signed_out',
  signed_in: 'signed_in',
  logout_unconfirmed: 'logout_unconfirmed',
  hold_token: 'token_held',
  old_token: 'old_token_rejected',
}

// Per-test overrides of those markers; null means the route stays silent.
function fixture(overrides: Record<string, string | null>): void {
  write(fixturePath, JSON.stringify(overrides))
}

interface Call {
  name: string
  args: string[]
  ci: string | null
}

function write(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  if (mode) chmodSync(path, mode)
}

function stub(path: string, name: string, body = ''): void {
  write(
    path,
    `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ name: ${JSON.stringify(name)}, args, ci: process.env.CI ?? null }) + '\\n')
${body}
`,
    0o755
  )
}

// More than the script captures from any step, as a real release build prints.
const noisyBytes = 128 * 1024
const noisy = `process.stdout.write('x'.repeat(${noisyBytes}))`

function calls(name: string): Call[] {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Call)
    .filter((call) => call.name === name)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ory-gate-'))
  project = join(root, 'project')
  logPath = join(root, 'calls.log')
  fixturePath = join(root, 'fixture.json')
  fixture({})

  write(join(project, 'app/index.tsx'), '')
  write(
    join(project, 'app.json'),
    JSON.stringify({ expo: { scheme: 'ory-app', android: { package: 'com.example.oryapp' } } })
  )
  write(
    join(project, '.copier-answers.yml'),
    'auth_enabled: true\nauth_provider: ory\nuse_mocks: false\n'
  )
  write(
    join(project, 'package.json'),
    JSON.stringify({ dependencies: { '@ory/client-fetch': '1.22.66' } })
  )
  write(
    join(project, 'node_modules/@ory/client-fetch/package.json'),
    JSON.stringify({ version: '1.22.66' })
  )
  stub(
    join(project, 'node_modules/.bin/expo'),
    'expo',
    `const path = require('node:path')
fs.mkdirSync(path.join(process.cwd(), 'android'), { recursive: true })
fs.writeFileSync(
  path.join(process.cwd(), 'android/gradlew'),
  'printf "%s\\\\n" "$@" > gradle-args\\n' +
    'head -c ${noisyBytes} /dev/zero\\n' +
    'mkdir -p app/build/outputs/apk/release && : > app/build/outputs/apk/release/app-release.apk\\n'
)
${noisy}`
  )
  stub(join(root, 'bin/npm'), 'npm', noisy)
  // Answers logcat with the marker for the route last opened, as the app would.
  stub(
    join(root, 'bin/adb'),
    'adb',
    `const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, 'utf8'))
const opened = ${JSON.stringify(join(root, 'opened'))}
const priorSession = ${JSON.stringify(join(root, 'prior-session'))}
const replayPriorSession = ${JSON.stringify(join(root, 'replay-prior-session'))}
if (args.includes('install')) ${noisy}
if (args.includes('ro.product.cpu.abi')) {
  const abiPath = ${JSON.stringify(join(root, 'device-abi'))}
  process.stdout.write(fs.existsSync(abiPath) ? fs.readFileSync(abiPath, 'utf8') : 'x86_64\\n')
}
const link = args.find((arg) => arg.includes('ory-session-test?'))
if (link) {
  if (link.includes('step=session') && !fs.existsSync(priorSession)) fs.writeFileSync(priorSession, link)
  fs.writeFileSync(opened, link)
}
if (args.includes('logcat') && args.includes('-d') && fs.existsSync(opened)) {
  const current = fs.readFileSync(opened, 'utf8')
  // The script hands adb a filtered environment, so the switch is a file.
  const staleRestore = fs.existsSync(replayPriorSession) &&
    /step=session&run=[a-z0-9-]+-2/.test(current)
  const source = staleRestore && fs.existsSync(priorSession)
    ? fs.readFileSync(priorSession, 'utf8')
    : current
  const [, step, run] = source.match(/step=([a-z_]+)&run=([a-z0-9-]+)/)
  const marker = step in fixture ? fixture[step] : ${JSON.stringify(markers)}[step]
  if (marker) process.stdout.write('I ReactNativeJS: ORY_GATE_PHASE:' + marker + ' run=' + run + '\\n')
}`
  )
  stub(
    join(root, 'bin/driver'),
    'driver',
    `const value = (flag) => args[args.indexOf(flag) + 1]
process.stdout.write('ORY_GATE_DRIVER_PASS action=' + value('--action') + ' stage=' + value('--stage') + '\\n')`
  )
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function runGate(overrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${join(root, 'bin')}:${process.env.PATH}`,
      ORY_GATE_PROJECT: project,
      ORY_GATE_DEVICE_SERIAL: 'emulator-5556',
      ORY_GATE_DRIVER: join(root, 'bin/driver'),
      EXPO_PUBLIC_ORY_SDK_URL: 'https://ory.example.test',
      EXPO_PUBLIC_API_URL: 'https://gateway.example.test',
      ORY_GATE_EXPECTED_IDENTITY_ID: 'identity-1',
      ORY_GATE_PROTECTED_PATH: '/protected',
      ORY_GATE_DENIED_PATH: '/denied',
      ...overrides,
    },
  })
}

const phaseNames = [
  'disabled',
  'invited',
  'invited_restore',
  'outage',
  'recover',
  'expire',
  'expire_restore',
  'revoke',
  'revoke_restore',
  'logout_failure',
  'logout_failure_result',
  'logout',
  'logout_result',
  'logout_restore',
]

function summary(
  result: string,
  outcome: (index: number) => string,
  commit: string,
  sdkVersion = '1.22.66'
): string {
  const outcomes = phaseNames.map((name, index) => `${name}:${outcome(index)}`).join(',')
  return `ORY_GATE_SUMMARY result=${result} sdk=${sdkVersion} template=${commit} phases=${outcomes}\n`
}

function expectGeneratedProjectInvalid(): void {
  const result = runGate()

  expect(result.status).toBe(1)
  expect(result.stdout).toBe('ORY_GATE_FAIL reason=generated_project_invalid\n')
  expect(calls('npm')).toEqual([])
  expect(calls('adb')).toEqual([])
  expect(calls('driver')).toEqual([])
  expect(existsSync(join(project, 'app/ory-session-test.tsx'))).toBe(false)
}

describe('Ory gate script', () => {
  it.each([
    '1.22.66',
    'v1.22.66',
  ])('accepts installed SDK version %s and preserves it in the summary', (version) => {
    write(join(project, 'node_modules/@ory/client-fetch/package.json'), JSON.stringify({ version }))

    const result = runGate()

    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain('ORY_GATE_FAIL')
    expect(result.stdout).toContain(summary('pass', () => 'pass', 'unknown', version))
    expect(result.stdout.match(/ORY_GATE_PASS phase=\S+/g)).toHaveLength(14)
  })

  it.each([
    ['a changed patch', '1.22.67'],
    ['an extra prefix', 'vv1.22.66'],
    ['a suffix', 'v1.22.66-beta'],
    ['a non-string version', 12266],
    ['a missing version', undefined],
  ])('rejects %s in the installed manifest before running project commands', (_name, version) => {
    write(join(project, 'node_modules/@ory/client-fetch/package.json'), JSON.stringify({ version }))

    expectGeneratedProjectInvalid()
  })

  it.each([
    ['a prefixed declaration', 'v1.22.66'],
    ['a ranged declaration', '^1.22.66'],
  ])('rejects %s before running project commands', (_name, version) => {
    write(
      join(project, 'package.json'),
      JSON.stringify({ dependencies: { '@ory/client-fetch': version } })
    )

    expectGeneratedProjectInvalid()
  })

  it('summarizes the SDK version, template commit and every phase result', () => {
    write(
      join(project, '.copier-answers.yml'),
      '_commit: v1.4.0-2-gabc1234\nauth_enabled: true\nauth_provider: ory\nuse_mocks: false\n'
    )
    fixture({ rejected: 'signed_out' })

    const result = runGate()

    // The sixth phase (expire) is the first to run the rejected step.
    expect(result.stdout).toContain(
      summary(
        'fail',
        (index) => (index < 5 ? 'pass' : index === 5 ? 'fail' : 'not_run'),
        'v1.4.0-2-gabc1234'
      )
    )
  })

  it('reports a passing run in the summary without echoing an unsafe commit value', () => {
    write(
      join(project, '.copier-answers.yml'),
      '_commit: v1 token=canary\nauth_enabled: true\nauth_provider: ory\nuse_mocks: false\n'
    )

    const result = runGate()

    expect(result.stdout.endsWith(summary('pass', () => 'pass', 'unknown'))).toBe(true)
    expect(result.stdout).not.toContain('canary')
  })

  it('prebuilds in CI mode without unsupported flags and continues to the device', () => {
    const result = runGate()

    expect(result.stdout).not.toContain('ORY_GATE_FAIL')
    expect(result.status).toBe(0)
    expect(calls('expo')).toEqual([
      { name: 'expo', args: ['prebuild', '--platform', 'android', '--no-install'], ci: '1' },
    ])
    expect(calls('adb').map((call) => call.args[2])).toContain('install')
    expect(calls('driver').length).toBeGreaterThan(0)
    expect(readFileSync(join(project, 'android/gradle-args'), 'utf8').split('\n')).toEqual([
      '--no-daemon',
      '-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g',
      '-PreactNativeArchitectures=x86_64',
      'assembleRelease',
      '',
    ])
  })

  it('builds native code only for the ABI the device reports', () => {
    write(join(root, 'device-abi'), 'arm64-v8a\n')

    expect(runGate().status).toBe(0)
    expect(readFileSync(join(project, 'android/gradle-args'), 'utf8')).toContain(
      '-PreactNativeArchitectures=arm64-v8a\n'
    )
  })

  it.each([
    ['no ABI', ''],
    ['an unknown ABI', 'x86_64,arm64-v8a\n'],
  ])('stops before the Android build when the device reports %s', (_name, abi) => {
    write(join(root, 'device-abi'), abi)

    const result = runGate()

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('ORY_GATE_FAIL reason=step_failed step=device_abi')
    expect(existsSync(join(project, 'android/gradle-args'))).toBe(false)
    expect(calls('adb').map((call) => call.args[2])).not.toContain('install')
  })

  it('opens the staged route by deep link for every phase and removes it afterwards', () => {
    const result = runGate()

    const links = calls('adb')
      .flatMap((call) => call.args)
      .filter((arg) => arg.includes('ory-session-test?'))
    expect(links.map((link) => link.match(/step=([a-z_]+)/)?.[1])).toEqual([
      'disabled',
      'session',
      'session',
      'restore_blocked',
      'session',
      'rejected',
      'signed_out',
      'rejected',
      'signed_out',
      'signed_in',
      'logout_unconfirmed',
      'hold_token',
      'old_token',
      'signed_out',
    ])
    expect(links[0]).toMatch(/^'ory-app:\/\/\/ory-session-test\?step=disabled&run=[a-z0-9-]+'$/)
    expect(result.stdout.match(/ORY_GATE_PASS phase=\S+/g)).toHaveLength(14)
    expect(existsSync(join(project, 'app/ory-session-test.tsx'))).toBe(false)
  })

  it('force-stops, clears logs, and launches each restore URL in one VIEW intent', () => {
    runGate()

    const adbCalls = calls('adb')
    const isView = (call: Call) => call.args.includes('android.intent.action.VIEW')
    const viewCalls = adbCalls.filter(isView)
    const phaseLinks = viewCalls
      .map((call) => call.args.find((arg) => arg.includes('ory-session-test?')))
      .filter((link): link is string => link !== undefined)
    const phaseRunIds = phaseLinks.map((link) => link.match(/run=([a-z0-9-]+)/)?.[1])

    expect(phaseLinks).toHaveLength(14)
    expect(phaseRunIds).not.toContain(undefined)
    expect(new Set(phaseRunIds).size).toBe(14)
    expect(viewCalls[0]?.args[9]).toBe("'ory-app:///'")
    expect(viewCalls.filter((call) => call.args[9] === "'ory-app:///'")).toHaveLength(15)

    const stopIndexes = adbCalls.flatMap((call, index) =>
      call.args.includes('force-stop') ? [index] : []
    )
    expect(stopIndexes).toHaveLength(6)

    const restoreSteps = [
      'session',
      'restore_blocked',
      'session',
      'signed_out',
      'signed_out',
      'signed_out',
    ]
    const restoreRunIds: string[] = []
    for (const [index, step] of restoreSteps.entries()) {
      const sequence = adbCalls.slice(stopIndexes[index], stopIndexes[index] + 5)
      expect(sequence).toHaveLength(5)
      expect(sequence.map((call) => call?.args[2])).toEqual([
        'shell',
        'logcat',
        'shell',
        'logcat',
        'shell',
      ])
      expect(sequence.map((call) => call?.args.slice(0, 2))).toEqual(
        Array(5).fill(['-s', 'emulator-5556'])
      )
      expect(sequence[0]?.args[4]).toBe('force-stop')
      expect(sequence[0]?.args[5]).toBe('com.example.oryapp')
      expect(sequence[1]?.args.slice(2)).toEqual(['logcat', '-c'])
      const phaseLink = sequence[2]?.args[9] ?? ''
      const runId = phaseLink.match(/run=([a-z0-9-]+)/)?.[1] ?? ''
      expect(phaseLink).toBe(`'ory-app:///ory-session-test?step=${step}&run=${runId}'`)
      restoreRunIds.push(runId)
      expect(sequence[2]?.args.slice(4, 9)).toEqual([
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
      ])
      expect(sequence[2]?.args[7]).toBe('android.intent.action.VIEW')
      expect(sequence[2]?.args[10]).toBe('com.example.oryapp')
      expect(sequence[3]?.args.slice(2)).toEqual([
        'logcat',
        '-d',
        '-e',
        'ORY_GATE_PHASE',
        '-s',
        'ReactNativeJS:I',
      ])
      expect(sequence[4]?.args.slice(4, 9)).toEqual([
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
      ])
      expect(sequence[4]?.args[7]).toBe('android.intent.action.VIEW')
      expect(sequence[4]?.args[9]).toBe("'ory-app:///'")
      expect(sequence[4]?.args[10]).toBe('com.example.oryapp')
    }
    expect(new Set(restoreRunIds).size).toBe(6)
  })

  it('times out when invited_restore sees only the previous session marker', () => {
    write(join(root, 'replay-prior-session'), '')

    const result = runGate({ ORY_GATE_MARKER_TIMEOUT_MS: '100' })

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('ORY_GATE_FAIL reason=timeout step=marker_invited_restore')
    expect(result.stdout.match(/ORY_GATE_PASS phase=\S+/g)).toEqual([
      'ORY_GATE_PASS phase=disabled',
      'ORY_GATE_PASS phase=invited',
    ])
    expect(result.stdout).toContain(
      summary('fail', (index) => (index < 2 ? 'pass' : index === 2 ? 'fail' : 'not_run'), 'unknown')
    )
    expect(existsSync(join(project, 'app/ory-session-test.tsx'))).toBe(false)
  })

  it.each([
    ['a different marker', 'session_ended', 'reason=phase_mismatch step=invited'],
    ['a failed request', 'request_failed', 'reason=request_failed step=invited'],
    ['no marker', null, 'reason=timeout step=marker_invited'],
  ])('fails the phase on %s', (_name, marker, failure) => {
    fixture({ session: marker })

    const result = runGate({ ORY_GATE_MARKER_TIMEOUT_MS: '100' })

    expect(result.status).toBe(1)
    expect(result.stdout).toContain(`ORY_GATE_FAIL ${failure}`)
    expect(result.stdout).not.toContain('ORY_GATE_PASS phase=invited')
    expect(existsSync(join(project, 'app/ory-session-test.tsx'))).toBe(false)
  })

  const stagedEntry = () => join(project, 'app/ory-session-test.tsx')

  it('stages the test entry for the typecheck and removes it after a failed build step', () => {
    stub(
      join(root, 'bin/npm'),
      'npm',
      `process.exit(fs.existsSync('app/ory-session-test.tsx') ? 1 : 2)`
    )

    const result = runGate()

    expect(result.status).toBe(1)
    expect(result.stdout).toBe(
      'ORY_GATE_FAIL reason=step_failed step=typecheck\n' +
        summary('fail', () => 'not_run', 'unknown')
    )
    expect(calls('npm')[0]?.args).toEqual(['run', 'typecheck'])
    expect(calls('expo')).toEqual([])
    expect(existsSync(stagedEntry())).toBe(false)
  })

  it('refuses to overwrite, and keeps, an existing route of the same name', () => {
    write(stagedEntry(), 'project route')

    const result = runGate()

    expect(result.stdout).toBe(
      `ORY_GATE_FAIL reason=test_entry_conflict\n${summary('fail', () => 'not_run', 'unknown')}`
    )
    expect(readFileSync(stagedEntry(), 'utf8')).toBe('project route')
  })

  it.each([
    ['a missing input', { ORY_GATE_DRIVER: '' }, 'missing_inputs'],
    ['a traversal path', { ORY_GATE_PROTECTED_PATH: '/a/../b' }, 'invalid_relative_path'],
    ['a cleartext base', { EXPO_PUBLIC_API_URL: 'http://gateway.example.test' }, 'invalid_base'],
  ])('stops before staging on %s', (_name, overrides, reason) => {
    const result = runGate(overrides)

    expect(result.stdout).toBe(`ORY_GATE_FAIL reason=${reason}\n`)
    expect(calls('npm')).toEqual([])
    expect(existsSync(stagedEntry())).toBe(false)
  })

  it('rejects a scheme that the device shell could interpret', () => {
    write(
      join(project, 'app.json'),
      JSON.stringify({ expo: { scheme: "a';reboot;'", android: { package: 'com.example.app' } } })
    )

    const result = runGate()

    expect(result.stdout).toBe('ORY_GATE_FAIL reason=generated_project_invalid\n')
    expect(calls('adb')).toEqual([])
  })

  it('runs the driver to prepare and then verify each action, in phase order', () => {
    runGate()

    const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1]
    const pairs = calls('driver').map(
      ({ args }) => `${value(args, '--action')}:${value(args, '--stage')}`
    )
    const actions = [
      'disabled',
      'invited',
      'outage',
      'recover',
      'expire',
      'revoke',
      'logout-failure',
      'logout',
    ]
    expect(pairs).toEqual(actions.flatMap((action) => [`${action}:prepare`, `${action}:verify`]))
  })

  it.each([
    ['exits nonzero', 'process.exit(1)', 'reason=step_failed step=driver_disabled_verify'],
    ['reports no pass marker', '', 'reason=skipped_or_unexpected_phase step=disabled'],
  ])('fails the phase when the driver verify stage %s', (_name, onVerify, failure) => {
    stub(
      join(root, 'bin/driver'),
      'driver',
      `const value = (flag) => args[args.indexOf(flag) + 1]
if (value('--stage') === 'verify') { ${onVerify} } else {
  process.stdout.write('ORY_GATE_DRIVER_PASS action=' + value('--action') + ' stage=prepare\\n')
}`
    )

    const result = runGate()

    expect(result.status).toBe(1)
    expect(result.stdout).toBe(
      `ORY_GATE_FAIL ${failure}\n` +
        summary('fail', (index) => (index === 0 ? 'fail' : 'not_run'), 'unknown')
    )
  })

  it('fails a phase whose driver reports no pass marker', () => {
    stub(join(root, 'bin/driver'), 'driver')

    const result = runGate()

    expect(result.status).toBe(1)
    expect(result.stdout).toBe(
      'ORY_GATE_FAIL reason=skipped_or_unexpected_phase step=disabled\n' +
        summary('fail', (index) => (index === 0 ? 'fail' : 'not_run'), 'unknown')
    )
    expect(existsSync(stagedEntry())).toBe(false)
  })
})
