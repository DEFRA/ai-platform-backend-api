/**
 * The `platform` section of the convict schema: where a Platform Admin's
 * platform deployments (B24 P7) read the published releases. It lives apart
 * from `config.js` to keep that file short.
 */
const platformConfigSchema = {
  releasesRepo: {
    doc:
      'owner/repo whose published GitHub Releases are the releases a ' +
      'Platform Admin may deploy, read with the read-only App client',
    format: String,
    default: 'DEFRA/ai-platform-infra',
    env: 'PLATFORM_RELEASES_REPO'
  },
  environmentsRepo: {
    doc:
      'owner/repo whose registry.json says which environment each ' +
      'environment promotes from (promotesFrom) and whose published ' +
      'GitHub Releases are the settings a Platform Admin may deploy, read ' +
      'with the read-only App client',
    format: String,
    default: 'DEFRA/ai-platform-environments',
    env: 'PLATFORM_ENVIRONMENTS_REPO'
  },
  releasesCacheMs: {
    doc:
      'How long in ms each published release list (infra releases, ' +
      'environments settings releases) is kept, so the deployment pages ' +
      'and a deployment do not list GitHub releases and tags again each ' +
      'time. 0 turns the cache off. A release pin schema and a commit ' +
      'found on main never change, so they are kept until restart',
    format: 'nat',
    default: 30000,
    env: 'PLATFORM_RELEASES_CACHE_MS'
  },
  environmentCacheMs: {
    doc:
      'How long in ms the environment registry and each environment pin ' +
      'on main are kept for the deployment pages. A deployment always ' +
      'reads the pin again. 0 turns the cache off',
    format: 'nat',
    default: 5000,
    env: 'PLATFORM_ENVIRONMENT_CACHE_MS'
  },
  runningCacheMs: {
    doc:
      'How long in ms what each environment runs (its latest applied pin ' +
      'and platform apply run report, read from GitHub) is kept, so one ' +
      'page load reads it once. 0 turns the cache off',
    format: 'nat',
    default: 10000,
    env: 'PLATFORM_RUNNING_CACHE_MS'
  }
}

export { platformConfigSchema }
