import {
  createCollector,
  runInScope
} from '../../../../../src/common/helpers/logging/call-collector.js'
import {
  createObserver,
  observe as defaultObserve,
  setCallMetrics,
  stage,
  withCacheMiss
} from '../../../../../src/common/helpers/logging/observe.js'

const NS_PER_MS = 1_000_000

function fakeLogger () {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
}

function fakeMetrics () {
  return {
    millis: vi.fn(async () => {}),
    counter: vi.fn(async () => {})
  }
}

// A clock that answers each reading in turn: the start, then the end.
function ticking (...readings) {
  const remaining = [...readings]

  return () => remaining.shift() ?? readings.at(-1)
}

// `logger` is the service's; a call gives its own metrics, as the frontend's
// calls can.
function setup ({ readings = [0, 250], slowCallMs = 1000 } = {}) {
  const logger = fakeLogger()
  const metrics = fakeMetrics()
  const { observe: timed } = createObserver({
    logger,
    slowCallMs,
    clock: ticking(...readings)
  })
  const observe = (system, operation, fn, options = {}) =>
    timed(system, operation, fn, { metrics, ...options })

  return { observe, logger, metrics }
}

function loggedLine (logger, level) {
  const [fields, message] = logger[level].mock.calls[0]

  return { fields, message }
}

function leaves (value, path = '') {
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      leaves(child, `${path}.${key}`)
    )
  }

  return [[path, value]]
}

function failing (properties) {
  return Object.assign(new Error('secret token abc123'), properties)
}

