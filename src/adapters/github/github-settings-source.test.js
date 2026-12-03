import nock from 'nock'

import { comparison, silentFetch } from '#/adapters/fixtures/github-api.js'
import { describeSettingsSourceContract } from '#/adapters/settings-source-contract.js'
// The repo's global test setup (.vite/setup-files.js) replaces global.fetch
// with vitest-fetch-mock for every file - undo that here so nock, which
// intercepts at the undici level, actually sees Octokit's requests.
const realFetch = globalThis.fetch

beforeAll(() => {
  globalThis.fetch = realFetch
})

const { createGithubSettingsSource } =
  await import('#/adapters/github/github-settings-source.js')
const { createConditionalReader } =
  await import('#/adapters/github/github-conditional-reader.js')
const { Octokit } = await import('octokit')

const GITHUB_API = 'https://api.github.com'
const REPO = 'DEFRA/ai-platform-environments'
const COMMITS_PATH = `/repos/${REPO}/commits`
const GLOBAL = 'global.tfvars.json'
const REGISTRY = 'registry.json'
const INFRADEV = 'environments/infradev'
const PATHS = [GLOBAL, REGISTRY, INFRADEV]

function sha(n) {
  return n.toString(16).padStart(40, '0')
}

// A commit as GitHub lists it, with an author and a committer: the source
// must carry neither name nor email into what it returns.
function commitOf(n, { date, message = `change ${n}` } = {}) {
  const at = date ?? new Date(Date.UTC(2026, 10, 1, n)).toISOString()

  return {
    sha: sha(n),
    author: { login: 'octocat' },
    commit: {
      message,
      author: { name: 'Octo Cat', email: 'octo@example.test', date: at },
      committer: { name: 'Web Flow', email: 'noreply@github.com', date: at }
    }
  }
}

function isoOf(n) {
  return new Date(Date.UTC(2026, 10, 1, n)).toISOString()
}

function listed(n, title = `change ${n}`) {
  return { sha: sha(n), committedAt: isoOf(n), title }
}

function mockPath(path, body, { page = 1, pageSize = 100, ...options } = {}) {
  const interceptor = nock(GITHUB_API)
    .get(COMMITS_PATH)
    .query({
      sha: 'main',
      path,
      per_page: String(pageSize),
      page: String(page)
    })

  if (options.persist) {
    interceptor.times(Infinity)
  }

  return typeof body === 'function'
    ? body(interceptor)
    : interceptor.reply(200, body, options.headers)
}

// Infradev's three paths: 3 commits changed `global.tfvars.json`, 3 changed
// `registry.json` (one of them the same commit as a global one) and 4 changed
// the environment's folder: 9 different commits.
const BY_PATH = {
  [GLOBAL]: [commitOf(9), commitOf(5), commitOf(1)],
  [REGISTRY]: [commitOf(9), commitOf(6), commitOf(2)],
  [INFRADEV]: [commitOf(8), commitOf(7), commitOf(4), commitOf(3)]
}
const NINE = [9, 8, 7, 6, 5, 4, 3, 2, 1]

function mockPaths(options = {}) {
  for (const path of PATHS) {
    mockPath(path, BY_PATH[path], options)
  }
}

function createSource(options = {}) {
  return createGithubSettingsSource({
    repo: REPO,
    createClient: () =>
      new Octokit({ auth: 'fake-token', request: { retries: 0 } }),
    logger: { warn: vi.fn() },
    ...options
  })
}

// A GitHub that never answers: see the release source's note.
function createSourceOfSilentGithub(timeoutMs) {
  return createSource({
    timeoutMs,
    createClient: () =>
      new Octokit({
        auth: 'fake-token',
        request: { retries: 0, fetch: silentFetch }
      })
  })
}

describeSettingsSourceContract('GitHub', () => createSource(), {
  arrange: () => {
    nock.cleanAll()
    mockPaths({ persist: true })

    for (const n of NINE) {
      nock(GITHUB_API)
        .get(`${COMMITS_PATH}/${sha(n)}`)
        .times(Infinity)
        .reply(200, commitOf(n))
      nock(GITHUB_API)
        .get(`/repos/${REPO}/compare/${sha(n)}...main`)
        .query({ per_page: '1' })
        .times(Infinity)
        .reply(200, comparison('ahead'))
    }

    nock(GITHUB_API)
      .get(`${COMMITS_PATH}/${'f'.repeat(40)}`)
      .times(Infinity)
      .reply(422, { message: 'No commit found for SHA' })
    nock(GITHUB_API)
      .get(`/repos/${REPO}/compare/${'f'.repeat(40)}...main`)
      .query({ per_page: '1' })
      .times(Infinity)
      .reply(404, { message: 'Not Found' })
  }
})

