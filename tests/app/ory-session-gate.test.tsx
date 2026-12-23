// Exercises the native gate entry. Excluded from generated projects together with
// tests/native/ory-session.tsx (see EXCLUDE_PATTERNS in scripts/templatize.sh).
const mockOry = { toSession: jest.fn() }
const mockParams: { step?: string; run?: string } = {}
const mockNativeFetch = jest.fn()

jest.mock('@ory/client-fetch', () => ({
  Configuration: jest.fn((params: unknown) => ({ params })),
  ResponseError: class MockResponseError extends Error {},
  FrontendApi: jest.fn(() => mockOry),
}))
jest.mock('expo-router', () => ({ useLocalSearchParams: () => mockParams }))
jest.mock('expo/fetch', () => ({ fetch: (...args: unknown[]) => mockNativeFetch(...args) }))
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}))

import { render, screen, waitFor } from '@testing-library/react-native'
import { AuthProvider } from '@/auth'
import { resetOryAuth } from '@/auth/providers/ory'
import OrySessionGateScreen from '../native/ory-session'

const SecureStore = jest.requireMock('expo-secure-store') as {
  getItemAsync: jest.Mock
  deleteItemAsync: jest.Mock
}

const SESSION = { id: 'session-1', active: true, identity: { id: 'identity-1', traits: {} } }

beforeEach(() => {
  jest.clearAllMocks()
  resetOryAuth()
  process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'ory'
  process.env.EXPO_PUBLIC_ORY_SDK_URL = 'https://ory.example.test'
  process.env.EXPO_PUBLIC_API_URL = 'https://gateway.example.test'
})

afterEach(() => {
  resetOryAuth()
  delete process.env.EXPO_PUBLIC_AUTH_PROVIDER
  delete process.env.EXPO_PUBLIC_ORY_SDK_URL
  delete process.env.EXPO_PUBLIC_API_URL
  delete process.env.EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID
  delete process.env.EXPO_PUBLIC_ORY_GATE_PROTECTED_PATH
  delete process.env.EXPO_PUBLIC_ORY_GATE_DENIED_PATH
})

const UNAUTHORIZED = { ok: false, status: 401, statusText: 'Unauthorized' }
const FORBIDDEN = { ok: false, status: 403, statusText: 'Forbidden' }
const OK = { ok: true, status: 200, json: () => Promise.resolve({}) }

function responseError(status: number): Error {
  return Object.assign(new Error('Response returned an error code'), { response: { status } })
}

let runCount = 0

async function openStep(step: string): Promise<jest.SpyInstance> {
  runCount += 1
  mockParams.step = step
  mockParams.run = `run-${runCount}`
  const log = jest.spyOn(console, 'log').mockImplementation(() => {})
  await render(
    <AuthProvider>
      <OrySessionGateScreen />
    </AuthProvider>
  )
  return log
}

async function expectMarker(log: jest.SpyInstance, phase: string): Promise<void> {
  await waitFor(() => expect(screen.getByText(`ORY_GATE_PHASE:${phase}`)).toBeTruthy())
  expect(log.mock.calls).toEqual([[`ORY_GATE_PHASE:${phase} run=run-${runCount}`]])
}

function signedIn(): void {
  process.env.EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID = 'identity-1'
  SecureStore.getItemAsync.mockResolvedValue('ory_st_redacted')
  mockOry.toSession.mockResolvedValue(SESSION)
}

describe('Ory native gate entry', () => {
  beforeEach(() => {
    process.env.EXPO_PUBLIC_ORY_GATE_PROTECTED_PATH = '/protected'
    process.env.EXPO_PUBLIC_ORY_GATE_DENIED_PATH = '/denied'
    SecureStore.getItemAsync.mockResolvedValue(null)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('reports the protected call, service denial and follow-up protected call', async () => {
    signedIn()
    mockNativeFetch
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce(FORBIDDEN)
      .mockResolvedValueOnce(OK)

    const log = await openStep('session')

    await expectMarker(log, 'authorized_after_denial')
    expect(mockNativeFetch).toHaveBeenCalledTimes(3)
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('reports an ended session after a rejected protected request', async () => {
    signedIn()
    mockOry.toSession.mockResolvedValueOnce(SESSION).mockRejectedValueOnce(responseError(401))
    SecureStore.deleteItemAsync.mockImplementation(async () => {
      SecureStore.getItemAsync.mockResolvedValue(null)
    })
    mockNativeFetch.mockResolvedValue(UNAUTHORIZED)

    const log = await openStep('rejected')

    await expectMarker(log, 'session_ended')
  })

  it('reports a failure when the protected request still succeeds', async () => {
    signedIn()
    mockNativeFetch.mockResolvedValue(OK)

    const log = await openStep('rejected')

    await expectMarker(log, 'request_failed')
  })

  it('reports a restore blocked by an outage with the token retained', async () => {
    SecureStore.getItemAsync.mockResolvedValue('ory_st_redacted')
    mockOry.toSession.mockRejectedValue(
      Object.assign(new Error('network canary'), { name: 'FetchError' })
    )

    const log = await openStep('restore_blocked')

    await expectMarker(log, 'restore_blocked')
  })

  it('reports a mismatch when the disabled step finds no disabled message', async () => {
    const log = await openStep('disabled')

    await expectMarker(log, 'unexpected_state')
  })

  it('reports another identity', async () => {
    signedIn()
    process.env.EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID = 'identity-2'

    const log = await openStep('session')

    await expectMarker(log, 'identity_mismatch')
  })
})
