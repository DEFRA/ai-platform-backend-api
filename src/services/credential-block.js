import { ObjectId } from 'mongodb'

import { acquireLockWithRetry } from '../common/helpers/mongo-lock.js'
import { pendingMarker } from './admin-pending-audit.js'

// A Platform Admin's block on a team's credentials in one environment (B31
// "Disable credentials"), kept on the team's `teamDeployments` document for
// that environment: one document per team and environment, already read by
// credential recovery and the admin pages. The block outlives a revoke and a
// new credential, which a flag on a credential row would not. Absent means
// not blocked, so there is nothing to backfill and only `true` is queried.
//
// The block is also the only way an environment is disabled: it adds the
// environment to the team's `disabledEnvironments` (and Enable removes it), so
// the portal's environment lock (deploying, secrets, limits, applications)
// and the credentials always change together. Disable team never does.

const COLLECTION = 'teamDeployments'

// Keeps the team's list of disabled environments in step with the block. It
// runs whether or not the block changed, so a repeat repairs a list a failed
// first call left behind. A team id that is not an object id names no team.
async function syncEnvironmentLock (db, { teamId, environment }, disabled) {
  if (!ObjectId.isValid(teamId)) {
    return
  }

  await db
    .collection('teams')
    .updateOne(
      { _id: new ObjectId(teamId) },
      disabled
        ? { $addToSet: { disabledEnvironments: environment } }
        : { $pull: { disabledEnvironments: environment } }
    )
}

/**
 * Whether a team's document for an environment holds a Platform Admin block.
 * @param {{adminBlocked?: unknown}|null|undefined} doc - the `teamDeployments`
 *   document
 * @returns {boolean}
 */
function isCredentialsBlocked (doc) {
  return doc?.adminBlocked === true
}

/**
 * The lock every change to one team's block in one environment takes, and
 * every grant of a credential there, so a block cannot land between a grant's
 * last look at it and its issue.
 * @param {string} teamId
 * @param {string} environment
 * @returns {string}
 */
function credentialsBlockLockName (teamId, environment) {
  return `credentials-block:${teamId}:${environment}`
}

/**
 * Runs `work` holding the team and environment's block lock, waiting while
 * another request holds it.
 * @template T
 * @param {import('mongo-locks').LockManager} locker
 * @param {{teamId: string, environment: string}} target
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withCredentialsBlockLock (
  locker,
  { teamId, environment },
  work
) {
  const lock = await acquireLockWithRetry(
    locker,
    credentialsBlockLockName(teamId, environment)
  )

  try {
    return await work()
  } finally {
    await lock.free()
  }
}

/**
 * Whether credentials are blocked for the team and environment now, read from
 * the database rather than from a document read earlier.
 * @param {import('mongodb').Db} db
 * @param {{teamId: string, environment: string}} target
 * @returns {Promise<boolean>}
 */
async function isEnvironmentBlocked (db, { teamId, environment }) {
  const doc = await db
    .collection(COLLECTION)
    .findOne({ teamId, environment }, { projection: { adminBlocked: 1 } })

  return isCredentialsBlocked(doc)
}

/**
 * Blocks the team's credentials in the environment: who and when are kept.
 * Idempotent: an environment already blocked keeps its first block, so the
 * result says whether this call changed anything. The caller holds the block
 * lock and has checked the document exists. `pendingAuditId` is the id of the
 * staged audit event, set in the same update (see `admin-pending-audit.js`);
 * the staged event is the caller's, so a caller with none leaves it out.
 * @param {import('mongodb').Db} db
 * @param {{
 *   teamId: string,
 *   environment: string,
 *   actor: {userId: string},
 *   pendingAuditId?: string
 * }} params
 * @returns {Promise<{changed: boolean}>}
 */
async function blockCredentials (
  db,
  { teamId, environment, actor, pendingAuditId }
) {
  const { modifiedCount } = await db.collection(COLLECTION).updateOne(
    { teamId, environment, adminBlocked: { $ne: true } },
    {
      $set: {
        adminBlocked: true,
        adminBlockedAt: new Date().toISOString(),
        adminBlockedBy: actor.userId,
        ...(pendingAuditId && pendingMarker(pendingAuditId))
      }
    }
  )

  await syncEnvironmentLock(db, { teamId, environment }, true)

  return { changed: modifiedCount === 1 }
}

/**
 * Clears the block. Idempotent: an environment that is not blocked is left as
 * it is. The caller holds the block lock. `pendingAuditId` is the id of the
 * staged audit event, set in the same update.
 * @param {import('mongodb').Db} db
 * @param {{teamId: string, environment: string, pendingAuditId?: string}}
 *   target
 * @returns {Promise<{changed: boolean}>}
 */
async function unblockCredentials (
  db,
  { teamId, environment, pendingAuditId }
) {
  const { modifiedCount } = await db.collection(COLLECTION).updateOne(
    { teamId, environment, adminBlocked: true },
    {
      $unset: { adminBlocked: '', adminBlockedAt: '', adminBlockedBy: '' },
      ...(pendingAuditId && { $set: pendingMarker(pendingAuditId) })
    }
  )

  await syncEnvironmentLock(db, { teamId, environment }, false)

  return { changed: modifiedCount === 1 }
}

/**
 * The credential status an admin sees for a team in an environment: `disabled`
 * while blocked, else `active` while any credential is, `revoked` when every
 * one that was made has been, and `none` when no credential was ever issued
 * (an attempt that did not finish is not one). While blocked, `held` says what
 * is under the block (`active`, `revoked` or `none`, by the same rule), so a
 * page can offer Revoke only where a credential is live and show Revoked
 * beside Disabled. Never a secret, key hint or external ID.
 * @param {{adminBlocked?: unknown, adminBlockedAt?: string}} doc - the
 *   `teamDeployments` document
 * @param {Array<{status: string}>} credentials - the team's credential records
 *   in that environment
 * @returns {{
 *   status: 'disabled'|'active'|'revoked'|'none',
 *   blockedAt?: string,
 *   held?: 'active'|'revoked'|'none'
 * }}
 */
function credentialStatusOf (doc, credentials) {
  const held = heldStatusOf(credentials)

  if (isCredentialsBlocked(doc)) {
    return { status: 'disabled', blockedAt: doc.adminBlockedAt, held }
  }

  return { status: held }
}

function heldStatusOf (credentials) {
  if (credentials.some(({ status }) => status === 'active')) {
    return 'active'
  }

  return credentials.some(({ status }) => status === 'revoked')
    ? 'revoked'
    : 'none'
}

export {
  isCredentialsBlocked,
  credentialsBlockLockName,
  withCredentialsBlockLock,
  isEnvironmentBlocked,
  blockCredentials,
  unblockCredentials,
  credentialStatusOf
}
