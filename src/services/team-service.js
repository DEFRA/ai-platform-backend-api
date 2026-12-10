import { ObjectId } from 'mongodb'

import {
  serviceCodeVerifier
} from '../adapters/service-code-verifier-registry.js'
import {
  tenantOrchestratorRegistry
} from '../adapters/tenant-orchestrator-registry.js'
import { TEAM_ADMIN, requireTeamRole } from '../common/helpers/auth/access.js'
import { boomWithCode, Boom } from '../common/helpers/boom-with-code.js'
import { isDuplicateKeyError } from '../common/helpers/mongo-errors.js'
import { acquireLockWithRetry } from '../common/helpers/mongo-lock.js'
import { isReservedTeamSlug } from '../common/helpers/reserved-api-slugs.js'
import { existingTeamId } from '../common/helpers/team-id.js'
import {
  TEAM_SLUG_PATTERN,
  deriveTeamSlug,
  withSlugSuffix
} from '../common/helpers/team-slug.js'
import { withoutPendingMarker } from './admin-pending-audit.js'
import { recordAuditEvent } from './audit-service.js'
import { readTeamEnvironments } from './team-desired-state.js'
import {
  LOCK_SCOPE,
  disabledEnvironmentsOf,
  requireTeamChangeAllowed
} from './team-lock.js'
import { TEAM_STATUS, statusOf } from './team-status.js'

// Two names that differ only in punctuation ("Data Team" and "Data Team!")
// pass the name check but derive one slug, so a clash needs a numbered retry.
const MAX_SLUG_ATTEMPTS = 10

// An id-shaped value is a team's id only when a team has it (`existingTeamId`),
// since a slug may in theory be 24 hex characters; it is otherwise looked up
// as a slug.
function membershipLock (teamId) {
  return `team-members:${teamId}`
}

/**
 * Resolves the `{id}` of a team route, which is the team's id or its slug
 * (the frontend addresses a team by slug), to the id every other record
 * (members, deployments, locks) is keyed by. A team's id takes precedence;
 * a 24-hex-character value no team has as its id is looked up as a slug,
 * since a team name can derive one. Returns null for a value no team holds
 * as its id or slug, or text that is neither.
 * @param {import('mongodb').Db} db
 * @param {string} idOrSlug
 * @returns {Promise<string|null>}
 */
async function resolveTeamId (db, idOrSlug) {
  const id = await existingTeamId(db, idOrSlug)

  if (id) {
    return id
  }

  if (!TEAM_SLUG_PATTERN.test(idOrSlug)) {
    return null
  }

  const team = await db
    .collection('teams')
    .findOne({ slug: idOrSlug }, { projection: { _id: 1 } })

  return team ? team._id.toString() : null
}

/**
 * As {@link resolveTeamId}, refusing a team nobody can see as `404`.
 * @param {import('mongodb').Db} db
 * @param {string} idOrSlug
 * @returns {Promise<string>}
 */
async function requireTeamId (db, idOrSlug) {
  const teamId = await resolveTeamId(db, idOrSlug)

  if (!teamId) {
    throw Boom.notFound()
  }

  return teamId
}

/**
 * The three-character service code the team's AI use is charged to, as the
 * team file's schema requires it (design F, R01).
 * @param {string} serviceCode
 */
function normaliseServiceCode (serviceCode) {
  return serviceCode.trim().toUpperCase()
}

/**
 * Normalises a team name for duplicate detection, same pattern as the
 * team-by-name upsert previously used in user-service.js before Route 1.
 * @param {string} name
 */
function normaliseName (name) {
  return name.toLowerCase().trim().replace(/\s+/g, '-')
}

// One insert: the team, a replay of the same Idempotency-Key, or `taken` when
// a unique index refused it (`slug` when only the slug clashed).
async function tryInsertTeam (db, fields, slug, replayKey) {
  try {
    const { insertedId } = await db
      .collection('teams')
      .insertOne({ ...fields, slug })

    return { insertedId, slug }
  } catch (error) {
    if (!isDuplicateKeyError(error)) {
      throw error
    }

    // Either index can trip first when a concurrent retry uses the same key
    // and the same name, so always check for a replay before reporting a clash.
    const winner = await db.collection('teams').findOne(replayKey)

    if (winner) {
      return { replay: winner }
    }

    return { taken: error.keyPattern?.slug ? 'slug' : 'name' }
  }
}

