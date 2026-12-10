import {
  convictValidateMongoUri
} from '../../../../../src/common/helpers/convict/validate-mongo-uri.js'

describe('validating the Mongo URI in config', () => {
  test('accepts a correct Mongo URI', () => {
    expect(() =>
      convictValidateMongoUri.validate('mongodb://127.0.0.1:27017')
    ).not.toThrow()
  })

  test('rejects an invalid Mongo URI', () => {
    expect(() =>
      convictValidateMongoUri.validate('incorrect-mongo-uri')
    ).toThrow()
  })
})
