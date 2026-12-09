import { MongoClient } from 'mongodb'

import { uuidv7 } from '../../../src/common/helpers/uuid-v7.js'
import {
  claimOutboxEntry,
  compareAndSet,
  createOperationIndexes,
  findByIdempotencyKey,
  findBreakGlassCommits,
  findExternalPinOperations,
  findExternalPinOperationsAtCommits,
  findOperation,
  findOverdue,
  findPendingOutbox,
  findPlatformPins,
  findSlotHolder,
  findTeamOperation,
  findTeamOperations,
  findVerificationDue,
  insertOperation,
  isDuplicateKey,
  markOutboxPublished
} from '../../../src/operations/operation-repository.js'

function newOperation (overrides = {}) {
  // The driver stores an undefined field as null, so a field a test wants
  // absent is dropped here.
  return Object.fromEntries(
    Object.entries({
      _id: uuidv7(),
      type: 'team-file.write',
      teamId: 'team-1',
      environment: 'infradev',
      state: 'requested',
      stateVersion: 0,
      attempt: 1,
      slot: 'active',
      idempotencyKeys: [uuidv7()],
      history: [],
      outbox: [],
      outboxPending: false,
      ...overrides
    }).filter(([, value]) => value !== undefined)
  )
}

describe('the operation repository', () => {
  let client
  let db

  beforeAll(async () => {
    client = await MongoClient.connect(process.env.MONGO_URI)
    db = client.db('operation-repository-test')
    await createOperationIndexes(db)
  })

  afterAll(async () => {
    await client.db('operation-repository-test').dropDatabase()
    await client.close()
  })

  beforeEach(async () => {
    await db.collection('operations').deleteMany({})
  })

  describe('the portal’s platform pins', () => {
    const pin = {
      release: 'v0.15.0',
      previousRelease: 'v0.14.0',
      order: 'in-order'
    }

    async function seed () {
      const base = '2026-11-20T10:0'
      const rows = [
        newOperation({
          _id: 'open-dev',
          type: 'pin.write',
          teamId: 'platform',
          environment: 'infradev',
          pin,
          createdAt: `${base}5:00Z`
        }),
        newOperation({
          _id: 'ended-dev',
          type: 'pin.write',
          teamId: 'platform',
          environment: 'infradev',
          pin,
          slot: undefined,
          idempotencyKeys: ['a'],
          createdAt: `${base}1:00Z`
        }),
        newOperation({
          _id: 'ended-qa',
          type: 'pin.write',
          teamId: 'platform',
          environment: 'qa',
          pin,
          slot: undefined,
          idempotencyKeys: ['b'],
          createdAt: `${base}3:00Z`
        }),
        newOperation({
          _id: 'ended-other-env',
          type: 'pin.write',
          teamId: 'platform',
          environment: 'prod',
          pin,
          slot: undefined,
          idempotencyKeys: ['c'],
          createdAt: `${base}4:00Z`
        }),
        newOperation({
          _id: 'external-pin',
          type: 'external.autoPin',
          teamId: 'infradev',
          environment: 'infradev',
          slot: undefined,
          idempotencyKeys: undefined,
          createdAt: `${base}6:00Z`
        }),
        newOperation({
          _id: 'team-file',
          environment: 'infradev',
          slot: undefined,
          idempotencyKeys: ['d'],
          createdAt: `${base}7:00Z`
        }),
        newOperation({
          _id: 'pin-without-details',
          type: 'pin.write',
          teamId: 'platform',
          environment: 'qa',
          slot: undefined,
          idempotencyKeys: ['e'],
          createdAt: `${base}8:00Z`
        })
      ]

      await db.collection('operations').insertMany(rows)
    }

    test('finds the open ones, which hold the environment’s slot', async () => {
      await seed()

      const open = await findPlatformPins(db, {
        environments: ['infradev', 'qa'],
        status: 'open'
      })

      expect(open.map(({ _id }) => _id)).toEqual(['open-dev'])
    })

    test(
      'finds the ended ones newest first in the environments asked for, ' +
        'leaving out external pins, team files and a pin with no details',
      async () => {
        await seed()

        const recent = await findPlatformPins(db, {
          environments: ['infradev', 'qa'],
          status: 'recent'
        })

        expect(recent.map(({ _id }) => _id)).toEqual(['ended-qa', 'ended-dev'])
      }
    )

    test('stops at the limit', async () => {
      await seed()

      expect(
        await findPlatformPins(db, {
          environments: ['infradev', 'qa', 'prod'],
          status: 'recent',
          limit: 1
        })
      ).toHaveLength(1)
    })

    test('is served by a partial index on the newest first', async () => {
      const indexes = await db.collection('operations').indexes()

      expect(indexes).toContainEqual(
        expect.objectContaining({
          key: { createdAt: -1 },
          partialFilterExpression: { type: 'pin.write' }
        })
      )
    })
  })

  describe('the runs and commits that change a platform pin', () => {
    const REPO = 'DEFRA/ai-platform-deployments'

    function run (id, overrides = {}) {
      return newOperation({
        _id: id,
        type: 'external.write',
        teamId: 'platform',
        environment: 'infradev',
        slot: undefined,
        idempotencyKeys: undefined,
        externalKey: `${REPO}:${id}`,
        state: 'deployed',
        gitops: { commitSha: id.padEnd(40, '0') },
        target: {
          repository: REPO,
          path: 'environments/infradev/platform.json'
        },
        ...overrides
      })
    }

    function commit (id, overrides = {}) {
      return newOperation({
        _id: id,
        type: 'break-glass',
        teamId: 'infradev',
        environment: 'infradev',
        slot: undefined,
        idempotencyKeys: undefined,
        externalKey: `${REPO}:${id}`,
        state: 'committed',
        target: { repository: REPO, team: null, path: null },
        gitops: { commitSha: id.padEnd(40, '0') },
        ...overrides
      })
    }

    test(
      'finds the runs that wrote an environment’s pin, open while they ' +
        'run and recent once they end, newest first, and no other',
      async () => {
        await db.collection('operations').insertMany([
          run('r1', { state: 'deploying', createdAt: '2026-11-20T10:01:00Z' }),
          run('r2', { createdAt: '2026-11-20T10:02:00Z' }),
          run('r3', {
            state: 'deploy-failed',
            createdAt: '2026-11-20T10:03:00Z'
          }),
          run('r4', {
            environment: 'qa',
            target: { repository: REPO, path: 'environments/qa/platform.json' },
            createdAt: '2026-11-20T10:04:00Z'
          }),
          run('r5', {
            target: {
              repository: REPO,
              path: 'environments/infradev/alpha.json'
            },
            createdAt: '2026-11-20T10:05:00Z'
          }),
          run('r6', {
            externalKey: undefined,
            createdAt: '2026-11-20T10:06:00Z'
          }),
          newOperation({ _id: 'team-file', createdAt: '2026-11-20T10:07:00Z' })
        ])

        const find = (status, environments = ['infradev']) =>
          findExternalPinOperations(db, { environments, status })

        expect((await find('open')).map(({ _id }) => _id)).toEqual(['r1'])
        expect((await find('recent')).map(({ _id }) => _id)).toEqual([
          'r3',
          'r2'
        ])
        expect(
          (await find('recent', ['infradev', 'qa'])).map(({ _id }) => _id)
        ).toEqual(['r4', 'r3', 'r2'])
        expect(
          await findExternalPinOperations(db, {
            environments: ['infradev', 'qa'],
            status: 'recent',
            limit: 1
          })
        ).toHaveLength(1)
      }
    )

    test(
      'leaves out the runs that have not committed, and pages through the ' +
        'rest',
      async () => {
        await db
          .collection('operations')
          .insertMany([
            run('r1', { createdAt: '2026-11-20T10:01:00Z' }),
            run('r2', { createdAt: '2026-11-20T10:02:00Z' }),
            run('r3', { gitops: {}, createdAt: '2026-11-20T10:03:00Z' }),
            run('r4', { gitops: undefined, createdAt: '2026-11-20T10:04:00Z' }),
            run('r5', { createdAt: '2026-11-20T10:05:00Z' })
          ])

        const page = async (skip) =>
          (
            await findExternalPinOperations(db, {
              environments: ['infradev'],
              status: 'recent',
              limit: 2,
              skip
            })
          ).map(({ _id }) => _id)

        expect(await page(0)).toEqual(['r5', 'r2'])
        expect(await page(2)).toEqual(['r1'])
      }
    )

    test(
      'finds the runs of the same pin that committed the same commits, ' +
        'whatever their state',
      async () => {
        const at = (id) => id.padEnd(40, '0')

        await db.collection('operations').insertMany([
          run('submit', { state: 'committed', gitops: { commitSha: at('a') } }),
          run('apply', { gitops: { commitSha: at('a') } }),
          run('other-commit', { gitops: { commitSha: at('b') } }),
          run('other-pin', {
            target: { repository: REPO, path: 'environments/qa/platform.json' },
            gitops: { commitSha: at('a') }
          }),
          run('not-external', {
            externalKey: undefined,
            gitops: { commitSha: at('a') }
          })
        ])

        const found = await findExternalPinOperationsAtCommits(db, {
          paths: ['environments/infradev/platform.json'],
          commitShas: [at('a')]
        })

        expect(found.map(({ _id }) => _id).sort()).toEqual(['apply', 'submit'])
      }
    )

    test(
      'finds the break-glass commits of a repository for the environments ' +
        'asked for, newest first, with a commit',
      async () => {
        await db.collection('operations').insertMany([
          commit('c1', { createdAt: '2026-11-20T10:01:00Z' }),
          commit('c2', { createdAt: '2026-11-20T10:02:00Z' }),
          commit('c3', {
            environment: 'qa',
            createdAt: '2026-11-20T10:03:00Z'
          }),
          commit('c4', {
            target: {
              repository: 'DEFRA/ai-platform-tenants',
              team: null,
              path: null
            },
            createdAt: '2026-11-20T10:04:00Z'
          }),
          commit('c5', { gitops: {}, createdAt: '2026-11-20T10:05:00Z' }),
          run('r1', { createdAt: '2026-11-20T10:06:00Z' })
        ])

        const found = await findBreakGlassCommits(db, {
          environments: ['infradev'],
          repository: REPO
        })

        expect(found.map(({ _id }) => _id)).toEqual(['c2', 'c1'])
        expect(
          await findBreakGlassCommits(db, {
            environments: ['infradev', 'qa'],
            repository: REPO,
            limit: 1
          })
        ).toHaveLength(1)
        expect(
          (
            await findBreakGlassCommits(db, {
              environments: ['infradev'],
              repository: REPO,
              limit: 1,
              skip: 1
            })
          ).map(({ _id }) => _id)
        ).toEqual(['c1'])
      }
    )

    test(
      'are served by an index on the pin path and commit time, and a ' +
        'partial one on break-glass by environment',
      async () => {
        const keys = (await db.collection('operations').indexes()).map(
          ({ key, partialFilterExpression }) => ({
            key,
            partialFilterExpression
          })
        )

        expect(keys).toContainEqual({
          key: {
            'target.path': 1,
            'gitops.committedAt': -1,
            createdAt: -1,
            _id: -1
          },
          partialFilterExpression: undefined
        })
        expect(keys).toContainEqual({
          key: { environment: 1, createdAt: -1 },
          partialFilterExpression: { type: 'break-glass' }
        })
      }
    )
  })

  describe('indexes', () => {
    test(
      'index the applications of a team document by environment and trust ' +
        'key',
      async () => {
        const indexes = await db.collection('teamDeployments').indexes()

        expect(indexes.map(({ key }) => key)).toContainEqual({
          environment: 1,
          'federations.trustKey': 1
        })
      }
    )

    test('are safe to create twice', async () => {
      await expect(createOperationIndexes(db)).resolves.toBeUndefined()
    })

    test(
      'allow one active and one ' +
        'waiting operation per file, and ' +
        'no more',
      async () => {
        await insertOperation(db, newOperation())
        await insertOperation(
          db,
          newOperation({ slot: 'waiting', state: 'queued' })
        )

        await expect(insertOperation(db, newOperation())).rejects.toSatisfy(
          isDuplicateKey
        )
        await expect(
          insertOperation(db, newOperation({ slot: 'waiting' }))
        ).rejects.toSatisfy(isDuplicateKey)
      }
    )

    test('give another file, environment or team its own slots', async () => {
      await insertOperation(db, newOperation())
      await insertOperation(db, newOperation({ teamId: 'team-2' }))
      await insertOperation(db, newOperation({ environment: 'sandbox' }))

      expect(await db.collection('operations').countDocuments()).toBe(3)
    })

    test(
      'free the slot when the ' +
        'operation ends and the field ' +
        'is removed',
      async () => {
        const first = await insertOperation(db, newOperation())

        await compareAndSet(db, first, { unset: ['slot'] })
        await insertOperation(db, newOperation())

        expect(await db.collection('operations').countDocuments()).toBe(2)
      }
    )

    test(
      'find a replayed idempotency ' + 'key, including a merged ' + 'request’s',
      async () => {
        const operation = await insertOperation(
          db,
          newOperation({ idempotencyKeys: ['key-a', 'key-b'], slot: undefined })
        )

        await expect(
          insertOperation(
            db,
            newOperation({ idempotencyKeys: ['key-b'], slot: undefined })
          )
        ).rejects.toSatisfy(isDuplicateKey)
        expect(
          (await findByIdempotencyKey(db, { teamId: 'team-1', key: 'key-b' }))
            ._id
        ).toBe(operation._id)
        expect(
          await findByIdempotencyKey(db, { teamId: 'team-2', key: 'key-b' })
        ).toBeNull()
      }
    )

    test(
      'let operations with no keys or ' + 'slot coexist (external, revert)',
      async () => {
        await insertOperation(
          db,
          newOperation({ idempotencyKeys: undefined, slot: undefined })
        )
        await insertOperation(
          db,
          newOperation({ idempotencyKeys: undefined, slot: undefined })
        )

        expect(await db.collection('operations').countDocuments()).toBe(2)
      }
    )

    test('record an external run once', async () => {
      const external = {
        externalKey: 'DEFRA/ai-platform-tenants:25000000010',
        slot: undefined,
        idempotencyKeys: undefined
      }

      await insertOperation(db, newOperation(external))

      await expect(
        insertOperation(db, newOperation(external))
      ).rejects.toSatisfy(isDuplicateKey)
    })
  })

  describe('compare-and-set', () => {
    test(
      'writes, bumps the version and ' +
        'returns the operation as ' +
        'written',
      async () => {
        const operation = await insertOperation(db, newOperation())

        const written = await compareAndSet(db, operation, {
          set: { state: 'committed' },
          push: { history: { state: 'committed' } },
          addToSet: { idempotencyKeys: 'extra' }
        })

        expect(written).toMatchObject({
          state: 'committed',
          stateVersion: 1,
          history: [{ state: 'committed' }]
        })
        expect(written.idempotencyKeys).toContain('extra')
        expect(await findOperation(db, operation._id)).toMatchObject({
          stateVersion: 1
        })
      }
    )

    test(
      'of two racing writers on ' + 'the same read, exactly one ' + 'wins',
      async () => {
        const operation = await insertOperation(db, newOperation())

        const results = await Promise.all(
          ['committed', 'deploying', 'deployed', 'active'].map((state) =>
            compareAndSet(db, operation, { set: { state } })
          )
        )

        expect(results.filter(Boolean)).toHaveLength(1)
        expect((await findOperation(db, operation._id)).stateVersion).toBe(1)
      }
    )

    test('writes nothing for a read that has gone stale', async () => {
      const operation = await insertOperation(db, newOperation())

      await compareAndSet(db, operation, { set: { state: 'committed' } })

      expect(
        await compareAndSet(db, operation, { set: { state: 'requested' } })
      ).toBeNull()
      expect((await findOperation(db, operation._id)).state).toBe('committed')
    })
  })

  describe('the outbox', () => {
    const entry = (commandId) => ({
      commandId,
      type: 'submit',
      attempt: 1,
      claimedUntil: null,
      publishedAt: null
    })

    test(
      'is claimed by one of two instances, and again once the lease ' +
        'expires',
      async () => {
        const operation = await insertOperation(
          db,
          newOperation({ outbox: [entry('c-1')], outboxPending: true })
        )
        const claim = (now) =>
          claimOutboxEntry(db, {
            operationId: operation._id,
            commandId: 'c-1',
            leaseMs: 30000,
            now
          })

        const first = await Promise.all([claim(1000), claim(1000)])

        expect(first.filter(Boolean)).toHaveLength(1)
        expect(await claim(20000)).toBe(false)
        expect(await claim(31001)).toBe(true)
      }
    )

    test(
      'is not claimable once published, and publishing clears the pending ' +
        'flag when none is left',
      async () => {
        const operation = await insertOperation(
          db,
          newOperation({
            outbox: [entry('c-1'), entry('c-2')],
            outboxPending: true
          })
        )

        await markOutboxPublished(db, {
          operationId: operation._id,
          commandId: 'c-1'
        })

        expect((await findPendingOutbox(db)).map(({ _id }) => _id)).toEqual([
          operation._id
        ])

        await markOutboxPublished(db, {
          operationId: operation._id,
          commandId: 'c-2'
        })

        expect(await findPendingOutbox(db)).toEqual([])
        expect(
          await claimOutboxEntry(db, {
            operationId: operation._id,
            commandId: 'c-1',
            leaseMs: 1
          })
        ).toBe(false)
      }
    )
  })

  describe('the sweeps', () => {
    test('find overdue operations that hold a slot, oldest first', async () => {
      const now = Date.parse('2026-10-26T12:00:00Z')

      await insertOperation(
        db,
        newOperation({ teamId: 'a', deadlineAt: '2026-10-26T11:00:00.000Z' })
      )
      await insertOperation(
        db,
        newOperation({ teamId: 'b', deadlineAt: '2026-10-26T10:00:00.000Z' })
      )
      await insertOperation(
        db,
        newOperation({ teamId: 'c', deadlineAt: '2026-10-26T13:00:00.000Z' })
      )
      await insertOperation(
        db,
        newOperation({
          teamId: 'd',
          deadlineAt: '2026-10-26T09:00:00.000Z',
          slot: undefined
        })
      )

      const overdue = await findOverdue(db, { now })

      expect(overdue.map(({ teamId }) => teamId)).toEqual(['b', 'a'])
    })

    test(
      'find deployed operations ' + 'whose verification retry is ' + 'due',
      async () => {
        const now = Date.parse('2026-10-26T12:00:00Z')

        await insertOperation(
          db,
          newOperation({
            teamId: 'a',
            state: 'deployed',
            verify: { attempts: 1, nextAt: '2026-10-26T11:59:30.000Z' }
          })
        )
        await insertOperation(
          db,
          newOperation({
            teamId: 'b',
            state: 'deployed',
            verify: { attempts: 1, nextAt: '2026-10-26T12:05:00.000Z' }
          })
        )

        expect(
          (await findVerificationDue(db, { now })).map(({ teamId }) => teamId)
        ).toEqual(['a'])
      }
    )

    test('find the slot holder of a file', async () => {
      const operation = await insertOperation(db, newOperation())

      expect(
        (
          await findSlotHolder(db, {
            environment: 'infradev',
            teamId: 'team-1',
            slot: 'active'
          })
        )._id
      ).toBe(operation._id)
      expect(
        await findSlotHolder(db, {
          environment: 'infradev',
          teamId: 'team-1',
          slot: 'waiting'
        })
      ).toBeNull()
    })
  })

  describe("a team's operations", () => {
    // Three of team-1's operations, minutes apart, and one of team-2's.
    async function arrange () {
      const make = (minute, overrides) =>
        newOperation({
          createdAt: `2026-11-12T10:0${minute}:00.000Z`,
          idempotencyKeys: undefined,
          slot: undefined,
          ...overrides
        })
      const first = await insertOperation(db, make(1))
      const second = await insertOperation(
        db,
        make(2, { environment: 'sandbox', slot: 'active' })
      )
      const third = await insertOperation(
        db,
        make(3, { type: 'team-file.remove' })
      )

      await insertOperation(db, make(4, { teamId: 'team-2' }))
      await insertOperation(db, make(5, { type: 'break-glass' }))

      return { first, second, third }
    }

    test('lists only the team’s own file changes, newest first', async () => {
      const { first, second, third } = await arrange()

      const found = await findTeamOperations(db, { teamId: 'team-1' })

      expect(found.map(({ _id }) => _id)).toEqual([
        third._id,
        second._id,
        first._id
      ])
    })

    test(
      'filters by environment and by ' +
        'whether the operation holds its ' +
        'file',
      async () => {
        const { first, second, third } = await arrange()

        expect(
          (
            await findTeamOperations(db, {
              teamId: 'team-1',
              environment: 'sandbox'
            })
          ).map(({ _id }) => _id)
        ).toEqual([second._id])
        expect(
          (
            await findTeamOperations(db, { teamId: 'team-1', status: 'open' })
          ).map(({ _id }) => _id)
        ).toEqual([second._id])
        expect(
          (
            await findTeamOperations(db, { teamId: 'team-1', status: 'recent' })
          ).map(({ _id }) => _id)
        ).toEqual([third._id, first._id])
      }
    )

    test('limits the list', async () => {
      await arrange()

      expect(
        await findTeamOperations(db, { teamId: 'team-1', limit: 1 })
      ).toHaveLength(1)
    })

    test(
      'finds one of the team’s operations and nothing for another team’s ' +
        'id',
      async () => {
        const { first } = await arrange()

        expect(
          (await findTeamOperation(db, { teamId: 'team-1', id: first._id }))._id
        ).toBe(first._id)
        expect(
          await findTeamOperation(db, { teamId: 'team-2', id: first._id })
        ).toBeNull()
      }
    )

    test('is served by an index on the team and its newest first', async () => {
      const indexes = await db.collection('operations').indexes()

      expect(indexes.map(({ key }) => key)).toContainEqual({
        teamId: 1,
        createdAt: -1
      })
    })
  })
})
