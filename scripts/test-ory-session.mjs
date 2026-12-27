#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testEntrySource = join(sourceRoot, 'tests/native/ory-session.tsx')
const stagedRoute = 'ory-session-test'
const orySdkPin = '1.22.66'
const androidAbis = ['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64']
const stagedEntryName = `${stagedRoute}.tsx`
// Each phase: the driver action that prepares it (if any), the step the staged
// route runs and the only ORY_GATE_PHASE marker that passes it. Order matters:
// later phases depend on the app and server state earlier ones leave behind.
const phases = [
  { name: 'disabled', action: 'disabled', step: 'disabled', marker: 'disabled_rejected' },
  { name: 'invited', action: 'invited', step: 'session', marker: 'authorized_after_denial' },
  { name: 'invited_restore', relaunch: true, step: 'session', marker: 'authorized_after_denial' },
  {
    name: 'outage',
    action: 'outage',
    relaunch: true,
    step: 'restore_blocked',
    marker: 'restore_blocked',
  },
  {
    name: 'recover',
    action: 'recover',
    relaunch: true,
    step: 'session',
    marker: 'authorized_after_denial',
  },
  { name: 'expire', action: 'expire', step: 'rejected', marker: 'session_ended' },
  { name: 'expire_restore', relaunch: true, step: 'signed_out', marker: 'signed_out' },
  { name: 'revoke', action: 'revoke', step: 'rejected', marker: 'session_ended' },
  { name: 'revoke_restore', relaunch: true, step: 'signed_out', marker: 'signed_out' },
  { name: 'logout_failure', action: 'logout-failure', step: 'signed_in', marker: 'signed_in' },
  { name: 'logout_failure_result', step: 'logout_unconfirmed', marker: 'logout_unconfirmed' },
  { name: 'logout', action: 'logout', step: 'hold_token', marker: 'token_held' },
  { name: 'logout_result', step: 'old_token', marker: 'old_token_rejected' },
  { name: 'logout_restore', relaunch: true, step: 'signed_out', marker: 'signed_out' },
]
const defaultMarkerTimeoutMs = 60_000
const requiredInputNames = [
  'ORY_GATE_PROJECT',
  'ORY_GATE_DEVICE_SERIAL',
  'ORY_GATE_DRIVER',
  'EXPO_PUBLIC_ORY_SDK_URL',
  'EXPO_PUBLIC_API_URL',
  'ORY_GATE_EXPECTED_IDENTITY_ID',
  'ORY_GATE_PROTECTED_PATH',
  'ORY_GATE_DENIED_PATH',
]

function printFailure(reason, detail) {
  const marker = detail
    ? `ORY_GATE_FAIL reason=${reason} step=${detail}\n`
    : `ORY_GATE_FAIL reason=${reason}\n`
  process.stdout.write(marker)
  process.exitCode = 1
}

function requiredRelativePath(value) {
  if (typeof value !== 'string') return false
  const path = value.split(/[?#]/, 1)[0] ?? ''
  return (
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    !path.split('/').some((segment) => {
      let decoded = segment
      for (let pass = 0; pass < 8; pass += 1) {
        if (
          decoded.includes('\\') ||
          decoded.split('/').some((part) => part === '.' || part === '..')
        ) {
          return true
        }
        try {
          const next = decodeURIComponent(decoded)
          if (next === decoded) return false
          decoded = next
        } catch {
          return true
        }
      }
      return true
    })
  )
}

function isTrustedHttpsBase(value) {
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      value === value.trim() &&
      !value.includes('\\') &&
      !value.includes('?') &&
      !value.includes('#') &&
      requiredRelativePath(url.pathname)
    )
  } catch {
    return false
  }
}

