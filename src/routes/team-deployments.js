import Boom from '@hapi/boom'
import Joi from 'joi'

import { statusCodes } from '../common/constants/status-codes.js'
import { ACCESS } from '../common/helpers/auth/access.js'
import { environmentName } from '../common/helpers/environment-name.js'
import { MODELS_PER_REQUEST_MAX, PURPOSE_MAX } from '../common/limits.js'
import { REMOVING } from '../services/team-deployment-entries.js'
import { removeDeployment } from '../services/team-deployment-removal.js'
import {
  getDeployment,
  listDeploymentsForTeam,
  requestDeployments
} from '../services/team-deployment-service.js'

const idsParam = Joi.object({
  teamId: Joi.string().required(),
  id: Joi.string().required()
}).unknown(false)

const teamDeployments = [
  {
    method: 'POST',
    path: '/v1/teams/{teamId}/deployments',
    options: {
      app: { access: ACCESS.teamMember },
      validate: {
        headers: Joi.object({
          'idempotency-key': Joi.string().guid({ version: 'uuidv4' }).required()
        }).unknown(true),
        params: Joi.object({ teamId: Joi.string().required() }).unknown(false),
        payload: Joi.object({
          modelSlugs: Joi.array()
            .items(Joi.string().pattern(/^[a-z0-9-]+$/))
            .min(1)
            .max(MODELS_PER_REQUEST_MAX)
            .unique()
            .required(),
          // Any registry-shaped name; which ones this instance may deploy to
          // is configuration, refused as environment-not-available.
          environment: environmentName.required(),
          // What the team wants the models for. It is not stored; only the
          // mock orchestrator reads a marker in it (see the registry).
          purpose: Joi.string().trim().max(PURPOSE_MAX).allow('').optional()
        }).unknown(false)
      }
    },
    handler: async (request, h) => {
      const idempotencyKey = request.headers['idempotency-key']
      const { teamId } = request.params
      const { modelSlugs, environment, purpose } = request.payload

      const deployments = await requestDeployments(
        request.db,
        request.locker,
        {
          teamId,
          modelSlugs,
          environment,
          purpose,
          actor: request.auth.credentials,
          idempotencyKey,
          traceParent: request.headers.traceparent,
          cdpRequestId: request.headers['x-cdp-request-id']
        },
        { operations: request.operations }
      )

      return h
        .response({ deployments })
        .header('Location', `/v1/teams/${teamId}/deployments`)
        .code(statusCodes.created)
    }
  },
  {
    method: 'GET',
    path: '/v1/teams/{teamId}/deployments',
    options: {
      app: { access: ACCESS.teamMember },
      validate: {
        params: Joi.object({ teamId: Joi.string().required() }).unknown(false)
      }
    },
    handler: async (request, h) => {
      const items = await listDeploymentsForTeam(request.db, {
        teamId: request.params.teamId,
        actor: request.auth.credentials
      })

      return h.response({ items })
    }
  },
  {
    method: 'GET',
    path: '/v1/teams/{teamId}/deployments/{id}',
    options: {
      app: { access: ACCESS.teamMember },
      validate: { params: idsParam }
    },
    handler: async (request, h) => {
      const deployment = await getDeployment(request.db, {
        id: request.params.id,
        teamId: request.params.teamId,
        actor: request.auth.credentials
      })

      if (!deployment) {
        return Boom.notFound()
      }

      return h.response({ deployment })
    }
  },
  {
    method: 'DELETE',
    path: '/v1/teams/{teamId}/deployments/{id}',
    options: {
      app: { access: ACCESS.teamAdmin },
      description:
        'Removes a model deployment (team admin): the team file is ' +
        'submitted without it and the next apply destroys it. 202 while ' +
        'the removal is in progress, 200 once removed.',
      validate: { params: idsParam }
    },
    handler: async (request, h) => {
      const deployment = await removeDeployment(
        request.db,
        request.locker,
        {
          teamId: request.params.teamId,
          id: request.params.id,
          actor: request.auth.credentials,
          traceParent: request.headers.traceparent,
          cdpRequestId: request.headers['x-cdp-request-id']
        },
        { operations: request.operations }
      )

      if (!deployment) {
        return Boom.notFound()
      }

      // A removal in flight is accepted; one already done is simply done.
      return h
        .response({ deployment })
        .code(
          deployment.status === REMOVING ? statusCodes.accepted : statusCodes.ok
        )
    }
  }
]

export { teamDeployments }
