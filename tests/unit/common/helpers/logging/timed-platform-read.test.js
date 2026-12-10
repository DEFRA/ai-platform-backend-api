import { pino } from 'pino'

import {
  timedPlatformRead
} from '../../../../../src/common/helpers/logging/timed-platform-read.js'

describe('timing a platform read', () => {
  let entries
  let logger

  beforeEach(() => {
    entries = []
    logger = pino(
      { timestamp: false },
      {
        write: (line) => entries.push(JSON.parse(line))
      }
    )
    vi.useFakeTimers()
    vi.setSystemTime(1000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test(
    'pairs a stage start with its elapsed time without logging the ' +
      'returned document',
    async () => {
      const result = await timedPlatformRead(
        logger,
        'release-list',
        async () => {
          vi.setSystemTime(1125)
          return { secret: 'private-document' }
        }
      )

      expect(result).toEqual({ secret: 'private-document' })
      expect(entries).toHaveLength(2)
      expect(entries[0]).toMatchObject({
        msg: 'Platform read started',
        event: { action: 'release-list' }
      })
      expect(entries[1]).toMatchObject({
        msg: 'Platform read completed',
        event: {
          action: 'release-list',
          reference: entries[0].event.reference,
          duration: 125_000_000,
          outcome: 'success'
        }
      })
      expect(JSON.stringify(entries)).not.toContain('private-document')
    }
  )

  test.each([undefined, 502])(
    'preserves a failure and logs its stage without the error details ' +
      '(status %s)',
    async (statusCode) => {
      const error = Object.assign(new Error('private-error'), {
        ...(statusCode && { output: { statusCode } })
      })
      const call = timedPlatformRead(logger, 'change-history', async () => {
        vi.setSystemTime(1250)
        throw error
      })

      await expect(call).rejects.toBe(error)
      expect(entries[1]).toMatchObject({
        msg: 'Platform read failed',
        event: {
          action: 'change-history',
          reference: entries[0].event.reference,
          duration: 250_000_000,
          outcome: 'failure'
        }
      })
      expect(entries[1].http?.response.status_code).toBe(statusCode)
      expect(JSON.stringify(entries)).not.toContain('private-error')
    }
  )
})
