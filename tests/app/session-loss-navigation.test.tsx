// Runs the root session observer against a real Expo Router navigator, so the
// stack a signed-out user can go Back through is the one actually asserted.
const mockSession = { authenticated: true, listeners: new Set<() => void>() }

jest.mock('@/auth', () => {
  const { useSyncExternalStore } = require('react')
  return {
    AuthProvider: ({ children }: { children: unknown }) => children,
    useAuth: () => ({
      isAuthenticated: useSyncExternalStore(
        (listener: () => void) => {
          mockSession.listeners.add(listener)
          return () => mockSession.listeners.delete(listener)
        },
        () => mockSession.authenticated
      ),
    }),
  }
})
jest.mock('@/realtime', () => ({
  SocketProvider: ({ children }: { children: unknown }) => children,
}))

import { router, Stack } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { act } from 'react'
import { Text } from 'react-native'

import { AuthSessionObserver } from '../../app/_layout'

function Layout() {
  return (
    <>
      <AuthSessionObserver />
      <Stack />
    </>
  )
}

const Screen = () => <Text>screen</Text>

beforeEach(() => {
  mockSession.authenticated = true
})

it.each([
  '/items/1',
  '/items/create',
])('leaves nothing to go Back to when the session ends on %s', async (route) => {
  // The pathname getters sit on the returned promise, not on what it resolves to.
  const app = renderRouter(
    {
      _layout: Layout,
      index: Screen,
      '(tabs)/home': Screen,
      'items/[id]': Screen,
      'items/create': Screen,
    },
    { initialUrl: '/home' }
  )
  await app
  await act(async () => router.push(route))
  expect(app.getPathname()).toBe(route)
  expect(router.canGoBack()).toBe(true)

  await act(async () => {
    mockSession.authenticated = false
    for (const listener of mockSession.listeners) listener()
  })

  expect(app.getPathname()).toBe('/')
  expect(router.canGoBack()).toBe(false)
})
