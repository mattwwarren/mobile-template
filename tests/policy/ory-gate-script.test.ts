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

  write(join(project, 'app/index.tsx'), '')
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
  'mkdir -p app/build/outputs/apk/release && : > app/build/outputs/apk/release/app-release.apk\\n'
)`
  )
  stub(join(root, 'bin/npm'), 'npm')
  stub(join(root, 'bin/adb'), 'adb')
  stub(
    join(root, 'bin/driver'),
    'driver',
    `process.stdout.write('ORY_GATE_DRIVER_PASS action=' + args[args.indexOf('--action') + 1] + '\\n')`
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

describe('Ory gate script', () => {
  it('prebuilds in CI mode without unsupported flags and continues to the device', () => {
    const result = runGate()

    expect(result.stdout).not.toContain('ORY_GATE_FAIL')
    expect(result.status).toBe(0)
    expect(calls('expo')).toEqual([
      { name: 'expo', args: ['prebuild', '--platform', 'android', '--no-install'], ci: '1' },
    ])
    expect(calls('adb').map((call) => call.args[2])).toContain('install')
    expect(calls('driver').length).toBeGreaterThan(0)
  })
})
