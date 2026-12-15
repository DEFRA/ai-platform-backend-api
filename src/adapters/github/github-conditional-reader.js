import { statusCodes } from '../../common/constants/status-codes.js'
import { observe } from '../../common/helpers/logging/observe.js'

const DEFAULT_GITHUB_TIMEOUT_MS = 30_000
const DEFAULT_BACKOFF_MS = 60 * 1000
const MAX_BACKOFF_MINUTES = 15
const MAX_BACKOFF_MS = MAX_BACKOFF_MINUTES * 60 * 1000
const MAX_CACHED_URLS = 500
// Octokit throws a 304, and it is an answer here: anything below 400 is.
const HTTP_ERROR = 400
const RATE_LIMIT_STATUSES = new Set([
  statusCodes.forbidden,
  statusCodes.tooManyRequests
])

/**
 * Whether a GitHub error is a primary or secondary rate limit: a 403 or 429
 * that carries `retry-after`, or reports no requests remaining.
 * @param {{status?: number, response?: {headers?: Record<string, string>}}}
 *   error
 * @returns {boolean}
 */
function isRateLimited (error) {
  const headers = error?.response?.headers ?? {}

  return (
    RATE_LIMIT_STATUSES.has(error?.status) &&
    (headers['retry-after'] !== undefined ||
      headers['x-ratelimit-remaining'] === '0')
  )
}

function hintedWaitMs (error, nowMs) {
  const headers = error.response.headers

  if (headers['retry-after'] !== undefined) {
    return Number(headers['retry-after']) * 1000
  }

  const resetAtMs = Number(headers['x-ratelimit-reset']) * 1000

  return Number.isFinite(resetAtMs) ? resetAtMs - nowMs : 0
}

function rateLimitedError (retryAtMs) {
  const error = new Error('GitHub rate limit reached, backing off')
  error.code = 'github-rate-limited'
  error.retryAt = new Date(retryAtMs).toISOString()
  return error
}

function createEtagCache (maxCachedUrls) {
  const cache = new Map()

  return {
    get: (url) => cache.get(url),
    set (url, entry) {
      cache.delete(url)
      cache.set(url, entry)

      if (cache.size > maxCachedUrls) {
        cache.delete(cache.keys().next().value)
      }
    }
  }
}

function createBackoff (now) {
  let until = 0
  let durationMs = 0

  return {
    assertClear () {
      if (now() < until) {
        throw rateLimitedError(until)
      }
    },
    reset () {
      durationMs = 0
    },
    // Our own backoff doubles up to the cap; GitHub's explicit wait is
    // honoured in full, however long, because requests before it are
    // still refused.
    start (error) {
      durationMs = Math.max(
        hintedWaitMs(error, now()),
        Math.min(
          MAX_BACKOFF_MS,
          durationMs ? durationMs * 2 : DEFAULT_BACKOFF_MS
        )
      )
      until = now() + durationMs

      return rateLimitedError(until)
    }
  }
}

function withTimeout (params) {
  return {
    ...params.request,
    signal:
      params.request?.signal ?? AbortSignal.timeout(DEFAULT_GITHUB_TIMEOUT_MS)
  }
}

// The operation a route is logged and counted as: `contents.get` for
// `GET /repos/{owner}/{repo}/contents/{+path}`. Only the route's fixed words,
// never a value, so it names no team, repository or person.
function operationOf (route) {
  const words = route
    .replace(/^\w+\s+/, '')
    .replace('/repos/{owner}/{repo}', '')
    .split('/')
    .filter((segment) => segment && !segment.startsWith('{'))
    .map((segment) => segment.toLowerCase().replaceAll(/[^a-z0-9_]/g, '_'))

  return [...words, 'get'].join('.')
}

/**
 * Creates a reader for polling GitHub cheaply and politely (R11):
 * - every GET is conditional on the ETag of the last response for the same
 *   URL, and a `304 Not Modified` (which does not count against the rate
 *   limit) returns the cached body;
 * - a rate-limited response starts a backoff, at least what GitHub asked
 *   for (honoured in full) and otherwise doubling on each consecutive limit
 *   up to 15 minutes, during
 *   which every read fails fast with code `github-rate-limited` without
 *   calling GitHub. One success ends it.
 * The backoff is shared by everything using the reader, because GitHub's
 * limits apply to the App installation, not to one operation.
 * Reads default to a 30-second timeout.
 * @param {{now?: () => number, maxCachedUrls?: number}} [options]
 * @returns {{read: (
 *   octokit: import('octokit').Octokit,
 *   route: string,
 *   params?: object,
 *   options?: {isExpectedStatus?: (status: number) => boolean}
 * ) => Promise<any>}}
 */
function createConditionalReader ({
  now = Date.now,
  maxCachedUrls = MAX_CACHED_URLS
} = {}) {
  const cache = createEtagCache(maxCachedUrls)
  const backoff = createBackoff(now)

  /**
   * @param {import('octokit').Octokit} octokit
   * @param {string} route
   * @param {object} [params]
   * @param {object} [options]
   * @param {(status: number) => boolean} [options.isExpectedStatus] - the
   *   error statuses the caller treats as an answer (a file that is not there
   *   is a 404 for one, not a failure): logged and counted as a success, and
   *   still thrown. Below 400 always is, as Octokit throws a 304.
   */
  async function read (octokit, route, params = {}, options = {}) {
    backoff.assertClear()

    const { url } = octokit.request.endpoint(route, params)
    const cached = cache.get(url)
    const request = withTimeout(params)
    const isExpectedStatus = (status) =>
      status < HTTP_ERROR || Boolean(options.isExpectedStatus?.(status))

    try {
      const response = await observe(
        'github',
        operationOf(route),
        () =>
          octokit.request(route, {
            ...params,
            headers: cached ? { 'if-none-match': cached.etag } : {},
            request
          }),
        { isExpectedStatus }
      )

      backoff.reset()

      if (response.headers.etag) {
        cache.set(url, { etag: response.headers.etag, data: response.data })
      }

      return response.data
    } catch (error) {
      if (error.status === statusCodes.notModified && cached) {
        backoff.reset()
        return cached.data
      }

      throw isRateLimited(error) ? backoff.start(error) : error
    }
  }

  return { read }
}

/**
 * For a read whose caller treats a missing resource as an answer.
 * @param {number} status
 * @returns {boolean}
 */
const isNotFound = (status) => status === statusCodes.notFound

export {
  DEFAULT_GITHUB_TIMEOUT_MS,
  isNotFound,
  isRateLimited,
  createConditionalReader
}
