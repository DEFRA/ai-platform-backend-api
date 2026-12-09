function fakeDb (dueCredentials) {
  const updateOne = vi.fn().mockResolvedValue({})
  const find = vi.fn().mockReturnValue({
    toArray: vi.fn().mockResolvedValue(dueCredentials)
  })

  return {
    collection: vi.fn().mockReturnValue({ find, updateOne })
  }
}

function fakeLocker () {
  return { lock: vi.fn().mockResolvedValue({ free: vi.fn() }) }
}

describe('expiring credentials', () => {
  afterEach(() => {
    vi.resetModules()
    vi.doUnmock('../../../src/services/audit-service.js')
  })

  test(
    'suspends before marking expired, and keeps processing after one ' +
      'credential fails',
    async () => {
      vi.doMock('../../../src/services/audit-service.js', () => ({
        recordAuditEvent: vi.fn().mockResolvedValue(undefined)
      }))

      const { expireCredentials } =
        await import('../../../src/services/maintenance-service.js')

      const failing = { _id: 'cred-1', userId: 'user-1' }
      const succeeding = { _id: 'cred-2', userId: 'user-2' }
      const db = fakeDb([failing, succeeding])
      const logger = { error: vi.fn() }

      const suspend = vi
        .fn()
        .mockRejectedValueOnce(
          new Error('ARM request failed: PATCH ... -> 403')
        )
        .mockResolvedValueOnce({ externalId: 'cred-2' })
      const registry = { forCredential: () => ({ issuer: { suspend } }) }

      const { expired, suspended } = await expireCredentials(
        db,
        fakeLocker(),
        logger,
        registry
      )

      expect(suspend).toHaveBeenCalledTimes(2)
      expect(expired).toBe(1)
      expect(suspended).toBe(1)
      expect(logger.error).toHaveBeenCalledWith(
        expect.any(Error),
        expect.stringContaining('cred-1')
      )

      const { updateOne } = db.collection.mock.results[0].value
      expect(updateOne).toHaveBeenCalledTimes(1)
      expect(updateOne).toHaveBeenCalledWith(
        { _id: 'cred-2' },
        { $set: { status: 'expired' } }
      )
    }
  )

  test(
    'audits each expiry as the ' + 'system, not as the credential ' + 'owner',
    async () => {
      const recordAuditEvent = vi.fn().mockResolvedValue(undefined)
      vi.doMock('../../../src/services/audit-service.js', () => ({
        recordAuditEvent
      }))

      const { expireCredentials } =
        await import('../../../src/services/maintenance-service.js')
      const { systemActor } =
        await import('../../../src/common/helpers/auth/system-actor.js')

      const db = fakeDb([{ _id: 'cred-9', userId: 'user-9' }])
      const suspend = vi.fn().mockResolvedValue({ externalId: 'cred-9' })
      const registry = { forCredential: () => ({ issuer: { suspend } }) }

      await expireCredentials(db, fakeLocker(), undefined, registry)

      expect(recordAuditEvent).toHaveBeenCalledTimes(1)
      expect(recordAuditEvent).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          actor: systemActor,
          action: 'credential.expire',
          resourceId: 'cred-9'
        })
      )
      expect(recordAuditEvent.mock.calls[0][1]).not.toHaveProperty(
        'actorUserId'
      )
    }
  )

  test('works without a logger (e.g. legacy callers)', async () => {
    vi.doMock('../../../src/services/audit-service.js', () => ({
      recordAuditEvent: vi.fn().mockResolvedValue(undefined)
    }))

    const { expireCredentials } =
      await import('../../../src/services/maintenance-service.js')

    const db = fakeDb([{ _id: 'cred-1', userId: 'user-1' }])
    const suspend = vi.fn().mockRejectedValue(new Error('upstream down'))
    const registry = { forCredential: () => ({ issuer: { suspend } }) }

    await expect(
      expireCredentials(db, fakeLocker(), undefined, registry)
    ).resolves.toEqual({ expired: 0, suspended: 0 })
  })
})

describe('flagging stray subscriptions', () => {
  afterEach(() => {
    vi.resetModules()
  })

  function liveRegistry (findStraySubscriptions) {
    return {
      isMockedFor: () => false,
      forCredential: vi.fn(() => ({ issuer: { findStraySubscriptions } }))
    }
  }

  test(
    'warns about each stray subscription in the research environment and ' +
      'returns the count',
    async () => {
      const { flagStraySubscriptions } =
        await import('../../../src/services/maintenance-service.js')
      const find = vi.fn().mockResolvedValue([
        { name: 'manual-key', reasons: ['unexpected-name'] },
        { name: 'research-u-m', reasons: ['unexpected-scope'] }
      ])
      const logger = { warn: vi.fn(), error: vi.fn() }

      await expect(
        flagStraySubscriptions(logger, liveRegistry(find))
      ).resolves.toBe(2)

      expect(find).toHaveBeenCalledWith({ environment: 'infradev' })
      expect(logger.warn).toHaveBeenCalledTimes(2)
      expect(logger.warn).toHaveBeenCalledWith(
        {
          environment: 'infradev',
          subscription: 'manual-key',
          reasons: ['unexpected-name']
        },
        expect.stringContaining('not a research key')
      )
    }
  )

  test('does not look when research is mocked', async () => {
    const { flagStraySubscriptions } =
      await import('../../../src/services/maintenance-service.js')
    const registry = { isMockedFor: () => true, forCredential: vi.fn() }

    await expect(flagStraySubscriptions(undefined, registry)).resolves.toBe(0)
    expect(registry.forCredential).not.toHaveBeenCalled()
  })

  test(
    'logs and reports none when the ' +
      'check itself fails, without ' +
      'throwing',
    async () => {
      const { flagStraySubscriptions } =
        await import('../../../src/services/maintenance-service.js')
      const find = vi.fn().mockRejectedValue(new Error('ARM request failed'))
      const logger = { warn: vi.fn(), error: vi.fn() }

      await expect(
        flagStraySubscriptions(logger, liveRegistry(find))
      ).resolves.toBe(0)
      expect(logger.error).toHaveBeenCalledWith(
        expect.any(Error),
        expect.stringContaining('stray')
      )
    }
  )

  test('works without a logger', async () => {
    const { flagStraySubscriptions } =
      await import('../../../src/services/maintenance-service.js')
    const find = vi
      .fn()
      .mockResolvedValue([{ name: 'manual-key', reasons: ['unexpected-name'] }])

    await expect(
      flagStraySubscriptions(undefined, liveRegistry(find))
    ).resolves.toBe(1)
  })
})
