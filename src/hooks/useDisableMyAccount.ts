import { useMutation } from '@tanstack/react-query'
import { useCallback } from 'react'

import { usersApi } from '@/api/users'
import { useAuth } from '@/auth'

interface DisableSubmission {
  isSessionCurrent: () => boolean
  logout: () => Promise<void>
}

export function useDisableMyAccount() {
  const { isSessionCurrent, logout } = useAuth()
  const mutation = useMutation<void, Error, DisableSubmission>({
    mutationFn: async (submission) => {
      if (!submission.isSessionCurrent()) return
      await usersApi.disableMe()
    },
    onSuccess: (_result, submission) => {
      if (!submission.isSessionCurrent()) return
      return submission.logout()
    },
    retry: false,
  })

  const disable = useCallback(
    () => mutation.mutateAsync({ isSessionCurrent, logout }),
    [isSessionCurrent, logout, mutation.mutateAsync]
  )

  const error = mutation.error && mutation.variables?.isSessionCurrent() ? mutation.error : null

  return { disable, error, isPending: mutation.isPending }
}
