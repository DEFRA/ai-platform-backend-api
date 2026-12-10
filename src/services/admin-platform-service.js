import Joi from 'joi'

import {
  PLATFORM_ADMIN_ROLE,
  requirePlatformAdmin
} from '../common/helpers/auth/access.js'
import { Boom, boomWithCode } from '../common/helpers/boom-with-code.js'
import { createLogger } from '../common/helpers/logging/logger.js'
import {
  timedPlatformRead
} from '../common/helpers/logging/timed-platform-read.js'
import { isReleaseTag } from '../common/helpers/release-tag.js'
import { REASON_MAX } from '../common/limits.js'
import { isDuplicateKey } from '../operations/operation-repository.js'
import { recordAuditEvent } from './audit-service.js'
import { SOURCE } from './platform-changes.js'
import { ORDER } from './platform-order.js'
import { requesterNamesOf } from './team-operations-service.js'

// The Platform deployments tab of the Platform Admin area (B24 P7a, design F):
// what each environment is on, the releases it may be deployed to, and the
// deployment itself. Every function here requires the Platform Admin role
// first (403 for anyone who is not one, audited as `access.denied`).
// A deployment records `admin.platform.deploy` once, on success or refusal.

const DEPLOY_ACTION = 'admin.platform.deploy'
const PLATFORM_PIN = 'platform-pin'
const PLATFORM_RESOURCE_ID = 'platform'
const RECENT_LIMIT = 10
// The code of a failure that has none of its own (a database error, say).
const INTERNAL_ERROR = 'internal-error'

/**
 * An environment name in a route's path or query, before it is known to be one
 * this portal deploys to.
 */
const ENVIRONMENT_PARAM_PATTERN = /^[a-z0-9-]{1,40}$/

const logger = createLogger()

const reasonField = Joi.string().trim().max(REASON_MAX).allow('')

// Anything but a release, the settings release and an optional reason is not a
// deployment request. Both are `vX.Y.Z` tags, checked below.
const deployPayload = Joi.object({
  release: Joi.string().required(),
  settings: Joi.string().required(),
  reason: reasonField
}).unknown(false)

function invalidRequest () {
  return boomWithCode(
    Boom.badRequest,
    'The request is not valid',
    'invalid-request'
  )
}

function reasonTooLong () {
  return boomWithCode(
    Boom.badRequest,
    `The reason must be ${REASON_MAX} characters or fewer`,
    'reason-too-long'
  )
}

// The release, settings and reason a request asks for, checked before
// anything else is read: a release and the settings release are `vX.Y.Z` tags
// (a commit SHA is not accepted for either), and a reason, when given, is text
// of at most REASON_MAX characters once trimmed (nothing given, or only spaces,
// is
// none). The reason is taken when it is valid, so a refusal can record it.
function parsePayload (payload) {
  const { error, value } = deployPayload.validate(payload, {
    convert: true
  })

  if (error) {
    const first = error.details[0]

    throw first.path[0] === 'reason' && first.type === 'string.max'
      ? reasonTooLong()
      : invalidRequest()
  }

  if (!isReleaseTag(value.release) || !isReleaseTag(value.settings)) {
    throw invalidRequest()
  }

  return {
    release: value.release,
    settings: value.settings,
    reason: value.reason || undefined
  }
}

// A rollback, a release the environment before has not applied, or settings
// earlier than the pin's needs a reason (design F Rules; AC2, AC3).
function needsReason ({ order, outOfOrder, settingsOrder }) {
  return (
    order === ORDER.ROLLBACK || outOfOrder || settingsOrder === ORDER.ROLLBACK
  )
}

// A change as the tab lists it: the change the platform service reads, with
// the name of the person who asked (the portal's own deployments only; a run
// the portal did not start has no person).
function changeView ({ requestedByUserId, ...change }, names) {
  return {
    ...change,
    requestedByName: names.get(requestedByUserId) ?? null
  }
}

// The deployment open for an environment, as the page needs it for the note on
// the card: what it deploys and what it replaces, tags only (D24).
function openOperationOf (change) {
  return {
    id: change.id,
    release: change.release,
    previousRelease: change.previousRelease ?? null,
    settings: change.settings ?? null,
    previousSettings: change.previousSettings ?? null,
    order: change.order,
    state: change.state
  }
}

