import Hapi from '@hapi/hapi'

import {
  observe,
  setCallMetrics
} from '../../../src/common/helpers/logging/observe.js'
import { callSummary } from '../../../src/plugins/call-summary.js'

function fakeLogger () {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }

  logger.child = vi.fn(() => logger)

  return logger
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function startServer ({ recordMetrics = false, metrics = {} } = {}) {
  const logger = fakeLogger()
  const requestLogger = fakeLogger()
  const server = Hapi.server()

  // What hapi-pino adds: the server's logger, and a logger for each request
  // that carries the whole request (its URL and query), which the call and
  // summary lines never use.
  server.decorate('server', 'logger', logger)
  server.decorate('request', 'logger', () => requestLogger, { apply: true })
  server.decorate('server', 'metrics', metrics)
  await server.register({ plugin: callSummary, options: { recordMetrics } })

  // Another extension that awaits before the handler runs, as authentication
  // does: the collector has to reach the handler past it.
  server.ext('onPreAuth', async (request, h) => {
    await pause(1)

    return h.continue
  })
  server.route([
    {
      method: 'GET',
      path: '/two-calls',
      async handler () {
        await observe('github', 'contents.get', () => pause(5))
        await observe('github', 'contents.get', () => pause(5))
        await observe('arm', 'get', () => pause(5))
        return 'ok'
      }
    },
    {
      method: 'GET',
      path: '/slow/{name}',
      async handler (request) {
        await observe(request.params.name, 'get', () => pause(20))
        return request.params.name
      }
    },
    {
      method: 'GET',
      path: '/failing',
      async handler () {
        await observe('arm', 'get', async () => {
          throw new Error('nope')
        }).catch(() => {})
        return 'ok'
      }
    },
    { method: 'GET', path: '/none', handler: () => 'ok' }
  ])

  return { server, logger, requestLogger }
}

function summaries (logger) {
  return logger.info.mock.calls.filter(
    ([fields]) => fields.event?.action === 'request.summary'
  )
}

describe('#callSummary', () => {
  afterEach(() => {
    // The sink is the module's, so every test ends with it off.
    setCallMetrics(undefined)
  })

  test('writes one info summary line for a request with calls', async () => {
    const { server, logger } = await startServer()

    await server.inject('/two-calls')

    const lines = summaries(logger)
    const [fields, message] = lines[0]

    expect(lines).toHaveLength(1)
    expect(fields.event.outcome).toBe('success')
    expect(Number.isInteger(fields.event.duration)).toBe(true)
    expect(fields.event.duration).toBeGreaterThanOrEqual(15_000_000)
    expect(Object.keys(fields)).toEqual(['event'])
    expect(message).toMatch(
      /^Request summary: github 2 calls \d+ ms; arm 1 call/
    )
  })

  test('writes no summary for a request that made no calls', async () => {
    const { server, logger } = await startServer()

    await server.inject('/none')

    expect(summaries(logger)).toHaveLength(0)
  })

  test('writes call and summary lines through the server logger', async () => {
    const { server, logger, requestLogger } = await startServer()

    await server.inject('/two-calls?code=zzoauthcode')

    expect(logger.child).toHaveBeenCalledWith({
      req: { id: expect.any(String) }
    })
    expect(summaries(logger)).toHaveLength(1)
    expect(requestLogger.debug).not.toHaveBeenCalled()
    expect(requestLogger.info).not.toHaveBeenCalled()
    expect(requestLogger.warn).not.toHaveBeenCalled()
  })

  test('reports a failed call in the outcome', async () => {
    const { server, logger } = await startServer()

    await server.inject('/failing')

    expect(summaries(logger)[0][0].event.outcome).toBe('failure')
  })

  test('gives each concurrent request only its own calls', async () => {
    const { server, logger } = await startServer()

    await Promise.all([
      server.inject('/slow/github'),
      server.inject('/slow/arm'),
      server.inject('/slow/graph')
    ])

    const messages = summaries(logger).map(([, message]) => message)

    expect(messages).toHaveLength(3)

    for (const system of ['github', 'arm', 'graph']) {
      const own = messages.filter((message) => message.includes(system))

      expect(own).toHaveLength(1)
      expect(own[0]).toMatch(
        new RegExp(`^Request summary: ${system} 1 call \\d+ ms$`)
      )
    }
  })

  test('records call metrics through server.metrics when asked', async () => {
    const metrics = {
      millis: vi.fn(async () => {}),
      counter: vi.fn(async () => {})
    }
    const { server } = await startServer({ recordMetrics: true, metrics })

    await server.inject('/failing')

    expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
      operation: 'arm.get',
      outcome: 'failure'
    })
    expect(metrics.millis).toHaveBeenCalledWith(
      'callDuration',
      expect.any(Number),
      { operation: 'arm.get', outcome: 'failure' }
    )
  })

  test('records no metrics unless asked', async () => {
    const metrics = {
      millis: vi.fn(async () => {}),
      counter: vi.fn(async () => {})
    }
    const { server } = await startServer({ metrics })

    await server.inject('/failing')

    expect(metrics.counter).not.toHaveBeenCalled()
  })

  test('writes no summary for a response without summary state', async () => {
    const { server, logger } = await startServer()

    // Hapi can answer a request it rejects before the extensions run.
    expect(() =>
      server.events.emit('response', { plugins: {}, logger })
    ).not.toThrow()

    expect(summaries(logger)).toHaveLength(0)
    expect(logger.info).not.toHaveBeenCalled()
  })

  test('does not fail the request when the summary fails', async () => {
    const { server, logger } = await startServer()
    logger.info.mockImplementation(() => {
      throw new Error('logger down')
    })

    const response = await server.inject('/two-calls')

    expect(response.statusCode).toBe(200)
  })
})
