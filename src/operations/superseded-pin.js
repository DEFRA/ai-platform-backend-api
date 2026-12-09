import {
  DEPLOYED,
  DEPLOY_FAILED,
  OPERATION_TYPES
} from './operation-state-machine.js'

/**
 * Whether a `deployed` event for a failed pin is for an apply that did not run
 * the pin's release. A pin is one value: an apply that covers two pin commits
 * reports the older one as deployed, though the later commit overwrote it and
 * its release never ran. The apply says which commit it ran (`appliedSha`),
 * and the pin there names the operation that wrote it, so the snapshot
 * actually applied decides, never the commits recorded since (an apply of
 * this pin's own commit can be reported after a later pin was committed). A
 * pin that cannot be read throws, so the event is redelivered.
 * @param {{reader: import('../adapters/team-file-reader.js').TeamFileReader}}
 *   deps
 * @param {{_id: string, type: string, state: string, target: {path: string}}}
 *   operation
 * @param {{status: string, appliedSha?: string}} event
 * @returns {Promise<boolean>}
 */
async function isSupersededPin ({ reader }, operation, event) {
  if (
    operation.type !== OPERATION_TYPES.PIN ||
    operation.state !== DEPLOY_FAILED ||
    event.status !== DEPLOYED
  ) {
    return false
  }

  const { document } = await reader.getDocumentAt({
    path: operation.target.path,
    commitSha: event.appliedSha
  })

  return document?.operationId !== operation._id
}

export { isSupersededPin }
