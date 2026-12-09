import {
  FIXTURE_ENVIRONMENTS,
  FIXTURE_FIRST_PIN_SCHEMA_2,
  FIXTURE_RELEASES,
  FIXTURE_SETTINGS_RELEASES
} from '#/adapters/fixtures/platform-fixtures.js'
import { compareReleases } from '#/common/helpers/release-tag.js'

/**
 * The fixture `EnvironmentRegistry` for local development and tests: a fixed
 * list of environments and what each promotes from, with no network.
 * @returns {import('./environment-registry.js').EnvironmentRegistry}
 */
export function createFixtureEnvironmentRegistry () {
  return {
    async getEnvironments () {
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
export function createFixtureReleaseSource () {
  return {
    async listReleases () {
      return FIXTURE_RELEASES.map((release) => ({ ...release }))
    },

    async acceptsPinSchema (tag, schemaVersion) {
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

function toRelease ({ tag, sha, publishedAt }) {
  return { tag, sha, publishedAt }
}

/**
 * The fixture `SettingsSource` for local development and tests: the fixed list
 * of published settings releases of `ai-platform-environments`, newest first,
 * with no network, each on `main` (D16, D20, D23).
 * @returns {import('./release-source.js').SettingsSource}
 */
export function createFixtureSettingsSource () {
  return {
    async listReleases () {
      return FIXTURE_SETTINGS_RELEASES.map(toRelease)
    },

    async isOnMain (sha) {
      return FIXTURE_SETTINGS_RELEASES.some((release) => release.sha === sha)
    }
  }
}

/** The shared fixture settings source. */
export const fixtureSettingsSource = createFixtureSettingsSource()
