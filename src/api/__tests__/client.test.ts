const mockNativeFetch = jest.fn()

jest.mock('expo/fetch', () => ({ fetch: (...args: unknown[]) => mockNativeFetch(...args) }))
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}))

import {
  ApiError,
  clearMockAuthToken,
  fetchApi,
  getApiAuthToken,
  registerOrySession,
  setMockAuthToken,
} from '@/api/client'
import { createOrySdkFetch } from '@/api/nativeTransport'

const SecureStore = jest.requireMock('expo-secure-store') as {
  getItemAsync: jest.Mock
  setItemAsync: jest.Mock
  deleteItemAsync: jest.Mock
}

const mockFetch = jest.fn()
global.fetch = mockFetch

const okResponse = (body: unknown = {}) => ({
  ok: true,
  status: 200,
  json: () => Promise.resolve(body),
})

const errorResponse = (status: number, statusText: string) => ({
  ok: false,
  status,
  statusText,
  json: jest.fn().mockRejectedValue(new Error('private response body')),
})

let unregisterSession: (() => void) | null = null

function registerSession(
  token: string | null = 'opaque-session-token',
  revalidate: (token: string) => Promise<void> = jest.fn().mockResolvedValue(undefined)
): void {
  unregisterSession?.()
  unregisterSession = registerOrySession({ activeToken: () => token, revalidate })
}

beforeEach(() => {
  jest.clearAllMocks()
  SecureStore.getItemAsync.mockResolvedValue(null)
  SecureStore.setItemAsync.mockResolvedValue(undefined)
  SecureStore.deleteItemAsync.mockResolvedValue(undefined)
  mockNativeFetch.mockResolvedValue(okResponse())
  mockFetch.mockResolvedValue(okResponse())
  delete process.env.EXPO_PUBLIC_AUTH_PROVIDER
  delete process.env.EXPO_PUBLIC_API_URL
})

afterEach(() => {
  unregisterSession?.()
  unregisterSession = null
})

