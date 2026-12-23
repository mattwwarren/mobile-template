import type { AuthProviderImplementation } from '../../types'

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}))

// Fixture shapes follow @ory/client-fetch v1.22 typings (Session, SuccessfulNativeLogin,
// ResponseError); keep them sparse since optional SDK fields are routinely absent.
const mockOry = {
  installed: true,
  exports: true,
  configurations: [] as unknown[],
  toSession: jest.fn(),
  createNativeLoginFlow: jest.fn(),
  updateLoginFlow: jest.fn(),
  performNativeLogout: jest.fn(),
}

jest.mock('@ory/client-fetch', () => {
  if (!mockOry.installed) {
    throw new Error("Cannot find module '@ory/client-fetch'")
  }
  return {
    Configuration: jest.fn((params: unknown) => {
      mockOry.configurations.push(params)
      return { params }
    }),
    ...(mockOry.exports ? { ResponseError: class MockResponseError extends Error {} } : {}),
    FrontendApi: jest.fn(() => ({
      toSession: mockOry.toSession,
      createNativeLoginFlow: mockOry.createNativeLoginFlow,
      updateLoginFlow: mockOry.updateLoginFlow,
      performNativeLogout: mockOry.performNativeLogout,
    })),
  }
})

const mockNativeFetch = jest.fn()
jest.mock('expo/fetch', () => ({ fetch: (...args: unknown[]) => mockNativeFetch(...args) }))

type OryModule = typeof import('../ory')
// Fresh per test: jest.resetModules() below would otherwise pair a stale renderer with a new React.
type Rntl = typeof import('@testing-library/react-native/pure')

const SDK_URL = 'https://ory.example.test'
const STORED_TOKEN = 'ory_st_stored'
const AUTH_TOKEN_KEY = 'auth_token'

const SESSION = {
  id: 'session-1',
  identity: {
    id: 'identity-1',
    schema_id: 'preset://email',
    schema_url: `${SDK_URL}/schemas/cHJlc2V0Oi8vZW1haWw`,
    traits: { email: 'ada@example.com', name: { first: 'Ada', last: 'Lovelace' } },
  },
}

function responseError(status: number, body?: unknown): Error {
  return Object.assign(new Error('Response returned an error code'), {
    name: 'ResponseError',
    response: {
      status,
      json: jest.fn().mockResolvedValue(body),
    },
  })
}

const DISABLED_RESPONSE = {
  error: {
    code: 401,
    status: 'Unauthorized',
    reason: 'This account was disabled.',
    details: { identity_id: 'identity-redacted' },
    message: 'identity is disabled',
  },
}

const INVALID_PASSWORD_RESPONSE = {
  id: 'flow-redacted',
  ui: {
    messages: [
      {
        id: 4000006,
        text: 'The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.',
        type: 'error',
      },
    ],
  },
}

let ory: OryModule
let fetchApi: typeof import('@/api/client').fetchApi
let act: Rntl['act']
let renderHook: Rntl['renderHook']
let waitFor: Rntl['waitFor']
let cleanup: Rntl['cleanup']
let SecureStore: { getItemAsync: jest.Mock; setItemAsync: jest.Mock; deleteItemAsync: jest.Mock }
let consoleError: jest.SpyInstance

beforeEach(() => {
  jest.resetModules()
  mockOry.installed = true
  mockOry.exports = true
  mockOry.configurations = []
  mockOry.toSession.mockReset()
  mockOry.createNativeLoginFlow.mockReset()
  mockOry.updateLoginFlow.mockReset()
  mockOry.performNativeLogout.mockReset()
  process.env.EXPO_PUBLIC_ORY_SDK_URL = SDK_URL
  process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'ory'
  process.env.EXPO_PUBLIC_API_URL = 'https://gateway.example.test'
  mockNativeFetch.mockReset()
  mockNativeFetch.mockResolvedValue({ ok: true, status: 204 })

  SecureStore = jest.requireMock('expo-secure-store')
  SecureStore.getItemAsync.mockResolvedValue(null)
  SecureStore.setItemAsync.mockResolvedValue(undefined)
  SecureStore.deleteItemAsync.mockResolvedValue(undefined)

  consoleError = jest.spyOn(console, 'error').mockImplementation(() => {})
  ;({ act, renderHook, waitFor, cleanup } = require('@testing-library/react-native/pure') as Rntl)
  ory = require('../ory') as OryModule
  ;({ fetchApi } = require('@/api/client') as typeof import('@/api/client'))
})

