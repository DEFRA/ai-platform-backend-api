import { ObjectId } from 'mongodb'

import {
  tenantOrchestratorRegistry
} from '../adapters/tenant-orchestrator-registry.js'
import { boomWithCode, Boom } from '../common/helpers/boom-with-code.js'
import { config } from '../config.js'
import {
  isModelItem,
  requestedLimitsOf
} from '../operations/operation-items.js'
import { isTeamEligible, teamSkuOf } from './catalogue-service.js'
import { findModelBySlug } from './models-service.js'
import { limitBoundsFor, withinBounds } from './team-limit-bounds.js'
import { oauthBlockOf } from './team-oauth-block.js'

// WS6: builds the whole team file the submit workflow writes
// (`ai-platform-infra/schemas/team.schema.json`). The file holds no resource
// names - the naming module derives them from the team slug and the
// catalogue slug - and is written whole every time, so it is built from what
// `main` holds now rather than from the portal's own record.

const SERVICE_CODE_PATTERN = /^[A-Z0-9]{3}$/
const SCHEMA_VERSION = 1

/**
 * The team's file path in `ai-platform-tenants`.
 * @param {string} environment
 * @param {string} slug
 */
function teamFilePath (environment, slug) {
  return `environments/${environment}/${slug}.json`
}

function teamFields (team) {
  const serviceCode = team.serviceCode?.trim().toUpperCase()

  if (!SERVICE_CODE_PATTERN.test(serviceCode ?? '')) {
    throw boomWithCode(
      Boom.conflict,
      'The team needs a three-character service code before its models ' +
        'can be provisioned',
      'service-code-required'
    )
  }

  return { slug: team.slug, serviceCode }
}

// The team tier's SKU and starting capacity for one catalogue model. A model
// a team cannot have (the catalogue service's one rule: eligible, a non-Global
// team SKU in UK or EU regions, listed for this environment) is refused as the
// request is.
function deploymentOf (model, environment) {
  if (!isTeamEligible(model, environment)) {
    throw boomWithCode(
      Boom.badRequest,
      'Model is not eligible for this environment',
      'model-not-eligible'
    )
  }

  const sku = teamSkuOf(model)
  const policy = model.capacityPolicy ?? {}

  return {
    slug: model.slug,
    sku: sku.name,
    capacity:
      policy.environments?.[environment]?.default ??
      policy.default ??
      sku.capacity ??
      1,
    status: 'active'
  }
}

function limitsOf (model) {
  return {
    tokensPerMinute: config.get('teamDeployment.defaultTokensPerMinute'),
    requestsPerMinute:
      model.limitsDefault?.requestsPerMinute ??
      config.get('teamDeployment.defaultRequestsPerMinute')
  }
}

// What an `add` or a `remove` changes in the file: the deployments list and
// the grants, nothing else. An add is idempotent for a slug already held.
function withModelAdded ({ held, granted }, deployment) {
  return {
    deployments: held.some((entry) => entry.slug === deployment.slug)
      ? held
      : [...held, deployment],
    allowedDeployments: [...new Set([...granted, deployment.slug])]
  }
}

function withModelRemoved ({ held, granted }, modelSlug) {
  return {
    deployments: held.filter((entry) => entry.slug !== modelSlug),
    allowedDeployments: granted.filter((slug) => slug !== modelSlug)
  }
}

// The file's models after each model change in turn: an add is idempotent for
// a slug already held, and a remove for one it does not hold. Other kinds of
// change leave the models alone.
async function withItemsApplied (db, models, items, environment) {
  const modelItems = items.filter(isModelItem)
  const added = await Promise.all(
    modelItems.map(({ modelSlug, change }) =>
      change === 'remove' ? null : findModelBySlug(db, modelSlug)
    )
  )
  let next = models

  modelItems.forEach(({ modelSlug, change }, index) => {
    next =
      change === 'remove'
        ? withModelRemoved(
          { held: next.deployments, granted: next.allowedDeployments },
          modelSlug
        )
        : withModelAdded(
          { held: next.deployments, granted: next.allowedDeployments },
          deploymentOf(added[index], environment)
        )
  })

  return next
}

// The fields a new file keeps from the one on `main`, when there is one.
function carriedOver (current) {
  return {
    ...(current?.$schema ? { $schema: current.$schema } : {}),
    ...(current?.promotedFrom ? { promotedFrom: current.promotedFrom } : {})
  }
}

// The file's lifecycle: a change to its models makes it active (a file with a
// scheduled removal is wanted again), but a change that touches no model (the
// limits, an application) leaves it as it is, including its `removeAfter`, so
// it never cancels a scheduled removal.
function lifecycleOf (current, items) {
  const touchesModels = items.some(isModelItem)

  if (touchesModels || !current?.status) {
    return { status: 'active' }
  }

  return {
    status: current.status,
    ...(current.removeAfter ? { removeAfter: current.removeAfter } : {})
  }
}

// Limits asked for must sit within the bounds of the models the file will
// hold once this operation's own model changes apply: a limits change that
// waited behind a removal was checked against the models of its day. One that
// no longer fits can never be submitted as it stands, so it is refused and
// the queue moves on.
async function requireLimitsWithin (
  db,
  { environment, deployments, requestedLimits }
) {
  if (!requestedLimits) {
    return
  }

  const bounds = await limitBoundsFor(db, {
    environment,
    document: { deployments }
  })

  if (!bounds || !withinBounds(bounds, requestedLimits)) {
    throw boomWithCode(
      Boom.badRequest,
      'The limits are outside the bounds the catalogue allows for the ' +
        'models the team will hold',
      'limits-out-of-bounds',
      { limitBounds: bounds }
    )
  }
}

