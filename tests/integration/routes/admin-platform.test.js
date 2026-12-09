import { ObjectId } from 'mongodb'
import { randomUUID } from 'node:crypto'

import {
  fixtureEnvironmentRegistry,
  fixtureReleaseSource,
  fixtureSettingsSource
} from '../../../src/adapters/fixture-platform-sources.js'
import {
  FIXTURE_RELEASES,
  FIXTURE_SETTINGS_RELEASES
} from '../../../src/adapters/fixtures/platform-fixtures.js'
import {
  mockTeamFileReader
} from '../../../src/adapters/mock-team-file-reader.js'
import {
  Boom,
  boomWithCode
} from '../../../src/common/helpers/boom-with-code.js'
import { buildOperation } from '../../../src/operations/operation-factory.js'
import { appAuth, authFor, withTestUsers } from '../../fixtures/portal-token.js'

const ADMIN = 'platform-routes-admin'
const PERSON = 'platform-routes-person'
const USER_ID = new ObjectId().toHexString()
// Two settings releases of the fixture (newest first, so index 1 is v0.11.0
// and index 5 is v0.7.0): the one a deployment chooses unless it says
// otherwise, and an older one.
const CHOSEN = FIXTURE_SETTINGS_RELEASES[1].tag
const OLDER = FIXTURE_SETTINGS_RELEASES[5].tag

const settingsSha = (tag) =>
  FIXTURE_SETTINGS_RELEASES.find((release) => release.tag === tag)?.sha
const sha = (tag) =>
  FIXTURE_RELEASES.find((release) => release.tag === tag)?.sha ?? blob(0)
const blob = (n) => n.toString(16).padStart(40, '0')
const target = (environment) => ({
  repository: 'DEFRA/ai-platform-deployments',
  team: 'platform',
  path: `environments/${environment}/platform.json`
})

