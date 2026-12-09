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
        platformStage: 'release-list'
      })
      expect(entries[1]).toMatchObject({
        msg: 'Platform read completed',
        platformReadId: entries[0].platformReadId,
        platformStage: 'release-list',
        durationMs: 125,
        outcome: 'success'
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
        platformStage: 'change-history',
        platformReadId: entries[0].platformReadId,
        durationMs: 250,
        outcome: 'failure'
      })
      expect(entries[1].statusCode).toBe(statusCode)
      expect(JSON.stringify(entries)).not.toContain('private-error')
    }
  )
})
