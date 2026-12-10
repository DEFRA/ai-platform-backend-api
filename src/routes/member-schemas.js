import Joi from 'joi'

import { entraIdField } from '../common/helpers/entra-id.js'
import { SEARCH_MAX, SEARCH_MIN } from '../common/limits.js'

// What an Admin types to find a person in the directory.

/** The roles a member can hold, always stated on an add. */
const memberRoleField = Joi.string().valid('admin', 'user')

/** `Idempotency-Key`, a version 4 UUID; other transport headers are allowed. */
const idempotentHeaders = Joi.object({
  'idempotency-key': Joi.string().guid({ version: 'uuidv4' }).required()
}).unknown(true)

/** The body of a directory search a team's members can be added from. */
const personSearchPayload = Joi.object({
  search: Joi.string().trim().min(SEARCH_MIN).max(SEARCH_MAX).required()
}).unknown(false)

/** The body of an add: the person by Entra object ID, and their role. */
const addMemberPayload = Joi.object({
  oid: entraIdField.required(),
  role: memberRoleField.required()
}).unknown(false)

export {
  memberRoleField,
  idempotentHeaders,
  personSearchPayload,
  addMemberPayload
}
