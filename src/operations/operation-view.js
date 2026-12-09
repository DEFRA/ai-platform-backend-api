import { settingsOrderOfChange } from '../services/platform-order.js'
import { ITEM_KINDS, isModelItem, itemKindOf } from './operation-items.js'
import {
  FAILURE_CODES,
  entryFailureReasonOf,
  runUrlOf
} from './operation-projection.js'
import {
  ACTIVE,
  CHECKS_FAILED,
  DEPLOY_FAILED,
  OPERATION_TYPES,
  QUEUED,
  RANK,
  REMOVED,
  TIMED_OUT,
  rankOf
} from './operation-state-machine.js'
import { supportReferenceOf } from './support-reference.js'

// What a team's members are shown of an operation: its kind and changes, the
// five steps with the time each was reached (from the operation's history),
// who asked, and what failed with the run to follow and the reference to
// quote. The state table is the one source of the ranks the steps follow, so
// a step is read from a state's rank, never from a restated list of states.
// Nothing here carries the document, the outbox, the trace identifiers or
// the requester's principal.

const STEPS = Object.freeze([
  { key: 'received', label: 'Request received' },
  { key: 'checks', label: 'Checks passed' },
  { key: 'deploying', label: 'Deploying' },
  { key: 'deployed', label: 'Deployed' },
  { key: 'ready', label: 'Ready to use' }
])

/**
 * The keys of the steps, in order.
 */
const STEP_KEYS = STEPS.map(({ key }) => key)

const LAST_STEP = STEPS.length - 1
const FAILURE_STATES = new Set([CHECKS_FAILED, DEPLOY_FAILED, TIMED_OUT])
const ENDED_STATES = new Set([...FAILURE_STATES, ACTIVE, REMOVED])
const STALE_REVISION = 'stale-revision'
const STEP_AFTER_DEPLOYING_FAILS = 2
const STEP_AFTER_VERIFY_FAILS = 3
const STEP_CHECKS = 1

const KIND_MIXED = 'mixed'
const KIND_REVERT = 'revert'

// The step a state belongs to: the state's rank, one down, so `requested` is
// the first step and `active` (and `removed`) is past the last, with every
// step done. A waiting operation is at the first. A state with no rank (a
// timed-out operation's own) belongs to none.
function stepIndexOf (state) {
  if (state === QUEUED) {
    return 0
  }

  return RANK[state] === undefined ? -1 : RANK[state] - 1
}

// The step a failed operation stopped at, or null when it has not failed. A
// refused change failed its checks; a failed apply failed deploying, unless
// it was the ARM check that failed, which is the step after; a timed-out
// operation was waiting for the step after the state it left.
function failedStepOf (operation) {
  switch (operation.state) {
    case CHECKS_FAILED:
      return STEP_CHECKS
    case DEPLOY_FAILED:
      return operation.error?.code === FAILURE_CODES.VERIFY_FAILED
        ? STEP_AFTER_VERIFY_FAILS
        : STEP_AFTER_DEPLOYING_FAILS
    case TIMED_OUT:
      return Math.min(rankOf(operation) ?? STEP_CHECKS, LAST_STEP)
    default:
      return null
  }
}

function statusOf (index, current, failed) {
  const stopped = failed ?? current

  if (index < stopped) {
    return 'done'
  }

  if (index > stopped) {
    return 'todo'
  }

  return failed === null ? 'current' : 'failed'
}

// When the operation reached the step: the first event of that step or a
// later one (a step it went past without an event reads as reached with the
// next), and for the step it failed at, the failure. A failure state ranks
// with the step it stopped at, so a later success is preferred to it: a
// deployment that recovered reached Deployed when it deployed. Only when
// nothing but a failure followed does the failure's time stand.
function timeOf (history, index, status) {
  if (status === 'todo') {
    return null
  }

  if (status === 'failed') {
    return history.at(-1)?.at ?? null
  }

  const reached = history.filter(({ state }) => stepIndexOf(state) >= index)
  const reachedWell = reached.find(({ state }) => !FAILURE_STATES.has(state))

  return (reachedWell ?? reached[0])?.at ?? null
}

