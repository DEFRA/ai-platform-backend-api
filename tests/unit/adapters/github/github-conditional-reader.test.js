import nock from 'nock'
import { Octokit } from 'octokit'

import {
  createConditionalReader,
  isRateLimited
} from '../../../../src/adapters/github/github-conditional-reader.js'
import {
  createCollector,
  runInScope
} from '../../../../src/common/helpers/logging/call-collector.js'
import { silentFetch } from '../../../fixtures/github-api.js'
import { readRequest } from '../../../fixtures/nock-request.js'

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

const GITHUB_API = 'https://api.github.com'
const ROUTE = 'GET /repos/{owner}/{repo}/actions/runs/{run_id}'

function createOctokit () {
  return new Octokit({ request: { retries: 0 }, throttle: { enabled: false } })
}

function params (runId = 1) {
  return { owner: 'DEFRA', repo: 'ai-platform-tenants', run_id: runId }
}

function runPath (runId = 1) {
  return `/repos/DEFRA/ai-platform-tenants/actions/runs/${runId}`
}

describe('the conditional GitHub reader', () => {
  let clock

  beforeEach(() => {
    clock = 1_000_000
  })

  afterEach(() => {
    nock.cleanAll()
  })

  function createReader (options = {}) {
    return createConditionalReader({ now: () => clock, ...options })
  }

  test(
    'supplies a thirty-second deadline when a caller has no signal',
    async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      try {
        nock(GITHUB_API).get(runPath()).reply(200, { status: 'queued' })

        await expect(
          createReader().read(createOctokit(), ROUTE, params())
        ).resolves.toEqual({ status: 'queued' })
        expect(timeout).toHaveBeenCalledWith(30000)
      } finally {
        timeout.mockRestore()
      }
    }
  )

  test(
    'honours a caller deadline and fails the read when it passes',
    async () => {
      const reader = createReader()
      const signal = AbortSignal.timeout(10)
      const octokit = new Octokit({
        request: { retries: 0, fetch: silentFetch },
        throttle: { enabled: false }
      })

      await expect(
        reader.read(octokit, ROUTE, {
          ...params(),
          request: { signal }
        })
      ).rejects.toThrow()
    }
  )

  test(
    'revalidates with the last ETag ' +
      'and returns the cached body on ' +
      '304',
    async () => {
      const reader = createReader()
      const octokit = createOctokit()
      let revalidatedWith

      nock(GITHUB_API)
        .get(runPath())
        .reply(200, { status: 'in_progress' }, { etag: '"etag-1"' })
      nock(GITHUB_API)
        .get(runPath())
        .reply(async (request) => {
          revalidatedWith = (await readRequest(request)).headers[
            'if-none-match'
          ]
          return [304, '']
        })

      await reader.read(octokit, ROUTE, params())
      const second = await reader.read(octokit, ROUTE, params())

      expect(revalidatedWith).toBe('"etag-1"')
      expect(second).toEqual({ status: 'in_progress' })
    }
  )

  describe('after a secondary rate limit', () => {
    let reader
    let octokit

    beforeEach(async () => {
      reader = createReader()
      octokit = createOctokit()

      nock(GITHUB_API)
        .get(runPath())
        .reply(
          403,
          { message: 'secondary rate limit' },
          { 'retry-after': '120' }
        )

      await expect(reader.read(octokit, ROUTE, params())).rejects.toMatchObject(
        {
          code: 'github-rate-limited',
          retryAt: new Date(1_000_000 + 120_000).toISOString()
        }
      )
    })

    test(
      'fails fast without calling GitHub until the wait is over',
      async () => {
        const call = nock(GITHUB_API).get(runPath()).reply(200, {})

        clock += 119_000

        await expect(
          reader.read(octokit, ROUTE, params())
        ).rejects.toMatchObject({ code: 'github-rate-limited' })
        expect(call.isDone()).toBe(false)
      }
    )

    test('calls GitHub again once the wait is over', async () => {
      nock(GITHUB_API).get(runPath()).reply(200, { status: 'completed' })

      clock += 120_000

      await expect(reader.read(octokit, ROUTE, params())).resolves.toEqual({
        status: 'completed'
      })
    })

    test('doubles the wait when GitHub limits the next call too', async () => {
      nock(GITHUB_API)
        .get(runPath())
        .reply(429, {}, { 'x-ratelimit-remaining': '0' })

      clock += 120_000

      await expect(reader.read(octokit, ROUTE, params())).rejects.toMatchObject(
        {
          retryAt: new Date(clock + 240_000).toISOString()
        }
      )
    })
  })

  test('waits until the primary rate limit resets', async () => {
    const reader = createReader()
    const resetAtSeconds = clock / 1000 + 300

    nock(GITHUB_API)
      .get(runPath())
      .reply(
        403,
        {},
        {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetAtSeconds)
        }
      )

    await expect(
      reader.read(createOctokit(), ROUTE, params())
    ).rejects.toMatchObject({
      retryAt: new Date(resetAtSeconds * 1000).toISOString()
    })
  })

  describe('a wait GitHub asks for beyond the 15 minute cap', () => {
    const HOUR = 3600

    test.each([
      ['retry-after', () => ({ 'retry-after': String(HOUR) })],
      [
        'x-ratelimit-reset',
        () => ({
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(clock / 1000 + HOUR)
        })
      ]
    ])('is honoured in full (%s)', async (_name, headersFor) => {
      const reader = createReader()
      const octokit = createOctokit()

      nock(GITHUB_API).get(runPath()).reply(429, {}, headersFor())

      await expect(reader.read(octokit, ROUTE, params())).rejects.toMatchObject(
        { retryAt: new Date(clock + HOUR * 1000).toISOString() }
      )

      // Still limited at 20 minutes, where the cap alone would have let a
      // call through.
      clock += 20 * 60 * 1000
      await expect(reader.read(octokit, ROUTE, params())).rejects.toMatchObject(
        { code: 'github-rate-limited' }
      )
    })

    test(
      'while the doubling of our own wait still stops at the cap',
      async () => {
        const reader = createReader()
        const octokit = createOctokit()

        for (const wait of [60, 120, 240, 480, 900, 900]) {
          nock(GITHUB_API)
            .get(runPath())
            .reply(429, {}, { 'x-ratelimit-remaining': '0' })

          await expect(
            reader.read(octokit, ROUTE, params())
          ).rejects.toMatchObject({
            retryAt: new Date(clock + wait * 1000).toISOString()
          })
          clock += wait * 1000
        }
      }
    )
  })

  test('forgets the oldest URL once the cache is full', async () => {
    const reader = createReader({ maxCachedUrls: 1 })
    const octokit = createOctokit()
    let revalidatedWith = 'not-called'

    nock(GITHUB_API).get(runPath(1)).reply(200, {}, { etag: '"etag-1"' })
    nock(GITHUB_API).get(runPath(2)).reply(200, {}, { etag: '"etag-2"' })
    nock(GITHUB_API)
      .get(runPath(1))
      .reply(async (request) => {
        revalidatedWith = (await readRequest(request)).headers['if-none-match']
        return [200, {}]
      })

    await reader.read(octokit, ROUTE, params(1))
    await reader.read(octokit, ROUTE, params(2))
    await reader.read(octokit, ROUTE, params(1))

    expect(revalidatedWith).toBeUndefined()
  })

  test('passes other errors through without backing off', async () => {
    const reader = createReader()
    const octokit = createOctokit()

    nock(GITHUB_API).get(runPath()).reply(500, { message: 'outage' })
    nock(GITHUB_API).get(runPath()).reply(200, { status: 'queued' })

    await expect(reader.read(octokit, ROUTE, params())).rejects.toMatchObject({
      status: 500
    })
    await expect(reader.read(octokit, ROUTE, params())).resolves.toEqual({
      status: 'queued'
    })
  })
})

