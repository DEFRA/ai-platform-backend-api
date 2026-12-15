import { telemetryLogger } from
  '../../../../../src/common/helpers/logging/telemetry-logger.js'

function serverLogger () {
  const child = { info: vi.fn() }

  return { child: vi.fn(() => child), childLogger: child }
}

describe('#telemetryLogger', () => {
  test('is the server logger with only the request id', () => {
    const { child, childLogger } = serverLogger()
    const request = {
      info: { id: 'zzrequest-1' },
      server: { logger: { child } },
      // Request data that must never reach a call or summary line.
      url: '/v1/probe?code=zzoauthcode',
      query: { code: 'zzoauthcode' },
      logger: { child: vi.fn() }
    }

    expect(telemetryLogger(request)).toBe(childLogger)
    expect(child).toHaveBeenCalledWith({ req: { id: 'zzrequest-1' } })
    expect(request.logger.child).not.toHaveBeenCalled()
  })

  test('gives the same logger for the same request', () => {
    const { child } = serverLogger()
    const request = {
      info: { id: 'zzrequest-1' },
      server: { logger: { child } }
    }

    expect(telemetryLogger(request)).toBe(telemetryLogger(request))
    expect(child).toHaveBeenCalledTimes(1)
  })

  test('binds nothing for a request with no id', () => {
    const { child } = serverLogger()

    telemetryLogger({ server: { logger: { child } } })

    expect(child).toHaveBeenCalledWith({})
  })

  test('falls back to the service logger without a server logger', () => {
    const logger = telemetryLogger({ info: { id: 'zzrequest-1' } })

    expect(typeof logger.info).toBe('function')
  })

  test.each([undefined, null, 'request'])(
    'is undefined without a request (%s)',
    (request) => {
      expect(telemetryLogger(request)).toBeUndefined()
    }
  )
})
