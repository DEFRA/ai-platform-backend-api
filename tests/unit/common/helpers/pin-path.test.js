import {
  environmentOfPinPath,
  isPinPath,
  pinPathOf
} from '../../../../src/common/helpers/pin-path.js'

describe('pin paths', () => {
  test('is environments/{env}/platform.json', () => {
    expect(pinPathOf('infradev')).toBe('environments/infradev/platform.json')
  })

  test(
    'names the environment of a pin path, and no environment for any ' +
      'other path',
    () => {
      expect(environmentOfPinPath(pinPathOf('qa'))).toBe('qa')
      expect(environmentOfPinPath('environments/qa/alpha.json')).toBeNull()
      expect(environmentOfPinPath('environments/qa/x/platform.json')).toBeNull()
      expect(environmentOfPinPath(undefined)).toBeNull()
      expect(environmentOfPinPath(null)).toBeNull()
    }
  )

  test('knows a pin path from any other', () => {
    expect(isPinPath(pinPathOf('qa'))).toBe(true)
    expect(isPinPath('environments/qa/research.json')).toBe(false)
    expect(isPinPath(undefined)).toBe(false)
  })
})
