import { Boom, boomWithCode } from '#/common/helpers/boom-with-code.js'
import { SETTINGS_PIN_SCHEMA } from '#/common/helpers/pin-schema.js'
import {
  buildOperation,
  newOutboxEntry,
  submissionFields
} from '#/operations/operation-factory.js'
import {
  findByIdempotencyKey,
  findSlotHolder,
  insertOperation,
  isDuplicateKey
} from '#/operations/operation-repository.js'
import {
  OPERATION_TYPES,
  QUEUED,
  REQUESTED,
  heldDeadline
} from '#/operations/operation-state-machine.js'
import { heldSince, requestedDeadline } from '#/operations/operations-slots.js'
import {
  MAX_TRIES,
  platformBusyConflict,
  publish
} from '#/operations/operations-support.js'
import { pinPathOf } from '#/common/helpers/pin-path.js'
import { principalOf } from '#/services/user-service.js'

// The platform pin (B24 P7a): one operation per environment, held in the
// `active` slot of the team `platform`, so the unique index on environment,
// team and slot allows one open pin per environment and no waiting one (D2).
// The pin is built whole when it is requested and submitted as built: a pin
// that moved is not rebuilt (D3).

/** The `teamId` and GitOps `team` of every pin operation. */
export const PLATFORM_TEAM = 'platform'

const SCHEMA_1 = 1

function beforeFloor() {
  return boomWithCode(
    Boom.conflict,
    "This release is before the one that introduced the environment's pin settings",
    'release-before-settings-pin'
  )
}

function keyReused() {
  return boomWithCode(
    Boom.conflict,
    'This idempotency key was used for a different request',
    'idempotency-key-reused'
  )
}

function alreadyPinned() {
  return boomWithCode(
    Boom.conflict,
    'The environment is already set to this release',
    'release-already-pinned'
  )
}

function reasonRequired() {
  return boomWithCode(
    Boom.badRequest,
    'A reason is required to roll back or to deploy out of order',
    'reason-required'
  )
}

/**
 * What an Idempotency-Key asked for, so a key replayed for another request is
 * told apart: the environment, the release and the reason.
 * @param {{environment: string, release: {tag: string}, reason?: string}} params
 * @returns {string}
 */
export function pinFingerprintOf({ environment, release, reason }) {
  return JSON.stringify(['pin', environment, release.tag, reason ?? null])
}

/**
 * The pin document, at the schema the current pin has (D13): schema 1, or
 * schema 2 with `settings` and `previousSettings` both the current
 * `settings`, so a portal deploy never drops the settings pin. A new
 * environment (no pin yet) gets schema 1 and a null `previousRelease`.
 * @param {{_id: string, environment: string, requestedBy: string, createdAt: string}} operation
 * @param {{release: {tag: string, sha: string}, pin: {release: string, schemaVersion: number, settings?: string|null}|null}} params
 * @returns {object}
 */
export function buildPinDocument(operation, { release, pin }) {
  const carriesSettings = pin?.schemaVersion === SETTINGS_PIN_SCHEMA

  return {
    schemaVersion: carriesSettings ? SETTINGS_PIN_SCHEMA : SCHEMA_1,
    environment: operation.environment,
    release: release.tag,
    sha: release.sha,
    previousRelease: pin?.release ?? null,
    requestedBy: operation.requestedBy,
    operationId: operation._id,
    requestedAt: operation.createdAt,
    ...(carriesSettings
      ? {
          settings: pin.settings ?? null,
          previousSettings: pin.settings ?? null
        }
      : {})
  }
}

/**
 * The operation an Idempotency-Key already made, when the request is the same
 * one: `{operation, replay: true}`, or null for a key not used. The key used
 * for another request (another environment, release or reason) is `409
 * idempotency-key-reused`, never the other request's operation. It reads only
 * the operations, so a caller can answer a repeat before it reads anything
 * else.
 * @param {object} ctx - the operations context
 * @param {{environment: string, release: {tag: string}, reason?: string, idempotencyKey: string}} params
 * @returns {Promise<{operation: object, replay: true}|null>}
 */
export async function findPinReplay(ctx, params) {
  const { idempotencyKey } = params
  const operation = await findByIdempotencyKey(ctx.db, {
    teamId: PLATFORM_TEAM,
    key: idempotencyKey
  })

  if (!operation) {
    return null
  }

  if (
    operation.requestFingerprints?.[idempotencyKey] !== pinFingerprintOf(params)
  ) {
    throw keyReused()
  }

  return { operation, replay: true }
}

// What a request is refused for once a repeat of it has been ruled out (a
// retry of a success must be answered with its operation, not refused because
// the pin now names the release it chose): a deployment that needs a reason
// and has none, and the release the pin already names.
function requireWorthDeploying({
  reason,
  reasonRequired: needsReason,
  release,
  pin
}) {
  if (needsReason && !reason) {
    throw reasonRequired()
  }

  if (pin?.release === release.tag) {
    throw alreadyPinned()
  }
}

