import { boomWithCode, Boom } from '../../common/helpers/boom-with-code.js'
import { isEnvironmentName } from '../../common/helpers/environment-name.js'
import { config } from '../../config.js'
import { createGithubAppClient } from './github-app-client.js'
import {
  createConditionalReader,
  DEFAULT_GITHUB_TIMEOUT_MS
} from './github-conditional-reader.js'

// Read-only, down-scoped to the one repository: registry.json is contents.
const REGISTRY_READ_PERMISSIONS = { contents: 'read' }

const REGISTRY_PATH = 'registry.json'

// An entry as the service uses it. The registry is fetched, so its names are
// untrusted input that reaches a database filter, a GitHub path and an
// artifact name: an entry whose name, or whose `promotesFrom`, is not an
// environment name makes the whole registry unusable (thrown here, so
// `502 upstream-unavailable`), never a guess at what it meant.
function toEnvironment (entry) {
  const promotesFrom = entry?.promotesFrom ?? null

  if (
    !isEnvironmentName(entry?.name) ||
    (promotesFrom !== null && !isEnvironmentName(promotesFrom))
  ) {
    throw new TypeError('The registry holds an entry that is not valid')
  }

  return { name: entry.name, promotesFrom }
}

/**
 * Creates the GitHub-backed `EnvironmentRegistry`: `registry.json` on `main`
 * in `ai-platform-environments`, read with the read-only App client and
 * conditional on its ETag. A read that fails, runs past the timeout or does
 * not hold an `environments` list is `502 upstream-unavailable`. The client
 * is built lazily, so this is safe to construct with GitHub config unset.
 * @param {object} [deps]
 * @param {string} [deps.repo] - `owner/name`
 * @param {typeof createGithubAppClient} [deps.createClient]
 * @param {ReturnType<typeof createConditionalReader>} [deps.reader]
 * @param {number} [deps.timeoutMs]
 * @returns {import('../environment-registry.js').EnvironmentRegistry}
 */
function createGithubEnvironmentRegistry ({
  repo = config.get('platform.environmentsRepo'),
  createClient = createGithubAppClient,
  reader = createConditionalReader(),
  timeoutMs = DEFAULT_GITHUB_TIMEOUT_MS
} = {}) {
  const [owner, name] = repo.split('/')
  let client = null

  return {
    async getEnvironments () {
      try {
        client ??= createClient({
          repositoryNames: [name],
          permissions: REGISTRY_READ_PERMISSIONS
        })

        const file = await reader.read(
          client,
          'GET /repos/{owner}/{repo}/contents/{+path}',
          {
            owner,
            repo: name,
            path: REGISTRY_PATH,
            ref: 'main',
            request: { signal: AbortSignal.timeout(timeoutMs) }
          }
        )
        const { environments } = JSON.parse(
          Buffer.from(file.content, file.encoding).toString('utf8')
        )

        return environments.map(toEnvironment)
      } catch {
        throw boomWithCode(
          Boom.badGateway,
          'The environment registry could not be read',
          'upstream-unavailable'
        )
      }
    }
  }
}

export {
  REGISTRY_READ_PERMISSIONS,
  createGithubEnvironmentRegistry
}
