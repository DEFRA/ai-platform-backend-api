/**
 * Port for the environment registry (`registry.json` in
 * `ai-platform-environments`): the facts about an environment the portal
 * needs beyond its pin. Today that is `promotesFrom`, the environment whose
 * applied releases an environment is expected to follow.
 *
 * @typedef {object} EnvironmentEntry
 * @property {string} name
 * @property {string|null} promotesFrom - the environment this one promotes
 *   from, or null when it has none
 *
 * @typedef {object} EnvironmentRegistry
 * @property {() => Promise<EnvironmentEntry[]>} getEnvironments - every entry
 *   of the registry on `main`; throws `502 upstream-unavailable` when it cannot
 *   be read
 */

export {}
