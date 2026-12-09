import { MongoClient } from 'mongodb'

import { mockTeamFileReader } from '../../../src/adapters/mock-team-file-reader.js'
import { canonicalJson } from '../../../src/common/helpers/canonical-json.js'
import { validateCommand } from '../../../src/contracts/message-validators.js'
import { createEnvironmentControls } from '../../../src/operations/environment-controls.js'
import { createEventsHandler } from '../../../src/operations/events-handler.js'
import { gitopsSettings } from '../../../src/operations/gitops-settings.js'
import {
  buildCommand,
  buildOperation
} from '../../../src/operations/operation-factory.js'
import {
  createOperationIndexes,
  findOperation,
  insertOperation
} from '../../../src/operations/operation-repository.js'
import { createOperationVerifier } from '../../../src/operations/operation-verifier.js'
import { buildPinDocument } from '../../../src/operations/operations-pins.js'
import { createOperationsService } from '../../../src/operations/operations-service.js'
import { createCredentialGranter } from '../../../src/services/team-credential-grant.js'
import { exampleEvent, OID, SHA } from '../../fixtures/gitops-messages.js'

const DATABASE = 'operations-pins-test'
const DEPLOYMENTS = 'DEFRA/ai-platform-deployments'
const PIN_PATH = 'environments/infradev/platform.json'
const BLOB_SHA = 'b'.repeat(40)
const TAG_SHA = 'a'.repeat(40)
const SETTINGS_SHA = 'c'.repeat(40)
const OLD_SETTINGS = 'v0.4.0'
const HELD_MS = 1800000
const REQUESTED_MS = 600000
const ACTOR = { oid: OID, userId: 'user-1' }
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
const CDP_REQUEST = '3f2b8d1c-6a4e-4c7b-9d2a-1e5f0a7b8c9d'
const RELEASE = { tag: 'v0.15.0', sha: TAG_SHA }
const NEW_SETTINGS = 'v0.5.0'
const NEW_SETTINGS_SHA = 'd'.repeat(40)
const PIN_1 = { release: 'v0.14.0', schemaVersion: 1, sha: BLOB_SHA }
const PIN_2 = {
  release: 'v0.14.0',
  schemaVersion: 2,
  settings: OLD_SETTINGS,
  settingsSha: SETTINGS_SHA,
  sha: BLOB_SHA
}
const STALE = {
  code: 'stale-revision',
  message: 'The pin moved',
  retryable: true
}
const CONFLICT = { ...STALE, code: 'commit-conflict' }

