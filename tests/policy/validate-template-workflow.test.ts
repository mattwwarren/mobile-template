import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Returns the fragments of a workflow step that can hide a failing command:
// any shell `||` except `|| continue`, a `; true` / `; :` no-op statement,
// and a pipe in a step that runs without pipefail. Quoted strings are removed
// first, so JavaScript `||` inside `node -e '...'` is not shell. GitHub runs
// `shell: bash` steps with `-eo pipefail`; other run steps get only `-e`.
function errorSuppression(step: string): string[] {
  const shell = step
    .split('\n')
    .filter((line) => !/^\s*(?:- )?[a-z_-]+:\s*[|>][-+]?\s*$/.test(line))
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .replace(/'[^'\n]*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
  const found: string[] = []
  for (const match of shell.matchAll(/\|\|\s*(\S+)/g)) {
    if (match[1] !== 'continue') found.push(match[0])
  }
  for (const match of shell.matchAll(/;\s*(?:(?:\/usr)?\/bin\/)?(?:true\b|:(?=\s|$|;))/gm)) {
    found.push(match[0])
  }
  const pipefail = /^\s*shell:\s*bash\s*$/m.test(step) || /\bset\s+-[a-z]*o\s+pipefail\b/.test(step)
  if (!pipefail && /(?<!\|)\|(?!\|)/.test(shell)) found.push('pipe without pipefail')
  return found
}

