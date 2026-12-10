import Ajv2020 from 'ajv/dist/2020.js'

const ajv = new Ajv2020({ strict: false })

/**
 * The most compiled rules kept. A release's `schemaVersion` rule rarely
 * changes, so a few distinct ones cover every release; past the limit the
 * cache is emptied, so memory stays bounded whatever GitHub serves.
 */
const MAX_COMPILED_RULES = 100

// Ajv keeps every schema it compiles, keyed by the schema object, and never
// lets one go; every read of a release builds a new object. So a rule is
// compiled once per distinct text and kept here, and Ajv's own cache is
// emptied with this one.
const validators = new Map()

function validatorFor (rule) {
  const key = JSON.stringify(rule)

  if (validators.has(key)) {
    return validators.get(key)
  }

  if (validators.size >= MAX_COMPILED_RULES) {
    validators.clear()
    ajv.removeSchema()
  }

  let validator = null

  try {
    validator = ajv.compile(rule)
  } catch {
    // A rule that cannot be compiled accepts nothing, and is remembered so.
  }

  validators.set(key, validator)

  return validator
}

/** The pin schema that carries `settings` and `previousSettings`. */
const SETTINGS_PIN_SCHEMA = 2

/**
 * Whether a release's `schemas/pin.schema.json` accepts a `schemaVersion`:
 * the `schemaVersion` property's own schema (a `const`, an `enum`, a range)
 * is asked, so the answer follows the schema and not a guess at its wording.
 * A schema that cannot be read this way accepts nothing. Each distinct rule is
 * compiled once and kept (up to `MAX_COMPILED_RULES`), not on every call.
 * @param {unknown} schema - the parsed `pin.schema.json`
 * @param {number} version - a pin `schemaVersion`
 * @returns {boolean}
 */
function acceptsSchemaVersion (schema, version) {
  const rule = schema?.properties?.schemaVersion

  if (typeof rule !== 'object' || rule === null) {
    return false
  }

  return validatorFor(rule)?.(version) ?? false
}

export {
  MAX_COMPILED_RULES,
  SETTINGS_PIN_SCHEMA,
  acceptsSchemaVersion
}
