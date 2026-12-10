import {
  isOutOfOrder,
  orderOf,
  ORDER,
  settingsOrderOf,
  settingsOrderOfChange
} from '../../../src/services/platform-order.js'

describe('the settings order of an entry', () => {
  test.each([
    // [name, settings, pinned, expected]
    ['earlier than the pin', 'v0.5.0', 'v0.7.0', 'rollback'],
    ['compared by version, not by text', 'v0.9.0', 'v0.10.0', 'rollback'],
    ['newer than the pin', 'v0.8.0', 'v0.7.0', 'in-order'],
    ['the pin itself', 'v0.7.0', 'v0.7.0', 'in-order'],
    ['a pin with no settings (schema 1)', 'v0.1.0', null, 'in-order'],
    ['a pin whose settings are not a tag', 'v0.1.0', 'a'.repeat(40), 'in-order']
  ])('%s', (_name, settings, pinned, expected) => {
    expect(settingsOrderOf({ settings, pinned })).toBe(expected)
  })

  test('is never out of order: settings have no promotesFrom', () => {
    expect(settingsOrderOf({ settings: 'v9.0.0', pinned: 'v0.1.0' })).toBe(
      ORDER.IN_ORDER
    )
  })
})

describe('the settings order of a change', () => {
  test.each([
    ['earlier settings than the ones replaced', 'v0.2.0', 'v0.3.0', 'rollback'],
    ['newer settings', 'v0.3.0', 'v0.2.0', 'in-order'],
    ['no settings replaced', 'v0.3.0', null, 'in-order'],
    [
      'a pin recorded before settings were chosen: none, not made up',
      null,
      null,
      null
    ],
    ['no settings but some replaced: none', null, 'v0.2.0', null]
  ])('%s', (_name, settings, previousSettings, expected) => {
    expect(settingsOrderOfChange({ settings, previousSettings })).toBe(expected)
  })
})

describe('detecting an out-of-order change', () => {
  test.each([
    // [name, release, promotesFrom, sourceRunning, expected]
    ['no promotesFrom, however new', 'v9.0.0', null, 'v0.1.0', false],
    ['no promotesFrom and nothing known', 'v0.15.0', null, null, false],
    ['the source runs this release', 'v0.14.0', 'infradev', 'v0.14.0', false],
    ['the source runs a later one', 'v0.14.0', 'infradev', 'v0.15.0', false],
    ['the source runs an earlier one', 'v0.15.0', 'infradev', 'v0.14.0', true],
    ['compared by version, not by text', 'v0.10.0', 'infradev', 'v0.9.0', true],
    ['the source runs nothing known', 'v0.15.0', 'infradev', null, true],
    [
      'the source runs a commit, which has applied no release',
      'v0.1.0',
      'infradev',
      'a'.repeat(40),
      true
    ]
  ])('%s', (_name, release, promotesFrom, sourceRunning, expected) => {
    expect(isOutOfOrder({ release, promotesFrom, sourceRunning })).toBe(
      expected
    )
  })

  test(
    'is what orderOf reports as out-of-order when the release is not a ' +
      'rollback, so the two cannot disagree',
    () => {
      const releases = ['v0.9.0', 'v0.10.0', 'v0.13.0', 'v0.14.0', 'v0.15.0']
      const sources = [null, 'v0.9.0', 'v0.14.0', 'a'.repeat(40)]

      for (const release of releases) {
        for (const sourceRunning of sources) {
          for (const promotesFrom of [null, 'infradev']) {
            const input = {
              release,
              running: null,
              promotesFrom,
              sourceRunning
            }

            expect(orderOf(input) === ORDER.OUT_OF_ORDER).toBe(
              isOutOfOrder(input)
            )
          }
        }
      }
    }
  )
})

describe('the order of a change', () => {
  test('exposes the three orders', () => {
    expect(ORDER).toEqual({
      IN_ORDER: 'in-order',
      ROLLBACK: 'rollback',
      OUT_OF_ORDER: 'out-of-order'
    })
  })

  test.each([
    // [name, release, running, promotesFrom, sourceRunning, expected]
    [
      'newer than what runs, nothing to promote from',
      'v0.15.0',
      'v0.14.0',
      null,
      null,
      'in-order'
    ],
    ['the release that runs', 'v0.14.0', 'v0.14.0', null, null, 'in-order'],
    ['earlier than what runs', 'v0.13.0', 'v0.14.0', null, null, 'rollback'],
    [
      'earlier by version, not by text',
      'v0.9.0',
      'v0.10.0',
      null,
      null,
      'rollback'
    ],
    [
      'no promotesFrom is never out of order, however new',
      'v9.0.0',
      'v0.14.0',
      null,
      'v0.1.0',
      'in-order'
    ],
    [
      'newer, and the environment before runs it',
      'v0.14.0',
      'v0.13.2',
      'infradev',
      'v0.14.0',
      'in-order'
    ],
    [
      'newer, and the environment before runs a later one',
      'v0.14.0',
      'v0.13.2',
      'infradev',
      'v0.15.0',
      'in-order'
    ],
    [
      'newer, and the environment before has not run it',
      'v0.15.0',
      'v0.13.2',
      'infradev',
      'v0.14.0',
      'out-of-order'
    ],
    [
      'the environment before runs nothing known',
      'v0.15.0',
      'v0.13.2',
      'infradev',
      null,
      'out-of-order'
    ],
    [
      'the environment before runs a commit, not a release',
      'v0.15.0',
      'v0.13.2',
      'infradev',
      'a'.repeat(40),
      'out-of-order'
    ],
    [
      'earlier and not applied before is a rollback, not out of order',
      'v0.12.0',
      'v0.13.2',
      'infradev',
      'v0.10.0',
      'rollback'
    ],
    [
      'the environment runs nothing known: only the source decides',
      'v0.14.0',
      null,
      'infradev',
      'v0.14.0',
      'in-order'
    ],
    [
      'the environment runs nothing known and the source has not run it',
      'v0.15.0',
      null,
      'infradev',
      'v0.14.0',
      'out-of-order'
    ],
    [
      'the environment runs a commit: no rollback can be told',
      'v0.1.0',
      'b'.repeat(40),
      null,
      null,
      'in-order'
    ]
  ])('%s', (_name, release, running, promotesFrom, sourceRunning, expected) => {
    expect(orderOf({ release, running, promotesFrom, sourceRunning })).toBe(
      expected
    )
  })
})
