/**
 * Runs storage operations one at a time, in call order, so a stale write cannot
 * land after a later login or logout. A rejected operation does not block the queue.
 */
export function createStorageQueue() {
  let storageQueue: Promise<void> = Promise.resolve()

  return function serializeStorage<T>(operation: () => Promise<T>): Promise<T> {
    const result = storageQueue.then(operation, operation)
    storageQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}
