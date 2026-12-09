/**
 * Where an application runs.
 */
const FEDERATION_HOSTS = Object.freeze({ CDP: 'cdp', AZURE: 'azure' })

/**
 * The statuses an application shows.
 */
const FEDERATION_STATUS = Object.freeze({
  SETTING_UP: 'setting-up',
  READY: 'ready',
  REMOVING: 'removing',
  FAILED: 'failed',
  REMOVED: 'removed'
})

/**
 * The most applications one team's registration holds in an environment
 * (`team.schema.json`: `oauth.federations` has at most 20).
 */
const MAX_FEDERATIONS = 20

export {
  FEDERATION_HOSTS,
  FEDERATION_STATUS,
  MAX_FEDERATIONS
}
