import { pinPathOf } from '../common/helpers/pin-path.js'
import { textOrNull } from '../common/helpers/text-or-null.js'
import {
  NEWEST_COMMIT_FIRST,
  operationsOf
} from '../operations/operation-repository.js'
import {
  ACTIVE,
  DEPLOYED,
  TIMED_OUT,
  VERIFIED
} from '../operations/operation-state-machine.js'

/**
 * The workflow in the deployments repository that applies the platform state.
 */
const PLATFORM_APPLY_WORKFLOW = 'apply.yml'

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
function appliedPinCursor (db, environment) {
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

function appliedPinOperation (db, environment) {
  return appliedPinCursor(db, environment).next()
}

function deployedAtOf (operation) {
  const deployed = operation.history?.findLast(
    ({ state }) => state === DEPLOYED
  )

  return deployed?.at ?? operation.updatedAt ?? null
}

// The settings release a pin or a run report names: its tag with the commit it
// read (null when none is named, so a missing commit never hides which
// settings run), or null for a schema 1 pin and a report that predates
// settings.
function settingsOf (source) {
  const tag = textOrNull(source?.settings)

  return tag ? { tag, sha: textOrNull(source.settingsSha) } : null
}

async function fromOperation ({ db, teamFileReader }, environment) {
  const operation = await appliedPinOperation(db, environment)

  if (!operation) {
    return null
  }

  // The commit the apply reported when it did: a later pin may have replaced
  // this operation's before its apply, so the commit it wrote is not what ran.
  const { document } = await teamFileReader.getDocumentAt({
    path: pinPathOf(environment),
    commitSha: operation.gitops.appliedSha ?? operation.gitops.commitSha
  })

  return typeof document?.release === 'string'
    ? {
        release: document.release,
        settings: settingsOf(document),
        deployedAt: deployedAtOf(operation)
      }
    : null
}

async function fromRunReport ({ runReader, repository }, environment) {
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
function isLater (reported, recorded) {
  return Date.parse(reported.deployedAt) > Date.parse(recorded.deployedAt)
}

/**
 * What an environment runs (D6), never the pin alone: the release and
 * settings in the pin as the newest applied pin operation left it, portal or
 * external, read at the commit its apply reported (`appliedSha`), else at the
 * commit it wrote, unless the latest successful
 * platform apply reports a later apply (an environment-wide apply, run by an
 * engineer or by the release, writes no pin operation); with no such
 * operation recorded, what that apply reports. A pin that was committed but
 * not applied, or whose apply failed, is not what runs. The settings are the
 * release tag with the commit the pin or the report names (`{tag, sha}`, the
 * sha null when none is named), or null for a schema 1 pin and a report that
 * predates settings; nothing is read of them, so a failed read of GitHub can
 * never hide which settings run.
 * @param {object} deps
 * @param {import('mongodb').Db} deps.db
 * @param {import('../adapters/team-file-reader.js').TeamFileReader}
 *   deps.teamFileReader
 * @param {{getLatestPlatformApply: Function}} deps.runReader
 * @param {string} deps.repository - the deployments repository, `owner/name`
 * @param {string} environment
 * @returns {Promise<
 *   {
 *     release: string,
 *     settings: {tag: string, sha: string|null}|null,
 *     deployedAt: string|null
 *   }|null
 * >} null when nothing is known
 */
async function findRunning (deps, environment) {
  const [recorded, reported] = await Promise.all([
    fromOperation(deps, environment),
    fromRunReport(deps, environment)
  ])

  return recorded && reported && isLater(reported, recorded)
    ? reported
    : (recorded ?? reported)
}

export { PLATFORM_APPLY_WORKFLOW, appliedPinCursor, findRunning }
