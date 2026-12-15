import { statusCodes } from '../../common/constants/status-codes.js'
import { boomWithCode, Boom } from '../../common/helpers/boom-with-code.js'
import { acceptsSchemaVersion } from '../../common/helpers/pin-schema.js'
import { isReleaseTag } from '../../common/helpers/release-tag.js'
import { createTtlCache } from '../../common/helpers/ttl-cache.js'
import { config } from '../../config.js'
import { createGithubAppClient } from './github-app-client.js'
import {
  createConditionalReader,
  DEFAULT_GITHUB_TIMEOUT_MS,
  isNotFound
} from './github-conditional-reader.js'

// Read-only, down-scoped to the one repository: published releases and tags
// are contents.
const RELEASE_READ_PERMISSIONS = { contents: 'read' }

const PAGE_SIZE = 100
const DEFAULT_TIMEOUT_MS = DEFAULT_GITHUB_TIMEOUT_MS
const PIN_SCHEMA_PATH = 'schemas/pin.schema.json'

/**
 * Creates the one read the GitHub sources of a repository share: a call to
 * `route` with the repository filled in, made with a read-only App client down
 * to the repository (built on first use, so this is safe with GitHub config
 * unset), conditional on the ETag of the last response, and aborted after
 * `timeoutMs`.
 * @param {object} deps
 * @param {string} deps.repo - `owner/name`
 * @param {typeof createGithubAppClient} deps.createClient
 * @param {ReturnType<typeof createConditionalReader>} deps.reader
 * @param {number} [deps.timeoutMs]
 * @returns {(
 *   route: string,
 *   params?: object,
 *   options?: {isExpectedStatus?: (status: number) => boolean}
 * ) => Promise<any>}
 */
function createRepoRead ({
  repo,
  createClient,
  reader,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const [owner, name] = repo.split('/')
  let client = null

  return function read (route, params, options) {
    client ??= createClient({
      repositoryNames: [name],
      permissions: RELEASE_READ_PERMISSIONS
    })

    return reader.read(
      client,
      route,
      {
        owner,
        repo: name,
        ...params,
        request: { signal: AbortSignal.timeout(timeoutMs) }
      },
      options
    )
  }
}

function upstreamUnavailable () {
  return boomWithCode(
    Boom.badGateway,
    'The releases could not be read',
    'upstream-unavailable'
  )
}

function parsePinSchema (file) {
  try {
    return JSON.parse(Buffer.from(file.content, file.encoding).toString('utf8'))
  } catch {
    return null
  }
}

async function readAllPages (read, route) {
  const items = []

  for (let page = 1; ; page++) {
    const batch = await read(route, { per_page: PAGE_SIZE, page })

    items.push(...batch)

    if (batch.length < PAGE_SIZE) {
      return items
    }
  }
}

/**
 * Creates the GitHub-backed `ReleaseSource`: the published releases of
 * `ai-platform-infra`, read with the read-only App client. A release is a
 * `vX.Y.Z` tag that is neither a draft nor a pre-release; its commit is the
 * one its tag points at. Every page of both lists is read, conditional on the
 * ETag of the last response (a 304 costs no rate limit), and a read that
 * fails or runs past the timeout is `502 upstream-unavailable`, never a
 * shorter list. `acceptsPinSchema` reads one release's
 * `schemas/pin.schema.json` at its tag (Q6 A), and only when asked; a release's
 * schema never changes, so it is read once per tag. The release list is kept
 * for `listTtlMs` (config `platform.releasesCacheMs`), each caller given its
 * own copy, and is never kept after a failed read. The client is built lazily,
 * so this is safe to construct with
 * GitHub config unset.
 * @param {object} [deps]
 * @param {string} [deps.repo] - `owner/name`
 * @param {typeof createGithubAppClient} [deps.createClient]
 * @param {ReturnType<typeof createConditionalReader>} [deps.reader]
 * @param {number} [deps.timeoutMs] - the longest one GitHub call may take
 * @param {number} [deps.listTtlMs] - how long the release list is kept; 0 reads
 *   it every time
 * @param {() => number} [deps.now]
 * @returns {import('../release-source.js').ReleaseSource}
 */
function createGithubReleaseSource ({
  repo = config.get('platform.releasesRepo'),
  createClient = createGithubAppClient,
  reader = createConditionalReader(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  listTtlMs = config.get('platform.releasesCacheMs'),
  now = Date.now
} = {}) {
  const read = createRepoRead({ repo, createClient, reader, timeoutMs })
  const lists = createTtlCache({
    ttlMs: listTtlMs,
    now,
    observed: { system: 'github', operation: 'releases.list' }
  })
  // A published release's files never change, so a schema is read once per tag.
  const schemas = createTtlCache({
    ttlMs: Infinity,
    observed: { system: 'github', operation: 'schema.read' }
  })

  async function readPublished () {
    try {
      const [releases, tags] = await Promise.all([
        readAllPages(read, 'GET /repos/{owner}/{repo}/releases'),
        readAllPages(read, 'GET /repos/{owner}/{repo}/tags')
      ])
      const shaOf = new Map(tags.map((tag) => [tag.name, tag.commit.sha]))

      return releases
        .filter(
          (release) =>
            !release.draft &&
            !release.prerelease &&
            release.published_at &&
            isReleaseTag(release.tag_name) &&
            shaOf.has(release.tag_name)
        )
        .map((release) => ({
          tag: release.tag_name,
          sha: shaOf.get(release.tag_name),
          publishedAt: new Date(release.published_at).toISOString()
        }))
        .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    } catch {
      throw upstreamUnavailable()
    }
  }

  // The pin schema at a tag, or null for a release from before the pin schema
  // existed: no such file is an answer, not an outage.
  async function readPinSchema (tag) {
    try {
      return await read(
        'GET /repos/{owner}/{repo}/contents/{+path}',
        { path: PIN_SCHEMA_PATH, ref: tag },
        { isExpectedStatus: isNotFound }
      )
    } catch (error) {
      if (error?.status === statusCodes.notFound) {
        return null
      }

      throw upstreamUnavailable()
    }
  }

  return {
    async listReleases () {
      return [...(await lists.get('releases', readPublished))]
    },

    async acceptsPinSchema (tag, schemaVersion) {
      if (!isReleaseTag(tag)) {
        throw new TypeError(`Not a release tag: ${String(tag)}`)
      }

      const file = await schemas.get(tag, () => readPinSchema(tag))

      return (
        file !== null &&
        acceptsSchemaVersion(parsePinSchema(file), schemaVersion)
      )
    }
  }
}

export {
  RELEASE_READ_PERMISSIONS,
  DEFAULT_TIMEOUT_MS,
  createRepoRead,
  createGithubReleaseSource
}