describe('#observe', () => {
  describe('a call that succeeds', () => {
    test('returns the result and writes a debug line when fast', async () => {
      const { observe, logger } = setup({ readings: [0, 250] })

      const result = await observe('github', 'contents.get', async () => 'ok')

      expect(result).toBe('ok')
      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(logger.info).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
      expect(loggedLine(logger, 'debug')).toEqual({
        fields: {
          event: {
            action: 'github.contents.get',
            duration: 250 * NS_PER_MS,
            outcome: 'success'
          }
        },
        message: 'github.contents.get success in 250 ms'
      })
    })

    test('gives the call a place to say where a cache answered', async () => {
      const { observe } = setup()
      const fn = vi.fn(async () => 1)

      await observe('github', 'contents.get', fn)

      expect(fn).toHaveBeenCalledWith({})
    })

    test('writes an info line at the slow threshold', async () => {
      const { observe, logger } = setup({ readings: [0, 1000] })

      await observe('github', 'contents.get', async () => 'ok')

      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.debug).not.toHaveBeenCalled()
    })

    test('writes a debug line just under the slow threshold', async () => {
      const { observe, logger } = setup({ readings: [0, 999.9] })

      await observe('github', 'contents.get', async () => 'ok')

      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(logger.info).not.toHaveBeenCalled()
    })

    test('writes every call at info when the threshold is 0', async () => {
      const { observe, logger } = setup({ readings: [5, 5], slowCallMs: 0 })

      await observe('arm', 'get', async () => 'ok')

      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.debug).not.toHaveBeenCalled()
    })

    test('writes the duration as a whole number of nanoseconds', async () => {
      const { observe, logger } = setup({ readings: [0, 1.23456789] })

      await observe('arm', 'get', async () => 'ok')

      const { duration } = loggedLine(logger, 'debug').fields.event

      expect(Number.isInteger(duration)).toBe(true)
      expect(duration).toBe(1_234_568)
    })

    test('adds the status of the other system’s response', async () => {
      const { observe, logger } = setup()

      await observe('sns', 'publish', async () => ({ status: 200 }))

      expect(loggedLine(logger, 'debug').fields.http).toEqual({
        response: { status_code: 200 }
      })
    })

    test('adds the status an AWS answer carries in its metadata', async () => {
      const { observe, logger } = setup()

      await observe('sns', 'publish', async () => ({
        $metadata: { httpStatusCode: 200 }
      }))

      expect(loggedLine(logger, 'debug').fields.http.response.status_code).toBe(
        200
      )
    })

    test.each([
      ['a result with no status', {}],
      ['a status that is not an HTTP one', { status: 'ok' }],
      ['a status out of range', { status: 42 }],
      ['a fractional status', { status: 200.5 }],
      ['no result', undefined]
    ])('leaves out the status for %s', async (_name, result) => {
      const { observe, logger } = setup()

      await observe('sns', 'publish', async () => result)

      expect(loggedLine(logger, 'debug').fields).not.toHaveProperty('http')
    })

    test('never takes a status from a stage’s result', async () => {
      const logger = fakeLogger()
      const { observe } = createObserver({ logger, slowCallMs: 1000 })

      await observe('stage', 'releases', async () => ({ status: 200 }))

      expect(logger.debug.mock.calls[0][0]).not.toHaveProperty('http')
    })
  })

  describe('a call that fails', () => {
    async function observeFailure (error, options) {
      const { observe, logger, metrics } = setup()
      const thrown = await observe(
        'github',
        'contents.get',
        async () => {
          throw error
        },
        options
      ).catch((caught) => caught)

      return { thrown, logger, metrics, ...loggedLine(logger, 'warn') }
    }

    test('rethrows the original error and writes a warn line', async () => {
      const error = failing({ name: 'RangeError' })
      const { thrown, logger, fields, message } = await observeFailure(error)

      expect(thrown).toBe(error)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(fields).toEqual({
        event: {
          action: 'github.contents.get',
          duration: 250 * NS_PER_MS,
          outcome: 'failure',
          reason: 'error'
        },
        error: { type: 'RangeError' }
      })
      expect(message).toBe('github.contents.get failure in 250 ms')
    })

    test.each([
      ['a timeout', failing({ name: 'TimeoutError' }), 'timeout'],
      [
        'a timeout behind a wrapper',
        failing({ status: 500, cause: { name: 'TimeoutError' } }),
        'timeout'
      ],
      ['a timed out socket', failing({ code: 'ETIMEDOUT' }), 'timeout'],
      ['an abort', failing({ name: 'AbortError' }), 'aborted'],
      [
        'a refused connection behind fetch',
        failing({ name: 'TypeError', cause: { code: 'ECONNREFUSED' } }),
        'network'
      ],
      ['a reset connection', failing({ code: 'ECONNRESET' }), 'network'],
      ['an HTTP error', failing({ status: 502 }), 'http_error'],
      ['an unknown error', failing({}), 'error']
    ])('gives %s the reason %s', async (_name, error, reason) => {
      const { fields } = await observeFailure(error)

      expect(fields.event.reason).toBe(reason)
    })

    test('treats a call outlasting its own timeout as a timeout', async () => {
      const { observe, logger } = setup()
      const signal = AbortSignal.timeout(5)

      await observe(
        'github',
        'contents.get',
        () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason))
          })
      ).catch(() => {})

      expect(loggedLine(logger, 'warn').fields.event.reason).toBe('timeout')
    })

    test('adds a real status, not a wrapper’s made-up one', async () => {
      const http = await observeFailure(failing({ status: 502 }))
      const wrapped = await observeFailure(
        failing({ status: 500, cause: { name: 'TimeoutError' } })
      )

      expect(http.fields.http).toEqual({ response: { status_code: 502 } })
      expect(wrapped.fields).not.toHaveProperty('http')
    })

    test('reads an AWS error’s status from its metadata', async () => {
      const { fields } = await observeFailure(
        failing({ $metadata: { httpStatusCode: 400 } })
      )

      expect(fields.http.response.status_code).toBe(400)
    })

    test('never takes the status of an error of our own', async () => {
      const boom = await observeFailure(
        failing({ statusCode: 502, output: { statusCode: 502 } })
      )

      expect(boom.fields).not.toHaveProperty('http')
      expect(boom.fields.event.reason).toBe('error')
    })

    test('adds the error type and code, never its message', async () => {
      const { fields, message } = await observeFailure(
        failing({ name: 'RequestError', code: 'github-rate-limited' })
      )

      expect(fields.error).toEqual({
        type: 'RequestError',
        code: 'github-rate-limited'
      })
      expect(JSON.stringify([fields, message])).not.toMatch(/secret|abc123/)
    })

    test('reads the code from the cause, and a number as text', async () => {
      const cause = await observeFailure(
        failing({ name: 'TypeError', cause: { code: 'ENOTFOUND' } })
      )
      const numeric = await observeFailure(failing({ code: 42 }))

      expect(cause.fields.error.code).toBe('ENOTFOUND')
      expect(numeric.fields.error.code).toBe('42')
    })

    test('never logs the legacy numeric code of a DOMException', async () => {
      const timeout = new DOMException('secret', 'TimeoutError')
      const abort = new DOMException('secret', 'AbortError')

      expect(timeout.code).toBe(23)

      const timedOut = await observeFailure(timeout)
      const aborted = await observeFailure(abort)

      expect(timedOut.fields.event.reason).toBe('timeout')
      expect(timedOut.fields.error).toEqual({ type: 'TimeoutError' })
      expect(aborted.fields.error).toEqual({ type: 'AbortError' })
    })

    test('keeps a string timeout code and drops a numeric one', async () => {
      const text = await observeFailure(
        failing({ name: 'TimeoutError', code: 'ETIMEDOUT' })
      )
      const numeric = await observeFailure(
        failing({ name: 'TimeoutError', code: 23 })
      )

      expect(text.fields.error).toEqual({
        type: 'TimeoutError',
        code: 'ETIMEDOUT'
      })
      expect(numeric.fields.error).toEqual({ type: 'TimeoutError' })
    })

    test('drops a type or code that is not a plain token', async () => {
      const { fields } = await observeFailure(
        failing({ name: 'a name with spaces and a path /teams/x', code: {} })
      )

      expect(fields.error).toBeUndefined()
    })

    test('drops an error that is not an object', async () => {
      const { observe, logger } = setup()

      await expect(
        observe('github', 'contents.get', async () => {
          // A library can throw anything; only an Error carries a type.
          // eslint-disable-next-line no-throw-literal
          throw 'plain text with a name'
        })
      ).rejects.toBe('plain text with a name')

      expect(loggedLine(logger, 'warn').fields.event.reason).toBe('error')
      expect(loggedLine(logger, 'warn').fields.error).toBeUndefined()
    })

    test('rethrows when the call throws before it returns', async () => {
      const { observe, logger } = setup()
      const error = new Error('sync')

      await expect(
        observe('arm', 'get', () => {
          throw error
        })
      ).rejects.toBe(error)
      expect(logger.warn).toHaveBeenCalledTimes(1)
    })
  })

  describe('expected answers', () => {
    test('counts an expected thrown status as success, rethrown', async () => {
      const { observe, logger, metrics } = setup()
      const notModified = failing({ status: 304 })

      await expect(
        observe(
          'github',
          'contents.get',
          async () => {
            throw notModified
          },
          { isExpectedStatus: (status) => status < 400 }
        )
      ).rejects.toBe(notModified)

      const { fields } = loggedLine(logger, 'debug')

      expect(logger.warn).not.toHaveBeenCalled()
      expect(fields.event.outcome).toBe('success')
      expect(fields.http.response.status_code).toBe(304)
      expect(fields.error).toBeUndefined()
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
        operation: 'github.contents.get',
        outcome: 'success'
      })
    })

    test('counts a thrown status as a failure by default', async () => {
      const { observe, logger } = setup()

      await observe('github', 'contents.get', async () => {
        throw failing({ status: 304 })
      }).catch(() => {})

      expect(loggedLine(logger, 'warn').fields.event.outcome).toBe('failure')
    })

    test('counts a thrown status nobody expects as a failure', async () => {
      const { observe, logger } = setup()

      await observe(
        'github',
        'contents.get',
        async () => {
          throw failing({ status: 404 })
        },
        { isExpectedStatus: (status) => status < 400 }
      ).catch(() => {})

      expect(loggedLine(logger, 'warn').fields.event.outcome).toBe('failure')
    })

    test('counts a returned status below 400 as a success', async () => {
      const { observe, logger } = setup()

      await observe('graph', 'users.get', async () => ({ status: 204 }))

      expect(loggedLine(logger, 'debug').fields.event.outcome).toBe('success')
    })

    test('counts an expected returned status as a success', async () => {
      const { observe, logger } = setup()

      await observe('graph', 'users.get', async () => ({ status: 404 }), {
        isExpectedStatus: (status) => status === 404
      })

      const { fields } = loggedLine(logger, 'debug')

      expect(fields.event.outcome).toBe('success')
      expect(fields.http.response.status_code).toBe(404)
    })

    test('counts a returned error status as a failure', async () => {
      const { observe, logger } = setup()
      const response = { status: 500 }

      const result = await observe('graph', 'users.get', async () => response)

      const { fields } = loggedLine(logger, 'warn')

      expect(result).toBe(response)
      expect(fields.event).toMatchObject({
        outcome: 'failure',
        reason: 'http_error'
      })
      expect(fields.http.response.status_code).toBe(500)
      expect(fields.error).toBeUndefined()
    })
  })

  describe('through a cache', () => {
    function answeredFrom (cache, result = 'v') {
      return (call) => {
        call.cache = cache

        return Promise.resolve(result)
      }
    }

    test.each(['hit', 'miss', 'shared'])(
      'writes cache_%s on a success',
      async (cache) => {
        const { observe, logger } = setup()

        await observe('github', 'registry.read', answeredFrom(cache))

        expect(loggedLine(logger, 'debug').fields.event.reason).toBe(
          `cache_${cache}`
        )
      }
    )

    test('ignores an answer that is not hit, miss or shared', async () => {
      const { observe, logger, metrics } = setup()

      await observe('github', 'registry.read', answeredFrom('stale'))

      expect(loggedLine(logger, 'debug').fields.event).not.toHaveProperty(
        'reason'
      )
      expect(metrics.counter).toHaveBeenCalledTimes(1)
    })

    test.each(['hit', 'shared'])(
      'records no metrics for a %s',
      async (cache) => {
        const { observe, metrics } = setup()

        await observe('github', 'registry.read', answeredFrom(cache))

        expect(metrics.millis).not.toHaveBeenCalled()
        expect(metrics.counter).not.toHaveBeenCalled()
      }
    )

    test('records metrics for a miss', async () => {
      const { observe, metrics } = setup()

      await observe('github', 'registry.read', answeredFrom('miss'))

      expect(metrics.counter).toHaveBeenCalledTimes(1)
    })

    test('shows the failure, not the cache status, when it fails', async () => {
      const { observe, logger, metrics } = setup()

      await observe('github', 'registry.read', (call) => {
        call.cache = 'shared'

        return Promise.reject(failing({ name: 'TimeoutError' }))
      }).catch(() => {})

      expect(loggedLine(logger, 'warn').fields.event.reason).toBe('timeout')
      expect(metrics.counter).not.toHaveBeenCalled()
    })

    test('marks the calls a cache miss makes', async () => {
      const { observe, logger } = setup()

      await withCacheMiss(() =>
        observe('github', 'contents.get', async () => 1)
      )

      expect(loggedLine(logger, 'debug').fields.event.reason).toBe('cache_miss')
    })

    test('lets a call state its own answer inside a miss', async () => {
      const { observe, logger } = setup()

      await withCacheMiss(() =>
        observe('github', 'registry.read', answeredFrom('hit'))
      )

      expect(loggedLine(logger, 'debug').fields.event.reason).toBe('cache_hit')
    })

    test('does not mark a failure with the miss', async () => {
      const { observe, logger } = setup()

      await withCacheMiss(() =>
        observe('github', 'contents.get', async () => {
          throw failing({})
        }).catch(() => {})
      )

      expect(loggedLine(logger, 'warn').fields.event.reason).toBe('error')
    })

    test('marks nothing outside a miss', async () => {
      const { observe, logger } = setup()

      await observe('github', 'contents.get', async () => 1)

      expect(loggedLine(logger, 'debug').fields.event).not.toHaveProperty(
        'reason'
      )
    })
  })

  describe('metrics', () => {
    test('records the duration and count, operation and outcome', async () => {
      const { observe, metrics } = setup()
      const dimensions = { operation: 'arm.put', outcome: 'success' }

      await observe('arm', 'put', async () => 1)

      expect(metrics.millis).toHaveBeenCalledWith(
        'callDuration',
        250,
        dimensions
      )
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, dimensions)
    })

    test('records a failure with the failure outcome', async () => {
      const { observe, metrics } = setup()

      await observe('arm', 'put', async () => {
        throw failing({})
      }).catch(() => {})

      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
        operation: 'arm.put',
        outcome: 'failure'
      })
    })

    test('records nothing when there is no sink', async () => {
      const logger = fakeLogger()
      const { observe } = createObserver({
        logger,
        slowCallMs: 1000,
        clock: ticking(0, 1)
      })

      await expect(observe('arm', 'get', async () => 7)).resolves.toBe(7)
    })

    test('uses the sink the server set when a call gives none', async () => {
      const metrics = fakeMetrics()
      const logger = fakeLogger()
      const { observe } = createObserver({
        logger,
        slowCallMs: 1000,
        clock: ticking(0, 1)
      })

      setCallMetrics(metrics)

      try {
        await observe('arm', 'get', async () => 7)
      } finally {
        setCallMetrics(undefined)
      }

      expect(metrics.counter).toHaveBeenCalledTimes(1)
    })
  })

  describe('when logging or metrics fail', () => {
    test('returns the result when the logger throws', async () => {
      const { observe, logger } = setup()
      logger.debug.mockImplementation(() => {
        throw new Error('logger down')
      })

      await expect(observe('arm', 'get', async () => 'ok')).resolves.toBe('ok')
    })

    test('rethrows the original error when the logger throws', async () => {
      const { observe, logger } = setup()
      const error = failing({})
      logger.warn.mockImplementation(() => {
        throw new Error('logger down')
      })

      await expect(
        observe('arm', 'get', async () => {
          throw error
        })
      ).rejects.toBe(error)
    })

    test('returns the result when the metrics sink throws', async () => {
      const { observe, metrics } = setup()
      metrics.millis.mockImplementation(() => {
        throw new Error('sink down')
      })

      await expect(observe('arm', 'get', async () => 'ok')).resolves.toBe('ok')
    })

    test('returns the result when the sink rejects, unhandled', async () => {
      const { observe, metrics } = setup()
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      metrics.counter.mockRejectedValue(new Error('sink down'))

      await expect(observe('arm', 'get', async () => 'ok')).resolves.toBe('ok')
      await new Promise((resolve) => setImmediate(resolve))
      process.off('unhandledRejection', unhandled)

      expect(unhandled).not.toHaveBeenCalled()
    })
  })

  describe('the names', () => {
    test.each([
      ['Github', 'contents.get'],
      ['github', 'Contents Get'],
      ['github', ''],
      ['', 'get'],
      ['github', 'contents-get'],
      ['github', 'contents..get']
    ])('still runs the call for %j and %j', async (system, operation) => {
      const { observe } = setup()
      const call = vi.fn(async () => 'answer')

      await expect(observe(system, operation, call)).resolves.toBe('answer')

      expect(call).toHaveBeenCalledTimes(1)
    })

    test('logs an invalid operation under {system}.invalid', async () => {
      const { observe, logger } = setup()

      await observe('github', 'Contents Get /teams/alice', async () => 'ok')

      expect(loggedLine(logger, 'debug').fields.event.action).toBe(
        'github.invalid'
      )
      expect(loggedLine(logger, 'debug').message).toBe(
        'github.invalid success in 250 ms'
      )
    })

    test('logs an invalid system under a fixed fallback name', async () => {
      const { observe, logger } = setup()

      await observe('Git Hub', 'get', async () => 'ok')
      await observe(undefined, 'get', async () => 'ok')

      expect(
        logger.debug.mock.calls.map(([fields]) => fields.event.action)
      ).toEqual(['unknown.invalid', 'unknown.invalid'])
    })

    test.each([
      ['a.b', 'get'],
      ['a.b', 'Bad Name'],
      ['github.contents', 'get'],
      ['a.', 'get'],
      ['.a', 'get']
    ])(
      'logs the dotted system %j as unknown.invalid and still runs the call',
      async (system, operation) => {
        const { observe, logger } = setup()
        const call = vi.fn(async () => 'answer')

        await expect(observe(system, operation, call)).resolves.toBe('answer')

        expect(call).toHaveBeenCalledTimes(1)
        expect(loggedLine(logger, 'debug').fields.event.action).toBe(
          'unknown.invalid'
        )
        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(system)
      }
    )

    test('keeps a dotted operation under a dotless system', async () => {
      const { observe, logger } = setup()

      await observe('github', 'contents.get', async () => 'ok')

      expect(loggedLine(logger, 'debug').fields.event.action).toBe(
        'github.contents.get'
      )
      expect(logger.warn).not.toHaveBeenCalled()
    })

    test('treats a Symbol as an invalid name without throwing', async () => {
      const { observe, logger } = setup()
      const call = vi.fn(async () => 'answer')

      await expect(observe(Symbol('system'), 'get', call)).resolves.toBe(
        'answer'
      )
      await expect(observe('github', Symbol('operation'), call)).resolves.toBe(
        'answer'
      )

      expect(call).toHaveBeenCalledTimes(2)
      expect(
        logger.debug.mock.calls.map(([fields]) => fields.event.action)
      ).toEqual(['unknown.invalid', 'github.invalid'])
    })

    test('rethrows the error of a call with an invalid name', async () => {
      const { observe, logger } = setup()
      const error = failing({ status: 502 })

      await expect(
        observe('github', 'Bad Name', async () => {
          throw error
        })
      ).rejects.toBe(error)

      const [fields] = logger.warn.mock.calls.at(-1)

      expect(fields.event).toMatchObject({
        action: 'github.invalid',
        outcome: 'failure'
      })
    })

    test('warns once, without the name, for any number of calls', async () => {
      const { observe, logger } = setup()

      await observe('github', 'Bad Name /teams/alice', async () => 'ok')
      await observe('github', 'Another Bad Name', async () => 'ok')

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
        /alice|Bad Name/
      )
    })

    test('records the fallback name in the summary and metrics', async () => {
      const { observe, metrics } = setup()
      const collector = createCollector({ logger: fakeLogger() })
      const record = vi.spyOn(collector, 'record')

      await runInScope(collector, () =>
        observe('arm', 'Bad Name', async () => 'ok')
      )

      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'arm.invalid' })
      )
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
        operation: 'arm.invalid',
        outcome: 'success'
      })
    })

    test('does not break a call when the warning logger fails', async () => {
      const { observe, logger } = setup()
      logger.warn.mockImplementation(() => {
        throw new Error('logger down')
      })

      await expect(observe('arm', 'Bad Name', async () => 'ok')).resolves.toBe(
        'ok'
      )
    })
  })

  describe('what a line holds', () => {
    test('has no null, undefined or empty value on any line', async () => {
      const failures = [
        failing({}),
        failing({ status: 500 }),
        failing({ name: '' })
      ]

      for (const error of failures) {
        const { observe, logger } = setup()

        await observe('arm', 'get', async () => {
          throw error
        }).catch(() => {})
        await observe('arm', 'get', (call) => {
          call.cache = 'hit'

          return Promise.resolve(1)
        })

        for (const [fields] of [
          ...logger.warn.mock.calls,
          ...logger.debug.mock.calls
        ]) {
          for (const [path, value] of leaves(fields)) {
            expect([path, value === undefined || value === null]).toEqual([
              path,
              false
            ])
            expect([path, value]).not.toEqual([path, ''])
          }
        }
      }
    })

    test('has only numbers in the numeric fields', async () => {
      const { observe, logger } = setup()

      await observe('arm', 'get', async () => ({ status: 200 }))

      const { fields } = loggedLine(logger, 'debug')

      expect(typeof fields.event.duration).toBe('number')
      expect(typeof fields.http.response.status_code).toBe('number')
    })
  })

  describe('which logger a line uses', () => {
    test('uses the call’s, then scope’s, then service’s logger', async () => {
      const { observe, logger } = setup()
      const own = fakeLogger()
      const scoped = fakeLogger()
      const collector = createCollector({ logger: scoped })

      await runInScope(collector, async () => {
        await observe('arm', 'get', async () => 1, { logger: own })
        await observe('arm', 'get', async () => 1)
      })
      await observe('arm', 'get', async () => 1)

      expect(own.debug).toHaveBeenCalledTimes(1)
      expect(scoped.debug).toHaveBeenCalledTimes(1)
      expect(logger.debug).toHaveBeenCalledTimes(1)
    })
  })

  describe('in a request', () => {
    test('adds to the request’s collector', async () => {
      const { observe } = setup()
      const collector = createCollector({ logger: fakeLogger() })

      await runInScope(collector, () =>
        observe('github', 'contents.get', async () => 1)
      )

      expect(collector.summary().message).toContain('github 1 call 250 ms')
    })

    test('does not share a collector between concurrent requests', async () => {
      const { observe } = setup({ readings: [0, 10] })
      const first = createCollector({ logger: fakeLogger() })
      const second = createCollector({ logger: fakeLogger() })
      const slow = () => new Promise((resolve) => setTimeout(resolve, 5))

      await Promise.all([
        runInScope(first, async () => {
          await observe('github', 'contents.get', slow)
          await observe('github', 'contents.get', slow)
        }),
        runInScope(second, () => observe('arm', 'get', slow))
      ])

      expect(first.summary().message).toContain('github 2 calls')
      expect(first.summary().message).not.toContain('arm')
      expect(second.summary().message).toContain('arm 1 call')
      expect(second.summary().message).not.toContain('github')
    })

    test('records a failure in the collector', async () => {
      const { observe } = setup()
      const collector = createCollector({ logger: fakeLogger() })

      await runInScope(collector, () =>
        observe('arm', 'get', async () => {
          throw failing({})
        }).catch(() => {})
      )

      expect(collector.summary().outcome).toBe('failure')
    })

    test('records a cache answer in the collector', async () => {
      const { observe } = setup()
      const collector = createCollector({ logger: fakeLogger() })

      await runInScope(collector, () =>
        observe('github', 'registry.read', (call) => {
          call.cache = 'hit'

          return Promise.resolve(1)
        })
      )

      expect(collector.summary().message).toContain('(1 hit)')
    })

    test('still writes its line when the collector throws', async () => {
      const { observe, logger } = setup()
      const collector = createCollector({ logger })
      collector.record = () => {
        throw new Error('collector down')
      }

      await expect(
        runInScope(collector, () => observe('arm', 'get', async () => 3))
      ).resolves.toBe(3)
      expect(logger.debug).toHaveBeenCalledTimes(1)
    })
  })

  describe('with no request', () => {
    test('writes its own line and keeps nothing', async () => {
      const { observe, logger } = setup()

      await observe('sns', 'publish', async () => 1)

      expect(logger.debug).toHaveBeenCalledTimes(1)
    })

    test('rethrows the original when its properties throw', async () => {
      const { observe } = setup()
      const error = new Error('odd')
      Object.defineProperty(error, 'status', {
        get () {
          throw new Error('getter')
        }
      })

      await expect(
        observe('arm', 'get', async () => {
          throw error
        })
      ).rejects.toBe(error)
    })

    test('works with the default observer', async () => {
      await expect(defaultObserve('arm', 'get', async () => 5)).resolves.toBe(5)
    })
  })
})

