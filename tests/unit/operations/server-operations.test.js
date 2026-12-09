import { LockManager } from 'mongo-locks'
import { MongoClient } from 'mongodb'

import {
  fixtureEnvironmentRegistry,
  fixtureReleaseSource,
  fixtureSettingsSource
} from '../../../src/adapters/fixture-platform-sources.js'
import {
  FIXTURE_PIN_SETTINGS,
  FIXTURE_RELEASES,
  FIXTURE_SETTINGS_RELEASES
} from '../../../src/adapters/fixtures/platform-fixtures.js'
import {
  createMockTransport,
  mockOutcomeOfPurpose
} from '../../../src/adapters/mock-gitops-worker.js'
import {
  mockTeamFileReader
} from '../../../src/adapters/mock-team-file-reader.js'
import { gitopsSettings } from '../../../src/operations/gitops-settings.js'
import {
  createOperationIndexes,
  findOperation
} from '../../../src/operations/operation-repository.js'
import {
  createServerOperations
} from '../../../src/operations/server-operations.js'
import { exampleEvent, OID } from '../../fixtures/gitops-messages.js'

const DATABASE = 'server-operations-test'
// The settings release Infradev's fixture pin holds, and another one a
// deployment chooses.
const PINNED_SETTINGS = FIXTURE_SETTINGS_RELEASES.find(
  ({ tag }) => tag === FIXTURE_PIN_SETTINGS.infradev
)
const CHOSEN_SETTINGS = FIXTURE_SETTINGS_RELEASES[0]
const TARGET = {
  repository: 'DEFRA/ai-platform-tenants',
  team: 'alpha',
  path: 'environments/infradev/alpha.json'
}
const ITEM = { entryId: 'entry-1', modelSlug: 'gpt-4o', change: 'add' }

