import Hapi from '@hapi/hapi'
import hapiPino from 'hapi-pino'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// Test data only. Every value is unique, so a line that holds one says where
// it came from.
const QUERY_VALUE = 'zzoauthcode'
const PATH_VALUE = 'zzpath'
const TRACE_ID = 'zztrace-0001'
const AGENT = 'zzagent'
const URL = `/v1/probe/${PATH_VALUE}?code=${QUERY_VALUE}&state=zzstate`

// Re-importing the logger options after a module reset loads the config and
// the log formatter again, which can pass the default 5 s under a full
// coverage run.
const SLOW_IMPORT_MS = 30000

// The log of a real hapi server with the real logger options (ECS, as in
// production), the real tracing and call summary plugins, and a route whose
// handler makes a successful and a failed observed call.
async function logOfRequest () {
  const { loggerOptions } =
    await import('../../../src/plugins/logger-options.js')
  const { requestTracing } =
    await import('../../../src/plugins/request-tracing.js')
  const { callSummary } = await import('../../../src/plugins/call-summary.js')
  const { observe } =
    await import('../../../src/common/helpers/logging/observe.js')
  const lines = []
  const stream = new Writable({
    write (chunk, _encoding, done) {
      lines.push(JSON.parse(chunk.toString()))
      done()
    }
  })
  const server = Hapi.server()

  server.route({
    method: 'GET',
    path: '/v1/probe/{name}',
    async handler () {
      await observe('arm', 'get', () => Promise.resolve({ status: 200 }))
      await observe('github', 'read', () =>
        Promise.reject(new Error('boom'))
      ).catch(() => {})

      return 'ok'
    }
  })
  await server.register([
    {
      plugin: hapiPino,
      options: { ...loggerOptions, enabled: true, stream, level: 'debug' }
    },
    requestTracing,
    callSummary
  ])
  await server.inject({
    method: 'GET',
    url: URL,
    headers: { 'x-cdp-request-id': TRACE_ID, 'user-agent': AGENT }
  })
  await server.stop({ timeout: 0 })

  return lines
}

const actionOf = (line) => line.event?.action

describe('the call lines and the request summary, in the real server', () => {
  let callLines
  let summaryLines
  let requestLine

  beforeEach(async () => {
    vi.resetModules()
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('LOG_FORMAT', 'ecs')

    const lines = await logOfRequest()

    callLines = lines.filter((line) =>
      ['arm.get', 'github.read'].includes(actionOf(line))
    )
    summaryLines = lines.filter((line) => actionOf(line) === 'request.summary')
    requestLine = lines.find((line) => line.res?.statusCode === 200)
  }, SLOW_IMPORT_MS)

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  test('writes a line for each call and one for the summary', () => {
    expect(callLines).toHaveLength(2)
    expect(summaryLines).toHaveLength(1)
  })

  test('keeps request data off a call line', () => {
    for (const line of callLines) {
      const text = JSON.stringify(line)

      expect(text).not.toContain(QUERY_VALUE)
      expect(text).not.toContain(PATH_VALUE)
      expect(text).not.toContain(AGENT)
      expect(line.req?.url).toBeUndefined()
      expect(line.req?.query).toBeUndefined()
      expect(line.req?.headers).toBeUndefined()
      expect(line.req?.remoteAddress).toBeUndefined()
    }
  })

  test('keeps request data off the summary line', () => {
    const text = JSON.stringify(summaryLines[0])

    expect(text).not.toContain(QUERY_VALUE)
    expect(text).not.toContain(PATH_VALUE)
    expect(text).not.toContain(AGENT)
    expect(summaryLines[0].req?.url).toBeUndefined()
    expect(summaryLines[0].req?.query).toBeUndefined()
    expect(summaryLines[0].req?.headers).toBeUndefined()
    expect(summaryLines[0].req?.remoteAddress).toBeUndefined()
  })

  test('keeps the trace id and request id on every line', () => {
    const { id } = requestLine.req

    expect(id).toBeTruthy()

    for (const line of [...callLines, ...summaryLines]) {
      expect(line.trace?.id).toBe(TRACE_ID)
      expect(line.req?.id).toBe(id)
    }
  })
})