describe('#stage', () => {
  test('times its work as stage.{name} in the request’s summary', async () => {
    const logger = fakeLogger()
    const collector = createCollector({ logger })

    const result = await runInScope(collector, () =>
      stage('authorisation', async () => 'allowed')
    )

    expect(result).toBe('allowed')
    expect(logger.debug.mock.calls[0][0].event.action).toBe(
      'stage.authorisation'
    )
    expect(collector.summary().message).toMatch(
      /^Request summary: stages: authorisation \d+ ms$/
    )
  })

  describe('metrics (C5): a stage is not a call to another system', () => {
    afterEach(() => {
      setCallMetrics(undefined)
    })

    test(
      'records none for a stage that succeeds or fails, keeping its line ' +
        'and summary entry',
      async () => {
        const { observe, logger, metrics } = setup()
        const collector = createCollector({ logger })

        await runInScope(collector, async () => {
          await observe('stage', 'releases', async () => 1)
          await observe('stage', 'releases', async () => {
            throw failing({})
          }).catch(() => {})
        })

        expect(metrics.millis).not.toHaveBeenCalled()
        expect(metrics.counter).not.toHaveBeenCalled()
        expect(logger.debug.mock.calls[0][0].event.action).toBe(
          'stage.releases'
        )
        expect(logger.warn.mock.calls[0][0].event.action).toBe(
          'stage.releases'
        )
        expect(collector.summary().message).toMatch(/stages: releases/)
      }
    )

    test(
      'counts one call, not two, for a stage around one upstream call',
      async () => {
        const metrics = fakeMetrics()

        setCallMetrics(metrics)

        await runInScope(createCollector({ logger: fakeLogger() }), () =>
          stage('releases', () =>
            defaultObserve('github', 'releases.list', async () => 1)
          )
        )

        expect(metrics.counter).toHaveBeenCalledTimes(1)
        expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
          operation: 'github.releases.list',
          outcome: 'success'
        })
        expect(metrics.millis).toHaveBeenCalledTimes(1)
      }
    )
  })
})
