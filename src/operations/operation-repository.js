// Persistence of the `operations` collection (plan 5): one document per
// operation, written by compare-and-set on `stateVersion` so a slower writer
// never overwrites a newer one. Every function takes the `db`; none holds a
// connection, so the handler, the relay and the sweeper share it freely.

import { pinPathOf } from '#/common/helpers/pin-path.js'
import {
  COMMITTED,
  DEPLOYING,
  OPERATION_TYPES,
  REQUESTED
} from '#/operations/operation-state-machine.js'

const COLLECTION = 'operations'
const DUPLICATE_KEY = 11000

/**
 * The sort of a file's commits, newest commit first: a retried operation can
 * commit after a newer one, so creation order is only the tie-break.
 */
export const NEWEST_COMMIT_FIRST = Object.freeze({
  'gitops.committedAt': -1,
  createdAt: -1,
  _id: -1
})

/**
 * @param {import('mongodb').Db} db
 */
export function operationsOf(db) {
  return db.collection(COLLECTION)
}

/**
 * Whether a write failed on a unique index.
 * @param {Error & {code?: number}} error
 * @returns {boolean}
 */
export function isDuplicateKey(error) {
  return error?.code === DUPLICATE_KEY
}

/**
 * The indexes of the collection (plan 5, "operations collection").
 * @param {import('mongodb').Db} db
 */
export async function createOperationIndexes(db) {
  const operations = operationsOf(db)

  // A replay of any merged request finds its operation. Partial: external
  // operations and reverts carry no keys.
  await operations.createIndex(
    { teamId: 1, idempotencyKeys: 1 },
    {
      unique: true,
      partialFilterExpression: { idempotencyKeys: { $type: 'string' } }
    }
  )
  // One active and one waiting operation per team file.
  await operations.createIndex(
    { environment: 1, teamId: 1, slot: 1 },
    { unique: true, partialFilterExpression: { slot: { $exists: true } } }
  )
  // An external operation is recorded once per run.
  await operations.createIndex(
    { externalKey: 1 },
    {
      unique: true,
      partialFilterExpression: { externalKey: { $type: 'string' } }
    }
  )
  await operations.createIndex({ teamId: 1, environment: 1, state: 1 })
  // The applications of a team's document are projected from its operations;
  // whether another team's registration trusts a workload is asked by trust
  // key within an environment.
  await db
    .collection('teamDeployments')
    .createIndex({ environment: 1, 'federations.trustKey': 1 })
  // A team's operations, newest first (the environments section's reads).
  await operations.createIndex({ teamId: 1, createdAt: -1 })
  // The portal's platform deployments, newest first (the Platform tab's reads).
  await operations.createIndex(
    { createdAt: -1 },
    { partialFilterExpression: { type: OPERATION_TYPES.PIN } }
  )
  // An engineer's break-glass commits, newest first, by environment (the
  // Platform tab lists those that changed a pin).
  await operations.createIndex(
    { environment: 1, createdAt: -1 },
    { partialFilterExpression: { type: OPERATION_TYPES.BREAK_GLASS } }
  )
  // What a platform pin runs: the newest applied operation of an
  // environment's pin path, by commit time (`platform-runs.js`), read on every
  // Platform tab load. Without it each read scanned and sorted the collection.
  await operations.createIndex({
    'target.path': 1,
    'gitops.committedAt': -1,
    createdAt: -1,
    _id: -1
  })
  // The sweeps.
  await operations.createIndex(
    { outboxPending: 1 },
    { partialFilterExpression: { outboxPending: true } }
  )
  await operations.createIndex(
    { deadlineAt: 1 },
    { partialFilterExpression: { slot: { $exists: true } } }
  )
  // An ended operation whose follow-up (freeing its file) is not done yet.
  await operations.createIndex(
    { followUp: 1, deadlineAt: 1 },
    { partialFilterExpression: { followUp: { $exists: true } } }
  )
  await operations.createIndex(
    { 'verify.nextAt': 1 },
    { partialFilterExpression: { state: 'deployed' } }
  )
}

/**
 * Inserts a new operation. A duplicate key (a second operation for a slot,
 * a replayed idempotency key, a repeated external run) throws; see
 * `isDuplicateKey`.
 * @param {import('mongodb').Db} db
 * @param {object} operation
 * @returns {Promise<object>}
 */
export async function insertOperation(db, operation) {
  await operationsOf(db).insertOne(operation)

  return operation
}

