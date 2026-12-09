import { appAuth, authFor, withTestUsers } from '../../fixtures/portal-token.js'

describe('limits routes', () => {
  let server

  beforeAll(async () => {
    const { createServer } = await import('../../../src/server.js')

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

  describe('GET /v1/limits/research (before sign-in)', () => {
    test(
      'gives only the key lifetime ' + 'to the frontend app-only ' + 'token',
      async () => {
        const { statusCode, result } = await server.inject({
          method: 'GET',
          url: '/v1/limits/research',
          headers: appAuth()
        })

        expect(statusCode).toBe(200)
        expect(result).toEqual({ credentialDays: 7 })
      }
    )

    test('gives it to a signed-in person too', async () => {
      withTestUsers(server)

      const { statusCode } = await server.inject({
        method: 'GET',
        url: '/v1/limits/research',
        headers: authFor('limits-user')
      })

      expect(statusCode).toBe(200)
    })

    test('refuses a request with no token', async () => {
      const { statusCode } = await server.inject({
        method: 'GET',
        url: '/v1/limits/research'
      })

      expect(statusCode).toBe(401)
    })
  })

  test('the app-only token cannot read the full limits', async () => {
    const { statusCode } = await server.inject({
      method: 'GET',
      url: '/v1/limits',
      headers: appAuth()
    })

    expect(statusCode).toBeGreaterThanOrEqual(401)
    expect(statusCode).toBeLessThan(500)
  })
})
