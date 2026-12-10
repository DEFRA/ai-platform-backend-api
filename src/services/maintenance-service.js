import {
  credentialIssuerRegistry
} from '../adapters/credential-issuer-registry.js'
import { credentialVault } from '../adapters/credential-vault-registry.js'
import { AZURE_APIM } from '../adapters/gateway-keys.js'
import { systemActor } from '../common/helpers/auth/system-actor.js'
import { requireLock, acquireLock } from '../common/helpers/mongo-lock.js'
import {
  forEachSequentially,
  mapSequentially
} from '../common/helpers/sequential.js'
import { config } from '../config.js'
import { recordAuditEvent } from './audit-service.js'
import { ADMIN_ADDED } from './credential-common.js'
import {
  writeSecretToVault,
  externalGatewaySubscriptionIdOf,
  environmentOf,
  credentialLockName
} from './credential-service.js'

const PENDING_RECONCILE_AFTER_MS = 10 * 60 * 1000

/**
 * Expires past-due active credentials and suspends their APIM subscriptions.
 * @param {import('mongodb').Db} db
 * @param {import('mongo-locks').LockManager} locker
 * @param {import(
 *   '../adapters/credential-issuer-registry.js'
 * ).CredentialIssuerRegistry} [registry]
 * @param {import('pino').Logger} [logger]
 * @param {import(
 *   '../adapters/credential-issuer-registry.js'
 * ).CredentialIssuerRegistry} [registry]
 */
async function expireCredentials (
  db,
  locker,
  logger,
  registry = credentialIssuerRegistry
) {
  const now = new Date().toISOString()
  const dueCredentials = await db
    .collection('credentials')
    .find({ status: 'active', expiresAt: { $lt: now } })
    .toArray()

  const counts = { expired: 0, suspended: 0 }

  await forEachSequentially(dueCredentials, (credential) =>
    expireCredential({ db, locker, registry, logger, counts }, credential)
  )

  return counts
}

/**
 * Expires one credential under its lock, adding to `counts`. A failure is
 * logged, never thrown: one credential's issuer failure must not abort the
 * rest of the batch.
 */
async function expireCredential (
  { db, locker, registry, logger, counts },
  credential
) {
  const lock = await requireLock(locker, credentialLockName(credential._id))

  try {
    // Suspend in APIM before marking expired in Mongo - if suspend fails,
    // status stays 'active' so the next sweep retries it, rather than
    // getting stuck 'expired' here while still active upstream forever.
    const { issuer } = registry.forCredential(credential)
    await issuer.suspend({
      externalId: externalGatewaySubscriptionIdOf(credential),
      environment: environmentOf(credential)
    })
    counts.suspended += 1

    await db
      .collection('credentials')
      .updateOne({ _id: credential._id }, { $set: { status: 'expired' } })
    counts.expired += 1

    await recordAuditEvent(db, {
      actor: systemActor,
      action: 'credential.expire',
      resource: 'credential',
      resourceId: credential._id.toString(),
      outcome: 'success'
    })
  } catch (error) {
    logger?.error(
      error,
      `Failed to expire credential ${credential._id}, will retry next sweep`
    )
  } finally {
    await lock.free()
  }
}

/**
 * Reports any API Management subscription in the research environment that
 * is not a `research-*` key scoped to the research API. The portal's role
 * can write a subscription for any API, so a stray one means something other
 * than this backend created it. Logged, never revoked: an engineer decides.
 * A failed check is logged and counts as none found, so it never blocks the
 * rest of the sweep.
 * @param {import('pino').Logger} [logger]
 * @param {import(
 *   '../adapters/credential-issuer-registry.js'
 * ).CredentialIssuerRegistry} [registry]
 * @returns {Promise<number>} how many stray subscriptions were found
 */
async function flagStraySubscriptions (
  logger,
  registry = credentialIssuerRegistry
) {
  if (registry.isMockedFor('research')) {
    return 0
  }

  const environment = config.get('research.environment')

  try {
    const { issuer } = registry.forCredential({ issuerKey: AZURE_APIM })
    const strays = await issuer.findStraySubscriptions({ environment })

    strays.forEach((stray) => {
      logger?.warn(
        { environment, subscription: stray.name, reasons: stray.reasons },
        'API Management subscription is not a research key on the research API'
      )
    })

    return strays.length
  } catch (error) {
    logger?.error(
      error,
      'Failed to check for stray API Management subscriptions'
    )
    return 0
  }
}

