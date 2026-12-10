import { textOrNull } from '../../../../src/common/helpers/text-or-null.js'

describe('text or null', () => {
  test.each(['v0.1.0', '', 'a'.repeat(40)])('is the text %j', (value) => {
    expect(textOrNull(value)).toBe(value)
  })

  test.each([null, undefined, 5, true, {}, ['v0.1.0']])(
    'is null for %j, which is not text',
    (value) => {
      expect(textOrNull(value)).toBeNull()
    }
  )
})
