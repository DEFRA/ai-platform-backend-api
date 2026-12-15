import { AsyncLocalStorage } from 'node:async_hooks'

import { config } from '../../../config.js'
import { currentCollector } from './call-collector.js'
import { createLogger } from './logger.js'

const NS_PER_MS = 1_000_000
const HTTP_STATUS_MIN = 100
const HTTP_STATUS_MAX = 599
const HTTP_ERROR_MIN = 400
const NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/
const TOKEN = /^[\w.$-]{1,80}$/
const CAUSE_DEPTH = 3
const CACHE_ANSWERS = new Set(['hit', 'miss', 'shared'])
// A read answered from here never reached the other system, so it says
// nothing about that system's speed: no metrics.
const NOT_REACHED = new Set(['hit', 'shared'])
const STAGE = 'stage'
const UNKNOWN = 'unknown'
const INVALID = 'invalid'
const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
])
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET'
])

// Set while a cache loads a value it did not have, so the calls the load makes
// are marked as the reads a miss caused.
const cacheMiss = new AsyncLocalStorage()

let callMetrics

/**
 * Where `observe` records `callDuration` and `callCount` unless a call gives
 * its own `options.metrics`: the `cdp-metrics` object, or nothing (the
 * default) to record none.
 * @param {{millis: Function, counter: Function}|undefined} sink
 */
function setCallMetrics (sink) {
  callMetrics = sink
}

/**
 * Runs a cache's load so the calls it makes are logged as `cache_miss`.
 * @template T
 * @param {() => T} load
 * @returns {T}
 */
function withCacheMiss (load) {
  return cacheMiss.run('miss', load)
}

const isName = (value) => typeof value === 'string' && NAME.test(value)

// The system is the first segment of `event.action`, so it is one word with
// no dot; only the operation may hold dots.
const isSystem = (value) => isName(value) && !value.includes('.')

// A name that is not made of lowercase letters, digits, _ and . (and a system
// that holds a dot) is a bug in the caller, never a reason to stop the call:
// it is logged under a fixed name instead, and `invalid` says why. The bad
// value is never logged, as it might hold request data.
function namesOf (system, operation) {
  if (isSystem(system) && isName(operation)) {
    return { system, operation, valid: true }
  }

  return {
    system: isSystem(system) ? system : UNKNOWN,
    operation: INVALID,
    valid: false
  }
}

const isHttpStatus = (value) =>
  Number.isInteger(value) &&
  value >= HTTP_STATUS_MIN &&
  value <= HTTP_STATUS_MAX

// The other system's HTTP status: from a `Response`, or an error that carries
// one (`status`, as Octokit's do), or an AWS answer's metadata. Never the
// `statusCode` or Boom output of an error of our own, which is the answer we
// give, not theirs.
function statusOf (value) {
  const status = value?.status ?? value?.$metadata?.httpStatusCode

  return isHttpStatus(status) ? status : undefined
}

function causes (error) {
  const chain = []

  for (
    let next = error;
    next && typeof next === 'object' && chain.length < CAUSE_DEPTH;
    next = next.cause
  ) {
    chain.push(next)
  }

  return chain
}

// Why a call failed, from the error and what it wraps: a client library often
// wraps a timeout or a refused connection in an error carrying a made-up 500.
function reasonOf (error, status) {
  const chain = causes(error)
  const names = new Set(chain.map(({ name }) => name))
  const codes = chain.map(({ code }) => code)
  const timedOut =
    names.has('TimeoutError') || codes.some((c) => TIMEOUT_CODES.has(c))

  if (timedOut) {
    return 'timeout'
  }

  if (names.has('AbortError')) {
    return 'aborted'
  }

  if (codes.some((code) => NETWORK_CODES.has(code))) {
    return 'network'
  }

  return status === undefined ? 'error' : 'http_error'
}

// Only a plain token is logged: a class name and a code, never a message.
function tokenOf (value) {
  const text = typeof value === 'number' ? String(value) : value

  return typeof text === 'string' && TOKEN.test(text) ? text : undefined
}

