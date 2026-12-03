import { Boom, boomWithCode } from '#/common/helpers/boom-with-code.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { SETTINGS_PIN_SCHEMA } from '#/common/helpers/pin-schema.js'
import { pinPathOf } from '#/common/helpers/pin-path.js'
import { isOutOfOrder, orderOf } from '#/services/platform-order.js'
import { createPlatformChanges } from '#/services/platform-changes.js'
import { findRunning as readRunning } from '#/services/platform-runs.js'

/** Releases are offered this many at a time (design F, choice Y). */
export const RELEASE_PAGE_SIZE = 6

// Pin schemas read at once while looking for the floor.
const FLOOR_BATCH = 6

function notFound() {
  return boomWithCode(
    Boom.notFound,
    'No such environment',
    'environment-not-found'
  )
}

function invalidLimit() {
  return boomWithCode(
    Boom.badRequest,
    `limit must be a positive multiple of ${RELEASE_PAGE_SIZE}`,
    'invalid-request'
  )
}

function isValidLimit(limit) {
  return Number.isInteger(limit) && limit > 0 && limit % RELEASE_PAGE_SIZE === 0
}

// How deploying `tag` to the environment relates to what it runs (the pin
// stands in when nothing known runs) and to the environment before it (D7):
// one rule, so `order` and `outOfOrder` cannot disagree.
function orderingOf(environment, tag) {
  const input = {
    release: tag,
    running: environment.runs?.release ?? environment.pinned?.release ?? null,
    promotesFrom: environment.promotesFrom,
    sourceRunning: environment.sourceRunning
  }

  return { order: orderOf(input), outOfOrder: isOutOfOrder(input) }
}

// The pin as the page needs it, or null for no file or a file that names no
// release. The blob SHA is the `expectedBase` of the next write.
function toPin({ document, sha }) {
  if (typeof document?.release !== 'string') {
    return null
  }

  return {
    release: document.release,
    schemaVersion: document.schemaVersion,
    ...(document.schemaVersion === SETTINGS_PIN_SCHEMA && {
      settings: document.settings ?? null
    }),
    sha
  }
}

// Any read of a platform port that fails is `502 upstream-unavailable`, never
// a shorter or guessed answer.
async function upstream(logger, read) {
  try {
    return await read()
  } catch (error) {
    if (error?.isBoom) {
      throw error
    }

    logger.warn({ err: error }, 'A platform read failed')

    throw boomWithCode(
      Boom.badGateway,
      'The platform state could not be read',
      'upstream-unavailable'
    )
  }
}

async function loadEnvironment(
  { teamFileReader, findRunning, runDeps },
  name,
  registry
) {
  const promotesFrom =
    registry.find((entry) => entry.name === name)?.promotesFrom ?? null
  const [pin, runs, sourceRuns] = await Promise.all([
    teamFileReader.getCurrentDocument({ path: pinPathOf(name) }),
    findRunning(runDeps, name),
    promotesFrom ? findRunning(runDeps, promotesFrom) : null
  ])

  return {
    name,
    pinned: toPin(pin),
    runs,
    promotesFrom,
    sourceRunning: sourceRuns?.release ?? null
  }
}

// Whether a release may be offered to an environment: always when it is
// pinned at schema 1 (or has no pin); when pinned at schema 2, only when the
// release's own pin schema accepts schema 2 (the floor, D14).
function floorOf(releaseSource, environment) {
  return environment.pinned?.schemaVersion === SETTINGS_PIN_SCHEMA
    ? (tag) => releaseSource.acceptsPinSchema(tag, SETTINGS_PIN_SCHEMA)
    : async () => true
}

// Puts an accepted release on the page while there is room, and otherwise
// notes that another is offered beyond it (unless it is one shown anyway).
function placeOffered(scan, release, { limit, alreadyListed }) {
  if (scan.page.length < limit) {
    scan.page.push(release)
    return
  }

  scan.hasMore ||= !alreadyListed.has(release.tag)
}

