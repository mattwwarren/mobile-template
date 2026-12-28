import type { ReactNode } from 'react'

const mockOry = {
  toSession: jest.fn(),
  createNativeLoginFlow: jest.fn(),
  updateLoginFlow: jest.fn(),
  performNativeLogout: jest.fn(),
}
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
jest.mock('expo-router', () => ({
  router: { replace: jest.fn(), canDismiss: jest.fn(() => false), dismissAll: jest.fn() },
}))
jest.mock('@/realtime', () => ({
  SocketProvider: ({ children }: { children: ReactNode }) => children,
}))

import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import { fetchApi } from '@/api/client'
import { AuthProvider } from '@/auth'
import { resetOryAuth } from '@/auth/providers/ory'
import { AuthSessionObserver, queryClient } from '../../app/_layout'
import LoginScreen from '../../app/(auth)/login'
import SettingsScreen from '../../app/(tabs)/settings'

const SecureStore = jest.requireMock('expo-secure-store') as {
  getItemAsync: jest.Mock
  setItemAsync: jest.Mock
  deleteItemAsync: jest.Mock
}
const { router } = jest.requireMock('expo-router') as { router: { replace: jest.Mock } }

const SESSION = {
  id: 'session-1',
  active: true,
  identity: {
    id: 'identity-1',
    traits: { email: 'ada@example.com', name: { first: 'Ada', last: 'Lovelace' } },
  },
}
const STORED_TOKEN = 'ory_st_redacted'
const SDK_URL = 'https://ory.example.test'

function responseError(status: number, body?: unknown): Error {
  return Object.assign(new Error('Response returned an error code'), {
    name: 'ResponseError',
    response: { status, json: jest.fn().mockResolvedValue(body) },
  })
}

function loginSurface() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <AuthSessionObserver />
        <LoginScreen />
      </AuthProvider>
    </QueryClientProvider>
  )
}

function authSurface(route: 'settings' | 'login') {
  const child: ReactNode = route === 'settings' ? <SettingsScreen /> : <LoginScreen />
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <AuthSessionObserver />
        {child}
      </AuthProvider>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  resetOryAuth()
  queryClient.clear()
  process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'ory'
  process.env.EXPO_PUBLIC_ORY_SDK_URL = SDK_URL
  process.env.EXPO_PUBLIC_API_URL = 'https://gateway.example.test'
  SecureStore.getItemAsync.mockResolvedValue(null)
  SecureStore.setItemAsync.mockResolvedValue(undefined)
  SecureStore.deleteItemAsync.mockResolvedValue(undefined)
  mockOry.toSession.mockReset()
  mockOry.createNativeLoginFlow.mockReset()
  mockOry.updateLoginFlow.mockReset()
  mockOry.performNativeLogout.mockReset()
  mockNativeFetch.mockReset()
})

afterEach(() => {
  jest.restoreAllMocks()
  resetOryAuth()
  queryClient.clear()
  delete process.env.EXPO_PUBLIC_AUTH_PROVIDER
  delete process.env.EXPO_PUBLIC_ORY_SDK_URL
  delete process.env.EXPO_PUBLIC_API_URL
})

// The first render of the real routes takes over Jest's 5 s default on a busy host.
jest.setTimeout(30_000)

