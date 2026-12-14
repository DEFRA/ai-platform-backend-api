import {
  createCollector,
  runInScope,
  writeSummary
} from '../common/helpers/logging/call-collector.js'
import { setCallMetrics } from '../common/helpers/logging/observe.js'
import {
  telemetryLogger
} from '../common/helpers/logging/telemetry-logger.js'

const PLUGIN_STATE = 'callSummary'

// Runs a stage of Hapi's request cycle with the collector in scope. Hapi runs
// the cycle from `request._lifecycle` (and `_postCycle` after the response):
// wrapping them is how @defra/hapi-tracing keeps the trace id for the whole
// request, and an `AsyncLocalStorage.enterWith` from an extension does not
// reach the handler once another extension has awaited.
function wrapCycle (request, cycle, collector) {
  const run = request[cycle].bind(request)

  request[cycle] = () => runInScope(collector, run)
}

/**
 * One summary line per request: each system's calls and time, taken from the
 * calls `observe` times while the request runs, and the whole request's time
 * in `event.duration`. A request with no calls (a health check) writes none.
 * The contract is design G `#request-summary`. Calls made while the request
 * runs report to its own collector, so requests that overlap never share one.
 *
 * Register after `requestLogger` (it uses the server's logger, which the
 * lines are written through, without the request's URL or query) and after the
 * `metrics` plugin. `recordMetrics` sends `callDuration` and `callCount`
 * through `server.metrics`.
 */
const callSummary = {
  plugin: {
    name: 'call-summary',
    register (server, { recordMetrics = false } = {}) {
      setCallMetrics(recordMetrics ? server.metrics : undefined)

      server.ext('onRequest', (request, h) => {
        // Never `request.logger`: it carries the request's URL and query.
        const collector = createCollector({
          logger: telemetryLogger(request)
        })

        request.plugins[PLUGIN_STATE] = {
          collector,
          started: performance.now()
        }
        wrapCycle(request, '_lifecycle', collector)
        wrapCycle(request, '_postCycle', collector)

        return h.continue
      })

      server.events.on('response', (request) => {
        const scope = request.plugins[PLUGIN_STATE]

        if (scope) {
          writeSummary(scope.collector, {
            durationMs: performance.now() - scope.started
          })
        }
      })
    }
  }
}

export { callSummary }