// The newest `limit` offered releases, and whether any other is offered
// beyond them. Scans newest first in small parallel batches and stops as soon
// as it knows there is one more, so a schema 2 environment reads a page of pin
// schemas, not every release's.
async function offeredPage(releases, { limit, accepts, alreadyListed }) {
  const scan = { page: [], hasMore: false }

  for (let at = 0; at < releases.length && !scan.hasMore; at += FLOOR_BATCH) {
    const batch = releases.slice(at, at + FLOOR_BATCH)
    const accepted = await Promise.all(batch.map(({ tag }) => accepts(tag))) // NOSONAR: batches are sequential so the scan can stop early

    batch
      .filter((_release, index) => accepted[index])
      .forEach((release) =>
        placeOffered(scan, release, { limit, alreadyListed })
      )
  }

  return scan
}

// The releases beside the page: the pin's, always (it is what the
// environment is on), and the one the environment runs when it differs (after
// a failed apply) and is itself offered.
async function besidePage(environment, byTag, listed, accepts) {
  const beside = []
  const pinned = environment.pinned?.release
  const running = environment.runs?.release

  if (pinned && byTag.has(pinned)) {
    beside.push(pinned)
  }

  if (running && byTag.has(running) && !listed.has(running)) {
    const accepted = await accepts(running)

    if (accepted) {
      beside.push(running)
    }
  }

  return beside
}

function releasesView(environment, releases, listed) {
  return releases
    .filter(({ tag }) => listed.has(tag))
    .map((release) => ({
      ...release,
      ...orderingOf(environment, release.tag),
      current: release.tag === environment.pinned?.release
    }))
}

async function offeredReleases({ releaseSource }, environment, limit) {
  const releases = await releaseSource.listReleases()
  const byTag = new Map(releases.map((release) => [release.tag, release]))
  const accepts = floorOf(releaseSource, environment)
  const alreadyListed = new Set(
    [environment.pinned?.release, environment.runs?.release].filter(Boolean)
  )
  const { page, hasMore } = await offeredPage(releases, {
    limit,
    accepts,
    alreadyListed
  })
  const listed = new Set(page.map(({ tag }) => tag))

  for (const tag of await besidePage(environment, byTag, listed, accepts)) {
    listed.add(tag)
  }

  return { releases: releasesView(environment, releases, listed), hasMore }
}

async function getEnvironment(deps, name) {
  if (!deps.settings.environments.includes(name)) {
    throw notFound()
  }

  return upstream(deps.logger, async () =>
    loadEnvironment(
      deps,
      name,
      await deps.environmentRegistry.getEnvironments()
    )
  )
}

/**
 * The releases offered for an environment (D12): the newest `limit`, newest
 * first, with the pinned release (marked `current`) and the one the
 * environment runs, whether or not they are among them, each with its order
 * (D7); `hasMore` says whether more are offered beyond them. For an
 * environment pinned at schema 2, releases before the floor are left out
 * (D14).
 * @param {object} deps
 * @param {{environment: string, limit?: number}} params - `limit` a positive multiple of 6
 * @returns {Promise<{environment: string, runs: object|null, pinned: {release: string, schemaVersion: number}|null, promotesFrom: string|null, releases: Array<{tag: string, sha: string, publishedAt: string, order: string, outOfOrder: boolean, current: boolean}>, hasMore: boolean}>}
 */
async function listReleases(
  deps,
  { environment: name, limit = RELEASE_PAGE_SIZE }
) {
  if (!isValidLimit(limit)) {
    throw invalidLimit()
  }

  const environment = await getEnvironment(deps, name)

  return upstream(deps.logger, async () => ({
    environment: name,
    runs: environment.runs,
    pinned: environment.pinned && {
      release: environment.pinned.release,
      schemaVersion: environment.pinned.schemaVersion
    },
    promotesFrom: environment.promotesFrom,
    ...(await offeredReleases(deps, environment, limit))
  }))
}

/**
 * What a deployment of `release` to the environment needs (T4): the pin as
 * read (its blob SHA is the next write's base), the published release's tag
 * and commit, and its `order` and `outOfOrder` (D7). The release may be any
 * published one, however far down the list.
 * @param {object} deps
 * @param {{environment: string, release: string}} params
 * @returns {Promise<{environment: string, pin: object|null, release: {tag: string, sha: string}, order: string, outOfOrder: boolean, promotesFrom: string|null}>}
 * @throws {Error} 404 `environment-not-found`, 404 `release-not-found`, 502 `upstream-unavailable`
 */
