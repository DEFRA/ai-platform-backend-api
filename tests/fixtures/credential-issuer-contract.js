const MS_PER_DAY = 24 * 60 * 60 * 1000

// The contract says a hint is the last four characters of the secret, stated
// here independently so an adapter cannot pass by agreeing with itself.
const KEY_HINT_LENGTH = 4

/**
 * Shared `CredentialIssuer` contract suite, run against every adapter (mock
 * and the nocked Azure APIM adapter) so a new provider's Liskov substitution
 * is enforced by an executable test, not asserted in prose. Asserts the
 * output shape every adapter must produce for the same inputs: `keyHint` is
 * always the last four characters of the secret, `revoke` is idempotent,
 * and every method echoes back the `externalId` it was given.
 * @param {string} gatewayName
 * @param
 *   {() => import('../../src/adapters/credential-issuer.js').CredentialIssuer}
 *   createIssuer
 * @param {{issueParams?: object}} [options]
 */
function describeCredentialIssuerContract (
  gatewayName,
  createIssuer,
  options = {}
) {
  const issueParams = {
    userId: 'contract-user-1',
    modelSlug: 'gpt-4o',
    tier: 'research',
    teamId: null,
    environment: 'infradev',
    ...options.issueParams
  }
  const { environment } = issueParams

  describe(`CredentialIssuer contract: ${gatewayName}`, () => {
    test(
      'issue returns an externalId, a secret, a matching keyHint and an ' +
        'expiresAt',
      async () => {
        const issued = await createIssuer().issue(issueParams)

        expect(issued.externalId).toEqual(expect.any(String))
        expect(issued.secret).toEqual(expect.any(String))
        expect(issued.keyHint).toBe(issued.secret.slice(-KEY_HINT_LENGTH))
        expect(issued.expiresAt).toEqual(expect.any(String))
      }
    )

    test(
      'issue accepts an optional displayName and returns the same shape, ' +
        'the externalId being the link to the provider identity',
      async () => {
        const issued = await createIssuer().issue({
          ...issueParams,
          displayName: 'local-dev'
        })

        expect(issued.externalId).toEqual(expect.any(String))
        expect(issued.keyHint).toBe(issued.secret.slice(-KEY_HINT_LENGTH))
        expect(issued).not.toHaveProperty('displayName')
      }
    )

    test(
      'rotate returns a new secret for the same externalId, with a ' +
        'matching keyHint',
      async () => {
        const issuer = createIssuer()
        const issued = await issuer.issue(issueParams)
        const rotated = await issuer.rotate({
          externalId: issued.externalId,
          environment
        })

        expect(rotated.externalId).toBe(issued.externalId)
        expect(rotated.keyHint).toBe(rotated.secret.slice(-KEY_HINT_LENGTH))
      }
    )

    test('renew and suspend echo the externalId they were given', async () => {
      const issuer = createIssuer()
      const issued = await issuer.issue(issueParams)

      await expect(
        issuer.renew({
          externalId: issued.externalId,
          expiresAt: new Date(Date.now() + MS_PER_DAY).toISOString(),
          environment
        })
      ).resolves.toMatchObject({ externalId: issued.externalId })
      await expect(
        issuer.suspend({ externalId: issued.externalId, environment })
      ).resolves.toMatchObject({ externalId: issued.externalId })
    })

    test('revoke is idempotent - calling it twice does not throw', async () => {
      const issuer = createIssuer()
      const issued = await issuer.issue(issueParams)

      await expect(
        issuer.revoke({ externalId: issued.externalId, environment })
      ).resolves.toMatchObject({ externalId: issued.externalId })
      await expect(
        issuer.revoke({ externalId: issued.externalId, environment })
      ).resolves.toMatchObject({ externalId: issued.externalId })
    })

    test('findStraySubscriptions resolves to a list', async () => {
      await expect(
        createIssuer().findStraySubscriptions({ environment })
      ).resolves.toEqual(expect.any(Array))
    })
  })
}

export {
  describeCredentialIssuerContract
}
