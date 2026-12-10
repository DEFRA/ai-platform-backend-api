import {
  timedPlatformRead
} from '../common/helpers/logging/timed-platform-read.js'
import { pinPathOf } from '../common/helpers/pin-path.js'
import { createTtlCache } from '../common/helpers/ttl-cache.js'

/**
 * The reads behind an environment, each kept for a short while and shared by
 * the requests that ask for it at once: one page load asks for the releases
 * and the settings together, and a deployment asks again, so each would read
 * the registry, the pin and what runs for itself. A read that fails is never
 * kept. Each read is timed under its own stage when it is made, so a read
 * answered from here logs no stage.
 * @param {object} deps
 * @param {import('../adapters/team-file-reader.js').TeamFileReader}
 *   deps.teamFileReader
 * @param {import('../adapters/environment-registry.js').EnvironmentRegistry}
 *   deps.environmentRegistry
 * @param {(runDeps: object, environment: string) => Promise<object|null>}
 *   deps.findRunning
 * @param {object} deps.runDeps - what `findRunning` reads with
 * @param {Pick<import('pino').Logger, 'info'|'warn'>} deps.logger
 * @param {number} deps.environmentCacheMs - how long the registry and a pin
 *   are kept; 0 keeps nothing
 * @param {number} deps.runningCacheMs - how long what an environment runs is
 *   kept; 0 keeps nothing
 * @param {() => number} [deps.now]
 * @returns {{
 *   registry: () => Promise<Array<{name: string, promotesFrom: string|null}>>,
 *   pin: (name: string, options?: {fresh?: boolean}) =>
 *     Promise<{document: object|null, sha: string|null}>,
 *   running: (name: string, stage?: string) => Promise<object|null>
 * }}
 */
export function createPlatformReads ({
  teamFileReader,
  environmentRegistry,
  findRunning,
  runDeps,
  logger,
  environmentCacheMs,
  runningCacheMs,
  now
}) {
  const registries = createTtlCache({
    ttlMs: environmentCacheMs,
    maxEntries: 1,
    now
  })
  const pins = createTtlCache({ ttlMs: environmentCacheMs, now })
  const runs = createTtlCache({ ttlMs: runningCacheMs, now })

  return {
    registry: () =>
      registries.get('registry', () =>
        timedPlatformRead(logger, 'environment-registry', () =>
          environmentRegistry.getEnvironments()
        )
      ),

    // `fresh` reads the pin again whatever is kept: its blob SHA is the base
    // of the next write, so a deployment never builds on a pin that is old.
    pin (name, { fresh = false } = {}) {
      if (fresh) {
        pins.invalidate(name)
      }

      return pins.get(name, () =>
        timedPlatformRead(logger, 'current-pin', () =>
          teamFileReader.getCurrentDocument({ path: pinPathOf(name) })
        )
      )
    },

    running: (name, stage = 'running-state') =>
      runs.get(name, () =>
        timedPlatformRead(logger, stage, () => findRunning(runDeps, name))
      )
  }
}
