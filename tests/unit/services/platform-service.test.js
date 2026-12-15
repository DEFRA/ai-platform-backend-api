import {
  createCollector,
  runInScope
} from '../../../src/common/helpers/logging/call-collector.js'
import {
  createPlatformService,
  RELEASE_PAGE_SIZE
} from '../../../src/services/platform-service.js'

const SETTINGS = {
  repositories: {
    tenants: 'DEFRA/ai-platform-tenants',
    deployments: 'DEFRA/ai-platform-deployments'
  },
  environments: ['infradev', 'qa']
}

function sha (n) {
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

function pin (release, extra = {}) {
  return {
    document: { schemaVersion: 1, environment: 'infradev', release, ...extra },
    sha: 'blob-sha'
  }
}

// Fourteen settings releases of the environments repository, newest first:
// v0.14.0 down to v0.1.0 (one version for the whole repository, D17).
function settingsTag (n) {
  return `v0.${n}.0`
}

function settingsRelease (n) {
  return {
    tag: settingsTag(n),
    sha: sha(1000 + n),
    publishedAt: new Date(Date.UTC(2026, 9, n + 1)).toISOString()
  }
}

const SETTINGS_RELEASES = Array.from({ length: 14 }, (_, index) =>
  settingsRelease(14 - index)
)

// What a run of settings is as `findRunning` hands it over: the tag and the
// commit it read.
function runsSettings (n) {
  return { tag: settingsTag(n), sha: sha(1000 + n) }
}

describe('the platform service', () => {
  let pins
  let running
  let registry
  let releaseSource
  let settingsSource
  let findRunning
  let teamFileReader
  let service

  function create (overrides = {}) {
    return createPlatformService({
      db: {},
      teamFileReader,
      releaseSource,
      settingsSource,
      environmentRegistry: { getEnvironments: async () => registry },
      runReader: {},
      settings: SETTINGS,
      findRunning,
      logger: { info: vi.fn(), warn: vi.fn() },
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
    settingsSource = {
      listReleases: vi.fn(async () =>
        SETTINGS_RELEASES.map((release) => ({ ...release }))
      ),
      isOnMain: vi.fn(async () => true)
    }
    findRunning = vi.fn(
      async (_deps, environment) => running[environment] ?? null
    )
    service = create()
  })

  describe('listing the environments', () => {
    test(
      'is each configured environment with its pin, what it runs and what ' +
        'it promotes from',
      async () => {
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
      }
    )

    test(
      'reads what an environment runs from the deployments repository',
      async () => {
        await service.listEnvironments()

        expect(findRunning).toHaveBeenCalledWith(
          expect.objectContaining({
            repository: 'DEFRA/ai-platform-deployments'
          }),
          'infradev'
        )
      }
    )

    test(
      'carries the settings tag and its commit of a pin at schema 2',
      async () => {
        pins.infradev = pin('v0.14.0', {
          schemaVersion: 2,
          settings: 'v0.2.0',
          settingsSha: 'a'.repeat(40)
        })

        const [infradev] = await service.listEnvironments()

        expect(infradev.pinned).toEqual({
          release: 'v0.14.0',
          schemaVersion: 2,
          settings: 'v0.2.0',
          settingsSha: 'a'.repeat(40),
          sha: 'blob-sha'
        })
      }
    )

    test(
      'has no pin for an environment with no pin file, and none that ' +
        'cannot be read as a release',
      async () => {
        pins.infradev = { document: null, sha: null }
        pins.qa = { document: { schemaVersion: 1 }, sha: 'blob-sha' }

        const environments = await service.listEnvironments()

        expect(environments.map(({ pinned }) => pinned)).toEqual([null, null])
      }
    )

    test(
      'an environment that runs nothing known has runs null, and one with ' +
        'no registry entry promotes from nothing',
      async () => {
        running = {}
        registry = []

        const environments = await service.listEnvironments()

        expect(
          environments.map(({ runs, promotesFrom }) => [runs, promotesFrom])
        ).toEqual([
          [null, null],
          [null, null]
        ])
      }
    )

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

  describe('the platform change history', () => {
    test(
      'is 502 upstream-unavailable, never a shorter list, when a read of ' +
        'the changes fails',
      async () => {
        const logger = { info: vi.fn(), warn: vi.fn() }

        service = create({
          db: {
            collection () {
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
        expect(logger.warn).toHaveBeenCalledWith(
          { err: expect.any(Error) },
          'A platform read failed'
        )
      }
    )
  })

  describe('observing the stages and the shared reads', () => {
    async function observed (work) {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
      const collector = createCollector({ logger })
      const outcome = await runInScope(collector, work).catch(
        (error) => ({ error })
      )

      return {
        outcome,
        lines: [...logger.debug.mock.calls, ...logger.warn.mock.calls].map(
          ([fields]) => fields
        )
      }
    }

    const stagesOf = (lines) =>
      lines
        .map(({ event }) => event.action)
        .filter((action) => action.startsWith('stage.'))

    test.each([
      ['environments', () => service.listEnvironments()],
      [
        'releases',
        () => service.listReleases({ environment: 'infradev', limit: 6 })
      ],
      [
        'settings',
        () => service.listSettings({ environment: 'infradev', limit: 6 })
      ],
      [
        'resolve_deployment',
        () =>
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: settingsTag(5)
          })
      ]
    ])('writes one stage.%s line', async (stage, work) => {
      const { outcome, lines } = await observed(work)

      expect(outcome.error).toBeUndefined()
      expect(stagesOf(lines)).toEqual([`stage.${stage}`])
    })

    test('writes a failed stage.change_history line, still 502', async () => {
      service = create({
        db: {
          collection () {
            throw new Error('the database is down')
          }
        }
      })

      const { outcome, lines } = await observed(() =>
        service.listChanges({ limit: 10 })
      )

      expect(outcome.error.output.statusCode).toBe(502)

      const stage = lines.find(
        ({ event }) => event.action === 'stage.change_history'
      )

      expect(stage.event.outcome).toBe('failure')
      expect(JSON.stringify(lines)).not.toContain('database is down')
    })

    test('writes a failed stage line, and answers 502', async () => {
      service = create({
        environmentRegistry: {
          getEnvironments: async () => {
            throw new Error('registry down')
          }
        }
      })

      const { outcome, lines } = await observed(() =>
        service.listEnvironments()
      )

      expect(outcome.error.output.statusCode).toBe(502)
      expect(lines.find(({ event }) => event.action === 'stage.environments'))
        .toMatchObject({ event: { outcome: 'failure' } })
      expect(JSON.stringify(lines)).not.toContain('registry down')
    })

    test('reports a read answered from the cache as a hit', async () => {
      const clockAt = 0
      const caching = create({
        environmentCacheMs: 1000,
        runningCacheMs: 1000,
        now: () => clockAt
      })

      await observed(() => caching.listReleases({ environment: 'infradev' }))

      const { lines } = await observed(() =>
        caching.listReleases({ environment: 'infradev' })
      )
      const reads = lines.filter(({ event }) => event.reason === 'cache_hit')

      expect(reads.map(({ event }) => event.action).sort()).toEqual([
        'github.pin.read',
        'github.registry.read',
        'github.running.read'
      ])
    })
  })

  describe('reading one environment', () => {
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

  describe('paging the releases', () => {
    async function list (limit) {
      return service.listReleases({ environment: 'infradev', limit })
    }

    test('names the page size, 6', () => {
      expect(RELEASE_PAGE_SIZE).toBe(6)
    })

    test(
      'lists the 6 newest by default, newest first, and the current one ' +
        'when it is older, with hasMore',
      async () => {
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
      }
    )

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

    test(
      'after one Show more it lists 12, and 14 releases are all there at ' +
        '18 with hasMore false',
      async () => {
        expect((await list(12)).releases).toHaveLength(12)
        expect((await list(12)).hasMore).toBe(true)

        const all = await list(18)

        expect(all.releases).toHaveLength(14)
        expect(all.hasMore).toBe(false)
      }
    )

    test(
      'hasMore is false when the only release not in the first page is ' +
        'the current one, which is listed anyway',
      async () => {
        releaseSource.listReleases.mockResolvedValue(RELEASES.slice(0, 7))
        pins.infradev = pin('v0.8.0')
        running.infradev = { release: 'v0.8.0', deployedAt: null }

        const result = await list()

        expect(result.releases).toHaveLength(7)
        expect(result.hasMore).toBe(false)
      }
    )

    test(
      'lists exactly the releases there are when there are fewer than a ' +
        'page',
      async () => {
        releaseSource.listReleases.mockResolvedValue(RELEASES.slice(0, 3))

        const result = await list()

        expect(result.releases).toHaveLength(3)
        expect(result.hasMore).toBe(false)
      }
    )

    test(
      'keeps the release the environment runs, after a failed apply, ' +
        'beside the pin and the page',
      async () => {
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
      }
    )

    test(
      'marks only the pin current, and lists nothing twice when the ' +
        'current one is in the page',
      async () => {
        const { releases } = await list()

        expect(releases.map(({ tag }) => tag)).toEqual([
          ...new Set(releases.map(({ tag }) => tag))
        ])
        expect(
          releases.filter(({ current }) => current).map(({ tag }) => tag)
        ).toEqual(['v0.12.0'])
      }
    )

    test('an environment with no pin has no current release', async () => {
      pins.infradev = { document: null, sha: null }
      running.infradev = null

      const result = await list()

      expect(result.pinned).toBeNull()
      expect(result.releases.some(({ current }) => current)).toBe(false)
    })

    test(
      'a pin that is not a published ' +
        'release is reported but not ' +
        'listed',
      async () => {
        pins.infradev = pin('a'.repeat(40))
        running.infradev = null

        const result = await list()

        expect(result.pinned.release).toBe('a'.repeat(40))
        expect(result.releases).toHaveLength(6)
      }
    )

    test.each([5, 7, 0, -6, 6.5, 'six', '12', null, Number.NaN])(
      'refuses a limit of %j (not a positive multiple of 6) as 400 ' +
        'invalid-request, before anything is read',
      async (limit) => {
        await expect(list(limit)).rejects.toMatchObject({
          output: { statusCode: 400 },
          data: { code: 'invalid-request' }
        })
        expect(releaseSource.listReleases).not.toHaveBeenCalled()
      }
    )

    test(
      'is 404 environment-not-found for an environment that is not ' +
        'configured',
      async () => {
        await expect(
          service.listReleases({ environment: 'sandbox', limit: 6 })
        ).rejects.toMatchObject({ data: { code: 'environment-not-found' } })
      }
    )

    test(
      'is 502 upstream-unavailable when the releases cannot be read, and ' +
        "lets the source's own coded error through",
      async () => {
        releaseSource.listReleases.mockRejectedValue(new Error('down'))

        await expect(list()).rejects.toMatchObject({
          output: { statusCode: 502 },
          data: { code: 'upstream-unavailable' }
        })
      }
    )
  })

  describe("each release's order", () => {
    async function orders (environment) {
      const { releases } = await service.listReleases({
        environment,
        limit: 18
      })

      return Object.fromEntries(releases.map(({ tag, order }) => [tag, order]))
    }

    test(
      'an environment with nothing to promote from: newer is in order, ' +
        'earlier is a rollback, the release that runs is in order',
      async () => {
        const result = await orders('infradev')

        expect(result['v0.14.0']).toBe('in-order')
        expect(result['v0.12.0']).toBe('in-order')
        expect(result['v0.11.0']).toBe('rollback')
        expect(result['v0.1.0']).toBe('rollback')
      }
    )

    test(
      'an environment that promotes from another: out of order above what ' +
        'the other runs, a rollback below what it runs, in order between',
      async () => {
        // qa runs v0.10.0; infradev (its source) runs v0.12.0.
        const result = await orders('qa')

        expect(result['v0.14.0']).toBe('out-of-order')
        expect(result['v0.13.0']).toBe('out-of-order')
        expect(result['v0.12.0']).toBe('in-order')
        expect(result['v0.11.0']).toBe('in-order')
        expect(result['v0.10.0']).toBe('in-order')
        expect(result['v0.9.0']).toBe('rollback')
      }
    )

    test(
      'earlier than what the environment runs and not applied before is a ' +
        'rollback, not out of order',
      async () => {
        running.qa = { release: 'v0.13.0', deployedAt: null }
        running.infradev = { release: 'v0.5.0', deployedAt: null }
        pins.qa = pin('v0.13.0')

        expect((await orders('qa'))['v0.8.0']).toBe('rollback')
      }
    )

    test(
      'after a failed apply, the order is against what runs, so choosing ' +
        'it again to put it back is in order',
      async () => {
        pins.infradev = pin('v0.14.0')
        running.infradev = { release: 'v0.12.0', deployedAt: null }

        const result = await orders('infradev')

        expect(result['v0.12.0']).toBe('in-order')
        expect(result['v0.14.0']).toBe('in-order')
        expect(result['v0.11.0']).toBe('rollback')
      }
    )

    test('with nothing known to run, the pin stands in', async () => {
      running.infradev = null

      expect((await orders('infradev'))['v0.11.0']).toBe('rollback')
    })
  })

  describe("each release's out-of-order flag", () => {
    async function flags (environment) {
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

    test(
      'is true for out of order, false for in order, and a rollback the ' +
        'environment before has applied',
      async () => {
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
        expect(result['v0.9.0']).toEqual({
          order: 'rollback',
          outOfOrder: false
        })
      }
    )

    test(
      'is true for a rollback the environment before has not applied ' +
        '(screen 12b)',
      async () => {
        running.qa = { release: 'v0.13.0', deployedAt: null }
        running.infradev = { release: 'v0.5.0', deployedAt: null }
        pins.qa = pin('v0.13.0')

        expect((await flags('qa'))['v0.8.0']).toEqual({
          order: 'rollback',
          outOfOrder: true
        })
      }
    )

    test.each([
      ['runs nothing known', null],
      ['runs a commit', { release: 'c'.repeat(40), deployedAt: null }]
    ])('is true when the environment before %s', async (_name, source) => {
      running.infradev = source

      const result = await flags('qa')

      expect(result['v0.10.0'].outOfOrder).toBe(true)
      expect(result['v0.14.0'].outOfOrder).toBe(true)
    })

    test(
      'is false everywhere with no promotesFrom, a rollback included',
      async () => {
        const result = await flags('infradev')

        expect(
          Object.values(result).every(({ outOfOrder }) => outOfOrder === false)
        ).toBe(true)
        expect(result['v0.11.0'].order).toBe('rollback')
      }
    )

    test('is set on the current release too', async () => {
      const { releases } = await service.listReleases({ environment: 'qa' })

      expect(releases.find(({ current }) => current)).toHaveProperty(
        'outOfOrder',
        false
      )
    })
  })

  describe('reads shared between requests', () => {
    const PAGE = { environment: 'infradev' }
    let environmentRegistry
    let clockAt

    function createCaching () {
      environmentRegistry = { getEnvironments: vi.fn(async () => registry) }

      return create({
        environmentRegistry,
        environmentCacheMs: 1000,
        runningCacheMs: 1000,
        now: () => clockAt
      })
    }

    beforeEach(() => {
      clockAt = 0
    })

    test('a page load reads the registry, pin and runs once', async () => {
      const caching = createCaching()

      await Promise.all([
        caching.listReleases(PAGE),
        caching.listSettings(PAGE)
      ])

      expect(environmentRegistry.getEnvironments).toHaveBeenCalledTimes(1)
      expect(teamFileReader.getCurrentDocument).toHaveBeenCalledTimes(1)
      expect(findRunning).toHaveBeenCalledTimes(1)
    })

    test('reads what each environment runs once', async () => {
      await createCaching().listEnvironments()

      expect(findRunning.mock.calls.map(([, name]) => name).sort()).toEqual([
        'infradev',
        'qa'
      ])
    })

    test('reads them again once their lifetime has passed', async () => {
      const caching = createCaching()

      await caching.listReleases(PAGE)
      clockAt = 1000
      await caching.listReleases(PAGE)

      expect(environmentRegistry.getEnvironments).toHaveBeenCalledTimes(2)
      expect(teamFileReader.getCurrentDocument).toHaveBeenCalledTimes(2)
      expect(findRunning).toHaveBeenCalledTimes(2)
    })

    test('a deployment reads the pin again, not the rest', async () => {
      const caching = createCaching()

      await caching.listReleases(PAGE)
      pins.infradev = { ...pin('v0.12.0'), sha: 'blob-2' }

      await expect(
        caching.resolveDeployment({
          ...PAGE,
          release: 'v0.13.0',
          settings: settingsTag(5)
        })
      ).resolves.toMatchObject({ pin: { sha: 'blob-2' } })

      expect(teamFileReader.getCurrentDocument).toHaveBeenCalledTimes(2)
      expect(environmentRegistry.getEnvironments).toHaveBeenCalledTimes(1)
      expect(findRunning).toHaveBeenCalledTimes(1)
    })

    test('never keeps a read that failed', async () => {
      const caching = createCaching()

      findRunning.mockRejectedValueOnce(new Error('GitHub is down'))

      await expect(caching.listReleases(PAGE)).rejects.toMatchObject({
        data: { code: 'upstream-unavailable' }
      })
      await expect(caching.listReleases(PAGE)).resolves.toMatchObject({
        environment: 'infradev'
      })
    })
  })

  describe('reading an environment while the registry is read', () => {
    let releaseRegistry
    let environmentRegistry

    function createWithSlowRegistry () {
      environmentRegistry = {
        getEnvironments: vi.fn(
          () =>
            new Promise((resolve) => {
              releaseRegistry = () => resolve(registry)
            })
        )
      }

      return create({ environmentRegistry })
    }

    test('starts the pin and what it runs without waiting for it', async () => {
      const slow = createWithSlowRegistry()
      const read = slow.getEnvironment('qa')

      await vi.waitFor(() => {
        expect(teamFileReader.getCurrentDocument).toHaveBeenCalledTimes(1)
        expect(findRunning).toHaveBeenCalledTimes(1)
      })
      expect(findRunning).toHaveBeenCalledWith(expect.anything(), 'qa')
      releaseRegistry()

      await expect(read).resolves.toMatchObject({
        name: 'qa',
        promotesFrom: 'infradev',
        sourceRunning: 'v0.12.0'
      })
    })

    test('reads the source environment once the registry is read', async () => {
      const slow = createWithSlowRegistry()
      const read = slow.getEnvironment('qa')

      await vi.waitFor(() => expect(findRunning).toHaveBeenCalledTimes(1))
      releaseRegistry()
      await read

      expect(findRunning.mock.calls.map(([, name]) => name).sort()).toEqual([
        'infradev',
        'qa'
      ])
    })

    test('fails with the registry, leaving no read unhandled', async () => {
      environmentRegistry = {
        getEnvironments: vi.fn(async () => {
          throw new Error('registry down')
        })
      }
      findRunning.mockRejectedValue(new Error('runs down'))

      await expect(
        create({ environmentRegistry }).getEnvironment('qa')
      ).rejects.toMatchObject({ data: { code: 'upstream-unavailable' } })
    })

    test('fails listing no environments when the registry fails', async () => {
      environmentRegistry = {
        getEnvironments: vi.fn(async () => {
          throw new Error('registry down')
        })
      }
      const none = create({
        environmentRegistry,
        settings: { ...SETTINGS, environments: [] }
      })

      await expect(none.listEnvironments()).rejects.toMatchObject({
        data: { code: 'upstream-unavailable' }
      })
    })
  })

  describe('resolving a deployment', () => {
    const CHOSEN = settingsTag(5)

    describe('reading the releases while the environment loads', () => {
      const params = {
        environment: 'qa',
        release: 'v0.11.0',
        settings: CHOSEN
      }

      test('asks for releases before the environment has loaded', async () => {
        const finishers = []
        findRunning.mockImplementation(
          () =>
            new Promise((resolve) => {
              finishers.push(() => resolve(null))
            })
        )

        const resolved = service.resolveDeployment(params)

        await vi.waitFor(() =>
          expect(releaseSource.listReleases).toHaveBeenCalledTimes(1)
        )
        expect(settingsSource.listReleases).not.toHaveBeenCalled()
        await vi.waitFor(() => expect(finishers.length).toBeGreaterThan(0))
        finishers.forEach((finish) => finish())

        await expect(resolved).resolves.toMatchObject({
          release: { tag: 'v0.11.0' },
          settings: CHOSEN
        })
      })

      test('reads nothing for an unconfigured environment', async () => {
        await expect(
          service.resolveDeployment({ ...params, environment: 'nope' })
        ).rejects.toMatchObject({ data: { code: 'environment-not-found' } })

        expect(releaseSource.listReleases).not.toHaveBeenCalled()
      })

      test('names the environment failure when both fail', async () => {
        findRunning.mockRejectedValue(new Error('runs down'))
        releaseSource.listReleases.mockRejectedValue(new Error('lists down'))

        await expect(service.resolveDeployment(params)).rejects.toMatchObject({
          data: { code: 'upstream-unavailable' }
        })
      })

      test('still reports the pin when a list cannot be read', async () => {
        const onPinRead = vi.fn()
        releaseSource.listReleases.mockRejectedValue(new Error('lists down'))

        await expect(
          service.resolveDeployment(params, { onPinRead })
        ).rejects.toMatchObject({ data: { code: 'upstream-unavailable' } })
        expect(onPinRead).toHaveBeenCalledWith(
          expect.objectContaining({ release: 'v0.10.0' })
        )
      })
    })

    test(
      'is the pin as read, the published release with its sha, the ' +
        'settings release with its commit and the order for the environment',
      async () => {
        // qa runs v0.10.0; infradev (its source) runs v0.12.0.
        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: CHOSEN
          })
        ).resolves.toEqual({
          environment: 'qa',
          pin: { release: 'v0.10.0', schemaVersion: 1, sha: 'blob-sha' },
          release: { tag: 'v0.11.0', sha: sha(11) },
          settings: CHOSEN,
          settingsSha: sha(1005),
          order: 'in-order',
          outOfOrder: false,
          settingsOrder: 'in-order',
          promotesFrom: 'infradev'
        })
        expect(settingsSource.isOnMain).toHaveBeenCalledWith(sha(1005))
      }
    )

    test.each([
      ['earlier than the pin’s settings', 5, 'rollback'],
      ['the pin’s own settings', 7, 'in-order'],
      ['newer than the pin’s settings', 9, 'in-order']
    ])(
      'says settingsOrder for settings %s, whatever the release (design ' +
        'F, Rollback)',
      async (_name, chosen, expected) => {
        pins.qa = pin('v0.10.0', {
          schemaVersion: 2,
          settings: settingsTag(7),
          settingsSha: sha(1007)
        })

        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.10.0',
            settings: settingsTag(chosen)
          })
        ).resolves.toMatchObject({
          order: 'in-order',
          outOfOrder: false,
          settingsOrder: expected
        })
      }
    )

    test(
      'says in-order settings when the pin holds none (schema 1)',
      async () => {
        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: settingsTag(1)
          })
        ).resolves.toMatchObject({ settingsOrder: 'in-order' })
      }
    )

    test(
      'is 404 settings-not-found for a settings release that is not ' +
        'published, after the release is found, asking nothing about main',
      async () => {
        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: 'v0.99.0'
          })
        ).rejects.toMatchObject({
          output: { statusCode: 404 },
          data: { code: 'settings-not-found' }
        })
        expect(settingsSource.isOnMain).not.toHaveBeenCalled()
      }
    )

    test(
      'is 404 settings-not-found for a settings release whose commit is ' +
        'not on main',
      async () => {
        settingsSource.isOnMain.mockResolvedValue(false)

        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: CHOSEN
          })
        ).rejects.toMatchObject({
          output: { statusCode: 404 },
          data: { code: 'settings-not-found' }
        })
      }
    )

    test('says release-not-found before it reads the settings', async () => {
      await expect(
        service.resolveDeployment({
          environment: 'qa',
          release: 'v9.9.9',
          settings: CHOSEN
        })
      ).rejects.toMatchObject({ data: { code: 'release-not-found' } })
      expect(settingsSource.listReleases).not.toHaveBeenCalled()
      expect(settingsSource.isOnMain).not.toHaveBeenCalled()
    })

    test.each([
      ['release-not-found', { release: 'v9.9.9', settings: CHOSEN }],
      ['settings-not-found', { release: 'v0.11.0', settings: 'v0.99.0' }]
    ])(
      'hands the pin it read to onPinRead before it refuses with %s, so ' +
        'the refusal can name what the pin held',
      async (code, asked) => {
        pins.qa = pin('v0.10.0', {
          schemaVersion: 2,
          settings: 'v0.4.0',
          settingsSha: sha(1004)
        })

        const onPinRead = vi.fn()

        await expect(
          service.resolveDeployment(
            { environment: 'qa', ...asked },
            { onPinRead }
          )
        ).rejects.toMatchObject({ data: { code } })
        expect(onPinRead).toHaveBeenCalledTimes(1)
        expect(onPinRead).toHaveBeenCalledWith(
          expect.objectContaining({ release: 'v0.10.0', settings: 'v0.4.0' })
        )
      }
    )

    test(
      'hands over a null pin for an environment with none, and never ' +
        'calls onPinRead for an environment that is not configured',
      async () => {
        pins.infradev = { document: null, sha: null }

        const onPinRead = vi.fn()

        await service.resolveDeployment(
          { environment: 'infradev', release: 'v0.1.0', settings: CHOSEN },
          { onPinRead }
        )
        expect(onPinRead).toHaveBeenCalledWith(null)

        onPinRead.mockClear()
        await expect(
          service.resolveDeployment(
            { environment: 'prod', release: 'v0.1.0', settings: CHOSEN },
            { onPinRead }
          )
        ).rejects.toMatchObject({ data: { code: 'environment-not-found' } })
        expect(onPinRead).not.toHaveBeenCalled()
      }
    )

    describe('when the tag is the settings the pin already names', () => {
      function pinnedAt (n, extra = {}) {
        pins.qa = pin('v0.10.0', {
          schemaVersion: 2,
          settings: settingsTag(n),
          settingsSha: sha(1000 + n),
          ...extra
        })
      }

      test(
        'carries the pin’s own commit, resolving nothing and asking ' +
          'nothing about main',
        async () => {
          pinnedAt(3)

          await expect(
            service.resolveDeployment({
              environment: 'qa',
              release: 'v0.11.0',
              settings: settingsTag(3)
            })
          ).resolves.toMatchObject({
            settings: settingsTag(3),
            settingsSha: sha(1003)
          })
          expect(settingsSource.listReleases).not.toHaveBeenCalled()
          expect(settingsSource.isOnMain).not.toHaveBeenCalled()
        }
      )

      test(
        'carries the pin’s commit even when the release is no longer ' +
          'published or on main (the pin is what the environment is on)',
        async () => {
          pinnedAt(3, { settingsSha: 'b'.repeat(40) })
          settingsSource.isOnMain.mockResolvedValue(false)
          settingsSource.listReleases.mockResolvedValue([])

          await expect(
            service.resolveDeployment({
              environment: 'qa',
              release: 'v0.11.0',
              settings: settingsTag(3)
            })
          ).resolves.toMatchObject({ settingsSha: 'b'.repeat(40) })
        }
      )

      test(
        'resolves the tag when the pin names the tag but holds no commit ' +
          'for it',
        async () => {
          pinnedAt(3, { settingsSha: undefined })

          await expect(
            service.resolveDeployment({
              environment: 'qa',
              release: 'v0.11.0',
              settings: settingsTag(3)
            })
          ).resolves.toMatchObject({ settingsSha: sha(1003) })
          expect(settingsSource.isOnMain).toHaveBeenCalledWith(sha(1003))
        }
      )

      test(
        'resolves another tag as any other, whatever the pin holds',
        async () => {
          pinnedAt(3)

          await expect(
            service.resolveDeployment({
              environment: 'qa',
              release: 'v0.11.0',
              settings: settingsTag(4)
            })
          ).resolves.toMatchObject({ settingsSha: sha(1004) })
          expect(settingsSource.isOnMain).toHaveBeenCalledWith(sha(1004))
        }
      )
    })

    test(
      'is 502 upstream-unavailable when it cannot be told whether the ' +
        'settings are on main',
      async () => {
        settingsSource.isOnMain.mockRejectedValue(new Error('GitHub is down'))

        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: CHOSEN
          })
        ).rejects.toMatchObject({
          output: { statusCode: 502 },
          data: { code: 'upstream-unavailable' }
        })
      }
    )

    test(
      'is 502 upstream-unavailable when the settings releases cannot be ' +
        'read',
      async () => {
        settingsSource.listReleases.mockRejectedValue(
          new Error('GitHub is down')
        )

        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: CHOSEN
          })
        ).rejects.toMatchObject({
          output: { statusCode: 502 },
          data: { code: 'upstream-unavailable' }
        })
      }
    )

    test(
      'a settings-only change, the release the pin names, is in order and ' +
        'not out of order, even over a pinned release that is out of order ' +
        'or behind what runs',
      async () => {
        // qa is pinned to v0.14.0 though infradev, its source, runs v0.12.0:
        // out of order.
        pins.qa = pin('v0.14.0')
        running.qa = { release: 'v0.10.0', deployedAt: null }

        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.14.0',
            settings: CHOSEN
          })
        ).resolves.toMatchObject({ order: 'in-order', outOfOrder: false })

        // infradev is pinned to v0.5.0 though it runs v0.12.0: a rollback.
        pins.infradev = pin('v0.5.0')

        await expect(
          service.resolveDeployment({
            environment: 'infradev',
            release: 'v0.5.0',
            settings: CHOSEN
          })
        ).resolves.toMatchObject({ order: 'in-order', outOfOrder: false })
      }
    )

    test(
      'says out of order for a release the environment before has not ' +
        'applied, and a rollback that is also out of order says both',
      async () => {
        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.14.0',
            settings: CHOSEN
          })
        ).resolves.toMatchObject({ order: 'out-of-order', outOfOrder: true })

        running.qa = { release: 'v0.13.0', deployedAt: null }
        running.infradev = { release: 'v0.5.0', deployedAt: null }

        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.8.0',
            settings: CHOSEN
          })
        ).resolves.toMatchObject({ order: 'rollback', outOfOrder: true })
      }
    )

    test(
      'finds a published release however far down the list it is',
      async () => {
        await expect(
          service.resolveDeployment({
            environment: 'infradev',
            release: 'v0.1.0',
            settings: CHOSEN
          })
        ).resolves.toMatchObject({
          release: { tag: 'v0.1.0', sha: sha(1) },
          order: 'rollback'
        })
      }
    )

    test('is the pin as null for an environment with no pin', async () => {
      pins.infradev = { document: null, sha: null }
      running.infradev = null

      await expect(
        service.resolveDeployment({
          environment: 'infradev',
          release: 'v0.1.0',
          settings: CHOSEN
        })
      ).resolves.toMatchObject({ pin: null, order: 'in-order' })
    })

    test(
      'is 404 release-not-found for a release that is not published',
      async () => {
        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v9.9.9',
            settings: CHOSEN
          })
        ).rejects.toMatchObject({
          output: { statusCode: 404 },
          data: { code: 'release-not-found' }
        })
      }
    )

    test(
      'is 404 environment-not-found for an environment that is not ' +
        'configured, reading no release',
      async () => {
        await expect(
          service.resolveDeployment({
            environment: 'prod',
            release: 'v0.1.0',
            settings: CHOSEN
          })
        ).rejects.toMatchObject({ data: { code: 'environment-not-found' } })
        expect(releaseSource.listReleases).not.toHaveBeenCalled()
      }
    )

    test(
      'is 502 upstream-unavailable when the releases cannot be read',
      async () => {
        releaseSource.listReleases.mockRejectedValue(
          new Error('GitHub is down')
        )

        await expect(
          service.resolveDeployment({
            environment: 'qa',
            release: 'v0.11.0',
            settings: CHOSEN
          })
        ).rejects.toMatchObject({
          output: { statusCode: 502 },
          data: { code: 'upstream-unavailable' }
        })
      }
    )
  })

  describe('the release floor at every pin schema', () => {
    function atSchema2 (release) {
      pins.infradev = pin(release, {
        schemaVersion: 2,
        settings: 'a'.repeat(40)
      })
      running.infradev = { release, deployedAt: null }
    }

    function accepting (...tags) {
      releaseSource.acceptsPinSchema.mockImplementation(async (tag) =>
        tags.includes(tag)
      )
    }

    test(
      'a schema 1 environment leaves out the releases whose pin schema ' +
        'does not accept 2, asking for schema 2',
      async () => {
        accepting('v0.14.0', 'v0.13.0', 'v0.12.0')

        const result = await service.listReleases({
          environment: 'infradev',
          limit: 18
        })

        expect(result.releases.map(({ tag }) => tag)).toEqual([
          'v0.14.0',
          'v0.13.0',
          'v0.12.0'
        ])
        expect(releaseSource.acceptsPinSchema).toHaveBeenCalledWith(
          'v0.14.0',
          2
        )
        expect(result.hasMore).toBe(false)
      }
    )

    test(
      'an environment with no pin leaves out the releases whose pin ' +
        'schema does not accept 2',
      async () => {
        pins.infradev = { document: null, sha: null }
        accepting('v0.14.0', 'v0.13.0')

        const result = await service.listReleases({
          environment: 'infradev',
          limit: 18
        })

        expect(result.releases.map(({ tag }) => tag)).toEqual([
          'v0.14.0',
          'v0.13.0'
        ])
      }
    )

    test(
      'does not offer the release a schema 1 environment runs when it is ' +
        'before the floor, and keeps the pinned one',
      async () => {
        accepting('v0.14.0', 'v0.13.0')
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
      }
    )

    test(
      'a schema 2 environment leaves out the releases whose pin schema ' +
        'does not accept 2, asking for schema 2',
      async () => {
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
        expect(releaseSource.acceptsPinSchema).toHaveBeenCalledWith(
          'v0.14.0',
          2
        )
      }
    )

    test(
      'keeps the pinned release even when its own pin schema does not ' +
        'accept 2 (it is what the environment is on)',
      async () => {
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
      }
    )

    test(
      'does not offer the release the environment runs when it is before ' +
        'the floor',
      async () => {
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
      }
    )

    test(
      'offers the release the environment runs when it is at or above the ' +
        'floor but beyond the page',
      async () => {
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
      }
    )

    test(
      'pages over the eligible releases only, and stops reading pin ' +
        'schemas once it knows there are more',
      async () => {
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
      }
    )

    test(
      'hasMore is false when the releases left over are all below the ' +
        'floor',
      async () => {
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
      }
    )

    test(
      'a pin schema that cannot be read is 502 upstream-unavailable, ' +
        'never a shorter list',
      async () => {
        releaseSource.acceptsPinSchema.mockRejectedValue(new Error('down'))
        atSchema2('v0.12.0')

        await expect(
          service.listReleases({ environment: 'infradev', limit: 6 })
        ).rejects.toMatchObject({ data: { code: 'upstream-unavailable' } })
      }
    )

    test(
      'with every release accepting 2, an environment with no pin lists ' +
        'them all',
      async () => {
        pins.infradev = { document: null, sha: null }

        const result = await service.listReleases({
          environment: 'infradev',
          limit: 18
        })

        expect(result.releases).toHaveLength(14)
      }
    )
  })

  describe('listing the settings releases', () => {
    function atSettings (n, extra = {}) {
      pins.infradev = pin('v0.12.0', {
        schemaVersion: 2,
        settings: settingsTag(n),
        settingsSha: sha(1000 + n),
        ...extra
      })
    }

    async function list (params = {}) {
      return service.listSettings({ environment: 'infradev', ...params })
    }

    const tagsOf = ({ settings }) => settings.map(({ tag }) => tag)

    test(
      'has the shape of the contract: the pinned and running settings ' +
        'with their commits, the releases newest first and hasMore',
      async () => {
        atSettings(12)
        running.infradev = {
          release: 'v0.12.0',
          settings: runsSettings(13),
          deployedAt: null
        }

        const result = await list()

        expect(result).toEqual({
          environment: 'infradev',
          pinned: { settings: settingsTag(12), settingsSha: sha(1012) },
          runs: { settings: settingsTag(13), settingsSha: sha(1013) },
          settings: expect.any(Array),
          hasMore: true
        })
        expect(Object.keys(result.settings[0]).sort()).toEqual([
          'current',
          'order',
          'publishedAt',
          'runs',
          'sha',
          'tag'
        ])
        expect(result.settings[0]).toEqual({
          ...SETTINGS_RELEASES[0],
          current: false,
          runs: false,
          order: 'in-order'
        })
      }
    )

    test(
      'marks a release earlier than the pin’s settings a rollback and the ' +
        'pin’s own and newer ones in order, by version',
      async () => {
        atSettings(10)

        const { settings } = await list({ limit: 18 })

        expect(
          settings.map(({ tag, order }) => [tag, order]).slice(3, 6)
        ).toEqual([
          [settingsTag(11), 'in-order'],
          [settingsTag(10), 'in-order'],
          [settingsTag(9), 'rollback']
        ])
        expect(
          settings.filter(({ order }) => order === 'rollback')
        ).toHaveLength(9)
      }
    )

    test(
      'marks every release in order when the pin holds no settings',
      async () => {
        const { settings } = await list()

        expect(settings.every(({ order }) => order === 'in-order')).toBe(true)
      }
    )

    test(
      'lists the 6 newest by version by default, and says there are more, ' +
        'reading the source once and asking nothing about main',
      async () => {
        const result = await list()

        expect(tagsOf(result)).toEqual(
          SETTINGS_RELEASES.slice(0, 6).map(({ tag }) => tag)
        )
        expect(result.hasMore).toBe(true)
        expect(settingsSource.listReleases).toHaveBeenCalledTimes(1)
        expect(settingsSource.isOnMain).not.toHaveBeenCalled()
      }
    )

    test(
      'sorts by version, not by the order the source lists them in, so ' +
        'v0.10.0 comes before v0.9.0',
      async () => {
        const published = ['v0.9.0', 'v0.10.0', 'v0.2.1', 'v0.2.0', 'v0.11.0']

        settingsSource.listReleases.mockResolvedValue(
          published.map((tag, at) => ({
            tag,
            sha: sha(2000 + at),
            publishedAt: new Date(Date.UTC(2026, 9, 1 + at)).toISOString()
          }))
        )

        expect(tagsOf(await list())).toEqual([
          'v0.11.0',
          'v0.10.0',
          'v0.9.0',
          'v0.2.1',
          'v0.2.0'
        ])
      }
    )

    test(
      'lists the 12 and then all 14 after Show more, hasMore false at the ' +
        'end',
      async () => {
        expect((await list({ limit: 12 })).settings).toHaveLength(12)
        expect((await list({ limit: 12 })).hasMore).toBe(true)

        const all = await list({ limit: 18 })

        expect(all.settings).toHaveLength(14)
        expect(all.hasMore).toBe(false)
      }
    )

    test(
      'has no pinned or running settings for a schema 1 pin and a run ' +
        'with none, and marks no release',
      async () => {
        const result = await list()

        expect(result.pinned).toEqual({ settings: null, settingsSha: null })
        expect(result.runs).toBeNull()
        expect(
          result.settings.some(({ current, runs }) => current || runs)
        ).toBe(false)
      }
    )

    test('has no pinned settings for an environment with no pin', async () => {
      pins.infradev = { document: null, sha: null }

      expect((await list()).pinned).toEqual({
        settings: null,
        settingsSha: null
      })
    })

    test(
      'marks the pinned release current and the one that runs as running, ' +
        'within the page',
      async () => {
        atSettings(13)
        running.infradev = {
          release: 'v0.12.0',
          settings: runsSettings(11),
          deployedAt: null
        }

        const { settings } = await list()

        expect(
          settings.filter(({ current }) => current).map(({ tag }) => tag)
        ).toEqual([settingsTag(13)])
        expect(
          settings.filter(({ runs }) => runs).map(({ tag }) => tag)
        ).toEqual([settingsTag(11)])
      }
    )

    test(
      'lists the pinned release when it is outside the page, in its place ' +
        'by version, with the commit the source holds',
      async () => {
        atSettings(3)

        const { settings, hasMore } = await list()

        expect(settings.map(({ tag }) => tag)).toEqual([
          ...SETTINGS_RELEASES.slice(0, 6).map(({ tag }) => tag),
          settingsTag(3)
        ])
        expect(settings.at(-1)).toEqual({
          ...settingsRelease(3),
          current: true,
          runs: false,
          order: 'in-order'
        })
        expect(hasMore).toBe(true)
      }
    )

    test(
      'lists the pinned release with the pin’s commit and no date when it ' +
        'is no longer published, never leaving it out',
      async () => {
        pins.infradev = pin('v0.12.0', {
          schemaVersion: 2,
          settings: 'v0.99.0',
          settingsSha: 'c'.repeat(40)
        })

        const { settings } = await list()

        expect(settings[0]).toEqual({
          tag: 'v0.99.0',
          sha: 'c'.repeat(40),
          publishedAt: null,
          current: true,
          runs: false,
          order: 'in-order'
        })
      }
    )

    test(
      'leaves a pinned settings value that is not a release tag out of ' +
        'the list, and reports it as pinned',
      async () => {
        pins.infradev = pin('v0.12.0', {
          schemaVersion: 2,
          settings: 'e'.repeat(40),
          settingsSha: 'e'.repeat(40)
        })

        const result = await list()

        expect(result.pinned.settings).toBe('e'.repeat(40))
        expect(result.settings).toHaveLength(6)
        expect(result.settings.some(({ current }) => current)).toBe(false)
      }
    )

    test(
      'lists the release the environment runs when it is outside the ' +
        'page, once',
      async () => {
        atSettings(14)
        running.infradev = {
          release: 'v0.12.0',
          settings: runsSettings(2),
          deployedAt: null
        }

        const { settings } = await list()

        expect(settings.at(-1)).toEqual({
          ...settingsRelease(2),
          current: false,
          runs: true,
          order: 'rollback'
        })
      }
    )

    test(
      'does not list the release that runs when it is no longer published ' +
        'and is not the pin’s: the POST would refuse it with ' +
        'settings-not-found',
      async () => {
        running.infradev = {
          release: 'v0.12.0',
          settings: { tag: 'v0.98.0', sha: 'd'.repeat(40) },
          deployedAt: null
        }

        const result = await list()

        expect(tagsOf(result)).not.toContain('v0.98.0')
        expect(result.settings.some(({ runs }) => runs)).toBe(false)
        expect(result.runs).toEqual({
          settings: 'v0.98.0',
          settingsSha: 'd'.repeat(40)
        })
      }
    )

    test(
      'lists the pin’s unpublished settings as current, with its commit ' +
        'and no date, even when the run reports other unpublished settings',
      async () => {
        pins.infradev = pin('v0.12.0', {
          schemaVersion: 2,
          settings: 'v0.99.0',
          settingsSha: 'c'.repeat(40)
        })
        running.infradev = {
          release: 'v0.12.0',
          settings: { tag: 'v0.98.0', sha: 'd'.repeat(40) },
          deployedAt: null
        }

        const { settings } = await list()

        expect(
          settings.filter(({ publishedAt }) => publishedAt === null)
        ).toEqual([
          {
            tag: 'v0.99.0',
            sha: 'c'.repeat(40),
            publishedAt: null,
            current: true,
            runs: false,
            order: 'in-order'
          }
        ])
      }
    )

    test(
      'lists the pin’s unpublished settings once, marked as running too, ' +
        'when the run reports the same tag',
      async () => {
        pins.infradev = pin('v0.12.0', {
          schemaVersion: 2,
          settings: 'v0.99.0',
          settingsSha: 'c'.repeat(40)
        })
        running.infradev = {
          release: 'v0.12.0',
          settings: { tag: 'v0.99.0', sha: 'c'.repeat(40) },
          deployedAt: null
        }

        const { settings } = await list()

        expect(settings.filter(({ tag }) => tag === 'v0.99.0')).toEqual([
          {
            tag: 'v0.99.0',
            sha: 'c'.repeat(40),
            publishedAt: null,
            current: true,
            runs: true,
            order: 'in-order'
          }
        ])
      }
    )

    test(
      'lists a release that is both ' +
        'pinned and running once, marked ' +
        'both',
      async () => {
        atSettings(2)
        running.infradev = {
          release: 'v0.12.0',
          settings: runsSettings(2),
          deployedAt: null
        }

        const { settings } = await list()

        expect(settings.filter(({ tag }) => tag === settingsTag(2))).toEqual([
          {
            ...settingsRelease(2),
            current: true,
            runs: true,
            order: 'in-order'
          }
        ])
      }
    )

    test(
      'hasMore is false when the only release not in the page is the ' +
        'pinned one, which is listed anyway',
      async () => {
        settingsSource.listReleases.mockResolvedValue(
          SETTINGS_RELEASES.slice(0, 7)
        )
        atSettings(8)

        const { settings, hasMore } = await list()

        expect(settings).toHaveLength(7)
        expect(hasMore).toBe(false)
      }
    )

    test(
      'lists an include that is published and outside the page, once, in ' +
        'its place',
      async () => {
        const { settings } = await list({ include: settingsTag(4) })

        expect(tagsOf({ settings })).toEqual([
          ...SETTINGS_RELEASES.slice(0, 6).map(({ tag }) => tag),
          settingsTag(4)
        ])
        expect(settings.at(-1)).toMatchObject({ current: false, runs: false })
        expect(settingsSource.isOnMain).not.toHaveBeenCalled()
      }
    )

    test(
      'leaves out an include that is not published: the answer is the one ' +
        'with no include, and the same call with a published include lists ' +
        'it',
      async () => {
        const plain = await list()
        const unpublished = await list({ include: 'v0.99.0' })
        const published = await list({ include: settingsTag(4) })

        expect(unpublished).toEqual(plain)
        expect(tagsOf(unpublished)).not.toContain('v0.99.0')
        expect(unpublished.hasMore).toBe(true)
        expect(tagsOf(published)).toEqual([...tagsOf(plain), settingsTag(4)])
      }
    )

    test(
      'hasMore is false when the only release past the page is the ' +
        'include, which is listed beside it',
      async () => {
        settingsSource.listReleases.mockResolvedValue(
          SETTINGS_RELEASES.slice(0, 7)
        )

        const { settings, hasMore } = await list({ include: settingsTag(8) })

        expect(tagsOf({ settings })).toHaveLength(7)
        expect(settings.at(-1).tag).toBe(settingsTag(8))
        expect(hasMore).toBe(false)
      }
    )

    test(
      'hasMore is false when the only release past the page is the one ' +
        'that runs, which is listed beside it',
      async () => {
        settingsSource.listReleases.mockResolvedValue(
          SETTINGS_RELEASES.slice(0, 7)
        )
        running.infradev = {
          release: 'v0.12.0',
          settings: runsSettings(8),
          deployedAt: null
        }

        const { settings, hasMore } = await list()

        expect(settings).toHaveLength(7)
        expect(settings.at(-1)).toMatchObject({
          tag: settingsTag(8),
          runs: true
        })
        expect(hasMore).toBe(false)
      }
    )

    test(
      'hasMore stays true when a release past the page is listed beside ' +
        'it and another follows',
      async () => {
        settingsSource.listReleases.mockResolvedValue(
          SETTINGS_RELEASES.slice(0, 8)
        )

        const { settings, hasMore } = await list({ include: settingsTag(8) })

        expect(settings).toHaveLength(7)
        expect(hasMore).toBe(true)
      }
    )

    test(
      'lists an include that is already in the page or is the pinned ' +
        'release once',
      async () => {
        atSettings(3)

        const inPage = await list({ include: settingsTag(13) })
        const pinned = await list({ include: settingsTag(3) })

        expect(
          inPage.settings.filter(({ tag }) => tag === settingsTag(13))
        ).toHaveLength(1)
        expect(
          pinned.settings.filter(({ tag }) => tag === settingsTag(3))
        ).toHaveLength(1)
        expect(inPage.settings).toHaveLength(7)
        expect(pinned.settings).toHaveLength(7)
      }
    )

    test.each([0, 7, 5, -6, 1.5, 'x', null])(
      'is 400 invalid-request for a limit of %j, before anything is read',
      async (limit) => {
        await expect(list({ limit })).rejects.toMatchObject({
          output: { statusCode: 400 },
          data: { code: 'invalid-request' }
        })
        expect(settingsSource.listReleases).not.toHaveBeenCalled()
        expect(teamFileReader.getCurrentDocument).not.toHaveBeenCalled()
      }
    )

    test.each(['a'.repeat(40), 'main', 'v1', 'v1.0.0-rc.1', '1.0.0', '', null])(
      'is 400 invalid-request for an include of %j, which is not a ' +
        'release tag, before anything is read',
      async (include) => {
        await expect(list({ include })).rejects.toMatchObject({
          output: { statusCode: 400 },
          data: { code: 'invalid-request' }
        })
        expect(settingsSource.listReleases).not.toHaveBeenCalled()
        expect(teamFileReader.getCurrentDocument).not.toHaveBeenCalled()
      }
    )

    test.each(['sandbox', '../infradev', ''])(
      'is 404 environment-not-found for %j, before the settings are read',
      async (environment) => {
        await expect(list({ environment })).rejects.toMatchObject({
          output: { statusCode: 404 },
          data: { code: 'environment-not-found' }
        })
        expect(settingsSource.listReleases).not.toHaveBeenCalled()
      }
    )

    test(
      'is 502 upstream-unavailable, never a shorter list, when the ' +
        'settings releases cannot be read',
      async () => {
        settingsSource.listReleases.mockRejectedValue(new Error('down'))

        await expect(list()).rejects.toMatchObject({
          output: { statusCode: 502 },
          data: { code: 'upstream-unavailable' }
        })
      }
    )

    test(
      'lets a coded error from the settings source through unchanged',
      async () => {
        const coded = Object.assign(new Error('x'), {
          isBoom: true,
          data: { code: 'upstream-unavailable' },
          output: { statusCode: 502 }
        })

        settingsSource.listReleases.mockRejectedValue(coded)

        await expect(list()).rejects.toBe(coded)
      }
    )
  })
})
