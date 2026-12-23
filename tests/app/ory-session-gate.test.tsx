// Exercises the native gate entry. Excluded from generated projects together with
// tests/native/ory-session.tsx (see EXCLUDE_PATTERNS in scripts/templatize.sh).
const mockOry = { toSession: jest.fn() }
const mockNativeFetch = jest.fn()

jest.mock('@ory/client-fetch', () => ({
  Configuration: jest.fn((params: unknown) => ({ params })),
  ResponseError: class MockResponseError extends Error {},
  FrontendApi: jest.fn(() => mockOry),
}))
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

describe('Ory native gate entry', () => {
  it('checks the expected identity, protected call, service denial, and follow-up protected call', async () => {
    process.env.EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID = 'identity-1'
    process.env.EXPO_PUBLIC_ORY_GATE_PROTECTED_PATH = '/protected'
    process.env.EXPO_PUBLIC_ORY_GATE_DENIED_PATH = '/denied'
    SecureStore.getItemAsync.mockResolvedValue('ory_st_redacted')
    mockOry.toSession.mockResolvedValue(SESSION)
    mockNativeFetch
      .mockResolvedValueOnce({ ok: true, status: 200, json: jest.fn().mockResolvedValue({}) })
      .mockResolvedValueOnce({ ok: false, status: 403, statusText: 'Forbidden', json: jest.fn() })
      .mockResolvedValueOnce({ ok: true, status: 200, json: jest.fn().mockResolvedValue({}) })
    await render(
      <AuthProvider>
        <OrySessionGateScreen />
      </AuthProvider>
    )

    await waitFor(() => {
      expect(screen.getByText('ORY_GATE_PHASE:authorized_after_denial')).toBeTruthy()
    })
    expect(mockNativeFetch).toHaveBeenCalledTimes(3)
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })
})
