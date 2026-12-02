import { isDeepStrictEqual } from 'node:util'

import { statusCodes } from '#/common/constants/status-codes.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { compareReleases, isReleaseTag } from '#/common/helpers/release-tag.js'
import { pinPathOf } from '#/common/helpers/pin-path.js'
import {
  findBreakGlassCommits,
  findExternalPinOperations,
  findExternalPinOperationsAtCommits,
  findPlatformPins
} from '#/operations/operation-repository.js'
import { rankOf } from '#/operations/operation-state-machine.js'
import { finishedAtOf } from '#/operations/operation-view.js'
import { ORDER } from '#/services/platform-order.js'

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
export const SOURCE = Object.freeze({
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
function isUnreadable(error) {
  return error instanceof SyntaxError || GONE_STATUSES.has(error?.status)
}

// An earlier release makes a rollback. Only a release tag can be told apart,
// and whether the environment before had applied it is not known of a change
// the portal did not start, so the order is in order or a rollback.
function orderOf(release, previousRelease) {
  return isReleaseTag(release) &&
    isReleaseTag(previousRelease) &&
    compareReleases(release, previousRelease) < 0
    ? ORDER.ROLLBACK
    : ORDER.IN_ORDER
}

function tagOf(value) {
  return typeof value === 'string' ? value : null
}

function releaseOf(document) {
  return tagOf(document?.release)
}

function lastEventAt(operation) {
  return operation.history?.at(-1)?.at ?? operation.updatedAt ?? null
}

function portalChange(operation) {
  const { release, previousRelease, order } = operation.pin

  return {
    id: operation._id,
    environment: operation.environment,
    release,
    previousRelease,
    order,
    state: operation.state,
    source: SOURCE.PORTAL,
    requestedByUserId: operation.requestedByUserId,
    createdAt: operation.createdAt,
    finishedAt: finishedAtOf(operation)
  }
}

function externalChange(operation, source, { release, previousRelease }, open) {
  return {
    id: operation._id,
    environment: operation.environment,
    release,
    previousRelease,
    order: orderOf(release, previousRelease),
    state: operation.state,
    source,
    requestedByUserId: undefined,
    createdAt: operation.createdAt,
    finishedAt: open ? null : lastEventAt(operation)
  }
}

const newestFirst = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)

// Whether `other` is the same change as `operation` and further along: it
// committed the same commit to the same pin, and its state ranks higher, or
// ranks the same and it was recorded later.
function supersedes(other, operation) {
  if (
    other._id === operation._id ||
    other.target?.path !== operation.target.path ||
    other.gitops?.commitSha !== operation.gitops.commitSha
  ) {
    return false
  }

  const ranked = (rankOf(other) ?? 0) - (rankOf(operation) ?? 0)

  return ranked === 0
    ? other.createdAt > operation.createdAt ||
        (other.createdAt === operation.createdAt && other._id > operation._id)
    : ranked > 0
}

/**
 * Creates the reader of the changes to the platform pins.
 * @param {object} deps
 * @param {import('mongodb').Db} deps.db
 * @param {import('#/adapters/team-file-reader.js').TeamFileReader} deps.teamFileReader
 * @param {string} deps.repository - the deployments repository, `owner/name`
 * @param {{warn: Function}} [deps.logger]
 */
export function createPlatformChanges({
  db,
  teamFileReader,
  repository,
  logger = createLogger()
}) {
  const reads = new Map()

  // A pin at a commit never changes, so what was read of it is kept (and
  // emptied past a limit, so memory stays bounded). A pin that can never be
  // read is kept as no pin: the change is left out, once logged.
  async function once(key, read) {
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

  // The pin a run committed: its release and the one it replaced. A run that
  // has not committed yet (no commit) has no release to show.
  function pinOfRun(operation) {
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
        ? { release, previousRelease: tagOf(document.previousRelease) }
        : null
    })
  }

  // The pin a break-glass commit left, when it changed the pin.
  function pinOfCommit(operation) {
    const path = pinPathOf(operation.environment)
    const { commitSha } = operation.gitops

    return once(`commit ${path}@${commitSha}`, async () => {
      const [{ document }, { document: before }] = await Promise.all([
        teamFileReader.getDocumentAt({ path, commitSha }),
        teamFileReader.getPreviousDocument({ path, commitSha })
      ])
      const release = releaseOf(document)

      return release && !isDeepStrictEqual(document, before)
        ? { release, previousRelease: releaseOf(before) }
        : null
    })
  }

  async function runChanges(operations, open) {
    const changes = await Promise.all(
      operations.map(async (operation) => {
        const pin = await pinOfRun(operation)

        return pin && externalChange(operation, SOURCE.RELEASE, pin, open)
      })
    )

    return changes.filter(Boolean)
  }

  // A submit and the apply of its commit are two runs the portal records as
  // two operations (each keyed by its run), so the submit stays `committed`
  // for good, in progress, beside the apply. They share the commit, so of the
  // runs that committed the same commit to the same pin, only the one furthest
  // along is the change (the later, of equals).
  async function withoutSupersededRuns(operations) {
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

  async function openRunChanges(operations) {
    return runChanges(await withoutSupersededRuns(operations), true)
  }

  async function commitChanges(operations) {
    const changes = await Promise.all(
      operations.map(async (operation) => {
        const pin = await pinOfCommit(operation)

        return pin && externalChange(operation, SOURCE.BREAK_GLASS, pin, false)
      })
    )

    return changes.filter(Boolean)
  }

  // The newest `limit` changes of a kind, or all there are: one page of
  // operations after another, so a run of operations that show no change (a
  // commit that left the pin alone, a pin that names no release) cannot hide
  // one behind them, up to `MAX_PAGES` pages (then what was found, with a
  // warning).
  async function pagedChanges({ findPage, toChanges, limit, kind, context }) {
    const changes = []

    for (let page = 0; changes.length < limit; page++) {
      if (page === MAX_PAGES) {
        logger.warn(
          { ...context, pages: MAX_PAGES },
          `The ${kind} read for the platform changes stopped at the page limit`
        )
        break
      }

      const operations = await findPage({ limit: PAGE, skip: page * PAGE }) // NOSONAR

      changes.push(...(await toChanges(operations))) // NOSONAR

      if (operations.length < PAGE) {
        break
      }
    }

    return changes
  }

  const breakGlassChanges = (environments, limit) =>
    pagedChanges({
      findPage: (page) =>
        findBreakGlassCommits(db, { environments, repository, ...page }),
      toChanges: commitChanges,
      limit,
      kind: 'break-glass commits',
      context: { environments }
    })

  const recentRunChanges = (environments, limit) =>
    pagedChanges({
      findPage: (page) =>
        findExternalPinOperations(db, {
          environments,
          status: 'recent',
          ...page
        }),
      toChanges: (operations) => runChanges(operations, false),
      limit,
      kind: 'runs',
      context: { environments }
    })

  const openRunChangesOf = (environments) =>
    pagedChanges({
      findPage: (page) =>
        findExternalPinOperations(db, {
          environments,
          status: 'open',
          ...page
        }),
      toChanges: openRunChanges,
      limit: OPEN_LIMIT,
      kind: 'open runs',
      context: { environments }
    })

  return {
    /**
     * The changes to the pins of the environments: those in progress (a
     * portal deployment holding its slot, a run of a pin that has committed
     * and not finished) and the most recent that ended, with a break-glass
     * commit that changed a pin always among the ended. Each is newest first,
     * with its `source` and, for a change the portal did not start, its
     * release read from the pin at its commit. A submit and the apply of its
     * commit are one change, the apply. A read of GitHub that fails
     * throws, never a shorter list, except a pin that can never be read (it
     * is not JSON, or its commit is gone): that one change is left out.
     * @param {{environments: string[], limit: number}} params - `limit` is the most ended changes returned
     * @returns {Promise<{inProgress: object[], recent: object[]}>}
     */
    async list({ environments, limit }) {
      const [portalOpen, portalRecent, runsOpen, runsRecent, commitsRecent] =
        await Promise.all([
          findPlatformPins(db, {
            environments,
            status: 'open',
            limit: OPEN_LIMIT
          }),
          findPlatformPins(db, { environments, status: 'recent', limit }),
          openRunChangesOf(environments),
          recentRunChanges(environments, limit),
          breakGlassChanges(environments, limit)
        ])

      return {
        inProgress: [...portalOpen.map(portalChange), ...runsOpen].sort(
          newestFirst
        ),
        recent: [
          ...portalRecent.map(portalChange),
          ...runsRecent,
          ...commitsRecent
        ]
          .sort(newestFirst)
          .slice(0, limit)
      }
    }
  }
}
