import nock from 'nock'
import http from 'node:http'

import { ACCESS } from '../../../src/common/helpers/auth/access.js'
import {
  AUDIENCE,
  ENTRA_HOST,
  FRONTEND_CLIENT_ID,
  ISSUER,
  JWKS_PATH,
  TENANT_ID,
  appClaims,
  delegatedClaims,
  mintToken,
  oidFor,
  publicJwks,
  serveJwks,
  unknownSigningKey,
  userIdFor
} from '../../fixtures/portal-token.js'

const now = () => Math.floor(Date.now() / 1000)
const bearer = (token) => ({ authorization: `Bearer ${token}` })

describe('the token source', () => {
  let tokenSource

  beforeAll(async () => {
    ;({ tokenSource } = await import('../../../src/plugins/auth.js'))
  })

  test("uses the Defra tenant's v2 issuer and signing keys", () => {
    expect(tokenSource({ tenantId: TENANT_ID })).toEqual({
      issuer: ISSUER,
      jwksUri: `${ENTRA_HOST}${JWKS_PATH}`
    })
  })

  test(
    "uses the mock provider's address, without a trailing slash, when one " +
      'is set',
    () => {
      expect(
        tokenSource({
          tenantId: TENANT_ID,
          mockIssuerUrl: 'http://localhost:3010/'
        })
      ).toEqual({
        issuer: 'http://localhost:3010',
        jwksUri: 'http://localhost:3010/jwks'
      })
    }
  )
})

