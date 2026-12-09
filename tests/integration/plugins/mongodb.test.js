import { LockManager } from 'mongo-locks'
import { Db, MongoClient } from 'mongodb'

describe('the MongoDB plugin', () => {
  let server

  describe('setting up', () => {
    beforeAll(async () => {
      // Dynamic import needed due to config being updated by vitest-mongodb
      const { createServer } = await import('../../../src/server.js')

      server = await createServer()
      await server.initialize()
    })

    test('provides the MongoDB decorators on the server', () => {
      expect(server.db).toBeInstanceOf(Db)
      expect(server.mongoClient).toBeInstanceOf(MongoClient)
      expect(server.locker).toBeInstanceOf(LockManager)
    })

    test('connects to the configured database name', () => {
      expect(server.db.databaseName).toBe('ai-platform-backend-api')
    })

    test('uses the configured database as its namespace', () => {
      expect(server.db.namespace).toBe('ai-platform-backend-api')
    })
  })

  describe('shutting down', () => {
    beforeAll(async () => {
      // Dynamic import needed due to config being updated by vitest-mongodb
      const { createServer } = await import('../../../src/server.js')

      server = await createServer()
      await server.initialize()
    })

    test('closes the Mongo client when the server stops', async () => {
      const closeSpy = vi.spyOn(server.mongoClient, 'close')
      await server.stop({ timeout: 1000 })

      expect(closeSpy).toHaveBeenCalledWith(true)
    })
  })

  describe('recovering stale indexes', () => {
    test(
      'rebuilds a non-partial ' +
        'idempotencyKey index left by an ' +
        'older deploy',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))

        // Simulate a legacy index built before partialFilterExpression existed
        await db.collection('teams').dropIndex('createdBy_1_idempotencyKey_1')
        await db
          .collection('teams')
          .createIndex({ createdBy: 1, idempotencyKey: 1 }, { unique: true })

        const { createServer } = await import('../../../src/server.js')
        const recoveredServer = await createServer()
        await recoveredServer.initialize()

        const indexes = await db.collection('teams').indexes()
        const rebuilt = indexes.find(
          (index) => index.name === 'createdBy_1_idempotencyKey_1'
        )
        expect(rebuilt.partialFilterExpression).toEqual({
          idempotencyKey: { $type: 'string' }
        })

        await recoveredServer.stop({ timeout: 1000 })
        await client.close()
      }
    )

    test('creates the operations indexes of the B28 design', async () => {
      // Dynamic import needed due to config being updated by vitest-mongodb
      const { config } = await import('../../../src/config.js')
      const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
      const db = client.db(config.get('mongo.databaseName'))
      const { createServer } = await import('../../../src/server.js')
      const created = await createServer()
      await created.initialize()

      const indexes = await db.collection('operations').indexes()
      const slot = indexes.find(
        (index) => index.name === 'environment_1_teamId_1_slot_1'
      )

      expect(slot).toMatchObject({
        unique: true,
        partialFilterExpression: { slot: { $exists: true } }
      })
      expect(indexes.map((index) => index.name)).toEqual(
        expect.arrayContaining([
          'teamId_1_idempotencyKeys_1',
          'outboxPending_1',
          'deadlineAt_1',
          'verify.nextAt_1'
        ])
      )

      await created.stop({ timeout: 1000 })
      await client.close()
    })

    test(
      'indexes teams by status and name ' + 'for the Platform Admin Teams list',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))
        const { createServer } = await import('../../../src/server.js')
        const created = await createServer()
        await created.initialize()

        const names = (await db.collection('teams').indexes()).map(
          (index) => index.name
        )

        expect(names).toContain('status_1_normalisedName_1')

        await created.stop({ timeout: 1000 })
        await client.close()
      }
    )

    test(
      'indexes audit events in the order the Platform Admin Audit log ' +
        'lists them, with and without a team',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))
        const { createServer } = await import('../../../src/server.js')
        const created = await createServer()
        await created.initialize()

        const keys = (await db.collection('auditEvents').indexes()).map(
          (index) => index.key
        )

        expect(keys).toContainEqual({ at: -1, _id: -1 })
        expect(keys).toContainEqual({ teamId: 1, at: -1, _id: -1 })

        await created.stop({ timeout: 1000 })
        await client.close()
      }
    )

    test(
      'indexes the reads of the Platform Admin Deployments pages: a ' +
        'deployment list by environment and a team’s credentials by ' +
        'environment',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))
        const { createServer } = await import('../../../src/server.js')
        const created = await createServer()
        await created.initialize()

        const keysOf = async (name) =>
          (await db.collection(name).indexes()).map((index) => index.key)

        expect(await keysOf('teamDeployments')).toContainEqual({
          environment: 1,
          teamId: 1
        })
        expect(await keysOf('credentials')).toContainEqual({
          teamId: 1,
          environment: 1,
          tier: 1
        })

        await created.stop({ timeout: 1000 })
        await client.close()
      }
    )

    test(
      'indexes a deployment entry by its id, which the model transitions ' +
        'look up without a team',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))
        const { createServer } = await import('../../../src/server.js')
        const created = await createServer()
        await created.initialize()

        const keys = (await db.collection('teamDeployments').indexes()).map(
          (index) => index.key
        )

        expect(keys).toContainEqual({ 'deployments.id': 1 })

        await created.stop({ timeout: 1000 })
        await client.close()
      }
    )

    test(
      'replaces the adapter/status ' +
        'credentials index with ' +
        'gateway/status',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))

        await db.collection('credentials').dropIndex('gateway_1_status_1')
        await db
          .collection('credentials')
          .createIndex({ adapter: 1, status: 1 })

        const { createServer } = await import('../../../src/server.js')
        const migratedServer = await createServer()
        await migratedServer.initialize()

        const names = (await db.collection('credentials').indexes()).map(
          (index) => index.name
        )
        expect(names).toContain('gateway_1_status_1')
        expect(names).not.toContain('adapter_1_status_1')

        await migratedServer.stop({ timeout: 1000 })
        await client.close()
      }
    )

    test(
      'keys users on oid and tid and rebuilds the unique email index as ' +
        'display only',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))

        // An older deploy's unique email index; it cannot build over the
        // repeated emails other suites now create, so start with no users.
        await db.collection('users').deleteMany({})
        await db.collection('users').dropIndex('email_1')
        await db.collection('users').createIndex({ email: 1 }, { unique: true })

        const { createServer } = await import('../../../src/server.js')
        const migratedServer = await createServer()
        await migratedServer.initialize()

        const indexes = await db.collection('users').indexes()

        expect(
          indexes.find((index) => index.name === 'email_1').unique
        ).toBeUndefined()
        expect(
          indexes.find((index) => index.name === 'oid_1_tid_1')
        ).toMatchObject({
          unique: true,
          partialFilterExpression: { oid: { $type: 'string' } }
        })

        await migratedServer.stop({ timeout: 1000 })
        await client.close()
      }
    )
    test(
      'keeps one active membership per person and team, and drops the ' +
        'invitation email indexes',
      async () => {
        // Dynamic import needed due to config being updated by vitest-mongodb
        const { config } = await import('../../../src/config.js')
        const client = await MongoClient.connect(config.get('mongo.mongoUrl'))
        const db = client.db(config.get('mongo.databaseName'))
        const members = db.collection('teamMembers')

        // The indexes an older deploy built for invitations.
        await members.createIndex({ email: 1 })
        await members.createIndex(
          { teamId: 1, email: 1 },
          {
            unique: true,
            partialFilterExpression: { email: { $type: 'string' } }
          }
        )

        const { createServer } = await import('../../../src/server.js')
        const migratedServer = await createServer()
        await migratedServer.initialize()

        const indexes = await members.indexes()
        const names = indexes.map((index) => index.name)

        expect(names).not.toContain('email_1')
        expect(names).not.toContain('teamId_1_email_1')
        expect(names).toContain('teamId_1_userId_1')
        expect(
          indexes.find((index) => index.name === 'userId_1_teamId_1')
        ).toMatchObject({
          unique: true,
          partialFilterExpression: { status: 'active' }
        })

        const active = { teamId: 'index-team', userId: 'index-user' }

        await members.insertOne({ ...active, status: 'active', role: 'user' })
        await expect(
          members.insertOne({ ...active, status: 'active', role: 'user' })
        ).rejects.toMatchObject({ code: 11000 })
        await members.insertOne({ ...active, status: 'removed', role: 'user' })
        await members.insertOne({ ...active, status: 'removed', role: 'user' })

        await migratedServer.stop({ timeout: 1000 })
        await client.close()
      }
    )
  })

  describe('when the catalogue sync fails', () => {
    afterEach(() => {
      vi.doUnmock('../../../src/services/catalogue-service.js')
      vi.resetModules()
    })

    test(
      'server still starts and decorates db/locker when catalogue sync ' +
        'fails',
      async () => {
        vi.doMock('../../../src/services/catalogue-service.js', () => ({
          syncCatalogue: vi
            .fn()
            .mockRejectedValue(new Error('github unreachable'))
        }))

        // Dynamic import needed due to config being updated by vitest-mongodb
        // and the mock above
        const { createServer } = await import('../../../src/server.js')
        const failingServer = await createServer()

        await expect(failingServer.initialize()).resolves.not.toThrow()
        expect(failingServer.db).toBeInstanceOf(Db)
        expect(failingServer.locker).toBeInstanceOf(LockManager)

        await failingServer.stop({ timeout: 1000 })
      }
    )
  })
})
