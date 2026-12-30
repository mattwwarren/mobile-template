import type { ReactNode } from 'react'

const mockStorage = new Map<string, string>()
const mockFetch = jest.fn()
const mockNativeFetch = jest.fn()
jest.mock('@/config', () => ({ USE_MOCKS: true }))
jest.mock('expo/fetch', () => ({ fetch: (...args: unknown[]) => mockNativeFetch(...args) }))
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}))
jest.mock('expo-router', () => ({
  router: {
    replace: jest.fn(),
    canDismiss: jest.fn(() => false),
    dismissAll: jest.fn(),
  },
}))
jest.mock('@/realtime', () => ({
  SocketProvider: ({ children }: { children: ReactNode }) => children,
}))

import { QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react-native'
import { Alert, Pressable, Text, View } from 'react-native'

import { usersApi } from '@/api/users'
import { AuthProvider, useAuth } from '@/auth'
import { mockUsersApi, resetMockApi, setMockDisableMeOwnerConflict } from '@/mocks/mock-api'
import { AuthSessionObserver, queryClient } from '../../app/_layout'
import SettingsScreen from '../../app/(tabs)/settings'
import { deferred } from '../helpers/deferred'

const mockSecureStore = jest.requireMock('expo-secure-store') as {
  getItemAsync: jest.Mock
  setItemAsync: jest.Mock
  deleteItemAsync: jest.Mock
}
const { router: mockRouter } = jest.requireMock('expo-router') as {
  router: { replace: jest.Mock; canDismiss: jest.Mock; dismissAll: jest.Mock }
}
const ORIGINAL_FETCH = global.fetch
const LOGOUT_CLEANUP_WARNING =
  'Signed out on this device, but saved mock credentials could not be removed.'

type AlertButton = { text?: string; style?: string; onPress?: () => void }

let renderedIsSessionCurrent: () => boolean = () => false

function AuthInspector() {
  const auth = useAuth()
  renderedIsSessionCurrent = auth.isSessionCurrent

  return (
    <View>
      <Text testID="auth-user">{auth.user?.email ?? 'signed out'}</Text>
      <Text testID="auth-error">{auth.error?.message ?? ''}</Text>
      <Text testID="auth-loading-state">{String(auth.isLoading)}</Text>
      <Text testID="session-current">{String(auth.isSessionCurrent())}</Text>
      <Pressable
        testID="consumer-login"
        onPress={() => void auth.login({ email: 'dev@example.com' })}
      >
        <Text>Consumer Sign In</Text>
      </Pressable>
      <Pressable testID="consumer-logout" onPress={() => void auth.logout()}>
        <Text>Consumer Sign Out</Text>
      </Pressable>
    </View>
  )
}

function TestApp({ route }: { route: 'settings' | 'login' }) {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <AuthSessionObserver />
        <AuthInspector />
        {route === 'settings' ? <SettingsScreen /> : <Text>Login route</Text>}
      </AuthProvider>
    </QueryClientProvider>
  )
}

function latestAlertButtons(): AlertButton[] {
  const calls = (Alert.alert as jest.Mock).mock.calls as Array<[string, string?, AlertButton[]?]>
  return calls[calls.length - 1]?.[2] ?? []
}

async function openDisableConfirmation(): Promise<AlertButton[]> {
  await fireEvent.press(screen.getByText('Disable my account'))
  expect(Alert.alert).toHaveBeenCalledWith(
    'Disable your account?',
    'You will be signed out. You cannot undo this.',
    expect.any(Array)
  )
  return latestAlertButtons()
}

