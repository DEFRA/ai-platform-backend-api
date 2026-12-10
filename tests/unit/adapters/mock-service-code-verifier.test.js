describe('the mock service code verifier', () => {
  let mockServiceCodeVerifier
  let config
  let knownCodesBefore

  beforeAll(async () => {
    // Dynamic import needed due to config being updated by vitest-mongodb
    ;({ mockServiceCodeVerifier } =
      await import('../../../src/adapters/mock-service-code-verifier.js'))
    ;({ config } = await import('../../../src/config.js'))
    knownCodesBefore = config.get('serviceCode.knownCodes')
  })

  afterEach(() => {
    config.set('serviceCode.knownCodes', knownCodesBefore)
  })

  test('verifies nothing while no codes are published', async () => {
    await expect(mockServiceCodeVerifier.verify('ABC')).resolves.toEqual({
      verified: false,
      source: null
    })
  })

  test('verifies a code the environment has been told about', async () => {
    config.set('serviceCode.knownCodes', ['aip', 'XYZ'])

    await expect(mockServiceCodeVerifier.verify('AIP')).resolves.toEqual({
      verified: true,
      source: 'known-codes'
    })
    await expect(mockServiceCodeVerifier.verify('ZZZ')).resolves.toEqual({
      verified: false,
      source: null
    })
  })
})
