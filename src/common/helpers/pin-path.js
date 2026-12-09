const PIN_PATH = /^environments\/([^/]+)\/platform\.json$/

/**
 * The path of an environment's platform pin in the deployments repository.
 * @param {string} environment
 * @returns {string}
 */
export function pinPathOf (environment) {
  return `environments/${environment}/platform.json`
}

/**
 * The environment a platform pin path belongs to, or null when the path is
 * not one (a team's file, for instance).
 * @param {string|null|undefined} path
 * @returns {string|null}
 */
export function environmentOfPinPath (path) {
  return PIN_PATH.exec(path ?? '')?.[1] ?? null
}

/**
 * Whether a path is an environment's platform pin.
 * @param {string|null|undefined} path
 * @returns {boolean}
 */
export function isPinPath (path) {
  return environmentOfPinPath(path) !== null
}
