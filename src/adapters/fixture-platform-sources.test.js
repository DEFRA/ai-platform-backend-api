import {
  createFixtureEnvironmentRegistry,
  createFixtureReleaseSource
} from '#/adapters/fixture-platform-sources.js'
import { describeReleaseSourceContract } from '#/adapters/release-source-contract.js'

describeReleaseSourceContract('fixture', () => createFixtureReleaseSource())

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

  test('the release floor: releases from v0.15.0 accept pin schema 2, earlier ones accept schema 1 only', async () => {
    const source = createFixtureReleaseSource()

    for (const [tag, accepts] of [
      ['v0.16.0', true],
      ['v0.15.0', true],
      ['v0.14.0', false],
      ['v0.12.0', false]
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
