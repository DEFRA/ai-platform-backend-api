import { DRAIN_TIMEOUT_MS, drain } from '../common/helpers/drain.js'
import { createPlatformService } from '../services/platform-service.js'
import { gitopsSettings } from './gitops-settings.js'
import { createOperationsRuntime } from './operations-runtime.js'

/**
 * The interval sweeps of the server: each never overlaps itself, a failed one
 * is logged and tried again at the next interval, and the ones running are
 * kept so shutdown can wait for them.
 * @param {import('pino').Logger} [logger]
 */
function createSweeps (logger) {
  const timers = []
  const inFlight = new Set()

  function every (name, intervalMs, task) {
    let running = false
    const timer = setInterval(() => {
      if (running) {
        return
      }

      running = true

      const sweep = (async () => {
        try {
          await task()
        } catch (error) {
          logger?.error({ message: error.message }, `The ${name} failed`)
        } finally {
          running = false
          inFlight.delete(sweep)
        }
      })()

      inFlight.add(sweep)
    }, intervalMs)

    // Never holds the process open; the server stops it with the rest.
    timer.unref()
    timers.push(timer)
  }

  function stopTimers () {
    for (const timer of timers.splice(0)) {
      clearInterval(timer)
    }
  }

  return { every, stopTimers, inFlight }
}

/**
 * The operations runtime as the server runs it: the wired modules over the
 * orchestrator's transport (the mock worker, or SQS), with the outbox relay
 * sweep, the deadline sweeper and, with SQS, the events consumer started and
 * stopped together. A sweep never overlaps itself, and a failed one is logged
 * and tried again at the next interval. It also builds the platform service
 * (B24 P7a) over the registry's release source, environment registry and
 * team file reader and the transport's run reader, and gives the operations
 * service the same release source for the pin's release floor.
 * @param {object} deps
 * @param {import('mongodb').Db} deps.db
 * @param {import('mongo-locks').LockManager} deps.locker
 * @param {import('pino').Logger} [deps.logger]
 * @param {import(
 *   '../adapters/tenant-orchestrator-registry.js'
 * ).TenantOrchestratorRegistry} deps.registry - its `releaseSource`,
 *   `settingsSource` and `environmentRegistry` feed the platform service
 * @param {import(
 *   '../adapters/tenant-resource-verifier.js'
 * ).TenantResourceVerifier} deps.verifier
 * @param {Function} deps.buildDocument
 * @param {Function} deps.grantCredentials
 * @param {ReturnType<typeof gitopsSettings>} [deps.settings]
 * @param {number} [deps.drainTimeoutMs] - how long `stop` waits for a running
 *   sweep
 */
function createServerOperations ({
  db,
  locker,
  logger,
  registry,
  verifier,
  buildDocument,
  grantCredentials,
  settings = gitopsSettings(),
  drainTimeoutMs = DRAIN_TIMEOUT_MS
}) {
  const transport = registry.createTransport({
    db,
    logger,
    handle: (event) => runtime.handler.handle(event)
  })
  const runtime = createOperationsRuntime({
    db,
    locker,
    logger,
    settings,
    publisher: transport.publisher,
    reader: registry.reader,
    runReader: transport.runReader,
    releaseSource: registry.releaseSource,
    mockOutcomeOf: registry.mockOutcomeOf,
    verifier,
    buildDocument,
    grantCredentials
  })
  const platform = createPlatformService({
    db,
    teamFileReader: registry.reader,
    releaseSource: registry.releaseSource,
    settingsSource: registry.settingsSource,
    environmentRegistry: registry.environmentRegistry,
    runReader: transport.runReader,
    settings,
    logger
  })

  const sweeps = createSweeps(logger)

  return {
    ...runtime,
    platform,
    transport,

    /**
     * Starts the sweeps and, with SQS, the events consumer.
     */
    start () {
      sweeps.every('outbox sweep', settings.outboxSweepMs, () =>
        runtime.relay.sweep()
      )
      sweeps.every('deadline sweep', settings.sweepIntervalMs, () =>
        runtime.sweeper.sweep()
      )
      transport.start()
    },

    /**
     * Stops the sweeps and the transport, so the server can end gracefully.
     * A sweep already running is given `drainTimeoutMs` to finish, so the
     * database is not closed under it; a stuck one never holds shutdown past
     * that.
     */
    async stop () {
      sweeps.stopTimers()

      await drain(sweeps.inFlight, drainTimeoutMs)
      await transport.stop()
    }
  }
}

export { createServerOperations }
