import type { FrontendApi, Session } from '@ory/client-fetch'

import { clearAuthToken, getAuthToken, registerOrySession, setAuthToken } from '@/api/client'
import { createOrySdkFetch, NativeTransportError } from '@/api/nativeTransport'
import type { AuthProviderImplementation, AuthState, AuthUser } from '../types'
import { createExternalAuthStore } from './createExternalStore'

const SDK_MISSING_MESSAGE =
  'Ory SDK (@ory/client-fetch) is not installed correctly. Run: npm install --save-exact @ory/client-fetch@1.22.66'
const SDK_URL_REQUIRED_MESSAGE =
  'EXPO_PUBLIC_ORY_SDK_URL environment variable is required for Ory authentication'
const SDK_URL_INVALID_MESSAGE = 'EXPO_PUBLIC_ORY_SDK_URL must be a trusted HTTPS base URL.'
const DISABLED_ACCOUNT_MESSAGE = 'Your account is disabled. Contact your administrator.'
const INVALID_CREDENTIALS_MESSAGE = 'Invalid email or password'
const SIGN_IN_UNAVAILABLE_MESSAGE = 'Sign-in is temporarily unavailable. Please try again.'
const SIGN_IN_FAILED_MESSAGE = 'Unable to sign in. Please try again.'
const SESSION_SAVE_FAILED_MESSAGE = 'Unable to save your session on this device. Please try again.'
const SESSION_DENIED_MESSAGE = 'Access to your session was denied. Contact your administrator.'
const SESSION_VERIFY_UNAVAILABLE_MESSAGE =
  'Unable to verify your session right now. Please try again.'
const SESSION_VERIFY_FAILED_MESSAGE = 'Unable to verify your session. Please try again.'
const SESSION_READ_FAILED_MESSAGE = 'Unable to read your saved session. Please try again.'
const SESSION_ENDED_MESSAGE = 'Your session has ended. Please sign in again.'
const SESSION_CLEANUP_FAILED_MESSAGE =
  'Your session has ended, but the saved session could not be removed from this device.'
const LOGOUT_UNCONFIRMED_MESSAGE =
  'Signed out on this device. Your session may still be active on the server.'
const LOGOUT_REVOKED_LOCAL_FAILED_MESSAGE =
  'Your session was revoked, but the saved session could not be removed from this device.'
const LOGOUT_INCOMPLETE_MESSAGE =
  'Sign-out is incomplete. Your session may still be active on the server and saved on this device.'
const LOGOUT_EMPTY_LOCAL_FAILED_MESSAGE = 'The saved session could not be removed from this device.'

const store = createExternalAuthStore()

class InvalidSessionError extends Error {}

type OrySdk = typeof import('@ory/client-fetch')

function getOryConfig(): { sdkUrl: string } {
  const sdkUrl = process.env.EXPO_PUBLIC_ORY_SDK_URL
  if (!sdkUrl) throw new Error(SDK_URL_REQUIRED_MESSAGE)

  try {
    createOrySdkFetch(sdkUrl)
  } catch {
    throw new Error(SDK_URL_INVALID_MESSAGE)
  }

  return { sdkUrl: sdkUrl.replace(/\/+$/, '') }
}

function isOrySdk(value: unknown): value is OrySdk {
  if (!isRecord(value)) return false
  return (
    typeof value.Configuration === 'function' &&
    typeof value.FrontendApi === 'function' &&
    typeof value.ResponseError === 'function'
  )
}

