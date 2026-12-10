import { randomUUID } from 'node:crypto'

import { statusCodes } from '../../common/constants/status-codes.js'
import { createLogger } from '../../common/helpers/logging/logger.js'
import { readLogFields } from '../../common/helpers/logging/read-log-fields.js'

const DEFAULT_GITHUB_TIMEOUT_MS = 30_000
const DEFAULT_BACKOFF_MS = 60 * 1000
const MAX_BACKOFF_MINUTES = 15
const MAX_BACKOFF_MS = MAX_BACKOFF_MINUTES * 60 * 1000
const MAX_CACHED_URLS = 500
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

const LOGGABLE_PATHS = new Set(['registry.json', 'schemas/pin.schema.json'])

function loggableResource (path) {
  if (!path) {
    return ''
  }

  return LOGGABLE_PATHS.has(path) ? path : 'repository-content'
}

function readTarget (route, params) {
  const resource = loggableResource(params.path)
  const url = { path: `/${params.owner}/${params.repo}/${resource}` }

  if (Number.isInteger(params.page)) {
    url.query = `page=${params.page}`
  }

  return { action: route, reference: randomUUID(), url }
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

function failureFields (error, request) {
  return {
    ...(Number.isInteger(error.status) && { statusCode: error.status }),
    ...(request.signal.aborted && { reason: 'timeout' }),
    outcome: 'failure'
  }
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
 * Reads default to a 30-second timeout. Diagnostic logs contain route
 * templates and timings, never raw URLs, file paths, headers or bodies.
 * @param {{now?: () => number, maxCachedUrls?: number}} [options]
 * @returns {{read: (
 *   octokit: import('octokit').Octokit,
 *   route: string,
 *   params?: object
 * ) => Promise<any>}}
 */
function createConditionalReader ({
  now = Date.now,
  maxCachedUrls = MAX_CACHED_URLS
} = {}) {
  const logger = createLogger()
  const cache = createEtagCache(maxCachedUrls)
  const backoff = createBackoff(now)

  async function read (octokit, route, params = {}) {
    backoff.assertClear()

    const { url } = octokit.request.endpoint(route, params)
    const cached = cache.get(url)
    const request = withTimeout(params)
    const target = readTarget(route, params)
    const startedAt = now()
    const logCompleted = (result) =>
      logger.info(
        readLogFields(target, { durationMs: now() - startedAt, ...result }),
        'GitHub read completed'
      )
    logger.info(readLogFields(target), 'GitHub read started')

    try {
      const response = await octokit.request(route, {
        ...params,
        headers: cached ? { 'if-none-match': cached.etag } : {},
        request
      })

      backoff.reset()

      if (response.headers.etag) {
        cache.set(url, { etag: response.headers.etag, data: response.data })
      }

      logCompleted({ statusCode: response.status, outcome: 'success' })
      return response.data
    } catch (error) {
      if (error.status === statusCodes.notModified && cached) {
        backoff.reset()
        logCompleted({
          statusCode: statusCodes.notModified,
          outcome: 'success'
        })
        return cached.data
      }

      logger.warn(
        readLogFields(target, {
          durationMs: now() - startedAt,
          ...failureFields(error, request)
        }),
        'GitHub read failed'
      )

      throw isRateLimited(error) ? backoff.start(error) : error
    }
  }

  return { read }
}

export { DEFAULT_GITHUB_TIMEOUT_MS, isRateLimited, createConditionalReader }
