import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('validate-template.yml workflow policy', () => {
  const projectRoot = join(__dirname, '../..')
  const workflowPath = join(projectRoot, '.github/workflows/validate-template.yml')
  const workflowText = readFileSync(workflowPath, 'utf-8')
  const templatizeText = readFileSync(join(projectRoot, 'scripts/templatize.sh'), 'utf-8')
  const copierText = readFileSync(join(projectRoot, 'copier.yaml'), 'utf-8')
  const tasksText = readFileSync(join(projectRoot, '_tasks.py'), 'utf-8')
  const publishWorkflowText = readFileSync(
    join(projectRoot, '.github/workflows/publish-template.yml'),
    'utf-8'
  )
  const ciWorkflowText = readFileSync(join(projectRoot, '.github/workflows/ci.yml'), 'utf-8')
  const readmeText = readFileSync(join(projectRoot, 'README.md'), 'utf-8')
  const remoteCopierCommand =
    'copier copy gh:mattwwarren/mobile-template --vcs-ref copier ./my-mobile-app --trust'

  const workflowTriggers = (text: string): string => {
    const match = text.match(/^on:\n([\s\S]*?)(?=^jobs:)/m)
    return match?.[1] ?? ''
  }

  describe('Scheduled drift check', () => {
    it('has a schedule: trigger block', () => {
      expect(workflowText).toMatch(/schedule:/)
    })

    it('the schedule: block has a cron: entry', () => {
      const scheduleMatch = workflowText.match(/schedule:\s*\n((?:\s+.*\n)+)/)
      expect(scheduleMatch).not.toBeNull()
      expect(scheduleMatch?.[1]).toMatch(/cron:\s*['"].+['"]/)
    })
  })

  describe('Expo dependency drift gate', () => {
    it('runs `expo install --check` in at least one step', () => {
      expect(workflowText).toMatch(/run:\s*.*expo install --check/)
    })
  })

  describe('Generated package lock', () => {
    it('renders the tracked lock through templatize and Copier', () => {
      expect(templatizeText).toContain('package-lock.json.jinja')
      expect(templatizeText).toContain('npm install --package-lock-only --offline')
      expect(templatizeText).toContain('project_slug')
      expect(templatizeText).not.toMatch(/"package-lock\.json"/)
      expect(copierText).not.toMatch(/^[ \t]*- "package-lock\.json"[ \t]*$/m)
    })

    it('skips post-copy installation only during validation generation', () => {
      const generationStep = workflowText.match(
        /      - name: Generate project[\s\S]*?(?=      - name: Verify generated Copier answers)/
      )?.[0]

      expect(generationStep).toContain("MOBILE_TEMPLATE_SKIP_INSTALL: '1'")
      expect(workflowText.match(/MOBILE_TEMPLATE_SKIP_INSTALL/g)).toHaveLength(1)
      expect(tasksText).toContain('os.environ.get("MOBILE_TEMPLATE_SKIP_INSTALL") == "1"')
      expect(tasksText).toContain('Skipping npm install because MOBILE_TEMPLATE_SKIP_INSTALL=1')
    })

    it('compares each generated lock before an unconditional npm ci and downstream checks', () => {
      const lockCheckIndex = workflowText.indexOf('      - name: Verify generated package lock')
      const installIndex = workflowText.indexOf('      - name: Install dependencies')
      const expoCheckIndex = workflowText.indexOf('      - name: Check Expo dependency alignment')
      const lintIndex = workflowText.indexOf('      - name: Lint')
      const typecheckIndex = workflowText.indexOf('      - name: Typecheck')
      const testIndex = workflowText.indexOf('      - name: Test')
      const installStep = workflowText.slice(installIndex, expoCheckIndex)

      expect(workflowText).toContain('name: default')
      expect(workflowText).toContain('name: auth-enabled')
      expect(workflowText).toContain('name: eas-disabled')
      expect(lockCheckIndex).toBeGreaterThan(workflowText.indexOf('      - name: Generate project'))
      expect(installIndex).toBeGreaterThan(lockCheckIndex)
      expect(expoCheckIndex).toBeGreaterThan(installIndex)
      expect(lintIndex).toBeGreaterThan(expoCheckIndex)
      expect(typecheckIndex).toBeGreaterThan(lintIndex)
      expect(testIndex).toBeGreaterThan(typecheckIndex)
      expect(installStep).toMatch(/^[ \t]+run: npm ci$/m)
      expect(installStep).not.toMatch(/continue-on-error:|^[ \t]+if:/m)
      expect(workflowText).not.toMatch(/^[ \t]+run: npm install$/m)
      const lockCheck = workflowText.slice(lockCheckIndex, installIndex)
      expect(lockCheck).toContain('assert.deepStrictEqual')
      expect(lockCheck).toContain('node_modules/${easUpdatesPackage}')
      expect(lockCheck).toContain('resolved')
      expect(lockCheck).toContain('integrity')
    })
  })

  describe('Tracked cw session files gate', () => {
    it('runs on pull requests targeting main', () => {
      expect(workflowText).toMatch(/^[ \t]{2}pull_request:\n[ \t]{4}branches: \[main\]$/m)
    })

    it('rejects tracked session files after checkout and before tool setup', () => {
      const checkoutStep = '      - uses: actions/checkout@v7'
      const checkoutIndex = workflowText.indexOf(checkoutStep)
      const trackedStepIndex = workflowText.indexOf('      - name: Reject tracked cw session files')
      const toolSetupIndex = workflowText.indexOf('      - uses: actions/setup-node@v7')
      const nextStepIndex = workflowText.indexOf('\n      - ', trackedStepIndex + 1)
      const trackedStep =
        trackedStepIndex < 0
          ? ''
          : workflowText.slice(trackedStepIndex, nextStepIndex < 0 ? undefined : nextStepIndex)

      expect(checkoutIndex).toBeGreaterThanOrEqual(0)
      expect(trackedStepIndex).toBeGreaterThan(checkoutIndex)
      expect(workflowText.slice(checkoutIndex + checkoutStep.length, trackedStepIndex)).toBe('\n')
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
    })
  })

  describe('Publication workflow policy', () => {
    const publishTriggers = workflowTriggers(publishWorkflowText)
    const publishJob = publishWorkflowText.split('\n  publish:\n')[1] ?? ''

    it('publishes from main pushes and retains manual dispatch', () => {
      expect(publishTriggers).toMatch(/^  push:\n    branches: \[main\]$/m)
      expect(publishTriggers).toMatch(/^  workflow_dispatch:[ \t]*$/m)
      expect(publishTriggers).not.toMatch(/^  release:/m)
    })

    it('calls source CI and generation validation before publishing', () => {
      expect(workflowTriggers(ciWorkflowText)).toMatch(/^  workflow_call:[ \t]*$/m)
      expect(publishWorkflowText).toContain(
        '  ci:\n    uses: ./.github/workflows/ci.yml\n    permissions:\n      contents: read'
      )
      expect(publishWorkflowText).toContain(
        '  validate:\n    uses: ./.github/workflows/validate-template.yml\n    permissions:\n      contents: read'
      )
      expect(publishJob).toMatch(/^    needs: \[ci, validate\]$/m)
      expect(publishJob).toMatch(/^    if: github\.ref == 'refs\/heads\/main'$/m)
      expect(publishJob).toMatch(/^      group: copier-publisher$/m)
      expect(publishJob).toContain('ref: ${{ github.sha }}')
    })

    it('keeps write access and publisher identity local to the copier writer', () => {
      expect(publishJob).toMatch(/^      contents: write$/m)
      expect(publishJob).toContain('working-directory: .templatized')
      expect(publishJob).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}')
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
      expect(workflowText).toContain('/tmp/test-project/README.md')
    })
  })

  describe('Validation workflow triggers', () => {
    it('keeps PR and weekly checks callable without a second main push matrix', () => {
      const triggers = workflowTriggers(workflowText)
      expect(triggers).not.toMatch(/^  push:/m)
      expect(triggers).toMatch(/^  pull_request:\n    branches: \[main\]$/m)
      expect(triggers).toMatch(/^  workflow_call:[ \t]*$/m)
      expect(triggers).toMatch(/^  schedule:/m)
    })
  })
})
