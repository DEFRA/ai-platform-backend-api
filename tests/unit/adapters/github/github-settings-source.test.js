import nock from 'nock'

import { comparison, silentFetch } from '../../../fixtures/github-api.js'
import {
  describeReleaseSourceContract
} from '../../../fixtures/release-source-contract.js'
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

const { createGithubSettingsSource } =
  await import('../../../../src/adapters/github/github-settings-source.js')
const { createConditionalReader } =
  await import('../../../../src/adapters/github/github-conditional-reader.js')
const { withObservedCalls } =
  await import('../../../fixtures/observed-calls.js')
const { Octokit } = await import('octokit')

const GITHUB_API = 'https://api.github.com'
const REPO = 'DEFRA/ai-platform-environments'
const RELEASES_PATH = `/repos/${REPO}/releases`
const TAGS_PATH = `/repos/${REPO}/tags`

function sha (n) {
  return n.toString(16).padStart(40, '0')
}

function release (tag, publishedAt, extra = {}) {
  return {
    tag_name: tag,
    published_at: publishedAt,
    draft: false,
    prerelease: false,
    ...extra
  }
}

function tag (name, n) {
  return { name, commit: { sha: sha(n) } }
}

const PUBLISHED = [
  release('v0.3.0', '2026-11-03T10:00:00Z'),
  release('v0.2.0', '2026-11-02T10:00:00Z'),
  release('v0.1.0', '2026-11-01T10:00:00Z')
]
const TAGS = [tag('v0.3.0', 3), tag('v0.2.0', 2), tag('v0.1.0', 1)]

function mockLists ({ releases = PUBLISHED, tags = TAGS, headers } = {}) {
  nock(GITHUB_API)
    .get(RELEASES_PATH)
    .query({ per_page: '100', page: '1' })
    .reply(200, releases, headers?.releases)
  nock(GITHUB_API)
    .get(TAGS_PATH)
    .query({ per_page: '100', page: '1' })
    .reply(200, tags, headers?.tags)
}

function createSource (options = {}) {
  return createGithubSettingsSource({
    repo: REPO,
    createClient: () =>
      new Octokit({ auth: 'fake-token', request: { retries: 0 } }),
    ...options
  })
}

// A GitHub that never answers: the call settles only when the signal the
// source gives it aborts (see the release source's test).
function createSourceOfSilentGithub (timeoutMs) {
  return createSource({
    timeoutMs,
    createClient: () =>
      new Octokit({
        auth: 'fake-token',
        request: { retries: 0, fetch: silentFetch }
      })
  })
}

const upstreamUnavailable = {
  isBoom: true,
  output: { statusCode: 502 },
  data: { code: 'upstream-unavailable' }
}

describeReleaseSourceContract('settings, GitHub', () => createSource(), {
  withPinSchema: false,
  withOnMain: true,
  arrange: () => {
    nock.cleanAll()
    mockLists()
    nock(GITHUB_API)
      .get(`/repos/${REPO}/compare/${sha(3)}...main`)
      .query({ per_page: '1' })
      .reply(200, comparison('ahead'))
    nock(GITHUB_API)
      .get(`/repos/${REPO}/compare/${'f'.repeat(40)}...main`)
      .query({ per_page: '1' })
      .reply(404, { message: 'Not Found' })
  }
})