/**
 * @param {import('mongodb').Db} db
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export function findOperation(db, id) {
  return operationsOf(db).findOne({ _id: id })
}

/**
 * The operation a request's idempotency key already created or joined.
 * @param {import('mongodb').Db} db
 * @param {{teamId: string, key: string}} params
 * @returns {Promise<object|null>}
 */
export function findByIdempotencyKey(db, { teamId, key }) {
  return operationsOf(db).findOne({ teamId, idempotencyKeys: key })
}

/**
 * The operation holding a file's `active` or `waiting` slot.
 * @param {import('mongodb').Db} db
 * @param {{environment: string, teamId: string, slot: 'active'|'waiting'}} params
 * @returns {Promise<object|null>}
 */
export function findSlotHolder(db, { environment, teamId, slot }) {
  return operationsOf(db).findOne({ environment, teamId, slot })
}

// The operations that change a team's file; an external or pin operation is
// not a team's change, and no team sees it.
const TEAM_FILE_TYPES = [
  OPERATION_TYPES.WRITE,
  OPERATION_TYPES.REMOVE,
  OPERATION_TYPES.REVERT
]

// What a Platform Admin retries or reconciles: a team's change or a pin.
const ADMIN_REDISPATCH_TYPES = [...TEAM_FILE_TYPES, OPERATION_TYPES.PIN]

/**
 * A team's changes to its files, newest first. Every read carries the team.
 * `open` ones hold the file (a slot); `recent` ones have ended.
 * @param {import('mongodb').Db} db
 * @param {{teamId: string, environment?: string, status?: 'open'|'recent', limit?: number}} params
 * @returns {Promise<object[]>}
 */
export function findTeamOperations(
  db,
  { teamId, environment, status, limit = 10 }
) {
  return operationsOf(db)
    .find({
      teamId,
      type: { $in: TEAM_FILE_TYPES },
      ...(environment ? { environment } : {}),
      ...(status ? { slot: { $exists: status === 'open' } } : {})
    })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray()
}

/**
 * The portal's deployments of the platform pin (B24 P7a), newest first: those
 * in `environments` that are `open` (hold the environment's slot) or ended
 * (`recent`). An external pin (an `autoPin`) records no `pin` and holds no
 * slot, so it is not one of these; `findExternalPinOperations` finds those.
 * @param {import('mongodb').Db} db
 * @param {{environments: string[], status: 'open'|'recent', limit?: number}} params
 * @returns {Promise<object[]>}
 */
export function findPlatformPins(db, { environments, status, limit = 10 }) {
  return operationsOf(db)
    .find({
      type: OPERATION_TYPES.PIN,
      pin: { $exists: true },
      environment: { $in: environments },
      slot: { $exists: status === 'open' }
    })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray()
}

// An external operation that has not finished: its run is still going. It
// holds no slot, so only its state says so.
const EXTERNAL_OPEN_STATES = [REQUESTED, COMMITTED, DEPLOYING]

// The pin runs, by status. A run that has not committed has no release to
// show, so is not one.
function externalPinRuns(environments, status) {
  return {
    'target.path': { $in: environments.map(pinPathOf) },
    externalKey: { $type: 'string' },
    'gitops.commitSha': { $type: 'string' },
    state:
      status === 'open'
        ? { $in: EXTERNAL_OPEN_STATES }
        : { $nin: EXTERNAL_OPEN_STATES }
  }
}

// A submit stays `committed` for good: its apply is another run, recorded as
// another operation of the same pin and commit, further along. So a committed
// run is open only while no other run of its commit has started.
function withoutCommittedSubmitsAlreadyApplied() {
  return [
    {
      $lookup: {
        from: COLLECTION,
        let: { path: '$target.path', commit: '$gitops.commitSha' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$target.path', '$$path'] },
                  { $eq: ['$gitops.commitSha', '$$commit'] }
                ]
              },
              externalKey: { $type: 'string' },
              state: { $nin: [REQUESTED, COMMITTED] }
            }
          },
          { $limit: 1 },
          { $project: { _id: 1 } }
        ],
        as: 'applied'
      }
    },
    {
      $match: {
        $or: [{ state: { $ne: COMMITTED } }, { applied: { $size: 0 } }]
      }
    },
    { $unset: 'applied' }
  ]
}

