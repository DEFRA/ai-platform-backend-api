import nock from 'nock'

import { silentFetch } from '../../../fixtures/github-api.js'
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

const { createGithubReleaseSource } =
  await import('../../../../src/adapters/github/github-release-source.js')
const { createConditionalReader } =
  await import('../../../../src/adapters/github/github-conditional-reader.js')
const { Octokit } = await import('octokit')
const { withObservedCalls } =
  await import('../../../fixtures/observed-calls.js')

const GITHUB_API = 'https://api.github.com'
const REPO = 'DEFRA/ai-platform-infra'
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

const SCHEMA_URL_PATH = `/repos/${REPO}/contents/schemas/pin.schema.json`

function pinSchema (schemaVersion) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { schemaVersion }
  }
}

function schemaFile (schema) {
  return {
    type: 'file',
    encoding: 'base64',
    content: Buffer.from(
      typeof schema === 'string' ? schema : JSON.stringify(schema)
    ).toString('base64')
  }
}

function mockSchema (tagName, schemaVersion, { etag, times = 1 } = {}) {
  return nock(GITHUB_API)
    .get(SCHEMA_URL_PATH)
    .query({ ref: tagName })
    .times(times)
    .reply(
      200,
      schemaFile(pinSchema(schemaVersion)),
      etag ? { etag } : undefined
    )
}

// Every release accepts schema 1; v0.3.0 and v0.2.0 also accept schema 2. The
// contract suite reads each twice (once per question).
function mockSchemas () {
  mockSchema('v0.3.0', { enum: [1, 2] }, { times: 2 })
  mockSchema('v0.2.0', { enum: [1, 2] }, { times: 2 })
  mockSchema('v0.1.0', { const: 1 }, { times: 2 })
}

function mockLists ({ releases = PUBLISHED, tags = TAGS } = {}) {
  nock(GITHUB_API)
    .get(RELEASES_PATH)
    .query({ per_page: '100', page: '1' })
    .reply(200, releases)
  nock(GITHUB_API)
    .get(TAGS_PATH)
    .query({ per_page: '100', page: '1' })
    .reply(200, tags)
}

function createSource (options = {}) {
  return createGithubReleaseSource({
    repo: REPO,
    createClient: () =>
      new Octokit({ auth: 'fake-token', request: { retries: 0 } }),
    ...options
  })
}

// A GitHub that never answers: the call settles only when the signal the
// source gives it aborts, so the timeout is proved with no timer to race: the
// signal may already have aborted when the request is made (a slow first
// call), or abort while it waits, and either settles the call. Given no
// signal, the call never settles and the test times out.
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

describeReleaseSourceContract('GitHub', () => createSource(), {
  arrange: () => {
    nock.cleanAll()
    mockLists()
    mockSchemas()
  }
})

