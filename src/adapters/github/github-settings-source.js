import { config } from '#/config.js'
import { statusCodes } from '#/common/constants/status-codes.js'
import { boomWithCode, Boom } from '#/common/helpers/boom-with-code.js'
import { isEnvironmentName } from '#/common/helpers/environment-name.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { createGithubAppClient } from '#/adapters/github/github-app-client.js'
import { createConditionalReader } from '#/adapters/github/github-conditional-reader.js'

// Read-only, down-scoped to the one repository: commits and compare are
// contents.
export const SETTINGS_READ_PERMISSIONS = { contents: 'read' }

const MAIN = 'main'
const PAGE_SIZE = 100
// The most pages read of one path (1,000 commits, above any `limit`, D15), so
// a path with a very long history cannot cost a read for each page of it.
const MAX_PAGES = 10
const DEFAULT_TIMEOUT_MS = 5000
const GLOBAL_PATH = 'global.tfvars.json'
const REGISTRY_PATH = 'registry.json'
const SHA = /^[0-9a-f]{40}$/
// `base...head` with base the commit and head `main`: `ahead` means main has
// commits the commit lacks, so the commit is an ancestor of main (D8).
const ON_MAIN_STATUSES = new Set(['ahead', 'identical'])
// GitHub answers that there is no such commit with a 404, or a 422 for a
// full-length SHA it does not hold: asking again gets the same answer.
const NO_SUCH_COMMIT = new Set([
  statusCodes.notFound,
  statusCodes.unprocessableEntity
])

function upstreamUnavailable() {
  return boomWithCode(
    Boom.badGateway,
    'The environment settings could not be read',
    'upstream-unavailable'
  )
}

function requireSha(sha) {
  if (typeof sha !== 'string' || !SHA.test(sha)) {
    throw new TypeError(`Not a commit SHA: ${String(sha)}`)
  }
}

// What the port returns of a commit: when and what, never who.
function toCommit(item) {
  return {
    sha: item.sha,
    committedAt: new Date(item.commit.committer.date).toISOString(),
    title: item.commit.message.split('\n')[0]
  }
}

function newestFirst(a, b) {
  return (
    Date.parse(b.committedAt) - Date.parse(a.committedAt) ||
    (a.sha < b.sha ? 1 : -1)
  )
}

/**
 * Creates the GitHub-backed `SettingsSource`: the commits on `main` of
 * `ai-platform-environments` that changed `global.tfvars.json`,
 * `registry.json` or `environments/{environment}/`, read with the read-only
 * App client. The three paths are read side by side, in pages of 100, and
 * merged by commit date, each commit once (D9). A path is read only until it
 * holds more commits than `limit`, which is all the newest `limit` need, and
 * at most `MAX_PAGES` pages: past that one warning is logged, with what was
 * found, and `hasMore` is true (D15). Every read is conditional on the ETag of
 * the last response (a 304 costs no rate limit), and a read that fails or runs
 * past the timeout is `502 upstream-unavailable`, never a shorter list. A SHA
 * and an environment are checked by pattern before any URL is built. The
 * client is built lazily, so this is safe to construct with GitHub config
 * unset.
 * @param {object} [deps]
 * @param {string} [deps.repo] - `owner/name`
 * @param {typeof createGithubAppClient} [deps.createClient]
 * @param {ReturnType<typeof createConditionalReader>} [deps.reader]
 * @param {number} [deps.timeoutMs] - the longest one GitHub call may take
 * @param {{warn: Function}} [deps.logger]
 * @param {number} [deps.pageSize] - commits asked for in one page (100; a test injects a smaller one)
 * @param {number} [deps.maxPages] - the most pages read of one path (10; a test injects a smaller one)
 * @returns {import('#/adapters/settings-source.js').SettingsSource}
 */
export function createGithubSettingsSource({
  repo = config.get('platform.environmentsRepo'),
  createClient = createGithubAppClient,
  reader = createConditionalReader(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  logger = createLogger(),
  pageSize = PAGE_SIZE,
  maxPages = MAX_PAGES
} = {}) {
  const [owner, name] = repo.split('/')
  let client = null

  function read(route, params) {
    client ??= createClient({
      repositoryNames: [name],
      permissions: SETTINGS_READ_PERMISSIONS
    })

    return reader.read(client, route, {
      owner,
      repo: name,
      ...params,
      request: { signal: AbortSignal.timeout(timeoutMs) }
    })
  }

  // One path's commits, newest first, until it holds more than `limit` (so the
  // newest `limit` of every path together are known), the path ends, or the
  // page cap is reached (`capped`).
  async function readPath(path, limit) {
    const commits = []

    for (let page = 1; page <= maxPages; page++) {
      const batch = await read('GET /repos/{owner}/{repo}/commits', {
        // NOSONAR: a page is read only when the last did not settle it
        sha: MAIN,
        path,
        per_page: pageSize,
        page
      })

      commits.push(...batch.map(toCommit))

      if (batch.length < pageSize || commits.length > limit) {
        return { commits, capped: false }
      }
    }

    return { commits, capped: true }
  }

  async function readOrNull(route, params) {
    try {
      return await read(route, params)
    } catch (error) {
      if (NO_SUCH_COMMIT.has(error?.status)) {
        return null
      }

      throw upstreamUnavailable()
    }
  }

  return {
    async listSettings(environment, limit) {
      if (!isEnvironmentName(environment)) {
        throw new TypeError(`Not an environment name: ${String(environment)}`)
      }

      if (!Number.isInteger(limit) || limit < 1) {
        throw new TypeError(`Not a limit: ${String(limit)}`)
      }

      let paths

      try {
        paths = await Promise.all(
          [GLOBAL_PATH, REGISTRY_PATH, `environments/${environment}`].map(
            (path) => readPath(path, limit)
          )
        )
      } catch {
        throw upstreamUnavailable()
      }

      const capped = paths.some((path) => path.capped)
      const merged = [
        ...new Map(
          paths
            .flatMap((path) => path.commits)
            .map((commit) => [commit.sha, commit])
        ).values()
      ].sort(newestFirst)

      if (capped) {
        logger.warn(
          { environment, maxPages },
          'The settings commits of a path were read to the page cap and no further'
        )
      }

      return {
        commits: merged.slice(0, limit),
        hasMore: capped || merged.length > limit
      }
    },

    async getCommit(sha) {
      requireSha(sha)

      const found = await readOrNull(
        'GET /repos/{owner}/{repo}/commits/{ref}',
        { ref: sha }
      )

      return found && toCommit(found)
    },

    async isOnMain(sha) {
      requireSha(sha)

      const compared = await readOrNull(
        'GET /repos/{owner}/{repo}/compare/{basehead}',
        { basehead: `${sha}...${MAIN}`, per_page: 1 }
      )

      return compared !== null && ON_MAIN_STATUSES.has(compared.status)
    }
  }
}
