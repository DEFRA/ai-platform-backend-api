import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { isPolicyRefusal } from '../../../src/operations/operations-support.js'

// The team file schema as ai-platform-infra publishes it, copied under
// fixtures: a document the builder produces must validate against it, with
// only `updatedBy` added by the caller.
const TEAM_SCHEMA = JSON.parse(
  readFileSync(
    new URL(
      '../../../src/common/fixtures/gitops/ai-platform-infra/schemas/team.schema.json',
      import.meta.url
    ),
    'utf8'
  )
)
const validateTeamFile = addFormats(new Ajv2020({ allErrors: true })).compile(
  TEAM_SCHEMA
)
const PRINCIPAL = 'entra:00000000-0000-0000-0000-000000000001'

function schemaProblems (document) {
  validateTeamFile({ ...document, updatedBy: PRINCIPAL })

  return (validateTeamFile.errors ?? []).map(
    (error) => `${error.instancePath} ${error.message}`
  )
}

const TEAM_MODEL = {
  slug: 'gpt-5-nano-desired',
  tiers: ['research', 'team'],
  environments: ['sandbox', 'infradev', 'qa', 'preprod'],
  eligible: true,
  skus: [
    { name: 'Standard', capacity: 250, tiers: ['research'] },
    { name: 'DataZoneStandard', tiers: ['team'], regions: ['uksouth'] }
  ],
  capacityPolicy: {
    min: 1,
    max: 50,
    default: 5,
    environments: { infradev: { min: 1, max: 5, default: 2, quota: 10 } }
  },
  limitsDefault: { requestsPerMinute: 90, tokensPerDay: 100000 }
}