afterEach(async () => {
  await cleanup()
  consoleError.mockRestore()
  delete process.env.EXPO_PUBLIC_ORY_SDK_URL
  delete process.env.EXPO_PUBLIC_AUTH_PROVIDER
  delete process.env.EXPO_PUBLIC_API_URL
})

async function sentAuthorization(): Promise<string | null> {
  mockNativeFetch.mockClear()
  await fetchApi('/protected')
  const [, init] = mockNativeFetch.mock.calls[0] as [string, RequestInit]
  return new Headers(init.headers).get('authorization')
}

async function mountProvider(): Promise<{
  provider: AuthProviderImplementation
  result: { current: ReturnType<AuthProviderImplementation['useAuthState']> }
}> {
  const provider = ory.createOryProvider()
  const { result } = await renderHook(() => provider.useAuthState())
  await waitFor(() => expect(result.current.isLoading).toBe(false))
  return { provider, result }
}

describe('Ory provider — session hydration on mount', () => {
  it('stays signed out without calling Ory when no session token is stored', async () => {
    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.isAuthenticated).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.status).toBeUndefined()
    expect(mockOry.toSession).not.toHaveBeenCalled()
  })

  it('hydrates the user from a stored session token', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)

    const { result } = await mountProvider()

    expect(mockOry.configurations).toEqual([
      expect.objectContaining({ basePath: SDK_URL, fetchApi: expect.any(Function) }),
    ])
    expect(mockOry.toSession).toHaveBeenCalledWith({ xSessionToken: STORED_TOKEN })
    expect(result.current.user).toEqual({
      id: 'identity-1',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    })
    expect(result.current.isAuthenticated).toBe(true)
    expect(result.current.error).toBeNull()
  })

  it('omits name when identity traits carry only an email', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue({
      ...SESSION,
      identity: { ...SESSION.identity, traits: { email: 'ada@example.com' } },
    })

    const { result } = await mountProvider()

    expect(result.current.user).toEqual({ id: 'identity-1', email: 'ada@example.com' })
  })

  it('treats a cold restore 401 as signed out, clears the stale token, and surfaces no error', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(responseError(401))

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error).toBeNull()
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY)
  })

  it('reports a failed cleanup of a confirmed cold-start 401', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    SecureStore.deleteItemAsync.mockRejectedValue(new Error('storage canary'))
    mockOry.toSession.mockRejectedValue(responseError(401))

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Your session has ended, but the saved session could not be removed from this device.'
    )
  })

  it('keeps a saved token and reports a whoami 403', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(responseError(403))

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Access to your session was denied. Contact your administrator.'
    )
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('keeps a saved token and reports a retryable whoami outage', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(
      Object.assign(new Error('network down'), { name: 'FetchError' })
    )

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Unable to verify your session right now. Please try again.'
    )
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('surfaces a malformed whoami response with safe wording', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue({ id: 'session-without-identity' })

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe('Unable to verify your session. Please try again.')
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('does not delete a token when SecureStore read fails', async () => {
    SecureStore.getItemAsync.mockRejectedValue(new Error('storage canary'))

    const { result } = await mountProvider()

    expect(result.current.error?.message).toBe(
      'Unable to read your saved session. Please try again.'
    )
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('surfaces non-401 failures as safe errors', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(responseError(500))

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error).toBeInstanceOf(Error)
    expect(result.current.error?.message).toBe(
      'Unable to verify your session right now. Please try again.'
    )
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  it('converts non-Error rejections into Error instances', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(
      Object.assign(new Error('network down'), { name: 'FetchError' })
    )

    const { result } = await mountProvider()

    expect(result.current.error).toBeInstanceOf(Error)
    expect(result.current.error?.message).toBe(
      'Unable to verify your session right now. Please try again.'
    )
  })

  it('reports a missing SDK as an error instead of crashing', async () => {
    mockOry.installed = false
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Ory SDK (@ory/client-fetch) is not installed correctly. Run: npm install --save-exact @ory/client-fetch@1.22.66'
    )
    expect(consoleError).toHaveBeenCalledWith(
      'Ory SDK (@ory/client-fetch) is not installed correctly. Run: npm install --save-exact @ory/client-fetch@1.22.66'
    )
  })

  it('reports a missing required runtime export as an installation error', async () => {
    mockOry.exports = false
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)

    const { result } = await mountProvider()

    expect(result.current.error?.message).toBe(
      'Ory SDK (@ory/client-fetch) is not installed correctly. Run: npm install --save-exact @ory/client-fetch@1.22.66'
    )
    expect(consoleError).toHaveBeenCalledWith(
      'Ory SDK (@ory/client-fetch) is not installed correctly. Run: npm install --save-exact @ory/client-fetch@1.22.66'
    )
  })

  it('reports a missing EXPO_PUBLIC_ORY_SDK_URL as an error instead of crashing', async () => {
    delete process.env.EXPO_PUBLIC_ORY_SDK_URL
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)

    const { result } = await mountProvider()

    expect(result.current.error?.message).toBe(
      'EXPO_PUBLIC_ORY_SDK_URL environment variable is required for Ory authentication'
    )
    expect(mockOry.toSession).not.toHaveBeenCalled()
  })

  it.each([
    'http://ory.example.test',
    'https://user@ory.example.test',
    'https://ory.example.test/path?query=1',
    'https://ory.example.test/a/../b',
  ])('rejects an untrusted SDK base before making an Ory request: %s', async (sdkUrl) => {
    process.env.EXPO_PUBLIC_ORY_SDK_URL = sdkUrl
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)

    const { result } = await mountProvider()

    expect(result.current.error?.message).toBe(
      'EXPO_PUBLIC_ORY_SDK_URL must be a trusted HTTPS base URL.'
    )
    expect(mockOry.toSession).not.toHaveBeenCalled()
  })

  it('only runs the session check once across multiple provider instances', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)

    await mountProvider()
    ory.createOryProvider()

    expect(mockOry.toSession).toHaveBeenCalledTimes(1)
  })

  it('resetOryAuth clears state and allows the session check to run again', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    await mountProvider()

    ory.resetOryAuth()
    const { result } = await mountProvider()

    expect(mockOry.toSession).toHaveBeenCalledTimes(2)
    expect(result.current.user?.id).toBe('identity-1')
  })

  it('does not let a stale restore response replace a newer login', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    let rejectRestore: ((error: Error) => void) | undefined
    mockOry.toSession.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRestore = reject
        })
    )
    const provider = ory.createOryProvider()
    const { result } = await renderHook(() => provider.useAuthState())
    await waitFor(() => expect(mockOry.toSession).toHaveBeenCalledTimes(1))

    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'new-flow' })
    mockOry.updateLoginFlow.mockResolvedValue({
      session: SESSION,
      session_token: 'ory_st_new',
    })
    await act(async () => {
      await provider.login({ email: 'ada@example.com', password: 'correct horse' })
    })

    await act(async () => {
      rejectRestore?.(responseError(401))
      await Promise.resolve()
    })

    expect(result.current.user?.id).toBe('identity-1')
    expect(result.current.isAuthenticated).toBe(true)
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY, 'ory_st_new')
  })
})