describe('authentication', () => {
  let server

  beforeAll(async () => {
    const { createServer } = await import('../../../src/server.js')

    server = await createServer()
    server.route(
      [
        ['user', ACCESS.user],
        ['catalogue', ACCESS.catalogue],
        ['sign-in', ACCESS.signIn],
        ['team-member', ACCESS.teamMember]
      ].map(([name, access]) => ({
        method: 'GET',
        path: `/probe/${name}`,
        options: { app: { access } },
        handler: (request) => request.auth.credentials
      }))
    )
    server.route({
      method: 'GET',
      path: '/probe/undeclared',
      handler: () => 'reached'
    })
    await server.initialize()

    await server.db.collection('users').insertMany([
      {
        _id: userIdFor('known-person'),
        oid: oidFor('known-person'),
        tid: TENANT_ID,
        email: 'known.person@defra.gov.uk',
        displayName: 'Known Person',
        roles: ['research-user']
      },
      {
        _id: userIdFor('platform-admin'),
        oid: oidFor('platform-admin'),
        tid: TENANT_ID,
        email: 'admin@defra.gov.uk',
        displayName: 'Admin',
        roles: ['research-user', 'platform-admin']
      }
    ])
  })

  afterAll(async () => {
    await server.stop({ timeout: 0 })
  })

  const known = (overrides) =>
    delegatedClaims({ oid: oidFor('known-person'), ...overrides })

  function get (url, headers) {
    return server.inject({ method: 'GET', url, headers })
  }

  describe('a valid delegated token', () => {
    test('reaches a route that needs a person, as that person', async () => {
      const { statusCode, result } = await get(
        '/probe/user',
        bearer(mintToken(known({ uti: 'token-7' })))
      )

      expect(statusCode).toBe(200)
      expect(result).toEqual({
        kind: 'user',
        userId: userIdFor('known-person'),
        oid: oidFor('known-person'),
        tid: TENANT_ID,
        azp: FRONTEND_CLIENT_ID,
        uti: 'token-7',
        email: 'default.person@defra.gov.uk',
        name: 'Default Person',
        isPlatformAdmin: false
      })
    })

    test('carries the Platform Admin role held in the database', async () => {
      const { result } = await get(
        '/probe/user',
        bearer(mintToken(delegatedClaims({ oid: oidFor('platform-admin') })))
      )

      expect(result.isPlatformAdmin).toBe(true)
    })

    test('reaches the catalogue too', async () => {
      const { statusCode } = await get(
        '/probe/catalogue',
        bearer(mintToken(known()))
      )

      expect(statusCode).toBe(200)
    })

    test('may arrive at sign-in before the person has a record', async () => {
      const { statusCode, result } = await get(
        '/probe/sign-in',
        bearer(mintToken(delegatedClaims({ oid: oidFor('new-person') })))
      )

      expect(statusCode).toBe(200)
      expect(result).toMatchObject({
        userId: null,
        oid: oidFor('new-person'),
        isPlatformAdmin: false
      })
    })

    test(
      'carries no token ID, email ' + 'or name the token does not ' + 'hold',
      async () => {
        const { result } = await get(
          '/probe/user',
          bearer(
            mintToken(known({ uti: undefined, email: undefined, name: 42 }))
          )
        )

        expect(result).toMatchObject({ uti: null, email: null, name: null })
      }
    )

    test('ignores an x-user-id header', async () => {
      const { result } = await get('/probe/user', {
        ...bearer(mintToken(known())),
        'x-user-id': userIdFor('platform-admin')
      })

      expect(result.userId).toBe(userIdFor('known-person'))
    })

    test('accepts the scheme in any case and several scopes', async () => {
      const { statusCode } = await get('/probe/user', {
        authorization: `bearer ${mintToken(known({ scp: 'Other.Read Portal.Access' }))}`
      })

      expect(statusCode).toBe(200)
    })
  })

  describe('the edges of what is accepted', () => {
    // Built when each test runs, so a slow run cannot age the times.
    test.each([
      [
        'a lifetime of exactly 2 hours',
        () => {
          const at = now()

          return { exp: at + 3600, iat: at - 3600 }
        }
      ],
      [
        'an expiry within the clock skew',
        () => ({ exp: now() - 30, iat: now() - 3000 })
      ],
      ['a start time within the clock skew', () => ({ nbf: now() + 30 })],
      ['an issue time within the clock skew', () => ({ iat: now() + 30 })],
      ['azpacr 1, a client secret', () => ({ azpacr: '1' })],
      ['an acct sent as the string 0', () => ({ acct: '0' })]
    ])('accepts %s', async (_name, overrides) => {
      const { statusCode } = await get(
        '/probe/user',
        bearer(mintToken(known(overrides())))
      )

      expect(statusCode).toBe(200)
    })
  })

  describe('a request that is refused', () => {
    function expectInvalidToken ({ statusCode, result, headers }) {
      expect(statusCode).toBe(401)
      expect(result.code).toBe('invalid-token')
      expect(headers['www-authenticate']).toContain('Bearer')
    }

    test('with no token says only that one is needed', async () => {
      const response = await get('/probe/user')

      expectInvalidToken(response)
      expect(response.headers['www-authenticate']).toBe(
        'Bearer realm="aip-portal"'
      )
    })

    test('with x-user-id and no token is still refused', async () => {
      const response = await get('/probe/user', {
        'x-user-id': userIdFor('known-person')
      })

      expectInvalidToken(response)
    })

    test.each([
      ['a token for the wrong scheme', { authorization: 'Basic dXNlcjpwYXNz' }],
      ['a header with two tokens', { authorization: 'Bearer abc def' }],
      ['a token that is not a JWT', { authorization: 'Bearer not-a-jwt' }],
      ['an empty bearer token', { authorization: 'Bearer ' }]
    ])('with %s', async (_name, headers) => {
      expectInvalidToken(await get('/probe/user', headers))
    })

    const badTokens = [
      [
        'a signature from a key the tenant does not publish',
        () => mintToken(known(), { key: unknownSigningKey })
      ],
      [
        'a key ID the tenant does not publish',
        () => mintToken(known(), { kid: 'unknown-key' })
      ],
      ['algorithm none', () => mintToken(known(), { alg: 'none' })],
      [
        'algorithm HS256 keyed with the public key',
        () => mintToken(known(), { alg: 'HS256' })
      ],
      [
        'the wrong issuer',
        () => mintToken(known({ iss: 'https://evil.example/v2.0' }))
      ],
      [
        'the wrong tenant',
        () => mintToken(known({ tid: oidFor('other-tenant') }))
      ],
      [
        'the wrong audience, an ID token for the frontend',
        () => mintToken(known({ aud: FRONTEND_CLIENT_ID }))
      ],
      ['a v1 token', () => mintToken(known({ ver: '1.0' }))],
      ['the wrong authorised party', () => mintToken(known({ azp: AUDIENCE }))],
      ['no authorised party', () => mintToken(known({ azp: undefined }))],
      ['a public client, azpacr 0', () => mintToken(known({ azpacr: '0' }))],
      ['no azpacr', () => mintToken(known({ azpacr: undefined }))],
      [
        'an expiry beyond the clock skew',
        () => mintToken(known({ exp: now() - 120, iat: now() - 3000 }))
      ],
      [
        'a start time beyond the clock skew',
        () => mintToken(known({ nbf: now() + 120 }))
      ],
      [
        'an issue time beyond the clock skew',
        () => mintToken(known({ iat: now() + 120 }))
      ],
      ['no expiry', () => mintToken(known({ exp: undefined }))],
      [
        'a lifetime of 2 hours and a second',
        () => mintToken(known({ iat: now() - 3600, exp: now() + 3601 }))
      ],
      ['a guest, acct 1', () => mintToken(known({ acct: 1 }))],
      ['no acct', () => mintToken(known({ acct: undefined }))],
      ['no idtyp', () => mintToken(known({ idtyp: undefined }))],
      ['idtyp user with no scope', () => mintToken(known({ scp: undefined }))],
      [
        'idtyp user with another scope',
        () => mintToken(known({ scp: 'Other.Scope' }))
      ],
      ['idtyp app with a scope', () => mintToken(known({ idtyp: 'app' }))],
      ['an oid that is not a GUID', () => mintToken(known({ oid: 'someone' }))],
      [
        'an oid in capitals',
        () => mintToken(known({ oid: oidFor('known-person').toUpperCase() }))
      ],
      [
        'a person with no record',
        () => mintToken(delegatedClaims({ oid: oidFor('never-signed-in') }))
      ]
    ]

    test.each(badTokens)('with %s', async (_name, token) => {
      const response = await get('/probe/user', bearer(token()))

      expectInvalidToken(response)
      expect(response.headers['www-authenticate']).toContain(
        'error="invalid_token"'
      )
    })

    // These routes need no person's record, so each token is refused for its
    // own claim and for no other reason.
    test.each([
      [
        'a person from another tenant',
        '/probe/sign-in',
        () => mintToken(delegatedClaims({ tid: oidFor('other-tenant') }))
      ],
      [
        'an application from another tenant',
        '/probe/catalogue',
        () => mintToken(appClaims({ tid: oidFor('other-tenant') }))
      ],
      [
        'an oid that is not a GUID',
        '/probe/sign-in',
        () => mintToken(delegatedClaims({ oid: 'someone' }))
      ],
      [
        'an oid in capitals',
        '/probe/sign-in',
        () =>
          mintToken(
            delegatedClaims({ oid: oidFor('new-person').toUpperCase() })
          )
      ]
    ])('with %s, where no record is needed', async (_name, url, token) => {
      expectInvalidToken(await get(url, bearer(token())))
    })

    test.each([
      ['a person', '/probe/sign-in', () => delegatedClaims()],
      ['an application', '/probe/catalogue', () => appClaims()]
    ])(
      'accepts %s of the right tenant on the same route',
      async (_name, url, claims) => {
        const { statusCode } = await get(url, bearer(mintToken(claims())))

        expect(statusCode).toBe(200)
      }
    )

    test('on a route that declares no access, whatever the token', async () => {
      expectInvalidToken(
        await get('/probe/undeclared', bearer(mintToken(known())))
      )
    })
  })

  describe("the frontend's own app-only token", () => {
    test('reads the catalogue as the application alone', async () => {
      const { statusCode, result } = await get(
        '/probe/catalogue',
        bearer(mintToken(appClaims({ uti: 'app-token-1' })))
      )

      expect(statusCode).toBe(200)
      expect(result).toEqual({
        kind: 'app',
        tid: TENANT_ID,
        azp: FRONTEND_CLIENT_ID,
        uti: 'app-token-1',
        userId: null,
        isPlatformAdmin: false
      })
    })

    test('carries no token ID the token does not hold', async () => {
      const { result } = await get(
        '/probe/catalogue',
        bearer(mintToken(appClaims({ uti: undefined })))
      )

      expect(result.uti).toBeNull()
    })

    test.each(['user', 'sign-in', 'team-member', 'undeclared'])(
      'is refused on /probe/%s',
      async (name) => {
        const response = await get(
          `/probe/${name}`,
          bearer(mintToken(appClaims()))
        )

        expect(response.statusCode).toBe(401)
        expect(response.result.code).toBe('invalid-token')
      }
    )

    test.each([
      ['with a scope', { scp: 'Portal.Access' }],
      ['with no idtyp', { idtyp: undefined }],
      ['for another client', { azp: AUDIENCE }],
      ['from a public client', { azpacr: '0' }],
      ['for the wrong audience', { aud: FRONTEND_CLIENT_ID }]
    ])('is refused on the catalogue %s', async (_name, overrides) => {
      const { statusCode } = await get(
        '/probe/catalogue',
        bearer(mintToken(appClaims(overrides)))
      )

      expect(statusCode).toBe(401)
    })
  })

  describe('the public routes', () => {
    test('/health takes no token', async () => {
      const { statusCode } = await get('/health')

      expect(statusCode).toBe(200)
    })

    test('a bad token on /health changes nothing', async () => {
      const { statusCode } = await get('/health', { authorization: 'Bearer x' })

      expect(statusCode).toBe(200)
    })
  })
})

