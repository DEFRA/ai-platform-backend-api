import { config } from '../config.js'

/** The longest team name. */
const TEAM_NAME_MAX = config.get('limits.team.nameMax')

/** The longest team description. */
const TEAM_DESCRIPTION_MAX = config.get('limits.team.descriptionMax')

/**
 * A service code is three letters or numbers, in any case. Fixed rather than
 * configurable: the team file's schema requires `^[A-Z0-9]{3}$` once the code
 * is stored upper, so a different pattern could never be accepted.
 */
const SERVICE_CODE_PATTERN = '^[A-Za-z0-9]{3}$'

/** The longest reason an admin or a credential reveal records. */
const REASON_MAX = config.get('limits.reasonMax')

/** The longest purpose given for a credential or a deployment request. */
const PURPOSE_MAX = config.get('limits.purposeMax')

/** The bounds of what a person types into a directory or admin search. */
const SEARCH_MIN = config.get('limits.searchMin')
const SEARCH_MAX = config.get('limits.searchMax')

/** The most models one request can ask for. */
const MODELS_PER_REQUEST_MAX = config.get('limits.modelsPerRequest')

/**
 * Every business-rule limit the portal shows or enforces, so the backend is
 * their single source. Each value comes from the `limits` and `research`
 * configuration, the same values the routes enforce.
 * @returns {{
 *   team:
 * { nameMax: number, descriptionMax: number, serviceCodePattern: string },
 *   reasonMax: number,
 *   purposeMax: number,
 *   search: { min: number, max: number },
 *   modelsPerRequest: number,
 *   research: { credentialDays: number, renewalCap: number }
 * }}
 */
function getLimits () {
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

export {
  TEAM_NAME_MAX,
  TEAM_DESCRIPTION_MAX,
  SERVICE_CODE_PATTERN,
  REASON_MAX,
  PURPOSE_MAX,
  SEARCH_MIN,
  SEARCH_MAX,
  MODELS_PER_REQUEST_MAX,
  getLimits
}