/**
 * Resolves `pending` credentials stuck for more than 10 minutes (e.g. a crash
 * mid-issue) to `failed`, since the mock/real issuer call is otherwise
 * synchronous, and retries any credential flagged `vaultState: 'unwritten'`
 * (the issuer call succeeded but the Key Vault write failed at issue/rotate
 * time) by re-issuing - this works because `listSecrets` is repeatable:
 * re-calling `issuer.issue()` with the same params reaches the same
 * already-created subscription and reads back the same key, rather than
 * minting a new one, so no secret has to be parked anywhere in the meantime.
 * @param {import('mongodb').Db} db
 * @param {import('mongo-locks').LockManager} locker - a credential being
 *   issued, rotated or revoked holds `credential:{id}`, and is left to its next
 *   run
 * @param {import(
 *   '../adapters/credential-issuer-registry.js'
 * ).CredentialIssuerRegistry} [registry]
 * @param {import('../adapters/credential-vault.js').CredentialVault} [vault]
 */
async function reconcilePendingCredentials (
  db,
  locker,
  registry = credentialIssuerRegistry,
  vault = credentialVault
) {
  const cutoff = new Date(Date.now() - PENDING_RECONCILE_AFTER_MS).toISOString()

  const { modifiedCount } = await db.collection('credentials').updateMany(
    { status: 'pending', createdAt: { $lt: cutoff } },
    {
      $set: { status: 'failed', failureReason: 'reconciliation-timeout' }
    }
  )

  const vaultReconciled = await reconcileUnwrittenVaultSecrets(
    db,
    locker,
    registry,
    vault
  )

  return { reconciled: modifiedCount, vaultReconciled }
}

const RECONCILABLE_STATUSES = ['active', 'expired']

/**
 * Retries the vault write for every active or expired credential flagged
 * `vaultState: 'unwritten'` (a revoked one is never reissued). Leaves the
 * flag in place (to retry again next run) for any
 * credential whose issuer call or vault write still fails. Each credential
 * is read again under its `credential:{id}` lock, the one issuing, rotating
 * and revoking hold, so a credential whose issuance is still running (it is
 * marked from the moment it is active until its secret is stored) is never
 * reissued over a write that is about to succeed.
 * @param {import('mongodb').Db} db
 * @param {import('mongo-locks').LockManager} locker
 * @param {import(
 *   '../adapters/credential-issuer-registry.js'
 * ).CredentialIssuerRegistry} registry
 * @param {import('../adapters/credential-vault.js').CredentialVault} vault
 */
async function reconcileUnwrittenVaultSecrets (db, locker, registry, vault) {
  const unwritten = await db
    .collection('credentials')
    .find({ vaultState: 'unwritten', status: { $in: RECONCILABLE_STATUSES } })
    .toArray()

  const outcomes = await mapSequentially(unwritten, (found) =>
    reconcileUnwrittenVaultSecret({ db, locker, registry, vault }, found)
  )

  return outcomes.filter(Boolean).length
}

/**
 * Retries one flagged credential under its lock.
 * @returns {Promise<boolean>} whether the secret was written to the vault
 */
async function reconcileUnwrittenVaultSecret (
  { db, locker, registry, vault },
  found
) {
  const lock = await acquireLock(locker, credentialLockName(found._id))

  if (!lock) {
    return false
  }

  try {
    return await reissueToVault({ db, registry, vault }, found)
  } catch {
    // issuer call failed - leave vaultState: 'unwritten', retried next run
    return false
  } finally {
    await lock.free()
  }
}

// What a secret an Admin added was issued as: its own credential, expiring
// when it does, with the name the Admin gave it. Reissued without them it
// would be made, and stored, as another credential. The first model's, and a
// research key, were made with none of them.
function issuedAsOf (credential) {
  return credential.origin === ADMIN_ADDED
    ? {
        credentialId: credential._id.toString(),
        expiresAt: credential.expiresAt,
        ...(credential.name && { displayName: credential.name })
      }
    : {}
}

async function reissueToVault ({ db, registry, vault }, found) {
  // Read again under the lock: a revocation that finished first leaves
  // the marker in place, and a revoked credential is never reissued.
  const credential = await db.collection('credentials').findOne({
    _id: found._id,
    vaultState: 'unwritten',
    status: { $in: RECONCILABLE_STATUSES }
  })

  if (!credential) {
    return false
  }

  const { issuer } = registry.forCredential(credential)
  const reissued = await issuer.issue({
    userId: credential.userId,
    modelSlug: credential.modelSlug,
    tier: credential.tier,
    teamId: credential.teamId,
    environment: environmentOf(credential),
    ...issuedAsOf(credential)
  })

  return Boolean(
    await writeSecretToVault(db, vault, credential, reissued.secret)
  )
}

export {
  expireCredentials,
  flagStraySubscriptions,
  reconcilePendingCredentials
}
