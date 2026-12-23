import * as SecureStore from 'expo-secure-store'
import {
  createTrustedNativeFetch,
  NativeTransportError,
  resolveGatewayRequestUrl,
} from './nativeTransport'

const AUTH_TOKEN_KEY = 'auth_token'
const MOCK_TOKEN_KEY = 'mock_auth_token'

export const API_BASE_URL = process.env.EXPO_PUBLIC_API_URL || 'http://localhost:4455'

const ORY_GATEWAY_MESSAGES = {
  rejected: 'Authentication was rejected.',
  denied: 'You do not have permission to perform this action.',
  unavailable: 'The service is temporarily unavailable. Please try again.',
  incomplete: 'The request could not be completed.',
  blocked: 'The request was blocked for your security.',
  invalidBase: 'EXPO_PUBLIC_API_URL must be a trusted HTTPS base URL.',
} as const

/**
 * Type-safe error response interface.
 * Handles various backend error response formats for non-Ory providers.
 */
interface ErrorResponse {
  detail?: string | string[]
  message?: string
  code?: string
}

export class ApiError extends Error {
  status: number
  statusText: string

  constructor(status: number, statusText: string, message?: string) {
    super(message ?? `${status} ${statusText}`)
    this.name = 'ApiError'
    this.status = status
    this.statusText = statusText
  }
}

/** What the Ory provider lends the API layer, so API code never imports the provider. */
export interface OrySessionBridge {
  /** Token of a validated, active session; null when there is none. */
  activeToken: () => string | null
  /** Live check of the session behind a token the gateway rejected. */
  revalidate: (token: string) => Promise<void>
}

let orySession: OrySessionBridge | null = null
const activeRevalidations = new Map<string, Promise<void>>()

/** Register the Ory provider's session. Returns the function that removes it. */
export function registerOrySession(session: OrySessionBridge): () => void {
  activeRevalidations.clear()
  orySession = session
  return () => {
    if (orySession === session) {
      orySession = null
      activeRevalidations.clear()
    }
  }
}

async function revalidateOrySession(token: string): Promise<void> {
  if (!orySession) return
  const pending = activeRevalidations.get(token)
  if (pending) return pending

  const revalidation = orySession.revalidate(token).finally(() => {
    if (activeRevalidations.get(token) === revalidation) activeRevalidations.delete(token)
  })
  activeRevalidations.set(token, revalidation)
  return revalidation
}

/** Read the Ory session token directly from SecureStore. */
export async function getAuthToken(): Promise<string | null> {
  return SecureStore.getItemAsync(AUTH_TOKEN_KEY)
}

/** Store the Ory session token in SecureStore. */
export async function setAuthToken(token: string): Promise<void> {
  await SecureStore.setItemAsync(AUTH_TOKEN_KEY, token)
}

/** Remove the Ory session token from SecureStore. */
export async function clearAuthToken(): Promise<void> {
  await SecureStore.deleteItemAsync(AUTH_TOKEN_KEY)
}

/** Store the mock-only API token separately from any Ory session token. */
export async function setMockAuthToken(token: string): Promise<void> {
  await SecureStore.setItemAsync(MOCK_TOKEN_KEY, token)
}

/** Remove the mock-only API token. */
export async function clearMockAuthToken(): Promise<void> {
  await SecureStore.deleteItemAsync(MOCK_TOKEN_KEY)
}

/** Read the token for the configured provider, keeping mock storage isolated. */
export async function getApiAuthToken(): Promise<string | null> {
  const provider = process.env.EXPO_PUBLIC_AUTH_PROVIDER ?? 'mock'
  return SecureStore.getItemAsync(provider === 'mock' ? MOCK_TOKEN_KEY : AUTH_TOKEN_KEY)
}

function normalizedHeaders(input?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {}
  new Headers(input).forEach((value, key) => {
    headers[key] = value
  })
  return headers
}

export function isOryProvider(): boolean {
  return process.env.EXPO_PUBLIC_AUTH_PROVIDER === 'ory'
}