function environmentView (environment, openByEnvironment) {
  const open = openByEnvironment.get(environment.name)

  return {
    name: environment.name,
    runs: environment.runs,
    pinned: environment.pinned && {
      release: environment.pinned.release,
      schemaVersion: environment.pinned.schemaVersion,
      settings: environment.pinned.settings ?? null,
      settingsSha: environment.pinned.settingsSha ?? null
    },
    promotesFrom: environment.promotesFrom,
    openOperation: open ? openOperationOf(open) : null
  }
}

/**
 * What the Platform deployments tab shows (`GET /v1/admin/platform`): every
 * configured environment with what it runs, what its pin names and the
 * environment it promotes from, the deployment open for it if any, the
 * changes in progress and the 10 most recent ended ones. The changes are
 * every change to a pin, each with its `source`: a `portal` deployment, a
 * `release` (an `autoPin` or another run the portal did not start) or an
 * engineer's `break-glass` commit. `openOperation` is the portal's own open
 * deployment, the one that holds the environment's slot (a run the portal did
 * not start holds none, and does not stop a deployment).
 * @param {import('mongodb').Db} db
 * @param {{actor: object}} params - `actor` is the token's credentials
 * @param {{
 *   platform: ReturnType<
 *     typeof import('./platform-service.js').createPlatformService
 *   >
 * }} deps
 * @returns {Promise<
 *   {environments: object[], inProgress: object[], recent: object[]}
 * >}
 * @throws {Error} 403 for a person who is not a Platform Admin; 502
 *   `upstream-unavailable`
 */
async function getPlatform (db, { actor }, { platform }) {
  await timedPlatformRead(logger, 'authorisation', () =>
    requirePlatformAdmin(db, actor)
  )

  const [environments, changes] = await Promise.all([
    platform.listEnvironments(),
    platform.listChanges({ limit: RECENT_LIMIT })
  ])
  const names = await timedPlatformRead(logger, 'requester-names', () =>
    requesterNamesOf(db, [...changes.inProgress, ...changes.recent])
  )
  const openByEnvironment = new Map(
    changes.inProgress
      .filter(({ source }) => source === SOURCE.PORTAL)
      .map((change) => [change.environment, change])
  )

  return {
    environments: environments.map((environment) =>
      environmentView(environment, openByEnvironment)
    ),
    inProgress: changes.inProgress.map((change) => changeView(change, names)),
    recent: changes.recent.map((change) => changeView(change, names))
  }
}

/**
 * The releases an environment may be deployed to
 * (`GET /v1/admin/platform/releases`): the newest `limit` published releases
 * and the pinned one, each with its `order` and `outOfOrder`, and `hasMore`.
 * @param {import('mongodb').Db} db
 * @param {{actor: object, environment: string, limit?: number}} params
 * @param {{
 *   platform: ReturnType<
 *     typeof import('./platform-service.js').createPlatformService
 *   >
 * }} deps
 * @returns {Promise<object>}
 * @throws {Error} 403 for a person who is not a Platform Admin; 400
 *   `invalid-request`; 404 `environment-not-found`; 502 `upstream-unavailable`
 */
async function getPlatformReleases (
  db,
  { actor, environment, limit },
  { platform }
) {
  await timedPlatformRead(logger, 'authorisation', () =>
    requirePlatformAdmin(db, actor, {
      resource: 'platform',
      resourceId: auditedEnvironmentOf(environment) ?? PLATFORM_RESOURCE_ID
    })
  )

  return platform.listReleases({ environment, ...(limit && { limit }) })
}

/**
 * The settings releases an environment may be deployed at
 * (`GET /v1/admin/platform/environments/{environment}/settings`): the newest
 * `limit` published releases of `ai-platform-environments` by version, with
 * the pinned release, the one that runs and an optional `include` that is
 * published, and `hasMore`. No release notes, no author.
 * @param {import('mongodb').Db} db
 * @param {{
 *   actor: object,
 *   environment: string,
 *   limit?: number,
 *   include?: string
 * }} params - `include` a `vX.Y.Z` settings release tag
 * @param {{
 *   platform: ReturnType<
 *     typeof import('./platform-service.js').createPlatformService
 *   >
 * }} deps
 * @returns {Promise<object>}
 * @throws {Error} 403 for a person who is not a Platform Admin; 400
 *   `invalid-request`; 404 `environment-not-found`; 502 `upstream-unavailable`
 */
