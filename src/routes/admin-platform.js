import Joi from 'joi'

import { statusCodes } from '#/common/constants/status-codes.js'
import {
  ACCESS,
  platformAdminFirst,
  requirePlatformAdmin
} from '#/common/helpers/auth/access.js'
import { failActionWithCode } from '#/common/helpers/fail-action.js'
import { idempotentHeaders } from '#/routes/member-schemas.js'
import {
  auditedEnvironmentOf,
  deployPlatformRelease,
  ENVIRONMENT_PARAM_PATTERN,
  getPlatform,
  getPlatformReleases,
  recordInvalidDeployRequest
} from '#/services/admin-platform-service.js'

// The most releases one list returns: what the frontend's Show more can ask
// for. The service takes only a multiple of 6 (design F, choice Y).
export const MAX_RELEASES_LIMIT = 600

const invalidRequest = failActionWithCode(
  'invalid-request',
  'The request is not valid'
)

// A deployment request with a bad header or environment is audited as a
// refused deployment, as any other refusal of it is (the person is a
// Platform Admin by now: `platformAdminFirst` ran before validation).
async function invalidDeployRequest(request, h, error) {
  await recordInvalidDeployRequest(request.db, {
    actor: request.auth.credentials,
    environment: request.params.environment
  })

  return invalidRequest(request, h, error)
}

const environmentParam = Joi.string().pattern(ENVIRONMENT_PARAM_PATTERN)

// Hapi parses the body before `onPostAuth`, so a body that does not parse (not
// JSON, or a content type the route does not take) reaches here first. The
// Platform Admin check therefore runs here too, ahead of the refusal: a person
// who is not one is `403` and audited as `access.denied`, never told the body
// is wrong.
async function invalidDeployBody(request, h, error) {
  await requirePlatformAdmin(request.db, request.auth.credentials, {
    resource: 'platform-pin',
    resourceId: auditedEnvironmentOf(request.params.environment)
  })

  return invalidDeployRequest(request, h, error)
}

const releasesQuery = Joi.object({
  environment: environmentParam.required(),
  limit: Joi.number().integer().min(1).max(MAX_RELEASES_LIMIT)
}).unknown(false)

const deployParams = Joi.object({
  environment: environmentParam.required()
}).unknown(false)

// The Platform deployments tab of the Platform Admin area (B24 P7a, design F).
// Every route here declares `ACCESS.platformAdmin` and checks it before the
// request is validated, so a person who is not a Platform Admin is refused
// and audited whatever they sent; the service refuses and audits too.
export const adminPlatform = [
  {
    method: 'GET',
    path: '/v1/admin/platform',
    options: {
      app: { access: ACCESS.platformAdmin },
      ext: platformAdminFirst(),
      description:
        "What each environment's platform is on (Platform Admin): `{environments: [{name, runs, pinned, promotesFrom, openOperation}], inProgress, recent}`, the changes to the pins in progress and the 10 most recent, each with its `source` (`portal`, `release` or `break-glass`). 403 for a person who is not a Platform Admin; 502 `upstream-unavailable`."
    },
    handler: async (request, h) =>
      h.response(
        await getPlatform(
          request.db,
          { actor: request.auth.credentials },
          { platform: request.platform }
        )
      )
  },
  {
    method: 'GET',
    path: '/v1/admin/platform/releases',
    options: {
      app: { access: ACCESS.platformAdmin },
      ext: platformAdminFirst((request) => ({
        resource: 'platform',
        resourceId: auditedEnvironmentOf(request.query.environment)
      })),
      description: `The releases an environment may be deployed to (Platform Admin): the newest \`limit\` published releases (6 by default, a multiple of 6 up to ${MAX_RELEASES_LIMIT}) and the pinned one, marked \`current\`, newest first, each with its \`order\` and \`outOfOrder\`, and \`hasMore\`. 400 \`invalid-request\`; 403 for a person who is not a Platform Admin; 404 \`environment-not-found\`; 502 \`upstream-unavailable\`.`,
      validate: { query: releasesQuery, failAction: invalidRequest }
    },
    handler: async (request, h) =>
      h.response(
        await getPlatformReleases(
          request.db,
          { actor: request.auth.credentials, ...request.query },
          { platform: request.platform }
        )
      )
  },
  {
    method: 'POST',
    path: '/v1/admin/platform/environments/{environment}/deployments',
    options: {
      app: { access: ACCESS.platformAdmin },
      ext: platformAdminFirst((request) => ({
        resource: 'platform-pin',
        resourceId: auditedEnvironmentOf(request.params.environment)
      })),
      description:
        "Deploys a release to an environment (Platform Admin): commits the environment's platform pin with no pull request. Takes an Idempotency-Key and `{release: 'vX.Y.Z', reason?}`, a reason of 1 to 500 characters that a rollback or a release the environment before has not applied needs. 202 `{operation}` with a Location of the operation; a repeat of the key and request returns the same operation and audits nothing more. 400 `invalid-request`, `reason-required`, `reason-too-long`; 403 for a person who is not a Platform Admin; 404 `environment-not-found`, `release-not-found`; 409 `platform-deploy-in-progress`, `release-already-pinned`, `release-before-settings-pin`, `idempotency-key-reused`; 502 `upstream-unavailable`, and nothing is written.",
      validate: {
        headers: idempotentHeaders,
        params: deployParams,
        failAction: invalidDeployRequest
      },
      payload: { failAction: invalidDeployBody }
    },
    handler: async (request, h) => {
      const { operation } = await deployPlatformRelease(
        request.db,
        {
          actor: request.auth.credentials,
          environment: request.params.environment,
          payload: request.payload,
          idempotencyKey: request.headers['idempotency-key'],
          traceparent: request.headers.traceparent,
          cdpRequestId: request.headers['x-cdp-request-id']
        },
        { platform: request.platform, operations: request.operations }
      )

      return h
        .response({ operation })
        .code(statusCodes.accepted)
        .header('Location', `/v1/admin/operations/${operation.id}`)
    }
  }
]
