import {
  FIXTURE_ENVIRONMENTS,
  FIXTURE_PIN_SETTINGS,
  FIXTURE_RELEASES,
  FIXTURE_SETTINGS_RELEASES,
  fixtureApplyOf,
  fixturePinOf
} from '../../../../src/adapters/fixtures/platform-fixtures.js'
import { compareReleases } from '../../../../src/common/helpers/release-tag.js'
import { orderOf } from '../../../../src/services/platform-order.js'

const PAGE_OF_SIX = 6

describe('platform fixtures for the mock path', () => {
  test('offer more than one page of 6 releases, newest first', () => {
    const tags = FIXTURE_RELEASES.map(({ tag }) => tag)

    expect(tags.length).toBeGreaterThanOrEqual(7)
    expect(new Set(tags).size).toBe(tags.length)
    expect(FIXTURE_RELEASES.map(({ publishedAt }) => publishedAt)).toEqual(
      FIXTURE_RELEASES.map(({ publishedAt }) => publishedAt)
        .sort()
        .reverse()
    )
  })

  test(
    'give each release a distinct commit id of 40 hex characters, as a ' +
      'Git SHA is',
    () => {
      const shas = FIXTURE_RELEASES.map(({ sha }) => sha)

      expect(shas.every((sha) => /^[0-9a-f]{40}$/.test(sha))).toBe(true)
      expect(new Set(shas).size).toBe(shas.length)
    }
  )

  test(
    'pin Infradev to v0.14.0, a published release, with the release sha ' +
      'and a blob sha, at schema 2 with the settings release it holds and ' +
      'its commit',
    () => {
      const { document, sha } = fixturePinOf('infradev')
      const release = FIXTURE_RELEASES.find(({ tag }) => tag === 'v0.14.0')
      const settings = FIXTURE_SETTINGS_RELEASES.find(
        ({ tag }) => tag === FIXTURE_PIN_SETTINGS.infradev
      )

      expect(document).toMatchObject({
        schemaVersion: 2,
        environment: 'infradev',
        release: 'v0.14.0',
        sha: release.sha,
        previousRelease: null,
        settings: settings.tag,
        settingsSha: settings.sha,
        previousSettings: null
      })
      expect(sha).toMatch(/^[0-9a-f]{40}$/)
      expect(sha).not.toBe(release.sha)
    }
  )

  test(
    'pin QA at schema 1, so a local user also sees an environment with no ' +
      'settings pinned yet',
    () => {
      const { document } = fixturePinOf('qa')

      expect(document.schemaVersion).toBe(1)
      expect(document).not.toHaveProperty('settings')
      expect(document).not.toHaveProperty('settingsSha')
      expect(fixtureApplyOf('qa').settings).toBeNull()
      expect(fixtureApplyOf('qa').settingsSha).toBeNull()
    }
  )

  test(
    'hand out a new pin each time, so ' + 'a caller cannot change the fixture',
    () => {
      fixturePinOf('infradev').document.release = 'v9.9.9'

      expect(fixturePinOf('infradev').document.release).toBe('v0.14.0')
    }
  )

  test(
    'have a pin and an apply for each fixture environment that agree, and ' +
      'none for another',
    () => {
      for (const { name } of FIXTURE_ENVIRONMENTS) {
        expect(fixtureApplyOf(name).release).toBe(
          fixturePinOf(name).document.release
        )
        expect(fixtureApplyOf(name).settings).toBe(
          fixturePinOf(name).document.settings ?? null
        )
        expect(fixtureApplyOf(name).settingsSha).toBe(
          fixturePinOf(name).document.settingsSha ?? null
        )
      }

      expect(fixturePinOf('sandbox')).toBeNull()
      expect(fixtureApplyOf('sandbox')).toBeNull()
    }
  )

  test(
    'hold realistic settings releases: v0.1.0 to v0.12.0, one version for ' +
      'the repository, distinct, a commit of 40 hex characters each, newest ' +
      'first by version and by date',
    () => {
      const tags = FIXTURE_SETTINGS_RELEASES.map(({ tag }) => tag)
      const shas = FIXTURE_SETTINGS_RELEASES.map(({ sha }) => sha)
      const times = FIXTURE_SETTINGS_RELEASES.map(
        ({ publishedAt }) => publishedAt
      )

      expect(tags[0]).toBe('v0.12.0')
      expect(tags.at(-1)).toBe('v0.1.0')
      expect(new Set(tags).size).toBe(tags.length)
      expect(shas.every((sha) => /^[0-9a-f]{40}$/.test(sha))).toBe(true)
      expect(new Set(shas).size).toBe(shas.length)
      expect(times).toEqual([...times].sort().reverse())
      expect(
        tags.every(
          (tag, at) => at === 0 || compareReleases(tags[at - 1], tag) > 0
        )
      ).toBe(true)
      expect(
        FIXTURE_SETTINGS_RELEASES.every(
          ({ publishedAt }) =>
            new Date(publishedAt).toISOString() === publishedAt
        )
      ).toBe(true)
    }
  )

  test(
    'pin Infradev at a settings release with newer and older releases ' +
      'around it, past the first page of 6, so a local user can deploy ' +
      'newer and earlier settings',
    () => {
      const at = FIXTURE_SETTINGS_RELEASES.findIndex(
        ({ tag }) => tag === FIXTURE_PIN_SETTINGS.infradev
      )

      expect(FIXTURE_SETTINGS_RELEASES.length).toBeGreaterThan(PAGE_OF_SIX)
      expect(at).toBeGreaterThan(0)
      expect(FIXTURE_SETTINGS_RELEASES.length - at - 1).toBeGreaterThan(0)
    }
  )

  test(
    'let a local user see a rollback, an in-order forward step and, for ' +
      'QA, an out-of-order release',
    () => {
      const infradev = { running: 'v0.14.0', promotesFrom: null }
      const qa = {
        running: 'v0.13.0',
        promotesFrom: 'infradev',
        sourceRunning: 'v0.14.0'
      }

      expect(orderOf({ ...infradev, release: 'v0.13.1' })).toBe('rollback')
      expect(orderOf({ ...infradev, release: 'v0.16.0' })).toBe('in-order')
      expect(orderOf({ ...qa, release: 'v0.15.0' })).toBe('out-of-order')
      expect(orderOf({ ...qa, release: 'v0.14.0' })).toBe('in-order')
      expect(orderOf({ ...qa, release: 'v0.12.0' })).toBe('rollback')
    }
  )
})
