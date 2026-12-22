import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('validate-template.yml workflow policy', () => {
  const projectRoot = join(__dirname, '../..')
  const workflowPath = join(projectRoot, '.github/workflows/validate-template.yml')
  const workflowText = readFileSync(workflowPath, 'utf-8')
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

  describe('Copier Python Ruff gate', () => {
    const ruffVersion = '0.14.10'
    const uvInstallIndex = workflowText.indexOf('      - run: pip install copier pyyaml uv')
    const ruffStepIndex = workflowText.indexOf('      - name: Check Copier Python files with Ruff')
    const nextStepIndex = workflowText.indexOf('\n      - ', ruffStepIndex + 1)
    const ruffStep = workflowText.slice(ruffStepIndex, nextStepIndex)
    const ruffRun = ruffStep.slice(ruffStep.indexOf('        run: |\n'))
    const templatizeIndex = workflowText.indexOf('      - name: Templatize')
    const qualitySection = claudeText.slice(claudeText.indexOf('## Zero Violations Policy'))

    it('runs on the default matrix leg after uv install and before Templatize', () => {
      expect(uvInstallIndex).toBeGreaterThanOrEqual(0)
      expect(ruffStepIndex).toBeGreaterThan(uvInstallIndex)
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
      expect(publishJob).toContain('ref: ${{ github.sha }}')
    })

    it('keeps write access and publisher identity local to the copier writer', () => {
      expect(publishJob).toMatch(/^ {6}contents: write$/m)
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
      expect(triggers).not.toMatch(/^ {2}push:/m)
      expect(triggers).toMatch(/^ {2}pull_request:\n {4}branches: \[main\]$/m)
      expect(triggers).toMatch(/^ {2}workflow_call:[ \t]*$/m)
      expect(triggers).toMatch(/^ {2}schedule:/m)
    })
  })
})