describe('fetchApi', () => {
  it('makes a successful GET request and returns JSON', async () => {
    const data = { id: '1', name: 'Test' }
    mockFetch.mockResolvedValue(okResponse(data))

    const result = await fetchApi('/test')

    expect(result).toEqual(data)
    expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('/test'), expect.any(Object))
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(new Headers(options.headers).get('content-type')).toBe('application/json')
  })

  it('throws ApiError on non-OK response and preserves its response status', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      json: () => Promise.resolve({ detail: 'Resource not found' }),
    })

    await expect(fetchApi('/missing')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'Resource not found',
    })
  })

  it('handles 204 No Content by returning undefined', async () => {
    mockFetch.mockResolvedValue({ status: 204, ok: true, json: jest.fn() })

    await expect(fetchApi('/items/1')).resolves.toBeUndefined()
  })

  it('keeps the mock token in a mock-only key', async () => {
    process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'mock'
    SecureStore.getItemAsync.mockResolvedValue('mock-token')

    await setMockAuthToken('mock-token')
    expect(await getApiAuthToken()).toBe('mock-token')
    await clearMockAuthToken()

    expect(SecureStore.setItemAsync).toHaveBeenCalledWith('mock_auth_token', 'mock-token')
    expect(SecureStore.getItemAsync).toHaveBeenCalledWith('mock_auth_token')
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('mock_auth_token')
  })

  it('preserves existing non-Ory bearer behavior for a stored non-mock token', async () => {
    process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'auth0'
    SecureStore.getItemAsync.mockResolvedValue('external-token')

    await fetchApi('/protected')

    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.any(Object))
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(new Headers(options.headers).get('authorization')).toBe('Bearer external-token')
  })

  it('handles array detail and malformed error bodies for non-Ory providers', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 422,
      statusText: 'Unprocessable Entity',
      json: () => Promise.resolve({ detail: ['field required', 'value too short'] }),
    })
    await expect(fetchApi('/validate')).rejects.toThrow('field required, value too short')

    mockFetch.mockResolvedValueOnce(errorResponse(500, 'Internal Server Error'))
    await expect(fetchApi('/broken')).rejects.toThrow('500 Internal Server Error')
  })

  describe('Ory gateway requests', () => {
    beforeEach(() => {
      process.env.EXPO_PUBLIC_AUTH_PROVIDER = 'ory'
      process.env.EXPO_PUBLIC_API_URL = 'https://gateway.example.test/prefix'
      SecureStore.getItemAsync.mockResolvedValue('opaque-session-token')
      registerSession()
    })

    it('sends one bearer token to the validated gateway base and blocks cookies/redirects', async () => {
      mockNativeFetch.mockResolvedValue(okResponse({ ok: true }))

      await fetchApi('/items?limit=1')

      const [url, init] = mockNativeFetch.mock.calls[0] as [string, RequestInit]
      expect(url).toBe('https://gateway.example.test/prefix/items?limit=1')
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer opaque-session-token')
      expect(init.credentials).toBe('omit')
      expect(init.redirect).toBe('error')
    })

    it.each([
      ['https://gateway.example.test/prefix', 'https://gateway.example.test/prefix/items:batchGet'],
      ['https://gateway.example.test', 'https://gateway.example.test/items:batchGet'],
    ])('allows a colon in the first path segment under %s', async (baseUrl, expected) => {
      process.env.EXPO_PUBLIC_API_URL = baseUrl

      await fetchApi('/items:batchGet')

      expect(mockNativeFetch).toHaveBeenCalledWith(expected, expect.any(Object))
    })

    it.each([
      '//attacker.example/path',
      'https://attacker.example/path',
      '/items/../admin',
      '/items/%2e%2e/admin',
      '/items/%2e%2e%2fadmin',
      '/items/%255c..%255cadmin',
      '/items\\admin',
    ])('rejects unsafe request targets before dispatch: %s', async (endpoint) => {
      await expect(fetchApi(endpoint)).rejects.toMatchObject({
        name: 'ApiError',
        message: 'The request was blocked for your security.',
      })
      expect(mockNativeFetch).not.toHaveBeenCalled()
    })

    it.each([
      'Authorization',
      'cookie',
      'X-Session-Token',
    ])('rejects caller supplied %s credentials before dispatch', async (header) => {
      await expect(fetchApi('/items', { headers: { [header]: 'caller-value' } })).rejects.toThrow(
        'The request was blocked for your security.'
      )
      expect(mockNativeFetch).not.toHaveBeenCalled()
    })

    it('sends no Authorization header without an active session, even with a stored token', async () => {
      registerSession(null)
      await fetchApi('/items')
      unregisterSession?.()
      await fetchApi('/items')

      for (const [, init] of mockNativeFetch.mock.calls as [string, RequestInit][]) {
        expect(new Headers(init.headers).has('authorization')).toBe(false)
      }
      expect(mockNativeFetch).toHaveBeenCalledTimes(2)
      expect(SecureStore.getItemAsync).not.toHaveBeenCalled()
    })

    it('accepts Header tuples and rejects credentials case-insensitively', async () => {
      await expect(
        fetchApi('/items', { headers: [['aUtHoRiZaTiOn', 'caller-value']] })
      ).rejects.toThrow('The request was blocked for your security.')
      expect(mockNativeFetch).not.toHaveBeenCalled()
    })

    it('requires a trusted HTTPS API base before dispatch', async () => {
      process.env.EXPO_PUBLIC_API_URL = 'http://gateway.example.test'

      await expect(fetchApi('/items')).rejects.toThrow(
        'EXPO_PUBLIC_API_URL must be a trusted HTTPS base URL.'
      )
      expect(mockNativeFetch).not.toHaveBeenCalled()
    })

    it.each([
      'https://user@gateway.example.test',
      'https://gateway.example.test/path?query=1',
      'https://gateway.example.test/path#fragment',
      'https://gateway.example.test/a/../b',
    ])('rejects an untrusted configured gateway base: %s', async (baseUrl) => {
      process.env.EXPO_PUBLIC_API_URL = baseUrl

      await expect(fetchApi('/items')).rejects.toThrow(
        'EXPO_PUBLIC_API_URL must be a trusted HTTPS base URL.'
      )
      expect(mockNativeFetch).not.toHaveBeenCalled()
    })

    it.each<[number, string]>([
      [401, 'Authentication was rejected.'],
      [403, 'You do not have permission to perform this action.'],
      [500, 'The service is temporarily unavailable. Please try again.'],
      [404, 'The request could not be completed.'],
    ])('maps gateway %i to the safe message', async (status, message) => {
      mockNativeFetch.mockResolvedValue(errorResponse(status, `server-${status}`))

      await expect(fetchApi('/items')).rejects.toMatchObject({
        name: 'ApiError',
        status,
        statusText: 'Ory gateway response',
        message,
      })
    })

    it('revalidates once after a credentialed 401 and never replays the operation', async () => {
      const revalidate = jest.fn().mockResolvedValue(undefined)
      registerSession('opaque-session-token', revalidate)
      mockNativeFetch.mockResolvedValue(errorResponse(401, 'Unauthorized'))

      await expect(fetchApi('/protected')).rejects.toMatchObject({ status: 401 })

      expect(revalidate).toHaveBeenCalledTimes(1)
      expect(revalidate).toHaveBeenCalledWith('opaque-session-token')
      expect(mockNativeFetch).toHaveBeenCalledTimes(1)
    })

    it('does not revalidate a service 403 or a request without a token', async () => {
      const revalidate = jest.fn().mockResolvedValue(undefined)
      registerSession('opaque-session-token', revalidate)
      mockNativeFetch.mockResolvedValue(errorResponse(403, 'Forbidden'))
      await expect(fetchApi('/denied')).rejects.toMatchObject({ status: 403 })
      expect(revalidate).not.toHaveBeenCalled()

      registerSession(null, revalidate)
      mockNativeFetch.mockResolvedValue(errorResponse(401, 'Unauthorized'))
      await expect(fetchApi('/public')).rejects.toMatchObject({ status: 401 })
      expect(revalidate).not.toHaveBeenCalled()
    })

    it('coalesces concurrent 401 revalidation for the same token', async () => {
      let signalRevalidationStarted: (() => void) | undefined
      const revalidationStarted = new Promise<void>((resolve) => {
        signalRevalidationStarted = resolve
      })
      let finishRevalidation: (() => void) | undefined
      const revalidate = jest.fn(() => {
        signalRevalidationStarted?.()
        return new Promise<void>((resolve) => {
          finishRevalidation = resolve
        })
      })
      registerSession('opaque-session-token', revalidate)
      mockNativeFetch.mockResolvedValue(errorResponse(401, 'Unauthorized'))

      const first = fetchApi('/first').catch((error: unknown) => error)
      const second = fetchApi('/second').catch((error: unknown) => error)
      await revalidationStarted
      finishRevalidation?.()
      await Promise.all([first, second])

      expect(revalidate).toHaveBeenCalledTimes(1)
      expect(mockNativeFetch).toHaveBeenCalledTimes(2)
    })

    it('turns transport failures into safe service errors and redirect failures into blocked errors', async () => {
      mockNativeFetch.mockRejectedValueOnce(new TypeError('network canary'))
      await expect(fetchApi('/items')).rejects.toMatchObject({
        status: 0,
        message: 'The service is temporarily unavailable. Please try again.',
      })

      mockNativeFetch.mockRejectedValueOnce(new TypeError('redirect was blocked'))
      await expect(fetchApi('/items')).rejects.toMatchObject({
        status: 0,
        message: 'The request was blocked for your security.',
      })
    })
  })
})

describe('Ory SDK native fetch', () => {
  it('accepts only the configured Kratos base and forces native request controls', async () => {
    const fetchOry = createOrySdkFetch('https://ory.example.test/prefix')
    mockNativeFetch.mockResolvedValue(okResponse())

    await fetchOry('https://ory.example.test/prefix/self-service/login/api', {
      method: 'POST',
      credentials: 'include',
      redirect: 'follow',
    })

    expect(mockNativeFetch).toHaveBeenCalledWith(
      'https://ory.example.test/prefix/self-service/login/api',
      expect.objectContaining({ credentials: 'omit', redirect: 'error' })
    )
  })

  it('rejects an SDK request outside the configured Kratos base', async () => {
    const fetchOry = createOrySdkFetch('https://ory.example.test')

    expect(() => fetchOry('https://attacker.example.test/self-service/login/api')).toThrow(
      'Native request target is not trusted'
    )
    expect(mockNativeFetch).not.toHaveBeenCalled()
  })
})
