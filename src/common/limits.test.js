import { config } from '#/config.js'
import { getLimits } from '#/common/limits.js'

describe('#getLimits', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('returns the business-rule limits as a plain object', () => {
    expect(getLimits()).toEqual({
      team: {
        nameMax: 60,
        descriptionMax: 500,
        serviceCodePattern: '^[A-Za-z0-9]{3}$'
      },
      reasonMax: 500,
      purposeMax: 500,
      search: { min: 2, max: 100 },
      modelsPerRequest: 20,
      research: {
        credentialDays: config.get('research.credentialTtlDays'),
        renewalCap: config.get('research.renewalCap')
      }
    })
  })

  test('reads the research values from config at call time', () => {
    const values = {
      'research.credentialTtlDays': 14,
      'research.renewalCap': 5
    }

    vi.spyOn(config, 'get').mockImplementation((key) => values[key])

    expect(getLimits().research).toEqual({ credentialDays: 14, renewalCap: 5 })
  })
})
