import { createCredentialIssuerRegistry } from '../../../src/adapters/credential-issuer-registry.js'

describe('the credential issuer registry', () => {
  const mockIssuer = { id: 'mock-issuer' }
  const azureIssuer = { id: 'azure-issuer' }
  const issuersByKey = {
    mock: mockIssuer,
    'azure-apim': azureIssuer,
    azure: azureIssuer
  }

  test('forModel throws a coded error for a model with no gateway', () => {
    const registry = createCredentialIssuerRegistry(issuersByKey, 'live')

    expect(() => registry.forModel({ slug: 'gpt-4o' })).toThrow(
      expect.objectContaining({ code: 'gateway-not-enabled' })
    )
  })

  test('forModel resolves the issuer registered for the model gateway', () => {
    const otherGatewayIssuer = { id: 'other-gateway-issuer' }
    const registry = createCredentialIssuerRegistry(
      { ...issuersByKey, 'aws-apigw': otherGatewayIssuer },
      'live'
    )

    expect(
      registry.forModel({ slug: 'gpt-4o', gateway: 'azure-apim' })
    ).toEqual({ issuerKey: 'azure-apim', issuer: azureIssuer })
    expect(registry.forModel({ slug: 'claude', gateway: 'aws-apigw' })).toEqual(
      { issuerKey: 'aws-apigw', issuer: otherGatewayIssuer }
    )
  })

  test(
    'forModel always resolves the mock issuer in mock mode, whatever the ' +
      'model gateway',
    () => {
      const registry = createCredentialIssuerRegistry(issuersByKey, 'mock')

      expect(
        registry.forModel({ slug: 'gpt-4o', gateway: 'azure-apim' })
      ).toEqual({ issuerKey: 'mock', issuer: mockIssuer })
    }
  )

  test(
    'forModel resolves the mock issuer only for a tier listed in ' +
      'mockTiers, even in live mode',
    () => {
      const registry = createCredentialIssuerRegistry(issuersByKey, 'live', [
        'team'
      ])
      const model = { slug: 'gpt-4o', gateway: 'azure-apim' }

      expect(registry.forModel(model, 'team')).toEqual({
        issuerKey: 'mock',
        issuer: mockIssuer
      })
      expect(registry.forModel(model, 'research')).toEqual({
        issuerKey: 'azure-apim',
        issuer: azureIssuer
      })
    }
  )

  test('isMockedFor is true for every tier in mock mode', () => {
    const registry = createCredentialIssuerRegistry(issuersByKey, 'mock')

    expect(registry.isMockedFor('team')).toBe(true)
    expect(registry.isMockedFor('research')).toBe(true)
  })

  test(
    'isMockedFor is true only for a ' +
      'tier listed in mockTiers in live ' +
      'mode',
    () => {
      const registry = createCredentialIssuerRegistry(issuersByKey, 'live', [
        'team'
      ])

      expect(registry.isMockedFor('team')).toBe(true)
      expect(registry.isMockedFor('research')).toBe(false)
    }
  )

  test(
    'forModel never sends the OAuth-only team tier to a gateway that ' +
      'issues subscription keys',
    () => {
      const registry = createCredentialIssuerRegistry(issuersByKey, 'live')

      expect(() =>
        registry.forModel({ slug: 'gpt-4o', gateway: 'azure-apim' }, 'team')
      ).toThrow(
        expect.objectContaining({
          code: 'gateway-not-enabled',
          message: 'No gateway issues team OAuth credentials yet'
        })
      )
    }
  )

  test(
    'forModel throws a coded error ' + 'for a gateway that is not ' + 'enabled',
    () => {
      const registry = createCredentialIssuerRegistry(issuersByKey, 'live')

      expect(() =>
        registry.forModel({ slug: 'claude', gateway: 'aws-apigw' })
      ).toThrow(
        expect.objectContaining({
          code: 'gateway-not-enabled',
          message: 'No credential issuer registered for issuerKey "aws-apigw"'
        })
      )
    }
  )

  test(
    'forCredential resolves by the stored issuerKey, regardless of the ' +
      'mode',
    () => {
      const registry = createCredentialIssuerRegistry(issuersByKey, 'live')

      expect(registry.forCredential({ issuerKey: 'mock' })).toEqual({
        issuerKey: 'mock',
        issuer: mockIssuer
      })
      expect(registry.forCredential({ issuerKey: 'azure' })).toEqual({
        issuerKey: 'azure',
        issuer: azureIssuer
      })
    }
  )

  test(
    'forCredential falls back to "mock" for a legacy credential with no ' +
      'issuerKey',
    () => {
      const registry = createCredentialIssuerRegistry(issuersByKey, 'live')

      expect(registry.forCredential({})).toEqual({
        issuerKey: 'mock',
        issuer: mockIssuer
      })
    }
  )

  test('throws for an unregistered issuerKey', () => {
    const registry = createCredentialIssuerRegistry(issuersByKey, 'live')

    expect(() => registry.forCredential({ issuerKey: 'bedrock' })).toThrow(
      'No credential issuer registered for issuerKey "bedrock"'
    )
  })
})
