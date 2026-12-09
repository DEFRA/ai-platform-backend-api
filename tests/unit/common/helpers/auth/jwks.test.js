import nock from 'nock'

import {
  SIGNING_ALGORITHMS,
  fetchSigningKeys,
  keyFor
} from '../../../../../src/common/helpers/auth/jwks.js'
import { KID, publicJwks } from '../../../../fixtures/portal-token.js'

const HOST = 'https://keys.example.test'
const PATH = '/keys'

describe('fetching signing keys', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test('returns the RSA signing keys, and only those', async () => {
    const [signing] = publicJwks().keys
    nock(HOST)
      .get(PATH)
      .reply(200, {
        keys: [
          signing,
          { ...signing, kid: 'encryption', use: 'enc' },
          { ...signing, kid: 'elliptic', kty: 'EC' },
          { ...signing, kid: '' },
          { ...signing, kid: 'no-modulus', n: undefined },
          { ...signing, kid: 'no-exponent', e: undefined },
          null
        ]
      })

    const keys = await fetchSigningKeys(`${HOST}${PATH}`)

    expect(keys.map(({ kid }) => kid)).toEqual([KID])
  })

  test(
    'drops an RSA key that createPublicKey cannot read, keeping the good ' +
      'one',
    async () => {
      const [signing] = publicJwks().keys
      nock(HOST)
        .get(PATH)
        .reply(200, {
          keys: [
            { ...signing, kid: 'numeric-exponent', e: 65537 },
            { ...signing, kid: 'numeric-modulus', n: 12345 },
            signing
          ]
        })

      const keys = await fetchSigningKeys(`${HOST}${PATH}`)

      expect(keys.map(({ kid }) => kid)).toEqual([KID])
    }
  )

  test('rejects a key set whose only keys are malformed', async () => {
    const [signing] = publicJwks().keys
    nock(HOST)
      .get(PATH)
      .reply(200, { keys: [{ ...signing, e: 65537 }] })

    await expect(fetchSigningKeys(`${HOST}${PATH}`)).rejects.toThrow(
      /no signing key/
    )
  })

  test(
    'reads a plain http address, ' + 'the local mock issuer, ' + 'directly',
    async () => {
      nock('http://localhost:3010').get('/jwks').reply(200, publicJwks())

      const keys = await fetchSigningKeys('http://localhost:3010/jwks')

      expect(keys).toHaveLength(1)
    }
  )

  test.each([
    ['an error status', (scope) => scope.reply(503, 'down'), /answered 503/],
    ['a redirect', (scope) => scope.reply(302, '', { location: '/x' }), /302/],
    ['a body that is not JSON', (scope) => scope.reply(200, 'oops'), /JSON/],
    ['no keys member', (scope) => scope.reply(200, {}), /no signing key/],
    [
      'only keys it cannot use',
      (scope) =>
        scope.reply(200, { keys: [{ kty: 'EC', use: 'sig', kid: 'a' }] }),
      /no signing key/
    ],
    [
      'a body over the limit',
      (scope) => scope.reply(200, 'x'.repeat(256 * 1024 + 1)),
      /too much/
    ],
    [
      'a connection that fails',
      (scope) => scope.replyWithError('refused'),
      /refused/
    ]
  ])('rejects %s', async (_name, reply, message) => {
    reply(nock(HOST).get(PATH))

    await expect(fetchSigningKeys(`${HOST}${PATH}`)).rejects.toThrow(message)
  })

  test('rejects an endpoint that does not answer in time', async () => {
    nock(HOST)
      .get(PATH)
      .reply(() => new Promise(() => {}))

    await expect(
      fetchSigningKeys(`${HOST}${PATH}`, { timeoutMs: 20 })
    ).rejects.toThrow()
  })
})

describe('finding a signing key', () => {
  const keys = publicJwks().keys

  test('names RS256 as the only algorithm the key may verify', () => {
    expect(SIGNING_ALGORITHMS).toEqual(['RS256'])
    expect(keyFor(keys, KID).algorithms).toEqual(['RS256'])
  })

  test('returns the public key and its ID', () => {
    const found = keyFor(keys, KID)

    expect(found.kid).toBe(KID)
    expect(found.key.type).toBe('public')
    expect(found.key.asymmetricKeyType).toBe('rsa')
  })

  test.each([
    ['a key ID the tenant does not publish', 'unknown-key'],
    ['no key ID', undefined]
  ])('returns nothing for %s', (_name, kid) => {
    expect(keyFor(keys, kid)).toBeUndefined()
  })
})
