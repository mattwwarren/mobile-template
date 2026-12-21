import { createPaginatedItems } from '@/mocks/factories/items'

type IsolatedApiClient = typeof import('@/api/client') & { fetchApi: jest.Mock }

// mock-api uses createItem/createItemList for state and createDashboardStats for aggregates;
// this suite uses createPaginatedItems for the real-API response. Dashboard expectations
// derive from the selected API's current list after each mutation.
describe('itemsApi mock/real switch', () => {
  it('routes to the real, fetchApi-backed implementation when USE_MOCKS is false', async () => {
    const response = createPaginatedItems(1, 10, 0)
    const mockFetchApi = jest.fn().mockResolvedValue(response)
    let request: (() => Promise<unknown>) | undefined
    let isolatedFetchApi: jest.Mock | undefined

    jest.isolateModules(() => {
      jest.mock('@/config', () => ({ USE_MOCKS: false }))
      jest.mock('@/api/client', () => {
        const actual = jest.requireActual('@/api/client')
        return { ...actual, fetchApi: mockFetchApi }
      })
      const { itemsApi } = require('@/api/items') as typeof import('@/api/items')
      const client = jest.requireMock('@/api/client') as IsolatedApiClient
      isolatedFetchApi = client.fetchApi
      request = () => itemsApi.list()
    })

    if (!request || !isolatedFetchApi) throw new Error('Expected isolated API modules to load')
    await expect(request()).resolves.toEqual(response)
    expect(isolatedFetchApi).toHaveBeenCalledWith('/items?page=1&size=10')
  })

  it('routes mock state operations and dashboard totals through the selected API', async () => {
    const mockFetchApi = jest.fn()
    let runChecks: (() => Promise<void>) | undefined
    let isolatedFetchApi: jest.Mock | undefined

    jest.isolateModules(() => {
      jest.mock('@/config', () => ({ USE_MOCKS: true }))
      jest.mock('@/api/client', () => {
        const actual = jest.requireActual('@/api/client')
        return { ...actual, fetchApi: mockFetchApi }
      })
      const { itemsApi } = require('@/api/items') as typeof import('@/api/items')
      const mockApi = require('@/mocks/mock-api') as typeof import('@/mocks/mock-api')
      const { mockItemsApi, resetMockApi } = mockApi
      const client = jest.requireMock('@/api/client') as IsolatedApiClient

      isolatedFetchApi = client.fetchApi
      resetMockApi()
      expect(itemsApi).toBe(mockItemsApi)

      const expectDashboardToMatchCurrentItems = async () => {
        const currentItems = await itemsApi.list({ page: 1, size: 100 })
        const stats = await itemsApi.dashboardStats()

        expect(stats).toEqual({
          total_items: currentItems.total,
          active_items: currentItems.items.filter((item) => item.status === 'active').length,
          archived_items: currentItems.items.filter((item) => item.status === 'archived').length,
        })

        return stats
      }

      runChecks = async () => {
        const initialItems = await itemsApi.list({ page: 1, size: 100 })
        expect(initialItems.total).toBe(25)
        await expectDashboardToMatchCurrentItems()

        const createdItem = await itemsApi.create({
          title: 'Created mock item',
          description: 'Created mock description',
        })
        expect(createdItem.title).toBe('Created mock item')
        expect((await itemsApi.get(createdItem.id)).id).toBe(createdItem.id)
        expect((await expectDashboardToMatchCurrentItems()).total_items).toBe(26)

        const updatedItem = await itemsApi.update(createdItem.id, {
          title: 'Updated mock item',
          description: 'Updated mock description',
          status: 'archived',
        })
        expect(updatedItem).toMatchObject({
          id: createdItem.id,
          title: 'Updated mock item',
          description: 'Updated mock description',
          status: 'archived',
        })
        await expectDashboardToMatchCurrentItems()

        await itemsApi.delete(createdItem.id)
        const remainingItems = await itemsApi.list({ page: 1, size: 100 })
        expect(remainingItems.total).toBe(25)
        expect(remainingItems.items.some((item) => item.id === createdItem.id)).toBe(false)
        expect((await expectDashboardToMatchCurrentItems()).total_items).toBe(25)
      }
    })

    if (!runChecks || !isolatedFetchApi) throw new Error('Expected isolated API modules to load')
    await runChecks()
    expect(isolatedFetchApi).not.toHaveBeenCalled()
  })

  it('uses ApiError for missing IDs in mock get and update operations', async () => {
    const mockFetchApi = jest.fn()
    let runChecks: (() => Promise<void>) | undefined
    let isolatedFetchApi: jest.Mock | undefined

    jest.isolateModules(() => {
      jest.mock('@/config', () => ({ USE_MOCKS: true }))
      jest.mock('@/api/client', () => {
        const actual = jest.requireActual('@/api/client')
        return { ...actual, fetchApi: mockFetchApi }
      })
      const { itemsApi } = require('@/api/items') as typeof import('@/api/items')
      const mockApi = require('@/mocks/mock-api') as typeof import('@/mocks/mock-api')
      const client = jest.requireMock('@/api/client') as IsolatedApiClient
      const { ApiError } = client

      isolatedFetchApi = client.fetchApi
      mockApi.resetMockApi()
      runChecks = async () => {
        const getError = await itemsApi
          .get('__missing_mock_item__')
          .catch((error: unknown) => error)
        expect(getError).toBeInstanceOf(ApiError)
        expect(getError).toMatchObject({ status: 404, statusText: 'Not Found' })

        const updateError = await itemsApi
          .update('__missing_mock_item__', { title: 'Missing mock item' })
          .catch((error: unknown) => error)
        expect(updateError).toBeInstanceOf(ApiError)
        expect(updateError).toMatchObject({ status: 404, statusText: 'Not Found' })
      }
    })

    if (!runChecks || !isolatedFetchApi) throw new Error('Expected isolated API modules to load')
    await runChecks()
    expect(isolatedFetchApi).not.toHaveBeenCalled()
  })

  it('exports only USE_MOCKS and compares the environment value exactly', () => {
    jest.isolateModules(() => {
      const config = jest.requireActual('@/config') as { USE_MOCKS: boolean }

      expect(Object.keys(config)).toEqual(['USE_MOCKS'])
      expect(typeof config.USE_MOCKS).toBe('boolean')
      expect(config.USE_MOCKS).toBe(process.env.EXPO_PUBLIC_USE_MOCKS === 'true')
    })
  })
})