function stepsOf (operation) {
  const history = operation.history ?? [
    { state: operation.state, at: operation.createdAt }
  ]
  const failed = failedStepOf(operation)
  const current = stepIndexOf(operation.state)

  return STEPS.map(({ key, label }, index) => {
    const status = statusOf(index, current, failed)

    return { key, label, status, at: timeOf(history, index, status) }
  })
}

function changeOf (item) {
  const kind = itemKindOf(item)

  if (kind === ITEM_KINDS.MODEL) {
    return { kind, change: item.change, modelSlug: item.modelSlug }
  }

  if (kind === ITEM_KINDS.LIMITS) {
    return { kind, change: item.change, limits: item.limits }
  }

  if (kind === ITEM_KINDS.FEDERATION && item.federation) {
    const { name, host, service, principalId } = item.federation

    return {
      kind,
      change: item.change,
      application: {
        name,
        host,
        ...(service ? { service } : {}),
        ...(principalId ? { principalId } : {})
      }
    }
  }

  return { kind, change: item.change }
}

// The failure a Platform Admin is shown, or null: the step that failed, a
// stable code (a refusal because the pin moved is `stale-revision`, its own
// kind of refusal), the reason, the run to follow and the reference to quote.
function failureOf (operation, view) {
  if (!FAILURE_STATES.has(operation.state)) {
    return null
  }

  const stale =
    operation.state === CHECKS_FAILED &&
    operation.error?.refusal === STALE_REVISION

  return {
    step: view.steps.find(({ status }) => status === 'failed')?.key ?? null,
    code: stale ? STALE_REVISION : operation.state,
    reason: view.failureReason,
    runUrl: view.runUrl,
    reference: view.supportReference
  }
}

// When the operation ended: the time of its last event, or null while it is
// open (it holds a slot) or has not reached an end.
function finishedAtOf (operation) {
  if (operation.slot || !ENDED_STATES.has(operation.state)) {
    return null
  }

  return operation.history?.at(-1)?.at ?? operation.updatedAt ?? null
}

// What a portal deployment of a platform pin chose, and what its apply put in
// the pin (`applied`, Q3 A). It is `replaced` when the apply put another
// release, other settings or another settings commit in the pin than the ones
// chosen: a later pin took its place before the apply ran. A stored `applied`
// of null (the pin was read and could not be) claims nothing: `applied` null,
// `replaced` false. An operation recorded before the apply was read has no
// `applied` and sends neither field, so the portal takes it as deployed (user,
// 2 Dec 19:07, A).
function chosenOf (pin) {
  const {
    release,
    previousRelease,
    settings,
    settingsSha,
    previousSettings,
    order,
    reason
  } = pin

  return {
    release,
    previousRelease: previousRelease ?? null,
    settings: settings ?? null,
    settingsSha: settingsSha ?? null,
    previousSettings: previousSettings ?? null,
    order: order ?? null,
    settingsOrder: settingsOrderOfChange({ settings, previousSettings }),
    reason: reason ?? null
  }
}

// What the apply put in the pin, as stored, or null when it could not be read.
function appliedViewOf (stored) {
  return stored
    ? {
        release: stored.release,
        settings: stored.settings ?? null,
        settingsSha: stored.settingsSha ?? null
      }
    : null
}

const REPLACEABLE_KEYS = ['release', 'settings', 'settingsSha']

function isReplaced (applied, chosen) {
  return (
    applied !== null &&
    REPLACEABLE_KEYS.some((key) => applied[key] !== chosen[key])
  )
}

function platformOf (operation) {
  if (operation.type !== OPERATION_TYPES.PIN || !operation.pin) {
    return null
  }

  const chosen = chosenOf(operation.pin)

  if (operation.applied === undefined) {
    return chosen
  }

  const applied = appliedViewOf(operation.applied)

  return { ...chosen, applied, replaced: isReplaced(applied, chosen) }
}

