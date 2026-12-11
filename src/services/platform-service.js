import { Boom, boomWithCode } from '../common/helpers/boom-with-code.js'
import { createLogger } from '../common/helpers/logging/logger.js'
import {
  timedPlatformRead
} from '../common/helpers/logging/timed-platform-read.js'
import { SETTINGS_PIN_SCHEMA } from '../common/helpers/pin-schema.js'
import { compareReleases, isReleaseTag } from '../common/helpers/release-tag.js'
import { config } from '../config.js'
import { createPlatformChanges } from './platform-changes.js'
import {
  isOutOfOrder,
  ORDER,
  orderOf,
  settingsOrderOf
} from './platform-order.js'
import { createPlatformReads } from './platform-reads.js'
import { findRunning as readRunning } from './platform-runs.js'

/** Releases are offered this many at a time (design F, choice Y). */
const RELEASE_PAGE_SIZE = 6

/**
 * Settings releases are offered this many at a time, as releases are (design F,
 * choice X).
 */
const SETTINGS_PAGE_SIZE = RELEASE_PAGE_SIZE

// Pin schemas read at once while looking for the floor.
const FLOOR_BATCH = 6

function notFound () {
  return boomWithCode(
    Boom.notFound,
    'No such environment',
    'environment-not-found'
  )
}

function invalidLimit () {
  return boomWithCode(
    Boom.badRequest,
    `limit must be a positive multiple of ${RELEASE_PAGE_SIZE}`,
    'invalid-request'
  )
}

function isValidLimit (limit) {
  return Number.isInteger(limit) && limit > 0 && limit % RELEASE_PAGE_SIZE === 0
}

// How deploying `tag` to the environment relates to what it runs (the pin
// stands in when nothing known runs) and to the environment before it (D7):
// one rule, so `order` and `outOfOrder` cannot disagree.
function orderingOf (environment, tag) {
  const input = {
    release: tag,
    running: environment.runs?.release ?? environment.pinned?.release ?? null,
    promotesFrom: environment.promotesFrom,
    sourceRunning: environment.sourceRunning
  }

  return { order: orderOf(input), outOfOrder: isOutOfOrder(input) }
}

// The pin as the page needs it, or null for no file or a file that names no
// release. The blob SHA is the `expectedBase` of the next write. A schema 2 pin
// names its settings release (a tag) and that release's commit.
function toPin ({ document, sha }) {
  if (typeof document?.release !== 'string') {
    return null
  }

  return {
    release: document.release,
    schemaVersion: document.schemaVersion,
    ...(document.schemaVersion === SETTINGS_PIN_SCHEMA && {
      settings: document.settings ?? null,
      settingsSha: document.settingsSha ?? null
    }),
    sha
  }
}

