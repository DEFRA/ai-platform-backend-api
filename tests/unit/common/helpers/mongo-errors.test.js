import {
  isDuplicateKeyError
} from '../../../../src/common/helpers/mongo-errors.js'

describe('detecting a duplicate key error', () => {
  test('recognises MongoDB code 11000', () => {
    expect(isDuplicateKeyError({ code: 11000 })).toBe(true)
  })

  test('is false for any other error, or none', () => {
    expect(isDuplicateKeyError({ code: 121 })).toBe(false)
    expect(isDuplicateKeyError(new Error('boom'))).toBe(false)
    expect(isDuplicateKeyError(undefined)).toBe(false)
  })
})
