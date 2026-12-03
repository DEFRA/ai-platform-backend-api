import { compareReleases } from '#/common/helpers/release-tag.js'
import {
  FIXTURE_ENVIRONMENTS,
  FIXTURE_FIRST_PIN_SCHEMA_2,
  FIXTURE_RELEASES,
  FIXTURE_SETTINGS,
  fixtureSettingsOf
} from '#/adapters/fixtures/platform-fixtures.js'

/**
 * The fixture `EnvironmentRegistry` for local development and tests: a fixed
 * list of environments and what each promotes from, with no network.
 * @returns {import('./environment-registry.js').EnvironmentRegistry}
 */
export function createFixtureEnvironmentRegistry() {
  return {
    async getEnvironments() {
      return FIXTURE_ENVIRONMENTS.map((entry) => ({ ...entry }))
    }
  }
}

/** The shared fixture environment registry. */
export const fixtureEnvironmentRegistry = createFixtureEnvironmentRegistry()

/**
 * The fixture `ReleaseSource` for local development and tests: a fixed list
 * of published releases, newest first, with no network. Every release accepts
 * pin schema 1; those from `FIXTURE_FIRST_PIN_SCHEMA_2` also accept schema 2.
 * @returns {import('./release-source.js').ReleaseSource}
 */
export function createFixtureReleaseSource() {
  return {
    async listReleases() {
      return FIXTURE_RELEASES.map((release) => ({ ...release }))
    },

    async acceptsPinSchema(tag, schemaVersion) {
      if (!FIXTURE_RELEASES.some((release) => release.tag === tag)) {
        return false
      }

      return (
        schemaVersion === 1 ||
        (schemaVersion === 2 &&
          compareReleases(tag, FIXTURE_FIRST_PIN_SCHEMA_2) >= 0)
      )
    }
  }
}

/** The shared fixture release source. */
export const fixtureReleaseSource = createFixtureReleaseSource()

function toCommit({ sha, committedAt, title }) {
  return { sha, committedAt, title }
}

/**
 * The fixture `SettingsSource` for local development and tests: a fixed list
 * of commits on `main` of `ai-platform-environments`, newest first, with no
 * network. An environment's list is the commits that changed the shared paths
 * and its own folder (`fixtureSettingsOf`); every fixture commit is on `main`,
 * including the head, which changed none of those paths.
 * @returns {import('./settings-source.js').SettingsSource}
 */
export function createFixtureSettingsSource() {
  return {
    async listSettings(environment, limit) {
      const commits = fixtureSettingsOf(environment)

      return {
        commits: commits.slice(0, limit).map(toCommit),
        hasMore: commits.length > limit
      }
    },

    async getCommit(sha) {
      const found = FIXTURE_SETTINGS.find((commit) => commit.sha === sha)

      return found ? toCommit(found) : null
    },

    async isOnMain(sha) {
      return FIXTURE_SETTINGS.some((commit) => commit.sha === sha)
    }
  }
}

/** The shared fixture settings source. */
export const fixtureSettingsSource = createFixtureSettingsSource()