/**
 * Inserts a team, taking the next numbered slug when the derived one is
 * already held, and replaying an Idempotency-Key winner when a concurrent
 * retry got there first.
 * @param {import('mongodb').Db} db
 * @param {object} fields - the team document without its slug
 * @param {{createdBy: string, idempotencyKey: string}} replayKey
 * @returns {Promise<
 *   {insertedId?: import('mongodb').ObjectId, slug?: string, replay?: object}
 * >}
 */
async function insertTeamWithUniqueSlug (db, fields, replayKey) {
  const base = deriveTeamSlug(fields.name)

  for (let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt++) {
    const slug = attempt === 1 ? base : withSlugSuffix(base, attempt)

    // A team never takes the id of a gateway API no team owns, nor a portal
    // address its page would clash with.
    if (!isReservedTeamSlug(slug)) {
      const outcome = await tryInsertTeam(db, fields, slug, replayKey)

      if (!outcome.taken) {
        return outcome
      }

      if (outcome.taken === 'name') {
        break
      }
    }
  }

  throw boomWithCode(
    Boom.conflict,
    'A team with this name already exists',
    'team-exists'
  )
}

/**
 * Creates a team and makes the creator its first admin, or replays a prior
 * call with the same Idempotency-Key.
 * @param {import('mongodb').Db} db
 * @param {{
 *   name: string,
 *   serviceCode: string,
 *   description?: string,
 *   actor: {userId: string},
 *   idempotencyKey: string
 * }} params - `actor` is the token's credentials
 * @param {{
 *   verifier?: import(
 *     '../adapters/service-code-verifier.js'
 *   ).ServiceCodeVerifier
 * }} [deps]
 */
async function createTeam (
  db,
  { name, serviceCode, description, actor, idempotencyKey },
  { verifier = serviceCodeVerifier } = {}
) {
  const createdBy = actor.userId
  const existing = await db
    .collection('teams')
    .findOne({ createdBy, idempotencyKey })

  if (existing) {
    return { team: existing, replay: true }
  }

  const code = normaliseServiceCode(serviceCode)
  const { verified } = await verifier.verify(code)
  const now = new Date().toISOString()
  const team = {
    name,
    normalisedName: normaliseName(name),
    serviceCode: code,
    verified,
    description: description || null,
    status: TEAM_STATUS.active,
    createdBy,
    idempotencyKey,
    createdAt: now
  }

  const inserted = await insertTeamWithUniqueSlug(db, team, {
    createdBy,
    idempotencyKey
  })

  if (inserted.replay) {
    return { team: inserted.replay, replay: true }
  }

  const { insertedId, slug } = inserted

  try {
    await db.collection('teamMembers').insertOne({
      teamId: insertedId.toString(),
      userId: createdBy,
      role: 'admin',
      status: 'active',
      createdAt: now
    })
  } catch (error) {
    // Without this the team would survive with no admin, and the idempotent
    // replay would keep handing back that unusable team forever.
    await db.collection('teams').deleteOne({ _id: insertedId })
    throw error
  }

  await recordAuditEvent(db, {
    actor,
    role: TEAM_ADMIN,
    action: 'team.create',
    resource: 'team',
    resourceId: insertedId.toString(),
    teamId: insertedId.toString(),
    outcome: 'success'
  })

  return { team: { _id: insertedId, ...team, slug }, replay: false }
}

/**
 * Lists the teams a user is an active member of, each with the caller's own
 * `role` in that team - lets `/manage` role-gate rotate/revoke without a
 * second call per team.
 * @param {import('mongodb').Db} db
 * @param {{userId: string}} actor
 */
