import nock from 'nock'
import { Octokit } from 'octokit'

import {
  createConditionalReader,
  isRateLimited
} from '../../../../src/adapters/github/github-conditional-reader.js'
import { createLogger } from '../../../../src/common/helpers/logging/logger.js'
import { silentFetch } from '../../../fixtures/github-api.js'
import { readRequest } from '../../../fixtures/nock-request.js'

vi.mock('../../../../src/common/helpers/logging/logger.js', () => ({
  createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn() }))
}))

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
    'logs separate start and completion timings without request or ' +
      'response secrets',
    async () => {
      const reader = createReader()
      const logger = createLogger.mock.results.at(-1).value
      const secret = 'private-content-not-for-logs'

      nock(GITHUB_API)
        .get(runPath())
        .reply(() => {
          clock += 125
          return [200, { content: secret }]
        })

      await reader.read(createOctokit(), ROUTE, {
        ...params(),
        headers: { authorization: `Bearer ${secret}` }
      })

      const [started, completed] = logger.info.mock.calls
      expect(started).toEqual([
        {
          event: { action: ROUTE, reference: expect.any(String) },
          url: { path: '/DEFRA/ai-platform-tenants/' }
        },
        'GitHub read started'
      ])
      expect(completed).toEqual([
        {
          event: {
            ...started[0].event,
            duration: 125_000_000,
            outcome: 'success'
          },
          url: started[0].url,
          http: { response: { status_code: 200 } }
        },
        'GitHub read completed'
      ])
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain(secret)
    }
  )

  test(
    'logs a failed read without its error body and preserves the HTTP ' +
      'error',
    async () => {
      const reader = createReader()
      const logger = createLogger.mock.results.at(-1).value
      nock(GITHUB_API).get(runPath()).reply(503, { message: 'private-error' })

      await expect(
        reader.read(createOctokit(), ROUTE, params())
      ).rejects.toMatchObject({ status: 503 })

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            action: ROUTE,
            duration: 0,
            outcome: 'failure'
          }),
          http: { response: { status_code: 503 } }
        }),
        'GitHub read failed'
      )
      expect(logger.warn.mock.calls[0][0].event.reason).toBeUndefined()
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(
        'private-error'
      )
    }
  )

  test('logs revalidation as a successful not-modified read', async () => {
    const reader = createReader()
    const logger = createLogger.mock.results.at(-1).value
    nock(GITHUB_API).get(runPath()).reply(200, {}, { etag: '"cached"' })
    nock(GITHUB_API).get(runPath()).reply(304)

    await reader.read(createOctokit(), ROUTE, params())
    await reader.read(createOctokit(), ROUTE, params())

    expect(logger.info).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ outcome: 'success' }),
        http: { response: { status_code: 304 } }
      }),
      'GitHub read completed'
    )
    expect(logger.warn).not.toHaveBeenCalled()
    const starts = logger.info.mock.calls.filter(
      ([, message]) => message === 'GitHub read started'
    )
    expect(starts[0][0].event.reference).not.toBe(starts[1][0].event.reference)
  })

  test(
    'identifies schema and registry reads without logging other file ' +
      'paths or refs',
    async () => {
      const reader = createReader()
      const logger = createLogger.mock.results.at(-1).value
      const route = 'GET /repos/{owner}/{repo}/contents/{+path}'

      for (const path of [
        'registry.json',
        'schemas/pin.schema.json',
        'private-file'
      ]) {
        nock(GITHUB_API)
          .get(`/repos/DEFRA/ai-platform-tenants/contents/${path}`)
          .query(true)
          .reply(200, {})
        await reader.read(createOctokit(), route, {
          ...params(),
          path,
          ref: 'private-ref',
          page: 2
        })
      }

      const starts = logger.info.mock.calls
        .filter(([, message]) => message === 'GitHub read started')
        .map(([fields]) => fields)
      expect(starts.map(({ url }) => url.path)).toEqual([
        '/DEFRA/ai-platform-tenants/registry.json',
        '/DEFRA/ai-platform-tenants/schemas/pin.schema.json',
        '/DEFRA/ai-platform-tenants/repository-content'
      ])
      expect(starts.every(({ url }) => url.query === 'page=2')).toBe(true)
      expect(JSON.stringify(logger.info.mock.calls)).not.toMatch(
        /private-file|private-ref/
      )
    }
  )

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
    'honours a caller deadline and logs an aborted request as timed out',
    async () => {
      const reader = createReader()
      const logger = createLogger.mock.results.at(-1).value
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

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            outcome: 'failure',
            reason: 'timeout'
          })
        }),
        'GitHub read failed'
      )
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
