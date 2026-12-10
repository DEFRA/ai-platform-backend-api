import { textOrNull } from '../common/helpers/text-or-null.js'
import { DEPLOYED, OPERATION_TYPES } from './operation-state-machine.js'
import { writeWithRetry } from './operation-writer.js'

// What the apply put in the pin (B24 P7a, thread `-D2hc`, Q3 A). A portal pin
// replaced by a later pin before its apply still gets `deployed`: the apply
// reports the commit it applied (`appliedSha`), which may hold another
// release. The pin at that commit is stored on the operation as `applied`, so
// the result can say it was replaced and name what ran. It changes no state,
// slot or event.
//
// `applied` is absent on an operation recorded before this was read, null from
// the `deployed` write until the pin is read (and for good when it cannot be:
// no file, not a pin, or GitHub failed), and an object once it was: the view
// tells the three apart.

/**
 * What a pin file holds, as `applied` records it, or null when the file is not
 * a pin (no file, or no release): the release, the settings release (a tag)
 * with its commit, and the operation that wrote it.
 * @param {object|null|undefined} document - the pin file
 * @returns {{
 *   release: string,
 *   settings: string|null,
 *   settingsSha: string|null,
 *   operationId: string|null
 * }|null}
 */
function appliedOf (document) {
  if (typeof document?.release !== 'string') {
    return null
  }

  return {
    release: document.release,
    settings: textOrNull(document.settings),
    settingsSha: textOrNull(document.settingsSha),
    operationId: textOrNull(document.operationId)
  }
}

/**
 * What the `deployed` write of a portal pin also sets, so that an operation
 * that has been applied is never without `applied`: null until the pin the
 * apply put in the environment has been read and stored (BR1-2). The
 * absence of `applied` then only ever means the operation was recorded before
 * the apply was read, and is written once, in the transition itself, so a
 * redelivery or a process that stopped before `recordAppliedPin` cannot leave
 * a replaced pin looking deployed.
 * @param {object} operation - the operation as read
 * @param {string} state - the state the event moves it to
 * @returns {{applied?: null}}
 */
function appliedUnreadOn (operation, state) {
  return state === DEPLOYED &&
    operation.type === OPERATION_TYPES.PIN &&
    operation.applied === undefined
    ? { applied: null }
    : {}
}

/**
 * Reads the pin at the commit a portal pin's apply reported and stores it as
 * the operation's `applied`, in place of the null the `deployed` write left
 * (`appliedUnreadOn`); it stays null when the pin cannot be read (no file,
 * not a pin, or GitHub failed, which is logged), so it claims nothing. A pin
 * already stored is kept. The record is for display and the apply has already
 * happened, so a failure to store it is logged and the caller goes on to
 * verify the apply.
 * @param {{
 *   ctx: {db: import('mongodb').Db, logger?: import('pino').Logger},
 *   teamFileReader: import('../adapters/team-file-reader.js').TeamFileReader
 * }} deps
 * @param {object} operation - the operation as written by its `deployed` event
 * @returns {Promise<void>}
 */
async function recordAppliedPin (deps, operation) {
  if (operation.type !== OPERATION_TYPES.PIN || !operation.gitops?.appliedSha) {
    return
  }

  const applied = await readApplied(deps, operation)

  if (!applied) {
    return
  }

  try {
    await writeWithRetry(deps.ctx, operation._id, (current) =>
      current.applied ? null : { set: { applied } }
    )
  } catch (error) {
    deps.ctx.logger?.warn(
      { operationId: operation._id, message: error.message },
      'The pin the apply put on the environment could not be recorded'
    )
  }
}

// The pin at the applied commit, or null when it cannot be read.
async function readApplied ({ ctx, teamFileReader }, operation) {
  try {
    const { document } = await teamFileReader.getDocumentAt({
      path: operation.target.path,
      commitSha: operation.gitops.appliedSha
    })

    return appliedOf(document)
  } catch (error) {
    ctx.logger?.warn(
      { operationId: operation._id, message: error.message },
      'The pin the apply put on the environment could not be read'
    )

    return null
  }
}

export { appliedOf, appliedUnreadOn, recordAppliedPin }
