import {
  createFixtureEnvironmentRegistry,
  createFixtureReleaseSource,
  createFixtureSettingsSource
} from '../../../src/adapters/fixture-platform-sources.js'
import {
  FIXTURE_PIN_SETTINGS,
  FIXTURE_SETTINGS_RELEASES
} from '../../../src/adapters/fixtures/platform-fixtures.js'
import { describeReleaseSourceContract } from '../../fixtures/release-source-contract.js'

describeReleaseSourceContract('fixture', () => createFixtureReleaseSource())
describeReleaseSourceContract(
  'settings, fixture',
  () => createFixtureSettingsSource(),
  { withPinSchema: false, withOnMain: true }
)

describe('fixture settings source', () => {
  test(
    'lists the published settings releases of the repository, v0.12.0 to ' +
      'v0.1.0, with the commit of each',
    async () => {
      const releases = await createFixtureSettingsSource().listReleases()

      expect(releases).toEqual(FIXTURE_SETTINGS_RELEASES)
      expect(releases[0].tag).toBe('v0.12.0')
      expect(releases.at(-1).tag).toBe('v0.1.0')
    }
  )

  test(
    'offers Infradev’s pinned release with releases newer and older than ' +
      'it, past the first page of 6',
    async () => {
      const releases = await createFixtureSettingsSource().listReleases()
      const at = releases.findIndex(
        ({ tag }) => tag === FIXTURE_PIN_SETTINGS.infradev
      )

      expect(at).toBeGreaterThan(0)
      expect(at).toBeLessThan(releases.length - 1)
      expect(releases.length).toBeGreaterThan(6)
    }
  )

  test(
    'has a commit on main for every release and for none that is not a ' +
      'release',
    async () => {
      const source = createFixtureSettingsSource()

      for (const { sha } of FIXTURE_SETTINGS_RELEASES) {
        await expect(source.isOnMain(sha)).resolves.toBe(true)
      }

      await expect(source.isOnMain('e'.repeat(40))).resolves.toBe(false)
    }
  )

  test('is a release source with no pin schema to read', () => {
    expect(Object.keys(createFixtureSettingsSource()).sort()).toEqual([
      'isOnMain',
      'listReleases'
    ])
  })

  test('hands out copies, so a caller cannot change the fixture', async () => {
    const source = createFixtureSettingsSource()
    const [first] = await source.listReleases()

    first.tag = 'v9.9.9'

    expect((await source.listReleases())[0].tag).toBe('v0.12.0')
  })
})

describe('fixture environment registry', () => {
  test(
    'names each environment with ' + 'what it promotes from, as ' + 'copies',
    async () => {
      const registry = createFixtureEnvironmentRegistry()
      const entries = await registry.getEnvironments()

      expect(entries).toEqual([
        { name: 'infradev', promotesFrom: null },
        { name: 'qa', promotesFrom: 'infradev' }
      ])

      entries[0].promotesFrom = 'qa'

      expect((await registry.getEnvironments())[0].promotesFrom).toBeNull()
    }
  )
})

describe('fixture platform sources', () => {
  test(
    'the release source hands out copies, so a caller cannot change the ' +
      'fixture',
    async () => {
      const source = createFixtureReleaseSource()
      const [first] = await source.listReleases()

      first.tag = 'v9.9.9'

      expect((await source.listReleases())[0].tag).toBe('v0.16.0')
    }
  )

  test(
    'the release floor: releases from v0.10.0 accept pin schema 2, ' +
      'earlier ones accept schema 1 only',
    async () => {
      const source = createFixtureReleaseSource()

      for (const [tag, accepts] of [
        ['v0.16.0', true],
        ['v0.12.0', true],
        ['v0.10.0', true],
        ['v0.9.0', false],
        ['v0.8.0', false]
      ]) {
        await expect(source.acceptsPinSchema(tag, 2)).resolves.toBe(accepts)
        await expect(source.acceptsPinSchema(tag, 1)).resolves.toBe(true)
      }
    }
  )

  test('a tag that is not a fixture release accepts no schema', async () => {
    await expect(
      createFixtureReleaseSource().acceptsPinSchema('v9.9.9', 1)
    ).resolves.toBe(false)
  })
})