// A DOMException's `code` is a legacy number (23 for a timeout) that says
// nothing next to its name, and a timeout is identified by a string code such
// as ETIMEDOUT, so a number is not taken for either.
function codeOf (value, { numeric }) {
  return typeof value === 'number' && !numeric ? undefined : value
}

function errorFieldsOf (error, reason) {
  if (!error || typeof error !== 'object') {
    return undefined
  }

  const options = {
    numeric: !(error instanceof DOMException) && reason !== 'timeout'
  }
  const type = tokenOf(error.name)
  const code = tokenOf(
    codeOf(error.code, options) ?? codeOf(error.cause?.code, options)
  )

  return type || code
    ? { error: { ...(type && { type }), ...(code && { code }) } }
    : undefined
}

// The status to log: none for a stage, which is not a call to another system;
// otherwise the thrown error's, or the returned answer's.
function statusOfCall ({ system, failed, error, result }) {
  if (system === STAGE) {
    return undefined
  }

  return statusOf(failed ? error : result)
}

// Whether the call worked, why not, and the status to log with it. A status
// is a success when the caller says so (`isExpectedStatus`, which a thrown
// status needs it to say) or, for a returned one, when it is below 400.
function judge (call) {
  const { failed, error, isExpectedStatus } = call
  const status = statusOfCall(call)
  if (failed) {
    if (status !== undefined && isExpectedStatus?.(status)) {
      return { outcome: 'success', status }
    }

    const reason = reasonOf(error, status)

    return {
      outcome: 'failure',
      reason,
      status: reason === 'http_error' ? status : undefined,
      error
    }
  }

  const isAnswer = isExpectedStatus ?? ((code) => code < HTTP_ERROR_MIN)

  if (status !== undefined && !isAnswer(status)) {
    return { outcome: 'failure', reason: 'http_error', status }
  }

  return { outcome: 'success', status }
}

function quietly (work) {
  try {
    work()?.catch?.(() => {})
  } catch {
    // Observing a call never changes what the call does.
  }
}

function levelFor (outcome, durationMs, slowCallMs) {
  if (outcome === 'failure') {
    return 'warn'
  }

  return durationMs >= (slowCallMs ?? config.get('log.slowCallMs'))
    ? 'info'
    : 'debug'
}

function write (target, { action, durationMs, verdict, reason, slowCallMs }) {
  const { outcome, status, error } = verdict

  target[levelFor(outcome, durationMs, slowCallMs)](
    {
      event: {
        action,
        duration: Math.round(durationMs * NS_PER_MS),
        outcome,
        ...(reason && { reason })
      },
      ...(status !== undefined && {
        http: { response: { status_code: status } }
      }),
      ...errorFieldsOf(error, reason)
    },
    `${action} ${outcome} in ${Math.round(durationMs)} ms`
  )
}

// A failure says why it failed; a success only says it was answered from a
// cache, if it was.
function reasonFor (verdict, cache) {
  if (verdict.outcome === 'failure') {
    return verdict.reason
  }

  return cache && `cache_${cache}`
}

function recordMetrics (details, options) {
  const { system, action, durationMs, verdict, call } = details
  // A stage is not a call to another system: its time holds the calls inside
  // it, which record their own, so metering it would count them twice.
  if (system === STAGE || NOT_REACHED.has(call.cache)) {
    return
  }

  const sink = options.metrics ?? callMetrics
  const dimensions = { operation: action, outcome: verdict.outcome }

  quietly(() =>
    sink?.millis('callDuration', Math.round(durationMs), dimensions)
  )
  quietly(() => sink?.counter('callCount', 1, dimensions))
}

function record (details, options, { logger, slowCallMs }) {
  const { action, durationMs, verdict, call } = details
  const cache = call.cache ?? cacheMiss.getStore()
  const collector = currentCollector()
  const reason = reasonFor(verdict, cache)

  quietly(() =>
    write(options.logger ?? collector?.logger ?? logger, {
      action,
      durationMs,
      verdict,
      reason,
      slowCallMs
    })
  )
  quietly(() =>
    collector?.record({
      action,
      durationMs,
      outcome: verdict.outcome,
      cache
    })
  )
  recordMetrics(details, options)
}