async function listTeamsForUser (db, { userId }) {
  const memberships = await db
    .collection('teamMembers')
    .find({ userId, status: 'active' })
    .toArray()

  if (memberships.length === 0) {
    return []
  }

  const roleByTeamId = new Map(
    memberships.map((membership) => [membership.teamId, membership.role])
  )
  const teamIds = memberships.map(
    (membership) => new ObjectId(membership.teamId)
  )

  const teams = await db
    .collection('teams')
    .find({ _id: { $in: teamIds } })
    .toArray()

  return teams.map((team) => ({
    ...withoutPendingMarker(team),
    role: roleByTeamId.get(team._id.toString()) ?? null
  }))
}

/**
 * Changes a team's service code and/or description. Admins only: a
 * non-member is told there is nothing there, a member that they are not an
 * admin. A service code is re-verified on every change and audited, because
 * it attributes the team's AI spend and the team file carries it to Azure as
 * a tag. An empty description clears it, as on creation.
 * @param {import('mongodb').Db} db
 * @param {{
 *   teamId: string,
 *   actor: {userId: string},
 *   serviceCode?: string,
 *   description?: string
 * }} params - `teamId` is the team's id or slug
 * @param {{
 *   verifier?: import(
 *     '../adapters/service-code-verifier.js'
 *   ).ServiceCodeVerifier
 * }} [deps]
 */
async function updateTeam (
  db,
  { teamId: teamRef, actor, serviceCode, description },
  { verifier = serviceCodeVerifier } = {}
) {
  const teamId = await requireTeamId(db, teamRef)

  const role = await requireTeamRole(db, actor, teamId, {
    role: TEAM_ADMIN,
    action: "change the team's details"
  })

  await requireTeamChangeAllowed(db, {
    actor,
    role,
    teamId,
    scope: LOCK_SCOPE.team
  })

  const changes = {}

  if (serviceCode !== undefined) {
    changes.serviceCode = normaliseServiceCode(serviceCode)
    changes.verified = (await verifier.verify(changes.serviceCode)).verified
  }

  if (description !== undefined) {
    changes.description = description || null
  }

  const team = await db
    .collection('teams')
    .findOneAndUpdate(
      { _id: new ObjectId(teamId) },
      { $set: changes },
      { returnDocument: 'after' }
    )

  if (!team) {
    throw Boom.notFound()
  }

  if (serviceCode !== undefined) {
    await recordAuditEvent(db, {
      actor,
      role: TEAM_ADMIN,
      action: 'team.setServiceCode',
      resource: 'team',
      resourceId: teamId,
      teamId,
      outcome: 'success',
      code: changes.serviceCode
    })
  }

  if (description !== undefined) {
    await recordAuditEvent(db, {
      actor,
      role: TEAM_ADMIN,
      action: 'team.setDescription',
      resource: 'team',
      resourceId: teamId,
      teamId,
      outcome: 'success'
    })
  }

  return { team: withoutPendingMarker(team) }
}

/**
 * Finds a team and its active members, only for a requester who is an active
 * member.
 * Returns null for a team that does not exist; a team the requester is not a
 * member of is a refused 404, audited, so existence isn't disclosed.
 * `id` is the team's id or slug. `environments` lists each environment the
 * team has a tenant file in, with the gateway limits that file holds (what
 * the desired-state builder wrote: the configured defaults until a team's
 * limits are agreed otherwise), in the order of `TEAM_ENVIRONMENTS`.
 * @param {import('mongodb').Db} db
 * @param {{id: string, actor: {userId: string}}} params
 * @param {{
 *   registry?: import(
 *     '../adapters/tenant-orchestrator-registry.js'
 *   ).TenantOrchestratorRegistry
 * }} [deps]
 */
async function findTeamById (
  db,
  { id: idOrSlug, actor },
  { registry = tenantOrchestratorRegistry } = {}
) {
  const id = await resolveTeamId(db, idOrSlug)

  if (!id) {
    return null
  }

  await requireTeamRole(db, actor, id)

  const team = await db.collection('teams').findOne({ _id: new ObjectId(id) })

  if (!team) {
    return null
  }

  const members = await db
    .collection('teamMembers')
    .find({ teamId: id, status: 'active' })
    .toArray()
  const files = await readTeamFiles(registry, team.slug)

  return {
    team: {
      ...withoutPendingMarker(team),
      status: statusOf(team),
      disabledEnvironments: disabledEnvironmentsOf(team)
    },
    members: await withMemberDisplayNames(db, members),
    environments: files.map(({ environment, document }) => ({
      environment,
      limits: {
        requestsPerMinute: document.gateway?.limits?.requestsPerMinute ?? null,
        tokensPerMinute: document.gateway?.limits?.tokensPerMinute ?? null
      }
    }))
  }
}