describe('authentication at start-up', () => {
  afterEach(() => {
    nock.cleanAll()
    serveJwks()
  })

  test.each([
    ['an error from the key endpoint', (scope) => scope.reply(500, 'down')],
    ['no key it can use', (scope) => scope.reply(200, { keys: [] })],
    [
      'only a malformed key',
      (scope) =>
        scope.reply(200, { keys: [{ ...publicJwks().keys[0], e: 65537 }] })
    ],
    ['a connection that fails', (scope) => scope.replyWithError('refused')]
  ])('refuses to start with %s', async (_name, reply) => {
    nock.cleanAll()
    reply(nock(ENTRA_HOST).get(JWKS_PATH))

    const { createServer } = await import('../../../src/server.js')
    const server = await createServer()

    await expect(server.initialize()).rejects.toThrow()
    await server.stop({ timeout: 0 }).catch(() => {})
  })

  test('fetches the keys before it serves a request', async () => {
    nock.cleanAll()
    const keys = nock(ENTRA_HOST).get(JWKS_PATH).reply(200, publicJwks())

    const { createServer } = await import('../../../src/server.js')
    const server = await createServer()

    expect(keys.isDone()).toBe(false)

    await server.initialize()

    expect(keys.isDone()).toBe(true)
    await server.stop({ timeout: 0 })
  })
})

