import {
  ClientAssertionCredential,
  ClientSecretCredential
} from '@azure/identity'

describe('the ARM credential', () => {
  beforeEach(() => {
    vi.stubEnv('AZURE_ARM_TENANT_ID', 'test-tenant')
    vi.stubEnv('AZURE_ARM_CLIENT_ID', 'test-client')
    vi.stubEnv('AZURE_ARM_CLIENT_SECRET', 'test-secret')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test('returns the same cached credential instance across calls', async () => {
    // Dynamic import needed so this file's env vars are read by config.js
    // before it (and this module, which reads armAuth.* from it) first loads.
    const { getArmCredential } =
      await import('../../../../src/adapters/azure/azure-credential.js')

    expect(getArmCredential()).toBe(getArmCredential())
  })

  test('defaults to a ClientSecretCredential', async () => {
    vi.resetModules()
    const { getArmCredential } =
      await import('../../../../src/adapters/azure/azure-credential.js')

    expect(getArmCredential()).toBeInstanceOf(ClientSecretCredential)
  })
})

describe('the federated ARM credential', () => {
  beforeEach(() => {
    vi.stubEnv('AZURE_ARM_TENANT_ID', 'test-tenant')
    vi.stubEnv('AZURE_ARM_CLIENT_ID', 'test-client')
    vi.stubEnv('AZURE_ARM_AUTH_METHOD', 'federated')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test(
    'uses a ClientAssertionCredential ' +
      'backed by the AWS STS token ' +
      'provider',
    async () => {
      vi.resetModules()
      const { getArmCredential } =
        await import('../../../../src/adapters/azure/azure-credential.js')
      const tokenProvider = {
        getCredentials: vi.fn().mockResolvedValue('fake-jwt')
      }

      const credential = getArmCredential({ tokenProvider })

      expect(credential).toBeInstanceOf(ClientAssertionCredential)
    }
  )

  test(
    'the client assertion callback ' + 'delegates to the token provider',
    async () => {
      vi.resetModules()
      const { getArmCredential } =
        await import('../../../../src/adapters/azure/azure-credential.js')
      const tokenProvider = {
        getCredentials: vi.fn().mockResolvedValue('fake-jwt')
      }

      const credential = getArmCredential({ tokenProvider })
      const assertion = await credential.getAssertion()

      expect(assertion).toBe('fake-jwt')
      expect(tokenProvider.getCredentials).toHaveBeenCalled()
    }
  )

  test('still caches a single credential instance across calls', async () => {
    vi.resetModules()
    const { getArmCredential } =
      await import('../../../../src/adapters/azure/azure-credential.js')
    const tokenProvider = { getCredentials: vi.fn() }

    expect(getArmCredential({ tokenProvider })).toBe(
      getArmCredential({ tokenProvider })
    )
  })

  test(
    'defaults to the AWS STS WebIdentityTokenProvider when none is ' +
      'injected',
    async () => {
      vi.stubEnv('AZURE_ARM_FEDERATED_AUDIENCE', 'api://AzureADTokenExchange')
      vi.resetModules()
      const { getArmCredential } =
        await import('../../../../src/adapters/azure/azure-credential.js')

      expect(getArmCredential()).toBeInstanceOf(ClientAssertionCredential)
    }
  )

  // Regression: AWS STS requires Audience as a list - passing the configured
  // string directly sent an invalid/empty Audience and broke federated auth in
  // every deployed environment. Asserts via the factory seam rather than
  // faking WebIdentityTokenProvider itself.
  test(
    'passes the configured federated audience to the token provider as a ' +
      'list',
    async () => {
      vi.stubEnv('AZURE_ARM_FEDERATED_AUDIENCE', 'api://AzureADTokenExchange')
      vi.resetModules()
      const { getArmCredential } =
        await import('../../../../src/adapters/azure/azure-credential.js')
      const createWebIdentityTokenProvider = vi
        .fn()
        .mockReturnValue({ getCredentials: vi.fn() })

      getArmCredential({ createWebIdentityTokenProvider })

      expect(createWebIdentityTokenProvider).toHaveBeenCalledWith({
        audience: ['api://AzureADTokenExchange']
      })
    }
  )
})
