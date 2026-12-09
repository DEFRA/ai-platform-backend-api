import { config } from '../config.js'
import { createApimCredentialIssuer } from './azure/apim-credential-issuer.js'
import { AZURE_APIM } from './gateway-keys.js'
import { mockCredentialIssuer } from './mock-credential-issuer.js'

/**
 * @typedef {object} CredentialIssuerRegistry
 * @property {(
 *   model: object,
 *   tier?: string
 * ) => {
 *   issuerKey: string,
 *   issuer: import('./credential-issuer.js').CredentialIssuer
 * }} forModel
 * @property {(
 *   credential: object
 * ) => {
 *   issuerKey: string,
 *   issuer: import('./credential-issuer.js').CredentialIssuer
 * }} forCredential
 * @property {(tier: string) => boolean} isMockedFor - whether credentials for
 *   the tier are minted by the mock issuer
 */

function notEnabled (message) {
  const error = new Error(message)
  error.code = 'gateway-not-enabled'
  return error
}

/**
 * Creates a registry that resolves which `CredentialIssuer` handles a given
 * model or already-issued credential. Bedrock and direct APIs are hosting
 * platforms behind APIM, not gateways; the extension point is a new gateway,
 * which is one new adapter file plus one entry in `issuerFactories` below
 * keyed by the catalogue's gateway id - no change to `credential-service.js`.
 * @param {Record<string, import('./credential-issuer.js').CredentialIssuer>}
 *   issuersByKey
 * @param {'mock'|'live'} mode - `mock` forces the mock issuer for every model;
 *   `live` picks the issuer by the model's gateway
 * @param {string[]} [mockTiers] - tiers that use the mock issuer even in `live`
 *   mode
 * @returns {CredentialIssuerRegistry}
 */
function createCredentialIssuerRegistry (issuersByKey, mode, mockTiers = []) {
  function resolve (issuerKey) {
    const issuer = issuersByKey[issuerKey]

    if (!issuer) {
      throw notEnabled(
        `No credential issuer registered for issuerKey "${issuerKey}"`
      )
    }

    return { issuerKey, issuer }
  }

  function isMockedFor (tier) {
    return mode === 'mock' || mockTiers.includes(tier)
  }

  return {
    isMockedFor,
    // `mock` mode (local dev) never reaches a real gateway whatever the
    // model's gateway says, and neither does a tier listed in `mockTiers`;
    // otherwise the catalogue's gateway picks it. The team tier is OAuth
    // only and no gateway issues OAuth client secrets yet, so in `live`
    // mode only `mockTiers` can serve it - never a subscription key.
    forModel (model, tier) {
      if (isMockedFor(tier)) {
        return resolve('mock')
      }

      if (tier === 'team') {
        throw notEnabled('No gateway issues team OAuth credentials yet')
      }

      return resolve(model?.gateway)
    },
    // Lifecycle operations on an already-issued credential must use the
    // issuer that minted it, regardless of the current mode - this is
    // the whole reason `issuerKey` is persisted on the document.
    forCredential (credential) {
      return resolve(credential?.issuerKey ?? 'mock')
    }
  }
}

// Keyed by catalogue gateway id. Safe to construct even when mode is
// "mock" and the gateway's config is unset - clients are built lazily.
const issuerFactories = {
  [AZURE_APIM]: createApimCredentialIssuer
}

const configuredIssuers = { mock: mockCredentialIssuer }

for (const gateway of config.get('provisioning.gateways')) {
  configuredIssuers[gateway] = issuerFactories[gateway]?.()
}

// Credentials issued before the catalogue carried a gateway persisted this key.
configuredIssuers.azure = configuredIssuers[AZURE_APIM]

/**
 * The live registry, built from config at startup.
 * @type {CredentialIssuerRegistry}
 */
const credentialIssuerRegistry = createCredentialIssuerRegistry(
  configuredIssuers,
  config.get('provisioning.mode'),
  config.get('provisioning.mockTiers')
)

export { createCredentialIssuerRegistry, credentialIssuerRegistry }
