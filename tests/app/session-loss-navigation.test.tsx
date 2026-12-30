// Runs the root session observer against a real Expo Router navigator, so the
// stack a signed-out user can go Back through is the one actually asserted.
// The tabs keep their real `index` route: it shares the `/` URL with the entry
// gate, which is what decides where a signed-out redirect lands.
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
      user: null,
      isSessionCurrent: () => mockSession.authenticated,
      logout: async () => {
        mockSession.authenticated = false
        for (const listener of mockSession.listeners) listener()
      },
    }),
  }
})
jest.mock('@/realtime', () => ({
  SocketProvider: ({ children }: { children: unknown }) => children,
}))

import { QueryClientProvider } from '@tanstack/react-query'
import { router, Stack } from 'expo-router'
import { fireEvent, renderRouter, screen } from 'expo-router/testing-library'
import { act } from 'react'
import { Text } from 'react-native'
import { AuthSessionObserver, queryClient } from '../../app/_layout'
import SettingsScreen from '../../app/(tabs)/settings'

function Layout() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthSessionObserver />
      <Stack />
    </QueryClientProvider>
  )
}

const Screen = () => <Text>screen</Text>
const Login = () => <Text>login screen</Text>
const Dashboard = () => <Text>dashboard screen</Text>

const routes = {
  _layout: Layout,
  index: Screen,
  '(auth)/login': Login,
  '(tabs)/_layout': () => <Stack />,
  '(tabs)/index': Dashboard,
  '(tabs)/settings': SettingsScreen,
  'items/[id]': Screen,
  'items/create': Screen,
}

function expectSignedOutOnLogin(app: { getPathname(): string }): void {
  expect(app.getPathname()).toBe('/login')
  expect(screen.getByText('login screen')).toBeTruthy()
  expect(screen.queryByText('dashboard screen')).toBeNull()
  expect(router.canGoBack()).toBe(false)
}

beforeEach(() => {
  mockSession.authenticated = true
})

it.each([
  '/settings',
  '/items/1',
  '/items/create',
])('lands on login with nothing to go Back to when the session ends on %s', async (route) => {
  // The pathname getters sit on the returned promise, not on what it resolves to.
  const app = renderRouter(routes, { initialUrl: '/' })
  await app
  await act(async () => router.push(route))
  expect(app.getPathname()).toBe(route)

  await act(async () => {
    mockSession.authenticated = false
    for (const listener of mockSession.listeners) listener()
  })

  expectSignedOutOnLogin(app)
})

// The root observer handles Sign Out for every provider.
it('lands on login after Sign Out from Settings', async () => {
  const app = renderRouter(routes, { initialUrl: '/settings' })
  await app

  await act(async () => {
    fireEvent.press(screen.getByText('Sign Out'))
  })

  expectSignedOutOnLogin(app)
})
