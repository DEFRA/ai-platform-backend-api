import {
  ClientAssertionCredential,
  ClientSecretCredential
} from '@azure/identity'
import { WebIdentityTokenProvider } from '@defra/hapi-auth-oidc'

import { createLogger } from '../../common/helpers/logging/logger.js'
import { config } from '../../config.js'

let cachedCredential = null

/**
 * Lazily builds the single credential for backend-to-Azure-ARM calls
 * (`armAuth.*` - a separate app registration from SSO's `azureAd.*` in the
 * frontend). Construction is deferred to first use so importing this module
 * is safe even when `PROVISIONING_MODE` is "mock" and `armAuth.*` is unset.
 * Isolated here, rather than inlined in `arm-client.js`, so swapping the
 * credential type is a one-line change; Phase 3's Key Vault adapter imports
 * this same module since the credential is shared across both Azure planes.
 *
 * `armAuth.authMethod` picks the credential type: "federated" exchanges a
 * short-lived AWS STS web identity token for an Entra token (every deployed
 * CDP environment - no client secret involved), "client-secret" is the local
 * dev fallback, since local has no AWS STS to federate from.
 * @param {Object} [deps]
 * @param {{ getCredentials: (logger: object) => Promise<string> }}
 *   [deps.tokenProvider] - injectable for tests, defaults to
 *   `WebIdentityTokenProvider`
 * @param {(
 *   opts: { audience: string[] }
 * ) => { getCredentials: (logger: object) => Promise<string> }}
 *   [deps.createWebIdentityTokenProvider] - factory seam so tests can assert
 *   the constructor args without faking the third-party type; defaults to the
 *   real `WebIdentityTokenProvider`
 * @returns {import('@azure/identity').TokenCredential}
 */
function getArmCredential ({
  tokenProvider,
  createWebIdentityTokenProvider = (opts) => new WebIdentityTokenProvider(opts)
} = {}) {
  if (!cachedCredential) {
    const authMethod = config.get('armAuth.authMethod')
    createLogger().info(
      { armAuth: { authMethod } },
      `Building ARM credential using "${authMethod}" auth`
    )

    if (authMethod === 'federated') {
      const provider =
        tokenProvider ??
        createWebIdentityTokenProvider({
          // AWS STS requires Audience as a list; a bare string is sent as an
          // empty/invalid member and rejected server-side ("Value null at
          // 'audience'").
          audience: [config.get('armAuth.federatedAudience')]
        })

      cachedCredential = new ClientAssertionCredential(
        config.get('armAuth.tenantId'),
        config.get('armAuth.clientId'),
        () => provider.getCredentials(createLogger())
      )
    } else {
      cachedCredential = new ClientSecretCredential(
        config.get('armAuth.tenantId'),
        config.get('armAuth.clientId'),
        config.get('armAuth.clientSecret')
      )
    }
  }

  return cachedCredential
}

export { getArmCredential }