describe('listing releases from the GitHub settings source', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test(
    'asks for one token scoped to the environments repository with ' +
      'contents read only, when first used, for the list and the compare ' +
      'alike',
    async () => {
      const createClient = vi.fn(
        () => new Octokit({ auth: 'fake-token', request: { retries: 0 } })
      )
      const source = createGithubSettingsSource({ repo: REPO, createClient })

      expect(createClient).not.toHaveBeenCalled()

      mockLists()
      await source.listReleases()
      nock(GITHUB_API)
        .get(`/repos/${REPO}/compare/${sha(3)}...main`)
        .query({ per_page: '1' })
        .reply(200, comparison('ahead'))
      await source.isOnMain(sha(3))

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
    'reads the repository the platform config names for the environments ' +
      'when none is given',
    async () => {
      mockLists()

      await expect(
        createGithubSettingsSource({
          createClient: () =>
            new Octokit({ auth: 'fake-token', request: { retries: 0 } })
        }).listReleases()
      ).resolves.toHaveLength(3)
    }
  )

  test(
    'returns each published settings release with the commit its tag ' +
      'points at, newest published first',
    async () => {
      mockLists({ releases: [PUBLISHED[2], PUBLISHED[0], PUBLISHED[1]] })

      await expect(createSource().listReleases()).resolves.toEqual([
        { tag: 'v0.3.0', sha: sha(3), publishedAt: '2026-11-03T10:00:00.000Z' },
        { tag: 'v0.2.0', sha: sha(2), publishedAt: '2026-11-02T10:00:00.000Z' },
        { tag: 'v0.1.0', sha: sha(1), publishedAt: '2026-11-01T10:00:00.000Z' }
      ])
    }
  )

  test(
    'leaves out drafts, pre-releases, tags that are not vX.Y.Z, ' +
      'unpublished releases and releases whose tag is missing',
    async () => {
      mockLists({
        releases: [
          release('v0.9.0', '2026-11-09T10:00:00Z', { draft: true }),
          release('v0.8.0', '2026-11-08T10:00:00Z', { prerelease: true }),
          release('v0.7.0-rc.1', '2026-11-07T10:00:00Z'),
          release('v0.6.0', null),
          release('v0.5.0', '2026-11-05T10:00:00Z'),
          ...PUBLISHED
        ],
        tags: [
          tag('v0.9.0', 9),
          tag('v0.8.0', 8),
          tag('v0.7.0-rc.1', 7),
          tag('v0.6.0', 6),
          ...TAGS
        ]
      })

      expect((await createSource().listReleases()).map((r) => r.tag)).toEqual([
        'v0.3.0',
        'v0.2.0',
        'v0.1.0'
      ])
    }
  )

  test(
    'is not a release source of infra: it reads the pin schema of no ' +
      'release',
    () => {
      expect(Object.keys(createSource()).sort()).toEqual([
        'isOnMain',
        'listReleases'
      ])
    }
  )

  test(
    'revalidates with the last ETag ' +
      'and reuses the cached lists on a ' +
      '304',
    async () => {
      const source = createSource({ reader: createConditionalReader() })

      mockLists({
        headers: {
          releases: { etag: '"releases-1"' },
          tags: { etag: '"tags-1"' }
        }
      })

      const first = await source.listReleases()
      const revalidated = []

      for (const [path, etag] of [
        [RELEASES_PATH, '"releases-1"'],
        [TAGS_PATH, '"tags-1"']
      ]) {
        nock(GITHUB_API)
          .get(path)
          .query({ per_page: '100', page: '1' })
          .matchHeader('if-none-match', (value) => {
            revalidated.push(value)
            return value === etag
          })
          .reply(304)
      }

      await expect(source.listReleases()).resolves.toEqual(first)
      expect(revalidated.sort()).toEqual(['"releases-1"', '"tags-1"'])
    }
  )

  test.each([
    ['a 5xx on the releases list', (it) => it.reply(503, {})],
    ['a dropped connection', (it) => it.replyWithError('socket hang up')],
    ['a rate limit', (it) => it.reply(429, {}, { 'retry-after': '60' })]
  ])(
    'is refused as 502 upstream-unavailable, never a shorter list, on %s',
    async (_name, answer) => {
      answer(nock(GITHUB_API).get(RELEASES_PATH).query(true))
      nock(GITHUB_API).get(TAGS_PATH).query(true).reply(200, TAGS)

      await expect(createSource().listReleases()).rejects.toMatchObject(
        upstreamUnavailable
      )
    }
  )

  test(
    'is refused as 502 upstream-unavailable when GitHub never answers ' +
      'within the timeout',
    async () => {
      await expect(
        createSourceOfSilentGithub(10).listReleases()
      ).rejects.toMatchObject(upstreamUnavailable)
    }
  )
})