describe('Ory session feedback in app routes', () => {
  it('shows the observed disabled-account response as fixed text on the login screen', async () => {
    const disabledResponse = {
      error: {
        code: 401,
        status: 'Unauthorized',
        reason: 'This account was disabled.',
        details: { identity_id: 'identity-redacted' },
        message: 'identity is disabled',
      },
    }
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockRejectedValue(responseError(401, disabledResponse))
    const { getByPlaceholderText } = await render(loginSurface())

    await fireEvent.changeText(getByPlaceholderText('Email'), 'ada@example.com')
    await fireEvent.changeText(getByPlaceholderText('Password'), 'password-canary')
    await fireEvent.press(screen.getByText('Sign In'))

    await waitFor(() => {
      expect(screen.getByText('Your account is disabled. Contact your administrator.')).toBeTruthy()
    })
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
  })

  it('shows a transient restore warning on login and keeps the stored token', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(
      Object.assign(new Error('network canary'), { name: 'FetchError' })
    )
    await render(loginSurface())

    await waitFor(() => {
      expect(
        screen.getByText('Unable to verify your session right now. Please try again.')
      ).toBeTruthy()
    })
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('clears query cache and shows session-loss feedback after the root transition', async () => {
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {})
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValueOnce(SESSION).mockRejectedValueOnce(responseError(401))
    mockNativeFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: jest.fn(),
    })
    queryClient.setQueryData(['private'], { value: 'cached' })
    const { rerender } = await render(authSurface('settings'))

    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())
    await act(async () => {
      await expect(fetchApi('/private')).rejects.toMatchObject({ status: 401 })
    })

    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith('/(auth)/login')
      expect(queryClient.getQueryData(['private'])).toBeUndefined()
    })
    expect(router.replace).toHaveBeenCalledTimes(1)
    expect(clearQueryClient).toHaveBeenCalledTimes(1)
    expect(consoleError).not.toHaveBeenCalled()
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('auth_token')

    rerender(authSurface('login'))
    await waitFor(() => {
      expect(screen.getByText('Your session has ended. Please sign in again.')).toBeTruthy()
    })
    expect(screen.getAllByText('Your session has ended. Please sign in again.')).toHaveLength(1)
  })

  it('keeps logout warnings through Settings unmount and clears them on the next submit', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {})
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockRejectedValue(responseError(500))
    const { rerender } = await render(authSurface('settings'))

    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())
    await fireEvent.press(screen.getByText('Sign Out'))
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(auth)/login'))
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('auth_token')

    rerender(authSurface('login'))
    await waitFor(() => {
      expect(
        screen.getByText(
          'Signed out on this device. Your session may still be active on the server.'
        )
      ).toBeTruthy()
    })

    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-2' })
    mockOry.updateLoginFlow.mockRejectedValue(responseError(400, { id: 'flow-redacted' }))
    await fireEvent.changeText(screen.getByPlaceholderText('Email'), 'ada@example.com')
    await fireEvent.changeText(screen.getByPlaceholderText('Password'), 'wrong-password')
    await fireEvent.press(screen.getByText('Sign In'))

    await waitFor(() => expect(screen.getByText('Invalid email or password')).toBeTruthy())
    expect(
      screen.queryByText(
        'Signed out on this device. Your session may still be active on the server.'
      )
    ).toBeNull()
    consoleError.mockRestore()
  })

  // Every restore, session-loss and logout message mentions one of these.
  const SESSION_FEEDBACK = /session|sign-out|signed out/i

  async function signOutFromSettings() {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    const rendered = await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())
    await fireEvent.press(screen.getByText('Sign Out'))
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(auth)/login'))
    return rendered
  }

  it('replaces the route and clears the cache once on Ory Sign Out', async () => {
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    mockOry.performNativeLogout.mockResolvedValue(undefined)

    await signOutFromSettings()
    await act(async () => {})

    expect(router.replace).toHaveBeenCalledTimes(1)
    expect(clearQueryClient).toHaveBeenCalledTimes(1)
  })

  // No root observer: Settings owns the redirect for every other provider.
  it('replaces the route from Settings on mock-provider Sign Out', async () => {
    process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'mock'
    await render(
      <AuthProvider>
        <SettingsScreen />
      </AuthProvider>
    )

    await fireEvent.press(screen.getByText('Sign Out'))

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'))
    expect(router.replace).toHaveBeenCalledTimes(1)
  })

  it('shows no warning on login after a successful logout', async () => {
    mockOry.performNativeLogout.mockResolvedValue(undefined)
    const { rerender } = await signOutFromSettings()

    await rerender(authSurface('login'))

    expect(screen.getByText('Sign In')).toBeTruthy()
    expect(screen.queryByText(SESSION_FEEDBACK)).toBeNull()
  })

  it('shows no warning on login after a silent cold restore', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(responseError(401))

    await render(loginSurface())

    await waitFor(() => expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('auth_token'))
    await act(async () => {})
    expect(screen.getByText('Sign In')).toBeTruthy()
    expect(screen.queryByText(SESSION_FEEDBACK)).toBeNull()
  })

  it('clears a retained warning after a successful login', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    mockOry.performNativeLogout.mockRejectedValue(responseError(500))
    const { rerender } = await signOutFromSettings()
    await rerender(authSurface('login'))
    await waitFor(() => expect(screen.getByText(SESSION_FEEDBACK)).toBeTruthy())

    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-3' })
    mockOry.updateLoginFlow.mockResolvedValue({ session: SESSION, session_token: 'ory_st_new' })
    await fireEvent.changeText(screen.getByPlaceholderText('Email'), 'ada@example.com')
    await fireEvent.changeText(screen.getByPlaceholderText('Password'), 'correct horse')
    await fireEvent.press(screen.getByText('Sign In'))

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(tabs)'))
    expect(screen.queryByText(SESSION_FEEDBACK)).toBeNull()
  })

  it.each([
    ['a denial', () => responseError(403)],
    ['an outage', () => Object.assign(new Error('network canary'), { name: 'FetchError' })],
  ])('keeps the authenticated session on %s', async (_name, failure) => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValueOnce(SESSION).mockRejectedValueOnce(failure())
    mockNativeFetch.mockResolvedValue({ ok: false, status: 401, statusText: 'Unauthorized' })
    await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())

    await act(async () => {
      await expect(fetchApi('/private')).rejects.toMatchObject({ status: 401 })
    })

    expect(mockOry.toSession).toHaveBeenCalledTimes(2)
    expect(screen.getByText('ada@example.com')).toBeTruthy()
    expect(router.replace).not.toHaveBeenCalled()
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })
})
