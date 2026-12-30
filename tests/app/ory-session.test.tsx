import type { ReactNode } from 'react'

const mockOry = {
  toSession: jest.fn(),
  createNativeLoginFlow: jest.fn(),
  updateLoginFlow: jest.fn(),
  performNativeLogout: jest.fn(),
}
const mockNativeFetch = jest.fn()

jest.mock('@/config', () => ({ USE_MOCKS: false }))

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
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import { Alert } from 'react-native'
import { fetchApi } from '@/api/client'
import { usersApi } from '@/api/users'
import { AuthProvider } from '@/auth'
import { resetOryAuth } from '@/auth/providers/ory'
import { AuthSessionObserver, queryClient } from '../../app/_layout'
import LoginScreen from '../../app/(auth)/login'
import SettingsScreen from '../../app/(tabs)/settings'
import { deferred } from '../helpers/deferred'

const SecureStore = jest.requireMock('expo-secure-store') as {
  getItemAsync: jest.Mock
  setItemAsync: jest.Mock
  deleteItemAsync: jest.Mock
}
const { router } = jest.requireMock('expo-router') as { router: { replace: jest.Mock } }
const ORIGINAL_FETCH = global.fetch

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
const SELF_DISABLE_MESSAGE =
  'Cannot disable account while you are the only enabled owner of an enabled organization. Assign another enabled owner or disable that organization first.'

type AlertButton = { text?: string; style?: string; onPress?: () => void }

function responseError(status: number, body?: unknown): Error {
  return Object.assign(new Error('Response returned an error code'), {
    name: 'ResponseError',
    response: { status, json: jest.fn().mockResolvedValue(body) },
  })
}

function nativeResponse(status: number, ok: boolean, statusText: string) {
  return { ok, status, statusText, json: jest.fn() } as unknown as Response
}