describe('the conditional GitHub reader observes each read', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  async function observed (work) {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
    const collector = createCollector({ logger })
    const outcome = await runInScope(collector, () =>
      work(createConditionalReader({ now: () => 1_000_000 }))
    ).catch((error) => ({ error }))
    const lines = [...logger.debug.mock.calls, ...logger.warn.mock.calls].map(
      ([fields]) => fields
    )

    return { outcome, lines, collector }
  }

  test('writes a success line named for the route, with status', async () => {
    nock(GITHUB_API).get(runPath()).reply(200, { status: 'queued' })

    const { lines } = await observed((reader) =>
      reader.read(createOctokit(), ROUTE, params())
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: { action: 'github.actions.runs.get', outcome: 'success' },
      http: { response: { status_code: 200 } }
    })
  })

  test.each([
    [
      'GET /repos/{owner}/{repo}/contents/{+path}',
      'github.contents.get'
    ],
    ['GET /repos/{owner}/{repo}/releases', 'github.releases.get'],
    [
      'GET /repos/{owner}/{repo}/actions/artifacts/' +
        '{artifact_id}/{archive_format}',
      'github.actions.artifacts.get'
    ],
    [
      'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
      'github.collaborators.permission.get'
    ]
  ])('names %s as %s, with no request value', async (route, action) => {
    nock(GITHUB_API).get(/.*/).reply(200, {})

    const { lines } = await observed((reader) =>
      reader.read(createOctokit(), route, {
        owner: 'DEFRA',
        repo: 'a-team-repo',
        path: 'teams/secret-team.json',
        artifact_id: 7,
        archive_format: 'zip',
        username: 'someone'
      })
    )

    expect(lines[0].event.action).toBe(action)
    expect(JSON.stringify(lines)).not.toMatch(/secret-team|someone|a-team-repo/)
  })

  test('counts a 304 answered from the ETag cache as a success', async () => {
    nock(GITHUB_API)
      .get(runPath())
      .reply(200, { status: 'in_progress' }, { etag: '"etag-1"' })
    nock(GITHUB_API).get(runPath()).reply(304, '')

    const { outcome, lines } = await observed(async (reader) => {
      const octokit = createOctokit()

      await reader.read(octokit, ROUTE, params())

      return reader.read(octokit, ROUTE, params())
    })

    expect(outcome).toEqual({ status: 'in_progress' })
    expect(lines.map(({ event }) => event.outcome)).toEqual([
      'success',
      'success'
    ])
    expect(lines[1].http.response.status_code).toBe(304)
  })

  test('writes a failure line for an error status, and rethrows', async () => {
    nock(GITHUB_API).get(runPath()).reply(500, { message: 'outage for team x' })

    const { outcome, lines } = await observed((reader) =>
      reader.read(createOctokit(), ROUTE, params())
    )

    expect(outcome.error).toMatchObject({ status: 500 })
    expect(lines[0]).toMatchObject({
      event: { outcome: 'failure', reason: 'http_error' },
      http: { response: { status_code: 500 } }
    })
    expect(JSON.stringify(lines)).not.toContain('team x')
  })

  test('counts a missing resource a caller expects as a success', async () => {
    nock(GITHUB_API).get(runPath()).reply(404, { message: 'Not Found' })

    const { outcome, lines, collector } = await observed((reader) =>
      reader.read(createOctokit(), ROUTE, params(), {
        isExpectedStatus: (status) => status === 404
      })
    )

    expect(outcome.error).toMatchObject({ status: 404 })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: { outcome: 'success' },
      http: { response: { status_code: 404 } }
    })
    expect(collector.summary().outcome).toBe('success')
  })

  test('counts a missing resource as a failure by default', async () => {
    nock(GITHUB_API).get(runPath()).reply(404, { message: 'Not Found' })

    const { outcome, lines, collector } = await observed((reader) =>
      reader.read(createOctokit(), ROUTE, params())
    )

    expect(outcome.error).toMatchObject({ status: 404 })
    expect(lines[0]).toMatchObject({
      event: { outcome: 'failure', reason: 'http_error' },
      http: { response: { status_code: 404 } }
    })
    expect(collector.summary().outcome).toBe('failure')
  })

  test('counts a status the caller did not name as a failure', async () => {
    nock(GITHUB_API).get(runPath()).reply(500, {})

    const { lines } = await observed((reader) =>
      reader.read(createOctokit(), ROUTE, params(), {
        isExpectedStatus: (status) => status === 404
      })
    )

    expect(lines[0]).toMatchObject({
      event: { outcome: 'failure', reason: 'http_error' },
      http: { response: { status_code: 500 } }
    })
  })

  test('still counts a 304 as a success with a caller policy', async () => {
    nock(GITHUB_API)
      .get(runPath())
      .reply(200, { status: 'in_progress' }, { etag: '"etag-1"' })
    nock(GITHUB_API).get(runPath()).reply(304, '')

    const { lines } = await observed(async (reader) => {
      const octokit = createOctokit()
      const options = { isExpectedStatus: (status) => status === 404 }

      await reader.read(octokit, ROUTE, params(), options)

      return reader.read(octokit, ROUTE, params(), options)
    })

    expect(lines.map(({ event }) => event.outcome)).toEqual([
      'success',
      'success'
    ])
  })

  test('writes a timeout line when the deadline passes', async () => {
    const octokit = new Octokit({
      request: { retries: 0, fetch: silentFetch },
      throttle: { enabled: false }
    })

    const { outcome, lines } = await observed((reader) =>
      reader.read(octokit, ROUTE, {
        ...params(),
        request: { signal: AbortSignal.timeout(10) }
      })
    )

    expect(outcome.error).toBeDefined()
    expect(lines[0].event).toMatchObject({
      action: 'github.actions.runs.get',
      outcome: 'failure',
      reason: expect.stringMatching(/^(timeout|aborted)$/)
    })
  })

  test('counts a rate limit once; refused reads write none', async () => {
    nock(GITHUB_API)
      .get(runPath())
      .reply(403, { message: 'limit' }, { 'retry-after': '120' })

    const { outcome, lines, collector } = await observed(async (reader) => {
      const octokit = createOctokit()

      await reader.read(octokit, ROUTE, params()).catch(() => {})

      return reader.read(octokit, ROUTE, params())
    })

    expect(outcome.error).toMatchObject({ code: 'github-rate-limited' })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: { outcome: 'failure', reason: 'http_error' },
      http: { response: { status_code: 403 } }
    })
    expect(collector.summary().message).toContain('github 1 call')
  })
})

describe('detecting a rate limit', () => {
  test('treats a 403 with no rate limit headers as a permission error', () => {
    expect(isRateLimited({ status: 403, response: { headers: {} } })).toBe(
      false
    )
  })

  test('treats a 429 with retry-after as a rate limit', () => {
    expect(
      isRateLimited({
        status: 429,
        response: { headers: { 'retry-after': '1' } }
      })
    ).toBe(true)
  })
})