describe('operations-pins', () => {
  const settings = gitopsSettings({
    environments: ['infradev', 'prod'],
    deadlines: {
      requested: REQUESTED_MS,
      committed: 1800000,
      deploying: 2700000,
      deployed: 900000
    },
    deadlineHeldMs: HELD_MS,
    resubmitMax: 3
  })
  let client
  let db
  let logger
  let relay
  let paused
  let buildDocument
  let releaseSource
  let corroborator
  let service
  let keys = 0

  function params (overrides = {}) {
    keys += 1

    return {
      environment: 'infradev',
      release: RELEASE,
      settings: NEW_SETTINGS,
      settingsSha: NEW_SETTINGS_SHA,
      order: 'in-order',
      reason: undefined,
      pin: PIN_1,
      actor: ACTOR,
      idempotencyKey: `key-${keys}`,
      traceparent: TRACEPARENT,
      cdpRequestId: CDP_REQUEST,
      ...overrides
    }
  }

  function stored (id) {
    return findOperation(db, id)
  }

  function countOperations (filter = {}) {
    return db.collection('operations').countDocuments(filter)
  }

  async function requestAndRead (overrides) {
    const { operation } = await service.requestPin(params(overrides))

    return stored(operation._id)
  }

  beforeAll(async () => {
    client = await MongoClient.connect(process.env.MONGO_URI)
    db = client.db(DATABASE)
    await createOperationIndexes(db)
  })

  afterAll(async () => {
    await client.db(DATABASE).dropDatabase()
    await client.close()
  })

  beforeEach(async () => {
    for (const name of [
      'operations',
      'environmentControls',
      'teamDeployments',
      'auditEvents'
    ]) {
      await db.collection(name).deleteMany({})
    }

    paused = false
    logger = { warn: vi.fn(), error: vi.fn() }
    relay = { publishOperation: vi.fn().mockResolvedValue(1) }
    buildDocument = vi.fn()
    releaseSource = { acceptsPinSchema: vi.fn().mockResolvedValue(true) }
    corroborator = {
      corroborateFailure: vi.fn().mockResolvedValue({
        ok: true,
        run: { runStartedAt: '2026-10-26T12:00:00Z' }
      }),
      corroboratePause: vi.fn()
    }
    service = createOperationsService({
      db,
      settings,
      relay,
      buildDocument,
      reader: mockTeamFileReader,
      releaseSource,
      controls: { isPaused: async () => paused },
      logger
    })
  })

  describe('buildPinDocument', () => {
    const operation = {
      _id: 'op-7f3c9a1e',
      environment: 'infradev',
      requestedBy: `entra:${OID}`,
      createdAt: '2026-11-27T12:00:00.000Z'
    }

    const PIN_DOCUMENT = {
      schemaVersion: 2,
      environment: 'infradev',
      release: 'v0.15.0',
      sha: TAG_SHA,
      previousRelease: 'v0.14.0',
      requestedBy: `entra:${OID}`,
      operationId: 'op-7f3c9a1e',
      requestedAt: '2026-11-27T12:00:00.000Z'
    }

    test(
      'writes schema 2 over a schema 2 pin: the chosen settings with ' +
        'their commit, and the replaced pin’s settings tag as ' +
        'previousSettings',
      () => {
        expect(
          buildPinDocument(operation, {
            release: RELEASE,
            settings: NEW_SETTINGS,
            settingsSha: NEW_SETTINGS_SHA,
            pin: PIN_2
          })
        ).toEqual({
          ...PIN_DOCUMENT,
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: OLD_SETTINGS
        })
      }
    )

    test(
      'writes schema 2 over a schema 1 pin with a null previousSettings, ' +
        'a schema 1 pin having none',
      () => {
        expect(
          buildPinDocument(operation, {
            release: RELEASE,
            settings: NEW_SETTINGS,
            settingsSha: NEW_SETTINGS_SHA,
            pin: PIN_1
          })
        ).toEqual({
          ...PIN_DOCUMENT,
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: null
        })
      }
    )

    test(
      'writes the first pin of an environment at schema 2 with no ' +
        'previous release or settings',
      () => {
        expect(
          buildPinDocument(operation, {
            release: RELEASE,
            settings: NEW_SETTINGS,
            settingsSha: NEW_SETTINGS_SHA,
            pin: null
          })
        ).toEqual({
          ...PIN_DOCUMENT,
          previousRelease: null,
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: null
        })
      }
    )

    test(
      'writes a null previousSettings over a schema 2 pin whose settings ' +
        'are null',
      () => {
        expect(
          buildPinDocument(operation, {
            release: RELEASE,
            settings: NEW_SETTINGS,
            settingsSha: NEW_SETTINGS_SHA,
            pin: { ...PIN_2, settings: null }
          })
        ).toMatchObject({ settings: NEW_SETTINGS, previousSettings: null })
      }
    )

    test(
      'keeps the settings of a settings-only change on the release the ' +
        'pin names',
      () => {
        expect(
          buildPinDocument(operation, {
            release: { tag: 'v0.14.0', sha: TAG_SHA },
            settings: NEW_SETTINGS,
            settingsSha: NEW_SETTINGS_SHA,
            pin: PIN_2
          })
        ).toMatchObject({
          release: 'v0.14.0',
          previousRelease: 'v0.14.0',
          settings: NEW_SETTINGS,
          previousSettings: OLD_SETTINGS
        })
      }
    )

    test(
      'carries the pin’s own commit when the settings are the pin’s own ' +
        '(the ledger keeps the SHA of an unchanged settings)',
      () => {
        expect(
          buildPinDocument(operation, {
            release: RELEASE,
            settings: OLD_SETTINGS,
            settingsSha: SETTINGS_SHA,
            pin: PIN_2
          })
        ).toMatchObject({
          settings: OLD_SETTINGS,
          settingsSha: SETTINGS_SHA,
          previousSettings: OLD_SETTINGS
        })
      }
    )
  })

  describe('a request', () => {
    test(
      'records a pin.write operation in the active slot of the platform ' +
        'team',
      async () => {
        const before = Date.now()
        const { operation, replay } = await service.requestPin(params())
        const written = await stored(operation._id)

        expect(replay).toBe(false)
        expect(written).toMatchObject({
          type: 'pin.write',
          state: 'requested',
          teamId: 'platform',
          environment: 'infradev',
          target: { repository: DEPLOYMENTS, team: 'platform', path: PIN_PATH },
          items: [],
          slot: 'active',
          action: 'write',
          expectedBase: BLOB_SHA,
          requestedBy: `entra:${OID}`,
          requestedByUserId: 'user-1',
          traceparent: TRACEPARENT,
          cdpRequestId: CDP_REQUEST,
          pin: {
            release: 'v0.15.0',
            previousRelease: 'v0.14.0',
            settings: NEW_SETTINGS,
            settingsSha: NEW_SETTINGS_SHA,
            previousSettings: null,
            order: 'in-order',
            reason: null
          },
          outboxPending: true
        })
        expect(written).not.toHaveProperty('held')
        expect(Date.parse(written.deadlineAt)).toBeGreaterThanOrEqual(
          before + REQUESTED_MS
        )
        expect(Date.parse(written.deadlineAt)).toBeLessThanOrEqual(
          Date.now() + REQUESTED_MS
        )
        expect(relay.publishOperation).toHaveBeenCalledWith(operation._id)
        expect(buildDocument).not.toHaveBeenCalled()
      }
    )

    test(
      'carries the pin as canonical ' + 'JSON with every schema field',
      async () => {
        const written = await requestAndRead({ reason: 'Planned upgrade' })
        const document = JSON.parse(written.document)

        expect(written.document).toBe(canonicalJson(document))
        expect(document).toEqual({
          schemaVersion: 2,
          environment: 'infradev',
          release: 'v0.15.0',
          sha: TAG_SHA,
          previousRelease: 'v0.14.0',
          requestedBy: `entra:${OID}`,
          operationId: written._id,
          requestedAt: written.createdAt,
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: null
        })
        expect(written.pin.reason).toBe('Planned upgrade')
      }
    )

    test(
      'submits a command that passes the contract, with the blob SHA as ' +
        'the expected base',
      async () => {
        const written = await requestAndRead()
        const command = buildCommand(written, written.outbox[0])

        expect(written.outbox).toHaveLength(1)
        expect(validateCommand(command)).toEqual({ valid: true, errors: [] })
        expect(command).toMatchObject({
          type: 'submit',
          team: 'platform',
          repository: DEPLOYMENTS,
          path: PIN_PATH,
          action: 'write',
          expectedBase: BLOB_SHA,
          requestedBy: `entra:${OID}`
        })
        expect(command.document).toBe(written.document)
        expect(command).not.toHaveProperty('expectedRevision')
      }
    )

    describe('a mock marker in the reason', () => {
      function serviceWith (mockOutcomeOf) {
        return createOperationsService({
          db,
          settings,
          relay,
          reader: mockTeamFileReader,
          releaseSource,
          controls: { isPaused: async () => false },
          ...(mockOutcomeOf && { mockOutcomeOf }),
          logger
        })
      }

      test.each([
        ['Planned [mock:checks-failed]', 'checks-failed'],
        ['[mock:deploy-failed]', 'deploy-failed']
      ])(
        'records the outcome the registry reads from the reason %j',
        async (reason, outcome) => {
          const mockOutcomeOf = vi.fn().mockReturnValue(outcome)
          const { operation } = await serviceWith(mockOutcomeOf).requestPin(
            params({ reason })
          )

          expect(mockOutcomeOf).toHaveBeenCalledWith(reason)
          expect((await stored(operation._id)).mockOutcome).toBe(outcome)
        }
      )

      test('records no outcome when the reason has none', async () => {
        const { operation } = await serviceWith(() => null).requestPin(
          params({ reason: 'Planned upgrade' })
        )

        expect(await stored(operation._id)).not.toHaveProperty('mockOutcome')
      })

      test(
        'records no outcome when no ' + 'mock is wired, as with sqs',
        async () => {
          const { operation } = await serviceWith().requestPin(
            params({ reason: '[mock:checks-failed]' })
          )

          expect(await stored(operation._id)).not.toHaveProperty('mockOutcome')
        }
      )
    })

    test(
      'writes schema 2 over a schema 1 pin, with the chosen settings and ' +
        'commit and a null previousSettings (schema 1 has none)',
      async () => {
        const written = await requestAndRead({ pin: PIN_1 })

        expect(JSON.parse(written.document)).toMatchObject({
          schemaVersion: 2,
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: null
        })
        expect(written.pin).toMatchObject({
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: null
        })
      }
    )

    test(
      'writes schema 2 over a schema 2 pin, with the replaced pin’s ' +
        'settings as previousSettings',
      async () => {
        const written = await requestAndRead({ pin: PIN_2 })

        expect(JSON.parse(written.document)).toMatchObject({
          schemaVersion: 2,
          previousRelease: 'v0.14.0',
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: OLD_SETTINGS
        })
        expect(written.pin).toMatchObject({
          settings: NEW_SETTINGS,
          settingsSha: NEW_SETTINGS_SHA,
          previousSettings: OLD_SETTINGS
        })
        expect(releaseSource.acceptsPinSchema).toHaveBeenCalledWith(
          'v0.15.0',
          2
        )
      }
    )

    test(
      'carries the pin’s commit into the document and the operation when ' +
        'the settings chosen are the pin’s own',
      async () => {
        const written = await requestAndRead({
          pin: PIN_2,
          settings: OLD_SETTINGS,
          settingsSha: SETTINGS_SHA
        })

        expect(JSON.parse(written.document)).toMatchObject({
          settings: OLD_SETTINGS,
          settingsSha: SETTINGS_SHA,
          previousSettings: OLD_SETTINGS
        })
        expect(written.pin).toMatchObject({
          settings: OLD_SETTINGS,
          settingsSha: SETTINGS_SHA
        })
      }
    )

    test(
      'writes the first pin of an environment at schema 2, with a null ' +
        'base, previous release and previous settings',
      async () => {
        const written = await requestAndRead({ pin: null })

        expect(written.expectedBase).toBeNull()
        expect(written.pin.previousRelease).toBeNull()
        expect(written.pin.previousSettings).toBeNull()
        expect(JSON.parse(written.document)).toMatchObject({
          schemaVersion: 2,
          previousRelease: null,
          settings: NEW_SETTINGS,
          previousSettings: null
        })
      }
    )
  })

  describe('the release floor, whatever the schema of the pin (D6)', () => {
    test.each([
      ['a schema 2 pin', PIN_2],
      ['a schema 1 pin', PIN_1],
      ['no pin', null]
    ])(
      'refuses a release before the floor for %s, writing and ' +
        'publishing nothing',
      async (_name, pin) => {
        releaseSource.acceptsPinSchema.mockResolvedValue(false)

        await expect(service.requestPin(params({ pin }))).rejects.toMatchObject(
          {
            isBoom: true,
            output: { statusCode: 409 },
            data: { code: 'release-before-settings-pin' }
          }
        )
        expect(releaseSource.acceptsPinSchema).toHaveBeenCalledWith(
          'v0.15.0',
          2
        )
        expect(await countOperations()).toBe(0)
        expect(relay.publishOperation).not.toHaveBeenCalled()
      }
    )

    test('writes nothing when the release source cannot be read', async () => {
      releaseSource.acceptsPinSchema.mockRejectedValue(
        Object.assign(new Error('GitHub is down'), {
          code: 'upstream-unavailable'
        })
      )

      await expect(service.requestPin(params({ pin: PIN_2 }))).rejects.toThrow(
        'GitHub is down'
      )
      expect(await countOperations()).toBe(0)
    })
  })

  describe('the refusals after a replay is looked for', () => {
    test(
      'refuses a deployment that changes neither the release nor the ' +
        'settings with 409 pin-unchanged, writing nothing',
      async () => {
        await expect(
          service.requestPin(
            params({
              release: { tag: 'v0.14.0', sha: TAG_SHA },
              settings: OLD_SETTINGS,
              settingsSha: SETTINGS_SHA,
              pin: PIN_2
            })
          )
        ).rejects.toMatchObject({
          isBoom: true,
          output: { statusCode: 409 },
          data: { code: 'pin-unchanged' }
        })
        expect(await countOperations()).toBe(0)
        expect(relay.publishOperation).not.toHaveBeenCalled()
      }
    )

    test(
      'no longer answers release-already-pinned: the same release with ' +
        'other settings is a deployment',
      async () => {
        const { operation } = await service.requestPin(
          params({
            release: { tag: 'v0.14.0', sha: TAG_SHA },
            settings: NEW_SETTINGS,
            pin: PIN_2
          })
        )

        expect(operation.pin).toMatchObject({
          release: 'v0.14.0',
          previousRelease: 'v0.14.0',
          settings: NEW_SETTINGS,
          previousSettings: OLD_SETTINGS
        })
      }
    )

    test('takes another release with the same settings', async () => {
      const { operation } = await service.requestPin(
        params({
          settings: OLD_SETTINGS,
          settingsSha: SETTINGS_SHA,
          pin: PIN_2
        })
      )

      expect(operation.pin).toMatchObject({
        release: 'v0.15.0',
        settings: OLD_SETTINGS,
        settingsSha: SETTINGS_SHA,
        previousSettings: OLD_SETTINGS
      })
    })

    test(
      'takes the pin’s release over a schema 1 pin, which holds no ' +
        'settings to be unchanged',
      async () => {
        const { operation } = await service.requestPin(
          params({ release: { tag: 'v0.14.0', sha: TAG_SHA }, pin: PIN_1 })
        )

        expect(operation.pin).toMatchObject({
          release: 'v0.14.0',
          settings: NEW_SETTINGS,
          previousSettings: null
        })
      }
    )

    test(
      'answers a retry of a deployment that has since gone through with ' +
        'its operation, not pin-unchanged',
      async () => {
        const request = params()
        const first = await service.requestPin(request)

        // The pin on main now names the release and settings the first request
        // chose.
        const second = await service.requestPin({
          ...request,
          pin: {
            ...PIN_2,
            release: RELEASE.tag,
            settings: NEW_SETTINGS,
            settingsSha: NEW_SETTINGS_SHA
          }
        })

        expect(second.replay).toBe(true)
        expect(second.operation._id).toBe(first.operation._id)
        expect(await countOperations()).toBe(1)
      }
    )

    test(
      'refuses a deployment that needs a reason and has none with 400 ' +
        'reason-required, writing nothing',
      async () => {
        await expect(
          service.requestPin(params({ reasonRequired: true }))
        ).rejects.toMatchObject({
          isBoom: true,
          output: { statusCode: 400 },
          data: { code: 'reason-required' }
        })
        expect(await countOperations()).toBe(0)
      }
    )

    test('takes a deployment that needs a reason when it has one', async () => {
      const { operation } = await service.requestPin(
        params({
          reasonRequired: true,
          reason: 'Rolling back',
          order: 'rollback'
        })
      )

      expect(operation.pin).toEqual({
        release: 'v0.15.0',
        previousRelease: 'v0.14.0',
        settings: NEW_SETTINGS,
        settingsSha: NEW_SETTINGS_SHA,
        previousSettings: null,
        order: 'rollback',
        reason: 'Rolling back'
      })
    })

    test(
      'answers a retry that has no reason with the operation it made, ' +
        'when the first request needed none',
      async () => {
        const request = params()
        const first = await service.requestPin(request)
        const second = await service.requestPin({
          ...request,
          reasonRequired: true
        })

        expect(second.operation._id).toBe(first.operation._id)
      }
    )
  })

  describe('one at a time', () => {
    test(
      'refuses a second pin while ' + 'one is open, writing nothing',
      async () => {
        await service.requestPin(params())

        await expect(service.requestPin(params())).rejects.toMatchObject({
          output: { statusCode: 409 },
          data: { code: 'platform-deploy-in-progress' }
        })
        expect(await countOperations()).toBe(1)
      }
    )

    test('leaves another environment open', async () => {
      await service.requestPin(params())

      const other = await service.requestPin(params({ environment: 'prod' }))

      expect(other.operation.environment).toBe('prod')
      expect(await countOperations()).toBe(2)
    })

    test('two requests at once give one operation and one 409', async () => {
      const results = await Promise.allSettled([
        service.requestPin(params()),
        service.requestPin(params())
      ])

      const accepted = results.filter(({ status }) => status === 'fulfilled')
      const refused = results.filter(({ status }) => status === 'rejected')

      expect(accepted).toHaveLength(1)
      expect(refused).toHaveLength(1)
      expect(refused[0].reason.data.code).toBe('platform-deploy-in-progress')
      expect(await countOperations()).toBe(1)
      expect(relay.publishOperation).toHaveBeenCalledTimes(1)
    })

    // A database whose inserts into operations always fail with `error`.
    function failingInserts (error) {
      return {
        collection (name) {
          const collection = db.collection(name)

          if (name === 'operations') {
            collection.insertOne = async () => {
              throw error
            }
          }

          return collection
        }
      }
    }

    function serviceOver (database) {
      return createOperationsService({
        db: database,
        settings,
        relay,
        buildDocument,
        reader: mockTeamFileReader,
        releaseSource,
        controls: { isPaused: async () => paused },
        logger
      })
    }

    test(
      'gives up with a 409 when the ' +
        'slot keeps being taken as it is ' +
        'tried',
      async () => {
        const taken = Object.assign(new Error('E11000 duplicate key'), {
          code: 11000
        })

        await expect(
          serviceOver(failingInserts(taken)).requestPin(params())
        ).rejects.toMatchObject({
          output: { statusCode: 409 },
          data: { code: 'platform-deploy-in-progress' }
        })
      }
    )

    test('rethrows a failure that is not a taken slot or key', async () => {
      await expect(
        serviceOver(failingInserts(new Error('write failed'))).requestPin(
          params()
        )
      ).rejects.toThrow('write failed')
      expect(relay.publishOperation).not.toHaveBeenCalled()
    })

    test('takes the slot again once the open pin has ended', async () => {
      const first = await service.requestPin(params())

      await db
        .collection('operations')
        .updateOne({ _id: first.operation._id }, { $unset: { slot: '' } })

      const second = await service.requestPin(params())

      expect(second.operation._id).not.toBe(first.operation._id)
    })
  })

  describe('a replayed Idempotency-Key', () => {
    test(
      'is found by findPinReplay from the key and the request alone (no ' +
        'release read): the operation, or null for a key not used',
      async () => {
        const request = params({ reason: 'Planned upgrade' })
        const first = await service.requestPin(request)
        const asked = {
          environment: request.environment,
          release: { tag: request.release.tag },
          settings: request.settings,
          reason: request.reason,
          idempotencyKey: request.idempotencyKey
        }

        await expect(service.findPinReplay(asked)).resolves.toMatchObject({
          replay: true,
          operation: { _id: first.operation._id }
        })
        await expect(
          service.findPinReplay({
            ...asked,
            idempotencyKey: crypto.randomUUID()
          })
        ).resolves.toBeNull()
        await expect(
          service.findPinReplay({ ...asked, reason: 'Another reason' })
        ).rejects.toMatchObject({ data: { code: 'idempotency-key-reused' } })
        await expect(
          service.findPinReplay({ ...asked, settings: OLD_SETTINGS })
        ).rejects.toMatchObject({ data: { code: 'idempotency-key-reused' } })
        expect(await countOperations()).toBe(1)
      }
    )

    test(
      'returns the same operation for the same release and reason, ' +
        'writing nothing more',
      async () => {
        const request = params({ reason: 'Planned upgrade' })
        const first = await service.requestPin(request)
        const second = await service.requestPin(request)

        expect(second.replay).toBe(true)
        expect(second.operation._id).toBe(first.operation._id)
        expect(await countOperations()).toBe(1)
        expect(relay.publishOperation).toHaveBeenCalledTimes(1)
      }
    )

    test(
      'answers a replay after the pin ' +
        'has ended, though the slot is ' +
        'free',
      async () => {
        const request = params()
        const first = await service.requestPin(request)

        await db
          .collection('operations')
          .updateOne({ _id: first.operation._id }, { $unset: { slot: '' } })

        const second = await service.requestPin(request)

        expect(second).toMatchObject({ replay: true })
        expect(second.operation._id).toBe(first.operation._id)
      }
    )

    test.each([
      ['another release', { release: { tag: 'v0.16.0', sha: TAG_SHA } }],
      ['other settings', { settings: OLD_SETTINGS }],
      ['another reason', { reason: 'Something else' }],
      ['another environment', { environment: 'prod' }]
    ])('is refused for %s', async (_, change) => {
      const request = params()

      await service.requestPin(request)

      await expect(
        service.requestPin({ ...request, ...change })
      ).rejects.toMatchObject({
        output: { statusCode: 409 },
        data: { code: 'idempotency-key-reused' }
      })
      expect(await countOperations()).toBe(1)
    })

    test(
      'answers a repeat that raced the first request with its operation, ' +
        'though the slot is now held',
      async () => {
        const request = params()
        const first = await service.requestPin(request)

        // The repeat's first look at the key finds nothing (the first request's
        // insert had not landed), then the slot is held by that request.
        let stale = true
        const staleReads = {
          collection (name) {
            const collection = db.collection(name)

            if (name === 'operations') {
              const findOne = collection.findOne.bind(collection)

              collection.findOne = async (filter) => {
                if (stale && filter.idempotencyKeys) {
                  stale = false

                  return null
                }

                return findOne(filter)
              }
            }

            return collection
          }
        }

        const second = await createOperationsService({
          db: staleReads,
          settings,
          relay,
          buildDocument,
          reader: mockTeamFileReader,
          releaseSource,
          controls: { isPaused: async () => paused },
          logger
        }).requestPin(request)

        expect(second).toMatchObject({ replay: true })
        expect(second.operation._id).toBe(first.operation._id)
        expect(await countOperations()).toBe(1)
      }
    )

    test(
      'two identical requests at once give one operation, and both answer ' +
        'with it',
      async () => {
        const request = params()

        const [first, second] = await Promise.all([
          service.requestPin(request),
          service.requestPin(request)
        ])

        expect(second.operation._id).toBe(first.operation._id)
        expect(await countOperations()).toBe(1)
      }
    )
  })

  describe('a paused environment', () => {
    beforeEach(() => {
      paused = true
    })

    test('holds the pin as built, with no command published', async () => {
      const before = Date.now()
      const written = await requestAndRead()

      expect(written).toMatchObject({
        state: 'queued',
        slot: 'active',
        held: { code: 'paused', since: expect.any(String) },
        expectedBase: BLOB_SHA,
        outbox: [],
        outboxPending: false
      })
      expect(JSON.parse(written.document)).toMatchObject({
        release: 'v0.15.0',
        operationId: written._id
      })
      expect(Date.parse(written.deadlineAt)).toBeGreaterThanOrEqual(
        before + HELD_MS
      )
      expect(relay.publishOperation).not.toHaveBeenCalled()
    })

    test('still allows one pin at a time', async () => {
      await service.requestPin(params())

      await expect(service.requestPin(params())).rejects.toMatchObject({
        data: { code: 'platform-deploy-in-progress' }
      })
    })

    test(
      'submits the held pin as built when the environment resumes, ' +
        'without rebuilding it',
      async () => {
        const held = await requestAndRead()

        paused = false
        const resumed = await service.resubmit(held._id)

        expect(resumed).toMatchObject({
          state: 'requested',
          document: held.document,
          expectedBase: BLOB_SHA,
          outboxPending: true
        })
        expect(resumed).not.toHaveProperty('held')
        expect(resumed.outbox.map(({ type }) => type)).toEqual(['submit'])
        expect(buildDocument).not.toHaveBeenCalled()
        expect(relay.publishOperation).toHaveBeenCalledWith(held._id)
      }
    )
  })

  describe('the pin rules', () => {
    const OP_ID = 'op-pin-0001'
    let controls
    let verifier
    let tenantVerifier
    let grantCredentials
    let ensureCredential
    let external
    let handler

    function seedPin (state, overrides = {}) {
      return insertOperation(db, {
        ...buildOperation({
          type: 'pin.write',
          state,
          teamId: 'platform',
          environment: 'infradev',
          target: { repository: DEPLOYMENTS, team: 'platform', path: PIN_PATH },
          items: [],
          slot: 'active',
          requestedBy: `entra:${OID}`
        }),
        _id: OP_ID,
        document: '{"release":"v0.15.0"}\n',
        expectedBase: BLOB_SHA,
        ...overrides
      })
    }

    function seedTeamFile (state, overrides = {}) {
      return insertOperation(db, {
        ...buildOperation({
          type: 'team-file.write',
          state,
          teamId: 'team-1',
          environment: 'infradev',
          target: {
            repository: 'DEFRA/ai-platform-tenants',
            team: 'alpha',
            path: 'environments/infradev/alpha.json'
          },
          items: [{ entryId: 'entry-1', modelSlug: 'gpt-4o', change: 'add' }],
          slot: 'active',
          requestedBy: `entra:${OID}`
        }),
        _id: 'op-team-0001',
        ...overrides
      })
    }

    function pinEvent (status, overrides = {}) {
      return exampleEvent(status, {
        operationId: OP_ID,
        team: 'platform',
        repository: DEPLOYMENTS,
        path: PIN_PATH,
        ...overrides
      })
    }

    beforeEach(() => {
      controls = createEnvironmentControls({ db, corroborator, logger })
      tenantVerifier = { verify: vi.fn() }
      ensureCredential = vi.fn()
      grantCredentials = vi.fn(
        createCredentialGranter({
          db,
          locker: { lock: vi.fn() },
          ensureCredential,
          logger
        })
      )
      verifier = createOperationVerifier({
        ctx: { db, settings, logger },
        verifier: tenantVerifier,
        operations: service,
        grantCredentials
      })
      external = { record: vi.fn(), recordBreakGlass: vi.fn() }
      handler = createEventsHandler({
        ctx: { db, settings, logger },
        operations: service,
        verifier,
        corroborator,
        controls,
        external
      })
    })

    describe('a stale revision', () => {
      test(
        'ends the pin: the portal does not rebuild or resubmit it, and ' +
          'the pin that moved stands',
        async () => {
          await seedPin('requested')

          const result = await handler.handle(
            pinEvent('checks-failed', { failureReason: STALE })
          )

          const ended = await stored(OP_ID)

          expect(result.outcome).toBe('advance')
          expect(ended).toMatchObject({
            state: 'checks-failed',
            error: {
              code: 'operation-checks-failed',
              retryable: false,
              refusal: 'stale-revision'
            },
            document: '{"release":"v0.15.0"}\n'
          })
          expect(ended).not.toHaveProperty('held')
          expect(ended).not.toHaveProperty('slot')
          expect(ended.outbox).toEqual([])
          expect(buildDocument).not.toHaveBeenCalled()
          expect(relay.publishOperation).not.toHaveBeenCalled()
        }
      )

      test('is still held and rebuilt for a team file', async () => {
        await seedTeamFile('requested')

        const result = await handler.handle(
          exampleEvent('checks-failed', {
            operationId: 'op-team-0001',
            failureReason: STALE
          })
        )

        const held = await stored('op-team-0001')

        expect(result.outcome).toBe('hold')
        expect(held).toMatchObject({
          state: 'queued',
          slot: 'active',
          held: { code: 'stale-revision' }
        })
      })
    })

    describe('a commit conflict', () => {
      test(
        'holds the pin, and ' + 'resubmits the same document ' + 'and base',
        async () => {
          await seedPin('requested')

          const result = await handler.handle(
            pinEvent('checks-failed', { failureReason: CONFLICT })
          )

          const held = await stored(OP_ID)

          expect(result.outcome).toBe('hold')
          expect(held).toMatchObject({
            state: 'queued',
            held: { code: 'commit-conflict' }
          })

          const resubmitted = await service.resubmit(OP_ID, { counted: true })

          expect(resubmitted).toMatchObject({
            state: 'requested',
            document: '{"release":"v0.15.0"}\n',
            expectedBase: BLOB_SHA,
            resubmitCount: 1
          })
          expect(resubmitted.outbox.map(({ type }) => type)).toEqual(['submit'])
          expect(buildDocument).not.toHaveBeenCalled()
        }
      )

      test(
        'ends as stale when the pin ' + 'moved before the ' + 'resubmission',
        async () => {
          await seedPin('requested')
          await handler.handle(
            pinEvent('checks-failed', { failureReason: CONFLICT })
          )
          await service.resubmit(OP_ID, { counted: true })

          await handler.handle(
            pinEvent('checks-failed', {
              runAttempt: 2,
              failureReason: STALE
            })
          )

          expect(await stored(OP_ID)).toMatchObject({
            state: 'checks-failed',
            error: { code: 'operation-checks-failed' }
          })
        }
      )
    })

    describe('a failed apply', () => {
      async function seedDeploying () {
        await seedPin('deploying', {
          gitops: { commitSha: SHA, applyRunId: 25000000010 }
        })
      }

      test(
        'ends at deploy-failed with ' + 'no follow-up, retry or ' + 'revert',
        async () => {
          await seedDeploying()

          const result = await handler.handle(pinEvent('deploy-failed'))

          const ended = await stored(OP_ID)

          expect(result.outcome).toBe('advance')
          expect(ended).toMatchObject({
            state: 'deploy-failed',
            attempt: 1,
            error: { code: 'operation-deploy-failed' }
          })
          expect(ended).not.toHaveProperty('followUp')
          expect(ended).not.toHaveProperty('deferred')
          expect(ended).not.toHaveProperty('deferredAttempt')
          expect(ended).not.toHaveProperty('revertId')
          expect(ended).not.toHaveProperty('slot')
          expect(ended.outbox).toEqual([])
          expect(await countOperations({ type: 'team-file.revert' })).toBe(0)
          expect(await countOperations()).toBe(1)
          expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ operationId: OP_ID, alert: true }),
            'An apply failure that is not retried needs a platform engineer'
          )
        }
      )

      test('leaves a team file to its retry and revert', async () => {
        await seedTeamFile('deploying', {
          gitops: { commitSha: SHA, applyRunId: 25000000010 }
        })

        await handler.handle(
          exampleEvent('deploy-failed', { operationId: 'op-team-0001' })
        )

        const retrying = await stored('op-team-0001')

        expect(retrying).toMatchObject({
          state: 'deploy-failed',
          attempt: 2,
          retrying: true,
          slot: 'active'
        })
        expect(retrying.outbox.map(({ type }) => type)).toEqual(['apply'])
      })
    })

    describe('a deployed apply', () => {
      test(
        'goes to active with nothing read back, grants nothing and frees ' +
          'the slot',
        async () => {
          await seedPin('deploying', {
            gitops: { commitSha: SHA, applyRunId: 25000000010 }
          })

          await handler.handle(pinEvent('deployed'))

          const ended = await stored(OP_ID)

          expect(ended.state).toBe('active')
          expect(ended).not.toHaveProperty('slot')
          expect(tenantVerifier.verify).not.toHaveBeenCalled()
          expect(ensureCredential).not.toHaveBeenCalled()
          expect(await db.collection('teamDeployments').countDocuments()).toBe(
            0
          )
        }
      )
    })
  })
})
