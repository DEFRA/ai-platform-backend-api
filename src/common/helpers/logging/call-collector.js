import { getTraceId } from '@defra/hapi-tracing'
import { AsyncLocalStorage } from 'node:async_hooks'

const NS_PER_MS = 1_000_000
const STAGE = 'stage'
const CACHE_ORDER = ['miss', 'hit', 'shared']

const storage = new AsyncLocalStorage()

const roundMs = (ms) => Math.round(ms)

function plural (count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function systemOf (action) {
  return action.split('.')[0]
}

function newSystem () {
  return { calls: 0, durationMs: 0, cache: { miss: 0, hit: 0, shared: 0 } }
}

function describeSystem (name, system) {
  const cache = CACHE_ORDER.filter((status) => system.cache[status] > 0)
    .map((status) => `${system.cache[status]} ${status}`)
    .join(', ')

  return (
    `${name} ${plural(system.calls, 'call')} ${roundMs(system.durationMs)} ms` +
    (cache ? ` (${cache})` : '')
  )
}

function describeStages (stages) {
  const parts = [...stages].map(
    ([name, durationMs]) => `${name} ${roundMs(durationMs)} ms`
  )

  return parts.length > 0 ? [`stages: ${parts.join(', ')}`] : []
}

/**
 * What one scope (a request, a queued command, a sweep) has seen of the calls
 * timed by `observe`: a count and a total per system, so a request with
 * thousands of calls costs no more to keep than one with two. Systems and
 * stages are kept apart so time inside a stage is never counted twice.
 * @param {{logger?: object}} [scope] the logger lines for the scope use
 */
function createCollector ({ logger } = {}) {
  const systems = new Map()
  const stages = new Map()
  let calls = 0
  let failed = false
  let traceId

  function record ({ action, durationMs, outcome, cache }) {
    calls += 1
    // Taken while a call runs, in the request's own scope: the summary is
    // written after the request, where the trace id is no longer in scope.
    traceId ??= getTraceId() ?? undefined
    failed ||= outcome === 'failure'

    if (systemOf(action) === STAGE) {
      const stage = action.slice(STAGE.length + 1)

      stages.set(stage, (stages.get(stage) ?? 0) + durationMs)
      return
    }

    const name = systemOf(action)
    const system = systems.get(name) ?? newSystem()

    system.calls += 1
    system.durationMs += durationMs

    if (cache) {
      system.cache[cache] += 1
    }

    systems.set(name, system)
  }

  // The summary line's outcome and message, or null when nothing was timed.
  function summary () {
    if (calls === 0) {
      return null
    }

    const parts = [
      ...[...systems].map(([name, system]) => describeSystem(name, system)),
      ...describeStages(stages)
    ]

    return {
      outcome: failed ? 'failure' : 'success',
      traceId,
      message: `Request summary: ${parts.join('; ')}`
    }
  }

  return { logger, record, summary }
}

/**
 * Makes `collector` the one `observe` reports to while `fn` runs, however
 * deep, and to nothing else.
 * @template T
 * @param {ReturnType<typeof createCollector>} collector
 * @param {() => T} fn
 * @returns {T}
 */
function runInScope (collector, fn) {
  return storage.run(collector, fn)
}

/**
 * @returns {ReturnType<typeof createCollector>|undefined} the collector of the
 *   scope this call belongs to, if any
 */
function currentCollector () {
  return storage.getStore()
}

/**
 * Writes the scope's one `info` summary line: each system's calls and time,
 * then the stages, with the whole scope's time in `event.duration`. A scope
 * with no calls writes nothing. A logger that throws is ignored: the work the
 * scope timed is already done.
 * @param {ReturnType<typeof createCollector>} collector
 * @param {{durationMs: number, logger?: object}} scope
 */
function writeSummary (collector, { durationMs, logger = collector.logger }) {
  try {
    const summary = collector.summary()

    if (summary) {
      logger.info(
        {
          event: {
            action: 'request.summary',
            duration: Math.round(durationMs * NS_PER_MS),
            outcome: summary.outcome
          },
          ...(summary.traceId && { trace: { id: summary.traceId } })
        },
        summary.message
      )
    }
  } catch {
    // Telemetry never breaks what it measures.
  }
}

export { createCollector, currentCollector, runInScope, writeSummary }
