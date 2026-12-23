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
const stagedEntryName = 'ory-session-test.tsx'
const actions = ['disabled', 'invited', 'outage', 'recover', 'expire', 'revoke']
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

function run(command, args, cwd, env, timeout, step) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024,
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
    if (manifest.dependencies?.['@ory/client-fetch'] !== '1.22.66') return null
    const installed = JSON.parse(readFileSync(installedPath, 'utf8'))
    if (installed.version !== '1.22.66') return null
    return resolvedProject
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

  const project = verifyProject(input.ORY_GATE_PROJECT)
  if (!project) {
    printFailure('generated_project_invalid')
    return
  }

  const stagedEntry = join(project, 'app', stagedEntryName)
  if (existsSync(stagedEntry)) {
    printFailure('test_entry_conflict')
    return
  }

  let staged = false
  try {
    copyFileSync(testEntrySource, stagedEntry)
    staged = true
    const environment = safeBuildEnvironment(input)
    const typecheck = run('npm', ['run', 'typecheck'], project, environment, 120_000, 'typecheck')
    if (!typecheck) return

    const prebuild = run(
      join(project, 'node_modules/.bin/expo'),
      ['prebuild', '--platform', 'android', '--no-install'],
      project,
      environment,
      180_000,
      'prebuild'
    )
    if (!prebuild) return

    const assemble = run(
      'bash',
      ['./gradlew', '--no-daemon', 'assembleRelease'],
      join(project, 'android'),
      environment,
      600_000,
      'android_build'
    )
    if (!assemble) return

    const apk = join(project, 'android/app/build/outputs/apk/release/app-release.apk')
    if (!existsSync(apk)) {
      printFailure('step_failed', 'apk_missing')
      return
    }
    const deviceReady = run(
      'adb',
      ['-s', input.ORY_GATE_DEVICE_SERIAL, 'get-state'],
      project,
      environment,
      30_000,
      'device_ready'
    )
    if (!deviceReady) return
    if (
      !run(
        'adb',
        ['-s', input.ORY_GATE_DEVICE_SERIAL, 'install', '-r', apk],
        project,
        environment,
        120_000,
        'device_install'
      )
    ) {
      return
    }

    for (const action of actions) {
      const result = run(
        driverExecutable,
        ['--device', input.ORY_GATE_DEVICE_SERIAL, '--action', action],
        project,
        driverEnvironment(input),
        180_000,
        `driver_${action}`
      )
      if (!result) return
      const expectedMarker = `ORY_GATE_DRIVER_PASS action=${action}`
      const passMarkers = result.stdout
        .trim()
        .split(/\r?\n/)
        .filter((line) => line === expectedMarker)
      if (passMarkers.length !== 1) {
        printFailure('skipped_or_unexpected_phase', action)
        return
      }
      process.stdout.write(`ORY_GATE_PASS action=${action}\n`)
    }
  } catch {
    printFailure('step_failed', 'harness')
  } finally {
    if (staged) unlinkSync(stagedEntry)
  }
}

main()
