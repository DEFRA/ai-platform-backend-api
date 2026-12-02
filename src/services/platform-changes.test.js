import { MongoClient } from 'mongodb'

import { pinPathOf } from '#/common/helpers/pin-path.js'
import { uuidv7 } from '#/common/helpers/uuid-v7.js'
import {
  breakGlassCommitsCursor,
  createOperationIndexes,
  externalPinOperationsCursor
} from '#/operations/operation-repository.js'
import { createPlatformChanges, SOURCE } from '#/services/platform-changes.js'

const DATABASE = 'platform-changes-test'
const DEPLOYMENTS = 'DEFRA/ai-platform-deployments'
const TENANTS = 'DEFRA/ai-platform-tenants'
const ENVIRONMENTS = ['infradev', 'qa']

describe('#createPlatformChanges', () => {
  let client
  let db
  let clock
  let pins
  let before
  let teamFileReader

  function nextMinute() {
    clock += 60000

    return new Date(clock).toISOString()
  }

  function sha() {
    return uuidv7().replaceAll('-', '').padEnd(40, '0').slice(0, 40)
  }

  // What `main` held for the pin at a commit, and at the commit before it.
  function pinAt(commitSha, document, previous = null) {
    pins.set(commitSha, document)
    before.set(commitSha, previous)
  }

  function base(overrides = {}) {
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

  function portal({ release = 'v0.15.0', ...overrides } = {}) {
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
        order: 'in-order',
        reason: null
      },
      requestedByUserId: 'user-1',
      ...overrides
    })
  }

  // A run the portal did not start (the release autoPin), with the pin it
  // committed.
  function run({
    release = 'v0.16.0',
    previousRelease = 'v0.15.0',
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
      pinAt(commitSha, { release, previousRelease })
    }

    return operation
  }

  function breakGlass({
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

  async function arrange(...operations) {
    await db.collection('operations').deleteMany({})

    if (operations.length > 0) {
      await db.collection('operations').insertMany(operations)
    }
  }

  function list(limit = 10, environments = ENVIRONMENTS) {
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
    test('is in progress while it holds the slot, and ended once it has none, with when it ended', async () => {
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
          order: 'in-order',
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
    })
  })

  describe('a run the portal did not start (a release autoPin)', () => {
    test('is a change from a release, with the release in the pin it committed and the one it replaced', async () => {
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
          order: 'in-order',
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
    })

    test('is a rollback when it moved the pin to an earlier release, and has no previous release when the pin had none', async () => {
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
    })

    test('ends when its last event was, or when it was last updated, or at an unknown time, as far as its record goes', async () => {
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
    })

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
  })

  describe("an engineer's break-glass commit", () => {
    test('is a change when it changed the pin, with the release before it as the previous', async () => {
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
          order: 'rollback',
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
    })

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

    test('is left out when it is in another repository, or for an environment not asked for, without reading either', async () => {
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
    })

    function commitsThatLeftThePinAlone(count) {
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

    test('is found behind more newer commits that left the pin alone than one page holds', async () => {
      const changed = breakGlass()

      pinAt(
        changed.gitops.commitSha,
        { release: 'v0.9.0' },
        { release: 'v0.15.0' }
      )
      await arrange(changed, ...commitsThatLeftThePinAlone(45))

      const { recent } = await list(10)

      expect(recent.map(summary)).toEqual([['break-glass', 'v0.9.0']])
    })

    test('stops at 10 pages of break-glass commits, with what it found and a warning, never reading further', async () => {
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
    })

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

  test('lists every kind together, newest first, and only as many ended ones as asked', async () => {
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
  })

  test('reads each commit once, however often the changes are listed', async () => {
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
  })

  test('throws when a pin cannot be read, and reads it again next time rather than keeping the failure', async () => {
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
  })

  describe('a change whose pin can never be read (F11)', () => {
    const httpError = (status) => Object.assign(new Error('GitHub'), { status })

    function changesWith(logger = { warn: vi.fn() }) {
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

    test('is left out, logged and not read again, when the pin at its break-glass commit is not JSON, and the other changes are still listed', async () => {
      const broken = breakGlass()
      const good = run({ release: 'v0.16.0' })

      await arrange(broken, good)
      teamFileReader.getDocumentAt.mockImplementation(async ({ commitSha }) => {
        if (commitSha === broken.gitops.commitSha) {
          throw new SyntaxError('Unexpected end of JSON input')
        }

        return { document: pins.get(commitSha) ?? null }
      })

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
    })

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

  test('empties what it kept once it holds too many, and still answers', async () => {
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
  })

  describe('the reads use an index', () => {
    async function plan(cursor) {
      const { queryPlanner } = await cursor.explain('queryPlanner')

      return JSON.stringify(queryPlanner.winningPlan)
    }

    test('of the runs, by the pin path (explain)', async () => {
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
