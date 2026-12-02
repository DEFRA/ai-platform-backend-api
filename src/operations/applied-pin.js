import { OPERATION_TYPES } from '#/operations/operation-state-machine.js'
import { writeWithRetry } from '#/operations/operation-writer.js'

// What the apply put in the pin (B24 P7a, thread `-D2hc`, Q3 A). A portal pin
// replaced by a later pin before its apply still gets `deployed`: the apply
// reports the commit it applied (`appliedSha`), which may hold another
// release. The pin at that commit is stored on the operation as `applied`, so
// the result can say it was replaced and name what ran. It changes no state,
// slot or event.
//
// `applied` is absent on an operation recorded before this was read, an
// object when the pin was read, and null when it was tried and could not be
// (no file, not a pin, or GitHub failed): the view tells the three apart.

function textOrNull(value) {
  return typeof value === 'string' ? value : null
}

/**
 * What a pin file holds, as `applied` records it, or null when the file is not
 * a pin (no file, or no release).
 * @param {object|null|undefined} document - the pin file
 * @returns {{release: string, settings: string|null, operationId: string|null}|null}
 */
export function appliedOf(document) {
  if (typeof document?.release !== 'string') {
    return null
  }

  return {
    release: document.release,
    settings: textOrNull(document.settings),
    operationId: textOrNull(document.operationId)
  }
}

/**
 * Reads the pin at the commit a portal pin's apply reported and stores it as
 * the operation's `applied`: null when it cannot be read (no file, not a pin,
 * or GitHub failed, which is logged), so it claims nothing. A value already
 * stored is kept. The record is for display and the apply has already
 * happened, so a failure to store it is logged and the caller goes on to
 * verify the apply.
 * @param {{ctx: {db: import('mongodb').Db, logger?: import('pino').Logger}, teamFileReader: import('#/adapters/team-file-reader.js').TeamFileReader}} deps
 * @param {object} operation - the operation as written by its `deployed` event
 * @returns {Promise<void>}
 */
export async function recordAppliedPin(deps, operation) {
  if (operation.type !== OPERATION_TYPES.PIN || !operation.gitops?.appliedSha) {
    return
  }

  const applied = await readApplied(deps, operation)

  try {
    await writeWithRetry(deps.ctx, operation._id, (current) =>
      current.applied === undefined ? { set: { applied } } : null
    )
  } catch (error) {
    deps.ctx.logger?.warn(
      { operationId: operation._id, message: error.message },
      'The pin the apply put on the environment could not be recorded'
    )
  }
}

// The pin at the applied commit, or null when it cannot be read.
async function readApplied({ ctx, teamFileReader }, operation) {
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
