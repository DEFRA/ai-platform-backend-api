import { getLimits } from '../../../src/common/limits.js'
import { config } from '../../../src/config.js'

describe('the business limits', () => {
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

  test('publishes the service code pattern the team routes enforce', () => {
    const pattern = new RegExp(getLimits().team.serviceCodePattern)

    expect(pattern.test('a1B')).toBe(true)
    expect(pattern.test('AB')).toBe(false)
    expect(pattern.test('A-B')).toBe(false)
  })

  test('takes every other limit from the limits configuration', async () => {
    vi.resetModules()
    vi.stubEnv('LIMITS_TEAM_NAME_MAX', '40')
    vi.stubEnv('LIMITS_SEARCH_MIN', '3')
    vi.stubEnv('LIMITS_MODELS_PER_REQUEST', '10')

    const { getLimits: fresh } = await import('../../../src/common/limits.js')
    vi.unstubAllEnvs()

    expect(fresh().team.nameMax).toBe(40)
    expect(fresh().search.min).toBe(3)
    expect(fresh().modelsPerRequest).toBe(10)
  })
})
