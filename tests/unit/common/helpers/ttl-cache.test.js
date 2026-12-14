import {
  createCollector,
  runInScope
} from '../../../../src/common/helpers/logging/call-collector.js'
import { observe } from '../../../../src/common/helpers/logging/observe.js'
import { createTtlCache } from '../../../../src/common/helpers/ttl-cache.js'

function clock (start = 1000) {
  let at = start

  return {
    now: () => at,
    advance: (ms) => {
      at += ms
    }
  }
}

describe('#createTtlCache', () => {
  test('answers from the cache within the ttl', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    const load = vi.fn(async () => 'value')

    await expect(cache.get('a', load)).resolves.toBe('value')
    advance(99)
    await expect(cache.get('a', load)).resolves.toBe('value')

    expect(load).toHaveBeenCalledTimes(1)
  })

  test('loads again once the ttl has passed', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    advance(100)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(2)
  })

  test('shares one load between calls made while it is in flight', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    let finish
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )

    const calls = Promise.all([
      cache.get('a', load),
      cache.get('a', load),
      cache.get('a', load)
    ])
    finish('shared')

    await expect(calls).resolves.toEqual(['shared', 'shared', 'shared'])
    expect(load).toHaveBeenCalledTimes(1)
  })

  test('shares a load that outlasts the ttl', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    let finish
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )

    const first = cache.get('a', load)

    advance(500)

    const second = cache.get('a', load)

    finish('slow')

    await expect(Promise.all([first, second])).resolves.toEqual([
      'slow',
      'slow'
    ])
    expect(load).toHaveBeenCalledTimes(1)
  })

  test('counts the ttl from when the load succeeded', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    let finish
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )

    const first = cache.get('a', load)

    advance(500)
    finish('slow')
    await first
    advance(99)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(1)
  })

  test('keeps each key separate', async () => {
    const cache = createTtlCache({ ttlMs: 100 })

    await expect(cache.get('a', async () => 1)).resolves.toBe(1)
    await expect(cache.get('b', async () => 2)).resolves.toBe(2)
  })

  test('never keeps a failure: the next call loads again', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce('up')

    await expect(cache.get('a', load)).rejects.toThrow('down')
    await expect(cache.get('a', load)).resolves.toBe('up')

    expect(load).toHaveBeenCalledTimes(2)
  })

  test('does not cache at all when the ttl is 0', async () => {
    const cache = createTtlCache({ ttlMs: 0 })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(2)
  })

  test('keeps an entry for ever when the ttl is Infinity', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: Infinity, now })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    advance(Number.MAX_SAFE_INTEGER / 2)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(1)
  })

  test('invalidate drops one key so the next call loads again', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    await cache.get('b', load)
    cache.invalidate('a')
    await cache.get('a', load)
    await cache.get('b', load)

    expect(load).toHaveBeenCalledTimes(3)
  })

  test('a late failure leaves a newer entry alone', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    let fail
    const slow = new Promise((_resolve, reject) => {
      fail = reject
    })

    const first = cache.get('a', () => slow)
    cache.invalidate('a')
    await cache.get('a', async () => 'fresh')
    fail(new Error('late'))
    await expect(first).rejects.toThrow('late')

    const load = vi.fn(async () => 'other')

    await expect(cache.get('a', load)).resolves.toBe('fresh')
    expect(load).not.toHaveBeenCalled()
  })

  test('holds at most maxEntries, dropping the oldest', async () => {
    const cache = createTtlCache({ ttlMs: 100, maxEntries: 2 })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    await cache.get('b', load)
    await cache.get('c', load)
    await cache.get('b', load)
    await cache.get('c', load)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(4)
  })

  describe('when it reports what it answers', () => {
    const observed = { system: 'github', operation: 'registry.read' }

    function reporting (options = {}) {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
      const collector = createCollector({ logger })
      const cache = createTtlCache({ ttlMs: 100, observed, ...options })

      return {
        cache,
        logger,
        collector,
        within: (work) => runInScope(collector, work),
        reasons: () =>
          logger.debug.mock.calls.map(([fields]) => fields.event.reason)
      }
    }

    test('reports a hit as cache_hit with the cache’s own action', async () => {
      const { cache, within, logger } = reporting()

      await within(() => cache.get('a', async () => 'value'))
      logger.debug.mockClear()
      await within(() => cache.get('a', async () => 'other'))

      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(logger.debug.mock.calls[0][0].event).toMatchObject({
        action: 'github.registry.read',
        outcome: 'success',
        reason: 'cache_hit'
      })
    })

    test('reports a call joining a load in flight as shared', async () => {
      const { cache, within, logger } = reporting()
      let finish
      const load = () =>
        new Promise((resolve) => {
          finish = resolve
        })

      const first = within(() => cache.get('a', load))
      const second = within(() => cache.get('a', load))

      finish('value')
      await Promise.all([first, second])

      expect(logger.debug.mock.calls.map(([f]) => f.event.reason)).toEqual([
        'cache_shared'
      ])
    })

    test('marks the calls a miss makes as cache_miss', async () => {
      const { cache, within, logger } = reporting()

      await within(() =>
        cache.get('a', () =>
          observe('github', 'contents.get', async () => 'value')
        )
      )

      expect(logger.debug.mock.calls[0][0].event).toMatchObject({
        action: 'github.contents.get',
        reason: 'cache_miss'
      })
    })

    test('reports a hit on a cache that never expires', async () => {
      const { cache, within, reasons } = reporting({ ttlMs: Infinity })

      await within(() => cache.get('a', async () => 'value'))
      await within(() => cache.get('a', async () => 'value'))

      expect(reasons()).toEqual(['cache_hit'])
    })

    test('reports a failed shared load, and loads again next', async () => {
      const { cache, within, logger } = reporting()
      let fail
      const load = () =>
        new Promise((_resolve, reject) => {
          fail = reject
        })

      const first = within(() => cache.get('a', load))
      const second = within(() => cache.get('a', load))

      fail(new Error('down'))
      await expect(first).rejects.toThrow('down')
      await expect(second).rejects.toThrow('down')

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0][0].event).toMatchObject({
        action: 'github.registry.read',
        outcome: 'failure'
      })
      await expect(
        within(() => cache.get('a', async () => 'up'))
      ).resolves.toBe('up')
    })

    test('reports nothing when the cache is off', async () => {
      const { cache, within, logger } = reporting({ ttlMs: 0 })

      await within(() => cache.get('a', async () => 'value'))
      await within(() => cache.get('a', async () => 'value'))

      expect(logger.debug).not.toHaveBeenCalled()
    })
  })

  test('reports nothing when it is not told what it reads', async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
    const cache = createTtlCache({ ttlMs: 100 })

    await runInScope(createCollector({ logger }), async () => {
      await cache.get('a', async () => 'value')
      await cache.get('a', async () => 'value')
    })

    expect(logger.debug).not.toHaveBeenCalled()
  })
})
