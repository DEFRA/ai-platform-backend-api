import {
  FIXTURE_ENVIRONMENTS,
  FIXTURE_RELEASES,
  fixtureApplyOf,
  fixturePinOf
} from '#/adapters/fixtures/platform-fixtures.js'
import { orderOf } from '#/services/platform-order.js'

describe('#platform fixtures for the mock path', () => {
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

  test('give each release a distinct commit id of 40 hex characters, as a Git SHA is', () => {
    const shas = FIXTURE_RELEASES.map(({ sha }) => sha)

    expect(shas.every((sha) => /^[0-9a-f]{40}$/.test(sha))).toBe(true)
    expect(new Set(shas).size).toBe(shas.length)
  })

  test('pin Infradev to v0.14.0, a published release, with the release sha and a blob sha', () => {
    const { document, sha } = fixturePinOf('infradev')
    const release = FIXTURE_RELEASES.find(({ tag }) => tag === 'v0.14.0')

    expect(document).toMatchObject({
      schemaVersion: 1,
      environment: 'infradev',
      release: 'v0.14.0',
      sha: release.sha,
      previousRelease: null
    })
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
    expect(sha).not.toBe(release.sha)
  })

  test('hand out a new pin each time, so a caller cannot change the fixture', () => {
    fixturePinOf('infradev').document.release = 'v9.9.9'

    expect(fixturePinOf('infradev').document.release).toBe('v0.14.0')
  })

  test('have a pin and an apply for each fixture environment that agree, and none for another', () => {
    for (const { name } of FIXTURE_ENVIRONMENTS) {
      expect(fixtureApplyOf(name).release).toBe(
        fixturePinOf(name).document.release
      )
    }

    expect(fixturePinOf('sandbox')).toBeNull()
    expect(fixtureApplyOf('sandbox')).toBeNull()
  })

  test('let a local user see a rollback, an in-order forward step and, for QA, an out-of-order release', () => {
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
  })
})