function safeBuildEnvironment(input) {
  const allowedHostKeys = [
    'PATH',
    'HOME',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
    'ANDROID_AVD_HOME',
    'JAVA_HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'EXPO_NO_TELEMETRY',
  ]
  const environment = {}
  for (const key of allowedHostKeys) {
    if (process.env[key]) environment[key] = process.env[key]
  }
  Object.assign(environment, {
    // The Expo CLI takes non-interactive mode from CI, not from a flag.
    CI: '1',
    EXPO_NO_TELEMETRY: '1',
    EXPO_PUBLIC_AUTH_PROVIDER: 'ory',
    EXPO_PUBLIC_USE_MOCKS: 'false',
    EXPO_PUBLIC_ORY_SDK_URL: input.EXPO_PUBLIC_ORY_SDK_URL,
    EXPO_PUBLIC_API_URL: input.EXPO_PUBLIC_API_URL,
    EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID: input.ORY_GATE_EXPECTED_IDENTITY_ID,
    EXPO_PUBLIC_ORY_GATE_PROTECTED_PATH: input.ORY_GATE_PROTECTED_PATH,
    EXPO_PUBLIC_ORY_GATE_DENIED_PATH: input.ORY_GATE_DENIED_PATH,
  })
  return environment
}

// Only the driver and logcat output is read, so only those are captured (and
// bounded). Build and install output is discarded: it is large and never needed.
function run(command, args, cwd, env, timeout, step, stdio = 'pipe') {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024,
    stdio,
  })
  if (result.error?.code === 'ETIMEDOUT') {
    printFailure('timeout', step)
    return false
  }
  if (result.error || result.status !== 0) {
    printFailure('step_failed', step)
    return false
  }
  return result
}

