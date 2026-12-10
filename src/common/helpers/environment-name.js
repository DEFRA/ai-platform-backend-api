import Joi from 'joi'

/**
 * An environment name as the environment registry and the team file schema
 * spell it: a letter, then letters and digits, 2 to 16 characters.
 */
const ENVIRONMENT_NAME_PATTERN = /^[a-z][a-z0-9]{1,15}$/

/**
 * Whether a value is an environment name: a string of that shape, so it is
 * safe to use in a query, a file path or an artifact name.
 * @param {unknown} value
 * @returns {boolean}
 */
function isEnvironmentName (value) {
  return typeof value === 'string' && ENVIRONMENT_NAME_PATTERN.test(value)
}

/**
 * An environment name as the environment registry and the team file schema
 * spell it (`ENVIRONMENT_NAME_PATTERN`). Which names this portal instance
 * offers is configuration, never part of this shape. Joi schemas are
 * immutable, so a route adds `.required()` or `.optional()` to it.
 */
const environmentName = Joi.string().pattern(ENVIRONMENT_NAME_PATTERN)

export {
  ENVIRONMENT_NAME_PATTERN,
  isEnvironmentName,
  environmentName
}