async function flushMutationNotifications(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

async function startDisable(): Promise<{ completion: Promise<void> }> {
  await fireEvent.press(screen.getByText('Disable my account'))
  const calls = (Alert.alert as jest.Mock).mock.calls as Array<[string, string?, AlertButton[]?]>
  const buttons = calls[calls.length - 1]?.[2] ?? []
  expect(calls[calls.length - 1]).toEqual([
    'Disable your account?',
    'You will be signed out. You cannot undo this.',
    expect.any(Array),
  ])
  const disable = buttons.find((button) => button.text === 'Disable')
  if (!disable?.onPress) throw new Error('Disable confirmation button is missing')
  let completion: Promise<void> | undefined
  await act(async () => {
    const result = (disable.onPress as () => void | Promise<void>)()
    if (result && typeof result.then === 'function') completion = result
    await flushMutationNotifications()
  })
  if (!completion) throw new Error('Disable confirmation did not return its mutation promise')
  return { completion }
}

async function confirmDisable(): Promise<void> {
  const { completion } = await startDisable()
  await act(async () => {
    await completion
    await flushMutationNotifications()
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
  const defaults = queryClient.getDefaultOptions()
  queryClient.setDefaultOptions({
    ...defaults,
    mutations: { ...defaults.mutations, gcTime: 0 },
  })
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
  jest.spyOn(Alert, 'alert').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  jest.restoreAllMocks()
  resetOryAuth()
  queryClient.clear()
  delete process.env.EXPO_PUBLIC_AUTH_PROVIDER
  delete process.env.EXPO_PUBLIC_ORY_SDK_URL
  delete process.env.EXPO_PUBLIC_API_URL
  global.fetch = ORIGINAL_FETCH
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

    await rerender(authSurface('login'))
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

    await rerender(authSurface('login'))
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

  // The root observer handles Sign Out for every provider.
  it('clears and replaces the route once on mock-provider Sign Out', async () => {
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'mock'
    SecureStore.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(
        key === 'mock_auth_user' ? JSON.stringify({ id: '1', email: 'dev@example.com' }) : null
      )
    )
    await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('dev@example.com')).toBeTruthy())

    await fireEvent.press(screen.getByText('Sign Out'))

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(auth)/login'))
    expect(router.replace).toHaveBeenCalledTimes(1)
    expect(clearQueryClient).toHaveBeenCalledTimes(1)
  })

  it('signs out after a confirmed 204 without reading a response body', async () => {
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    const response = nativeResponse(204, true, 'No Content')
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockResolvedValue(undefined)
    mockNativeFetch.mockResolvedValue(response)
    queryClient.setQueryData(['private'], { value: 'cached' })
    await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())

    await confirmDisable()

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(auth)/login'))
    expect(mockNativeFetch).toHaveBeenCalledTimes(1)
    expect(mockNativeFetch.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' })
    expect(String(mockNativeFetch.mock.calls[0]?.[0])).toContain('/users/me/disable')
    expect(response.json).not.toHaveBeenCalled()
    expect(mockOry.performNativeLogout).toHaveBeenCalledTimes(1)
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1)
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('auth_token')
    expect(clearQueryClient).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryData(['private'])).toBeUndefined()
    expect(router.replace).toHaveBeenCalledTimes(1)
  })

  it('shows the fixed owner explanation on Ory 409 and keeps the session', async () => {
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    const response = nativeResponse(409, false, 'Conflict')
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockNativeFetch.mockResolvedValue(response)
    queryClient.setQueryData(['private'], { value: 'cached' })
    await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())

    await confirmDisable()

    await waitFor(() => {
      expect(Alert.alert).toHaveBeenLastCalledWith(
        'Unable to disable your account',
        SELF_DISABLE_MESSAGE
      )
    })
    expect(response.json).not.toHaveBeenCalled()
    expect(mockNativeFetch).toHaveBeenCalledTimes(1)
    expect(mockOry.toSession).toHaveBeenCalledTimes(1)
    expect(mockOry.performNativeLogout).not.toHaveBeenCalled()
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(['private'])).toEqual({ value: 'cached' })
    expect(clearQueryClient).not.toHaveBeenCalled()
    expect(router.replace).not.toHaveBeenCalled()
    expect(screen.getByText('ada@example.com')).toBeTruthy()
  })

  it('shows safe uncertain-outcome guidance after a transport failure without retrying', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockNativeFetch.mockRejectedValue(new TypeError('raw transport detail'))
    await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())

    await confirmDisable()

    await waitFor(() => {
      expect(Alert.alert).toHaveBeenLastCalledWith(
        'Unable to disable your account',
        "We couldn't confirm whether your account was disabled. Check your account status or contact your administrator before trying again."
      )
    })
    expect(mockNativeFetch).toHaveBeenCalledTimes(1)
    expect(JSON.stringify((Alert.alert as jest.Mock).mock.calls)).not.toContain(
      'raw transport detail'
    )
    expect(mockOry.performNativeLogout).not.toHaveBeenCalled()
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('preserves a same-session confirmation through successful revalidation', async () => {
    const disableResponse = deferred<Response>()
    const revalidationFailure = nativeResponse(401, false, 'Unauthorized')
    mockNativeFetch
      .mockImplementationOnce(() => disableResponse.promise)
      .mockResolvedValueOnce(revalidationFailure)
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockResolvedValue(undefined)
    await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())

    const { completion } = await startDisable()
    await waitFor(() => expect(mockNativeFetch).toHaveBeenCalledTimes(1))
    await act(async () => {
      await expect(fetchApi('/private')).rejects.toMatchObject({ status: 401 })
    })
    expect(mockOry.toSession).toHaveBeenCalledTimes(2)
    expect(router.replace).not.toHaveBeenCalled()

    await act(async () => {
      disableResponse.resolve(nativeResponse(204, true, 'No Content'))
      await disableResponse.promise
      await completion
      await flushMutationNotifications()
    })
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(auth)/login'))
    expect(mockOry.performNativeLogout).toHaveBeenCalledTimes(1)
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('auth_token')
    expect(router.replace).toHaveBeenCalledTimes(1)
  })

  it('ignores a late disable response after Ory replaces the initiating session', async () => {
    const disableResponse = deferred<Response>()
    const disableSettled = deferred<void>()
    const sessionLossResponse = nativeResponse(401, false, 'Unauthorized')
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    const secureStorage = new Map<string, string>([['auth_token', STORED_TOKEN]])
    mockNativeFetch
      .mockImplementationOnce(() => disableResponse.promise)
      .mockResolvedValueOnce(sessionLossResponse)
    SecureStore.getItemAsync.mockImplementation(
      async (key: string) => secureStorage.get(key) ?? null
    )
    SecureStore.setItemAsync.mockImplementation(async (key: string, value: string) => {
      secureStorage.set(key, value)
    })
    SecureStore.deleteItemAsync.mockImplementation(async (key: string) => {
      secureStorage.delete(key)
    })
    mockOry.toSession.mockResolvedValueOnce(SESSION).mockRejectedValueOnce(responseError(401))
    const { rerender } = await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())

    const disable = usersApi.disableMe
    jest.spyOn(usersApi, 'disableMe').mockImplementation(async () => {
      try {
        await disable()
      } finally {
        disableSettled.resolve()
      }
    })
    const { completion } = await startDisable()
    await waitFor(() => expect(mockNativeFetch).toHaveBeenCalledTimes(1))

    await act(async () => {
      await expect(fetchApi('/private')).rejects.toMatchObject({ status: 401 })
    })
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(auth)/login'))
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1)
    expect(mockOry.performNativeLogout).not.toHaveBeenCalled()

    await rerender(authSurface('login'))
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-new' })
    mockOry.updateLoginFlow.mockResolvedValue({
      session: SESSION,
      session_token: 'ory_st_replacement',
    })
    await fireEvent.changeText(screen.getByPlaceholderText('Email'), 'ada@example.com')
    await fireEvent.changeText(screen.getByPlaceholderText('Password'), 'new-password')
    await fireEvent.press(screen.getByText('Sign In'))
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/(tabs)'))
    await rerender(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('ada@example.com')).toBeTruthy())
    expect(secureStorage.get('auth_token')).toBe('ory_st_replacement')
    queryClient.setQueryData(['private'], { value: 'fresh cache' })
    const deleteCount = SecureStore.deleteItemAsync.mock.calls.length
    const redirectCount = router.replace.mock.calls.length
    const clearCount = clearQueryClient.mock.calls.length

    await act(async () => {
      disableResponse.resolve(nativeResponse(204, true, 'No Content'))
      await disableResponse.promise
      await disableSettled.promise
      await completion
      await flushMutationNotifications()
    })

    expect(mockOry.performNativeLogout).not.toHaveBeenCalled()
    expect(secureStorage.get('auth_token')).toBe('ory_st_replacement')
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(deleteCount)
    expect(router.replace).toHaveBeenCalledTimes(redirectCount)
    expect(clearQueryClient).toHaveBeenCalledTimes(clearCount)
    expect(queryClient.getQueryData(['private'])).toEqual({ value: 'fresh cache' })
    expect(mockNativeFetch).toHaveBeenCalledTimes(2)
    expect(screen.getByText('ada@example.com')).toBeTruthy()
  })

  it('shows non-Ory 409 details verbatim and leaves mock auth intact', async () => {
    const detail = 'This test organization needs another enabled owner.'
    const json = jest.fn().mockResolvedValue({ detail })
    const globalFetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      json,
    })
    global.fetch = globalFetch as typeof fetch
    process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'mock'
    SecureStore.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(
        key === 'mock_auth_user'
          ? JSON.stringify({ id: '1', email: 'dev@example.com' })
          : key === 'mock_auth_token'
            ? 'mock-dev-token'
            : null
      )
    )
    queryClient.setQueryData(['private'], { value: 'cached' })
    await render(authSurface('settings'))
    await waitFor(() => expect(screen.getByText('dev@example.com')).toBeTruthy())

    await confirmDisable()

    await waitFor(() => {
      expect(Alert.alert).toHaveBeenLastCalledWith('Unable to disable your account', detail)
    })
    expect(globalFetch).toHaveBeenCalledTimes(1)
    expect(json).toHaveBeenCalledTimes(1)
    expect(mockNativeFetch).not.toHaveBeenCalled()
    expect(screen.getByText('dev@example.com')).toBeTruthy()
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(['private'])).toEqual({ value: 'cached' })
    expect(router.replace).not.toHaveBeenCalled()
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
