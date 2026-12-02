import { MongoClient } from 'mongodb'

import {
  auditedEnvironmentOf,
  deployPlatformRelease,
  getPlatformReleases,
  recordInvalidDeployRequest
} from '#/services/admin-platform-service.js'

const ADMIN = { userId: 'admin-1', oid: 'oid-1', isPlatformAdmin: true }
const PERSON = { userId: 'person-1', oid: 'oid-2', isPlatformAdmin: false }

const DATABASE = 'admin-platform-service-test'

describe('#admin-platform-service', () => {
  let client
  let db

  // The audit rows written so far, oldest first.
  function auditRows() {
    return db.collection('auditEvents').find().sort({ _id: 1 }).toArray()
  }

  beforeAll(async () => {
    client = await MongoClient.connect(process.env.MONGO_URI)
    db = client.db(DATABASE)
  })

  afterAll(async () => {
    await client.db(DATABASE).dropDatabase()
    await client.close()
  })

  beforeEach(async () => {
    await db.collection('auditEvents').deleteMany({})
  })

  describe('auditedEnvironmentOf', () => {
    test.each(['infradev', 'pre-prod', 'a'])('names %s', (name) => {
      expect(auditedEnvironmentOf(name)).toBe(name)
    })

    test.each([
      'Not_A_Name',
      '',
      'a'.repeat(41),
      '../x',
      7,
      null,
      undefined,
      ['qa']
    ])('names nothing for %s', (value) => {
      expect(auditedEnvironmentOf(value)).toBeUndefined()
    })
  })

  describe('a refusal of a person who is not a Platform Admin', () => {
    test('audits the releases list with the platform as the resource when the environment is not a name', async () => {
      await expect(
        getPlatformReleases(
          db,
          { actor: PERSON, environment: 'Not_A_Name' },
          { platform: {} }
        )
      ).rejects.toMatchObject({ output: { statusCode: 403 } })
      expect(await auditRows()).toEqual([
        expect.objectContaining({
          action: 'access.denied',
          resource: 'platform',
          resourceId: 'platform'
        })
      ])
    })

    test('audits a deployment with the platform pin as the resource and the platform as its id when the environment is not a name', async () => {
      await expect(
        deployPlatformRelease(
          db,
          { actor: PERSON, environment: '../x', payload: {} },
          {}
        )
      ).rejects.toMatchObject({ output: { statusCode: 403 } })
      expect(await auditRows()).toEqual([
        expect.objectContaining({
          action: 'access.denied',
          resource: 'platform-pin',
          resourceId: 'platform'
        })
      ])
    })
  })

  describe('the audit of a deployment', () => {
    function deps(overrides = {}) {
      return {
        platform: {
          resolveDeployment: vi.fn(async () => ({
            environment: 'infradev',
            pin: null,
            release: { tag: 'v0.1.0', sha: 'a'.repeat(40) },
            order: 'in-order',
            outOfOrder: false
          }))
        },
        operations: {
          findPinReplay: vi.fn(async () => null),
          requestPin: vi.fn(async () => ({
            replay: false,
            operation: {
              _id: 'op-1',
              state: 'requested',
              environment: 'infradev',
              createdAt: '2026-11-20T10:00:00.000Z',
              pin: {
                release: 'v0.1.0',
                previousRelease: null,
                order: 'in-order',
                reason: null
              }
            }
          }))
        },
        ...overrides
      }
    }

    test('names no previous release for the first pin of an environment, and is the operation’s own row', async () => {
      await deployPlatformRelease(
        db,
        {
          actor: ADMIN,
          environment: 'infradev',
          payload: { release: 'v0.1.0' },
          idempotencyKey: 'key'
        },
        deps()
      )

      const rows = await auditRows()

      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        _id: 'admin.platform.deploy:op-1',
        at: new Date('2026-11-20T10:00:00.000Z'),
        action: 'admin.platform.deploy',
        outcome: 'success',
        release: 'v0.1.0',
        order: 'in-order'
      })
      expect(rows[0]).not.toHaveProperty('previousRelease')
    })

    test('lets a failure that has no code through as it is, with the code internal-error in the audit', async () => {
      const boom = new Error('the database is down')

      await expect(
        deployPlatformRelease(
          db,
          {
            actor: ADMIN,
            environment: 'infradev',
            payload: { release: 'v0.1.0' },
            idempotencyKey: 'key'
          },
          deps({
            operations: {
              findPinReplay: async () => null,
              requestPin: async () => {
                throw boom
              }
            }
          })
        )
      ).rejects.toBe(boom)
      expect(await auditRows()).toEqual([
        expect.objectContaining({
          outcome: 'failure',
          code: 'internal-error',
          release: 'v0.1.0',
          order: 'in-order'
        })
      ])
    })

    test('records a malformed request as invalid-request, without the environment when it is not a name', async () => {
      await recordInvalidDeployRequest(db, {
        actor: ADMIN,
        environment: 'Not_A_Name'
      })
      await recordInvalidDeployRequest(db, {
        actor: ADMIN,
        environment: 'qa'
      })

      const rows = await auditRows()

      expect(rows).toEqual([
        expect.objectContaining({
          outcome: 'failure',
          code: 'invalid-request',
          resourceId: 'platform'
        }),
        expect.objectContaining({
          outcome: 'failure',
          code: 'invalid-request',
          resourceId: 'qa',
          environment: 'qa'
        })
      ])
      expect(rows[0]).not.toHaveProperty('environment')
    })
  })
})
