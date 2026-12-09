import { isDeepStrictEqual } from 'node:util'

import { statusCodes } from '../common/constants/status-codes.js'
import { createLogger } from '../common/helpers/logging/logger.js'
import { pinPathOf } from '../common/helpers/pin-path.js'
import { compareReleases, isReleaseTag } from '../common/helpers/release-tag.js'
import { textOrNull } from '../common/helpers/text-or-null.js'
import {
  findBreakGlassCommits,
  findExternalPinOperations,
  findExternalPinOperationsAtCommits,
  findPlatformPins
} from '../operations/operation-repository.js'
import { rankOf } from '../operations/operation-state-machine.js'
import { finishedAtOf } from '../operations/operation-view.js'
import { ORDER, settingsOrderOfChange } from './platform-order.js'

// The changes the Platform deployments tab lists (design F, the Contract's
// `change`): what an environment's pin was set to, by whom or what, newest
// first. Three kinds of change write a pin:
// - `portal`: a deployment a Platform Admin asked for here (`pin.write`);
// - `release`: a run the portal did not start that wrote the pin, in practice
//   the release `autoPin`; it names the pin's path, so it is found by it;
// - `break-glass`: an engineer's commit. It names no file, so the pin is read
//   at the commit and at its parent, and the commit is a change only when it
//   changed the pin.
// The release of a change the portal did not start is read from the pin at its
// commit (as D6 reads what an environment runs): the portal records it for
// no one else. A commit is immutable, so each read is made once and kept.
// A pin that can never be read (it is not JSON, or GitHub no longer serves the
// commit) leaves that one change out, logged and remembered as such, so one
// bad commit does not take the whole tab down for good; any other failure of
// a read (GitHub down, a rate limit) throws and is not kept.

/** Where a change to a pin came from. */
const SOURCE = Object.freeze({
  PORTAL: 'portal',
  RELEASE: 'release',
  BREAK_GLASS: 'break-glass'
})

// An operation that shows no change (a break-glass commit that left the pin
// alone, a run whose pin names no release) is read and dropped, so the
// operations are read a page at a time until enough show one.
const PAGE = 20
// The most pages read of a kind, so a long run of those that show nothing
// cannot cost a GitHub read for each of them.
const MAX_PAGES = 10
const OPEN_LIMIT = 20
const MAX_KEPT_READS = 500
// GitHub answers that a commit or file is gone (404, 410) or cannot be
// resolved (422): asking again gets the same answer.
const GONE_STATUSES = new Set([
  statusCodes.notFound,
  statusCodes.gone,
  statusCodes.unprocessableEntity
])

// A read that failed for a lasting reason: the pin does not parse
// (`JSON.parse` in the GitHub reader) or the commit is gone.
function isUnreadable (error) {
  return error instanceof SyntaxError || GONE_STATUSES.has(error?.status)
}

// An earlier release makes a rollback. Only a release tag can be told apart,
// and whether the environment before had applied it is not known of a change
// the portal did not start, so the order is in order or a rollback.
function orderOf (release, previousRelease) {
  return isReleaseTag(release) &&
    isReleaseTag(previousRelease) &&
    compareReleases(release, previousRelease) < 0
    ? ORDER.ROLLBACK
    : ORDER.IN_ORDER
}

function releaseOf (document) {
  return textOrNull(document?.release)
}

// The settings release (a tag) a pin names: null for a schema 1 pin, which has
// none.
function settingsOf (document) {
  return textOrNull(document?.settings)
}

function lastEventAt (operation) {
  return operation.history?.at(-1)?.at ?? operation.updatedAt ?? null
}

function portalChange (operation) {
  const { release, previousRelease, settings, previousSettings, order } =
    operation.pin

  return {
    id: operation._id,
    environment: operation.environment,
    release,
    previousRelease,
    settings: settings ?? null,
    previousSettings: previousSettings ?? null,
    order,
    settingsOrder: settingsOrderOfChange({ settings, previousSettings }),
    state: operation.state,
    source: SOURCE.PORTAL,
    requestedByUserId: operation.requestedByUserId,
    createdAt: operation.createdAt,
    finishedAt: finishedAtOf(operation)
  }
}

// The portal records no requester for a change it did not start.
function externalChange (
  operation,
  source,
  { release, previousRelease, settings, previousSettings },
  open
) {
  return {
    id: operation._id,
    environment: operation.environment,
    release,
    previousRelease,
    settings,
    previousSettings,
    order: orderOf(release, previousRelease),
    settingsOrder: settingsOrderOfChange({ settings, previousSettings }),
    state: operation.state,
    source,
    createdAt: operation.createdAt,
    finishedAt: open ? null : lastEventAt(operation)
  }
}

