import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('validate-template.yml workflow policy', () => {
  const projectRoot = join(__dirname, '../..')
  const workflowPath = join(projectRoot, '.github/workflows/validate-template.yml')
  const workflowText = readFileSync(workflowPath, 'utf-8')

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
})
