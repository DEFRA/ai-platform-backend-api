import { config } from '#/config.js'

/** The longest team name. */
export const TEAM_NAME_MAX = 60

/** The longest team description. */
export const TEAM_DESCRIPTION_MAX = 500

/** A service code is three letters or numbers, in any case. */
export const SERVICE_CODE_PATTERN = '^[A-Za-z0-9]{3}$'

/** The longest reason an admin or a credential reveal records. */
export const REASON_MAX = 500

/** The longest purpose given for a credential or a deployment request. */
export const PURPOSE_MAX = 500

/** The bounds of what a person types into a directory or admin search. */
export const SEARCH_MIN = 2
export const SEARCH_MAX = 100

/**
 * The most models one request can ask for: a team file holds 20 deployments
 * (`team.schema.json`).
 */
export const MODELS_PER_REQUEST_MAX = 20

/**
 * Every business-rule limit the portal shows or enforces, so the backend is
 * their single source. The research values are read from config at call time.
 * @returns {{
 *   team: { nameMax: number, descriptionMax: number, serviceCodePattern: string },
 *   reasonMax: number,
 *   purposeMax: number,
 *   search: { min: number, max: number },
 *   modelsPerRequest: number,
 *   research: { credentialDays: number, renewalCap: number }
 * }}
 */
export function getLimits() {
  return {
    team: {
      nameMax: TEAM_NAME_MAX,
      descriptionMax: TEAM_DESCRIPTION_MAX,
      serviceCodePattern: SERVICE_CODE_PATTERN
    },
    reasonMax: REASON_MAX,
    purposeMax: PURPOSE_MAX,
    search: { min: SEARCH_MIN, max: SEARCH_MAX },
    modelsPerRequest: MODELS_PER_REQUEST_MAX,
    research: {
      credentialDays: config.get('research.credentialTtlDays'),
      renewalCap: config.get('research.renewalCap')
    }
  }
}