async function findTeam (db, teamId) {
  if (!ObjectId.isValid(teamId)) {
    return null
  }

  return db.collection('teams').findOne({ _id: new ObjectId(teamId) })
}

/**
 * Where a team's file is: its repository, team slug and path, as the
 * operation carries them (the file is `environments/{env}/{slug}.json` in
 * `ai-platform-tenants`). A team with no slug cannot have a file built yet.
 * @param {import('mongodb').Db} db
 * @param {{teamId: string, environment: string}} params
 * @returns {Promise<{repository: string, team: string, path: string}>}
 */
async function resolveTeamTarget (db, { teamId, environment }) {
  const team = await findTeam(db, teamId)

  if (!team?.slug) {
    throw boomWithCode(
      Boom.notImplemented,
      'The desired-state document for this team cannot be built yet',
      'desired-state-unavailable'
    )
  }

  return {
    repository: config.get('gitops.tenantsRepo'),
    team: team.slug,
    path: teamFilePath(environment, team.slug)
  }
}

/**
 * The team's tenant file in each environment this instance deploys to
 * (`TEAM_ENVIRONMENTS`, in order) that has one on `main`. Environments the
 * team has no file in are left out.
 * @param {import(
 *   '../adapters/tenant-orchestrator-registry.js'
 * ).TenantOrchestratorRegistry} registry
 * @param {string} slug - the team's slug
 * @param {string[]} [excluding] - environments not to read
 * @returns {Promise<Array<{environment: string, document: object}>>}
 */
async function readTeamEnvironments (registry, slug, excluding = []) {
  const environments = config
    .get('teamDeployment.environments')
    .filter((environment) => !excluding.includes(environment))
  const files = await Promise.all(
    environments.map(async (environment) => {
      const { document } = await registry.reader.getCurrentDocument({
        path: teamFilePath(environment, slug)
      })

      return { environment, document }
    })
  )

  return files.filter(({ document }) => document)
}

// A team's first environment sets the limits a later one starts with, so a
// team does not meet new limits it never agreed to when it moves on.
async function inheritedLimits (registry, slug, environment) {
  const files = await readTeamEnvironments(registry, slug, [environment])

  const first = files.find(({ document }) => document.gateway?.limits)

  return first?.document.gateway.limits
}

// The file's own limits when it has them (never overwritten by a later
// request, and kept by a removal even when the catalogue has moved on), else
// the team's first environment's, else the defaults.
async function limitsFor ({ current, registry, team, environment, model }) {
  return (
    current?.gateway?.limits ??
    (await inheritedLimits(registry, team.slug, environment)) ??
    limitsOf(model ?? {})
  )
}

/**
 * Creates the builder the operations submit with. Returns the whole next
 * revision of the team's file and the revision it was built from, which
 * `submit` compares with `main` and refuses as `stale-revision` if another
 * change has landed meanwhile. `items` are the operation's changes: a model
 * change is `{modelSlug, change}` with `change` `add` or `remove` (an item
 * with no `kind` is one), a limits change `{kind: 'limits', change: 'set',
 * limits}`. A removal is the file without the model's deployment and grant,
 * which the next apply destroys (design C #deletion); it never touches the
 * team's other models, limits or OAuth block, and needs no eligible model,
 * so a deprecated or retired model can still be removed. A limits change
 * sets `gateway.limits` and nothing else. `updatedBy` is left out: the
 * caller sets it to the requester's principal, which the workflow requires
 * to equal `requested_by`.
 * @param {{
 *   registry?: import(
 *     '../adapters/tenant-orchestrator-registry.js'
 *   ).TenantOrchestratorRegistry
 * }} [deps]
 */
function createTeamDesiredStateBuilder ({
  registry = tenantOrchestratorRegistry
} = {}) {
  return async function buildTeamDesiredState (
    db,
    { teamId, environment, items, operationId }
  ) {
    const team = await findTeam(db, teamId)

    if (!team?.slug) {
      return null
    }

    const path = teamFilePath(environment, team.slug)
    const { document: current } = await registry.reader.getCurrentDocument({
      path
    })
    const expectedRevision = current?.revision ?? 0
    const { deployments, allowedDeployments } = await withItemsApplied(
      db,
      {
        deployments: current?.deployments ?? [],
        allowedDeployments: current?.gateway?.allowedDeployments ?? []
      },
      items,
      environment
    )
    const firstAdd = items
      .filter(isModelItem)
      .find(({ change }) => change !== 'remove')
    const model = firstAdd
      ? await findModelBySlug(db, firstAdd.modelSlug)
      : null
    const requestedLimits = requestedLimitsOf(items)

    await requireLimitsWithin(db, { environment, deployments, requestedLimits })

    const document = {
      ...carriedOver(current),
      schemaVersion: SCHEMA_VERSION,
      revision: expectedRevision + 1,
      environment,
      ...lifecycleOf(current, items),
      team: teamFields(team),
      deployments,
      gateway: {
        credentialType: 'oauth',
        allowedDeployments,
        // A team's agreed limits are never overwritten by a later request
        // that does not ask for them; a removal keeps them even when the
        // catalogue has moved on. A team's first request in an environment
        // copies its first environment's. A limits change sets them, and
        // nothing else in the file.
        limits: requestedLimits
          ? { ...current?.gateway?.limits, ...requestedLimits }
          : await limitsFor({ current, registry, team, environment, model })
      },
      oauth: oauthBlockOf(current, items, environment),
      operationId,
      updatedAt: new Date().toISOString()
    }

    return { document, expectedRevision }
  }
}

/**
 * The builder new team deployments are submitted with.
 */
const teamDesiredStateBuilder = createTeamDesiredStateBuilder()

export {
  teamFilePath,
  resolveTeamTarget,
  readTeamEnvironments,
  createTeamDesiredStateBuilder,
  teamDesiredStateBuilder
}
