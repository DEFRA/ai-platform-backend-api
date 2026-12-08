import { withTestUsers } from '#/common/test-helpers/portal-token.js'

describe('#limits routes', () => {
  let server

  beforeAll(async () => {
    const { createServer } = await import('#/server.js')

    server = await createServer()
    await server.initialize()
  })

  afterAll(async () => {
    await server.stop({ timeout: 0 })
  })

  test('GET /v1/limits answers 401 without a token', async () => {
    const { statusCode } = await server.inject({
      method: 'GET',
      url: '/v1/limits'
    })

    expect(statusCode).toBe(401)
  })

  test('GET /v1/limits returns the limits to a signed-in person', async () => {
    withTestUsers(server)

    const { statusCode, result } = await server.inject({
      method: 'GET',
      url: '/v1/limits',
      headers: { 'x-user-id': 'limits-user' }
    })

    expect(statusCode).toBe(200)
    expect(result).toEqual({
      team: {
        nameMax: 60,
        descriptionMax: 500,
        serviceCodePattern: '^[A-Za-z0-9]{3}$'
      },
      reasonMax: 500,
      purposeMax: 500,
      search: { min: 2, max: 100 },
      modelsPerRequest: 20,
      research: { credentialDays: 7, renewalCap: 3 }
    })
  })
})