/**
 * The team's tenant files, a failed read of `ai-platform-tenants` refused as
 * `502 upstream-unavailable` - distinct from a team with no file, which reads
 * as an empty list.
 * @param {import(
 *   '../adapters/tenant-orchestrator-registry.js'
 * ).TenantOrchestratorRegistry} registry
 * @param {string} slug
 * @param {string[]} [excluding] - environments not to read
 * @returns {Promise<Array<{environment: string, document: object}>>}
 */
async function readTeamFiles (registry, slug, excluding = []) {
  try {
    return await readTeamEnvironments(registry, slug, excluding)
  } catch {
    throw boomWithCode(
      Boom.badGateway,
      "Failed to read the team's environments",
      'upstream-unavailable'
    )
  }
}

/**
 * A member's display name and email come from their `users` record - joined
 * in here rather than stored redundantly on `teamMembers`, so a later change
 * in `users` is always reflected without a backfill. Both are for display
 * only; neither is ever a lookup key.
 * @param {import('mongodb').Db} db
 * @param {object[]} members
 */
async function withMemberDisplayNames (db, members) {
  const userIds = members
    .filter((member) => member.userId && ObjectId.isValid(member.userId))
    .map((member) => new ObjectId(member.userId))

  if (userIds.length === 0) {
    return members.map((member) => ({
      ...member,
      displayName: null,
      email: null
    }))
  }

  const users = await db
    .collection('users')
    .find({ _id: { $in: userIds } })
    .toArray()

  const userById = new Map(users.map((user) => [user._id.toString(), user]))

  return members.map((member) => {
    const user = member.userId ? userById.get(member.userId) : null

    return {
      ...member,
      displayName: user?.displayName ?? null,
      email: user?.email ?? null
    }
  })
}

/**
 * A member of this team an admin may act on: an active one. Anyone else is
 * `404 member-not-found`.
 * @param {import('mongodb').Db} db
 * @param {{teamId: string, memberId: string}} params
 */
async function findManageableMember (db, { teamId, memberId }) {
  if (!ObjectId.isValid(memberId)) {
    throw memberNotFound()
  }

  const member = await db
    .collection('teamMembers')
    .findOne({ _id: new ObjectId(memberId), teamId, status: 'active' })

  if (!member) {
    throw memberNotFound()
  }

  return member
}

function memberNotFound () {
  return boomWithCode(
    Boom.notFound,
    'This person is not a member of the team',
    'member-not-found'
  )
}

/**
 * A team always keeps an admin (design F), so the last one can be neither
 * removed nor demoted. Promote someone else first, as two separate changes.
 * @param {import('mongodb').Db} db
 * @param {string} teamId
 */
async function refuseIfLastAdmin (db, teamId) {
  const activeAdminCount = await db
    .collection('teamMembers')
    .countDocuments({ teamId, role: 'admin', status: 'active' })

  if (activeAdminCount <= 1) {
    throw boomWithCode(
      Boom.conflict,
      'A team must keep at least one admin',
      'last-admin'
    )
  }
}

/**
 * Removes a member from a team. Only an active admin may do this, and a
 * team must always keep at least one active admin - the removal is a status
 * change (`'removed'`), not a delete, so the audit trail and idempotency
 * history survive.
 * @param {import('mongodb').Db} db
 * @param {import('mongo-locks').LockManager} locker
 * @param {{teamId: string, actor: {userId: string}, memberId: string}} params
 */
