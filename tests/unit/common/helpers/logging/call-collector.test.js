import { getTraceId } from '@defra/hapi-tracing'

import {
  createCollector,
  currentCollector,
  runInScope,
  writeSummary
} from '../../../../../src/common/helpers/logging/call-collector.js'

vi.mock('@defra/hapi-tracing', () => ({ getTraceId: vi.fn() }))

const NS_PER_MS = 1_000_000

function call (action, ms, extra = {}) {
  return { action, durationMs: ms, outcome: 'success', ...extra }
}

function collectorWith (...calls) {
  const collector = createCollector({ logger: {} })

  calls.forEach((entry) => collector.record(entry))

  return collector
}

describe('#createCollector', () => {
  test('has no summary when no call was made', () => {
    expect(createCollector({ logger: {} }).summary()).toBeNull()
  })

  test('keeps the logger of the scope', () => {
    const logger = { info: vi.fn() }

    expect(createCollector({ logger }).logger).toBe(logger)
  })

  test('gives each system its calls and total time', () => {
    const { message, outcome } = collectorWith(
      call('github.contents.get', 100),
      call('github.commits.get', 200.4),
      call('arm.get', 410)
    ).summary()

    expect(outcome).toBe('success')
    expect(message).toBe(
      'Request summary: github 2 calls 300 ms; arm 1 call 410 ms'
    )
  })

  test('splits the cache answers in the order miss, hit, shared', () => {
    const { message } = collectorWith(
      call('github.a', 0, { cache: 'shared' }),
      call('github.a', 10, { cache: 'hit' }),
      call('github.a', 10, { cache: 'miss' }),
      call('github.a', 10, { cache: 'miss' })
    ).summary()

    expect(message).toBe(
      'Request summary: github 4 calls 30 ms (2 miss, 1 hit, 1 shared)'
    )
  })

  test('has a failure outcome when any call failed', () => {
    const { outcome } = collectorWith(
      call('github.a', 1),
      call('github.a', 1, { outcome: 'failure' })
    ).summary()

    expect(outcome).toBe('failure')
  })

  test('lists stages apart, so their time is not counted twice', () => {
    const { message } = collectorWith(
      call('github.contents.get', 300),
      call('stage.authorisation', 120),
      call('stage.change_history', 40),
      call('stage.authorisation', 30)
    ).summary()

    expect(message).toBe(
      'Request summary: github 1 call 300 ms; ' +
        'stages: authorisation 150 ms, change_history 40 ms'
    )
  })

  test('has a summary with only stages', () => {
    const { message } = collectorWith(
      call('stage.authorisation', 5)
    ).summary()

    expect(message).toBe('Request summary: stages: authorisation 5 ms')
  })

  test('counts a failed stage in the outcome', () => {
    const { outcome } = collectorWith(
      call('stage.authorisation', 5, { outcome: 'failure' })
    ).summary()

    expect(outcome).toBe('failure')
  })

  test('keeps a count, not every call', () => {
    const collector = collectorWith()

    for (let index = 0; index < 5000; index++) {
      collector.record(call('github.contents.get', 1))
    }

    expect(collector.summary().message).toContain('github 5000 calls 5000 ms')
  })
})

describe('the scope of a collector', () => {
  test('is the collector while the work runs, and none outside', async () => {
    const collector = createCollector({ logger: {} })

    expect(currentCollector()).toBeUndefined()
    await runInScope(collector, async () => {
      await new Promise((resolve) => setImmediate(resolve))
      expect(currentCollector()).toBe(collector)
    })
    expect(currentCollector()).toBeUndefined()
  })

  test('is not shared between scopes that overlap', async () => {
    const seen = []
    const scope = (name) =>
      runInScope(createCollector({ logger: { name } }), async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        seen.push([name, currentCollector().logger.name])
      })

    await Promise.all([scope('a'), scope('b')])

    expect(seen.sort()).toEqual([
      ['a', 'a'],
      ['b', 'b']
    ])
  })
})

describe('#writeSummary', () => {
  test('writes one info line with the whole time in nanoseconds', () => {
    const logger = { info: vi.fn() }
    const collector = createCollector({ logger })

    collector.record(call('arm.get', 5))
    writeSummary(collector, { durationMs: 12.5 })

    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith(
      {
        event: {
          action: 'request.summary',
          duration: 12.5 * NS_PER_MS,
          outcome: 'success'
        }
      },
      'Request summary: arm 1 call 5 ms'
    )
  })

  test('writes nothing for a scope with no calls', () => {
    const logger = { info: vi.fn() }

    writeSummary(createCollector({ logger }), { durationMs: 1 })

    expect(logger.info).not.toHaveBeenCalled()
  })

  test('carries the trace id seen while a call ran, and only that', () => {
    const logger = { info: vi.fn() }
    const collector = createCollector({ logger })

    vi.mocked(getTraceId).mockReturnValueOnce('zztrace-0001')
    collector.record(call('arm.get', 5))
    vi.mocked(getTraceId).mockReturnValue('zztrace-0002')
    collector.record(call('arm.get', 5))
    vi.mocked(getTraceId).mockReset()
    writeSummary(collector, { durationMs: 1 })

    expect(logger.info.mock.calls[0][0]).toEqual({
      event: expect.any(Object),
      trace: { id: 'zztrace-0001' }
    })
  })

  test('writes no trace field when no trace id was in scope', () => {
    const logger = { info: vi.fn() }
    const collector = createCollector({ logger })

    vi.mocked(getTraceId).mockReturnValue(null)
    collector.record(call('arm.get', 5))
    vi.mocked(getTraceId).mockReset()
    writeSummary(collector, { durationMs: 1 })

    expect(Object.keys(logger.info.mock.calls[0][0])).toEqual(['event'])
  })

  test('uses the logger it is given instead of the scope’s', () => {
    const own = { info: vi.fn() }
    const given = { info: vi.fn() }
    const collector = createCollector({ logger: own })

    collector.record(call('arm.get', 5))
    writeSummary(collector, { durationMs: 1, logger: given })

    expect(given.info).toHaveBeenCalledTimes(1)
    expect(own.info).not.toHaveBeenCalled()
  })

  test('ignores a logger that throws', () => {
    const logger = {
      info: vi.fn(() => {
        throw new Error('logger down')
      })
    }
    const collector = createCollector({ logger })

    collector.record(call('arm.get', 5))

    expect(() => writeSummary(collector, { durationMs: 1 })).not.toThrow()
  })
})
