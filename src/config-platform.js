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
  }
}

export { platformConfigSchema }
