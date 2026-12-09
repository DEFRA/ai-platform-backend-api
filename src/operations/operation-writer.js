import { systemActor } from '../common/helpers/auth/system-actor.js'
import { recordAuditEvent } from '../services/audit-service.js'
import { auditDeployment } from '../services/team-deployment-entries.js'
import { isModelItem } from './operation-items.js'
import { FAILURE_CODES, projectOperation } from './operation-projection.js'
import { compareAndSet, findOperation } from './operation-repository.js'
import {
  DEPLOYED,
  deadlineFor,
  OPERATION_TYPES,
  TIMED_OUT
} from './operation-state-machine.js'
import { failureLogFields, supportReferenceOf } from './support-reference.js'

// The one way an operation changes after it is created: compare-and-set on
// `stateVersion`, then the projection onto the entries and one audit event
// per transition per item. The state machine decides; this persists.

const FAILED = new Set(['checks-failed', 'deploy-failed', TIMED_OUT])
const PIN_AUDITED = new Set([...FAILED, DEPLOYED])
const PIN_TRANSITION_ACTION = 'platformPin.transition'
const PIN_RESOURCE = 'platform-pin'

function dotted (prefix, facts) {
  return Object.fromEntries(
    Object.entries(facts).map(([key, value]) => [`${prefix}.${key}`, value])
  )
}

// A state move records its history entry and resets the reconcile count.
function applyTransition ({ set, unset, push }, operation, change, now) {
  set.state = change.state
  set.reconcileCount = 0

  if (operation.state === TIMED_OUT) {
    unset.push('leftState')
  }

  push.history = {
    state: change.state,
    at: change.eventAt ?? now,
    receivedAt: now,
    source: change.source ?? 'backend',
    eventId: change.eventId ?? null
  }
}

// undefined leaves the deadline as it is. A change that ends the operation
// (`finishes`) falls due at the next sweep, which completes its follow-up
// work if the handler could not.
function deadlineOf (change, settings) {
  if (change.finishes) {
    return new Date(Date.now() + settings.sweepIntervalMs).toISOString()
  }

  if (change.deadlineAt !== undefined) {
    return change.deadlineAt
  }

  return change.state ? deadlineFor(change.state, settings) : undefined
}

// The follow-up persisted with an ending transition: freeing the file and
// promoting the waiting request, left pending until `finish` completes it.
function followUpOf (change) {
  return change.finishes ? { followUp: 'finish' } : {}
}

/**
 * Writes one change to an operation by compare-and-set and projects it.
 * `state` moves it (recording history, resetting the deadline and
 * `reconcileCount`, as any accepted event does); `facts` fill or replace
 * `gitops` fields; `set` and `unset` change anything else; `finishes` marks a
 * transition that ends the operation and leaves its file to be freed, which
 * `finish` completes and a redelivery or the sweep completes if it did not.
 * @param {{
 *   db: import('mongodb').Db,
 *   settings: object,
 *   logger?: import('pino').Logger
 * }} ctx
 * @param {object} operation - as read
 * @param {{
 *   state?: string,
 *   facts?: object,
 *   set?: object,
 *   unset?: string[],
 *   push?: object,
 *   addToSet?: object,
 *   source?: string,
 *   eventId?: string|null,
 *   eventAt?: string,
 *   deadlineAt?: string|null,
 *   finishes?: boolean,
 *   audit?: {action: string, outcome?: string, code?: string, reason?: string}
 * }} change
 * @returns {Promise<object|null>} The operation as written, or null when it had
 *   moved.
 */
async function writeOperation (ctx, operation, change) {
  const { db, settings } = ctx
  const now = new Date().toISOString()
  const set = {
    updatedAt: now,
    ...dotted('gitops', change.facts ?? {}),
    ...followUpOf(change),
    ...change.set
  }
  const unset = [...(change.unset ?? [])]
  const push = { ...change.push }

  if (change.state) {
    applyTransition({ set, unset, push }, operation, change, now)
  }

  const deadlineAt = deadlineOf(change, settings)

  if (deadlineAt !== undefined) {
    set.deadlineAt = deadlineAt
  }

  const written = await compareAndSet(db, operation, {
    set,
    unset,
    push: Object.keys(push).length > 0 ? push : undefined,
    addToSet: change.addToSet
  })

  if (!written) {
    return null
  }

  // Logged before the projection and the audit, so a failure of either never
  // leaves a failed operation without its support reference in the logs.
  if (change.state) {
    logFailure(ctx, operation, written)
  }

  await projectOperation(db, written)

  if (change.state) {
    await auditTransition(ctx, operation, written, change)
  }

  return written
}