// Entra or the proxy may fail for a while after start-up. The last good keys
// keep verifying tokens until they expire, and the failure shows only in the
// logs: a refresh that fails must not drop them.
describe('authentication key refresh', () => {
  const SIX_MINUTES = 6 * 60 * 1000
  const TWENTY_FIVE_HOURS = 25 * 60 * 60 * 1000
  let server

  beforeEach(async () => {
    const { createServer } = await import('../../../src/server.js')

    server = await createServer()
    server.route({
      method: 'GET',
      path: '/probe/catalogue',
      options: { app: { access: ACCESS.catalogue } },
      handler: () => 'reached'
    })
    await server.initialize()
  })

  afterEach(async () => {
    vi.useRealTimers()
    nock.cleanAll()
    serveJwks()
    await server.stop({ timeout: 0 })
  })

  // Only the clock moves, and the token is minted after it has
  async function tokenAfter (milliseconds) {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + milliseconds })

    return mintToken(appClaims())
  }

  const get = (token) =>
    server.inject({
      method: 'GET',
      url: '/probe/catalogue',
      headers: { authorization: `Bearer ${token}` }
    })

  test(
    'keeps verifying tokens when ' + 'a refresh of stale keys fails',
    async () => {
      const token = await tokenAfter(SIX_MINUTES)
      nock.cleanAll()
      nock(ENTRA_HOST).get(JWKS_PATH).times(3).reply(503, 'down')

      expect((await get(token)).statusCode).toBe(200)
      expect((await get(token)).statusCode).toBe(200)
    }
  )

  test(
    'keeps verifying tokens when a ' + 'refresh holds only malformed ' + 'keys',
    async () => {
      const token = await tokenAfter(SIX_MINUTES)
      const [signing] = publicJwks().keys
      nock.cleanAll()
      nock(ENTRA_HOST)
        .get(JWKS_PATH)
        .times(3)
        .reply(200, { keys: [{ ...signing, e: 65537 }] })

      expect((await get(token)).statusCode).toBe(200)
      expect((await get(token)).statusCode).toBe(200)
    }
  )

  test(
    'refuses a token it has no key ' + 'for once the keys have expired',
    async () => {
      const token = await tokenAfter(TWENTY_FIVE_HOURS)
      nock.cleanAll()
      nock(ENTRA_HOST).get(JWKS_PATH).times(3).reply(503, 'down')

      expect((await get(token)).statusCode).not.toBe(200)
    }
  )

  test(
    'uses the keys it fetches ' + 'again when the endpoint ' + 'recovers',
    async () => {
      const token = await tokenAfter(SIX_MINUTES)
      nock.cleanAll()
      const keys = nock(ENTRA_HOST).get(JWKS_PATH).reply(200, publicJwks())

      expect((await get(token)).statusCode).toBe(200)
      expect(keys.isDone()).toBe(true)
    }
  )
})

// CDP gives every service a forward proxy through HTTPS_PROXY and no other
// route out. The key fetch must use it, or the backend cannot start there.
describe('authentication key fetch through the CDP proxy', () => {
  const connects = []
  let proxy

  beforeAll(async () => {
    proxy = http.createServer()
    proxy.on('connect', (request, socket) => {
      connects.push(request.url)
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    })
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  })

  afterAll(async () => {
    await new Promise((resolve) => proxy.close(resolve))
  })

  afterEach(() => {
    connects.length = 0
    vi.unstubAllEnvs()
    nock.activate()
    nock.cleanAll()
    serveJwks()
  })

  // nock replaces Node's request creation, which would hide the agent: a real
  // socket to the local proxy is the point of this test.
  async function startUp () {
    nock.cleanAll()
    nock.restore()
    vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${proxy.address().port}`)

    const { createServer } = await import('../../../src/server.js')
    const server = await createServer()

    await expect(server.initialize()).rejects.toThrow()
    await server.stop({ timeout: 0 }).catch(() => {})
  }

  test("asks the proxy to reach the tenant's key endpoint", async () => {
    await startUp()

    expect(connects).toEqual(['login.microsoftonline.com:443'])
  })
})
