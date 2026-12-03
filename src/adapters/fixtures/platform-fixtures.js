import { createHash } from 'node:crypto'

// What the mock orchestrator serves for the platform: no network, so local
// development and the journey tests have releases to choose from.

/** The first fixture release whose pin schema accepts schema 2 (the floor). */
export const FIXTURE_FIRST_PIN_SCHEMA_2 = 'v0.10.0'

/** The fixture environments and what each promotes from (the registry). */
export const FIXTURE_ENVIRONMENTS = Object.freeze([
  Object.freeze({ name: 'infradev', promotesFrom: null }),
  Object.freeze({ name: 'qa', promotesFrom: 'infradev' })
])

const SHA_LENGTH = 40

// A stand-in commit id: 40 hex characters, as a Git SHA is, from a SHA-256 so
// no weak hash is used (a fixture, not a security control).
function shaOf(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, SHA_LENGTH)
}

function sha(tag) {
  return shaOf(`ai-platform-infra ${tag}`)
}

// Ten releases, newest first: more than one page of 6, so a local user sees
// Show more, with Infradev's pin (v0.14.0) in the middle, so there are
// releases to deploy forward and to roll back to.
/** @type {readonly import('#/adapters/release-source.js').Release[]} */
export const FIXTURE_RELEASES = Object.freeze(
  [
    ['v0.16.0', '2026-11-20T10:00:00.000Z'],
    ['v0.15.0', '2026-11-10T10:00:00.000Z'],
    ['v0.14.0', '2026-11-01T09:00:00.000Z'],
    ['v0.13.1', '2026-10-20T10:00:00.000Z'],
    ['v0.13.0', '2026-10-12T10:00:00.000Z'],
    ['v0.12.0', '2026-10-01T10:00:00.000Z'],
    ['v0.11.0', '2026-09-22T10:00:00.000Z'],
    ['v0.10.0', '2026-09-08T10:00:00.000Z'],
    ['v0.9.0', '2026-08-25T10:00:00.000Z'],
    ['v0.8.0', '2026-08-11T10:00:00.000Z']
  ].map(([tag, publishedAt]) =>
    Object.freeze({ tag, sha: sha(tag), publishedAt })
  )
)

// The commits on `main` of `ai-platform-environments` the mock serves, newest
// first, with the path each changed (`scope`: the shared `global.tfvars.json`,
// `registry.json`, or one environment's folder; none for a commit that changed
// none of them, the head of `main`): twelve for Infradev and nine for QA, so a
// local user sees Show more settings, and settings newer and older than the
// pin. Dates are fixed, so a local database and the journey tests read the same.
const SETTINGS_COMMITS = [
  [null, '2026-11-25T08:00:00.000Z', 'docs: update the repository README'],
  [
    'infradev',
    '2026-11-24T09:15:00.000Z',
    'feat: raise the Infradev gpt-4o capacity to 80'
  ],
  [
    'global',
    '2026-11-22T16:40:00.000Z',
    'feat: add the shared monitoring alert rules'
  ],
  [
    'qa',
    '2026-11-20T11:05:00.000Z',
    'feat: add the embedding model to the QA environment'
  ],
  [
    'infradev',
    '2026-11-18T14:30:00.000Z',
    'fix: route Infradev research traffic through the new subnet'
  ],
  [
    'registry',
    '2026-11-15T10:00:00.000Z',
    'feat: let QA promote from Infradev'
  ],
  ['global', '2026-11-12T13:20:00.000Z', 'chore: standardise the cost tags'],
  [
    'infradev',
    '2026-11-09T08:45:00.000Z',
    'feat: turn on content filtering in Infradev'
  ],
  ['qa', '2026-11-05T15:10:00.000Z', 'chore: lower the QA quota to 20'],
  [
    'global',
    '2026-11-02T10:30:00.000Z',
    'chore: raise the monthly budget alert threshold'
  ],
  [
    'infradev',
    '2026-10-28T12:00:00.000Z',
    'feat: add the gpt-4o-mini deployment to Infradev'
  ],
  ['registry', '2026-10-24T09:00:00.000Z', 'feat: register the QA environment'],
  ['global', '2026-10-20T17:25:00.000Z', 'chore: pin the provider versions'],
  [
    'infradev',
    '2026-10-15T11:40:00.000Z',
    'feat: add the Infradev environment parameters'
  ],
  [
    'global',
    '2026-10-12T09:10:00.000Z',
    'feat: add the first global parameters'
  ]
]