describe('checking a commit is on main in the GitHub settings source', () => {
  const COMPARE = `/repos/${REPO}/compare/${sha(5)}...main`
  const compareLine = (lines) =>
    lines.find(({ event }) => event.action === 'github.compare.get')

  afterEach(() => {
    nock.cleanAll()
  })

  test.each([
    ['ahead', true],
    ['identical', true],
    ['behind', false],
    ['diverged', false]
  ])(
    'the compare of the commit to main being %s is %s',
    async (status, expected) => {
      nock(GITHUB_API)
        .get(COMPARE)
        .query({ per_page: '1' })
        .reply(200, comparison(status))

      await expect(createSource().isOnMain(sha(5))).resolves.toBe(expected)
    }
  )

  test.each([404, 422])(
    'a commit GitHub answers %d for is not on main',
    async (status) => {
      nock(GITHUB_API)
        .get(COMPARE)
        .query({ per_page: '1' })
        .reply(status, { message: 'Not Found' })

      await expect(createSource().isOnMain(sha(5))).resolves.toBe(false)
    }
  )

  test.each([404, 422])(
    'does not count the %d for a commit GitHub does not hold as a failed call',
    async (status) => {
      nock(GITHUB_API)
        .get(COMPARE)
        .query({ per_page: '1' })
        .reply(status, { message: 'Not Found' })

      const { lines, collector } = await withObservedCalls(() =>
        createSource().isOnMain(sha(5))
      )

      expect(compareLine(lines)).toMatchObject({
        event: { outcome: 'success' },
        http: { response: { status_code: status } }
      })
      expect(collector.summary().outcome).toBe('success')
    }
  )

  test('counts a 5xx on the compare as a failed call', async () => {
    nock(GITHUB_API).get(COMPARE).query({ per_page: '1' }).reply(503, {})

    const { lines } = await withObservedCalls(() =>
      createSource()
        .isOnMain(sha(5))
        .catch(() => {})
    )

    expect(compareLine(lines)).toMatchObject({
      event: { outcome: 'failure', reason: 'http_error' },
      http: { response: { status_code: 503 } }
    })
  })

  test('keeps the answer that a commit is on main', async () => {
    const source = createSource()

    nock(GITHUB_API)
      .get(COMPARE)
      .query({ per_page: '1' })
      .reply(200, comparison('ahead'))

    await expect(source.isOnMain(sha(5))).resolves.toBe(true)
    await expect(source.isOnMain(sha(5))).resolves.toBe(true)
  })

  test.each([
    ['behind', (it) => it.reply(200, comparison('behind'))],
    ['unknown to GitHub', (it) => it.reply(404, { message: 'Not Found' })]
  ])(
    'asks again about a commit found %s, as it can reach main later',
    async (_name, notYet) => {
      const source = createSource()

      notYet(nock(GITHUB_API).get(COMPARE).query({ per_page: '1' }))
      await expect(source.isOnMain(sha(5))).resolves.toBe(false)

      nock(GITHUB_API)
        .get(COMPARE)
        .query({ per_page: '1' })
        .reply(200, comparison('ahead'))
      await expect(source.isOnMain(sha(5))).resolves.toBe(true)
    }
  )

  test.each([
    ['a 5xx', (it) => it.reply(503, {})],
    ['a dropped connection', (it) => it.replyWithError('socket hang up')],
    ['a rate limit', (it) => it.reply(429, {}, { 'retry-after': '60' })]
  ])(
    'is refused as 502 upstream-unavailable, never a guess, on %s',
    async (_name, answer) => {
      answer(nock(GITHUB_API).get(COMPARE).query(true))

      await expect(createSource().isOnMain(sha(5))).rejects.toMatchObject(
        upstreamUnavailable
      )
    }
  )

  test(
    'is refused as 502 upstream-unavailable when GitHub never answers ' +
      'within the timeout',
    async () => {
      await expect(
        createSourceOfSilentGithub(10).isOnMain(sha(5))
      ).rejects.toMatchObject(upstreamUnavailable)
    }
  )

  test.each(['main', 'v1.0.0', 'A'.repeat(40), '../x', undefined])(
    'refuses %s as a commit before any request is made',
    async (value) => {
      const createClient = vi.fn()

      await expect(
        createGithubSettingsSource({ repo: REPO, createClient }).isOnMain(value)
      ).rejects.toThrow(TypeError)
      expect(createClient).not.toHaveBeenCalled()
    }
  )
})
