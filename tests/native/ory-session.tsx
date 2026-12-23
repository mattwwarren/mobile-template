// Test-only route that scripts/test-ory-session.mjs stages as
// app/ory-session-test.tsx in a disposable generated project. It is opened as
// <scheme>:///ory-session-test?step=<step>&run=<id> and reports exactly one
// `ORY_GATE_PHASE:<phase> run=<id>` line per run. Markers never carry secrets.
import { useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { Text, View } from 'react-native'

import { ApiError, fetchApi, getAuthToken } from '@/api/client'
import { useAuth } from '@/auth'

type Auth = ReturnType<typeof useAuth>

// Module state: a lost session replaces this route while its step still runs.
let latestAuth: Auth | null = null
const startedRuns = new Set<string>()

async function settledSignedOut(): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (latestAuth && !latestAuth.isAuthenticated) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

async function signedOutWith(message: string | null, tokenKept: boolean): Promise<boolean> {
  if (!latestAuth || latestAuth.isAuthenticated) return false
  if ((latestAuth.error?.message ?? null) !== message) return false
  return ((await getAuthToken()) !== null) === tokenKept
}

function hasExpectedIdentity(): boolean {
  const expected = process.env.EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID
  return Boolean(expected) && latestAuth?.user?.id === expected
}

async function rejection(path: string): Promise<ApiError | null> {
  try {
    await fetchApi<unknown>(path)
    return null
  } catch (error) {
    if (error instanceof ApiError) return error
    throw error
  }
}

async function runSession(protectedPath: string, deniedPath: string): Promise<string> {
  if (!hasExpectedIdentity()) return 'identity_mismatch'
  if (latestAuth?.error) return 'unexpected_state'
  if (await rejection(protectedPath)) return 'request_failed'
  const denied = await rejection(deniedPath)
  if (denied?.status !== 403) return 'request_failed'
  if (denied.message !== 'You do not have permission to perform this action.') {
    return 'request_failed'
  }
  if (await rejection(protectedPath)) return 'request_failed'
  return 'authorized_after_denial'
}

// Repeatable protected request for a session the fixture expired or revoked.
async function runRejected(protectedPath: string): Promise<string> {
  if (!hasExpectedIdentity()) return 'identity_mismatch'
  const rejected = await rejection(protectedPath)
  if (rejected?.status !== 401 || rejected.message !== 'Authentication was rejected.') {
    return 'request_failed'
  }
  if (!(await settledSignedOut())) return 'unexpected_state'
  const ended = await signedOutWith('Your session has ended. Please sign in again.', false)
  return ended ? 'session_ended' : 'unexpected_state'
}

async function runStep(step: string): Promise<string> {
  const protectedPath = process.env.EXPO_PUBLIC_ORY_GATE_PROTECTED_PATH
  const deniedPath = process.env.EXPO_PUBLIC_ORY_GATE_DENIED_PATH
  if (!protectedPath || !deniedPath) return 'unexpected_state'

  switch (step) {
    case 'disabled': {
      const message = 'Your account is disabled. Contact your administrator.'
      return (await signedOutWith(message, false)) ? 'disabled_rejected' : 'unexpected_state'
    }
    case 'restore_blocked': {
      const message = 'Unable to verify your session right now. Please try again.'
      return (await signedOutWith(message, true)) ? 'restore_blocked' : 'unexpected_state'
    }
    case 'session':
      return runSession(protectedPath, deniedPath)
    case 'rejected':
      return runRejected(protectedPath)
    default:
      return 'unknown_step'
  }
}

export default function OrySessionGateScreen() {
  const auth = useAuth()
  const { step, run } = useLocalSearchParams<{ step?: string; run?: string }>()
  const [phase, setPhase] = useState('waiting')

  useEffect(() => {
    latestAuth = auth
    if (auth.isLoading || !step || !run || startedRuns.has(run)) return
    startedRuns.add(run)

    void runStep(step)
      .catch(() => 'request_failed')
      .then((result) => {
        console.log(`ORY_GATE_PHASE:${result} run=${run}`)
        setPhase(result)
      })
  }, [auth, step, run])

  return (
    <View accessibilityLabel="Ory integration phase">
      <Text testID="ory-gate-phase">ORY_GATE_PHASE:{phase}</Text>
    </View>
  )
}