function kindOf (operation) {
  if (operation.type === OPERATION_TYPES.REVERT) {
    return KIND_REVERT
  }

  const kinds = new Set((operation.items ?? []).map(itemKindOf))

  if (kinds.size > 1) {
    return KIND_MIXED
  }

  return kinds.values().next().value ?? ITEM_KINDS.MODEL
}

// The failure text of the model change that led the operation (a removal has
// its own), or of the operation when it holds no model change.
function failureTextOf (operation) {
  const item = (operation.items ?? []).find(isModelItem) ?? { change: 'set' }

  return entryFailureReasonOf(operation, item)
}

/**
 * An operation as a Platform Admin sees it (`GET /v1/admin/operations/{id}`,
 * D9): the five steps, why it failed with the run and the reference to quote,
 * whether Try again is accepted, who asked and when it ended, and, for a
 * portal deployment of a platform pin, what it chose. Nothing here carries
 * the document, the outbox, the trace identifiers or the requester's
 * principal, and no email.
 * @param {object} operation - the operation as stored
 * @param {{requesterName?: string|null, retryable?: boolean}} [options] - the
 *   requester's display name; whether a retry is accepted now (the retry rules,
 *   `isRetryable`)
 * @returns {{
 *   id: string,
 *   type: string,
 *   environment: string,
 *   state: string,
 *   steps: Array<
 *     {key: string, label: string, status: string, at: string|null}
 *   >,
 *   failure: {
 *     step: string,
 *     code: string,
 *     reason: string|null,
 *     runUrl: string|null,
 *     reference: string
 *   }|null,
 *   runUrl: string|null,
 *   retryable: boolean,
 *   requestedByName: string|null,
 *   createdAt: string,
 *   finishedAt: string|null,
 *   platform: {
 *     release: string,
 *     previousRelease: string|null,
 *     settings: string|null,
 *     settingsSha: string|null,
 *     previousSettings: string|null,
 *     order: string,
 *     reason: string|null,
 *     applied?: {
 *       release: string,
 *       settings: string|null,
 *       settingsSha: string|null
 *     }|null,
 *     replaced?: boolean
 *   }|null
 * }}
 */
function toAdminOperationView (
  operation,
  { requesterName = null, retryable = false } = {}
) {
  const view = toOperationView(operation, { requesterName })

  return {
    id: view.id,
    type: operation.type,
    environment: view.environment,
    state: view.state,
    steps: view.steps,
    failure: failureOf(operation, view),
    runUrl: view.runUrl,
    retryable,
    requestedByName: requesterName,
    createdAt: view.createdAt,
    finishedAt: finishedAtOf(operation),
    platform: platformOf(operation)
  }
}

/**
 * An operation as a team's members see it.
 * @param {object} operation - the operation as stored
 * @param {{requesterName?: string|null}} [options] - the requester's display
 *   name, from their record
 * @returns {{
 *   id: string,
 *   environment: string,
 *   kind: string,
 *   changes: object[],
 *   state: string,
 *   open: boolean,
 *   steps: Array<
 *     {
 *       key: string,
 *       label: string,
 *       status: 'done'|'current'|'failed'|'todo',
 *       at: string|null
 *     }
 *   >,
 *   requestedBy: {name: string}|null,
 *   createdAt: string,
 *   updatedAt: string,
 *   failureReason: string|null,
 *   runUrl: string|null,
 *   supportReference: string|null
 * }}
 */
function toOperationView (operation, { requesterName = null } = {}) {
  return {
    id: operation._id,
    environment: operation.environment,
    kind: kindOf(operation),
    changes: (operation.items ?? []).map(changeOf),
    state: operation.state,
    // An open operation holds its team file, so it has a slot.
    open: Boolean(operation.slot),
    steps: stepsOf(operation),
    requestedBy: requesterName ? { name: requesterName } : null,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
    failureReason: failureTextOf(operation),
    runUrl: runUrlOf(operation),
    supportReference: supportReferenceOf(operation._id)
  }
}

export { STEP_KEYS, finishedAtOf, toAdminOperationView, toOperationView }
