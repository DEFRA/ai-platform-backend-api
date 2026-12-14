describe('the request summary in the real server', () => {
  let server

  beforeAll(async () => {
    // Dynamic imports needed due to config being updated by vitest-mongodb
    const { createServer } = await import('../../../src/server.js')
    const { observe } = await import(
      '../../../src/common/helpers/logging/observe.js'
    )
    const { currentCollector } = await import(
      '../../../src/common/helpers/logging/call-collector.js'
    )

    server = await createServer()
    server.route({
      method: 'GET',
      path: '/v1/summary-probe/{name}',
      options: { auth: false },
      async handler (request) {
        await observe(
          'arm',
          'get',
          () => new Promise((resolve) => setTimeout(resolve, 5))
        )

        return {
          name: request.params.name,
          inScope:
            currentCollector() === request.plugins.callSummary.collector,
          summary: request.plugins.callSummary.collector.summary().message
        }
      }
    })
    await server.initialize()
  })

  afterAll(async () => {
    await server.stop()
  })

  test('keeps a request’s collector in scope through the handler', async () => {
    const { result } = await server.inject('/v1/summary-probe/a')

    expect(result.inScope).toBe(true)
    expect(result.summary).toMatch(/^Request summary: arm 1 call \d+ ms$/)
  })

  test('gives overlapping requests a collector each', async () => {
    const responses = await Promise.all(
      ['a', 'b', 'c'].map((name) => server.inject(`/v1/summary-probe/${name}`))
    )

    for (const { result } of responses) {
      expect(result.inScope).toBe(true)
      expect(result.summary).toMatch(/^Request summary: arm 1 call \d+ ms$/)
    }
  })

  test('registers the plugin with metrics off outside production', () => {
    expect(server.registrations['call-summary']).toBeDefined()
  })
})