async function resolveDeployment(deps, { environment: name, release: tag }) {
  const environment = await getEnvironment(deps, name)

  return upstream(deps.logger, async () => {
    const found = (await deps.releaseSource.listReleases()).find(
      (release) => release.tag === tag
    )

    if (!found) {
      throw boomWithCode(Boom.notFound, 'No such release', 'release-not-found')
    }

    return {
      environment: name,
      pin: environment.pinned,
      release: { tag: found.tag, sha: found.sha },
      ...orderingOf(environment, found.tag),
      promotesFrom: environment.promotesFrom
    }
  })
}

/**
 * Every configured environment with its pin on `main`, what it runs, the
 * environment it promotes from and what that one runs.
 * @param {object} deps
 * @returns {Promise<Array<{name: string, pinned: {release: string, schemaVersion: number, settings?: string|null, sha: string}|null, runs: {release: string, deployedAt: string|null}|null, promotesFrom: string|null, sourceRunning: string|null}>>}
 */
function listEnvironments(deps) {
  return upstream(deps.logger, async () => {
    const registry = await deps.environmentRegistry.getEnvironments()

    return Promise.all(
      deps.settings.environments.map((name) =>
        loadEnvironment(deps, name, registry)
      )
    )
  })
}

/**
 * The platform service (B24 P7a): what each environment's platform pin and
 * run say, and the releases a Platform Admin may deploy to it. It reads the
 * pin on `main`, what the environment runs (D6), the registry's
 * `promotesFrom` and the published releases, through ports; it writes
 * nothing. Any read that fails is `502 upstream-unavailable`, never a
 * shorter or guessed answer.
 * @param {object} deps
 * @param {import('mongodb').Db} deps.db
 * @param {import('#/adapters/team-file-reader.js').TeamFileReader} deps.teamFileReader
 * @param {import('#/adapters/release-source.js').ReleaseSource} deps.releaseSource
 * @param {import('#/adapters/environment-registry.js').EnvironmentRegistry} deps.environmentRegistry
 * @param {object} deps.runReader - the GitHub run reader (`getLatestPlatformApply`)
 * @param {{repositories: {deployments: string}, environments: string[]}} deps.settings - the GitOps settings: the deployments repository and the configured environments (D8)
 * @param {typeof readRunning} [deps.findRunning]
 * @param {{warn: Function}} [deps.logger]
 */
export function createPlatformService({
  db,
  teamFileReader,
  releaseSource,
  environmentRegistry,
  runReader,
  settings,
  findRunning = readRunning,
  logger = createLogger()
}) {
  const repository = settings.repositories.deployments
  const deps = {
    teamFileReader,
    releaseSource,
    environmentRegistry,
    settings,
    findRunning,
    logger,
    runDeps: { db, teamFileReader, runReader, repository }
  }
  const changes = createPlatformChanges({
    db,
    teamFileReader,
    repository,
    logger
  })

  return {
    listEnvironments: () => listEnvironments(deps),

    /**
     * One configured environment, as `listEnvironments` returns it.
     * @param {string} name
     * @returns {Promise<object>}
     * @throws {Error} 404 `environment-not-found` when it is not configured
     */
    getEnvironment: (name) => getEnvironment(deps, name),

    listReleases: (params) => listReleases(deps, params),

    resolveDeployment: (params) => resolveDeployment(deps, params),

    /**
     * The changes to the configured environments' pins: those in progress and
     * the most recent ended, each with its `source` (`portal`, `release` or
     * `break-glass`), release, previous release and order (the Contract's
     * `change`, without the requester's name).
     * @param {{limit: number}} params - the most ended changes returned
     * @returns {Promise<{inProgress: object[], recent: object[]}>}
     * @throws {Error} 502 `upstream-unavailable` when a pin cannot be read
     */
    listChanges: ({ limit }) =>
      upstream(logger, () =>
        changes.list({ environments: settings.environments, limit })
      )
  }
}