function createOryClient(): FrontendApi {
  const { sdkUrl } = getOryConfig()
  let loaded: unknown
  try {
    loaded = require('@ory/client-fetch') as unknown
  } catch {
    console.error(SDK_MISSING_MESSAGE)
    throw new Error(SDK_MISSING_MESSAGE)
  }
  if (!isOrySdk(loaded)) {
    console.error(SDK_MISSING_MESSAGE)
    throw new Error(SDK_MISSING_MESSAGE)
  }

  return new loaded.FrontendApi(
    new loaded.Configuration({ basePath: sdkUrl, fetchApi: createOrySdkFetch(sdkUrl) })
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function responseStatus(error: unknown): number | null {
  if (isRecord(error) && isRecord(error.response) && typeof error.response.status === 'number') {
    return error.response.status
  }
  return null
}

function hasNetworkFailure(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (isRecord(error) && typeof error.name === 'string' && error.name === 'FetchError')
  )
}

async function responseBody(error: unknown): Promise<unknown> {
  if (!isRecord(error) || !isRecord(error.response) || typeof error.response.json !== 'function') {
    return null
  }
  try {
    return await (error.response.json as () => Promise<unknown>).call(error.response)
  } catch {
    return null
  }
}

function isDisabledIdentityBody(body: unknown): boolean {
  if (!isRecord(body) || !isRecord(body.error)) return false
  return (
    body.error.message === 'identity is disabled' &&
    body.error.reason === 'This account was disabled.'
  )
}

function safeConfigOrInstallMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  if (
    [SDK_MISSING_MESSAGE, SDK_URL_REQUIRED_MESSAGE, SDK_URL_INVALID_MESSAGE].includes(error.message)
  ) {
    return error.message
  }
  if (error instanceof NativeTransportError && error.kind === 'configuration') {
    return SDK_URL_INVALID_MESSAGE
  }
  return null
}

function toAuthUser(session: Session): AuthUser {
  const identity: unknown = session.identity
  if (!isRecord(identity) || typeof identity.id !== 'string' || identity.id.length === 0) {
    throw new InvalidSessionError()
  }

  const traits = isRecord(identity.traits) ? identity.traits : {}
  const email = typeof traits.email === 'string' ? traits.email : ''
  const nameTraits = isRecord(traits.name) ? traits.name : {}
  const name = [nameTraits.first, nameTraits.last]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')

  return name ? { id: identity.id, email, name } : { id: identity.id, email }
}

function verificationError(error: unknown): Error {
  const safeMessage = safeConfigOrInstallMessage(error)
  if (safeMessage) return new Error(safeMessage)
  if (responseStatus(error) === 403) return new Error(SESSION_DENIED_MESSAGE)
  if (responseStatus(error) !== null && (responseStatus(error) as number) >= 500) {
    return new Error(SESSION_VERIFY_UNAVAILABLE_MESSAGE)
  }
  if (hasNetworkFailure(error)) return new Error(SESSION_VERIFY_UNAVAILABLE_MESSAGE)
  return new Error(SESSION_VERIFY_FAILED_MESSAGE)
}

function loginError(error: unknown, isPasswordSubmission: boolean, body: unknown): Error {
  if (error instanceof Error && error.message === SESSION_SAVE_FAILED_MESSAGE) {
    return new Error(SESSION_SAVE_FAILED_MESSAGE)
  }
  const safeMessage = safeConfigOrInstallMessage(error)
  if (safeMessage) return new Error(safeMessage)
  if (responseStatus(error) === 401 && isDisabledIdentityBody(body)) {
    return new Error(DISABLED_ACCOUNT_MESSAGE)
  }
  if (isPasswordSubmission && responseStatus(error) === 400) {
    return new Error(INVALID_CREDENTIALS_MESSAGE)
  }
  const status = responseStatus(error)
  if ((status !== null && status >= 500) || hasNetworkFailure(error)) {
    return new Error(SIGN_IN_UNAVAILABLE_MESSAGE)
  }
  return new Error(SIGN_IN_FAILED_MESSAGE)
}

let sessionGeneration = 0
let activeSessionToken: string | null = null
let storageQueue: Promise<void> = Promise.resolve()