// Never throws: observing a call never changes what the call does.
function settle (answer, durationMs, options, deps) {
  try {
    const { system, operation, call } = answer
    const verdict = judge({
      ...answer,
      isExpectedStatus: options.isExpectedStatus
    })

    record(
      { system, action: `${system}.${operation}`, durationMs, verdict, call },
      options,
      deps
    )
  } catch {
    // Dropped with the line it would have written.
  }
}

// Once for the process, so a bad name in a loop is one line, not a flood.
function createInvalidNameWarning (logger) {
  let warned = false

  return function warnOnceIfInvalid ({ valid }) {
    if (valid || warned) {
      return
    }

    warned = true
    quietly(() =>
      logger.warn(
        'observe was given a system or operation that is not lowercase ' +
          'letters, digits, _ and .; the call is logged as ' +
          `${UNKNOWN}.${INVALID} or {system}.${INVALID}`
      )
    )
  }
}

/**
 * Creates `observe`, the one way a call to another system, or a named stage
 * that contains calls, is timed and logged.
 * @param {object} [deps]
 * @param {{debug: Function, info: Function, warn: Function}} [deps.logger] -
 *   the service's logger, for a call with no logger of its own and no scope
 * @param {number} [deps.slowCallMs] - a call at or over this is logged at
 *   `info`, not `debug`; `LOG_SLOW_CALL_MS` by default
 * @param {() => number} [deps.clock] - milliseconds, from any fixed start
 */
function createObserver ({
  logger = createLogger(),
  slowCallMs,
  clock = () => performance.now()
} = {}) {
  const warnOnceIfInvalid = createInvalidNameWarning(logger)

  /**
   * Times `fn`, writes one line when it ends, records its metrics and adds it
   * to the request's summary. The result, or the original error, is returned
   * exactly as `fn` gave it: a failure to log or record never reaches the
   * caller.
   * @template T
   * @param {string} system - a system named in the log contract (`github`,
   *   `arm`, `graph`, `sns`, `stage`...): one word, no dot
   * @param {string} operation - a fixed name from code, never request data;
   *   a system or operation that is not lowercase letters, digits, `_` and
   *   `.` does not stop the call: it is logged as `{system}.invalid` (or
   *   `unknown.invalid`, also for a system that holds a dot) and the process
   *   warns once
   * @param {(call: {cache?: 'hit'|'miss'|'shared'}) => T|Promise<T>} fn - the
   *   call; a read through a cache says where it was answered from by setting
   *   `call.cache`
   * @param {object} [options]
   * @param {object} [options.logger] - the logger for the call's line, when
   *   the caller has one: the telemetry logger of a request, never the
   *   request's own logger, which carries its URL and query; otherwise the
   *   scope's, then the service's
   * @param {{millis: Function, counter: Function}} [options.metrics] - the
   *   metrics client; the one `setCallMetrics` was given by default
   * @param {(status: number) => boolean} [options.isExpectedStatus] - which
   *   statuses the caller treats as an answer: for a returned status the
   *   default is below 400, and a thrown status (Octokit throws a 304) is only
   *   a success when this says so; the error is still rethrown
   * @returns {Promise<T>}
   */
  async function observeCall (system, operation, fn, options = {}) {
    const names = namesOf(system, operation)

    warnOnceIfInvalid(names)

    const call = {}
    const started = clock()
    let result
    let error
    let failed = false

    try {
      result = await fn(call)
    } catch (cause) {
      failed = true
      error = cause
    }

    if (!CACHE_ANSWERS.has(call.cache)) {
      delete call.cache
    }

    settle(
      { ...names, call, failed, error, result },
      clock() - started,
      options,
      { logger, slowCallMs }
    )

    if (failed) {
      throw error
    }

    return result
  }

  return { observe: observeCall }
}

const { observe } = createObserver()

/**
 * Times a named stage that contains calls, as `stage.{name}`. The name is a
 * fixed word from code. The summary lists stages apart from the systems, so
 * the calls inside a stage are not counted twice.
 * @template T
 * @param {string} name
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
function stage (name, work) {
  return observe(STAGE, name, work)
}

export { createObserver, observe, setCallMetrics, stage, withCacheMiss }
