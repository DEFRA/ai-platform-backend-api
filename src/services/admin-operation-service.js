import {
  PLATFORM_ADMIN_ROLE,
  requirePlatformAdmin
} from '../common/helpers/auth/access.js'
import { Boom, boomWithCode } from '../common/helpers/boom-with-code.js'
import {
  findOperation,
  findRedispatchableOperation
} from '../operations/operation-repository.js'
import { OPERATION_TYPES } from '../operations/operation-state-machine.js'
import { toAdminOperationView } from '../operations/operation-view.js'
import { isRetryable } from '../operations/operations-retry.js'
import { recordAuditEvent } from './audit-service.js'
import { requesterNamesOf } from './team-operations-service.js'

const UPSTREAM_UNAVAILABLE = 'upstream-unavailable'

function operationNotFound () {
  return boomWithCode(
    Boom.notFound,
    'There is no such change',
    'operation-not-found'
  )
}

function notRetryable () {
  return boomWithCode(
    Boom.conflict,
    'Only a change that failed, timed out or is held can be retried',
    'operation-not-retryable'
  )
}

/**
 * One operation for a Platform Admin (`GET /v1/admin/operations/{id}`, D9):
 * the steps, why it failed, whether Try again is accepted, and, for a
 * portal deployment of a platform pin, what it chose. `404 operation-not-found`
 * for an id that is neither a team's change nor a platform pin.
 * @param {import('mongodb').Db} db
 * @param {{operationId: string, actor: object}} params - `actor` is the token's
 *   credentials
 * @returns {Promise<{operation: ReturnType<typeof toAdminOperationView>}>}
 */
async function getOperationAsPlatformAdmin (db, { operationId, actor }) {
  await requirePlatformAdmin(db, actor, {
    resource: 'operation',
    resourceId: operationId
  })

  const operation = await findRedispatchableOperation(db, operationId)

  if (!operation) {
    throw operationNotFound()
  }

  const names = await requesterNamesOf(db, [operation])

  return {
    operation: toAdminOperationView(operation, {
      requesterName: names.get(operation.requestedByUserId) ?? null,
      retryable: isRetryable(operation)
    })
  }
}

/**
 * Platform Admin retry or reconcile of one operation, whatever its items (a
 * team's change or a platform pin): the
 * only way to recover a change that holds no model (a federation or limits
 * change). `retry` is the built retry (a failed apply gets a fresh apply, a
 * timed-out change resumes, a held write is resubmitted) and is `409
 * operation-not-retryable` where `isRetryable` says no; `reconcile` asks the
 * worker what GitHub holds, in any state. Both publish a command and answer at
 * once. A failed dispatch is `502 upstream-unavailable`, audited as a failure.
 * @param {import('mongodb').Db} db
 * @param {{operationId: string, actor: object, kind: 'retry'|'reconcile'}}
 *   params - `actor` is the token's credentials
 * @param {{
 *   operations: ReturnType<
 *     typeof import(
 *       '../operations/operations-service.js'
 *     ).createOperationsService
 *   >
 * }} deps
 * @returns {Promise<{id: string, state: string}>}
 */
async function redispatchOperation (
  db,
  { operationId, actor, kind },
  { operations }
) {
  await requirePlatformAdmin(db, actor, {
    resource: 'operation',
    resourceId: operationId
  })

  const operation = await findRedispatchableOperation(db, operationId)

  if (!operation) {
    throw operationNotFound()
  }

  if (kind === 'retry' && !isRetryable(operation)) {
    throw notRetryable()
  }

  const audit = (extra) =>
    recordAuditEvent(db, {
      actor,
      role: PLATFORM_ADMIN_ROLE,
      action: `admin.operation.${kind}`,
      resource: 'operation',
      resourceId: operationId,
      // A pin belongs to no team: its audit row names the environment only.
      teamId:
        operation.type === OPERATION_TYPES.PIN ? undefined : operation.teamId,
      environment: operation.environment,
      ...extra
    })

  try {
    await operations[kind](kind === 'retry' ? operation : operationId)
  } catch (error) {
    if (error.isBoom) {
      throw error
    }

    await audit({ outcome: 'failure', code: UPSTREAM_UNAVAILABLE })

    throw boomWithCode(
      Boom.badGateway,
      'Failed to dispatch the change',
      UPSTREAM_UNAVAILABLE
    )
  }

  const { state } = (await findOperation(db, operationId)) ?? operation

  await audit({
    outcome: 'success',
    reason: state === operation.state ? null : `${operation.state} -> ${state}`
  })

  return { id: operationId, state }
}

export { getOperationAsPlatformAdmin, redispatchOperation }
