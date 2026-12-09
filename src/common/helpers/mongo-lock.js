async function acquireLock (locker, resource, logger) {
  const lock = await locker.lock(resource)
  if (!lock) {
    if (logger) {
      logger.error(`Failed to acquire lock for ${resource}`)
    }
    return null
  }
  return lock
}

async function requireLock (locker, resource) {
  const lock = await locker.lock(resource)
  if (!lock) {
    throw new Error(`Failed to acquire lock for ${resource}`)
  }
  return lock
}

/**
 * Acquires a lock, retrying while someone else holds it. `mongo-locks` never
 * waits - `lock()` returns null straight away - so serialising concurrent
 * callers (rather than failing the loser) needs an explicit retry.
 * @param {import('mongo-locks').LockManager} locker
 * @param {string} resource
 * @param {{attempts?: number, delayMs?: number}} [options]
 */
function acquireLockWithRetry (
  locker,
  resource,
  { attempts = 50, delayMs = 100 } = {}
) {
  return attemptLock(locker, resource, attempts, delayMs)
}

async function attemptLock (locker, resource, attemptsLeft, delayMs) {
  if (attemptsLeft <= 0) {
    throw new Error(`Failed to acquire lock for ${resource}`)
  }

  const lock = await locker.lock(resource)

  if (lock) {
    return lock
  }

  await new Promise((resolve) => setTimeout(resolve, delayMs))

  return attemptLock(locker, resource, attemptsLeft - 1, delayMs)
}

export {
  acquireLock,
  requireLock,
  acquireLockWithRetry
}
