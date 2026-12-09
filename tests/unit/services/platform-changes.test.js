import { MongoClient } from 'mongodb'

import { pinPathOf } from '../../../src/common/helpers/pin-path.js'
import { uuidv7 } from '../../../src/common/helpers/uuid-v7.js'
import { createExternalOperations } from '../../../src/operations/external-operations.js'
import { gitopsSettings } from '../../../src/operations/gitops-settings.js'
import {
  breakGlassCommitsCursor,
  createOperationIndexes,
  externalPinOperationsAtCommitsCursor,
  externalPinOperationsCursor
} from '../../../src/operations/operation-repository.js'
import {
  createPlatformChanges,
  SOURCE
} from '../../../src/services/platform-changes.js'
import { exampleEvent } from '../../fixtures/gitops-messages.js'

const DATABASE = 'platform-changes-test'
const DEPLOYMENTS = 'DEFRA/ai-platform-deployments'
const TENANTS = 'DEFRA/ai-platform-tenants'
const ENVIRONMENTS = ['infradev', 'qa']
const SETTINGS = 'v0.3.0'
const PREVIOUS_SETTINGS = 'v0.2.0'

describe('platform changes', () => {
  let client
  let db
  let clock
  let pins
  let before
  let teamFileReader

  function nextMinute () {
    clock += 60000

    return new Date(clock).toISOString()
  }

  function sha () {
    return uuidv7().replaceAll('-', '').padEnd(40, '0').slice(0, 40)
  }

  // What `main` held for the pin at a commit, and at the commit before it.
  function pinAt (commitSha, document, previous = null) {
    pins.set(commitSha, document)
    before.set(commitSha, previous)
  }

  function base (overrides = {}) {
    const createdAt = nextMinute()

    return {
      _id: uuidv7(),
      environment: 'infradev',
      createdAt,
      updatedAt: createdAt,
      history: [{ state: 'deployed', at: createdAt }],
      ...overrides
    }
  }

  function portal ({ release = 'v0.15.0', ...overrides } = {}) {
    return base({
      type: 'pin.write',
      teamId: 'platform',
      state: 'active',
      target: {
        repository: DEPLOYMENTS,
        team: 'platform',
        path: pinPathOf('infradev')
      },
      pin: {
        release,
        previousRelease: 'v0.14.0',
        settings: SETTINGS,
        previousSettings: PREVIOUS_SETTINGS,
        order: 'in-order',
        reason: null
      },
      requestedByUserId: 'user-1',
      ...overrides
    })
  }

  // A run the portal did not start (the release autoPin), with the pin it
  // committed.
  function run ({
    release = 'v0.16.0',
    previousRelease = 'v0.15.0',
    settings,
    previousSettings = null,
    environment = 'infradev',
    commitSha = sha(),
    state = 'deployed',
    ...overrides
  } = {}) {
    const operation = base({
      type: 'external.write',
      externalKey: `${DEPLOYMENTS}:${uuidv7()}`,
      teamId: 'platform',
      environment,
      state,
      target: {
        repository: DEPLOYMENTS,
        team: 'platform',
        path: pinPathOf(environment)
      },
      gitops: commitSha ? { commitSha } : {},
      ...overrides
    })

    if (commitSha) {
      pinAt(commitSha, {
        release,
        previousRelease,
        ...(settings && {
          schemaVersion: 2,
          settings,
          settingsSha: 'f'.repeat(40),
          previousSettings
        })
      })
    }

    return operation
  }

  function breakGlass ({
    environment = 'infradev',
    repository = DEPLOYMENTS,
    commitSha = sha(),
    ...overrides
  } = {}) {
    return base({
      type: 'break-glass',
      externalKey: `${repository}:${commitSha}`,
      teamId: environment,
      environment,
      state: 'committed',
      target: { repository, team: null, path: null },
      gitops: { commitSha },
      ...overrides
    })
  }

  async function arrange (...operations) {
    await db.collection('operations').deleteMany({})

    if (operations.length > 0) {
      await db.collection('operations').insertMany(operations)
    }
  }

  function list (limit = 10, environments = ENVIRONMENTS) {
    return createPlatformChanges({
      db,
      teamFileReader,
      repository: DEPLOYMENTS
    }).list({ environments, limit })
  }

  const summary = (change) => [change.source, change.release]

  beforeAll(async () => {
    client = await MongoClient.connect(process.env.MONGO_URI)
    db = client.db(DATABASE)
    await createOperationIndexes(db)
  })

  afterAll(async () => {
    await client.db(DATABASE).dropDatabase()
    await client.close()
  })

  beforeEach(() => {
    clock = Date.parse('2026-11-20T10:00:00.000Z')
    pins = new Map()
    before = new Map()
    teamFileReader = {
      getDocumentAt: vi.fn(async ({ commitSha }) => ({
        document: pins.get(commitSha) ?? null
      })),
      getPreviousDocument: vi.fn(async ({ commitSha }) => ({
        document: before.get(commitSha) ?? null
      }))
    }
  })

  describe('a portal deployment', () => {
    test(
      'is in progress while it holds the slot, and ended once it has ' +
        'none, with when it ended',
      async () => {
        const open = portal({ state: 'deploying', slot: 'active' })
        const ended = portal({
          release: 'v0.14.0',
          history: [{ state: 'active', at: '2026-11-20T12:00:00.000Z' }]
        })

        await arrange(open, ended)

        const { inProgress, recent } = await list()

        expect(inProgress).toEqual([
          {
            id: open._id,
            environment: 'infradev',
            release: 'v0.15.0',
            previousRelease: 'v0.14.0',
            settings: SETTINGS,
            previousSettings: PREVIOUS_SETTINGS,
            order: 'in-order',
            settingsOrder: 'in-order',
            state: 'deploying',
            source: SOURCE.PORTAL,
            requestedByUserId: 'user-1',
            createdAt: open.createdAt,
            finishedAt: null
          }
        ])
        expect(recent).toEqual([
          expect.objectContaining({
            id: ended._id,
            source: 'portal',
            finishedAt: '2026-11-20T12:00:00.000Z'
          })
        ])
      }
    )
  })

  describe('a run the portal did not start (a release autoPin)', () => {
    test(
      'is a change from a release, with the release in the pin it ' +
        'committed and the one it replaced',
      async () => {
        const autoPin = run({ release: 'v0.16.0', previousRelease: 'v0.15.0' })

        await arrange(autoPin)

        const { recent, inProgress } = await list()

        expect(inProgress).toEqual([])
        expect(recent).toEqual([
          {
            id: autoPin._id,
            environment: 'infradev',
            release: 'v0.16.0',
            previousRelease: 'v0.15.0',
            settings: null,
            previousSettings: null,
            order: 'in-order',
            settingsOrder: null,
            state: 'deployed',
            source: SOURCE.RELEASE,
            requestedByUserId: undefined,
            createdAt: autoPin.createdAt,
            finishedAt: autoPin.history[0].at
          }
        ])
        expect(teamFileReader.getDocumentAt).toHaveBeenCalledWith({
          path: 'environments/infradev/platform.json',
          commitSha: autoPin.gitops.commitSha
        })
      }
    )

    test(
      'carries the settings tags of a schema 2 pin and the ones it ' +
        'replaced, never their commit, and null for a pin recorded before ' +
        'settings',
      async () => {
        const withSettings = run({
          release: 'v0.16.0',
          settings: SETTINGS,
          previousSettings: PREVIOUS_SETTINGS
        })
        const older = run({ release: 'v0.15.0', previousRelease: 'v0.14.0' })

        await arrange(withSettings, older)

        const { recent } = await list()
        const byId = new Map(recent.map((change) => [change.id, change]))

        expect(byId.get(withSettings._id)).toMatchObject({
          settings: SETTINGS,
          previousSettings: PREVIOUS_SETTINGS
        })
        expect(byId.get(withSettings._id)).not.toHaveProperty('settingsSha')
        expect(byId.get(older._id)).toMatchObject({
          settings: null,
          previousSettings: null
        })
      }
    )

    test(
      'is a rollback when it moved the pin to an earlier release, and has ' +
        'no previous release when the pin had none',
      async () => {
        await arrange(
          run({ release: 'v0.12.0', previousRelease: 'v0.15.0' }),
          run({ release: 'v0.1.0', previousRelease: null })
        )

        const { recent } = await list()

        expect(
          recent.map(({ order, previousRelease }) => [order, previousRelease])
        ).toEqual([
          ['in-order', null],
          ['rollback', 'v0.15.0']
        ])
      }
    )

    test(
      'ends when its last event was, or when it was last updated, or at ' +
        'an unknown time, as far as its record goes',
      async () => {
        const noHistory = run({
          history: undefined,
          updatedAt: '2026-11-20T11:00:00.000Z'
        })
        const nothing = run({ history: undefined, updatedAt: undefined })

        await arrange(noHistory, nothing)

        const { recent } = await list()

        expect(recent.map(({ id, finishedAt }) => [id, finishedAt])).toEqual(
          expect.arrayContaining([
            [noHistory._id, '2026-11-20T11:00:00.000Z'],
            [nothing._id, null]
          ])
        )
      }
    )

    test('is in progress while its run goes on, with no end time', async () => {
      const going = run({ state: 'deploying' })

      await arrange(going)

      const { inProgress, recent } = await list()

      expect(recent).toEqual([])
      expect(inProgress).toEqual([
        expect.objectContaining({
          id: going._id,
          source: 'release',
          state: 'deploying',
          finishedAt: null
        })
      ])
    })

    test.each([
      [
        'has not committed yet, so it has no release to show',
        { commitSha: null, state: 'requested' }
      ],
      ['committed a pin that names no release', { release: null }],
      [
        'wrote a file that is not a platform pin',
        { path: 'environments/infradev/alpha.json' }
      ]
    ])('is left out when it %s', async (_name, overrides) => {
      const { path, ...rest } = overrides
      const operation = run(rest)

      if (path) {
        operation.target.path = path
      }

      await arrange(operation)

      await expect(list()).resolves.toEqual({ inProgress: [], recent: [] })
    })

    test('is left out for an environment that is not asked for', async () => {
      await arrange(run({ environment: 'qa' }))

      await expect(list(10, ['infradev'])).resolves.toEqual({
        inProgress: [],
        recent: []
      })
    })

    describe('behind newer runs that show nothing', () => {
      const uncommitted = (count) =>
        Array.from({ length: count }, () =>
          run({ commitSha: null, state: 'checks-failed' })
        )
      const withNoRelease = (count) =>
        Array.from({ length: count }, () => run({ release: null }))

      test(
        'is found behind more newer runs that never committed than one ' +
          'page holds',
        async () => {
          const deployed = run({ release: 'v0.16.0' })

          await arrange(deployed, ...uncommitted(45))

          const { recent } = await list(10)

          expect(recent.map(summary)).toEqual([['release', 'v0.16.0']])
          expect(teamFileReader.getDocumentAt).toHaveBeenCalledTimes(1)
        }
      )

      test(
        'is found behind more newer runs whose pin names no release than ' +
          'one page holds',
        async () => {
          const deployed = run({ release: 'v0.16.0' })

          await arrange(deployed, ...withNoRelease(45))

          const { recent } = await list(10)

          expect(recent.map(summary)).toEqual([['release', 'v0.16.0']])
        }
      )

      test(
        'fills the list from several ' +
          'pages, and reads no further than ' +
          'that',
        async () => {
          await arrange(...Array.from({ length: 45 }, () => run()))

          const { recent } = await list(2)

          expect(recent).toHaveLength(2)
          expect(teamFileReader.getDocumentAt).toHaveBeenCalledTimes(20)
        }
      )

      test(
        'stops at 10 pages of runs, with what it found and a warning, ' +
          'never reading further',
        async () => {
          const deployed = run({ release: 'v0.16.0' })
          const logger = { warn: vi.fn() }

          await arrange(deployed, ...withNoRelease(200))

          const { recent } = await createPlatformChanges({
            db,
            teamFileReader,
            repository: DEPLOYMENTS,
            logger
          }).list({ environments: ENVIRONMENTS, limit: 10 })

          expect(recent).toEqual([])
          expect(teamFileReader.getDocumentAt).toHaveBeenCalledTimes(200)
          expect(logger.warn).toHaveBeenCalledTimes(1)
        }
      )
    })

    describe('and the apply of its commit, which are two runs', () => {
      const SUBMIT_RUN = 25000000001
      const APPLY_RUN = 25000000010
      const PLATFORM = pinPathOf('infradev')

      // The two events the runs report, recorded as the handler records them:
      // each run is its own operation, and both carry the commit.
      async function record (...events) {
        const external = createExternalOperations({
          db,
          corroborator: { corroborateRun: async () => ({ ok: true }) },
          settings: gitopsSettings({}),
          logger: { warn: vi.fn() }
        })

        for (const event of events) {
          await external.record(event)
        }
      }

      function reported (status, commitSha, overrides = {}) {
        return exampleEvent(status, {
          operationId: 'rel-v0-16-0-0000000001',
          team: 'platform',
          path: PLATFORM,
          commitSha,
          appliedSha: status === 'deployed' ? commitSha : undefined,
          ...overrides
        })
      }

      test(
        'is one change in progress, ' + 'not two, while the apply goes ' + 'on',
        async () => {
          const commitSha = sha()

          pinAt(commitSha, { release: 'v0.16.0', previousRelease: 'v0.15.0' })
          await arrange()
          await record(
            reported('committed', commitSha, { runId: SUBMIT_RUN }),
            reported('deploying', commitSha, { runId: APPLY_RUN })
          )

          const { inProgress, recent } = await list()

          expect(
            inProgress.map((change) => [change.release, change.state])
          ).toEqual([['v0.16.0', 'deploying']])
          expect(recent).toEqual([])
        }
      )

      test(
        'is one change that ended, not an apply and a submit still in ' +
          'progress, once the apply has finished',
        async () => {
          const commitSha = sha()

          pinAt(commitSha, { release: 'v0.16.0', previousRelease: 'v0.15.0' })
          await arrange()
          await record(
            reported('committed', commitSha, { runId: SUBMIT_RUN }),
            reported('deploying', commitSha, { runId: APPLY_RUN }),
            reported('deployed', commitSha, { runId: APPLY_RUN })
          )

          const { inProgress, recent } = await list()

          expect(inProgress).toEqual([])
          expect(
            recent.map((change) => [change.release, change.state])
          ).toEqual([['v0.16.0', 'deployed']])
        }
      )

      test('is one change that ended when its apply failed', async () => {
        const commitSha = sha()

        pinAt(commitSha, { release: 'v0.16.0', previousRelease: 'v0.15.0' })
        await arrange()
        await record(
          reported('committed', commitSha, { runId: SUBMIT_RUN }),
          reported('deploy-failed', commitSha, { runId: APPLY_RUN })
        )

        const { inProgress, recent } = await list()

        expect(inProgress).toEqual([])
        expect(recent.map((change) => change.state)).toEqual(['deploy-failed'])
      })

      test(
        'stays in progress while ' + 'only its submit has ' + 'committed',
        async () => {
          const commitSha = sha()

          pinAt(commitSha, { release: 'v0.16.0', previousRelease: 'v0.15.0' })
          await arrange()
          await record(reported('committed', commitSha, { runId: SUBMIT_RUN }))

          const { inProgress, recent } = await list()

          expect(inProgress.map((change) => change.state)).toEqual([
            'committed'
          ])
          expect(recent).toEqual([])
        }
      )

      test(
        'is not joined with a run of ' +
          'another commit or another ' +
          'environment',
        async () => {
          const submitted = sha()
          const applied = sha()
          const otherEnvironment = run({
            environment: 'qa',
            commitSha: submitted,
            state: 'deployed'
          })

          pinAt(submitted, { release: 'v0.16.0', previousRelease: 'v0.15.0' })
          pinAt(applied, { release: 'v0.17.0', previousRelease: 'v0.16.0' })
          await arrange(otherEnvironment)
          await record(
            reported('committed', submitted, { runId: SUBMIT_RUN }),
            reported('deployed', applied, { runId: APPLY_RUN })
          )

          const { inProgress, recent } = await list()

          expect(inProgress.map((change) => change.release)).toEqual([
            'v0.16.0'
          ])
          expect(recent.map((change) => change.release).sort()).toEqual([
            'v0.16.0',
            'v0.17.0'
          ])
        }
      )

      describe('when two runs are as far along as each other', () => {
        const at = '2026-11-20T10:00:00.000Z'

        function applying (overrides) {
          return run({ state: 'deploying', ...overrides })
        }

        test.each([
          ['recorded later', { createdAt: '2026-11-20T10:05:00.000Z' }],
          ['recorded at the same time with the larger id', { _id: 'z' }]
        ])('only the one %s is the change', async (_name, later) => {
          const commitSha = sha()
          const first = applying({ commitSha, createdAt: at, _id: 'a' })
          const second = applying({
            commitSha,
            createdAt: at,
            _id: 'b',
            ...later
          })

          // Either order of insertion: the choice is the runs', not the read's.
          for (const operations of [
            [first, second],
            [second, first]
          ]) {
            await arrange(...operations)

            const { inProgress } = await list()

            expect(inProgress.map(({ id }) => id)).toEqual([second._id])
          }
        })
      })

      describe('once many submits have been followed by their applies', () => {
        // Each pair is a submit that stays `committed` and the apply that
        // ended after it; the submits come last, so they are the newest open.
        function pairs (count) {
          return Array.from({ length: count }, () => {
            const commitSha = sha()

            return [
              run({ commitSha, state: 'deployed' }),
              run({ commitSha, state: 'committed' })
            ]
          }).flat()
        }

        test(
          'shows the run that is still going, and never reads or warns of ' +
            'the submits it was found behind',
          async () => {
            const going = run({ state: 'deploying' })
            const logger = { warn: vi.fn() }

            await arrange(going, ...pairs(210))

            const { inProgress } = await createPlatformChanges({
              db,
              teamFileReader,
              repository: DEPLOYMENTS,
              logger
            }).list({ environments: ENVIRONMENTS, limit: 10 })

            expect(inProgress.map(({ id }) => id)).toEqual([going._id])
            expect(logger.warn).not.toHaveBeenCalled()
          }
        )
      })
    })
  })

  describe("an engineer's break-glass commit", () => {
    test(
      'is a change when it changed the pin, with the release before it as ' +
        'the previous',
      async () => {
        const commit = breakGlass()

        pinAt(
          commit.gitops.commitSha,
          { release: 'v0.9.0', schemaVersion: 1 },
          { release: 'v0.15.0', schemaVersion: 1 }
        )
        await arrange(commit)

        const { recent, inProgress } = await list()

        expect(inProgress).toEqual([])
        expect(recent).toEqual([
          {
            id: commit._id,
            environment: 'infradev',
            release: 'v0.9.0',
            previousRelease: 'v0.15.0',
            settings: null,
            previousSettings: null,
            order: 'rollback',
            settingsOrder: null,
            state: 'committed',
            source: SOURCE.BREAK_GLASS,
            requestedByUserId: undefined,
            createdAt: commit.createdAt,
            finishedAt: commit.history[0].at
          }
        ])
        expect(teamFileReader.getPreviousDocument).toHaveBeenCalledWith({
          path: 'environments/infradev/platform.json',
          commitSha: commit.gitops.commitSha
        })
      }
    )

    test(
      'carries the settings in the pin at the commit, and the settings ' +
        'the pin before it held as the previous',
      async () => {
        const commit = breakGlass()

        pinAt(
          commit.gitops.commitSha,
          { release: 'v0.9.0', schemaVersion: 2, settings: SETTINGS },
          {
            release: 'v0.9.0',
            schemaVersion: 2,
            settings: PREVIOUS_SETTINGS
          }
        )
        await arrange(commit)

        const { recent } = await list()

        expect(recent[0]).toMatchObject({
          settings: SETTINGS,
          previousSettings: PREVIOUS_SETTINGS,
          settingsOrder: 'in-order'
        })
      }
    )

    test(
      'is a settings rollback when the pin at the commit holds earlier ' +
        'settings than the pin before it',
      async () => {
        const commit = breakGlass()

        pinAt(
          commit.gitops.commitSha,
          { release: 'v0.9.0', schemaVersion: 2, settings: PREVIOUS_SETTINGS },
          { release: 'v0.9.0', schemaVersion: 2, settings: SETTINGS }
        )
        await arrange(commit)

        const { recent } = await list()

        expect(recent[0]).toMatchObject({
          order: 'in-order',
          settingsOrder: 'rollback'
        })
      }
    )

    test('has no previous release when the commit made the pin', async () => {
      const commit = breakGlass()

      pinAt(commit.gitops.commitSha, { release: 'v0.9.0' }, null)
      await arrange(commit)

      const { recent } = await list()

      expect(recent[0]).toMatchObject({
        release: 'v0.9.0',
        previousRelease: null,
        order: 'in-order'
      })
    })

    test.each([
      ['left the pin as it was', { release: 'v0.9.0' }, { release: 'v0.9.0' }],
      ['left no pin', null, { release: 'v0.9.0' }],
      ['left a pin that names no release', { schemaVersion: 1 }, null]
    ])('is left out when it %s', async (_name, after, previous) => {
      const commit = breakGlass()

      pinAt(commit.gitops.commitSha, after, previous)
      await arrange(commit)

      await expect(list()).resolves.toEqual({ inProgress: [], recent: [] })
    })

    test(
      'is left out when it is in another repository, or for an ' +
        'environment not asked for, without reading either',
      async () => {
        const tenants = breakGlass({ repository: TENANTS })
        const qa = breakGlass({ environment: 'qa' })

        pinAt(tenants.gitops.commitSha, { release: 'v0.9.0' })
        pinAt(qa.gitops.commitSha, { release: 'v0.9.0' })
        await arrange(tenants, qa)

        await expect(list(10, ['infradev'])).resolves.toEqual({
          inProgress: [],
          recent: []
        })
        expect(teamFileReader.getDocumentAt).not.toHaveBeenCalled()
      }
    )

    function commitsThatLeftThePinAlone (count) {
      return Array.from({ length: count }, () => {
        const commit = breakGlass()

        pinAt(
          commit.gitops.commitSha,
          { release: 'v0.9.0' },
          { release: 'v0.9.0' }
        )

        return commit
      })
    }

    test(
      'is found behind more newer commits that left the pin alone than ' +
        'one page holds',
      async () => {
        const changed = breakGlass()

        pinAt(
          changed.gitops.commitSha,
          { release: 'v0.9.0' },
          { release: 'v0.15.0' }
        )
        await arrange(changed, ...commitsThatLeftThePinAlone(45))

        const { recent } = await list(10)

        expect(recent.map(summary)).toEqual([['break-glass', 'v0.9.0']])
      }
    )

    test(
      'stops at 10 pages of break-glass commits, with what it found and a ' +
        'warning, never reading further',
      async () => {
        const changed = breakGlass()

        pinAt(
          changed.gitops.commitSha,
          { release: 'v0.9.0' },
          { release: 'v0.15.0' }
        )
        await arrange(changed, ...commitsThatLeftThePinAlone(200))

        const logger = { warn: vi.fn() }
        const { recent } = await createPlatformChanges({
          db,
          teamFileReader,
          repository: DEPLOYMENTS,
          logger
        }).list({ environments: ENVIRONMENTS, limit: 10 })

        expect(recent).toEqual([])
        expect(teamFileReader.getPreviousDocument).toHaveBeenCalledTimes(200)
        expect(logger.warn).toHaveBeenCalledTimes(1)
      }
    )

    test('reads no further than it takes to fill the list', async () => {
      const changed = Array.from({ length: 45 }, () => {
        const commit = breakGlass()

        pinAt(
          commit.gitops.commitSha,
          { release: 'v0.9.0' },
          { release: 'v0.15.0' }
        )

        return commit
      })

      await arrange(...changed)

      const { recent } = await list(2)

      expect(recent).toHaveLength(2)
      expect(teamFileReader.getPreviousDocument).toHaveBeenCalledTimes(20)
    })
  })

  test(
    'lists every kind together, newest first, and only as many ended ones ' +
      'as asked',
    async () => {
      const first = portal({ release: 'v0.13.0' })
      const second = run({ release: 'v0.14.0', previousRelease: 'v0.13.0' })
      const commit = breakGlass()

      pinAt(
        commit.gitops.commitSha,
        { release: 'v0.15.0' },
        { release: 'v0.14.0' }
      )

      const third = commit
      const fourth = portal({ release: 'v0.16.0' })

      await arrange(first, second, third, fourth)

      const { recent } = await list(3)

      expect(recent.map(summary)).toEqual([
        ['portal', 'v0.16.0'],
        ['break-glass', 'v0.15.0'],
        ['release', 'v0.14.0']
      ])
    }
  )

  test(
    'reads each commit once, ' + 'however often the changes are ' + 'listed',
    async () => {
      const commit = breakGlass()

      pinAt(
        commit.gitops.commitSha,
        { release: 'v0.15.0' },
        { release: 'v0.14.0' }
      )
      await arrange(run(), commit)

      const changes = createPlatformChanges({
        db,
        teamFileReader,
        repository: DEPLOYMENTS
      })

      await changes.list({ environments: ENVIRONMENTS, limit: 10 })
      await changes.list({ environments: ENVIRONMENTS, limit: 10 })

      expect(teamFileReader.getDocumentAt).toHaveBeenCalledTimes(2)
      expect(teamFileReader.getPreviousDocument).toHaveBeenCalledTimes(1)
    }
  )

  test(
    'throws when a pin cannot be read, and reads it again next time ' +
      'rather than keeping the failure',
    async () => {
      const autoPin = run()

      await arrange(autoPin)
      teamFileReader.getDocumentAt.mockRejectedValueOnce(
        new Error('GitHub is down')
      )

      const changes = createPlatformChanges({
        db,
        teamFileReader,
        repository: DEPLOYMENTS
      })

      await expect(
        changes.list({ environments: ENVIRONMENTS, limit: 10 })
      ).rejects.toThrow('GitHub is down')
      await expect(
        changes.list({ environments: ENVIRONMENTS, limit: 10 })
      ).resolves.toMatchObject({ recent: [{ id: autoPin._id }] })
    }
  )

  describe('a change whose pin can never be read (F11)', () => {
    const httpError = (status) => Object.assign(new Error('GitHub'), { status })

    function changesWith (logger = { warn: vi.fn() }) {
      return {
        logger,
        changes: createPlatformChanges({
          db,
          teamFileReader,
          repository: DEPLOYMENTS,
          logger
        })
      }
    }

    test(
      'is left out, logged and not read again, when the pin at its ' +
        'break-glass commit is not JSON, and the other changes are still ' +
        'listed',
      async () => {
        const broken = breakGlass()
        const good = run({ release: 'v0.16.0' })

        await arrange(broken, good)
        teamFileReader.getDocumentAt.mockImplementation(
          async ({ commitSha }) => {
            if (commitSha === broken.gitops.commitSha) {
              throw new SyntaxError('Unexpected end of JSON input')
            }

            return { document: pins.get(commitSha) ?? null }
          }
        )

        const { changes, logger } = changesWith()
        const first = await changes.list({
          environments: ENVIRONMENTS,
          limit: 10
        })
        const second = await changes.list({
          environments: ENVIRONMENTS,
          limit: 10
        })

        expect(first.recent.map(summary)).toEqual([['release', 'v0.16.0']])
        expect(second).toEqual(first)
        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect(
          teamFileReader.getDocumentAt.mock.calls.filter(
            ([{ commitSha }]) => commitSha === broken.gitops.commitSha
          )
        ).toHaveLength(1)
      }
    )

    test.each([
      ['GitHub no longer has the commit (404)', 404],
      ['GitHub cannot resolve the commit (422)', 422]
    ])(
      'is left out when %s, for a break-glass commit',
      async (_name, status) => {
        const broken = breakGlass()

        await arrange(broken)
        teamFileReader.getPreviousDocument.mockRejectedValue(httpError(status))

        const { changes } = changesWith()

        await expect(
          changes.list({ environments: ENVIRONMENTS, limit: 10 })
        ).resolves.toEqual({ inProgress: [], recent: [] })
      }
    )

    test('is left out when the pin a run committed is not JSON', async () => {
      const broken = run()

      await arrange(broken)
      teamFileReader.getDocumentAt.mockRejectedValue(new SyntaxError('bad'))

      const { changes } = changesWith()

      await expect(
        changes.list({ environments: ENVIRONMENTS, limit: 10 })
      ).resolves.toEqual({ inProgress: [], recent: [] })
    })

    test.each([
      ['a server error (500)', httpError(500)],
      ['a rate limit (403)', httpError(403)],
      ['a network failure', new Error('socket hang up')]
    ])(
      'still throws, and is read again next time, for %s',
      async (_name, error) => {
        const autoPin = run()

        await arrange(autoPin)
        teamFileReader.getDocumentAt.mockRejectedValueOnce(error)

        const { changes } = changesWith()

        await expect(
          changes.list({ environments: ENVIRONMENTS, limit: 10 })
        ).rejects.toBe(error)
        await expect(
          changes.list({ environments: ENVIRONMENTS, limit: 10 })
        ).resolves.toMatchObject({ recent: [{ id: autoPin._id }] })
      }
    )
  })

  test(
    'empties what it kept once it ' + 'holds too many, and still ' + 'answers',
    async () => {
      const changes = createPlatformChanges({
        db,
        teamFileReader,
        repository: DEPLOYMENTS
      })

      // Ten new commits each round: past 500 read, the kept reads are emptied.
      for (let round = 0; round < 55; round += 1) {
        await arrange(...Array.from({ length: 10 }, () => run()))

        const { recent } = await changes.list({
          environments: ENVIRONMENTS,
          limit: 10
        })

        expect(recent).toHaveLength(10)
      }

      expect(teamFileReader.getDocumentAt).toHaveBeenCalledTimes(550)
    }
  )

  describe('the reads use an index', () => {
    async function plan (cursor) {
      const explained = await cursor.explain('queryPlanner')

      // A find reports `queryPlanner`; an aggregation, per stage or as one.
      return JSON.stringify(explained.queryPlanner ?? explained)
    }

    test('of the ended runs, by the pin path (explain)', async () => {
      await arrange(run())

      const winning = await plan(
        externalPinOperationsCursor(db, {
          environments: ENVIRONMENTS,
          status: 'recent'
        })
      )

      expect(winning).toContain('"indexName":"target.path_1_')
      expect(winning).not.toContain('COLLSCAN')
    })

    test('of the runs still going, by the pin path (explain)', async () => {
      await arrange(run({ state: 'deploying' }))

      const winning = await plan(
        externalPinOperationsCursor(db, {
          environments: ENVIRONMENTS,
          status: 'open'
        })
      )

      expect(winning).toContain('"indexName":"target.path_1_')
      expect(winning).not.toContain('COLLSCAN')
    })

    test(
      'of the runs that share a commit with another, by the pin path ' +
        '(explain)',
      async () => {
        await arrange(run())

        const winning = await plan(
          externalPinOperationsAtCommitsCursor(db, {
            paths: [pinPathOf('infradev')],
            commitShas: [sha()]
          })
        )

        expect(winning).toContain('"indexName":"target.path_1_')
        expect(winning).not.toContain('COLLSCAN')
      }
    )

    test('of the break-glass commits, by environment (explain)', async () => {
      await arrange(breakGlass())

      const winning = await plan(
        breakGlassCommitsCursor(db, {
          environments: ENVIRONMENTS,
          repository: DEPLOYMENTS
        })
      )

      expect(winning).toContain('"stage":"IXSCAN"')
      expect(winning).not.toContain('COLLSCAN')
    })
  })
})