async function getPlatformSettings (
  db,
  { actor, environment, limit, include },
  { platform }
) {
  await timedPlatformRead(logger, 'authorisation', () =>
    requirePlatformAdmin(db, actor, {
      resource: 'platform',
      resourceId: auditedEnvironmentOf(environment) ?? PLATFORM_RESOURCE_ID
    })
  )

  return platform.listSettings({
    environment,
    ...(limit && { limit }),
    ...(include && { include })
  })
}

function viewOfOperation (operation) {
  const {
    release,
    previousRelease,
    settings,
    settingsSha,
    previousSettings,
    order
  } = operation.pin

  return {
    id: operation._id,
    state: operation.state,
    environment: operation.environment,
    release,
    previousRelease,
    settings: settings ?? null,
    settingsSha: settingsSha ?? null,
    previousSettings: previousSettings ?? null,
    order
  }
}

// The audit row of a deployment request, whatever is known of it so far. The
// environment is named only when it is shaped like one: on a request refused
// as malformed it is the caller's text, which never reaches the audit log.
function auditor (db, { actor, environment }) {
  const named = auditedEnvironmentOf(environment)
  const known = {}
  const base = {
    actor,
    role: PLATFORM_ADMIN_ROLE,
    action: DEPLOY_ACTION,
    resource: PLATFORM_PIN,
    resourceId: named ?? PLATFORM_RESOURCE_ID,
    ...(named && { environment: named })
  }

  return {
    know (facts) {
      Object.assign(known, facts)
    },

    // A refusal, with whatever the request had shown of itself by then. The
    // refusal is what the caller is told: an audit write that fails here is
    // logged and never replaces it.
    async recordFailure (error) {
      try {
        await recordAuditEvent(db, {
          ...base,
          ...known,
          outcome: 'failure',
          code: error?.data?.code ?? INTERNAL_ERROR
        })
      } catch (auditError) {
        logger.error(
          { err: auditError },
          'A refused deployment request could not be audited'
        )
      }
    },

    // The deployment as it was accepted, written from the operation so a
    // retry that finds the operation can write the row its first request did
    // not (an audit that failed after the insert). One row for each
    // operation: the id of the row is the operation's, so a second write
    // is a duplicate and is left.
    async recordSuccess (operation) {
      const {
        release,
        previousRelease,
        settings,
        settingsSha,
        previousSettings,
        order,
        reason
      } = operation.pin

      try {
        await recordAuditEvent(db, {
          ...base,
          eventId: `${DEPLOY_ACTION}:${operation._id}`,
          at: new Date(operation.createdAt),
          release,
          previousRelease: previousRelease ?? undefined,
          settings,
          settingsSha,
          previousSettings: previousSettings ?? undefined,
          order,
          reason,
          outcome: 'success'
        })
      } catch (error) {
        if (!isDuplicateKey(error)) {
          throw error
        }
      }
    }
  }
}

/**
 * The environment of a request as the audit log may name it: the text when it
 * is shaped like an environment name, else nothing.
 * @param {unknown} value
 * @returns {string|undefined}
 */
function auditedEnvironmentOf (value) {
  return typeof value === 'string' && ENVIRONMENT_PARAM_PATTERN.test(value)
    ? value
    : undefined
}

async function deploy (
  { platform, operations },
  { environment, payload, actor, idempotencyKey, traceparent, cdpRequestId },
  audit
) {
  const { release: tag, settings, reason } = parsePayload(payload)

  audit.know({ release: tag, settings, reason })

  // A repeat of a request already accepted is answered from the operation it
  // made, before GitHub is read: the answer must not depend on GitHub being
  // up, or on the release still being published.
  const replayed = await operations.findPinReplay({
    environment,
    release: { tag },
    settings,
    reason,
    idempotencyKey
  })

  if (replayed) {
    return replayed
  }

  // The pin the environment held is audited as soon as it is read, so a
  // refusal from resolving the deployment names it too (AC17); `resolved.pin`
  // is the same pin.
  const resolved = await platform.resolveDeployment(
    { environment, release: tag, settings },
    {
      onPinRead: (pin) =>
        audit.know({
          previousRelease: pin?.release,
          previousSettings: pin?.settings ?? undefined
        })
    }
  )

  audit.know({ settingsSha: resolved.settingsSha, order: resolved.order })

  return operations.requestPin({
    environment,
    release: resolved.release,
    settings: resolved.settings,
    settingsSha: resolved.settingsSha,
    order: resolved.order,
    reason,
    reasonRequired: needsReason(resolved),
    pin: resolved.pin,
    actor,
    idempotencyKey,
    traceparent,
    cdpRequestId
  })
}

