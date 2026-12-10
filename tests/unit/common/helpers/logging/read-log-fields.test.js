import {
  readLogFields
} from '../../../../../src/common/helpers/logging/read-log-fields.js'

describe('#readLogFields', () => {
  const read = { action: 'release-list', reference: 'read-1' }

  test('is only the action and reference before a read finishes', () => {
    expect(readLogFields(read)).toEqual({
      event: { action: 'release-list', reference: 'read-1' }
    })
  })

  test(
    'reports the duration in nanoseconds with the outcome, reason, ' +
      'status and url',
    () => {
      expect(
        readLogFields(
          { ...read, url: { path: '/DEFRA/repo', query: 'page=2' } },
          {
            durationMs: 1.5,
            outcome: 'failure',
            reason: 'timeout',
            statusCode: 0
          }
        )
      ).toEqual({
        event: {
          action: 'release-list',
          reference: 'read-1',
          duration: 1_500_000,
          outcome: 'failure',
          reason: 'timeout'
        },
        url: { path: '/DEFRA/repo', query: 'page=2' },
        http: { response: { status_code: 0 } }
      })
    })

  test('keeps a zero duration', () => {
    expect(readLogFields(read, { durationMs: 0 }).event.duration).toBe(0)
  })
})
