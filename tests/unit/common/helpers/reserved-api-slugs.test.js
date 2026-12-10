import {
  isReservedApiSlug,
  isReservedTeamSlug
} from '../../../../src/common/helpers/reserved-api-slugs.js'
import { config } from '../../../../src/config.js'

describe('checking a reserved API slug', () => {
  test('reserves the Research tier, by name', () => {
    expect(isReservedApiSlug('research')).toBe(true)
  })

  test('reserves whichever API the research tier is configured on', () => {
    const configured = config.get('apim.researchApiId')

    config.set('apim.researchApiId', 'shared-research')

    try {
      expect(isReservedApiSlug('shared-research')).toBe(true)
    } finally {
      config.set('apim.researchApiId', configured)
    }
  })

  test.each(['flood', 'research-2', 'my-research', ''])(
    'leaves %j to a team',
    (slug) => {
      expect(isReservedApiSlug(slug)).toBe(false)
    }
  )
})

describe('checking a reserved team slug', () => {
  test.each(['new', 'research'])('reserves %j', (slug) => {
    expect(isReservedTeamSlug(slug)).toBe(true)
  })

  test.each(['flood', 'new-2', 'renew', ''])('leaves %j to a team', (slug) => {
    expect(isReservedTeamSlug(slug)).toBe(false)
  })
})
