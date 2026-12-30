import * as SecureStore from 'expo-secure-store'
import { useEffect } from 'react'

import { clearMockAuthToken, setMockAuthToken } from '@/api/client'
import type { AuthProviderImplementation, AuthState, AuthUser } from '../types'
import { createExternalAuthStore } from './createExternalStore'
import { createStorageQueue } from './createStorageQueue'

const MOCK_USER_KEY = 'mock_auth_user'
const MOCK_TOKEN = 'mock-dev-token'
const RESTORE_FAILED_MESSAGE = 'Unable to read your saved mock session. Please try again.'
const LOGIN_SAVE_FAILED_MESSAGE =
  'Unable to save your mock session on this device. Please try again.'
const LOGOUT_CLEANUP_FAILED_MESSAGE =
  'Signed out on this device, but saved mock credentials could not be removed.'

const DEFAULT_USER: AuthUser = {
  id: '1',
  email: 'dev@example.com',
  name: 'Dev User',
}

export function createMockProvider(): AuthProviderImplementation {
  const store = createExternalAuthStore()
  const serializeStorage = createStorageQueue()
  let sessionGeneration = 0
  // The generation that published or retained the current user. It lags
  // sessionGeneration while a login or logout is still pending.
  let publishedGeneration = 0
  // A logout newer than publishedGeneration has ended the user still in the store,
  // even if a later login superseded it before it could publish that.
  let logoutGeneration = 0
  let restorationStarted = false

  async function restore(generation: number): Promise<void> {
    let stored: string | null
    try {
      stored = await SecureStore.getItemAsync(MOCK_USER_KEY)
    } catch {
      if (generation === sessionGeneration) {
        store.setState({
          user: null,
          isLoading: false,
          error: new Error(RESTORE_FAILED_MESSAGE),
        })
      }
      return
    }

    if (generation !== sessionGeneration) return
    if (stored === null) {
      store.setState({ user: null, isLoading: false, error: null })
      return
    }

    let user: AuthUser
    try {
      user = JSON.parse(stored) as AuthUser
    } catch {
      if (generation === sessionGeneration) {
        store.setState({
          user: null,
          isLoading: false,
          error: new Error(RESTORE_FAILED_MESSAGE),
        })
      }
      return
    }

    try {
      const current = await serializeStorage(async () => {
        if (generation !== sessionGeneration) return false
        await setMockAuthToken(MOCK_TOKEN)
        return generation === sessionGeneration
      })
      if (current && generation === sessionGeneration) {
        publishedGeneration = generation
        store.setState({ user, isLoading: false, error: null })
      }
    } catch {
      if (generation === sessionGeneration) {
        store.setState({
          user: null,
          isLoading: false,
          error: new Error(RESTORE_FAILED_MESSAGE),
        })
      }
    }
  }

  const useAuthState = (): AuthState => {
    'use no memo'
    // React Compiler treats the factory's mutable variables as constants: it hoists
    // the effect out of their scope and reads the live generation as the snapshot.
    const state = store.useStore()

    useEffect(() => {
      if (restorationStarted) return
      restorationStarted = true
      const generation = sessionGeneration
      void restore(generation)
    }, [])

    const snapshotGeneration = publishedGeneration
    const isSessionCurrent = () =>
      state.user !== null &&
      snapshotGeneration === sessionGeneration &&
      store.getSnapshot().user !== null

    return {
      user: state.user,
      isAuthenticated: state.user !== null,
      isSessionCurrent,
      isLoading: state.isLoading,
      error: state.error,
    }
  }

  const login = async (credentials?: { email?: string; password?: string }) => {
    const generation = ++sessionGeneration
    const user: AuthUser = {
      ...DEFAULT_USER,
      email: credentials?.email ?? DEFAULT_USER.email,
    }
    store.setState({ error: null, isLoading: true })

    try {
      const current = await serializeStorage(async () => {
        if (generation !== sessionGeneration) return false
        await SecureStore.setItemAsync(MOCK_USER_KEY, JSON.stringify(user))
        await setMockAuthToken(MOCK_TOKEN)
        return generation === sessionGeneration
      })
      if (current && generation === sessionGeneration) {
        publishedGeneration = generation
        store.setState({ user, error: null, isLoading: false })
      }
    } catch {
      if (generation === sessionGeneration) {
        const loggedOut = logoutGeneration > publishedGeneration
        publishedGeneration = generation
        store.setState({
          ...(loggedOut ? { user: null } : {}),
          error: new Error(LOGIN_SAVE_FAILED_MESSAGE),
          isLoading: false,
        })
        throw new Error(LOGIN_SAVE_FAILED_MESSAGE)
      }
    }
  }

  const logout = async () => {
    const generation = ++sessionGeneration
    logoutGeneration = generation
    await serializeStorage(async () => {
      let failed = false
      try {
        await SecureStore.deleteItemAsync(MOCK_USER_KEY)
      } catch {
        failed = true
      }
      try {
        await clearMockAuthToken()
      } catch {
        failed = true
      }

      if (generation === sessionGeneration) {
        store.setState({
          user: null,
          isLoading: false,
          error: failed ? new Error(LOGOUT_CLEANUP_FAILED_MESSAGE) : null,
        })
      }
    })
  }

  return { useAuthState, login, logout }
}