async function removeMember (db, locker, { teamId: teamRef, actor, memberId }) {
  const teamId = await requireTeamId(db, teamRef)

  const role = await requireTeamRole(db, actor, teamId, {
    role: TEAM_ADMIN,
    action: 'remove members'
  })

  await requireTeamChangeAllowed(db, {
    actor,
    role,
    teamId,
    scope: LOCK_SCOPE.team
  })

  await removeTeamMember(db, locker, {
    teamId,
    actor,
    actingRole: TEAM_ADMIN,
    memberId
  })
}

/**
 * The removal itself, once the caller's right to make it has been checked (a
 * team Admin's by {@link removeMember}, a Platform Admin's by its own route),
 * as {@link removeMember} describes it. `actingRole` is the right the removal
 * used, which its audit event records (`admin` or `platform-admin`). A member
 * who is not in the team, or is already removed, is `404 member-not-found`.
 * @param {import('mongodb').Db} db
 * @param {import('mongo-locks').LockManager} locker
 * @param {{
 *   teamId: string,
 *   actor: {userId: string},
 *   actingRole: string,
 *   memberId: string
 * }} params - `teamId` is the team's id, already resolved
 */
async function removeTeamMember (
  db,
  locker,
  { teamId, actor, actingRole, memberId }
) {
  // Counting the admins and then writing is not atomic, so two admins
  // removing or demoting each other at once could leave the team with none.
  const lock = await acquireLockWithRetry(locker, membershipLock(teamId))
  let member

  try {
    member = await findManageableMember(db, { teamId, memberId })

    if (member.role === 'admin') {
      await refuseIfLastAdmin(db, teamId)
    }

    await db.collection('teamMembers').updateOne(
      { _id: member._id },
      {
        $set: {
          status: 'removed',
          removedAt: new Date().toISOString(),
          removedBy: actor.userId
        }
      }
    )
  } finally {
    await lock.free()
  }

  const removed = ObjectId.isValid(member.userId)
    ? await db
      .collection('users')
      .findOne(
        { _id: new ObjectId(member.userId) },
        { projection: { oid: 1 } }
      )
    : null

  await recordAuditEvent(db, {
    actor,
    role: actingRole,
    action: 'team.removeMember',
    resource: 'team',
    resourceId: teamId,
    teamId,
    outcome: 'success',
    ...(removed?.oid && { subjectOid: removed.oid })
  })
}

/**
 * Changes a member's role. Only an active admin may do this, and the team's
 * last admin can no more be demoted than removed, including by themselves:
 * promote someone else first.
 * @param {import('mongodb').Db} db
 * @param {import('mongo-locks').LockManager} locker
 * @param {{
 *   teamId: string,
 *   actor: {userId: string},
 *   memberId: string,
 *   role: 'admin'|'user'
 * }} params
 */
async function setMemberRole (
  db,
  locker,
  { teamId: teamRef, actor, memberId, role }
) {
  const teamId = await requireTeamId(db, teamRef)

  const held = await requireTeamRole(db, actor, teamId, {
    role: TEAM_ADMIN,
    action: "change a member's role"
  })

  await requireTeamChangeAllowed(db, {
    actor,
    role: held,
    teamId,
    scope: LOCK_SCOPE.team
  })

  const lock = await acquireLockWithRetry(locker, membershipLock(teamId))
  let updated

  try {
    const member = await findManageableMember(db, { teamId, memberId })

    if (member.role === role) {
      return { member }
    }

    if (member.role === 'admin') {
      await refuseIfLastAdmin(db, teamId)
    }

    updated = await db
      .collection('teamMembers')
      .findOneAndUpdate(
        { _id: member._id },
        { $set: { role, roleChangedAt: new Date().toISOString() } },
        { returnDocument: 'after' }
      )
  } finally {
    await lock.free()
  }

  await recordAuditEvent(db, {
    actor,
    role: TEAM_ADMIN,
    action: 'team.setMemberRole',
    resource: 'team',
    resourceId: teamId,
    teamId,
    outcome: 'success',
    code: role
  })

  return { member: updated }
}

export {
  resolveTeamId,
  requireTeamId,
  normaliseName,
  createTeam,
  listTeamsForUser,
  updateTeam,
  findTeamById,
  readTeamFiles,
  withMemberDisplayNames,
  removeMember,
  removeTeamMember,
  setMemberRole
}
