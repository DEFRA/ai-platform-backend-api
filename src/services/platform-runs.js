import { pinPathOf } from '#/common/helpers/pin-path.js'
import {
  NEWEST_COMMIT_FIRST,
  operationsOf
} from '#/operations/operation-repository.js'
import {
  ACTIVE,
  DEPLOYED,
  TIMED_OUT,
  VERIFIED
} from '#/operations/operation-state-machine.js'

/** The workflow in the deployments repository that applies the platform state. */
export const PLATFORM_APPLY_WORKFLOW = 'apply.yml'

// An operation whose apply has finished: `deployed` or later. A timed-out
// one counts when it had got that far.
const APPLIED_STATES = [DEPLOYED, VERIFIED, ACTIVE]

/**
 * The newest applied operation for an environment's pin, as a cursor: by the
 * pin path and the commit time, the index `createOperationIndexes` makes for
 * it, so the read touches the pin's operations only and never sorts.
 * @param {import('mongodb').Db} db
 * @param {string} environment
 * @returns {import('mongodb').FindCursor}
 */
export function appliedPinCursor(db, environment) {
  return operationsOf(db)
    .find({
      environment,
      'target.path': pinPathOf(environment),
      'gitops.commitSha': { $type: 'string' },
      $or: [
        { state: { $in: APPLIED_STATES } },
        { state: TIMED_OUT, leftState: { $in: APPLIED_STATES } }
      ]
    })
    .sort(NEWEST_COMMIT_FIRST)
    .limit(1)
}

function appliedPinOperation(db, environment) {
  return appliedPinCursor(db, environment).next()
}

function deployedAtOf(operation) {
  const deployed = operation.history?.findLast(
    ({ state }) => state === DEPLOYED
  )

  return deployed?.at ?? operation.updatedAt ?? null
}

function settingsOf(document) {
  return typeof document?.settings === 'string' ? document.settings : null
}

async function fromOperation({ db, teamFileReader }, environment) {
  const operation = await appliedPinOperation(db, environment)

  if (!operation) {
    return null
  }

  const { document } = await teamFileReader.getDocumentAt({
    path: pinPathOf(environment),
    commitSha: operation.gitops.commitSha
  })

  return typeof document?.release === 'string'
    ? {
        release: document.release,
        settings: settingsOf(document),
        deployedAt: deployedAtOf(operation)
      }
    : null
}

async function fromRunReport({ runReader, repository }, environment) {
  const apply = await runReader.getLatestPlatformApply({
    repository,
    workflow: PLATFORM_APPLY_WORKFLOW,
    environment
  })

  return apply
    ? {
        release: apply.release,
        settings: settingsOf(apply),
        deployedAt: apply.deployedAt
      }
    : null
}

// A report of a later apply than the operation's. Without a time to compare
// on either side, the recorded operation stands.
function isLater(reported, recorded) {
  return Date.parse(reported.deployedAt) > Date.parse(recorded.deployedAt)
}

// The settings commit as the tab shows it: its SHA with its title and date. A
// commit that cannot be read, or that is not there, keeps its SHA with no title
// or date, so a failed read never hides which settings run.
async function settingsCommitOf({ settingsSource, logger }, sha) {
  try {
    const commit = await settingsSource.getCommit(sha)

    return {
      sha,
      title: commit?.title ?? null,
      committedAt: commit?.committedAt ?? null
    }
  } catch (error) {
    logger?.warn(
      { err: error },
      'The settings an environment runs were not read'
    )

    return { sha, title: null, committedAt: null }
  }
}

/**
 * What an environment runs (D6), never the pin alone: the release and
 * settings in the pin as the newest applied pin operation left it, portal or
 * external, read at that operation's commit, unless the latest successful
 * platform apply reports a later apply (an environment-wide apply, run by an
 * engineer or by the release, writes no pin operation); with no such
 * operation recorded, what that apply reports. A pin that was committed but
 * not applied, or whose apply failed, is not what runs. The settings are the
 * commit's SHA with its title and date (`getCommit`; null title and date when
 * it cannot be read), or null for a schema 1 pin and a report that predates
 * settings.
 * @param {object} deps
 * @param {import('mongodb').Db} deps.db
 * @param {import('#/adapters/team-file-reader.js').TeamFileReader} deps.teamFileReader
 * @param {{getLatestPlatformApply: Function}} deps.runReader
 * @param {string} deps.repository - the deployments repository, `owner/name`
 * @param {import('#/adapters/settings-source.js').SettingsSource} deps.settingsSource
 * @param {{warn: Function}} [deps.logger]
 * @param {string} environment
 * @returns {Promise<{release: string, settings: {sha: string, title: string|null, committedAt: string|null}|null, deployedAt: string|null}|null>} null when nothing is known
 */
export async function findRunning(deps, environment) {
  const [recorded, reported] = await Promise.all([
    fromOperation(deps, environment),
    fromRunReport(deps, environment)
  ])
  const running =
    recorded && reported && isLater(reported, recorded)
      ? reported
      : (recorded ?? reported)

  return (
    running && {
      ...running,
      settings: running.settings
        ? await settingsCommitOf(deps, running.settings)
        : null
    }
  )
}