const newestFirst = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)

// Whether two runs committed the same commit to the same pin.
function sameCommit (a, b) {
  return (
    a._id !== b._id &&
    a.target?.path === b.target.path &&
    a.gitops?.commitSha === b.gitops.commitSha
  )
}

// Whether `a` is further along than `b`: its state ranks higher, or ranks the
// same and it was recorded later (the larger id, at the same time).
function isFurtherAlong (a, b) {
  const ranked = (rankOf(a) ?? 0) - (rankOf(b) ?? 0)

  if (ranked !== 0) {
    return ranked > 0
  }

  return a.createdAt === b.createdAt ? a._id > b._id : a.createdAt > b.createdAt
}

// Whether `other` is the same change as `operation` and further along.
function supersedes (other, operation) {
  return sameCommit(other, operation) && isFurtherAlong(other, operation)
}

// A pin at a commit never changes, so what was read of it is kept (and
// emptied past a limit, so memory stays bounded). A pin that can never be
// read is kept as no pin: the change is left out, once logged.
function createKeptReads (logger) {
  const reads = new Map()

  return async function once (key, read) {
    if (!reads.has(key)) {
      if (reads.size >= MAX_KEPT_READS) {
        reads.clear()
      }

      reads.set(
        key,
        read().catch((error) => {
          if (!isUnreadable(error)) {
            throw error
          }

          logger.warn(
            { err: error, read: key },
            'A past change to a platform pin cannot be read and is left out'
          )

          return null
        })
      )
    }

    try {
      return await reads.get(key)
    } catch (error) {
      reads.delete(key)

      throw error
    }
  }
}

// The pin a run committed: its release and the one it replaced. A run that
// has not committed yet (no commit) has no release to show.
function pinOfRun ({ teamFileReader, once }, operation) {
  const commitSha = operation.gitops?.commitSha

  if (typeof commitSha !== 'string') {
    return null
  }

  return once(`run ${operation.target.path}@${commitSha}`, async () => {
    const { document } = await teamFileReader.getDocumentAt({
      path: operation.target.path,
      commitSha
    })
    const release = releaseOf(document)

    return release
      ? {
          release,
          previousRelease: textOrNull(document.previousRelease),
          settings: settingsOf(document),
          previousSettings: textOrNull(document.previousSettings)
        }
      : null
  })
}

// The pin a break-glass commit left, when it changed the pin.
function pinOfCommit ({ teamFileReader, once }, operation) {
  const path = pinPathOf(operation.environment)
  const { commitSha } = operation.gitops

  return once(`commit ${path}@${commitSha}`, async () => {
    const [{ document }, { document: before }] = await Promise.all([
      teamFileReader.getDocumentAt({ path, commitSha }),
      teamFileReader.getPreviousDocument({ path, commitSha })
    ])
    const release = releaseOf(document)

    return release && !isDeepStrictEqual(document, before)
      ? {
          release,
          previousRelease: releaseOf(before),
          settings: settingsOf(document),
          previousSettings: settingsOf(before)
        }
      : null
  })
}

// The changes of the operations whose pin shows one (`pinOf` is null for the
// rest, which are left out).
async function changesOf (operations, pinOf, toChange) {
  const changes = await Promise.all(
    operations.map(async (operation) => {
      const pin = await pinOf(operation)

      return pin && toChange(operation, pin)
    })
  )

  return changes.filter(Boolean)
}

// A submit and the apply of its commit are two runs the portal records as two
// operations (each keyed by its run). They share the commit, so of the runs
// that committed the same commit to the same pin, only the one furthest along
// is the change (the later, of equals). A submit that has committed and whose
// apply has started is already left out of the open runs by the query.
async function withoutSupersededRuns (db, operations) {
  const committed = operations.filter(
    ({ gitops }) => typeof gitops?.commitSha === 'string'
  )

  if (committed.length === 0) {
    return operations
  }

  const same = await findExternalPinOperationsAtCommits(db, {
    paths: committed.map(({ target }) => target.path),
    commitShas: committed.map(({ gitops }) => gitops.commitSha)
  })

  return operations.filter(
    (operation) => !same.some((other) => supersedes(other, operation))
  )
}