/**
 * Deploys a release and settings to an environment (`POST
 * /v1/admin/platform/environments/{environment}/deployments`): one `pin.write`
 * operation that commits the environment's platform pin (D1), always schema 2
 * with the settings release chosen (a `vX.Y.Z` tag) and its commit (D6, D23). A
 * rollback or a release the
 * environment before has not applied needs a reason, and so do settings earlier
 * than the
 * pin's; newer or unchanged settings do not (D7, design F). A repeat of the
 * Idempotency-Key and request returns the same
 * operation, without reading GitHub, and records no second audit event; a
 * change of neither release nor settings, a deployment already open and a
 * release before the settings floor are each `409`, with nothing written.
 * Each request, refused or accepted, records `admin.platform.deploy`: the
 * actor's claims only, never an email. A refusal is audited as a failure with
 * its code (`internal-error` for an error with none), then rethrown. The
 * success row is written after the operation is made, one for each
 * operation: a repeat of a request whose row was not written (the audit
 * failed) writes it then.
 * @param {import('mongodb').Db} db
 * @param {{
 *   actor: object,
 *   environment: string,
 *   payload: unknown,
 *   idempotencyKey: string,
 *   traceparent?: string,
 *   cdpRequestId?: string
 * }} params - `payload` is the body as sent: `{release, settings, reason?}`,
 *   both tags
 * @param {{platform: object, operations: object}} deps - the platform service
 *   and the operations service
 * @returns {Promise<
 *   {
 *     operation: {
 *       id: string,
 *       state: string,
 *       environment: string,
 *       release: string,
 *       previousRelease: string|null,
 *       settings: string|null,
 *       settingsSha: string|null,
 *       previousSettings: string|null,
 *       order: string
 *     }
 *   }
 * >}
 * @throws {Error} 403 for a person who is not a Platform Admin; 400
 *   `invalid-request`, `reason-required`, `reason-too-long`; 404
 *   `environment-not-found`, `release-not-found`, `settings-not-found`; 409
 *   `platform-deploy-in-progress`, `pin-unchanged`,
 *   `release-before-settings-pin`, `idempotency-key-reused`; 502
 *   `upstream-unavailable`
 */
async function deployPlatformRelease (db, params, deps) {
  const { actor, environment } = params

  await requirePlatformAdmin(db, actor, {
    resource: PLATFORM_PIN,
    resourceId: auditedEnvironmentOf(environment) ?? PLATFORM_RESOURCE_ID
  })

  const audit = auditor(db, { actor, environment })
  let accepted

  try {
    accepted = await deploy(deps, params, audit)
  } catch (error) {
    await audit.recordFailure(error)

    throw error
  }

  await audit.recordSuccess(accepted.operation)

  return { operation: viewOfOperation(accepted.operation) }
}

/**
 * Records a deployment request refused before the service ran, as a malformed
 * header or environment (`admin.platform.deploy`, `failure`,
 * `invalid-request`).
 * @param {import('mongodb').Db} db
 * @param {{actor: object, environment: unknown}} params - `environment` is the
 *   request's text; it is named in the audit log only when it is shaped like
 *   one
 */
function recordInvalidDeployRequest (db, { actor, environment }) {
  return auditor(db, { actor, environment }).recordFailure(invalidRequest())
}

export {
  ENVIRONMENT_PARAM_PATTERN,
  getPlatform,
  getPlatformReleases,
  getPlatformSettings,
  auditedEnvironmentOf,
  deployPlatformRelease,
  recordInvalidDeployRequest
}