// Any read of a platform port that fails is `502 upstream-unavailable`, never
// a shorter or guessed answer.
async function upstream (logger, read) {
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

// The environment's own pin and run state are started at once, without
// waiting for the registry: only the source environment's run state needs it,
// to know which environment that is. `registry` is a promise, shared by the
// callers that load several environments.
async function loadEnvironment ({ reads }, name, registry, { freshPin } = {}) {
  const promotion = Promise.resolve(registry).then(async (entries) => {
    const source =
      entries.find((entry) => entry.name === name)?.promotesFrom ?? null

    return {
      promotesFrom: source,
      sourceRuns: source
        ? await reads.running(source, 'promotion-source-state')
        : null
    }
  })
  const [pin, runs, { promotesFrom, sourceRuns }] = await Promise.all([
    reads.pin(name, { fresh: freshPin }),
    reads.running(name),
    promotion
  ])

  return {
    name,
    pinned: toPin(pin),
    runs,
    promotesFrom,
    sourceRunning: sourceRuns?.release ?? null
  }
}

// Whether a release may be offered to an environment, whatever its pin's
// schema: only when the release's own pin schema accepts schema 2 (the floor,
// D6, D14), because every portal pin from P7b is schema 2, so the list never
// offers a release the deployment would refuse.
function floorOf (releaseSource) {
  return (tag) => releaseSource.acceptsPinSchema(tag, SETTINGS_PIN_SCHEMA)
}

// Puts an accepted release on the page while there is room, and otherwise
// notes that another is offered beyond it (unless it is one shown anyway).
function placeOffered (scan, release, { limit, alreadyListed }) {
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
async function offeredPage (releases, { limit, accepts, alreadyListed }) {
  const scan = { page: [], hasMore: false }

  for (let at = 0; at < releases.length && !scan.hasMore; at += FLOOR_BATCH) {
    const batch = releases.slice(at, at + FLOOR_BATCH)
    const lookups = batch.map(({ tag }) => accepts(tag))
    // Batches are sequential so the scan can stop early.
    const accepted = await Promise.all(lookups) // NOSONAR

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
async function besidePage (environment, byTag, listed, accepts) {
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

function releasesView (environment, releases, listed) {
  return releases
    .filter(({ tag }) => listed.has(tag))
    .map((release) => ({
      ...release,
      ...orderingOf(environment, release.tag),
      current: release.tag === environment.pinned?.release
    }))
}

async function offeredReleases (
  { releaseSource, logger },
  environment,
  limit
) {
  const releases = await timedPlatformRead(logger, 'release-list', () =>
    releaseSource.listReleases()
  )
  const byTag = new Map(releases.map((release) => [release.tag, release]))
  const accepts = floorOf(releaseSource)
  const alreadyListed = new Set(
    [environment.pinned?.release, environment.runs?.release].filter(Boolean)
  )
  return timedPlatformRead(logger, 'release-compatibility', async () => {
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
  })
}

function requireConfigured ({ settings }, name) {
  if (!settings.environments.includes(name)) {
    throw notFound()
  }
}

async function getEnvironment (deps, name, options) {
  requireConfigured(deps, name)

  return upstream(deps.logger, async () =>
    loadEnvironment(deps, name, deps.reads.registry(), options)
  )
}

/**
 * The releases offered for an environment (D12): the newest `limit`, newest
 * first, with the pinned release (marked `current`) and the one the
 * environment runs, whether or not they are among them, each with its order
 * (D7); `hasMore` says whether more are offered beyond them. Releases before
 * the floor are left out, whatever the schema of the pin (D6, D14).
 * @param {object} deps
 * @param {{environment: string, limit?: number}} params - `limit` a positive
 *   multiple of 6
 * @returns {Promise<
 *   {
 *     environment: string,
 *     runs: object|null,
 *     pinned: {release: string, schemaVersion: number}|null,
 *     promotesFrom: string|null,
 *     releases: Array<
 *       {
 *         tag: string,
 *         sha: string,
 *         publishedAt: string,
 *         order: string,
 *         outOfOrder: boolean,
 *         current: boolean
 *       }
 *     >,
 *     hasMore: boolean
 *   }
 * >}
 */
async function listReleases (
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

function invalidInclude () {
  return boomWithCode(
    Boom.badRequest,
    'include must be a settings release tag, vX.Y.Z',
    'invalid-request'
  )
}

// The release as the list shows it: the tag, its commit, when it was
// published (null for the pin's own settings when no longer published: they
// are listed whatever the source says), whether the pin and the run name it,
// and its order against the pin's settings (a rollback when earlier).
function settingsView (release, { pinned, running }) {
  return {
    tag: release.tag,
    sha: release.sha,
    publishedAt: release.publishedAt ?? null,
    current: release.tag === pinned,
    runs: release.tag === running,
    order: settingsOrderOf({ settings: release.tag, pinned })
  }
}

// Newest first by version (D23), so v0.10.0 follows v0.9.0 whatever order the
// source lists them in.
function newestVersionFirst (a, b) {
  return compareReleases(b.tag, a.tag)
}

// A release the pin names but the source does not list (it is no longer
// published): kept, with the commit the pin holds, so the settings an
// environment is pinned to are never hidden, and a deployment of them is
// accepted without a read (`resolveSettings`). No other unpublished tag is
// held: a deployment of one is refused (`settings-not-found`).
function heldRelease (tag, sha) {
  return { tag, sha, publishedAt: null }
}

// The releases beside the page, each once (D23): the pinned one, always, from
// the source when it lists it and else as held; the one that runs and an
// `include`, only when the source lists them.
function settingsBeside ({ byTag, listed }, environment, include) {
  const pinned = environment.pinned
  const running = environment.runs?.settings
  const wanted = [
    pinned?.settings &&
      (byTag.get(pinned.settings) ??
        heldRelease(pinned.settings, pinned.settingsSha ?? null)),
    running && byTag.get(running.tag),
    include && byTag.get(include)
  ].filter((release) => release && isReleaseTag(release.tag))
  const beside = []

  for (const release of wanted) {
    if (!listed.has(release.tag)) {
      listed.add(release.tag)
      beside.push(release)
    }
  }

  return beside
}

// The newest `limit` releases by version, and beside them the pinned one, the
// one that runs and the one asked for with `include`, each once. `hasMore` is
// whether any release follows the page that is not listed anyway.
async function offeredSettings (
  { settingsSource, logger },
  environment,
  params
) {
  const releases = (
    await timedPlatformRead(logger, 'settings-list', () =>
      settingsSource.listReleases()
    )
  ).sort(newestVersionFirst)
  const page = releases.slice(0, params.limit)
  const listed = new Set(page.map(({ tag }) => tag))
  const byTag = new Map(releases.map((release) => [release.tag, release]))
  const beside = settingsBeside({ byTag, listed }, environment, params.include)
  const marks = {
    pinned: environment.pinned?.settings ?? null,
    running: environment.runs?.settings?.tag ?? null
  }

  return {
    settings: [...page, ...beside]
      .sort(newestVersionFirst)
      .map((release) => settingsView(release, marks)),
    hasMore: releases
      .slice(params.limit)
      .some(({ tag }) => !beside.some((offered) => offered.tag === tag))
  }
}

/**
 * The settings releases offered for an environment (D23, D15): the newest
 * `limit` published releases of `ai-platform-environments` by version, newest
 * first, with the release its pin holds (`current`), the one it runs (`runs`)
 * and an optional `include` that is published, whether or not they are among
 * the newest; `hasMore` says whether more releases follow the page. The
 * pin's own settings are always listed, with `publishedAt` null and the
 * pin's commit when the source no longer lists them (a deployment of them is
 * accepted); the release it runs and an `include` are listed only when
 * published, as a deployment of any other unpublished tag is refused. Each
 * carries its `order` against the pin's settings (`rollback` when earlier). No
 * release notes and no author.
 * @param {object} deps
 * @param {{environment: string, limit?: number, include?: string}} params -
 *   `limit` a positive multiple of 6; `include` a `vX.Y.Z` release tag
 * @returns {Promise<
 *   {
 *     environment: string,
 *     pinned: {settings: string|null, settingsSha: string|null},
 *     runs: {settings: string, settingsSha: string|null}|null,
 *     settings: Array<
 *       {
 *         tag: string,
 *         sha: string,
 *         publishedAt: string|null,
 *         current: boolean,
 *         runs: boolean,
 *         order: string
 *       }
 *     >,
 *     hasMore: boolean
 *   }
 * >}
 * @throws {Error} 400 `invalid-request`, 404 `environment-not-found`, 502
 *   `upstream-unavailable`
 */
async function listSettings (
  deps,
  { environment: name, limit = SETTINGS_PAGE_SIZE, include }
) {
  if (!isValidLimit(limit)) {
    throw invalidLimit()
  }

  if (include !== undefined && !isReleaseTag(include)) {
    throw invalidInclude()
  }

  const environment = await getEnvironment(deps, name)
  const running = environment.runs?.settings

  return upstream(deps.logger, async () => ({
    environment: name,
    pinned: {
      settings: environment.pinned?.settings ?? null,
      settingsSha: environment.pinned?.settingsSha ?? null
    },
    runs: running
      ? { settings: running.tag, settingsSha: running.sha ?? null }
      : null,
    ...(await offeredSettings(deps, environment, { limit, include }))
  }))
}

// The commit of the settings release a deployment names (D23). When the tag
// is the settings the pin already names, the pin's own commit stands, with no
// read: what the environment is on is not asked about again. Else the tag must
// be a published release (`settings-not-found`) whose commit is on `main`
// (`settings-not-found`, D20).
async function resolveSettings ({ settingsSource }, environment, tag) {
  const { pinned } = environment

  if (pinned?.settings === tag && typeof pinned.settingsSha === 'string') {
    return pinned.settingsSha
  }

  const found = (await settingsSource.listReleases()).find(
    (release) => release.tag === tag
  )

  if (!found || !(await settingsSource.isOnMain(found.sha))) {
    throw boomWithCode(
      Boom.notFound,
      'No such settings release on main',
      'settings-not-found'
    )
  }

  return found.sha
}

// The published releases, read while the environment is loaded, not after it:
// they do not depend on it. The settings are not read ahead, as a deployment
// that is refused or keeps the pin's settings reads none of them. A failure
// before the list is awaited is marked handled here so it is not reported as
// unhandled when the environment fails first; it still rejects where awaited.
function startReleasesRead ({ releaseSource }) {
  const releases = releaseSource.listReleases()

  releases.catch(() => {})

  return releases
}

/**
 * What a deployment of `release` at `settings` to the environment needs (T4,
 * P7b): the pin as read (its blob SHA is the next write's base), the published
 * release's tag and commit, the settings release (a published release whose
 * commit is on `main`, D20, D23) with its commit, and the `order` and
 * `outOfOrder` (D7). The release may be any published one, however far down
 * the list. A settings-only change, the release the pin already names, is in
 * order and never out of order, and asks for a reason only when its settings
 * are earlier than the pin's (`settingsOrder` `rollback`, design F). Settings
 * that are the
 * pin's own keep the pin's commit, read from nowhere. `onPinRead`, when given,
 * is called with the pin as soon as the environment is read, before anything
 * can refuse, so a caller can record what the pin held with a refusal.
 * @param {object} deps
 * @param {{environment: string, release: string, settings: string}} params -
 *   `settings` a `vX.Y.Z` release tag
 * @param {{onPinRead?: (pin: object|null) => void}} [hooks]
 * @returns {Promise<
 *   {
 *     environment: string,
 *     pin: object|null,
 *     release: {tag: string, sha: string},
 *     settings: string,
 *     settingsSha: string,
 *     order: string,
 *     outOfOrder: boolean,
 *     settingsOrder: string,
 *     promotesFrom: string|null
 *   }
 * >}
 * @throws {Error} 404 `environment-not-found`, `release-not-found`,
 *   `settings-not-found`, 502 `upstream-unavailable`
 */
async function resolveDeployment (
  deps,
  { environment: name, release: tag, settings },
  { onPinRead } = {}
) {
  requireConfigured(deps, name)

  const releases = startReleasesRead(deps)
  const environment = await getEnvironment(deps, name, { freshPin: true })

  onPinRead?.(environment.pinned)

  return upstream(deps.logger, async () => {
    const found = (await releases).find((release) => release.tag === tag)

    if (!found) {
      throw boomWithCode(Boom.notFound, 'No such release', 'release-not-found')
    }

    const settingsSha = await resolveSettings(deps, environment, settings)

    return {
      environment: name,
      pin: environment.pinned,
      release: { tag: found.tag, sha: found.sha },
      settings,
      settingsSha,
      ...(tag === environment.pinned?.release
        ? { order: ORDER.IN_ORDER, outOfOrder: false }
        : orderingOf(environment, found.tag)),
      settingsOrder: settingsOrderOf({
        settings,
        pinned: environment.pinned?.settings
      }),
      promotesFrom: environment.promotesFrom
    }
  })
}

/**
 * Every configured environment with its pin on `main`, what it runs, the
 * environment it promotes from and what that one runs.
 * @param {object} deps
 * @returns {Promise<
 *   Array<
 *     {
 *       name: string,
 *       pinned: {
 *         release: string,
 *         schemaVersion: number,
 *         settings?: string|null,
 *         settingsSha?: string|null,
 *         sha: string
 *       }|null,
 *       runs: {
 *         release: string,
 *         settings: {tag: string, sha: string|null}|null,
 *         deployedAt: string|null
 *       }|null,
 *       promotesFrom: string|null,
 *       sourceRunning: string|null
 *     }
 *   >
 * >}
 */
function listEnvironments (deps) {
  return upstream(deps.logger, async () => {
    const registry = deps.reads.registry()

    // The registry is awaited with the environments, so a failed read is a
    // failure (and never unhandled) even when no environment is configured.
    const [, environments] = await Promise.all([
      registry,
      Promise.all(
        deps.settings.environments.map((name) =>
          loadEnvironment(deps, name, registry)
        )
      )
    ])

    return environments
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
 * @param {import('../adapters/team-file-reader.js').TeamFileReader}
 *   deps.teamFileReader
 * @param {import('../adapters/release-source.js').ReleaseSource}
 *   deps.releaseSource
 * @param {import('../adapters/release-source.js').SettingsSource}
 *   deps.settingsSource
 * @param {import('../adapters/environment-registry.js').EnvironmentRegistry}
 *   deps.environmentRegistry
 * @param {object} deps.runReader - the GitHub run reader
 *   (`getLatestPlatformApply`)
 * @param {{repositories: {deployments: string}, environments: string[]}}
 *   deps.settings - the GitOps settings: the deployments repository and the
 *   configured environments (D8)
 * @param {typeof readRunning} [deps.findRunning]
 * @param {number} [deps.environmentCacheMs] - how long the registry and a pin
 *   are kept for the pages; a deployment reads the pin again (config
 *   `platform.environmentCacheMs` when not given)
 * @param {number} [deps.runningCacheMs] - how long what an environment runs is
 *   kept (config `platform.runningCacheMs` when not given)
 * @param {() => number} [deps.now]
 * @param {Pick<import('pino').Logger, 'info'|'warn'>} [deps.logger]
 */
function createPlatformService ({
  db,
  teamFileReader,
  releaseSource,
  settingsSource,
  environmentRegistry,
  runReader,
  settings,
  findRunning = readRunning,
  environmentCacheMs = config.get('platform.environmentCacheMs'),
  runningCacheMs = config.get('platform.runningCacheMs'),
  now,
  logger = createLogger()
}) {
  const repository = settings.repositories.deployments
  const runDeps = { db, teamFileReader, runReader, repository }
  const deps = {
    releaseSource,
    settingsSource,
    settings,
    logger,
    reads: createPlatformReads({
      teamFileReader,
      environmentRegistry,
      findRunning,
      runDeps,
      logger,
      environmentCacheMs,
      runningCacheMs,
      now
    })
  }
  const changes = createPlatformChanges({
    db,
    teamFileReader,
    repository,
    logger
  })

  return {
    listEnvironments: () =>
      timedPlatformRead(logger, 'environments', () => listEnvironments(deps)),

    /**
     * One configured environment, as `listEnvironments` returns it.
     * @param {string} name
     * @returns {Promise<object>}
     * @throws {Error} 404 `environment-not-found` when it is not configured
     */
    getEnvironment: (name) => getEnvironment(deps, name),

    listReleases: (params) =>
      timedPlatformRead(logger, 'releases', () => listReleases(deps, params)),

    listSettings: (params) =>
      timedPlatformRead(logger, 'settings', () => listSettings(deps, params)),
    resolveDeployment: (params, hooks) =>
      timedPlatformRead(logger, 'resolve-deployment', () =>
        resolveDeployment(deps, params, hooks)
      ),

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
      timedPlatformRead(logger, 'change-history', () =>
        upstream(logger, () =>
          changes.list({ environments: settings.environments, limit })
        )
      )
  }
}

export { RELEASE_PAGE_SIZE, SETTINGS_PAGE_SIZE, createPlatformService }
