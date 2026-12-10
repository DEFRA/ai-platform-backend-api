import {
  acquireLock,
  requireLock,
  acquireLockWithRetry
} from '../../../../src/common/helpers/mongo-lock.js'

describe('locking a resource', () => {
  let locker
  let logger

  beforeEach(() => {
    locker = {
      lock: vi.fn()
    }
    logger = {
      error: vi.fn()
    }
  })

  describe('acquiring a lock', () => {
    test('returns the lock it acquires', async () => {
      const resource = 'testResource'
      const mockLock = { id: 'lockId' }

      // The lock method resolves a lock.
      locker.lock.mockResolvedValue(mockLock)

      const result = await acquireLock(locker, resource, logger)

      expect(result).toEqual(mockLock)
      expect(logger.error).not.toHaveBeenCalled()
      expect(locker.lock).toHaveBeenCalledWith(resource)
    })

    test(
      'logs an error and returns null when the lock cannot be acquired',
      async () => {
        const resource = 'testResource'

        // The lock method resolves to null.
        locker.lock.mockResolvedValue(null)

        const result = await acquireLock(locker, resource, logger)

        expect(result).toBeNull()
        expect(logger.error).toHaveBeenCalledWith(
          `Failed to acquire lock for ${resource}`
        )
        expect(locker.lock).toHaveBeenCalledWith(resource)
      }
    )
  })

  describe('requiring a lock', () => {
    test('returns the lock it acquires', async () => {
      const resource = 'testResource'
      const mockLock = { id: 'lockId' }

      // The lock method resolves a lock.
      locker.lock.mockResolvedValue(mockLock)

      const result = await requireLock(locker, resource)

      expect(result).toEqual(mockLock)
      expect(locker.lock).toHaveBeenCalledWith(resource)
    })

    test('throws when the lock cannot be acquired', async () => {
      const resource = 'testResource'

      // The lock method resolves to null.
      locker.lock.mockResolvedValue(null)

      await expect(requireLock(locker, resource)).rejects.toThrow(
        `Failed to acquire lock for ${resource}`
      )
      expect(locker.lock).toHaveBeenCalledWith(resource)
    })
  })

  describe('acquiring a lock with retries', () => {
    test('returns the lock on the first attempt when it is free', async () => {
      const mockLock = { id: 'lockId' }

      locker.lock.mockResolvedValue(mockLock)

      await expect(acquireLockWithRetry(locker, 'testResource')).resolves.toBe(
        mockLock
      )
      expect(locker.lock).toHaveBeenCalledTimes(1)
    })

    test('retries while the lock is held, then returns it', async () => {
      const mockLock = { id: 'lockId' }

      locker.lock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValue(mockLock)

      await expect(
        acquireLockWithRetry(locker, 'testResource', { delayMs: 1 })
      ).resolves.toBe(mockLock)
      expect(locker.lock).toHaveBeenCalledTimes(3)
    })

    test('throws once the attempts are exhausted', async () => {
      locker.lock.mockResolvedValue(null)

      await expect(
        acquireLockWithRetry(locker, 'testResource', {
          attempts: 3,
          delayMs: 1
        })
      ).rejects.toThrow('Failed to acquire lock for testResource')
      expect(locker.lock).toHaveBeenCalledTimes(3)
    })
  })
})
