import { ObjectId } from 'mongodb'

import { refuse } from '../common/helpers/auth/access.js'
import { boomWithCode, Boom } from '../common/helpers/boom-with-code.js'
import { TEAM_STATUS, statusOf } from './team-status.js'

/** The code a refused change carries (`409`), and the audit row with it. */
const TEAM_DISABLED = 'team-disabled'

/**
 * What a change is locked by: the team (while it is disabled, whatever
 * environments were chosen) or one environment (while it is in the team's
 * disabled environments, whether or not the team still is).
 */
const LOCK_SCOPE = Object.freeze({
  team: 'team',
  environment: 'environment'
})

// Says that the team can be viewed, never why it is locked.
const REFUSAL_MESSAGE =
  'This team is disabled. You can view it but not change it.'

/**
 * The environments a Platform Admin disabled for the team; none for a team
 * that never had any.
 * @param {{disabledEnvironments?: string[]}|null|undefined} team
 * @returns {string[]}
 */
function disabledEnvironmentsOf (team) {
  return team?.disabledEnvironments ?? []
}

/**
 * Whether the team is disabled: a Platform Admin made it view-only.
 * @param {{status?: string}|null|undefined} team
 * @returns {boolean}
 */
function isTeamDisabled (team) {
  return statusOf(team) === TEAM_STATUS.disabled
}

/**
 * Whether the environment is one of the team's disabled environments.
 * @param {{disabledEnvironments?: string[]}|null|undefined} team
 * @param {string} environment
 * @returns {boolean}
 */
function isEnvironmentDisabled (team, environment) {
  return disabledEnvironmentsOf(team).includes(environment)
}

// A team id that is not an object id names no team, so nothing locks it.
function findLockState (db, teamId) {
  if (!ObjectId.isValid(teamId)) {
    return null
  }

  return db
    .collection('teams')
    .findOne(
      { _id: new ObjectId(teamId) },
      { projection: { status: 1, disabledEnvironments: 1 } }
    )
}

/**
 * Refuses a change a team's member asks for while a Platform Admin has
 * disabled the team (team scope) or the environment (environment scope): `409
 * team-disabled`, audited as an `access.denied` of the team and the
 * environment. The caller's right to act has been checked first, so a
 * non-member never learns the team is disabled. The refusal says nothing of
 * why: the reason is only in the disable's own audit event.
 *
 * Best effort, not a lock: the team is read once, here, and the caller's write
 * follows. A disable that landed before this read is seen; one that lands
 * between this read and the caller's write is not, and that change completes
 * on a team that then shows as disabled. Disable team applies "to the next
 * change made in the portal" (design F), so this is the accepted window: a
 * few milliseconds, and the change was allowed when it was asked for.
 * @param {import('mongodb').Db} db
 * @param {{
 *   actor: object,
 *   role?: string,
 *   teamId: string,
 *   environment?: string,
 *   scope: 'team'|'environment'
 * }} params - `role` is the right the actor holds, for the audit row;
 *   `environment` is needed for the environment scope
 * @returns {Promise<void>}
 */
async function requireTeamChangeAllowed (
  db,
  { actor, role, teamId, environment, scope }
) {
  const team = await findLockState(db, teamId)
  const locked =
    scope === LOCK_SCOPE.team
      ? isTeamDisabled(team)
      : isEnvironmentDisabled(team, environment)

  if (!locked) {
    return
  }

  throw await refuse(db, actor, {
    resource: 'team',
    resourceId: teamId,
    teamId,
    environment,
    role,
    code: TEAM_DISABLED,
    error: boomWithCode(Boom.conflict, REFUSAL_MESSAGE, TEAM_DISABLED)
  })
}

export {
  TEAM_DISABLED,
  LOCK_SCOPE,
  disabledEnvironmentsOf,
  isTeamDisabled,
  isEnvironmentDisabled,
  requireTeamChangeAllowed
}
