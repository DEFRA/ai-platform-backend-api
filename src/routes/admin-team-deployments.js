import Joi from 'joi'

import { statusCodes } from '../common/constants/status-codes.js'
import { ACCESS } from '../common/helpers/auth/access.js'
import { failActionWithCode } from '../common/helpers/fail-action.js'
import { SEARCH_MAX, SEARCH_MIN } from '../common/limits.js'
import {
  disableCredentials,
  enableCredentials,
  revokeCredential
} from '../services/admin-credential-service.js'
import {
  CREDENTIAL_FILTERS,
  DEPLOYMENT_STATUS_FILTERS,
  getTeamDeployment,
  listTeamDeployments
} from '../services/admin-deployment-service.js'
import {
  removeFederationAsPlatformAdmin
} from '../services/admin-federation-service.js'
import { redispatchApply } from '../services/team-deployment-service.js'
import { reasonFailAction, reasonPayload } from './admin-reason.js'
import { idempotentHeaders } from './member-schemas.js'

const MAX_ID_LENGTH = 100
const MAX_ENVIRONMENT_LENGTH = 50

const BASE = '/v1/admin/team-deployments'

const invalidQuery = failActionWithCode(
  'invalid-query',
  'The environment, search, model, status, credential or page is not valid'
)

const idParam = Joi.object({ id: Joi.string().required() }).unknown(false)

const deploymentParams = Joi.object({
  teamId: Joi.string().max(MAX_ID_LENGTH).required(),
  environment: Joi.string().max(MAX_ENVIRONMENT_LENGTH).required()
}).unknown(false)

const secretParams = Joi.object({
  teamId: Joi.string().max(MAX_ID_LENGTH).required(),
  environment: Joi.string().max(MAX_ENVIRONMENT_LENGTH).required(),
  credentialId: Joi.string().max(MAX_ID_LENGTH).required()
}).unknown(false)

const federationParams = Joi.object({
  teamId: Joi.string().max(MAX_ID_LENGTH).required(),
  environment: Joi.string().max(MAX_ENVIRONMENT_LENGTH).required(),
  federationId: Joi.string().max(MAX_ID_LENGTH).required()
}).unknown(false)

const listQuery = Joi.object({
  environment: Joi.string().max(MAX_ENVIRONMENT_LENGTH),
  search: Joi.string().trim().min(SEARCH_MIN).max(SEARCH_MAX),
  model: Joi.string().max(MAX_ID_LENGTH),
  status: Joi.string().valid(...DEPLOYMENT_STATUS_FILTERS),
  credential: Joi.string().valid(...CREDENTIAL_FILTERS),
  page: Joi.number().integer().min(1)
}).unknown(false)

// Enable takes no body: nothing, or an empty object.
const emptyPayload = Joi.object({}).unknown(false).allow(null)

// Retry and reconcile go through the deployment's operation, for Platform
// Admins only: a retry by state (a fresh apply once committed, a submit
// before), a reconcile asks the worker what GitHub holds (D6, D14). 202: the
// command runs asynchronously and the deployment's status shows its progress.
function redispatchRoute (kind) {
  return {
    method: 'POST',
    path: `${BASE}/{id}/${kind}`,
    options: {
      app: { access: ACCESS.platformAdmin },
      validate: { params: idParam }
    },
    handler: async (request, h) => {
      const deployment = await redispatchApply(
        request.db,
        {
          id: request.params.id,
          actor: request.auth.credentials,
          kind
        },
        { operations: request.operations }
      )

      return h.response({ deployment }).code(statusCodes.accepted)
    }
  }
}

// An action on a team's credentials in one environment. A person who ticks
// several environments makes one call for each (B31 "Several environments").
function credentialRoute (action, { takesReason, perform }) {
  return {
    method: 'POST',
    path: `${BASE}/{teamId}/{environment}/credentials/${action}`,
    options: {
      app: { access: ACCESS.platformAdmin },
      validate: takesReason
        ? {
            headers: idempotentHeaders,
            params: deploymentParams,
            payload: reasonPayload,
            failAction: reasonFailAction
          }
        : { params: deploymentParams, payload: emptyPayload }
    },
    handler: async (request, h) =>
      h.response(
        await perform(request, {
          actor: request.auth.credentials,
          teamId: request.params.teamId,
          environment: request.params.environment,
          ...(takesReason && {
            reason: request.payload.reason,
            idempotencyKey: request.headers['idempotency-key']
          })
        })
      )
  }
}