describe('#createGithubSettingsSource listSettings', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test('asks for a token scoped to the environments repository with contents read only, once, when first used', async () => {
    const createClient = vi.fn(
      () => new Octokit({ auth: 'fake-token', request: { retries: 0 } })
    )
    const source = createGithubSettingsSource({
      repo: REPO,
      createClient,
      logger: { warn: vi.fn() }
    })

    expect(createClient).not.toHaveBeenCalled()

    mockPaths()
    await source.listSettings('infradev', 6)
    mockPaths()
    await source.listSettings('infradev', 6)

    expect(createClient.mock.calls).toEqual([
      [
        {
          repositoryNames: ['ai-platform-environments'],
          permissions: { contents: 'read' }
        }
      ]
    ])
  })

  test('merges the three paths, each commit once, newest first', async () => {
    mockPaths()

    await expect(createSource().listSettings('infradev', 600)).resolves.toEqual(
      { commits: NINE.map((n) => listed(n)), hasMore: false }
    )
  })

  test('reads the environment folder of the environment asked for, not another', async () => {
    mockPath(GLOBAL, [commitOf(1)])
    mockPath(REGISTRY, [commitOf(2)])
    mockPath('environments/qa', [commitOf(3)])

    const { commits } = await createSource().listSettings('qa', 6)

    expect(commits.map(({ sha: id }) => id)).toEqual([sha(3), sha(2), sha(1)])
  })

  test('returns the newest limit commits and says there are more', async () => {
    mockPaths()

    await expect(createSource().listSettings('infradev', 6)).resolves.toEqual({
      commits: [9, 8, 7, 6, 5, 4].map((n) => listed(n)),
      hasMore: true
    })
  })

  test('says there are no more when the commits are exactly the limit', async () => {
    mockPaths()

    const { commits, hasMore } = await createSource().listSettings(
      'infradev',
      9
    )

    expect(commits).toHaveLength(9)
    expect(hasMore).toBe(false)
  })

  test('returns no author: a commit has a sha, a time and the first line of its message only', async () => {
    mockPath(GLOBAL, [
      commitOf(1, { message: 'feat: raise quota\n\nLonger text.\nBy someone.' })
    ])
    mockPath(REGISTRY, [])
    mockPath(INFRADEV, [])

    const { commits } = await createSource().listSettings('infradev', 6)

    expect(commits).toEqual([listed(1, 'feat: raise quota')])
    expect(JSON.stringify(commits)).not.toMatch(/octo|web flow|noreply/i)
  })

  test('orders by the commit date, not by the order a path lists them', async () => {
    mockPath(GLOBAL, [commitOf(1), commitOf(4)])
    mockPath(REGISTRY, [commitOf(3)])
    mockPath(INFRADEV, [commitOf(2)])

    const { commits } = await createSource().listSettings('infradev', 6)

    expect(commits.map(({ sha: id }) => id)).toEqual([
      sha(4),
      sha(3),
      sha(2),
      sha(1)
    ])
  })

  test('reads another page of a path only while it holds no more than the limit, and stops at a short page', async () => {
    // Pages of 2, limit 3: two paths need two pages (4 > 3); the other ends
    // on a short page.
    const page = (path, number, items) =>
      mockPath(path, items, { page: number, pageSize: 2 })

    page(GLOBAL, 1, [commitOf(20), commitOf(18)])
    page(GLOBAL, 2, [commitOf(16), commitOf(14)])
    page(REGISTRY, 1, [commitOf(19), commitOf(17)])
    page(REGISTRY, 2, [commitOf(15)])
    page(INFRADEV, 1, [commitOf(13), commitOf(12)])
    page(INFRADEV, 2, [commitOf(11), commitOf(10)])

    const untouched = mockPath(GLOBAL, [], { page: 3, pageSize: 2 })

    const { commits, hasMore } = await createSource({
      pageSize: 2
    }).listSettings('infradev', 3)

    expect(commits.map(({ sha: id }) => id)).toEqual([
      sha(20),
      sha(19),
      sha(18)
    ])
    expect(hasMore).toBe(true)
    expect(untouched.isDone()).toBe(false)
  })

  test('stops each path at the page cap: the page after it is never asked, one warning, and what was found with hasMore true', async () => {
    const warn = vi.fn()
    const pageSize = 2
    const maxPages = 10
    const asked = []

    // Every page of every path is full, so the paths never end by themselves.
    for (const [offset, path] of PATHS.entries()) {
      for (let page = 1; page <= maxPages; page++) {
        const first = 1000 - offset * 100 - (page - 1) * pageSize * 3

        mockPath(path, [commitOf(first), commitOf(first - 3)], {
          page,
          pageSize
        })
      }

      asked.push(mockPath(path, [], { page: maxPages + 1, pageSize }))
    }

    const { commits, hasMore } = await createSource({
      pageSize,
      maxPages,
      logger: { warn }
    }).listSettings('infradev', 600)

    expect(asked.every((interceptor) => !interceptor.isDone())).toBe(true)
    expect(hasMore).toBe(true)
    expect(commits).toHaveLength(3 * maxPages * pageSize)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatchObject({
      environment: 'infradev',
      maxPages
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('octo')
  })

  test('does not warn when the limit is reached before the cap', async () => {
    const warn = vi.fn()

    mockPaths()
    await createSource({ logger: { warn } }).listSettings('infradev', 6)

    expect(warn).not.toHaveBeenCalled()
  })

  test('revalidates with the last ETag and reuses the cached lists on a 304', async () => {
    const source = createSource({ reader: createConditionalReader() })

    mockPaths({ headers: { etag: '"commits-1"' } })

    const first = await source.listSettings('infradev', 6)

    const revalidated = []

    for (const path of PATHS) {
      nock(GITHUB_API)
        .get(COMMITS_PATH)
        .query({ sha: 'main', path, per_page: '100', page: '1' })
        .matchHeader('if-none-match', (value) => {
          revalidated.push(value)
          return value === '"commits-1"'
        })
        .reply(304)
    }

    await expect(source.listSettings('infradev', 6)).resolves.toEqual(first)
    expect(revalidated).toEqual(['"commits-1"', '"commits-1"', '"commits-1"'])
  })

  test.each(
    PATHS.flatMap((path) => [
      [path, 503],
      [path, 500]
    ])
  )(
    'is refused as 502 upstream-unavailable, never a shorter list, on a %s %d',
    async (failing, status) => {
      for (const path of PATHS) {
        mockPath(
          path,
          path === failing ? (it) => it.reply(status, {}) : BY_PATH[path]
        )
      }

      await expect(
        createSource().listSettings('infradev', 6)
      ).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )

  test.each([
    ['a dropped connection', (it) => it.replyWithError('socket hang up')],
    ['a rate limit', (it) => it.reply(429, {}, { 'retry-after': '60' })],
    ['a 404 on the folder', (it) => it.reply(404, { message: 'Not Found' })]
  ])('is refused as 502 upstream-unavailable on %s', async (_name, answer) => {
    mockPath(GLOBAL, BY_PATH[GLOBAL])
    mockPath(REGISTRY, BY_PATH[REGISTRY])
    mockPath(INFRADEV, answer)

    await expect(
      createSource().listSettings('infradev', 6)
    ).rejects.toMatchObject({
      isBoom: true,
      output: { statusCode: 502 },
      data: { code: 'upstream-unavailable' }
    })
  })

  test('is refused as 502 upstream-unavailable when GitHub never answers within the timeout', async () => {
    await expect(
      createSourceOfSilentGithub(10).listSettings('infradev', 6)
    ).rejects.toMatchObject({
      isBoom: true,
      output: { statusCode: 502 },
      data: { code: 'upstream-unavailable' }
    })
  })

  test.each([
    ['an environment that is not a name', '../x', 6],
    ['an environment with a slash', 'a/b', 6],
    ['no environment', undefined, 6],
    ['a limit of 0', 'infradev', 0],
    ['a limit that is not a whole number', 'infradev', 1.5],
    ['no limit', 'infradev', undefined]
  ])(
    'refuses %s before any request is made',
    async (_name, environment, limit) => {
      const createClient = vi.fn()

      await expect(
        createGithubSettingsSource({ repo: REPO, createClient }).listSettings(
          environment,
          limit
        )
      ).rejects.toThrow(TypeError)
      expect(createClient).not.toHaveBeenCalled()
    }
  )
})

describe('#createGithubSettingsSource getCommit', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test('reads the commit by its SHA and returns its sha, time and title, with no author', async () => {
    nock(GITHUB_API)
      .get(`${COMMITS_PATH}/${sha(5)}`)
      .reply(200, commitOf(5, { message: 'chore: tidy\n\nbody' }))

    const found = await createSource().getCommit(sha(5))

    expect(found).toEqual(listed(5, 'chore: tidy'))
  })

  test.each([404, 422])(
    'says null, not an error, for a commit GitHub answers %d for',
    async (status) => {
      nock(GITHUB_API)
        .get(`${COMMITS_PATH}/${sha(5)}`)
        .reply(status, { message: 'No commit' })

      await expect(createSource().getCommit(sha(5))).resolves.toBeNull()
    }
  )

  test('revalidates with the last ETag and reuses the cached commit on a 304', async () => {
    const source = createSource({ reader: createConditionalReader() })

    nock(GITHUB_API)
      .get(`${COMMITS_PATH}/${sha(5)}`)
      .reply(200, commitOf(5), { etag: '"commit-5"' })
    await source.getCommit(sha(5))

    const revalidated = []

    nock(GITHUB_API)
      .get(`${COMMITS_PATH}/${sha(5)}`)
      .matchHeader('if-none-match', (value) => {
        revalidated.push(value)
        return true
      })
      .reply(304)

    await expect(source.getCommit(sha(5))).resolves.toEqual(listed(5))
    expect(revalidated).toEqual(['"commit-5"'])
  })

  test.each([
    ['a 5xx', (it) => it.reply(503, {})],
    ['a dropped connection', (it) => it.replyWithError('socket hang up')],
    ['a rate limit', (it) => it.reply(429, {}, { 'retry-after': '60' })]
  ])(
    'is refused as 502 upstream-unavailable, never a guess, on %s',
    async (_name, answer) => {
      answer(nock(GITHUB_API).get(`${COMMITS_PATH}/${sha(5)}`))

      await expect(createSource().getCommit(sha(5))).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )

  test('is refused as 502 upstream-unavailable when GitHub never answers within the timeout', async () => {
    await expect(
      createSourceOfSilentGithub(10).getCommit(sha(5))
    ).rejects.toMatchObject({
      isBoom: true,
      output: { statusCode: 502 },
      data: { code: 'upstream-unavailable' }
    })
  })

  test.each([
    'main',
    'ABCDEF'.repeat(7).slice(0, 40),
    sha(5).slice(1),
    '../x',
    undefined,
    `${sha(5)} `
  ])('refuses %s as a commit before any request is made', async (value) => {
    const createClient = vi.fn()

    await expect(
      createGithubSettingsSource({ repo: REPO, createClient }).getCommit(value)
    ).rejects.toThrow(TypeError)
    expect(createClient).not.toHaveBeenCalled()
  })
})

describe('#createGithubSettingsSource isOnMain', () => {
  const COMPARE = `/repos/${REPO}/compare/${sha(5)}...main`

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

  test('revalidates with the last ETag and reuses the cached compare on a 304', async () => {
    const source = createSource({ reader: createConditionalReader() })

    nock(GITHUB_API)
      .get(COMPARE)
      .query({ per_page: '1' })
      .reply(200, comparison('ahead'), { etag: '"compare-5"' })
    await source.isOnMain(sha(5))

    const revalidated = []

    nock(GITHUB_API)
      .get(COMPARE)
      .query({ per_page: '1' })
      .matchHeader('if-none-match', (value) => {
        revalidated.push(value)
        return true
      })
      .reply(304)

    await expect(source.isOnMain(sha(5))).resolves.toBe(true)
    expect(revalidated).toEqual(['"compare-5"'])
  })

  test.each([
    ['a 5xx', (it) => it.reply(503, {})],
    ['a dropped connection', (it) => it.replyWithError('socket hang up')],
    ['a rate limit', (it) => it.reply(429, {}, { 'retry-after': '60' })]
  ])(
    'is refused as 502 upstream-unavailable, never a guess, on %s',
    async (_name, answer) => {
      answer(nock(GITHUB_API).get(COMPARE).query(true))

      await expect(createSource().isOnMain(sha(5))).rejects.toMatchObject({
        isBoom: true,
        output: { statusCode: 502 },
        data: { code: 'upstream-unavailable' }
      })
    }
  )

  test('is refused as 502 upstream-unavailable when GitHub never answers within the timeout', async () => {
    await expect(
      createSourceOfSilentGithub(10).isOnMain(sha(5))
    ).rejects.toMatchObject({
      isBoom: true,
      output: { statusCode: 502 },
      data: { code: 'upstream-unavailable' }
    })
  })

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