describe('Ory provider — login', () => {
  const CREDENTIALS = { email: 'ada@example.com', password: 'correct horse' }

  it('runs the native password flow and stores the returned session token', async () => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockResolvedValue({
      session: SESSION,
      session_token: 'ory_st_new',
    })
    const { provider, result } = await mountProvider()

    await act(async () => {
      await provider.login(CREDENTIALS)
    })

    expect(mockOry.createNativeLoginFlow).toHaveBeenCalledTimes(1)
    expect(mockOry.updateLoginFlow).toHaveBeenCalledWith({
      flow: 'flow-1',
      updateLoginFlowBody: {
        method: 'password',
        identifier: 'ada@example.com',
        password: 'correct horse',
      },
    })
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY, 'ory_st_new')
    expect(result.current.user?.email).toBe('ada@example.com')
    expect(result.current.isAuthenticated).toBe(true)
    expect(result.current.error).toBeNull()
  })

  it.each([
    undefined,
    { email: 'ada@example.com' },
    { password: 'pw' },
  ])('rejects without calling Ory when credentials are incomplete (%p)', async (credentials) => {
    const { provider } = await mountProvider()

    await expect(provider.login(credentials)).rejects.toThrow('Email and password are required')
    expect(mockOry.createNativeLoginFlow).not.toHaveBeenCalled()
  })

  it('rejects with a readable message and records the error when Ory refuses the credentials', async () => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockRejectedValue(responseError(400, INVALID_PASSWORD_RESPONSE))
    const { provider, result } = await mountProvider()

    let caught: unknown
    await act(async () => {
      caught = await provider.login(CREDENTIALS).catch((e: unknown) => e)
    })

    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('Invalid email or password')
    expect(result.current.error).toBe(caught)
    expect(result.current.isAuthenticated).toBe(false)
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
  })

  it('rejects when Ory returns no session token', async () => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockResolvedValue({ session: SESSION })
    const { provider } = await mountProvider()

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Unable to sign in. Please try again.'
      )
    })
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
  })

  it('rejects when the SDK is not installed', async () => {
    mockOry.installed = false
    const { provider } = await mountProvider()

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Ory SDK (@ory/client-fetch) is not installed correctly. Run: npm install --save-exact @ory/client-fetch@1.22.66'
      )
    })
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
  })

  it('classifies the observed disabled-identity response before any UI message IDs', async () => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockRejectedValue(responseError(401, DISABLED_RESPONSE))
    const { provider, result } = await mountProvider()

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Your account is disabled. Contact your administrator.'
      )
    })

    expect(result.current.error?.message).toBe(
      'Your account is disabled. Contact your administrator.'
    )
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a password submission 401 with another error body',
      () =>
        mockOry.updateLoginFlow.mockRejectedValue(
          responseError(401, {
            error: { code: 401, message: 'another rejection', reason: 'Something else.' },
          })
        ),
    ],
    [
      'a flow creation 400',
      () => mockOry.createNativeLoginFlow.mockRejectedValue(responseError(400)),
    ],
  ])('uses the generic sign-in message for %s', async (_name, arrange) => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    arrange()
    const { provider, result } = await mountProvider()

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Unable to sign in. Please try again.'
      )
    })

    expect(result.current.error?.message).toBe('Unable to sign in. Please try again.')
  })

  it('uses the temporary sign-in message for network and 5xx failures', async () => {
    const { provider } = await mountProvider()
    mockOry.createNativeLoginFlow.mockRejectedValue(
      Object.assign(new Error('network canary'), { name: 'FetchError' })
    )

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Sign-in is temporarily unavailable. Please try again.'
      )
    })

    mockOry.createNativeLoginFlow.mockRejectedValue(responseError(503))
    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Sign-in is temporarily unavailable. Please try again.'
      )
    })
  })

  it('does not authenticate from an inactive login session', async () => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockResolvedValue({
      session: { ...SESSION, active: false },
      session_token: 'ory_st_new',
    })
    const { provider, result } = await mountProvider()

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Unable to sign in. Please try again.'
      )
    })

    expect(result.current.user).toBeNull()
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
  })

  it('does not publish the user when the token cannot be saved', async () => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockResolvedValue({ session: SESSION, session_token: 'ory_st_new' })
    SecureStore.setItemAsync.mockRejectedValue(new Error('storage canary'))
    const { provider, result } = await mountProvider()

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow(
        'Unable to save your session on this device. Please try again.'
      )
    })

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Unable to save your session on this device. Please try again.'
    )
  })
})