// The Deployments tab of the Platform Admin area (design F, B31). Every route
// here declares `ACCESS.platformAdmin`; the service refuses and audits anyone
// else.
const adminTeamDeployments = [
  {
    method: 'GET',
    path: BASE,
    options: {
      app: { access: ACCESS.platformAdmin },
      validate: { query: listQuery, failAction: invalidQuery }
    },
    handler: async (request, h) =>
      h.response(
        await listTeamDeployments(request.db, {
          actor: request.auth.credentials,
          ...request.query
        })
      )
  },
  {
    method: 'GET',
    path: `${BASE}/{teamId}/{environment}`,
    options: {
      app: { access: ACCESS.platformAdmin },
      validate: { params: deploymentParams }
    },
    handler: async (request, h) =>
      h.response(
        await getTeamDeployment(request.db, {
          actor: request.auth.credentials,
          teamId: request.params.teamId,
          environment: request.params.environment
        })
      )
  },
  credentialRoute('disable', {
    takesReason: true,
    perform: (request, params) =>
      disableCredentials(request.db, request.locker, params)
  }),
  credentialRoute('enable', {
    takesReason: false,
    perform: (request, params) =>
      enableCredentials(request.db, request.locker, params)
  }),
  {
    method: 'POST',
    path: `${BASE}/{teamId}/{environment}/credentials/{credentialId}/revoke`,
    options: {
      app: { access: ACCESS.platformAdmin },
      description:
        "Revokes one of a team's client secrets in an environment " +
        '(Platform Admin): the gateway subscription is deleted, the ' +
        'secret is removed from the vault and the record is revoked; ' +
        "the team's other secrets and the environment's block are left " +
        'as they are. Takes an Idempotency-Key and a `reason` of 1 to ' +
        '500 characters, kept in the audit log only. 200 `{environment, ' +
        'credentialId, revoked}`; a secret already revoked, or a repeat ' +
        'of the key, changes and records nothing (`revoked: false`); ' +
        'the same key with another reason is 409 ' +
        '`idempotency-key-reused`; 400 `reason-required`, ' +
        '`reason-too-long`; 404 `credential-not-found`, ' +
        '`deployment-not-found`; 502 `upstream-unavailable`, and the ' +
        'secret stays active.',
      validate: {
        headers: idempotentHeaders,
        params: secretParams,
        payload: reasonPayload,
        failAction: reasonFailAction
      }
    },
    handler: async (request, h) =>
      h.response(
        await revokeCredential(
          request.db,
          request.locker,
          {
            actor: request.auth.credentials,
            ...request.params,
            reason: request.payload.reason,
            idempotencyKey: request.headers['idempotency-key']
          },
          { logger: request.logger }
        )
      )
  },
  {
    method: 'POST',
    path: `${BASE}/{teamId}/{environment}/federations/{federationId}/remove`,
    options: {
      app: { access: ACCESS.platformAdmin },
      description:
        "Removes one of a team's federated applications in an " +
        "environment (Platform Admin), whatever the team's status: the " +
        "environment's team file is submitted without it. Takes an " +
        'Idempotency-Key and a `reason` of 1 to 500 characters, kept in ' +
        'the audit log only. 202 `{federation, operationId}` while it ' +
        'is being removed; 200 for an application already removed, or a ' +
        'repeat of the key and reason; the same key with another reason ' +
        'is 409 `idempotency-key-reused`; 400 `reason-required`, ' +
        '`reason-too-long`; 404 `deployment-not-found`, ' +
        '`federation-not-found`; 409 `federation-in-progress` while it ' +
        'is being set up.',
      validate: {
        headers: idempotentHeaders,
        params: federationParams,
        payload: reasonPayload,
        failAction: reasonFailAction
      }
    },
    handler: async (request, h) => {
      const { federation, operationId, done, replay } =
        await removeFederationAsPlatformAdmin(
          request.db,
          request.locker,
          {
            actor: request.auth.credentials,
            ...request.params,
            reason: request.payload.reason,
            idempotencyKey: request.headers['idempotency-key'],
            traceParent: request.headers.traceparent,
            cdpRequestId: request.headers['x-cdp-request-id']
          },
          { operations: request.operations }
        )

      return h
        .response({ federation, operationId })
        .code(done || replay ? statusCodes.ok : statusCodes.accepted)
    }
  },
  redispatchRoute('retry'),
  redispatchRoute('reconcile')
]

export { adminTeamDeployments }
