import { randomUUID } from 'node:crypto'

import { buildOperation } from '../../../src/operations/operation-factory.js'
import { appAuth, authFor, withTestUsers } from '../../fixtures/portal-token.js'
import { createTeamFixtures } from '../../fixtures/team-fixtures.js'

const ADMIN = 'admin-operations-admin'
const ENVIRONMENT = 'sandbox'
const LIMITS = {
  kind: 'limits',
  change: 'set',
  limits: { tokensPerMinute: 2000, requestsPerMinute: 120 }
}
const FEDERATION = { kind: 'federation', change: 'add', entryId: 'f1' }

let settleEvents

describe('admin operations: retry and reconcile', () => {
  let server
  let fixtures

  beforeAll(async () => {
    vi.stubEnv('TEAM_DEPLOYMENT_MOCK_STAGE_DURATION_MS', '30')

    const { createServer } = await import('../../../src/server.js')

    server = await createServer()
    await server.initialize()
    withTestUsers(server)
    fixtures = createTeamFixtures(server)
    settleEvents = () => server.app.operations.transport.worker.idle()
  })

  afterAll(async () => {
    await settleEvents()
    await server.stop({ timeout: 0 })
    vi.unstubAllEnvs()
  })

  afterEach(async () => {
    await settleEvents()
    vi.restoreAllMocks()
  })

  const asAdmin = () =>
    authFor(ADMIN, { roles: ['research-user', 'platform-admin'] })

  function call (kind, id, headers = asAdmin()) {
    return server.inject({
      method: 'POST',
      url: `/v1/admin/operations/${id}/${kind}`,
      headers
    })
  }

  // A team's operation in the Sandbox, seeded in the given state.
  async function seeded (label, { items, ...overrides }) {
    const team = await fixtures.newTeam(label)
    const operation = await fixtures.seedOperation(team, {
      minute: 1,
      environment: ENVIRONMENT,
      items,
      ...overrides
    })

    return { team, operation }
  }

  const auditOf = (action, resourceId) =>
    server.db.collection('auditEvents').find({ action, resourceId }).toArray()

  const storedOf = (id) =>
    server.db.collection('operations').findOne({ _id: id })

  test(
    'retry publishes a fresh apply for a limits-only change that failed, ' +
      'and audits the state change with team and environment',
    async () => {
      const { team, operation } = await seeded('admin-ops-1', {
        items: [LIMITS],
        state: 'deploy-failed'
      })

      const { statusCode, result } = await call('retry', operation._id)

      expect(statusCode).toBe(202)
      expect(result.operation).toEqual({
        id: operation._id,
        state: 'deploying'
      })
      expect(await auditOf('admin.operation.retry', operation._id)).toEqual([
        expect.objectContaining({
          role: 'platform-admin',
          teamId: team.teamId,
          environment: ENVIRONMENT,
          outcome: 'success',
          reason: 'deploy-failed -> deploying'
        })
      ])
      expect((await storedOf(operation._id)).attempt).toBe(2)
    }
  )

  test('retry resumes a federation-only change that timed out', async () => {
    const { operation } = await seeded('admin-ops-2', {
      items: [FEDERATION],
      state: 'timed-out',
      leftState: 'deploying'
    })

    const { statusCode, result } = await call('retry', operation._id)

    expect(statusCode).toBe(202)
    expect(result.operation).toEqual({ id: operation._id, state: 'deploying' })
  })

  test(
    'retry refuses an operation that is not retryable with 409 ' +
      'operation-not-retryable, changing and publishing nothing',
    async () => {
      const { operation } = await seeded('admin-ops-3', {
        items: [LIMITS],
        state: 'active'
      })

      const { statusCode, result } = await call('retry', operation._id)

      expect(statusCode).toBe(409)
      expect(result.code).toBe('operation-not-retryable')
      expect(await storedOf(operation._id)).toMatchObject({
        state: 'active',
        outbox: []
      })
      expect(await auditOf('admin.operation.retry', operation._id)).toEqual([])
    }
  )

  test(
    'reconcile publishes a reconcile for an operation in any state and ' +
      'audits it',
    async () => {
      const { team, operation } = await seeded('admin-ops-4', {
        items: [FEDERATION],
        state: 'deploying'
      })

      const { statusCode, result } = await call('reconcile', operation._id)

      expect(statusCode).toBe(202)
      expect(result.operation.id).toBe(operation._id)
      expect(
        (await storedOf(operation._id)).outbox.map(({ type }) => type)
      ).toContain('reconcile')
      expect(await auditOf('admin.operation.reconcile', operation._id)).toEqual(
        [
          expect.objectContaining({
            teamId: team.teamId,
            environment: ENVIRONMENT,
            outcome: 'success'
          })
        ]
      )
    }
  )

  test.each(['retry', 'reconcile'])(
    '%s answers 404 operation-not-found for an operation that does not exist',
    async (kind) => {
      const { statusCode, result } = await call(kind, 'no-such-operation')

      expect(statusCode).toBe(404)
      expect(result.code).toBe('operation-not-found')
    }
  )

  test.each(['retry', 'reconcile'])(
    '%s refuses a person who is not a Platform Admin with 403 and the ' +
      'app-only token with 401, changing nothing',
    async (kind) => {
      const { team, operation } = await seeded(`admin-ops-5-${kind}`, {
        items: [LIMITS],
        state: 'deploy-failed'
      })

      const person = await call(kind, operation._id, fixtures.as(team.admin))
      const app = await call(kind, operation._id, appAuth())

      expect(person.statusCode).toBe(403)
      expect(person.result.code).toBe('platform-admin-required')
      expect(app.statusCode).toBe(401)
      expect(await storedOf(operation._id)).toMatchObject({
        state: 'deploy-failed',
        outbox: []
      })
    }
  )

  test.each(['retry', 'reconcile'])(
    '%s answers 502 upstream-unavailable and audits a failure when the ' +
      'command cannot be dispatched',
    async (kind) => {
      const { team, operation } = await seeded(`admin-ops-6-${kind}`, {
        items: [LIMITS],
        state: 'deploy-failed'
      })

      vi.spyOn(server.app.operations.operations, kind).mockRejectedValue(
        new Error('the database is down')
      )

      const { statusCode, result } = await call(kind, operation._id)

      expect(statusCode).toBe(502)
      expect(result.code).toBe('upstream-unavailable')
      expect(await auditOf(`admin.operation.${kind}`, operation._id)).toEqual([
        expect.objectContaining({
          teamId: team.teamId,
          environment: ENVIRONMENT,
          outcome: 'failure',
          code: 'upstream-unavailable'
        })
      ])
    }
  )

  describe('a platform pin', () => {
    // The pin file a portal pin commits: it names the operation that wrote it,
    // so a failed pin is the one on `main` unless a later pin was committed.
    const pinDocumentOf = (operationId) =>
      JSON.stringify({ operationId, release: 'v0.15.0', schemaVersion: 1 }) +
      '\n'
    const BASE = 'b'.repeat(40)

    // A portal pin of the environment, as `requestPin` leaves it. A pin that
    // has ended holds no slot, so it has none unless `slot` is given.
    async function seedPin (environment, overrides = {}) {
      const built = buildOperation({
        type: 'pin.write',
        state: 'deploy-failed',
        teamId: 'platform',
        environment,
        target: {
          repository: 'DEFRA/ai-platform-deployments',
          team: 'platform',
          path: `environments/${environment}/platform.json`
        },
        items: [],
        idempotencyKeys: [randomUUID()],
        requestedBy: 'entra:00000000-0000-4000-8000-000000000001',
        pin: {
          release: 'v0.15.0',
          previousRelease: 'v0.14.0',
          order: 'in-order',
          reason: null
        }
      })
      const operation = {
        ...built,
        document: pinDocumentOf(built._id),
        expectedBase: BASE,
        ...overrides
      }

      await server.db.collection('operations').insertOne(operation)

      return operation
    }

    // The sandbox is not a portal pin environment of another test here: each
    // test names its own, as the slot index allows one pin per environment.
    const environmentOf = (label) => `pin-${label}`

    test(
      'retry of a failed apply publishes a fresh apply, attempt + 1, and ' +
        'audits without a team',
      async () => {
        const operation = await seedPin(environmentOf('failed'))

        const { statusCode, result } = await call('retry', operation._id)
        const stored = await storedOf(operation._id)

        expect(statusCode).toBe(202)
        expect(result.operation).toEqual({
          id: operation._id,
          state: 'deploying'
        })
        expect(stored).toMatchObject({
          state: 'deploying',
          attempt: 2,
          slot: 'active',
          document: operation.document
        })
        expect(stored.outbox.map(({ type }) => type)).toEqual(['apply'])

        const [audit] = await auditOf('admin.operation.retry', operation._id)

        expect(audit).toMatchObject({
          role: 'platform-admin',
          environment: environmentOf('failed'),
          outcome: 'success',
          reason: 'deploy-failed -> deploying'
        })
        expect(audit).not.toHaveProperty('teamId')
      }
    )

    test(
      'retry of a pin that timed out before it was committed submits the ' +
        'pin as built',
      async () => {
        const operation = await seedPin(environmentOf('timed-out'), {
          state: 'timed-out',
          leftState: 'requested',
          slot: 'active'
        })

        const { statusCode, result } = await call('retry', operation._id)
        const stored = await storedOf(operation._id)

        expect(statusCode).toBe(202)
        expect(result.operation).toEqual({
          id: operation._id,
          state: 'requested'
        })
        expect(stored).toMatchObject({
          document: operation.document,
          expectedBase: BASE
        })
        expect(stored.outbox.map(({ type }) => type)).toEqual(['submit'])
      }
    )

    test(
      'retry of a pin refused by its checks is 409 ' +
        'operation-not-retryable, changing nothing',
      async () => {
        const operation = await seedPin(environmentOf('refused'), {
          state: 'checks-failed',
          error: { code: 'stale-revision' }
        })

        const { statusCode, result } = await call('retry', operation._id)

        expect(statusCode).toBe(409)
        expect(result.code).toBe('operation-not-retryable')
        expect(await storedOf(operation._id)).toMatchObject({
          state: 'checks-failed',
          outbox: []
        })
        expect(await auditOf('admin.operation.retry', operation._id)).toEqual(
          []
        )
      }
    )

    test(
      'retry while another pin holds the environment is 409 ' +
        'platform-deploy-in-progress, changing nothing',
      async () => {
        const environment = environmentOf('busy')
        const failed = await seedPin(environment)

        // Accepted but not committed yet, so the failed pin is still the one on
        // main.
        await seedPin(environment, { state: 'requested', slot: 'active' })

        const { statusCode, result } = await call('retry', failed._id)

        expect(statusCode).toBe(409)
        expect(result.code).toBe('platform-deploy-in-progress')
        expect(await storedOf(failed._id)).toMatchObject({
          state: 'deploy-failed',
          attempt: 1,
          outbox: []
        })
        expect(await storedOf(failed._id)).not.toHaveProperty('slot')
      }
    )

    test(
      'retry of a failed pin that a later pin has overtaken is 409 ' +
        'deployment-not-retryable, changing nothing',
      async () => {
        const environment = environmentOf('overtaken')
        const failed = await seedPin(environment)

        // Created later by a clock tick, as the mock reader ranks commits by
        // creation time and, within one millisecond, by a random ID.
        await seedPin(environment, {
          state: 'deploying',
          slot: 'active',
          createdAt: new Date(Date.parse(failed.createdAt) + 1000).toISOString()
        })

        const { statusCode, result } = await call('retry', failed._id)

        expect(statusCode).toBe(409)
        expect(result.code).toBe('deployment-not-retryable')
        expect(await storedOf(failed._id)).toMatchObject({
          state: 'deploy-failed',
          attempt: 1,
          outbox: []
        })
      }
    )

    test(
      'reconcile publishes a reconcile ' +
        'for a pin and audits without a ' +
        'team',
      async () => {
        const operation = await seedPin(environmentOf('reconcile'), {
          state: 'deploying',
          slot: 'active'
        })

        const { statusCode, result } = await call('reconcile', operation._id)
        const [audit] = await auditOf(
          'admin.operation.reconcile',
          operation._id
        )

        expect(statusCode).toBe(202)
        expect(result.operation.id).toBe(operation._id)
        expect(
          (await storedOf(operation._id)).outbox.map(({ type }) => type)
        ).toEqual(['reconcile'])
        expect(audit).toMatchObject({
          environment: environmentOf('reconcile'),
          outcome: 'success'
        })
        expect(audit).not.toHaveProperty('teamId')
      }
    )

    test(
      'a team file retry while another change holds the team file is ' +
        'still 409 team-file-busy',
      async () => {
        const failed = await seeded('admin-ops-busy-team', {
          items: [LIMITS],
          state: 'deploy-failed'
        })

        await fixtures.seedOperation(failed.team, {
          minute: 2,
          environment: ENVIRONMENT,
          items: [FEDERATION],
          state: 'deploying',
          slot: 'active'
        })

        const { statusCode, result } = await call('retry', failed.operation._id)

        expect(statusCode).toBe(409)
        expect(result.code).toBe('team-file-busy')
      }
    )
  })

  describe('the deployment read', () => {
    async function readOf (team) {
      const { result } = await server.inject({
        method: 'GET',
        url: `/v1/admin/team-deployments/${team.teamId}/${ENVIRONMENT}`,
        headers: asAdmin()
      })

      return result
    }

    async function withFederations (team, federations) {
      await server.db.collection('teamDeployments').insertOne({
        teamId: team.teamId,
        environment: ENVIRONMENT,
        deployments: [],
        federations
      })
    }

    const federationOf = (id, status, operationId) => ({
      id,
      name: id,
      host: 'cdp',
      service: `${id}-api`,
      status,
      operationId
    })

    test('gives each federation its retryable by its operation', async () => {
      const failed = await seeded('admin-ops-8', {
        items: [FEDERATION],
        state: 'deploy-failed'
      })
      const active = await fixtures.seedOperation(failed.team, {
        minute: 2,
        environment: ENVIRONMENT,
        items: [FEDERATION],
        state: 'active'
      })

      await withFederations(failed.team, [
        federationOf('fed-failed', 'failed', failed.operation._id),
        federationOf('fed-ready', 'ready', active._id),
        federationOf('fed-none', 'setting-up', null)
      ])

      const { federations } = await readOf(failed.team)

      expect(federations.map(({ id, retryable }) => [id, retryable])).toEqual([
        ['fed-failed', true],
        ['fed-ready', false],
        ['fed-none', false]
      ])
    })

    test.each([
      ['has failed', { state: 'deploy-failed' }, true],
      ['timed out', { state: 'timed-out', leftState: 'deploying' }, true],
      [
        'is held',
        { state: 'queued', held: { since: '2026-11-12T10:00:00.000Z' } },
        true
      ],
      ['was refused by its checks', { state: 'checks-failed' }, false]
    ])(
      'returns the latest limits-only change while it %s',
      async (_what, overrides, retryable) => {
        const { team, operation } = await seeded(
          `admin-ops-9-${_what.replaceAll(' ', '-')}`,
          { items: [LIMITS], ...overrides }
        )

        await withFederations(team, [])

        const { limitsOperation } = await readOf(team)

        expect(limitsOperation).toMatchObject({
          id: operation._id,
          state: overrides.state,
          retryable
        })
      }
    )

    test(
      'leaves the limits change out once it is settled, when a newer one ' +
        'settled it, and when the change also holds a model',
      async () => {
        const settled = await seeded('admin-ops-10', {
          items: [LIMITS],
          state: 'active'
        })
        const superseded = await seeded('admin-ops-11', {
          items: [LIMITS],
          state: 'deploy-failed'
        })
        const mixed = await seeded('admin-ops-12', {
          items: [
            LIMITS,
            { entryId: 'e1', modelSlug: 'gpt-4o', change: 'add' }
          ],
          state: 'deploy-failed'
        })

        await fixtures.seedOperation(superseded.team, {
          minute: 5,
          environment: ENVIRONMENT,
          items: [LIMITS],
          state: 'active'
        })

        for (const { team } of [settled, superseded, mixed]) {
          await withFederations(team, [])
          expect(await readOf(team)).not.toHaveProperty('limitsOperation')
        }
      }
    )
  })
})
