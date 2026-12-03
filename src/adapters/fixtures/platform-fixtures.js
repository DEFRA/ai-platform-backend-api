import { createHash } from 'node:crypto'

// What the mock orchestrator serves for the platform: no network, so local
// development and the journey tests have releases to choose from.

/** The first fixture release whose pin schema accepts schema 2 (the floor). */
export const FIXTURE_FIRST_PIN_SCHEMA_2 = 'v0.15.0'

/** The fixture environments and what each promotes from (the registry). */
export const FIXTURE_ENVIRONMENTS = Object.freeze([
  Object.freeze({ name: 'infradev', promotesFrom: null }),
  Object.freeze({ name: 'qa', promotesFrom: 'infradev' })
])

const SHA_LENGTH = 40

// A stand-in commit id: 40 hex characters, as a Git SHA is, from a SHA-256 so
// no weak hash is used (a fixture, not a security control).
function sha(tag) {
  return createHash('sha256')
    .update(`ai-platform-infra ${tag}`)
    .digest('hex')
    .slice(0, SHA_LENGTH)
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
 * one: pin schema 1, as `main` holds it, and its blob SHA.
 * @param {string} environment
 * @returns {{document: object, sha: string}|null} null for an environment with no fixture
 */
export function fixturePinOf(environment) {
  const entry = FIXTURE_PIN_TAGS[environment]

  if (!entry) {
    return null
  }

  const [tag, deployedAt] = entry

  return {
    document: {
      schemaVersion: 1,
      environment,
      release: tag,
      sha: sha(tag),
      previousRelease: null,
      requestedBy: 'fixture',
      requestedAt: deployedAt
    },
    sha: sha(`${environment} pin ${tag}`)
  }
}

/**
 * The latest platform apply the mock reports for an environment until the
 * mock makes one: what the fixture pin runs, and when it was applied.
 * @param {string} environment
 * @returns {{release: string, deployedAt: string}|null}
 */
export function fixtureApplyOf(environment) {
  const entry = FIXTURE_PIN_TAGS[environment]

  return entry ? { release: entry[0], deployedAt: entry[1] } : null
}