function serializeStorage<T>(operation: () => Promise<T>): Promise<T> {
  const result = storageQueue.then(operation, operation)
  storageQueue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

async function persistToken(token: string, generation: number): Promise<boolean> {
  return serializeStorage(async () => {
    if (generation !== sessionGeneration) return false
    await setAuthToken(token)
    if (generation !== sessionGeneration) {
      const stored = await getAuthToken().catch(() => null)
      if (stored === token && activeSessionToken !== token) {
        await clearAuthToken().catch(() => undefined)
      }
      return false
    }
    activeSessionToken = token
    return true
  })
}

async function clearMatchingToken(
  token: string,
  generation: number
): Promise<'cleared' | 'failed' | 'stale'> {
  return serializeStorage(async () => {
    if (generation !== sessionGeneration || activeSessionToken !== token) return 'stale'
    let stored: string | null
    try {
      stored = await getAuthToken()
    } catch {
      return 'failed'
    }
    if (generation !== sessionGeneration || activeSessionToken !== token) return 'stale'
    if (stored === token) {
      try {
        await clearAuthToken()
      } catch {
        return 'failed'
      }
    }
    if (generation !== sessionGeneration || activeSessionToken !== token) return 'stale'
    activeSessionToken = null
    return 'cleared'
  })
}

async function invalidateSession(
  token: string,
  generation: number,
  message: string | null
): Promise<void> {
  const cleared = await clearMatchingToken(token, generation)
  if (cleared === 'stale' || generation !== sessionGeneration) return
  activeSessionToken = null
  store.setState({
    user: null,
    isLoading: false,
    error:
      cleared === 'failed'
        ? new Error(SESSION_CLEANUP_FAILED_MESSAGE)
        : message
          ? new Error(message)
          : null,
  })
}

async function checkSession(): Promise<void> {
  const generation = sessionGeneration
  store.setState({ isLoading: true, error: null })

  let token: string | null
  try {
    token = await getAuthToken()
  } catch {
    if (generation === sessionGeneration) {
      activeSessionToken = null
      store.setState({
        user: null,
        isLoading: false,
        error: new Error(SESSION_READ_FAILED_MESSAGE),
      })
    }
    return
  }
  if (generation !== sessionGeneration) return
  activeSessionToken = token
  if (!token) {
    store.setState({ user: null, isLoading: false, error: null })
    return
  }

  let client: FrontendApi
  try {
    client = createOryClient()
  } catch (error) {
    if (generation === sessionGeneration) {
      store.setState({ user: null, isLoading: false, error: verificationError(error) })
    }
    return
  }

  let session: Session
  try {
    session = await client.toSession({ xSessionToken: token })
  } catch (error) {
    if (generation !== sessionGeneration) return
    if (responseStatus(error) === 401) {
      await invalidateSession(token, generation, null)
      return
    }
    store.setState({ user: null, isLoading: false, error: verificationError(error) })
    return
  }

  if (generation !== sessionGeneration) return
  if (session.active === false) {
    await invalidateSession(token, generation, null)
    return
  }

  try {
    store.setState({ user: toAuthUser(session), isLoading: false, error: null })
  } catch {
    store.setState({
      user: null,
      isLoading: false,
      error: new Error(SESSION_VERIFY_FAILED_MESSAGE),
    })
  }
}

async function revalidateSession(token: string): Promise<void> {
  const generation = sessionGeneration
  if (activeSessionToken !== token) return

  let client: FrontendApi
  try {
    client = createOryClient()
  } catch (error) {
    if (generation === sessionGeneration && activeSessionToken === token) {
      store.setState({ error: verificationError(error) })
    }
    return
  }

  let session: Session
  try {
    session = await client.toSession({ xSessionToken: token })
  } catch (error) {
    if (generation !== sessionGeneration || activeSessionToken !== token) return
    if (responseStatus(error) === 401) {
      await invalidateSession(token, generation, SESSION_ENDED_MESSAGE)
      return
    }
    store.setState({ error: verificationError(error) })
    return
  }

  if (generation !== sessionGeneration || activeSessionToken !== token) return
  if (session.active === false) {
    await invalidateSession(token, generation, SESSION_ENDED_MESSAGE)
    return
  }

  try {
    store.setState({ user: toAuthUser(session), error: null, isLoading: false })
  } catch {
    store.setState({ error: new Error(SESSION_VERIFY_FAILED_MESSAGE) })
  }
}

async function login(credentials?: { email?: string; password?: string }): Promise<void> {
  const generation = ++sessionGeneration
  store.setState({ error: null })
  const identifier = credentials?.email
  const password = credentials?.password
  if (!identifier || !password) {
    const error = new Error('Email and password are required')
    store.setState({ error })
    throw error
  }

  let isPasswordSubmission = false
  try {
    const client = createOryClient()
    const flow = await client.createNativeLoginFlow()
    if (!isRecord(flow) || typeof flow.id !== 'string' || flow.id.length === 0) {
      throw new InvalidSessionError()
    }

    isPasswordSubmission = true
    const result = await client.updateLoginFlow({
      flow: flow.id,
      updateLoginFlowBody: { method: 'password', identifier, password },
    })
    if (
      !isRecord(result) ||
      typeof result.session_token !== 'string' ||
      result.session_token.trim().length === 0 ||
      !isRecord(result.session)
    ) {
      throw new InvalidSessionError()
    }

    const session = result.session as Session
    if (session.active === false) throw new InvalidSessionError()
    const user = toAuthUser(session)
    let saved: boolean
    try {
      saved = await persistToken(result.session_token, generation)
    } catch {
      throw new Error(SESSION_SAVE_FAILED_MESSAGE)
    }
    if (!saved || generation !== sessionGeneration) return
    store.setState({ user, error: null, isLoading: false })
  } catch (error) {
    if (generation !== sessionGeneration) return
    const body = responseStatus(error) === 401 ? await responseBody(error) : null
    const safeError =
      error instanceof InvalidSessionError
        ? new Error(SIGN_IN_FAILED_MESSAGE)
        : loginError(error, isPasswordSubmission, body)
    store.setState({ error: safeError, isLoading: false })
    throw safeError
  }
}

async function logout(): Promise<void> {
  const generation = ++sessionGeneration
  activeSessionToken = null
  let token: string | null = null
  let tokenRead = true
  let serverRevoked = false

  try {
    token = await getAuthToken()
  } catch {
    tokenRead = false
  }

  if (tokenRead && !token) serverRevoked = true
  if (token && generation === sessionGeneration) {
    try {
      const client = createOryClient()
      await client.performNativeLogout({ performNativeLogoutBody: { session_token: token } })
      serverRevoked = true
    } catch {
      console.error('Ory logout failed; clearing local session anyway')
    }
  }

  let locallyCleared = false
  try {
    locallyCleared = await serializeStorage(async () => {
      if (generation !== sessionGeneration) return false
      await clearAuthToken()
      if (generation === sessionGeneration) activeSessionToken = null
      return generation === sessionGeneration
    })
  } catch {
    locallyCleared = false
  }

  if (generation !== sessionGeneration) return
  let message: string | null = null
  if (!locallyCleared) {
    if (serverRevoked && token) message = LOGOUT_REVOKED_LOCAL_FAILED_MESSAGE
    else if (tokenRead && !token) message = LOGOUT_EMPTY_LOCAL_FAILED_MESSAGE
    else message = LOGOUT_INCOMPLETE_MESSAGE
  } else if (!serverRevoked) {
    message = LOGOUT_UNCONFIRMED_MESSAGE
  }

  store.setState({
    user: null,
    isLoading: false,
    error: message ? new Error(message) : null,
  })
}

let initialized = false
let unregisterSession: (() => void) | null = null

function ensureInitialized(): void {
  if (initialized) return
  initialized = true
  unregisterSession = registerOrySession({
    activeToken: () => (store.getSnapshot().user ? activeSessionToken : null),
    revalidate: revalidateSession,
  })
  void checkSession()
}

/** Native Ory auth: password flow + SecureStore token + X-Session-Token whoami. */
export function createOryProvider(): AuthProviderImplementation {
  ensureInitialized()

  const useAuthState = (): AuthState => {
    const state = store.useStore()
    const snapshotGeneration = sessionGeneration
    const snapshotToken = activeSessionToken
    const isSessionCurrent = () =>
      state.user !== null &&
      snapshotGeneration === sessionGeneration &&
      snapshotToken !== null &&
      snapshotToken === activeSessionToken &&
      store.getSnapshot().user !== null

    return {
      user: state.user,
      isAuthenticated: state.user !== null,
      isSessionCurrent,
      isLoading: state.isLoading,
      error: state.error,
    }
  }

  return { useAuthState, login, logout }
}

export function resetOryAuth(): void {
  sessionGeneration += 1
  activeSessionToken = null
  unregisterSession?.()
  unregisterSession = null
  store.reset()
  initialized = false
}
