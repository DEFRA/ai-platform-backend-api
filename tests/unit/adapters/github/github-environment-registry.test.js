import nock from 'nock'

import { silentFetch } from '../../../fixtures/github-api.js'

// The repo's global test setup (.vite/setup-files.js) replaces global.fetch
// with vitest-fetch-mock for every file - undo that here so nock, which
// intercepts at the undici level, actually sees Octokit's requests.
const realFetch = globalThis.fetch

beforeAll(() => {
  vi.stubGlobal('fetch', realFetch)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const { createGithubEnvironmentRegistry } =
  await import('../../../../src/adapters/github/github-environment-registry.js')
const { Octokit } = await import('octokit')

const GITHUB_API = 'https://api.github.com'
const REPO = 'DEFRA/ai-platform-environments'
const REGISTRY_PATH = `/repos/${REPO}/contents/registry.json`

function registryFile (registry) {
  return {
    sha: 'blob-sha',
    encoding: 'base64',
    content: Buffer.from(JSON.stringify(registry)).toString('base64')
  }
}

function createRegistry (options = {}) {
  return createGithubEnvironmentRegistry({
    repo: REPO,
    createClient: () =>
      new Octokit({ auth: 'fake-token', request: { retries: 0 } }),
    ...options
  })
}

describe('the GitHub environment registry', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test('allows a registry read to take longer than five seconds', async () => {
    nock(GITHUB_API)
      .get(REGISTRY_PATH)
      .query({ ref: 'main' })
      .delay(5100)
      .reply(200, registryFile({ environments: [{ name: 'infradev' }] }))

    await expect(createRegistry().getEnvironments()).resolves.toEqual([
      { name: 'infradev', promotesFrom: null }
    ])
  }, 10000)

  test(
    'asks for a token scoped to the environments repository with contents ' +
      'read only, when first used',
    async () => {
      const createClient = vi.fn(
        () => new Octokit({ auth: 'fake-token', request: { retries: 0 } })
      )
      const registry = createGithubEnvironmentRegistry({
        repo: REPO,
        createClient
      })

      expect(createClient).not.toHaveBeenCalled()

      nock(GITHUB_API)
        .get(REGISTRY_PATH)
        .query({ ref: 'main' })
        .reply(200, registryFile({ environments: [] }))
      await registry.getEnvironments()

      expect(createClient.mock.calls).toEqual([
        [
          {
            repositoryNames: ['ai-platform-environments'],
            permissions: { contents: 'read' }
          }
        ]
      ])
    }
  )

  test(
    'reads registry.json on main: each environment with its promotesFrom, ' +
      'or null when it has none',
    async () => {
      nock(GITHUB_API)
        .get(REGISTRY_PATH)
        .query({ ref: 'main' })
        .reply(
          200,
          registryFile({
            schemaVersion: 1,
            environments: [
              { name: 'infradev', autoPin: true },
              { name: 'sandbox', promotesFrom: 'infradev' }
            ]
          })
        )

      await expect(createRegistry().getEnvironments()).resolves.toEqual([
        { name: 'infradev', promotesFrom: null },
        { name: 'sandbox', promotesFrom: 'infradev' }
      ])
    }
  )

  test.each([
    ['a 404', (it) => it.reply(404, {})],
    ['a 5xx', (it) => it.reply(503, {})],
    ['a dropped connection', (it) => it.replyWithError('socket hang up')],
    [
      'a file with no environments list',
      (it) => it.reply(200, registryFile({}))
    ],
    [
      'an entry with no name',
      (it) => it.reply(200, registryFile({ environments: [{}] }))
    ],
    [
      'an entry that is not an object',
      (it) => it.reply(200, registryFile({ environments: ['infradev'] }))
    ],
    [
      'an entry that is null',
      (it) => it.reply(200, registryFile({ environments: [null] }))
    ],
    [
      'a name that is not an environment name',
      (it) =>
        it.reply(
          200,
          registryFile({ environments: [{ name: '../../etc/passwd' }] })
        )
    ],
    [
      'a name that is not a string',
      (it) => it.reply(200, registryFile({ environments: [{ name: 7 }] }))
    ],
    [
      'a promotesFrom that is a path',
      (it) =>
        it.reply(
          200,
          registryFile({
            environments: [
              { name: 'qa', promotesFrom: '../ai-platform-tenants/x' }
            ]
          })
        )
    ],
    [
      'a promotesFrom that is not a string',
      (it) =>
        it.reply(
          200,
          registryFile({
            environments: [{ name: 'qa', promotesFrom: { $ne: null } }]
          })
        )
    ]
  ])('is refused as 502 upstream-unavailable on %s', async (_name, answer) => {
    answer(nock(GITHUB_API).get(REGISTRY_PATH).query(true))

    await expect(createRegistry().getEnvironments()).rejects.toMatchObject({
      isBoom: true,
      output: { statusCode: 502 },
      data: { code: 'upstream-unavailable' }
    })
  })

  // GitHub never answers, so the call settles only when the registry's own
  // timeout aborts it: no timer to race, and no HTTP mock cutting a response
  // short (undici asserts on that and fails the run with an unhandled error).
  test(
    'is refused as 502 upstream-unavailable when GitHub never answers ' +
      'within the timeout',
    async () => {
      const registry = createRegistry({
        timeoutMs: 10,
        createClient: () =>
          new Octokit({
            auth: 'fake-token',
            request: { retries: 0, fetch: silentFetch }
          })
      })

      await expect(registry.getEnvironments()).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )
})
