import {
  environmentName,
  isEnvironmentName
} from '../../../../src/common/helpers/environment-name.js'

describe('checking an environment name', () => {
  test.each(['infradev', 'qa', 'sandbox', 'e2', 'a'.repeat(16)])(
    'accepts %s',
    (name) => {
      expect(isEnvironmentName(name)).toBe(true)
    }
  )

  test.each([
    ['one character', 'a'],
    ['too long', 'a'.repeat(17)],
    ['upper case', 'QA'],
    ['a hyphen', 'pre-prod'],
    ['a leading digit', '1qa'],
    ['a slash', '../main'],
    ['a space', 'qa '],
    ['a new line', 'qa\n'],
    ['a number', 1],
    ['null', null],
    ['undefined', undefined],
    ['an object', { toString: () => 'qa' }],
    ['an array', ['qa']]
  ])('refuses %s', (_name, value) => {
    expect(isEnvironmentName(value)).toBe(false)
  })

  test('is the rule of the Joi environmentName', () => {
    expect(environmentName.validate('qa').error).toBeUndefined()
    expect(environmentName.validate('../main').error).toBeDefined()
  })
})
