import {
  mockTenantResourceVerifier
} from '../../../src/adapters/mock-tenant-resource-verifier.js'
import {
  selectTenantResourceVerifier
} from '../../../src/adapters/tenant-resource-verifier-registry.js'

describe('the mock tenant resource verifier', () => {
  test('confirms any resources without calling Azure', async () => {
    await expect(
      mockTenantResourceVerifier.verify({
        environment: 'infradev',
        resources: null
      })
    ).resolves.toEqual({ verified: true })
  })
})

describe('selecting the tenant resource verifier', () => {
  const mock = { verify: async () => ({ verified: true }) }
  const live = { verify: async () => ({ verified: false }) }

  test('selects the verifier for the provisioning mode', () => {
    expect(selectTenantResourceVerifier({ mock, live }, 'mock')).toBe(mock)
    expect(selectTenantResourceVerifier({ mock, live }, 'live')).toBe(live)
  })

  test('refuses a mode it has no verifier for', () => {
    expect(() => selectTenantResourceVerifier({ mock }, 'live')).toThrow(
      'No tenant resource verifier for provisioning mode "live"'
    )
  })
})