// The cursors, so a test can ask the database how it reads them (`explain`).
export function externalPinOperationsCursor(
  db,
  { environments, status, limit = 10, skip = 0 }
) {
  const newestFirst = { createdAt: -1, _id: -1 }

  if (status === 'open') {
    return operationsOf(db).aggregate([
      { $match: externalPinRuns(environments, status) },
      ...withoutCommittedSubmitsAlreadyApplied(),
      { $sort: newestFirst },
      { $skip: skip },
      { $limit: limit }
    ])
  }

  return operationsOf(db)
    .find(externalPinRuns(environments, status))
    .sort(newestFirst)
    .skip(skip)
    .limit(limit)
}

/**
 * The runs the portal did not start that wrote an environment's platform pin
 * (a release `autoPin`, a manual submit) and committed, newest first: those
 * still `open` (their run has not finished, and for a submit, its apply has
 * not started) or ended (`recent`). An external operation names the pin's
 * path, so this finds them by it (the `target.path` index). `skip` pages
 * through them.
 * @param {import('mongodb').Db} db
 * @param {{environments: string[], status: 'open'|'recent', limit?: number, skip?: number}} params
 * @returns {Promise<object[]>}
 */
export function findExternalPinOperations(db, params) {
  return externalPinOperationsCursor(db, params).toArray()
}

/**
 * Whether a later commit than the operation's has been recorded for its file.
 * @param {import('mongodb').Db} db
 * @param {{_id: string, target: {repository: string, path: string}, gitops?: {committedAt?: string}}} operation
 * @returns {Promise<boolean>}
 */
export async function hasLaterCommit(db, operation) {
  const committedAt = operation.gitops?.committedAt

  if (typeof committedAt !== 'string') {
    return false
  }

  const later = await operationsOf(db).findOne(
    {
      _id: { $ne: operation._id },
      'target.repository': operation.target.repository,
      'target.path': operation.target.path,
      'gitops.commitSha': { $type: 'string' },
      'gitops.committedAt': { $gt: committedAt }
    },
    { projection: { _id: 1 } }
  )

  return later !== null
}

/**
 * The cursor of `findExternalPinOperationsAtCommits`, so a test can ask the
 * database how it reads it.
 * @param {import('mongodb').Db} db
 * @param {{paths: string[], commitShas: string[]}} params
 */
export function externalPinOperationsAtCommitsCursor(
  db,
  { paths, commitShas }
) {
  return operationsOf(db).find({
    'target.path': { $in: paths },
    externalKey: { $type: 'string' },
    'gitops.commitSha': { $in: commitShas }
  })
}

/**
 * The runs of any state that committed one of the commits to one of the pin
 * paths. A submit and the apply of its commit are two runs, so two external
 * operations (each keyed by its run), that share the commit; the caller picks
 * out the pairs. Nothing is promised of what else comes back: match path and
 * commit exactly.
 * @param {import('mongodb').Db} db
 * @param {{paths: string[], commitShas: string[]}} params
 * @returns {Promise<object[]>}
 */
export function findExternalPinOperationsAtCommits(db, params) {
  return externalPinOperationsAtCommitsCursor(db, params).toArray()
}

// The cursor, as above.
export function breakGlassCommitsCursor(
  db,
  { environments, repository, limit = 20, skip = 0 }
) {
  return operationsOf(db)
    .find({
      type: OPERATION_TYPES.BREAK_GLASS,
      environment: { $in: environments },
      'target.repository': repository,
      'gitops.commitSha': { $type: 'string' }
    })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
}

/**
 * An engineer's break-glass commits to a state repository, newest first, for
 * the environments given (the `break-glass` index). The commit names no file,
 * so whether one changed a platform pin is for the caller to read. `skip`
 * pages through them.
 * @param {import('mongodb').Db} db
 * @param {{environments: string[], repository: string, limit?: number, skip?: number}} params
 * @returns {Promise<object[]>}
 */
export function findBreakGlassCommits(db, params) {
  return breakGlassCommitsCursor(db, params).toArray()
}

/**
 * An operation a Platform Admin can retry or reconcile, by its id, whichever
 * team it belongs to: a change to a team's file or a platform pin; null for
 * an id that is neither (an external operation).
 * @param {import('mongodb').Db} db
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export function findRedispatchableOperation(db, id) {
  return operationsOf(db).findOne({
    _id: id,
    type: { $in: ADMIN_REDISPATCH_TYPES }
  })
}

/**
 * One of a team's changes to its files, or null when the team has no such
 * operation (another team's id finds nothing).
 * @param {import('mongodb').Db} db
 * @param {{teamId: string, id: string}} params
 * @returns {Promise<object|null>}
 */
