// Test-only route that scripts/test-ory-session.mjs stages as
// app/ory-session-test.tsx in a disposable generated project. It is opened as
// <scheme>:///ory-session-test?step=<step>&run=<id> and reports exactly one
// `ORY_GATE_PHASE:<phase> run=<id>` line per run. Markers never carry secrets.
import { Configuration, FrontendApi } from '@ory/client-fetch'
import { useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { Text, View } from 'react-native'

import { ApiError, fetchApi, getAuthToken } from '@/api/client'
import { createOrySdkFetch, createTrustedNativeFetch } from '@/api/nativeTransport'
import { useAuth } from '@/auth'

type Auth = ReturnType<typeof useAuth>

// Module state: a lost session replaces this route while its step still runs.
let latestAuth: Auth | null = null
const startedRuns = new Set<string>()
// The token of the session about to be signed out. Test memory only: it is never
// stored, rendered or logged, and is dropped once it has been checked.
let heldToken: string | null = null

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

async function runHoldToken(): Promise<string> {
  if (!hasExpectedIdentity()) return 'identity_mismatch'
  heldToken = await getAuthToken()
  return heldToken ? 'token_held' : 'unexpected_state'
}

async function whoamiRejects(token: string): Promise<boolean> {
  const sdkUrl = (process.env.EXPO_PUBLIC_ORY_SDK_URL ?? '').replace(/\/+$/, '')
  const client = new FrontendApi(
    new Configuration({ basePath: sdkUrl, fetchApi: createOrySdkFetch(sdkUrl) })
  )
  try {
    await client.toSession({ xSessionToken: token })
    return false
  } catch (error) {
    return (error as { response?: { status?: number } }).response?.status === 401
  }
}

// fetchApi only sends the live session's token, so the revoked one goes through
// the same trusted transport directly.
async function gatewayRejects(token: string, path: string): Promise<boolean> {
  const transport = createTrustedNativeFetch(process.env.EXPO_PUBLIC_API_URL)
  const response = await transport.fetch(transport.requestUrl(path), {
    headers: { authorization: `Bearer ${token}` },
  })
  return response.status === 401
}

async function runOldToken(protectedPath: string): Promise<string> {
  const token = heldToken
  heldToken = null
  if (!token || !(await signedOutWith(null, false))) return 'unexpected_state'
  if (!(await whoamiRejects(token))) return 'request_failed'
  return (await gatewayRejects(token, protectedPath)) ? 'old_token_rejected' : 'request_failed'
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
    case 'signed_out':
      return (await signedOutWith(null, false)) ? 'signed_out' : 'unexpected_state'
    case 'logout_unconfirmed': {
      const message = 'Signed out on this device. Your session may still be active on the server.'
      return (await signedOutWith(message, false)) ? 'logout_unconfirmed' : 'unexpected_state'
    }
    case 'signed_in':
      return hasExpectedIdentity() ? 'signed_in' : 'identity_mismatch'
    case 'hold_token':
      return runHoldToken()
    case 'old_token':
      return runOldToken(protectedPath)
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
