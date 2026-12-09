import { config } from '#/config.js'
import { mockCredentialVault } from '#/adapters/mock-credential-vault.js'
import { createKeyVaultCredentialVault } from '#/adapters/azure/key-vault-credential-vault.js'
import { AZURE_APIM } from '#/adapters/gateway-keys.js'

/**
 * Creates a `CredentialVault` that stores each secret in the vault that
 * belongs to the gateway which minted the credential. Every call carries the
 * credential's `issuerKey` (mock, azure-apim, ...), so a mock-issued secret
 * stays in the mock vault even after switching to live. Every live secret
 * goes to Key Vault; adding a gateway is one entry in `vaultFactories` below.
 * @param {Record<string, import('#/adapters/credential-vault.js').CredentialVault>} vaultsByKey
 * @returns {import('#/adapters/credential-vault.js').CredentialVault}
 */
export function createCredentialVaultRegistry (vaultsByKey) {
  function resolve (issuerKey = 'mock') {
    const vault = vaultsByKey[issuerKey]

    if (!vault) {
      const error = new Error(
        `No credential vault registered for issuerKey "${issuerKey}"`
      )
      error.code = 'gateway-not-enabled'
      throw error
    }

    return vault
  }

  return {
    put: async (params) => resolve(params.issuerKey).put(params),
    get: async (params) => resolve(params.issuerKey).get(params),
    remove: async (params) => resolve(params.issuerKey).remove(params),
    updateExpiry: async (params) =>
      resolve(params.issuerKey).updateExpiry(params)
  }
}

// Keyed by catalogue gateway id. Safe to construct with no environment
// configured - the vault is resolved per call from the credential's own
// environment, and its client is built lazily on first use.
const vaultFactories = new Map([
  [AZURE_APIM, () => createKeyVaultCredentialVault()]
])

const configuredVaults = { mock: mockCredentialVault }

for (const gateway of config.get('provisioning.gateways')) {
  configuredVaults[gateway] = vaultFactories.get(gateway)?.()
}

// Credentials issued before the catalogue carried a gateway persisted this key.
configuredVaults.azure = configuredVaults[AZURE_APIM]

/**
 * The live vault, routing by each credential's `issuerKey`.
 * @type {import('#/adapters/credential-vault.js').CredentialVault}
 */
export const credentialVault = createCredentialVaultRegistry(configuredVaults)
