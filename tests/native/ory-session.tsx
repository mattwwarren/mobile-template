import { useEffect, useRef, useState } from 'react'
import { Text, View } from 'react-native'

import { ApiError, fetchApi } from '@/api/client'
import { useAuth } from '@/auth'

type GatePhase =
  | 'waiting_for_session'
  | 'identity_mismatch'
  | 'authorized_first'
  | 'service_denied'
  | 'authorized_after_denial'
  | 'request_failed'

export default function OrySessionGateScreen() {
  const { isAuthenticated, isLoading, user } = useAuth()
  const [phase, setPhase] = useState<GatePhase>('waiting_for_session')
  const checkedIdentity = useRef<string | null>(null)

  useEffect(() => {
    const expectedIdentity = process.env.EXPO_PUBLIC_ORY_GATE_EXPECTED_IDENTITY_ID
    const protectedPath = process.env.EXPO_PUBLIC_ORY_GATE_PROTECTED_PATH
    const deniedPath = process.env.EXPO_PUBLIC_ORY_GATE_DENIED_PATH
    if (isLoading || !isAuthenticated || !user || checkedIdentity.current === user.id) return

    checkedIdentity.current = user.id
    if (!expectedIdentity || user.id !== expectedIdentity || !protectedPath || !deniedPath) {
      setPhase('identity_mismatch')
      return
    }

    let cancelled = false
    const runScenario = async () => {
      try {
        await fetchApi<unknown>(protectedPath)
        if (cancelled) return
        setPhase('authorized_first')
      } catch {
        if (!cancelled) setPhase('request_failed')
        return
      }

      try {
        await fetchApi<unknown>(deniedPath)
        if (!cancelled) setPhase('request_failed')
        return
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 403) {
          if (!cancelled) setPhase('request_failed')
          return
        }
        if (error.message !== 'You do not have permission to perform this action.') {
          if (!cancelled) setPhase('request_failed')
          return
        }
        if (!cancelled) setPhase('service_denied')
      }

      try {
        await fetchApi<unknown>(protectedPath)
        if (!cancelled) setPhase('authorized_after_denial')
      } catch {
        if (!cancelled) setPhase('request_failed')
      }
    }

    void runScenario()
    return () => {
      cancelled = true
    }
  }, [isAuthenticated, isLoading, user])

  return (
    <View accessibilityLabel="Ory integration phase">
      <Text testID="ory-gate-phase">ORY_GATE_PHASE:{phase}</Text>
    </View>
  )
}
