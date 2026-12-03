import { MongoClient } from 'mongodb'

import { pinPathOf } from '#/common/helpers/pin-path.js'
import { createOperationIndexes } from '#/operations/operation-repository.js'
import {
  appliedPinCursor,
  findRunning,
  PLATFORM_APPLY_WORKFLOW
} from '#/services/platform-runs.js'
import { uuidv7 } from '#/common/helpers/uuid-v7.js'

const DATABASE = 'platform-runs-test'
const ENVIRONMENT = 'infradev'
const REPOSITORY = 'DEFRA/ai-platform-deployments'

describe('#findRunning', () => {
  let client
  let db
  let clock = Date.parse('2026-11-20T10:00:00.000Z')
  let documents
  let teamFileReader
  let runReader
  let settingsSource
  let logger
  function nextMinute() {
    clock += 60000

    return new Date(clock).toISOString()
  }

  // A pin operation as the operations hold it. `release` is what the pin on
  // `main` holds at its commit (the service reads it from there).
  function operation({ release = 'v0.14.0', settings, ...overrides } = {}) {
    const createdAt = nextMinute()
    const commitSha = uuidv7().replaceAll('-', '').padEnd(40, '0').slice(0, 40)

    documents.set(
      commitSha,
      release === null
        ? null
        : { release, ...(settings && { schemaVersion: 2, settings }) }
    )

    return {
      _id: uuidv7(),
      type: 'pin.write',
      environment: ENVIRONMENT,
      state: 'active',
      target: { path: pinPathOf(ENVIRONMENT) },
      gitops: { commitSha, committedAt: createdAt },
      history: [
        { state: 'committed', at: createdAt },
        { state: 'deployed', at: `${createdAt.slice(0, 16)}:30.000Z` }
      ],
      createdAt,
      updatedAt: nextMinute(),
      ...overrides
    }
  }

  async function arrange(...operations) {
    await db.collection('operations').deleteMany({})

    if (operations.length > 0) {
      await db.collection('operations').insertMany(operations)
    }
  }

  function running() {
    return findRunning(
      {
        db,
        teamFileReader,
        runReader,
        repository: REPOSITORY,
        settingsSource,
        logger
      },
      ENVIRONMENT
    )
  }

  beforeAll(async () => {
    client = await MongoClient.connect(process.env.MONGO_URI)
    db = client.db(DATABASE)
  })

  afterAll(async () => {
    await client.db(DATABASE).dropDatabase()
    await client.close()
  })

  beforeEach(() => {
    documents = new Map()
    logger = { warn: vi.fn() }
    settingsSource = {
      getCommit: vi.fn(async (sha) => ({
        sha,
        committedAt: '2026-11-10T09:00:00.000Z',
        title: `settings ${sha.slice(0, 4)}`
      }))
    }
    teamFileReader = {
      getDocumentAt: vi.fn(async ({ path, commitSha }) => ({
        document:
          path === pinPathOf(ENVIRONMENT)
            ? (documents.get(commitSha) ?? null)
            : null
      }))
    }
    runReader = { getLatestPlatformApply: vi.fn(async () => null) }
  })

  test('reads the newest applied pin operation through an index on the pin path and commit time: no collection scan and no sort in memory (explain)', async () => {
    await createOperationIndexes(db)
    await arrange(operation(), operation({ release: 'v0.15.0' }))

    const { queryPlanner } = await appliedPinCursor(db, ENVIRONMENT).explain(
      'queryPlanner'
    )
    const plan = JSON.stringify(queryPlanner.winningPlan)

    expect(plan).toContain('"stage":"IXSCAN"')
    expect(plan).toContain('"indexName":"target.path_1_')
    expect(plan).not.toContain('COLLSCAN')
    expect(plan).not.toContain('"stage":"SORT"')
  })

  test('is the release in the pin at the commit of the newest applied pin operation, with when it deployed', async () => {
    const older = operation({ release: 'v0.13.0' })
    const newest = operation({ release: 'v0.15.0' })

    await arrange(older, newest)

    await expect(running()).resolves.toEqual({
      release: 'v0.15.0',
      settings: null,
      deployedAt: newest.history[1].at
    })
    expect(teamFileReader.getDocumentAt).toHaveBeenCalledWith({
      path: 'environments/infradev/platform.json',
      commitSha: newest.gitops.commitSha
    })
  })

  describe('an apply that reports a different release than the newest pin operation', () => {
    const applied = (deployedAt, release = 'v0.16.0') => ({
      release,
      appliedSha: 'c'.repeat(40),
      deployedAt,
      runUrl: 'https://github.com/DEFRA/ai-platform-deployments/actions/runs/9'
    })

    test('is what runs when it is later: an environment-wide apply writes no pin operation, so it is not recorded as one', async () => {
      const older = operation({ release: 'v0.15.0' })

      await arrange(older)
      runReader.getLatestPlatformApply.mockResolvedValue(
        applied('2026-11-25T08:00:00.000Z')
      )

      await expect(running()).resolves.toEqual({
        release: 'v0.16.0',
        settings: null,
        deployedAt: '2026-11-25T08:00:00.000Z'
      })
    })

    test('is not what runs when it is older than the operation', async () => {
      const newest = operation({ release: 'v0.15.0' })

      await arrange(newest)
      runReader.getLatestPlatformApply.mockResolvedValue(
        applied('2026-11-19T08:00:00.000Z')
      )

      await expect(running()).resolves.toEqual({
        release: 'v0.15.0',
        settings: null,
        deployedAt: newest.history[1].at
      })
    })

    test('leaves the operation standing when either has no time to compare', async () => {
      await arrange(
        operation({ release: 'v0.15.0', history: [], updatedAt: null })
      )
      runReader.getLatestPlatformApply.mockResolvedValue(
        applied('2026-11-25T08:00:00.000Z')
      )

      await expect(running()).resolves.toEqual({
        release: 'v0.15.0',
        settings: null,
        deployedAt: null
      })
    })
  })

  test.each([
    [
      'an external operation (a release autoPin or a manual submit)',
      { type: 'external.write', source: 'apply' }
    ],
    ['a portal operation that reached deployed', { state: 'deployed' }],
    ['a portal operation that reached verified', { state: 'verified' }],
    [
      'a timed-out operation that had got as far as deployed',
      { state: 'timed-out', leftState: 'deployed' }
    ]
  ])('counts %s', async (_name, overrides) => {
    await arrange(operation({ release: 'v0.12.0', ...overrides }))

    await expect(running()).resolves.toMatchObject({ release: 'v0.12.0' })
  })

  test.each([
    ['requested', { state: 'requested' }],
    ['committed (not applied yet)', { state: 'committed' }],
    ['deploying', { state: 'deploying' }],
    [
      'deploy-failed (the apply failed: it still runs what it ran)',
      { state: 'deploy-failed' }
    ],
    ['checks-failed', { state: 'checks-failed' }],
    [
      'timed-out before the apply finished',
      { state: 'timed-out', leftState: 'deploying' }
    ]
  ])('does not count a pin operation that is %s', async (_name, overrides) => {
    await arrange(
      operation({ release: 'v0.13.0' }),
      operation({ release: 'v0.15.0', ...overrides })
    )

    await expect(running()).resolves.toMatchObject({ release: 'v0.13.0' })
  })

  test('the commit that landed last wins, not the operation created last (a retry commits late)', async () => {
    const late = operation({ release: 'v0.14.0' })
    const early = operation({ release: 'v0.15.0' })

    late.gitops.committedAt = '2026-11-21T10:00:00.000Z'
    early.gitops.committedAt = '2026-11-20T10:00:00.000Z'

    await arrange(early, late)

    await expect(running()).resolves.toMatchObject({ release: 'v0.14.0' })
  })

  test('ignores operations of other environments and of other files', async () => {
    await arrange(
      operation({ release: 'v0.13.0' }),
      operation({ release: 'v0.15.0', environment: 'sandbox' }),
      operation({
        release: 'v0.15.0',
        target: { path: 'environments/infradev/alpha.json' }
      })
    )

    await expect(running()).resolves.toMatchObject({ release: 'v0.13.0' })
  })

  test('uses the time of the last update when the history has no deployed entry', async () => {
    const applied = operation({ history: [] })

    await arrange(applied)

    await expect(running()).resolves.toEqual({
      release: 'v0.14.0',
      settings: null,
      deployedAt: applied.updatedAt
    })
  })

  test('falls back to the latest successful apply run report when no operation is recorded', async () => {
    runReader.getLatestPlatformApply.mockResolvedValue({
      release: 'v0.14.0',
      appliedSha: 'c'.repeat(40),
      deployedAt: '2026-11-19T08:00:00.000Z',
      runUrl: 'https://github.com/DEFRA/ai-platform-deployments/actions/runs/7'
    })
    await arrange()

    await expect(running()).resolves.toEqual({
      release: 'v0.14.0',
      settings: null,
      deployedAt: '2026-11-19T08:00:00.000Z'
    })
    expect(runReader.getLatestPlatformApply).toHaveBeenCalledWith({
      repository: REPOSITORY,
      workflow: PLATFORM_APPLY_WORKFLOW,
      environment: ENVIRONMENT
    })
  })

  test("falls back to the run report when the newest operation's pin cannot be read at its commit", async () => {
    runReader.getLatestPlatformApply.mockResolvedValue({
      release: 'v0.11.0',
      appliedSha: 'c'.repeat(40),
      deployedAt: '2026-11-19T08:00:00.000Z',
      runUrl: 'https://github.com/x/y/actions/runs/1'
    })
    await arrange(operation({ release: null }))

    await expect(running()).resolves.toMatchObject({ release: 'v0.11.0' })
  })

  test('is null when nothing is recorded and no apply has reported', async () => {
    await arrange()

    await expect(running()).resolves.toBeNull()
  })

  test('lets a read failure through rather than guess', async () => {
    await arrange(operation())
    teamFileReader.getDocumentAt.mockRejectedValue(new Error('GitHub is down'))

    await expect(running()).rejects.toThrow('GitHub is down')
  })

  describe('the settings an environment runs (T19)', () => {
    const SETTINGS = 'e'.repeat(40)
    const REPORTED = 'f'.repeat(40)
    const read = (sha) => ({
      sha,
      title: `settings ${sha.slice(0, 4)}`,
      committedAt: '2026-11-10T09:00:00.000Z'
    })

    test('are the settings in a schema 2 pin at the commit of the newest applied operation, with the title and date of that commit', async () => {
      await arrange(operation({ release: 'v0.15.0', settings: SETTINGS }))

      await expect(running()).resolves.toMatchObject({
        release: 'v0.15.0',
        settings: read(SETTINGS)
      })
      expect(settingsSource.getCommit).toHaveBeenCalledWith(SETTINGS)
    })

    test('are null for a schema 1 pin, and no commit is read', async () => {
      await arrange(operation({ release: 'v0.15.0' }))

      await expect(running()).resolves.toMatchObject({ settings: null })
      expect(settingsSource.getCommit).not.toHaveBeenCalled()
    })

    test('are null for a schema 2 pin whose settings are null', async () => {
      await arrange(operation({ release: 'v0.15.0' }))
      documents.set([...documents.keys()][0], {
        release: 'v0.15.0',
        schemaVersion: 2,
        settings: null
      })

      await expect(running()).resolves.toMatchObject({ settings: null })
    })

    test('are the settings of the later apply report when it is later, with its commit read', async () => {
      await arrange(operation({ release: 'v0.15.0', settings: SETTINGS }))
      runReader.getLatestPlatformApply.mockResolvedValue({
        release: 'v0.16.0',
        settings: REPORTED,
        appliedSha: 'c'.repeat(40),
        deployedAt: '2026-11-25T08:00:00.000Z',
        runUrl: 'https://github.com/x/y/actions/runs/9'
      })

      await expect(running()).resolves.toEqual({
        release: 'v0.16.0',
        settings: read(REPORTED),
        deployedAt: '2026-11-25T08:00:00.000Z'
      })
    })

    test('are null from a report that predates settings (it carries none)', async () => {
      runReader.getLatestPlatformApply.mockResolvedValue({
        release: 'v0.14.0',
        appliedSha: 'c'.repeat(40),
        deployedAt: '2026-11-19T08:00:00.000Z',
        runUrl: 'https://github.com/x/y/actions/runs/9'
      })
      await arrange()

      await expect(running()).resolves.toMatchObject({
        release: 'v0.14.0',
        settings: null
      })
    })

    test('are the report’s settings when no operation is recorded', async () => {
      runReader.getLatestPlatformApply.mockResolvedValue({
        release: 'v0.14.0',
        settings: REPORTED,
        appliedSha: 'c'.repeat(40),
        deployedAt: '2026-11-19T08:00:00.000Z',
        runUrl: 'https://github.com/x/y/actions/runs/9'
      })
      await arrange()

      await expect(running()).resolves.toMatchObject({
        settings: read(REPORTED)
      })
    })

    test.each([
      [
        'a failed read',
        () => settingsSource.getCommit.mockRejectedValue(new Error('down'))
      ],
      ['no such commit', () => settingsSource.getCommit.mockResolvedValue(null)]
    ])(
      'keep the SHA with no title or date, and the release, when the commit read is %s',
      async (_name, fail) => {
        await arrange(operation({ release: 'v0.15.0', settings: SETTINGS }))
        fail()

        await expect(running()).resolves.toMatchObject({
          release: 'v0.15.0',
          settings: { sha: SETTINGS, title: null, committedAt: null }
        })
      }
    )

    test('log, without the commit text, a commit that could not be read', async () => {
      await arrange(operation({ release: 'v0.15.0', settings: SETTINGS }))
      settingsSource.getCommit.mockRejectedValue(new Error('down'))
      await running()

      expect(logger.warn).toHaveBeenCalledTimes(1)
    })
  })
})
