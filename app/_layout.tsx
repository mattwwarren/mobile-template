import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { router, Stack } from 'expo-router'
import { useEffect, useRef } from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { ApiError } from '@/api/client'
import { AuthProvider, useAuth } from '@/auth'
import { SocketProvider } from '@/realtime'

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60 * 5, // 5 min
      gcTime: 1000 * 60 * 10, // 10 min
      retry: (failureCount, error) => {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403))
          return false
        return failureCount < 3
      },
      refetchOnWindowFocus: false, // not applicable on mobile but explicit
    },
  },
})

export function AuthSessionObserver() {
  const { isAuthenticated } = useAuth()
  const wasAuthenticated = useRef(false)
  const transitioned = useRef(false)

  useEffect(() => {
    if (isAuthenticated) {
      wasAuthenticated.current = true
      transitioned.current = false
      return
    }
    if (wasAuthenticated.current && !transitioned.current) {
      wasAuthenticated.current = false
      transitioned.current = true
      queryClient.clear()
      // replace() swaps only the top route, so pushed screens would leave the tabs behind it.
      if (router.canDismiss()) router.dismissAll()
      // Not `/`: the tabs' index shares that URL and wins from inside the tabs,
      // which would leave the signed-out user on the dashboard.
      router.replace('/(auth)/login')
    }
  }, [isAuthenticated])

  return null
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <AuthSessionObserver />
          <SocketProvider>
            <Stack screenOptions={{ headerShown: false }} />
          </SocketProvider>
        </AuthProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  )
}