describe('Ory provider — logout', () => {
  it('revokes the native session, clears the token, and signs the user out', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockResolvedValue(undefined)
    const { provider, result } = await mountProvider()
    expect(result.current.isAuthenticated).toBe(true)

    await act(async () => {
      await provider.logout()
    })

    expect(mockOry.performNativeLogout).toHaveBeenCalledWith({
      performNativeLogoutBody: { session_token: STORED_TOKEN },
    })
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY)
    expect(result.current.user).toBeNull()
    expect(result.current.isAuthenticated).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it('still clears local state when the Ory logout call fails', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockRejectedValue(responseError(500))
    const { provider, result } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expect(consoleError).toHaveBeenCalledWith('Ory logout failed; clearing local session anyway')
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY)
    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Signed out on this device. Your session may still be active on the server.'
    )
  })

  it('still clears local state when the SDK is not installed', async () => {
    mockOry.installed = false
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    const { provider, result } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY)
    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Signed out on this device. Your session may still be active on the server.'
    )
  })

  it('is silent when no token exists and local cleanup succeeds', async () => {
    const { provider, result } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expect(result.current.error).toBeNull()
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY)
  })

  it('reports local cleanup failure after confirmed revocation', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockResolvedValue(undefined)
    SecureStore.deleteItemAsync.mockRejectedValue(new Error('storage canary'))
    const { provider, result } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expect(result.current.error?.message).toBe(
      'Your session was revoked, but the saved session could not be removed from this device.'
    )
    expect(result.current.user).toBeNull()
  })

  it('reports incomplete sign-out when revocation and local cleanup both fail', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockRejectedValue(responseError(500))
    SecureStore.deleteItemAsync.mockRejectedValue(new Error('storage canary'))
    const { provider, result } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expect(result.current.error?.message).toBe(
      'Sign-out is incomplete. Your session may still be active on the server and saved on this device.'
    )
    expect(result.current.user).toBeNull()
  })

  it.each([
    [
      'succeeds',
      () => SecureStore.deleteItemAsync.mockResolvedValue(undefined),
      'Signed out on this device. Your session may still be active on the server.',
    ],
    [
      'fails',
      () => SecureStore.deleteItemAsync.mockRejectedValue(new Error('storage canary')),
      'Sign-out is incomplete. Your session may still be active on the server and saved on this device.',
    ],
  ])('reports an unreadable token when deletion %s', async (_name, arrange, message) => {
    const { provider, result } = await mountProvider()
    SecureStore.getItemAsync.mockRejectedValue(new Error('storage canary'))
    arrange()

    await act(async () => {
      await provider.logout()
    })

    expect(result.current.error?.message).toBe(message)
    expect(result.current.user).toBeNull()
    expect(mockOry.performNativeLogout).not.toHaveBeenCalled()
  })

  it('reports a local cleanup failure when no token was present', async () => {
    SecureStore.deleteItemAsync.mockRejectedValue(new Error('storage canary'))
    const { provider, result } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expect(result.current.error?.message).toBe(
      'The saved session could not be removed from this device.'
    )
    expect(result.current.user).toBeNull()
  })
})

