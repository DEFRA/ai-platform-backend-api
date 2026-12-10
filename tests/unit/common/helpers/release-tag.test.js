import {
  RELEASE_TAG,
  compareReleases,
  isReleaseTag
} from '../../../../src/common/helpers/release-tag.js'

describe('release tags', () => {
  test.each(['v0.0.0', 'v0.14.0', 'v10.2.33'])('accepts %s', (tag) => {
    expect(isReleaseTag(tag)).toBe(true)
    expect(RELEASE_TAG.test(tag)).toBe(true)
  })

  test.each([
    'v01.2.3',
    'v1.2',
    '1.2.3',
    'v1.2.3-rc.1',
    'v1.2.3 ',
    'main',
    '0123456789abcdef0123456789abcdef01234567',
    '',
    null,
    undefined,
    42
  ])('refuses %s', (tag) => {
    expect(isReleaseTag(tag)).toBe(false)
  })

  test.each([
    ['v0.14.0', 'v0.15.0', -1],
    ['v0.15.0', 'v0.14.0', 1],
    ['v0.14.0', 'v0.14.0', 0],
    ['v1.0.0', 'v0.99.99', 1],
    ['v0.9.0', 'v0.10.0', -1],
    ['v0.14.1', 'v0.14.2', -1]
  ])('compares %s with %s by version, not by text', (a, b, sign) => {
    expect(Math.sign(compareReleases(a, b))).toBe(sign)
  })
})
