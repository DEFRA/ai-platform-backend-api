import Ajv2020 from 'ajv/dist/2020.js'

import {
  MAX_COMPILED_RULES,
  acceptsSchemaVersion
} from '../../../../src/common/helpers/pin-schema.js'

function pinSchema (schemaVersion) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { schemaVersion, release: { type: 'string' } }
  }
}

describe('accepting a schema version with compiled rules', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test(
    'compiles a rule once however often, and from however many parsed ' +
      'copies, it is asked (the memory does not grow on each read)',
    () => {
      const compile = vi.spyOn(Ajv2020.prototype, 'compile')

      for (let read = 0; read < 50; read += 1) {
        // Each read of a release parses its own copy of the file.
        const parsed = JSON.parse(
          JSON.stringify(pinSchema({ const: 2, description: 'asked often' }))
        )

        expect(acceptsSchemaVersion(parsed, 2)).toBe(true)
      }

      expect(compile).toHaveBeenCalledTimes(1)
    }
  )

  test(
    'remembers a rule that cannot be ' + 'compiled, and still answers false',
    () => {
      const compile = vi.spyOn(Ajv2020.prototype, 'compile')
      const broken = () => pinSchema({ type: 'no-such-type', title: 'broken' })

      expect(acceptsSchemaVersion(broken(), 2)).toBe(false)
      expect(acceptsSchemaVersion(broken(), 2)).toBe(false)
      expect(compile).toHaveBeenCalledTimes(1)
    }
  )

  test(
    'keeps a bounded number of rules: past the limit it starts again, and ' +
      'every answer stays right',
    () => {
      const rules = Array.from({ length: MAX_COMPILED_RULES + 5 }, (_, n) =>
        pinSchema({ const: 2, description: `rule ${n}` })
      )

      for (const schema of rules) {
        expect(acceptsSchemaVersion(schema, 2)).toBe(true)
        expect(acceptsSchemaVersion(schema, 1)).toBe(false)
      }

      const compile = vi.spyOn(Ajv2020.prototype, 'compile')

      // The first rule was dropped when the cache filled, so it is compiled
      // again.
      expect(acceptsSchemaVersion(rules[0], 2)).toBe(true)
      expect(compile).toHaveBeenCalledTimes(1)
      // The newest is still held.
      expect(acceptsSchemaVersion(rules.at(-1), 2)).toBe(true)
      expect(compile).toHaveBeenCalledTimes(1)
    }
  )
})

describe('accepting a schema version', () => {
  test.each([
    ['a const of 2', { const: 2 }, 2, true],
    ['a const of 1', { const: 1 }, 2, false],
    ['an enum of 1 and 2', { enum: [1, 2] }, 2, true],
    ['an enum of 1 only', { enum: [1] }, 2, false],
    ['a oneOf of two consts', { oneOf: [{ const: 1 }, { const: 2 }] }, 2, true],
    [
      'an integer from 1 to 2',
      { type: 'integer', minimum: 1, maximum: 2 },
      2,
      true
    ],
    ['an integer of 1 at most', { type: 'integer', maximum: 1 }, 2, false],
    ['schema 1 asked of a const of 1', { const: 1 }, 1, true]
  ])(
    '%s: version %i is accepted: %s',
    (_name, schemaVersion, version, expected) => {
      expect(acceptsSchemaVersion(pinSchema(schemaVersion), version)).toBe(
        expected
      )
    }
  )

  test.each([
    ['no schemaVersion property', { type: 'object', properties: {} }],
    ['no properties', { type: 'object' }],
    [
      'a schemaVersion that cannot compile',
      pinSchema({ type: 'no-such-type' })
    ],
    ['a string', 'not a schema'],
    ['null', null],
    ['an array', []]
  ])('is false, never a throw, for %s', (_name, schema) => {
    expect(acceptsSchemaVersion(schema, 2)).toBe(false)
  })
})
