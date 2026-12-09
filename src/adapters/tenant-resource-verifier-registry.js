import { config } from '../config.js'
import {
  createArmTenantResourceVerifier
} from './azure/arm-tenant-resource-verifier.js'
import { mockTenantResourceVerifier } from './mock-tenant-resource-verifier.js'

/**
 * Picks the `TenantResourceVerifier` for a provisioning mode, the same switch
 * the credential issuer and vault use: `mock` never calls Azure, `live`
 * reads ARM.
 * @param {Record<
 *   'mock'|'live',
 *   import('./tenant-resource-verifier.js').TenantResourceVerifier
 * >} verifiersByMode
 * @param {'mock'|'live'} mode
 * @returns {import('./tenant-resource-verifier.js').TenantResourceVerifier}
 */
function selectTenantResourceVerifier (verifiersByMode, mode) {
  const verifier = verifiersByMode[mode]

  if (!verifier) {
    throw new Error(
      `No tenant resource verifier for provisioning mode "${mode}"`
    )
  }

  return verifier
}

/**
 * The live verifier, chosen from `PROVISIONING_MODE` at startup. The ARM
 * client is built lazily, so this is safe with ARM config unset in mock mode.
 * @type {import('./tenant-resource-verifier.js').TenantResourceVerifier}
 */
const tenantResourceVerifier = selectTenantResourceVerifier(
  {
    mock: mockTenantResourceVerifier,
    live: createArmTenantResourceVerifier()
  },
  config.get('provisioning.mode')
)

export { selectTenantResourceVerifier, tenantResourceVerifier }
