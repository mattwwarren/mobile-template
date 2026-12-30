import { USE_MOCKS } from '@/config'
import { mockUsersApi } from '@/mocks/mock-api'
import { ApiError, fetchApi, isOryProvider } from './client'
import { SELF_DISABLE_OWNER_MESSAGE } from './userMessages'

const realUsersApi = {
  disableMe: async (): Promise<void> => {
    try {
      await fetchApi<void>('/users/me/disable', { method: 'POST' })
    } catch (error) {
      if (isOryProvider() && error instanceof ApiError && error.status === 409) {
        throw new ApiError(error.status, error.statusText, SELF_DISABLE_OWNER_MESSAGE)
      }
      throw error
    }
  },
}

export const usersApi = USE_MOCKS ? mockUsersApi : realUsersApi