describe('building the team desired state', () => {
  let server
  let db
  let createTeamDesiredStateBuilder
  let invalidateModelsCache

  beforeAll(async () => {
    // Dynamic import needed due to config being updated by vitest-mongodb
    const { createServer } = await import('../../../src/server.js')

    server = await createServer()
    await server.initialize()
    db = server.db
    ;({ createTeamDesiredStateBuilder } =
      await import('../../../src/services/team-desired-state.js'))
    ;({ invalidateModelsCache } =
      await import('../../../src/services/models-service.js'))

    await db.collection('models').insertOne({ ...TEAM_MODEL })
    invalidateModelsCache()
  })

  afterAll(async () => {
    await server.stop({ timeout: 0 })
  })

  function reader (document = null) {
    return {
      getCurrentDocument: vi.fn(async () => ({ document }))
    }
  }

  // The builder takes the operation's items; most tests name one model and
  // its change, so this wraps it for them.
  function forOneModel (builder) {
    return (database, { modelSlug, change = 'add', ...params }) =>
      builder(database, { ...params, items: [{ modelSlug, change }] })
  }

  function build (current) {
    const registry = { reader: reader(current) }
    const builder = forOneModel(createTeamDesiredStateBuilder({ registry }))

    return { builder, registry }
  }

  async function team (fields = {}) {
    const { insertedId } = await db.collection('teams').insertOne({
      name: 'Desired State Team',
      normalisedName: `desired-state-${randomUUID()}`,
      slug: `desired-${randomUUID().slice(0, 8)}`,
      serviceCode: 'ABC',
      createdBy: 'user-1',
      createdAt: new Date().toISOString(),
      ...fields
    })
    const stored = await db.collection('teams').findOne({ _id: insertedId })

    return { teamId: insertedId.toString(), slug: stored.slug }
  }

  async function buildFor (current, { teamFields, params } = {}) {
    const { teamId, slug } = await team(teamFields)
    const { builder, registry } = build(current)
    const result = await builder(db, {
      teamId,
      environment: 'infradev',
      modelSlug: TEAM_MODEL.slug,
      operationId: '651f2c0f5c1b4a0012ab34cd',
      requestedBy: 'user-1',
      ...params
    })

    return { result, slug, registry }
  }

  test('builds revision 1 for a team with no file on main', async () => {
    const { result, slug, registry } = await buildFor(null)

    expect(registry.reader.getCurrentDocument).toHaveBeenCalledWith({
      path: `environments/infradev/${slug}.json`
    })
    expect(result.expectedRevision).toBe(0)
    expect(result.document).toEqual({
      schemaVersion: 1,
      revision: 1,
      environment: 'infradev',
      status: 'active',
      team: { slug, serviceCode: 'ABC' },
      deployments: [
        {
          slug: TEAM_MODEL.slug,
          sku: 'DataZoneStandard',
          capacity: 2,
          status: 'active'
        }
      ],
      gateway: {
        credentialType: 'oauth',
        allowedDeployments: [TEAM_MODEL.slug],
        limits: { tokensPerMinute: 1000, requestsPerMinute: 90 }
      },
      oauth: { federations: [], externalClients: [], secretsAllowed: true },
      operationId: '651f2c0f5c1b4a0012ab34cd',
      updatedAt: expect.any(String)
    })
  })

  test(
    'leaves updatedBy to the caller, ' +
      'which sets the requester ' +
      'principal',
    async () => {
      const { result } = await buildFor(null)

      expect(result.document).not.toHaveProperty('updatedBy')
    }
  )

  test(
    'builds a document the infra team ' +
      'schema accepts, with updatedBy ' +
      'added',
    async () => {
      const { result } = await buildFor(null)

      expect(schemaProblems(result.document)).toEqual([])
      expect(
        schemaProblems({ ...result.document, status: 'gone' })
      ).not.toEqual([])
    }
  )

  test(
    'adds the model to the file on main, keeping its federations and ' +
      'agreed limits',
    async () => {
      const current = {
        $schema: '../../../../schemas/team.schema.json',
        schemaVersion: 1,
        revision: 4,
        environment: 'infradev',
        status: 'active',
        team: { slug: 'ignored', serviceCode: 'ZZZ' },
        deployments: [
          {
            slug: 'gpt-4-1-nano',
            sku: 'DataZoneStandard',
            capacity: 1,
            status: 'active'
          }
        ],
        gateway: {
          credentialType: 'oauth',
          allowedDeployments: ['gpt-4-1-nano'],
          limits: { tokensPerMinute: 25000, requestsPerMinute: 120 }
        },
        oauth: {
          federations: [{ name: 'beta-api', host: 'cdp', service: 'beta-api' }],
          externalClients: [],
          secretsAllowed: true
        },
        operationId: 'earlier-operation-id',
        updatedBy: 'entra:00000000-0000-0000-0000-000000000001',
        updatedAt: '2026-10-13T00:00:00.000Z'
      }

      const { result, slug } = await buildFor(current)

      expect(result.expectedRevision).toBe(4)
      expect(result.document.revision).toBe(5)
      expect(result.document.$schema).toBe(current.$schema)
      expect(result.document.team).toEqual({ slug, serviceCode: 'ABC' })
      expect(result.document.deployments).toEqual([
        current.deployments[0],
        {
          slug: TEAM_MODEL.slug,
          sku: 'DataZoneStandard',
          capacity: 2,
          status: 'active'
        }
      ])
      expect(result.document.gateway.allowedDeployments).toEqual([
        'gpt-4-1-nano',
        TEAM_MODEL.slug
      ])
      expect(result.document.gateway.limits).toEqual(current.gateway.limits)
      expect(result.document.oauth).toEqual(current.oauth)
    }
  )

  test('does not repeat a model the team already holds', async () => {
    const { teamId, slug } = await team()
    const { builder } = build({
      schemaVersion: 1,
      revision: 2,
      environment: 'infradev',
      status: 'active',
      team: { slug, serviceCode: 'ABC' },
      deployments: [
        {
          slug: TEAM_MODEL.slug,
          sku: 'DataZoneStandard',
          capacity: 9,
          status: 'active'
        }
      ],
      gateway: {
        credentialType: 'oauth',
        allowedDeployments: [TEAM_MODEL.slug],
        limits: { tokensPerMinute: 1000, requestsPerMinute: 60 }
      },
      oauth: { federations: [], externalClients: [], secretsAllowed: true }
    })

    const { document } = await builder(db, {
      teamId,
      environment: 'infradev',
      modelSlug: TEAM_MODEL.slug,
      operationId: '651f2c0f5c1b4a0012ab34ce',
      requestedBy: 'user-1'
    })

    expect(document.deployments).toEqual([
      {
        slug: TEAM_MODEL.slug,
        sku: 'DataZoneStandard',
        capacity: 9,
        status: 'active'
      }
    ])
    expect(document.gateway.allowedDeployments).toEqual([TEAM_MODEL.slug])
  })

  test(
    'falls back to the catalogue default capacity outside a named ' +
      'environment',
    async () => {
      const { result } = await buildFor(null, {
        params: { environment: 'sandbox' }
      })

      expect(result.document.deployments[0].capacity).toBe(5)
    }
  )

  describe('limits in a new environment', () => {
    let config
    let configuredEnvironments

    beforeAll(async () => {
      ;({ config } = await import('../../../src/config.js'))
      configuredEnvironments = config.get('teamDeployment.environments')
    })

    beforeEach(() => {
      config.set('teamDeployment.environments', ['infradev', 'qa', 'preprod'])
    })

    afterEach(() => {
      config.set('teamDeployment.environments', configuredEnvironments)
    })

    function fileWithLimits (limits) {
      return {
        schemaVersion: 1,
        revision: 3,
        gateway: { credentialType: 'oauth', allowedDeployments: [], limits }
      }
    }

    // The files `main` holds for a team, by environment.
    async function buildIn (environment, filesByEnvironment) {
      const { teamId, slug } = await team()
      const getCurrentDocument = vi.fn(async ({ path }) => {
        const [, env] = path.match(/^environments\/([^/]+)\//)

        return { document: filesByEnvironment[env] ?? null }
      })
      const builder = forOneModel(
        createTeamDesiredStateBuilder({
          registry: { reader: { getCurrentDocument } }
        })
      )
      const { document } = await builder(db, {
        teamId,
        environment,
        modelSlug: TEAM_MODEL.slug,
        operationId: '651f2c0f5c1b4a0012ab34cf'
      })

      return { document, slug, getCurrentDocument }
    }

    test("copies the limits of the team's first environment", async () => {
      const { document, slug, getCurrentDocument } = await buildIn('qa', {
        infradev: fileWithLimits({
          requestsPerMinute: 77,
          tokensPerMinute: 4000
        })
      })

      expect(document.revision).toBe(1)
      expect(document.gateway.limits).toEqual({
        requestsPerMinute: 77,
        tokensPerMinute: 4000
      })
      expect(getCurrentDocument).toHaveBeenCalledWith({
        path: `environments/infradev/${slug}.json`
      })
    })

    test(
      'takes the first environment in order that has a file, not the one ' +
        'being set up',
      async () => {
        const { document } = await buildIn('infradev', {
          preprod: fileWithLimits({
            requestsPerMinute: 11,
            tokensPerMinute: 2200
          }),
          qa: fileWithLimits({ requestsPerMinute: 33, tokensPerMinute: 3300 })
        })

        expect(document.gateway.limits).toEqual({
          requestsPerMinute: 33,
          tokensPerMinute: 3300
        })
      }
    )

    test(
      'keeps its own limits in an ' +
        'environment that already has a ' +
        'file',
      async () => {
        const { document } = await buildIn('qa', {
          infradev: fileWithLimits({
            requestsPerMinute: 77,
            tokensPerMinute: 4000
          }),
          qa: fileWithLimits({ requestsPerMinute: 5, tokensPerMinute: 500 })
        })

        expect(document.revision).toBe(4)
        expect(document.gateway.limits).toEqual({
          requestsPerMinute: 5,
          tokensPerMinute: 500
        })
      }
    )

    test(
      'starts from the defaults when ' +
        'the team has no file anywhere ' +
        'else',
      async () => {
        const { document, getCurrentDocument } = await buildIn('qa', {})

        expect(document.gateway.limits).toEqual({
          requestsPerMinute: 90,
          tokensPerMinute: 1000
        })
        expect(getCurrentDocument).toHaveBeenCalledTimes(3)
      }
    )

    test('skips another environment whose file states no limits', async () => {
      const { document } = await buildIn('preprod', {
        infradev: { schemaVersion: 1, revision: 1, gateway: {} },
        qa: fileWithLimits({ requestsPerMinute: 33, tokensPerMinute: 3300 })
      })

      expect(document.gateway.limits).toEqual({
        requestsPerMinute: 33,
        tokensPerMinute: 3300
      })
    })
  })

  describe('a removal', () => {
    const current = {
      schemaVersion: 1,
      revision: 6,
      environment: 'infradev',
      status: 'active',
      team: { slug: 'ignored', serviceCode: 'ZZZ' },
      deployments: [
        {
          slug: 'gpt-4-1-nano',
          sku: 'DataZoneStandard',
          capacity: 1,
          status: 'active'
        },
        {
          slug: TEAM_MODEL.slug,
          sku: 'DataZoneStandard',
          capacity: 2,
          status: 'active'
        }
      ],
      gateway: {
        credentialType: 'oauth',
        allowedDeployments: ['gpt-4-1-nano', TEAM_MODEL.slug],
        limits: { tokensPerMinute: 25000, requestsPerMinute: 120 }
      },
      oauth: {
        federations: [{ name: 'beta-api', host: 'cdp', service: 'beta-api' }],
        externalClients: [],
        secretsAllowed: true
      },
      operationId: 'earlier-operation-id',
      updatedBy: PRINCIPAL,
      updatedAt: '2026-10-13T00:00:00.000Z'
    }

    test(
      'writes the file without the model and its grant, keeping ' +
        'everything else',
      async () => {
        const { result, slug } = await buildFor(current, {
          params: { change: 'remove' }
        })

        expect(result.expectedRevision).toBe(6)
        expect(result.document.revision).toBe(7)
        expect(result.document.team).toEqual({ slug, serviceCode: 'ABC' })
        expect(result.document.deployments).toEqual([current.deployments[0]])
        expect(result.document.gateway).toEqual({
          credentialType: 'oauth',
          allowedDeployments: ['gpt-4-1-nano'],
          limits: current.gateway.limits
        })
        expect(result.document.oauth).toEqual(current.oauth)
        expect(schemaProblems(result.document)).toEqual([])
      }
    )

    test(
      'removes the last model, ' + 'leaving the team active with ' + 'none',
      async () => {
        const { result } = await buildFor(
          {
            ...current,
            deployments: [current.deployments[1]],
            gateway: {
              ...current.gateway,
              allowedDeployments: [TEAM_MODEL.slug]
            }
          },
          { params: { change: 'remove' } }
        )

        expect(result.document.status).toBe('active')
        expect(result.document.deployments).toEqual([])
        expect(result.document.gateway.allowedDeployments).toEqual([])
        expect(schemaProblems(result.document)).toEqual([])
      }
    )

    test(
      'needs no eligible model, so a ' +
        'retired model can still be ' +
        'removed',
      async () => {
        const { result } = await buildFor(current, {
          params: { change: 'remove', modelSlug: 'gpt-4-1-nano' }
        })

        expect(result.document.deployments.map((d) => d.slug)).toEqual([
          TEAM_MODEL.slug
        ])
        expect(result.document.gateway.allowedDeployments).toEqual([
          TEAM_MODEL.slug
        ])
      }
    )

    test(
      'is the file unchanged, at the next revision, when the model is ' +
        'already absent',
      async () => {
        const { result } = await buildFor(current, {
          params: { change: 'remove', modelSlug: 'never-held' }
        })

        expect(result.document.revision).toBe(7)
        expect(result.document.deployments).toEqual(current.deployments)
        expect(result.document.gateway.allowedDeployments).toEqual(
          current.gateway.allowedDeployments
        )
      }
    )
  })

  test(
    'refuses a team whose service ' + 'code is not three characters',
    async () => {
      await expect(
        buildFor(null, { teamFields: { serviceCode: 'ai-platform' } })
      ).rejects.toMatchObject({
        output: { statusCode: 409 },
        data: { code: 'service-code-required' }
      })
    }
  )

  test('refuses a model with no team tier SKU', async () => {
    await db
      .collection('models')
      .insertOne({ slug: 'research-only-desired', tiers: ['research'] })
    invalidateModelsCache()

    await expect(
      buildFor(null, { params: { modelSlug: 'research-only-desired' } })
    ).rejects.toMatchObject({
      output: { statusCode: 400 },
      data: { code: 'model-not-eligible' }
    })
  })

  test(
    'refuses a model whose only team ' +
      'SKU is outside the allowed ' +
      'regions',
    async () => {
      await db.collection('models').insertOne({
        ...TEAM_MODEL,
        slug: 'east-us-only-desired',
        skus: [
          {
            name: 'DataZoneStandard',
            tiers: ['team'],
            regions: ['eastus']
          }
        ]
      })
      invalidateModelsCache()

      await expect(
        buildFor(null, { params: { modelSlug: 'east-us-only-desired' } })
      ).rejects.toMatchObject({
        output: { statusCode: 400 },
        data: { code: 'model-not-eligible' }
      })
    }
  )

  test('refuses a model whose only team SKU is Global', async () => {
    await db.collection('models').insertOne({
      ...TEAM_MODEL,
      slug: 'global-only-desired',
      skus: [{ name: 'GlobalStandard', tiers: ['team'], regions: ['uksouth'] }]
    })
    invalidateModelsCache()

    await expect(
      buildFor(null, { params: { modelSlug: 'global-only-desired' } })
    ).rejects.toMatchObject({
      output: { statusCode: 400 },
      data: { code: 'model-not-eligible' }
    })
  })

  test('builds for a model whose team SKU is in Sweden Central', async () => {
    await db.collection('models').insertOne({
      ...TEAM_MODEL,
      slug: 'sweden-only-desired',
      skus: [
        {
          name: 'DataZoneStandard',
          tiers: ['team'],
          regions: ['swedencentral']
        }
      ]
    })
    invalidateModelsCache()

    const { result } = await buildFor(null, {
      params: { modelSlug: 'sweden-only-desired' }
    })

    expect(result.document.deployments).toEqual([
      expect.objectContaining({
        slug: 'sweden-only-desired',
        sku: 'DataZoneStandard'
      })
    ])
  })

  test(
    'refuses a model its catalogue ' + 'does not list for the ' + 'environment',
    async () => {
      await expect(
        buildFor(null, { params: { environment: 'prod' } })
      ).rejects.toMatchObject({
        output: { statusCode: 400 },
        data: { code: 'model-not-eligible' }
      })
    }
  )

  test(
    'takes the allowed team SKU when the model also has Global and ' +
      'out-of-region ones',
    async () => {
      await db.collection('models').insertOne({
        ...TEAM_MODEL,
        slug: 'two-skus-desired',
        skus: [
          { name: 'GlobalStandard', tiers: ['team'], regions: ['uksouth'] },
          { name: 'Standard', tiers: ['team'], regions: ['eastus'] },
          { name: 'DataZoneStandard', tiers: ['team'], regions: ['uksouth'] }
        ]
      })
      invalidateModelsCache()

      const { result } = await buildFor(null, {
        params: { modelSlug: 'two-skus-desired' }
      })

      expect(result.document.deployments).toEqual([
        expect.objectContaining({
          slug: 'two-skus-desired',
          sku: 'DataZoneStandard'
        })
      ])
    }
  )

  test('builds nothing for a team id that is not a team', async () => {
    const { builder } = build(null)

    const result = await builder(db, {
      teamId: 'not-an-object-id',
      environment: 'infradev',
      modelSlug: TEAM_MODEL.slug,
      operationId: '651f2c0f5c1b4a0012ab34cf',
      requestedBy: 'user-1'
    })

    expect(result).toBeNull()
  })

  describe('an operation with several items', () => {
    const SECOND = 'second-desired'
    const THIRD = 'third-desired'

    beforeAll(async () => {
      await db
        .collection('models')
        .insertMany([SECOND, THIRD].map((slug) => ({ ...TEAM_MODEL, slug })))
      invalidateModelsCache()
    })

    async function buildItems (current, items) {
      const { teamId, slug } = await team()
      const builder = createTeamDesiredStateBuilder({
        registry: { reader: reader(current) }
      })
      const result = await builder(db, {
        teamId,
        environment: 'infradev',
        items,
        operationId: '651f2c0f5c1b4a0012ab34d0'
      })

      return { result, slug }
    }

    test(
      'writes the whole file once, with ' +
        'every model added, as one revision',
      async () => {
        const { result } = await buildItems(null, [
          { modelSlug: TEAM_MODEL.slug, change: 'add' },
          { modelSlug: SECOND, change: 'add' },
          { modelSlug: THIRD, change: 'add' }
        ])

        expect(result.expectedRevision).toBe(0)
        expect(result.document.revision).toBe(1)
        expect(result.document.deployments.map(({ slug }) => slug)).toEqual([
          TEAM_MODEL.slug,
          SECOND,
          THIRD
        ])
        expect(result.document.gateway.allowedDeployments).toEqual([
          TEAM_MODEL.slug,
          SECOND,
          THIRD
        ])
        expect(schemaProblems(result.document)).toEqual([])
      }
    )

    test(
      'applies each change in turn, so an add and a remove of other ' +
        'models share one file',
      async () => {
        const held = (slug) => ({
          slug,
          sku: 'DataZoneStandard',
          capacity: 1,
          status: 'active'
        })
        const { result } = await buildItems(
          {
            schemaVersion: 1,
            revision: 3,
            environment: 'infradev',
            status: 'active',
            deployments: [held(TEAM_MODEL.slug), held(SECOND)],
            gateway: {
              credentialType: 'oauth',
              allowedDeployments: [TEAM_MODEL.slug, SECOND],
              limits: { tokensPerMinute: 1000, requestsPerMinute: 60 }
            },
            oauth: {
              federations: [],
              externalClients: [],
              secretsAllowed: true
            }
          },
          [
            { modelSlug: SECOND, change: 'remove' },
            { modelSlug: THIRD, change: 'add' }
          ]
        )

        expect(result.expectedRevision).toBe(3)
        expect(result.document.revision).toBe(4)
        expect(result.document.deployments.map(({ slug }) => slug)).toEqual([
          TEAM_MODEL.slug,
          THIRD
        ])
        expect(result.document.gateway.allowedDeployments).toEqual([
          TEAM_MODEL.slug,
          THIRD
        ])
      }
    )

    test(
      'refuses the whole operation ' + 'when one model cannot be ' + 'added',
      async () => {
        await expect(
          buildItems(null, [
            { modelSlug: TEAM_MODEL.slug, change: 'add' },
            { modelSlug: 'unknown-model-desired', change: 'add' }
          ])
        ).rejects.toMatchObject({ data: { code: 'model-not-eligible' } })
      }
    )
  })

  describe('a limits change', () => {
    const LIMITS = { tokensPerMinute: 4000, requestsPerMinute: 45 }
    const LIMITS_ITEM = { kind: 'limits', change: 'set', limits: LIMITS }
    const SECOND_MODEL = 'limits-second-desired'

    beforeAll(async () => {
      await db
        .collection('models')
        .insertOne({ ...TEAM_MODEL, slug: SECOND_MODEL })
      invalidateModelsCache()
    })

    // The held file with these models deployed.
    function fileHolding (slugs) {
      return {
        ...held,
        deployments: slugs.map((slug) => ({
          slug,
          sku: 'DataZoneStandard',
          capacity: 1,
          status: 'active'
        })),
        gateway: { ...held.gateway, allowedDeployments: slugs }
      }
    }
    const held = {
      schemaVersion: 1,
      revision: 5,
      environment: 'infradev',
      status: 'active',
      team: { slug: 'ignored', serviceCode: 'ZZZ' },
      deployments: [
        {
          slug: TEAM_MODEL.slug,
          sku: 'DataZoneStandard',
          capacity: 2,
          status: 'active'
        }
      ],
      gateway: {
        credentialType: 'oauth',
        allowedDeployments: [TEAM_MODEL.slug],
        limits: { tokensPerMinute: 1000, requestsPerMinute: 60 }
      },
      oauth: {
        federations: [{ name: 'beta-api', host: 'cdp', service: 'beta-api' }],
        externalClients: [],
        secretsAllowed: true
      },
      operationId: 'earlier-operation-id',
      updatedBy: PRINCIPAL,
      updatedAt: '2026-10-13T00:00:00.000Z'
    }

    async function buildLimits (current, items) {
      const { teamId } = await team()
      const builder = createTeamDesiredStateBuilder({
        registry: { reader: reader(current) }
      })

      return builder(db, {
        teamId,
        environment: 'infradev',
        items,
        operationId: '651f2c0f5c1b4a0012ab34d1'
      })
    }

    test(
      'sets only the limits, keeping ' +
        'the models, grants and OAuth ' +
        'block',
      async () => {
        const { document, expectedRevision } = await buildLimits(held, [
          LIMITS_ITEM
        ])

        expect(expectedRevision).toBe(5)
        expect(document.revision).toBe(6)
        expect(document.gateway).toEqual({
          credentialType: 'oauth',
          allowedDeployments: held.gateway.allowedDeployments,
          limits: LIMITS
        })
        expect(document.deployments).toEqual(held.deployments)
        expect(document.oauth).toEqual(held.oauth)
        expect(schemaProblems(document)).toEqual([])
      }
    )

    test(
      'takes the last limits change when a waiting operation holds more ' +
        'than one',
      async () => {
        const later = { tokensPerMinute: 2500, requestsPerMinute: 20 }
        const { document } = await buildLimits(held, [
          LIMITS_ITEM,
          { kind: 'limits', change: 'set', limits: later }
        ])

        expect(document.gateway.limits).toEqual(later)
      }
    )

    test(
      'shares one file with a model ' + 'change in the same operation',
      async () => {
        const { document } = await buildLimits(held, [
          { entryId: 'e1', modelSlug: 'gpt-4-1-nano-absent', change: 'remove' },
          LIMITS_ITEM
        ])

        expect(document.gateway.limits).toEqual(LIMITS)
        expect(document.deployments).toEqual(held.deployments)
      }
    )

    test(
      'refuses limits above the ceiling of the models the file will hold, ' +
        'when a removal ahead of them shrinks the set',
      async () => {
        const both = fileHolding([TEAM_MODEL.slug, SECOND_MODEL])
        const request = buildLimits(both, [
          { entryId: 'e2', modelSlug: SECOND_MODEL, change: 'remove' },
          {
            kind: 'limits',
            change: 'set',
            limits: { tokensPerMinute: 6000, requestsPerMinute: 40 }
          }
        ])

        // One model in Infradev allows 5 capacity units: 5,000 tokens a minute.
        await expect(request).rejects.toMatchObject({
          data: {
            code: 'limits-out-of-bounds',
            limitBounds: { tokensPerMinute: { min: 1, max: 5000 } }
          }
        })
        await expect(request).rejects.toSatisfy(isPolicyRefusal)
      }
    )

    test(
      'accepts the same limits while both models stay, and the ceiling of ' +
        'the remaining one after a removal',
      async () => {
        const both = fileHolding([TEAM_MODEL.slug, SECOND_MODEL])
        const wide = { tokensPerMinute: 6000, requestsPerMinute: 40 }
        const ceiling = { tokensPerMinute: 5000, requestsPerMinute: 90 }

        const kept = await buildLimits(both, [
          { kind: 'limits', change: 'set', limits: wide }
        ])
        const shrunk = await buildLimits(both, [
          { entryId: 'e2', modelSlug: SECOND_MODEL, change: 'remove' },
          { kind: 'limits', change: 'set', limits: ceiling }
        ])

        expect(kept.document.gateway.limits).toEqual(wide)
        expect(shrunk.document.gateway.limits).toEqual(ceiling)
      }
    )

    test(
      'refuses limits when the same ' + 'operation removes every model',
      async () => {
        await expect(
          buildLimits(held, [
            { entryId: 'e1', modelSlug: TEAM_MODEL.slug, change: 'remove' },
            LIMITS_ITEM
          ])
        ).rejects.toMatchObject({ data: { code: 'limits-out-of-bounds' } })
      }
    )

    describe('on a file that is pending removal', () => {
      const pending = {
        ...held,
        status: 'pending-removal',
        removeAfter: '2026-12-01'
      }

      test(
        'keeps the status and the ' +
          'removal date, changing only the ' +
          'limits',
        async () => {
          const { document } = await buildLimits(pending, [LIMITS_ITEM])

          expect(document.status).toBe('pending-removal')
          expect(document.removeAfter).toBe('2026-12-01')
          expect(document.gateway.limits).toEqual(LIMITS)
          expect(schemaProblems(document)).toEqual([])
        }
      )

      test(
        'is made active again, with no removal date, by a model change, ' +
          'as before',
        async () => {
          const { document } = await buildLimits(pending, [
            { modelSlug: TEAM_MODEL.slug, change: 'add' }
          ])

          expect(document.status).toBe('active')
          expect(document).not.toHaveProperty('removeAfter')
          expect(schemaProblems(document)).toEqual([])
        }
      )
    })

    test(
      'a second change built on the first keeps its models, as against ' +
        'the mock reader',
      async () => {
        const { createMockTeamFileReader } =
          await import('../../../src/adapters/mock-team-file-reader.js')
        const { insertOperation } =
          await import('../../../src/operations/operation-repository.js')
        const { buildOperation } =
          await import('../../../src/operations/operation-factory.js')
        const { teamId, slug } = await team()
        const registry = {
          reader: createMockTeamFileReader({ getDatabase: () => db })
        }
        const builder = createTeamDesiredStateBuilder({ registry })
        const path = `environments/infradev/${slug}.json`
        const first = await builder(db, {
          teamId,
          environment: 'infradev',
          items: [{ modelSlug: TEAM_MODEL.slug, change: 'add' }],
          operationId: '651f2c0f5c1b4a0012ab34d2'
        })

        expect(first.document.revision).toBe(1)

        await insertOperation(db, {
          ...buildOperation({
            type: 'team-file.write',
            state: 'active',
            teamId,
            environment: 'infradev',
            target: {
              repository: 'DEFRA/ai-platform-tenants',
              team: slug,
              path
            },
            items: [
              { entryId: 'e1', modelSlug: TEAM_MODEL.slug, change: 'add' }
            ]
          }),
          document: JSON.stringify(first.document)
        })

        const second = await builder(db, {
          teamId,
          environment: 'infradev',
          items: [LIMITS_ITEM],
          operationId: '651f2c0f5c1b4a0012ab34d3'
        })

        expect(second.expectedRevision).toBe(1)
        expect(second.document.revision).toBe(2)
        expect(second.document.deployments.map(({ slug: s }) => s)).toEqual([
          TEAM_MODEL.slug
        ])
        expect(second.document.gateway.limits).toEqual(LIMITS)
      }
    )
  })

  describe('federations', () => {
    const CDP = { host: 'cdp', name: 'beta-api', service: 'beta-api' }
    const AZURE = {
      host: 'azure',
      name: 'data-app',
      principalId: '6f504113-6b64-43f2-ade9-242e05780007'
    }
    const held = {
      schemaVersion: 1,
      revision: 5,
      environment: 'infradev',
      status: 'active',
      team: { slug: 'ignored', serviceCode: 'ZZZ' },
      deployments: [
        {
          slug: TEAM_MODEL.slug,
          sku: 'DataZoneStandard',
          capacity: 2,
          status: 'active'
        }
      ],
      gateway: {
        credentialType: 'oauth',
        allowedDeployments: [TEAM_MODEL.slug],
        limits: { tokensPerMinute: 1000, requestsPerMinute: 60 }
      },
      oauth: {
        federations: [
          { name: 'old-api', host: 'cdp', service: 'old-api' },
          { name: 'other-api', host: 'cdp', service: 'other-api' }
        ],
        externalClients: [
          {
            name: 'partner',
            tenantId: '11111111-1111-4111-8111-111111111111',
            clientId: '22222222-2222-4222-8222-222222222222'
          }
        ],
        secretsAllowed: true
      },
      operationId: 'earlier-operation-id',
      updatedBy: PRINCIPAL,
      updatedAt: '2026-10-13T00:00:00.000Z'
    }

    async function buildFederation (current, items, environment = 'infradev') {
      const { teamId } = await team()
      const builder = createTeamDesiredStateBuilder({
        registry: { reader: reader(current) }
      })

      return builder(db, {
        teamId,
        environment,
        items,
        operationId: '651f2c0f5c1b4a0012ab34d4'
      })
    }

    const add = (federation) => ({
      kind: 'federation',
      entryId: 'f1',
      change: 'add',
      name: federation.name,
      federation
    })

    test(
      'adds a CDP application with only its name, host and service, and ' +
        'changes nothing else',
      async () => {
        const { document, expectedRevision } = await buildFederation(held, [
          add(CDP)
        ])

        expect(expectedRevision).toBe(5)
        expect(document.revision).toBe(6)
        expect(document.oauth.federations).toEqual([
          ...held.oauth.federations,
          { name: 'beta-api', host: 'cdp', service: 'beta-api' }
        ])
        expect(document.oauth.externalClients).toEqual(
          held.oauth.externalClients
        )
        expect(document.deployments).toEqual(held.deployments)
        expect(document.gateway).toEqual(held.gateway)
        expect(schemaProblems(document)).toEqual([])
      }
    )

    test(
      'adds an Azure application with the Defra tenant’s issuer and the ' +
        'principal ID as subject',
      async () => {
        const { defraIssuer } =
          await import('../../../src/services/team-federation-entries.js')
        const { document } = await buildFederation(held, [add(AZURE)])

        expect(document.oauth.federations.at(-1)).toEqual({
          name: 'data-app',
          host: 'azure',
          issuer: defraIssuer(),
          subject: AZURE.principalId
        })
        expect(schemaProblems(document)).toEqual([])
      }
    )

    test(
      'starts a new file with no ' + 'federations but the one ' + 'added',
      async () => {
        const { document } = await buildFederation(null, [
          { modelSlug: TEAM_MODEL.slug, change: 'add' },
          add(CDP)
        ])

        expect(document.oauth.federations).toEqual([
          { name: 'beta-api', host: 'cdp', service: 'beta-api' }
        ])
      }
    )

    test(
      'does not repeat an application added twice, and puts it in its ' +
        'place',
      async () => {
        const { document } = await buildFederation(held, [add(CDP), add(CDP)])

        expect(
          document.oauth.federations.filter(({ name }) => name === 'beta-api')
        ).toHaveLength(1)
      }
    )

    test('changes an application by its name, in its place', async () => {
      const { document } = await buildFederation(held, [
        {
          kind: 'federation',
          entryId: 'f1',
          change: 'change',
          name: 'old-api',
          federation: { host: 'cdp', name: 'new-api', service: 'new-api' }
        }
      ])

      expect(document.oauth.federations).toEqual([
        { name: 'new-api', host: 'cdp', service: 'new-api' },
        held.oauth.federations[1]
      ])
    })

    test(
      'adds an application a change ' +
        'names when the file no longer ' +
        'holds it',
      async () => {
        const { document } = await buildFederation(held, [
          {
            kind: 'federation',
            entryId: 'f1',
            change: 'change',
            name: 'gone-api',
            federation: { host: 'cdp', name: 'new-api', service: 'new-api' }
          }
        ])

        expect(document.oauth.federations.map(({ name }) => name)).toEqual([
          'old-api',
          'other-api',
          'new-api'
        ])
      }
    )

    test('removes an application by its name and no other', async () => {
      const { document } = await buildFederation(held, [
        {
          kind: 'federation',
          entryId: 'f1',
          change: 'remove',
          name: 'old-api',
          federation: { host: 'cdp', name: 'old-api', service: 'old-api' }
        }
      ])

      expect(document.oauth.federations).toEqual([held.oauth.federations[1]])
      expect(document.deployments).toEqual(held.deployments)
    })

    test(
      'leaves the applications alone for a model change and for a limits ' +
        'change',
      async () => {
        const models = await buildFederation(held, [
          { modelSlug: TEAM_MODEL.slug, change: 'add' }
        ])
        const limits = await buildFederation(held, [
          {
            kind: 'limits',
            change: 'set',
            limits: { tokensPerMinute: 2000, requestsPerMinute: 30 }
          }
        ])

        expect(models.document.oauth.federations).toEqual(
          held.oauth.federations
        )
        expect(limits.document.oauth.federations).toEqual(
          held.oauth.federations
        )
      }
    )

    test('keeps a pending removal, as a limits change does', async () => {
      const pending = {
        ...held,
        status: 'pending-removal',
        removeAfter: '2026-12-01'
      }
      const { document } = await buildFederation(pending, [add(CDP)])

      expect(document.status).toBe('pending-removal')
      expect(document.removeAfter).toBe('2026-12-01')
      expect(schemaProblems(document)).toEqual([])
    })

    describe('secretsAllowed', () => {
      let config
      let configured

      beforeAll(async () => {
        ;({ config } = await import('../../../src/config.js'))
        configured = config.get('teamDeployment.clientSecretEnvironments')
      })

      afterEach(() => {
        config.set('teamDeployment.clientSecretEnvironments', configured)
      })

      test(
        'is written from the client-secret environments: true in ' +
          'Infradev, false in QA',
        async () => {
          const infradev = await buildFederation(null, [add(CDP)], 'infradev')
          const qa = await buildFederation(null, [add(CDP)], 'qa')

          expect(infradev.document.oauth.secretsAllowed).toBe(true)
          expect(qa.document.oauth.secretsAllowed).toBe(false)
        }
      )

      test(
        'follows the configuration over what the file held, and keeps an ' +
          'exception it holds',
        async () => {
          const exception = {
            host: 'legacy.example',
            reason: 'No federation',
            reviewDate: '2027-01-01'
          }
          const current = {
            ...held,
            oauth: { ...held.oauth, secretsAllowed: true, exception }
          }

          config.set('teamDeployment.clientSecretEnvironments', ['sandbox'])

          const { document } = await buildFederation(current, [add(CDP)])

          expect(document.oauth.secretsAllowed).toBe(false)
          expect(document.oauth.exception).toEqual(exception)
        }
      )
    })
  })

  describe('resolving the team target', () => {
    let resolveTeamTarget

    beforeAll(async () => {
      ;({ resolveTeamTarget } =
        await import('../../../src/services/team-desired-state.js'))
    })

    test(
      'names the repository, the ' + 'team and the path of the team ' + 'file',
      async () => {
        const { teamId, slug } = await team()

        expect(
          await resolveTeamTarget(db, { teamId, environment: 'infradev' })
        ).toEqual({
          repository: 'DEFRA/ai-platform-tenants',
          team: slug,
          path: `environments/infradev/${slug}.json`
        })
      }
    )

    test.each([
      ['an id that is not a team', 'not-an-object-id'],
      ['a team that does not exist', '651f2c0f5c1b4a0012ab34ff']
    ])('refuses %s as desired-state-unavailable', async (_name, teamId) => {
      await expect(
        resolveTeamTarget(db, { teamId, environment: 'infradev' })
      ).rejects.toMatchObject({
        output: { statusCode: 501 },
        data: { code: 'desired-state-unavailable' }
      })
    })
  })
})