describe('the GitHub release source', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test('allows release reads to take longer than five seconds', async () => {
    nock(GITHUB_API)
      .get(RELEASES_PATH)
      .query({ per_page: '100', page: '1' })
      .delay(5100)
      .reply(200, PUBLISHED)
    nock(GITHUB_API)
      .get(TAGS_PATH)
      .query({ per_page: '100', page: '1' })
      .reply(200, TAGS)

    const releases = await createSource().listReleases()

    expect(releases.map(({ tag }) => tag)).toEqual([
      'v0.3.0',
      'v0.2.0',
      'v0.1.0'
    ])
  }, 10000)

  test(
    'asks for a token scoped to the releases repository with contents ' +
      'read only, once, when first used',
    async () => {
      const createClient = vi.fn(
        () => new Octokit({ auth: 'fake-token', request: { retries: 0 } })
      )
      const source = createGithubReleaseSource({ repo: REPO, createClient })

      expect(createClient).not.toHaveBeenCalled()

      mockLists()
      await source.listReleases()
      mockLists()
      await source.listReleases()

      expect(createClient.mock.calls).toEqual([
        [
          {
            repositoryNames: ['ai-platform-infra'],
            permissions: { contents: 'read' }
          }
        ]
      ])
    }
  )

  test(
    'returns each published release with the commit its tag points at, ' +
      'newest first',
    async () => {
      mockLists({
        releases: [PUBLISHED[2], PUBLISHED[0], PUBLISHED[1]]
      })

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
          release('latest', '2026-11-06T10:00:00Z'),
          release('v0.6.0', null),
          release('v0.5.0', '2026-11-05T10:00:00Z'),
          ...PUBLISHED
        ],
        tags: [
          tag('v0.9.0', 9),
          tag('v0.8.0', 8),
          tag('v0.7.0-rc.1', 7),
          tag('latest', 6),
          tag('v0.6.0', 6),
          ...TAGS
        ]
      })

      const tags = (await createSource().listReleases()).map(({ tag }) => tag)

      expect(tags).toEqual(['v0.3.0', 'v0.2.0', 'v0.1.0'])
    }
  )

  test('returns every page of a paginated list, with no cap', async () => {
    const many = Array.from({ length: 150 }, (_, index) => {
      const minor = 150 - index

      return {
        release: release(
          `v0.${minor}.0`,
          new Date(Date.UTC(2026, 0, 1) + minor * 86_400_000).toISOString()
        ),
        tag: tag(`v0.${minor}.0`, minor)
      }
    })

    for (const [page, slice] of [
      ['1', many.slice(0, 100)],
      ['2', many.slice(100)]
    ]) {
      nock(GITHUB_API)
        .get(RELEASES_PATH)
        .query({ per_page: '100', page })
        .reply(
          200,
          slice.map((entry) => entry.release)
        )
      nock(GITHUB_API)
        .get(TAGS_PATH)
        .query({ per_page: '100', page })
        .reply(
          200,
          slice.map((entry) => entry.tag)
        )
    }

    const releases = await createSource().listReleases()

    expect(releases).toHaveLength(150)
    expect(releases[0].tag).toBe('v0.150.0')
    expect(releases[149].tag).toBe('v0.1.0')
  })

  test(
    'revalidates with the last ETag ' +
      'and reuses the cached lists on a ' +
      '304',
    async () => {
      const reader = createConditionalReader()
      const source = createSource({ reader })

      nock(GITHUB_API)
        .get(RELEASES_PATH)
        .query({ per_page: '100', page: '1' })
        .reply(200, PUBLISHED, { etag: '"releases-1"' })
      nock(GITHUB_API)
        .get(TAGS_PATH)
        .query({ per_page: '100', page: '1' })
        .reply(200, TAGS, { etag: '"tags-1"' })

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

  test('keeps the list for the cache lifetime', async () => {
    let at = 0
    const source = createSource({ listTtlMs: 1000, now: () => at })

    mockLists()
    const first = await source.listReleases()

    at = 999
    await expect(source.listReleases()).resolves.toEqual(first)

    at = 1000
    mockLists({ releases: PUBLISHED.slice(0, 1), tags: TAGS.slice(0, 1) })
    await expect(source.listReleases()).resolves.toHaveLength(1)
  })

  test('hands each caller its own copy of the list', async () => {
    const source = createSource({ listTtlMs: 1000 })

    mockLists()
    const first = await source.listReleases()

    first.reverse()

    const second = await source.listReleases()

    expect(second.map(({ tag }) => tag)).toEqual(['v0.3.0', 'v0.2.0', 'v0.1.0'])
  })

  test('never keeps a failed list: the next call reads again', async () => {
    const source = createSource({ listTtlMs: 1000 })

    nock(GITHUB_API).get(RELEASES_PATH).query(true).reply(503, {})
    nock(GITHUB_API).get(TAGS_PATH).query(true).reply(200, TAGS)
    await expect(source.listReleases()).rejects.toMatchObject({
      data: { code: 'upstream-unavailable' }
    })

    mockLists()
    await expect(source.listReleases()).resolves.toHaveLength(3)
  })

  test.each([
    ['a 5xx on the releases list', { releases: (it) => it.reply(503, {}) }],
    ['a 5xx on the tags list', { tags: (it) => it.reply(500, {}) }],
    [
      'a dropped connection',
      { releases: (it) => it.replyWithError('socket hang up') }
    ],
    [
      'a rate limit',
      { releases: (it) => it.reply(429, {}, { 'retry-after': '60' }) }
    ]
  ])(
    'is refused as 502 upstream-unavailable, never a shorter list, on %s',
    async (_name, { releases, tags }) => {
      const answerReleases = releases ?? ((it) => it.reply(200, PUBLISHED))
      const answerTags = tags ?? ((it) => it.reply(200, TAGS))

      answerReleases(nock(GITHUB_API).get(RELEASES_PATH).query(true))
      answerTags(nock(GITHUB_API).get(TAGS_PATH).query(true))

      await expect(createSource().listReleases()).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )
  test(
    'is refused as 502 upstream-unavailable when GitHub never answers ' +
      'within the timeout',
    async () => {
      await expect(
        createSourceOfSilentGithub(10).listReleases()
      ).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )
})

describe('the GitHub release source accepting a pin schema', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test.each([
    ['a const of 2', { const: 2 }, 2, true],
    ['an enum of 1 and 2', { enum: [1, 2] }, 2, true],
    ['a const of 1, asked for 2', { const: 1 }, 2, false],
    ['a const of 1, asked for 1', { const: 1 }, 1, true]
  ])(
    'reads the release pin schema at its tag: %s',
    async (_name, schemaVersion, version, expected) => {
      mockSchema('v0.3.0', schemaVersion)

      await expect(
        createSource().acceptsPinSchema('v0.3.0', version)
      ).resolves.toBe(expected)
    }
  )

  test(
    'asks for the file at the release tag, with the same ' +
      'repository-scoped read-only token as the list',
    async () => {
      const createClient = vi.fn(
        () => new Octokit({ auth: 'fake-token', request: { retries: 0 } })
      )

      mockSchema('v0.2.0', { enum: [1, 2] })

      await createGithubReleaseSource({
        repo: REPO,
        createClient
      }).acceptsPinSchema('v0.2.0', 2)

      expect(createClient.mock.calls).toEqual([
        [
          {
            repositoryNames: ['ai-platform-infra'],
            permissions: { contents: 'read' }
          }
        ]
      ])
    }
  )

  test(
    'says no, not an error, for a release that has no pin schema file (it ' +
      'predates schema 2 and every pin schema)',
    async () => {
      nock(GITHUB_API)
        .get(SCHEMA_URL_PATH)
        .query({ ref: 'v0.1.0' })
        .reply(404, { message: 'Not Found' })

      await expect(createSource().acceptsPinSchema('v0.1.0', 2)).resolves.toBe(
        false
      )
    }
  )

  test('does not count a release with no pin schema as a failure', async () => {
    nock(GITHUB_API)
      .get(SCHEMA_URL_PATH)
      .query({ ref: 'v0.1.0' })
      .reply(404, { message: 'Not Found' })

    const { lines, collector } = await withObservedCalls(() =>
      createSource().acceptsPinSchema('v0.1.0', 2)
    )
    const read = lines.find(
      ({ event }) => event.action === 'github.contents.get'
    )

    expect(read).toMatchObject({
      event: { outcome: 'success' },
      http: { response: { status_code: 404 } }
    })
    expect(collector.summary().outcome).toBe('success')
  })

  test.each([
    ['a file that is not JSON', schemaFile('{ not json')],
    ['a directory listing', [{ type: 'file' }]],
    ['a schema with no schemaVersion rule', schemaFile({ type: 'object' })]
  ])('says no for %s', async (_name, body) => {
    nock(GITHUB_API)
      .get(SCHEMA_URL_PATH)
      .query({ ref: 'v0.3.0' })
      .reply(200, body)

    await expect(createSource().acceptsPinSchema('v0.3.0', 2)).resolves.toBe(
      false
    )
  })

  test('reads a pin schema once, whichever version is asked', async () => {
    const source = createSource()

    mockSchema('v0.3.0', { enum: [1, 2] })

    await expect(source.acceptsPinSchema('v0.3.0', 2)).resolves.toBe(true)
    await expect(source.acceptsPinSchema('v0.3.0', 1)).resolves.toBe(true)
    await expect(source.acceptsPinSchema('v0.3.0', 3)).resolves.toBe(false)
  })

  test('keeps the answer that a release has no schema', async () => {
    const source = createSource()

    nock(GITHUB_API)
      .get(SCHEMA_URL_PATH)
      .query({ ref: 'v0.1.0' })
      .reply(404, { message: 'Not Found' })

    await expect(source.acceptsPinSchema('v0.1.0', 2)).resolves.toBe(false)
    await expect(source.acceptsPinSchema('v0.1.0', 2)).resolves.toBe(false)
  })

  test('shares one schema read between simultaneous questions', async () => {
    const source = createSource()

    mockSchema('v0.3.0', { enum: [1, 2] })

    await expect(
      Promise.all([
        source.acceptsPinSchema('v0.3.0', 1),
        source.acceptsPinSchema('v0.3.0', 2)
      ])
    ).resolves.toEqual([true, true])
  })

  test('never keeps a failed schema read', async () => {
    const source = createSource()

    nock(GITHUB_API)
      .get(SCHEMA_URL_PATH)
      .query({ ref: 'v0.3.0' })
      .reply(503, {})
    mockSchema('v0.3.0', { enum: [1, 2] })

    await expect(source.acceptsPinSchema('v0.3.0', 2)).rejects.toMatchObject({
      data: { code: 'upstream-unavailable' }
    })
    await expect(source.acceptsPinSchema('v0.3.0', 2)).resolves.toBe(true)
  })

  test.each([
    ['a 5xx', (it) => it.reply(503, {})],
    ['a dropped connection', (it) => it.replyWithError('socket hang up')],
    ['a rate limit', (it) => it.reply(429, {}, { 'retry-after': '60' })]
  ])(
    'is refused as 502 upstream-unavailable, never a guess, on %s',
    async (_name, answer) => {
      answer(nock(GITHUB_API).get(SCHEMA_URL_PATH).query(true))

      await expect(
        createSource().acceptsPinSchema('v0.3.0', 2)
      ).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )

  test(
    'is refused as 502 upstream-unavailable, never a guess, when GitHub ' +
      'never answers within the timeout',
    async () => {
      await expect(
        createSourceOfSilentGithub(10).acceptsPinSchema('v0.3.0', 2)
      ).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )

  test.each(['main', 'v1.2', '../x', 'v0.1.0 ', undefined])(
    'refuses %s as a release before any request is made',
    async (tagName) => {
      const createClient = vi.fn()

      await expect(
        createGithubReleaseSource({
          repo: REPO,
          createClient
        }).acceptsPinSchema(tagName, 2)
      ).rejects.toThrow(TypeError)
      expect(createClient).not.toHaveBeenCalled()
    }
  )
})