export function findTeamOperation(db, { teamId, id }) {
  return operationsOf(db).findOne({
    _id: id,
    teamId,
    type: { $in: TEAM_FILE_TYPES }
  })
}

/**
 * Applies changes to an operation only while it is still at the
 * `stateVersion` read, and bumps the version: of two writers on the same
 * read, one wins and the other gets null and must re-read.
 * @param {import('mongodb').Db} db
 * @param {{_id: string, stateVersion: number}} operation
 * @param {{set?: object, unset?: string[], push?: object, addToSet?: object}} changes
 * @returns {Promise<object|null>} The operation as written, or null when it had moved.
 */
export async function compareAndSet(
  db,
  operation,
  { set = {}, unset = [], push, addToSet }
) {
  const update = { $set: set, $inc: { stateVersion: 1 } }

  if (unset.length > 0) {
    update.$unset = Object.fromEntries(unset.map((field) => [field, '']))
  }

  if (push) {
    update.$push = push
  }

  if (addToSet) {
    update.$addToSet = addToSet
  }

  return operationsOf(db).findOneAndUpdate(
    { _id: operation._id, stateVersion: operation.stateVersion },
    update,
    { returnDocument: 'after' }
  )
}

/**
 * Claims one outbox entry for `leaseMs` by compare-and-set, so two instances
 * never publish the same entry together (plan 5, DD2). An entry already
 * published, or claimed and not yet expired, is not claimable.
 * @param {import('mongodb').Db} db
 * @param {{operationId: string, commandId: string, leaseMs: number, now?: number}} params
 * @returns {Promise<boolean>} Whether this call holds the claim.
 */
export async function claimOutboxEntry(
  db,
  { operationId, commandId, leaseMs, now = Date.now() }
) {
  const { modifiedCount } = await operationsOf(db).updateOne(
    {
      _id: operationId,
      outbox: {
        $elemMatch: {
          commandId,
          publishedAt: null,
          $or: [
            { claimedUntil: null },
            { claimedUntil: { $lte: new Date(now).toISOString() } }
          ]
        }
      }
    },
    {
      $set: {
        'outbox.$.claimedUntil': new Date(now + leaseMs).toISOString()
      }
    }
  )

  return modifiedCount === 1
}

/**
 * Records an entry as published and clears `outboxPending` once none is left.
 * @param {import('mongodb').Db} db
 * @param {{operationId: string, commandId: string, at?: string}} params
 */
export async function markOutboxPublished(
  db,
  { operationId, commandId, at = new Date().toISOString() }
) {
  const operations = operationsOf(db)

  await operations.updateOne(
    { _id: operationId, 'outbox.commandId': commandId },
    { $set: { 'outbox.$.publishedAt': at, 'outbox.$.claimedUntil': null } }
  )
  await operations.updateOne(
    {
      _id: operationId,
      outbox: { $not: { $elemMatch: { publishedAt: null } } }
    },
    { $set: { outboxPending: false } }
  )
}

/**
 * Operations with an outbox entry still to publish.
 * @param {import('mongodb').Db} db
 * @param {number} [limit]
 * @returns {Promise<object[]>}
 */
export function findPendingOutbox(db, limit = 100) {
  return operationsOf(db)
    .find({ outboxPending: true })
    .sort({ _id: 1 })
    .limit(limit)
    .toArray()
}

/**
 * Operations holding a slot whose deadline has passed.
 * @param {import('mongodb').Db} db
 * @param {{now?: number, limit?: number}} [params]
 * @returns {Promise<object[]>}
 */
export function findOverdue(db, { now = Date.now(), limit = 100 } = {}) {
  const due = { $lte: new Date(now).toISOString() }

  return operationsOf(db)
    .find({
      $or: [
        { slot: { $exists: true }, deadlineAt: due },
        { followUp: { $exists: true }, deadlineAt: due }
      ]
    })
    .sort({ deadlineAt: 1 })
    .limit(limit)
    .toArray()
}

/**
 * `deployed` operations whose ARM verification retry is due.
 * @param {import('mongodb').Db} db
 * @param {{now?: number, limit?: number}} [params]
 * @returns {Promise<object[]>}
 */
export function findVerificationDue(
  db,
  { now = Date.now(), limit = 100 } = {}
) {
  return operationsOf(db)
    .find({
      state: 'deployed',
      'verify.nextAt': { $lte: new Date(now).toISOString() }
    })
    .limit(limit)
    .toArray()
}