/**
 * @typedef {object} FixtureSettingsCommit
 * @property {string} sha - 40 hex characters
 * @property {string} committedAt - ISO time
 * @property {string} title
 * @property {string|undefined} scope - `global`, `registry` or an environment name; none for a commit that changed none of those paths
 */

/** @type {readonly FixtureSettingsCommit[]} */
export const FIXTURE_SETTINGS = Object.freeze(
  SETTINGS_COMMITS.map(([scope, committedAt, title]) =>
    Object.freeze({
      sha: shaOf(`ai-platform-environments ${title}`),
      committedAt,
      title,
      ...(scope && { scope })
    })
  )
)

// The settings each fixture environment holds in its pin: Infradev's is in the
// middle of its list (three newer commits, eight older), QA's pin is schema 1
// and holds none.
const FIXTURE_PIN_SETTINGS_TITLES = Object.freeze({
  infradev: 'feat: let QA promote from Infradev'
})

/** The settings commit each fixture environment's pin holds, or none. */
export const FIXTURE_PIN_SETTINGS = Object.freeze(
  Object.fromEntries(
    Object.entries(FIXTURE_PIN_SETTINGS_TITLES).map(([environment, title]) => [
      environment,
      FIXTURE_SETTINGS.find((commit) => commit.title === title).sha
    ])
  )
)

/**
 * The fixture settings commits that changed what an environment is built
 * from: the shared paths and its own folder, newest first.
 * @param {string} environment
 * @returns {FixtureSettingsCommit[]}
 */
export function fixtureSettingsOf(environment) {
  return FIXTURE_SETTINGS.filter(
    ({ scope }) =>
      scope === 'global' || scope === 'registry' || scope === environment
  )
}

// What the mock reads as `main` and the last platform apply for a fresh local
// database, before any portal deployment: Infradev on v0.14.0 (the first
// environment, no `promotesFrom`) and QA, when it is configured, on v0.13.0
// (behind Infradev, so v0.15.0 and v0.16.0 are out of order for it and
// v0.12.0 and earlier are rollbacks). A pin or an apply the mock makes
// supersedes them.
const FIXTURE_PIN_TAGS = Object.freeze({
  infradev: ['v0.14.0', '2026-11-02T10:00:00.000Z'],
  qa: ['v0.13.0', '2026-10-21T10:00:00.000Z']
})

/**
 * The platform pin the mock serves for an environment until the mock commits
 * one, and its blob SHA: Infradev's is schema 2 with the settings commit
 * `FIXTURE_PIN_SETTINGS` names, QA's is schema 1, as `main` holds a pin not
 * yet moved to schema 2.
 * @param {string} environment
 * @returns {{document: object, sha: string}|null} null for an environment with no fixture
 */
export function fixturePinOf(environment) {
  const entry = FIXTURE_PIN_TAGS[environment]

  if (!entry) {
    return null
  }

  const [tag, deployedAt] = entry
  const settings = FIXTURE_PIN_SETTINGS[environment]

  return {
    document: {
      schemaVersion: settings ? 2 : 1,
      environment,
      release: tag,
      sha: sha(tag),
      previousRelease: null,
      requestedBy: 'fixture',
      requestedAt: deployedAt,
      ...(settings && { settings, previousSettings: null })
    },
    sha: sha(`${environment} pin ${tag}`)
  }
}

/**
 * The latest platform apply the mock reports for an environment until the
 * mock makes one: what the fixture pin runs, the settings commit it read
 * (null for a schema 1 pin) and when it was applied.
 * @param {string} environment
 * @returns {{release: string, settings: string|null, deployedAt: string}|null}
 */
export function fixtureApplyOf(environment) {
  const entry = FIXTURE_PIN_TAGS[environment]

  return entry
    ? {
        release: entry[0],
        settings: FIXTURE_PIN_SETTINGS[environment] ?? null,
        deployedAt: entry[1]
      }
    : null
}