function isBlockedRedirect(error: unknown): boolean {
  if (error instanceof NativeTransportError) return error.kind === 'blocked'
  return error instanceof Error && /redirect/i.test(error.message)
}

function nativeError(error: unknown): ApiError {
  if (error instanceof NativeTransportError) {
    return error.kind === 'configuration'
      ? new ApiError(0, 'Invalid Configuration', ORY_GATEWAY_MESSAGES.invalidBase)
      : new ApiError(0, 'Blocked', ORY_GATEWAY_MESSAGES.blocked)
  }
  if (isBlockedRedirect(error)) {
    return new ApiError(0, 'Blocked', ORY_GATEWAY_MESSAGES.blocked)
  }
  return new ApiError(0, 'Network Error', ORY_GATEWAY_MESSAGES.unavailable)
}

function oryResponseMessage(status: number): string {
  if (status === 401) return ORY_GATEWAY_MESSAGES.rejected
  if (status === 403) return ORY_GATEWAY_MESSAGES.denied
  if (status >= 500) return ORY_GATEWAY_MESSAGES.unavailable
  return ORY_GATEWAY_MESSAGES.incomplete
}

/**
 * Handles API responses. Ory messages never include gateway-provided text;
 * other providers retain the existing API detail behavior.
 */
async function handleResponse<T>(response: Response, ory: boolean): Promise<T> {
  if (!response.ok) {
    if (ory) {
      if (response.status >= 300 && response.status < 400) {
        throw new ApiError(response.status, 'Blocked', ORY_GATEWAY_MESSAGES.blocked)
      }
      throw new ApiError(
        response.status,
        'Ory gateway response',
        oryResponseMessage(response.status)
      )
    }

    const body = (await response.json().catch(() => ({}))) as ErrorResponse
    const detail = Array.isArray(body.detail) ? body.detail.join(', ') : body.detail
    throw new ApiError(response.status, response.statusText, detail ?? body.message)
  }

  if (response.status === 204) {
    return undefined as unknown as T
  }

  return response.json() as Promise<T>
}

/**
 * Type-safe fetch wrapper. Ory credentials go only to the configured HTTPS
 * gateway; other providers retain their existing base URL and bearer behavior.
 */
export async function fetchApi<T>(endpoint: string, options?: RequestInit): Promise<T> {
  const ory = isOryProvider()
  const headers = normalizedHeaders(options?.headers)

  if (ory) {
    const conflictingHeader = Object.keys(headers).some((name) =>
      ['authorization', 'cookie', 'x-session-token'].includes(name.toLowerCase())
    )
    if (conflictingHeader) {
      throw new ApiError(0, 'Blocked', ORY_GATEWAY_MESSAGES.blocked)
    }
  }

  if (!headers['content-type']) headers['content-type'] = 'application/json'

  let url: string
  try {
    url = ory
      ? resolveGatewayRequestUrl(process.env.EXPO_PUBLIC_API_URL, endpoint)
      : `${API_BASE_URL}${endpoint}`
  } catch (error) {
    throw nativeError(error)
  }

  // Ory sends a Bearer only for a session the provider has validated; a token
  // merely left in SecureStore is never sent.
  let token: string | null
  if (ory) {
    token = orySession?.activeToken() ?? null
  } else {
    try {
      token = await getApiAuthToken()
    } catch {
      throw new Error('Unable to read the saved API session')
    }
  }

  if (token) headers.authorization = `Bearer ${token}`

  let response: Response
  if (ory) {
    try {
      const transport = createTrustedNativeFetch(process.env.EXPO_PUBLIC_API_URL)
      response = await transport.fetch(url, {
        ...options,
        headers,
        credentials: 'omit',
        redirect: 'error',
      })
    } catch (error) {
      throw nativeError(error)
    }
  } else {
    response = await fetch(url, { ...options, headers })
  }

  try {
    return await handleResponse<T>(response, ory)
  } catch (error) {
    if (ory && token && error instanceof ApiError && error.status === 401) {
      try {
        await revalidateOrySession(token)
      } catch {
        // Preserve the gateway failure; provider state owns verification feedback.
      }
    }
    throw error
  }
}