describe('validate-template.yml workflow policy', () => {
  const projectRoot = join(__dirname, '../..')
  const workflowPath = join(projectRoot, '.github/workflows/validate-template.yml')
  const workflowText = readFileSync(workflowPath, 'utf-8')
  const workflowJob = (name: string): string =>
    workflowText.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[a-z][a-z0-9_-]*:\n/)[0] ?? ''
  const generatedJob = workflowJob('generated')
  const validateJob = workflowJob('validate')
  const publishWorkflowText = readFileSync(
    join(projectRoot, '.github/workflows/publish-template.yml'),
    'utf-8'
  )
  const ciWorkflowText = readFileSync(join(projectRoot, '.github/workflows/ci.yml'), 'utf-8')
  const readmeText = readFileSync(join(projectRoot, 'README.md'), 'utf-8')
  const claudeText = readFileSync(join(projectRoot, 'CLAUDE.md'), 'utf-8')
  const remoteCopierCommand =
    'copier copy gh:mattwwarren/mobile-template --vcs-ref copier ./my-mobile-app --trust'

  const workflowTriggers = (text: string): string => {
    const match = text.match(/^on:\n([\s\S]*?)(?=^jobs:)/m)
    return match?.[1] ?? ''
  }

  const workflowExpression = (expression: string): string =>
    ['$', '{{ ', expression, ' }}'].join('')

  const stepIn = (job: string, name: string): string => {
    const start = job.indexOf(`      - name: ${name}`)
    if (start < 0) return ''
    const nextStep = job.indexOf('\n      - ', start + 1)
    return job.slice(start, nextStep < 0 ? undefined : nextStep)
  }

  const generatedStep = (name: string): string => stepIn(generatedJob, name)
  const validationStep = (name: string): string => stepIn(validateJob, name)
  const jobSteps = (job: string): string[] => job.split(/\n(?= {6}- )/).slice(1)
  const remoteBranch = (step: string): string =>
    step.match(/^ +if \[ -n "\$remote_output" \]; then\n([\s\S]*?)^ +fi$/m)?.[1] ?? ''

  describe('Scheduled drift check', () => {
    it('has a schedule: trigger block', () => {
      expect(workflowTriggers(workflowText)).toMatch(/^ {2}schedule:/m)
    })

    it('the schedule: block has a cron: entry', () => {
      const scheduleMatch = workflowTriggers(workflowText).match(/^ {2}schedule:\n((?: {4}.*\n)+)/m)
      expect(scheduleMatch).not.toBeNull()
      expect(scheduleMatch?.[1]).toMatch(/cron:\s*['"].+['"]/)
    })
  })

  describe('Expo dependency drift gate', () => {
    it('runs `expo install --check` in at least one step', () => {
      expect(workflowText).toMatch(/run:\s*.*expo install --check/)
    })
  })

  describe('Copier Python Ruff gate', () => {
    const ruffVersion = '0.14.10'
    const installStepIndex = generatedJob.indexOf('      - name: Install Copier')
    const ruffStepIndex = generatedJob.indexOf('      - name: Check Copier Python files with Ruff')
    const nextStepIndex = generatedJob.indexOf('\n      - ', ruffStepIndex + 1)
    const installStep = generatedStep('Install Copier')
    const ruffStep = generatedJob.slice(ruffStepIndex, nextStepIndex)
    const ruffRun = ruffStep.slice(ruffStep.indexOf('        run: |\n'))
    const templatizeIndex = generatedJob.indexOf('      - name: Templatize')
    const qualitySection = claudeText.slice(claudeText.indexOf('## Zero Violations Policy'))

    it('runs on the default matrix leg after uv install and before Templatize', () => {
      expect(installStepIndex).toBeGreaterThanOrEqual(0)
      expect(installStep).toContain('python -m pip install copier pyyaml uv')
      expect(ruffStepIndex).toBeGreaterThan(installStepIndex)
      expect(templatizeIndex).toBeGreaterThan(ruffStepIndex)
      expect(ruffStep).toMatch(/^ {6}- name: Check Copier Python files with Ruff$/m)
      expect(ruffStep).toMatch(/^[ \t]+if: matrix\.config\.name == 'default'$/m)
      expect(ruffStep).toContain('shell: bash')
      expect(ruffStep).toContain('RUFF_CACHE_DIR: ${{ runner.temp }}/ruff')
      const checkCommand = `          uvx ruff@${ruffVersion} check _tasks.py "\${extra[@]}"`
      const formatCommand = `          uvx ruff@${ruffVersion} format --check _tasks.py "\${extra[@]}"`
      expect(ruffRun).toContain('          set -euo pipefail')
      expect(ruffRun).toMatch(
        /extra=\(\)\n[ \t]*if \[\[ -f tests\/test_tasks\.py \]\]; then\n[ \t]*extra\+=\(tests\/test_tasks\.py\)\n[ \t]*fi/
      )
      expect(ruffRun.match(/extra\+=/g)).toHaveLength(1)
      expect(ruffRun.split('\n').filter((line) => /^[ \t]+uvx ruff@/.test(line))).toEqual([
        checkCommand,
        formatCommand,
      ])
      expect(ruffStep).not.toMatch(/continue-on-error:|working-directory:/)
      expect(errorSuppression(ruffStep)).toEqual([])
      expect(ruffRun).not.toMatch(/set \+e|\|\|\s*(?:true|:)(?:\s|$)/)
    })

    it('documents the pinned commands and uvx prerequisite under quality gates', () => {
      expect(qualitySection).toContain(`uvx ruff@${ruffVersion} check _tasks.py`)
      expect(qualitySection).toContain(`uvx ruff@${ruffVersion} format --check _tasks.py`)
      expect(qualitySection).toContain(
        'Append `tests/test_tasks.py` to both commands when that file exists.'
      )
      expect(qualitySection).toContain('The `validate-template` workflow installs `uv`')
      expect(qualitySection).toMatch(
        /`uv run ruff` cannot\s+resolve Ruff as a project dependency\./
      )
    })
  })

  describe('Tracked cw session files gate', () => {
    it('runs on pull requests targeting main', () => {
      const triggers = workflowTriggers(workflowText)
      expect(triggers).toMatch(/^ {2}pull_request:\n {4}branches: \[main\]$/m)
    })

    it('rejects tracked session files after checkout and before tool setup', () => {
      for (const job of [generatedJob, validateJob]) {
        const checkoutStep = '      - uses: actions/checkout@v7'
        const checkoutIndex = job.indexOf(checkoutStep)
        const trackedStepIndex = job.indexOf('      - name: Reject tracked cw session files')
        const toolSetupIndex = job.indexOf('      - uses: actions/setup-node@v7')
        const nextStepIndex = job.indexOf('\n      - ', trackedStepIndex + 1)
        const trackedStep =
          trackedStepIndex < 0
            ? ''
            : job.slice(trackedStepIndex, nextStepIndex < 0 ? undefined : nextStepIndex)

        expect(checkoutIndex).toBeGreaterThanOrEqual(0)
        expect(trackedStepIndex).toBeGreaterThan(checkoutIndex)
        expect(job.slice(checkoutIndex + checkoutStep.length, trackedStepIndex)).toBe('\n')
        expect(toolSetupIndex).toBeGreaterThan(trackedStepIndex)
        expect(trackedStep).toMatch(/^[ \t]{6}- name: Reject tracked cw session files$/m)
        expect(trackedStep).toMatch(/^[ \t]+shell: bash[ \t]*$/m)
        expect(trackedStep).toMatch(/^[ \t]+set -e[ \t]*$/m)
        expect(trackedStep).toMatch(
          /^[ \t]+tracked=\$\(git ls-files --cached -- '\.claude\/cw-context\.json\*'\)[ \t]*$/m
        )
        const nonEmptyBranch = trackedStep.match(
          /^[ \t]+if \[ -n "\$tracked" \]; then\n([\s\S]*?)^[ \t]+fi[ \t]*$/m
        )
        expect(nonEmptyBranch).not.toBeNull()
        expect(nonEmptyBranch?.[1]).toContain('printf \'%s\\n\' "$tracked"')
        expect(nonEmptyBranch?.[1]).toContain('git rm --cached')
        expect(nonEmptyBranch?.[1]).toMatch(/^[ \t]+exit 1[ \t]*$/m)
        expect(trackedStep).not.toMatch(/^[ \t]+continue-on-error:/m)
      }
    })
  })

  describe('Generated project matrix and isolation', () => {
    it('runs the original three variants and the Ory variant independently', () => {
      for (const job of [generatedJob, validateJob]) {
        expect(job).toMatch(/^ {6}fail-fast: false$/m)
        for (const name of ['default', 'auth-enabled', 'eas-disabled', 'ory']) {
          expect(job).toMatch(new RegExp(`^          - name: ${name}$`, 'm'))
        }
      }
    })

    it('lets Copier derive only default project identity answers', () => {
      for (const job of [generatedJob, validateJob]) {
        const defaultRow = job.split('- name: default')[1]?.split('\n          - name:')[0] ?? ''
        expect(defaultRow).not.toBe('')
        expect(defaultRow).toContain('args: \'--data project_name="Test App"\'')
        expect(defaultRow).not.toContain('--data project_slug=')
        expect(defaultRow).not.toContain('--data bundle_id=')
        expect(defaultRow).toContain('expected_slug: test-app')
        expect(defaultRow).toContain('expected_bundle_id: com.example.testapp')
      }
      for (const job of [generatedJob, validateJob]) {
        expect(job).toContain('--data project_name="Auth App"')
        expect(job).toContain('--data project_slug=auth-app')
        expect(job).toContain('--data bundle_id=com.example.authapp')
        expect(job).toContain('--data auth_enabled=true --data auth_provider=mock')
        expect(job).toContain('--data project_name="No EAS App"')
        expect(job).toContain('--data project_slug=no-eas-app')
        expect(job).toContain('--data bundle_id=com.example.noeasapp')
        expect(job).toContain('--data enable_eas=false')
        expect(job).toContain('--data project_name="Ory App"')
        expect(job).toContain(
          '--data auth_enabled=true --data auth_provider=ory --data use_mocks=false'
        )
        expect(job).toContain('api_url: https://gateway.example.test')
        expect(job).toContain('ory_sdk_url: https://ory.example.test')
      }
    })

    it('verifies Ory Copier answers, generated environment, and production build environment', () => {
      const answersStep = generatedStep('Verify generated Copier answers')
      expect(answersStep).toContain('AUTH_PROVIDER: ${{ matrix.config.auth_provider }}')
      expect(answersStep).toContain('USE_MOCKS: ${{ matrix.config.use_mocks }}')
      expect(answersStep).toContain('EXPO_PUBLIC_AUTH_PROVIDER')
      // Generated projects get no placeholder URL, so the provider's
      // "environment variable is required" error stays visible.
      expect(answersStep).toContain('"EXPO_PUBLIC_ORY_SDK_URL": "",')
      expect(generatedStep('Verify generated project isolation')).toContain(
        "grep -Fx 'EXPO_PUBLIC_ORY_SDK_URL=' .env"
      )
      expect(readFileSync(join(projectRoot, 'scripts/templatize.sh'), 'utf-8')).not.toContain(
        'EXPO_PUBLIC_ORY_SDK_URL'
      )

      const iosBundleStep = validationStep('Export production iOS bundle')
      const androidBuildStep = validationStep('Build Android release APK')
      for (const buildStep of [iosBundleStep, androidBuildStep]) {
        expect(buildStep).toContain('EXPO_PUBLIC_AUTH_PROVIDER: ${{ matrix.config.auth_provider }}')
        expect(buildStep).toContain('EXPO_PUBLIC_API_URL: ${{ matrix.config.api_url }}')
        expect(buildStep).toContain('EXPO_PUBLIC_ORY_SDK_URL: ${{ matrix.config.ory_sdk_url }}')
      }
    })

    it('renders mock for enabled auth without an implemented provider', () => {
      const templatize = readFileSync(join(projectRoot, 'scripts/templatize.sh'), 'utf-8')
      expect(templatize).toContain(
        "EXPO_PUBLIC_AUTH_PROVIDER={{ 'ory' if auth_enabled and auth_provider == 'ory' else 'mock' }}"
      )
      const step = generatedStep('Verify enabled auth without a provider renders mock')
      expect(step).toContain('--data project_name="No Provider App"')
      expect(step).toContain('--data auth_enabled=true --data auth_provider=none')
      expect(step).toContain("grep -Fx 'EXPO_PUBLIC_AUTH_PROVIDER=mock'")
    })

    it('creates one fresh destination outside the checkout and uses strict Copier setup', () => {
      const destinationStep = generatedStep('Create clean destination')
      const copyStep = generatedStep(
        `Generate project (${workflowExpression('matrix.config.name')})`
      )
      expect(destinationStep).toContain('mktemp -d "$RUNNER_TEMP/mobile-template-')
      expect(destinationStep).toContain(`${workflowExpression('matrix.config.name')}.XXXXXX"`)
      expect(destinationStep).toContain("printf 'MOBILE_TEMPLATE_PROJECT=%s")
      expect(destinationStep).toContain('"$project" >> "$GITHUB_ENV"')
      expect(copyStep).toContain("TEMPLATE_VALIDATE_STRICT: '1'")
      expect(copyStep).toContain('set -euo pipefail')
      expect(copyStep).toContain(
        'copier copy "$TEMPLATE_REPO" "$MOBILE_TEMPLATE_PROJECT" --vcs-ref=HEAD --trust --defaults'
      )
      expect(copyStep).toContain(workflowExpression('matrix.config.args'))
      expect(copyStep).not.toMatch(/\|\||cp -r|rsync|\bcopier copy \.\s/)
      expect(generatedJob.match(/TEMPLATE_VALIDATE_STRICT/g)).toHaveLength(1)
      expect(generatedJob).not.toMatch(/^\s+run: npm install$/m)
      expect(validateJob).toContain('needs: generated')
      const productionCopyStep = validationStep(
        `Generate project for production boot (${workflowExpression('matrix.config.name')})`
      )
      expect(productionCopyStep).toContain("TEMPLATE_VALIDATE_STRICT: '1'")
      expect(productionCopyStep).toContain('set -euo pipefail')
      expect(productionCopyStep).toContain(
        'copier copy .templatized "$MOBILE_TEMPLATE_PROJECT" --trust --defaults'
      )
      expect(productionCopyStep).toContain(workflowExpression('matrix.config.args'))
      expect(productionCopyStep).not.toMatch(/\|\||cp -r|rsync|\bcopier copy \.\s/)
      expect(validateJob.match(/TEMPLATE_VALIDATE_STRICT/g)).toHaveLength(1)
    })

    it('keeps required production boot checks in their own job with a fresh project', () => {
      expect(validateJob).toMatch(/^ {4}needs: generated$/m)
      expect(validateJob).toContain(`if: ${workflowExpression('always()')}`)
      expect(validateJob).toContain(`name: validate (${workflowExpression('matrix.config.name')})`)
      const dependencyGate = validationStep('Require generated quality gates to pass')
      expect(dependencyGate).toContain(
        `if: ${workflowExpression("needs.generated.result != 'success'")}`
      )
      expect(dependencyGate).toContain('exit 1')
      const destinationStep = validationStep('Create clean production destination')
      const isolationStep = validationStep('Verify production project isolation')
      expect(destinationStep).toContain('mktemp -d "$RUNNER_TEMP/mobile-template-boot-')
      expect(destinationStep).toContain("printf 'MOBILE_TEMPLATE_PROJECT=%s")
      expect(destinationStep).toContain('"$project" >> "$GITHUB_ENV"')
      expect(isolationStep).toContain('cmp -s .env.example .env')
      expect(isolationStep).toContain(
        `grep -Fx 'EXPO_PUBLIC_AUTH_PROVIDER=${workflowExpression('matrix.config.auth_provider')}' .env`
      )
      expect(isolationStep).toContain('test -s package-lock.json')
      expect(isolationStep).toContain('remote_output="$(git -C "$MOBILE_TEMPLATE_PROJECT" remote)"')
      expect(isolationStep).toContain('if [ -n "$remote_output" ]; then')
      expect(remoteBranch(isolationStep)).toMatch(/^ +exit 1$/m)
    })

    it('checks installed local tools, Git root, commit and empty remotes', () => {
      const isolationStep = generatedStep('Verify generated project isolation')
      expect(isolationStep).toContain('cmp -s .env.example .env')
      expect(isolationStep).toContain('test -s package-lock.json')
      for (const binary of ['expo', 'biome', 'tsc', 'jest']) {
        expect(isolationStep).toContain(`test -x node_modules/.bin/${binary}`)
      }
      expect(isolationStep).toContain('git_root="$(git -C "$MOBILE_TEMPLATE_PROJECT"')
      expect(isolationStep).toContain('rev-parse --show-toplevel)"')
      expect(isolationStep).toContain('git -C "$MOBILE_TEMPLATE_PROJECT" rev-parse --verify HEAD')
      expect(isolationStep).toContain('remote_output="$(git -C "$MOBILE_TEMPLATE_PROJECT" remote)"')
      expect(isolationStep).toContain('if [ -n "$remote_output" ]; then')
      expect(remoteBranch(isolationStep)).toMatch(/^ +exit 1$/m)
    })

    it('checks rendered slugs and bundle ids and preserves the remote command', () => {
      const renderStep = generatedStep('Verify rendered slug and bundle id')
      const remoteStep = generatedStep('Verify remote Copier command')
      expect(renderStep).toContain('app.slug !== slug')
      expect(renderStep).toContain('app.ios.bundleIdentifier !== bundleId')
      expect(renderStep).toContain('app.android.package !== bundleId')
      expect(renderStep).toContain('MOBILE_TEMPLATE_PACKAGE_ID=%s')
      expect(remoteStep).toContain('"$MOBILE_TEMPLATE_PROJECT/README.md"')
      expect(remoteStep).toContain(remoteCopierCommand)
      expect(workflowText).toContain(remoteCopierCommand)
    })
  })

  describe('Generated quality and production gates', () => {
    it('runs generated and production steps in the planned order', () => {
      const matrixName = workflowExpression('matrix.config.name')
      const expectInOrder = (job: string, names: string[]): void => {
        const indexes = names.map((name) => job.indexOf(`      - name: ${name}\n`))
        for (const index of indexes) {
          expect(index).toBeGreaterThanOrEqual(0)
        }
        expect(indexes).toEqual([...indexes].sort((a, b) => a - b))
      }

      expectInOrder(generatedJob, [
        'Create clean destination',
        `Generate project (${matrixName})`,
        'Verify generated project isolation',
        'Check Expo dependency alignment',
        'Lint generated project',
        'Typecheck generated project',
        'Verify generated TypeScript scope',
        'Test generated project with coverage',
      ])
      expectInOrder(validateJob, [
        'Require generated quality gates to pass',
        'Create clean production destination',
        `Generate project for production boot (${matrixName})`,
        'Verify production project isolation',
        'Verify production package id',
        'Export production iOS bundle',
        'Install pinned Android image and require KVM',
        'Build Android release APK',
        'Boot Android release app and verify entry screen',
      ])
    })

    it('runs local Expo, Biome, TypeScript and Jest coverage gates without reinstalling', () => {
      expect(generatedStep('Check Expo dependency alignment')).toContain(
        './node_modules/.bin/expo install --check'
      )
      expect(generatedStep('Lint generated project')).toContain('npm run lint')
      expect(generatedStep('Typecheck generated project')).toContain('npm run typecheck')
      expect(generatedStep('Test generated project with coverage')).toContain(
        'npm test -- --coverage'
      )
      const scopeStep = generatedStep('Verify generated TypeScript scope')
      expect(scopeStep).toContain('./node_modules/.bin/tsc --listFilesOnly')
      expect(scopeStep).toContain('$MOBILE_TEMPLATE_PROJECT/app/index.tsx')
      expect(scopeStep).toContain('$MOBILE_TEMPLATE_PROJECT/src/config.ts')
      for (const name of [
        'Check Expo dependency alignment',
        'Lint generated project',
        'Typecheck generated project',
        'Test generated project with coverage',
      ]) {
        expect(generatedStep(name)).toContain('cd "$MOBILE_TEMPLATE_PROJECT" &&')
      }
      for (const name of [
        'Check Expo dependency alignment',
        'Lint generated project',
        'Typecheck generated project',
        'Verify generated TypeScript scope',
        'Test generated project with coverage',
      ]) {
        const step = generatedStep(name)
        expect(step).not.toBe('')
        expect(step).not.toMatch(/^\s+(?:- )?if:/m)
        expect(errorSuppression(step)).toEqual([])
        expect(step).not.toContain('set +e')
      }
      const conditionalSteps = generatedJob
        .split(/\n(?= {6}- )/)
        .slice(1)
        .filter((step) => /^ {6}(?:- | {2})if:/m.test(step))
        .map((step) => step.split('\n')[0])
      expect(conditionalSteps).toEqual([
        '      - name: Check Copier Python files with Ruff',
        '      - name: Verify enabled auth without a provider renders mock',
        '      - name: Verify previous-tag Copier update',
        '      - name: Verify EAS config present',
        '      - name: Verify EAS config absent',
        '      - name: Validate updated default project',
      ])
      const reinstallPattern = /\bnpm\s+(?:install|i|ci)\b|\bnpx\s+expo\s+install\b/
      // The update-test project is the only place a second install is legitimate.
      const reinstallingSteps = generatedJob
        .split(/\n(?= {6}- )/)
        .filter((step) => !step.startsWith('      - name: Validate updated default project'))
        .filter((step) => reinstallPattern.test(step))
      expect(reinstallingSteps).toEqual([])
      const productionReinstallingSteps = validateJob
        .split(/\n(?= {6}- )/)
        .filter((step) => reinstallPattern.test(step))
      expect(productionReinstallingSteps).toEqual([])
      expect(generatedJob).not.toMatch(/^\s+continue-on-error:/m)
      const allSteps = jobSteps(generatedJob)
      expect(allSteps).not.toEqual([])
      for (const step of allSteps) {
        expect(errorSuppression(step)).toEqual([])
        // Why: the update test captures grep's exit status, where 1 means no conflict markers.
        if (step.split('\n')[0] !== '      - name: Verify previous-tag Copier update') {
          expect(step).not.toContain('set +e')
        }
      }
    })

    it('exports a nonempty iOS production JavaScript bundle in every matrix row', () => {
      const exportStep = validationStep('Export production iOS bundle')
      expect(exportStep).toContain('./node_modules/.bin/expo export --platform ios')
      expect(exportStep).toContain("-name '*.js'")
      expect(exportStep).toContain('-size +0c')
      expect(exportStep).not.toMatch(/^\s+if:/m)
    })

    it('builds a signed Android release using generated Expo native files', () => {
      const androidSetupStart = validateJob.indexOf(
        '      - uses: android-actions/setup-android@v3'
      )
      const androidSetupEnd = validateJob.indexOf('\n      - ', androidSetupStart + 1)
      const androidSetupStep =
        androidSetupStart < 0
          ? ''
          : validateJob.slice(androidSetupStart, androidSetupEnd < 0 ? undefined : androidSetupEnd)
      const androidPackages =
        androidSetupStep.match(/^ {10}packages: (.+)$/m)?.[1].split(/\s+/) ?? []
      const sdkStep = validationStep('Install pinned Android image and require KVM')
      const buildStep = validationStep('Build Android release APK')
      expect(androidPackages).toContain('platform-tools')
      expect(androidPackages).not.toContain('tools')
      expect(sdkStep).toContain('test -c /dev/kvm')
      expect(sdkStep).toContain('99-kvm4all.rules')
      const triggerIndex = sdkStep.indexOf('udevadm trigger --name-match=kvm')
      const readCheckIndex = sdkStep.indexOf('test -r /dev/kvm')
      expect(triggerIndex).toBeGreaterThanOrEqual(0)
      expect(readCheckIndex).toBeGreaterThan(triggerIndex)
      const settleIndex = sdkStep.indexOf('sudo udevadm settle')
      expect(settleIndex).toBeGreaterThan(triggerIndex)
      expect(readCheckIndex).toBeGreaterThan(settleIndex)
      expect(sdkStep).toContain('ls -l /dev/kvm')
      expect(sdkStep.indexOf('ls -l /dev/kvm')).toBeLessThan(sdkStep.indexOf('test -c /dev/kvm'))
      expect(sdkStep).toContain('"$ANDROID_HOME/emulator/emulator" -accel-check')
      expect(sdkStep).not.toMatch(/^\s*emulator -accel-check$/m)
      expect(sdkStep).toContain('system-images;android-36;google_apis;x86_64')
      expect(buildStep).toContain('expo prebuild --platform android --no-install')
      expect(buildStep).toContain('assembleRelease')
      // Why: the Expo default of 512m Metaspace runs out in KSP and lintVital. The
      // Kotlin daemon inherits these arguments from the Gradle daemon.
      expect(buildStep).toMatch(
        /bash \.\/gradlew .*'-Dorg\.gradle\.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g' assembleRelease\)$/m
      )
      expect(buildStep).toContain('cd android && bash ./gradlew')
      expect(buildStep).not.toContain('bash android/gradlew')
      expect(buildStep).toContain('app-release.apk')
      expect(buildStep).toContain('apksigner')
    })

    it('creates the pinned Android AVD where the emulator can discover it', () => {
      const sdkStep = validationStep('Install pinned Android image and require KVM')
      const avdHomeIndex = sdkStep.indexOf('export ANDROID_AVD_HOME="$RUNNER_TEMP/android-avd"')
      const createDirectoryIndex = sdkStep.indexOf('mkdir -p "$ANDROID_AVD_HOME"')
      const persistEnvironmentIndex = sdkStep.indexOf(
        'printf \'ANDROID_AVD_HOME=%s\\n\' "$ANDROID_AVD_HOME" >> "$GITHUB_ENV"'
      )
      const createAvdIndex = sdkStep.indexOf(
        'avdmanager create avd --force --name mobile-template-api-36'
      )
      const configCheckIndex = sdkStep.indexOf(
        'test -s "$ANDROID_AVD_HOME/mobile-template-api-36.ini"'
      )
      const listCheckIndex = sdkStep.indexOf(
        '"$ANDROID_HOME/emulator/emulator" -list-avds | grep -Fx mobile-template-api-36'
      )

      expect(sdkStep).toContain('set -euo pipefail')
      expect(sdkStep).not.toMatch(/\|\|/)
      expect(avdHomeIndex).toBeGreaterThanOrEqual(0)
      expect(createDirectoryIndex).toBeGreaterThanOrEqual(0)
      expect(persistEnvironmentIndex).toBeGreaterThanOrEqual(0)
      expect(createAvdIndex).toBeGreaterThanOrEqual(0)
      expect(configCheckIndex).toBeGreaterThanOrEqual(0)
      expect(listCheckIndex).toBeGreaterThanOrEqual(0)
      expect(createDirectoryIndex).toBeGreaterThan(avdHomeIndex)
      expect(persistEnvironmentIndex).toBeGreaterThan(createDirectoryIndex)
      expect(createAvdIndex).toBeGreaterThan(persistEnvironmentIndex)
      expect(configCheckIndex).toBeGreaterThan(createAvdIndex)
      expect(listCheckIndex).toBeGreaterThan(configCheckIndex)
    })

    it('boots a clean emulator and bounds package-scoped entry-screen readiness', () => {
      const bootStep = validationStep('Boot Android release app and verify entry screen')
      expect(bootStep).toContain('-wipe-data')
      expect(bootStep).toContain('timeout 120s adb -s "$serial" wait-for-device')
      expect(bootStep).toContain('boot_deadline=$((SECONDS + 180))')
      expect(bootStep).toContain('app_deadline=$((SECONDS + 120))')
      expect(bootStep).toContain('adb -s "$serial" install "$apk"')
      expect(bootStep).toContain('shell monkey -p "$MOBILE_TEMPLATE_PACKAGE_ID" 1')
      expect(bootStep).toContain('node.attrib.get("package") == expected_package')
      expect(bootStep).toContain('expected_marker in (')
      expect(bootStep).toContain(
        `EXPECTED_SCREEN_MARKER: ${workflowExpression('matrix.config.expected_screen')}`
      )
      expect(validateJob.match(/^ {12}expected_screen: '[^']+'$/gm)).toHaveLength(4)
      expect(bootStep).toContain('FATAL EXCEPTION')
      expect(bootStep).toContain('Process: $MOBILE_TEMPLATE_PACKAGE_ID,')
      expect(bootStep).toContain('trap finish EXIT')
    })

    it('rejects error suppression and variant-specific bypass in production validation', () => {
      expect(validateJob).not.toMatch(/^\s+continue-on-error:/m)

      const bootStepName = 'Boot Android release app and verify entry screen'
      const bootStep = validationStep(bootStepName)
      const cleanup =
        bootStep.match(/^ {10}finish\(\) \{\n[\s\S]*?^ {10}\}\n {10}trap finish EXIT$/m)?.[0] ?? ''
      expect(cleanup).not.toBe('')
      // Cleanup must exit with the status it was entered with, never mask it.
      expect(cleanup).toMatch(/^ {10}finish\(\) \{\n {12}status=\$\?\n/)
      expect(cleanup).toMatch(/\n {12}exit "\$status"\n {10}\}\n/)
      expect(cleanup).not.toContain('exit 0')
      // Only the boot step's cleanup may disable errexit, to finish collecting diagnostics.
      const guardedSteps = [
        validationStep('Export production iOS bundle'),
        validationStep('Build Android release APK'),
        bootStep.replace(cleanup, cleanup.replace(/^ +set \+e$/m, '')),
      ]
      for (const step of guardedSteps) {
        expect(step).not.toBe('')
        expect(step).not.toMatch(/^\s+(?:- )?if:/m)
        expect(errorSuppression(step)).toEqual([])
        expect(step).not.toContain('set +e')
      }
      const allSteps = jobSteps(validateJob)
      expect(allSteps).not.toEqual([])
      for (const step of allSteps) {
        expect(errorSuppression(step)).toEqual([])
        expect(step.replace(cleanup, cleanup.replace(/^ +set \+e$/m, ''))).not.toContain('set +e')
      }

      expect(validateJob).toContain(`if: ${workflowExpression('always()')}`)
      const conditionalSteps = validateJob
        .split(/\n(?= {6}- )/)
        .slice(1)
        .filter((step) => /^ {6}(?:- | {2})if:/m.test(step))
        .map((step) => step.split('\n')[0])
      expect(conditionalSteps).toEqual(['      - name: Require generated quality gates to pass'])
    })
  })

  describe('Publication workflow policy', () => {
    const publishTriggers = workflowTriggers(publishWorkflowText)
    const publishJob = publishWorkflowText.split('\n  publish:\n')[1] ?? ''

    it('publishes from main pushes and retains manual dispatch', () => {
      expect(publishTriggers).toMatch(/^ {2}push:\n {4}branches: \[main\]$/m)
      expect(publishTriggers).toMatch(/^ {2}workflow_dispatch:[ \t]*$/m)
      expect(publishTriggers).not.toMatch(/^ {2}release:/m)
    })

    it('calls source CI and generation validation before publishing', () => {
      expect(workflowTriggers(ciWorkflowText)).toMatch(/^ {2}workflow_call:[ \t]*$/m)
      expect(publishWorkflowText).toContain(
        '  ci:\n    uses: ./.github/workflows/ci.yml\n    permissions:\n      contents: read'
      )
      expect(publishWorkflowText).toContain(
        '  validate:\n    uses: ./.github/workflows/validate-template.yml\n    permissions:\n      contents: read'
      )
      expect(publishJob).toMatch(/^ {4}needs: \[ci, validate\]$/m)
      expect(publishJob).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'$/m)
      expect(publishJob).toMatch(/^ {6}group: copier-publisher$/m)
      expect(publishJob).toContain(`ref: ${workflowExpression('github.sha')}`)
    })

    it('keeps write access and publisher identity local to the copier writer', () => {
      expect(publishJob).toMatch(/^ {6}contents: write$/m)
      expect(publishJob).toContain('working-directory: .templatized')
      expect(publishJob).toContain(`GH_TOKEN: ${workflowExpression('secrets.GITHUB_TOKEN')}`)
      expect(publishJob).toContain('git config user.name "github-actions[bot]"')
      expect(publishJob).toContain(
        'git config user.email "41898282+github-actions[bot]@users.noreply.github.com"'
      )
    })

    it('checks main freshness and updates only the copier branch', () => {
      expect(publishJob).toContain('git ls-remote origin refs/heads/main')
      expect(publishJob).toContain('[ "$main_tip" != "$GITHUB_SHA" ]')
      expect(publishJob).toContain('git push --force origin HEAD:refs/heads/copier')
      expect(publishJob).not.toMatch(/git tag|refs\/tags|release\.tag_name/)
    })

    it('documents the literal remote Copier command', () => {
      expect(readmeText).toContain(remoteCopierCommand)
      expect(workflowText).toContain(remoteCopierCommand)
      expect(generatedStep('Verify remote Copier command')).toContain(
        '"$MOBILE_TEMPLATE_PROJECT/README.md"'
      )
    })
  })

  describe('Validation workflow triggers', () => {
    it('keeps PRs targeting main, weekly checks and reusable calls without a main push matrix', () => {
      const triggers = workflowTriggers(workflowText)
      expect(triggers).toMatch(/^ {2}pull_request:\n {4}branches: \[main\]$/m)
      expect(triggers).not.toMatch(/^ {2}push:/m)
      expect(triggers).toMatch(/^ {2}workflow_call:[ \t]*$/m)
      expect(triggers).toMatch(/^ {2}schedule:/m)
    })
  })
})