async function flushMutationNotifications(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

async function startDisable(): Promise<{ completion: Promise<void> }> {
  const button = latestAlertButtons().find((candidate) => candidate.text === 'Disable')
  if (!button?.onPress) throw new Error('Disable confirmation button is missing')
  let completion: Promise<void> | undefined
  await act(async () => {
    const result = (button.onPress as () => void | Promise<void>)()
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

async function signIn(): Promise<void> {
  await fireEvent.press(screen.getByTestId('consumer-login'))
  await waitFor(() =>
    expect(screen.getByTestId('auth-user').props.children).toBe('dev@example.com')
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.restoreAllMocks()
  resetMockApi()
  mockStorage.clear()
  mockSecureStore.getItemAsync.mockImplementation(
    async (key: string) => mockStorage.get(key) ?? null
  )
  mockSecureStore.setItemAsync.mockImplementation(async (key: string, value: string) => {
    mockStorage.set(key, value)
  })
  mockSecureStore.deleteItemAsync.mockImplementation(async (key: string) => {
    mockStorage.delete(key)
  })
  mockRouter.replace.mockReset()
  mockRouter.canDismiss.mockReturnValue(false)
  mockRouter.dismissAll.mockReset()
  queryClient.clear()
  const defaults = queryClient.getDefaultOptions()
  queryClient.setDefaultOptions({
    ...defaults,
    mutations: { ...defaults.mutations, gcTime: 0 },
  })
  process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'mock'
  global.fetch = mockFetch as typeof fetch
  mockFetch.mockResolvedValue({ ok: true, status: 204 })
  mockNativeFetch.mockResolvedValue({ ok: true, status: 204 })
  jest.spyOn(Alert, 'alert').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  jest.restoreAllMocks()
  resetMockApi()
  queryClient.clear()
  delete process.env.EXPO_PUBLIC_AUTH_PROVIDER
  global.fetch = ORIGINAL_FETCH
})

jest.setTimeout(30_000)

describe('mock self-disable API', () => {
  it('succeeds by default, returns the deterministic owner conflict, and resets to success', async () => {
    await expect(usersApi.disableMe()).resolves.toBeUndefined()

    setMockDisableMeOwnerConflict(true)
    await expect(usersApi.disableMe()).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      statusText: 'Conflict',
      message:
        'Cannot disable account while you are the only enabled owner of an enabled organization. Assign another enabled owner or disable that organization first.',
    })

    resetMockApi()
    await expect(usersApi.disableMe()).resolves.toBeUndefined()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockNativeFetch).not.toHaveBeenCalled()
  })
})

describe('Disable my account in Settings', () => {
  it('starts signed out, signs in through the live provider, and cancels without a request', async () => {
    const disable = jest.spyOn(mockUsersApi, 'disableMe')
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    expect(screen.queryByText('Disable my account')).toBeNull()

    await signIn()
    expect(screen.getByText('Disable my account')).toBeTruthy()
    expect(screen.getByText('true')).toBeTruthy()

    const buttons = await openDisableConfirmation()
    expect(buttons).toEqual([
      expect.objectContaining({ text: 'Cancel', style: 'cancel' }),
      expect.objectContaining({ text: 'Disable', style: 'destructive' }),
    ])
    const cancel = buttons.find((button) => button.text === 'Cancel')
    await act(async () => cancel?.onPress?.())

    expect(disable).not.toHaveBeenCalled()
    expect(mockStorage.get('mock_auth_user')).toContain('dev@example.com')
    expect(mockStorage.get('mock_auth_token')).toBe('mock-dev-token')
  })

  it('disables only after confirmation, clears private state, and signs out once', async () => {
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    const disable = jest.spyOn(mockUsersApi, 'disableMe')
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()
    queryClient.setQueryData(['private'], { value: 'cached' })

    await openDisableConfirmation()
    expect(disable).not.toHaveBeenCalled()
    await confirmDisable()

    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    expect(disable).toHaveBeenCalledTimes(1)
    expect(mockStorage.has('mock_auth_user')).toBe(false)
    expect(mockStorage.has('mock_auth_token')).toBe(false)
    expect(queryClient.getQueryData(['private'])).toBeUndefined()
    expect(clearQueryClient).toHaveBeenCalledTimes(1)
    expect(mockRouter.replace).toHaveBeenCalledWith('/(auth)/login')
    expect(mockRouter.replace).toHaveBeenCalledTimes(1)
  })

  it('keeps the session, storage, cache, and route on the owner conflict', async () => {
    const disable = jest.spyOn(mockUsersApi, 'disableMe')
    setMockDisableMeOwnerConflict(true)
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()
    queryClient.setQueryData(['private'], { value: 'cached' })

    await openDisableConfirmation()
    await confirmDisable()

    const message =
      'Cannot disable account while you are the only enabled owner of an enabled organization. Assign another enabled owner or disable that organization first.'
    await waitFor(() => {
      expect(Alert.alert).toHaveBeenLastCalledWith('Unable to disable your account', message)
    })
    expect(disable).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('auth-user').props.children).toBe('dev@example.com')
    expect(mockStorage.get('mock_auth_user')).toContain('dev@example.com')
    expect(mockStorage.get('mock_auth_token')).toBe('mock-dev-token')
    expect(queryClient.getQueryData(['private'])).toEqual({ value: 'cached' })
    expect(mockRouter.replace).not.toHaveBeenCalled()
    expect(screen.getByText('Disable my account')).toBeTruthy()
  })

  it('uses safe recovery guidance and does not retry an uncertain request', async () => {
    const disable = jest
      .spyOn(mockUsersApi, 'disableMe')
      .mockRejectedValue(new Error('raw network detail'))
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()

    await openDisableConfirmation()
    await confirmDisable()

    await waitFor(() => {
      expect(Alert.alert).toHaveBeenLastCalledWith(
        'Unable to disable your account',
        "We couldn't confirm whether your account was disabled. Check your account status or contact your administrator before trying again."
      )
    })
    expect(disable).toHaveBeenCalledTimes(1)
    expect(JSON.stringify((Alert.alert as jest.Mock).mock.calls)).not.toContain(
      'raw network detail'
    )
    expect(screen.getByTestId('auth-user').props.children).toBe('dev@example.com')
    expect(mockRouter.replace).not.toHaveBeenCalled()
  })

  it('disables confirmation and Sign Out while the request is pending', async () => {
    const request = deferred<void>()
    const disable = jest.spyOn(mockUsersApi, 'disableMe').mockReturnValue(request.promise)
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()

    await openDisableConfirmation()
    const { completion } = await startDisable()
    await waitFor(() => expect(disable).toHaveBeenCalledTimes(1))
    await waitFor(() => {
      expect(screen.getByText('Sign Out').parent?.props.accessibilityState?.disabled).toBe(true)
    })

    expect(screen.queryByText('Disable my account')).toBeNull()
    expect(screen.getByText('Sign Out').parent?.props.accessibilityState?.disabled).toBe(true)
    await fireEvent.press(screen.getByText('Sign Out'))
    expect(disable).toHaveBeenCalledTimes(1)
    expect(mockSecureStore.deleteItemAsync).not.toHaveBeenCalled()

    await act(async () => {
      request.resolve()
      await request.promise
      await completion
      await flushMutationNotifications()
    })
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
  })

  it('attempts both credential deletions and retains a fixed cleanup warning after failure', async () => {
    const { rerender } = await render(<TestApp route="settings" />)
    mockSecureStore.deleteItemAsync.mockImplementation(async (key: string) => {
      if (key === 'mock_auth_user') throw new Error('storage canary')
      mockStorage.delete(key)
    })
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()

    await openDisableConfirmation()
    await confirmDisable()

    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    expect(mockSecureStore.deleteItemAsync).toHaveBeenCalledWith('mock_auth_user')
    expect(mockSecureStore.deleteItemAsync).toHaveBeenCalledWith('mock_auth_token')
    expect(screen.getByTestId('auth-error').props.children).toBe(LOGOUT_CLEANUP_WARNING)
    expect(mockRouter.replace).toHaveBeenCalledTimes(1)

    await rerender(<TestApp route="login" />)
    expect(screen.getByTestId('auth-error').props.children).toBe(LOGOUT_CLEANUP_WARNING)
  })

  it('finishes logout after Settings unmounts while the initiating session remains current', async () => {
    const request = deferred<void>()
    jest.spyOn(mockUsersApi, 'disableMe').mockReturnValue(request.promise)
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    const { rerender } = await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()
    queryClient.setQueryData(['private'], { value: 'cached' })

    await openDisableConfirmation()
    const { completion } = await startDisable()
    await rerender(<TestApp route="login" />)
    expect(screen.getByText('Login route')).toBeTruthy()

    await act(async () => {
      request.resolve()
      await request.promise
      await completion
      await flushMutationNotifications()
    })
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())

    expect(mockStorage.has('mock_auth_user')).toBe(false)
    expect(mockStorage.has('mock_auth_token')).toBe(false)
    expect(queryClient.getQueryData(['private'])).toBeUndefined()
    expect(clearQueryClient).toHaveBeenCalledTimes(1)
    expect(mockRouter.replace).toHaveBeenCalledTimes(1)
  })

  it('ignores a late response after a replacement mock session signs in', async () => {
    const request = deferred<void>()
    jest.spyOn(mockUsersApi, 'disableMe').mockReturnValue(request.promise)
    const clearQueryClient = jest.spyOn(queryClient, 'clear')
    const { rerender } = await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()

    await openDisableConfirmation()
    const { completion } = await startDisable()
    await rerender(<TestApp route="login" />)

    await fireEvent.press(screen.getByTestId('consumer-logout'))
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await fireEvent.press(screen.getByTestId('consumer-login'))
    await waitFor(() =>
      expect(screen.getByTestId('auth-user').props.children).toBe('dev@example.com')
    )
    queryClient.setQueryData(['private'], { value: 'fresh cache' })

    const deleteCount = mockSecureStore.deleteItemAsync.mock.calls.length
    const redirectCount = mockRouter.replace.mock.calls.length
    const clearCount = clearQueryClient.mock.calls.length

    await act(async () => {
      request.resolve()
      await request.promise
      await completion
      await flushMutationNotifications()
    })

    expect(screen.getByTestId('auth-user').props.children).toBe('dev@example.com')
    expect(mockStorage.get('mock_auth_user')).toContain('dev@example.com')
    expect(mockStorage.get('mock_auth_token')).toBe('mock-dev-token')
    expect(queryClient.getQueryData(['private'])).toEqual({ value: 'fresh cache' })
    expect(mockSecureStore.deleteItemAsync).toHaveBeenCalledTimes(deleteCount)
    expect(mockRouter.replace).toHaveBeenCalledTimes(redirectCount)
    expect(clearQueryClient).toHaveBeenCalledTimes(clearCount)
  })

  it('never reports a session rendered during a pending second login as current', async () => {
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await signIn()
    const userWrite = deferred<void>()
    mockSecureStore.setItemAsync.mockImplementation(async (key: string, value: string) => {
      if (key === 'mock_auth_user') await userWrite.promise
      mockStorage.set(key, value)
    })

    await fireEvent.press(screen.getByTestId('consumer-login'))
    await waitFor(() =>
      expect(screen.getByTestId('auth-loading-state').props.children).toBe('true')
    )
    const pendingIsSessionCurrent = renderedIsSessionCurrent
    expect(screen.getByTestId('auth-user').props.children).toBe('dev@example.com')
    expect(pendingIsSessionCurrent()).toBe(false)

    await act(async () => {
      userWrite.resolve()
      await userWrite.promise
    })
    await waitFor(() =>
      expect(screen.getByTestId('auth-loading-state').props.children).toBe('false')
    )

    expect(pendingIsSessionCurrent()).toBe(false)
    expect(renderedIsSessionCurrent()).toBe(true)
  })

  it('reports the retained session as current after a failed second login', async () => {
    const { result } = await renderHook(() => useAuth(), { wrapper: AuthProvider })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await act(async () => result.current.login({ email: 'dev@example.com' }))
    mockSecureStore.setItemAsync.mockRejectedValue(new Error('storage canary'))

    await act(async () => {
      await expect(result.current.login({ email: 'other@example.com' })).rejects.toThrow(
        'Unable to save your mock session on this device. Please try again.'
      )
    })

    expect(result.current.user?.email).toBe('dev@example.com')
    expect(result.current.isSessionCurrent()).toBe(true)
  })

  it('signs out when a failed login overtakes a pending logout', async () => {
    const { result } = await renderHook(() => useAuth(), { wrapper: AuthProvider })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await act(async () => result.current.login({ email: 'dev@example.com' }))
    mockSecureStore.setItemAsync.mockRejectedValue(new Error('storage canary'))

    await act(async () => {
      const loggingOut = result.current.logout()
      const loggingIn = result.current.login({ email: 'other@example.com' })
      await expect(loggingIn).rejects.toThrow(
        'Unable to save your mock session on this device. Please try again.'
      )
      await loggingOut
    })

    expect(result.current.user).toBeNull()
    expect(result.current.isSessionCurrent()).toBe(false)
    expect(result.current.isLoading).toBe(false)
    expect(mockStorage.has('mock_auth_user')).toBe(false)
    expect(mockStorage.has('mock_auth_token')).toBe(false)
  })

  it('discards a delayed restoration read after logout', async () => {
    const initialRead = deferred<string | null>()
    mockSecureStore.getItemAsync.mockImplementationOnce(() => initialRead.promise)
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(mockSecureStore.getItemAsync).toHaveBeenCalledWith('mock_auth_user'))

    await fireEvent.press(screen.getByTestId('consumer-logout'))
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    await act(async () => {
      initialRead.resolve('{"id":"1","email":"old@example.com"}')
      await initialRead.promise
    })

    expect(screen.getByTestId('auth-user').props.children).toBe('signed out')
    expect(mockSecureStore.setItemAsync).not.toHaveBeenCalledWith(
      'mock_auth_token',
      expect.anything()
    )
    expect(mockStorage.has('mock_auth_user')).toBe(false)
    expect(mockStorage.has('mock_auth_token')).toBe(false)
    expect(screen.getByTestId('session-current').props.children).toBe('false')
    expect(screen.getByTestId('auth-error').props.children).toBe('')
    expect(screen.getByTestId('auth-loading-state').props.children).toBe('false')
  })

  it('discards a delayed restoration read after a completed login', async () => {
    const initialRead = deferred<string | null>()
    mockSecureStore.getItemAsync.mockImplementationOnce(() => initialRead.promise)
    await render(<TestApp route="settings" />)
    await waitFor(() => expect(mockSecureStore.getItemAsync).toHaveBeenCalledWith('mock_auth_user'))

    await signIn()
    const tokenWriteCount = mockSecureStore.setItemAsync.mock.calls.filter(
      ([key]) => key === 'mock_auth_token'
    ).length
    await act(async () => {
      initialRead.resolve('{"id":"1","email":"old@example.com"}')
      await initialRead.promise
    })

    expect(screen.getByTestId('auth-user').props.children).toBe('dev@example.com')
    expect(mockStorage.get('mock_auth_user')).toContain('dev@example.com')
    expect(mockStorage.get('mock_auth_token')).toBe('mock-dev-token')
    expect(
      mockSecureStore.setItemAsync.mock.calls.filter(([key]) => key === 'mock_auth_token')
    ).toHaveLength(tokenWriteCount)
    expect(screen.getByTestId('auth-loading-state').props.children).toBe('false')
  })

  it('orders logout cleanup after a restoration token write already in progress', async () => {
    const savedUser = { id: '1', email: 'restored@example.com', name: 'Dev User' }
    mockStorage.set('mock_auth_user', JSON.stringify(savedUser))
    const tokenWrite = deferred<void>()
    mockSecureStore.setItemAsync.mockImplementation(async (key: string, value: string) => {
      if (key === 'mock_auth_token') await tokenWrite.promise
      mockStorage.set(key, value)
    })
    await render(<TestApp route="settings" />)
    await waitFor(() =>
      expect(mockSecureStore.setItemAsync).toHaveBeenCalledWith('mock_auth_token', 'mock-dev-token')
    )

    await fireEvent.press(screen.getByTestId('consumer-logout'))
    expect(mockSecureStore.deleteItemAsync).not.toHaveBeenCalled()
    await act(async () => {
      tokenWrite.resolve()
      await tokenWrite.promise
    })
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())

    expect(mockStorage.has('mock_auth_user')).toBe(false)
    expect(mockStorage.has('mock_auth_token')).toBe(false)
    expect(screen.getByTestId('session-current').props.children).toBe('false')
  })
})
