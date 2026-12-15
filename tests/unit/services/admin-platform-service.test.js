import { MongoClient } from 'mongodb'

import {
  createCollector,
  runInScope
} from '../../../src/common/helpers/logging/call-collector.js'
import {
  auditedEnvironmentOf,
  deployPlatformRelease,
  getPlatform,
  getPlatformReleases,
  getPlatformSettings,
  recordInvalidDeployRequest
} from '../../../src/services/admin-platform-service.js'

const ADMIN = { userId: 'admin-1', oid: 'oid-1', isPlatformAdmin: true }
const PERSON = { userId: 'person-1', oid: 'oid-2', isPlatformAdmin: false }

const DATABASE = 'admin-platform-service-test'

describe('the admin platform service', () => {
  let client
  let db

  // The audit rows written so far, oldest first.
  function auditRows () {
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

  describe('observing the authorisation stage', () => {
    async function observed (work) {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
      const outcome = await runInScope(
        createCollector({ logger }),
        work
      ).catch((error) => ({ error }))

      return {
        outcome,
        lines: [...logger.debug.mock.calls, ...logger.warn.mock.calls].map(
          ([fields]) => fields
        )
      }
    }

    test('writes a stage.authorisation success line for an admin', async () => {
      const platform = { listReleases: vi.fn(async () => ({ releases: [] })) }

      const { lines } = await observed(() =>
        getPlatformReleases(
          db,
          { actor: ADMIN, environment: 'infradev' },
          { platform }
        )
      )

      expect(lines.map(({ event }) => [event.action, event.outcome])).toEqual([
        ['stage.authorisation', 'success']
      ])
    })

    test('writes a failed stage line when a person is refused', async () => {
      const { outcome, lines } = await observed(() =>
        getPlatformReleases(
          db,
          { actor: PERSON, environment: 'infradev' },
          { platform: {} }
        )
      )

      expect(outcome.error.output.statusCode).toBe(403)
      expect(lines.map(({ event }) => [event.action, event.outcome])).toEqual([
        ['stage.authorisation', 'failure']
      ])
      expect(JSON.stringify(lines)).not.toMatch(/person-1|oid-2/)
    })

    test('writes the stage for the platform and settings reads', async () => {
      const platform = {
        listEnvironments: vi.fn(async () => []),
        listChanges: vi.fn(async () => ({ inProgress: [], recent: [] })),
        listSettings: vi.fn(async () => ({ releases: [] }))
      }

      const { lines } = await observed(async () => {
        await getPlatform(db, { actor: ADMIN }, { platform })
        await getPlatformSettings(
          db,
          { actor: ADMIN, environment: 'infradev' },
          { platform }
        )
      })

      expect(
        lines.filter(({ event }) => event.action === 'stage.authorisation')
      ).toHaveLength(2)
    })
  })

  describe('naming the audited environment of an action', () => {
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
    test(
      'audits the releases list with the platform as the resource when ' +
        'the environment is not a name',
      async () => {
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
      }
    )

    test(
      'audits a deployment with the platform pin as the resource and the ' +
        'platform as its id when the environment is not a name',
      async () => {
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
      }
    )
  })

  describe('the audit of a deployment', () => {
    const CHOSEN = 'v0.5.0'
    const CHOSEN_SHA = 'd'.repeat(40)
    const REPLACED = 'v0.4.0'

    function deps (overrides = {}) {
      return {
        platform: {
          resolveDeployment: vi.fn(async () => ({
            environment: 'infradev',
            pin: null,
            release: { tag: 'v0.1.0', sha: 'a'.repeat(40) },
            settings: CHOSEN,
            settingsSha: CHOSEN_SHA,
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
                settings: CHOSEN,
                settingsSha: CHOSEN_SHA,
                previousSettings: null,
                order: 'in-order',
                reason: null
              }
            }
          }))
        },
        ...overrides
      }
    }

    function request (payload = { release: 'v0.1.0', settings: CHOSEN }) {
      return {
        actor: ADMIN,
        environment: 'infradev',
        payload,
        idempotencyKey: 'key'
      }
    }

    test(
      'names no previous release for the first pin of an environment, and ' +
        'is the operation’s own row, with the settings tag and its commit',
      async () => {
        await deployPlatformRelease(db, request(), deps())

        const rows = await auditRows()

        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
          _id: 'admin.platform.deploy:op-1',
          at: new Date('2026-11-20T10:00:00.000Z'),
          action: 'admin.platform.deploy',
          outcome: 'success',
          release: 'v0.1.0',
          settings: CHOSEN,
          settingsSha: CHOSEN_SHA,
          order: 'in-order'
        })
        expect(rows[0]).not.toHaveProperty('previousRelease')
        expect(rows[0]).not.toHaveProperty('previousSettings')
      }
    )

    test(
      'names the settings chosen and the settings they replaced on the ' +
        'success row',
      async () => {
        const replaced = deps()

        replaced.operations.requestPin.mockResolvedValue({
          replay: false,
          operation: {
            _id: 'op-2',
            state: 'requested',
            environment: 'infradev',
            createdAt: '2026-11-20T10:00:00.000Z',
            pin: {
              release: 'v0.1.0',
              previousRelease: 'v0.0.9',
              settings: CHOSEN,
              settingsSha: CHOSEN_SHA,
              previousSettings: REPLACED,
              order: 'in-order',
              reason: null
            }
          }
        })

        const { operation } = await deployPlatformRelease(
          db,
          request(),
          replaced
        )

        expect(operation).toMatchObject({
          settings: CHOSEN,
          settingsSha: CHOSEN_SHA,
          previousSettings: REPLACED
        })
        expect(await auditRows()).toEqual([
          expect.objectContaining({
            previousRelease: 'v0.0.9',
            settings: CHOSEN,
            settingsSha: CHOSEN_SHA,
            previousSettings: REPLACED
          })
        ])
      }
    )

    test(
      'passes the settings chosen to the platform service and to the ' +
        'replay look-up, and the commit it resolved to the pin request',
      async () => {
        const used = deps()

        await deployPlatformRelease(db, request(), used)

        expect(used.operations.findPinReplay).toHaveBeenCalledWith(
          expect.objectContaining({ settings: CHOSEN })
        )
        expect(used.platform.resolveDeployment).toHaveBeenCalledWith(
          {
            environment: 'infradev',
            release: 'v0.1.0',
            settings: CHOSEN
          },
          { onPinRead: expect.any(Function) }
        )
        expect(used.operations.requestPin).toHaveBeenCalledWith(
          expect.objectContaining({ settings: CHOSEN, settingsSha: CHOSEN_SHA })
        )
      }
    )

    test(
      'audits a refusal with the settings that were asked for, and the ' +
        'settings the pin held once it is read',
      async () => {
        const refused = deps()

        refused.platform.resolveDeployment.mockImplementation(
          async (_params, { onPinRead }) => {
            onPinRead({
              release: 'v0.0.9',
              schemaVersion: 2,
              settings: REPLACED
            })

            return {
              environment: 'infradev',
              pin: { release: 'v0.0.9', schemaVersion: 2, settings: REPLACED },
              release: { tag: 'v0.1.0', sha: 'a'.repeat(40) },
              settings: CHOSEN,
              settingsSha: CHOSEN_SHA,
              order: 'in-order',
              outOfOrder: false
            }
          }
        )
        refused.operations.requestPin.mockRejectedValue(
          Object.assign(new Error('x'), {
            data: { code: 'pin-unchanged' },
            isBoom: true
          })
        )

        await expect(
          deployPlatformRelease(db, request(), refused)
        ).rejects.toThrow()
        expect(await auditRows()).toEqual([
          expect.objectContaining({
            outcome: 'failure',
            code: 'pin-unchanged',
            release: 'v0.1.0',
            previousRelease: 'v0.0.9',
            settings: CHOSEN,
            settingsSha: CHOSEN_SHA,
            previousSettings: REPLACED
          })
        ])
      }
    )

    test(
      'audits a settings release that is not published, or not on main, ' +
        'with the settings that were asked for, the pin the environment ' +
        'held and no commit',
      async () => {
        const refused = deps()

        refused.platform.resolveDeployment.mockImplementation(
          async (_params, { onPinRead }) => {
            onPinRead({
              release: 'v0.0.9',
              schemaVersion: 2,
              settings: REPLACED
            })

            throw Object.assign(new Error('x'), {
              data: { code: 'settings-not-found' },
              isBoom: true
            })
          }
        )

        await expect(
          deployPlatformRelease(db, request(), refused)
        ).rejects.toThrow()

        const rows = await auditRows()

        expect(rows).toEqual([
          expect.objectContaining({
            code: 'settings-not-found',
            release: 'v0.1.0',
            previousRelease: 'v0.0.9',
            settings: CHOSEN,
            previousSettings: REPLACED
          })
        ])
        expect(rows[0]).not.toHaveProperty('settingsSha')
      }
    )

    test.each([
      ['no settings', { release: 'v0.1.0' }],
      [
        'settings that are not a release tag',
        { release: 'v0.1.0', settings: 'main' }
      ],
      [
        'settings that are a commit SHA',
        { release: 'v0.1.0', settings: 'a'.repeat(40) }
      ],
      [
        'settings that are a pre-release tag',
        { release: 'v0.1.0', settings: 'v0.5.0-rc.1' }
      ],
      ['settings in capitals', { release: 'v0.1.0', settings: 'V0.5.0' }],
      ['null settings', { release: 'v0.1.0', settings: null }],
      ['an unknown field', { release: 'v0.1.0', settings: CHOSEN, extra: 1 }]
    ])('is 400 invalid-request, audited, for %s', async (_name, payload) => {
      const used = deps()

      await expect(
        deployPlatformRelease(db, request(payload), used)
      ).rejects.toMatchObject({
        output: { statusCode: 400 },
        data: { code: 'invalid-request' }
      })
      expect(used.operations.requestPin).not.toHaveBeenCalled()
      expect(used.platform.resolveDeployment).not.toHaveBeenCalled()
      expect(await auditRows()).toEqual([
        expect.objectContaining({ outcome: 'failure', code: 'invalid-request' })
      ])
    })

    test(
      'names the configured reason limit when a reason is too long',
      async () => {
        vi.resetModules()
        vi.stubEnv('LIMITS_REASON_MAX', '100')

        const fresh =
          await import('../../../src/services/admin-platform-service.js')

        vi.unstubAllEnvs()

        await expect(
          fresh.deployPlatformRelease(
            db,
            request({
              release: 'v0.1.0',
              settings: CHOSEN,
              reason: 'x'.repeat(101)
            }),
            deps()
          )
        ).rejects.toMatchObject({
          output: {
            payload: { message: 'The reason must be 100 characters or fewer' }
          },
          data: { code: 'reason-too-long' }
        })
      }
    )

    test(
      'lets a failure that has no code through as it is, with the code ' +
        'internal-error in the audit',
      async () => {
        const boom = new Error('the database is down')

        await expect(
          deployPlatformRelease(
            db,
            request(),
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
            settings: CHOSEN,
            order: 'in-order'
          })
        ])
      }
    )

    test(
      'records a malformed request as invalid-request, without the ' +
        'environment when it is not a name',
      async () => {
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
      }
    )
  })
})
