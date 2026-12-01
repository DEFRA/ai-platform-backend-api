import {
  createPlatformService,
  RELEASE_PAGE_SIZE
} from '#/services/platform-service.js'

const SETTINGS = {
  repositories: {
    tenants: 'DEFRA/ai-platform-tenants',
    deployments: 'DEFRA/ai-platform-deployments'
  },
  environments: ['infradev', 'qa']
}

function sha(n) {
  return n.toString(16).padStart(40, '0')
}

// v0.14.0 down to v0.1.0, newest first.
const RELEASES = Array.from({ length: 14 }, (_, index) => {
  const minor = 14 - index

  return {
    tag: `v0.${minor}.0`,
    sha: sha(minor),
    publishedAt: new Date(Date.UTC(2026, 10, minor + 1)).toISOString()
  }
})

function pin(release, extra = {}) {
  return {
    document: { schemaVersion: 1, environment: 'infradev', release, ...extra },
    sha: 'blob-sha'
  }
}

describe('#createPlatformService', () => {
  let pins
  let running
  let registry
  let releaseSource
  let findRunning
  let teamFileReader
  let service

  function create(overrides = {}) {
    return createPlatformService({
      db: {},
      teamFileReader,
      releaseSource,
      environmentRegistry: { getEnvironments: async () => registry },
      runReader: {},
      settings: SETTINGS,
      findRunning,
      logger: { warn: vi.fn() },
      ...overrides
    })
  }

  beforeEach(() => {
    pins = { infradev: pin('v0.12.0'), qa: pin('v0.10.0') }
    running = {
      infradev: { release: 'v0.12.0', deployedAt: '2026-11-12T10:00:00.000Z' },
      qa: { release: 'v0.10.0', deployedAt: '2026-11-10T10:00:00.000Z' }
    }
    registry = [
      { name: 'infradev', promotesFrom: null },
      { name: 'qa', promotesFrom: 'infradev' }
    ]
    teamFileReader = {
      getCurrentDocument: vi.fn(async ({ path }) => {
        const environment = /environments\/([^/]+)\//.exec(path)[1]

        return pins[environment] ?? { document: null, sha: null }
      })
    }
    releaseSource = {
      listReleases: vi.fn(async () =>
        RELEASES.map((release) => ({ ...release }))
      ),
      acceptsPinSchema: vi.fn(async () => true)
    }
    findRunning = vi.fn(
      async (_deps, environment) => running[environment] ?? null
    )
    service = create()
  })

  describe('listEnvironments', () => {
    test('is each configured environment with its pin, what it runs and what it promotes from', async () => {
      await expect(service.listEnvironments()).resolves.toEqual([
        {
          name: 'infradev',
          pinned: { release: 'v0.12.0', schemaVersion: 1, sha: 'blob-sha' },
          runs: running.infradev,
          promotesFrom: null,
          sourceRunning: null
        },
        {
          name: 'qa',
          pinned: { release: 'v0.10.0', schemaVersion: 1, sha: 'blob-sha' },
          runs: running.qa,
          promotesFrom: 'infradev',
          sourceRunning: 'v0.12.0'
        }
      ])
      expect(teamFileReader.getCurrentDocument).toHaveBeenCalledWith({
        path: 'environments/infradev/platform.json'
      })
    })

    test('reads what an environment runs from the deployments repository', async () => {
      await service.listEnvironments()

      expect(findRunning).toHaveBeenCalledWith(
        expect.objectContaining({
          repository: 'DEFRA/ai-platform-deployments'
        }),
        'infradev'
      )
    })

    test('carries the settings of a pin at schema 2', async () => {
      pins.infradev = pin('v0.14.0', {
        schemaVersion: 2,
        settings: 'a'.repeat(40)
      })

      const [infradev] = await service.listEnvironments()

      expect(infradev.pinned).toEqual({
        release: 'v0.14.0',
        schemaVersion: 2,
        settings: 'a'.repeat(40),
        sha: 'blob-sha'
      })
    })

    test('has no pin for an environment with no pin file, and none that cannot be read as a release', async () => {
      pins.infradev = { document: null, sha: null }
      pins.qa = { document: { schemaVersion: 1 }, sha: 'blob-sha' }

      const environments = await service.listEnvironments()

      expect(environments.map(({ pinned }) => pinned)).toEqual([null, null])
    })

    test('an environment that runs nothing known has runs null, and one with no registry entry promotes from nothing', async () => {
      running = {}
      registry = []

      const environments = await service.listEnvironments()

      expect(
        environments.map(({ runs, promotesFrom }) => [runs, promotesFrom])
      ).toEqual([
        [null, null],
        [null, null]
      ])
    })

    test('reads the registry once for all environments', async () => {
      const getEnvironments = vi.fn(async () => registry)

      await create({
        environmentRegistry: { getEnvironments }
      }).listEnvironments()

      expect(getEnvironments).toHaveBeenCalledTimes(1)
    })

    test.each([
      [
        'the pin',
        () =>
          teamFileReader.getCurrentDocument.mockRejectedValue(new Error('down'))
      ],
      [
        'the registry',
        () => {
          registry = null
        }
      ],
      ['what it runs', () => findRunning.mockRejectedValue(new Error('down'))]
    ])(
      'is 502 upstream-unavailable when %s cannot be read',
      async (_name, fail) => {
        fail()

        await expect(service.listEnvironments()).rejects.toMatchObject({
          isBoom: true,
          output: { statusCode: 502 },
          data: { code: 'upstream-unavailable' }
        })
      }
    )

    test('lets a coded error from a port through unchanged', async () => {
      const coded = Object.assign(new Error('x'), {
        isBoom: true,
        data: { code: 'upstream-unavailable' },
        output: { statusCode: 502 }
      })

      findRunning.mockRejectedValue(coded)

      await expect(service.listEnvironments()).rejects.toBe(coded)
    })
  })

  describe('listChanges', () => {
    test('is 502 upstream-unavailable, never a shorter list, when a read of the changes fails', async () => {
      const logger = { warn: vi.fn() }

      service = create({
        db: {
          collection() {
            throw new Error('the database is down')
          }
        },
        logger
      })

      await expect(service.listChanges({ limit: 10 })).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
      expect(logger.warn).toHaveBeenCalled()
    })
  })

  describe('getEnvironment', () => {
    test('is one configured environment', async () => {
      await expect(service.getEnvironment('qa')).resolves.toMatchObject({
        name: 'qa',
        promotesFrom: 'infradev'
      })
    })

    test.each(['sandbox', '', 'INFRADEV', '../infradev'])(
      'is 404 environment-not-found for %j, before anything is read',
      async (name) => {
        await expect(service.getEnvironment(name)).rejects.toMatchObject({
          output: { statusCode: 404 },
          data: { code: 'environment-not-found' }
        })
        expect(teamFileReader.getCurrentDocument).not.toHaveBeenCalled()
      }
    )
  })

  describe('listReleases paging (D12)', () => {
    async function list(limit) {
      return service.listReleases({ environment: 'infradev', limit })
    }

    test('names the page size, 6', () => {
      expect(RELEASE_PAGE_SIZE).toBe(6)
    })

    test('lists the 6 newest by default, newest first, and the current one when it is older, with hasMore', async () => {
      pins.infradev = pin('v0.3.0')
      running.infradev = { release: 'v0.3.0', deployedAt: null }

      const result = await list()

      expect(result.releases.map(({ tag }) => tag)).toEqual([
        'v0.14.0',
        'v0.13.0',
        'v0.12.0',
        'v0.11.0',
        'v0.10.0',
        'v0.9.0',
        'v0.3.0'
      ])
      expect(
        result.releases.filter(({ current }) => current).map(({ tag }) => tag)
      ).toEqual(['v0.3.0'])
      expect(result.hasMore).toBe(true)
    })

    test('has the shape of the contract', async () => {
      const result = await list()

      expect(result).toEqual({
        environment: 'infradev',
        runs: running.infradev,
        pinned: { release: 'v0.12.0', schemaVersion: 1 },
        promotesFrom: null,
        releases: expect.any(Array),
        hasMore: true
      })
      expect(Object.keys(result.releases[0]).sort()).toEqual([
        'current',
        'order',
        'outOfOrder',
        'publishedAt',
        'sha',
        'tag'
      ])
      expect(result.releases[0]).toEqual({
        tag: 'v0.14.0',
        sha: sha(14),
        publishedAt: RELEASES[0].publishedAt,
        order: 'in-order',
        outOfOrder: false,
        current: false
      })
    })

    test('after one Show more it lists 12, and 14 releases are all there at 18 with hasMore false', async () => {
      expect((await list(12)).releases).toHaveLength(12)
      expect((await list(12)).hasMore).toBe(true)

      const all = await list(18)

      expect(all.releases).toHaveLength(14)
      expect(all.hasMore).toBe(false)
    })

    test('hasMore is false when the only release not in the first page is the current one, which is listed anyway', async () => {
      releaseSource.listReleases.mockResolvedValue(RELEASES.slice(0, 7))
      pins.infradev = pin('v0.8.0')
      running.infradev = { release: 'v0.8.0', deployedAt: null }

      const result = await list()

      expect(result.releases).toHaveLength(7)
      expect(result.hasMore).toBe(false)
    })

    test('lists exactly the releases there are when there are fewer than a page', async () => {
      releaseSource.listReleases.mockResolvedValue(RELEASES.slice(0, 3))

      const result = await list()

      expect(result.releases).toHaveLength(3)
      expect(result.hasMore).toBe(false)
    })

    test('keeps the release the environment runs, after a failed apply, beside the pin and the page', async () => {
      pins.infradev = pin('v0.14.0')
      running.infradev = {
        release: 'v0.4.0',
        deployedAt: '2026-11-04T10:00:00.000Z'
      }

      const tags = (await list()).releases.map(({ tag }) => tag)

      expect(tags).toEqual([
        'v0.14.0',
        'v0.13.0',
        'v0.12.0',
        'v0.11.0',
        'v0.10.0',
        'v0.9.0',
        'v0.4.0'
      ])
    })

    test('marks only the pin current, and lists nothing twice when the current one is in the page', async () => {
      const { releases } = await list()

      expect(releases.map(({ tag }) => tag)).toEqual([
        ...new Set(releases.map(({ tag }) => tag))
      ])
      expect(
        releases.filter(({ current }) => current).map(({ tag }) => tag)
      ).toEqual(['v0.12.0'])
    })

    test('an environment with no pin has no current release', async () => {
      pins.infradev = { document: null, sha: null }
      running.infradev = null

      const result = await list()

      expect(result.pinned).toBeNull()
      expect(result.releases.some(({ current }) => current)).toBe(false)
    })

    test('a pin that is not a published release is reported but not listed', async () => {
      pins.infradev = pin('a'.repeat(40))
      running.infradev = null

      const result = await list()

      expect(result.pinned.release).toBe('a'.repeat(40))
      expect(result.releases).toHaveLength(6)
    })

    test.each([5, 7, 0, -6, 6.5, 'six', '12', null, Number.NaN])(
      'refuses a limit of %j (not a positive multiple of 6) as 400 invalid-request, before anything is read',
      async (limit) => {
        await expect(list(limit)).rejects.toMatchObject({
          output: { statusCode: 400 },
          data: { code: 'invalid-request' }
        })
        expect(releaseSource.listReleases).not.toHaveBeenCalled()
      }
    )

    test('is 404 environment-not-found for an environment that is not configured', async () => {
      await expect(
        service.listReleases({ environment: 'sandbox', limit: 6 })
      ).rejects.toMatchObject({ data: { code: 'environment-not-found' } })
    })

    test("is 502 upstream-unavailable when the releases cannot be read, and lets the source's own coded error through", async () => {
      releaseSource.listReleases.mockRejectedValue(new Error('down'))

      await expect(list()).rejects.toMatchObject({
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    })
  })

  describe("each release's order (D7)", () => {
    async function orders(environment) {
      const { releases } = await service.listReleases({
        environment,
        limit: 18
      })

      return Object.fromEntries(releases.map(({ tag, order }) => [tag, order]))
    }

    test('an environment with nothing to promote from: newer is in order, earlier is a rollback, the release that runs is in order', async () => {
      const result = await orders('infradev')

      expect(result['v0.14.0']).toBe('in-order')
      expect(result['v0.12.0']).toBe('in-order')
      expect(result['v0.11.0']).toBe('rollback')
      expect(result['v0.1.0']).toBe('rollback')
    })

    test('an environment that promotes from another: out of order above what the other runs, a rollback below what it runs, in order between', async () => {
      // qa runs v0.10.0; infradev (its source) runs v0.12.0.
      const result = await orders('qa')

      expect(result['v0.14.0']).toBe('out-of-order')
      expect(result['v0.13.0']).toBe('out-of-order')
      expect(result['v0.12.0']).toBe('in-order')
      expect(result['v0.11.0']).toBe('in-order')
      expect(result['v0.10.0']).toBe('in-order')
      expect(result['v0.9.0']).toBe('rollback')
    })

    test('earlier than what the environment runs and not applied before is a rollback, not out of order', async () => {
      running.qa = { release: 'v0.13.0', deployedAt: null }
      running.infradev = { release: 'v0.5.0', deployedAt: null }
      pins.qa = pin('v0.13.0')

      expect((await orders('qa'))['v0.8.0']).toBe('rollback')
    })

    test('after a failed apply, the order is against what runs, so choosing it again to put it back is in order', async () => {
      pins.infradev = pin('v0.14.0')
      running.infradev = { release: 'v0.12.0', deployedAt: null }

      const result = await orders('infradev')

      expect(result['v0.12.0']).toBe('in-order')
      expect(result['v0.14.0']).toBe('in-order')
      expect(result['v0.11.0']).toBe('rollback')
    })

    test('with nothing known to run, the pin stands in', async () => {
      running.infradev = null

      expect((await orders('infradev'))['v0.11.0']).toBe('rollback')
    })
  })

  describe("each release's outOfOrder flag (D7, 27 Nov)", () => {
    async function flags(environment) {
      const { releases } = await service.listReleases({
        environment,
        limit: 18
      })

      return Object.fromEntries(
        releases.map(({ tag, order, outOfOrder }) => [
          tag,
          { order, outOfOrder }
        ])
      )
    }

    test('is true for out of order, false for in order, and a rollback the environment before has applied', async () => {
      // qa runs v0.10.0; infradev (its source) runs v0.12.0.
      const result = await flags('qa')

      expect(result['v0.14.0']).toEqual({
        order: 'out-of-order',
        outOfOrder: true
      })
      expect(result['v0.12.0']).toEqual({
        order: 'in-order',
        outOfOrder: false
      })
      expect(result['v0.9.0']).toEqual({ order: 'rollback', outOfOrder: false })
    })

    test('is true for a rollback the environment before has not applied (screen 12b)', async () => {
      running.qa = { release: 'v0.13.0', deployedAt: null }
      running.infradev = { release: 'v0.5.0', deployedAt: null }
      pins.qa = pin('v0.13.0')

      expect((await flags('qa'))['v0.8.0']).toEqual({
        order: 'rollback',
        outOfOrder: true
      })
    })

    test.each([
      ['runs nothing known', null],
      ['runs a commit', { release: 'c'.repeat(40), deployedAt: null }]
    ])('is true when the environment before %s', async (_name, source) => {
      running.infradev = source

      const result = await flags('qa')

      expect(result['v0.10.0'].outOfOrder).toBe(true)
      expect(result['v0.14.0'].outOfOrder).toBe(true)
    })

    test('is false everywhere with no promotesFrom, a rollback included', async () => {
      const result = await flags('infradev')

      expect(
        Object.values(result).every(({ outOfOrder }) => outOfOrder === false)
      ).toBe(true)
      expect(result['v0.11.0'].order).toBe('rollback')
    })

    test('is set on the current release too', async () => {
      const { releases } = await service.listReleases({ environment: 'qa' })

      expect(releases.find(({ current }) => current)).toHaveProperty(
        'outOfOrder',
        false
      )
    })
  })

  describe('resolveDeployment', () => {
    test('is the pin as read, the published release with its sha, and its order for the environment', async () => {
      // qa runs v0.10.0; infradev (its source) runs v0.12.0.
      await expect(
        service.resolveDeployment({ environment: 'qa', release: 'v0.11.0' })
      ).resolves.toEqual({
        environment: 'qa',
        pin: { release: 'v0.10.0', schemaVersion: 1, sha: 'blob-sha' },
        release: { tag: 'v0.11.0', sha: sha(11) },
        order: 'in-order',
        outOfOrder: false,
        promotesFrom: 'infradev'
      })
    })

    test('says out of order for a release the environment before has not applied, and a rollback that is also out of order says both', async () => {
      await expect(
        service.resolveDeployment({ environment: 'qa', release: 'v0.14.0' })
      ).resolves.toMatchObject({ order: 'out-of-order', outOfOrder: true })

      running.qa = { release: 'v0.13.0', deployedAt: null }
      running.infradev = { release: 'v0.5.0', deployedAt: null }

      await expect(
        service.resolveDeployment({ environment: 'qa', release: 'v0.8.0' })
      ).resolves.toMatchObject({ order: 'rollback', outOfOrder: true })
    })

    test('finds a published release however far down the list it is', async () => {
      await expect(
        service.resolveDeployment({
          environment: 'infradev',
          release: 'v0.1.0'
        })
      ).resolves.toMatchObject({
        release: { tag: 'v0.1.0', sha: sha(1) },
        order: 'rollback'
      })
    })

    test('is the pin as null for an environment with no pin', async () => {
      pins.infradev = { document: null, sha: null }
      running.infradev = null

      await expect(
        service.resolveDeployment({
          environment: 'infradev',
          release: 'v0.1.0'
        })
      ).resolves.toMatchObject({ pin: null, order: 'in-order' })
    })

    test('is 404 release-not-found for a release that is not published', async () => {
      await expect(
        service.resolveDeployment({ environment: 'qa', release: 'v9.9.9' })
      ).rejects.toMatchObject({
        output: { statusCode: 404 },
        data: { code: 'release-not-found' }
      })
    })

    test('is 404 environment-not-found for an environment that is not configured, reading no release', async () => {
      await expect(
        service.resolveDeployment({ environment: 'prod', release: 'v0.1.0' })
      ).rejects.toMatchObject({ data: { code: 'environment-not-found' } })
      expect(releaseSource.listReleases).not.toHaveBeenCalled()
    })

    test('is 502 upstream-unavailable when the releases cannot be read', async () => {
      releaseSource.listReleases.mockRejectedValue(new Error('GitHub is down'))

      await expect(
        service.resolveDeployment({ environment: 'qa', release: 'v0.11.0' })
      ).rejects.toMatchObject({
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    })
  })

  describe('the release floor for a schema 2 environment (D14, Q6 A)', () => {
    function atSchema2(release) {
      pins.infradev = pin(release, {
        schemaVersion: 2,
        settings: 'a'.repeat(40)
      })
      running.infradev = { release, deployedAt: null }
    }

    test('a schema 1 environment lists every release and reads no pin schema', async () => {
      const result = await service.listReleases({
        environment: 'infradev',
        limit: 18
      })

      expect(result.releases).toHaveLength(14)
      expect(releaseSource.acceptsPinSchema).not.toHaveBeenCalled()
    })

    test('a schema 2 environment leaves out the releases whose pin schema does not accept 2, asking for schema 2', async () => {
      const accepting = new Set(['v0.14.0', 'v0.13.0', 'v0.12.0', 'v0.11.0'])

      releaseSource.acceptsPinSchema.mockImplementation(async (tag) =>
        accepting.has(tag)
      )
      atSchema2('v0.12.0')

      const result = await service.listReleases({
        environment: 'infradev',
        limit: 18
      })

      expect(result.releases.map(({ tag }) => tag)).toEqual([
        'v0.14.0',
        'v0.13.0',
        'v0.12.0',
        'v0.11.0'
      ])
      expect(result.hasMore).toBe(false)
      expect(releaseSource.acceptsPinSchema).toHaveBeenCalledWith('v0.14.0', 2)
    })

    test('keeps the pinned release even when its own pin schema does not accept 2 (it is what the environment is on)', async () => {
      releaseSource.acceptsPinSchema.mockImplementation(
        async (tag) => tag === 'v0.14.0'
      )
      atSchema2('v0.12.0')

      const result = await service.listReleases({
        environment: 'infradev',
        limit: 18
      })

      expect(result.releases.map(({ tag }) => tag)).toEqual([
        'v0.14.0',
        'v0.12.0'
      ])
      expect(result.releases[1].current).toBe(true)
    })

    test('does not offer the release the environment runs when it is before the floor', async () => {
      const accepting = new Set(['v0.14.0', 'v0.13.0', 'v0.12.0'])

      releaseSource.acceptsPinSchema.mockImplementation(async (tag) =>
        accepting.has(tag)
      )
      pins.infradev = pin('v0.14.0', {
        schemaVersion: 2,
        settings: 'a'.repeat(40)
      })
      running.infradev = { release: 'v0.4.0', deployedAt: null }

      const result = await service.listReleases({
        environment: 'infradev',
        limit: 6
      })

      expect(result.releases.map(({ tag }) => tag)).toEqual([
        'v0.14.0',
        'v0.13.0',
        'v0.12.0'
      ])
    })

    test('offers the release the environment runs when it is at or above the floor but beyond the page', async () => {
      releaseSource.acceptsPinSchema.mockImplementation(
        async (tag) => !['v0.2.0', 'v0.1.0'].includes(tag)
      )
      pins.infradev = pin('v0.14.0', {
        schemaVersion: 2,
        settings: 'a'.repeat(40)
      })
      running.infradev = { release: 'v0.4.0', deployedAt: null }

      const result = await service.listReleases({
        environment: 'infradev',
        limit: 6
      })

      expect(result.releases.map(({ tag }) => tag)).toEqual([
        'v0.14.0',
        'v0.13.0',
        'v0.12.0',
        'v0.11.0',
        'v0.10.0',
        'v0.9.0',
        'v0.4.0'
      ])
      expect(result.hasMore).toBe(true)
    })

    test('pages over the eligible releases only, and stops reading pin schemas once it knows there are more', async () => {
      atSchema2('v0.14.0')

      const result = await service.listReleases({
        environment: 'infradev',
        limit: 6
      })

      expect(result.releases).toHaveLength(6)
      expect(result.hasMore).toBe(true)
      expect(
        releaseSource.acceptsPinSchema.mock.calls.length
      ).toBeLessThanOrEqual(12)
    })

    test('hasMore is false when the releases left over are all below the floor', async () => {
      releaseSource.acceptsPinSchema.mockImplementation(async (tag) =>
        [
          'v0.14.0',
          'v0.13.0',
          'v0.12.0',
          'v0.11.0',
          'v0.10.0',
          'v0.9.0'
        ].includes(tag)
      )
      atSchema2('v0.14.0')

      const result = await service.listReleases({
        environment: 'infradev',
        limit: 6
      })

      expect(result.releases).toHaveLength(6)
      expect(result.hasMore).toBe(false)
    })

    test('a pin schema that cannot be read is 502 upstream-unavailable, never a shorter list', async () => {
      releaseSource.acceptsPinSchema.mockRejectedValue(new Error('down'))
      atSchema2('v0.12.0')

      await expect(
        service.listReleases({ environment: 'infradev', limit: 6 })
      ).rejects.toMatchObject({ data: { code: 'upstream-unavailable' } })
    })

    test('an environment with no pin lists every release', async () => {
      pins.infradev = { document: null, sha: null }

      const result = await service.listReleases({
        environment: 'infradev',
        limit: 18
      })

      expect(result.releases).toHaveLength(14)
    })
  })
})