describe('Ory provider — diagnostics carry no credentials', () => {
  const PASSWORD_CANARY = 'password-canary-7f3a'
  const TOKEN_CANARY = 'ory_st_canary-9c1e'
  const leak = () => new Error(`request failed: ${PASSWORD_CANARY} ${TOKEN_CANARY}`)
  const CREDENTIALS = { email: 'ada@example.com', password: PASSWORD_CANARY }
  let consoleWarn: jest.SpyInstance
  let consoleLog: jest.SpyInstance

  beforeEach(() => {
    consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleWarn.mockRestore()
    consoleLog.mockRestore()
  })

  // Every argument, however a canary is wrapped: errors, causes and nested objects.
  function expectNoCanaries(): void {
    const { inspect } = require('node:util') as typeof import('node:util')
    const written = inspect(
      [consoleError.mock.calls, consoleWarn.mock.calls, consoleLog.mock.calls],
      { depth: Number.POSITIVE_INFINITY }
    )
    expect(written).not.toContain(PASSWORD_CANARY)
    expect(written).not.toContain(TOKEN_CANARY)
  }

  it('stays clean when a rejected token cannot be removed', async () => {
    SecureStore.getItemAsync.mockResolvedValue(TOKEN_CANARY)
    SecureStore.deleteItemAsync.mockRejectedValue(leak())
    mockOry.toSession.mockRejectedValue(Object.assign(responseError(401), { cause: leak() }))

    await mountProvider()

    expectNoCanaries()
  })

  it.each([
    ['flow creation', () => mockOry.createNativeLoginFlow.mockRejectedValue(leak())],
    ['password submission', () => mockOry.updateLoginFlow.mockRejectedValue(leak())],
    ['token save', () => SecureStore.setItemAsync.mockRejectedValue(leak())],
  ])('stays clean when login fails at %s', async (_name, arrange) => {
    mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
    mockOry.updateLoginFlow.mockResolvedValue({ session: SESSION, session_token: TOKEN_CANARY })
    arrange()
    const { provider } = await mountProvider()

    await act(async () => {
      await expect(provider.login(CREDENTIALS)).rejects.toThrow()
    })

    expectNoCanaries()
  })

  it('stays clean when revocation and local cleanup both fail', async () => {
    SecureStore.getItemAsync.mockResolvedValue(TOKEN_CANARY)
    SecureStore.deleteItemAsync.mockRejectedValue(leak())
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockRejectedValue(leak())
    const { provider } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expectNoCanaries()
  })
})