function verifyProject(project) {
  try {
    const resolvedProject = realpathSync(resolve(project))
    const resolvedSource = realpathSync(sourceRoot)
    const appRoot = realpathSync(join(resolvedProject, 'app'))
    const sourcePrefix = `${resolvedSource}${sep}`
    if (resolvedProject === resolvedSource || resolvedProject.startsWith(sourcePrefix)) return null
    if (appRoot !== resolvedProject && !appRoot.startsWith(`${resolvedProject}${sep}`)) return null

    const answersPath = join(resolvedProject, '.copier-answers.yml')
    const packagePath = join(resolvedProject, 'package.json')
    const installedPath = join(resolvedProject, 'node_modules/@ory/client-fetch/package.json')
    if (!existsSync(answersPath) || !existsSync(packagePath) || !existsSync(installedPath)) {
      return null
    }
    const answers = readFileSync(answersPath, 'utf8')
    if (
      !/^auth_enabled:\s*true\s*$/m.test(answers) ||
      !/^auth_provider:\s*ory\s*$/m.test(answers) ||
      !/^use_mocks:\s*false\s*$/m.test(answers)
    ) {
      return null
    }
    const manifest = JSON.parse(readFileSync(packagePath, 'utf8'))
    if (manifest.dependencies?.['@ory/client-fetch'] !== orySdkPin) return null
    const installed = JSON.parse(readFileSync(installedPath, 'utf8'))
    if (installed.version !== orySdkPin && installed.version !== `v${orySdkPin}`) return null
    const app = JSON.parse(readFileSync(join(resolvedProject, 'app.json'), 'utf8'))
    const scheme = app.expo?.scheme
    const packageName = app.expo?.android?.package
    // Both reach the device shell, so only their plain forms are accepted.
    if (typeof scheme !== 'string' || !/^[a-z][a-z0-9+.-]*$/i.test(scheme)) return null
    if (typeof packageName !== 'string' || !/^[a-z0-9_.]+$/i.test(packageName)) return null
    // Recorded in the summary; anything but a plain git describe is not echoed.
    const commit = answers.match(/^_commit:\s*['"]?([A-Za-z0-9._+-]{1,64})['"]?\s*$/m)?.[1]
    return {
      path: resolvedProject,
      scheme,
      packageName,
      sdkVersion: installed.version,
      templateCommit: commit ?? 'unknown',
    }
  } catch {
    return null
  }
}

function driverEnvironment(input) {
  return {
    ...process.env,
    EXPO_PUBLIC_AUTH_PROVIDER: 'ory',
    EXPO_PUBLIC_USE_MOCKS: 'false',
    EXPO_PUBLIC_ORY_SDK_URL: input.EXPO_PUBLIC_ORY_SDK_URL,
    EXPO_PUBLIC_API_URL: input.EXPO_PUBLIC_API_URL,
    ORY_GATE_EXPECTED_IDENTITY_ID: input.ORY_GATE_EXPECTED_IDENTITY_ID,
    ORY_GATE_PROTECTED_PATH: input.ORY_GATE_PROTECTED_PATH,
    ORY_GATE_DENIED_PATH: input.ORY_GATE_DENIED_PATH,
  }
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function deviceSession(serial, app, environment, markerTimeoutMs) {
  const adb = (args, step, timeout = 30_000, stdio = 'pipe') =>
    run('adb', ['-s', serial, ...args], app.path, environment, timeout, step, stdio)

  const open = (path, step) =>
    adb(
      [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        `'${app.scheme}://${path}'`,
        app.packageName,
      ],
      step
    )

  const forceStop = (step) => Boolean(adb(['shell', 'am', 'force-stop', app.packageName], step))

  // Runs one step on the staged route and requires its marker for this run.
  const probe = (phase, runId) => {
    if (!adb(['logcat', '-c'], `logcat_${phase.name}`)) return false
    const link = `/${stagedRoute}?step=${phase.step}&run=${runId}`
    if (!open(link, `open_${phase.name}`)) return false

    const pattern = new RegExp(`ORY_GATE_PHASE:([a-z_]+) run=${runId}(?![\\w-])`)
    const deadline = Date.now() + markerTimeoutMs
    for (;;) {
      const log = adb(
        ['logcat', '-d', '-e', 'ORY_GATE_PHASE', '-s', 'ReactNativeJS:I'],
        `logcat_${phase.name}`
      )
      if (!log) return false
      const marker = log.stdout.match(pattern)?.[1]
      if (marker === phase.marker) return true
      if (marker) {
        printFailure(marker === 'request_failed' ? marker : 'phase_mismatch', phase.name)
        return false
      }
      if (Date.now() >= deadline) {
        printFailure('timeout', `marker_${phase.name}`)
        return false
      }
      sleep(500)
    }
  }

  // The APK only has to run on this device, and each extra ABI is a full native build.
  const abi = () => {
    const reported = adb(['shell', 'getprop', 'ro.product.cpu.abi'], 'device_abi')
    if (!reported) return null
    const value = reported.stdout.trim()
    if (androidAbis.includes(value)) return value
    printFailure('step_failed', 'device_abi')
    return null
  }

  return { adb, abi, open, forceStop, probe }
}

function runDriver(executable, input, project, action, stage) {
  const result = run(
    executable,
    ['--device', input.ORY_GATE_DEVICE_SERIAL, '--action', action, '--stage', stage],
    project,
    driverEnvironment(input),
    180_000,
    `driver_${action}_${stage}`
  )
  if (!result) return false
  const expectedMarker = `ORY_GATE_DRIVER_PASS action=${action} stage=${stage}`
  const passMarkers = result.stdout
    .trim()
    .split(/\r?\n/)
    .filter((line) => line === expectedMarker)
  if (passMarkers.length !== 1) {
    printFailure('skipped_or_unexpected_phase', action)
    return false
  }
  return true
}

// One bounded line of sanitized evidence, printed on success and failure alike.
function printSummary(app, results) {
  const outcomes = phases.map((phase, index) => `${phase.name}:${results[index]}`).join(',')
  const result = process.exitCode ? 'fail' : 'pass'
  process.stdout.write(
    `ORY_GATE_SUMMARY result=${result} sdk=${app.sdkVersion} template=${app.templateCommit} phases=${outcomes}\n`
  )
}

// Marks each entry of results as it goes; a phase left at fail stopped the run.
function runPhases(device, driver, results) {
  const runPrefix = Date.now().toString(36)
  for (const [index, phase] of phases.entries()) {
    results[index] = 'fail'
    if (phase.action && !driver(phase.action, 'prepare')) return
    if (phase.relaunch && !device.forceStop(`relaunch_${phase.name}`)) return
    if (!device.probe(phase, `${runPrefix}-${index}`)) return
    if (!device.open('/', `return_${phase.name}`)) return
    if (phase.action && !driver(phase.action, 'verify')) return
    results[index] = 'pass'
    process.stdout.write(`ORY_GATE_PASS phase=${phase.name}\n`)
  }
}

function main() {
  const missing = requiredInputNames.filter((name) => !process.env[name])
  if (missing.length > 0) {
    printFailure('missing_inputs')
    return
  }

  const input = Object.fromEntries(requiredInputNames.map((name) => [name, process.env[name]]))
  if (
    !requiredRelativePath(input.ORY_GATE_PROTECTED_PATH) ||
    !requiredRelativePath(input.ORY_GATE_DENIED_PATH)
  ) {
    printFailure('invalid_relative_path')
    return
  }
  if (
    !isTrustedHttpsBase(input.EXPO_PUBLIC_ORY_SDK_URL) ||
    !isTrustedHttpsBase(input.EXPO_PUBLIC_API_URL)
  ) {
    printFailure('invalid_base')
    return
  }
  if (!existsSync(testEntrySource)) {
    printFailure('missing_test_entry')
    return
  }

  let driverExecutable
  try {
    driverExecutable = resolve(input.ORY_GATE_DRIVER)
    accessSync(driverExecutable, constants.X_OK)
  } catch {
    printFailure('driver_unavailable')
    return
  }

  const app = verifyProject(input.ORY_GATE_PROJECT)
  if (!app) {
    printFailure('generated_project_invalid')
    return
  }
  const project = app.path
  const markerTimeoutMs = Number(process.env.ORY_GATE_MARKER_TIMEOUT_MS || defaultMarkerTimeoutMs)

  const stagedEntry = join(project, 'app', stagedEntryName)
  const results = phases.map(() => 'not_run')
  let staged = false
  try {
    if (existsSync(stagedEntry)) {
      printFailure('test_entry_conflict')
      return
    }
    copyFileSync(testEntrySource, stagedEntry)
    staged = true
    const environment = safeBuildEnvironment(input)
    const build = (command, args, cwd, timeout, step) =>
      run(command, args, cwd, environment, timeout, step, 'ignore')
    const typecheck = build('npm', ['run', 'typecheck'], project, 120_000, 'typecheck')
    if (!typecheck) return

    const prebuild = build(
      join(project, 'node_modules/.bin/expo'),
      ['prebuild', '--platform', 'android', '--no-install'],
      project,
      180_000,
      'prebuild'
    )
    if (!prebuild) return

    const device = deviceSession(input.ORY_GATE_DEVICE_SERIAL, app, environment, markerTimeoutMs)
    if (!device.adb(['get-state'], 'device_ready')) return
    const abi = device.abi()
    if (!abi) return

    const assemble = build(
      'bash',
      [
        './gradlew',
        '--no-daemon',
        '-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g',
        `-PreactNativeArchitectures=${abi}`,
        'assembleRelease',
      ],
      join(project, 'android'),
      600_000,
      'android_build'
    )
    if (!assemble) return

    const apk = join(project, 'android/app/build/outputs/apk/release/app-release.apk')
    if (!existsSync(apk)) {
      printFailure('step_failed', 'apk_missing')
      return
    }
    if (!device.adb(['install', '-r', apk], 'device_install', 120_000, 'ignore')) return
    if (!device.open('/', 'launch')) return

    const driver = (action, stage) => runDriver(driverExecutable, input, project, action, stage)
    runPhases(device, driver, results)
  } catch {
    printFailure('step_failed', 'harness')
  } finally {
    if (staged) unlinkSync(stagedEntry)
    printSummary(app, results)
  }
}

main()