function sameRun (before, after) {
  return (
    before?.runId === after?.runId && before?.runAttempt === after?.runAttempt
  )
}

// A move into a failed state is a new failure, and so is the failure of an
// automatic retry, which leaves the operation `deploy-failed` but records the
// run that failed. A write that changes nothing about the failure is not.
function isNewFailure (before, written) {
  if (!FAILED.has(written.state)) {
    return false
  }

  return (
    before.state !== written.state ||
    !sameRun(before.lastFailure, written.lastFailure)
  )
}

// One error line, with the support reference in its text and its fields, each
// time an operation fails; what a person quotes to support finds it here.
function logFailure ({ logger }, before, written) {
  if (
    !isNewFailure(before, written) ||
    written.error?.code === FAILURE_CODES.REVERT_CANCELLED
  ) {
    return
  }

  logger?.error(
    failureLogFields(written, before.state),
    `Deployment failed, support reference ${supportReferenceOf(written._id)}`
  )
}
// One audit event per model item, like the single-model operations before it.
// A limits change has no deployment entry to audit against; its request is
// audited when it is made. A platform pin has no items: it is audited as a
// whole, once it has failed or deployed, because its request is audited as
// accepted and never changes (`admin.platform.deploy`).
async function auditTransition (ctx, before, written, change) {
  if (written.type === OPERATION_TYPES.PIN) {
    return auditPinTransition(ctx, before, written)
  }

  return auditItemTransitions(ctx, before, written, change)
}

async function auditPinTransition ({ db, logger }, before, written) {
  if (!PIN_AUDITED.has(written.state) || !written.pin) {
    return
  }

  try {
    await recordAuditEvent(db, {
      actor: systemActor,
      action: PIN_TRANSITION_ACTION,
      resource: PIN_RESOURCE,
      resourceId: written.environment,
      environment: written.environment,
      release: written.pin.release,
      previousRelease: written.pin.previousRelease ?? undefined,
      order: written.pin.order,
      outcome: FAILED.has(written.state) ? 'failure' : 'success',
      code: written.state,
      reason: `${before.state} -> ${written.state}`
    })
  } catch (error) {
    // Diagnostics: a failed audit write never undoes the transition.
    logger?.warn(
      { operationId: written._id, message: error.message },
      'The operation transition could not be audited'
    )
  }
}

async function auditItemTransitions ({ db, logger }, before, written, change) {
  const failed = FAILED.has(written.state)

  await Promise.all(
    (written.items ?? []).filter(isModelItem).map(async ({ entryId }) => {
      try {
        await auditDeployment(
          db,
          { id: entryId },
          {
            action: change.audit?.action ?? 'teamDeployment.transition',
            outcome: change.audit?.outcome ?? (failed ? 'failure' : 'success'),
            code: change.audit?.code ?? written.state,
            reason:
              change.audit?.reason ?? `${before.state} -> ${written.state}`
          }
        )
      } catch (error) {
        // Diagnostics: a failed audit write never undoes the transition.
        logger?.warn(
          { operationId: written._id, message: error.message },
          'The operation transition could not be audited'
        )
      }
    })
  )
}

/**
 * Writes a change, re-reading and trying again when another writer moved
 * the operation first, up to `attempts` times.
 * @param {{db: import('mongodb').Db}} ctx
 * @param {string} operationId
 * @param {(operation: object) => object|null} changeOf - null to stop (nothing
 *   left to do)
 * @param {number} [attempts]
 * @returns {Promise<object|null>} The operation as written, or null when there
 *   was nothing to write.
 */
async function writeWithRetry (ctx, operationId, changeOf, attempts = 4) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const operation = await findOperation(ctx.db, operationId)
    const change = operation ? changeOf(operation) : null

    if (!change) {
      return null
    }

    const written = await writeOperation(ctx, operation, change)

    if (written) {
      return written
    }
  }

  throw new Error(`Operation ${operationId} kept moving; try again`)
}

export { writeOperation, writeWithRetry }