describe('Ory provider — gateway credential', () => {
  it('sends the Bearer token for a validated session', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue(SESSION)
    await mountProvider()

    expect(await sentAuthorization()).toBe(`Bearer ${STORED_TOKEN}`)
  })

  it.each([
    ['403', () => responseError(403)],
    ['outage', () => Object.assign(new Error('network down'), { name: 'FetchError' })],
  ])('sends no Authorization header after a cold-restore %s', async (_name, failure) => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockRejectedValue(failure())
    await mountProvider()

    expect(await sentAuthorization()).toBeNull()
  })

  it('sends no Authorization header after a logout whose local deletion failed', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    SecureStore.deleteItemAsync.mockRejectedValue(new Error('storage canary'))
    mockOry.toSession.mockResolvedValue(SESSION)
    mockOry.performNativeLogout.mockRejectedValue(responseError(500))
    const { provider } = await mountProvider()

    await act(async () => {
      await provider.logout()
    })

    expect(await sentAuthorization()).toBeNull()
  })
})

describe('Ory provider — revalidation after a gateway 401', () => {
  async function mountSignedIn() {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValueOnce(SESSION)
    const mounted = await mountProvider()
    mockNativeFetch.mockResolvedValue({ ok: false, status: 401, statusText: 'Unauthorized' })
    return mounted
  }

  async function gatewayRejects(): Promise<void> {
    await act(async () => {
      await expect(fetchApi('/protected')).rejects.toMatchObject({ status: 401 })
    })
  }

  it.each([
    [
      '403',
      () => mockOry.toSession.mockRejectedValueOnce(responseError(403)),
      'Access to your session was denied. Contact your administrator.',
    ],
    [
      'network failure',
      () =>
        mockOry.toSession.mockRejectedValueOnce(
          Object.assign(new Error('network down'), { name: 'FetchError' })
        ),
      'Unable to verify your session right now. Please try again.',
    ],
    [
      '503',
      () => mockOry.toSession.mockRejectedValueOnce(responseError(503)),
      'Unable to verify your session right now. Please try again.',
    ],
    [
      'malformed response',
      () => mockOry.toSession.mockResolvedValueOnce({ id: 'session-without-identity' }),
      'Unable to verify your session. Please try again.',
    ],
  ])('keeps the user and token on a %s', async (_name, arrange, message) => {
    const { result } = await mountSignedIn()
    arrange()

    await gatewayRejects()

    expect(mockOry.toSession).toHaveBeenCalledTimes(2)
    expect(result.current.error?.message).toBe(message)
    expect(result.current.user?.id).toBe('identity-1')
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(0)
  })

  it('ends the session when Kratos reports it inactive', async () => {
    const { result } = await mountSignedIn()
    mockOry.toSession.mockResolvedValueOnce({ ...SESSION, active: false })

    await gatewayRejects()

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe('Your session has ended. Please sign in again.')
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1)
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY)
  })

  it('clears an earlier verification error once the session verifies again', async () => {
    const { result } = await mountSignedIn()
    mockOry.toSession.mockRejectedValueOnce(responseError(503)).mockResolvedValueOnce(SESSION)

    await gatewayRejects()
    expect(result.current.error?.message).toBe(
      'Unable to verify your session right now. Please try again.'
    )
    await gatewayRejects()

    expect(result.current.error).toBeNull()
    expect(result.current.user?.id).toBe('identity-1')
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(0)
  })

  it('signs out and reports a token that cannot be removed', async () => {
    const { result } = await mountSignedIn()
    SecureStore.deleteItemAsync.mockRejectedValue(new Error('storage canary'))
    mockOry.toSession.mockRejectedValueOnce(responseError(401))

    await gatewayRejects()

    expect(result.current.user).toBeNull()
    expect(result.current.error?.message).toBe(
      'Your session has ended, but the saved session could not be removed from this device.'
    )
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1)
  })

  it('treats an inactive session on restore as signed out without an error', async () => {
    SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
    mockOry.toSession.mockResolvedValue({ ...SESSION, active: false })

    const { result } = await mountProvider()

    expect(result.current.user).toBeNull()
    expect(result.current.error).toBeNull()
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1)
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AUTH_TOKEN_KEY)
  })

  describe('responses arriving after the session changed', () => {
    const CREDENTIALS = { email: 'ada@example.com', password: 'correct horse' }

    function deferred() {
      let resolve: (value: unknown) => void = () => {}
      let reject: (error: Error) => void = () => {}
      const promise = new Promise((done, fail) => {
        resolve = done
        reject = fail
      })
      return { promise, resolve, reject }
    }

    it('stays signed out when logout overtakes the restore check', async () => {
      SecureStore.getItemAsync.mockResolvedValue(STORED_TOKEN)
      const whoami = deferred()
      mockOry.toSession.mockReturnValueOnce(whoami.promise)
      const provider = ory.createOryProvider()
      const { result } = await renderHook(() => provider.useAuthState())
      await waitFor(() => expect(mockOry.toSession).toHaveBeenCalledTimes(1))

      await act(async () => {
        await provider.logout()
      })
      await act(async () => {
        whoami.resolve(SESSION)
      })

      expect(result.current.user).toBeNull()
    })

    it('stays signed out when logout overtakes a revalidation', async () => {
      const { provider, result } = await mountSignedIn()
      const whoami = deferred()
      mockOry.toSession.mockReturnValueOnce(whoami.promise)
      let request: Promise<unknown> = Promise.resolve()
      await act(async () => {
        request = fetchApi('/protected').catch((error: unknown) => error)
      })
      await waitFor(() => expect(mockOry.toSession).toHaveBeenCalledTimes(2))

      await act(async () => {
        await provider.logout()
      })
      await act(async () => {
        whoami.resolve(SESSION)
        await request
      })

      expect(result.current.user).toBeNull()
    })

    it('writes and sends no token when logout overtakes a login submission', async () => {
      const submission = deferred()
      mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-1' })
      mockOry.updateLoginFlow.mockReturnValueOnce(submission.promise)
      const { provider, result } = await mountProvider()
      let attempt: Promise<void> = Promise.resolve()
      await act(async () => {
        attempt = provider.login(CREDENTIALS)
      })
      await waitFor(() => expect(mockOry.updateLoginFlow).toHaveBeenCalledTimes(1))

      await act(async () => {
        await provider.logout()
      })
      await act(async () => {
        submission.resolve({ session: SESSION, session_token: 'ory_st_late' })
        await attempt
      })

      expect(result.current.user).toBeNull()
      expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
      expect(await sentAuthorization()).toBeNull()
    })

    it('keeps a newer login when an older revalidation returns 401', async () => {
      const { provider, result } = await mountSignedIn()
      const whoami = deferred()
      mockOry.toSession.mockReturnValueOnce(whoami.promise)
      let request: Promise<unknown> = Promise.resolve()
      await act(async () => {
        request = fetchApi('/protected').catch((error: unknown) => error)
      })
      await waitFor(() => expect(mockOry.toSession).toHaveBeenCalledTimes(2))

      mockOry.createNativeLoginFlow.mockResolvedValue({ id: 'flow-2' })
      mockOry.updateLoginFlow.mockResolvedValue({
        session: { ...SESSION, identity: { ...SESSION.identity, id: 'identity-2' } },
        session_token: 'ory_st_new',
      })
      await act(async () => {
        await provider.login(CREDENTIALS)
      })
      await act(async () => {
        whoami.reject(responseError(401))
        await request
      })

      expect(result.current.user?.id).toBe('identity-2')
      expect(result.current.error).toBeNull()
      expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
      mockNativeFetch.mockResolvedValue({ ok: true, status: 204 })
      expect(await sentAuthorization()).toBe('Bearer ory_st_new')
    })
  })
})
