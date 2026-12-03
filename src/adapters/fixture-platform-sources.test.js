import {
  createFixtureEnvironmentRegistry,
  createFixtureReleaseSource,
  createFixtureSettingsSource
} from '#/adapters/fixture-platform-sources.js'
import {
  FIXTURE_PIN_SETTINGS,
  FIXTURE_SETTINGS,
  fixtureSettingsOf
} from '#/adapters/fixtures/platform-fixtures.js'
import { describeReleaseSourceContract } from '#/adapters/release-source-contract.js'
import { describeSettingsSourceContract } from '#/adapters/settings-source-contract.js'

describeReleaseSourceContract('fixture', () => createFixtureReleaseSource())
describeSettingsSourceContract('fixture', () => createFixtureSettingsSource())

describe('#fixture settings source', () => {
  test('lists, for an environment, the commits that changed the shared paths and its own folder, and not another environment’s', async () => {
    const source = createFixtureSettingsSource()
    const { commits: infradev } = await source.listSettings('infradev', 600)
    const { commits: qa } = await source.listSettings('qa', 600)
    const only = (scope) =>
      FIXTURE_SETTINGS.filter((commit) => commit.scope === scope).map(
        ({ sha }) => sha
      )

    expect(infradev.map(({ sha }) => sha)).toEqual(
      expect.arrayContaining(only('infradev'))
    )
    expect(infradev.map(({ sha }) => sha)).not.toEqual(
      expect.arrayContaining(only('qa'))
    )
    expect(qa.map(({ sha }) => sha)).toEqual(expect.arrayContaining(only('qa')))
    expect(infradev.length).toBeGreaterThan(6)
    expect(qa.length).toBeGreaterThan(0)
  })

  test('offers Infradev’s pinned commit with commits newer and older than it, past the first page of 6', async () => {
    const { commits } = await createFixtureSettingsSource().listSettings(
      'infradev',
      600
    )
    const at = commits.findIndex(
      ({ sha }) => sha === FIXTURE_PIN_SETTINGS.infradev
    )

    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(commits.length - 1)
    expect(commits.length).toBeGreaterThan(6)
  })

  test('lists only the shared commits for an environment with no folder of its own', async () => {
    const { commits, hasMore } =
      await createFixtureSettingsSource().listSettings('sandbox', 600)
    const shared = FIXTURE_SETTINGS.filter(({ scope }) =>
      ['global', 'registry'].includes(scope)
    ).map(({ sha }) => sha)

    expect(commits.map(({ sha }) => sha)).toEqual(shared)
    expect(hasMore).toBe(false)
  })

  test('reads, and puts on main, a commit that changed none of the paths (the head of main, Q4 A)', async () => {
    const source = createFixtureSettingsSource()
    const head = FIXTURE_SETTINGS.find(({ scope }) => !scope)
    const { commits } = await source.listSettings('infradev', 600)

    expect(commits.some(({ sha }) => sha === head.sha)).toBe(false)
    await expect(source.getCommit(head.sha)).resolves.toEqual({
      sha: head.sha,
      committedAt: head.committedAt,
      title: head.title
    })
    await expect(source.isOnMain(head.sha)).resolves.toBe(true)
  })

  test('a commit of a fixture environment is listed for it', () => {
    expect(
      fixtureSettingsOf('qa').every(({ scope }) =>
        ['global', 'registry', 'qa'].includes(scope)
      )
    ).toBe(true)
  })

  test('hands out copies, so a caller cannot change the fixture', async () => {
    const source = createFixtureSettingsSource()
    const first = (await source.listSettings('infradev', 6)).commits[0]
    const title = first.title

    first.title = 'changed'

    expect((await source.listSettings('infradev', 6)).commits[0].title).toBe(
      title
    )
    expect((await source.getCommit(first.sha)).title).toBe(title)
  })
})

describe('#fixture environment registry', () => {
  test('names each environment with what it promotes from, as copies', async () => {
    const registry = createFixtureEnvironmentRegistry()
    const entries = await registry.getEnvironments()

    expect(entries).toEqual([
      { name: 'infradev', promotesFrom: null },
      { name: 'qa', promotesFrom: 'infradev' }
    ])

    entries[0].promotesFrom = 'qa'

    expect((await registry.getEnvironments())[0].promotesFrom).toBeNull()
  })
})

describe('#fixture platform sources', () => {
  test('the release source hands out copies, so a caller cannot change the fixture', async () => {
    const source = createFixtureReleaseSource()
    const [first] = await source.listReleases()

    first.tag = 'v9.9.9'

    expect((await source.listReleases())[0].tag).toBe('v0.16.0')
  })

  test('the release floor: releases from v0.10.0 accept pin schema 2, earlier ones accept schema 1 only', async () => {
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
  })

  test('a tag that is not a fixture release accepts no schema', async () => {
    await expect(
      createFixtureReleaseSource().acceptsPinSchema('v9.9.9', 1)
    ).resolves.toBe(false)
  })
})
