import Joi from 'joi'

import { statusCodes } from '../common/constants/status-codes.js'
import { ACCESS, platformAdminFirst } from '../common/helpers/auth/access.js'
import {
  getOperationAsPlatformAdmin,
  redispatchOperation
} from '../services/admin-operation-service.js'

const MAX_ID_LENGTH = 100

const operationParams = Joi.object({
  operationId: Joi.string().max(MAX_ID_LENGTH).required()
}).unknown(false)

// 202: the command runs asynchronously and the operation's state shows its
// progress.
function operationRoute (kind, description) {
  return {
    method: 'POST',
    path: `/v1/admin/operations/{operationId}/${kind}`,
    options: {
      app: { access: ACCESS.platformAdmin },
      description,
      validate: { params: operationParams }
    },
    handler: async (request, h) =>
      h
        .response({
          operation: await redispatchOperation(
            request.db,
            {
              operationId: request.params.operationId,
              actor: request.auth.credentials,
              kind
            },
            { operations: request.operations }
          )
        })
        .code(statusCodes.accepted)
  }
}

// Recovers a change that holds no model, which the per-model routes cannot
// reach: a federation or limits change (design F, B31).
const adminOperations = [
  {
    method: 'GET',
    path: '/v1/admin/operations/{operationId}',
    options: {
      app: { access: ACCESS.platformAdmin },
      // Checked before the id is validated, so a person who is not a Platform
      // Admin is refused (and audited) whatever id they sent; the audit names
      // the id only up to the length a valid one has.
      ext: platformAdminFirst((request) => ({
        resource: 'operation',
        resourceId: request.params.operationId.slice(0, MAX_ID_LENGTH)
      })),
      description:
        'One change by its id (Platform Admin): `{operation: {id, type, ' +
        'environment, state, steps, failure, runUrl, retryable, ' +
        'requestedByName, createdAt, finishedAt, platform}}`, with ' +
        '`platform` `{release, previousRelease, settings, settingsSha, ' +
        'previousSettings, order, settingsOrder, reason, applied, ' +
        'replaced}` for a portal deployment of a platform pin and null ' +
        'otherwise (`settings` and `previousSettings` are `vX.Y.Z` ' +
        'settings release tags and `settingsSha` the commit of the one ' +
        'chosen, all null for a pin recorded before settings were ' +
        'chosen; `settingsOrder` is `rollback` when `settings` are ' +
        'earlier than `previousSettings`, else `in-order`, told when ' +
        'read and null when the pin names no settings; `applied` is ' +
        '`{release, settings, settingsSha}`, what its apply put in the ' +
        'pin, or null when the pin could not be read; `replaced` is ' +
        'true when the apply put another release, settings release or ' +
        'settings commit in the pin than the ones chosen; both are left ' +
        'out for a deployment recorded before the apply was read). 403 ' +
        'for a person who is not a Platform Admin; 404 ' +
        '`operation-not-found`.',
      validate: { params: operationParams }
    },
    handler: async (request, h) =>
      h.response(
        await getOperationAsPlatformAdmin(request.db, {
          operationId: request.params.operationId,
          actor: request.auth.credentials
        })
      )
  },
  operationRoute(
    'retry',
    "Retries a team's change by its id (Platform Admin): a failed apply " +
      'gets a fresh apply, a timed-out change resumes, a held write is ' +
      'resubmitted. 202 `{operation: {id, state}}`; 404 ' +
      '`operation-not-found`; 409 `operation-not-retryable` for a change ' +
      'that has not failed, timed out or been held; 502 ' +
      '`upstream-unavailable`.'
  ),
  operationRoute(
    'reconcile',
    "Asks the worker to report what GitHub holds for a team's change, " +
      'in any state (Platform Admin). 202 `{operation: {id, state}}`; 404 ' +
      '`operation-not-found`; 502 `upstream-unavailable`.'
  )
]

export { adminOperations }