describe('admin platform routes', () => {
  let server
  let configured

  const asAdmin = () =>
    authFor(ADMIN, { roles: ['research-user', 'platform-admin'] })
  const asPerson = () => authFor(PERSON)

  beforeAll(async () => {
    const { config } = await import('../../../src/config.js')

    configured = {
      environments: config.get('teamDeployment.environments'),
      stage: config.get('teamDeployment.mockStageDurationMs')
    }
    // The mock worker waits so long for each stage that a deployment stays
    // open for the length of a test.
    config.set('teamDeployment.environments', ['infradev', 'qa'])
    config.set('teamDeployment.mockStageDurationMs', 600000)

    const { createServer } = await import('../../../src/server.js')

    server = await createServer()
    await server.initialize()
    withTestUsers(server)
  })

  afterAll(async () => {
    const { config } = await import('../../../src/config.js')

    await server.stop({ timeout: 0 })
    config.set('teamDeployment.environments', configured.environments)
    config.set('teamDeployment.mockStageDurationMs', configured.stage)
  })

  const operations = () => server.db.collection('operations')
  const audits = (filter = { action: 'admin.platform.deploy' }) =>
    server.db.collection('auditEvents').find(filter).toArray()
  // The portal's own deployments: the committed pins seeded below carry none.
  const portalPins = () =>
    operations()
      .find({ pin: { $exists: true } })
      .toArray()

  // A pin as `main` holds it after a commit, and so what that environment
  // runs: an operation that reached `active`, with the pin it committed.
  async function seedCommittedPin (
    environment,
    release,
    { committedAt, schemaVersion = 1, settings = null, commit = 1 } = {}
  ) {
    const operation = buildOperation({
      type: 'pin.write',
      state: 'active',
      teamId: 'platform',
      environment,
      target: target(environment),
      items: [],
      requestedBy: 'entra:00000000-0000-4000-8000-000000000001'
    })

    await operations().insertOne({
      ...operation,
      document: JSON.stringify({
        schemaVersion,
        environment,
        release,
        sha: sha(release),
        ...(schemaVersion === 2 && {
          settings,
          settingsSha: settings && settingsSha(settings),
          previousSettings: settings
        })
      }),
      gitops: {
        commitSha: blob(commit),
        committedAt: committedAt ?? '2026-11-21T10:00:00.000Z'
      }
    })
  }

  // A portal deployment the way `requestPin` leaves it, open or ended.
  async function seedPortalPin (
    environment,
    {
      state = 'deploying',
      slot,
      requestedByUserId,
      createdAt,
      history,
      pin,
      extra = {}
    } = {}
  ) {
    const operation = buildOperation({
      type: 'pin.write',
      state,
      teamId: 'platform',
      environment,
      target: target(environment),
      items: [],
      idempotencyKeys: [randomUUID()],
      requestedBy: 'entra:00000000-0000-4000-8000-000000000001',
      requestedByUserId,
      slot,
      pin: pin ?? {
        release: 'v0.15.0',
        previousRelease: 'v0.14.0',
        order: 'in-order',
        reason: null
      }
    })

    Object.assign(operation, {
      ...(createdAt && { createdAt }),
      ...(history && { history }),
      ...extra
    })
    await operations().insertOne(operation)

    return operation
  }

  // A run the portal did not start that wrote the pin (the release autoPin),
  // with the pin it committed, as the mock reads it at that commit.
  async function seedAutoPin (
    environment,
    {
      release,
      previousRelease,
      state = 'deployed',
      commit,
      createdAt = '2026-11-22T10:00:00.000Z'
    }
  ) {
    const id = randomUUID()

    await operations().insertOne({
      _id: id,
      type: 'external.write',
      externalKey: `DEFRA/ai-platform-deployments:${id}`,
      teamId: 'platform',
      environment,
      target: target(environment),
      items: [],
      requestedBy: 'app:release',
      source: 'submit',
      state,
      stateVersion: 0,
      history: [{ state, at: createdAt }],
      createdAt,
      updatedAt: createdAt,
      gitops: { commitSha: blob(commit), committedAt: createdAt },
      document: JSON.stringify({
        schemaVersion: 1,
        environment,
        release,
        sha: sha(release),
        previousRelease
      })
    })

    return id
  }

  async function seedUser () {
    await server.db.collection('users').insertOne({
      _id: new ObjectId(USER_ID),
      displayName: 'Jo Bloggs',
      roles: []
    })
  }

  beforeEach(async () => {
    await operations().deleteMany({})
    await server.db.collection('auditEvents').deleteMany({})
    await server.db
      .collection('users')
      .deleteMany({ _id: new ObjectId(USER_ID) })
    await seedCommittedPin('infradev', 'v0.14.0', { commit: 1 })
    await seedCommittedPin('qa', 'v0.12.0', { commit: 2 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function get (url, headers = asAdmin()) {
    return server.inject({ method: 'GET', url, headers })
  }

  function deploy (environment, payload, headers = {}) {
    return server.inject({
      method: 'POST',
      url: `/v1/admin/platform/environments/${environment}/deployments`,
      headers: {
        ...asAdmin(),
        'idempotency-key': randomUUID(),
        ...headers
      },
      // The settings are required: a payload that does not say otherwise
      // chooses `CHOSEN`, a published settings release on main.
      payload:
        payload === undefined ? undefined : { settings: CHOSEN, ...payload }
    })
  }

  function manyReleases (count = 14) {
    return Array.from({ length: count }, (_, index) => {
      const minor = count - index

      return {
        tag: `v0.${minor}.0`,
        sha: blob(minor + 100),
        publishedAt: new Date(Date.UTC(2026, 10, minor + 1)).toISOString()
      }
    })
  }

  // Fourteen published releases, every one at or above the floor.
  function stubManyReleases () {
    vi.spyOn(fixtureReleaseSource, 'listReleases').mockResolvedValue(
      manyReleases()
    )
    vi.spyOn(fixtureReleaseSource, 'acceptsPinSchema').mockResolvedValue(true)
  }

  describe('GET /v1/admin/platform', () => {
    test(
      'answers each configured environment with what it runs, what its ' +
        'pin names, what it promotes from and no open deployment',
      async () => {
        const { statusCode, result } = await get('/v1/admin/platform')

        expect(statusCode).toBe(200)
        expect(result).toEqual({
          environments: [
            {
              name: 'infradev',
              runs: {
                release: 'v0.14.0',
                settings: null,
                deployedAt: expect.any(String)
              },
              pinned: {
                release: 'v0.14.0',
                schemaVersion: 1,
                settings: null,
                settingsSha: null
              },
              promotesFrom: null,
              openOperation: null
            },
            {
              name: 'qa',
              runs: {
                release: 'v0.12.0',
                settings: null,
                deployedAt: expect.any(String)
              },
              pinned: {
                release: 'v0.12.0',
                schemaVersion: 1,
                settings: null,
                settingsSha: null
              },
              promotesFrom: 'infradev',
              openOperation: null
            }
          ],
          inProgress: [],
          recent: []
        })
      }
    )

    test(
      'shows the settings tag and commit a schema 2 pin names and the ' +
        'settings the environment runs, read from the pin and nothing else',
      async () => {
        await seedCommittedPin('infradev', 'v0.14.0', {
          schemaVersion: 2,
          settings: OLDER,
          committedAt: '2026-11-25T10:00:00.000Z',
          commit: 3
        })
        vi.spyOn(fixtureSettingsSource, 'listReleases').mockRejectedValue(
          new Error('GitHub is down')
        )

        const { statusCode, result } = await get('/v1/admin/platform')

        expect(statusCode).toBe(200)
        expect(result.environments[0]).toMatchObject({
          pinned: {
            release: 'v0.14.0',
            schemaVersion: 2,
            settings: OLDER,
            settingsSha: settingsSha(OLDER)
          },
          runs: {
            release: 'v0.14.0',
            settings: { tag: OLDER, sha: settingsSha(OLDER) }
          }
        })
        expect(fixtureSettingsSource.listReleases).not.toHaveBeenCalled()
      }
    )

    test(
      'shows the open deployment on its environment and in progress, with ' +
        'who asked, and on the environment what it deploys and what it ' +
        'replaces',
      async () => {
        await seedUser()

        const open = await seedPortalPin('infradev', {
          slot: 'active',
          requestedByUserId: USER_ID,
          createdAt: '2026-11-22T09:00:00.000Z',
          pin: {
            release: 'v0.15.0',
            previousRelease: 'v0.14.0',
            settings: CHOSEN,
            settingsSha: settingsSha(CHOSEN),
            previousSettings: OLDER,
            order: 'in-order',
            reason: null
          }
        })

        const { result } = await get('/v1/admin/platform')

        expect(result.environments[0].openOperation).toEqual({
          id: open._id,
          release: 'v0.15.0',
          previousRelease: 'v0.14.0',
          settings: CHOSEN,
          previousSettings: OLDER,
          order: 'in-order',
          state: 'deploying'
        })
        expect(result.environments[1].openOperation).toBeNull()
        expect(result.inProgress).toEqual([
          {
            id: open._id,
            environment: 'infradev',
            release: 'v0.15.0',
            previousRelease: 'v0.14.0',
            settings: CHOSEN,
            previousSettings: OLDER,
            order: 'in-order',
            settingsOrder: 'in-order',
            state: 'deploying',
            source: 'portal',
            requestedByName: 'Jo Bloggs',
            createdAt: '2026-11-22T09:00:00.000Z',
            finishedAt: null
          }
        ])
        expect(result.recent).toEqual([])
      }
    )

    test(
      'has null settings, previous release and previous settings on the ' +
        'open deployment of a pin recorded before settings',
      async () => {
        await seedPortalPin('infradev', { slot: 'active' })

        const { result } = await get('/v1/admin/platform')

        expect(result.environments[0].openOperation).toEqual({
          id: expect.any(String),
          release: 'v0.15.0',
          previousRelease: 'v0.14.0',
          settings: null,
          previousSettings: null,
          order: 'in-order',
          state: 'deploying'
        })
      }
    )

    test(
      'lists the 10 most recent ended deployments, newest first, with ' +
        'when each ended',
      async () => {
        for (let minute = 0; minute < 12; minute += 1) {
          const at = `2026-11-22T09:${String(minute).padStart(2, '0')}`

          await seedPortalPin('infradev', {
            state: 'active',
            createdAt: `${at}:00.000Z`,
            history: [{ state: 'active', at: `${at}:30.000Z` }]
          })
        }

        const { result } = await get('/v1/admin/platform')

        expect(result.recent).toHaveLength(10)
        expect(result.recent[0]).toMatchObject({
          createdAt: '2026-11-22T09:11:00.000Z',
          finishedAt: '2026-11-22T09:11:30.000Z',
          state: 'active',
          source: 'portal'
        })
        expect(result.recent[9].createdAt).toBe('2026-11-22T09:02:00.000Z')
        expect(result.inProgress).toEqual([])
      }
    )

    test(
      'lists a release autoPin among the recent changes with source ' +
        'release, its release read from the pin at its commit and no person',
      async () => {
        const id = await seedAutoPin('infradev', {
          release: 'v0.15.0',
          previousRelease: 'v0.14.0',
          commit: 21,
          createdAt: '2026-11-22T10:00:00.000Z'
        })
        const portal = await seedPortalPin('infradev', {
          state: 'active',
          createdAt: '2026-11-22T09:00:00.000Z',
          history: [{ state: 'active', at: '2026-11-22T09:30:00.000Z' }]
        })

        const { result } = await get('/v1/admin/platform')

        expect(result.inProgress).toEqual([])
        expect(result.recent).toEqual([
          {
            id,
            environment: 'infradev',
            release: 'v0.15.0',
            previousRelease: 'v0.14.0',
            settings: null,
            previousSettings: null,
            order: 'in-order',
            settingsOrder: null,
            state: 'deployed',
            source: 'release',
            requestedByName: null,
            createdAt: '2026-11-22T10:00:00.000Z',
            finishedAt: '2026-11-22T10:00:00.000Z'
          },
          expect.objectContaining({ id: portal._id, source: 'portal' })
        ])
      }
    )

    test(
      'lists an autoPin still deploying in progress, without taking the ' +
        'environment: the deploy stays open for the portal, as the backend ' +
        'allows it',
      async () => {
        const id = await seedAutoPin('infradev', {
          release: 'v0.16.0',
          previousRelease: 'v0.14.0',
          state: 'deploying',
          commit: 22
        })

        const { result } = await get('/v1/admin/platform')

        expect(result.inProgress).toEqual([
          expect.objectContaining({
            id,
            source: 'release',
            release: 'v0.16.0',
            state: 'deploying',
            finishedAt: null
          })
        ])
        expect(result.environments[0].openOperation).toBeNull()
        expect(result.recent).toEqual([])
      }
    )

    test(
      'is 502 upstream-unavailable, never a shorter list, when the pin a ' +
        'change names cannot be read',
      async () => {
        await seedAutoPin('infradev', {
          release: 'v0.15.0',
          previousRelease: 'v0.14.0',
          commit: 23
        })

        const read = mockTeamFileReader.getDocumentAt

        vi.spyOn(mockTeamFileReader, 'getDocumentAt').mockImplementation(
          (args) =>
            args.commitSha === blob(23)
              ? Promise.reject(new Error('GitHub is down'))
              : read(args)
        )

        const { statusCode, result } = await get('/v1/admin/platform')

        expect(statusCode).toBe(502)
        expect(result.code).toBe('upstream-unavailable')
      }
    )

    test(
      'is still 200 with every environment, leaving out a break-glass ' +
        'change whose pin is not JSON, and does not read it again (F11)',
      async () => {
        const id = randomUUID()

        await operations().insertOne({
          _id: id,
          type: 'break-glass',
          externalKey: `DEFRA/ai-platform-deployments:${blob(31)}`,
          teamId: 'infradev',
          environment: 'infradev',
          target: {
            repository: 'DEFRA/ai-platform-deployments',
            team: null,
            path: null
          },
          state: 'committed',
          history: [{ state: 'committed', at: '2026-11-23T10:00:00.000Z' }],
          createdAt: '2026-11-23T10:00:00.000Z',
          updatedAt: '2026-11-23T10:00:00.000Z',
          gitops: { commitSha: blob(31) }
        })

        const read = mockTeamFileReader.getDocumentAt
        const spy = vi
          .spyOn(mockTeamFileReader, 'getDocumentAt')
          .mockImplementation((args) =>
            args.commitSha === blob(31)
              ? Promise.reject(new SyntaxError('Unexpected end of JSON input'))
              : read(args)
          )

        const first = await get('/v1/admin/platform')
        const second = await get('/v1/admin/platform')

        expect([first.statusCode, second.statusCode]).toEqual([200, 200])
        expect(first.result.environments.map(({ name }) => name)).toEqual([
          'infradev',
          'qa'
        ])
        expect(first.result.recent.map((change) => change.id)).not.toContain(id)
        expect(
          spy.mock.calls.filter(([{ commitSha }]) => commitSha === blob(31))
        ).toHaveLength(1)
      }
    )

    test(
      'is 502 upstream-unavailable when the environment registry cannot ' +
        'be read',
      async () => {
        vi.spyOn(
          fixtureEnvironmentRegistry,
          'getEnvironments'
        ).mockRejectedValue(new Error('GitHub is down'))

        const { statusCode, result } = await get('/v1/admin/platform')

        expect(statusCode).toBe(502)
        expect(result.code).toBe('upstream-unavailable')
      }
    )

    test(
      'refuses a person who is not a Platform Admin with 403 and audits ' +
        'access.denied; the app-only token is 401',
      async () => {
        const person = await get('/v1/admin/platform', asPerson())
        const app = await get('/v1/admin/platform', appAuth())

        expect(person.statusCode).toBe(403)
        expect(person.result.code).toBe('platform-admin-required')
        expect(app.statusCode).toBe(401)
        expect(await audits({ action: 'access.denied' })).toEqual([
          expect.objectContaining({
            resource: 'platform',
            outcome: 'failure',
            code: 'platform-admin-required'
          })
        ])
      }
    )
  })

  describe('GET /v1/admin/platform/releases', () => {
    function releasesUrl (query) {
      return `/v1/admin/platform/releases?${new URLSearchParams(query)}`
    }

    test(
      'lists the published releases with order, outOfOrder and current, ' +
        'with the pinned one marked',
      async () => {
        const { statusCode, result } = await get(
          releasesUrl({ environment: 'infradev' })
        )

        expect(statusCode).toBe(200)
        expect(result).toMatchObject({
          environment: 'infradev',
          runs: { release: 'v0.14.0' },
          pinned: { release: 'v0.14.0', schemaVersion: 1 },
          promotesFrom: null,
          hasMore: true
        })
        // The first page of 6 of the fixture's 10 releases.
        expect(result.releases.map(({ tag }) => tag)).toEqual(
          FIXTURE_RELEASES.slice(0, 6).map(({ tag }) => tag)
        )
        expect(result.releases[0]).toEqual({
          tag: 'v0.16.0',
          sha: sha('v0.16.0'),
          publishedAt: expect.any(String),
          order: 'in-order',
          outOfOrder: false,
          current: false
        })
        expect(result.releases.filter(({ current }) => current)).toEqual([
          expect.objectContaining({ tag: 'v0.14.0', order: 'in-order' })
        ])
        expect(
          result.releases.every(({ outOfOrder }) => outOfOrder === false)
        ).toBe(true)
        expect(result.releases.find(({ tag }) => tag === 'v0.13.1').order).toBe(
          'rollback'
        )
      }
    )

    test(
      'sets outOfOrder on a release the ' +
        'environment before has not applied',
      async () => {
        // qa runs v0.12.0 and infradev, its source, runs v0.14.0.
        const { result } = await get(releasesUrl({ environment: 'qa' }))
        const flags = Object.fromEntries(
          result.releases.map(({ tag, order, outOfOrder }) => [
            tag,
            { order, outOfOrder }
          ])
        )

        expect(result.promotesFrom).toBe('infradev')
        expect(flags['v0.16.0']).toEqual({
          order: 'out-of-order',
          outOfOrder: true
        })
        expect(flags['v0.15.0']).toEqual({
          order: 'out-of-order',
          outOfOrder: true
        })
        expect(flags['v0.14.0']).toEqual({
          order: 'in-order',
          outOfOrder: false
        })
        expect(flags['v0.12.0']).toEqual({
          order: 'in-order',
          outOfOrder: false
        })
      }
    )

    test(
      'keeps a rollback the environment before has not applied out of ' +
        'order too (screen 12b)',
      async () => {
        // qa runs v0.14.0 and infradev, its source, has dropped back to v0.5.0.
        await seedCommittedPin('infradev', 'v0.5.0', {
          committedAt: '2026-11-25T10:00:00.000Z',
          commit: 3
        })
        await seedCommittedPin('qa', 'v0.14.0', {
          committedAt: '2026-11-26T10:00:00.000Z',
          commit: 4
        })

        const { result } = await get(releasesUrl({ environment: 'qa' }))
        const rollback = result.releases.find(({ tag }) => tag === 'v0.13.0')

        expect(rollback).toMatchObject({ order: 'rollback', outOfOrder: true })
      }
    )

    test(
      'pages by limit: 6 by default, 12 when asked, a multiple of 6 up to ' +
        '600, and says whether there are more',
      async () => {
        stubManyReleases()
        const first = await get(releasesUrl({ environment: 'infradev' }))
        const second = await get(
          releasesUrl({ environment: 'infradev', limit: '12' })
        )
        const all = await get(
          releasesUrl({ environment: 'infradev', limit: '600' })
        )

        expect(first.result.releases).toHaveLength(6)
        expect(first.result.hasMore).toBe(true)
        expect(second.result.releases).toHaveLength(12)
        expect(second.result.hasMore).toBe(true)
        expect(all.result.releases).toHaveLength(14)
        expect(all.result.hasMore).toBe(false)
      }
    )

    test(
      'always returns the current release, even when it is older than the ' +
        'page',
      async () => {
        stubManyReleases()

        await seedCommittedPin('infradev', 'v0.2.0', {
          committedAt: '2026-11-25T10:00:00.000Z',
          commit: 3
        })

        const { result } = await get(releasesUrl({ environment: 'infradev' }))

        expect(result.releases).toHaveLength(7)
        expect(result.releases.at(-1)).toMatchObject({
          tag: 'v0.2.0',
          current: true
        })
        expect(result.hasMore).toBe(true)
      }
    )

    test(
      'leaves out the releases before the settings floor whatever the ' +
        'schema of the pin: schema 1 and schema 2 alike',
      async () => {
        // The fixture floor is v0.10.0: v0.9.0 and v0.8.0 are never offered.
        const offered = FIXTURE_RELEASES.slice(0, 8).map(({ tag }) => tag)
        const atSchema1 = await get(
          releasesUrl({ environment: 'infradev', limit: '12' })
        )

        await seedCommittedPin('infradev', 'v0.15.0', {
          schemaVersion: 2,
          committedAt: '2026-11-25T10:00:00.000Z',
          commit: 3
        })

        const atSchema2 = await get(
          releasesUrl({ environment: 'infradev', limit: '12' })
        )

        expect(atSchema1.result.releases.map(({ tag }) => tag)).toEqual(offered)
        expect(atSchema1.result.hasMore).toBe(false)
        expect(atSchema2.result.releases.map(({ tag }) => tag)).toEqual(offered)
        expect(atSchema2.result.pinned).toEqual({
          release: 'v0.15.0',
          schemaVersion: 2
        })
      }
    )

    test.each([
      [
        'a limit that is not a multiple of 6',
        { environment: 'infradev', limit: '7' }
      ],
      ['a limit of 0', { environment: 'infradev', limit: '0' }],
      ['a negative limit', { environment: 'infradev', limit: '-6' }],
      ['a limit above 600', { environment: 'infradev', limit: '606' }],
      [
        'a limit that is not a number',
        { environment: 'infradev', limit: 'six' }
      ],
      ['a fractional limit', { environment: 'infradev', limit: '6.5' }],
      ['no environment', { limit: '6' }],
      ['an environment that is not a name', { environment: '../etc' }],
      ['an unknown parameter', { environment: 'infradev', page: '2' }]
    ])('is 400 invalid-request for %s', async (_name, query) => {
      const { statusCode, result } = await get(releasesUrl(query))

      expect(statusCode).toBe(400)
      expect(result.code).toBe('invalid-request')
    })

    test(
      'takes the largest limit the frontend asks for, 600, and refuses ' +
        'the next step above it',
      async () => {
        const largest = await get(
          releasesUrl({ environment: 'infradev', limit: '600' })
        )
        const above = await get(
          releasesUrl({ environment: 'infradev', limit: '606' })
        )

        expect(largest.statusCode).toBe(200)
        expect(above.statusCode).toBe(400)
      }
    )

    test(
      'is 404 environment-not-found for an environment this portal does ' +
        'not deploy',
      async () => {
        const { statusCode, result } = await get(
          releasesUrl({ environment: 'prod' })
        )

        expect(statusCode).toBe(404)
        expect(result.code).toBe('environment-not-found')
      }
    )

    test(
      'is 502 upstream-unavailable when the releases cannot be read',
      async () => {
        vi.spyOn(fixtureReleaseSource, 'listReleases').mockRejectedValue(
          new Error('GitHub is down')
        )

        const { statusCode, result } = await get(
          releasesUrl({ environment: 'infradev' })
        )

        expect(statusCode).toBe(502)
        expect(result.code).toBe('upstream-unavailable')
      }
    )

    test(
      'is 403 with access.denied, not 400, for a person who is not a ' +
        'Platform Admin and sends a malformed query, naming an environment ' +
        'only when it is one',
      async () => {
        const bad = await get(
          releasesUrl({ environment: 'Not_A_Name', limit: '7' }),
          asPerson()
        )
        const none = await get('/v1/admin/platform/releases', asPerson())
        const many = await get(
          '/v1/admin/platform/releases?environment=infradev&environment=' +
            'qa&limit=zero',
          asPerson()
        )

        expect([bad, none, many].map(({ statusCode }) => statusCode)).toEqual([
          403, 403, 403
        ])
        expect(
          (await audits({ action: 'access.denied' })).map(
            ({ resource, resourceId, code }) => [resource, resourceId, code]
          )
        ).toEqual([
          ['platform', 'platform', 'platform-admin-required'],
          ['platform', 'platform', 'platform-admin-required'],
          ['platform', 'platform', 'platform-admin-required']
        ])
      }
    )

    test(
      'is still 400 invalid-request for a Platform Admin who sends a ' +
        'malformed query',
      async () => {
        const { statusCode, result } = await get(
          releasesUrl({ environment: 'infradev', limit: '7' })
        )

        expect(statusCode).toBe(400)
        expect(result.code).toBe('invalid-request')
      }
    )

    test(
      'refuses a person who is not a Platform Admin with 403 and audits ' +
        'access.denied',
      async () => {
        const { statusCode, result } = await get(
          releasesUrl({ environment: 'infradev' }),
          asPerson()
        )

        expect(statusCode).toBe(403)
        expect(result.code).toBe('platform-admin-required')
        expect(await audits({ action: 'access.denied' })).toEqual([
          expect.objectContaining({
            resource: 'platform',
            resourceId: 'infradev',
            code: 'platform-admin-required'
          })
        ])
      }
    )
  })

  describe('GET /v1/admin/platform/environments/{environment}/settings', () => {
    function settingsUrl (environment, query = {}) {
      return (
        '/v1/admin/platform/environments/' +
        `${environment}/settings?${new URLSearchParams(query)}`
      )
    }

    const releaseOf = ({ tag, sha: id, publishedAt }) => ({
      tag,
      sha: id,
      publishedAt
    })

    test(
      'lists the 6 newest settings releases by version, newest first, ' +
        'with the shape of the contract, no notes and no author',
      async () => {
        const { statusCode, result } = await get(settingsUrl('infradev'))

        expect(statusCode).toBe(200)
        expect(result).toEqual({
          environment: 'infradev',
          pinned: { settings: null, settingsSha: null },
          runs: null,
          settings: FIXTURE_SETTINGS_RELEASES.slice(0, 6).map((release) => ({
            ...releaseOf(release),
            current: false,
            runs: false,
            order: 'in-order'
          })),
          hasMore: true
        })
        expect(result.settings.map(({ tag }) => tag)).toEqual([
          'v0.12.0',
          'v0.11.0',
          'v0.10.0',
          'v0.9.0',
          'v0.8.0',
          'v0.7.0'
        ])
        expect(JSON.stringify(result)).not.toMatch(
          /author|email|committer|notes|body/i
        )
      }
    )

    test(
      'lists the same releases of the one repository for another ' +
        'environment',
      async () => {
        const { result } = await get(settingsUrl('qa', { limit: '12' }))

        expect(result.settings.map(({ tag }) => tag)).toEqual(
          FIXTURE_SETTINGS_RELEASES.map(({ tag }) => tag)
        )
        expect(result.hasMore).toBe(false)
      }
    )

    test(
      'pages by limit: 12 when asked, a multiple of 6 up to 600, and says ' +
        'whether there are more',
      async () => {
        const twelve = await get(settingsUrl('infradev', { limit: '12' }))
        const six = await get(settingsUrl('infradev', { limit: '6' }))

        expect(twelve.result.settings).toHaveLength(12)
        expect(twelve.result.hasMore).toBe(false)
        expect(six.result.settings).toHaveLength(6)
        expect(six.result.hasMore).toBe(true)
      }
    )

    test(
      'takes the largest limit the frontend asks for, 600, and refuses ' +
        'the next step above it',
      async () => {
        const largest = await get(settingsUrl('infradev', { limit: '600' }))
        const above = await get(settingsUrl('infradev', { limit: '606' }))

        expect(largest.statusCode).toBe(200)
        expect(above.statusCode).toBe(400)
      }
    )

    test(
      'marks the release the pin holds current and the one that runs, and ' +
        'lists it even when it is older than the page',
      async () => {
        await seedCommittedPin('infradev', 'v0.14.0', {
          schemaVersion: 2,
          settings: 'v0.2.0',
          committedAt: '2026-11-25T10:00:00.000Z',
          commit: 3
        })

        const { result } = await get(settingsUrl('infradev'))
        const older = FIXTURE_SETTINGS_RELEASES.find(
          ({ tag }) => tag === 'v0.2.0'
        )

        expect(result.pinned).toEqual({
          settings: 'v0.2.0',
          settingsSha: older.sha
        })
        expect(result.runs).toEqual({
          settings: 'v0.2.0',
          settingsSha: older.sha
        })
        expect(result.settings).toHaveLength(7)
        expect(result.settings.at(-1)).toEqual({
          ...releaseOf(older),
          current: true,
          runs: true,
          order: 'in-order'
        })
        expect(result.hasMore).toBe(true)
      }
    )

    test(
      'marks the releases earlier than the settings the pin holds a ' +
        'rollback, and the pin’s own and newer ones in order',
      async () => {
        await seedCommittedPin('infradev', 'v0.14.0', {
          schemaVersion: 2,
          settings: 'v0.9.0',
          committedAt: '2026-11-25T10:00:00.000Z',
          commit: 3
        })

        const { result } = await get(settingsUrl('infradev', { limit: '12' }))

        expect(
          Object.fromEntries(
            result.settings.map(({ tag, order }) => [tag, order])
          )
        ).toMatchObject({
          'v0.12.0': 'in-order',
          'v0.9.0': 'in-order',
          'v0.8.0': 'rollback',
          'v0.1.0': 'rollback'
        })
      }
    )

    test(
      'lists an include that is published and outside the page, and ' +
        'leaves out one that is not published',
      async () => {
        const outside = FIXTURE_SETTINGS_RELEASES[10]
        const listed = await get(
          settingsUrl('infradev', { include: outside.tag })
        )
        const absent = await get(settingsUrl('infradev', { include: 'v9.9.9' }))

        expect(listed.result.settings.at(-1)).toEqual({
          ...releaseOf(outside),
          current: false,
          runs: false,
          order: 'in-order'
        })
        expect(listed.result.settings).toHaveLength(7)
        expect(absent.statusCode).toBe(200)
        expect(absent.result.settings).toHaveLength(6)
      }
    )

    test.each([
      ['a limit that is not a multiple of 6', { limit: '7' }],
      ['a limit of 0', { limit: '0' }],
      ['a negative limit', { limit: '-6' }],
      ['a limit above 600', { limit: '606' }],
      ['a limit that is not a number', { limit: 'six' }],
      ['a fractional limit', { limit: '6.5' }],
      ['an include that is a branch name', { include: 'main' }],
      ['an include that is a commit SHA', { include: 'a'.repeat(40) }],
      ['an include that is a pre-release', { include: 'v0.5.0-rc.1' }],
      ['an include with no v', { include: '0.5.0' }],
      ['an include in capitals', { include: 'V0.5.0' }],
      [
        'an include that looks like a path',
        { include: '../../../src/'.repeat(14) }
      ],
      ['an unknown parameter', { page: '2' }]
    ])('is 400 invalid-request for %s', async (_name, query) => {
      const { statusCode, result } = await get(settingsUrl('infradev', query))

      expect(statusCode).toBe(400)
      expect(result.code).toBe('invalid-request')
    })

    test(
      'is 400 invalid-request for an environment that is not shaped like ' +
        'one',
      async () => {
        const { statusCode, result } = await get(settingsUrl('Not_A_Name'))

        expect(statusCode).toBe(400)
        expect(result.code).toBe('invalid-request')
      }
    )

    test(
      'is 404 environment-not-found for an environment this portal does ' +
        'not deploy',
      async () => {
        const { statusCode, result } = await get(settingsUrl('prod'))

        expect(statusCode).toBe(404)
        expect(result.code).toBe('environment-not-found')
      }
    )

    test(
      'is 502 upstream-unavailable when the settings releases cannot be ' +
        'read',
      async () => {
        vi.spyOn(fixtureSettingsSource, 'listReleases').mockRejectedValue(
          new Error('GitHub is down')
        )

        const { statusCode, result } = await get(settingsUrl('infradev'))

        expect(statusCode).toBe(502)
        expect(result.code).toBe('upstream-unavailable')
      }
    )

    test(
      'is 403 platform-admin-required with access.denied, not 400, for a ' +
        'person who is not a Platform Admin, naming an environment only ' +
        'when it is one',
      async () => {
        const plain = await get(settingsUrl('infradev'), asPerson())
        const bad = await get(
          settingsUrl('infradev', { limit: '7', include: 'main' }),
          asPerson()
        )
        const notAName = await get(settingsUrl('Not_A_Name'), asPerson())

        expect(
          [plain, bad, notAName].map(({ statusCode }) => statusCode)
        ).toEqual([403, 403, 403])
        expect(plain.result.code).toBe('platform-admin-required')
        expect(
          (await audits({ action: 'access.denied' })).map(
            ({ resource, resourceId, code }) => [resource, resourceId, code]
          )
        ).toEqual([
          ['platform', 'infradev', 'platform-admin-required'],
          ['platform', 'infradev', 'platform-admin-required'],
          ['platform', 'platform', 'platform-admin-required']
        ])
      }
    )

    test(
      'is still 400 invalid-request for a Platform Admin who sends a ' +
        'malformed query',
      async () => {
        const { statusCode } = await get(
          settingsUrl('infradev', { limit: '7' })
        )

        expect(statusCode).toBe(400)
      }
    )
  })

  describe(
    'POST /v1/admin/platform/environments/{environment}/deployments',
    () => {
      test(
        'accepts a newer release with 202, the operation and its Location, ' +
          'and records one audit event with no email',
        async () => {
          const { statusCode, result, headers } = await deploy('infradev', {
            release: 'v0.15.0'
          })

          expect(statusCode).toBe(202)
          expect(result).toEqual({
            operation: {
              id: expect.any(String),
              state: 'requested',
              environment: 'infradev',
              release: 'v0.15.0',
              previousRelease: 'v0.14.0',
              settings: CHOSEN,
              settingsSha: settingsSha(CHOSEN),
              previousSettings: null,
              order: 'in-order'
            }
          })
          expect(headers.location).toBe(
            `/v1/admin/operations/${result.operation.id}`
          )

          const [pin] = await portalPins()

          expect(pin).toMatchObject({
            _id: result.operation.id,
            type: 'pin.write',
            teamId: 'platform',
            slot: 'active',
            expectedBase: blob(1),
            pin: {
              release: 'v0.15.0',
              previousRelease: 'v0.14.0',
              settings: CHOSEN,
              settingsSha: settingsSha(CHOSEN),
              previousSettings: null,
              order: 'in-order',
              reason: null
            }
          })
          expect(JSON.parse(pin.document)).toMatchObject({
            schemaVersion: 2,
            environment: 'infradev',
            release: 'v0.15.0',
            sha: sha('v0.15.0'),
            previousRelease: 'v0.14.0',
            settings: CHOSEN,
            settingsSha: settingsSha(CHOSEN),
            previousSettings: null,
            operationId: result.operation.id
          })

          const events = await audits()

          expect(events).toEqual([
            expect.objectContaining({
              action: 'admin.platform.deploy',
              resource: 'platform-pin',
              resourceId: 'infradev',
              environment: 'infradev',
              release: 'v0.15.0',
              previousRelease: 'v0.14.0',
              settings: CHOSEN,
              settingsSha: settingsSha(CHOSEN),
              order: 'in-order',
              reason: null,
              outcome: 'success',
              code: null,
              role: 'platform-admin',
              actorUserId: ADMIN
            })
          ])
          expect(JSON.stringify(events)).not.toMatch(/@|email/i)
        }
      )

      test(
        'answers a repeat of the key and request with the same operation, ' +
          'and no second audit event',
        async () => {
          const key = { 'idempotency-key': randomUUID() }
          const first = await deploy('infradev', { release: 'v0.15.0' }, key)
          const second = await deploy('infradev', { release: 'v0.15.0' }, key)

          expect(second.statusCode).toBe(202)
          expect(second.result.operation.id).toBe(first.result.operation.id)
          expect(second.headers.location).toBe(first.headers.location)
          expect(await portalPins()).toHaveLength(1)
          expect(await audits()).toHaveLength(1)
        }
      )

      test(
        'answers a client retry of a deployment that has since gone through ' +
          'with its operation, not pin-unchanged',
        async () => {
          const key = { 'idempotency-key': randomUUID() }
          const first = await deploy('infradev', { release: 'v0.15.0' }, key)

          // The pin on main now names v0.15.0 at the settings chosen, and the
          // first request has ended.
          await operations().updateOne(
            { _id: first.result.operation.id },
            { $unset: { slot: '' } }
          )
          await seedCommittedPin('infradev', 'v0.15.0', {
            schemaVersion: 2,
            settings: CHOSEN,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 9
          })

          const retry = await deploy('infradev', { release: 'v0.15.0' }, key)

          expect(retry.statusCode).toBe(202)
          expect(retry.result.operation.id).toBe(first.result.operation.id)
          expect(await audits()).toHaveLength(1)
        }
      )

      test(
        'refuses the same key for another release with 409 ' +
          'idempotency-key-reused, audited as a failure',
        async () => {
          const key = { 'idempotency-key': randomUUID() }

          await deploy('infradev', { release: 'v0.15.0' }, key)

          const { statusCode, result } = await deploy(
            'infradev',
            { release: 'v0.16.0' },
            key
          )

          expect(statusCode).toBe(409)
          expect(result.code).toBe('idempotency-key-reused')
          expect(await portalPins()).toHaveLength(1)
          expect(await audits()).toEqual([
            expect.objectContaining({ outcome: 'success' }),
            expect.objectContaining({
              outcome: 'failure',
              code: 'idempotency-key-reused',
              release: 'v0.16.0'
            })
          ])
        }
      )

      test(
        'refuses a deployment that changes neither the release nor the ' +
          'settings the pin names with 409 pin-unchanged, writing ' +
          'nothing and ' +
          'auditing the failure',
        async () => {
          await seedCommittedPin('infradev', 'v0.14.0', {
            schemaVersion: 2,
            settings: CHOSEN,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })

          const { statusCode, result } = await deploy('infradev', {
            release: 'v0.14.0'
          })

          expect(statusCode).toBe(409)
          expect(result.code).toBe('pin-unchanged')
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'pin-unchanged',
              release: 'v0.14.0',
              previousRelease: 'v0.14.0',
              settings: CHOSEN,
              previousSettings: CHOSEN,
              order: 'in-order'
            })
          ])
        }
      )

      test(
        'refuses a second deployment while one is open with 409 ' +
          'platform-deploy-in-progress, audited, and leaves another ' +
          'environment open',
        async () => {
          await deploy('infradev', { release: 'v0.15.0' })

          const second = await deploy('infradev', { release: 'v0.16.0' })
          const other = await deploy('qa', { release: 'v0.13.0' })

          expect(second.statusCode).toBe(409)
          expect(second.result.code).toBe('platform-deploy-in-progress')
          expect(other.statusCode).toBe(202)
          expect(
            (await audits()).map(({ outcome, code, environment }) => [
              environment,
              outcome,
              code
            ])
          ).toEqual([
            ['infradev', 'success', null],
            ['infradev', 'failure', 'platform-deploy-in-progress'],
            ['qa', 'success', null]
          ])
        }
      )

      test(
        'needs a reason for a rollback: 400 reason-required with nothing ' +
          'written, then 202 with the reason and the order Rollback recorded',
        async () => {
          const refused = await deploy('infradev', { release: 'v0.13.0' })

          expect(refused.statusCode).toBe(400)
          expect(refused.result.code).toBe('reason-required')
          expect(await portalPins()).toEqual([])

          const accepted = await deploy('infradev', {
            release: 'v0.13.0',
            reason: '  Back out the plan change  '
          })

          expect(accepted.statusCode).toBe(202)
          expect(accepted.result.operation).toMatchObject({
            order: 'rollback',
            previousRelease: 'v0.14.0'
          })
          expect((await portalPins())[0].pin.reason).toBe(
            'Back out the plan change'
          )
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'reason-required',
              order: 'rollback',
              release: 'v0.13.0'
            }),
            expect.objectContaining({
              outcome: 'success',
              order: 'rollback',
              reason: 'Back out the plan change'
            })
          ])
        }
      )

      test(
        'needs a reason for a release the environment before has not ' +
          'applied, recording the order out-of-order',
        async () => {
          const refused = await deploy('qa', { release: 'v0.15.0' })
          const accepted = await deploy('qa', {
            release: 'v0.15.0',
            reason: 'Fix needed in qa first'
          })

          expect(refused.statusCode).toBe(400)
          expect(refused.result.code).toBe('reason-required')
          expect(accepted.statusCode).toBe(202)
          expect(accepted.result.operation.order).toBe('out-of-order')
        }
      )

      test(
        'needs no reason for a release in order, and takes a blank reason ' +
          'as none',
        async () => {
          const { statusCode } = await deploy('infradev', {
            release: 'v0.15.0',
            reason: '   '
          })

          expect(statusCode).toBe(202)
          expect((await portalPins())[0].pin.reason).toBeNull()
        }
      )

      test(
        'refuses a reason of 501 characters with 400 reason-too-long, and ' +
          'takes 500',
        async () => {
          const long = await deploy('infradev', {
            release: 'v0.13.0',
            reason: 'x'.repeat(501)
          })
          const fits = await deploy('infradev', {
            release: 'v0.13.0',
            reason: 'x'.repeat(500)
          })
          const events = await audits()

          expect(long.statusCode).toBe(400)
          expect(long.result.code).toBe('reason-too-long')
          expect(fits.statusCode).toBe(202)
          expect(events).toEqual([
            expect.objectContaining({
              code: 'reason-too-long',
              outcome: 'failure'
            }),
            expect.objectContaining({ outcome: 'success' })
          ])
          // The refused reason is never recorded.
          expect(events[0].reason).toBeNull()
        }
      )

      test.each([
        ['no body', undefined],
        ['an empty body', {}],
        ['a release that is not a tag', { release: 'main' }],
        ['a release with a path in it', { release: 'v0.15.0/../../x' }],
        ['a release that is not text', { release: 15 }],
        ['a pre-release tag', { release: 'v0.15.0-rc.1' }],
        ['a reason that is not text', { release: 'v0.15.0', reason: 5 }],
        ['an unknown field', { release: 'v0.15.0', environment: 'qa' }]
      ])(
        'is 400 invalid-request for %s, writing nothing and auditing ' +
          'the failure',
        async (_name, payload) => {
          const { statusCode, result } = await deploy('infradev', payload)

          expect(statusCode).toBe(400)
          expect(result.code).toBe('invalid-request')
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'invalid-request',
              environment: 'infradev'
            })
          ])
        }
      )

      test.each([
        ['no Idempotency-Key', { 'idempotency-key': undefined }],
        ['an Idempotency-Key that is not a UUID', { 'idempotency-key': 'abc' }]
      ])('is 400 invalid-request for %s', async (_name, headers) => {
        const { statusCode, result } = await server.inject({
          method: 'POST',
          url: '/v1/admin/platform/environments/infradev/deployments',
          headers: { ...asAdmin(), ...headers },
          payload: { release: 'v0.15.0' }
        })

        expect(statusCode).toBe(400)
        expect(result.code).toBe('invalid-request')
      })

      test(
        'is 400 invalid-request for an environment that is not a name',
        async () => {
          const { statusCode, result } = await deploy('Not_A_Name', {
            release: 'v0.15.0'
          })

          expect(statusCode).toBe(400)
          expect(result.code).toBe('invalid-request')
        }
      )

      test(
        'is 404 environment-not-found for an environment this portal does ' +
          'not deploy, audited',
        async () => {
          const { statusCode, result } = await deploy('prod', {
            release: 'v0.15.0'
          })

          expect(statusCode).toBe(404)
          expect(result.code).toBe('environment-not-found')
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'environment-not-found',
              environment: 'prod'
            })
          ])
        }
      )

      test(
        'is 404 release-not-found for a release that is not published, ' +
          'audited, writing nothing',
        async () => {
          const { statusCode, result } = await deploy('infradev', {
            release: 'v9.9.9'
          })

          expect(statusCode).toBe(404)
          expect(result.code).toBe('release-not-found')
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'release-not-found',
              release: 'v9.9.9',
              previousRelease: 'v0.14.0'
            })
          ])
        }
      )

      test(
        'audits a refusal from resolving the deployment with the release ' +
          'and settings the pin held, not only with what was asked for (AC17)',
        async () => {
          await seedCommittedPin('infradev', 'v0.15.0', {
            schemaVersion: 2,
            settings: OLDER,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })
          vi.spyOn(fixtureSettingsSource, 'isOnMain').mockResolvedValueOnce(
            false
          )

          await deploy('infradev', { release: 'v0.16.0', settings: 'v0.99.0' })
          await deploy('infradev', { release: 'v0.16.0' })
          await deploy('infradev', { release: 'v9.9.9' })
          await deploy('infradev', { release: 'v0.9.0', reason: 'Back out' })

          expect(
            (await audits()).map(
              ({ code, previousRelease, previousSettings }) => [
                code,
                previousRelease,
                previousSettings
              ]
            )
          ).toEqual([
            ['settings-not-found', 'v0.15.0', OLDER],
            ['settings-not-found', 'v0.15.0', OLDER],
            ['release-not-found', 'v0.15.0', OLDER],
            ['release-before-settings-pin', 'v0.15.0', OLDER]
          ])
        }
      )

      test(
        'refuses a release before the settings floor whatever the schema of ' +
          'the pin: schema 2, and schema 1 with 409 ' +
          'release-before-settings-pin, writing nothing',
        async () => {
          const atSchema1 = await deploy('infradev', {
            release: 'v0.9.0',
            reason: 'Back out'
          })

          await seedCommittedPin('infradev', 'v0.15.0', {
            schemaVersion: 2,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })

          const { statusCode, result } = await deploy('infradev', {
            release: 'v0.9.0',
            reason: 'Back out'
          })

          expect(atSchema1.statusCode).toBe(409)
          expect(atSchema1.result.code).toBe('release-before-settings-pin')
          expect(statusCode).toBe(409)
          expect(result.code).toBe('release-before-settings-pin')
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'release-before-settings-pin',
              release: 'v0.9.0',
              previousRelease: 'v0.14.0',
              settings: CHOSEN
            }),
            expect.objectContaining({
              outcome: 'failure',
              code: 'release-before-settings-pin',
              release: 'v0.9.0',
              previousRelease: 'v0.15.0',
              settings: CHOSEN
            })
          ])
        }
      )

      test(
        'writes the pin at schema 2 with the settings chosen and the ' +
          'settings the pin held as previousSettings',
        async () => {
          await seedCommittedPin('infradev', 'v0.15.0', {
            schemaVersion: 2,
            settings: OLDER,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })

          const { statusCode, result } = await deploy('infradev', {
            release: 'v0.16.0'
          })
          const [pin] = await portalPins()

          expect(statusCode).toBe(202)
          expect(result.operation).toMatchObject({
            settings: CHOSEN,
            settingsSha: settingsSha(CHOSEN),
            previousSettings: OLDER
          })
          expect(JSON.parse(pin.document)).toMatchObject({
            schemaVersion: 2,
            release: 'v0.16.0',
            settings: CHOSEN,
            settingsSha: settingsSha(CHOSEN),
            previousSettings: OLDER
          })
          expect(await audits()).toEqual([
            expect.objectContaining({
              settings: CHOSEN,
              settingsSha: settingsSha(CHOSEN),
              previousSettings: OLDER
            })
          ])
        }
      )

      test(
        'carries the pin’s own commit when the settings chosen are the ones ' +
          'the pin names, resolving nothing and asking nothing about main',
        async () => {
          await seedCommittedPin('infradev', 'v0.14.0', {
            schemaVersion: 2,
            settings: OLDER,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })
          vi.spyOn(fixtureSettingsSource, 'listReleases').mockRejectedValue(
            new Error('GitHub is down')
          )
          vi.spyOn(fixtureSettingsSource, 'isOnMain').mockRejectedValue(
            new Error('GitHub is down')
          )

          const { statusCode, result } = await deploy('infradev', {
            release: 'v0.15.0',
            settings: OLDER
          })
          const [pin] = await portalPins()

          expect(statusCode).toBe(202)
          expect(result.operation).toMatchObject({
            settings: OLDER,
            settingsSha: settingsSha(OLDER),
            previousSettings: OLDER
          })
          expect(JSON.parse(pin.document)).toMatchObject({
            settings: OLDER,
            settingsSha: settingsSha(OLDER),
            previousSettings: OLDER
          })
          expect(fixtureSettingsSource.listReleases).not.toHaveBeenCalled()
          expect(fixtureSettingsSource.isOnMain).not.toHaveBeenCalled()
        }
      )

      test(
        'takes a settings-only change, the release the pin names with other ' +
          'settings, in order and with no reason, then refuses the same ' +
          'again ' +
          'with 409 pin-unchanged',
        async () => {
          await seedCommittedPin('infradev', 'v0.14.0', {
            schemaVersion: 2,
            settings: OLDER,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })

          const accepted = await deploy('infradev', { release: 'v0.14.0' })

          expect(accepted.statusCode).toBe(202)
          expect(accepted.result.operation).toMatchObject({
            release: 'v0.14.0',
            previousRelease: 'v0.14.0',
            settings: CHOSEN,
            previousSettings: OLDER,
            order: 'in-order'
          })

          await operations().updateOne(
            { _id: accepted.result.operation.id },
            { $unset: { slot: '' } }
          )
          await seedCommittedPin('infradev', 'v0.14.0', {
            schemaVersion: 2,
            settings: CHOSEN,
            committedAt: '2026-11-26T10:00:00.000Z',
            commit: 4
          })

          const unchanged = await deploy('infradev', { release: 'v0.14.0' })

          expect(unchanged.statusCode).toBe(409)
          expect(unchanged.result.code).toBe('pin-unchanged')
          expect(await portalPins()).toHaveLength(1)
          expect((await audits()).at(-1)).toMatchObject({
            outcome: 'failure',
            code: 'pin-unchanged',
            release: 'v0.14.0',
            previousRelease: 'v0.14.0',
            settings: CHOSEN,
            previousSettings: CHOSEN,
            order: 'in-order'
          })
        }
      )

      test(
        'takes a settings-only change with no reason even over a pinned ' +
          'release the environment before has not applied',
        async () => {
          // qa is pinned to v0.15.0 though infradev, its source, runs v0.14.0.
          await seedCommittedPin('qa', 'v0.15.0', {
            schemaVersion: 2,
            settings: OLDER,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })

          const { statusCode, result } = await deploy('qa', {
            release: 'v0.15.0'
          })

          expect(statusCode).toBe(202)
          expect(result.operation).toMatchObject({ order: 'in-order' })
        }
      )

      describe(
        'earlier settings, a settings rollback (design F, Rollback)',
        () => {
          beforeEach(async () => {
            await seedCommittedPin('infradev', 'v0.14.0', {
              schemaVersion: 2,
              settings: CHOSEN,
              committedAt: '2026-11-25T10:00:00.000Z',
              commit: 3
            })
          })

          test(
            'need a reason: 400 reason-required with nothing written, then ' +
              '202 with the reason, the release in order and the previous ' +
              'settings',
            async () => {
              const refused = await deploy('infradev', {
                release: 'v0.14.0',
                settings: OLDER
              })

              expect(refused.statusCode).toBe(400)
              expect(refused.result.code).toBe('reason-required')
              expect(await portalPins()).toEqual([])

              const accepted = await deploy('infradev', {
                release: 'v0.14.0',
                settings: OLDER,
                reason: '  The new quota broke the gateway  '
              })

              expect(accepted.statusCode).toBe(202)
              expect(accepted.result.operation).toMatchObject({
                order: 'in-order',
                settings: OLDER,
                previousSettings: CHOSEN
              })
              expect((await portalPins())[0].pin.reason).toBe(
                'The new quota broke the gateway'
              )
              expect(await audits()).toEqual([
                expect.objectContaining({
                  outcome: 'failure',
                  code: 'reason-required',
                  settings: OLDER,
                  previousSettings: CHOSEN
                }),
                expect.objectContaining({
                  outcome: 'success',
                  reason: 'The new quota broke the gateway',
                  settings: OLDER,
                  previousSettings: CHOSEN
                })
              ])
            }
          )

          test(
            'need a reason with a newer release too, and a blank reason is ' +
              'none',
            async () => {
              const blank = await deploy('infradev', {
                release: 'v0.15.0',
                settings: OLDER,
                reason: '   '
              })
              const accepted = await deploy('infradev', {
                release: 'v0.15.0',
                settings: OLDER,
                reason: 'Newer release, older quota'
              })

              expect(blank.statusCode).toBe(400)
              expect(blank.result.code).toBe('reason-required')
              expect(accepted.statusCode).toBe(202)
              expect(accepted.result.operation).toMatchObject({
                order: 'in-order'
              })
            }
          )

          test(
            'refuse a reason of 501 ' +
              'characters with 400 ' +
              'reason-too-long',
            async () => {
              const { statusCode, result } = await deploy('infradev', {
                release: 'v0.14.0',
                settings: OLDER,
                reason: 'x'.repeat(501)
              })

              expect(statusCode).toBe(400)
              expect(result.code).toBe('reason-too-long')
              expect(await portalPins()).toEqual([])
            }
          )

          test(
            'answer a repeat of an accepted request with the same operation, ' +
              'whatever the reason, before asking for one',
            async () => {
              const headers = { 'idempotency-key': randomUUID() }
              const payload = {
                release: 'v0.14.0',
                settings: OLDER,
                reason: 'Back to the old quota'
              }
              const first = await deploy('infradev', payload, headers)
              const again = await deploy('infradev', payload, headers)

              expect(again.statusCode).toBe(first.statusCode)
              expect(again.result.operation.id).toBe(first.result.operation.id)
              expect(await portalPins()).toHaveLength(1)
            }
          )
        }
      )

      test(
        'is 404 settings-not-found for a settings release that is not ' +
          'published, or whose commit is not on main, after the release is ' +
          'found, audited with the settings and no commit, writing nothing',
        async () => {
          const missing = await deploy('infradev', {
            release: 'v0.15.0',
            settings: 'v0.99.0'
          })

          vi.spyOn(fixtureSettingsSource, 'isOnMain').mockResolvedValue(false)

          const offMain = await deploy('infradev', { release: 'v0.15.0' })
          const noRelease = await deploy('infradev', {
            release: 'v9.9.9',
            settings: 'v0.99.0'
          })

          expect(missing.statusCode).toBe(404)
          expect(missing.result.code).toBe('settings-not-found')
          expect(offMain.statusCode).toBe(404)
          expect(offMain.result.code).toBe('settings-not-found')
          expect(noRelease.result.code).toBe('release-not-found')
          expect(await portalPins()).toEqual([])

          const events = await audits()

          expect(events).toEqual([
            expect.objectContaining({
              code: 'settings-not-found',
              release: 'v0.15.0',
              previousRelease: 'v0.14.0',
              settings: 'v0.99.0'
            }),
            expect.objectContaining({
              code: 'settings-not-found',
              release: 'v0.15.0',
              previousRelease: 'v0.14.0',
              settings: CHOSEN
            }),
            expect.objectContaining({
              code: 'release-not-found',
              previousRelease: 'v0.14.0'
            })
          ])
          expect(events[0]).not.toHaveProperty('settingsSha')
        }
      )

      test.each([
        ['no settings', { release: 'v0.15.0', settings: undefined }],
        [
          'settings that are not a release tag',
          { release: 'v0.15.0', settings: 'main' }
        ],
        [
          'settings that are a commit SHA',
          { release: 'v0.15.0', settings: 'a'.repeat(40) }
        ],
        [
          'settings that are a pre-release tag',
          { release: 'v0.15.0', settings: 'v0.5.0-rc.1' }
        ],
        ['settings in capitals', { release: 'v0.15.0', settings: 'V0.5.0' }],
        ['settings that are not text', { release: 'v0.15.0', settings: 5 }]
      ])(
        'is 400 invalid-request for %s, before anything is read, ' +
          'writing nothing',
        async (_name, payload) => {
          const list = vi.spyOn(fixtureSettingsSource, 'listReleases')
          const isOnMain = vi.spyOn(fixtureSettingsSource, 'isOnMain')
          const { statusCode, result } = await server.inject({
            method: 'POST',
            url: '/v1/admin/platform/environments/infradev/deployments',
            headers: { ...asAdmin(), 'idempotency-key': randomUUID() },
            payload
          })

          expect(statusCode).toBe(400)
          expect(result.code).toBe('invalid-request')
          expect(list).not.toHaveBeenCalled()
          expect(isOnMain).not.toHaveBeenCalled()
          expect(await portalPins()).toEqual([])
        }
      )

      test(
        'refuses the same key for other settings with 409 ' +
          'idempotency-key-reused',
        async () => {
          const key = { 'idempotency-key': randomUUID() }

          await deploy('infradev', { release: 'v0.15.0' }, key)

          const { statusCode, result } = await deploy(
            'infradev',
            { release: 'v0.15.0', settings: OLDER },
            key
          )

          expect(statusCode).toBe(409)
          expect(result.code).toBe('idempotency-key-reused')
          expect(await portalPins()).toHaveLength(1)
        }
      )

      test.each([
        [
          'whether the settings release’s commit is on main',
          () =>
            vi
              .spyOn(fixtureSettingsSource, 'isOnMain')
              .mockRejectedValue(new Error('GitHub is down'))
        ],
        [
          'which settings releases are published',
          () =>
            vi
              .spyOn(fixtureSettingsSource, 'listReleases')
              .mockRejectedValue(new Error('GitHub is down'))
        ]
      ])(
        'is 502 upstream-unavailable, writing nothing, when it cannot ' +
          'be told %s',
        async (_name, fail) => {
          fail()

          const { statusCode, result } = await deploy('infradev', {
            release: 'v0.15.0'
          })

          expect(statusCode).toBe(502)
          expect(result.code).toBe('upstream-unavailable')
          expect(await portalPins()).toEqual([])
        }
      )

      test(
        'is 502 upstream-unavailable, writing nothing and auditing the ' +
          'failure, when the releases cannot be read',
        async () => {
          vi.spyOn(fixtureReleaseSource, 'listReleases').mockRejectedValue(
            new Error('GitHub is down')
          )

          const { statusCode, result } = await deploy('infradev', {
            release: 'v0.15.0'
          })

          expect(statusCode).toBe(502)
          expect(result.code).toBe('upstream-unavailable')
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'upstream-unavailable'
            })
          ])
        }
      )

      test(
        'is 502 upstream-unavailable, writing nothing, when the pin schema ' +
          'of a release cannot be read for a schema 2 environment',
        async () => {
          await seedCommittedPin('infradev', 'v0.15.0', {
            schemaVersion: 2,
            committedAt: '2026-11-25T10:00:00.000Z',
            commit: 3
          })
          vi.spyOn(fixtureReleaseSource, 'acceptsPinSchema').mockRejectedValue(
            boomWithCode(
              Boom.badGateway,
              'The releases could not be read',
              'upstream-unavailable'
            )
          )

          const { statusCode } = await deploy('infradev', {
            release: 'v0.16.0'
          })

          expect(statusCode).toBe(502)
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'upstream-unavailable'
            })
          ])
        }
      )

      test(
        'audits an unexpected failure as a deployment failure with the code ' +
          'internal-error, and lets it through as a 500',
        async () => {
          vi.spyOn(
            server.app.operations.operations,
            'requestPin'
          ).mockRejectedValue(new Error('the database is down'))

          const { statusCode } = await deploy('infradev', {
            release: 'v0.15.0'
          })

          expect(statusCode).toBe(500)
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'internal-error',
              release: 'v0.15.0',
              previousRelease: 'v0.14.0',
              environment: 'infradev'
            })
          ])
        }
      )

      test(
        'answers with the refusal, not an audit failure, when the audit of ' +
          'a refusal cannot be written',
        async () => {
          const real = server.db.collection.bind(server.db)

          vi.spyOn(server.db, 'collection').mockImplementation(
            (name, ...rest) => {
              const collection = real(name, ...rest)

              if (name === 'auditEvents') {
                vi.spyOn(collection, 'insertOne').mockRejectedValue(
                  new Error('audit is down')
                )
              }

              return collection
            }
          )

          const { statusCode, result } = await deploy('infradev', {
            release: 'v9.9.9'
          })

          expect(statusCode).toBe(404)
          expect(result.code).toBe('release-not-found')
        }
      )

      test(
        'writes the audit row of a deployment its first request could not, ' +
          'when the client retries: one row for the operation, and none more ' +
          'on later repeats',
        async () => {
          const key = { 'idempotency-key': randomUUID() }
          const real = server.db.collection.bind(server.db)
          let failures = 1

          vi.spyOn(server.db, 'collection').mockImplementation(
            (name, ...rest) => {
              const collection = real(name, ...rest)

              if (name === 'auditEvents' && failures > 0) {
                failures -= 1
                vi.spyOn(collection, 'insertOne').mockRejectedValueOnce(
                  new Error('audit is down')
                )
              }

              return collection
            }
          )

          const first = await deploy('infradev', { release: 'v0.15.0' }, key)

          expect(first.statusCode).toBe(500)
          expect(await portalPins()).toHaveLength(1)
          expect(await audits()).toEqual([])

          const retry = await deploy('infradev', { release: 'v0.15.0' }, key)
          const again = await deploy('infradev', { release: 'v0.15.0' }, key)

          expect(retry.statusCode).toBe(202)
          expect(again.statusCode).toBe(202)
          expect(retry.result.operation.id).toBe((await portalPins())[0]._id)
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'success',
              release: 'v0.15.0',
              previousRelease: 'v0.14.0',
              order: 'in-order',
              resourceId: 'infradev',
              actorUserId: ADMIN
            })
          ])
        }
      )

      test(
        'answers a repeat from its operation while GitHub cannot be read, ' +
          'or after the release was unpublished, with no second audit row',
        async () => {
          const key = { 'idempotency-key': randomUUID() }
          const first = await deploy('infradev', { release: 'v0.15.0' }, key)

          vi.spyOn(fixtureReleaseSource, 'listReleases').mockRejectedValue(
            new Error('GitHub is down')
          )

          const retry = await deploy('infradev', { release: 'v0.15.0' }, key)

          expect(retry.statusCode).toBe(202)
          expect(retry.result.operation.id).toBe(first.result.operation.id)
          expect(fixtureReleaseSource.listReleases).not.toHaveBeenCalled()

          vi.spyOn(fixtureReleaseSource, 'listReleases').mockResolvedValue([])

          const unpublished = await deploy(
            'infradev',
            { release: 'v0.15.0' },
            key
          )

          expect(unpublished.statusCode).toBe(202)
          expect(unpublished.result.operation.id).toBe(
            first.result.operation.id
          )
          expect(await audits()).toEqual([
            expect.objectContaining({ outcome: 'success' })
          ])
        }
      )

      test(
        'refuses the key for another release before GitHub is read',
        async () => {
          const key = { 'idempotency-key': randomUUID() }

          await deploy('infradev', { release: 'v0.15.0' }, key)
          vi.spyOn(fixtureReleaseSource, 'listReleases').mockRejectedValue(
            new Error('GitHub is down')
          )

          const { statusCode, result } = await deploy(
            'infradev',
            { release: 'v0.16.0' },
            key
          )

          expect(statusCode).toBe(409)
          expect(result.code).toBe('idempotency-key-reused')
          expect(fixtureReleaseSource.listReleases).not.toHaveBeenCalled()
        }
      )

      test(
        'is 403 with access.denied, not 400, for a person who is not a ' +
          'Platform Admin and sends a malformed header, environment or body, ' +
          'and writes no deployment audit',
        async () => {
          const badKey = await deploy(
            'infradev',
            { release: 'v0.15.0' },
            { ...asPerson(), 'idempotency-key': 'abc' }
          )
          const badEnvironment = await deploy(
            'Not_A_Name',
            { release: 'v0.15.0' },
            asPerson()
          )
          const badBody = await deploy(
            'infradev',
            { nonsense: true },
            asPerson()
          )

          expect(
            [badKey, badEnvironment, badBody].map(
              ({ statusCode }) => statusCode
            )
          ).toEqual([403, 403, 403])
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([])
          expect(
            (await audits({ action: 'access.denied' })).map(
              ({ resource, resourceId }) => [resource, resourceId]
            )
          ).toEqual([
            ['platform-pin', 'infradev'],
            ['platform-pin', 'platform'],
            ['platform-pin', 'infradev']
          ])
        }
      )

      describe('a body that does not parse (F12)', () => {
        const json = { 'content-type': 'application/json' }

        test.each([
          ['is not JSON', '{', json],
          [
            'has a content type the route does not take',
            'release=v0.15.0',
            { 'content-type': 'application/x-www-form-urlencoded-x' }
          ]
        ])(
          'is 403 with access.denied, not 400 or 415, for a person who is ' +
            'not a Platform Admin and sends a body that %s, and writes no ' +
            'deployment audit',
          async (_name, payload, headers) => {
            const { statusCode, result } = await deploy('infradev', payload, {
              ...asPerson(),
              ...headers
            })

            expect(statusCode).toBe(403)
            expect(result.code).toBe('platform-admin-required')
            expect(await portalPins()).toEqual([])
            expect(await audits()).toEqual([])
            expect(await audits({ action: 'access.denied' })).toEqual([
              expect.objectContaining({
                resource: 'platform-pin',
                resourceId: 'infradev',
                code: 'platform-admin-required'
              })
            ])
          }
        )

        test(
          'is 400 invalid-request for a Platform Admin, audited once as a ' +
            'refused deployment, and writes nothing',
          async () => {
            const { statusCode, result } = await deploy('infradev', '{', json)

            expect(statusCode).toBe(400)
            expect(result.code).toBe('invalid-request')
            expect(await portalPins()).toEqual([])
            expect(await audits()).toEqual([
              expect.objectContaining({
                outcome: 'failure',
                code: 'invalid-request',
                resourceId: 'infradev',
                environment: 'infradev'
              })
            ])
            expect(await audits({ action: 'access.denied' })).toEqual([])
          }
        )

        test(
          'names no environment in the audit of a refusal when the path is ' +
            'not one',
          async () => {
            const denied = await deploy('Not_A_Name', '{', {
              ...asPerson(),
              ...json
            })

            expect(denied.statusCode).toBe(403)
            expect(
              (await audits({ action: 'access.denied' })).map(
                ({ resourceId }) => resourceId
              )
            ).toEqual(['platform'])
          }
        )
      })

      test.each([
        ['no Idempotency-Key', 'infradev', { 'idempotency-key': undefined }],
        [
          'an Idempotency-Key that is not a UUID',
          'infradev',
          { 'idempotency-key': 'abc' }
        ]
      ])(
        'audits %s as a refused deployment, invalid-request, naming the ' +
          'environment',
        async (_name, environment, headers) => {
          const { statusCode } = await server.inject({
            method: 'POST',
            url: `/v1/admin/platform/environments/${environment}/deployments`,
            headers: { ...asAdmin(), ...headers },
            payload: { release: 'v0.15.0' }
          })

          expect(statusCode).toBe(400)
          expect(await audits()).toEqual([
            expect.objectContaining({
              outcome: 'failure',
              code: 'invalid-request',
              resourceId: 'infradev',
              environment: 'infradev'
            })
          ])
        }
      )

      test(
        'audits an environment that is not a name as a refused deployment ' +
          'without ever writing the text it sent',
        async () => {
          const { statusCode } = await deploy('Not_A_Name', {
            release: 'v0.15.0'
          })
          const [event] = await audits()

          expect(statusCode).toBe(400)
          expect(event).toMatchObject({
            outcome: 'failure',
            code: 'invalid-request',
            resourceId: 'platform'
          })
          expect(event).not.toHaveProperty('environment')
          expect(JSON.stringify(event)).not.toContain('Not_A_Name')
        }
      )

      test(
        'refuses a person who is not a Platform Admin with 403 and audits ' +
          'access.denied, writing nothing; the app-only token is 401',
        async () => {
          const person = await deploy(
            'infradev',
            { release: 'v0.15.0' },
            asPerson()
          )
          const app = await deploy(
            'infradev',
            { release: 'v0.15.0' },
            appAuth()
          )

          expect(person.statusCode).toBe(403)
          expect(person.result.code).toBe('platform-admin-required')
          expect(app.statusCode).toBe(401)
          expect(await portalPins()).toEqual([])
          expect(await audits()).toEqual([])
          expect(await audits({ action: 'access.denied' })).toEqual([
            expect.objectContaining({
              resource: 'platform-pin',
              resourceId: 'infradev',
              code: 'platform-admin-required'
            })
          ])
        }
      )
    }
  )

  describe('GET /v1/admin/operations/{operationId}', () => {
    const run =
      'https://github.com/DEFRA/ai-platform-deployments/actions/runs/7'

    function seed (overrides = {}) {
      const { extra, ...rest } = overrides

      return seedPortalPin('infradev', {
        ...rest,
        extra: { gitops: { applyRunUrl: run }, ...extra }
      })
    }

    test(
      'answers an open deployment: the five steps, the pin it chose, who ' +
        'asked, no failure and nothing to retry',
      async () => {
        await seedUser()

        const operation = await seed({
          slot: 'active',
          requestedByUserId: USER_ID,
          pin: {
            release: 'v0.13.0',
            previousRelease: 'v0.14.0',
            order: 'rollback',
            reason: 'Back out the plan change'
          }
        })

        const { statusCode, result } = await get(
          `/v1/admin/operations/${operation._id}`
        )

        expect(statusCode).toBe(200)
        expect(result.operation).toMatchObject({
          id: operation._id,
          type: 'pin.write',
          environment: 'infradev',
          state: 'deploying',
          failure: null,
          runUrl: run,
          retryable: false,
          requestedByName: 'Jo Bloggs',
          finishedAt: null,
          platform: {
            release: 'v0.13.0',
            previousRelease: 'v0.14.0',
            order: 'rollback',
            reason: 'Back out the plan change'
          }
        })
        expect(result.operation.steps.map(({ key }) => key)).toEqual([
          'received',
          'checks',
          'deploying',
          'deployed',
          'ready'
        ])
        expect(JSON.stringify(result)).not.toMatch(/@|email|entra:/i)
        expect(result.operation.platform).not.toHaveProperty('applied')
        expect(result.operation.platform).not.toHaveProperty('replaced')
      }
    )

    test(
      'sends applied null and replaced false for a deployment whose pin ' +
        'could not be read',
      async () => {
        const operation = await seed({
          state: 'deployed',
          extra: { applied: null }
        })

        const { result } = await get(`/v1/admin/operations/${operation._id}`)

        expect(result.operation.platform).toMatchObject({
          applied: null,
          replaced: false
        })
      }
    )

    test(
      'says a deployment was replaced, naming the release the apply put ' +
        'in the pin',
      async () => {
        const operation = await seed({
          state: 'deployed',
          pin: {
            release: 'v0.15.0',
            previousRelease: 'v0.14.0',
            order: 'in-order',
            reason: null
          },
          extra: {
            applied: {
              release: 'v0.16.0',
              settings: null,
              operationId: 'external-1'
            }
          }
        })

        const { statusCode, result } = await get(
          `/v1/admin/operations/${operation._id}`
        )

        expect(statusCode).toBe(200)
        expect(result.operation.platform).toMatchObject({
          release: 'v0.15.0',
          applied: { release: 'v0.16.0', settings: null, settingsSha: null },
          replaced: true
        })
        expect(JSON.stringify(result.operation.platform.applied)).not.toMatch(
          /operationId|external-1/
        )
      }
    )

    test(
      'says a deployment was replaced when the apply put other settings ' +
        'or another commit in the pin under the release chosen',
      async () => {
        const chosen = {
          release: 'v0.15.0',
          previousRelease: 'v0.14.0',
          settings: CHOSEN,
          settingsSha: settingsSha(CHOSEN),
          previousSettings: null,
          order: 'in-order',
          reason: null
        }
        const sameRelease = { release: 'v0.15.0', operationId: 'external-2' }
        const otherTag = await seed({
          state: 'deployed',
          pin: chosen,
          extra: {
            applied: {
              ...sameRelease,
              settings: OLDER,
              settingsSha: settingsSha(OLDER)
            }
          }
        })
        const otherCommit = await seed({
          state: 'deployed',
          pin: chosen,
          extra: {
            applied: {
              ...sameRelease,
              settings: CHOSEN,
              settingsSha: 'f'.repeat(40)
            }
          }
        })
        const same = await seed({
          state: 'deployed',
          pin: chosen,
          extra: {
            applied: {
              ...sameRelease,
              settings: CHOSEN,
              settingsSha: settingsSha(CHOSEN)
            }
          }
        })
        const platformOf = async ({ _id }) =>
          (await get(`/v1/admin/operations/${_id}`)).result.operation.platform

        expect(await platformOf(otherTag)).toMatchObject({
          applied: { settings: OLDER, settingsSha: settingsSha(OLDER) },
          replaced: true
        })
        expect(await platformOf(otherCommit)).toMatchObject({
          applied: { settings: CHOSEN, settingsSha: 'f'.repeat(40) },
          replaced: true
        })
        expect(await platformOf(same)).toMatchObject({
          settingsSha: settingsSha(CHOSEN),
          replaced: false
        })
      }
    )

    test(
      'answers a failed apply as retryable with its failure, run and ' +
        'reference',
      async () => {
        const operation = await seed({
          state: 'deploy-failed',
          extra: {
            error: {
              code: 'operation-deploy-failed',
              message: 'apply failed',
              retryable: false
            }
          }
        })

        const { result } = await get(`/v1/admin/operations/${operation._id}`)

        expect(result.operation).toMatchObject({
          state: 'deploy-failed',
          retryable: true,
          failure: {
            step: 'deploying',
            code: 'deploy-failed',
            reason: 'The deployment failed',
            runUrl: run,
            reference: expect.stringMatching(/^AIP-/)
          },
          finishedAt: expect.any(String)
        })
      }
    )

    test(
      'answers a refusal because the pin moved as stale-revision, and a ' +
        'refused check as checks-failed, neither retryable',
      async () => {
        const stale = await seed({
          state: 'checks-failed',
          extra: {
            error: {
              code: 'operation-checks-failed',
              message: 'The pin moved',
              retryable: false,
              refusal: 'stale-revision'
            }
          }
        })
        const refused = await seedPortalPin('qa', {
          state: 'checks-failed',
          extra: {
            error: {
              code: 'operation-checks-failed',
              message: 'The plan would remove resources',
              retryable: false,
              refusal: 'plan-refused'
            }
          }
        })

        const first = await get(`/v1/admin/operations/${stale._id}`)
        const second = await get(`/v1/admin/operations/${refused._id}`)

        expect(first.result.operation).toMatchObject({
          retryable: false,
          failure: {
            step: 'checks',
            code: 'stale-revision',
            reason: 'The pin moved'
          }
        })
        expect(second.result.operation).toMatchObject({
          retryable: false,
          failure: {
            step: 'checks',
            code: 'checks-failed',
            reason: 'The plan would remove resources'
          }
        })
      }
    )

    test('answers a timed-out deployment as retryable', async () => {
      const operation = await seed({
        state: 'timed-out',
        extra: {
          leftState: 'deploying',
          error: {
            code: 'operation-timed-out',
            message: 'Resubmission ran out',
            retryable: false
          }
        }
      })

      const { result } = await get(`/v1/admin/operations/${operation._id}`)

      expect(result.operation).toMatchObject({
        retryable: true,
        failure: { code: 'timed-out' }
      })
    })

    test('answers a finished deployment with its end time', async () => {
      const operation = await seed({
        state: 'active',
        history: [
          { state: 'requested', at: '2026-11-22T09:00:00.000Z' },
          { state: 'active', at: '2026-11-22T09:20:00.000Z' }
        ]
      })

      const { result } = await get(`/v1/admin/operations/${operation._id}`)

      expect(result.operation).toMatchObject({
        state: 'active',
        failure: null,
        retryable: false,
        finishedAt: '2026-11-22T09:20:00.000Z'
      })
      expect(result.operation.steps.map(({ status }) => status)).toEqual([
        'done',
        'done',
        'done',
        'done',
        'done'
      ])
    })

    test("answers a team's change with no platform", async () => {
      const operation = buildOperation({
        type: 'team-file.write',
        state: 'requested',
        teamId: 'team-routes-1',
        environment: 'infradev',
        target: {
          repository: 'DEFRA/ai-platform-tenants',
          team: 'alpha',
          path: 'environments/infradev/alpha.json'
        },
        items: [],
        idempotencyKeys: [randomUUID()],
        requestedBy: 'entra:1',
        slot: 'active'
      })

      await operations().insertOne(operation)

      const { statusCode, result } = await get(
        `/v1/admin/operations/${operation._id}`
      )

      expect(statusCode).toBe(200)
      expect(result.operation).toMatchObject({
        type: 'team-file.write',
        platform: null
      })
    })

    test(
      'is 404 operation-not-found for an id nothing has, and for an ' +
        'operation the portal did not start',
      async () => {
        await operations().insertOne({
          _id: 'external-1',
          type: 'external.autoPin',
          environment: 'infradev',
          state: 'deployed'
        })

        const missing = await get('/v1/admin/operations/no-such-operation')
        const external = await get('/v1/admin/operations/external-1')

        expect(missing.statusCode).toBe(404)
        expect(missing.result.code).toBe('operation-not-found')
        expect(external.statusCode).toBe(404)
      }
    )

    test(
      'is 403 with access.denied, not 400, for a person who is not a ' +
        'Platform Admin and sends an id longer than a valid one, audited ' +
        'with the id cut to the length a valid one has',
      async () => {
        const long = 'x'.repeat(300)
        const { statusCode, result } = await get(
          `/v1/admin/operations/${long}`,
          asPerson()
        )
        const admin = await get(`/v1/admin/operations/${long}`)
        const [denied] = await audits({ action: 'access.denied' })

        expect(statusCode).toBe(403)
        expect(result.code).toBe('platform-admin-required')
        expect(denied).toMatchObject({
          resource: 'operation',
          resourceId: 'x'.repeat(100)
        })
        expect(admin.statusCode).toBe(400)
      }
    )

    test(
      'refuses a person who is not a Platform Admin with 403 and audits ' +
        'access.denied; the app-only token is 401',
      async () => {
        const operation = await seed()
        const person = await get(
          `/v1/admin/operations/${operation._id}`,
          asPerson()
        )
        const app = await get(
          `/v1/admin/operations/${operation._id}`,
          appAuth()
        )

        expect(person.statusCode).toBe(403)
        expect(person.result.code).toBe('platform-admin-required')
        expect(app.statusCode).toBe(401)
        expect(await audits({ action: 'access.denied' })).toEqual([
          expect.objectContaining({
            resource: 'operation',
            resourceId: operation._id,
            code: 'platform-admin-required'
          })
        ])
      }
    )
  })
})
