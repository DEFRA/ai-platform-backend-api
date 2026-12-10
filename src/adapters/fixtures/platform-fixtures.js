import { createHash } from 'node:crypto'

// What the mock orchestrator serves for the platform: no network, so local
// development and the journey tests have releases to choose from.

/** The first fixture release whose pin schema accepts schema 2 (the floor). */
const FIXTURE_FIRST_PIN_SCHEMA_2 = 'v0.10.0'

/** The fixture environments and what each promotes from (the registry). */
const FIXTURE_ENVIRONMENTS = Object.freeze([
  Object.freeze({ name: 'infradev', promotesFrom: null }),
  Object.freeze({ name: 'qa', promotesFrom: 'infradev' })
])

const SHA_LENGTH = 40

// A stand-in commit id: 40 hex characters, as a Git SHA is, from a SHA-256 so
// no weak hash is used (a fixture, not a security control).
function shaOf (text) {
  return createHash('sha256').update(text).digest('hex').slice(0, SHA_LENGTH)
}

function sha (tag) {
  return shaOf(`ai-platform-infra ${tag}`)
}

// Ten releases, newest first: more than one page of 6, so a local user sees
// Show more, with Infradev's pin (v0.14.0) in the middle, so there are
// releases to deploy forward and to roll back to.
/** @type {readonly import('../release-source.js').Release[]} */
const FIXTURE_RELEASES = Object.freeze(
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

// The published settings releases of `ai-platform-environments` the mock
// serves (D16, D17: one version for the repository, release-please from
// v0.1.0), newest first: twelve, so a local user sees Show more settings, with
// Infradev's pin in the middle, so there are settings newer and older than it
// to choose. The drafts and pre-releases a repository may also hold are not
// listed: a source returns published releases only. Dates are fixed, so a
// local database and the journey tests read the same.
/** @type {readonly import('../release-source.js').Release[]} */
const FIXTURE_SETTINGS_RELEASES = Object.freeze(
  [
    ['v0.12.0', '2026-11-24T09:15:00.000Z'],
    ['v0.11.0', '2026-11-20T11:05:00.000Z'],
    ['v0.10.0', '2026-11-15T10:00:00.000Z'],
    ['v0.9.0', '2026-11-09T08:45:00.000Z'],
    ['v0.8.0', '2026-11-05T15:10:00.000Z'],
    ['v0.7.0', '2026-11-02T10:30:00.000Z'],
    ['v0.6.0', '2026-10-28T12:00:00.000Z'],
    ['v0.5.0', '2026-10-24T09:00:00.000Z'],
    ['v0.4.0', '2026-10-20T17:25:00.000Z'],
    ['v0.3.0', '2026-10-17T11:40:00.000Z'],
    ['v0.2.0', '2026-10-14T14:30:00.000Z'],
    ['v0.1.0', '2026-10-12T09:10:00.000Z']
  ].map(([tag, publishedAt]) =>
    Object.freeze({
      tag,
      sha: shaOf(`ai-platform-environments ${tag}`),
      publishedAt
    })
  )
)

// The settings release each fixture environment holds in its pin: Infradev's
// is the fourth newest (three newer, eight older); QA's pin is schema 1 and
// holds none.
/** The settings release tag each fixture environment's pin holds, or none. */
const FIXTURE_PIN_SETTINGS = Object.freeze({ infradev: 'v0.9.0' })

function settingsShaOf (environment) {
  const tag = FIXTURE_PIN_SETTINGS[environment]

  return tag
    ? FIXTURE_SETTINGS_RELEASES.find((release) => release.tag === tag).sha
    : null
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
 * one, and its blob SHA: Infradev's is schema 2 with the settings release
 * `FIXTURE_PIN_SETTINGS` names and its commit, QA's is schema 1, as `main`
 * holds a pin not yet moved to schema 2.
 * @param {string} environment
 * @returns {{document: object, sha: string}|null} null for an environment with
 *   no fixture
 */
function fixturePinOf (environment) {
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
      ...(settings && {
        settings,
        settingsSha: settingsShaOf(environment),
        previousSettings: null
      })
    },
    sha: sha(`${environment} pin ${tag}`)
  }
}

/**
 * The latest platform apply the mock reports for an environment until the
 * mock makes one: what the fixture pin runs, the settings release it read and
 * that release's commit (both null for a schema 1 pin) and when it was
 * applied.
 * @param {string} environment
 * @returns {{
 *   release: string,
 *   settings: string|null,
 *   settingsSha: string|null,
 *   deployedAt: string
 * }|null}
 */
function fixtureApplyOf (environment) {
  const entry = FIXTURE_PIN_TAGS[environment]

  return entry
    ? {
        release: entry[0],
        settings: FIXTURE_PIN_SETTINGS[environment] ?? null,
        settingsSha: settingsShaOf(environment),
        deployedAt: entry[1]
      }
    : null
}

export {
  FIXTURE_FIRST_PIN_SCHEMA_2,
  FIXTURE_ENVIRONMENTS,
  FIXTURE_RELEASES,
  FIXTURE_SETTINGS_RELEASES,
  FIXTURE_PIN_SETTINGS,
  fixturePinOf,
  fixtureApplyOf
}
