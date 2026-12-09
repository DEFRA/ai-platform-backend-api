import Joi from 'joi'

import { ACCESS } from '../common/helpers/auth/access.js'
import { getLimits } from '../common/limits.js'

const limitsResponse = Joi.object({
  team: Joi.object({
    nameMax: Joi.number().integer().required(),
    descriptionMax: Joi.number().integer().required(),
    serviceCodePattern: Joi.string().required()
  }).required(),
  reasonMax: Joi.number().integer().required(),
  purposeMax: Joi.number().integer().required(),
  search: Joi.object({
    min: Joi.number().integer().required(),
    max: Joi.number().integer().required()
  }).required(),
  modelsPerRequest: Joi.number().integer().required(),
  research: Joi.object({
    credentialDays: Joi.number().integer().required(),
    renewalCap: Joi.number().integer().required()
  }).required()
})

const limits = [
  {
    method: 'GET',
    path: '/v1/limits',
    options: {
      app: { access: ACCESS.user },
      description:
        'The business-rule limits the portal shows and enforces (any ' +
        'signed-in person).',
      response: { schema: limitsResponse }
    },
    handler: (_request, h) => h.response(getLimits())
  },
  {
    method: 'GET',
    path: '/v1/limits/research',
    options: {
      app: { access: ACCESS.catalogue },
      description:
        'How many days a personal research key lasts, for the pages ' +
        'shown before sign-in (the frontend app-only token, or any ' +
        'signed-in person).',
      response: {
        schema: Joi.object({
          credentialDays: Joi.number().integer().required()
        })
      }
    },
    handler: (_request, h) =>
      h.response({ credentialDays: getLimits().research.credentialDays })
  }
]

export { limits }