// The newest `limit` changes of a kind, or all there are: one page of
// operations after another, so a run of operations that show no change (a
// commit that left the pin alone, a pin that names no release) cannot hide
// one behind them, up to `MAX_PAGES` pages (then what was found, with a
// warning).
async function pagedChanges ({
  findPage,
  toChanges,
  limit,
  kind,
  context,
  logger
}) {
  const changes = []
  let page = 0
  let exhausted = false

  while (changes.length < limit && !exhausted && page < MAX_PAGES) {
    const paging = { limit: PAGE, skip: page * PAGE }
    const operations = await findPage(paging) // NOSONAR

    changes.push(...(await toChanges(operations))) // NOSONAR
    exhausted = operations.length < PAGE
    page += 1
  }

  if (changes.length < limit && !exhausted) {
    logger.warn(
      { ...context, pages: MAX_PAGES },
      `The ${kind} read for the platform changes stopped at the page limit`
    )
  }

  return changes
}

// The three kinds of change the portal did not start, each a page at a time.
function createExternalFinders ({ db, repository, logger, readers }) {
  const toRelease = (open) => (operation, pin) =>
    externalChange(operation, SOURCE.RELEASE, pin, open)
  const runs = (open) => async (operations) =>
    changesOf(
      open ? await withoutSupersededRuns(db, operations) : operations,
      (operation) => pinOfRun(readers, operation),
      toRelease(open)
    )

  return {
    breakGlass: (environments, limit) =>
      pagedChanges({
        findPage: (page) =>
          findBreakGlassCommits(db, { environments, repository, ...page }),
        toChanges: (operations) =>
          changesOf(
            operations,
            (operation) => pinOfCommit(readers, operation),
            (operation, pin) =>
              externalChange(operation, SOURCE.BREAK_GLASS, pin, false)
          ),
        limit,
        kind: 'break-glass commits',
        context: { environments },
        logger
      }),

    recentRuns: (environments, limit) =>
      pagedChanges({
        findPage: (page) =>
          findExternalPinOperations(db, {
            environments,
            status: 'recent',
            ...page
          }),
        toChanges: runs(false),
        limit,
        kind: 'runs',
        context: { environments },
        logger
      }),

    openRuns: (environments) =>
      pagedChanges({
        findPage: (page) =>
          findExternalPinOperations(db, {
            environments,
            status: 'open',
            ...page
          }),
        toChanges: runs(true),
        limit: OPEN_LIMIT,
        kind: 'open runs',
        context: { environments },
        logger
      })
  }
}

/**
 * The changes to the pins of the environments: those in progress (a portal
 * deployment holding its slot, a run of a pin that has committed and not
 * finished) and the most recent that ended, with a break-glass commit that
 * changed a pin always among the ended. Each is newest first, with its
 * `source` and, for a change the portal did not start, its release read from
 * the pin at its commit. A submit and the apply of its commit are one change,
 * the apply. A read of GitHub that fails throws, never a shorter list, except
 * a pin that can never be read (it is not JSON, or its commit is gone): that
 * one change is left out.
 * @param {{
 *   db: import('mongodb').Db,
 *   finders: ReturnType<typeof createExternalFinders>
 * }} deps
 * @param {{environments: string[], limit: number}} params - `limit` is the most
 *   ended changes returned
 * @returns {Promise<{inProgress: object[], recent: object[]}>}
 */
async function listChanges ({ db, finders }, { environments, limit }) {
  const [portalOpen, portalRecent, runsOpen, runsRecent, commitsRecent] =
    await Promise.all([
      findPlatformPins(db, { environments, status: 'open', limit: OPEN_LIMIT }),
      findPlatformPins(db, { environments, status: 'recent', limit }),
      finders.openRuns(environments),
      finders.recentRuns(environments, limit),
      finders.breakGlass(environments, limit)
    ])

  return {
    inProgress: [...portalOpen.map(portalChange), ...runsOpen].sort(
      newestFirst
    ),
    recent: [...portalRecent.map(portalChange), ...runsRecent, ...commitsRecent]
      .sort(newestFirst)
      .slice(0, limit)
  }
}

/**
 * Creates the reader of the changes to the platform pins.
 * @param {object} deps
 * @param {import('mongodb').Db} deps.db
 * @param {import('../adapters/team-file-reader.js').TeamFileReader}
 *   deps.teamFileReader
 * @param {string} deps.repository - the deployments repository, `owner/name`
 * @param {{warn: Function}} [deps.logger]
 */
function createPlatformChanges ({
  db,
  teamFileReader,
  repository,
  logger = createLogger()
}) {
  const readers = { teamFileReader, once: createKeptReads(logger) }
  const finders = createExternalFinders({ db, repository, logger, readers })

  return {
    list: (params) => listChanges({ db, finders }, params)
  }
}

export { SOURCE, createPlatformChanges }