// An environment pinned at the settings schema takes only releases whose own
// pin schema accepts it (D14), checked before anything is written.
async function requireAtOrAfterFloor(ctx, { release, pin }) {
  if (
    pin?.schemaVersion === SETTINGS_PIN_SCHEMA &&
    !(await ctx.releaseSource.acceptsPinSchema(
      release.tag,
      SETTINGS_PIN_SCHEMA
    ))
  ) {
    throw beforeFloor()
  }
}

// The operation with its pin built and, unless the environment is paused, its
// submit command: a paused environment holds the pin built, to be submitted as
// built on resume.
function newPinOperation(ctx, params, held) {
  const { environment, release, pin, order, reason, idempotencyKey, actor } =
    params
  const operation = buildOperation({
    type: OPERATION_TYPES.PIN,
    state: held ? QUEUED : REQUESTED,
    teamId: PLATFORM_TEAM,
    environment,
    target: {
      repository: ctx.settings.repositories.deployments,
      team: PLATFORM_TEAM,
      path: pinPathOf(environment)
    },
    items: [],
    slot: 'active',
    idempotencyKeys: [idempotencyKey],
    requestFingerprints: { [idempotencyKey]: pinFingerprintOf(params) },
    requestedBy: principalOf(actor),
    requestedByUserId: actor.userId,
    traceparent: params.traceparent,
    cdpRequestId: params.cdpRequestId,
    held,
    // Only the mock orchestrator wires `mockOutcomeOf`, so a marker in a reason
    // has no effect with a real one.
    mockOutcome: ctx.mockOutcomeOf?.(reason),
    pin: {
      release: release.tag,
      previousRelease: pin?.release ?? null,
      order,
      reason: reason ?? null
    }
  })

  Object.assign(
    operation,
    submissionFields({
      document: buildPinDocument(operation, params),
      expectedBase: pin?.sha ?? null
    })
  )

  if (held) {
    operation.deadlineAt = heldDeadline(ctx.settings.deadlineHeldMs)
  } else {
    operation.outbox = [newOutboxEntry('submit', operation)]
    operation.outboxPending = true
    operation.deadlineAt = requestedDeadline(ctx.settings)
  }

  return operation
}

async function tryRequest(ctx, params, paused) {
  const active = await findSlotHolder(ctx.db, {
    environment: params.environment,
    teamId: PLATFORM_TEAM,
    slot: 'active'
  })

  if (active) {
    return { busy: true }
  }

  try {
    const operation = await insertOperation(
      ctx.db,
      newPinOperation(ctx, params, paused ? heldSince() : undefined)
    )

    if (!paused) {
      await publish(ctx, operation._id)
    }

    return { operation, replay: false }
  } catch (error) {
    // A concurrent request took the slot or the key: look again.
    if (isDuplicateKey(error)) {
      return null
    }

    throw error
  }
}

/**
 * Accepts a portal deployment of an environment's platform pin (B24 P7a,
 * D1 to D3, D13, D14): one `pin.write` operation in the environment's
 * `active` slot, its pin document built now at the schema the current pin has
 * and its submit command in the outbox (or held, when the environment is
 * paused). A repeat of the Idempotency-Key and request returns the same
 * operation with `replay: true`; the key for another request is `409
 * idempotency-key-reused`. A deployment that needs a reason (`reasonRequired`,
 * a rollback or one out of order) and has none is `400 reason-required`, and
 * the release the pin already names is `409 release-already-pinned`, both
 * checked after the replay. An environment pinned at the settings schema
 * refuses a release before the floor (`409 release-before-settings-pin`), and
 * a pin already open is `409 platform-deploy-in-progress`: nothing is written
 * for any of them. The release, order and pin are the caller's reads
 * (`platform-service`); this reads nothing but the release's pin schema.
 * @param {object} ctx - the operations context, with the release source (`ctx.releaseSource`)
 * @param {{environment: string, release: {tag: string, sha: string}, order: string, reason?: string, reasonRequired?: boolean, pin: {release: string, schemaVersion: number, settings?: string|null, sha: string}|null, actor: {oid: string, userId: string}, idempotencyKey: string, traceparent?: string|null, cdpRequestId?: string|null}} params - `pin` is the pin on `main` as read (its blob `sha` is the `expectedBase`), or null for an environment with none
 * @returns {Promise<{operation: object, replay: boolean}>}
 */
export async function requestPin(ctx, params) {
  const replayed = await findPinReplay(ctx, params)

  if (replayed) {
    return replayed
  }

  requireWorthDeploying(params)
  await requireAtOrAfterFloor(ctx, params)

  const paused = await ctx.controls.isPaused(params.environment)

  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const result = await tryRequest(ctx, params, paused)

    if (result?.operation) {
      return result
    }

    // The slot or the key was taken meanwhile: a repeat of this request that
    // raced it is answered with its operation.
    const raced = await findPinReplay(ctx, params)

    if (raced) {
      return raced
    }

    if (result?.busy) {
      throw platformBusyConflict()
    }
  }

  throw platformBusyConflict()
}
