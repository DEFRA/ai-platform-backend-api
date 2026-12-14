import { pinPathOf } from '../common/helpers/pin-path.js'
import { createTtlCache } from '../common/helpers/ttl-cache.js'

/**
 * The reads behind an environment, each kept for a short while and shared by
 * the requests that ask for it at once: one page load asks for the releases
 * and the settings together, and a deployment asks again, so each would read
 * the registry, the pin and what runs for itself. A read that fails is never
 * kept. A read answered from here is reported as `github.registry.read`,
 * `github.pin.read` or `github.running.read` with `event.reason`
 * `cache_hit` or `cache_shared`; the calls a miss makes are marked
 * `cache_miss`.
 * @param {object} deps
 * @param {import('../adapters/team-file-reader.js').TeamFileReader}
 *   deps.teamFileReader
 * @param {import('../adapters/environment-registry.js').EnvironmentRegistry}
 *   deps.environmentRegistry
 * @param {(runDeps: object, environment: string) => Promise<object|null>}
 *   deps.findRunning
 * @param {object} deps.runDeps - what `findRunning` reads with
 * @param {number} deps.environmentCacheMs - how long the registry and a pin
 *   are kept; 0 keeps nothing
 * @param {number} deps.runningCacheMs - how long what an environment runs is
 *   kept; 0 keeps nothing
 * @param {() => number} [deps.now]
 * @returns {{
 *   registry: () => Promise<Array<{name: string, promotesFrom: string|null}>>,
 *   pin: (name: string, options?: {fresh?: boolean}) =>
 *     Promise<{document: object|null, sha: string|null}>,
 *   running: (name: string) => Promise<object|null>
 * }}
 */
export function createPlatformReads ({
  teamFileReader,
  environmentRegistry,
  findRunning,
  runDeps,
  environmentCacheMs,
  runningCacheMs,
  now
}) {
  const registries = createTtlCache({
    ttlMs: environmentCacheMs,
    maxEntries: 1,
    now,
    observed: { system: 'github', operation: 'registry.read' }
  })
  const pins = createTtlCache({
    ttlMs: environmentCacheMs,
    now,
    observed: { system: 'github', operation: 'pin.read' }
  })
  const runs = createTtlCache({
    ttlMs: runningCacheMs,
    now,
    observed: { system: 'github', operation: 'running.read' }
  })

  return {
    registry: () =>
      registries.get('registry', () => environmentRegistry.getEnvironments()),

    // `fresh` reads the pin again whatever is kept: its blob SHA is the base
    // of the next write, so a deployment never builds on a pin that is old.
    pin (name, { fresh = false } = {}) {
      if (fresh) {
        pins.invalidate(name)
      }

      return pins.get(name, () =>
        teamFileReader.getCurrentDocument({ path: pinPathOf(name) })
      )
    },

    running: (name) => runs.get(name, () => findRunning(runDeps, name))
  }
}