describe('server-operations', () => {
  const settings = gitopsSettings({
    environments: ['infradev'],
    outboxSweepMs: 20,
    sweepIntervalMs: 20
  })
  let client
  let db
  let locker
  let logger
  let transport
  let registry
  let ops
  let teams = 0

  function requestParams (overrides = {}) {
    teams += 1

    return {
      teamId: `team-${teams}`,
      environment: 'infradev',
      target: TARGET,
      items: [ITEM],
      requestedBy: `entra:${OID}`,
      requestedByUserId: 'user-1',
      idempotencyKey: `key-${teams}`,
      ...overrides
    }
  }

  function build (overrides = {}) {
    return createServerOperations({
      db,
      locker,
      logger,
      registry,
      settings,
      ...overrides,
      verifier: { verify: vi.fn().mockResolvedValue({ verified: true }) },
      buildDocument: vi.fn().mockResolvedValue({
        document: { environment: 'infradev', revision: 1 },
        expectedRevision: 0
      }),
      grantCredentials: vi.fn().mockResolvedValue(undefined)
    })
  }

  async function ended (operationId) {
    await transport.worker.idle()

    return findOperation(db, operationId)
  }

  beforeAll(async () => {
    client = await MongoClient.connect(process.env.MONGO_URI)
    db = client.db(DATABASE)
    locker = new LockManager(db.collection('mongo-locks'))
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
      'auditEvents',
      'mongo-locks'
    ]) {
      await db.collection(name).deleteMany({})
    }

    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    registry = {
      key: 'mock',
      reader: mockTeamFileReader,
      createTransport: vi.fn((deps) => {
        transport = createMockTransport(deps, { stageDurationMs: 0 })

        return transport
      })
    }
    ops = build()
  })

  afterEach(async () => {
    await ops.stop()
  })

  test('wires the runtime over the registry transport and its reader', () => {
    expect(registry.createTransport).toHaveBeenCalledWith({
      db,
      logger,
      handle: expect.any(Function)
    })
    expect(ops.transport).toBe(transport)
    expect(Object.keys(ops).sort()).toEqual([
      'controls',
      'external',
      'handler',
      'operations',
      'platform',
      'relay',
      'start',
      'stop',
      'sweeper',
      'transport',
      'verifier'
    ])
  })

  test('hands the transport the events handler', async () => {
    const { handle } = registry.createTransport.mock.calls[0][0]

    expect(
      await handle(exampleEvent('requested', { environment: 'sandbox' }))
    ).toEqual({ outcome: 'dropped', reason: 'unknown-environment' })
  })

  describe('with the mock transport', () => {
    test(
      'takes a request through to ' +
        'active, with every stage in its ' +
        'history',
      async () => {
        const { operation } = await ops.operations.request(requestParams())

        const done = await ended(operation._id)

        expect(done.state).toBe('active')
        expect(done.history.map(({ state }) => state)).toEqual([
          'requested',
          'committed',
          'deploying',
          'deployed',
          'verified',
          'active'
        ])
      }
    )

    test(
      'a request whose purpose forces checks-failed ends there and frees ' +
        'the file',
      async () => {
        const params = requestParams({ mockOutcome: 'checks-failed' })
        const { operation } = await ops.operations.request(params)

        const done = await ended(operation._id)

        expect(done).toMatchObject({
          state: 'checks-failed',
          error: { code: 'operation-checks-failed' }
        })
        expect(done.slot).toBeUndefined()
      }
    )

    test(
      'a requester in the reserved range forces deploy-failed, final at ' +
        'once',
      async () => {
        const params = requestParams({
          requestedBy: 'entra:00000000-0000-0000-0002-000000000009'
        })
        const { operation } = await ops.operations.request(params)

        const done = await ended(operation._id)

        expect(done).toMatchObject({
          state: 'deploy-failed',
          error: { code: 'operation-deploy-failed' }
        })
        expect(done.slot).toBeUndefined()
      }
    )
  })

  describe('the sweeps', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    test(
      'start runs the outbox sweep and the deadline sweep, and starts the ' +
        'transport',
      async () => {
        vi.useFakeTimers()
        vi.spyOn(ops.relay, 'sweep').mockResolvedValue(0)
        vi.spyOn(ops.sweeper, 'sweep').mockResolvedValue({})
        vi.spyOn(transport, 'start')

        ops.start()
        await vi.advanceTimersByTimeAsync(45)

        expect(ops.relay.sweep).toHaveBeenCalledTimes(2)
        expect(ops.sweeper.sweep).toHaveBeenCalledTimes(2)
        expect(transport.start).toHaveBeenCalledTimes(1)
      }
    )

    test('stop ends the sweeps and stops the transport', async () => {
      vi.useFakeTimers()
      vi.spyOn(ops.relay, 'sweep').mockResolvedValue(0)
      vi.spyOn(transport, 'stop')

      ops.start()
      await ops.stop()
      await vi.advanceTimersByTimeAsync(100)

      expect(ops.relay.sweep).not.toHaveBeenCalled()
      expect(transport.stop).toHaveBeenCalledTimes(1)
    })

    test(
      'stop waits for a sweep that is already running before it stops the ' +
        'transport',
      async () => {
        vi.useFakeTimers()

        let release
        vi.spyOn(ops.relay, 'sweep').mockImplementation(
          () => new Promise((resolve) => (release = resolve))
        )
        vi.spyOn(transport, 'stop')

        ops.start()
        await vi.advanceTimersByTimeAsync(25)

        let stopped = false
        const stopping = ops.stop().then(() => {
          stopped = true
        })

        await vi.advanceTimersByTimeAsync(1000)

        expect(stopped).toBe(false)
        expect(transport.stop).not.toHaveBeenCalled()

        release(0)
        await stopping

        expect(stopped).toBe(true)
        expect(transport.stop).toHaveBeenCalledTimes(1)
      }
    )

    test(
      'stop does not wait past its ' +
        'bound for a sweep that never ' +
        'finishes',
      async () => {
        vi.useFakeTimers()
        ops = build({ drainTimeoutMs: 50 })
        vi.spyOn(ops.relay, 'sweep').mockImplementation(
          () => new Promise(() => {})
        )
        vi.spyOn(transport, 'stop')

        ops.start()
        await vi.advanceTimersByTimeAsync(25)

        let stopped = false
        const stopping = ops.stop().then(() => {
          stopped = true
        })

        await vi.advanceTimersByTimeAsync(49)

        expect(stopped).toBe(false)

        await vi.advanceTimersByTimeAsync(2)
        await stopping

        expect(stopped).toBe(true)
        expect(transport.stop).toHaveBeenCalledTimes(1)
      }
    )

    test(
      'a sweep that fails is logged and tried again, without its message ' +
        'being lost to the server',
      async () => {
        vi.useFakeTimers()
        vi.spyOn(ops.relay, 'sweep')
          .mockRejectedValueOnce(new Error('mongo down'))
          .mockResolvedValue(0)

        ops.start()
        await vi.advanceTimersByTimeAsync(45)

        expect(logger.error).toHaveBeenCalledWith(
          { message: 'mongo down' },
          'The outbox sweep failed'
        )
        expect(ops.relay.sweep).toHaveBeenCalledTimes(2)
      }
    )

    test('a sweep never overlaps itself', async () => {
      vi.useFakeTimers()

      let release
      vi.spyOn(ops.relay, 'sweep').mockImplementation(
        () => new Promise((resolve) => (release = resolve))
      )

      ops.start()
      await vi.advanceTimersByTimeAsync(100)

      expect(ops.relay.sweep).toHaveBeenCalledTimes(1)

      release(0)
      await vi.advanceTimersByTimeAsync(25)

      expect(ops.relay.sweep).toHaveBeenCalledTimes(2)
    })
  })

  describe('the platform sources (B24 P7a)', () => {
    let platformOps

    beforeEach(() => {
      registry.releaseSource = fixtureReleaseSource
      registry.settingsSource = fixtureSettingsSource
      registry.environmentRegistry = fixtureEnvironmentRegistry
      platformOps = build()
    })

    afterEach(async () => {
      await platformOps.stop()
    })

    test(
      'builds the platform service over the registry releases, registry ' +
        'and reader',
      async () => {
        const result = await platformOps.platform.listReleases({
          environment: 'infradev'
        })

        expect(result.environment).toBe('infradev')
        // The first page: the 6 newest.
        expect(result.releases.map(({ tag }) => tag)).toEqual(
          FIXTURE_RELEASES.slice(0, 6).map(({ tag }) => tag)
        )
        expect(result.hasMore).toBe(true)
        expect(result.promotesFrom).toBeNull()
        await expect(platformOps.platform.listEnvironments()).resolves.toEqual([
          expect.objectContaining({ name: 'infradev', promotesFrom: null })
        ])
      }
    )

    test(
      'gives the operations service the release source, so a pin before ' +
        'the settings floor is refused',
      async () => {
        await expect(
          platformOps.operations.requestPin({
            environment: 'infradev',
            release: { tag: 'v0.9.0', sha: 'a'.repeat(40) },
            settings: 'v0.5.0',
            settingsSha: 'c'.repeat(40),
            order: 'in-order',
            pin: {
              release: 'v0.15.0',
              schemaVersion: 2,
              settings: null,
              settingsSha: null,
              sha: 'b'.repeat(40)
            },
            actor: { oid: OID, userId: 'user-1' },
            idempotencyKey: 'floor-key'
          })
        ).rejects.toMatchObject({
          data: { code: 'release-before-settings-pin' }
        })
      }
    )
  })

  describe('the mock path for a platform pin (B24 P7a)', () => {
    let platformOps

    beforeEach(() => {
      registry.releaseSource = fixtureReleaseSource
      registry.settingsSource = fixtureSettingsSource
      registry.environmentRegistry = fixtureEnvironmentRegistry
      registry.mockOutcomeOf = mockOutcomeOfPurpose
      platformOps = build()
    })

    afterEach(async () => {
      await platformOps.stop()
    })

    // A deployment of v0.15.0 to Infradev, as the route asks for it.
    async function deployV015 (reason) {
      const pin = await platformOps.platform.getEnvironment('infradev')
      const { operation } = await platformOps.operations.requestPin({
        environment: 'infradev',
        release: FIXTURE_RELEASES.find(({ tag }) => tag === 'v0.15.0'),
        settings: CHOSEN_SETTINGS.tag,
        settingsSha: CHOSEN_SETTINGS.sha,
        order: 'in-order',
        reason,
        pin: pin.pinned,
        actor: { oid: OID, userId: 'user-1' },
        idempotencyKey: `pin-${reason ?? 'plain'}`
      })

      await transport.worker.idle()

      return findOperation(db, operation._id)
    }

    const infradev = async () =>
      (await platformOps.platform.listEnvironments())[0]

    test(
      'a fresh database has Infradev pinned and running v0.14.0, with a ' +
        'release list of more than 6',
      async () => {
        const environment = await infradev()
        const list = await platformOps.platform.listReleases({
          environment: 'infradev'
        })

        expect(environment.pinned).toMatchObject({
          release: 'v0.14.0',
          schemaVersion: 2,
          settings: FIXTURE_PIN_SETTINGS.infradev,
          settingsSha: PINNED_SETTINGS.sha
        })
        expect(environment.runs).toEqual({
          release: 'v0.14.0',
          settings: {
            tag: FIXTURE_PIN_SETTINGS.infradev,
            sha: PINNED_SETTINGS.sha
          },
          deployedAt: '2026-11-02T10:00:00.000Z'
        })
        expect(list.releases).toHaveLength(6)
        expect(list.hasMore).toBe(true)
      }
    )

    test(
      'plays a pin to active, after which Infradev is pinned and runs the ' +
        'new release and the settings chosen',
      async () => {
        const done = await deployV015()

        expect(done.state).toBe('active')
        expect(done.history.map(({ state }) => state)).toEqual([
          'requested',
          'committed',
          'deploying',
          'deployed',
          'verified',
          'active'
        ])
        expect(await infradev()).toMatchObject({
          pinned: {
            release: 'v0.15.0',
            settings: CHOSEN_SETTINGS.tag,
            settingsSha: CHOSEN_SETTINGS.sha
          },
          runs: {
            release: 'v0.15.0',
            settings: { tag: CHOSEN_SETTINGS.tag, sha: CHOSEN_SETTINGS.sha }
          }
        })
      }
    )

    test(
      '[mock:checks-failed] in the reason ends in checks-failed, frees ' +
        'the environment and changes nothing it runs',
      async () => {
        const done = await deployV015('Try it [mock:checks-failed]')

        expect(done).toMatchObject({
          state: 'checks-failed',
          error: { code: 'operation-checks-failed' }
        })
        expect(done.slot).toBeUndefined()
        expect(await infradev()).toMatchObject({
          pinned: { release: 'v0.14.0' },
          runs: { release: 'v0.14.0' }
        })
      }
    )

    test(
      '[mock:deploy-failed] in the reason ends in deploy-failed and ' +
        'Infradev still runs v0.14.0',
      async () => {
        const done = await deployV015('[mock:deploy-failed]')

        expect(done).toMatchObject({
          state: 'deploy-failed',
          error: { code: 'operation-deploy-failed' }
        })
        expect(done.slot).toBeUndefined()
        expect((await infradev()).runs.release).toBe('v0.14.0')
      }
    )
  })

  test('takes its settings from the configuration when none are given', () => {
    const configured = createServerOperations({
      db,
      locker,
      logger,
      registry,
      verifier: { verify: vi.fn() },
      buildDocument: vi.fn(),
      grantCredentials: vi.fn()
    })

    expect(configured.operations.request).toEqual(expect.any(Function))
  })
})
