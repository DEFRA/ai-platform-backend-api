import { config } from '#/config.js'
import { statusCodes } from '#/common/constants/status-codes.js'
import { boomWithCode, Boom } from '#/common/helpers/boom-with-code.js'
import { createGithubAppClient } from '#/adapters/github/github-app-client.js'
import { createConditionalReader } from '#/adapters/github/github-conditional-reader.js'
import {
  RELEASE_READ_PERMISSIONS,
  createGithubReleaseSource
} from '#/adapters/github/github-release-source.js'

const MAIN = 'main'
const SHA = /^[0-9a-f]{40}$/
const DEFAULT_TIMEOUT_MS = 5000
// `base...head` with base the commit and head `main`: `ahead` means main has
// commits the commit lacks, so the commit is an ancestor of main (D20).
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

// Whether the commit is on `main`: the compare says so (`ahead`, `identical`);
// a commit GitHub does not hold is not (false, an answer); any other failure
// is `502 upstream-unavailable`, never a guess.
async function readIsOnMain(read, sha) {
  requireSha(sha)

  try {
    const compared = await read(
      'GET /repos/{owner}/{repo}/compare/{basehead}',
      {
        basehead: `${sha}...${MAIN}`,
        per_page: 1
      }
    )

    return ON_MAIN_STATUSES.has(compared.status)
  } catch (error) {
    if (NO_SUCH_COMMIT.has(error?.status)) {
      return false
    }

    throw upstreamUnavailable()
  }
}

/**
 * Creates the GitHub-backed `SettingsSource`: the settings of
 * `ai-platform-environments` are its published releases (D16, D23), listed by
 * the release source with that repository, and `isOnMain` is the compare of a
 * release's commit to `main` (D20). Both read with one read-only App client
 * down-scoped to the repository, conditional on the ETag of the last response
 * (a 304 costs no rate limit); a read that fails or runs past the timeout is
 * `502 upstream-unavailable`, never a shorter list or a guess. A SHA is
 * checked by pattern before any URL is built. The client is built lazily, so
 * this is safe to construct with GitHub config unset.
 * @param {object} [deps]
 * @param {string} [deps.repo] - `owner/name`
 * @param {typeof createGithubAppClient} [deps.createClient]
 * @param {ReturnType<typeof createConditionalReader>} [deps.reader]
 * @param {number} [deps.timeoutMs] - the longest one GitHub call may take
 * @returns {import('#/adapters/release-source.js').SettingsSource}
 */
export function createGithubSettingsSource({
  repo = config.get('platform.environmentsRepo'),
  createClient = createGithubAppClient,
  reader = createConditionalReader(),
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const [owner, name] = repo.split('/')
  let client = null

  // The one client for the list and the compare: the same repository and the
  // same permission, so the token is asked for once.
  function sharedClient(options) {
    client ??= createClient(options)

    return client
  }

  const { listReleases } = createGithubReleaseSource({
    repo,
    createClient: sharedClient,
    reader,
    timeoutMs
  })

  function read(route, params) {
    return reader.read(
      sharedClient({
        repositoryNames: [name],
        permissions: RELEASE_READ_PERMISSIONS
      }),
      route,
      {
        owner,
        repo: name,
        ...params,
        request: { signal: AbortSignal.timeout(timeoutMs) }
      }
    )
  }

  return {
    listReleases,
    isOnMain: (sha) => readIsOnMain(read, sha)
  }
}
