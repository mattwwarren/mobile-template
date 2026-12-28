// Exercises the native gate entry. Excluded from generated projects together with
// tests/native/ory-session.tsx (see EXCLUDE_PATTERNS in scripts/templatize.sh).
const mockOry = {
  toSession: jest.fn(),
  createNativeLoginFlow: jest.fn(),
  updateLoginFlow: jest.fn(),
  performNativeLogout: jest.fn(),
}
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

import { act, render, screen, waitFor } from '@testing-library/react-native'
import { AuthProvider } from '@/auth'
import { createOryProvider, resetOryAuth } from '@/auth/providers/ory'
import fixture from '../integration/fixtures/kratos-native.json'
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
    let rejectRestore: ((error: Error) => void) | undefined
    mockOry.toSession.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRestore = reject
        })
    )

    const log = await openStep('restore_blocked')
    await waitFor(() => expect(mockOry.toSession).toHaveBeenCalledTimes(1))
    expect(log).not.toHaveBeenCalled()

    const reject = rejectRestore
    if (!reject) throw new Error('cold restore did not start')
    await act(async () => {
      reject(Object.assign(new Error('network canary'), { name: 'FetchError' }))
    })

    await expectMarker(log, 'restore_blocked')
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('reports a mismatch when the disabled step finds no disabled message', async () => {
    const log = await openStep('disabled')

    await expectMarker(log, 'unexpected_state')
  })

  it('reports a disabled login rejected by Kratos', async () => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    const { status, body } = fixture.captures.password_submit_disabled_identity
    mockOry.updateLoginFlow.mockRejectedValue(
      Object.assign(new Error('Response returned an error code'), {
        name: 'ResponseError',
        response: { status, json: () => Promise.resolve(body) },
      })
    )
    const provider = createOryProvider()
    await act(async () => {
      await expect(
        provider.login({ email: 'ada@example.com', password: 'password-canary' })
      ).rejects.toThrow()
    })

    const log = await openStep('disabled')

    await expectMarker(log, 'disabled_rejected')
  })

  it('reports another identity', async () => {
    signedIn()
    process.env.EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID = 'identity-2'

    const log = await openStep('session')

    await expectMarker(log, 'identity_mismatch')
  })

  it('reports a clean signed-out state after a relaunch', async () => {
    const log = await openStep('signed_out')

    await expectMarker(log, 'signed_out')
  })

  it('reports the signed-in identity', async () => {
    signedIn()

    const log = await openStep('signed_in')

    await expectMarker(log, 'signed_in')
  })

  it('reports an unconfirmed logout warning', async () => {
    signedIn()
    jest.spyOn(console, 'error').mockImplementation(() => {})
    mockOry.performNativeLogout.mockRejectedValue(responseError(500))
    const provider = createOryProvider()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      SecureStore.deleteItemAsync.mockImplementation(async () => {
        SecureStore.getItemAsync.mockResolvedValue(null)
      })
      await provider.logout()
    })

    const log = await openStep('logout_unconfirmed')

    await expectMarker(log, 'logout_unconfirmed')
  })

  it.each([
    ['both reject it', 401, 401, 'old_token_rejected'],
    ['whoami still accepts it', 200, 401, 'request_failed'],
    ['the gateway still accepts it', 401, 200, 'request_failed'],
  ])('checks the signed-out token where %s', async (_name, whoami, gateway, phase) => {
    signedIn()
    mockOry.performNativeLogout.mockResolvedValue(undefined)
    const held = await openStep('hold_token')
    await expectMarker(held, 'token_held')
    held.mockRestore()

    SecureStore.deleteItemAsync.mockImplementation(async () => {
      SecureStore.getItemAsync.mockResolvedValue(null)
    })
    await act(async () => {
      await createOryProvider().logout()
    })
    if (whoami === 401) mockOry.toSession.mockRejectedValue(responseError(401))
    mockNativeFetch.mockResolvedValue(gateway === 401 ? UNAUTHORIZED : OK)

    const log = await openStep('old_token')

    await expectMarker(log, phase)
    if (phase === 'old_token_rejected') {
      expect(mockOry.toSession).toHaveBeenLastCalledWith({ xSessionToken: 'ory_st_redacted' })
      const [, init] = mockNativeFetch.mock.calls.at(-1) as [string, RequestInit]
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer ory_st_redacted')
    }
  })
})
