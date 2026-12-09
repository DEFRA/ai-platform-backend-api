import Boom from '@hapi/boom'
import Joi from 'joi'

import { statusCodes } from '../common/constants/status-codes.js'
import { ACCESS } from '../common/helpers/auth/access.js'
import {
  SERVICE_CODE_PATTERN,
  TEAM_DESCRIPTION_MAX,
  TEAM_NAME_MAX
} from '../common/limits.js'
import { searchTeamPeople, addMember } from '../services/team-people-service.js'
import {
  createTeam,
  listTeamsForUser,
  findTeamById,
  updateTeam,
  removeMember,
  setMemberRole
} from '../services/team-service.js'
import {
  addMemberPayload,
  idempotentHeaders,
  memberRoleField,
  personSearchPayload
} from './member-schemas.js'

// The published pattern, entered in any case and stored upper, which is the
// form the team file's schema requires.
const serviceCodeField = Joi.string()
  .trim()
  .pattern(new RegExp(SERVICE_CODE_PATTERN))
  .uppercase()

// Trimmed and optional; empty clears it.
const descriptionField = Joi.string().trim().max(TEAM_DESCRIPTION_MAX).allow('')

const MIN_NAME_LENGTH = 3
const idParam = Joi.object({ id: Joi.string().required() }).unknown(false)

const memberIdParam = Joi.object({
  id: Joi.string().required(),
  memberId: Joi.string().required()
}).unknown(false)

const teams = [
  {
    method: 'POST',
    path: '/v1/teams',
    options: {
      app: { access: ACCESS.user },
      validate: {
        headers: idempotentHeaders,
        payload: Joi.object({
          name: Joi.string()
            .trim()
            .min(MIN_NAME_LENGTH)
            .max(TEAM_NAME_MAX)
            .required(),
          serviceCode: serviceCodeField.required(),
          description: descriptionField.optional()
        }).unknown(false)
      }
    },
    handler: async (request, h) => {
      const idempotencyKey = request.headers['idempotency-key']
      const { name, serviceCode, description } = request.payload

      const { team, replay } = await createTeam(request.db, {
        name,
        serviceCode,
        description,
        actor: request.auth.credentials,
        idempotencyKey
      })

      const response = h.response({ team })

      if (!replay) {
        response.header('Location', `/v1/teams/${team._id}`)
      }

      return response.code(replay ? statusCodes.ok : statusCodes.created)
    }
  },
  {
    method: 'GET',
    path: '/v1/teams',
    options: { app: { access: ACCESS.user } },
    handler: async (request, h) => {
      const items = await listTeamsForUser(request.db, request.auth.credentials)

      return h.response({ items })
    }
  },
  {
    method: 'GET',
    path: '/v1/teams/{id}',
    options: {
      app: { access: ACCESS.teamMember },
      validate: { params: idParam }
    },
    handler: async (request, h) => {
      const result = await findTeamById(request.db, {
        id: request.params.id,
        actor: request.auth.credentials
      })

      if (!result) {
        return Boom.notFound()
      }

      return h.response(result)
    }
  },
  {
    method: 'PATCH',
    path: '/v1/teams/{id}',
    options: {
      app: { access: ACCESS.teamAdmin },
      validate: {
        params: idParam,
        payload: Joi.object({
          serviceCode: serviceCodeField,
          description: descriptionField
        })
          .or('serviceCode', 'description')
          .unknown(false)
      }
    },
    handler: async (request, h) => {
      const { team } = await updateTeam(request.db, {
        teamId: request.params.id,
        actor: request.auth.credentials,
        serviceCode: request.payload.serviceCode,
        description: request.payload.description
      })

      return h.response({ team })
    }
  },
  {
    method: 'POST',
    path: '/v1/teams/{id}/people/search',
    options: {
      app: { access: ACCESS.teamAdmin },
      validate: {
        params: idParam,
        payload: personSearchPayload
      }
    },
    handler: async (request, h) => {
      const { items } = await searchTeamPeople(request.db, {
        teamId: request.params.id,
        actor: request.auth.credentials,
        search: request.payload.search
      })

      return h.response({ items })
    }
  },
  {
    method: 'POST',
    path: '/v1/teams/{id}/members',
    options: {
      app: { access: ACCESS.teamAdmin },
      validate: {
        headers: idempotentHeaders,
        params: idParam,
        payload: addMemberPayload
      }
    },
    handler: async (request, h) => {
      const member = await addMember(request.db, {
        teamId: request.params.id,
        actor: request.auth.credentials,
        idempotencyKey: request.headers['idempotency-key'],
        oid: request.payload.oid,
        role: request.payload.role
      })

      return h
        .response({ member })
        .header('Location', `/v1/teams/${request.params.id}/members`)
        .code(statusCodes.created)
    }
  },
  {
    method: 'PATCH',
    path: '/v1/teams/{id}/members/{memberId}',
    options: {
      app: { access: ACCESS.teamAdmin },
      validate: {
        params: memberIdParam,
        payload: Joi.object({
          role: memberRoleField.required()
        }).unknown(false)
      }
    },
    handler: async (request, h) => {
      const { member } = await setMemberRole(request.db, request.locker, {
        teamId: request.params.id,
        actor: request.auth.credentials,
        memberId: request.params.memberId,
        role: request.payload.role
      })

      return h.response({ member })
    }
  },
  {
    method: 'DELETE',
    path: '/v1/teams/{id}/members/{memberId}',
    options: {
      app: { access: ACCESS.teamAdmin },
      validate: { params: memberIdParam }
    },
    handler: async (request, h) => {
      await removeMember(request.db, request.locker, {
        teamId: request.params.id,
        actor: request.auth.credentials,
        memberId: request.params.memberId
      })

      return h.response().code(statusCodes.noContent)
    }
  }
]

export {
  teams
}
